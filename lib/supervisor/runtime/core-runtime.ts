import { appendDailyLog } from '../../storage/daily-logs.ts'
import { normalizeCwd } from '../../storage/rules.ts'
import { RiaStorage } from '../../storage/storage.ts'
import { StateConfigStore } from '../../storage/state-config.ts'
import type { CommitTicketBatchInput, CommitTicketBatchResult, NewTicketInput, RiaSettings, Ticket } from '../../storage/types.ts'
import { ExecutorRegistry } from '../../executor/registry.ts'
import type { ExecutorEvent, ExecutorInteractionRequest, InteractionDecision, InteractionResolution } from '../../executor/types.ts'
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
import type {
  ChatOutboundPort,
  ClockPort,
  HostSchedulePort,
  IdGeneratorPort,
  JudgePort,
} from './ports.ts'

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
  stateConfig?: StateConfigStore
  wasMessageDelivered?: (messageId: string) => boolean
}

export interface BootReconcileResult {
  drivers: ReconcileReport[]
  plans: PlanTriggerReconcileResult
  inspectorCleaned: string[]
}

class SequentialIdGenerator implements IdGeneratorPort {
  private counter = 0
  next(prefix = 'id'): string {
    this.counter += 1
    return `${prefix}-${this.counter}`
  }
}

const defaultClock: ClockPort = { now: () => Date.now() }

/** Unified assembly of the step-1 core control plane. */
export class CoreRuntime {
  readonly storage: RiaStorage
  readonly registry: ExecutorRegistry
  readonly locks: LockManager
  readonly tasks: TaskTracker
  readonly clock: ClockPort
  readonly ids: IdGeneratorPort
  readonly stateConfig: StateConfigStore
  readonly bootId: string
  readonly liveDecision: LiveDecisionSlotManager
  readonly inspectorLifecycle: InspectorLifecycle
  readonly engine: TicketEngine
  readonly observed: ObservedSlotManager
  readonly planTrigger: PlanTriggerEngine
  readonly workspaceSyncer: WorkspaceProfileSyncer
  private readonly registryUnsub: () => void
  private readonly readyUnsub: () => void
  private readonly bridgeUnsub: () => void
  private readonly getSettings: () => RiaSettings

  constructor(options: CoreRuntimeOptions) {
    this.storage = options.storage ?? new RiaStorage(options.riaRoot ?? '.')
    this.registry = options.registry ?? new ExecutorRegistry()
    this.locks = new LockManager()
    this.tasks = new TaskTracker()
    this.clock = options.clock ?? defaultClock
    this.ids = options.ids ?? new SequentialIdGenerator()
    this.stateConfig = options.stateConfig ?? new StateConfigStore(this.storage.riaRoot)
    this.bootId = options.bootId ?? `boot-${this.clock.now()}`
    this.getSettings = options.getSettings
      ?? (options.settings ? () => options.settings! : () => this.stateConfig.read().settings)

    const writeAudit = (entry: Record<string, unknown>): void => {
      appendDailyLog(this.storage.riaRoot, 'audit', entry, this.clock.now(), this.getSettings().logRetentionDays)
    }

    this.inspectorLifecycle = new InspectorLifecycle({
      storage: this.storage,
      registry: this.registry,
      clock: this.clock,
      locks: this.locks,
      onExecutorArchived: driverId => this.registry.syncManagedExecutors(this.liveDecision.managedExecutorIds(), driverId),
    })

    this.workspaceSyncer = new WorkspaceProfileSyncer(this.storage)

    this.planTrigger = new PlanTriggerEngine({
      storage: this.storage,
      locks: this.locks,
      clock: this.clock,
      chat: options.chat,
      hostSchedule: options.schedule,
      getChatSessionId: () => this.stateConfig.read().chatSessionId,
      isDriverReady: driverId => this.registry.hasDriver(driverId),
      wasMessageDelivered: options.wasMessageDelivered,
    })

    this.liveDecision = new LiveDecisionSlotManager({
      storage: this.storage,
      judge: options.judge,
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
    })

    this.engine = new TicketEngine({
      storage: this.storage,
      registry: this.registry,
      locks: this.locks,
      tasks: this.tasks,
      judge: options.judge,
      clock: this.clock,
      ids: this.ids,
      chat: options.chat,
      getSettings: this.getSettings,
      liveDecision: this.liveDecision,
      inspectorLifecycle: this.inspectorLifecycle,
      audit: writeAudit,
      onTicketSettled: async ticket => {
        await this.planTrigger.onTicketSettled(ticket)
        this.workspaceSyncer.onTicketSettled(ticket)
        await this.inspectorLifecycle.onTicketSettled(ticket)
      },
      syncPausedPlanSchedule: planId => this.planTrigger.syncPausedPlanSchedule(planId),
    })

    this.observed = new ObservedSlotManager({
      storage: this.storage,
      locks: this.locks,
      tasks: this.tasks,
      judge: options.judge,
      clock: this.clock,
      ids: this.ids,
      chat: options.chat,
      getSettings: this.getSettings,
      onSlotReleased: (executorId, opts) => this.engine.onObservedSlotReleased(executorId, opts),
      onTicketLanded: (executorId, ticketId) => {
        this.liveDecision.backfillActiveTicketId(executorId, ticketId)
      },
    })
    this.engine.attachObserved(this.observed)

    this.bridgeUnsub = this.registry.setInteractionBridge({
      isManaged: executorId => this.liveDecision.isBridgeActive(executorId),
      onInteraction: req => this.liveDecision.handleInteraction(req),
    })
    this.registryUnsub = this.registry.subscribe(event => {
      this.tasks.track(this.onExecutorEvent(event))
    })
    this.readyUnsub = this.registry.onDriverReady(driverId => {
      this.tasks.track(this.handleDriverReady(driverId))
    })
  }

  async drain(): Promise<void> {
    await this.engine.drain()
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

  async submitTicketBatch(input: CommitTicketBatchInput): Promise<CommitTicketBatchResult> {
    const at = this.clock.now()
    const cancelActions = (input.ticketActions ?? []).filter(action => action.type === 'cancel')
    const remainingActions = (input.ticketActions ?? []).filter(action => action.type !== 'cancel')

    // Pre-check optimistic versions for cancel actions before stopping live turns.
    const cancelledIds = new Set<string>()
    for (const action of cancelActions) {
      const expected = action.expectedVersion ?? input.expectedVersions?.[action.ticketId]
      const current = this.storage.getTicket(action.ticketId)
      if (expected !== undefined) {
        if (!current) throw new Error(`ticket ${action.ticketId}: expectedVersions references a missing ticket`)
        if (current.version !== expected) {
          throw new Error(`ticket ${action.ticketId}: optimistic version conflict (expected ${expected}, actual ${current.version})`)
        }
      }
      cancelledIds.add(action.ticketId)
    }

    const cancelledTickets: Ticket[] = []
    for (const action of cancelActions) {
      await this.engine.stopTickets({
        mode: 'cancel',
        scope: 'ticket',
        ticketIds: [action.ticketId],
        reason: action.reason,
      })
      const latest = this.storage.getTicket(action.ticketId)
      if (latest) cancelledTickets.push(latest)
    }

    // Detach queued open tickets if an update adds image attachments on an executor whose driver lacks supportsImages.
    const adjustedActions = remainingActions.map(action => {
      if (action.type !== 'update' || action.patch.executorId !== undefined) return { ...action, at: action.at ?? at }
      const current = this.storage.getTicket(action.ticketId)
      if (current && current.status === 'open' && current.executorId !== null && action.patch.attachments !== undefined) {
        const hasImage = action.patch.attachments.some(item => item.mime.startsWith('image/'))
        const executor = this.storage.getExecutor(current.executorId)
        const driver = executor ? this.registry.getDriver(executor.driverId) : undefined
        if (hasImage && driver?.capabilities.supportsImages === false) {
          return { ...action, patch: { ...action.patch, executorId: null }, at: action.at ?? at }
        }
      }
      return { ...action, at: action.at ?? at }
    })

    const filteredExpected: Record<string, number> | undefined = input.expectedVersions
      ? Object.fromEntries(Object.entries(input.expectedVersions).filter(([id]) => !cancelledIds.has(id)))
      : undefined

    const hasRemainingWork = (input.newTopics?.length ?? 0) > 0
      || (input.topicTitleUpdates?.length ?? 0) > 0
      || (input.newWorkspaces?.length ?? 0) > 0
      || (input.observeExecutors?.length ?? 0) > 0
      || (input.tickets?.length ?? 0) > 0
      || adjustedActions.length > 0

    let result: CommitTicketBatchResult = { tickets: [], topics: [] }
    if (hasRemainingWork) {
      const normalized: CommitTicketBatchInput = {
        ...input,
        tickets: input.tickets?.map(ticket => ({ ...ticket, at: ticket.at ?? at })),
        ticketActions: adjustedActions,
        topicTitleUpdates: input.topicTitleUpdates?.map(update => ({ ...update, at: update.at ?? at })),
        expectedVersions: filteredExpected,
      }
      result = this.storage.commitTicketBatch(normalized)
      for (const ticket of result.tickets) {
        if (ticket.status === 'open') await this.engine.tryAutoDispatch(ticket.ticketId)
      }
    }

    const mergedById = new Map<string, Ticket>()
    for (const ticket of cancelledTickets) mergedById.set(ticket.ticketId, this.storage.getTicket(ticket.ticketId) ?? ticket)
    for (const ticket of result.tickets) mergedById.set(ticket.ticketId, this.storage.getTicket(ticket.ticketId) ?? ticket)
    return {
      ...result,
      tickets: [...mergedById.values()],
    }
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
