// Append-only Router/Advisor context log for reflection review.
// One JSON object per line under stateDir/logs/YYYY-MM-DD/role-context.jsonl.
// Write order: build -> truncate -> redact -> hash -> append. Write failures
// never affect the control plane.
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { appendDailyLog, dailyLogFile, listDailyLogFiles, pruneDailyLogs, utcDayOf } from './shared/daily-log.ts'
import { redactSecrets } from './shared/text.ts'

export const ROLE_CONTEXT_MAX_BYTES = 32 * 1024
export const ROLE_CONTEXT_RETENTION_DAYS = 14
export const ROLE_CONTEXT_FILE = 'role-context.jsonl'

const lastPrune = new Map()

const sha = value => createHash('sha256').update(JSON.stringify(value === undefined ? null : value)).digest('hex').slice(0, 16)

const redactText = value => redactSecrets(value, { replacement: '***' })

function redactDeep(value) {
  if (typeof value === 'string') return redactText(value)
  if (Array.isArray(value)) return value.map(redactDeep)
  if (!value || typeof value !== 'object') return value
  const out: Record<string, any> = {}
  for (const [key, item] of Object.entries<any>(value)) {
    out[key] = /token|secret|password|passwd|api[_-]?key|cookie|authorization/i.test(key) ? '***' : redactDeep(item)
  }
  return out
}

function truncateDeep(value, maxString, state) {
  if (typeof value === 'string') {
    const chars = [...value]
    if (chars.length <= maxString) return value
    state.truncated = true
    return chars.slice(0, maxString).join('') + '…'
  }
  if (Array.isArray(value)) return value.map(item => truncateDeep(item, maxString, state))
  if (!value || typeof value !== 'object') return value
  const out: Record<string, any> = {}
  for (const [key, item] of Object.entries<any>(value)) out[key] = truncateDeep(item, maxString, state)
  return out
}

export const roleContextFile = (stateDir, at = Date.now()) => dailyLogFile(stateDir, ROLE_CONTEXT_FILE, at)

export function pruneRoleContextFiles(stateDir, { retentionDays = ROLE_CONTEXT_RETENTION_DAYS, now = Date.now(), log = console.warn }: Record<string, any> = {}) {
  return pruneDailyLogs(stateDir, {
    name: ROLE_CONTEXT_FILE,
    retentionDays,
    now,
    log: (_level, message) => { try { log(message) } catch {} },
  })
}

export function prepareRoleContext(record: Record<string, any> = {}, { maxBytes = ROLE_CONTEXT_MAX_BYTES }: Record<string, any> = {}) {
  const state = { truncated: false }
  const at = record.at === undefined ? Date.now() : record.at
  const rawInput = truncateDeep(record.input === undefined ? null : record.input, 12000, state)
  const rawOutput = truncateDeep(record.output === undefined ? null : record.output, 12000, state)
  const input = redactDeep(rawInput)
  const output = redactDeep(rawOutput)
  const prepared = {
    at: new Date(Number(at) || Date.now()).toISOString(),
    role: record.role === 'router' ? 'router' : 'advisor',
    ticketId: record.ticketId ? String(record.ticketId) : '',
    phase: record.phase ? String(record.phase) : '',
    model: record.model ? String(record.model) : '',
    durationMs: Number.isFinite(record.durationMs) ? Math.max(0, Math.round(record.durationMs)) : 0,
    attempt: Number.isInteger(record.attempt) && record.attempt > 0 ? record.attempt : 1,
    degraded: record.degraded === true,
    error: record.error ? redactText(String(record.error)) : null,
    input,
    output,
    inputHash: sha(input),
    outputHash: sha(output),
    truncated: state.truncated,
  }
  if (Buffer.byteLength(JSON.stringify(prepared), 'utf8') > maxBytes) {
    prepared.truncated = true
    prepared.input = truncateDeep(prepared.input, 4000, state)
    prepared.output = truncateDeep(prepared.output, 4000, state)
    prepared.inputHash = sha(prepared.input)
    prepared.outputHash = sha(prepared.output)
  }
  return prepared
}

export function appendRoleContext(stateDir, record: Record<string, any> = {}, { maxBytes = ROLE_CONTEXT_MAX_BYTES, retentionDays = ROLE_CONTEXT_RETENTION_DAYS, now = Date.now() }: Record<string, any> = {}) {
  const prepared = prepareRoleContext(record, { maxBytes })
  const dir = String(stateDir)
  appendDailyLog(dir, ROLE_CONTEXT_FILE, prepared, { at: prepared.at })
  const day = utcDayOf(now)
  if (lastPrune.get(dir) !== day) {
    lastPrune.set(dir, day)
    try { pruneRoleContextFiles(dir, { retentionDays, now }) } catch {}
  }
  return prepared
}

/** Fire-and-forget: callers must never await or fail because of logging. */
export function appendRoleContextAsync(stateDir, record: Record<string, any> = {}, options: Record<string, any> = {}) {
  try { return appendRoleContext(stateDir, record, options) } catch (error) {
    try { (options.log || console.warn)('role-context write failed: ' + String(error && error.message ? error.message : error)) } catch {}
    return null
  }
}

function readEntries(stateDir) {
  const entries = []
  for (const { path: file } of listDailyLogFiles(stateDir, ROLE_CONTEXT_FILE)) {
    let raw
    try { raw = readFileSync(file, 'utf8') } catch { continue }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try { entries.push(JSON.parse(line)) } catch {}
    }
  }
  return entries
}

function clipValue(value, max) {
  if (value === undefined || value === null) return null
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (text.length <= max) return text
  return text.slice(0, Math.max(0, max)) + '…'
}

/** Keep metadata and a readable output summary for one oversized entry. */
function compactRoleEntry(entry, maxChars) {
  const metadata = {
    at: entry.at, role: entry.role, ticketId: entry.ticketId, phase: entry.phase,
    model: entry.model, durationMs: entry.durationMs, attempt: entry.attempt,
    degraded: entry.degraded, error: entry.error,
    inputHash: entry.inputHash, outputHash: entry.outputHash,
  }
  const overhead = JSON.stringify({ ...metadata, input: null, output: null, truncated: true }).length
  if (overhead > maxChars) return null
  // Prefer structured output.parsed over giant raw JSON/system-prompt blobs when compacting.
  const compactInputSource = entry.input && typeof entry.input === 'object' && !Array.isArray(entry.input) && typeof entry.input.prompt === 'string'
    ? { ...entry.input, prompt: clipValue(entry.input.prompt, 400) }
    : entry.input
  const compactOutputSource = entry.output && typeof entry.output === 'object' && !Array.isArray(entry.output) && entry.output.parsed != null
    ? { parsed: entry.output.parsed, ...(entry.output.usage ? { usage: entry.output.usage } : {}) }
    : entry.output
  let cap = Math.max(0, Math.min(8000, maxChars - overhead - 32))
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const outputCap = Math.max(0, Math.min(cap, 4000))
    const inputCap = Math.max(0, Math.min(cap, 1200))
    const compact = {
      ...metadata,
      input: clipValue(compactInputSource, inputCap),
      output: clipValue(compactOutputSource, outputCap),
      truncated: true,
    }
    if (JSON.stringify(compact).length <= maxChars) return compact
    cap = Math.floor(cap / 2)
  }
  return null
}

function summarizeRoleEntryForReflection(entry) {
  if (!entry || typeof entry !== 'object') return entry
  const next = { ...entry }
  if (entry.input && typeof entry.input === 'object' && !Array.isArray(entry.input) && typeof entry.input.prompt === 'string' && entry.input.prompt.length > 400) {
    next.input = { ...entry.input, prompt: clipValue(entry.input.prompt, 400) }
    next.truncated = true
  }
  if (entry.output && typeof entry.output === 'object' && !Array.isArray(entry.output) && entry.output.parsed != null && typeof entry.output.raw === 'string' && entry.output.raw.length > 400) {
    next.output = { parsed: entry.output.parsed, raw: clipValue(entry.output.raw, 200), ...(entry.output.usage ? { usage: entry.output.usage } : {}) }
    next.truncated = true
  }
  return next
}

export function readRoleContext(stateDir, { role, since, before, ticketId, limit = 20, maxChars = 20000, compact = false, now = Date.now() }: Record<string, any> = {}) {
  const wantedRole = role === 'router' || role === 'advisor' ? role : 'advisor'
  const lim = Math.max(1, Math.min(100, Number.isSafeInteger(Number(limit)) ? Number(limit) : 20))
  const budget = Math.max(1, Math.min(100000, Number.isFinite(Number(maxChars)) ? Number(maxChars) : 20000))
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  let cutoff = nowMs - ROLE_CONTEXT_RETENTION_DAYS * 24 * 60 * 60 * 1000
  if (typeof since === 'number' && Number.isFinite(since)) {
    // Support both relative days (small positive numbers like 1, 7) and epoch ms (>= 1e11).
    cutoff = since >= 1e11 ? since : nowMs - since * 24 * 60 * 60 * 1000
  } else if (typeof since === 'string' && since.trim()) {
    const parsed = Date.parse(since)
    if (Number.isFinite(parsed)) cutoff = parsed
  }
  let upper = null
  if (typeof before === 'number' && Number.isFinite(before)) {
    upper = before
  } else if (typeof before === 'string' && before.trim()) {
    const parsed = Date.parse(before)
    if (Number.isFinite(parsed)) upper = parsed
  }
  const matching = readEntries(stateDir)
    .filter(entry => entry && entry.role === wantedRole)
    .filter(entry => !ticketId || String(entry.ticketId) === String(ticketId))
    .filter(entry => {
      const ts = Date.parse(entry.at)
      if (!Number.isFinite(ts) || ts < cutoff) return false
      if (upper !== null && ts >= upper) return false
      return true
    })
    // Newest first so limit/budget truncation keeps the most recent window entries
    // instead of returning days-old records and dropping today's activity.
    .sort((left, right) => Date.parse(right.at) - Date.parse(left.at))
  const total = matching.length
  const entries = []
  let used = 0
  let dropped = 0
  let truncatedEntries = 0
  for (const rawEntry of matching) {
    if (entries.length >= lim) { dropped += 1; continue }
    const entry = compact ? summarizeRoleEntryForReflection(rawEntry) : rawEntry
    const remaining = budget - used
    const encoded = JSON.stringify(entry)
    if (encoded.length <= remaining) {
      entries.push(entry)
      used += encoded.length
      continue
    }
    const compacted = compactRoleEntry(entry, remaining)
    if (!compacted) { dropped += 1; continue }
    entries.push(compacted)
    used += JSON.stringify(compacted).length
    truncatedEntries += 1
  }
  const truncatedCount = truncatedEntries + dropped
  const oldestReturnedAt = entries.length ? entries[entries.length - 1].at : null
  const nextBefore = dropped > 0 && oldestReturnedAt ? oldestReturnedAt : null
  const samplingRatio = total > 0 ? Number((entries.length / total).toFixed(4)) : 1
  return {
    role: wantedRole, total, returned: entries.length, kept: entries.length,
    appliedSince: new Date(cutoff).toISOString(),
    ...(upper !== null ? { appliedBefore: new Date(upper).toISOString() } : {}),
    nextBefore,
    sampled: dropped > 0,
    samplingRatio,
    truncatedCount, truncatedEntries, dropped,
    truncated: truncatedCount > 0, maxChars: budget, entries,
  }
}
