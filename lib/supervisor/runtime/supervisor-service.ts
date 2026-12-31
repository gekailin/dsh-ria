import type { BootReconcileResult, CoreRuntime } from './core-runtime.ts'
import { ReconManager } from './recon-manager.ts'
import { SupervisorQueryService } from './query-service.ts'
import type {
  DashboardSummary,
  DashboardTicketDetail,
  DashboardTicketLog,
  QueryBatchResult,
  QueryFilter,
} from './query-service.ts'
import { ScopeCoordinator } from './scope-coordinator.ts'
import { PlanCoordinator } from './plan-coordinator.ts'
import { SessionOpsCoordinator } from './session-ops-coordinator.ts'
import { CognitionCoordinator } from './cognition-coordinator.ts'
import { InspectorAuditController, ReflectionScheduler } from '../inspector/audit-controller.ts'
import type { AuditStartResult, ReflectionScheduleSyncResult, StartAuditOptions } from '../inspector/audit-controller.ts'
import { ReflectionResultApplier } from '../inspector/reflection-applier.ts'
import { appendDailyLog } from '../../storage/daily-logs.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type {
  CommitTicketBatchInput,
  CommitTicketBatchResult,
  Executor,
  NewTicketInput,
  RiaSettings,
  Ticket,
  TicketBatchAction,
  Workspace,
} from '../../storage/types.ts'
import type { InteractionResolution } from '../../executor/types.ts'
import type { ResolveExecutorDecision } from '../judge/resolve-executor.ts'
import { createRegistryResolveEnvironment, gateIntent } from '../judge/resolve-intent.ts'
import { idList, isPendingConfirmationFresh, reject, verifyResolvedPreconditions } from '../judge/gate-types.ts'
import type {
  ChatToolIntent,
  ChatToolName,
  GateOutcome,
  GateRejectCode,
  GateRejectDetails,
  HostWorkspaceCandidate,
  P6SelectionHandler,
  PendingConfirmationContext,
  PendingWorkspaceDraft,
  PhaseAHandler,
  RecentUserSnapshot,
  ResolveEnvironment,
  ResolvedBatchPlan,
  ResolvedCognitionPlan,
  ResolvedForwardPlan,
  ResolvedPlanBatch,
  ResolvedRespondPlan,
  ResolvedScopePlan,
  ResolvedSessionBatch,
  ResolvedStopPlan,
  ResolvedTicketAction,
  ResolvedToolPlan,
  RiaQueryRequest,
  SemanticGatePort,
} from '../judge/gate-types.ts'
import type { ChatOutboundPort, HostSchedulePort } from '../ports.ts'
import type { SteerTicketOptions, SteerTicketResult, StopTicketsOptions } from './ticket-engine.ts'
import { CoordinatorReject } from './coordinator-reject.ts'

export interface SupervisorServiceDeps {
  core: CoreRuntime
  chat: ChatOutboundPort
  hostSchedule?: HostSchedulePort
  semanticGate?: SemanticGatePort
  phaseA?: PhaseAHandler
  selectP6?: P6SelectionHandler
  resolveHostWorkspace?: (hint: string) => Promise<HostWorkspaceCandidate | null> | HostWorkspaceCandidate | null
  writeAudit?: (entry: Record<string, unknown>) => void
  timeZone?: string
  autoAttachReflection?: boolean
}

export interface SupervisorSuccess {
  ok: true
  tool: ChatToolName
  result: unknown
  resolvedPlan?: ResolvedToolPlan
}

export type SupervisorOutcome = SupervisorSuccess | GateRejectDetails

export interface SupervisorBootReconcileResult extends BootReconcileResult {
  reflectionSchedule: ReflectionScheduleSyncResult
}

interface TicketApplyOutcome {
  outcome: SupervisorOutcome
  consumed: Set<string>
}

const FAIL_CLOSED_SEMANTIC_GATE: SemanticGatePort = {
  review: async () => ({
    decision: 'reject',
    code: 'need_user_confirm',
    reason: '语义 Gate 未配置，写操作按 Fail-closed 拒绝',
  }),
}

/**
 * Unified business facade for the Chat/Board layers. Reads bypass Gate through
 * SupervisorQueryService; writes go through 0-LLM hard gates + read-only Resolve
 * + semantic Gate, then land through the focused coordinators. The ticket,
 * stop, forward and respond paths are orchestrated here because they span the
 * TicketEngine, LiveDecisionSlot and driver ports rather than one entity.
 */
export class SupervisorService {
  readonly core: CoreRuntime
  readonly reconManager: ReconManager
  readonly auditController: InspectorAuditController
  readonly reflectionScheduler: ReflectionScheduler
  readonly reflectionApplier: ReflectionResultApplier
  readonly scopeCoordinator: ScopeCoordinator
  readonly planCoordinator: PlanCoordinator
  readonly sessionOpsCoordinator: SessionOpsCoordinator
  readonly cognitionCoordinator: CognitionCoordinator
  private readonly deps: SupervisorServiceDeps
  private readonly storage: SupervisorStorage
  private readonly queryService: SupervisorQueryService
  private readonly writeAudit: (entry: Record<string, unknown>) => void
  private pendingConfirmation: PendingConfirmationContext | null = null
  private pendingWorkspaceDrafts: readonly PendingWorkspaceDraft[] | null = null

  constructor(deps: SupervisorServiceDeps) {
    this.deps = deps
    this.core = deps.core
    this.storage = deps.core.runtimeStorage
    const getSettings = (): RiaSettings => this.core.currentSettings()
    const chatSessionId = (): string | null => this.core.stateConfig.read().chatSessionId
    this.writeAudit = deps.writeAudit ?? (entry => {
      appendDailyLog(
        this.core.storage.riaRoot,
        'audit',
        entry,
        this.core.clock.now(),
        getSettings().logRetentionDays,
      )
    })

    this.queryService = new SupervisorQueryService(this.storage)
    this.reconManager = new ReconManager({
      core: deps.core,
      storage: this.storage,
      registry: deps.core.registry,
      syncer: deps.core.workspaceSyncer,
      clock: deps.core.clock,
      ids: deps.core.ids,
      getSettings,
    })
    this.scopeCoordinator = new ScopeCoordinator({
      storage: this.storage,
      registry: deps.core.registry,
      clock: deps.core.clock,
      ids: deps.core.ids,
      recon: {
        ensureWorkspaceRecon: request => this.reconManager.ensureWorkspaceRecon({
          locator: request.locator,
          ...(request.sessionIds !== undefined ? { sessionIds: request.sessionIds } : {}),
          ...(request.force !== undefined ? { force: request.force } : {}),
        }),
      },
      backgroundTasks: deps.core.tasks,
      unfollowExecutor: executorId => this.core.applyScopeUnfollow(executorId),
      syncManagedForDriver: driverId => this.core.engine.syncManagedForDriver(driverId),
      setObserveAutoApprove: enabled => {
        this.core.stateConfig.updateStateConfig(current => {
          current.settings.observeAutoApprove = enabled
        })
      },
    })
    this.planCoordinator = new PlanCoordinator({
      storage: this.storage,
      locks: deps.core.locks,
      clock: deps.core.clock,
      ...(deps.hostSchedule !== undefined ? { hostSchedule: deps.hostSchedule } : {}),
      getChatSessionId: chatSessionId,
      getSettings,
      recheckPlan: planId => this.core.planTrigger.recheckPlan(planId),
    })
    this.sessionOpsCoordinator = new SessionOpsCoordinator({
      storage: this.storage,
      registry: deps.core.registry,
      locks: deps.core.locks,
      engine: deps.core.engine,
      clock: deps.core.clock,
      getSettings,
      writeAudit: entry => this.writeAudit(entry),
    })
    this.cognitionCoordinator = new CognitionCoordinator(this.storage)
    this.auditController = new InspectorAuditController({
      core: deps.core,
      storage: this.storage,
      clock: deps.core.clock,
      ids: deps.core.ids,
      stateConfig: deps.core.stateConfig,
      getSettings,
    })
    this.reflectionScheduler = new ReflectionScheduler({
      ...(deps.hostSchedule !== undefined ? { hostSchedule: deps.hostSchedule } : {}),
      getSettings,
      getChatSessionId: chatSessionId,
      ...(deps.timeZone !== undefined ? { timeZone: deps.timeZone } : {}),
    })
    this.reflectionApplier = new ReflectionResultApplier({
      core: deps.core,
      storage: this.storage,
      clock: deps.core.clock,
      getSettings,
      chat: deps.chat,
      ...(deps.autoAttachReflection === false ? { autoAttach: false } : {}),
    })
  }

  query(queries: readonly RiaQueryRequest[]): QueryBatchResult {
    return this.queryService.query(queries.map(query => ({
      view: query.view,
      ...(query.filter !== undefined ? { filter: query.filter as QueryFilter } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.includeReply !== undefined ? { includeReply: query.includeReply } : {}),
      ...(query.includeLog !== undefined ? { includeLog: query.includeLog } : {}),
      ...(query.compact !== undefined
        ? { compact: query.compact }
        : query.view === 'tickets' || query.view === 'plans' ? { compact: true } : {}),
    })))
  }

  /** Read-only aggregate for the Web dashboard. */
  dashboard(): DashboardSummary {
    return this.queryService.dashboardSummary()
  }

  /** Read-only ticket detail for the Web dashboard modal. */
  dashboardTicket(ticketId: string): DashboardTicketDetail | null {
    return this.queryService.dashboardTicket(ticketId)
  }

  /** Lazy, sanitized ticket event log for the Web dashboard modal. */
  dashboardTicketLog(ticketId: string): DashboardTicketLog | null {
    return this.queryService.dashboardTicketLog(ticketId)
  }

  async submit(intent: ChatToolIntent, snapshot: RecentUserSnapshot): Promise<SupervisorOutcome> {
    if (intent.tool === 'ria_chat_query') {
      return { ok: true, tool: 'ria_chat_query', result: this.query(intent.queries) }
    }
    const reserved = new Set<string>()
    if (intent.tool === 'ria_chat_tickets') {
      for (const action of intent.actions ?? []) {
        if (action.action !== 'steer' || action.kind !== 'context_assist') continue
        if (reserved.has(action.ticketId)) continue
        if (!this.core.tryReserveContextAssist(action.ticketId)) {
          this.releaseContextAssistReservations(reserved, new Set())
          return reject({
            code: 'invalid_intent',
            reason: `工单 ${action.ticketId} 在本 Chat 回合已占用 context_assist 名额，不能重复补充`,
          })
        }
        reserved.add(action.ticketId)
      }
    }
    let outcome: GateOutcome<ResolvedToolPlan>
    const committedAssists = this.core.contextAssistUsedTickets()
    if (!isPendingConfirmationFresh(this.pendingConfirmation, snapshot.activeTurn)) {
      this.pendingConfirmation = null
    }
    if (this.pendingWorkspaceDrafts !== null && this.pendingWorkspaceDrafts.length > 0) {
      const freshDrafts = this.pendingWorkspaceDrafts.filter(draft =>
        isPendingConfirmationFresh({ sourceTurn: draft.sourceTurn, tool: draft.tool, reason: '' }, snapshot.activeTurn),
      )
      this.pendingWorkspaceDrafts = freshDrafts.length > 0 ? freshDrafts : null
    }
    const cachedPending = this.pendingConfirmation
    const effectivePending = snapshot.pendingConfirmation !== undefined
      ? snapshot.pendingConfirmation
      : (cachedPending !== null && (snapshot.activeTurn <= 0 || cachedPending.sourceTurn < snapshot.activeTurn)
          ? cachedPending
          : null)
    const effectiveDrafts = snapshot.pendingWorkspaceDrafts !== undefined
      ? snapshot.pendingWorkspaceDrafts
      : (this.pendingWorkspaceDrafts ?? cachedPending?.workspaceDrafts)
    const gateSnapshot: RecentUserSnapshot = {
      ...snapshot,
      ...(effectivePending !== null ? { pendingConfirmation: effectivePending } : {}),
      ...(effectiveDrafts !== undefined && effectiveDrafts.length > 0 ? { pendingWorkspaceDrafts: effectiveDrafts } : {}),
      ...(reserved.size === 0 && committedAssists.length === 0
        ? {}
        : {
            usedContextAssistTicketIds: new Set([
              ...idList(snapshot.usedContextAssistTicketIds),
              ...committedAssists,
            ].filter(ticketId => !reserved.has(ticketId))),
          }),
    }
    try {
      outcome = await gateIntent({
        intent,
        snapshot: gateSnapshot,
        settings: this.core.currentSettings(),
        storage: this.core.storage,
        env: this.buildResolveEnvironment(),
        clock: this.core.clock,
        ...(this.deps.phaseA !== undefined ? { phaseA: this.deps.phaseA } : {}),
        selectP6: this.deps.selectP6 ?? (input => this.core.judge.selectExecutorP6(input)),
        semanticGate: this.deps.semanticGate ?? FAIL_CLOSED_SEMANTIC_GATE,
      })
    } catch (error) {
      this.releaseContextAssistReservations(reserved, new Set())
      return reject({
        code: 'need_user_confirm',
        reason: `Gate 执行异常，未产生任何写入：${error instanceof Error ? error.message : String(error)}`,
      })
    }
    if (!outcome.ok) {
      this.releaseContextAssistReservations(reserved, new Set())
      if (outcome.code === 'need_user_confirm') {
        const drafts = outcome.pendingWorkspaceDrafts !== undefined && outcome.pendingWorkspaceDrafts.length > 0
          ? outcome.pendingWorkspaceDrafts.map(item => ({ ...item }))
          : undefined
        this.pendingConfirmation = {
          sourceTurn: snapshot.activeTurn,
          tool: intent.tool,
          reason: outcome.reason,
          ...(outcome.question !== undefined ? { question: outcome.question } : {}),
          ...(outcome.options !== undefined ? { options: [...outcome.options] } : {}),
          ...(outcome.candidates !== undefined ? { candidates: [...outcome.candidates] } : {}),
          ...(drafts !== undefined ? { workspaceDrafts: drafts } : {}),
        }
        if (drafts !== undefined) this.pendingWorkspaceDrafts = drafts
      }
      return outcome
    }
    const plan = outcome.resolvedPlan
    let applied: SupervisorOutcome
    let consumed = new Set<string>()
    try {
      switch (intent.tool) {
        case 'ria_chat_scope':
          applied = this.wrapCoordinator('ria_chat_scope', await this.scopeCoordinator.apply(plan as ResolvedScopePlan), plan)
          break
        case 'ria_chat_plan':
          applied = this.wrapCoordinator('ria_chat_plan', await this.planCoordinator.apply(plan as ResolvedPlanBatch), plan)
          break
        case 'ria_chat_tickets': {
          const result = await this.applyTickets(plan as ResolvedBatchPlan, reserved, snapshot)
          applied = result.outcome
          consumed = result.consumed
          break
        }
        case 'ria_chat_stop':
          applied = await this.applyStop(plan as ResolvedStopPlan)
          break
        case 'ria_chat_forward':
          applied = await this.applyForward(plan as ResolvedForwardPlan)
          break
        case 'ria_chat_respond':
          applied = await this.applyRespond(plan as ResolvedRespondPlan)
          break
        case 'ria_chat_memory':
          applied = this.wrapCoordinator('ria_chat_memory', this.cognitionCoordinator.apply(plan as ResolvedCognitionPlan), plan)
          break
        case 'ria_chat_session':
          applied = this.wrapCoordinator('ria_chat_session', await this.sessionOpsCoordinator.apply(plan as ResolvedSessionBatch), plan)
          break
        default:
          applied = reject({ code: 'invalid_intent', reason: '未知写工具' })
      }
    } catch (error) {
      applied = reject({
        code: 'need_user_confirm',
        reason: `写入执行异常：${error instanceof Error ? error.message : String(error)}`,
      })
    }
    this.releaseContextAssistReservations(reserved, consumed)
    if (applied.ok && snapshot.isHumanTurn) {
      this.pendingConfirmation = null
      if (intent.tool === 'ria_chat_tickets' || intent.tool === 'ria_chat_scope') {
        this.pendingWorkspaceDrafts = null
      }
    } else if (!applied.ok && applied.code === 'need_user_confirm') {
      const drafts = applied.pendingWorkspaceDrafts !== undefined && applied.pendingWorkspaceDrafts.length > 0
        ? applied.pendingWorkspaceDrafts.map(item => ({ ...item }))
        : undefined
      this.pendingConfirmation = {
        sourceTurn: snapshot.activeTurn,
        tool: intent.tool,
        reason: applied.reason,
        ...(applied.question !== undefined ? { question: applied.question } : {}),
        ...(applied.options !== undefined ? { options: [...applied.options] } : {}),
        ...(applied.candidates !== undefined ? { candidates: [...applied.candidates] } : {}),
        ...(drafts !== undefined ? { workspaceDrafts: drafts } : {}),
      }
      if (drafts !== undefined) this.pendingWorkspaceDrafts = drafts
    }
    return applied
  }

  async runReflection(options: StartAuditOptions = {}): Promise<AuditStartResult> {
    return this.auditController.startAudit(options)
  }

  async syncReflectionSchedule(): Promise<ReflectionScheduleSyncResult> {
    return this.reflectionScheduler.sync()
  }

  async reconcileOnBoot(): Promise<SupervisorBootReconcileResult> {
    const coreResult = await this.core.reconcileOnBoot()
    const reflectionSchedule = await this.syncReflectionSchedule().catch(error => ({
      action: 'unsupported' as const,
      reason: error instanceof Error ? error.message : String(error),
    }))
    return { ...coreResult, reflectionSchedule }
  }

  dispose(): void {
    this.reflectionApplier.dispose()
    this.pendingConfirmation = null
    this.pendingWorkspaceDrafts = null
  }

  private wrapCoordinator(
    tool: ChatToolName,
    result: { ok: true } | GateRejectDetails,
    plan: ResolvedToolPlan,
  ): SupervisorOutcome {
    if (!result.ok) return result
    return { ok: true, tool, result, resolvedPlan: plan }
  }

  private releaseContextAssistReservations(reserved: ReadonlySet<string>, consumed: ReadonlySet<string>): void {
    for (const ticketId of reserved) {
      if (!consumed.has(ticketId)) this.core.releaseContextAssist(ticketId)
    }
  }

  private buildResolveEnvironment(): ResolveEnvironment {
    return createRegistryResolveEnvironment(this.core.registry, {
      ...(this.deps.hostSchedule !== undefined ? { hostSchedule: this.deps.hostSchedule } : {}),
      currentBootId: this.core.bootId,
      riaRoot: this.core.storage.riaRoot,
      ...(this.deps.resolveHostWorkspace !== undefined ? { resolveHostWorkspace: this.deps.resolveHostWorkspace } : {}),
      isDriverOnline: driverId => this.core.registry.hasDriver(driverId),
      listPendingInteractions: () => this.core.liveDecision.activeInteractionSummaries(),
      listModels: async (driverId?: string) => {
        const ids = driverId !== undefined ? [driverId] : this.core.registry.listDrivers()
        const entries = await Promise.all(ids.map(async id => this.core.registry.listModels(id)))
        return entries.flat()
      },
      allocateId: prefix => this.core.ids.next(prefix),
      chatSessionId: this.core.stateConfig.read().chatSessionId,
    })
  }

  private nextTicketId(): string {
    let ticketId = this.core.ids.next('T')
    for (let attempt = 0; attempt < 100 && this.storage.getTicket(ticketId) !== null; attempt += 1) {
      ticketId = this.core.ids.next('T')
    }
    return ticketId
  }

  private async applyTickets(
    plan: ResolvedBatchPlan,
    reserved: ReadonlySet<string>,
    snapshot: RecentUserSnapshot,
  ): Promise<TicketApplyOutcome> {
    const now = this.core.clock.now()
    const creates: NewTicketInput[] = []
    const generatedTicketIds: string[] = []
    const newWorkspaces = new Map<string, Workspace>()
    const observeExecutors = new Map<string, Executor>()
    for (const workspace of plan.newWorkspaces) newWorkspaces.set(workspace.workspaceId, workspace)
    for (const executor of plan.observeExecutors) observeExecutors.set(executor.executorId, executor)
    for (const create of plan.creates) {
      if (create.executorDecision.kind === 'ask') {
        return {
          outcome: reject({
            code: 'need_user_confirm',
            reason: create.executorDecision.reason || '工单选人仍需用户确认',
            ...(create.executorDecision.candidates !== undefined ? { candidates: [...create.executorDecision.candidates] } : {}),
          }),
          consumed: new Set(),
        }
      }
      if (create.workspace.kind === 'create' || create.workspace.kind === 'temp') {
        const draft = create.workspace.draft
        if (!newWorkspaces.has(draft.workspaceId)) newWorkspaces.set(draft.workspaceId, draft)
      }
      if (create.observeExecutor !== null) observeExecutors.set(create.observeExecutor.executorId, create.observeExecutor)
      const ticketId = this.nextTicketId()
      generatedTicketIds.push(ticketId)
      const decision = create.executorDecision
      const dispatchSpec = decision.kind === 'create'
        ? (create.dispatchSpec ?? decision.spec ?? null)
        : create.dispatchSpec
      const preferredExecutorId = decision.kind === 'dispatch' ? decision.executorId : create.preferredExecutorId
      creates.push({
        ticketId,
        topicTitle: create.topicTitle,
        goal: create.goal,
        acceptance: create.acceptance,
        attachments: create.attachments,
        driverId: create.driverId,
        workspaceCwd: create.workspaceCwd,
        accessMode: create.accessMode,
        follows: create.follows,
        planId: create.planId,
        preferredExecutorId,
        dispatchSpec,
        at: now,
      })
    }
    const ticketActions: TicketBatchAction[] = []
    const steerActions: Array<Extract<ResolvedTicketAction, { type: 'steer' }>> = []
    for (const action of plan.actions) {
      switch (action.type) {
        case 'update':
          ticketActions.push({
            type: 'update',
            ticketId: action.ticketId,
            patch: action.patch,
            restore: action.restore,
            ...(action.retryNote != null ? { retryNote: action.retryNote } : {}),
            expectedVersion: action.expectedVersion,
            at: now,
            actor: 'ria_chat',
          })
          break
        case 'reopen':
          ticketActions.push({
            type: 'reopen',
            ticketId: action.ticketId,
            preferredExecutorId: action.preferredExecutorId,
            ...(action.retryNote != null ? { retryNote: action.retryNote } : {}),
            expectedVersion: action.expectedVersion,
            at: now,
            actor: 'ria_chat',
          })
          break
        case 'mark_reviewed':
          ticketActions.push({
            type: 'mark_reviewed',
            ticketId: action.ticketId,
            reviewedBy: action.reviewedBy,
            expectedVersion: action.expectedVersion,
            at: now,
            actor: 'ria_chat',
          })
          break
        case 'cancel':
          ticketActions.push({
            type: 'cancel',
            ticketId: action.ticketId,
            ...(action.reason !== null ? { reason: action.reason } : {}),
            expectedVersion: action.expectedVersion,
            at: now,
            actor: 'ria_chat',
          })
          break
        case 'steer':
          steerActions.push(action)
          break
      }
    }
    const input: CommitTicketBatchInput = {
      ...(creates.length > 0 ? { tickets: creates } : {}),
      ...(ticketActions.length > 0 ? { ticketActions } : {}),
      ...(newWorkspaces.size > 0 ? { newWorkspaces: [...newWorkspaces.values()] } : {}),
      ...(observeExecutors.size > 0 ? { observeExecutors: [...observeExecutors.values()] } : {}),
    }
    const hasBatchWork = creates.length > 0 || ticketActions.length > 0 || newWorkspaces.size > 0 || observeExecutors.size > 0
    let committed: CommitTicketBatchResult = { tickets: [], topics: [] }
    try {
      if (hasBatchWork) {
        committed = await this.core.submitTicketBatch(input, {
          dispatchMode: 'background',
          beforeCommit: () => {
            const pre = verifyResolvedPreconditions(this.core.storage, plan)
            if (pre) throw new CoordinatorReject(pre)
          },
        })
      } else {
        const pre = verifyResolvedPreconditions(this.core.storage, plan)
        if (pre) return { outcome: pre, consumed: new Set() }
      }
    } catch (error) {
      if (error instanceof CoordinatorReject) return { outcome: error.details, consumed: new Set() }
      return {
        outcome: reject({
          code: 'need_user_confirm',
          reason: `工单批次落地失败，整批未提交：${error instanceof Error ? error.message : String(error)}`,
        }),
        consumed: new Set(),
      }
    }
    const consumed = new Set<string>()
    const steered: Array<{ ticketId: string; kind: string; messageId: string | null }> = []
    const failedSteers: Array<{ ticketId: string; kind: 'user' | 'context_assist'; code: string; reason?: string }> = []
    for (const action of steerActions) {
      const options: SteerTicketOptions = {
        ticketId: action.ticketId,
        message: action.message,
        kind: action.kind,
        interruptAndContinue: action.interruptAndContinue,
        activeTurnWakeTicketIds: new Set(idList(snapshot.activeTurnWakeTicketIds)),
        ...(action.kind === 'context_assist' ? { reservationHeld: true } : {}),
      }
      let result: SteerTicketResult
      try {
        result = await this.core.steerTicket(options)
      } catch (error) {
        if (action.kind === 'context_assist') this.core.releaseContextAssist(action.ticketId)
        const reason = `工单 ${action.ticketId} steer 执行失败：${error instanceof Error ? error.message : String(error)}`
        if (!hasBatchWork && steered.length === 0) {
          return { outcome: reject({ code: 'need_user_confirm', reason }), consumed }
        }
        failedSteers.push({ ticketId: action.ticketId, kind: action.kind, code: 'exception', reason })
        continue
      }
      if (!result.ok) {
        if (action.kind === 'context_assist') this.core.releaseContextAssist(action.ticketId)
        if (!hasBatchWork && steered.length === 0) return { outcome: this.steerRejection(action.ticketId, result), consumed }
        failedSteers.push({
          ticketId: action.ticketId,
          kind: action.kind,
          code: result.code ?? 'unknown',
          ...(result.reason !== undefined ? { reason: result.reason } : {}),
        })
        continue
      }
      steered.push({ ticketId: action.ticketId, kind: action.kind, messageId: result.messageId ?? null })
      if (action.kind === 'context_assist') consumed.add(action.ticketId)
    }
    const ticketIds = [...new Set([...generatedTicketIds, ...committed.tickets.map(ticket => ticket.ticketId)])]
    return {
      outcome: {
        ok: true,
        tool: 'ria_chat_tickets',
        result: {
          ticketIds,
          tickets: committed.tickets,
          topics: committed.topics,
          steers: steered,
          reserved: [...reserved],
          ...(committed.tickets.some(ticket => ticket.status === 'open') ? { dispatchScheduled: true } : {}),
          ...(failedSteers.length > 0 ? { failedSteers, partialFailure: true } : {}),
        },
        resolvedPlan: plan,
      },
      consumed,
    }
  }

  private steerRejection(ticketId: string, result: SteerTicketResult): GateRejectDetails {
    const code: GateRejectCode = result.code === 'need_user_confirm'
      ? 'need_user_confirm'
      : result.code === 'ticket_busy'
        ? 'executor_busy'
        : 'invalid_intent'
    return reject({
      code,
      reason: result.reason ?? `工单 ${ticketId} steer 未成功：${result.code ?? 'unknown'}`,
    })
  }

  private async applyStop(plan: ResolvedStopPlan): Promise<SupervisorOutcome> {
    const pre = verifyResolvedPreconditions(this.core.storage, plan)
    if (pre) return pre
    const hasTargets = plan.targetTicketIds.length > 0
    const targetExecutorIds = [...new Set([
      ...plan.targetTickets.map(ticket => ticket.executorId).filter((id): id is string => id !== null),
      ...plan.abortSessionIds,
    ])]
    const effectiveScope = hasTargets ? plan.scope : 'ticket'
    const options: StopTicketsOptions = {
      mode: plan.mode,
      scope: effectiveScope,
      includeQueued: plan.includeQueued,
      reason: plan.reason,
      actor: 'ria_chat',
      ...(hasTargets ? { ticketIds: [...plan.targetTicketIds] } : {}),
      ...(effectiveScope === 'executor' && targetExecutorIds.length > 0 ? { executorIds: targetExecutorIds } : {}),
      ...(effectiveScope === 'workspace' && plan.targetWorkspace !== null
        ? { workspaceLocators: [{ driverId: plan.targetWorkspace.driverId, cwd: plan.targetWorkspace.cwd }] }
        : {}),
      ...(plan.abortSessionIds.length > 0 ? { abortSessions: [...plan.abortSessionIds] } : {}),
    }
    let result: Awaited<ReturnType<CoreRuntime['stopTickets']>>
    try {
      result = await this.core.stopTickets(options)
    } catch (error) {
      return reject({
        code: 'need_user_confirm',
        reason: `停止操作失败：${error instanceof Error ? error.message : String(error)}`,
      })
    }
    const pausedPlanIds = [...result.pausedPlanIds]
    const paused = new Set(pausedPlanIds)
    const planIdsToPause = new Set([...plan.pausePlanIds, ...plan.schedulePauses.map(item => item.planId)])
    for (const planId of planIdsToPause) {
      if (paused.has(planId)) continue
      try {
        await this.core.locks.withPlanLock(planId, () => {
          const current = this.storage.getPlan(planId)
          if (!current || current.status !== 'active') return
          this.storage.setPlanStatus(planId, 'paused', plan.reason || 'user_paused', this.core.clock.now())
          paused.add(planId)
          pausedPlanIds.push(planId)
        })
        if (paused.has(planId)) {
          try { await this.core.planTrigger.syncPausedPlanSchedule(planId) } catch { /* best effort */ }
        }
      } catch { /* stop already committed; keep going */ }
    }
    return {
      ok: true,
      tool: 'ria_chat_stop',
      result: {
        ...result,
        pausedPlanIds,
        otherRunningWorkspaces: plan.otherRunningWorkspaces,
        armedPlanIds: plan.armedPlanIds,
        schedulePauses: plan.schedulePauses,
      },
      resolvedPlan: plan,
    }
  }

  private async applyForward(plan: ResolvedForwardPlan): Promise<SupervisorOutcome> {
    const pre = verifyResolvedPreconditions(this.core.storage, plan)
    if (pre) return pre
    if (this.core.registry.getDriver(plan.driverId) === undefined) {
      return reject({ code: 'need_user_confirm', reason: `目标驱动 ${plan.driverId} 未注册` })
    }
    if (plan.enrollObserve && plan.observeExecutor !== null) {
      try {
        this.storage.transaction(() => {
          const preInside = verifyResolvedPreconditions(this.core.storage, plan)
          if (preInside) throw new CoordinatorReject(preInside)
          this.storage.upsertExecutor(plan.observeExecutor as Executor)
        })
      } catch (error) {
        if (error instanceof CoordinatorReject) return error.details
        return reject({
          code: 'need_user_confirm',
          reason: `登记关注会话失败：${error instanceof Error ? error.message : String(error)}`,
        })
      }
      try { await this.core.engine.syncManagedForDriver(plan.driverId) } catch { /* optional driver capability */ }
    }
    try {
      this.writeAudit({
        event: 'forward',
        executorId: plan.executorId,
        driverId: plan.driverId,
        cwd: plan.cwd,
        content: plan.content,
        attachmentCount: plan.attachments.length,
        enrolledObserve: plan.enrollObserve,
      })
    } catch (error) {
      return reject({
        code: 'need_user_confirm',
        reason: `转发审计日志写入失败，拒绝执行：${error instanceof Error ? error.message : String(error)}`,
      })
    }
    try {
      const forwarded = await this.core.registry.forward(plan.executorId, plan.content, {
        requestId: this.core.ids.next('F'),
        ...(plan.attachments.length > 0 ? { attachments: plan.attachments } : {}),
      })
      return {
        ok: true,
        tool: 'ria_chat_forward',
        result: {
          messageId: forwarded.messageId,
          executorId: plan.executorId,
          enrolledObserve: plan.enrollObserve,
        },
        resolvedPlan: plan,
      }
    } catch (error) {
      return reject({
        code: 'need_user_confirm',
        reason: `转发失败：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  private async applyRespond(plan: ResolvedRespondPlan): Promise<SupervisorOutcome> {
    const pre = verifyResolvedPreconditions(this.core.storage, plan)
    if (pre) return pre
    const results: Array<Record<string, unknown>> = []
    for (const target of plan.responses) {
      if (target.kind === 'continued_question') {
        if (target.callId === null) {
          return reject({ code: 'need_user_confirm', reason: '续答目标缺少 callId' })
        }
        const answered = await this.core.answerContinuedQuestion(target.callId, target.answers)
        if (!answered.ok) {
          return reject({
            code: 'need_user_confirm',
            reason: answered.reason ?? `续答失败：${answered.code ?? 'unknown'}`,
            ...(answered.runningTicketId !== undefined ? { runningTicketId: answered.runningTicketId } : {}),
          })
        }
        results.push({
          kind: target.kind,
          callId: target.callId,
          ticketId: answered.ticket?.ticketId ?? null,
        })
        continue
      }
      if (target.requestId === null) {
        return reject({ code: 'need_user_confirm', reason: '交互目标缺少 requestId' })
      }
      let resolution: InteractionResolution
      if (target.kind === 'approval') {
        if (target.decision === 'allow_once') {
          resolution = { kind: 'allow_once' }
        } else if (target.decision === 'reject') {
          resolution = { kind: 'reject', ...(target.note !== null ? { note: target.note } : {}) }
        } else {
          return reject({ code: 'need_user_confirm', reason: `审批目标 ${target.requestId} 缺少明确决定` })
        }
      } else {
        resolution = { kind: 'answer', answers: target.answers }
      }
      const responded = await this.core.respondInteraction(target.requestId, resolution)
      if (!responded.ok) {
        if (responded.code === 'already_decided') {
          const outcome = responded.outcome !== null && typeof responded.outcome === 'object' && 'kind' in responded.outcome
            ? responded.outcome as InteractionResolution
            : undefined
          return reject({
            code: 'already_decided',
            reason: responded.reason ?? '该交互已被其他端抢先处理',
            ...(typeof responded.winner === 'string' ? { winner: responded.winner } : {}),
            ...(outcome !== undefined ? { outcome } : {}),
          })
        }
        return reject({
          code: 'need_user_confirm',
          reason: responded.reason ?? `响应失败：${responded.code ?? 'unknown'}`,
        })
      }
      results.push({
        kind: target.kind,
        requestId: target.requestId,
        winner: responded.winner ?? null,
      })
    }
    return {
      ok: true,
      tool: 'ria_chat_respond',
      result: { responses: results },
      resolvedPlan: plan,
    }
  }
}
