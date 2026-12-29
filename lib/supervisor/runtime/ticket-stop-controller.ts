import { isClaimed, normalizeCwd, ticketExecutorId } from '../../storage/rules.ts'
import type { CursorAdvance } from '../../storage/storage.ts'
import type { Ticket } from '../../storage/types.ts'
import type { TicketEngineHost } from './ticket-engine-host.ts'
import type { BatchCancellationEffect, StopTicketsOptions, StopTicketsResult } from './ticket-engine.ts'

export class TicketStopController {
  private readonly host: TicketEngineHost

  constructor(host: TicketEngineHost) {
    this.host = host
  }

  async completeBatchCancellations(
    effects: readonly BatchCancellationEffect[],
    excludeQueuedIds?: ReadonlySet<string>,
  ): Promise<void> {
    const running: Array<{ effect: BatchCancellationEffect; abortTurn: boolean }> = []
    for (const effect of effects) {
      if (effect.previousStatus !== 'running' || effect.executorId === null) continue
      const executorId = effect.executorId
      const entry = this.host.state.activeVerdicts.get(effect.ticket.ticketId)
      if (entry) this.host.state.activeVerdicts.delete(effect.ticket.ticketId)
      const abortTurn = entry === undefined
      if (abortTurn) this.host.state.expectStoppedAbort.add(executorId)
      this.host.state.deferredSteeringTurnEnd.delete(executorId)
      this.host.deps.liveDecision.settleAllForStop(executorId, 'reject')
      this.host.deps.liveDecision.clearTurnDeliveredRefKeys(executorId)
      running.push({ effect, abortTurn })
    }
    for (const item of running) {
      const executorId = item.effect.executorId
      if (executorId === null) continue
      await this.host.deps.locks.withExecutorLock(executorId, async () => {
        try {
          await this.host.deps.registry.cancel(executorId, {
            removeMessageIds: [...item.effect.pendingMessageIds],
            stopBackgroundIds: [...item.effect.backgroundWorkIds],
            abortTurn: item.abortTurn,
          })
        } catch { /* executor may already be gone */ }
      })
    }
    await this.host.effects.flush()
    for (const effect of effects) {
      if (effect.previousStatus === 'running' && effect.executorId !== null) {
        await this.host.drainDeferred(effect.executorId)
        await this.host.applyRelease(effect.executorId, effect.wasClaimed ? 'block_queued' : 'wake', excludeQueuedIds)
        const exec = this.host.deps.storage.getExecutor(effect.executorId)
        if (exec && exec.mode === 'unfollowed' && !this.host.deps.liveDecision.isBridgeActive(effect.executorId)) {
          await this.host.syncManagedForDriver(exec.driverId)
        }
      } else if (effect.previousStatus === 'open' && effect.executorId !== null) {
        const executorId = effect.executorId
        if (!this.host.hasOccupancy(executorId)) await this.host.dispatcher.wakeExecutorQueue(executorId)
      } else {
        // settlement effects are emitted by the committed domain-event exit
      }
    }
  }

  // ---------- event ingestion (zero outbound awaits inside executorLock) ----------


  async stopTickets(opts: StopTicketsOptions): Promise<StopTicketsResult> {
    const at = Math.max(this.host.deps.clock.now(), this.host.deps.storage.maxTicketUpdatedAt())
    const includeQueued = opts.includeQueued ?? opts.scope !== 'ticket'
    const pauseReason = opts.reason?.trim() || '用户暂停'
    const cancelReason = opts.reason?.trim() || 'user_cancelled'
    const statuses: Ticket['status'][] = opts.mode === 'cancel'
      ? ['open', 'running', 'blocked']
      : ['open', 'running']
    const activeCandidates = this.host.deps.storage.listTicketsByStatuses(statuses)

    // Idempotent check for repeated single-ticket stop calls.
    if (this.isIdempotentSingleTicketStop(opts)) {
      return { ok: true, stoppedTicketIds: [], pausedPlanIds: [], idempotent: true }
    }

    const targetTickets = this.resolveStopTargets(opts, activeCandidates)

    const stopped: string[] = []
    const phaseA = this.freezeStopTargets(targetTickets, opts, at, pauseReason, cancelReason, includeQueued)
    const { pausedPlanIds, releasedOpenExecutors, deferredToPhaseB } = phaseA
    for (const ticket of phaseA.phaseATickets) {
      stopped.push(ticket.ticketId)
    }

    // Clear in-flight observed slots for range stops so late classifications cannot spawn ghost tickets.
    const clearedObservedExecutors = await this.clearObservedSlotsForStop(opts)

    // Phase B: stop each running ticket (and any open ticket that had an in-flight WAL dispatch) under ticketLock.
    const stoppedRunningExecutors = new Set<string>()
    const phaseBTargets = [...targetTickets.filter(ticket => ticket.status === 'running'), ...deferredToPhaseB]
    for (const target of phaseBTargets) {
      const result = await this.stopRunningTicket(target, opts, at, pauseReason, cancelReason)
      if (!result) continue
      stopped.push(result.ticket.ticketId)
      if (result.executorId) {
        stoppedRunningExecutors.add(result.executorId)
        this.host.postSettlement(result.ticket, {
          claimed: result.wasClaimed,
          executorId: result.executorId,
          release: result.wasClaimed ? 'block_queued' : 'wake',
          reason: opts.mode === 'pause' ? pauseReason : cancelReason,
        })
      } else if (result.releasedOpenExecutorId) {
        releasedOpenExecutors.add(result.releasedOpenExecutorId)
      }
    }

    // Abort any explicitly requested ticketless busy sessions.
    const abortedSessionIds = await this.abortTicketlessSessions(opts.abortSessions ?? [], stoppedRunningExecutors)
    await this.host.effects.flush()

    // Drain any executors whose observedSlot was cleared without a running ticket settlement.
    for (const executorId of clearedObservedExecutors) {
      if (stoppedRunningExecutors.has(executorId)) continue
      await this.host.drainDeferred(executorId)
      if (!this.host.hasOccupancy(executorId)) await this.host.dispatcher.wakeExecutorQueue(executorId)
    }

    // Wake queues for executors where an open ticket was cancelled (in case head shifted on an idle executor).
    for (const executorId of releasedOpenExecutors) {
      if (stoppedRunningExecutors.has(executorId)) continue
      if (!this.host.hasOccupancy(executorId)) await this.host.dispatcher.wakeExecutorQueue(executorId)
    }

    const uniquePausedPlans = [...new Set(pausedPlanIds)]
    for (const planId of uniquePausedPlans) {
      if (this.host.deps.syncPausedPlanSchedule) {
        this.host.deps.tasks.track(Promise.resolve(this.host.deps.syncPausedPlanSchedule(planId)))
      }
    }
    return {
      ok: true,
      stoppedTicketIds: [...new Set(stopped)],
      pausedPlanIds: uniquePausedPlans,
      ...(abortedSessionIds.length > 0 ? { abortedSessionIds } : {}),
    }
  }


  private isIdempotentSingleTicketStop(opts: StopTicketsOptions): boolean {
    if (opts.scope !== 'ticket' || !opts.ticketIds || opts.ticketIds.length === 0) return false
    const requested = opts.ticketIds.map(id => this.host.deps.storage.getTicket(id)).filter((ticket): ticket is Ticket => ticket !== null)
    return requested.length === opts.ticketIds.length && requested.every(ticket =>
      opts.mode === 'cancel'
        ? ticket.status === 'cancelled'
        : (ticket.status === 'blocked' && ticket.blockerCode === 'user_paused'))
  }


  private resolveStopTargets(opts: StopTicketsOptions, activeCandidates: Ticket[]): Ticket[] {
    if (opts.ticketIds && opts.ticketIds.length > 0) {
      const ids = new Set(opts.ticketIds)
      return activeCandidates.filter(ticket => ids.has(ticket.ticketId))
    }
    if (opts.scope === 'all') return activeCandidates
    if (opts.scope === 'executor') {
      const ids = new Set(opts.executorIds ?? [])
      return activeCandidates.filter(ticket => {
        const execId = ticket.status === 'blocked' ? ticketExecutorId(ticket) : ticket.executorId
        return execId !== null && ids.has(execId)
      })
    }
    if (opts.scope === 'workspace') {
      return activeCandidates.filter(ticket => this.matchesWorkspaceFilter(ticket.driverId, ticket.workspaceCwd, opts))
    }
    return []
  }


  private freezeStopTargets(
    targetTickets: Ticket[],
    opts: StopTicketsOptions,
    at: number,
    pauseReason: string,
    cancelReason: string,
    includeQueued: boolean,
  ): { phaseATickets: Ticket[]; pausedPlanIds: string[]; releasedOpenExecutors: Set<string>; deferredToPhaseB: Ticket[] } {
    const pausedPlanIds: string[] = []
    const phaseATickets: Ticket[] = []
    const releasedOpenExecutors = new Set<string>()
    const deferredToPhaseB: Ticket[] = []
    // Phase A: atomically freeze open (and blocked for cancel) tickets and pause affected/executing active plans.
    this.host.deps.storage.transaction(() => {
      const targetIds = targetTickets.map(ticket => ticket.ticketId)
      if (opts.mode === 'pause') {
        if (targetIds.length > 0) {
          pausedPlanIds.push(...this.host.deps.storage.pauseActivePlansForTickets(targetIds, at, pauseReason))
        }
        if (opts.scope === 'all') {
          pausedPlanIds.push(...this.host.deps.storage.pauseExecutingActivePlans(at, pauseReason))
        }
      }
      for (const ticket of targetTickets) {
        if (ticket.status === 'running') continue
        if (ticket.status === 'open' && opts.scope !== 'ticket' && !includeQueued) continue
        // Never settle an open ticket out from under an in-flight WAL dispatch; defer it to Phase B under ticketLock.
        if (ticket.status === 'open' && this.host.deps.storage.getPendingDispatch(ticket.ticketId) !== null) {
          deferredToPhaseB.push(ticket)
          continue
        }
        if (opts.mode === 'pause') {
          if (ticket.status !== 'open') continue
          phaseATickets.push(this.host.deps.storage.settleTicket(
            ticket.ticketId,
            'blocked',
            { blockerCode: 'user_paused', blockerMessage: pauseReason, attemptMode: 'none', summary: pauseReason },
            'system:stop',
            at,
            ticket.version,
          ))
        } else {
          if (ticket.status === 'open' && ticket.executorId !== null) releasedOpenExecutors.add(ticket.executorId)
          phaseATickets.push(this.host.deps.storage.settleTicket(
            ticket.ticketId,
            'cancelled',
            { resolution: { outcome: 'cancelled', reason: cancelReason }, attemptMode: 'none', reviewedBy: 'user' },
            'system:stop',
            at,
            ticket.version,
          ))
        }
      }
    })
    return { phaseATickets, pausedPlanIds, releasedOpenExecutors, deferredToPhaseB }
  }


  private async clearObservedSlotsForStop(opts: StopTicketsOptions): Promise<string[]> {
    const clearedObservedExecutors: string[] = []
    if (opts.scope === 'ticket') return clearedObservedExecutors
    const executorsToClear = opts.scope === 'executor'
      ? (opts.executorIds ?? [])
      : opts.scope === 'workspace'
        ? this.host.deps.storage.listExecutors()
          .filter(exec => this.matchesWorkspaceFilter(exec.driverId, exec.cwd, opts))
          .map(exec => exec.executorId)
        : this.host.deps.storage.listExecutors().map(exec => exec.executorId)
    for (const executorId of executorsToClear) {
      let hadSlot = false
      await this.host.deps.locks.withExecutorLock(executorId, () => {
        hadSlot = this.host.observed?.clearSlot(executorId) ?? false
      })
      if (hadSlot) clearedObservedExecutors.push(executorId)
    }
    return clearedObservedExecutors
  }


  private async stopRunningTicket(
    target: Ticket,
    opts: StopTicketsOptions,
    at: number,
    pauseReason: string,
    cancelReason: string,
  ): Promise<{ ticket: Ticket; executorId: string | null; wasClaimed: boolean; releasedOpenExecutorId?: string | null } | null> {
    let settled: Ticket | null = null
    let stoppedExecutorId: string | null = null
    let releasedOpenExecutorId: string | null = null
    let wasClaimed = false
    await this.host.deps.locks.withTicketLock(target.ticketId, async () => {
      const fresh = this.host.deps.storage.getTicket(target.ticketId)
      if (!fresh) return
      if (fresh.status === 'open' || (fresh.status === 'blocked' && opts.mode === 'cancel')) {
        const effectiveAt = Math.max(at, fresh.updatedAt)
        if (opts.mode === 'pause') {
          if (fresh.status !== 'open') return
          settled = this.host.deps.storage.settleTicket(
            fresh.ticketId,
            'blocked',
            { blockerCode: 'user_paused', blockerMessage: pauseReason, attemptMode: 'none', summary: pauseReason },
            'system:stop',
            effectiveAt,
            fresh.version,
          )
        } else {
          if (fresh.status === 'open' && fresh.executorId !== null) releasedOpenExecutorId = fresh.executorId
          settled = this.host.deps.storage.settleTicket(
            fresh.ticketId,
            'cancelled',
            { resolution: { outcome: 'cancelled', reason: cancelReason }, attemptMode: 'none', reviewedBy: 'user' },
            'system:stop',
            effectiveAt,
            fresh.version,
          )
        }
        return
      }
      if (fresh.status !== 'running' || fresh.executorId === null) return
      const executorId = fresh.executorId
      stoppedExecutorId = executorId
      await this.host.deps.locks.withExecutorLock(executorId, async () => {
        const ticket = this.host.deps.storage.getTicket(target.ticketId)
        if (!ticket || ticket.status !== 'running' || ticket.executorId !== executorId) return
        const entry = this.host.state.activeVerdicts.get(ticket.ticketId)
        wasClaimed = isClaimed(ticket)
        const abortTurn = !(opts.scope === 'ticket' && entry !== undefined)
        if (abortTurn) {
          this.host.state.expectStoppedAbort.add(executorId)
        }
        this.host.state.deferredSteeringTurnEnd.delete(executorId)
        try {
          await this.host.deps.registry.cancel(executorId, {
            removeMessageIds: [...ticket.pendingMessageIds],
            stopBackgroundIds: [...ticket.backgroundWorkIds],
            abortTurn,
          })
        } catch { /* executor may already be gone; settle fail-closed below */ }
        this.host.deps.liveDecision.settleAllForStop(executorId, 'reject')
        const current = this.host.deps.storage.getTicket(ticket.ticketId)
        if (!current || current.status !== 'running') return
        const effectiveAt = Math.max(at, current.updatedAt)
        const cursor: CursorAdvance | null = entry?.commitSeq != null
          ? { executorId, seq: entry.commitSeq, at: effectiveAt }
          : null
        if (opts.mode === 'pause') {
          settled = this.host.deps.storage.settleTicket(
            ticket.ticketId,
            'blocked',
            {
              blockerCode: 'user_paused',
              blockerMessage: pauseReason,
              attemptMode: 'finalize_current',
              attemptOutcome: 'blocked',
              endSeq: entry?.endSeq,
              latestReply: entry?.snapshot.finalText,
              summary: pauseReason,
            },
            'system:stop',
            effectiveAt,
            current.version,
            cursor,
          )
        } else {
          settled = this.host.deps.storage.settleTicket(
            ticket.ticketId,
            'cancelled',
            {
              resolution: { outcome: 'cancelled', reason: cancelReason },
              attemptMode: 'finalize_current',
              attemptOutcome: 'cancelled',
              endSeq: entry?.endSeq,
              latestReply: entry?.snapshot.finalText,
              reviewedBy: 'user',
            },
            'system:stop',
            effectiveAt,
            current.version,
            cursor,
          )
        }
        if (entry) this.host.state.activeVerdicts.delete(ticket.ticketId)
        this.host.deps.liveDecision.clearTurnDeliveredRefKeys(executorId)
      })
    })
    if (settled === null) return null
    return { ticket: settled, executorId: stoppedExecutorId, wasClaimed, releasedOpenExecutorId }
  }


  private async abortTicketlessSessions(
    executorIds: readonly string[],
    stoppedRunningExecutors: ReadonlySet<string>,
  ): Promise<string[]> {
    const abortedSessionIds: string[] = []
    for (const executorId of executorIds) {
      if (stoppedRunningExecutors.has(executorId)) continue
      await this.host.deps.locks.withExecutorLock(executorId, async () => {
        if (this.host.hasRunningTicket(executorId)) return
        this.host.state.expectStoppedAbort.add(executorId)
        this.host.deps.liveDecision.settleAllForStop(executorId, 'reject')
        try {
          await this.host.deps.registry.cancel(executorId, { abortTurn: true })
          abortedSessionIds.push(executorId)
        } catch { /* best effort */ }
      })
    }
    return abortedSessionIds
  }

  // ---------- unfollow & continued_reply ----------


  async applyScopeUnfollow(executorId: string): Promise<boolean> {
    let driverId: string | null = null
    let remainingIds: string[] = []
    let clearedObserved = false
    await this.host.deps.locks.withExecutorLock(executorId, () => {
      const executor = this.host.deps.storage.getExecutor(executorId)
      if (!executor) return
      driverId = executor.driverId
      this.host.deps.storage.setExecutorMode(executorId, 'unfollowed', this.host.deps.clock.now())
      clearedObserved = this.host.observed?.clearSlot(executorId) ?? false
      const running = this.host.deps.storage.listRunningTicketsForExecutor(executorId)
      const queued = this.host.deps.storage.listOpenTicketsForExecutor(executorId)
      remainingIds = [...running, ...queued].map(ticket => ticket.ticketId)
      if (remainingIds.length === 0) {
        this.host.clearDeferredState(executorId)
        this.host.deps.liveDecision.settleAllForUnfollow(executorId)
      } else {
        this.host.deps.liveDecision.settleUnownedForUnfollow(executorId)
      }
    })
    if (driverId === null) return false
    await this.host.syncManagedForDriver(driverId)
    if (remainingIds.length > 0) {
      if (clearedObserved) {
        await this.host.drainDeferred(executorId)
        if (!this.host.hasOccupancy(executorId)) await this.host.dispatcher.wakeExecutorQueue(executorId)
      }
      await this.host.notifier.notifyAlert(
        `已取关执行者 ${executorId}，其上仍有 ${remainingIds.length} 张在途/排队工单（${remainingIds.join('、')}）将继续跟完，如需取消或改派请明确告知`,
        'other',
        executorId,
      )
    }
    return true
  }


  private matchesWorkspaceFilter(
    driverId: string,
    cwd: string,
    opts: StopTicketsOptions,
  ): boolean {
    const normalized = normalizeCwd(driverId, cwd)
    if (opts.workspaceLocators && opts.workspaceLocators.length > 0) {
      return opts.workspaceLocators.some(loc =>
        loc.driverId === driverId && normalizeCwd(loc.driverId, loc.cwd) === normalized
      )
    }
    const cwds = opts.workspaceCwds ?? []
    return cwds.some(raw => normalizeCwd(driverId, raw) === normalized)
  }

}
