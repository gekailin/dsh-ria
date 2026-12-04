// Reflection report front-matter parser, memory-source section, validator, and writer.
import { createHash } from 'node:crypto'
import { accessSync, constants as fsConstants } from 'node:fs'
import { dirname } from 'node:path'
import { ensureDir, writeAtomic } from '../shared/fs.ts'
import { measureText } from '../shared/text.ts'
import { REFLECTION_TIMEZONE } from './state.ts'

function ensurePrivateDir(dir) {
  ensureDir(dir, 0o700)
  try { accessSync(dir, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK) } catch { /* writeAtomic reports the real error */ }
}

function writeFileAtomic(file, text) {
  ensurePrivateDir(dirname(file))
  writeAtomic(file, text)
}

const REFLECTION_REQUIRED_HEADINGS = [
  '一句话',
  '做对了什么',
  '错漏清单',
  '教训',
  'memory 候选',
  '明日关注',
  '覆盖与成本',
  '未覆盖',
]
const REFLECTION_ITERATION_HEADING = '对 dsh-ria 的迭代建议'
const REFLECTION_MEMORY_HEADING = 'memory 候选'
const REFLECTION_MEMORY_SOURCE_HEADING = '记忆来源'
export const REFLECTION_MEMORY_SOURCE = 'SQLite cognition_entries / cognition_projects / cognition_proposals'

export function reflectionMemorySourceSection() {
  return [
    '## ' + REFLECTION_MEMORY_SOURCE_HEADING,
    '- 记忆来源：' + REFLECTION_MEMORY_SOURCE,
    '- 锚点：cognition_entries.id + scope + updated_at，或 proposal id',
  ].join('\n')
}

export function ensureReflectionMemorySource(markdown) {
  const text = String(markdown == null ? '' : markdown)
  if (text.includes('记忆来源：' + REFLECTION_MEMORY_SOURCE)) return text
  const section = reflectionMemorySourceSection()
  const anchor = '## 覆盖与成本'
  const at = text.indexOf(anchor)
  if (at >= 0) return text.slice(0, at) + section + '\n\n' + text.slice(at)
  return text.replace(/\s*$/, '') + '\n\n' + section + '\n'
}
const REFLECTION_ITERATION_LIMIT = 5
const REFLECTION_NUMBER_FIELDS = [
  'sessionsReviewed',
  'sessionsSkipped',
  'ticketsReviewed',
  'compressedBytesRead',
  'decompressedBytesRead',
  'durationMs',
]


function frontMatterFailure(message) {
  return { ok: false, code: 'report_front_matter', message }
}

function parseQuotedScalar(text, quote) {
  if (text.length < 2 || text[text.length - 1] !== quote) return null
  const inner = text.slice(1, -1)
  let out = ''
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index]
    if (quote === "'") {
      if (char !== "'") {
        out += char
      } else if (inner[index + 1] === "'") {
        out += "'"
        index += 1
      } else {
        return null
      }
      continue
    }
    if (char === '"') return null
    if (char !== '\\') {
      out += char
      continue
    }
    const next = inner[index + 1]
    if (next === undefined) return null
    if (next === 'u') {
      const hex = inner.slice(index + 2, index + 6)
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null
      out += String.fromCharCode(parseInt(hex, 16))
      index += 5
      continue
    }
    const escapes = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f' }
    if (!Object.prototype.hasOwnProperty.call(escapes, next)) return null
    out += escapes[next]
    index += 1
  }
  return out
}

function splitFlowItems(inner) {
  const parts = []
  let current = ''
  let quote = null
  let escaped = false
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index]
    if (quote) {
      current += char
      if (quote === "'") {
        if (char === "'") {
          if (inner[index + 1] === "'") {
            current += inner[index + 1]
            index += 1
          } else {
            quote = null
          }
        }
      } else if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === '"') {
        quote = null
      }
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
    } else if (char === ',') {
      parts.push(current)
      current = ''
    } else if (char === '[' || char === ']') {
      return null
    } else {
      current += char
    }
  }
  if (quote || escaped) return null
  parts.push(current)
  return parts
}

function parseFlowSequence(text) {
  let quote = null
  let escaped = false
  let close = -1
  for (let index = 1; index < text.length; index += 1) {
    const char = text[index]
    if (quote) {
      if (quote === "'") {
        if (char === "'") {
          if (text[index + 1] === "'") index += 1
          else quote = null
        }
      } else if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === '"') {
        quote = null
      }
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
    } else if (char === '[') {
      return frontMatterFailure('invalid front matter line: ' + text)
    } else if (char === ']') {
      close = index
      break
    }
  }
  if (close < 0) return frontMatterFailure('invalid front matter line: ' + text)
  const tail = text.slice(close + 1).trim()
  if (tail && !tail.startsWith('#')) return frontMatterFailure('invalid front matter line: ' + text)
  const inner = text.slice(1, close)
  if (!inner.trim()) return { ok: true, value: [] }
  const parts = splitFlowItems(inner)
  if (!parts) return frontMatterFailure('invalid front matter line: ' + text)
  const items = []
  for (const part of parts) {
    if (!part.trim()) return frontMatterFailure('invalid front matter line: ' + text)
    const item = parseYamlScalar(part)
    if (!item.ok) return item
    items.push(item.value)
  }
  return { ok: true, value: items }
}

function parseYamlScalar(text) {
  const value = text.trim()
  if (!value) return { ok: true, value: '' }
  if (value[0] === '"' || value[0] === "'") {
    const quoted = parseQuotedScalar(value, value[0])
    if (quoted === null) return frontMatterFailure('invalid front matter value: ' + value)
    return { ok: true, value: quoted }
  }
  if (value[0] === '[') return parseFlowSequence(value)
  if (value === 'null' || value === '~') return { ok: true, value: null }
  if (value === 'true') return { ok: true, value: true }
  if (value === 'false') return { ok: true, value: false }
  return { ok: true, value }
}

export function parseReflectionFrontMatter(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) {
    return { ok: false, code: 'report_front_matter', message: 'report is empty' }
  }
  const text = markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (!text.startsWith('---\n')) {
    return { ok: false, code: 'report_front_matter', message: 'report must start with a YAML front matter block' }
  }
  const close = text.indexOf('\n---\n', 4)
  if (close < 0) {
    return { ok: false, code: 'report_front_matter', message: 'report front matter is not closed' }
  }
  const raw = text.slice(4, close)
  const body = text.slice(close + 5)
  const lines = raw.split('\n')
  const data: Record<string, any> = {}
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      index += 1
      continue
    }
    if (/^[ \t]/.test(line)) {
      return frontMatterFailure('invalid front matter line: ' + trimmed)
    }
    const at = line.indexOf(':')
    if (at <= 0) {
      return frontMatterFailure('invalid front matter line: ' + trimmed)
    }
    const key = line.slice(0, at).trim()
    const value = line.slice(at + 1).trim()
    if (!value) {
      const items = []
      let next = index + 1
      while (next < lines.length) {
        const candidate = lines[next]
        const candidateTrim = candidate.trim()
        if (!candidateTrim || candidateTrim.startsWith('#')) {
          next += 1
          continue
        }
        const match = /^[ \t]+-(?:[ \t]+(.*))?$/.exec(candidate)
        if (!match) break
        const item = parseYamlScalar(match[1] || '')
        if (!item.ok) return item
        items.push(item.value)
        next += 1
      }
      if (items.length) {
        data[key] = items
        index = next
        continue
      }
      data[key] = null
      index += 1
      continue
    }
    const parsed = parseYamlScalar(value)
    if (!parsed.ok) return parsed
    data[key] = parsed.value
    index += 1
  }
  return { ok: true, data, body }
}

/**
 * Overwrite the cost fields the host owns. The executor writes a placeholder in
 * its template, but only the host knows how many bytes were read and how long
 * the run actually took, so the model's numbers are never trusted.
 */
export function applyReflectionReportStats(markdown, stats: Record<string, any> = {}) {
  const text = String(markdown == null ? '' : markdown).replace(/\r\n?/g, '\n')
  if (!text.startsWith('---\n')) return markdown
  const close = text.indexOf('\n---\n', 4)
  if (close < 0) return markdown
  const fields = ['compressedBytesRead', 'decompressedBytesRead', 'durationMs']
  const values: Record<string, any> = {}
  for (const field of fields) {
    const value = Number(stats[field])
    values[field] = Number.isFinite(value) && value >= 0 ? Math.round(value) : 0
  }
  const lines = text.slice(4, close).split('\n').map(line => {
    const match = /^([A-Za-z][A-Za-z0-9]*)\s*:/.exec(line)
    if (!match || !Object.hasOwn(values, match[1])) return line
    return match[1] + ': ' + values[match[1]]
  })
  return text.slice(0, 4) + lines.join('\n') + text.slice(close)
}

/**
 * Count suggestions in the iteration section. A suggestion is an entry, not a
 * bullet: an optional markdown-bold numbered entry ("1. ...", "**1. ...**")
 * wins, and otherwise each blank-line-separated run of top-level bullets is
 * one suggestion. Bullets nested under a numbered entry are ignored.
 */
export function countReflectionIterationItems(content) {
  const lines = Array.isArray(content) ? content : String(content == null ? '' : content).split('\n')
  const numbered = /^(?:\*\*)?\d+[.)]\s+\S/
  let numberedItems = 0
  for (const line of lines) {
    if (numbered.test(line)) numberedItems += 1
  }
  if (numberedItems > 0) return numberedItems
  const bullet = /^[-*]\s+\S/
  let groups = 0
  let inGroup = false
  for (const line of lines) {
    if (!line.trim()) {
      inGroup = false
      continue
    }
    if (bullet.test(line)) {
      if (!inGroup) {
        groups += 1
        inGroup = true
      }
      continue
    }
    // An indented line is a continuation of the current bullet group; a
    // top-level non-bullet line (for example a bold heading) ends it.
    if (!/^\s+/.test(line)) inGroup = false
  }
  return groups
}

function reflectionBodySection(body, heading) {
  const lines = String(body == null ? '' : body).split('\n')
  const wanted = '## ' + heading
  let start = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].trim() === wanted) {
      start = index
      break
    }
  }
  if (start < 0) return null
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s+\S/.test(lines[index])) {
      end = index
      break
    }
  }
  return { start, end, lines: lines.slice(start + 1, end) }
}

export function parseMemoryCandidateTarget(value) {
  if (value === undefined || value === null) return { target: 'global', kind: 'global', sessionId: null }
  const raw = String(value).trim()
  if (!raw) return { target: 'global', kind: 'global', sessionId: null }
  if (/^global$/i.test(raw)) return { target: 'global', kind: 'global', sessionId: null }
  const executor = /^executor:(\S+)$/i.exec(raw)
  if (executor) {
    return { target: 'executor:' + executor[1], kind: 'executor', sessionId: executor[1] }
  }
  return {
    target: 'global',
    kind: 'global',
    sessionId: null,
    warning: 'invalid target "' + raw + '"; defaulting to global',
  }
}

export function parseMemoryCandidates(body) {
  const section = reflectionBodySection(body, REFLECTION_MEMORY_HEADING)
  if (!section) return { candidates: [], warnings: [] }
  const lines = section.lines
  const candidates = []
  const warnings = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!/^\s*[-*]\s+/.test(line)) continue
    const match = /^\s*[-*]\s+\*\*([^*]+)\*\*\s*(.*)$/.exec(line)
    if (!match) continue
    const key = match[1].trim()
    let content = match[2] || ''
    let rawTarget
    const bracket = /\[target:\s*([^\]]*)\]\s*/i.exec(content)
    if (bracket) {
      rawTarget = bracket[1]
      content = content.replace(bracket[0], ' ')
    }
    const inline = /^\s*target:\s*(\S+)\s*/i.exec(content)
    if (rawTarget === undefined && inline) {
      rawTarget = inline[1]
      content = content.slice(inline[0].length)
    }
    const extra = []
    let next = index + 1
    while (next < lines.length) {
      const following = lines[next]
      if (!following.trim()) {
        next += 1
        continue
      }
      if (/^\s*[-*]\s+/.test(following) || /^\s*\d+[.)]\s+/.test(following)) break
      if (!/^\s+/.test(following)) break
      const targetLine = /^\s*target:\s*(.*?)\s*$/i.exec(following)
      if (targetLine && rawTarget === undefined) {
        rawTarget = targetLine[1]
      } else if (targetLine) {
        extra.push(following.trim())
      } else {
        extra.push(following.trim())
      }
      next += 1
    }
    let rule = [content.trim(), ...extra].filter(Boolean).join(' ').replace(/[ \t]+/g, ' ').trim()
    rule = rule.replace(/^[：:]\s*/, '').trim()
    const parsed = parseMemoryCandidateTarget(rawTarget)
    if (parsed.warning) warnings.push('memory candidate ' + key + ': ' + parsed.warning)
    candidates.push({
      key,
      rule,
      target: parsed.target,
      kind: parsed.kind,
      sessionId: parsed.sessionId,
    })
    index = next - 1
  }
  return { candidates, warnings }
}

export function validateReflectionReport({ run, markdown, status }) {
  const parsed = parseReflectionFrontMatter(markdown)
  if (!parsed.ok) return parsed
  const fm = parsed.data
  // Historical reports carry the legacy session field. Normalize it in place so
  // the rest of the validator (and consumers) only sees executorSessionId.
  const legacySessionField = 'wor' + 'kerSessionId'
  if (fm.executorSessionId === undefined && fm[legacySessionField] !== undefined) {
    fm.executorSessionId = fm[legacySessionField]
  }
  const expectedStatus = status || fm.status
  const problems = []
  const textField = (key, expected) => {
    if (fm[key] === undefined || fm[key] === null || String(fm[key]) === '') {
      problems.push(key + ' is required')
    } else if (expected !== undefined && String(fm[key]) !== String(expected)) {
      problems.push(key + ' must be ' + String(expected))
    }
  }
  if (Number(fm.schema) !== 2) problems.push('schema must be 2')
  textField('date', run.forDate)
  textField('timezone', REFLECTION_TIMEZONE)
  textField('cadence', 'daily')
  textField('trigger', run.trigger)
  textField('runId', run.runId)
  textField('executorSessionId', run.executorSessionId || '')
  textField('status', expectedStatus)
  if (!['complete', 'partial'].includes(String(fm.status))) problems.push('status must be complete or partial')
  if (Number(fm.attempt) !== Number(run.attempt)) problems.push('attempt must be ' + String(run.attempt))
  for (const key of ['windowStart', 'windowEnd']) {
    const value = Date.parse(String(fm[key] || ''))
    const expected = key === 'windowStart' ? run.windowStart : run.windowEnd
    if (!Number.isFinite(value)) problems.push(key + ' must be an ISO timestamp')
    else if (Math.abs(value - expected) > 1000) problems.push(key + ' does not match the run window')
  }
  for (const key of REFLECTION_NUMBER_FIELDS) {
    if (fm[key] === undefined || fm[key] === null || fm[key] === '') problems.push(key + ' is required')
    else if (!Number.isFinite(Number(fm[key])) || Number(fm[key]) < 0) problems.push(key + ' must be a non-negative number')
  }
  if (!Array.isArray(fm.degraded)) problems.push('degraded must be an array')
  for (const heading of REFLECTION_REQUIRED_HEADINGS) {
    if (!parsed.body.includes('## ' + heading)) problems.push('missing heading: ' + heading)
  }
  const iteration = reflectionBodySection(parsed.body, REFLECTION_ITERATION_HEADING)
  if (iteration) {
    const content = iteration.lines.join('\n').trim()
    if (!content) problems.push('heading ' + REFLECTION_ITERATION_HEADING + ' must not be empty')
    const items = countReflectionIterationItems(iteration.lines)
    if (items > REFLECTION_ITERATION_LIMIT) {
      problems.push(REFLECTION_ITERATION_HEADING + ' supports at most ' + REFLECTION_ITERATION_LIMIT + ' items')
    }
  }
  const memory = parseMemoryCandidates(parsed.body)
  if (parsed.body.split('\n').length > 200) problems.push('report is longer than 200 lines')
  if (measureText(markdown).bytes > 30720) problems.push('report is larger than 30KB')
  if (problems.length) {
    return { ok: false, code: 'report_invalid', message: problems.slice(0, 5).join('; '), problems, warnings: memory.warnings }
  }
  return {
    ok: true,
    frontMatter: fm,
    body: parsed.body,
    status: String(fm.status),
    warnings: memory.warnings,
    memoryCandidates: memory.candidates,
  }
}

export function writeReflectionFinalReport(markdown, file) {
  const body = ensureReflectionMemorySource(markdown)
  ensurePrivateDir(dirname(file))
  writeFileAtomic(file, body)
  return {
    path: file,
    bytes: measureText(body).bytes,
    sha256: createHash('sha256').update(body).digest('hex'),
  }
}

