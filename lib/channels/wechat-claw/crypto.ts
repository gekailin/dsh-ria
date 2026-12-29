import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { join } from 'node:path'

export const DEFAULT_CLAW_CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c'
const DEFAULT_TIMEOUT_MS = 30_000
const UPLOAD_ATTEMPTS = 3

export class ClawMediaError extends Error {
  readonly code: string
  constructor(message: string, code = 'claw_media_error') {
    super(message)
    this.name = 'ClawMediaError'
    this.code = code
  }
}

function abortFor(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

/** Parse base64(16 raw bytes) or base64(32 hex chars) into a raw AES key. */
export function parseAesKey(value: unknown): Buffer | undefined {
  const source = String(value ?? '').trim()
  if (source.length === 0) return undefined
  const decoded = Buffer.from(source, 'base64')
  if (decoded.length === 16) return decoded
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString('utf8'))) {
    return Buffer.from(decoded.toString('utf8'), 'hex')
  }
  throw new ClawMediaError('微信 Claw 媒体密钥格式无法识别', 'claw_key_invalid')
}

export function aesKeyOf(item: unknown): Buffer | undefined {
  if (typeof item !== 'object' || item === null) return undefined
  const record = item as Record<string, unknown>
  const direct = typeof record.aeskey === 'string' ? record.aeskey.trim() : ''
  if (direct.length > 0) {
    if (!/^[0-9a-fA-F]{32}$/.test(direct)) {
      throw new ClawMediaError('微信 Claw 媒体密钥格式无法识别', 'claw_key_invalid')
    }
    return Buffer.from(direct, 'hex')
  }
  const media = record.media
  if (typeof media === 'object' && media !== null) {
    return parseAesKey((media as Record<string, unknown>).aes_key)
  }
  return undefined
}

export function aesEcbPaddedSize(size: number): number {
  return Math.ceil((Number(size) + 1) / 16) * 16
}

export function encryptAesEcb(buffer: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(buffer), cipher.final()])
}

export function decryptAesEcb(buffer: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([decipher.update(buffer), decipher.final()])
}

function cdnBase(value: unknown): string {
  return String(value || DEFAULT_CLAW_CDN_BASE).replace(/\/$/, '')
}

export function resolveDownloadUrl(item: unknown, base: unknown): string {
  if (typeof item !== 'object' || item === null) throw new ClawMediaError('媒体结构无效', 'claw_media_invalid')
  const record = item as Record<string, unknown>
  const media = typeof record.media === 'object' && record.media !== null
    ? record.media as Record<string, unknown>
    : {}
  const full = typeof media.full_url === 'string' ? media.full_url.trim() : ''
  if (full.length > 0) return full
  const param = typeof media.encrypt_query_param === 'string' ? media.encrypt_query_param.trim() : ''
  if (param.length > 0) return cdnBase(base) + '/download?encrypted_query_param=' + encodeURIComponent(param)
  const legacy = typeof record.url === 'string' ? record.url.trim() : ''
  if (legacy.length > 0) return legacy
  throw new ClawMediaError('微信 Claw 媒体没有下载地址', 'claw_media_invalid')
}

export async function downloadClawMedia(options: {
  url: string
  key?: Buffer
  maxBytes: number
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}): Promise<Buffer> {
  const fetchImpl = options.fetchImpl ?? fetch
  let response: Response
  try {
    response = await fetchImpl(options.url, {
      method: 'GET',
      signal: abortFor(options.signal, DEFAULT_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ClawMediaError('媒体下载失败：' + (error instanceof Error ? error.message : String(error)), 'claw_download_failed')
  }
  if (!response.ok) throw new ClawMediaError('媒体下载失败（HTTP ' + response.status + '）', 'claw_download_failed')
  let bytes: Buffer = Buffer.from(await response.arrayBuffer())
  const limit = options.key === undefined ? options.maxBytes : aesEcbPaddedSize(options.maxBytes)
  if (bytes.length > limit) throw new ClawMediaError('媒体超过大小上限', 'claw_media_too_large')
  if (options.key !== undefined) {
    try {
      bytes = decryptAesEcb(bytes, options.key)
    } catch {
      throw new ClawMediaError('媒体解密失败', 'claw_decrypt_failed')
    }
  }
  if (bytes.length > options.maxBytes) throw new ClawMediaError('媒体超过大小上限', 'claw_media_too_large')
  return bytes
}

export async function uploadClawMedia(options: {
  baseUrl: string
  headers: Record<string, string>
  baseInfo?: Record<string, unknown>
  toUserId: string
  buffer: Buffer
  mediaType: 1 | 3
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  cdnBaseUrl?: string
}): Promise<{
  downloadEncryptedQueryParam: string
  aeskey: string
  ciphertextSize: number
  rawsize: number
}> {
  if (options.toUserId.length === 0) throw new ClawMediaError('微信 Claw 缺少回复目标', 'claw_no_peer')
  if (options.buffer.length === 0) throw new ClawMediaError('媒体为空', 'claw_media_empty')
  const fetchImpl = options.fetchImpl ?? fetch
  const key = randomBytes(16)
  const filekey = randomBytes(16).toString('hex')
  const rawsize = options.buffer.length
  const filesize = aesEcbPaddedSize(rawsize)
  let start
  try {
    const response = await fetchImpl(String(options.baseUrl).replace(/\/$/, '') + '/ilink/bot/getuploadurl', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...options.headers },
      body: JSON.stringify({
        filekey,
        media_type: options.mediaType,
        to_user_id: options.toUserId,
        rawsize,
        rawfilemd5: createHash('md5').update(options.buffer).digest('hex'),
        filesize,
        no_need_thumb: true,
        aeskey: key.toString('hex'),
        base_info: options.baseInfo ?? {},
      }),
      signal: abortFor(options.signal, 20_000),
    })
    start = await response.json() as Record<string, unknown>
  } catch (error) {
    throw new ClawMediaError('获取媒体上传地址失败：' + (error instanceof Error ? error.message : String(error)), 'claw_upload_url_failed')
  }
  if (typeof start.ret === 'number' && start.ret !== 0) {
    throw new ClawMediaError('获取媒体上传地址失败：ret=' + start.ret, 'claw_upload_url_failed')
  }
  const fullUrl = typeof start.upload_full_url === 'string' ? start.upload_full_url.trim() : ''
  const param = typeof start.upload_param === 'string' ? start.upload_param.trim() : ''
  if (fullUrl.length === 0 && param.length === 0) {
    throw new ClawMediaError('获取媒体上传地址失败：缺少 upload_full_url/upload_param', 'claw_upload_url_failed')
  }
  const url = fullUrl.length > 0
    ? fullUrl
    : cdnBase(options.cdnBaseUrl) + '/upload?encrypted_query_param=' + encodeURIComponent(param) + '&filekey=' + encodeURIComponent(filekey)
  const ciphertext = encryptAesEcb(options.buffer, key)
  let lastError: unknown
  for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: ciphertext,
        signal: abortFor(options.signal, DEFAULT_TIMEOUT_MS),
      })
      if (response.ok) {
        const encryptedParam = response.headers.get('x-encrypted-param')
        if (encryptedParam) {
          return {
            downloadEncryptedQueryParam: encryptedParam,
            aeskey: key.toString('hex'),
            ciphertextSize: ciphertext.length,
            rawsize,
          }
        }
        lastError = new ClawMediaError('CDN 没有返回 x-encrypted-param', 'claw_upload_failed')
        continue
      }
      if (response.status >= 400 && response.status < 500) {
        throw new ClawMediaError('媒体上传被拒绝（HTTP ' + response.status + '）', 'claw_upload_rejected')
      }
      lastError = new ClawMediaError('媒体上传失败（HTTP ' + response.status + '）', 'claw_upload_failed')
    } catch (error) {
      if (error instanceof ClawMediaError && error.code === 'claw_upload_rejected') throw error
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new ClawMediaError('媒体上传失败', 'claw_upload_failed')
}

export function saveInboundMedia(
  dir: string,
  messageId: string,
  bytes: Buffer,
  extension: string,
): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stem = safeSegment(messageId, 'media') + '-' + Date.now().toString(36)
  for (let index = 1; index <= 1000; index += 1) {
    const file = join(dir, stem + (index === 1 ? '' : '-' + index) + '.' + extension)
    try {
      const fd = openSync(file, 'wx', 0o600)
      try { writeSync(fd, bytes) } finally { closeSync(fd) }
      return file
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
  }
  throw new ClawMediaError('媒体文件名冲突过多', 'claw_save_failed')
}

export function safeSegment(value: string, fallback: string): string {
  const text = String(value || '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80)
  return text.length > 0 ? text : fallback
}

export function imageExtension(mediaType: string): string {
  if (mediaType === 'image/png') return 'png'
  if (mediaType === 'image/jpeg') return 'jpg'
  if (mediaType === 'image/gif') return 'gif'
  if (mediaType === 'image/webp') return 'webp'
  return 'bin'
}

export function detectImageMediaType(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && bytes.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return undefined
}
