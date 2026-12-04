// Shared pure helpers for Controller and its extracted domain modules.
import { randomUUID } from 'node:crypto'
import { resolve, sep } from 'node:path'
import { SENSITIVE_KEY, clipText, now, redactSecrets, text } from './shared.ts'
import { clip } from './prompts.ts'
import { isCoManaged } from '../roles/co-managed.ts'
import { ROLE_CHAT } from '../roles/roles.ts'
import { mergeTags, normalizeTags } from '../store/tags.ts'

export const ACTIVE = new Set(['intake', 'open', 'working', 'blocked', 'forked'])
export const TERMINAL = new Set(['done', 'failed', 'cancelled'])
export const TERMINAL_REPORT_STATUSES = new Set(['done', 'blocked', 'failed'])
export const DEFAULT_EXECUTOR_PRESET = 'ptc'
export const CHAT_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const CHAT_IMAGE_TOTAL_BYTES = 20 * 1024 * 1024
// Only a memory-safety backstop: the channel owns its own size limit. The
// current implementation reads the whole file into a Buffer before upload, so
// keep this high and surface the cap explicitly instead of silently reading 1GB+.
export const CHAT_FILE_HARD_MAX_BYTES = 1024 * 1024 * 1024

/** Sensitive path denylist for ria_chat_send_file. Returns a reason or ''. */
export function chatFileSensitiveReason(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  const name = (parts[parts.length - 1] || '').toLowerCase()
  if (parts.some(part => part.toLowerCase() === '.ssh')) return '路径包含 .ssh 目录'
  if (name === '.env' || name.startsWith('.env.') || name.endsWith('.env')) return '.env 文件'
  if (name.endsWith('.pem')) return '*.pem 文件'
  if (name.endsWith('.key')) return '*.key 文件'
  if (name.startsWith('id_rsa')) return 'id_rsa* 文件'
  if (name.startsWith('credentials')) return 'credentials* 文件'
  return ''
}

/** Normalize fs/channel failures to the reported per-path error codes. */
export function chatFileErrorMessage(error) {
  // ClawFileError keeps its human label in `message` and the channel's raw
  // response/body in `reason`; always surface the channel text verbatim.
  return String(error && (error.reason || error.message) || error)
}

export function chatFileErrorCode(error) {
  const code = String(error && error.code || '')
  if (code === 'EACCES' || code === 'EPERM') return 'permission_denied'
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'not_found'
  if (code === 'EISDIR') return 'invalid_path'
  if (code === 'WECHAT_PAUSED') return 'claw_paused'
  if (code === 'file_upload_failed' || code === 'file_send_failed') return 'upload_failed'
  if (/^[a-z][a-z0-9_]*$/.test(code)) return code
  return 'upload_failed'
}
export const STEER_MAX_DELIVERY_ATTEMPTS = 2
// A non-terminal ticket untouched for longer than this and with no open turn is
// reported as stale by ria_chat_status. Strictly greater: exactly 60m is not stale.
export const STALE_TICKET_MINUTES = 60
export const INBOX_DELIVERY_MODES = new Set(['immediate', 'pre-step', 'done-retry'])
// Ria-authored steering messages use this rpc namespace so settlement can
// distinguish a not-yet-consumed steer from ordinary user/forward input.
export const RIA_STEER_PREFIX = 'ria_steer_'
export const RIA_FORWARD_PREFIX = 'ria_forward_'
export const RIA_ANSWER_PREFIX = 'ria_answer_'
export const EXECUTOR_ROLE_NOTE_LIMIT = 120
// Budget for the whole Chat memory block: heading, disclaimer, digest and
// the truncation marker all count toward it. Counted in JS string units.
export const CHAT_MEMORY_NOTICE = '以下为长期记忆（所有 user:preference / user:agreement 的 active 条目，完整注入不截断），仅供参考。需要查询项目经验、历史认知或核对其它 scope 的条目时，请调用 ria_chat_cognition_search。'
// Maximum number of pending steering items merged into one pre-step host
// message. A larger backlog is drained at the following step boundaries.
export const STEER_PRE_STEP_BATCH_SIZE = 3

/**
 * Canonical title for a role session. Chat/Advisor/Sage are singletons;
 * Executors carry a monotonic sequence that is persisted in state.json and never
 * reused after a Executor is removed.
 *
 * Chat keeps the user-facing title `Ria`: the role id was renamed from
 * `chat`, the session title never changes. Sage's slow-brain session is
 * titled `Sage`. Both spellings of the Chat role id resolve to the same title.
 */
export const STANDARD_SESSION_PRESETS = new Set(['standard', 'ptc'])
export const SYSTEM_CWD_PREFIXES = ['/etc', '/usr', '/bin', '/sbin', '/boot', '/proc', '/sys', '/dev']

export function roleSessionTitle(kind, seq = 0) {
  const role = kind == null ? '' : String(kind)
  if (role === ROLE_CHAT) return 'Ria'
  if (role === 'advisor') return 'Ria Advisor'
  if (role === 'sage') return 'Sage'
  if (kind === 'reflection') return 'Ria Reflection Executor' + (Number.isSafeInteger(seq) && seq > 0 ? ' ' + seq : '')
  return 'Ria Executor' + (Number.isSafeInteger(seq) && seq > 0 ? ' ' + seq : '')
}

/**
 * The one place that turns a Executor type plus its persistent sequence into a
 * default Executor name. Creation and the startup title migration both call it,
 * and a missing executorLabel falls back to it, so a managed Executor can never
 * show a name that does not match its durable seq.
 */
export function roleExecutorTitle(executorType, seq = 0) {
  return roleSessionTitle(executorType === 'reflection' ? 'reflection' : 'executor', seq)
}

/**
 * Display name for an Executor row. The current Session title is the source of
 * truth; a persisted executorLabel is only a fallback when the host title is
 * missing (archived/unavailable session). Never renames anything.
 */
export function executorDisplayLabel(executor, currentTitle = '') {
  const live = text(currentTitle)
  if (live) return live
  const stored = text(executor && (executor.executorLabel || executor.title))
  if (stored) return stored
  return roleExecutorTitle(executor && executor.executorType, executor && executor.seq)
}


export const arrayOfText = value => Array.isArray(value)
  ? value.map(item => text(item)).filter(Boolean)
  : (text(value) ? [text(value)] : [])
export const newId = prefix => prefix + randomUUID()


// A message content block can be text, an attachment, or a tool call. Only text
// is useful to the Chat, which cannot open a file itself.
export function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => {
    if (!part || typeof part !== 'object') return ''
    if (part.type === 'text') return typeof part.text === 'string' ? part.text : ''
    if (part.type === 'image') return '[image]'
    if (part.type === 'file') return '[file' + (part.name ? ' ' + part.name : '') + ']'
    if (part.type === 'tool-call') return '[tool ' + (part.name || 'call') + ']'
    return ''
  }).filter(Boolean).join('\n')
}

// sessionController.events() returns { type: 'event', event } wire records;
// wait().output.records uses the same shape. Accept a bare event too.
export function eventOf(record) {
  if (!record || typeof record !== 'object') return null
  return record.type === 'event' && record.event && typeof record.event === 'object' ? record.event : record
}

export function messageOf(record) {
  const event = eventOf(record)
  if (!event) return null
  const data = event.data && typeof event.data === 'object' ? event.data : event
  let role
  let content
  if (event.type === 'user/message') {
    role = 'user'
    content = data.content
  } else if (event.type === 'assistant/message') {
    role = 'assistant'
    content = data.message && data.message.content ? data.message.content : data.content
  } else {
    return null
  }
  const body = contentText(content).trim()
  if (!body) return null
  return {
    role,
    text: body,
    seq: Number.isSafeInteger(event.seq) ? event.seq : undefined,
    at: Number.isSafeInteger(event.at) ? event.at : (Number.isSafeInteger(event.time) ? event.time : undefined),
  }
}

/**
 * Ticket kind out of meta. Only 'reflection' changes behaviour; any historical
 * value (including the removed 'answer') reads as a normal work ticket so old
 * state never hits a missing branch.
 */
export function ticketKind(meta) {
  return meta && meta.mode === 'reflection' ? 'reflection' : 'work'
}

export function assistantProse(record) {
  const event = eventOf(record)
  if (!event || event.type !== 'assistant/message') return ''
  const data = event.data && typeof event.data === 'object' ? event.data : event
  const content = data.message && data.message.content !== undefined ? data.message.content : data.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  if (content.some(part => part && part.type === 'tool-call')) return ''
  return content
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
    .trim()
}

export function assistantText(records) {
  const parts = []
  for (const record of Array.isArray(records) ? records : []) {
    const value = assistantProse(record)
    if (value) parts.push(value)
  }
  return parts.join('\n\n').trim()
}



/** Deep-scrub a value so an object summary cannot leak a credential by key. */
export function scrubValue(value, depth = 0) {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactSecrets(value)
  if (typeof value !== 'object') return value
  if (depth >= 4) return '[truncated]'
  if (Array.isArray(value)) return value.slice(0, 20).map(item => scrubValue(item, depth + 1))
  const out: Record<string, any> = {}
  let count = 0
  for (const [key, item] of Object.entries<any>(value)) {
    if (count >= 30) {
      out['…'] = '[truncated]'
      break
    }
    count += 1
    out[key] = SENSITIVE_KEY.test(key) ? '[redacted]' : scrubValue(item, depth + 1)
  }
  return out
}


/** Epoch milliseconds or an ISO 8601 string; undefined when absent, null when invalid. */
export function parseTimeArg(value) {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null
  const body = String(value).trim()
  if (!body) return undefined
  if (/^-?\d+$/.test(body)) return Number(body)
  const parsed = Date.parse(body)
  return Number.isFinite(parsed) ? parsed : null
}

export function eventTimeOf(event) {
  if (Number.isSafeInteger(event && event.time)) return event.time
  if (Number.isSafeInteger(event && event.at)) return event.at
  return undefined
}

export function eventDataOf(event) {
  return event && event.data && typeof event.data === 'object' ? event.data : {}
}

export function eventReasonText(reason) {
  if (reason === undefined || reason === null || reason === '') return 'unknown'
  if (typeof reason === 'string') return reason
  if (typeof reason !== 'object') return String(reason)
  const kind = reason.kind !== undefined ? reason.kind : (reason.type !== undefined ? reason.type : reason.reason)
  if (kind === undefined || kind === null) return 'unknown'
  if (typeof kind === 'object') return eventReasonText(kind)
  const inner = reason.reason && typeof reason.reason === 'object' ? '(' + eventReasonText(reason.reason) + ')' : ''
  return String(kind) + inner
}

export function eventOutcomeText(outcome) {
  if (typeof outcome === 'string') return outcome
  if (outcome && typeof outcome === 'object') {
    const kind = outcome.kind || outcome.outcome || outcome.decision
    if (typeof kind === 'string') {
      const detail = outcome.reason && typeof outcome.reason === 'string' ? '(' + outcome.reason + ')' : ''
      return kind + detail
    }
    return JSON.stringify(scrubValue(outcome))
  }
  return String(outcome === undefined || outcome === null ? 'unknown' : outcome)
}

export function eventErrorCode(data) {
  const error = data && data.error && typeof data.error === 'object' ? data.error : null
  if (error) {
    if (error.code) return String(error.code)
    if (error.name) return String(error.name)
    if (error.message) return String(error.message).split(/\r?\n/)[0]
  }
  if (data && data.code) return String(data.code)
  if (data && typeof data.error === 'string') return data.error
  return ''
}

// DSH appends one turn/end per turn with data.reason:
//   { kind: 'completed' } | { kind: 'blocked' } | { kind: 'max-tokens' }
//   | { kind: 'error', error: { message, code } }
//   | { kind: 'aborted', reason: { kind: 'user' | 'parent' | 'hook' | 'disposed' } }
// Only 'completed' is a normal end. Everything else ended the turn without the
// Executor finishing its ticket, so the ticket must be parked and reported.
export function turnEndKind(reason) {
  const kind = reason && typeof reason.kind === 'string' ? reason.kind.trim() : ''
  return kind || 'unknown'
}

export function turnEndDetail(reason, kind) {
  if (kind === 'error') {
    const raw = reason ? reason.error : undefined
    const code = raw && typeof raw === 'object' ? text(raw.code) : ''
    const message = raw && typeof raw === 'object' ? text(raw.message) : text(raw)
    return [code, message].filter(Boolean).join(': ') || 'unknown error'
  }
  // A raw error string may be very large (for example an upstream 413 body).
  // The settlement path stores it verbatim; display helpers use turnEndDetail.
  return turnEndDetailCompat(reason, kind)
}

export function turnEndRawError(reason) {
  const raw = reason && reason.error !== undefined ? reason.error : reason
  if (raw && typeof raw === 'object') {
    const code = raw.code !== undefined && raw.code !== null ? String(raw.code) : ''
    const message = raw.message !== undefined && raw.message !== null ? String(raw.message) : ''
    if (code || message) return [code, message].filter(Boolean).join(': ')
    try { return JSON.stringify(raw) } catch { return String(raw) }
  }
  return raw === undefined || raw === null ? 'unknown error' : String(raw)
}

export function turnEndDetailCompat(reason, kind) {
  if (kind === 'aborted') {
    const by = reason && reason.reason && typeof reason.reason === 'object' ? text(reason.reason.kind) : ''
    return by ? 'aborted(' + by + ')' : 'aborted'
  }
  const message = reason && typeof reason.message === 'string' ? text(reason.message) : ''
  return message ? kind + ': ' + message : kind
}

export function eventTypeMatches(type, patterns) {
  for (const pattern of patterns) {
    if (pattern.endsWith('/*')) {
      const prefix = pattern.slice(0, -1)
      if (type === pattern.slice(0, -2) || type.startsWith(prefix)) return true
    } else if (type === pattern) {
      return true
    }
  }
  return false
}

/** One review line per event; never expands tool arguments or message bodies. */
export function eventSummary(event, summaryChars) {
  const type = String(event && event.type ? event.type : '')
  const data = eventDataOf(event)
  let body
  if (type === 'turn/start') {
    body = 'turn ' + (data.turn === undefined ? '?' : String(data.turn))
  } else if (type === 'turn/end') {
    body = 'turn ' + (data.turn === undefined ? '?' : String(data.turn)) + ' end ' + eventReasonText(data.reason)
  } else if (type === 'approval/asked') {
    body = 'approval ' + (data.id === undefined ? '?' : String(data.id))
      + ' tool=' + (data.toolName === undefined ? '?' : String(data.toolName))
      + ' reason=' + (data.reason ? String(data.reason) : 'unspecified')
  } else if (type === 'approval/decided') {
    body = 'approval ' + (data.id === undefined ? '?' : String(data.id)) + ' outcome=' + eventOutcomeText(data.outcome)
  } else if (type === 'tool/call') {
    body = 'tool ' + (data.name === undefined ? '?' : String(data.name))
  } else if (type === 'tool/result') {
    const code = eventErrorCode(data)
    body = 'tool result ' + (code ? 'error:' + code : 'ok')
  } else if (type === 'command/run') {
    body = 'command ' + (data.name === undefined ? '?' : String(data.name))
    if (data.args !== undefined && data.args !== null && String(data.args)) body += ' ' + String(data.args)
  } else if (type === 'error' || /error/i.test(type)) {
    const firstLine = typeof data.message === 'string' ? data.message.split(/\r?\n/)[0] : ''
    body = 'error: ' + (eventErrorCode(data) || firstLine || type)
  } else {
    body = type
  }
  return clipText(redactSecrets(body), summaryChars)
}

export function normalizeTitle(value) {
  return String(value == null ? '' : value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[·•:：,，.。!！?？/\\_\-—–()（）\[\]【】{}<>《》"'“”‘’]+/g, '')
}

export function titleBigrams(value) {
  const chars = Array.from(value as string)
  const grams = new Map()
  for (let index = 0; index < chars.length - 1; index += 1) {
    const gram = chars[index] + chars[index + 1]
    grams.set(gram, (grams.get(gram) || 0) + 1)
  }
  return grams
}

export function titleDice(left, right) {
  if (!left || !right) return 0
  if (left === right) return 1
  const a = titleBigrams(left)
  const b = titleBigrams(right)
  if (a.size === 0 || b.size === 0) return 0
  let overlap = 0
  for (const [gram, count] of a) overlap += Math.min(count, b.get(gram) || 0)
  return (2 * overlap) / (left.length - 1 + right.length - 1)
}

export function titleScore(query, title) {
  const wanted = normalizeTitle(query)
  const value = normalizeTitle(title)
  if (!wanted || !value) return 0
  if (wanted === value) return 1
  if (value.includes(wanted)) {
    const slack = (value.length - wanted.length) / Math.max(value.length, 1)
    return 0.94 - 0.12 * slack
  }
  if (wanted.includes(value)) {
    const slack = (wanted.length - value.length) / Math.max(wanted.length, 1)
    return 0.88 - 0.12 * slack
  }
  return titleDice(wanted, value) * 0.8
}

export function containsPath(root, target) {
  if (!root || !target) return false
  const base = resolve(root)
  const value = resolve(target)
  return value === base || value.startsWith(base.endsWith(sep) ? base : base + sep)
}

/**
 * state control plane. The controller owns the Chat, Advisors and managed
 * Executors; Router logic lives here as ordinary methods so it stays
 * deterministic and testable. It never talks to the model itself.
 */
export const reportStatus = value => value && typeof value === 'object' ? String(value.status || '') : ''
export const nonEmptyText = value => typeof value === 'string' && value.trim() ? value.trim() : ''

/**
 * Pick the report a ticket view should show. Terminal tickets prefer the
 * latest report matching their own status, then the latest terminal report,
 * then the newest report (including cancelled / no terminal report).
 */
export function selectLatestReport(ticket, reports) {
  if (!ticket || !Array.isArray(reports) || reports.length === 0) return null
  const status = String(ticket.status || '')
  if (TERMINAL_REPORT_STATUSES.has(status)) {
    for (let index = reports.length - 1; index >= 0; index -= 1) {
      if (reportStatus(reports[index]) === status) return reports[index]
    }
    for (let index = reports.length - 1; index >= 0; index -= 1) {
      if (TERMINAL_REPORT_STATUSES.has(reportStatus(reports[index]))) return reports[index]
    }
  }
  return reports.at(-1) || null
}

/** Read-only status-specific summary for the ticket view. Never persisted. */
export function deriveTicketSummary(ticket, latestReport = null) {
  if (!ticket) return null
  const resolution = ticket.resolution && typeof ticket.resolution === 'object' ? ticket.resolution : {}
  const failure = ticket.failure && typeof ticket.failure === 'object' ? ticket.failure : {}
  const attention = ticket.attention && typeof ticket.attention === 'object' ? ticket.attention : {}
  const progress = ticket.progress && typeof ticket.progress === 'object' ? ticket.progress : {}
  const reportSummary = nonEmptyText(latestReport && latestReport.summary)
  let value = ''
  switch (String(ticket.status || '')) {
    case 'done': value = nonEmptyText(resolution.summary); break
    case 'cancelled': value = nonEmptyText(resolution.reason) || nonEmptyText(resolution.summary); break
    case 'failed': value = nonEmptyText(failure.message) || reportSummary; break
    case 'blocked': value = nonEmptyText(ticket.blockedReason) || nonEmptyText(attention.question) || reportSummary; break
    case 'working':
    case 'open': value = nonEmptyText(progress.lastPhase) || reportSummary; break
    default: value = ''
  }
  return value || null
}

