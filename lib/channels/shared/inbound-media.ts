// Shared inbound media pruning & constants used by WeChat Web and Claw channels.
import { readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { imageMediaType } from '../../shared/text.ts'

export { imageMediaType }

export const DEFAULT_INBOUND_IMAGE_RETENTION_DAYS = 30
export const DEFAULT_INBOUND_IMAGE_MAX_FILES = 500
export const IMAGE_PLACEHOLDER = '（用户发来一张图片）'

/**
 * Remove old inbound media files. Keeps at most maxFiles and drops files older
 * than retentionDays. Pruning is best-effort: one unreadable file never blocks
 * the delivery that triggered it.
 */
export function pruneInboundImages(dir, {
  retentionDays = DEFAULT_INBOUND_IMAGE_RETENTION_DAYS,
  maxFiles = DEFAULT_INBOUND_IMAGE_MAX_FILES,
  now = Date.now(),
  log = () => {},
}: Record<string, any> = {}) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return { removed: 0, kept: 0 }
  }
  const files = []
  let removed = 0
  const maxAge = Math.max(0, Number(retentionDays) || 0) * 24 * 60 * 60 * 1000
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue
    const file = join(dir, entry.name)
    try {
      const info = statSync(file)
      if (maxAge > 0 && now - info.mtimeMs > maxAge) {
        unlinkSync(file)
        removed += 1
        continue
      }
      files.push({ file, mtimeMs: info.mtimeMs })
    } catch (error) {
      log('warn', 'could not inspect inbound image ' + file + ': ' + String(error && error.message ? error.message : error))
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const keep = Math.max(1, Number(maxFiles) || DEFAULT_INBOUND_IMAGE_MAX_FILES)
  for (const item of files.slice(keep)) {
    try {
      unlinkSync(item.file)
      removed += 1
    } catch (error) {
      log('warn', 'could not remove old inbound image ' + item.file + ': ' + String(error && error.message ? error.message : error))
    }
  }
  return { removed, kept: Math.min(files.length, keep) }
}
