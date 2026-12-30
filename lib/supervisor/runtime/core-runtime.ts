import { randomBytes } from 'node:crypto'
import { appendDailyLog, cleanupLogTemps, maintainDailyLogs } from '../../storage/daily-logs.ts'
import { normalizeCwd } from '../../storage/rules.ts'
import { RiaStorage } from '../../storage/storage.ts'
import { createSupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import { StateConfigStore } from '../../storage/state-config.ts'
import type { CommitTicketBatchInput, CommitTicketBatchResult, NewTicketInput, RiaSettings, Ticket } from '../../storage/types.ts'
import { ExecutorRegistry } from '../../executor/registry.ts'
import type { ExecutorEvent, ExecutorInteractionRequest, InteractionDecision, InteractionResolution, ModelRef } from '../../executor/types.ts'
import { buildDispatchBrief } from './brief-builder.ts'
import { LockManager, TaskTracker } from './locks.ts'
import { LiveDecisionSlotManager } from './live-decision-slot.ts'
import type { SlotWinner } from './live-decision-slot.ts'
import { ObservedSlotManager } from './observed-slot.ts'
import { TicketEngine } from './ticket-engine.ts'
import type { AnswerContinuedResult, ReconcileReport, SteerTicketOptions, SteerTicketResult, StopTicketsOptions, StopTicketsResult } from './ticket-engine.ts'
import { PlanTriggerEngine } from './plan-trigger-engine.ts'
import type { PlanTriggerReconcileResult } from './plan-trigger-engine.ts'
import { WorkspaceProfileSyncer } from './workspace-syncer.ts'
import { InspectorLifecycle } from './inspector-lifecycle.ts'
import { TicketBatchCoordinator } from './ticket-batch-coordinator.ts'
import type { TicketBatchSubmitOptions } from './ticket-batch-coordinator.ts'
import { GuardedJudgePort } from '../judge/guarded-judge.ts'
import type {
  ChatOutboundPort,
  ClockPort,
  HostSchedulePort,
  IdGeneratorPort,
  JudgePort,
} from '../ports.ts'

export interface CoreRuntimeOptions {
  riaRoot?: string
  storage?: RiaStorage
  registry?: ExecutorRegistry
  judge: JudgePort
  chat: ChatOutboundPort
  schedule?: HostSchedulePort
  clock?: ClockPort
  ids?: IdGeneratorPort
  bootId?: string
  settings?: RiaSettings
  getSettings?: () => RiaSettings
  /**
   * Optional callback returning Chat's current model route for Inspector creation.
   * Future Settings can layer `inspectorConfig.model ?? getChatModel()` here.
   */
  getChatModel?: () => Promise<ModelRef | null> | ModelRef | null
  stateConfig?: StateConfigStore
  wasMessageDelivered?: (messageId: string) => boolean
}

export interface BootReconcileResult {
  drivers: ReconcileReport[]
  plans: PlanTriggerReconcileResult
  inspectorCleaned: string[]
}

class RuntimeIdGenerator implements IdGeneratorPort {
  private counter = 0
  private readonly runToken = randomBytes(4).toString('hex')
  next(prefix = 'id'): string {
    this.counter += 1
    return `${prefix}-${this.runToken}-${this.counter}`
  }
}

const defaultClock: ClockPort = { now: () => Date.now() }

/** Unified assembly of the step-1 core control plane. */
export class CoreRuntime {
  readonly storage: RiaStorage
  readonly runtimeStorage: SupervisorStorage
  readonly registry: ExecutorRegistry
  readonly locks: LockManager
  readonly tasks: TaskTracker
  readonly clock: ClockPort
  readonly ids: IdGeneratorPort
  readonly stateConfig: StateConfigStore
  readonly bootId: string
  readonly liveDecision: LiveDecisionSlotManager
  readonly inspectorLifecycle: InspectorLifecycle
  readonly judge: JudgePort
  readonly engine: TicketEngine
  readonly observed: ObservedSlotManager
  readonly planTrigger: PlanTriggerEngine
  readonly workspaceSyncer: WorkspaceProfileSyncer
  private readonly batch: TicketBatchCoordinator
  private readonly registryUnsub: () => void
  private readonly readyUnsub: () => void
  private readonly bridgeUnsub: () => void
  private readonly getSettings: () => RiaSettings
  private readonly ticketSettledListeners = new Set<(ticket: Ticket) => Promise<void> | void>()

  constructor(options: CoreRuntimeOptions) {
    this.storage = options.storage ?? new RiaStorage(options.riaRoot ?? '.')
    this.registry = options.registry ?? new ExecutorRegistry()
    this.locks = new LockManager()
    this.clock = options.clock ?? defaultClock
    this.ids = options.ids ?? new RuntimeIdGenerator()
    this.stateConfig = options.stateConfig ?? new StateConfigStore(this.storage.riaRoot)
    this.bootId = options.bootId ?? `boot-${this.clock.now()}`
    this.getSettings = options.getSettings
      ?? (options.settings ? () => options.settings! : () => this.stateConfig.read().settings)

    const writeAudit = (entry: Record<string, unknown>): void => {
      appendDailyLog(this.storage.riaRoot, 'audit', entry, this.clock.now(), this.getSettings().logRetentionDays)
    }
    // Fire-and-forget event work must never fail silently: every rejected tracked
    // task is kept in a bounded in-memory ring and written to the audit log so a
    // wedged ticket (e.g. a swallowed lock-order error) stays observable.
    this.tasks = new TaskTracker({
      onError: error => {
        const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        writeAudit({ event: 'runtime.task_failed', error: message })
      },
    })
    this.judge = new GuardedJudgePort(options.judge, {
      onInvalid: info => writeAudit({ event: 'judge.invalid_output', ...info }),
    })
    this.runtimeStorage = createSupervisorStorage(this.storage, events => {
      this.engine?.handleCommittedDomainEvents(events)
    })
    const runtimeStorage = this.runtimeStorage

    this.inspectorLifecycle = new InspectorLifecycle({
      storage: runtimeStorage,
      registry: this.registry,
      clock: this.clock,
      locks: this.locks,
      onExecutorArchived: driverId => this.registry.syncManagedExecutors(this.liveDecision.managedExecutorIds(), driverId),
    })

    this.workspaceSyncer = new WorkspaceProfileSyncer(runtimeStorage, {
      chat: options.chat,
      clock: this.clock,
      tasks: this.tasks,
    })

    this.planTrigger = new PlanTriggerEngine({
      storage: runtimeStorage,
      locks: this.locks,
      clock: this.clock,
      chat: options.chat,
      hostSchedule: options.schedule,
      getChatSessionId: () => this.stateConfig.read().chatSessionId,
      isDriverReady: driverId => this.registry.hasDriver(driverId),
      wasMessageDelivered: options.wasMessageDelivered,
    })

    this.liveDecision = new LiveDecisionSlotManager({
      storage: runtimeStorage,
      judge: this.judge,
      clock: this.clock,
      chat: options.chat,
      getSettings: this.getSettings,
      driverFor: executorId => {
        const executor = this.storage.getExecutor(executorId)
        return executor ? this.registry.getDriver(executor.driverId) : undefined
      },
      audit: writeAudit,
      isInspectorSession: executorId => {
        const executor = this.storage.getExecutor(executorId)
        if (!executor || executor.createdBy !== 'ria') return false
        return this.storage.listTickets().some(ticket =>
          ticket.inspector && (
            ticket.executorId === executorId
            || ticket.attempts.some(attempt => attempt.executorId === executorId)
          )
        )
      },
      onRejectNote: (executorId, note) => {
        const executor = this.storage.getExecutor(executorId)
        const driver = executor ? this.registry.getDriver(executor.driverId) : undefined
        if (!driver || driver.kind !== 'dsh') return
        const wrapped = `[用户拒绝了上述工具审批并附说明：${note}]`
        this.tasks.track(
          this.registry.steer(executorId, wrapped, { messageId: this.ids.next('R'), ifBusyOnly: true }).catch(() => undefined),
        )
      },
      isActiveVerdict: ticketId => this.engine?.hasActiveVerdict(ticketId) ?? false,
      // ExecutorActor owns the turn-scoped delivery keys; the interaction slot only borrows them.
      turnRefKeys: {
        get: executorId => this.engine.state.actor(executorId).getDeliveredRefKeys(),
        add: (executorId, keys) => this.engine.state.actor(executorId).addDeliveredRefKeys(keys),
        clear: executorId => this.engine.state.actor(executorId).clearDeliveredRefKeys(),
        consume: executorId => this.engine.state.actor(executorId).consumeDeliveredRefKeys(),
      },
    })

    this.engine = new TicketEngine({
      storage: runtimeStorage,
      registry: this.registry,
      locks: this.locks,
      tasks: this.tasks,
      judge: this.judge,
      clock: this.clock,
      ids: this.ids,
      chat: options.chat,
      getSettings: this.getSettings,
      ...(options.getChatModel !== undefined ? { getChatModel: options.getChatModel } : {}),
      liveDecision: this.liveDecision,
      inspectorLifecycle: this.inspectorLifecycle,
      audit: writeAudit,
      onTicketSettled: async ticket => {
        await this.planTrigger.onTicketSettled(ticket)
        this.workspaceSyncer.onTicketSettled(ticket)
        for (const listener of [...this.ticketSettledListeners]) {
          await listener(ticket)
        }
        await this.inspectorLifecycle.onTicketSettled(ticket)
      },
      syncPausedPlanSchedule: planId => this.planTrigger.syncPausedPlanSchedule(planId),
    })
    this.batch = new TicketBatchCoordinator({
      storage: runtimeStorage,
      engine: this.engine,
      registry: this.registry,
      clock: this.clock,
      locks: this.locks,
      tasks: this.tasks,
    })

    this.observed = new ObservedSlotManager({
      storage: runtimeStorage,
      locks: this.locks,
      tasks: this.tasks,
      judge: this.judge,
      clock: this.clock,
      ids: this.ids,
      chat: options.chat,
      getSettings: this.getSettings,
      capabilitiesFor: driverId => this.registry.getDriver(driverId)?.capabilities,
      actorFor: executorId => this.engine.state.actor(executorId),
      onSlotReleased: (executorId, opts) => this.engine.onObservedSlotReleased(executorId, opts),
      onTicketLanded: (executorId, ticketId) => {
        this.liveDecision.backfillActiveTicketId(executorId, ticketId)
      },
      flushEffects: () => this.engine.effects.flush(),
    })
    this.engine.attachObserved(this.observed)

    this.bridgeUnsub = this.registry.setInteractionBridge({
      isManaged: executorId => this.liveDecision.isBridgeActive(executorId),
      onInteraction: req => this.liveDecision.handleInteraction(req),
    })
    this.registryUnsub = this.registry.subscribe(event => {
      // A real host (DSH emits session/event synchronously inside dispatch/steer)
      // invokes this listener while the caller still holds the ticket/executor lock.
      // Start event processing outside that inherited lock context so the actor
      // mailbox can re-acquire the executor lock without a LockOrderError.
      this.tasks.track(this.locks.outside(() => this.onExecutorEvent(event)))
    })
    this.readyUnsub = this.registry.onDriverReady(driverId => {
      this.tasks.track(this.locks.outside(() => this.handleDriverReady(driverId)))
    })
  }

  async drain(): Promise<void> {
    await this.engine.drain()
  }

  /** Effective settings used by this runtime (injected settings or state.json). */
  currentSettings(): RiaSettings {
    return this.getSettings()
  }

  async onExecutorEvent(event: ExecutorEvent): Promise<void> {
    await this.engine.onExecutorEvent(event)
  }

  private async handleDriverReady(driverId: string): Promise<void> {
    try {
      await this.registry.syncManagedExecutors(this.liveDecision.managedExecutorIds(), driverId)
    } catch { /* optional driver capability */ }
    await this.engine.reconcileDriver(driverId)
    await this.planTrigger.onDriverReady(driverId)
  }

  async submitTicketBatch(input: CommitTicketBatchInput, options?: TicketBatchSubmitOptions): Promise<CommitTicketBatchResult> {
    return this.batch.submit(input, options)
  }

  async createTicket(input: NewTicketInput): Promise<Ticket | null> {
    const result = await this.submitTicketBatch({ tickets: [input] })
    return result.tickets.find(ticket => ticket.ticketId === input.ticketId) ?? null
  }

  async steerTicket(opts: SteerTicketOptions): Promise<SteerTicketResult> {
    return this.engine.steerTicket(opts)
  }

  async stopTickets(opts: StopTicketsOptions): Promise<StopTicketsResult> {
    return this.engine.stopTickets(opts)
  }

  async respondInteraction(
    requestId: string,
    resolution: InteractionResolution,
    winner?: SlotWinner,
  ): Promise<{ ok: boolean; code?: string; winner?: string; outcome?: unknown; reason?: string }> {
    return this.engine.respondInteraction(requestId, resolution, winner)
  }

  async answerContinuedQuestion(callId: string, answers: unknown): Promise<AnswerContinuedResult> {
    return this.engine.answerContinuedQuestion(callId, answers)
  }

  async applyScopeUnfollow(executorId: string): Promise<boolean> {
    return this.engine.applyScopeUnfollow(executorId)
  }

  async onInteraction(req: ExecutorInteractionRequest): Promise<InteractionDecision> {
    return this.engine.onInteraction(req)
  }

  async holdInteraction(requestId: string): Promise<boolean> {
    return this.liveDecision.holdInteraction(requestId)
  }

  async reconcileDriver(driverId: string): Promise<ReconcileReport> {
    return this.engine.reconcileDriver(driverId)
  }

  async reconcileOnBoot(): Promise<BootReconcileResult> {
    try {
      cleanupLogTemps(this.storage.riaRoot)
      await maintainDailyLogs(this.storage.riaRoot, this.clock.now(), this.getSettings().logRetentionDays)
    } catch {
      // Log maintenance must never prevent core reconciliation from running.
    }
    const drivers = await this.engine.reconcileOnBoot()
    const plans = await this.planTrigger.reconcilePlansOnBoot(this.bootId)
    for (const workspace of this.storage.listWorkspaces()) {
      this.workspaceSyncer.syncWorkspaceProfile({ driverId: workspace.driverId, cwd: workspace.cwd })
    }
    const inspectorCleaned = await this.inspectorLifecycle.cleanupAll()
    return { drivers, plans, inspectorCleaned }
  }

  async dispatchTicket(ticketId: string, executorId?: string): Promise<void> {
    if (executorId) await this.engine.dispatchOpenTicketToExecutor(ticketId, executorId)
    else await this.engine.tryAutoDispatch(ticketId)
  }

  /** Clear Chat-turn-scoped guards (e.g. usedContextAssistTicketIds). Does NOT touch executor-turn ref keys. */
  clearTurnScopedSets(): void {
    this.engine.clearTurnScopedSets()
  }

  addTicketSettledListener(fn: (ticket: Ticket) => Promise<void> | void): () => void {
    this.ticketSettledListeners.add(fn)
    return () => { this.ticketSettledListeners.delete(fn) }
  }

  /** Subscribe to committed cognition writes (all memory mutation paths funnel through one storage entry). */
  onCognitionsChanged(listener: () => void): () => void {
    return this.runtimeStorage.onCognitionsChanged(listener)
  }

  tryReserveContextAssist(ticketId: string): boolean {
    return this.engine.state.turnContextAssistQuota.reserve(ticketId)
  }

  releaseContextAssist(ticketId: string): void {
    this.engine.state.turnContextAssistQuota.release(ticketId)
  }

  /** Committed context_assist ticket ids for this Chat turn (in-flight reservations excluded). */
  contextAssistUsedTickets(): string[] {
    return this.engine.state.turnContextAssistQuota.snapshotUsed()
  }

  previewBrief(ticketId: string): string | null {
    const ticket = this.storage.getTicket(ticketId)
    if (!ticket) return null
    const workspace = this.storage.getWorkspaceByLocator(ticket.driverId, ticket.workspaceCwd)
    const allTickets = this.storage.listTickets()
    const normalizedCwd = normalizeCwd(ticket.driverId, ticket.workspaceCwd)
    const managedInWorkspace = this.storage.listExecutorsByDriver(ticket.driverId).filter(exec =>
      exec.mode !== 'unfollowed' && !exec.archived && normalizeCwd(exec.driverId, exec.cwd) === normalizedCwd
    )
    return buildDispatchBrief({
      ticket,
      workspace,
      executorId: ticket.executorId,
      cognitions: this.storage.listCognitions(),
      allTickets,
      followers: allTickets.filter(candidate => candidate.follows.includes(ticket.ticketId)),
      followsTickets: allTickets,
      concurrentPeers: this.storage.listRunningTicketsByLocator(ticket.driverId, ticket.workspaceCwd, ticket.ticketId),
      sharedWorkspace: managedInWorkspace.length >= 2,
    })
  }

  dispose(): void {
    this.registryUnsub()
    this.readyUnsub()
    this.bridgeUnsub()
    this.storage.close()
  }
}

export type { ExecutorInteractionRequest as AnyInteractionRequest }
