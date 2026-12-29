import { currentAttempt, isClaimed } from '../../storage/rules.ts'
import type { TicketEngineHost } from './ticket-engine-host.ts'
import type { SteerTicketOptions, SteerTicketResult } from './ticket-engine.ts'

export class TicketSteerController {
  private readonly host: TicketEngineHost

  constructor(host: TicketEngineHost) {
    this.host = host
  }

  async steerTicket(opts: SteerTicketOptions): Promise<SteerTicketResult> {
    const ticketId = opts.ticketId
    const kind = opts.kind ?? 'user'
    let result: SteerTicketResult = { ok: false, code: 'not_running' }

    await this.host.deps.locks.withTicketLock(ticketId, async () => {
      const initial = this.host.deps.storage.getTicket(ticketId)
      if (!initial || initial.status !== 'running' || initial.executorId === null) {
        result = { ok: false, code: 'not_running' }
        return
      }
      const executorId = initial.executorId
      await this.host.deps.locks.withExecutorLock(executorId, async () => {
        const ticket = this.host.deps.storage.getTicket(ticketId)
        if (!ticket || ticket.status !== 'running' || ticket.executorId !== executorId) {
          result = { ok: false, code: 'not_running' }
          return
        }
        const executor = this.host.deps.storage.getExecutor(executorId)
        if (!executor) {
          result = { ok: false, code: 'not_running', reason: 'executor missing' }
          return
        }
        if (this.host.state.activeVerdicts.has(ticketId) || this.host.hasDeferredTurnEnd(executorId)) {
          result = { ok: false, code: 'ticket_busy', reason: 'ticket is inside the verdict window' }
          return
        }

        if (kind === 'context_assist') {
          const settings = this.host.deps.getSettings()
          if (!settings.contextAssist) { result = { ok: false, code: 'context_assist_disabled' }; return }
          if (!isClaimed(ticket)) { result = { ok: false, code: 'not_claimed' }; return }
          if (!(opts.activeTurnWakeTicketIds?.has(ticketId) ?? false)) { result = { ok: false, code: 'not_awake' }; return }
          if (executor.mode === 'unfollowed') { result = { ok: false, code: 'not_enrolled' }; return }
          if (!opts.reservationHeld && this.host.state.usedContextAssistTicketIds.has(ticketId)) {
            result = { ok: false, code: 'already_used' }
            return
          }

          const messageId = this.host.deps.ids.next('S')
          this.host.state.usedContextAssistTicketIds.add(ticketId)
          // Register before calling driver.steer so synchronous input_committed sees contextAssist=true.
          this.host.state.contextAssistMessageIds.add(messageId, executorId)
          const text = `[阿汐补充参考（非强制指令，以用户原话为准）]\n${opts.message}`
          const attempt = currentAttempt(ticket)
          let delivery: { delivered: boolean; reason?: string }
          try {
            delivery = await this.host.deps.registry.steer(executorId, text, {
              messageId,
              afterMessageId: attempt?.dispatchMessageId ?? undefined,
              ifBusyOnly: true,
            })
          } catch (error) {
            this.host.state.usedContextAssistTicketIds.delete(ticketId)
            this.host.state.contextAssistMessageIds.delete(messageId)
            result = { ok: false, code: 'delivery_failed', reason: error instanceof Error ? error.message : String(error) }
            return
          }
          if (!delivery.delivered) {
            this.host.state.usedContextAssistTicketIds.delete(ticketId)
            this.host.state.contextAssistMessageIds.delete(messageId)
            result = { ok: false, code: 'delivery_failed', reason: delivery.reason ?? 'context assist was not delivered' }
            return
          }
          this.host.notifier.audit({
            event: 'steer.context_assist',
            ticketId,
            executorId,
            messageId,
          })
          result = { ok: true, messageId }
          return
        }

        const driver = this.host.deps.registry.getDriver(executor.driverId)
        if (driver && driver.capabilities.supportsMidTurnSteer === false) {
          if (opts.interruptAndContinue !== true) {
            result = { ok: false, code: 'need_user_confirm', reason: 'this executor cannot steer mid-turn without explicit user confirmation' }
            return
          }
          this.host.deps.liveDecision.settleAllForInterruptSteer(executorId)
        }
        const messageId = this.host.deps.ids.next('S')
        const attempt = currentAttempt(ticket)
        let delivery: { delivered: boolean; reason?: string }
        try {
          delivery = await this.host.deps.registry.steer(executorId, opts.message, {
            messageId,
            afterMessageId: attempt?.dispatchMessageId ?? undefined,
            interruptAndContinue: opts.interruptAndContinue,
          })
        } catch (error) {
          result = { ok: false, code: 'delivery_failed', reason: error instanceof Error ? error.message : String(error) }
          return
        }
        if (!delivery.delivered) {
          result = { ok: false, code: 'delivery_failed', reason: delivery.reason ?? 'steer was not delivered' }
          return
        }
        try {
          this.host.deps.storage.appendTicketEvent({
            ticketId,
            type: 'ticket.steered',
            payload: { messageId },
            actor: 'system:steer',
            at: Math.max(this.host.deps.clock.now(), ticket.updatedAt),
          }, ticket.version)
        } catch (error) {
          try { await this.host.deps.registry.cancel(executorId, { removeMessageIds: [messageId], abortTurn: false }) } catch { /* best effort */ }
          result = { ok: false, code: 'delivery_failed', reason: error instanceof Error ? error.message : String(error) }
          return
        }
        if (opts.interruptAndContinue === true) {
          this.host.notifier.audit({
            event: 'steer.interrupt_and_continue',
            ticketId,
            executorId,
            messageId,
          })
        }
        result = { ok: true, messageId }
      })
    })
    return result
  }

  // ---------- stop / pause ----------

}
