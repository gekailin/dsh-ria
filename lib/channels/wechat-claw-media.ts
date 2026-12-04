// Shared iLink CDN download/upload/storage primitives for WeChat Claw media
// (images and files). Parameterized by error class, media_type, and labels so
// wechat-claw-image.mjs and wechat-claw-file.mjs share one implementation.

import { createHash, randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { requestJson } from './common.ts'

export const DEFAULT_CLAW_CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c'
export const DOWNLOAD_TIMEOUT_MS = 30 * 1000
export const UPLOAD_TIMEOUT_MS = 30 * 1000
export const UPLOAD_ATTEMPTS = 3

export function cdnBase(value) {
  return String(value || DEFAULT_CLAW_CDN_BASE).replace(/\/$/, '')
}

export function abortFor(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  return AbortSignal.any([signal, timeout])
}

export function safeSegment(value, fallback) {
  const text = String(value || '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80)
  return text || fallback
}

export function mediaTimestamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0')
  return String(date.getFullYear()) + pad(date.getMonth() + 1) + pad(date.getDate()) +
    '-' + pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds())
}

export function resolveClawDownloadUrl(item, base, makeError) {
  const media = (item && item.media) || {}
  const full = typeof media.full_url === 'string' ? media.full_url.trim() : ''
  if (full) return full
  const param = typeof media.encrypt_query_param === 'string' ? media.encrypt_query_param.trim() : ''
  if (param) return cdnBase(base) + '/download?encrypted_query_param=' + encodeURIComponent(param)
  const legacy = typeof item.url === 'string' ? item.url.trim() : ''
  if (legacy) return legacy
  throw makeError()
}

export async function readLimitedBody(response, maxBytes, makeTooLargeError) {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) throw makeTooLargeError(true)
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > maxBytes) throw makeTooLargeError(false)
    return buffer
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    const chunk = Buffer.from(value)
    total += chunk.length
    if (total > maxBytes) {
      try { await reader.cancel() } catch { /* best effort */ }
      throw makeTooLargeError(true)
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export function writeUniqueBytes(dir, buildPath, bytes, makeConflictError) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (let index = 1; index <= 1000; index += 1) {
    const file = join(dir, buildPath(index))
    try {
      const fd = openSync(file, 'wx', 0o600)
      try { writeSync(fd, bytes) } finally { closeSync(fd) }
      return file
    } catch (error) {
      if (error && error.code === 'EEXIST') continue
      throw error
    }
  }
  throw makeConflictError()
}

export async function uploadClawMedia({
  baseUrl,
  cdnBaseUrl,
  headers,
  baseInfo,
  toUserId,
  buffer,
  signal,
  log,
  fetchImpl = fetch,
  mediaType,
  kind,
  label,
  errorCode,
  ErrorClass,
  aesEcbPaddedSize,
  encryptAesEcb,
  readErrorBody = false,
}: Record<string, any> = {}) {
  if (!baseUrl) throw new ErrorClass('微信 Claw 未登录', errorCode, '未登录')
  if (!toUserId) throw new ErrorClass('微信 Claw 缺少回复目标', errorCode, '缺少回复目标')
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw new ErrorClass(label + '为空', errorCode, label + '为空')
  }
  const key = randomBytes(16)
  const filekey = randomBytes(16).toString('hex')
  const rawsize = buffer.length
  const filesize = aesEcbPaddedSize(rawsize)
  let start
  try {
    start = await requestJson(String(baseUrl).replace(/\/$/, '') + '/ilink/bot/getuploadurl', {
      method: 'POST',
      headers,
      body: {
        filekey,
        media_type: mediaType,
        to_user_id: toUserId,
        rawsize,
        rawfilemd5: createHash('md5').update(buffer).digest('hex'),
        filesize,
        no_need_thumb: true,
        aeskey: key.toString('hex'),
        base_info: baseInfo || {},
      },
      signal,
      timeoutMs: 20000,
    })
  } catch (error) {
    throw new ErrorClass('获取' + label + '上传地址失败', errorCode, error && error.message ? error.message : '上传地址失败')
  }
  if (start && typeof start.ret === 'number' && start.ret !== 0) {
    throw new ErrorClass('获取' + label + '上传地址失败', errorCode, 'ret=' + start.ret)
  }
  const fullUrl = typeof start.upload_full_url === 'string' ? start.upload_full_url.trim() : ''
  const param = typeof start.upload_param === 'string' ? start.upload_param.trim() : ''
  if (!fullUrl && !param) {
    throw new ErrorClass('获取' + label + '上传地址失败', errorCode, '响应没有 upload_full_url/upload_param')
  }
  const url = fullUrl || (cdnBase(cdnBaseUrl) + '/upload?encrypted_query_param=' + encodeURIComponent(param) + '&filekey=' + encodeURIComponent(filekey))
  const ciphertext = encryptAesEcb(buffer, key)
  let lastError
  for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt += 1) {
    let response
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: ciphertext,
        signal: abortFor(signal, UPLOAD_TIMEOUT_MS),
      })
    } catch (error) {
      if (error && error.name === 'AbortError') throw error
      lastError = error
      if (log) log('warn', '[claw outbound] ' + kind + ' upload attempt ' + attempt + ' failed: ' + (error && error.message ? error.message : error))
      continue
    }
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
      lastError = new Error('CDN 没有返回 x-encrypted-param')
      if (log) log('warn', '[claw outbound] ' + kind + ' upload returned no x-encrypted-param')
      continue
    }
    let body = ''
    if (readErrorBody) {
      try { body = await response.text() } catch { /* keep empty body */ }
    }
    const detail = body || ('HTTP ' + response.status)
    if (response.status >= 400 && response.status < 500) {
      throw new ErrorClass(label + '上传被拒绝', errorCode, detail)
    }
    lastError = new Error(detail)
    if (log) log('warn', '[claw outbound] ' + kind + ' upload attempt ' + attempt + ' got HTTP ' + response.status)
  }
  throw new ErrorClass(label + '上传失败', errorCode, lastError && lastError.message ? lastError.message : '上传失败')
}
