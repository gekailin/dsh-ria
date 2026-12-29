import type { ExecutorEvent } from '../../executor/types.ts'
import { currentAttempt, isClaimed, normalizeCwd } from '../../storage/rules.ts'
import type { CursorAdvance } from '../../storage/storage.ts'
import type { Executor } from '../../storage/types.ts'
import type { TicketEngineHost } from './ticket-engine-host.ts'

export class TicketIngress {
  private readonly host: TicketEngineHost

  constructor(host: TicketEngineHost) {
    this.host = host
  }

  async onExecutorEvent(event: ExecutorEvent): Promise<void> {
    await this.processExecutorEvent(event, false)
  }


  async processExecutorEvent(event: ExecutorEvent, fromDrain: boolean): Promise<void> {
    if (!this.host.deps.storage.getExecutor(event.executorId)) return

    // Pre-probe outside executorLock for background_settled so the lock body stays 100% synchronous.
    let bgProbeStatus: 'idle' | 'busy' | 'unreachable' | 'archived' = 'busy'
    if (event.type === 'background_settled' && !this.host.isExecutorPaused(event.executorId)) {
      try {
        bgProbeStatus = (await this.host.deps.registry.probe(event.executorId)).status
      } catch {
        bgProbeStatus = 'busy'
      }
    }

    const effects: Array<() => Promise<void>> = []

    await this.host.deps.locks.withExecutorLock(event.executorId, () => {
      const executor = this.host.deps.storage.getExecutor(event.executorId)
      if (!executor) return

      // Out-of-band control events always bypass domain-event pausing.
      if (event.type === 'meta_changed') {
        this.handleMetaChangedSync(event, executor, effects)
        return
      }
      if (event.type === 'anomaly') {
        this.handleAnomalySync(event, effects)
        return
      }
      if (event.type === 'closed') {
        this.handleClosedSync(event, executor, effects)
        return
      }

      // Pause all domain events while any async judgment window is open OR while draining deferred events
      // (so new live events never jump ahead of older buffered events).
      const hasBacklog = this.host.hasDeferredBacklog(event.executorId)
      if (this.host.isExecutorPaused(event.executorId) || (!fromDrain && (this.host.state.drainingExecutors.has(event.executorId) || hasBacklog))) {
        this.host.enqueueDeferred(event.executorId, event, fromDrain)
        return
      }

      // Strict monotonic idempotency guard for sequenced events (safe for replaySince).
      const eventSeq = 'seq' in event ? event.seq : undefined
      if (eventSeq != null && eventSeq <= executor.lastObservedSeq) {
        return
      }

      if (event.type === 'input_committed') {
        this.handleInputCommittedSync(event, executor, effects)
        return
      }
      if (event.type === 'input_discarded') {
        this.handleInputDiscardedSync(event, effects)
        return
      }
      if (event.type === 'turn_end') {
        this.host.verdict.handleTurnEndSync(event, executor, effects)
        return
      }
      if (event.type === 'background_settled') {
        this.host.verdict.handleBackgroundSettledSync(event, executor, bgProbeStatus, effects)
      }
    })

    for (const run of effects) {
      await run()
    }
  }


  private teardownExecutorSync(
    executorId: string,
    reason: string,
    at: number,
    effects: Array<() => Promise<void>>,
  ): void {
    this.host.observed?.clearSlot(executorId)
    this.host.clearDeferredState(executorId)
    this.host.deps.liveDecision.settleAllForStop(executorId, 'cancelled')
    this.host.deps.liveDecision.clearTurnDeliveredRefKeys(executorId)
    const running = this.host.runningTicket(executorId)
    if (running) {
      const entry = this.host.state.activeVerdicts.get(running.ticketId)
      const effectiveAt = Math.max(at, running.updatedAt)
      const settled = this.host.deps.storage.settleTicket(
        running.ticketId,
        'blocked',
        {
          blockerCode: 'environment_lost',
          blockerMessage: reason,
          attemptMode: 'finalize_current',
          attemptOutcome: 'blocked',
          summary: reason,
        },
        'system:ticket-engine',
        effectiveAt,
        running.version,
        entry?.commitSeq != null ? { executorId, seq: entry.commitSeq, at: effectiveAt } : null,
      )
      if (entry) this.host.state.activeVerdicts.delete(running.ticketId)
      effects.push(async () => this.host.postSettlement(settled, { claimed: isClaimed(running), executorId, release: 'block_environment', reason }))
    }
    const queued = this.host.dispatcher.blockQueuedTicketsSync(executorId, 'environment_lost', reason, at)
    for (const ticket of queued) effects.push(() => this.host.notifier.emitSettled(ticket, reason))
  }


  private handleMetaChangedSync(
    event: Extract<ExecutorEvent, { type: 'meta_changed' }>,
    old: Executor,
    effects: Array<() => Promise<void>>,
  ): void {
    const patch = { ...event.patch }
    if (patch.cwd !== undefined) {
      patch.cwd = normalizeCwd(old.driverId, patch.cwd)
    }
    const updated = this.host.deps.storage.applyExecutorMetaPatch(old.executorId, patch, event.at)
    if (patch.archived === true) {
      this.teardownExecutorSync(old.executorId, '执行者会话已归档', event.at, effects)
      effects.push(() => this.host.syncManagedForDriver(old.driverId))
      return
    }
    if (patch.cwd !== undefined && normalizeCwd(old.driverId, old.cwd) !== updated.cwd) {
      const open = this.host.deps.storage.listOpenTicketsForExecutor(old.executorId)
        .filter(ticket => normalizeCwd(ticket.driverId, ticket.workspaceCwd) !== updated.cwd)
      for (const ticket of open) {
        const blocked = this.host.deps.storage.settleTicket(
          ticket.ticketId,
          'blocked',
          { blockerCode: 'environment_lost', blockerMessage: '执行者工作目录已变更', attemptMode: 'none', summary: '执行者工作目录已变更' },
          'system:ticket-engine',
          Math.max(event.at, ticket.updatedAt),
          ticket.version,
        )
        effects.push(() => this.host.notifier.emitSettled(blocked, '执行者工作目录已变更'))
      }
      this.host.deps.storage.removeExecutorSessionMetadata(old.executorId, event.at)
      const workspace = this.host.deps.storage.getWorkspaceByLocator(updated.driverId, updated.cwd)
      if (!workspace && updated.mode === 'dispatch') {
        this.host.deps.storage.setExecutorMode(old.executorId, 'observe', event.at)
      }
    }
    if (
      !this.host.isExecutorPaused(old.executorId)
      && !this.host.state.drainingExecutors.has(old.executorId)
      && !this.host.hasDeferredBacklog(old.executorId)
      && event.seq != null
    ) {
      this.host.deps.storage.updateExecutorObservedSeq(old.executorId, event.seq, event.at)
    }
  }


  private handleAnomalySync(
    event: Extract<ExecutorEvent, { type: 'anomaly' }>,
    effects: Array<() => Promise<void>>,
  ): void {
    if (event.kind === 'unreachable') {
      const running = this.host.runningTicket(event.executorId)
      effects.push(() => this.host.notifier.notifyAlert(
        `执行者 ${event.executorId} 传输离线，保留现场等待重连`,
        'executor_unreachable',
        event.executorId,
        running?.ticketId,
      ))
      return
    }
    effects.push(async () => {
      this.host.deps.tasks.track(this.host.deps.locks.outside(async () => {
        const seq = this.host.deps.storage.getExecutor(event.executorId)?.lastObservedSeq ?? 0
        await this.host.replayExecutorSince(event.executorId, seq)
        await this.host.reconciler.handleIdleWithoutTurnEnd(event.executorId)
      }))
    })
  }


  private handleClosedSync(
    event: Extract<ExecutorEvent, { type: 'closed' }>,
    executor: Executor,
    effects: Array<() => Promise<void>>,
  ): void {
    this.teardownExecutorSync(executor.executorId, `执行者关闭：${event.reason}`, event.at, effects)
  }


  private handleInputCommittedSync(
    event: Extract<ExecutorEvent, { type: 'input_committed' }>,
    executor: Executor,
    effects: Array<() => Promise<void>>,
  ): void {
    this.host.state.expectStoppedAbort.delete(event.executorId)
    const enrolled = executor.mode !== 'unfollowed'
    if (event.origin === 'human' || event.origin === 'ria_forward') {
      const running = this.host.runningTicket(event.executorId)
      if (running) {
        if (isClaimed(running)) {
          this.host.recordTurnInput(event, false)
          if (event.origin === 'human') {
            effects.push(() => this.host.notifier.notifySessionUserMessage({
              executorId: executor.executorId,
              executorTitle: executor.title,
              text: event.text,
              runningTicketId: running.ticketId,
            }))
          }
        } else if (enrolled && event.origin === 'human') {
          effects.push(() => this.host.notifier.notifySessionUserMessage({
            executorId: executor.executorId,
            executorTitle: executor.title,
            text: event.text,
          }))
        }
        this.host.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
        return
      }
      if (this.host.observed && enrolled) {
        const peekSnapshot = this.host.peekDeferredTurnEnd(event.executorId)
        const accepted = this.host.observed.acceptInput(event, executor, peekSnapshot)
        if (accepted.started) return
        if (accepted.notifyUserMessage) {
          const msg = accepted.notifyUserMessage
          effects.push(() => this.host.notifier.notifySessionUserMessage(msg))
        }
      }
      this.host.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
      return
    }

    if (event.origin === 'ria_dispatch' || event.origin === 'ria_steer') {
      const running = this.host.runningTicket(event.executorId)
      if (!running) {
        this.host.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
        return
      }
      const attempt = currentAttempt(running)
      const cursor: CursorAdvance = { executorId: event.executorId, seq: event.seq, at: event.at }
      if (
        event.origin === 'ria_dispatch'
        && event.messageId
        && attempt
        && attempt.claimedSeq == null
        && attempt.dispatchMessageId === event.messageId
      ) {
        const updated = this.host.deps.storage.appendTicketEvent(
          {
            ticketId: running.ticketId,
            type: 'ticket.claimed',
            payload: { messageId: event.messageId, claimedAt: event.at, claimedSeq: event.seq },
            actor: 'system:executor',
            at: Math.max(event.at, running.updatedAt),
          },
          running.version,
          cursor,
        )
        effects.push(() => this.host.notifier.notifyTicket('ticket.claimed', updated))
        return
      }
      if (event.messageId && running.pendingMessageIds.includes(event.messageId)) {
        // A steer was actually committed and opened its follow-up turn; drop any held prior turn_end.
        this.host.state.deferredSteeringTurnEnd.delete(event.executorId)
        const updated = this.host.deps.storage.appendTicketEvent(
          {
            ticketId: running.ticketId,
            type: 'ticket.message_settled',
            payload: { messageId: event.messageId },
            actor: 'system:executor',
            at: Math.max(event.at, running.updatedAt),
          },
          running.version,
          cursor,
        )
        if (event.origin === 'ria_steer') this.host.recordTurnInput(event, false)
        effects.push(() => this.host.notifier.notifyTicket('ticket.message_settled', updated))
        return
      }
      if (event.origin === 'ria_steer') {
        const isAssist = event.messageId ? this.host.state.contextAssistMessageIds.has(event.messageId) : false
        if (isAssist && event.messageId) this.host.state.contextAssistMessageIds.delete(event.messageId)
        this.host.recordTurnInput(event, isAssist)
      }
      this.host.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
      return
    }

    if (event.origin === 'continued_reply') {
      const row = event.callId ? this.host.deps.storage.getContinuedQuestion(event.callId) : null
      if (row) {
        this.host.deps.storage.deleteContinuedQuestion(row.callId)
        if (row.ticketId !== null && event.callId) {
          const targetTicketId = row.ticketId
          // Pause subsequent events (e.g. fast turn_end) until resumeFromContinued finishes under ticketLock -> executorLock.
          this.host.state.continuedResumeBusy.add(event.executorId)
          effects.push(async () => {
            this.host.deps.tasks.track(this.host.deps.locks.outside(() => this.host.postHoc.resumeFromContinued(targetTicketId, event)))
          })
          return
        }
      }
      this.host.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
      return
    }

    this.host.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
  }


  private handleInputDiscardedSync(
    event: Extract<ExecutorEvent, { type: 'input_discarded' }>,
    effects: Array<() => Promise<void>>,
  ): void {
    const running = this.host.runningTicket(event.executorId)
    if (!running) {
      this.host.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
      return
    }
    const cursor: CursorAdvance = { executorId: event.executorId, seq: event.seq, at: event.at }
    const attempt = currentAttempt(running)
    if (attempt && attempt.claimedSeq == null && attempt.dispatchMessageId === event.messageId) {
      this.host.state.deferredSteeringTurnEnd.delete(event.executorId)
      const staleMessageIds = running.pendingMessageIds.filter(id => id !== event.messageId)
      const blocked = this.host.deps.storage.settleTicket(
        running.ticketId,
        'blocked',
        {
          blockerCode: 'environment_lost',
          blockerMessage: '投递消息被清理，未能领取',
          attemptMode: 'finalize_current',
          attemptOutcome: 'blocked',
          endSeq: event.seq,
          summary: '投递消息被清理，未能领取',
        },
        'system:ticket-engine',
        Math.max(event.at, running.updatedAt),
        running.version,
        cursor,
      )
      this.host.deps.liveDecision.clearTurnDeliveredRefKeys(event.executorId)
      this.host.queueOrphanMessageCleanup(event.executorId, staleMessageIds, effects)
      effects.push(async () => this.host.postSettlement(blocked, { claimed: false, executorId: event.executorId, release: 'wake' }))
      return
    }
    if (running.pendingMessageIds.includes(event.messageId)) {
      const heldTurnEnd = this.host.state.deferredSteeringTurnEnd.get(event.executorId)
      const willEmptyPending = running.pendingMessageIds.length === 1
      const updated = this.host.deps.storage.appendTicketEvent(
        {
          ticketId: running.ticketId,
          type: 'ticket.message_settled',
          payload: { messageId: event.messageId },
          actor: 'system:executor',
          at: Math.max(event.at, running.updatedAt),
        },
        running.version,
        willEmptyPending && heldTurnEnd ? null : cursor,
      )
      effects.push(() => this.host.notifier.notifyTicket('ticket.message_settled', updated))
      if (willEmptyPending && heldTurnEnd && updated.pendingMessageIds.length === 0) {
        // The turn already ended while waiting on this discarded steer; recover immediately into activeVerdicts.
        this.host.state.deferredSteeringTurnEnd.delete(event.executorId)
        const commitSeq = Math.max(heldTurnEnd.seq, event.seq)
        this.host.verdict.enterTurnEndVerdictSync(heldTurnEnd, updated, commitSeq, effects)
      }
      return
    }
    this.host.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
  }

}
