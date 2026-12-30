import type { ExecutorEvent, ProbeResult } from '../../executor/types.ts'
import type { ExecutorRegistry } from '../../executor/registry.ts'
import { executorBindingIssue } from '../../storage/executor-binding.ts'
import { autoRetryCount, currentAttempt, driverKindOf, isClaimed, pendingSteerMessageIds, runningPhase, unclaimedDispatchMessageId } from '../../storage/rules.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { Executor, Ticket, TicketDispatchedPayload } from '../../storage/types.ts'
import type { InspectorLifecycle } from './inspector-lifecycle.ts'
import type { LiveDecisionSlotManager } from './live-decision-slot.ts'
import type { LockManager } from './locks.ts'
import type { ClockPort } from '../ports.ts'
import type { TicketDispatcher } from './ticket-dispatcher.ts'
import type { ExecutorResetOptions, ExecutorResetReason, ExecutorResetResult } from './executor-reset.ts'

export interface ReconcileReport {
  driverId: string
  recoveredPending: string[]
  blockedTicketIds: string[]
  deferredTicketIds: string[]
  inspectorCleaned: string[]
  continuedAdded: string[]
  continuedRemoved: string[]
}

export interface TicketReconcilerDeps {
  storage: SupervisorStorage
  registry: ExecutorRegistry
  locks: LockManager
  clock: ClockPort
  liveDecision: LiveDecisionSlotManager
  dispatcher: TicketDispatcher
  inspectorLifecycle: InspectorLifecycle
  hasActiveVerdict: (ticketId: string) => boolean
  hasObservedSlot: (executorId: string) => boolean
  clearActiveVerdict: (ticketId: string) => number | null
  clearTurnDeliveredRefKeys: (executorId: string) => void
  resetExecutorRuntime: (executorId: string, reason: ExecutorResetReason, options?: ExecutorResetOptions) => ExecutorResetResult
  replayExecutorSince: (executorId: string, afterSeq: number) => Promise<void>
  notifyTicket: (event: string, ticket: Ticket, reason?: string) => Promise<void>
  postSettlement: (ticket: Ticket, opts: { claimed: boolean; executorId: string | null; release: 'wake' | 'block_queued' | 'block_environment' | 'none'; reason?: string }) => void
  flushEffects?: () => Promise<void>
}

export class TicketReconciler {
  private readonly deps: TicketReconcilerDeps

  constructor(deps: TicketReconcilerDeps) {
    this.deps = deps
  }

  /**
   * Boot reconciliation must not read whole cold session logs for idle executors.
   * Full probes are reserved for executors with in-flight work whose inbox and
   * continued-question state must be exact; fast probes rely only on stat() and
   * the projection cache.
   */
  private reconcileProbeMode(executorId: string): 'full' | 'fast' {
    if (this.deps.storage.listRunningTicketsForExecutor(executorId).length > 0) return 'full'
    if (this.deps.storage.listPendingDispatchesByExecutor(executorId).length > 0) return 'full'
    if (this.deps.storage.listContinuedQuestionsByExecutor(executorId).length > 0) return 'full'
    return 'fast'
  }

  private async probeFresh(executorId: string, mode?: 'full' | 'fast'): Promise<ProbeResult> {
    try {
      return await this.deps.registry.probe(executorId, mode === undefined ? undefined : { mode })
    } catch {
      return { status: 'unreachable' }
    }
  }

  private async settleBlockedLocked(
    ticketId: string,
    executorId: string,
    message: string,
    at: number,
    release: 'wake' | 'block_queued' | 'block_environment' | 'none',
    blockerCode: 'environment_lost' | 'choose_executor' = 'environment_lost',
    preClearedCommitSeq: number | null = null,
  ): Promise<Ticket | null> {
    let settled: Ticket | null = null
    let wasClaimed = false
    await this.deps.locks.withTicketLock(ticketId, () => this.deps.locks.withExecutorLock(executorId, () => {
      const current = this.deps.storage.getTicket(ticketId)
      if (!current || (current.status !== 'open' && current.status !== 'running')) return
      wasClaimed = isClaimed(current)
      const attemptMode = current.status === 'running' ? 'finalize_current' : 'none'
      const commitSeq = preClearedCommitSeq ?? this.deps.clearActiveVerdict(ticketId)
      const effectiveAt = Math.max(at, current.updatedAt)
      settled = this.deps.storage.settleTicket(
        ticketId,
        'blocked',
        {
          blockerCode,
          blockerMessage: message,
          attemptMode,
          attemptOutcome: attemptMode === 'finalize_current' ? 'blocked' : undefined,
          summary: message,
        },
        'system:reconcile',
        effectiveAt,
        current.version,
        commitSeq != null ? { executorId, seq: commitSeq, at: effectiveAt } : null,
      )
      this.deps.clearTurnDeliveredRefKeys(executorId)
    }))
    if (settled) {
      this.deps.postSettlement(settled, { claimed: wasClaimed, executorId, release })
    }
    return settled
  }

  private async failClosedExecutor(executorId: string, message: string, at: number): Promise<string[]> {
    const blockedIds: string[] = []
    // Reset actor runtime state first so postSettlement's drainDeferred cannot replay
    // stale deferred events on an archived/unreachable executor; preserve verdict commitSeq.
    let verdictTicketId: string | null = null
    let verdictCommitSeq: number | null = null
    await this.deps.locks.withExecutorLock(executorId, () => {
      const reset = this.deps.resetExecutorRuntime(executorId, 'reconcile_fail_closed')
      if (reset.verdict) {
        verdictTicketId = reset.verdict.ticketId
        verdictCommitSeq = reset.verdict.commitSeq
      }
    })
    const running = this.deps.storage.listRunningTicketsForExecutor(executorId)
    for (const ticket of running) {
      const preCommitSeq = verdictTicketId === ticket.ticketId ? verdictCommitSeq : null
      const blocked = await this.settleBlockedLocked(
        ticket.ticketId,
        executorId,
        message,
        at,
        'block_environment',
        'environment_lost',
        preCommitSeq,
      )
      if (blocked) blockedIds.push(blocked.ticketId)
    }
    const queued = await this.deps.dispatcher.blockQueuedTickets(executorId, 'environment_lost', message, at)
    for (const ticket of queued) blockedIds.push(ticket.ticketId)
    return blockedIds
  }

  private async hasCommittedMessageInLog(executor: Executor, messageId: string): Promise<boolean> {
    const driver = this.deps.registry.getDriver(executor.driverId)
    if (!driver) return false
    let events: ExecutorEvent[]
    try {
      events = await driver.replaySince(executor.executorId, executor.lastObservedSeq)
    } catch {
      return false
    }
    return events.some(event => event.type === 'input_committed' && event.messageId === messageId)
  }

  private async reconcilePendingForExecutor(
    executor: Executor,
    probe: ProbeResult,
  ): Promise<{ recovered: string[]; blocked: string[] }> {
    const recovered: string[] = []
    const blocked: string[] = []
    const pendingList = this.deps.storage.listPendingDispatchesByExecutor(executor.executorId)
    if (pendingList.length === 0) return { recovered, blocked }
    // A deferred cold read means the inbox/commit watermark could not be
    // inspected without loading an oversized log. Preserve the WAL intent
    // instead of guessing and risking a duplicate dispatch.
    if (probe.coldReadDeferred === true) return { recovered, blocked }

    const isAcp = driverKindOf(executor.driverId) === 'acp'
    const isRemoteDsh = executor.driverId.startsWith('dsh:')
    const at = this.deps.clock.now()

    for (const pending of pendingList) {
      if (isRemoteDsh && probe.status === 'unreachable') continue
      if (isAcp) {
        this.deps.storage.deletePendingDispatch(pending.ticketId)
        const settled = await this.settleBlockedLocked(
          pending.ticketId,
          executor.executorId,
          'ACP 驱动无法确认派发消息，按 Fail-closed 处理',
          at,
          'block_queued',
        )
        if (settled) blocked.push(settled.ticketId)
        continue
      }

      const inInbox = probe.pendingInputIds?.includes(pending.dispatchMessageId) ?? false
      const alreadyCommitted = inInbox ? false : await this.hasCommittedMessageInLog(executor, pending.dispatchMessageId)
      if (!inInbox && !alreadyCommitted) {
        this.deps.storage.deletePendingDispatch(pending.ticketId)
        const ticket = this.deps.storage.getTicket(pending.ticketId)
        if (!ticket || ticket.status === 'open') continue
        if (ticket.status === 'running') {
          const settled = await this.settleBlockedLocked(
            pending.ticketId,
            executor.executorId,
            '派发意图在重启后无法在收件箱或会话日志中确认',
            at,
            isClaimed(ticket) ? 'block_queued' : 'wake',
          )
          if (settled) blocked.push(settled.ticketId)
        }
        continue
      }

      let payload: TicketDispatchedPayload | null = null
      try {
        payload = JSON.parse(pending.payloadJson) as TicketDispatchedPayload
      } catch {
        payload = null
      }
      if (!payload) {
        this.deps.storage.deletePendingDispatch(pending.ticketId)
        const settled = await this.settleBlockedLocked(
          pending.ticketId,
          executor.executorId,
          '待确认派发记录损坏，按 Fail-closed 处理',
          at,
          'block_queued',
        )
        if (settled) blocked.push(settled.ticketId)
        continue
      }

      let completed: Ticket | null = null
      let alreadySettled = false
      let commitError: { message: string; blockerCode: 'environment_lost' | 'choose_executor' } | null = null
      await this.deps.locks.withTicketLock(pending.ticketId, () => this.deps.locks.withExecutorLock(executor.executorId, () => {
        const ticket = this.deps.storage.getTicket(pending.ticketId)
        if (!ticket || (ticket.status !== 'open' && ticket.status !== 'running')) {
          alreadySettled = true
          this.deps.storage.deletePendingDispatch(pending.ticketId)
          return
        }
        const effectiveAt = Math.max(this.deps.clock.now(), ticket.updatedAt)
        try {
          completed = this.deps.storage.completeDispatch({
            ticketId: pending.ticketId,
            expectedVersion: ticket.version,
            payload,
            actor: 'system:reconcile',
            at: effectiveAt,
            advanceCursor: pending.commitSeq != null ? { executorId: executor.executorId, seq: pending.commitSeq, at: effectiveAt } : null,
          })
          this.deps.clearActiveVerdict(pending.ticketId)
        } catch (error) {
          const currentExecutor = this.deps.storage.getExecutor(executor.executorId)
          const bindingIssue = executorBindingIssue(ticket, currentExecutor)
          commitError = {
            message: error instanceof Error ? error.message : String(error),
            blockerCode: bindingIssue?.blockerCode ?? 'environment_lost',
          }
          this.deps.storage.deletePendingDispatch(pending.ticketId)
        }
      }))
      if (alreadySettled) {
        if (inInbox) {
          await this.deps.locks.withExecutorLock(executor.executorId, async () => {
            try {
              await this.deps.registry.cancel(executor.executorId, { removeMessageIds: [pending.dispatchMessageId], abortTurn: false })
            } catch { /* best-effort inbox compensation for cancelled/settled ticket */ }
          })
        }
        continue
      }
      if (commitError !== null) {
        const failure: { message: string; blockerCode: 'environment_lost' | 'choose_executor' } = commitError
        if (inInbox) {
          await this.deps.locks.withExecutorLock(executor.executorId, async () => {
            try {
              await this.deps.registry.cancel(executor.executorId, { removeMessageIds: [pending.dispatchMessageId], abortTurn: false })
            } catch { /* best-effort inbox compensation */ }
          })
        }
        const settled = await this.settleBlockedLocked(
          pending.ticketId,
          executor.executorId,
          `重启恢复派发校验失败：${failure.message}`,
          at,
          'block_queued',
          failure.blockerCode,
        )
        if (settled) blocked.push(settled.ticketId)
        continue
      }
      if (completed) {
        recovered.push(pending.ticketId)
        await this.deps.flushEffects?.()
        await this.deps.notifyTicket('ticket.dispatched', completed, 'reconcile_pending_dispatch')
      }
    }
    return { recovered, blocked }
  }

  private reconcileContinued(executorId: string, probe: ProbeResult): { added: string[]; removed: string[] } {
    const added: string[] = []
    const removed: string[] = []
    if (probe.cold === true && probe.projectionFresh === false) return { added, removed }
    if (!probe.continuedQuestions) return { added, removed }
    const local = this.deps.storage.listContinuedQuestionsByExecutor(executorId)
    const localById = new Map(local.map(row => [row.callId, row]))
    const probeById = new Map(probe.continuedQuestions.map(item => [item.callId, item]))
    const activeRunning = this.deps.storage.listRunningTicketsForExecutor(executorId).find(ticket => isClaimed(ticket)) ?? null
    for (const item of probe.continuedQuestions) {
      if (localById.has(item.callId)) continue
      this.deps.storage.putContinuedQuestion({
        callId: item.callId,
        ticketId: activeRunning?.ticketId ?? null,
        executorId,
        questionsJson: JSON.stringify(item.questions),
        createdAt: this.deps.clock.now(),
      })
      added.push(item.callId)
    }
    for (const row of local) {
      if (!probeById.has(row.callId)) {
        this.deps.storage.deleteContinuedQuestion(row.callId)
        removed.push(row.callId)
      }
    }
    return { added, removed }
  }

  async reconcileDriver(driverId: string): Promise<ReconcileReport> {
    const report: ReconcileReport = {
      driverId,
      recoveredPending: [],
      blockedTicketIds: [],
      deferredTicketIds: [],
      inspectorCleaned: [],
      continuedAdded: [],
      continuedRemoved: [],
    }
    const driver = this.deps.registry.getDriver(driverId)
    const executors = this.deps.storage.listExecutorsByDriver(driverId)
    const at = this.deps.clock.now()

    if (!driver) {
      if (driverKindOf(driverId) === 'acp') {
        for (const executor of executors) {
          for (const item of this.deps.storage.listPendingDispatchesByExecutor(executor.executorId)) {
            this.deps.storage.deletePendingDispatch(item.ticketId)
          }
          const blocked = await this.failClosedExecutor(executor.executorId, 'ACP 驱动未注册，重启后无法确认现场', at)
          report.blockedTicketIds.push(...blocked)
        }
      }
      return report
    }

    await this.deps.registry.syncManagedExecutors(this.deps.liveDecision.managedExecutorIds(), driverId)

    for (const executor of executors) {
      const initialProbe = await this.probeFresh(executor.executorId, this.reconcileProbeMode(executor.executorId))
      const isRemoteDsh = executor.driverId.startsWith('dsh:')
      const isAcp = driverKindOf(executor.driverId) === 'acp'

      if (initialProbe.status === 'archived') {
        await this.deps.locks.withExecutorLock(executor.executorId, () => {
          this.deps.storage.applyExecutorMetaPatch(executor.executorId, { archived: true }, at)
        })
        const blocked = await this.failClosedExecutor(executor.executorId, '重启对账发现执行者已归档', at)
        report.blockedTicketIds.push(...blocked)
        continue
      }
      if (initialProbe.status === 'unreachable' && isRemoteDsh) {
        // Remote DSH offline: preserve running tickets and pending dispatches until reconnect.
        continue
      }
      if (initialProbe.status === 'unreachable' && isAcp) {
        for (const item of this.deps.storage.listPendingDispatchesByExecutor(executor.executorId)) {
          this.deps.storage.deletePendingDispatch(item.ticketId)
        }
        const blocked = await this.failClosedExecutor(executor.executorId, 'ACP 驱动不可达', at)
        report.blockedTicketIds.push(...blocked)
        continue
      }

      // 1. Reconcile pending WAL intents before replaying or waking open queues.
      const pendingResult = await this.reconcilePendingForExecutor(executor, initialProbe)
      report.recoveredPending.push(...pendingResult.recovered)
      report.blockedTicketIds.push(...pendingResult.blocked)

      // 2. Replay missed events since committed cursor for running tickets.
      const latestExecutor = this.deps.storage.getExecutor(executor.executorId) ?? executor
      const runningBefore = this.deps.storage.listRunningTicketsForExecutor(executor.executorId)
      const coldReadDeferred = initialProbe.cold === true && initialProbe.coldReadDeferred === true
      if (!coldReadDeferred && runningBefore.length > 0 && runningBefore.every(ticket => !this.deps.hasActiveVerdict(ticket.ticketId))) {
        await this.deps.replayExecutorSince(executor.executorId, latestExecutor.lastObservedSeq)
      }

      // 3. Re-probe fresh state after replay and inspect each remaining running ticket by runningPhase.
      const freshProbe = await this.probeFresh(executor.executorId, this.reconcileProbeMode(executor.executorId))
      const runningAfter = this.deps.storage.listRunningTicketsForExecutor(executor.executorId)
      const coldProjectionUncertain = freshProbe.cold === true && freshProbe.projectionFresh === false
      for (const ticket of runningAfter) {
        if (this.deps.hasActiveVerdict(ticket.ticketId)) continue
        if (!isClaimed(ticket)) {
          const dispatchMessageId = unclaimedDispatchMessageId(ticket)
          if (dispatchMessageId && !coldProjectionUncertain && freshProbe.pendingInputIds && !freshProbe.pendingInputIds.includes(dispatchMessageId)) {
            const blocked = await this.settleBlockedLocked(
              ticket.ticketId,
              executor.executorId,
              '重启对账时派发消息已不在收件箱',
              at,
              'wake',
            )
            if (blocked) report.blockedTicketIds.push(blocked.ticketId)
          }
          continue
        }
        // A claimed ticket can wait on background work and carry mid-turn steers at the
        // same time; inspect every orthogonal dimension instead of one exclusive phase.
        if (ticket.backgroundWorkIds.length > 0 && freshProbe.activeBackground) {
          const active = new Set(freshProbe.activeBackground.map(item => item.id))
          if (ticket.backgroundWorkIds.some(id => !active.has(id))) {
            const blocked = await this.settleBlockedLocked(
              ticket.ticketId,
              executor.executorId,
              '重启对账时后台工作已丢失',
              at,
              'block_queued',
            )
            if (blocked) {
              report.blockedTicketIds.push(blocked.ticketId)
              continue
            }
          }
        }
        const pendingSteers = pendingSteerMessageIds(ticket)
        if (pendingSteers.length > 0) {
          const allSteersGone = !coldProjectionUncertain && freshProbe.pendingInputIds !== undefined
            && pendingSteers.every(id => !freshProbe.pendingInputIds!.includes(id))
          if (freshProbe.status === 'idle' && allSteersGone) {
            const blocked = await this.settleBlockedLocked(
              ticket.ticketId,
              executor.executorId,
              '重启对账发现执行者已空闲且待领 steer 消息丢失',
              at,
              'block_queued',
            )
            if (blocked) report.blockedTicketIds.push(blocked.ticketId)
          }
          continue
        }
        if (!coldProjectionUncertain && ticket.backgroundWorkIds.length === 0 && freshProbe.status === 'idle') {
          const blocked = await this.settleBlockedLocked(
            ticket.ticketId,
            executor.executorId,
            '重启对账发现执行者已空闲但回合未正常收口',
            at,
            'block_queued',
          )
          if (blocked) report.blockedTicketIds.push(blocked.ticketId)
        }
      }

      // A deferred oversized cold log cannot be replayed or inspected without
      // risking the restart OOM; never leave its running tickets silently
      // running forever. Fail closed to blocked(environment_lost) and mark them
      // as deferred attention so the restart notice surfaces them for human
      // confirmation. Pending WAL intents stay preserved for a later audit.
      if (initialProbe.coldReadDeferred === true || freshProbe.coldReadDeferred === true) {
        const remainingRunning = this.deps.storage.listRunningTicketsForExecutor(executor.executorId)
        for (const ticket of remainingRunning) {
          report.deferredTicketIds.push(ticket.ticketId)
          const blocked = await this.settleBlockedLocked(
            ticket.ticketId,
            executor.executorId,
            '重启对账因冷日志过大（deferred）无法确认执行者状态，已标记为待确认',
            at,
            'block_queued',
          )
          if (blocked) report.blockedTicketIds.push(blocked.ticketId)
        }
      }

      // 4. Bidirectional continued_questions reconciliation.
      const continued = this.reconcileContinued(executor.executorId, freshProbe)
      report.continuedAdded.push(...continued.added)
      report.continuedRemoved.push(...continued.removed)

      // 5. Align committed cursor on idle enrolled sessions under executorLock.
      if (freshProbe.status !== 'unreachable' && freshProbe.status !== 'archived' && freshProbe.lastSeq != null) {
        await this.deps.locks.withExecutorLock(executor.executorId, () => {
          const currentExec = this.deps.storage.getExecutor(executor.executorId)
          if (!currentExec || currentExec.mode === 'unfollowed') return
          if (this.deps.storage.listRunningTicketsForExecutor(executor.executorId).length > 0) return
          if (this.deps.hasObservedSlot(executor.executorId)) return
          if (this.deps.storage.listPendingDispatchesByExecutor(executor.executorId).length > 0) return
          this.deps.storage.updateExecutorObservedSeq(executor.executorId, freshProbe.lastSeq!, at)
        })
      }

      // 6. Wake FIFO queue heads on this executor.
      // A deferred cold log cannot be reconciled without loading it; waking an
      // open queue head would resolve and read that oversized session at boot.
      if (!coldReadDeferred) await this.deps.dispatcher.wakeExecutorQueue(executor.executorId)
    }

    // 7. Reconcile uncleaned terminal inspector tickets for this driver.
    report.inspectorCleaned.push(...await this.deps.inspectorLifecycle.cleanupForDriver(driverId))

    // 8. Rescue open tickets without an executor belonging to this driver.
    for (const ticket of this.deps.storage.listOpenTicketsWithoutExecutorByDriver(driverId)) {
      if (ticket.status !== 'open') continue
      await this.deps.dispatcher.tryAutoDispatch(ticket.ticketId)
    }

    return report
  }

  async reconcileOnBoot(): Promise<ReconcileReport[]> {
    const reports: ReconcileReport[] = []
    for (const driverId of this.deps.registry.listDrivers()) {
      reports.push(await this.reconcileDriver(driverId))
    }
    const driversInStore = new Set(this.deps.storage.listExecutors().map(executor => executor.driverId))
    for (const driverId of driversInStore) {
      if (this.deps.registry.hasDriver(driverId)) continue
      reports.push(await this.reconcileDriver(driverId))
    }
    for (const ticket of this.deps.storage.listOpenTicketsWithoutExecutor()) {
      if (ticket.status !== 'open') continue
      await this.deps.dispatcher.tryAutoDispatch(ticket.ticketId)
    }
    return reports
  }

  /**
   * Handle anomaly('idle_without_turn_end') for an unclaimed running ticket whose dispatch
   * message is stranded in the session inbox. Strictly locked withTicketLock -> withExecutorLock.
   */
  async handleIdleWithoutTurnEnd(executorId: string): Promise<void> {
    const initial = this.deps.storage.listRunningTicketsForExecutor(executorId)[0] ?? null
    if (!initial || isClaimed(initial)) return
    let dispatchedNotice: Ticket | null = null
    let blockedNotice: Ticket | null = null

    await this.deps.locks.withTicketLock(initial.ticketId, () => this.deps.locks.withExecutorLock(executorId, async () => {
      const ticket = this.deps.storage.getTicket(initial.ticketId)
      if (!ticket || runningPhase(ticket, this.deps.hasActiveVerdict(ticket.ticketId)) !== 'unclaimed') return
      const attempt = currentAttempt(ticket)
      if (!attempt || !attempt.dispatchMessageId) return
      const probe = await this.probeFresh(executorId)
      if (!probe.pendingInputIds?.includes(attempt.dispatchMessageId)) return

      const at = Math.max(this.deps.clock.now(), ticket.updatedAt)
      if (autoRetryCount(ticket) >= 1) {
        try {
          await this.deps.registry.cancel(executorId, { removeMessageIds: [attempt.dispatchMessageId], abortTurn: false })
        } catch { /* best effort */ }
        blockedNotice = this.deps.storage.settleTicket(
          ticket.ticketId,
          'blocked',
          {
            blockerCode: 'environment_lost',
            blockerMessage: '派发消息滞留在收件箱且自动重试已耗尽',
            attemptMode: 'finalize_current',
            attemptOutcome: 'blocked',
            summary: '派发消息滞留在收件箱且自动重试已耗尽',
          },
          'system:reconcile',
          at,
          ticket.version,
        )
        return
      }

      try {
        await this.deps.registry.cancel(executorId, { removeMessageIds: [attempt.dispatchMessageId], abortTurn: false })
      } catch {
        return
      }
      const executor = this.deps.storage.getExecutor(executorId)
      if (!executor) {
        blockedNotice = this.deps.storage.settleTicket(
          ticket.ticketId,
          'blocked',
          {
            blockerCode: 'environment_lost',
            blockerMessage: '派发消息滞留后执行者已不存在',
            attemptMode: 'finalize_current',
            attemptOutcome: 'blocked',
            summary: '派发消息滞留后执行者已不存在',
          },
          'system:reconcile',
          at,
          ticket.version,
        )
        return
      }
      const text = this.deps.dispatcher.buildFullBrief(ticket, executor)
      const result = await this.deps.dispatcher.continueInSlot({
        ticket,
        executor,
        text,
        trigger: 'auto_retry',
        prevOutcome: 'transient_error',
        prevEndSeq: null,
        prevError: 'idle_without_turn_end',
        actor: 'system:reconcile',
        at,
        attachments: ticket.attachments,
      })
      if (result.ok) {
        dispatchedNotice = result.ticket
      } else {
        const current = this.deps.storage.getTicket(ticket.ticketId)
        if (current && current.status === 'running') {
          blockedNotice = this.deps.storage.settleTicket(
            ticket.ticketId,
            'blocked',
            {
              blockerCode: 'environment_lost',
              blockerMessage: `派发消息滞留后补发失败：${result.error}`,
              attemptMode: 'finalize_current',
              attemptOutcome: 'blocked',
              summary: '派发消息滞留后补发失败',
            },
            'system:reconcile',
            Math.max(at, current.updatedAt),
            current.version,
          )
        }
      }
    }))

    if (dispatchedNotice) {
      await this.deps.notifyTicket('ticket.dispatched', dispatchedNotice, 'idle_without_turn_end_retry')
    }
    if (blockedNotice) {
      this.deps.postSettlement(blockedNotice, { claimed: false, executorId, release: 'wake' })
    }
  }
}
