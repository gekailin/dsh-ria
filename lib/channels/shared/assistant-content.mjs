// Shared assistant message text & local-image extraction helpers used by all
// chat channels (WeChat Web, WeChat Claw, QQ Bot).
import { readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute, resolve } from 'node:path'
import { imageMediaType } from '../../shared/text.mjs'

const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const MARKDOWN_IMAGE_RE = /!\[([^\]\n]*)\]\(\s*(<[^>\n]+>|[^)\n]+?)\s*\)/g

/** Pull only the assistant text blocks out of one committed session event. */
export function assistantText(event) {
  const content = event && event.data && event.data.message && event.data.message.content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string' && block.text.trim())
    .map(block => block.text)
    .join('\n')
}

function insideFence(text, index) {
  const before = text.slice(0, index)
  const fences = before.match(/^(?:```|~~~)/gm)
  return Boolean(fences && fences.length % 2 === 1)
}

function imageTarget(raw) {
  let target = String(raw || '').trim()
  if (target.startsWith('<') && target.endsWith('>')) return target.slice(1, -1).trim()
  target = target.replace(/\s+(?:"[^"]*"|'[^']*')$/, '').trim()
  return target
}

function localImage(raw, roots) {
  let target = String(raw || '').trim()
  try { target = decodeURIComponent(target) } catch { /* keep the literal path */ }
  if (!target || target.includes('\0')) return undefined
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith('/')) return undefined
  const candidates = isAbsolute(target) ? [target] : roots.map(root => resolve(root, target))
  for (const file of candidates) {
    try {
      const info = statSync(file)
      if (!info.isFile() || info.size <= 0 || info.size > MAX_IMAGE_BYTES) continue
      const buffer = readFileSync(file)
      const mime = imageMediaType(buffer)
      if (!mime) continue
      return { name: basename(file), buffer, mime, path: file }
    } catch {
      // Missing or unreadable candidates fall through; the caller keeps the text.
    }
  }
  return undefined
}

/** Split assistant text into sendable local images and the remaining text. */
export function extractAssistantImages(text, roots = []) {
  const value = String(text == null ? '' : text)
  const matches = [...value.matchAll(MARKDOWN_IMAGE_RE)]
  if (!matches.length) return { text: value, images: [] }
  let out = ''
  let cursor = 0
  const images = []
  for (const match of matches) {
    const raw = match[0]
    if (insideFence(value, match.index)) {
      out += value.slice(cursor, match.index + raw.length)
      cursor = match.index + raw.length
      continue
    }
    out += value.slice(cursor, match.index)
    const image = localImage(imageTarget(match[2]), roots)
    if (image) images.push(image)
    else out += raw
    cursor = match.index + raw.length
  }
  out += value.slice(cursor)
  if (!images.length) return { text: value, images: [] }
  out = out.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n').trim()
  return { text: out, images }
}
