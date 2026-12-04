// Compact, user-facing ticket status notices.
//
// Full reports stay in the ticket/report store. Notifications carry only a
// ticket suffix, an enumerated status and a one-sentence summary so a channel
// cannot accidentally dump evidence, goals, file lists or code blocks.

import { clipNoticeHead, formatTicketRef, makeNotice, renderNotice } from './notice.ts'

export { formatTicketRef }

export const STATUS_NOTICE_PREFIX = '🔔 '
export const STATUS_NOTICE_MAX_CHARS = 120
export const STATUS_NOTICE_BLOCKED_MAX_CHARS = 240
export const STATUS_SUMMARY_MAX_CHARS = 30
export const STATUS_VALUES = Object.freeze(['done', 'blocked', 'failed', 'cancelled', 'working'])

const STATUS_SET = new Set(STATUS_VALUES)
const EMPTY_SUMMARY = '无摘要'
const ELLIPSIS = '…'

function oneLine(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
}

function clamp(value, max) {
  const chars = [...String(value)]
  if (chars.length <= max) return chars.join('')
  return chars.slice(0, Math.max(1, max - 1)).join('') + ELLIPSIS
}

function firstSentence(value) {
  const raw = String(value == null ? '' : value).trim()
  if (!raw) return ''
  const line = raw.split(/\r?\n/)[0]
  const index = line.search(/[。！？.!?]/u)
  return oneLine(index >= 0 ? line.slice(0, index) : line)
}

// The ticket reference and the clamp live in notice.mjs: one structured notice
// is the source of truth and renderNotice() owns every display rule.

/**
 * Format one status notice. The returned object intentionally has a closed
 * field set: ticketId (the COMPLETE id), ref (the display form derived from it),
 * status, summary, optional waitingOn and the rendered text. Nothing from a
 * report body/evidence can pass through.
 *
 * @param {{ticketId?: string, status?: string, summary?: string, waitingOn?: string, reason?: string}} input
 * @returns {{ticketId: string, ref: string, status: string, summary: string, waitingOn?: string, text: string}}
 */
export function formatStatusNotice(input: Record<string, any> = {}, { blockedMaxChars = STATUS_NOTICE_BLOCKED_MAX_CHARS }: Record<string, any> = {}) {
  const rawStatus = oneLine(input.status).toLowerCase()
  const status = STATUS_SET.has(rawStatus) ? rawStatus : 'failed'
  // The complete id is the only stored form; #tail is derived from it inside
  // formatTicketRef(), so the text and the field can never disagree.
  const ticketId = String(input.ticketId == null ? '' : input.ticketId).trim()
  const summary = clamp(firstSentence(input.summary) || EMPTY_SUMMARY, STATUS_SUMMARY_MAX_CHARS)
  const waitingOn = status === 'blocked' ? (oneLine(input.waitingOn) || 'user') : undefined
  const reason = status === 'blocked' ? clamp(firstSentence(input.reason) || summary, 90) : undefined
  // One structured notice is the source of truth; renderNotice() derives the
  // text (emoji/clamp/order) and nothing here assembles display strings.
  const notice = makeNotice({
    kind: 'ticket.' + status,
    ticketId,
    status,
    summary,
    ...(waitingOn === undefined ? {} : { waitingOn }),
    ...(reason === undefined ? {} : { reason }),
    ...(Number.isInteger(blockedMaxChars) && blockedMaxChars > 0 ? { maxChars: blockedMaxChars } : {}),
  })
  const result: { ticketId: string; ref: string; status: string; summary: string; notice: any; waitingOn?: string; text: string } = {
    ticketId, ref: formatTicketRef(ticketId), status, summary, notice, text: renderNotice(notice),
  }
  if (waitingOn !== undefined) result.waitingOn = waitingOn
  return result
}
export const DEFAULT_RELAY_MAX_CHARS = 400
export const RELAY_REPORT_FIRST_MAX_CHARS = 200

// One budget for every outbound channel message. WeChat shows roughly a screen
// and a half of text per bubble; 600 keeps the opening (status, the point, the
// first paragraph) readable without turning the phone into a scroll wall, and
// it stays above the 400-char Chat relay limit so a folded Chat copy never
// arrives longer than the copy Ria reads.
export const CHANNEL_NOTICE_MAX_CHARS = 600
export const CHANNEL_TRUNCATION_HINT = '\n…（内容较长已截断，完整内容见会话）'

/**
 * Bound one outbound channel message. This is the single truncation policy for
 * every delivery boundary: the Claw/QQ outbound queue calls it, and the Chat
 * relay body uses the same clipNotificationHead() rules underneath.
 * @param {string} text - the message about to be delivered.
 * @param {number} maxChars - character budget; 0 disables truncation.
 * @returns {string} the original text when it fits, otherwise its head plus the hint.
 */
export function boundChannelText(text, maxChars = CHANNEL_NOTICE_MAX_CHARS) {
  const value = String(text == null ? '' : text)
  const limit = Math.trunc(Number(maxChars))
  if (!value.trim()) return value
  if (!Number.isFinite(limit) || limit <= 0) return value
  if ([...value].length <= limit) return value
  const head = clipNoticeHead(value, Math.max(1, limit - [...CHANNEL_TRUNCATION_HINT].length))
  return head + CHANNEL_TRUNCATION_HINT
}

export function normalizeRelayMaxChars(value) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : DEFAULT_RELAY_MAX_CHARS
}

/** Markdown headings, evidence labels, code fences, or 3+ blank-line paragraphs. */
export function isReportLike(text) {
  const value = String(text == null ? '' : text)
  if (/^#{1,6}\s/m.test(value)) return true
  if (/证据\s*[:：]/.test(value)) return true
  if (/```/.test(value)) return true
  const paragraphs = value.split(/\r?\n\s*\r?\n/).map(item => item.trim()).filter(Boolean)
  return paragraphs.length >= 3
}

function firstRelayParagraph(text) {
  const value = String(text == null ? '' : text).trim()
  if (!value) return ''
  const blocks = value.split(/\r?\n\s*\r?\n/).map(item => item.trim()).filter(Boolean)
  return blocks[0] || value
}

function clipChars(value, max) {
  const chars = [...String(value)]
  if (max <= 0) return ''
  if (chars.length <= max) return chars.join('')
  return chars.slice(0, Math.max(0, max - 1)).join('') + '…'
}

function relayHint(ticketId, report = false) {
  // A folded relay's pointer is a notice too: the hint must let the reader
  // resume the ticket, so it carries the complete id.
  const full = String(ticketId == null ? '' : ticketId).trim()
  return renderNotice(makeNotice({
    kind: 'relay.hint',
    report: Boolean(report),
    ...(full ? { ticketId: full } : {}),
  }))
}

/** Bound a relay body; caller adds 【协管·标题】 prefix outside this limit. */
export function formatRelayBody(text, maxChars = DEFAULT_RELAY_MAX_CHARS, { ticketId = null }: Record<string, any> = {}) {
  const value = String(text == null ? '' : text)
  const limit = normalizeRelayMaxChars(maxChars)
  if (limit === 0) return value
  if (!value.trim()) return value
  if (isReportLike(value)) {
    const hint = relayHint(ticketId, true)
    const first = clipChars(firstRelayParagraph(value), Math.min(RELAY_REPORT_FIRST_MAX_CHARS, Math.max(0, limit)))
    const status = value.match(/(?:^|\n)#{1,6}\s*(?:状态\s*[:：]?\s*)?(done|blocked|failed|cancelled|working)\b/i)
      || value.match(/(?:^|\n)状态\s*[:：]\s*(done|blocked|failed|cancelled|working)\b/i)
    let body = first
    if (status && !new RegExp(status[1], 'i').test(body)) body += '\n状态：' + status[1]
    const combined = body + '\n' + hint
    if ([...combined].length <= limit) return combined
    return clipChars(body, Math.max(0, limit - [...hint].length - 1)) + '\n' + hint
  }
  if ([...value].length <= limit) return value
  const hint = relayHint(ticketId, false)
  const head = Math.min(300, Math.max(0, limit - [...hint].length))
  return clipNoticeHead(value, head) + hint
}
