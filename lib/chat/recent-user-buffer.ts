import type { ClockPort } from '../supervisor/ports.ts'
import {
  isPendingConfirmationFresh,
  type PendingConfirmationContext,
  type PendingWorkspaceDraft,
  type RecentAssistantMessage,
  type RecentUserMessage,
  type RecentUserSnapshot,
} from '../supervisor/judge/gate-types.ts'
import type { AttachmentRef } from '../storage/types.ts'
import {
  CHAT_RPC_PREFIX,
  decodeSysRpcId,
  type ChatChannel,
  type ChatHostPort,
  type ChatInboundAttachment,
  type DshSessionEvent,
} from './types.ts'

export type ChatMessageClassification =
  | { kind: 'human'; channel: ChatChannel; text: string; attachments?: ChatInboundAttachment[]; origin?: 'question_answer' }
  | { kind: 'system'; text: string; messageId?: string; sysKind?: string }
  | { kind: 'schedule'; text: string; marker: 'reflection' | 'plan_schedule' | 'plan_context' | 'schedule_change' | 'schedule'; planId?: string }
  | { kind: 'ignore' }

const PLAN_SCHEDULE_RE = /\[RIA_PLAN_SCHEDULE\s+planId=([^\s\]]+)/
const PLAN_CONTEXT_RE = /\[RIA_PLAN_CONTEXT\s+planId=([^\s\]]+)/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function chatMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block)
    } else if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

interface AskQuestionCall {
  turn: number
  questionIds: string[]
}

interface AskQuestionAnswer {
  id: string
  selected: string[]
  custom: string
}

function parseAskQuestionIds(args: unknown): string[] {
  let parsed: unknown = args
  if (typeof args === 'string') {
    try { parsed = JSON.parse(args) } catch { return [] }
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.questions)) return []
  const ids: string[] = []
  for (const item of parsed.questions) {
    if (!isRecord(item)) continue
    const id = asString(item.id) ?? ''
    if (id.length === 0) continue
    ids.push(id)
  }
  return ids
}

function resultCallId(data: unknown): string | undefined {
  if (!isRecord(data) || !isRecord(data.message)) return undefined
  const message = data.message
  const source = isRecord(message.source) ? message.source : undefined
  return asString(message.toolCallId) ?? (source === undefined ? undefined : asString(source.callId))
}

function extractAskAnswers(parsed: Record<string, unknown>): AskQuestionAnswer[] | null {
  if (!Array.isArray(parsed.answers)) return null
  const answers: AskQuestionAnswer[] = []
  for (const item of parsed.answers) {
    if (!isRecord(item)) continue
    const id = asString(item.id) ?? ''
    const selectedRaw = item.selected
    const selected = Array.isArray(selectedRaw)
      ? selectedRaw.filter((value): value is string => typeof value === 'string')
      : typeof selectedRaw === 'string' ? [selectedRaw] : []
    const custom = asString(item.custom) ?? ''
    if (selected.length === 0 && custom.trim().length === 0) continue
    answers.push({ id, selected, custom })
  }
  return answers.length === 0 ? null : answers
}

/** Parse only the host-produced output of a successful ask_user_question tool call. */
function parseAskQuestionAnswers(message: unknown): AskQuestionAnswer[] | null {
  if (!isRecord(message) || message.isError === true) return null
  const text = chatMessageText(message.content)
  if (text.trim().length === 0) return null
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return null }
  if (!isRecord(parsed)) return null
  return extractAskAnswers(parsed)
}

/** Parse a timed ask_user_question reply carried by a user-question-reply message. */
function parseQuestionReplyText(content: unknown): string | null {
  const text = chatMessageText(content)
  if (text.trim().length === 0) return null
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return null }
  if (!isRecord(parsed)) return null
  if (parsed.kind !== 'answer_to_pending_question' || parsed.tool !== 'ask_user_question') return null
  if (typeof parsed.callId !== 'string' || parsed.callId.length === 0) return null
  const answers = extractAskAnswers(parsed)
  if (answers === null) return null
  const formatted = formatAskQuestionAnswers(parseAskQuestionIds(parsed), answers)
  return formatted.length === 0 ? null : formatted
}

function formatAskQuestionAnswers(
  questionIds: readonly string[],
  answers: readonly AskQuestionAnswer[],
): string {
  const lines: string[] = []
  for (const answer of answers) {
    if (questionIds.length > 0 && !questionIds.includes(answer.id)) continue
    const parts: string[] = []
    if (answer.selected.length > 0) {
      parts.push(answer.selected.map(selected => selected.slice(0, 500)).join(' / '))
    }
    if (answer.custom.trim().length > 0) parts.push('自定义：' + answer.custom.trim().slice(0, 1000))
    if (parts.length === 0) continue
    lines.push('用户回答提问 id=' + (answer.id || 'unknown') + '：' + parts.join('；'))
  }
  return lines.join('\n')
}

function questionAnswerEntry(
  seq: number,
  turn: number,
  at: number,
  text: string,
): RecentUserMessage {
  return { seq, turn, at, channel: 'web', text, origin: 'question_answer' }
}

function extractAttachments(content: unknown): ChatInboundAttachment[] | undefined {
  if (!Array.isArray(content)) return undefined
  const attachments: ChatInboundAttachment[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type !== 'image' && block.type !== 'file') continue
    const attachment = isRecord(block.attachment) ? block.attachment : undefined
    if (!attachment) continue
    const id = asString(attachment.attachmentId) ?? asString(attachment.id)
    if (id === undefined) continue
    const name = asString(attachment.name)
    const mime = asString(attachment.mediaType) ?? (block.type === 'image' ? 'image/*' : 'application/octet-stream')
    attachments.push({
      path: 'attachment:' + id,
      mime,
      ...(name === undefined ? {} : { name }),
    })
  }
  return attachments.length === 0 ? undefined : attachments
}

/**
 * Classify one model-visible user message into human / supervisor system /
 * scheduler / ignored. Surface replacements and host-internal reminders are
 * always ignored so they never masquerade as human input.
 */
export function classifyChatMessage(input: {
  source?: unknown
  content?: unknown
  surfaceOp?: unknown
}): ChatMessageClassification {
  if (input.surfaceOp !== undefined && input.surfaceOp !== 'append') return { kind: 'ignore' }
  const source = isRecord(input.source) ? input.source : {}
  const sourceKind = asString(source.kind) ?? ''
  const rpcId = asString(source.rpcId)
  const text = chatMessageText(input.content)
  if (
    sourceKind === 'agent-instructions'
    || sourceKind === 'compact-checkpoint'
    || sourceKind === 'runtime-context'
    || sourceKind === 'system-prompt'
    || sourceKind === 'developer'
  ) {
    return { kind: 'ignore' }
  }
  if (sourceKind === 'user-question-reply') {
    const replyText = parseQuestionReplyText(input.content)
    if (replyText === null) return { kind: 'ignore' }
    return { kind: 'human', channel: 'web', text: replyText, origin: 'question_answer' }
  }
  if (sourceKind === 'schedule') {
    if (text.includes('[RIA_REFLECTION]')) return { kind: 'schedule', text, marker: 'reflection' }
    const planSchedule = PLAN_SCHEDULE_RE.exec(text)
    if (planSchedule) {
      return {
        kind: 'schedule',
        text,
        marker: 'plan_schedule',
        ...(planSchedule[1] === undefined ? {} : { planId: planSchedule[1] }),
      }
    }
    const planContext = PLAN_CONTEXT_RE.exec(text)
    if (planContext) {
      return {
        kind: 'schedule',
        text,
        marker: 'plan_context',
        ...(planContext[1] === undefined ? {} : { planId: planContext[1] }),
      }
    }
    if (text.includes('[SCHEDULE CHANGE]')) return { kind: 'schedule', text, marker: 'schedule_change' }
    return { kind: 'schedule', text, marker: 'schedule' }
  }
  if (rpcId !== undefined && rpcId.startsWith(CHAT_RPC_PREFIX.sys)) {
    const decoded = decodeSysRpcId(rpcId)
    return {
      kind: 'system',
      text,
      ...(decoded === undefined ? {} : { messageId: decoded.messageId, sysKind: decoded.kind }),
    }
  }
  let channel: ChatChannel | undefined
  if (rpcId !== undefined && rpcId.startsWith(CHAT_RPC_PREFIX.board)) channel = 'board'
  else if (rpcId !== undefined && rpcId.startsWith(CHAT_RPC_PREFIX.wechat)) channel = 'wechat'
  else if (rpcId !== undefined && rpcId.startsWith(CHAT_RPC_PREFIX.qq)) channel = 'qq'
  else if (sourceKind === 'user' || sourceKind === 'retry') channel = 'web'
  if (channel === undefined) return { kind: 'ignore' }
  const attachments = extractAttachments(input.content)
  return {
    kind: 'human',
    channel,
    text,
    ...(attachments === undefined ? {} : { attachments }),
  }
}

export interface RecentUserBufferOptions {
  getChatSessionId: () => string | null
  host?: ChatHostPort
  clock?: ClockPort
  clearTurnScopedSets?: () => void
  getUsedContextAssistTickets?: () => readonly string[]
  getActiveVerdictTicketIds?: () => readonly string[]
  maxMessages?: number
  maxChars?: number
  maxAssistantMessages?: number
  maxAssistantChars?: number
  wakeMapLimit?: number
}

function toAttachmentRefs(attachments: ChatInboundAttachment[] | undefined): AttachmentRef[] | undefined {
  if (attachments === undefined || attachments.length === 0) return undefined
  return attachments.map(attachment => ({
    path: attachment.path,
    mime: attachment.mime,
    ...(attachment.name === undefined ? {} : { name: attachment.name }),
  }))
}

function truncateAssistantText(text: string): string {
  return text.length <= 3000 ? text : '…' + text.slice(-2999)
}

/**
 * Bounded in-memory Chat human-message buffer plus turn-scoped causal wake
 * sets. It hydrates from the session log once per Chat session, then follows
 * live session events with zero further log reads.
 */
export class RecentUserBuffer {
  private readonly getChatSessionId: () => string | null
  private readonly host: ChatHostPort | undefined
  private readonly clock: ClockPort
  private readonly clearTurnScopedSets: (() => void) | undefined
  private readonly getUsedContextAssistTickets: (() => readonly string[]) | undefined
  private readonly getActiveVerdictTicketIds: (() => readonly string[]) | undefined
  private readonly maxMessages: number
  private readonly maxChars: number
  private readonly maxAssistantMessages: number
  private readonly maxAssistantChars: number
  private readonly wakeMapLimit: number
  private messages: RecentUserMessage[] = []
  private assistantMessages: RecentAssistantMessage[] = []
  private pendingConfirmation: PendingConfirmationContext | null = null
  private pendingWorkspaceDrafts: readonly PendingWorkspaceDraft[] | null = null
  private activeTurn = 0
  private forwardAttemptedTurn: number | null = null
  private sessionTurn = 0
  private isHumanTurn = false
  private isScheduleTurn = false
  private isScheduleChange = false
  private activeTurnWakePlanIds = new Set<string>()
  private activeTurnWakeTicketIds = new Set<string>()
  private currentTurnHumanMessages: RecentUserMessage[] = []
  private readonly unbackfilledHumanMessages: RecentUserMessage[] = []
  private claimedHumanMessageIds = new Set<string>()
  private usedContextAssistTicketIds = new Set<string>()
  private readonly pendingQuestionCalls = new Map<string, AskQuestionCall>()
  private readonly outboundWakePlans = new Map<string, readonly string[]>()
  private readonly outboundWakeTickets = new Map<string, readonly string[]>()
  private readonly consumedWakeMessageIds = new Set<string>()
  private readonly observedTicketVersions = new Map<string, { version: number; includeReply: boolean }>()
  private hydrated = false
  private hydratedSessionId: string | null = null
  private hydrationPromise: Promise<void> | null = null
  private generation = 0

  constructor(options: RecentUserBufferOptions) {
    this.getChatSessionId = options.getChatSessionId
    this.host = options.host
    this.clock = options.clock ?? { now: () => Date.now() }
    this.clearTurnScopedSets = options.clearTurnScopedSets
    this.getUsedContextAssistTickets = options.getUsedContextAssistTickets
    this.getActiveVerdictTicketIds = options.getActiveVerdictTicketIds
    this.maxMessages = options.maxMessages ?? 10
    this.maxChars = options.maxChars ?? 12_000
    this.maxAssistantMessages = options.maxAssistantMessages ?? 8
    this.maxAssistantChars = options.maxAssistantChars ?? 12_000
    this.wakeMapLimit = options.wakeMapLimit ?? 500
  }

  async ensureHydrated(signal?: AbortSignal): Promise<void> {
    const sessionId = this.getChatSessionId()
    if (sessionId === null) {
      this.hydrated = true
      return
    }
    if (this.hydrated && this.hydratedSessionId === sessionId) return
    if (this.hydrated && this.hydratedSessionId !== sessionId) this.reset()
    if (this.hydrationPromise !== null) {
      await this.hydrationPromise
      return
    }
    if (this.host === undefined) {
      this.hydrated = true
      this.hydratedSessionId = sessionId
      return
    }
    const host = this.host
    const generation = this.generation
    const promise = (async () => {
      const events = await host.readSessionEvents(
        sessionId,
        { maxMessages: 40 },
        signal ?? new AbortController().signal,
      )
      if (this.generation !== generation || this.getChatSessionId() !== sessionId) return
      this.mergeHydratedEvents(events)
      this.hydrated = true
      this.hydratedSessionId = sessionId
    })()
    this.hydrationPromise = promise
    try {
      await promise
    } catch (error) {
      if (this.hydrationPromise === promise) this.hydrationPromise = null
      throw error
    }
    if (this.hydrationPromise === promise) this.hydrationPromise = null
  }

  private mergeHydratedEvents(events: readonly DshSessionEvent[]): void {
    let turn = 0
    const hydrated: RecentUserMessage[] = []
    const hydratedAssistants: RecentAssistantMessage[] = []
    const pendingQuestions = new Map<string, AskQuestionCall>()
    for (const event of events) {
      const data = isRecord(event.data) ? event.data : {}
      if (event.type === 'turn/start' && typeof data.turn === 'number') {
        turn = data.turn
        continue
      }
      if (event.type === 'tool/call') {
        const name = asString(data.name)
        const callId = asString(data.callId)
        if (name === 'ask_user_question' && callId !== undefined) {
          pendingQuestions.set(callId, {
            turn: typeof data.turn === 'number' ? data.turn : turn,
            questionIds: parseAskQuestionIds(data.arguments),
          })
        }
        continue
      }
      if (event.type === 'tool/result') {
        if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue
        if (data.error !== undefined && data.error !== null) continue
        const callId = resultCallId(data)
        if (callId === undefined) continue
        const pending = pendingQuestions.get(callId)
        if (pending === undefined) continue
        pendingQuestions.delete(callId)
        const message = isRecord(data) && isRecord(data.message) ? data.message : null
        const answers = parseAskQuestionAnswers(message)
        if (answers === null) continue
        const text = formatAskQuestionAnswers(pending.questionIds, answers)
        if (text.length === 0) continue
        const seq = typeof event.seq === 'number' ? event.seq + 1 : hydrated.length + 1
        hydrated.push(questionAnswerEntry(
          seq,
          typeof data.turn === 'number' ? data.turn : pending.turn,
          typeof event.time === 'number' ? event.time : this.clock.now(),
          text,
        ))
        continue
      }
      if (event.type === 'assistant/message') {
        if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue
        const message = isRecord(data.message) ? data.message : undefined
        const text = message === undefined ? '' : chatMessageText(message.content).trim()
        if (text.length === 0) continue
        hydratedAssistants.push({
          seq: typeof event.seq === 'number' ? event.seq + 1 : hydrated.length + 1,
          turn: typeof data.turn === 'number' ? data.turn : (turn > 0 ? turn : 1),
          at: typeof event.time === 'number' ? event.time : this.clock.now(),
          text: truncateAssistantText(text),
        })
        continue
      }
      if (event.type !== 'user/message') continue
      const classified = classifyChatMessage({
        source: data.source,
        content: data.content,
        surfaceOp: event.surfaceOp,
      })
      if (classified.kind !== 'human') continue
      const seq = typeof event.seq === 'number' ? event.seq + 1 : hydrated.length + 1
      const attachments = toAttachmentRefs(classified.attachments)
      hydrated.push({
        seq,
        turn,
        at: typeof event.time === 'number' ? event.time : this.clock.now(),
        channel: classified.channel,
        text: classified.text,
        ...(classified.origin === undefined ? {} : { origin: classified.origin }),
        ...(attachments === undefined ? {} : { attachments }),
      })
    }
    for (const [callId, pending] of pendingQuestions) {
      if (!this.pendingQuestionCalls.has(callId)) this.rememberQuestionCall(callId, pending)
    }
    if (turn > 0) {
      this.activeTurn = Math.max(this.activeTurn, turn)
      this.sessionTurn = Math.max(this.sessionTurn, turn)
    }
    for (const message of hydrated) {
      if (this.messages.some(existing => existing.seq === message.seq)) continue
      this.messages.push(message)
    }
    this.messages.sort((a, b) => a.seq - b.seq)
    this.trimMessages()
    for (const message of hydratedAssistants) this.rememberAssistantMessage(message)
  }

  private rememberQuestionCall(callId: string, call: AskQuestionCall): void {
    this.pendingQuestionCalls.delete(callId)
    this.pendingQuestionCalls.set(callId, call)
    while (this.pendingQuestionCalls.size > 200) {
      const oldest = this.pendingQuestionCalls.keys().next()
      if (oldest.done) break
      this.pendingQuestionCalls.delete(oldest.value)
    }
  }

  onSessionEvent(sessionId: string, event: DshSessionEvent): void {
    if (sessionId !== this.getChatSessionId()) return
    const data = isRecord(event.data) ? event.data : {}
    if (event.type === 'turn/start') {
      if (typeof data.turn === 'number') this.sessionTurn = data.turn
      return
    }
    if (event.type === 'turn/end') {
      this.clearTurnState({ releaseWake: true, notifyCore: true })
      return
    }
    if (event.type === 'tool/call') {
      const name = asString(data.name)
      const callId = asString(data.callId)
      if (name === 'ask_user_question' && callId !== undefined) {
        this.rememberQuestionCall(callId, {
          turn: typeof data.turn === 'number' ? data.turn : this.sessionTurn,
          questionIds: parseAskQuestionIds(data.arguments),
        })
      }
      return
    }
    if (event.type === 'tool/result') {
      if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return
      if (data.error !== undefined && data.error !== null) return
      const callId = resultCallId(data)
      if (callId === undefined) return
      const pending = this.pendingQuestionCalls.get(callId)
      if (pending === undefined) return
      this.pendingQuestionCalls.delete(callId)
      const message = isRecord(data.message) ? data.message : null
      const answers = parseAskQuestionAnswers(message)
      if (answers === null) return
      const text = formatAskQuestionAnswers(pending.questionIds, answers)
      if (text.length === 0) return
      const seq = typeof event.seq === 'number' ? event.seq + 1 : (this.messages[this.messages.length - 1]?.seq ?? 0) + 1
      if (this.messages.some(existing => existing.seq === seq)) return
      const turn = typeof data.turn === 'number' ? data.turn : pending.turn
      const entry = questionAnswerEntry(
        seq,
        turn,
        typeof event.time === 'number' ? event.time : this.clock.now(),
        text,
      )
      this.messages.push(entry)
      this.trimMessages()
      if (turn === this.activeTurn && this.activeTurn > 0) {
        this.isHumanTurn = true
        this.currentTurnHumanMessages.push(entry)
      }
      return
    }
    if (event.type === 'assistant/message') {
      if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return
      const message = isRecord(data.message) ? data.message : undefined
      const text = message === undefined ? '' : chatMessageText(message.content).trim()
      if (text.length === 0) return
      this.rememberAssistantMessage({
        seq: typeof event.seq === 'number' ? event.seq + 1 : (this.assistantMessages[this.assistantMessages.length - 1]?.seq ?? 0) + 1,
        turn: typeof data.turn === 'number' ? data.turn : this.sessionTurn,
        at: typeof event.time === 'number' ? event.time : this.clock.now(),
        text: truncateAssistantText(text),
      })
      return
    }
    if (event.type !== 'user/message') return
    const classified = classifyChatMessage({
      source: data.source,
      content: data.content,
      surfaceOp: event.surfaceOp,
    })
    if (classified.kind !== 'human') return
    const seq = typeof event.seq === 'number' ? event.seq + 1 : (this.messages[this.messages.length - 1]?.seq ?? 0) + 1
    if (this.messages.some(existing => existing.seq === seq)) return
    const attachments = toAttachmentRefs(classified.attachments)
    this.messages.push({
      seq,
      turn: this.sessionTurn,
      at: typeof event.time === 'number' ? event.time : this.clock.now(),
      channel: classified.channel,
      text: classified.text,
      ...(classified.origin === undefined ? {} : { origin: classified.origin }),
      ...(attachments === undefined ? {} : { attachments }),
    })
    if (this.sessionTurn === this.activeTurn && this.activeTurn > 0) {
      const index = this.unbackfilledHumanMessages.findIndex(entry =>
        entry.text === classified.text
        && entry.channel === classified.channel
        && (entry.origin ?? '') === (classified.origin ?? ''))
      if (index >= 0) {
        const [entry] = this.unbackfilledHumanMessages.splice(index, 1)
        if (entry !== undefined) {
          entry.seq = seq
          entry.at = typeof event.time === 'number' ? event.time : entry.at
        }
      }
    }
    this.trimMessages()
  }

  /** Start a new Chat turn before a plan handler may add to the fresh wake set. */
  beginTurn(turn: number): Set<string> {
    if (turn !== this.activeTurn) {
      const missedTurnEnd = this.activeTurn !== 0
      this.clearTurnState({ releaseWake: missedTurnEnd, notifyCore: missedTurnEnd })
      this.activeTurn = turn
    }
    return this.activeTurnWakePlanIds
  }

  onPreStepClaimed(turn: number, messages: readonly { id?: string; source?: unknown; content?: unknown }[]): void {
    this.beginTurn(turn)
    for (const message of messages) {
      const classified = classifyChatMessage({ source: message.source, content: message.content })
      if (classified.kind === 'ignore') continue
      if (classified.kind === 'system') {
        if (classified.messageId !== undefined) this.consumeWake(classified.messageId)
        continue
      }
      if (classified.kind === 'schedule') {
        if (classified.marker === 'schedule_change') {
          this.isScheduleChange = true
        } else if (classified.marker === 'schedule') {
          this.isScheduleTurn = true
        } else if (classified.marker === 'plan_context' && classified.planId !== undefined) {
          this.activeTurnWakePlanIds.add(classified.planId)
        }
        continue
      }
      if (message.id !== undefined && this.claimedHumanMessageIds.has(message.id)) continue
      if (message.id !== undefined) this.claimedHumanMessageIds.add(message.id)
      this.isHumanTurn = true
      const attachments = toAttachmentRefs(classified.attachments)
      const entry: RecentUserMessage = {
        seq: this.messages[this.messages.length - 1]?.seq ?? 0,
        turn,
        at: this.clock.now(),
        channel: classified.channel,
        text: classified.text,
        ...(classified.origin === undefined ? {} : { origin: classified.origin }),
        ...(attachments === undefined ? {} : { attachments }),
      }
      this.currentTurnHumanMessages.push(entry)
      this.unbackfilledHumanMessages.push(entry)
    }
  }

  private consumeWake(messageId: string): void {
    const planIds = this.outboundWakePlans.get(messageId)
    if (planIds !== undefined) {
      for (const planId of planIds) this.activeTurnWakePlanIds.add(planId)
    }
    const ticketIds = this.outboundWakeTickets.get(messageId)
    if (ticketIds !== undefined) {
      for (const ticketId of ticketIds) this.activeTurnWakeTicketIds.add(ticketId)
    }
    if (planIds !== undefined || ticketIds !== undefined) this.consumedWakeMessageIds.add(messageId)
  }

  registerOutboundWake(messageId: string, wake: { planIds?: readonly string[]; ticketIds?: readonly string[] }): void {
    if (wake.planIds !== undefined && wake.planIds.length > 0) {
      this.putWake(this.outboundWakePlans, messageId, wake.planIds)
    }
    if (wake.ticketIds !== undefined && wake.ticketIds.length > 0) {
      this.putWake(this.outboundWakeTickets, messageId, wake.ticketIds)
    }
  }

  private putWake(
    map: Map<string, readonly string[]>,
    messageId: string,
    ids: readonly string[],
  ): void {
    map.delete(messageId)
    map.set(messageId, [...new Set(ids)])
    while (map.size > this.wakeMapLimit) {
      const oldest = map.keys().next()
      if (oldest.done) break
      map.delete(oldest.value)
    }
  }

  private clearTurnState(options: { releaseWake: boolean; notifyCore: boolean }): void {
    this.forwardAttemptedTurn = null
    this.isHumanTurn = false
    this.isScheduleTurn = false
    this.isScheduleChange = false
    this.activeTurnWakePlanIds.clear()
    this.activeTurnWakeTicketIds.clear()
    this.currentTurnHumanMessages = []
    this.unbackfilledHumanMessages.length = 0
    this.claimedHumanMessageIds.clear()
    this.usedContextAssistTicketIds.clear()
    if (options.releaseWake) {
      for (const messageId of this.consumedWakeMessageIds) {
        this.outboundWakePlans.delete(messageId)
        this.outboundWakeTickets.delete(messageId)
      }
    }
    this.consumedWakeMessageIds.clear()
    if (options.notifyCore) {
      try { this.clearTurnScopedSets?.() } catch { /* caller hooks must not break event processing */ }
    }
  }

  private trimMessages(): void {
    while (this.messages.length > this.maxMessages) this.messages.shift()
    let total = this.messages.reduce((sum, message) => sum + message.text.length, 0)
    while (total > this.maxChars && this.messages.length > 1) {
      const removed = this.messages.shift()
      if (removed !== undefined) total -= removed.text.length
    }
    const only = this.messages[0]
    if (only !== undefined && only.text.length > this.maxChars) {
      this.messages[0] = { ...only, text: only.text.slice(0, this.maxChars) }
    }
  }

  private rememberAssistantMessage(message: RecentAssistantMessage): void {
    if (this.assistantMessages.some(existing => existing.seq === message.seq)) return
    if (message.turn > 0) {
      const sameTurnIndex = this.assistantMessages.findIndex(existing => existing.turn === message.turn)
      if (sameTurnIndex >= 0) {
        const existing = this.assistantMessages[sameTurnIndex]
        if (existing !== undefined && message.seq < existing.seq) return
        this.assistantMessages[sameTurnIndex] = message
      } else {
        this.assistantMessages.push(message)
      }
    } else {
      this.assistantMessages.push(message)
    }
    this.assistantMessages.sort((a, b) => a.seq - b.seq)
    while (this.assistantMessages.length > this.maxAssistantMessages) this.assistantMessages.shift()
    let total = this.assistantMessages.reduce((sum, item) => sum + item.text.length, 0)
    while (total > this.maxAssistantChars && this.assistantMessages.length > 1) {
      const removed = this.assistantMessages.shift()
      if (removed !== undefined) total -= removed.text.length
    }
  }

  /** Remember the latest unresolved need_user_confirm prompt/options across turns (zero timers). */
  recordPendingConfirmation(entry: PendingConfirmationContext): void {
    const drafts = entry.workspaceDrafts !== undefined && entry.workspaceDrafts.length > 0
      ? entry.workspaceDrafts.map(item => ({ ...item }))
      : undefined
    this.pendingConfirmation = {
      ...entry,
      ...(entry.options !== undefined ? { options: [...entry.options] } : {}),
      ...(entry.candidates !== undefined ? { candidates: [...entry.candidates] } : {}),
      ...(drafts !== undefined ? { workspaceDrafts: drafts } : {}),
    }
    if (drafts !== undefined) this.pendingWorkspaceDrafts = drafts
  }

  clearPendingConfirmation(options: { clearWorkspaceDrafts?: boolean } = {}): void {
    this.pendingConfirmation = null
    if (options.clearWorkspaceDrafts === true) this.pendingWorkspaceDrafts = null
  }

  markContextAssistUsed(ticketId: string): void {
    this.usedContextAssistTicketIds.add(ticketId)
  }

  /** Record that this turn invoked ria_chat_forward (including rejected/failed attempts). */
  noteForwardAttempt(): void {
    if (this.activeTurn > 0) this.forwardAttemptedTurn = this.activeTurn
  }

  /** Remember ticket versions the Chat model has already seen in ria_chat_query results. */
  recordObservedTicketVersions(
    items: readonly { ticketId?: unknown; version?: unknown }[],
    includeReply = false,
  ): void {
    for (const item of items) {
      if (typeof item.ticketId !== 'string' || typeof item.version !== 'number') continue
      const current = this.observedTicketVersions.get(item.ticketId)
      if (current === undefined || item.version > current.version) {
        this.observedTicketVersions.delete(item.ticketId)
        this.observedTicketVersions.set(item.ticketId, { version: item.version, includeReply })
      } else if (item.version === current.version && includeReply && !current.includeReply) {
        this.observedTicketVersions.set(item.ticketId, { ...current, includeReply: true })
      }
    }
    while (this.observedTicketVersions.size > 500) {
      const oldest = this.observedTicketVersions.keys().next()
      if (oldest.done) break
      this.observedTicketVersions.delete(oldest.value)
    }
  }

  hasObservedTicketVersion(ticketId: string, version: number): boolean {
    const observed = this.observedTicketVersions.get(ticketId)
    return observed !== undefined && observed.version >= version
  }

  getObservedTicketVersion(ticketId: string): { version: number; includeReply: boolean } | undefined {
    return this.observedTicketVersions.get(ticketId)
  }

  turnWakePlanIds(): Set<string> {
    return this.activeTurnWakePlanIds
  }

  snapshot(): RecentUserSnapshot {
    const used = new Set<string>(this.usedContextAssistTicketIds)
    for (const ticketId of this.getUsedContextAssistTickets?.() ?? []) used.add(ticketId)
    if (!isPendingConfirmationFresh(this.pendingConfirmation, this.activeTurn)) {
      this.pendingConfirmation = null
    }
    if (this.pendingWorkspaceDrafts !== null && this.pendingWorkspaceDrafts.length > 0) {
      const freshDrafts = this.pendingWorkspaceDrafts.filter(draft =>
        isPendingConfirmationFresh({ sourceTurn: draft.sourceTurn, tool: draft.tool, reason: '' }, this.activeTurn),
      )
      this.pendingWorkspaceDrafts = freshDrafts.length > 0 ? freshDrafts : null
    }
    const pending = this.pendingConfirmation
    const priorPending = pending !== null && (this.activeTurn <= 0 || pending.sourceTurn < this.activeTurn)
      ? pending
      : null
    const drafts = this.pendingWorkspaceDrafts ?? pending?.workspaceDrafts
    return {
      messages: [...this.messages],
      recentAssistantMessages: [...this.assistantMessages],
      ...(priorPending !== null ? { pendingConfirmation: priorPending } : {}),
      ...(drafts !== undefined && drafts.length > 0 ? { pendingWorkspaceDrafts: drafts } : {}),
      forwardAttemptedThisTurn: this.forwardAttemptedTurn !== null && this.forwardAttemptedTurn === this.activeTurn,
      activeTurn: this.activeTurn,
      isHumanTurn: this.isHumanTurn,
      activeTurnWakePlanIds: new Set(this.activeTurnWakePlanIds),
      activeTurnWakeTicketIds: new Set(this.activeTurnWakeTicketIds),
      usedContextAssistTicketIds: used,
      activeVerdictTicketIds: new Set(this.getActiveVerdictTicketIds?.() ?? []),
      currentTurnHumanMessages: [...this.currentTurnHumanMessages],
      isScheduleTurn: this.isScheduleTurn,
      isScheduleChange: this.isScheduleChange,
    }
  }

  /** Full reset for a rebuilt Chat session; the next snapshot hydrates again. */
  reset(): void {
    this.generation += 1
    this.messages = []
    this.assistantMessages = []
    this.pendingConfirmation = null
    this.pendingWorkspaceDrafts = null
    this.activeTurn = 0
    this.sessionTurn = 0
    this.forwardAttemptedTurn = null
    this.hydrated = false
    this.hydratedSessionId = null
    this.hydrationPromise = null
    this.clearTurnState({ releaseWake: false, notifyCore: false })
    this.pendingQuestionCalls.clear()
    this.outboundWakePlans.clear()
    this.outboundWakeTickets.clear()
    this.consumedWakeMessageIds.clear()
    this.observedTicketVersions.clear()
  }

  isHydrated(): boolean {
    return this.hydrated
  }
}
