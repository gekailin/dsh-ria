// WeChat Claw (iLink bot) file support.
//
// Inbound: a file_item (type 4) carries CDN coordinates plus file_name/len.
// The CDN payload is AES-128-ECB encrypted with media.aes_key, exactly like
// images. Files are saved under <stateDir>/wechat-claw-inbound-files and handed
// to Ria as an explicit text reference (the host's file part needs a receipt
// that a channel plugin cannot mint).
//
// Outbound: getuploadurl with media_type=3 -> AES encrypt -> POST to the CDN ->
// x-encrypted-param -> sendmessage a file_item. Taken from
// Tencent/openclaw-weixin src/cdn/upload.ts, src/messaging/send.ts and
// src/api/types.ts; not guessed from a sample payload.

import { basename, extname, join } from 'node:path'
import { pruneInboundImages } from './shared/inbound-media.ts'
import {
  abortFor,
  mediaTimestamp,
  readLimitedBody,
  resolveClawDownloadUrl,
  safeSegment,
  uploadClawMedia,
  writeUniqueBytes,
} from './wechat-claw-media.ts'
import {
  aesEcbPaddedSize,
  decryptAesEcb,
  encryptAesEcb,
  parseAesKey,
} from './wechat-claw-image.ts'

export const DEFAULT_WECHAT_CLAW_FILE_OPTIONS = Object.freeze({ enabled: true, maxBytes: 20 * 1024 * 1024 })
export const CLAW_INBOUND_FILE_DIR = 'wechat-claw-inbound-files'
export const DEFAULT_CLAW_FILE_MAX_BYTES = 20 * 1024 * 1024
export const FILE_PLACEHOLDER = '（用户发来一个文件）'

// Keep this list deliberately boring: documents, archives, text and images.
// It is an allowlist at both ends, so a renamed executable is still rejected
// when its extension is not here.
const FILE_TYPES = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  '7z': 'application/x-7z-compressed',
  rar: 'application/vnd.rar',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  html: 'text/html',
  xml: 'application/xml',
  yml: 'text/yaml',
  yaml: 'text/yaml',
  log: 'text/plain',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
}
export const CLAW_FILE_EXTENSIONS = Object.freeze(Object.keys(FILE_TYPES))

const DOWNLOAD_TIMEOUT_MS = 60000
const UPLOAD_TIMEOUT_MS = 60000
const UPLOAD_ATTEMPTS = 3

export class ClawFileError extends Error {
  declare name: string;
  declare code: any;
  declare reason: any;
  constructor(message, code, reason) {
    super(message)
    this.name = 'ClawFileError'
    this.code = code
    this.reason = reason || message
  }
}

export function normalizeWechatClawFileOptions(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const max = Number(source.maxBytes)
  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : DEFAULT_WECHAT_CLAW_FILE_OPTIONS.enabled,
    maxBytes: Number.isFinite(max) && max > 0
      ? Math.min(Math.floor(max), 100 * 1024 * 1024)
      : DEFAULT_WECHAT_CLAW_FILE_OPTIONS.maxBytes,
  }
}

/** File items in an iLink message; type 4 is file_item. */
export function clawFileItems(message) {
  const items = Array.isArray(message && message.item_list) ? message.item_list : []
  const found = []
  items.forEach((item, index) => {
    if (item && Number(item.type) === 4 && item.file_item && typeof item.file_item === 'object') {
      found.push({ item: item.file_item, index })
    }
  })
  return found
}

export function formatFileSize(bytes) {
  const size = Number(bytes)
  if (!Number.isFinite(size) || size < 0) return '未知大小'
  if (size < 1024) return size + ' B'
  if (size < 1024 * 1024) return (size / 1024).toFixed(1).replace(/\.0$/, '') + ' KB'
  if (size < 1024 * 1024 * 1024) return (size / 1024 / 1024).toFixed(1).replace(/\.0$/, '') + ' MB'
  return (size / 1024 / 1024 / 1024).toFixed(2).replace(/\.00$/, '') + ' GB'
}

export function fileExtensionOf(name) {
  return extname(String(name || '')).replace(/^\./, '').toLowerCase()
}

export function clawFileMime(name) {
  return FILE_TYPES[fileExtensionOf(name)] || 'application/octet-stream'
}

export function isAllowedClawFile(name) {
  return Boolean(FILE_TYPES[fileExtensionOf(name)])
}

/** Strip directories and characters that are unsafe on Linux or Windows. */
export function safeClawFileName(raw, fallback = 'file') {
  const base = basename(String(raw == null ? '' : raw).replace(/\\/g, '/'))
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, '_')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 120)
  return cleaned || fallback
}

export function clawInboundFileText(caption, files = [], failures = []) {
  const lines = [String(caption || '').trim() || FILE_PLACEHOLDER]
  for (const file of files) {
    lines.push('📎 文件：' + file.name + '（' + formatFileSize(file.bytes) + '）')
    lines.push('   路径：' + file.path)
  }
  for (const reason of failures) lines.push('[文件接收失败：' + reason + ']')
  return lines.join('\n')
}

function aesKeyOf(item) {
  const mediaKey = item && item.media && item.media.aes_key
  const direct = String((item && item.aeskey) || '').trim()
  if (direct) return parseAesKey(direct)
  return parseAesKey(mediaKey)
}

function fileUrl(item, base) {
  return resolveClawDownloadUrl(item, base, () => new ClawFileError('微信 Claw 文件没有下载地址', 'file_invalid', '文件没有下载地址'))
}

async function readLimited(response, maxBytes, label) {
  return readLimitedBody(response, maxBytes, withSize => new ClawFileError(
    label + '超过上限',
    'file_too_large',
    withSize ? '文件超过 ' + formatFileSize(maxBytes) : '文件超过上限',
  ))
}

function saveBytes(dir, messageId, bytes, name) {
  const stem = mediaTimestamp() + '-' + safeSegment(messageId, 'file')
  const dot = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  return writeUniqueBytes(
    dir,
    index => stem + '-' + base + (index === 1 ? '' : '-' + index) + ext,
    bytes,
    () => new ClawFileError('无法保存文件', 'file_save_failed', '文件名冲突过多'),
  )
}

/**
 * Download and decrypt one inbound file item.
 * Returns { path, name, bytes }.
 */
export async function receiveInboundClawFile({
  item,
  messageId,
  stateDir,
  maxBytes = DEFAULT_CLAW_FILE_MAX_BYTES,
  signal,
  cdnBaseUrl,
  fetchImpl = fetch,
}: Record<string, any> = {}) {
  if (!stateDir) throw new ClawFileError('缺少状态目录', 'file_no_state', '缺少状态目录')
  if (!item || typeof item !== 'object') throw new ClawFileError('文件结构无效', 'file_invalid', '文件结构无效')
  const name = safeClawFileName(item.file_name, 'file.bin')
  if (!isAllowedClawFile(name)) {
    throw new ClawFileError('不支持的文件类型', 'file_unsupported', '不支持的文件类型：' + fileExtensionOf(name))
  }
  const declared = Number(item.len)
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ClawFileError('文件超过上限', 'file_too_large', '文件 ' + name + ' 超过 ' + formatFileSize(maxBytes) + ' 上限')
  }
  const url = fileUrl(item, cdnBaseUrl)
  const key = aesKeyOf(item)
  const downloadLimit = key ? aesEcbPaddedSize(maxBytes) : maxBytes
  let response
  try {
    response = await fetchImpl(url, { method: 'GET', signal: abortFor(signal, DOWNLOAD_TIMEOUT_MS) })
  } catch (error) {
    if (error && error.name === 'AbortError') throw error
    throw new ClawFileError('文件下载失败', 'file_download_failed', error && error.message ? error.message : '下载失败')
  }
  if (!response || !response.ok) {
    throw new ClawFileError('文件下载失败', 'file_download_failed', '文件下载失败（HTTP ' + (response ? response.status : '无响应') + '）')
  }
  let bytes
  try {
    bytes = await readLimited(response, downloadLimit, '文件')
  } catch (error) {
    if (error instanceof ClawFileError) throw error
    throw new ClawFileError('文件下载失败', 'file_download_failed', error && error.message ? error.message : '下载失败')
  }
  if (!bytes.length) throw new ClawFileError('文件为空', 'file_empty', '文件内容为空')
  if (key) {
    try {
      bytes = decryptAesEcb(bytes, key)
    } catch {
      throw new ClawFileError('文件解密失败', 'file_decrypt_failed', '文件解密失败')
    }
  }
  if (bytes.length > maxBytes) {
    throw new ClawFileError('文件超过上限', 'file_too_large', '文件 ' + name + ' 超过 ' + formatFileSize(maxBytes) + ' 上限')
  }
  const path = saveBytes(join(stateDir, CLAW_INBOUND_FILE_DIR), messageId, bytes, name)
  return { path, name: basename(path), originalName: name, bytes: bytes.length }
}

/** Delete old Claw inbound files; the generic WeChat prune helper already does the policy. */
export function pruneClawInboundFiles(stateDir, options: Record<string, any> = {}) {
  return pruneInboundImages(join(stateDir, CLAW_INBOUND_FILE_DIR), options)
}

/**
 * Upload one file to the iLink CDN and return the coordinates sendmessage needs.
 */
export async function uploadClawFile(options: Record<string, any> = {}) {
  return uploadClawMedia({
    ...options,
    mediaType: 3,
    kind: 'file',
    label: '文件',
    errorCode: 'file_upload_failed',
    ErrorClass: ClawFileError,
    aesEcbPaddedSize,
    encryptAesEcb,
    readErrorBody: true,
  })
}

/** Build the file_item sendmessage expects from an uploadClawFile result. */
export function clawFileItem(upload, name) {
  return {
    type: 4,
    file_item: {
      media: {
        encrypt_query_param: upload.downloadEncryptedQueryParam,
        aes_key: Buffer.from(upload.aeskey, 'utf8').toString('base64'),
        encrypt_type: 1,
      },
      file_name: name,
      len: String(upload.rawsize),
    },
  }
}
