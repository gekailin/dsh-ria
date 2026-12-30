import type { ExecutorEvent, ExecutorInteractionRequest, InteractionDecision, InteractionResolution, ModelRef } from '../../executor/types.ts'
import type { ExecutorRegistry } from '../../executor/registry.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { RiaSettings, Ticket } from '../../storage/types.ts'
import type { InspectorLifecycle } from './inspector-lifecycle.ts'
import type { LiveDecisionSlotManager, SlotWinner } from './live-decision-slot.ts'
import type { LockManager, TaskTracker } from './locks.ts'
import type { ObservedSlotManager } from './observed-slot.ts'
import type { ChatOutboundPort, ClockPort, IdGeneratorPort, JudgePort, TurnEndSnapshot } from '../ports.ts'
import { TicketDispatcher } from './ticket-dispatcher.ts'
import type { DispatchOutcome } from './ticket-dispatcher.ts'
import { TicketReconciler } from './ticket-reconciler.ts'
import type { ReconcileReport } from './ticket-reconciler.ts'
import { TicketRuntimeState } from './ticket-runtime-state.ts'
import type { ActiveVerdictEntry } from './ticket-runtime-state.ts'
import { TicketNotifier } from './ticket-notifier.ts'
import { TicketEffectExit } from './ticket-effect-exit.ts'
import type { CommittedDomainEvent } from '../../storage/domain-events.ts'
import { snapshotFromTurnEnd } from './ticket-transitions.ts'
import type { ReleaseMode } from './ticket-transitions.ts'
import { TicketIngress } from './ticket-ingress.ts'
import { TicketVerdictWindow } from './ticket-verdict-window.ts'
import { TicketStopController } from './ticket-stop-controller.ts'
import { TicketSteerController } from './ticket-steer-controller.ts'
import { TicketPostHocController } from './ticket-posthoc.ts'
import type { TicketEngineHost } from './ticket-engine-host.ts'
import { applyExecutorReset } from './executor-reset.ts'
import type { ExecutorResetOptions, ExecutorResetReason, ExecutorResetResult } from './executor-reset.ts'

export type { DispatchOutcome, ReconcileReport }

export interface TicketEngineDeps {
  storage: SupervisorStorage
  registry: ExecutorRegistry
  locks: LockManager
  tasks: TaskTracker
  judge: JudgePort
  clock: ClockPort
  ids: IdGeneratorPort
  chat: ChatOutboundPort
  getSettings: () => RiaSettings
  /** Optional Chat model lookup for Inspector session creation (`inspectorConfig ?? getChatModel`). */
  getChatModel?: () => Promise<ModelRef | null> | ModelRef | null
  liveDecision: LiveDecisionSlotManager
  inspectorLifecycle: InspectorLifecycle
  audit?: (entry: Record<string, unknown>) => void
  onTicketSettled?: (ticket: Ticket) => Promise<void> | void
  syncPausedPlanSchedule?: (planId: string) => Promise<void>
}

export interface ActiveVerdictView {
  ticketId: string
  executorId: string
  attemptNo: number
  claimedSeq: number
  endSeq: number
  commitSeq: number | null
  baseVersion: number
  deferredCount: number
}

export interface BatchCancellationEffect {
  ticket: Ticket
  previousStatus: Ticket['status']
  executorId: string | null
  wasClaimed: boolean
  wasInActiveVerdict?: boolean
  pendingMessageIds: string[]
  backgroundWorkIds: string[]
  reason: string
}

export interface SteerTicketOptions {
  ticketId: string
  message: string
  kind?: 'user' | 'context_assist'
  interruptAndContinue?: boolean
  activeTurnWakeTicketIds?: ReadonlySet<string>
  reservationHeld?: boolean
}

export interface SteerTicketResult {
  ok: boolean
  code?: 'ticket_busy' | 'not_running' | 'not_claimed' | 'need_user_confirm' | 'context_assist_disabled' | 'not_awake' | 'already_used' | 'not_enrolled' | 'delivery_failed'
  reason?: string
  messageId?: string
}

export interface StopTicketsOptions {
  mode: 'pause' | 'cancel'
  scope: 'ticket' | 'executor' | 'workspace' | 'all'
  ticketIds?: string[]
  executorIds?: string[]
  workspaceCwds?: string[]
  workspaceLocators?: Array<{ driverId: string; cwd: string }>
  includeQueued?: boolean
  reason?: string
  abortSessions?: string[]
  /** Actor recorded on settlements; Chat tools use ria_chat so results are not echoed back. */
  actor?: string
}

export interface StopTicketsResult {
  ok: boolean
  stoppedTicketIds: string[]
  pausedPlanIds: string[]
  idempotent?: boolean
  abortedSessionIds?: string[]
}

export interface AnswerContinuedResult {
  ok: boolean
  code?: 'not_found' | 'crosstalk_blocked' | 'delivery_failed'
  reason?: string
  runningTicketId?: string
  ticket?: Ticket | null
}

const MAX_DEFERRED_EVENTS = 256

export class TicketEngine implements TicketEngineHost {
  readonly deps: TicketEngineDeps
  readonly dispatcher: TicketDispatcher
  readonly reconciler: TicketReconciler
  readonly state = new TicketRuntimeState()
  readonly notifier: TicketNotifier
  readonly effects: TicketEffectExit
  readonly ingress: TicketIngress
  readonly verdict: TicketVerdictWindow
  readonly stop: TicketStopController
  readonly steer: TicketSteerController
  readonly postHoc: TicketPostHocController
  observed: ObservedSlotManager | null = null

  constructor(deps: TicketEngineDeps) {
    this.deps = deps
    this.notifier = new TicketNotifier({
      storage: deps.storage,
      chat: deps.chat,
      clock: deps.clock,
      audit: deps.audit,
      onTicketSettled: deps.onTicketSettled,
    })
    this.dispatcher = new TicketDispatcher({
      storage: deps.storage,
      registry: deps.registry,
      locks: deps.locks,
      tasks: deps.tasks,
      judge: deps.judge,
      clock: deps.clock,
      ids: deps.ids,
      chat: deps.chat,
      ...(deps.getChatModel !== undefined ? { getChatModel: deps.getChatModel } : {}),
      hasOccupancy: executorId => this.hasOccupancy(executorId),
      syncManagedForDriver: driverId => this.syncManagedForDriver(driverId),
      notifyTicket: (event, ticket, reason) => this.notifier.notifyTicket(event, ticket, reason),
      flushEffects: () => this.effects.flush(),
    })
    this.effects = new TicketEffectExit({
      notifier: this.notifier,
      dispatcher: this.dispatcher,
      storage: deps.storage,
      clock: deps.clock,
      tasks: deps.tasks,
      locks: deps.locks,
      liveDecision: deps.liveDecision,
      drainDeferred: executorId => this.drainDeferred(executorId),
      syncManagedForDriver: driverId => this.syncManagedForDriver(driverId),
    })
    this.reconciler = new TicketReconciler({
      storage: deps.storage,
      registry: deps.registry,
      locks: deps.locks,
      clock: deps.clock,
      liveDecision: deps.liveDecision,
      dispatcher: this.dispatcher,
      inspectorLifecycle: deps.inspectorLifecycle,
      hasActiveVerdict: ticketId => this.state.activeVerdicts.has(ticketId),
      hasObservedSlot: executorId => this.observed?.hasSlot(executorId) ?? false,
      clearActiveVerdict: ticketId => {
        const entry = this.state.activeVerdicts.get(ticketId)
        if (!entry) return null
        this.state.activeVerdicts.delete(ticketId)
        return entry.commitSeq
      },
      clearTurnDeliveredRefKeys: executorId => this.deps.liveDecision.clearTurnDeliveredRefKeys(executorId),
      resetExecutorRuntime: (executorId, reason, options) => this.resetExecutorRuntime(executorId, reason, options),
      replayExecutorSince: (executorId, afterSeq) => this.replayExecutorSince(executorId, afterSeq),
      notifyTicket: (event, ticket, reason) => this.notifier.notifyTicket(event, ticket, reason),
      postSettlement: (ticket, opts) => this.postSettlement(ticket, opts),
      flushEffects: () => this.effects.flush(),
    })
    this.ingress = new TicketIngress(this)
    this.verdict = new TicketVerdictWindow(this)
    this.stop = new TicketStopController(this)
    this.steer = new TicketSteerController(this)
    this.postHoc = new TicketPostHocController(this)
  }

  attachObserved(observed: ObservedSlotManager): void {
    this.observed = observed
  }

  handleCommittedDomainEvents(events: readonly CommittedDomainEvent[]): void {
    if (events.length === 0) return
    void this.effects.enqueue(events)
  }

  clearTurnScopedSets(): void {
    this.state.clearTurnScopedSets()
  }

  hasActiveVerdict(ticketId: string): boolean {
    return this.state.activeVerdicts.has(ticketId)
  }

  deferredEventCount(executorId: string): number {
    return this.state.deferredEventCount(executorId)
  }

  activeVerdictCancelInfo(ticketId: string): { commitSeq: number | null; endSeq: number; latestReply: string } | null {
    const entry = this.state.activeVerdicts.get(ticketId)
    if (!entry) return null
    return { commitSeq: entry.commitSeq, endSeq: entry.endSeq, latestReply: entry.snapshot.finalText }
  }

  activeVerdictViews(): ActiveVerdictView[] {
    return [...this.state.activeVerdicts.values()].map(entry => ({
      ticketId: entry.ticketId,
      executorId: entry.executorId,
      attemptNo: entry.attemptNo,
      claimedSeq: entry.claimedSeq,
      endSeq: entry.endSeq,
      commitSeq: entry.commitSeq,
      baseVersion: entry.baseVersion,
      deferredCount: this.state.deferredEvents.get(entry.executorId)?.length ?? 0,
    }))
  }

  async drain(): Promise<void> {
    await this.deps.tasks.drain()
    await this.effects.flush()
    await this.deps.liveDecision.drain()
  }

  // ---------- occupancy & unified pause queue ----------

  runningTicket(executorId: string): Ticket | null {
    return this.deps.storage.listRunningTicketsForExecutor(executorId)[0] ?? null
  }

  hasRunningTicket(executorId: string): boolean {
    return this.deps.storage.listRunningTicketsForExecutor(executorId).length > 0
  }

  hasOccupancy(executorId: string): boolean {
    return this.hasRunningTicket(executorId)
      || this.state.actor(executorId).windowState.kind !== 'idle'
  }

  activeVerdictForExecutor(executorId: string): ActiveVerdictEntry | undefined {
    const window = this.state.actor(executorId).windowState
    return window.kind === 'verdict' ? window.entry : undefined
  }

  isExecutorPaused(executorId: string): boolean {
    return this.state.actor(executorId).windowState.kind !== 'idle'
  }

  hasDeferredTurnEnd(executorId: string): boolean {
    return (this.state.deferredEvents.get(executorId) ?? []).some(event => event.type === 'turn_end')
  }

  hasDeferredHumanInput(executorId: string): boolean {
    if (this.state.overflowNeedsReplay.has(executorId)) return true
    return (this.state.deferredEvents.get(executorId) ?? []).some(
      event => event.type === 'input_committed' && event.origin === 'human',
    )
  }

  hasDeferredBacklog(executorId: string): boolean {
    return (this.state.deferredEvents.get(executorId)?.length ?? 0) > 0 || this.state.overflowNeedsReplay.has(executorId)
  }

  peekDeferredTurnEnd(executorId: string): TurnEndSnapshot | null {
    const queue = this.state.deferredEvents.get(executorId)
    if (!queue || queue.length === 0) return null
    for (const item of queue) {
      if (item.type === 'turn_end') return snapshotFromTurnEnd(item)
    }
    return null
  }

  enqueueDeferred(executorId: string, event: ExecutorEvent, front = false): void {
    if (this.state.overflowNeedsReplay.has(executorId)) return
    const eventSeq = 'seq' in event ? event.seq : undefined
    const queue = this.state.deferredEvents.get(executorId) ?? []
    if (!front && eventSeq != null) {
      const windowSeq = this.state.actor(executorId).activeWindowSeq()
      if (windowSeq != null && eventSeq <= windowSeq) return
      if (queue.some(item => 'seq' in item && item.seq === eventSeq && item.type === event.type)) return
    }
    if (!front && queue.length >= MAX_DEFERRED_EVENTS) {
      this.state.overflowNeedsReplay.add(executorId)
      return
    }
    if (front) {
      queue.unshift(event)
    } else if (eventSeq != null) {
      let insertAt = queue.length
      while (insertAt > 0) {
        const prev = queue[insertAt - 1]!
        const prevSeq = 'seq' in prev ? prev.seq : undefined
        if (prevSeq == null || prevSeq <= eventSeq) break
        insertAt -= 1
      }
      queue.splice(insertAt, 0, event)
    } else {
      queue.push(event)
    }
    this.state.deferredEvents.set(executorId, queue)
  }

  async onObservedSlotReleased(executorId: string, opts: { landed: boolean }): Promise<void> {
    await this.effects.finishExecutorExit(executorId, { release: opts.landed ? 'none' : 'wake' })
  }

  async drainDeferred(executorId: string): Promise<void> {
    if (this.state.drainingExecutors.has(executorId)) return
    this.state.drainingExecutors.add(executorId)
    try {
      for (;;) {
        const step = await this.deps.locks.withExecutorLock(executorId, () => {
          if (this.isExecutorPaused(executorId)) {
            this.state.drainingExecutors.delete(executorId)
            return { kind: 'stop' as const }
          }
          if (this.state.overflowNeedsReplay.has(executorId)) {
            this.state.overflowNeedsReplay.delete(executorId)
            this.state.deferredEvents.delete(executorId)
            const seq = this.deps.storage.getExecutor(executorId)?.lastObservedSeq ?? 0
            this.state.drainingExecutors.delete(executorId)
            return { kind: 'replay' as const, seq }
          }
          const queue = this.state.deferredEvents.get(executorId)
          if (!queue || queue.length === 0) {
            this.state.drainingExecutors.delete(executorId)
            return { kind: 'stop' as const }
          }
          const head = queue.shift()!
          if (queue.length === 0) this.state.deferredEvents.delete(executorId)
          return { kind: 'event' as const, event: head }
        })
        if (step.kind === 'stop') return
        if (step.kind === 'replay') {
          await this.replayExecutorSince(executorId, step.seq)
          return
        }
        await this.ingress.processExecutorEvent(step.event, true)
      }
    } finally {
      this.state.drainingExecutors.delete(executorId)
    }
  }

  // ---------- outbound helpers ----------

  async syncManagedForDriver(driverId?: string): Promise<void> {
    await this.deps.registry.syncManagedExecutors(this.deps.liveDecision.managedExecutorIds(), driverId)
  }

  recordTurnInput(event: Extract<ExecutorEvent, { type: 'input_committed' }>, contextAssist: boolean): void {
    const list = this.state.turnInputs.get(event.executorId) ?? []
    list.push({ seq: event.seq, text: event.text, origin: event.origin, messageId: event.messageId, contextAssist })
    while (list.length > 200) list.shift()
    this.state.turnInputs.set(event.executorId, list)
  }

  postSettlement(
    ticket: Ticket,
    opts: { claimed: boolean; executorId: string | null; release: ReleaseMode; reason?: string },
  ): void {
    this.effects.postSettlement(ticket, opts)
  }

  /** Caller must hold withExecutorLock(executorId). One table-driven reset for all exits. */
  resetExecutorRuntime(
    executorId: string,
    reason: ExecutorResetReason,
    options: ExecutorResetOptions = {},
  ): ExecutorResetResult {
    const actor = this.state.actor(executorId)
    const { policy, result } = applyExecutorReset(actor, reason, options)
    switch (policy.liveDecision) {
      case 'settle_cancelled':
        this.deps.liveDecision.settleAllForStop(executorId, 'cancelled')
        break
      case 'settle_reject':
        this.deps.liveDecision.settleAllForStop(executorId, 'reject')
        break
      case 'settle_all_unfollow':
        this.deps.liveDecision.settleAllForUnfollow(executorId)
        break
      case 'settle_unowned_unfollow':
        this.deps.liveDecision.settleUnownedForUnfollow(executorId)
        break
      case 'none':
        break
    }
    return result
  }

  async applyRelease(
    executorId: string,
    release: ReleaseMode,
    excludeTicketIds?: ReadonlySet<string>,
  ): Promise<void> {
    await this.effects.applyRelease(executorId, release, excludeTicketIds)
  }

  /**
   * Apply driver and in-memory side effects for cancellations that were already
   * committed atomically with the surrounding ticket batch. All active-verdict
   * entries are cleared synchronously before the first await so no late verdict
   * can overwrite the committed cancellation.
   */
  queueOrphanMessageCleanup(executorId: string, messageIds: readonly string[], effects: Array<() => Promise<void>>): void {
    if (messageIds.length === 0) return
    effects.push(async () => {
      await this.deps.locks.withExecutorLock(executorId, async () => {
        try {
          await this.deps.registry.cancel(executorId, { removeMessageIds: [...messageIds], abortTurn: false })
        } catch { /* best effort */ }
      })
    })
  }

  applyOptionalTopicTitleSync(topicId: string, topicTitle: string | null | undefined, now: number): void {
    const clean = topicTitle?.trim()
    if (!clean) return
    const existing = this.deps.storage.getTopic(topicId)
    if (existing && existing.title !== clean) {
      this.deps.storage.updateTopicTitle(topicId, clean, Math.max(now, existing.updatedAt))
    }
  }

  async tryAutoDispatch(ticketId: string): Promise<void> {
    await this.dispatcher.tryAutoDispatch(ticketId)
  }

  async dispatchOpenTicketToExecutor(ticketId: string, executorId: string): Promise<DispatchOutcome> {
    return this.dispatcher.dispatchOpenTicketToExecutor(ticketId, executorId)
  }

  async wakeExecutorQueue(executorId: string): Promise<void> {
    await this.dispatcher.wakeExecutorQueue(executorId)
  }

  // ---------- steer ----------

  async replayExecutorSince(executorId: string, afterSeq: number): Promise<void> {
    const executor = this.deps.storage.getExecutor(executorId)
    if (!executor) return
    const driver = this.deps.registry.getDriver(executor.driverId)
    if (!driver) return
    let events: ExecutorEvent[]
    try {
      events = await driver.replaySince(executorId, afterSeq)
    } catch {
      return
    }
    for (const event of events) {
      await this.ingress.onExecutorEvent(event)
    }
  }


  async onExecutorEvent(event: ExecutorEvent): Promise<void> {
    await this.ingress.onExecutorEvent(event)
  }

  async completeBatchCancellations(
    effects: readonly BatchCancellationEffect[],
    excludeQueuedIds?: ReadonlySet<string>,
  ): Promise<void> {
    await this.stop.completeBatchCancellations(effects, excludeQueuedIds)
  }

  async steerTicket(opts: SteerTicketOptions): Promise<SteerTicketResult> {
    return this.steer.steerTicket(opts)
  }

  async stopTickets(opts: StopTicketsOptions): Promise<StopTicketsResult> {
    return this.stop.stopTickets(opts)
  }

  async applyScopeUnfollow(executorId: string): Promise<boolean> {
    return this.stop.applyScopeUnfollow(executorId)
  }

  async answerContinuedQuestion(callId: string, answers: unknown): Promise<AnswerContinuedResult> {
    return this.postHoc.answerContinuedQuestion(callId, answers)
  }

  async attributePostHoc(
    input: { executorId: string; ticket: Ticket; snapshot: TurnEndSnapshot },
  ): Promise<{ status: 'unrelated' | 'ambiguous' } | { status: 'settled'; ticket: Ticket }> {
    return this.postHoc.attributePostHoc(input)
  }

  async reconcileDriver(driverId: string): Promise<ReconcileReport> {
    return this.reconciler.reconcileDriver(driverId)
  }

  async reconcileOnBoot(): Promise<ReconcileReport[]> {
    return this.reconciler.reconcileOnBoot()
  }

  // ---------- interaction facade ----------

  async onInteraction(req: ExecutorInteractionRequest): Promise<InteractionDecision> {
    return this.deps.liveDecision.handleInteraction(req)
  }

  async respondInteraction(
    requestId: string,
    resolution: InteractionResolution,
    winner?: SlotWinner,
  ): Promise<{ ok: boolean; code?: string; winner?: string; outcome?: unknown; reason?: string }> {
    return this.deps.liveDecision.respondInteraction(requestId, resolution, winner)
  }
}
