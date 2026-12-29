import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { Ticket } from '../../storage/types.ts'
import type { TurnStopReason } from '../../executor/types.ts'
import type { ChatOutboundPort, ClockPort, SessionUserMessage, SystemAlert } from '../ports.ts'

export interface TicketNotifierDeps {
  storage: SupervisorStorage
  chat: ChatOutboundPort
  clock: ClockPort
  audit?: (entry: Record<string, unknown>) => void
  onTicketSettled?: (ticket: Ticket) => Promise<void> | void
}

/**
 * All outbound side effects owned by the ticket runtime. Notification failures are
 * deliberately swallowed so they can never interrupt state transitions.
 */
export class TicketNotifier {
  private readonly deps: TicketNotifierDeps

  constructor(deps: TicketNotifierDeps) {
    this.deps = deps
  }

  audit(entry: Record<string, unknown>): void {
    try { this.deps.audit?.(entry) } catch { /* audit failure must not break state machine */ }
  }

  async notifyTicket(event: string, ticket: Ticket, reason?: string): Promise<void> {
    try {
      const plan = ticket.planId !== null ? this.deps.storage.getPlan(ticket.planId) : undefined
      const relatedTickets = ticket.planId !== null ? this.deps.storage.listTicketsByPlan(ticket.planId) : undefined
      await this.deps.chat.notifyTicketEvent({
        event,
        ticket,
        at: this.deps.clock.now(),
        reason,
        ...(ticket.planId !== null ? { plan, relatedTickets } : {}),
      })
    } catch { /* outbound notification must never break state machine */ }
  }

  async emitSettled(ticket: Ticket, reason?: string): Promise<void> {
    const tasks: Array<Promise<unknown>> = [this.notifyTicket('ticket.settled', ticket, reason)]
    if (this.deps.onTicketSettled) tasks.push(Promise.resolve(this.deps.onTicketSettled(ticket)))
    await Promise.allSettled(tasks)
  }

  async emitFollowCancelled(ticket: Ticket): Promise<void> {
    await this.emitSettled(ticket, 'superseded_by_follow')
  }

  async notifyAlert(
    message: string,
    kind: SystemAlert['kind'],
    executorId?: string,
    ticketId?: string,
  ): Promise<void> {
    try {
      await this.deps.chat.notifySystemAlert({ kind, message, executorId, ticketId })
    } catch { /* ignore */ }
  }

  async replyToSession(
    executorId: string,
    text: string,
    stopReason?: TurnStopReason,
    error?: string,
  ): Promise<void> {
    const executor = this.deps.storage.getExecutor(executorId)
    if (!executor || executor.mode === 'unfollowed') return
    if (text.trim().length === 0 && !error) return
    try {
      await this.deps.chat.notifySessionReply({
        executorId,
        executorTitle: executor.title,
        text,
        ...(stopReason !== undefined ? { stopReason } : {}),
        ...(error !== undefined ? { error } : {}),
      })
    } catch { /* ignore */ }
  }

  notifySessionUserMessage(message: SessionUserMessage): Promise<void> {
    return this.deps.chat.notifySessionUserMessage(message).then(() => undefined).catch(() => {})
  }
}
