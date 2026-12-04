// WeChat Claw (iLink bot) image support.
//
// Inbound: an image_item carries CDN coordinates (media.full_url or an
// encrypted_query_param) plus an AES-128-ECB key. We download the ciphertext,
// decrypt it, check the magic bytes, and keep a copy under
// <stateDir>/wechat-claw-inbound before handing the host a normal image part.
//
// Outbound: the iLink bot cannot send a URL or base64 directly. The flow is
// getuploadurl -> AES-128-ECB encrypt -> POST to the CDN -> read the
// x-encrypted-param response header -> sendmessage an image_item that points at
// that encrypted query parameter. See Tencent/openclaw-weixin
// src/cdn/upload.ts and src/messaging/send.ts.
//
// The protocol details here were taken from the public openclaw-weixin client
// reference implementation, not guessed from a sample payload.

import { createCipheriv, createDecipheriv } from 'node:crypto'
import { join } from 'node:path'
import { imageMediaType, IMAGE_PLACEHOLDER, pruneInboundImages } from './shared/inbound-media.ts'
import {
  DEFAULT_CLAW_CDN_BASE,
  abortFor,
  mediaTimestamp,
  readLimitedBody,
  resolveClawDownloadUrl,
  safeSegment,
  uploadClawMedia,
  writeUniqueBytes,
} from './wechat-claw-media.ts'

export const DEFAULT_WECHAT_CLAW_IMAGE_OPTIONS = Object.freeze({ inbound: true, outbound: true })
export { DEFAULT_CLAW_CDN_BASE }
export const CLAW_INBOUND_IMAGE_DIR = 'wechat-claw-inbound'
export const DEFAULT_CLAW_IMAGE_MAX_BYTES = 20 * 1024 * 1024

const DOWNLOAD_TIMEOUT_MS = 60000

export class ClawImageError extends Error {
  declare name: string;
  declare code: any;
  declare reason: any;
  constructor(message, code, reason) {
    super(message)
    this.name = 'ClawImageError'
    this.code = code
    this.reason = reason || message
  }
}

export function normalizeWechatClawImageOptions(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  return {
    inbound: typeof source.inbound === 'boolean' ? source.inbound : DEFAULT_WECHAT_CLAW_IMAGE_OPTIONS.inbound,
    outbound: typeof source.outbound === 'boolean' ? source.outbound : DEFAULT_WECHAT_CLAW_IMAGE_OPTIONS.outbound,
  }
}

/** Image items in an iLink message; type 2 is image_item. */
export function clawImageItems(message) {
  const items = Array.isArray(message && message.item_list) ? message.item_list : []
  const found = []
  items.forEach((item, index) => {
    if (item && Number(item.type) === 2 && item.image_item && typeof item.image_item === 'object') {
      found.push({ item: item.image_item, index })
    }
  })
  return found
}

export function clawInboundText(caption, savedPaths = [], failures = []) {
  const lines = [String(caption || '').trim() || IMAGE_PLACEHOLDER]
  for (const path of savedPaths) lines.push('（图片已保存：' + path + '）')
  for (const reason of failures) lines.push('[图片接收失败：' + reason + ']')
  return lines.join('\n')
}

/** Parse either base64(16 raw bytes) or base64(32 hex chars) into a raw AES key. */
export function parseAesKey(value) {
  const source = String(value == null ? '' : value).trim()
  if (!source) return undefined
  const decoded = Buffer.from(source, 'base64')
  if (decoded.length === 16) return decoded
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString('utf8'))) {
    return Buffer.from(decoded.toString('utf8'), 'hex')
  }
  throw new ClawImageError('微信 Claw 图片密钥格式无法识别', 'image_decrypt_failed', '图片密钥格式无法识别')
}

function aesKeyOf(item) {
  const direct = String((item && item.aeskey) || '').trim()
  if (direct) {
    if (!/^[0-9a-fA-F]{32}$/.test(direct)) {
      throw new ClawImageError('微信 Claw 图片密钥格式无法识别', 'image_decrypt_failed', '图片密钥格式无法识别')
    }
    return Buffer.from(direct, 'hex')
  }
  const mediaKey = item && item.media && item.media.aes_key
  return parseAesKey(mediaKey)
}

export function aesEcbPaddedSize(size) {
  return Math.ceil((Number(size) + 1) / 16) * 16
}

export function encryptAesEcb(buffer, key) {
  const cipher = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(buffer), cipher.final()])
}

export function decryptAesEcb(buffer, key) {
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([decipher.update(buffer), decipher.final()])
}

function imageUrl(item, base) {
  return resolveClawDownloadUrl(item, base, () => new ClawImageError('微信 Claw 图片没有下载地址', 'image_invalid', '图片没有下载地址'))
}

async function readLimited(response, maxBytes, label) {
  return readLimitedBody(response, maxBytes, withSize => new ClawImageError(
    label + '超过上限',
    'image_too_large',
    withSize ? '图片超过 ' + Math.round(maxBytes / 1024 / 1024) + 'MB' : '图片超过上限',
  ))
}

function extensionFor(mediaType) {
  if (mediaType === 'image/png') return 'png'
  if (mediaType === 'image/jpeg') return 'jpg'
  if (mediaType === 'image/gif') return 'gif'
  if (mediaType === 'image/webp') return 'webp'
  return 'bin'
}

function saveBytes(dir, messageId, bytes, mediaType) {
  const stem = mediaTimestamp() + '-' + safeSegment(messageId, 'image')
  const ext = extensionFor(mediaType)
  return writeUniqueBytes(
    dir,
    index => stem + (index === 1 ? '' : '-' + index) + '.' + ext,
    bytes,
    () => new ClawImageError('无法保存图片', 'image_save_failed', '文件名冲突过多'),
  )
}

/**
 * Download and decrypt one inbound image item.
 * Returns { part, path, mediaType, name, bytes } where part is a host image part.
 */
export async function receiveInboundClawImage({
  item,
  messageId,
  stateDir,
  maxBytes = DEFAULT_CLAW_IMAGE_MAX_BYTES,
  signal,
  cdnBaseUrl,
  fetchImpl = fetch,
}: Record<string, any> = {}) {
  if (!stateDir) throw new ClawImageError('缺少状态目录', 'image_no_state', '缺少状态目录')
  if (!item || typeof item !== 'object') throw new ClawImageError('图片结构无效', 'image_invalid', '图片结构无效')
  const url = imageUrl(item, cdnBaseUrl)
  const key = aesKeyOf(item)
  // The CDN holds ciphertext, which is at most one AES block longer than the
  // plaintext; enforce the real limit again after decryption.
  const downloadLimit = key ? aesEcbPaddedSize(maxBytes) : maxBytes
  let response
  try {
    response = await fetchImpl(url, { method: 'GET', signal: abortFor(signal, DOWNLOAD_TIMEOUT_MS) })
  } catch (error) {
    if (error && error.name === 'AbortError') throw error
    throw new ClawImageError('图片下载失败', 'image_download_failed', error && error.message ? error.message : '下载失败')
  }
  if (!response || !response.ok) {
    throw new ClawImageError('图片下载失败', 'image_download_failed', '图片下载失败（HTTP ' + (response ? response.status : '无响应') + '）')
  }
  let bytes
  try {
    bytes = await readLimited(response, downloadLimit, '图片')
  } catch (error) {
    if (error instanceof ClawImageError) throw error
    throw new ClawImageError('图片下载失败', 'image_download_failed', error && error.message ? error.message : '下载失败')
  }
  if (!bytes.length) throw new ClawImageError('图片为空', 'image_empty', '图片内容为空')
  if (key) {
    try {
      bytes = decryptAesEcb(bytes, key)
    } catch {
      throw new ClawImageError('图片解密失败', 'image_decrypt_failed', '图片解密失败')
    }
  }
  if (bytes.length > maxBytes) {
    throw new ClawImageError('图片超过上限', 'image_too_large', '图片超过 ' + Math.round(maxBytes / 1024 / 1024) + 'MB')
  }
  const mediaType = imageMediaType(bytes)
  if (!mediaType) {
    throw new ClawImageError('不支持的图片格式', 'image_unsupported', '只支持 PNG/JPEG/GIF/WebP')
  }
  const path = saveBytes(join(stateDir, CLAW_INBOUND_IMAGE_DIR), messageId, bytes, mediaType)
  return {
    part: { type: 'image', mediaType, data: bytes.toString('base64'), name: path.split(/[\\/]/).pop() },
    path,
    mediaType,
    name: path.split(/[\\/]/).pop(),
    bytes: bytes.length,
  }
}

/** Delete old Claw inbound images; the generic WeChat prune helper already does the policy. */
export function pruneClawInboundImages(stateDir, options: Record<string, any> = {}) {
  return pruneInboundImages(join(stateDir, CLAW_INBOUND_IMAGE_DIR), options)
}

/**
 * Upload one image to the iLink CDN and return the coordinates sendmessage needs.
 */
export async function uploadClawImage(options: Record<string, any> = {}) {
  return uploadClawMedia({
    ...options,
    mediaType: 1,
    kind: 'image',
    label: '图片',
    errorCode: 'image_upload_failed',
    ErrorClass: ClawImageError,
    aesEcbPaddedSize,
    encryptAesEcb,
  })
}
