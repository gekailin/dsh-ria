import { randomBytes } from 'node:crypto'
import type { ReadonlyRiaStorage } from '../storage/storage.ts'
import { planReferencesTicket } from '../storage/rules.ts'
import type { PlanItem, Ticket } from '../storage/types.ts'
import type {
  ChatOutboundPort,
  ClockPort,
  IdGeneratorPort,
  InteractionCardNotice,
  InteractionSettledNotice,
  PlanTriggerNotice,
  PlanWatchDegradedNotice,
  SessionReplyMessage,
  SessionUserMessage,
  SystemAlert,
  TicketNotification,
} from '../supervisor/ports.ts'
import type { ChatHostPort, ChatUserMessage } from './types.ts'
import { encodeSysRpcId } from './types.ts'
import type { RecentUserBuffer } from './recent-user-buffer.ts'

export interface ChatOutboundAdapterOptions {
  buffer: RecentUserBuffer
  host: ChatHostPort
  storage: ReadonlyRiaStorage
  getChatSessionId: () => string | null
  clock?: ClockPort
  ids?: IdGeneratorPort
  writeAudit?: (entry: Record<string, unknown>) => void
  deliveredLimit?: number
}

function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const head = Math.max(1, Math.ceil(maxChars * 0.6))
  const tail = Math.max(0, maxChars - head)
  return text.slice(0, head) + ' ...[omitted]... ' + (tail > 0 ? text.slice(text.length - tail) : '')
}

function formatInteractionDetail(detail: unknown): string {
  let text: string
  try {
    text = typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2) ?? String(detail)
  } catch {
    text = String(detail)
  }
  return text.length > 4000 ? truncateMiddle(text, 4000) : text
}

function firstLine(text: string, limit = 80): string {
  const line = text.split(/\r?\n/).map(item => item.trim()).find(item => item.length > 0) ?? ''
  return line.length > limit ? line.slice(0, limit) : line
}

function noticeSummary(text: string, limit = 120): string {
  const single = text.replace(/\s+/g, ' ').trim()
  if (single.length <= limit) return single
  let out = ''
  for (const char of single) {
    if (out.length + char.length > limit - 1) break
    out += char
  }
  return out + '…'
}

const ONBOARD_MARKER = '[RIA_ONBOARD]'
const REFLECTION_AUDIT_MARKER = '[RIA_REFLECTION_AUDIT]'

function displayExecutorIdOf(ticket: Ticket): string | null {
  return ticket.executorId ?? ticket.attempts[ticket.attempts.length - 1]?.executorId ?? null
}

function shouldWakeChatForTicketEvent(notice: TicketNotification): boolean {
  const { event, ticket, reason } = notice
  if (event === 'ticket.claimed' || event === 'ticket.queued' || event === 'ticket.message_settled' || event === 'ticket.background_updated') {
    return false
  }
  if (event === 'ticket.dispatched') {
    return reason === 'observed' || reason === 'observed_resume'
  }
  if (event === 'ticket.settled' && ticket.inspector && ticket.status === 'done') {
    // WorkspaceProfileSyncer emits 【接管摸底简报】 and ReflectionResultApplier emits
    // the formatted reflection brief respecting settings.reflection.audit.notifyChat.
    if (ticket.goal.startsWith(ONBOARD_MARKER) || ticket.goal.startsWith(REFLECTION_AUDIT_MARKER)) {
      return false
    }
  }
  return true
}

function ticketLine(ticket: Ticket): string {
  return `- ${ticket.ticketId} [${ticket.status}] ${firstLine(ticket.goal)} (executor=${displayExecutorIdOf(ticket) ?? '-'})`
}

/**
 * Formats Supervisor notifications as durable user-role Chat messages with
 * source.kind='notice' (DSH renders these as injected context, not human user
 * bubbles) and records the bounded messageId -> causal wake mapping consumed
 * at pre-step.
 */
export class ChatOutboundAdapter implements ChatOutboundPort {
  private readonly buffer: RecentUserBuffer
  private readonly host: ChatHostPort
  private readonly storage: ReadonlyRiaStorage
  private readonly getChatSessionId: () => string | null
  private readonly clock: ClockPort
  private readonly ids: IdGeneratorPort
  private readonly writeAudit: (entry: Record<string, unknown>) => void
  private readonly deliveredLimit: number
  private readonly delivered = new Set<string>()
  private readonly deliveredOrder: string[] = []
  private readonly bootCoveredSettlementKeys = new Set<string>()
  private bootCapture: TicketNotification[] | null = null
  private pendingBootCovered: TicketNotification[] = []
  private readonly runToken = randomBytes(4).toString('hex')
  private counter = 0

  constructor(options: ChatOutboundAdapterOptions) {
    this.buffer = options.buffer
    this.host = options.host
    this.storage = options.storage
    this.getChatSessionId = options.getChatSessionId
    this.clock = options.clock ?? { now: () => Date.now() }
    this.ids = options.ids ?? { next: prefix => `${prefix}-${this.runToken}-${++this.counter}` }
    this.writeAudit = options.writeAudit ?? (() => {})
    this.deliveredLimit = options.deliveredLimit ?? 500
  }

  wasMessageDelivered(messageId: string): boolean {
    return this.delivered.has(messageId)
  }

  /** Collect blocked settlement notices during boot reconcile so one restart alert can cover them. */
  beginBootReconcile(): void {
    if (this.bootCapture === null) this.bootCapture = []
  }

  /** Deliver uncovered blocked notices and hold covered ones until the restart alert succeeds. */
  async endBootReconcile(coveredTicketIds: readonly string[]): Promise<void> {
    const captured = this.bootCapture
    if (captured === null) return
    this.bootCapture = null
    const covered = new Set(coveredTicketIds)
    this.pendingBootCovered = captured.filter(notice => covered.has(notice.ticket.ticketId))
    for (const notice of captured) {
      if (!covered.has(notice.ticket.ticketId)) await this.notifyTicketEvent(notice)
    }
  }

  commitBootCovered(): void {
    for (const notice of this.pendingBootCovered) {
      const key = this.settlementKeyOf(notice)
      this.bootCoveredSettlementKeys.add(key)
      while (this.bootCoveredSettlementKeys.size > 500) {
        const first = this.bootCoveredSettlementKeys.values().next()
        if (first.done) break
        this.bootCoveredSettlementKeys.delete(first.value)
      }
    }
    this.pendingBootCovered = []
  }

  async releaseBootCovered(): Promise<void> {
    const pending = this.pendingBootCovered
    this.pendingBootCovered = []
    for (const notice of pending) await this.notifyTicketEvent(notice)
  }

  private settlementKeyOf(notice: TicketNotification): string {
    return `${notice.ticket.ticketId}#${notice.ticket.version}`
  }

  private nextMessageId(prefix: string): string {
    return this.ids.next(prefix)
  }

  private rememberDelivered(messageId: string): void {
    this.delivered.add(messageId)
    this.deliveredOrder.push(messageId)
    while (this.deliveredOrder.length > this.deliveredLimit) {
      const oldest = this.deliveredOrder.shift()
      if (oldest !== undefined) this.delivered.delete(oldest)
    }
  }

  private async deliver(
    sysKind: string,
    text: string,
    wake: { planIds?: readonly string[]; ticketIds?: readonly string[] } = {},
  ): Promise<string> {
    const messageId = this.nextMessageId('msg')
    const sessionId = this.getChatSessionId()
    if (sessionId === null) throw new Error('Chat session is not ready')
    const agent = this.host.getAgent(sessionId) ?? await this.host.resolveAgent(sessionId)
    if (agent === undefined) throw new Error(`Chat agent ${sessionId} is unavailable`)
    const message: ChatUserMessage = {
      id: messageId,
      role: 'user',
      content: [{ type: 'text', text }],
      source: {
        kind: 'notice',
        rpcId: encodeSysRpcId(sysKind, messageId),
        form: 'notice',
        summary: noticeSummary(text),
      },
    }
    this.buffer.registerOutboundWake(messageId, wake)
    agent.followup(message)
    this.rememberDelivered(messageId)
    return messageId
  }

  private planDisplayTitle(plan: PlanItem): string {
    return firstLine(plan.notes) || '未命名计划'
  }

  private renderPlan(plan: PlanItem): string {
    const tickets = this.storage.listTicketsByPlan(plan.planId)
    const lines = [
      `[RIA_PLAN_CONTEXT planId=${plan.planId} status=${plan.status}]`,
      `displayTitle: ${this.planDisplayTitle(plan)}`,
      `trigger: ${plan.trigger ? JSON.stringify(plan.trigger) : '无'}`,
      'notes（实时全文）:',
      plan.notes,
      'notes 更新提示：阶段推进或工单结算后请先用 ria_chat_plan(update notes=...) 同步进度；首行保持稳定标题/目标。',
      '关联工单:',
    ]
    if (tickets.length === 0) lines.push('- 暂无')
    else for (const ticket of tickets) lines.push(ticketLine(ticket))
    return lines.join('\n')
  }

  async notifyTicketEvent(notice: TicketNotification): Promise<void> {
    if (!shouldWakeChatForTicketEvent(notice)) return
    if (notice.event === 'ticket.settled' && notice.actor === 'ria_chat') return
    const ticket = notice.ticket
    const settlementKey = notice.event === 'ticket.settled' ? this.settlementKeyOf(notice) : null
    if (settlementKey !== null) {
      if (this.bootCapture !== null && ticket.status === 'blocked') {
        this.bootCapture.push(notice)
        return
      }
      if (this.bootCoveredSettlementKeys.has(settlementKey)) {
        this.bootCoveredSettlementKeys.delete(settlementKey)
        return
      }
    }
    const plan = notice.plan
      ?? (ticket.planId === null || ticket.planId === undefined ? null : this.storage.getPlan(ticket.planId))
    // A settled ticket causally wakes related pending/active Plans that
    // explicitly reference its ticket id in notes. This gives the
    // system-callback Gate a bounded, inspectable authorization for both
    // pending activation and active-plan advancement.
    const relatedPlans = notice.event === 'ticket.settled'
      ? this.storage.listPlans()
          .filter(candidate =>
            (candidate.status === 'pending' || candidate.status === 'active')
            && planReferencesTicket(candidate, ticket.ticketId)
            && candidate.planId !== plan?.planId)
          .sort((left, right) => left.planId.localeCompare(right.planId))
      : []
    const wakePlanIds: string[] = []
    if (plan !== null && plan.status === 'active') wakePlanIds.push(plan.planId)
    for (const related of relatedPlans) {
      if (!wakePlanIds.includes(related.planId)) wakePlanIds.push(related.planId)
    }
    if (settlementKey !== null) {
      const observed = this.buffer.getObservedTicketVersion(ticket.ticketId)
      const noReply = (ticket.latestReply ?? '').length === 0
      if (observed !== undefined && observed.version >= ticket.version
        && wakePlanIds.length === 0
        && (observed.includeReply || noReply)) return
    }
    const displayExecutorId = displayExecutorIdOf(ticket)
    const lines = [
      '[RIA_TICKET_NOTICE]',
      `event: ${notice.event}`,
      `ticketId: ${ticket.ticketId}`,
      `status: ${ticket.status}`,
      `executorId: ${displayExecutorId ?? '未派发'}`,
      `executorTitle: ${displayExecutorId === null ? '-' : (this.storage.getExecutor(displayExecutorId)?.title ?? '-')}`,
      `resolution.summary: ${ticket.resolution?.summary ?? '（无）'}`,
    ]
    if (notice.reason !== undefined) lines.push(`reason: ${notice.reason}`)
    const reply = ticket.latestReply ?? ''
    if (reply.length > 0) {
      if (reply.length <= 3000) {
        lines.push('latestReply（完整）:', reply)
      } else {
        lines.push(
          'latestReply（已截断，共 ' + reply.length + ' 字）:',
          truncateMiddle(reply, 3000),
          '完整原文请调用 ria_chat_query({ queries: [{ view: \'tickets\', filter: { ticketId: \'' + ticket.ticketId + '\' }, includeReply: true }] })。',
        )
      }
    }
    if (plan !== null && (plan.status === 'active' || plan.status === 'paused')) {
      lines.push('', this.renderPlan(plan))
    }
    for (const related of relatedPlans) lines.push('', this.renderPlan(related))
    const wakeTicketIds = notice.reason === 'observed' || notice.reason === 'observed_resume'
      || notice.event === 'ticket.settled'
      ? [ticket.ticketId]
      : []
    await this.deliver('ticket', lines.join('\n'), { planIds: wakePlanIds, ticketIds: wakeTicketIds })
  }

  async notifySessionUserMessage(message: SessionUserMessage): Promise<string> {
    const body = {
      executorId: message.executorId,
      executorTitle: message.executorTitle,
      ...(message.runningTicketId === undefined ? {} : { runningTicketId: message.runningTicketId }),
      text: message.text.length > 1500 ? truncateMiddle(message.text, 1500) : message.text,
    }
    const lines = [
      '[RIA_SESSION_USER_MESSAGE]',
      JSON.stringify(body, null, 2),
    ]
    if (message.text.length > 1500) {
      lines.push('原文超长，请调用 ria_host_query({ kind: \'transcript\', target: \'' + message.executorId + '\' }) 查看完整内容。')
    }
    return await this.deliver(
      'user_msg',
      lines.join('\n'),
      message.runningTicketId === undefined ? {} : { ticketIds: [message.runningTicketId] },
    )
  }

  async notifySessionReply(message: SessionReplyMessage): Promise<void> {
    const body = {
      executorId: message.executorId,
      executorTitle: message.executorTitle,
      stopReason: message.stopReason ?? null,
      ...(message.error === undefined ? {} : { error: message.error }),
      text: message.text.length > 3000 ? truncateMiddle(message.text, 3000) : message.text,
    }
    const lines = ['[RIA_SESSION_REPLY]', JSON.stringify(body, null, 2)]
    if (message.text.length > 3000) {
      lines.push('原文超长，请调用 ria_host_query({ kind: \'transcript\', target: \'' + message.executorId + '\' }) 查看完整内容。')
    }
    await this.deliver('reply', lines.join('\n'))
  }

  async notifyInteractionCard(card: InteractionCardNotice): Promise<void> {
    const lines = [
      '[RIA_INTERACTION_CARD]',
      `requestId: ${card.requestId}`,
      `kind: ${card.kind}`,
      `executorId: ${card.executorId}`,
      ...(card.ticketId === undefined ? [] : [`ticketId: ${card.ticketId}`]),
      ...(card.toolName === undefined ? [] : [`toolName: ${card.toolName}`]),
      ...(card.detail === undefined ? [] : ['detail:', formatInteractionDetail(card.detail)]),
      ...(card.questions === undefined ? [] : ['questions:', JSON.stringify(card.questions, null, 2)]),
      ...(card.timeoutMode === undefined ? [] : [`timeoutMode: ${card.timeoutMode}`]),
      ...(card.remainingMs === undefined ? [] : [`remainingMs: ${card.remainingMs}`]),
      ...(card.hint === undefined ? [] : [`hint: ${card.hint}`]),
      '请向用户呈现上述审批或提问细节，等待人类明示后通过 ria_chat_respond 作答。',
    ]
    await this.deliver('card', lines.join('\n'))
  }

  async notifyInteractionSettled(notice: InteractionSettledNotice): Promise<void> {
    const actor = notice.winner === 'native_ui' ? '原生 UI' : notice.winner
    const lines = [
      '[RIA_INTERACTION_SETTLED]',
      `requestId: ${notice.requestId}`,
      `kind: ${notice.kind}`,
      `executorId: ${notice.executorId}`,
      ...(notice.ticketId === undefined ? [] : [`ticketId: ${notice.ticketId}`]),
      `winner: ${notice.winner}`,
      `outcome: ${notice.outcome}`,
      `该${notice.kind === 'approval' ? '审批' : '提问'}已由${actor}先完成，Chat/看板上的待处理卡片已撤回；不要将其描述为 Chat 批准。`,
    ]
    await this.deliver('interaction_settled', lines.join('\n'))
  }

  async notifyPlanTrigger(notice: PlanTriggerNotice): Promise<string> {
    const lines = [
      '[RIA_PLAN_TRIGGER]',
      `planId: ${notice.plan.planId}`,
      `reason: ${notice.reason ?? 'trigger'}`,
      '',
      this.renderPlan(notice.plan),
    ]
    const ticketId = notice.ticketId
    if (ticketId !== undefined) {
      const ticket = this.storage.getTicket(ticketId)
      if (ticket?.latestReply) {
        lines.push('触发源工单 latestReply:', truncateMiddle(ticket.latestReply, 3000))
      }
    }
    return await this.deliver('plan_trigger', lines.join('\n'), { planIds: [notice.plan.planId] })
  }

  async notifyPlanWatchDegraded(notice: PlanWatchDegradedNotice): Promise<void> {
    const lines = [
      '[RIA_PLAN_WATCH_DEGRADED]',
      `planId: ${notice.plan.planId}`,
      `reason: ${notice.reason}`,
      `ticketId: ${notice.ticket.ticketId}`,
      `ticketStatus: ${notice.ticket.status}`,
      '',
      this.renderPlan(notice.plan),
    ]
    await this.deliver('plan_degraded', lines.join('\n'), { planIds: [notice.plan.planId] })
  }

  async notifySystemAlert(alert: SystemAlert): Promise<void> {
    const lines = [
      `[系统告警 · ${alert.kind}]`,
      alert.message,
      ...(alert.executorId === undefined ? [] : [`executorId: ${alert.executorId}`]),
      ...(alert.ticketId === undefined ? [] : [`ticketId: ${alert.ticketId}`]),
    ]
    await this.deliver('alert', lines.join('\n'), { ticketIds: alert.ticketIds ?? [] })
  }
}
