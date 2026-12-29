import type { ExecutorEvent, ExecutorInteractionRequest, InputOrigin, InteractionDecision, InteractionResolution, TurnStopReason } from '../../executor/types.ts'
import type { ExecutorRegistry } from '../../executor/registry.ts'
import {
  autoRetryCount,
  blockerOwner,
  currentAttempt,
  deliveredRefKeys,
  hasAppliedFollower,
  isBlockerCode,
  isClaimed,
  normalizeCwd,
  runningPhase,
  ticketExecutorId,
} from '../../storage/rules.ts'
import type { CursorAdvance, RiaStorage } from '../../storage/storage.ts'
import type {
  BlockerCode,
  Cognition,
  Executor,
  RiaSettings,
  Ticket,
  TicketResolution,
} from '../../storage/types.ts'
import type { InspectorLifecycle } from './inspector-lifecycle.ts'
import type { LiveDecisionSlotManager, SlotWinner } from './live-decision-slot.ts'
import type { LockManager, TaskTracker } from './locks.ts'
import type { ObservedSlotManager } from './observed-slot.ts'
import type { ChatOutboundPort, ClockPort, IdGeneratorPort, JudgePort, TurnEndSnapshot, TurnVerdict, TurnVerdictInput } from './ports.ts'
import { TicketDispatcher, isRetryableTurnEnd } from './ticket-dispatcher.ts'
import type { DispatchOutcome } from './ticket-dispatcher.ts'
import { TicketReconciler } from './ticket-reconciler.ts'
import type { ReconcileReport } from './ticket-reconciler.ts'

export type { DispatchOutcome, ReconcileReport }

export interface TicketEngineDeps {
  storage: RiaStorage
  registry: ExecutorRegistry
  locks: LockManager
  tasks: TaskTracker
  judge: JudgePort
  clock: ClockPort
  ids: IdGeneratorPort
  chat: ChatOutboundPort
  getSettings: () => RiaSettings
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
  pendingMessageIds: string[]
  backgroundWorkIds: string[]
  reason: string
}

interface ActiveVerdictEntry {
  ticketId: string
  executorId: string
  attemptNo: number
  claimedSeq: number
  endSeq: number
  commitSeq: number | null
  baseVersion: number
  snapshot: TurnEndSnapshot
  transientRetry: boolean
  transientError: string | null
  allowWaitingBackground: boolean
}

export interface SteerTicketOptions {
  ticketId: string
  message: string
  kind?: 'user' | 'context_assist'
  interruptAndContinue?: boolean
  activeTurnWakeTicketIds?: ReadonlySet<string>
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

interface TurnInput {
  seq: number
  text: string
  origin: InputOrigin
  messageId?: string
  contextAssist: boolean
}

type ReleaseMode = 'wake' | 'block_queued' | 'block_environment' | 'none'

const MAX_DEFERRED_EVENTS = 256
const TURN_VERDICT_KINDS = new Set(['done', 'failed', 'blocked', 'waiting_background', 'request_references', 'unrelated'])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function invalidTurnVerdictReason(value: unknown): string | null {
  if (!isPlainRecord(value)) return '裁决必须是对象'
  const kind = value.kind
  if (typeof kind !== 'string' || !TURN_VERDICT_KINDS.has(kind)) return `未知裁决类型 ${String(kind)}`
  if (value.summary !== undefined && typeof value.summary !== 'string') return 'summary 必须是字符串'
  if (value.topicTitle !== undefined && value.topicTitle !== null && typeof value.topicTitle !== 'string') {
    return 'topicTitle 必须是字符串或 null'
  }
  if (kind === 'blocked') {
    if (!isBlockerCode(value.blockerCode)) return `非法 blockerCode ${String(value.blockerCode)}`
    if (typeof value.blockerMessage !== 'string' || value.blockerMessage.trim().length === 0) return 'blockerMessage 不能为空'
  }
  if (kind === 'failed') {
    if (typeof value.error !== 'string' || value.error.trim().length === 0) return 'failed 裁决缺少 error'
  }
  if (kind === 'done') {
    if (value.deliverables !== undefined && !stringArray(value.deliverables)) return 'deliverables 必须是字符串数组'
    if (value.resolution !== undefined && value.resolution !== null) {
      if (!isPlainRecord(value.resolution)) return 'resolution 必须是对象'
      if (value.resolution.outcome !== 'done') return 'done 裁决的 resolution.outcome 必须是 done'
      if (value.resolution.deliverables !== undefined && !stringArray(value.resolution.deliverables)) {
        return 'resolution.deliverables 必须是字符串数组'
      }
      for (const key of ['summary', 'reason'] as const) {
        const field = value.resolution[key]
        if (field !== undefined && field !== null && typeof field !== 'string') return `resolution.${key} 必须是字符串`
      }
    }
  }
  if (kind === 'waiting_background' && !stringArray(value.backgroundWorkIds)) {
    return 'backgroundWorkIds 必须是字符串数组'
  }
  if (
    kind === 'request_references'
    && (!stringArray(value.cognitionIds) || value.cognitionIds.some(id => id.length === 0))
  ) {
    return 'cognitionIds 必须是非空字符串数组'
  }
  return null
}

function snapshotFromTurnEnd(
  event: Extract<ExecutorEvent, { type: 'turn_end' }>,
  ticketId = '',
  attemptNo = 0,
  claimedSeq = 0,
): TurnEndSnapshot {
  return {
    ticketId,
    executorId: event.executorId,
    attemptNo,
    claimedSeq,
    endSeq: event.seq,
    stopReason: event.stopReason,
    finalText: event.finalText,
    deliverables: event.deliverables ? [...event.deliverables] : [],
    activeBackground: event.activeBackground.map(item => ({ ...item })),
    at: event.at,
  }
}

export class TicketEngine {
  private readonly deps: TicketEngineDeps
  readonly dispatcher: TicketDispatcher
  readonly reconciler: TicketReconciler
  private readonly activeVerdicts = new Map<string, ActiveVerdictEntry>()
  private readonly postHocBusy = new Set<string>()
  private readonly continuedResumeBusy = new Set<string>()
  private readonly deferredEvents = new Map<string, ExecutorEvent[]>()
  private readonly overflowNeedsReplay = new Set<string>()
  private readonly drainingExecutors = new Set<string>()
  private readonly deferredSteeringTurnEnd = new Map<string, Extract<ExecutorEvent, { type: 'turn_end' }>>()
  private readonly expectStoppedAbort = new Set<string>()
  private readonly turnInputs = new Map<string, TurnInput[]>()
  private readonly usedContextAssistTicketIds = new Set<string>()
  private readonly contextAssistMessageIds = new Set<string>()
  private observed: ObservedSlotManager | null = null

  constructor(deps: TicketEngineDeps) {
    this.deps = deps
    this.dispatcher = new TicketDispatcher({
      storage: deps.storage,
      registry: deps.registry,
      locks: deps.locks,
      tasks: deps.tasks,
      judge: deps.judge,
      clock: deps.clock,
      ids: deps.ids,
      chat: deps.chat,
      hasOccupancy: executorId => this.hasOccupancy(executorId),
      syncManagedForDriver: driverId => this.syncManagedForDriver(driverId),
      onTicketSettled: (ticket, reason) => this.emitSettled(ticket, reason),
      notifyTicket: (event, ticket, reason) => this.notifyTicket(event, ticket, reason),
    })
    this.reconciler = new TicketReconciler({
      storage: deps.storage,
      registry: deps.registry,
      locks: deps.locks,
      clock: deps.clock,
      liveDecision: deps.liveDecision,
      dispatcher: this.dispatcher,
      inspectorLifecycle: deps.inspectorLifecycle,
      hasActiveVerdict: ticketId => this.activeVerdicts.has(ticketId),
      hasObservedSlot: executorId => this.observed?.hasSlot(executorId) ?? false,
      clearActiveVerdict: ticketId => {
        const entry = this.activeVerdicts.get(ticketId)
        if (!entry) return null
        this.activeVerdicts.delete(ticketId)
        return entry.commitSeq
      },
      clearTurnDeliveredRefKeys: executorId => this.deps.liveDecision.clearTurnDeliveredRefKeys(executorId),
      clearDeferredEvents: executorId => this.clearDeferredState(executorId),
      replayExecutorSince: (executorId, afterSeq) => this.replayExecutorSince(executorId, afterSeq),
      notifyTicket: (event, ticket, reason) => this.notifyTicket(event, ticket, reason),
      postSettlement: (ticket, opts) => this.postSettlement(ticket, opts),
    })
  }

  attachObserved(observed: ObservedSlotManager): void {
    this.observed = observed
  }

  clearTurnScopedSets(): void {
    this.usedContextAssistTicketIds.clear()
  }

  hasActiveVerdict(ticketId: string): boolean {
    return this.activeVerdicts.has(ticketId)
  }

  deferredEventCount(executorId: string): number {
    return this.deferredEvents.get(executorId)?.length ?? 0
  }

  activeVerdictCancelInfo(ticketId: string): { commitSeq: number | null; endSeq: number; latestReply: string } | null {
    const entry = this.activeVerdicts.get(ticketId)
    if (!entry) return null
    return { commitSeq: entry.commitSeq, endSeq: entry.endSeq, latestReply: entry.snapshot.finalText }
  }

  activeVerdictViews(): ActiveVerdictView[] {
    return [...this.activeVerdicts.values()].map(entry => ({
      ticketId: entry.ticketId,
      executorId: entry.executorId,
      attemptNo: entry.attemptNo,
      claimedSeq: entry.claimedSeq,
      endSeq: entry.endSeq,
      commitSeq: entry.commitSeq,
      baseVersion: entry.baseVersion,
      deferredCount: this.deferredEvents.get(entry.executorId)?.length ?? 0,
    }))
  }

  async drain(): Promise<void> {
    await this.deps.tasks.drain()
    await this.deps.liveDecision.drain()
  }

  // ---------- occupancy & unified pause queue ----------

  private runningTicket(executorId: string): Ticket | null {
    return this.deps.storage.listRunningTicketsForExecutor(executorId)[0] ?? null
  }

  private hasRunningTicket(executorId: string): boolean {
    return this.deps.storage.listRunningTicketsForExecutor(executorId).length > 0
  }

  hasOccupancy(executorId: string): boolean {
    return this.hasRunningTicket(executorId)
      || (this.observed?.hasSlot(executorId) ?? false)
      || this.postHocBusy.has(executorId)
      || this.continuedResumeBusy.has(executorId)
  }

  private activeVerdictForExecutor(executorId: string): ActiveVerdictEntry | undefined {
    for (const entry of this.activeVerdicts.values()) {
      if (entry.executorId === executorId) return entry
    }
    return undefined
  }

  private isExecutorPaused(executorId: string): boolean {
    return (this.observed?.hasSlot(executorId) ?? false)
      || this.postHocBusy.has(executorId)
      || this.continuedResumeBusy.has(executorId)
      || this.activeVerdictForExecutor(executorId) !== undefined
  }

  private hasDeferredTurnEnd(executorId: string): boolean {
    return (this.deferredEvents.get(executorId) ?? []).some(event => event.type === 'turn_end')
  }

  private hasDeferredHumanInput(executorId: string): boolean {
    if (this.overflowNeedsReplay.has(executorId)) return true
    return (this.deferredEvents.get(executorId) ?? []).some(
      event => event.type === 'input_committed' && event.origin === 'human',
    )
  }

  private hasDeferredBacklog(executorId: string): boolean {
    return (this.deferredEvents.get(executorId)?.length ?? 0) > 0 || this.overflowNeedsReplay.has(executorId)
  }

  private peekDeferredTurnEnd(executorId: string): TurnEndSnapshot | null {
    const queue = this.deferredEvents.get(executorId)
    if (!queue || queue.length === 0) return null
    for (const item of queue) {
      if (item.type === 'turn_end') return snapshotFromTurnEnd(item)
    }
    return null
  }

  private enqueueDeferred(executorId: string, event: ExecutorEvent, front = false): void {
    if (this.overflowNeedsReplay.has(executorId)) return
    const queue = this.deferredEvents.get(executorId) ?? []
    if (!front && queue.length >= MAX_DEFERRED_EVENTS) {
      this.overflowNeedsReplay.add(executorId)
      return
    }
    if (front) queue.unshift(event)
    else queue.push(event)
    this.deferredEvents.set(executorId, queue)
  }

  private clearDeferredState(executorId: string): void {
    this.deferredEvents.delete(executorId)
    this.overflowNeedsReplay.delete(executorId)
    this.postHocBusy.delete(executorId)
    this.continuedResumeBusy.delete(executorId)
    this.deferredSteeringTurnEnd.delete(executorId)
  }

  async onObservedSlotReleased(executorId: string, opts: { landed: boolean }): Promise<void> {
    await this.drainDeferred(executorId)
    if (!opts.landed && !this.hasOccupancy(executorId)) {
      await this.dispatcher.wakeExecutorQueue(executorId)
    }
  }

  private async drainDeferred(executorId: string): Promise<void> {
    if (this.drainingExecutors.has(executorId)) return
    this.drainingExecutors.add(executorId)
    try {
      for (;;) {
        const step = await this.deps.locks.withExecutorLock(executorId, () => {
          if (this.isExecutorPaused(executorId)) {
            this.drainingExecutors.delete(executorId)
            return { kind: 'stop' as const }
          }
          if (this.overflowNeedsReplay.has(executorId)) {
            this.overflowNeedsReplay.delete(executorId)
            this.deferredEvents.delete(executorId)
            const seq = this.deps.storage.getExecutor(executorId)?.lastObservedSeq ?? 0
            this.drainingExecutors.delete(executorId)
            return { kind: 'replay' as const, seq }
          }
          const queue = this.deferredEvents.get(executorId)
          if (!queue || queue.length === 0) {
            this.drainingExecutors.delete(executorId)
            return { kind: 'stop' as const }
          }
          const head = queue.shift()!
          if (queue.length === 0) this.deferredEvents.delete(executorId)
          return { kind: 'event' as const, event: head }
        })
        if (step.kind === 'stop') return
        if (step.kind === 'replay') {
          await this.replayExecutorSince(executorId, step.seq)
          return
        }
        await this.processExecutorEvent(step.event, true)
      }
    } finally {
      this.drainingExecutors.delete(executorId)
    }
  }

  // ---------- outbound helpers ----------

  private audit(entry: Record<string, unknown>): void {
    try { this.deps.audit?.(entry) } catch { /* audit failure must not break state machine */ }
  }

  private async syncManagedForDriver(driverId?: string): Promise<void> {
    await this.deps.registry.syncManagedExecutors(this.deps.liveDecision.managedExecutorIds(), driverId)
  }

  private async notifyTicket(event: string, ticket: Ticket, reason?: string): Promise<void> {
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

  private async emitSettled(ticket: Ticket, reason?: string): Promise<void> {
    const tasks: Array<Promise<unknown>> = [this.notifyTicket('ticket.settled', ticket, reason)]
    if (this.deps.onTicketSettled) tasks.push(Promise.resolve(this.deps.onTicketSettled(ticket)))
    await Promise.allSettled(tasks)
  }

  async emitFollowCancelled(ticket: Ticket): Promise<void> {
    await this.emitSettled(ticket, 'superseded_by_follow')
  }

  private async notifyAlert(message: string, kind: 'environment_lost' | 'executor_unreachable' | 'reconcile' | 'other', executorId?: string, ticketId?: string): Promise<void> {
    try {
      await this.deps.chat.notifySystemAlert({ kind, message, executorId, ticketId })
    } catch { /* ignore */ }
  }

  private async replyToSession(executorId: string, text: string, stopReason?: TurnStopReason, error?: string): Promise<void> {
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

  private recordTurnInput(event: Extract<ExecutorEvent, { type: 'input_committed' }>, contextAssist: boolean): void {
    const list = this.turnInputs.get(event.executorId) ?? []
    list.push({ seq: event.seq, text: event.text, origin: event.origin, messageId: event.messageId, contextAssist })
    while (list.length > 200) list.shift()
    this.turnInputs.set(event.executorId, list)
  }

  private postSettlement(
    ticket: Ticket,
    opts: { claimed: boolean; executorId: string | null; release: ReleaseMode; reason?: string },
  ): void {
    this.deps.tasks.track(this.deps.locks.outside(async () => {
      await this.emitSettled(ticket, opts.reason)
      if (opts.executorId) {
        await this.drainDeferred(opts.executorId)
        await this.applyRelease(opts.executorId, opts.release)
        const exec = this.deps.storage.getExecutor(opts.executorId)
        if (exec && exec.mode === 'unfollowed' && !this.deps.liveDecision.isBridgeActive(opts.executorId)) {
          await this.syncManagedForDriver(exec.driverId)
        }
      }
    }))
  }

  private async applyRelease(
    executorId: string,
    release: ReleaseMode,
    excludeTicketIds?: ReadonlySet<string>,
  ): Promise<void> {
    if (release === 'wake') {
      await this.dispatcher.wakeExecutorQueue(executorId)
    } else if (release === 'block_queued') {
      await this.dispatcher.blockQueuedTickets(
        executorId,
        'executor_interrupted',
        '执行者前续工单已领取后异常离场，请确认现场后恢复',
        this.deps.clock.now(),
        excludeTicketIds,
      )
    } else if (release === 'block_environment') {
      await this.dispatcher.blockQueuedTickets(
        executorId,
        'environment_lost',
        '执行者已关闭或失联',
        this.deps.clock.now(),
        excludeTicketIds,
      )
    }
  }

  /**
   * Apply driver and in-memory side effects for cancellations that were already
   * committed atomically with the surrounding ticket batch. All active-verdict
   * entries are cleared synchronously before the first await so no late verdict
   * can overwrite the committed cancellation.
   */
  async completeBatchCancellations(
    effects: readonly BatchCancellationEffect[],
    excludeQueuedIds?: ReadonlySet<string>,
  ): Promise<void> {
    const running: Array<{ effect: BatchCancellationEffect; abortTurn: boolean }> = []
    for (const effect of effects) {
      if (effect.previousStatus !== 'running' || effect.executorId === null) continue
      const executorId = effect.executorId
      const entry = this.activeVerdicts.get(effect.ticket.ticketId)
      if (entry) this.activeVerdicts.delete(effect.ticket.ticketId)
      const abortTurn = entry === undefined
      if (abortTurn) this.expectStoppedAbort.add(executorId)
      this.deferredSteeringTurnEnd.delete(executorId)
      this.deps.liveDecision.settleAllForStop(executorId, 'reject')
      this.deps.liveDecision.clearTurnDeliveredRefKeys(executorId)
      running.push({ effect, abortTurn })
    }
    for (const item of running) {
      const executorId = item.effect.executorId
      if (executorId === null) continue
      await this.deps.locks.withExecutorLock(executorId, async () => {
        try {
          await this.deps.registry.cancel(executorId, {
            removeMessageIds: [...item.effect.pendingMessageIds],
            stopBackgroundIds: [...item.effect.backgroundWorkIds],
            abortTurn: item.abortTurn,
          })
        } catch { /* executor may already be gone */ }
      })
    }
    for (const effect of effects) {
      if (effect.previousStatus === 'running' && effect.executorId !== null) {
        await this.emitSettled(effect.ticket, effect.reason)
        await this.drainDeferred(effect.executorId)
        await this.applyRelease(effect.executorId, effect.wasClaimed ? 'block_queued' : 'wake', excludeQueuedIds)
        const exec = this.deps.storage.getExecutor(effect.executorId)
        if (exec && exec.mode === 'unfollowed' && !this.deps.liveDecision.isBridgeActive(effect.executorId)) {
          await this.syncManagedForDriver(exec.driverId)
        }
      } else if (effect.previousStatus === 'open' && effect.executorId !== null) {
        const executorId = effect.executorId
        await this.emitSettled(effect.ticket, effect.reason)
        if (!this.hasOccupancy(executorId)) await this.dispatcher.wakeExecutorQueue(executorId)
      } else {
        await this.emitSettled(effect.ticket, effect.reason)
      }
    }
  }

  // ---------- event ingestion (zero outbound awaits inside executorLock) ----------

  async onExecutorEvent(event: ExecutorEvent): Promise<void> {
    await this.processExecutorEvent(event, false)
  }

  private async processExecutorEvent(event: ExecutorEvent, fromDrain: boolean): Promise<void> {
    if (!this.deps.storage.getExecutor(event.executorId)) return

    // Pre-probe outside executorLock for background_settled so the lock body stays 100% synchronous.
    let bgProbeStatus: 'idle' | 'busy' | 'unreachable' | 'archived' = 'busy'
    if (event.type === 'background_settled' && !this.isExecutorPaused(event.executorId)) {
      try {
        bgProbeStatus = (await this.deps.registry.probe(event.executorId)).status
      } catch {
        bgProbeStatus = 'busy'
      }
    }

    const effects: Array<() => Promise<void>> = []

    await this.deps.locks.withExecutorLock(event.executorId, () => {
      const executor = this.deps.storage.getExecutor(event.executorId)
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
      const hasBacklog = this.hasDeferredBacklog(event.executorId)
      if (this.isExecutorPaused(event.executorId) || (!fromDrain && (this.drainingExecutors.has(event.executorId) || hasBacklog))) {
        this.enqueueDeferred(event.executorId, event, fromDrain)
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
        this.handleTurnEndSync(event, executor, effects)
        return
      }
      if (event.type === 'background_settled') {
        this.handleBackgroundSettledSync(event, executor, bgProbeStatus, effects)
      }
    })

    for (const run of effects) {
      await run()
    }
  }

  private queueOrphanMessageCleanup(executorId: string, messageIds: readonly string[], effects: Array<() => Promise<void>>): void {
    if (messageIds.length === 0) return
    effects.push(async () => {
      await this.deps.locks.withExecutorLock(executorId, async () => {
        try {
          await this.deps.registry.cancel(executorId, { removeMessageIds: [...messageIds], abortTurn: false })
        } catch { /* best effort */ }
      })
    })
  }

  private teardownExecutorSync(
    executorId: string,
    reason: string,
    at: number,
    effects: Array<() => Promise<void>>,
  ): void {
    this.observed?.clearSlot(executorId)
    this.clearDeferredState(executorId)
    this.deps.liveDecision.settleAllForStop(executorId, 'cancelled')
    this.deps.liveDecision.clearTurnDeliveredRefKeys(executorId)
    const running = this.runningTicket(executorId)
    if (running) {
      const entry = this.activeVerdicts.get(running.ticketId)
      const effectiveAt = Math.max(at, running.updatedAt)
      const settled = this.deps.storage.settleTicket(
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
      if (entry) this.activeVerdicts.delete(running.ticketId)
      effects.push(async () => this.postSettlement(settled, { claimed: isClaimed(running), executorId, release: 'block_environment', reason }))
    }
    const queued = this.dispatcher.blockQueuedTicketsSync(executorId, 'environment_lost', reason, at)
    for (const ticket of queued) effects.push(() => this.emitSettled(ticket, reason))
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
    const updated = this.deps.storage.applyExecutorMetaPatch(old.executorId, patch, event.at)
    if (patch.archived === true) {
      this.teardownExecutorSync(old.executorId, '执行者会话已归档', event.at, effects)
      effects.push(() => this.syncManagedForDriver(old.driverId))
      return
    }
    if (patch.cwd !== undefined && normalizeCwd(old.driverId, old.cwd) !== updated.cwd) {
      const open = this.deps.storage.listOpenTicketsForExecutor(old.executorId)
        .filter(ticket => normalizeCwd(ticket.driverId, ticket.workspaceCwd) !== updated.cwd)
      for (const ticket of open) {
        const blocked = this.deps.storage.settleTicket(
          ticket.ticketId,
          'blocked',
          { blockerCode: 'environment_lost', blockerMessage: '执行者工作目录已变更', attemptMode: 'none', summary: '执行者工作目录已变更' },
          'system:ticket-engine',
          Math.max(event.at, ticket.updatedAt),
          ticket.version,
        )
        effects.push(() => this.emitSettled(blocked, '执行者工作目录已变更'))
      }
      this.deps.storage.removeExecutorSessionMetadata(old.executorId, event.at)
      const workspace = this.deps.storage.getWorkspaceByLocator(updated.driverId, updated.cwd)
      if (!workspace && updated.mode === 'dispatch') {
        this.deps.storage.setExecutorMode(old.executorId, 'observe', event.at)
      }
    }
    if (
      !this.isExecutorPaused(old.executorId)
      && !this.drainingExecutors.has(old.executorId)
      && !this.hasDeferredBacklog(old.executorId)
      && event.seq != null
    ) {
      this.deps.storage.updateExecutorObservedSeq(old.executorId, event.seq, event.at)
    }
  }

  private handleAnomalySync(
    event: Extract<ExecutorEvent, { type: 'anomaly' }>,
    effects: Array<() => Promise<void>>,
  ): void {
    if (event.kind === 'unreachable') {
      const running = this.runningTicket(event.executorId)
      effects.push(() => this.notifyAlert(
        `执行者 ${event.executorId} 传输离线，保留现场等待重连`,
        'executor_unreachable',
        event.executorId,
        running?.ticketId,
      ))
      return
    }
    effects.push(async () => {
      this.deps.tasks.track(this.deps.locks.outside(async () => {
        const seq = this.deps.storage.getExecutor(event.executorId)?.lastObservedSeq ?? 0
        await this.replayExecutorSince(event.executorId, seq)
        await this.reconciler.handleIdleWithoutTurnEnd(event.executorId)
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
    this.expectStoppedAbort.delete(event.executorId)
    const enrolled = executor.mode !== 'unfollowed'
    if (event.origin === 'human' || event.origin === 'ria_forward') {
      const running = this.runningTicket(event.executorId)
      if (running) {
        if (isClaimed(running)) {
          this.recordTurnInput(event, false)
          if (event.origin === 'human') {
            effects.push(() => this.deps.chat.notifySessionUserMessage({
              executorId: executor.executorId,
              executorTitle: executor.title,
              text: event.text,
              runningTicketId: running.ticketId,
            }).then(() => undefined).catch(() => {}))
          }
        } else if (enrolled && event.origin === 'human') {
          effects.push(() => this.deps.chat.notifySessionUserMessage({
            executorId: executor.executorId,
            executorTitle: executor.title,
            text: event.text,
          }).then(() => undefined).catch(() => {}))
        }
        this.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
        return
      }
      if (this.observed && enrolled) {
        const peekSnapshot = this.peekDeferredTurnEnd(event.executorId)
        const accepted = this.observed.acceptInput(event, executor, peekSnapshot)
        if (accepted.started) return
        if (accepted.notifyUserMessage) {
          const msg = accepted.notifyUserMessage
          effects.push(() => this.deps.chat.notifySessionUserMessage(msg).then(() => undefined).catch(() => {}))
        }
      }
      this.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
      return
    }

    if (event.origin === 'ria_dispatch' || event.origin === 'ria_steer') {
      const running = this.runningTicket(event.executorId)
      if (!running) {
        this.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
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
        const updated = this.deps.storage.appendTicketEvent(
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
        effects.push(() => this.notifyTicket('ticket.claimed', updated))
        return
      }
      if (event.messageId && running.pendingMessageIds.includes(event.messageId)) {
        // A steer was actually committed and opened its follow-up turn; drop any held prior turn_end.
        this.deferredSteeringTurnEnd.delete(event.executorId)
        const updated = this.deps.storage.appendTicketEvent(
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
        if (event.origin === 'ria_steer') this.recordTurnInput(event, false)
        effects.push(() => this.notifyTicket('ticket.message_settled', updated))
        return
      }
      if (event.origin === 'ria_steer') {
        const isAssist = event.messageId ? this.contextAssistMessageIds.has(event.messageId) : false
        if (isAssist && event.messageId) this.contextAssistMessageIds.delete(event.messageId)
        this.recordTurnInput(event, isAssist)
      }
      this.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
      return
    }

    if (event.origin === 'continued_reply') {
      const row = event.callId ? this.deps.storage.getContinuedQuestion(event.callId) : null
      if (row) {
        this.deps.storage.deleteContinuedQuestion(row.callId)
        if (row.ticketId !== null && event.callId) {
          const targetTicketId = row.ticketId
          // Pause subsequent events (e.g. fast turn_end) until resumeFromContinued finishes under ticketLock -> executorLock.
          this.continuedResumeBusy.add(event.executorId)
          effects.push(async () => {
            this.deps.tasks.track(this.deps.locks.outside(() => this.resumeFromContinued(targetTicketId, event)))
          })
          return
        }
      }
      this.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
      return
    }

    this.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
  }

  private handleInputDiscardedSync(
    event: Extract<ExecutorEvent, { type: 'input_discarded' }>,
    effects: Array<() => Promise<void>>,
  ): void {
    const running = this.runningTicket(event.executorId)
    if (!running) {
      this.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
      return
    }
    const cursor: CursorAdvance = { executorId: event.executorId, seq: event.seq, at: event.at }
    const attempt = currentAttempt(running)
    if (attempt && attempt.claimedSeq == null && attempt.dispatchMessageId === event.messageId) {
      this.deferredSteeringTurnEnd.delete(event.executorId)
      const staleMessageIds = running.pendingMessageIds.filter(id => id !== event.messageId)
      const blocked = this.deps.storage.settleTicket(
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
      this.deps.liveDecision.clearTurnDeliveredRefKeys(event.executorId)
      this.queueOrphanMessageCleanup(event.executorId, staleMessageIds, effects)
      effects.push(async () => this.postSettlement(blocked, { claimed: false, executorId: event.executorId, release: 'wake' }))
      return
    }
    if (running.pendingMessageIds.includes(event.messageId)) {
      const heldTurnEnd = this.deferredSteeringTurnEnd.get(event.executorId)
      const willEmptyPending = running.pendingMessageIds.length === 1
      const updated = this.deps.storage.appendTicketEvent(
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
      effects.push(() => this.notifyTicket('ticket.message_settled', updated))
      if (willEmptyPending && heldTurnEnd && updated.pendingMessageIds.length === 0) {
        // The turn already ended while waiting on this discarded steer; recover immediately into activeVerdicts.
        this.deferredSteeringTurnEnd.delete(event.executorId)
        const commitSeq = Math.max(heldTurnEnd.seq, event.seq)
        this.enterTurnEndVerdictSync(heldTurnEnd, updated, commitSeq, effects)
      }
      return
    }
    this.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
  }

  private enterTurnEndVerdictSync(
    event: Extract<ExecutorEvent, { type: 'turn_end' }>,
    running: Ticket,
    commitSeq: number,
    effects: Array<() => Promise<void>>,
  ): void {
    const attempt = currentAttempt(running)
    if (!attempt || attempt.claimedSeq == null) return
    const snapshot = snapshotFromTurnEnd(event, running.ticketId, attempt.attemptNo, attempt.claimedSeq)
    const transientRetry = isRetryableTurnEnd(event.stopReason, event.error, event.finalText) && autoRetryCount(running) < 1
    const entry: ActiveVerdictEntry = {
      ticketId: running.ticketId,
      executorId: event.executorId,
      attemptNo: attempt.attemptNo,
      claimedSeq: attempt.claimedSeq,
      endSeq: event.seq,
      commitSeq,
      baseVersion: running.version,
      snapshot,
      transientRetry,
      transientError: event.error ?? (event.stopReason === 'limit' ? 'turn_limit_reached' : null),
      allowWaitingBackground: true,
    }
    this.activeVerdicts.set(running.ticketId, entry)
    effects.push(async () => {
      this.deps.tasks.track(this.deps.locks.outside(() => this.processVerdict(running.ticketId)))
    })
  }

  private handleTurnEndSync(
    event: Extract<ExecutorEvent, { type: 'turn_end' }>,
    executor: Executor,
    effects: Array<() => Promise<void>>,
  ): void {
    const running = this.runningTicket(event.executorId)
    const phase = running ? runningPhase(running, this.activeVerdicts.has(running.ticketId)) : null

    if (!running || phase === 'unclaimed') {
      // Non-Ria turn finished (or prior human turn while a ticket sits unclaimed in inbox).
      this.observed?.clearIgnoringCurrentTurn(event.executorId)
      this.deps.liveDecision.clearTurnDeliveredRefKeys(event.executorId)
      if (event.stopReason === 'aborted' && this.expectStoppedAbort.delete(event.executorId)) {
        // Late turn_end(aborted) from an explicit stop/pause/cancel: idempotently consume cursor only.
        this.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
        return
      }
      const snapshot = snapshotFromTurnEnd(event)
      if (executor.mode === 'unfollowed') {
        this.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
        return
      }
      const allowPostHoc = event.stopReason !== 'aborted' && event.stopReason !== 'interrupted'
      const candidates = allowPostHoc ? this.postHocCandidates(event.executorId) : []
      if (candidates.length === 1) {
        // Hold committed cursor & pause subsequent events until async post-hoc attribution finishes.
        this.postHocBusy.add(event.executorId)
        const candidate = candidates[0]!
        effects.push(async () => {
          this.deps.tasks.track(this.deps.locks.outside(() => this.runPostHocWindow(event.executorId, candidate, snapshot, event.error)))
        })
        return
      }
      this.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
      if (candidates.length > 1) {
        effects.push(() => this.notifyAlert('多个候选工单需要用户确认，已保守跳过事后归因', 'other', event.executorId))
      }
      effects.push(() => this.replyToSession(event.executorId, snapshot.finalText, event.stopReason, event.error))
      return
    }

    const cursor: CursorAdvance = { executorId: event.executorId, seq: event.seq, at: event.at }
    if (event.stopReason === 'interrupted') {
      this.deferredSteeringTurnEnd.delete(event.executorId)
      const staleMessageIds = [...running.pendingMessageIds]
      const blocked = this.deps.storage.settleTicket(
        running.ticketId,
        'blocked',
        {
          blockerCode: 'environment_lost',
          blockerMessage: '执行者回合中断',
          attemptMode: 'finalize_current',
          attemptOutcome: 'blocked',
          endSeq: event.seq,
          latestReply: event.finalText,
          summary: '执行者回合中断',
        },
        'system:ticket-engine',
        Math.max(event.at, running.updatedAt),
        running.version,
        cursor,
      )
      this.deps.liveDecision.clearTurnDeliveredRefKeys(event.executorId)
      this.queueOrphanMessageCleanup(event.executorId, staleMessageIds, effects)
      effects.push(async () => this.postSettlement(blocked, { claimed: true, executorId: event.executorId, release: 'block_queued' }))
      return
    }
    if (event.stopReason === 'aborted') {
      this.deferredSteeringTurnEnd.delete(event.executorId)
      const staleMessageIds = [...running.pendingMessageIds]
      const blocked = this.deps.storage.settleTicket(
        running.ticketId,
        'blocked',
        {
          blockerCode: 'turn_aborted',
          blockerMessage: '执行者回合被中止',
          attemptMode: 'finalize_current',
          attemptOutcome: 'blocked',
          endSeq: event.seq,
          latestReply: event.finalText,
          summary: '执行者回合被中止',
        },
        'system:ticket-engine',
        Math.max(event.at, running.updatedAt),
        running.version,
        cursor,
      )
      this.deps.liveDecision.clearTurnDeliveredRefKeys(event.executorId)
      this.queueOrphanMessageCleanup(event.executorId, staleMessageIds, effects)
      effects.push(async () => this.postSettlement(blocked, { claimed: true, executorId: event.executorId, release: 'block_queued' }))
      return
    }
    if (phase === 'steering' || running.pendingMessageIds.length > 0) {
      // A steer is still queued behind this turn; hold settlement and remember this turn_end in case the steer is later discarded.
      this.deferredSteeringTurnEnd.set(event.executorId, event)
      return
    }

    this.deferredSteeringTurnEnd.delete(event.executorId)
    this.enterTurnEndVerdictSync(event, running, event.seq, effects)
  }

  private handleBackgroundSettledSync(
    event: Extract<ExecutorEvent, { type: 'background_settled' }>,
    executor: Executor,
    probeStatus: 'idle' | 'busy' | 'unreachable' | 'archived',
    effects: Array<() => Promise<void>>,
  ): void {
    const running = this.runningTicket(event.executorId)
    if (!running) {
      if (event.seq != null) this.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
      return
    }
    const remaining = running.backgroundWorkIds.filter(id => !event.settledIds.includes(id))
    if (remaining.length > 0 || event.wokeNextTurn || probeStatus === 'busy' || probeStatus === 'unreachable') {
      const updated = this.deps.storage.appendTicketEvent(
        {
          ticketId: running.ticketId,
          type: 'ticket.background_updated',
          payload: { backgroundWorkIds: remaining },
          actor: 'system:executor',
          at: Math.max(event.at, running.updatedAt),
        },
        running.version,
        event.seq != null ? { executorId: event.executorId, seq: event.seq, at: event.at } : null,
      )
      effects.push(() => this.notifyTicket('ticket.background_updated', updated))
      return
    }

    // All background work settled, host did not wake a new turn, and session is idle -> single verdict with allowWaitingBackground=false.
    const attempt = currentAttempt(running)
    if (!attempt || attempt.claimedSeq == null) return
    const lastSeq = event.seq ?? executor.lastObservedSeq
    const snapshot: TurnEndSnapshot = {
      ticketId: running.ticketId,
      executorId: event.executorId,
      attemptNo: attempt.attemptNo,
      claimedSeq: attempt.claimedSeq,
      endSeq: lastSeq,
      stopReason: 'completed',
      finalText: event.summary,
      deliverables: [],
      activeBackground: [],
      at: event.at,
    }
    this.activeVerdicts.set(running.ticketId, {
      ticketId: running.ticketId,
      executorId: event.executorId,
      attemptNo: attempt.attemptNo,
      claimedSeq: attempt.claimedSeq,
      endSeq: lastSeq,
      commitSeq: event.seq ?? null,
      baseVersion: running.version,
      snapshot,
      transientRetry: false,
      transientError: null,
      allowWaitingBackground: false,
    })
    effects.push(async () => {
      this.deps.tasks.track(this.deps.locks.outside(() => this.processVerdict(running.ticketId)))
    })
  }

  // ---------- unified activeVerdicts exit & verdict processing ----------

  private turnSteersFor(entry: ActiveVerdictEntry): { humanSteers: TurnVerdictInput['humanSteers']; contextAssistSeen: boolean } {
    const list = this.turnInputs.get(entry.executorId) ?? []
    const humanSteers: TurnVerdictInput['humanSteers'] = []
    let contextAssistSeen = false
    for (const input of list) {
      if (input.seq < entry.claimedSeq || input.seq > entry.endSeq) continue
      if (input.contextAssist) {
        contextAssistSeen = true
        continue
      }
      if (input.origin === 'human' || input.origin === 'ria_steer' || input.origin === 'ria_forward') {
        humanSteers.push({ seq: input.seq, text: input.text, origin: input.origin, messageId: input.messageId })
      }
    }
    return { humanSteers, contextAssistSeen }
  }

  private async evaluateVerdictOnce(
    entry: ActiveVerdictEntry,
    ticket: Ticket,
    executor: Executor,
    steers: { humanSteers: TurnVerdictInput['humanSteers']; contextAssistSeen: boolean },
    allowWaitingBackground: boolean,
  ): Promise<Exclude<TurnVerdict, { kind: 'unrelated' }>> {
    let verdict: TurnVerdict
    try {
      verdict = await this.deps.judge.evaluateTurnVerdict({
        ticket,
        executor,
        snapshot: entry.snapshot,
        humanSteers: steers.humanSteers,
        contextAssistSeen: steers.contextAssistSeen,
        allowWaitingBackground,
      })
    } catch (error) {
      verdict = {
        kind: 'blocked',
        blockerCode: 'verdict_unavailable',
        blockerMessage: `回合裁决不可用：${error instanceof Error ? error.message : String(error)}`,
      }
    }
    const invalidReason = invalidTurnVerdictReason(verdict)
    if (invalidReason !== null) {
      return { kind: 'blocked', blockerCode: 'verdict_unavailable', blockerMessage: `回合裁决格式无效：${invalidReason}` }
    }
    if (verdict.kind === 'unrelated') {
      return { kind: 'blocked', blockerCode: 'verdict_unavailable', blockerMessage: '回合裁决返回 unrelated，按 Fail-closed 处理' }
    }
    if (verdict.kind === 'waiting_background' && !allowWaitingBackground) {
      return { kind: 'blocked', blockerCode: 'verdict_unavailable', blockerMessage: '后台工作已全部结清但裁决仍返回 waiting_background，按 Fail-closed 处理' }
    }
    return verdict
  }

  private async processVerdict(ticketId: string): Promise<void> {
    const entry = this.activeVerdicts.get(ticketId)
    if (!entry) return
    const ticket = this.deps.storage.getTicket(ticketId)
    const executor = this.deps.storage.getExecutor(entry.executorId)
    if (!ticket || !executor) {
      this.activeVerdicts.delete(ticketId)
      this.deps.liveDecision.clearTurnDeliveredRefKeys(entry.executorId)
      await this.drainDeferred(entry.executorId)
      return
    }
    if (entry.transientRetry) {
      await this.retryTransientInSlot(entry)
      return
    }
    const steers = this.turnSteersFor(entry)
    let verdict = await this.evaluateVerdictOnce(entry, ticket, executor, steers, entry.allowWaitingBackground)

    if (verdict.kind === 'waiting_background') {
      let probe: Awaited<ReturnType<ExecutorRegistry['probe']>>
      try { probe = await this.deps.registry.probe(entry.executorId) } catch { probe = { status: 'unreachable' } }
      const requested = [...new Set(verdict.backgroundWorkIds)]
      const liveSet = probe.activeBackground ? new Set(probe.activeBackground.map(item => item.id)) : null
      const liveWaitIds = liveSet ? requested.filter(id => liveSet.has(id)) : requested
      if (liveWaitIds.length > 0) {
        verdict = { ...verdict, backgroundWorkIds: liveWaitIds }
      } else if (this.hasDeferredTurnEnd(entry.executorId) || probe.status === 'busy' || probe.status === 'unreachable') {
        // Background already settled into a new turn (or a newer turn_end is buffered): clear backgroundWorkIds and wait for it.
        verdict = { ...verdict, backgroundWorkIds: [] }
      } else {
        // Background already finished and session is idle without waking a new turn: re-run TurnVerdict once with allowWaitingBackground=false.
        if (this.activeVerdicts.get(ticketId) !== entry) return
        verdict = await this.evaluateVerdictOnce(entry, ticket, executor, steers, false)
      }
    }

    await this.applyVerdict(entry, verdict)
  }

  /**
   * THE single exit protocol for activeVerdicts: commits ticket event + lastObservedSeq
   * in ONE atomic SQLite transaction, removes activeVerdicts, clears turnDeliveredRefKeys,
   * drains deferredEvents[E], and applies the uniform slot-release invariant.
   */
  private async exitActiveVerdict(
    entry: ActiveVerdictEntry,
    commit: (
      current: Ticket,
      cursor: CursorAdvance | null,
      now: number,
      releaseEntry: () => void,
    ) => { ticket: Ticket | null; event: string; release: ReleaseMode; reason?: string } | Promise<{ ticket: Ticket | null; event: string; release: ReleaseMode; reason?: string }>,
  ): Promise<void> {
    let outcome: { ticket: Ticket | null; event: string; release: ReleaseMode; reason?: string } | null = null
    const releaseEntry = (): void => {
      if (this.activeVerdicts.get(entry.ticketId) === entry) {
        this.activeVerdicts.delete(entry.ticketId)
      }
      this.deps.liveDecision.clearTurnDeliveredRefKeys(entry.executorId)
    }
    await this.deps.locks.withTicketLock(entry.ticketId, () => this.deps.locks.withExecutorLock(entry.executorId, async () => {
      if (this.activeVerdicts.get(entry.ticketId) !== entry) return
      const current = this.deps.storage.getTicket(entry.ticketId)
      if (!current || current.status !== 'running' || current.version !== entry.baseVersion) {
        releaseEntry()
        return
      }
      const now = Math.max(this.deps.clock.now(), current.updatedAt, entry.snapshot.at)
      const cursor: CursorAdvance | null = entry.commitSeq != null
        ? { executorId: entry.executorId, seq: entry.commitSeq, at: now }
        : null
      try {
        const res = commit(current, cursor, now, releaseEntry)
        outcome = res instanceof Promise ? await res : res
      } finally {
        releaseEntry()
      }
    }))

    if (!outcome) {
      await this.drainDeferred(entry.executorId)
      return
    }
    const resolved = outcome as { ticket: Ticket | null; event: string; release: ReleaseMode; reason?: string }
    if (resolved.ticket) {
      if (resolved.event === 'ticket.settled') {
        await this.emitSettled(resolved.ticket, resolved.reason)
      } else {
        await this.notifyTicket(resolved.event, resolved.ticket, resolved.reason)
      }
    }
    await this.drainDeferred(entry.executorId)
    await this.applyRelease(entry.executorId, resolved.release)
    const exec = this.deps.storage.getExecutor(entry.executorId)
    if (exec && exec.mode === 'unfollowed' && !this.deps.liveDecision.isBridgeActive(entry.executorId)) {
      await this.syncManagedForDriver(exec.driverId)
    }
  }

  private applyOptionalTopicTitleSync(topicId: string, topicTitle: string | null | undefined, now: number): void {
    const clean = topicTitle?.trim()
    if (!clean) return
    const existing = this.deps.storage.getTopic(topicId)
    if (existing && existing.title !== clean) {
      this.deps.storage.updateTopicTitle(topicId, clean, Math.max(now, existing.updatedAt))
    }
  }

  private async applyVerdict(
    entry: ActiveVerdictEntry,
    verdict: Exclude<TurnVerdict, { kind: 'unrelated' }>,
  ): Promise<void> {
    await this.exitActiveVerdict(entry, (current, cursor, now, releaseEntry) => {
      if (verdict.kind === 'waiting_background') {
        const updated = this.deps.storage.appendTicketEvent(
          {
            ticketId: entry.ticketId,
            type: 'ticket.background_updated',
            payload: { backgroundWorkIds: [...new Set(verdict.backgroundWorkIds)] },
            actor: 'system:verdict',
            at: now,
          },
          current.version,
          cursor,
        )
        releaseEntry()
        return { ticket: updated, event: 'ticket.background_updated', release: 'none' }
      }

      if (verdict.kind === 'request_references') {
        return this.commitRequestReferences(entry, current, verdict, cursor, now, releaseEntry)
      }

      if (verdict.kind === 'blocked') {
        const settled = this.deps.storage.transaction(() => {
          const next = this.deps.storage.settleTicket(
            entry.ticketId,
            'blocked',
            {
              blockerCode: verdict.blockerCode,
              blockerMessage: verdict.blockerMessage,
              attemptMode: 'finalize_current',
              attemptOutcome: 'blocked',
              endSeq: entry.endSeq,
              latestReply: entry.snapshot.finalText,
              summary: verdict.blockerMessage,
            },
            'system:verdict',
            now,
            current.version,
            cursor,
          )
          this.applyOptionalTopicTitleSync(current.topicId, verdict.topicTitle, now)
          return next
        })
        releaseEntry()
        return { ticket: settled, event: 'ticket.settled', release: 'block_queued', reason: verdict.blockerMessage }
      }

      if (verdict.kind === 'failed') {
        const settled = this.deps.storage.transaction(() => {
          const next = this.deps.storage.settleTicket(
            entry.ticketId,
            'failed',
            {
              attemptMode: 'finalize_current',
              attemptOutcome: 'failed',
              resolution: { outcome: 'failed', summary: verdict.summary ?? null, reason: verdict.error },
              summary: verdict.summary,
              error: verdict.error,
              latestReply: entry.snapshot.finalText,
              endSeq: entry.endSeq,
            },
            'system:verdict',
            now,
            current.version,
            cursor,
          )
          this.applyOptionalTopicTitleSync(current.topicId, verdict.topicTitle, now)
          return next
        })
        releaseEntry()
        return { ticket: settled, event: 'ticket.settled', release: 'block_queued', reason: verdict.error }
      }

      const resolution: TicketResolution = verdict.resolution ?? {
        outcome: 'done',
        summary: verdict.summary ?? null,
        deliverables: verdict.deliverables,
      }
      const settled = this.deps.storage.transaction(() => {
        const next = this.deps.storage.settleTicket(
          entry.ticketId,
          'done',
          {
            attemptMode: 'finalize_current',
            attemptOutcome: 'done',
            resolution,
            summary: verdict.summary,
            latestReply: entry.snapshot.finalText,
            endSeq: entry.endSeq,
          },
          'system:verdict',
          now,
          current.version,
          cursor,
        )
        this.applyOptionalTopicTitleSync(current.topicId, verdict.topicTitle, now)
        return next
      })
      releaseEntry()
      return { ticket: settled, event: 'ticket.settled', release: 'wake' }
    })
  }

  private async commitRequestReferences(
    entry: ActiveVerdictEntry,
    current: Ticket,
    verdict: Extract<TurnVerdict, { kind: 'request_references' }>,
    cursor: CursorAdvance | null,
    now: number,
    releaseEntry: () => void,
  ): Promise<{ ticket: Ticket | null; event: string; release: ReleaseMode; reason?: string }> {
    const executor = this.deps.storage.getExecutor(entry.executorId)
    if (!executor) {
      releaseEntry()
      return { ticket: null, event: 'ticket.settled', release: 'none' }
    }

    const blockWith = (code: BlockerCode, message: string) => {
      const settled = this.deps.storage.settleTicket(
        current.ticketId,
        'blocked',
        {
          blockerCode: code,
          blockerMessage: message,
          attemptMode: 'finalize_current',
          attemptOutcome: 'blocked',
          endSeq: entry.endSeq,
          latestReply: entry.snapshot.finalText,
          summary: message,
        },
        'system:verdict',
        now,
        current.version,
        cursor,
      )
      releaseEntry()
      return { ticket: settled, event: 'ticket.settled', release: 'block_queued' as const, reason: message }
    }

    // Check settlement-window human interjection (events queued while TurnVerdict ran) AND executor busyness.
    if (this.hasDeferredHumanInput(entry.executorId)) {
      return blockWith('need_clarification', '结算期间出现人类插话，请确认后再继续')
    }
    const workspace = this.deps.storage.getWorkspaceByLocator(executor.driverId, executor.cwd)
    const scopes = new Set<string>(['global'])
    if (workspace) scopes.add(`project:${workspace.workspaceId}`)
    const delivered = deliveredRefKeys(current)
    const turnKeys = this.deps.liveDecision.getTurnDeliveredRefKeys(entry.executorId)
    const requested: Cognition[] = []
    for (const cognitionId of verdict.cognitionIds) {
      const cognition = this.deps.storage.getCognition(cognitionId)
      if (!cognition) return blockWith('need_clarification', `请求的参考资料不存在：${cognitionId}`)
      if (cognition.status !== 'active') {
        const hint = cognition.replacedBy ? `，已由 ${cognition.replacedBy} 替代` : ''
        return blockWith('need_clarification', `请求的参考资料不可用：${cognitionId}${hint}`)
      }
      if (!scopes.has(cognition.scope)) {
        return blockWith('need_clarification', `请求的参考资料超出允许范围：${cognitionId}`)
      }
      const key = `${cognition.cognitionId}@${cognition.version}`
      if (delivered.has(key) || turnKeys.has(key)) {
        return blockWith('need_clarification', `参考资料同版本已交付，重复索取：${key}`)
      }
      requested.push(cognition)
    }
    if (requested.length === 0) return blockWith('need_clarification', '资料索取为空')

    let probeStatus: 'idle' | 'busy' | 'unreachable' | 'archived' = 'busy'
    try { probeStatus = (await this.deps.registry.probe(entry.executorId)).status } catch { /* busy */ }
    if (probeStatus === 'busy' || probeStatus === 'unreachable') {
      return blockWith('need_clarification', '执行者在结算窗内仍忙碌，无法交付参考资料')
    }

    const deliveredList = [...new Set<string>([...delivered, ...turnKeys, ...requested.map(c => `${c.cognitionId}@${c.version}`)])].sort()
    const text = requested.map(cognition => `[${cognition.cognitionId}] ${cognition.title}\n${cognition.body}`).join('\n\n')
    const wal = await this.dispatcher.continueInSlot({
      ticket: current,
      executor,
      text,
      trigger: 'reference_delivery',
      prevOutcome: 'reference_requested',
      prevEndSeq: entry.endSeq,
      prevSummary: verdict.summary ?? null,
      deliveredRefKeys: deliveredList,
      actor: 'system:verdict',
      at: now,
      commitSeq: entry.commitSeq,
    })
    if (!wal.ok) {
      return blockWith('environment_lost', `参考资料投递失败：${wal.error}`)
    }
    this.deps.liveDecision.consumeTurnDeliveredRefKeys(entry.executorId)
    releaseEntry()
    return { ticket: wal.ticket, event: 'ticket.dispatched', release: 'none', reason: 'reference_delivery' }
  }

  private async retryTransientInSlot(entry: ActiveVerdictEntry): Promise<void> {
    await this.exitActiveVerdict(entry, async (current, cursor, now, releaseEntry) => {
      const executor = this.deps.storage.getExecutor(entry.executorId)
      if (!executor) {
        releaseEntry()
        return { ticket: null, event: 'ticket.settled', release: 'none' }
      }
      const text = this.dispatcher.buildFullBrief(current, executor, 'in_slot_transient')
      const prevError = entry.transientError ?? entry.snapshot.finalText
      const wal = await this.dispatcher.continueInSlot({
        ticket: current,
        executor,
        text,
        trigger: 'auto_retry',
        prevOutcome: 'transient_error',
        prevEndSeq: entry.endSeq,
        prevError,
        actor: 'system:verdict',
        at: now,
        commitSeq: entry.commitSeq,
      })
      if (!wal.ok) {
        const failed = this.deps.storage.settleTicket(
          current.ticketId,
          'failed',
          {
            attemptMode: 'finalize_current',
            attemptOutcome: 'failed',
            resolution: { outcome: 'failed', summary: null, reason: wal.error },
            error: wal.error,
            latestReply: entry.snapshot.finalText,
            endSeq: entry.endSeq,
          },
          'system:verdict',
          now,
          current.version,
          cursor,
        )
        releaseEntry()
        return { ticket: failed, event: 'ticket.settled', release: 'block_queued', reason: wal.error }
      }
      releaseEntry()
      return { ticket: wal.ticket, event: 'ticket.dispatched', release: 'none', reason: 'in_slot_transient_retry' }
    })
  }

  // ---------- dispatch facade ----------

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

  async steerTicket(opts: SteerTicketOptions): Promise<SteerTicketResult> {
    const ticketId = opts.ticketId
    const kind = opts.kind ?? 'user'
    let result: SteerTicketResult = { ok: false, code: 'not_running' }

    await this.deps.locks.withTicketLock(ticketId, async () => {
      const initial = this.deps.storage.getTicket(ticketId)
      if (!initial || initial.status !== 'running' || initial.executorId === null) {
        result = { ok: false, code: 'not_running' }
        return
      }
      const executorId = initial.executorId
      await this.deps.locks.withExecutorLock(executorId, async () => {
        const ticket = this.deps.storage.getTicket(ticketId)
        if (!ticket || ticket.status !== 'running' || ticket.executorId !== executorId) {
          result = { ok: false, code: 'not_running' }
          return
        }
        const executor = this.deps.storage.getExecutor(executorId)
        if (!executor) {
          result = { ok: false, code: 'not_running', reason: 'executor missing' }
          return
        }
        if (this.activeVerdicts.has(ticketId) || this.hasDeferredTurnEnd(executorId)) {
          result = { ok: false, code: 'ticket_busy', reason: 'ticket is inside the verdict window' }
          return
        }

        if (kind === 'context_assist') {
          const settings = this.deps.getSettings()
          if (!settings.contextAssist) { result = { ok: false, code: 'context_assist_disabled' }; return }
          if (!isClaimed(ticket)) { result = { ok: false, code: 'not_claimed' }; return }
          if (!(opts.activeTurnWakeTicketIds?.has(ticketId) ?? false)) { result = { ok: false, code: 'not_awake' }; return }
          if (executor.mode === 'unfollowed') { result = { ok: false, code: 'not_enrolled' }; return }
          if (this.usedContextAssistTicketIds.has(ticketId)) { result = { ok: false, code: 'already_used' }; return }

          const messageId = this.deps.ids.next('S')
          this.usedContextAssistTicketIds.add(ticketId)
          // Register before calling driver.steer so synchronous input_committed sees contextAssist=true.
          this.contextAssistMessageIds.add(messageId)
          const text = `[阿汐补充参考（非强制指令，以用户原话为准）]\n${opts.message}`
          const attempt = currentAttempt(ticket)
          let delivery: { delivered: boolean; reason?: string }
          try {
            delivery = await this.deps.registry.steer(executorId, text, {
              messageId,
              afterMessageId: attempt?.dispatchMessageId ?? undefined,
              ifBusyOnly: true,
            })
          } catch (error) {
            this.usedContextAssistTicketIds.delete(ticketId)
            this.contextAssistMessageIds.delete(messageId)
            result = { ok: false, code: 'delivery_failed', reason: error instanceof Error ? error.message : String(error) }
            return
          }
          if (!delivery.delivered) {
            this.usedContextAssistTicketIds.delete(ticketId)
            this.contextAssistMessageIds.delete(messageId)
            result = { ok: false, code: 'delivery_failed', reason: delivery.reason ?? 'context assist was not delivered' }
            return
          }
          this.audit({
            event: 'steer.context_assist',
            ticketId,
            executorId,
            messageId,
          })
          result = { ok: true, messageId }
          return
        }

        const driver = this.deps.registry.getDriver(executor.driverId)
        if (driver && driver.capabilities.supportsMidTurnSteer === false) {
          if (opts.interruptAndContinue !== true) {
            result = { ok: false, code: 'need_user_confirm', reason: 'this executor cannot steer mid-turn without explicit user confirmation' }
            return
          }
          this.deps.liveDecision.settleAllForInterruptSteer(executorId)
        }
        const messageId = this.deps.ids.next('S')
        const attempt = currentAttempt(ticket)
        let delivery: { delivered: boolean; reason?: string }
        try {
          delivery = await this.deps.registry.steer(executorId, opts.message, {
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
          this.deps.storage.appendTicketEvent({
            ticketId,
            type: 'ticket.steered',
            payload: { messageId },
            actor: 'system:steer',
            at: Math.max(this.deps.clock.now(), ticket.updatedAt),
          }, ticket.version)
        } catch (error) {
          try { await this.deps.registry.cancel(executorId, { removeMessageIds: [messageId], abortTurn: false }) } catch { /* best effort */ }
          result = { ok: false, code: 'delivery_failed', reason: error instanceof Error ? error.message : String(error) }
          return
        }
        if (opts.interruptAndContinue === true) {
          this.audit({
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

  async stopTickets(opts: StopTicketsOptions): Promise<StopTicketsResult> {
    const at = Math.max(this.deps.clock.now(), this.deps.storage.maxTicketUpdatedAt())
    const includeQueued = opts.includeQueued ?? opts.scope !== 'ticket'
    const pauseReason = opts.reason?.trim() || '用户暂停'
    const cancelReason = opts.reason?.trim() || 'user_cancelled'
    const statuses: Ticket['status'][] = opts.mode === 'cancel'
      ? ['open', 'running', 'blocked']
      : ['open', 'running']
    const activeCandidates = this.deps.storage.listTicketsByStatuses(statuses)

    // Idempotent check for repeated single-ticket stop calls.
    if (opts.scope === 'ticket' && opts.ticketIds && opts.ticketIds.length > 0) {
      const requested = opts.ticketIds.map(id => this.deps.storage.getTicket(id)).filter((t): t is Ticket => t !== null)
      if (requested.length === opts.ticketIds.length && requested.every(ticket =>
        opts.mode === 'cancel'
          ? ticket.status === 'cancelled'
          : (ticket.status === 'blocked' && ticket.blockerCode === 'user_paused')
      )) {
        return { ok: true, stoppedTicketIds: [], pausedPlanIds: [], idempotent: true }
      }
    }

    const targetTickets = (() => {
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
    })()

    const stopped: string[] = []
    const pausedPlanIds: string[] = []
    const phaseATickets: Ticket[] = []
    const releasedOpenExecutors = new Set<string>()

    // Phase A: atomically freeze open (and blocked for cancel) tickets and pause affected/executing active plans.
    this.deps.storage.transaction(() => {
      const targetIds = targetTickets.map(ticket => ticket.ticketId)
      if (opts.mode === 'pause') {
        if (targetIds.length > 0) {
          pausedPlanIds.push(...this.deps.storage.pauseActivePlansForTickets(targetIds, at, pauseReason))
        }
        if (opts.scope === 'all') {
          pausedPlanIds.push(...this.deps.storage.pauseExecutingActivePlans(at, pauseReason))
        }
      }
      for (const ticket of targetTickets) {
        if (ticket.status === 'running') continue
        if (ticket.status === 'open' && opts.scope !== 'ticket' && !includeQueued) continue
        if (opts.mode === 'pause') {
          if (ticket.status !== 'open') continue
          phaseATickets.push(this.deps.storage.settleTicket(
            ticket.ticketId,
            'blocked',
            { blockerCode: 'user_paused', blockerMessage: pauseReason, attemptMode: 'none', summary: pauseReason },
            'system:stop',
            at,
            ticket.version,
          ))
        } else {
          if (ticket.status === 'open' && ticket.executorId !== null) releasedOpenExecutors.add(ticket.executorId)
          phaseATickets.push(this.deps.storage.settleTicket(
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
    for (const ticket of phaseATickets) {
      stopped.push(ticket.ticketId)
      this.deps.tasks.track(this.emitSettled(ticket, opts.mode === 'pause' ? pauseReason : cancelReason))
    }

    // Clear in-flight observed slots for range stops so late classifications cannot spawn ghost tickets.
    const clearedObservedExecutors: string[] = []
    if (opts.scope !== 'ticket') {
      const executorsToClear = opts.scope === 'executor'
        ? (opts.executorIds ?? [])
        : opts.scope === 'workspace'
          ? this.deps.storage.listExecutors()
            .filter(exec => this.matchesWorkspaceFilter(exec.driverId, exec.cwd, opts))
            .map(exec => exec.executorId)
          : this.deps.storage.listExecutors().map(exec => exec.executorId)
      for (const executorId of executorsToClear) {
        let hadSlot = false
        await this.deps.locks.withExecutorLock(executorId, () => {
          hadSlot = this.observed?.clearSlot(executorId) ?? false
        })
        if (hadSlot) clearedObservedExecutors.push(executorId)
      }
    }

    // Phase B: stop each running ticket (read executorId inside ticketLock; commit cursor atomically with settlement).
    const stoppedRunningExecutors = new Set<string>()
    for (const target of targetTickets.filter(ticket => ticket.status === 'running')) {
      let settled: Ticket | null = null
      let stoppedExecutorId: string | null = null
      let wasClaimed = false
      await this.deps.locks.withTicketLock(target.ticketId, async () => {
        const fresh = this.deps.storage.getTicket(target.ticketId)
        if (!fresh || fresh.status !== 'running' || fresh.executorId === null) return
        const executorId = fresh.executorId
        stoppedExecutorId = executorId
        await this.deps.locks.withExecutorLock(executorId, async () => {
          const ticket = this.deps.storage.getTicket(target.ticketId)
          if (!ticket || ticket.status !== 'running' || ticket.executorId !== executorId) return
          const entry = this.activeVerdicts.get(ticket.ticketId)
          wasClaimed = isClaimed(ticket)
          const abortTurn = !(opts.scope === 'ticket' && entry !== undefined)
          if (abortTurn) {
            this.expectStoppedAbort.add(executorId)
          }
          this.deferredSteeringTurnEnd.delete(executorId)
          try {
            await this.deps.registry.cancel(executorId, {
              removeMessageIds: [...ticket.pendingMessageIds],
              stopBackgroundIds: [...ticket.backgroundWorkIds],
              abortTurn,
            })
          } catch { /* executor may already be gone; settle fail-closed below */ }
          this.deps.liveDecision.settleAllForStop(executorId, 'reject')
          const current = this.deps.storage.getTicket(ticket.ticketId)
          if (!current || current.status !== 'running') return
          const effectiveAt = Math.max(at, current.updatedAt)
          const cursor: CursorAdvance | null = entry?.commitSeq != null
            ? { executorId, seq: entry.commitSeq, at: effectiveAt }
            : null
          if (opts.mode === 'pause') {
            settled = this.deps.storage.settleTicket(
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
            settled = this.deps.storage.settleTicket(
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
          if (entry) this.activeVerdicts.delete(ticket.ticketId)
          this.deps.liveDecision.clearTurnDeliveredRefKeys(executorId)
        })
      })
      if (settled) {
        const doneTicket: Ticket = settled
        stopped.push(doneTicket.ticketId)
        if (stoppedExecutorId) stoppedRunningExecutors.add(stoppedExecutorId)
        this.postSettlement(doneTicket, {
          claimed: wasClaimed,
          executorId: stoppedExecutorId,
          release: wasClaimed ? 'block_queued' : 'wake',
          reason: opts.mode === 'pause' ? pauseReason : cancelReason,
        })
      }
    }

    // Abort any explicitly requested ticketless busy sessions.
    const abortedSessionIds: string[] = []
    for (const executorId of opts.abortSessions ?? []) {
      if (stoppedRunningExecutors.has(executorId)) continue
      await this.deps.locks.withExecutorLock(executorId, async () => {
        if (this.hasRunningTicket(executorId)) return
        this.expectStoppedAbort.add(executorId)
        this.deps.liveDecision.settleAllForStop(executorId, 'reject')
        try {
          await this.deps.registry.cancel(executorId, { abortTurn: true })
          abortedSessionIds.push(executorId)
        } catch { /* best effort */ }
      })
    }

    // Drain any executors whose observedSlot was cleared without a running ticket settlement.
    for (const executorId of clearedObservedExecutors) {
      if (stoppedRunningExecutors.has(executorId)) continue
      await this.drainDeferred(executorId)
      if (!this.hasOccupancy(executorId)) await this.dispatcher.wakeExecutorQueue(executorId)
    }

    // Wake queues for executors where an open ticket was cancelled (in case head shifted on an idle executor).
    for (const executorId of releasedOpenExecutors) {
      if (stoppedRunningExecutors.has(executorId)) continue
      if (!this.hasOccupancy(executorId)) await this.dispatcher.wakeExecutorQueue(executorId)
    }

    const uniquePausedPlans = [...new Set(pausedPlanIds)]
    for (const planId of uniquePausedPlans) {
      if (this.deps.syncPausedPlanSchedule) {
        this.deps.tasks.track(Promise.resolve(this.deps.syncPausedPlanSchedule(planId)))
      }
    }
    return {
      ok: true,
      stoppedTicketIds: [...new Set(stopped)],
      pausedPlanIds: uniquePausedPlans,
      ...(abortedSessionIds.length > 0 ? { abortedSessionIds } : {}),
    }
  }

  // ---------- unfollow & continued_reply ----------

  async applyScopeUnfollow(executorId: string): Promise<boolean> {
    let driverId: string | null = null
    let remainingIds: string[] = []
    let clearedObserved = false
    await this.deps.locks.withExecutorLock(executorId, () => {
      const executor = this.deps.storage.getExecutor(executorId)
      if (!executor) return
      driverId = executor.driverId
      this.deps.storage.setExecutorMode(executorId, 'unfollowed', this.deps.clock.now())
      clearedObserved = this.observed?.clearSlot(executorId) ?? false
      const running = this.deps.storage.listRunningTicketsForExecutor(executorId)
      const queued = this.deps.storage.listOpenTicketsForExecutor(executorId)
      remainingIds = [...running, ...queued].map(ticket => ticket.ticketId)
      if (remainingIds.length === 0) {
        this.clearDeferredState(executorId)
        this.deps.liveDecision.settleAllForUnfollow(executorId)
      } else {
        this.deps.liveDecision.settleUnownedForUnfollow(executorId)
      }
    })
    if (driverId === null) return false
    await this.syncManagedForDriver(driverId)
    if (remainingIds.length > 0) {
      if (clearedObserved) {
        await this.drainDeferred(executorId)
        if (!this.hasOccupancy(executorId)) await this.dispatcher.wakeExecutorQueue(executorId)
      }
      await this.notifyAlert(
        `已取关执行者 ${executorId}，其上仍有 ${remainingIds.length} 张在途/排队工单（${remainingIds.join('、')}）将继续跟完，如需取消或改派请明确告知`,
        'other',
        executorId,
      )
    }
    return true
  }

  private executorCanResumeTicket(ticket: Ticket, executor: Executor): boolean {
    if (executor.archived) return false
    if (executor.driverId !== ticket.driverId) return false
    if (normalizeCwd(executor.driverId, executor.cwd) !== normalizeCwd(ticket.driverId, ticket.workspaceCwd)) return false
    if (ticket.accessMode === 'write' && executor.sandboxMode === 'read-only') return false
    const driver = this.deps.registry.getDriver(executor.driverId)
    if (ticket.attachments.some(item => item.mime.startsWith('image/')) && driver?.capabilities.supportsImages === false) return false
    return true
  }

  async answerContinuedQuestion(callId: string, answers: unknown): Promise<AnswerContinuedResult> {
    const row = this.deps.storage.getContinuedQuestion(callId)
    if (!row) {
      return { ok: false, code: 'not_found', reason: `continued question ${callId} not found` }
    }
    const followCancelled: Ticket[] = []
    const execute = async (): Promise<AnswerContinuedResult> => {
      const currentRow = this.deps.storage.getContinuedQuestion(callId)
      if (!currentRow) {
        return { ok: false, code: 'not_found', reason: `continued question ${callId} not found` }
      }
      const running = this.runningTicket(currentRow.executorId)
      if (running && running.ticketId !== currentRow.ticketId) {
        return {
          ok: false,
          code: 'crosstalk_blocked',
          runningTicketId: running.ticketId,
          reason: `执行者 ${currentRow.executorId} 当前正在运行无关工单 ${running.ticketId}，请等待其结束后再补答`,
        }
      }
      try {
        await this.deps.registry.answerContinuedQuestion(currentRow.executorId, callId, answers)
      } catch (error) {
        return { ok: false, code: 'delivery_failed', reason: error instanceof Error ? error.message : String(error) }
      }
      this.deps.storage.deleteContinuedQuestion(callId)
      let resumed: Ticket | null = null
      if (currentRow.ticketId !== null && !running) {
        const ticket = this.deps.storage.getTicket(currentRow.ticketId)
        const executor = this.deps.storage.getExecutor(currentRow.executorId)
        if (
          ticket
          && executor
          && ticket.status === 'blocked'
          && blockerOwner(ticket.blockerCode) === 'user'
          && this.executorCanResumeTicket(ticket, executor)
        ) {
          const now = Math.max(this.deps.clock.now(), ticket.updatedAt)
          resumed = this.deps.storage.appendTicketEvent(
            {
              ticketId: ticket.ticketId,
              type: 'ticket.dispatched',
              payload: {
                executorId: currentRow.executorId,
                dispatchMessageId: `continued-${callId}`,
                trigger: 'human_direct',
                claimedAt: now,
                claimedSeq: executor.lastObservedSeq,
                pendingMessageIds: [],
              },
              actor: 'system:respond',
              at: now,
            },
            ticket.version,
            null,
            followCancelled,
          )
        }
      }
      return { ok: true, ticket: resumed }
    }

    const result = row.ticketId !== null
      ? await this.deps.locks.withTicketLock(row.ticketId, () => this.deps.locks.withExecutorLock(row.executorId, execute))
      : await this.deps.locks.withExecutorLock(row.executorId, execute)
    for (const upstream of followCancelled) {
      await this.emitSettled(upstream, 'superseded_by_follow')
    }
    if (result.ok && result.ticket) {
      await this.notifyTicket('ticket.dispatched', result.ticket, 'continued_reply')
    }
    return result
  }

  private async resumeFromContinued(
    ticketId: string,
    event: Extract<ExecutorEvent, { type: 'input_committed' }>,
  ): Promise<void> {
    let resumed: Ticket | null = null
    let crossTalkRunningId: string | null = null
    const followCancelled: Ticket[] = []
    try {
      await this.deps.locks.withTicketLock(ticketId, () => this.deps.locks.withExecutorLock(event.executorId, () => {
        const running = this.runningTicket(event.executorId)
        if (running && running.ticketId !== ticketId) {
          crossTalkRunningId = running.ticketId
          this.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
          return
        }
        const ticket = this.deps.storage.getTicket(ticketId)
        const executor = this.deps.storage.getExecutor(event.executorId)
        if (
          !ticket
          || !executor
          || ticket.status !== 'blocked'
          || blockerOwner(ticket.blockerCode) !== 'user'
          || running
          || !this.executorCanResumeTicket(ticket, executor)
        ) {
          this.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
          return
        }
        const now = Math.max(this.deps.clock.now(), ticket.updatedAt)
        resumed = this.deps.storage.appendTicketEvent(
          {
            ticketId,
            type: 'ticket.dispatched',
            payload: {
              executorId: event.executorId,
              dispatchMessageId: event.messageId ?? null,
              trigger: 'human_direct',
              claimedAt: now,
              claimedSeq: event.seq,
              pendingMessageIds: [],
            },
            actor: 'system:executor',
            at: now,
          },
          ticket.version,
          { executorId: event.executorId, seq: event.seq, at: now },
          followCancelled,
        )
      }))
    } finally {
      await this.deps.locks.withExecutorLock(event.executorId, () => {
        this.continuedResumeBusy.delete(event.executorId)
      })
    }
    for (const upstream of followCancelled) {
      await this.emitSettled(upstream, 'superseded_by_follow')
    }
    if (crossTalkRunningId) {
      await this.notifyAlert(
        `续答属于工单 ${ticketId}，但执行者正在运行另一张工单 ${crossTalkRunningId}，拒绝串台`,
        'other',
        event.executorId,
        ticketId,
      )
    } else if (resumed) {
      await this.notifyTicket('ticket.dispatched', resumed, 'continued_reply')
    }
    await this.drainDeferred(event.executorId)
  }

  // ---------- post-hoc attribution ----------

  private postHocCandidates(executorId: string): Ticket[] {
    const blockedAndFailed = this.deps.storage.listTicketsByStatuses(['blocked', 'failed'])
    const blocked = blockedAndFailed.filter(ticket =>
      ticket.status === 'blocked'
      && ticketExecutorId(ticket) === executorId
    )
    const allTickets = this.deps.storage.listTickets()
    const latestFailed = blockedAndFailed
      .filter(ticket =>
        ticket.status === 'failed'
        && ticketExecutorId(ticket) === executorId
        && !hasAppliedFollower(ticket.ticketId, allTickets)
      )
      .sort((left, right) => right.createdAt - left.createdAt)[0]
    return latestFailed ? [...blocked, latestFailed] : blocked
  }

  private async runPostHocWindow(
    executorId: string,
    candidate: Ticket,
    snapshot: TurnEndSnapshot,
    error?: string,
  ): Promise<void> {
    let outcome: { status: 'unrelated' | 'ambiguous' } | { status: 'settled'; ticket: Ticket } = { status: 'ambiguous' }
    try {
      outcome = await this.attributePostHoc({ executorId, ticket: candidate, snapshot })
    } catch {
      outcome = { status: 'ambiguous' }
    } finally {
      await this.deps.locks.withExecutorLock(executorId, () => {
        this.deps.storage.updateExecutorObservedSeq(executorId, snapshot.endSeq, Math.max(this.deps.clock.now(), snapshot.at))
        this.postHocBusy.delete(executorId)
      })
    }
    if (outcome.status === 'settled') {
      await this.emitSettled(outcome.ticket, 'post_hoc_attribution')
    } else {
      await this.replyToSession(executorId, snapshot.finalText, snapshot.stopReason, error)
    }
    await this.drainDeferred(executorId)
    if (outcome.status === 'settled' && outcome.ticket.status === 'done' && !this.hasOccupancy(executorId)) {
      await this.dispatcher.wakeExecutorQueue(executorId)
    }
  }

  async attributePostHoc(
    input: { executorId: string; ticket: Ticket; snapshot: TurnEndSnapshot },
  ): Promise<{ status: 'unrelated' | 'ambiguous' } | { status: 'settled'; ticket: Ticket }> {
    const executor = this.deps.storage.getExecutor(input.executorId)
    if (!executor) return { status: 'ambiguous' }
    const adjustedSnapshot: TurnEndSnapshot = { ...input.snapshot, ticketId: input.ticket.ticketId, executorId: input.executorId }
    let verdict: TurnVerdict
    try {
      verdict = await this.deps.judge.evaluateTurnVerdict({
        ticket: input.ticket,
        executor,
        snapshot: adjustedSnapshot,
        humanSteers: [],
        contextAssistSeen: false,
      })
    } catch {
      return { status: 'ambiguous' }
    }
    if (invalidTurnVerdictReason(verdict) !== null) return { status: 'ambiguous' }
    if (verdict.kind === 'unrelated') return { status: 'unrelated' }
    if (verdict.kind === 'waiting_background' || verdict.kind === 'request_references') return { status: 'ambiguous' }

    let settled: Ticket | null = null
    const now = Math.max(this.deps.clock.now(), input.ticket.updatedAt, adjustedSnapshot.at)
    const cursor: CursorAdvance = { executorId: input.executorId, seq: adjustedSnapshot.endSeq, at: now }
    await this.deps.locks.withTicketLock(input.ticket.ticketId, () => this.deps.locks.withExecutorLock(input.executorId, () => {
      const current = this.deps.storage.getTicket(input.ticket.ticketId)
      if (!current || current.version !== input.ticket.version) return
      if (current.status !== 'blocked' && current.status !== 'failed') return
      const completedAttempt = {
        attemptNo: current.attempts.length + 1,
        executorId: input.executorId,
        dispatchMessageId: null,
        trigger: 'human_direct' as const,
        startedAt: now,
        claimedAt: now,
        claimedSeq: adjustedSnapshot.claimedSeq || null,
        endSeq: adjustedSnapshot.endSeq,
        finishedAt: now,
        outcome: verdict.kind,
        summary: verdict.kind === 'blocked' ? verdict.blockerMessage : (verdict.summary ?? null),
        error: verdict.kind === 'failed' ? verdict.error : null,
      }
      if (verdict.kind === 'done') {
        settled = this.deps.storage.transaction(() => {
          const next = this.deps.storage.settleTicket(
            current.ticketId,
            'done',
            {
              attemptMode: 'append_completed',
              attemptOutcome: 'done',
              resolution: { outcome: 'done', summary: verdict.summary ?? null, deliverables: verdict.deliverables },
              summary: verdict.summary,
              latestReply: adjustedSnapshot.finalText,
              endSeq: adjustedSnapshot.endSeq,
              attempt: completedAttempt,
            },
            'system:post-hoc',
            now,
            current.version,
            cursor,
          )
          this.applyOptionalTopicTitleSync(current.topicId, verdict.topicTitle, now)
          return next
        })
      } else if (verdict.kind === 'failed') {
        settled = this.deps.storage.transaction(() => {
          const next = this.deps.storage.settleTicket(
            current.ticketId,
            'failed',
            {
              attemptMode: 'append_completed',
              attemptOutcome: 'failed',
              resolution: { outcome: 'failed', summary: verdict.summary ?? null, reason: verdict.error },
              summary: verdict.summary,
              error: verdict.error,
              latestReply: adjustedSnapshot.finalText,
              endSeq: adjustedSnapshot.endSeq,
              attempt: completedAttempt,
            },
            'system:post-hoc',
            now,
            current.version,
            cursor,
          )
          this.applyOptionalTopicTitleSync(current.topicId, verdict.topicTitle, now)
          return next
        })
      } else if (verdict.kind === 'blocked') {
        settled = this.deps.storage.transaction(() => {
          const next = this.deps.storage.settleTicket(
            current.ticketId,
            'blocked',
            {
              blockerCode: verdict.blockerCode,
              blockerMessage: verdict.blockerMessage,
              attemptMode: 'append_completed',
              attemptOutcome: 'blocked',
              endSeq: adjustedSnapshot.endSeq,
              latestReply: adjustedSnapshot.finalText,
              summary: verdict.blockerMessage,
              attempt: completedAttempt,
            },
            'system:post-hoc',
            now,
            current.version,
            cursor,
          )
          this.applyOptionalTopicTitleSync(current.topicId, verdict.topicTitle, now)
          return next
        })
      }
    }))
    if (!settled) return { status: 'ambiguous' }
    return { status: 'settled', ticket: settled }
  }

  // ---------- replay & reconcile facade ----------

  private async replayExecutorSince(executorId: string, afterSeq: number): Promise<void> {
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
      await this.onExecutorEvent(event)
    }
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
