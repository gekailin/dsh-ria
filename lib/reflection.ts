// Read-only evidence tools for one daily-reflection run.
//
// A reflection executor gets these six tools only while it is bound to a run.
// Everything here is deliberately bounded: candidate sessions only, a window
// clipped to the run window, text budgets, and a single report file per run.

import { createHash, randomUUID } from 'node:crypto'
import { accessSync, closeSync, constants as fsConstants, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { lastTurnEnd } from './turn-end.ts'
import { isNoWorkOrderTicket } from './tickets.ts'
import { ensureDir, writeAtomic } from './shared/fs.ts'
import { clip, measureText, redactSecrets } from './shared/text.ts'
import { CognitionStore } from './roles/cognition.ts'
import { normalizeEvents } from './reflection/archive.ts'
import { ensureReflectionMemorySource, validateReflectionReport, writeReflectionFinalReport } from './reflection/report.ts'
import {
  isReflectionDate,
  reflectionsDir,
  reflectionRunsDir,
  reflectionManualPath,
  reflectionRunPath,
  reflectionDate,
  reflectionWindow,
  reflectionRunOrdinal,
  reflectionFileNames,
  reflectionPaths,
} from './reflection/state.ts'

export const REFLECTION_TOOLS = Object.freeze([
  'ria_reflect_status',
  'ria_reflect_read_tickets',
  'ria_reflect_read_sessions',
  'ria_reflect_read_session',
  'ria_reflect_read_context',
  'ria_reflect_read_role_context',
  'ria_reflect_read_sage_context',
  'ria_reflect_report',
])

export const REFLECTION_DEFAULTS = Object.freeze({
  summaryMessages: 50,
  fullMessages: 20,
  summaryChars: 10000,
  fullChars: 40000,
  maxMessages: 200,
  maxChars: 40000,
  maxRefs: 50,
  ticketChars: 500,
  reportBytes: 30 * 1024,
  memoryChars: 4096,
  outboxEntries: 50,
  deadlineMs: 15 * 60 * 1000,
})

const RUN_ID = /^[A-Za-z0-9._-]{1,124}$/
const REF = /^e(\d+)(?:-(\d+))?$/
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

export function charsOf(value) {
  return [...String(value == null ? '' : value)].length
}

export function clipChars(value, limit) {
  return clip(value, limit, '')
}

export function redact(value) {
  return redactSecrets(value, { replacement: '[redacted]' })
}

export function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => {
    if (!part || typeof part !== 'object') return ''
    if (part.type === 'text' || part.type === 'reasoning') return typeof part.text === 'string' ? part.text : ''
    if (part.type === 'image') return '[image]'
    if (part.type === 'file') return '[file' + (part.name ? ' ' + part.name : '') + ']'
    if (part.type === 'tool-call') return '[tool ' + (part.name || 'call') + ']'
    return ''
  }).filter(Boolean).join('\n')
}

export function eventTime(event) {
  if (!event || typeof event !== 'object') return undefined
  if (Number.isFinite(event.time)) return event.time
  if (Number.isFinite(event.at)) return event.at
  if (event.data && Number.isFinite(event.data.time)) return event.data.time
  return undefined
}

export function eventTurn(event) {
  if (!event || typeof event !== 'object') return undefined
  if (Number.isSafeInteger(event.turn)) return event.turn
  if (event.data && Number.isSafeInteger(event.data.turn)) return event.data.turn
  return undefined
}

function eventData(event) {
  return event && event.data && typeof event.data === 'object' ? event.data : {}
}

function contentText(part) {
  if (!part || typeof part !== 'object') return ''
  if (part.type === 'text' || part.type === 'reasoning') return typeof part.text === 'string' ? part.text : ''
  if (part.type === 'image') return '[image]'
  if (part.type === 'file') return '[file' + (part.name ? ' ' + part.name : '') + ']'
  return ''
}

export function assistantParts(event) {
  const data = eventData(event)
  const content = data.message && Array.isArray(data.message.content) ? data.message.content : (Array.isArray(data.content) ? data.content : [])
  return content.filter(part => part && typeof part === 'object')
}

export function toolResultInfo(event) {
  const data = eventData(event)
  const message = data.message && typeof data.message === 'object' ? data.message : {}
  const text = textOfContent(message.content !== undefined ? message.content : data.content)
  const error = Boolean(
    data.isError === true || message.isError === true ||
    (data.error && typeof data.error === 'object') ||
    (typeof data.error === 'string' && data.error.trim()) ||
    (data.status === 'error')
  )
  return { text, ok: !error, callId: String(data.toolCallId || data.callId || (message.source && message.source.callId) || '') }
}

export function toolCallInfo(event) {
  const data = eventData(event)
  return {
    callId: String(data.callId || ''),
    name: String(data.name || 'tool'),
    arguments: typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments === undefined ? {} : data.arguments),
  }
}

function previewOf(text) {
  return clipChars(String(text == null ? '' : text).replace(/\s+/g, ' ').trim(), 80)
}

function argumentPreview(argumentsText) {
  try {
    const value = JSON.parse(argumentsText)
    if (value && typeof value === 'object') {
      for (const key of ['description', 'goal', 'prompt', 'summary', 'file_path', 'path']) {
        if (typeof value[key] === 'string' && value[key].trim()) return value[key]
      }
      for (const item of Object.values<any>(value)) if (typeof item === 'string' && item.trim()) return item
    }
  } catch {
    // Arguments are often truncated or not JSON; the raw text is still useful.
  }
  return argumentsText
}

export function refOf(start, end = start) {
  return start === end ? 'e' + start : 'e' + start + '-' + end
}

export function parseRef(value) {
  const match = REF.exec(String(value || ''))
  if (!match) return undefined
  const start = Number(match[1])
  const end = match[2] === undefined ? start : Number(match[2])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) return undefined
  return { start, end, ref: refOf(start, end) }
}

function toMs(value) {
  if (Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed)) return parsed
  }
  return undefined
}

function iso(value) {
  return new Date(value).toISOString()
}

export function localDate(ms = Date.now()) {
  const date = new Date(ms)
  const pad = number => String(number).padStart(2, '0')
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
}

export function reflectionTitle(forDate, ordinal = 1) {
  if (!isReflectionDate(forDate)) {
    throw Object.assign(new Error('invalid reflection date: ' + forDate), { code: 'invalid_date' })
  }
  const nth = Number(ordinal)
  const suffix = Number.isSafeInteger(nth) && nth >= 2 ? '（第' + nth + '次）' : ''
  return '反思 ' + forDate + suffix
}

export function makeReflectionRun(input: Record<string, any> = {}, options: Record<string, any> = {}) {
  const stateDir = String(options.stateDir || '')
  if (!stateDir) throw new Error('stateDir is required')
  const createdAt = Number.isFinite(input.createdAt) ? input.createdAt : (options.now ? options.now() : Date.now())
  const forDate = String(input.forDate || reflectionDate(createdAt))
  if (!isReflectionDate(forDate)) {
    throw Object.assign(new Error('invalid reflection date: ' + forDate), { code: 'invalid_date' })
  }
  const ordinal = Number.isSafeInteger(input.ordinal) && input.ordinal > 0 ? input.ordinal : 1
  const runId = String(input.runId || ('refl-' + forDate.replace(/-/g, '') + '-' + randomUUID().replace(/-/g, '').slice(0, 6)))
  if (!RUN_ID.test(runId)) throw Object.assign(new Error('invalid reflection runId: ' + runId), { code: 'invalid_run' })
  const paths = reflectionPaths(stateDir, forDate, { runId })
  const dayStart = toMs(input.windowStart)
  const dayEnd = toMs(input.windowEnd)
  const start = Number.isFinite(dayStart) ? dayStart : Date.parse(forDate + 'T00:00:00+08:00')
  const end = Number.isFinite(dayEnd) ? dayEnd : start + 24 * 60 * 60 * 1000
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw Object.assign(new Error('invalid reflection window'), { code: 'invalid_window' })
  }
  const run = {
    schema: 1,
    runId,
    forDate,
    ordinal,
    title: String(input.title || reflectionTitle(forDate, ordinal)),
    trigger: String(input.trigger || 'manual'),
    attempt: Number.isSafeInteger(input.attempt) && input.attempt > 0 ? input.attempt : 1,
    status: String(input.status || 'starting'),
    windowStart: start,
    windowEnd: end,
    // How the window was derived, so a report can say why it covers more than a
    // day (missed runs) or less than the full gap (two-week cap).
    windowTruncatedByCap: input.windowTruncatedByCap === true,
    windowCapReason: input.windowCapReason ? String(input.windowCapReason) : null,
    windowSource: input.windowSource ? String(input.windowSource) : null,
    windowDataQuality: input.windowDataQuality ? String(input.windowDataQuality) : null,
    createdAt,
    dispatchedAt: Number.isFinite(input.dispatchedAt) ? input.dispatchedAt : null,
    deadlineAt: Number.isFinite(input.deadlineAt) ? input.deadlineAt : createdAt + REFLECTION_DEFAULTS.deadlineMs,
    // Historical reflection runs wrote the legacy session field; keep reading it.
    executorSessionId: input.executorSessionId
      ? String(input.executorSessionId)
      : (input['wor' + 'kerSessionId'] ? String(input['wor' + 'kerSessionId']) : null),
    candidates: Array.isArray(input.candidates) ? [...new Set(input.candidates.map(String).filter(Boolean))] : [],
    reportPartial: paths.draft,
    reportFinal: paths.final,
    attempts: Array.isArray(input.attempts) ? input.attempts.map(item => ({ ...item })) : [],
    error: input.error ? String(input.error) : null,
    intakeTicketId: input.intakeTicketId ? String(input.intakeTicketId) : null,
    intakeDisposition: input.intakeDisposition ? String(input.intakeDisposition) : null,
    stats: input.stats && typeof input.stats === 'object'
      ? { ...input.stats }
      : { compressedBytesRead: 0, decompressedBytesRead: 0, readCalls: 0 },
    refs: Object.create(null),
  }
  return run
}

export function runDirOf(run) {
  return dirname(run.reportPartial)
}

export function writeReflectionRun(run, stateDir) {
  const dir = join(stateDir, 'reflections', 'runs', run.runId)
  ensurePrivateDir(dir)
  const file = join(dir, 'run.json')
  writeFileAtomic(file, JSON.stringify(run, null, 2) + '\n')
  return file
}

function ensurePrivateDir(dir) {
  ensureDir(dir, 0o700)
  try { accessSync(dir, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK) } catch { /* writeAtomic reports the real error */ }
}

function writeFileAtomic(file, text) {
  ensurePrivateDir(dirname(file))
  writeAtomic(file, text)
}


function eventMatchesTime(event, from, to) {
  const at = eventTime(event)
  if (!Number.isFinite(at)) return false
  return at >= from && at < to
}

function resolveWindow(run, from, to, refs, mode, eventCount) {
  if (refs !== undefined && refs !== null) {
    if (from !== undefined || to !== undefined) return { error: 'refs cannot be combined with from/to' }
    return { kind: 'refs' }
  }
  const runFrom = Number.isFinite(run.windowStart) ? run.windowStart : -Infinity
  const runTo = Number.isFinite(run.windowEnd) ? run.windowEnd : Infinity
  if (from === undefined && to === undefined) {
    if (mode === 'full') return { error: 'full mode requires refs or from/to' }
    return { kind: 'time', from: runFrom, to: runTo }
  }
  const fromKind = from === undefined ? undefined : (typeof from === 'number' ? 'index' : (typeof from === 'string' ? 'time' : 'bad'))
  const toKind = to === undefined ? undefined : (typeof to === 'number' ? 'index' : (typeof to === 'string' ? 'time' : 'bad'))
  if (fromKind === 'bad' || toKind === 'bad') return { error: 'from/to must be ISO times or event indexes' }
  if (fromKind && toKind && fromKind !== toKind) return { error: 'from/to must use the same type' }
  const kind = fromKind || toKind
  if (kind === 'index') {
    const start = from === undefined ? 0 : Math.max(0, Math.min(eventCount, Math.trunc(from)))
    const end = to === undefined ? eventCount : Math.max(0, Math.min(eventCount, Math.trunc(to)))
    return { kind, from: start, to: end }
  }
  const startMs = from === undefined ? runFrom : toMs(from)
  const endMs = to === undefined ? runTo : toMs(to)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return { error: 'from/to must be valid ISO times with a timezone' }
  return { kind: 'time', from: Math.max(runFrom, startMs), to: Math.min(runTo, endMs) }
}

function windowView(spec, selected) {
  if (spec.kind === 'index') return { from: spec.from, to: spec.to }
  if (spec.kind === 'refs') {
    if (!selected.length) return { from: 0, to: 0 }
    return { from: selected[0].index, to: selected[selected.length - 1].index + 1 }
  }
  return { from: iso(spec.from), to: iso(spec.to) }
}

function selectEvents(events, spec, refs, seenRefs) {
  const indexed = events.map((event, index) => ({ event, index }))
  if (spec.kind === 'refs') {
    const ranges = []
    let bad = 0
    for (const value of refs) {
      const parsed = parseRef(value)
      if (!parsed) { bad += 1; continue }
      if (seenRefs && !seenRefs.has(parsed.ref)) { bad += 1; continue }
      ranges.push(parsed)
    }
    const chosen = indexed.filter(item => ranges.some(range => item.index >= range.start && item.index <= range.end))
    return { selected: chosen, skippedRefs: bad }
  }
  if (spec.kind === 'index') return { selected: indexed.filter(item => item.index >= spec.from && item.index < spec.to), skippedRefs: 0 }
  return { selected: indexed.filter(item => eventMatchesTime(item.event, spec.from, spec.to)), skippedRefs: 0 }
}

function countRaw(selected) {
  let toolCalls = 0
  let toolResults = 0
  let thoughts = 0
  for (const item of selected) {
    const type = item.event.type
    if (type === 'tool/call') toolCalls += 1
    else if (type === 'tool/result') toolResults += 1
    else if (type === 'assistant/message') {
      for (const part of assistantParts(item.event)) if (part.type === 'reasoning') thoughts += 1
    }
  }
  return { toolCalls, toolResults, thoughts }
}

// Host notices sometimes arrive as ordinary user/message events with
// source.kind="user" (for example the [Executor idle] wake-up), so the source
// kind alone cannot separate a real person from the host. These prefixes are
// the ones lib/index.js actually sends.
const HOST_INJECTED_PREFIXES = Object.freeze([
  '[Executor idle]',
  '[Task intake]',
  '[Queue ready]',
  '[Queue blocked]',
  'DSH 刚刚重启。',
  'SCHEDULE REMINDER',
])

function looksHostInjected(text) {
  const head = String(text == null ? '' : text).trimStart()
  return HOST_INJECTED_PREFIXES.some(prefix => head.startsWith(prefix))
}

function sourceOfUser(event) {
  const data = eventData(event)
  const source = data.source && typeof data.source === 'object' ? data.source : {}
  const kind = typeof source.kind === 'string' ? source.kind : ''
  const injected = Boolean(kind && kind !== 'user' && kind !== 'wechat') || looksHostInjected(textOfContent(data.content))
  return { sourceKind: kind || undefined, injected }
}

function pushToolEntries(entries, selected, omitted) {
  const calls = []
  const results = new Map()
  for (const item of selected) {
    if (item.event.type === 'tool/result') {
      const info = toolResultInfo(item.event)
      if (info.callId) results.set(info.callId, { ...info, index: item.index })
    }
  }
  const groups = new Map()
  for (const item of selected) {
    if (item.event.type !== 'tool/call') continue
    const info = toolCallInfo(item.event)
    const result = results.get(info.callId)
    const ok = result ? result.ok : true
    const turn = eventTurn(item.event)
    const key = String(turn) + '\u0000' + info.name + '\u0000' + String(ok)
    const argsText = info.arguments || ''
    const resultText = result ? result.text : ''
    const detail = argsText + (resultText ? '\n' + resultText : '')
    let group = groups.get(key)
    if (!group) {
      group = {
        start: item.index,
        end: result ? result.index : item.index,
        turn,
        name: info.name,
        ok,
        count: 1,
        chars: charsOf(detail),
        preview: previewOf(argumentPreview(argsText) || resultText),
      }
      groups.set(key, group)
    } else {
      group.end = Math.max(group.end, result ? result.index : item.index)
      group.count += 1
      group.chars += charsOf(detail)
      omitted.chars += charsOf(detail)
    }
  }
  for (const group of groups.values()) entries.push({ kind: 'tool', ...group })
}

function pushThinkingEntries(entries, selected, omitted) {
  for (const item of selected) {
    if (item.event.type !== 'assistant/message') continue
    const turn = eventTurn(item.event)
    for (const part of assistantParts(item.event)) {
      if (part.type !== 'reasoning') continue
      const text = String(part.text || '')
      if (!text.trim()) continue
      entries.push({
        kind: 'thinking',
        start: item.index,
        end: item.index,
        turn,
        count: 1,
        chars: charsOf(text),
        preview: previewOf(text),
        text,
      })
    }
  }
}

function sortAndMerge(entries, omitted) {
  entries.sort((a, b) => a.start - b.start || a.end - b.end)
  const merged = []
  for (const entry of entries) {
    const previous = merged[merged.length - 1]
    if (entry.kind === 'thinking' && previous && previous.kind === 'thinking') {
      previous.end = Math.max(previous.end, entry.end)
      previous.count += entry.count
      previous.chars += entry.chars
      omitted.chars += entry.chars
      continue
    }
    merged.push({ ...entry })
  }
  return merged
}

function makeSummaryEntries(selected, omitted) {
  const entries = []
  const lastAssistant = new Map()
  for (const item of selected) {
    const event = item.event
    const turn = eventTurn(event)
    if (event.type === 'user/message') {
      const data = eventData(event)
      const text = textOfContent(data.content).trim()
      if (!text) continue
      const source = sourceOfUser(event)
      entries.push({ kind: 'user', start: item.index, end: item.index, at: eventTime(event), turn, text, ...source })
    } else if (event.type === 'assistant/message') {
      const parts = assistantParts(event)
      const text = parts.filter(part => part.type === 'text').map(part => contentText(part)).join('\n').trim()
      if (text) lastAssistant.set(String(turn === undefined ? item.index : turn), { index: item.index, at: eventTime(event), turn, text })
    }
  }
  for (const value of lastAssistant.values()) {
    entries.push({ kind: 'assistant', start: value.index, end: value.index, at: value.at, turn: value.turn, text: value.text })
  }
  pushThinkingEntries(entries, selected, omitted)
  pushToolEntries(entries, selected, omitted)
  return sortAndMerge(entries, omitted)
}

function budgetText(value, limit, budget) {
  const text = String(value == null ? '' : value)
  if (budget.used >= budget.max) return { text: '', truncated: true }
  const allowed = Math.min(limit, budget.max - budget.used)
  const clipped = clipChars(text, allowed)
  budget.used += charsOf(clipped)
  if (clipped !== text) budget.truncated = true
  budget.omitted += charsOf(text) - charsOf(clipped)
  return { text: clipped, truncated: clipped !== text }
}

// tailTurns keeps the last N distinct turns. Events without a turn are kept
// from the first retained turn onward; when a log has no turn metadata at all,
// fall back to the last N events.
function tailTurnSelection(selected, count) {
  const ordered = selected.slice().sort((a, b) => a.index - b.index)
  const turns = []
  for (const item of ordered) {
    const turn = eventTurn(item.event)
    if (Number.isSafeInteger(turn) && !turns.includes(turn)) turns.push(turn)
  }
  if (turns.length) {
    const keep = new Set(turns.slice(-count))
    const first = ordered.find(item => keep.has(eventTurn(item.event)))
    return first ? ordered.filter(item => item.index >= first.index) : []
  }
  return ordered.slice(-count)
}

export function querySession(input) {
  const run = input.run
  const events = Array.isArray(input.events) ? input.events : []
  const seenRefs = input.seenRefs instanceof Set ? input.seenRefs : new Set()
  const mode = input.mode === 'full' ? 'full' : 'summary'
  const maxMessages = Math.max(1, Math.min(REFLECTION_DEFAULTS.maxMessages, Number(input.maxMessages) || (mode === 'full' ? REFLECTION_DEFAULTS.fullMessages : REFLECTION_DEFAULTS.summaryMessages)))
  const maxChars = Math.max(1, Math.min(REFLECTION_DEFAULTS.maxChars, Number(input.maxChars) || (mode === 'full' ? REFLECTION_DEFAULTS.fullChars : REFLECTION_DEFAULTS.summaryChars)))
  const refs = input.refs === undefined || input.refs === null ? undefined : input.refs
  if (refs !== undefined && (!Array.isArray(refs) || refs.length < 1 || refs.length > REFLECTION_DEFAULTS.maxRefs)) {
    return { ok: false, code: 'invalid_refs', message: 'refs must contain 1-50 refs', error: 'refs must contain 1-50 refs' }
  }
  if (refs !== undefined && refs.some(value => typeof value !== 'string')) {
    return { ok: false, code: 'invalid_refs', message: 'refs must be strings', error: 'refs must be strings' }
  }
  const tailTurns = input.tailTurns
  const tailMode = tailTurns !== undefined
  if (tailMode) {
    if (mode !== 'summary') return { ok: false, code: 'invalid_window', message: 'tailTurns only works with mode=summary', error: 'tailTurns only works with mode=summary' }
    if (refs !== undefined || input.from !== undefined || input.to !== undefined) {
      return { ok: false, code: 'invalid_window', message: 'tailTurns cannot be combined with refs or from/to', error: 'tailTurns cannot be combined with refs or from/to' }
    }
    if (!Number.isSafeInteger(tailTurns) || tailTurns < 1 || tailTurns > 50) {
      return { ok: false, code: 'invalid_window', message: 'tailTurns must be an integer between 1 and 50', error: 'tailTurns must be an integer between 1 and 50' }
    }
  }
  let spec
  let picked
  if (tailMode) {
    const runFrom = Number.isFinite(run.windowStart) ? run.windowStart : -Infinity
    const runTo = Number.isFinite(run.windowEnd) ? run.windowEnd : Infinity
    const inWindow = selectEvents(events, { kind: 'time', from: runFrom, to: runTo }, [], seenRefs).selected
    const selected = tailTurnSelection(inWindow, tailTurns)
    picked = { selected, skippedRefs: 0 }
    spec = selected.length
      ? { kind: 'index', from: selected[0].index, to: selected[selected.length - 1].index + 1 }
      : { kind: 'index', from: 0, to: 0 }
  } else {
    spec = resolveWindow(run, input.from, input.to, refs, mode, events.length)
    if (spec.error) return { ok: false, code: 'invalid_window', message: spec.error, error: spec.error }
    picked = selectEvents(events, spec, refs || [], seenRefs)
  }
  const selected = picked.selected
  const raw = countRaw(selected)
  const budget = { used: 0, max: maxChars, omitted: 0, truncated: false }
  const messages = []
  const omitted = { chars: 0 }
  let skippedRefs = picked.skippedRefs

  if (mode === 'summary') {
    const entries = makeSummaryEntries(selected, omitted)
    const pushSummaryEntry = entry => {
      if (messages.length >= maxMessages) { budget.truncated = true; omitted.chars += entry.chars || charsOf(entry.text); return false }
      if (entry.kind === 'tool' || entry.kind === 'thinking') {
        const preview = budgetText(entry.preview, 80, budget)
        if (!preview.text) { budget.truncated = true; omitted.chars += entry.chars; return false }
        const at = eventTime(selected.find(item => item.index === entry.start)?.event)
        const item: Record<string, any> = { ref: refOf(entry.start, entry.end), role: entry.kind === 'thinking' ? 'thinking' : 'tool', ...(at === undefined ? {} : { at }), ...(entry.turn === undefined ? {} : { turn: entry.turn }), brief: { chars: entry.chars, preview: preview.text } }
        if (entry.kind === 'tool') { item.brief.name = entry.name; item.brief.ok = entry.ok }
        if (entry.count > 1) item.brief.count = entry.count
        messages.push(item)
        seenRefs.add(item.ref)
      } else {
        const text = budgetText(entry.text, 1000, budget)
        if (!text.text) { budget.truncated = true; omitted.chars += entry.chars || charsOf(entry.text); return false }
        const item: Record<string, any> = { ref: refOf(entry.start, entry.end), role: entry.kind, ...(entry.at === undefined ? {} : { at: entry.at }), ...(entry.turn === undefined ? {} : { turn: entry.turn }), text: text.text }
        if (entry.kind === 'user') {
          if (entry.sourceKind) item.source = entry.sourceKind
          if (entry.injected) item.injected = true
        }
        messages.push(item)
        seenRefs.add(item.ref)
      }
      return true
    }
    if (tailMode) {
      // Latest-first with a fixed budget: spend it on the most recent entries,
      // then restore chronological order for the caller.
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const added = pushSummaryEntry(entries[index])
        if (!added) {
          if (messages.length >= maxMessages) {
            budget.truncated = true
            for (let rest = 0; rest < index; rest += 1) omitted.chars += entries[rest].chars || charsOf(entries[rest].text)
            break
          }
          if (budget.used >= budget.max) break
          continue
        }
        if (budget.used >= budget.max) {
          if (index > 0) budget.truncated = true
          break
        }
      }
      messages.reverse()
    } else {
      for (const entry of entries) {
        const added = pushSummaryEntry(entry)
        if (!added) {
          // A single long message may be clipped to its per-item limit; that
          // must not end the whole summary. Only an exhausted budget stops it.
          if (budget.used >= budget.max) break
          continue
        }
        if (budget.used >= budget.max) break
      }
    }
  } else {
    for (const item of selected) {
      if (messages.length >= maxMessages) { budget.truncated = true; break }
      const event = item.event
      const turn = eventTurn(event)
      const at = eventTime(event)
      const parts = []
      if (event.type === 'user/message') parts.push({ role: 'user', text: textOfContent(eventData(event).content) })
      else if (event.type === 'assistant/message') {
        for (const part of assistantParts(event)) {
          if (part.type === 'reasoning') parts.push({ role: 'thinking', text: part.text })
          else if (part.type === 'text') parts.push({ role: 'assistant', text: part.text })
        }
      } else if (event.type === 'tool/call') {
        const info = toolCallInfo(event)
        parts.push({ role: 'tool', text: info.name + ' ' + info.arguments })
      } else if (event.type === 'tool/result') {
        parts.push({ role: 'tool', text: toolResultInfo(event).text })
      }
      for (const part of parts) {
        if (messages.length >= maxMessages) { budget.truncated = true; break }
        const text = budgetText(part.text, 2000, budget)
        if (!text.text) { budget.truncated = true; break }
        const ref = refOf(item.index)
        messages.push({ ref, role: part.role, ...(at === undefined ? {} : { at }), ...(turn === undefined ? {} : { turn }), text: text.text, truncated: text.truncated })
        seenRefs.add(ref)
        // Per-item clipping is not budget exhaustion; keep returning events
        // until maxChars is actually used up.
        if (budget.used >= budget.max) break
      }
      if (budget.used >= budget.max) break
    }
  }

  const returnedMessages = messages.filter(item => item.role === 'user' || item.role === 'assistant').length
  const result: Record<string, any> = {
    ok: true,
    mode,
    messages,
    window: windowView(spec, selected),
    stats: {
      messages: returnedMessages,
      toolCalls: raw.toolCalls,
      toolResults: raw.toolResults,
      thoughts: raw.thoughts,
      omittedChars: Math.max(0, omitted.chars + budget.omitted),
    },
    corruptFrames: Number.isSafeInteger(input.corruptFrames) ? input.corruptFrames : 0,
    truncated: Boolean(budget.truncated || skippedRefs > 0),
    source: input.source || 'events',
  }
  const lastTurn = lastTurnEnd(events)
  if (lastTurn) result.lastTurn = lastTurn
  return result
}

export function reflectionStatusView(run, options: Record<string, any> = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const sessions = Array.isArray(options.sessions) ? options.sessions : []
  const byId = new Map(sessions.map(item => [String(item.sessionId), item]))
  const source = Array.isArray(options.candidates) ? options.candidates : null
  const candidates = source
    ? source.map(item => ({
        sessionId: String(item.sessionId),
        title: typeof item.title === 'string' ? item.title : '',
        running: Boolean(item.running),
        blank: Boolean(item.blank),
        ...(Number.isFinite(item.lastUsedAt) ? { lastUsedAt: item.lastUsedAt } : {}),
        ticketIds: Array.isArray(item.ticketIds) ? item.ticketIds.slice() : [],
      }))
    : (run.candidates || []).map(sessionId => {
        const item = byId.get(String(sessionId)) || {}
        return {
          sessionId: String(sessionId),
          title: typeof item.title === 'string' ? item.title : '',
          running: Boolean(item.running),
          blank: Boolean(item.blank),
          ...(Number.isFinite(item.lastUsedAt) ? { lastUsedAt: item.lastUsedAt } : {}),
          ticketIds: Array.isArray(item.ticketIds) ? item.ticketIds.slice() : [],
        }
      })
  return {
    runId: run.runId,
    forDate: run.forDate,
    ordinal: run.ordinal || 1,
    title: run.title || reflectionTitle(run.forDate, run.ordinal || 1),
    window: { from: iso(run.windowStart), to: iso(run.windowEnd) },
    deadlineAt: iso(run.deadlineAt),
    remainingMs: Math.max(0, run.deadlineAt - now),
    candidates,
    candidateTotal: Number.isSafeInteger(options.candidateTotal) ? options.candidateTotal : (run.candidates || []).length,
    candidatesTruncated: Boolean(options.candidatesTruncated),
    limits: {
      maxMessages: REFLECTION_DEFAULTS.maxMessages,
      maxChars: REFLECTION_DEFAULTS.maxChars,
      maxRefs: REFLECTION_DEFAULTS.maxRefs,
      reportBytes: REFLECTION_DEFAULTS.reportBytes,
      memoryChars: REFLECTION_DEFAULTS.memoryChars,
    },
    memoryChars: Number.isSafeInteger(options.memoryChars) ? options.memoryChars : 0,
    reportPath: run.reportPartial,
    draftPath: run.reportPartial,
    state: run.status,
  }
}

export function reportPathFor(run) {
  return run && typeof run.reportPartial === 'string' ? run.reportPartial : ''
}

export function writeReflectionReport(input) {
  const run = input.run
  if (!run) return { ok: false, code: 'run_closed', message: 'reflection run is not available', error: 'reflection run is not available' }
  if (run.status !== 'running') return { ok: false, code: 'run_closed', message: 'reflection run is not running', error: 'reflection run is not running' }
  const markdown = typeof input.markdown === 'string' ? input.markdown : ''
  if (!markdown.trim()) return { ok: false, code: 'report_empty', message: 'markdown must not be empty', error: 'markdown must not be empty' }
  if (input.status !== 'complete' && input.status !== 'partial') {
    return { ok: false, code: 'report_status_invalid', message: 'status must be complete or partial', error: 'status must be complete or partial' }
  }
  if (!input.counts || typeof input.counts !== 'object' || Array.isArray(input.counts)) {
    return { ok: false, code: 'report_counts_invalid', message: 'counts must be an object', error: 'counts must be an object' }
  }
  if (input.degraded !== undefined && (!Array.isArray(input.degraded) || input.degraded.some(item => typeof item !== 'string'))) {
    return { ok: false, code: 'report_degraded_invalid', message: 'degraded must be an array of strings', error: 'degraded must be an array of strings' }
  }
  const bytes = measureText(markdown).bytes
  if (bytes > REFLECTION_DEFAULTS.reportBytes) {
    return { ok: false, code: 'report_too_large', message: 'report exceeds ' + REFLECTION_DEFAULTS.reportBytes + ' bytes', error: 'report exceeds ' + REFLECTION_DEFAULTS.reportBytes + ' bytes' }
  }
  const file = reportPathFor(run)
  if (!file) return { ok: false, code: 'report_path_invalid', message: 'run has no report path', error: 'run has no report path' }
  const checked = validateReflectionReport({ run, markdown, status: input.status })
  if (!checked.ok) {
    const problems = Array.isArray(checked.problems) ? checked.problems : [checked.message]
    return { ...checked, error: checked.message, problems }
  }
  writeFileAtomic(file, markdown)
  const sha256 = createHash('sha256').update(markdown, 'utf8').digest('hex')
  return { ok: true, path: file, bytes, sha256 }
}

export function readMemoryContext(stateDir) {
  const cognition = new CognitionStore({ stateDir })
  try {
    const digest = cognition.chatDigest()
    const projects = cognition.listProjects({ status: 'active' })
    const parts = []
    if (digest.text) parts.push(digest.text)
    if (projects.length) parts.push(projects.map(project => '- ' + project.name + ' (' + project.projectId + ') | workspaces: ' + project.workspaces.join(', ') + ' | ' + project.overview).join('\n'))
    const text = parts.length
      ? parts.join('\n\n')
      : '（暂无记忆：SQLite cognition_entries 中没有 active user:preference/agreement，且没有 active 项目）'
    const redacted = redact(text)
    const clipped = clipChars(redacted, REFLECTION_DEFAULTS.memoryChars)
    return { text: clipped, bytes: measureText(clipped).bytes, truncated: charsOf(redacted) > REFLECTION_DEFAULTS.memoryChars }
  } finally {
    cognition.close()
  }
}

export function readOutboxContext(entries, run, options: Record<string, any> = {}) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter(entry => entry && (entry.status !== 'delivered' || (Number.isFinite(entry.createdAt) && entry.createdAt >= run.windowStart && entry.createdAt < run.windowEnd)))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
  const limit = REFLECTION_DEFAULTS.outboxEntries
  const selected = list.slice(0, limit)
  const lines = selected.map(entry => {
    const payload = entry.payload && typeof entry.payload === 'object' ? entry.payload : {}
    const bits = ['kind=' + entry.kind, 'status=' + entry.status, 'attempts=' + (entry.attempts || 0)]
    if (payload.ticketId) bits.push('ticketId=' + payload.ticketId)
    if (entry.lastError) bits.push('lastError=' + clipChars(String(entry.lastError), 200))
    if (payload.text) bits.push('text=' + clipChars(String(payload.text), 200))
    if (payload.note) bits.push('note=' + clipChars(String(payload.note), 200))
    return bits.join(' | ')
  })
  const text = redact(lines.join('\n'))
  return { text, bytes: measureText(text).bytes, truncated: list.length > limit }
}

export function ticketView(ticket, options: Record<string, any> = {}) {
  const limit = Number.isSafeInteger(options.limit) ? options.limit : REFLECTION_DEFAULTS.ticketChars
  const clip = value => clipChars(redact(value == null ? '' : String(value)), limit)
  if (options.detail !== 'full') {
    return {
      ticketId: ticket.ticketId,
      goal: clip(ticket.goal),
      status: ticket.status,
      ...(ticket.waitingOn ? { waitingOn: ticket.waitingOn } : {}),
      executor: ticket.executor || 'self',
      updatedAt: ticket.updatedAt,
    }
  }
  const checklist = Array.isArray(ticket.checklist)
    ? ticket.checklist.map(item => ({ text: clip(item && item.text ? item.text : ''), done: Boolean(item && item.done) }))
    : []
  return {
    ticketId: ticket.ticketId,
    goal: clip(ticket.goal),
    acceptance: clip(ticket.acceptance),
    executor: ticket.executor || 'self',
    status: ticket.status,
    noWorkOrder: isNoWorkOrderTicket(ticket),
    ...(ticket.waitingOn ? { waitingOn: ticket.waitingOn } : {}),
    ...(ticket.blockedReason ? { blockedReason: clip(ticket.blockedReason) } : {}),
    ...(ticket.attention ? { attention: ticket.attention } : {}),
    ...(ticket.parentTicketId ? { parentTicketId: ticket.parentTicketId } : {}),
    ...(Array.isArray(ticket.childTicketIds) && ticket.childTicketIds.length ? { childTicketIds: ticket.childTicketIds.slice() } : {}),
    ...(ticket.resolution ? { resolution: ticket.resolution } : {}),
    ...(ticket.failure ? { failure: ticket.failure } : {}),
    ...(ticket.archived ? { archived: true } : {}),
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    ...(ticket.closedAt ? { closedAt: ticket.closedAt } : {}),
    dependsOn: Array.isArray(ticket.dependsOn) ? ticket.dependsOn.slice() : [],
    checklist,
    progress: ticket.progress || (checklist.length ? checklist.filter(item => item.done).length + '/' + checklist.length : ''),
  }
}

export function insideWindow(ticket, run) {
  for (const value of [ticket.createdAt, ticket.updatedAt, ticket.closedAt]) {
    if (Number.isFinite(value) && value >= run.windowStart && value < run.windowEnd) return true
  }
  return false
}

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

export function isPrivateFile(file) {
  try { return (statSync(file).mode & 0o777) === 0o600 } catch { return false }
}


export { normalizeEvents, sessionArchiveInfo, readArchiveSession } from './reflection/archive.ts'
export {
  REFLECTION_TIMEZONE,
  REFLECTION_WATCH_TOPIC_ID,
  REFLECTION_LOCK_TTL_MS,
  REFLECTION_PHASES,
  reflectionsDir,
  reflectionStatePath,
  reflectionLockPath,
  reflectionRunsDir,
  reflectionRunPath,
  reflectionRunOrdinal,
  emptyReflectionState,
  deriveReflectionPhase,
  readReflectionState,
  writeReflectionState,
  readReflectionRun,
  readReflectionLock,
  acquireReflectionLock,
  writeReflectionLock,
  removeReflectionLock,
  reflectionDate,
  isReflectionDate,
  reflectionWindow,
  reflectionLookbackWindow,
  REFLECTION_WINDOW_MAX_MS,
  reflectionManualPath,
  reflectionReportPath,
  reflectionFileNames,
  reflectionPaths,
} from './reflection/state.ts'
export {
  REFLECTION_MEMORY_SOURCE,
  reflectionMemorySourceSection,
  ensureReflectionMemorySource,
  parseReflectionFrontMatter,
  applyReflectionReportStats,
  countReflectionIterationItems,
  parseMemoryCandidateTarget,
  parseMemoryCandidates,
  validateReflectionReport,
  writeReflectionFinalReport,
} from './reflection/report.ts'
export { reflectionInstruction } from './prompts/reflection.ts'

export function basenameOf(file) {
  return basename(file)
}
