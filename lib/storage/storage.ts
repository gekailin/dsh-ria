import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { RiaInvariantError, assertInvariant, canReopen, firstLinePreview, hasAppliedFollower, validatePlanItem } from './rules.ts'
import type {
  Cognition,
  CognitionEvent,
  CognitionEventDraft,
  CommitCognitionBatchInput,
  CommitCognitionBatchResult,
  CommitTicketBatchInput,
  CommitTicketBatchResult,
  ContinuedQuestion,
  Executor,
  ExecutorTagUpdate,
  ModelRef,
  NewTicketInput,
  PendingDispatch,
  PlanItem,
  ReflectionRun,
  Ticket,
  TicketBatchAction,
  TicketDispatchedPayload,
  TicketEvent,
  TicketEventDraft,
  TicketUpdatePatch,
  Topic,
  Workspace,
} from './types.ts'
import { SqliteDatabase } from './sqlite/db.ts'
import { TicketRepo } from './sqlite/ticket-repo.ts'
import { TopicRepo } from './sqlite/topic-repo.ts'
import { PlanRepo } from './sqlite/plan-repo.ts'
import { WorkspaceRepo } from './sqlite/workspace-repo.ts'
import { ExecutorRepo } from './sqlite/executor-repo.ts'
import type { ExecutorMetaPatch } from './sqlite/executor-repo.ts'
import { CognitionRepo } from './sqlite/cognition-repo.ts'
import { ControlRepo } from './sqlite/control-repo.ts'
import { replayCognition, replayTicket } from './reducers.ts'

export interface CursorAdvance {
  executorId: string
  seq: number
  at: number
}

export interface CompleteDispatchInput {
  ticketId: string
  expectedVersion?: number
  payload: TicketDispatchedPayload
  actor: string
  at: number
  advanceCursor?: CursorAdvance | null
}

export interface ReadonlyRiaStorage {
  getTicket(ticketId: string): Ticket | null
  listTickets(): Ticket[]
  listRunningTickets(): Ticket[]
  listOpenTickets(): Ticket[]
  listInspectorUncleanTickets(): Ticket[]
  listTicketsByPlan(planId: string): Ticket[]
  findLastTopicIdForPlan(planId: string): string | null
  hasActiveTicketsForExecutor(executorId: string): boolean
  listTicketsByStatuses(statuses: readonly Ticket['status'][]): Ticket[]
  listRunningTicketsByLocator(driverId: string, workspaceCwd: string, excludeTicketId?: string): Ticket[]
  getTopic(topicId: string): Topic | null
  listTopics(): Topic[]
  getPlan(planId: string): PlanItem | null
  listPlans(): PlanItem[]
  listActivePlans(): PlanItem[]
  getWorkspace(workspaceId: string): Workspace | null
  listWorkspaces(): Workspace[]
  getWorkspaceByLocator(driverId: string, cwd: string): Workspace | null
  getExecutor(executorId: string): Executor | null
  listExecutors(): Executor[]
  listExecutorsByDriver(driverId: string): Executor[]
  getCognition(cognitionId: string): Cognition | null
  listCognitions(): Cognition[]
  getPendingDispatch(ticketId: string): PendingDispatch | null
  listPendingDispatches(): PendingDispatch[]
  listPendingDispatchesByExecutor(executorId: string): PendingDispatch[]
  getContinuedQuestion(callId: string): ContinuedQuestion | null
  listContinuedQuestions(): ContinuedQuestion[]
  listContinuedQuestionsByExecutor(executorId: string): ContinuedQuestion[]
  listReflectionRuns(): ReflectionRun[]
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return '{' + keys.map(key => JSON.stringify(key) + ':' + stableStringify(record[key])).join(',') + '}'
}

function jsonEqual(left: unknown, right: unknown): boolean {
  return stableStringify(left) === stableStringify(right)
}

function previewTopicTitle(goal: string): string {
  const preview = firstLinePreview(goal)
  return preview.length > 0 ? preview : '未命名工单'
}

function groupByKey<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    const list = grouped.get(key) ?? []
    list.push(item)
    grouped.set(key, list)
  }
  return grouped
}

export class RiaStorage implements ReadonlyRiaStorage {
  readonly riaRoot: string
  readonly db: SqliteDatabase
  private readonly tickets: TicketRepo
  private readonly topics: TopicRepo
  private readonly plans: PlanRepo
  private readonly workspaces: WorkspaceRepo
  private readonly executors: ExecutorRepo
  private readonly cognitions: CognitionRepo
  private readonly control: ControlRepo

  constructor(riaRoot: string) {
    this.riaRoot = riaRoot
    mkdirSync(riaRoot, { recursive: true })
    this.db = new SqliteDatabase(join(riaRoot, 'state.sqlite'))
    this.tickets = new TicketRepo(this.db)
    this.topics = new TopicRepo(this.db)
    this.plans = new PlanRepo(this.db)
    this.workspaces = new WorkspaceRepo(this.db)
    this.executors = new ExecutorRepo(this.db)
    this.cognitions = new CognitionRepo(this.db)
    this.control = new ControlRepo(this.db)
  }

  close(): void {
    this.db.close()
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)
  }

  // ---------- reads ----------

  getTicket(ticketId: string): Ticket | null {
    return this.tickets.get(ticketId)
  }

  listTickets(): Ticket[] {
    return this.tickets.list()
  }

  listOpenTickets(): Ticket[] {
    return this.tickets.listOpen()
  }

  listRunningTickets(): Ticket[] {
    return this.tickets.listRunning()
  }

  listInspectorUncleanTickets(): Ticket[] {
    return this.tickets.listInspectorUnclean()
  }

  listTicketsByPlan(planId: string): Ticket[] {
    return this.tickets.listByPlan(planId)
  }

  findLastTopicIdForPlan(planId: string): string | null {
    return this.tickets.findLastTopicIdForPlan(planId)
  }

  listOpenTicketsForExecutor(executorId: string): Ticket[] {
    return this.tickets.listOpenByExecutor(executorId)
  }

  listRunningTicketsForExecutor(executorId: string): Ticket[] {
    return this.tickets.listRunningByExecutor(executorId)
  }

  listOpenTicketsWithoutExecutor(): Ticket[] {
    return this.tickets.listOpenWithoutExecutor()
  }

  listOpenTicketsWithoutExecutorByDriver(driverId: string): Ticket[] {
    return this.tickets.listOpenWithoutExecutorByDriver(driverId)
  }

  hasActiveTicketsForExecutor(executorId: string): boolean {
    return this.tickets.hasActiveForExecutor(executorId)
  }

  listTicketsByStatuses(statuses: readonly Ticket['status'][]): Ticket[] {
    return this.tickets.listByStatuses(statuses)
  }

  listRunningTicketsByLocator(driverId: string, workspaceCwd: string, excludeTicketId?: string): Ticket[] {
    return this.tickets.listRunningByLocator(driverId, workspaceCwd, excludeTicketId)
  }

  maxTicketUpdatedAt(): number {
    return this.tickets.maxUpdatedAt()
  }

  getTopic(topicId: string): Topic | null {
    return this.topics.get(topicId)
  }

  listTopics(): Topic[] {
    return this.topics.list()
  }

  getPlan(planId: string): PlanItem | null {
    return this.plans.get(planId)
  }

  listPlans(): PlanItem[] {
    return this.plans.list()
  }

  listActivePlans(): PlanItem[] {
    return this.plans.listActive()
  }

  getWorkspace(workspaceId: string): Workspace | null {
    return this.workspaces.get(workspaceId)
  }

  listWorkspaces(): Workspace[] {
    return this.workspaces.list()
  }

  getWorkspaceByLocator(driverId: string, cwd: string): Workspace | null {
    return this.workspaces.getByLocator(driverId, cwd)
  }

  getExecutor(executorId: string): Executor | null {
    return this.executors.get(executorId)
  }

  listExecutors(): Executor[] {
    return this.executors.list()
  }

  listExecutorsByDriver(driverId: string): Executor[] {
    return this.executors.listByDriver(driverId)
  }

  getCognition(cognitionId: string): Cognition | null {
    return this.cognitions.get(cognitionId)
  }

  listCognitions(): Cognition[] {
    return this.cognitions.list()
  }

  getPendingDispatch(ticketId: string): PendingDispatch | null {
    return this.control.getPendingDispatch(ticketId)
  }

  listPendingDispatches(): PendingDispatch[] {
    return this.control.listPendingDispatches()
  }

  listPendingDispatchesByExecutor(executorId: string): PendingDispatch[] {
    return this.control.listPendingDispatchesByExecutor(executorId)
  }

  getContinuedQuestion(callId: string): ContinuedQuestion | null {
    return this.control.getContinuedQuestion(callId)
  }

  listContinuedQuestions(): ContinuedQuestion[] {
    return this.control.listContinuedQuestions()
  }

  listContinuedQuestionsByExecutor(executorId: string): ContinuedQuestion[] {
    return this.control.listContinuedByExecutor(executorId)
  }

  listReflectionRuns(): ReflectionRun[] {
    return this.control.listReflectionRuns()
  }

  // ---------- topic / plan / workspace / executor writes ----------

  updateTopicTitle(topicId: string, title: string, at: number): Topic {
    return this.topics.updateTitle(topicId, title, at)
  }

  private validatePlanWithRefs(plan: PlanItem): void {
    const existing = plan.trigger?.kind === 'on_tickets'
      ? this.tickets.existingTicketIds(plan.trigger.ticketIds)
      : undefined
    validatePlanItem(plan, existing)
  }

  insertPlan(plan: PlanItem): void {
    this.transaction(() => {
      this.validatePlanWithRefs(plan)
      this.plans.insert(plan)
    })
  }

  updatePlan(plan: PlanItem): void {
    this.transaction(() => {
      this.validatePlanWithRefs(plan)
      this.plans.update(plan)
    })
  }

  deletePlan(planId: string): void {
    this.transaction(() => this.plans.delete(planId))
  }

  setPlanStatus(planId: string, status: PlanItem['status'], statusReason: string | null, at: number): PlanItem {
    return this.transaction(() => {
      const next = this.plans.setStatus(planId, status, statusReason, at)
      this.validatePlanWithRefs(next)
      return next
    })
  }

  setPlanTrigger(planId: string, trigger: PlanItem['trigger'], at: number): PlanItem {
    return this.transaction(() => {
      const next = this.plans.setTrigger(planId, trigger, at)
      this.validatePlanWithRefs(next)
      return next
    })
  }

  markPlanTriggerFired(planId: string, firedAt: number, deliveryMessageId: string | null, at: number): PlanItem {
    return this.transaction(() => {
      const next = this.plans.markTriggerFired(planId, firedAt, deliveryMessageId, at)
      this.validatePlanWithRefs(next)
      return next
    })
  }

  pauseActivePlansForTickets(ticketIds: readonly string[], at: number, reason = 'user_paused'): string[] {
    return this.transaction(() => this.plans.pauseActivePlansForTickets(ticketIds, at, reason))
  }

  pauseExecutingActivePlans(at: number, reason = 'user_paused'): string[] {
    return this.transaction(() => this.plans.pauseExecutingActivePlans(at, reason))
  }

  updateWorkspace(workspace: Workspace): void {
    this.transaction(() => this.workspaces.update(workspace))
  }

  upsertExecutor(executor: Executor): void {
    this.transaction(() => this.executors.upsert(executor))
  }

  updateExecutorObservedSeq(executorId: string, seq: number, at: number): number {
    return this.transaction(() => this.executors.updateObservedSeq(executorId, seq, at))
  }

  setExecutorMode(executorId: string, mode: Executor['mode'], at: number): Executor {
    return this.transaction(() => this.executors.setMode(executorId, mode, at))
  }

  applyExecutorMetaPatch(executorId: string, patch: ExecutorMetaPatch, at: number): Executor {
    return this.transaction(() => this.executors.applyMetaPatch(executorId, patch, at))
  }

  updateExecutorTags(update: ExecutorTagUpdate, at: number): Executor {
    return this.transaction(() => this.executors.updateTags(update, at))
  }

  removeExecutorSessionMetadata(executorId: string, at: number): void {
    this.transaction(() => this.executors.removeSessionMetadata(executorId, at))
  }

  // ---------- ticket event writes ----------

  appendTicketEvent(draft: TicketEventDraft, expectedVersion?: number, advanceCursor?: CursorAdvance | null): Ticket {
    if (!advanceCursor) return this.tickets.appendEvent(draft, expectedVersion)
    return this.transaction(() => {
      const next = this.tickets.appendEvent(draft, expectedVersion)
      this.executors.updateObservedSeq(advanceCursor.executorId, advanceCursor.seq, advanceCursor.at)
      return next
    })
  }

  settleTicket(
    ticketId: string,
    status: 'blocked' | 'done' | 'failed' | 'cancelled',
    payload: Omit<Extract<TicketEventDraft, { type: 'ticket.settled' }>['payload'], 'status'>,
    actor: string,
    at: number,
    expectedVersion?: number,
    advanceCursor?: CursorAdvance | null,
  ): Ticket {
    const draft = {
      ticketId,
      type: 'ticket.settled',
      payload: { status, ...payload },
      actor,
      at,
    } as TicketEventDraft
    return this.appendTicketEvent(draft, expectedVersion, advanceCursor)
  }

  /**
   * Atomically remove the pending dispatch intent, append ticket.dispatched and apply
   * execution-time Follow effects to all upstream tickets.
   */
  completeDispatch(input: CompleteDispatchInput): Ticket {
    return this.transaction(() => {
      const before = this.tickets.require(input.ticketId)
      const applyFollow = before.follows.length > 0 && before.followAppliedAt === null
      const dispatched = this.tickets.appendEvent(
        {
          ticketId: input.ticketId,
          type: 'ticket.dispatched',
          payload: input.payload,
          actor: input.actor,
          at: input.at,
        } as TicketEventDraft,
        input.expectedVersion,
      )
      this.control.deletePendingDispatch(input.ticketId)
      if (input.advanceCursor) {
        this.executors.updateObservedSeq(input.advanceCursor.executorId, input.advanceCursor.seq, input.advanceCursor.at)
      }
      if (applyFollow) {
        for (const upstreamId of before.follows) {
          const upstream = this.tickets.get(upstreamId)
          if (!upstream) throw new RiaInvariantError(`ticket ${input.ticketId}: follow references missing ticket ${upstreamId}`)
          if (upstream.status === 'blocked') {
            this.tickets.appendEvent(
              {
                ticketId: upstreamId,
                type: 'ticket.settled',
                payload: {
                  status: 'cancelled',
                  attemptMode: 'none',
                  resolution: { outcome: 'cancelled', reason: 'superseded_by_follow' },
                  reviewedBy: 'auto_thread',
                },
                actor: 'system:follow',
                at: input.at,
              } as TicketEventDraft,
            )
            this.control.deleteContinuedForTicket(upstreamId)
          } else if (upstream.status === 'done' || upstream.status === 'failed' || upstream.status === 'cancelled') {
            if (upstream.reviewedBy !== 'auto_thread') {
              this.tickets.appendEvent(
                {
                  ticketId: upstreamId,
                  type: 'ticket.reviewed',
                  payload: { reviewedBy: 'auto_thread' },
                  actor: 'system:follow',
                  at: input.at,
                } as TicketEventDraft,
              )
            }
            if (upstream.status !== 'done') this.control.deleteContinuedForTicket(upstreamId)
          }
        }
      }
      return dispatched
    })
  }

  private resolveTopicForNewTicket(input: NewTicketInput, at: number, follows: readonly string[], planId: string | null, createdTopics: Topic[]): string {
    let topicId: string | null = input.topicId ?? null
    if (topicId === null) {
      if (follows.length > 0) {
        const upstream = this.tickets.get(follows[0] ?? '')
        if (upstream) topicId = upstream.topicId
      }
      if (topicId === null && planId !== null) {
        topicId = this.tickets.findLastTopicIdForPlan(planId)
      }
    }
    if (topicId !== null) {
      if (this.topics.get(topicId) === null) {
        const topic: Topic = {
          topicId,
          title: input.topicTitle ?? previewTopicTitle(input.goal),
          createdAt: at,
          updatedAt: at,
        }
        this.topics.insert(topic)
        createdTopics.push(topic)
      }
      return topicId
    }
    const generatedId = `topic-${input.ticketId}`
    const generated: Topic = {
      topicId: generatedId,
      title: input.topicTitle ?? previewTopicTitle(input.goal),
      createdAt: at,
      updatedAt: at,
    }
    this.topics.insert(generated)
    createdTopics.push(generated)
    return generatedId
  }

  commitTicketBatch(input: CommitTicketBatchInput): CommitTicketBatchResult {
    return this.transaction(() => {
      const fallbackAt = Date.now()
      const creatingIds = new Set((input.tickets ?? []).map(ticket => ticket.ticketId))
      for (const [id, expected] of Object.entries(input.expectedVersions ?? {})) {
        const existing = this.tickets.get(id)
        if (!existing) {
          if (!creatingIds.has(id)) throw new RiaInvariantError(`ticket ${id}: expectedVersions references a missing ticket`)
          assertInvariant(expected === 0, `ticket ${id}: a newly created ticket must be expected at version 0`)
          continue
        }
        assertInvariant(existing.version === expected, `ticket ${id}: optimistic version conflict (expected ${expected}, actual ${existing.version})`)
      }

      const createdTopics: Topic[] = []
      for (const topic of input.newTopics ?? []) {
        this.topics.insert(topic)
        createdTopics.push(topic)
      }
      for (const update of input.topicTitleUpdates ?? []) {
        this.topics.updateTitle(update.topicId, update.title, update.at ?? fallbackAt)
      }
      for (const workspace of input.newWorkspaces ?? []) {
        this.workspaces.insert(workspace)
      }
      for (const executor of input.observeExecutors ?? []) {
        this.executors.upsert(executor)
      }

      const touched = new Map<string, Ticket>()
      for (const ticketInput of input.tickets ?? []) {
        const at = ticketInput.at ?? fallbackAt
        const follows = ticketInput.follows ?? []
        for (const upstreamId of follows) {
          assertInvariant(upstreamId !== ticketInput.ticketId, `ticket ${ticketInput.ticketId}: follows must not reference itself`)
          assertInvariant(this.tickets.get(upstreamId) !== null, `ticket ${ticketInput.ticketId}: follow references missing ticket ${upstreamId}`)
        }
        const planId = ticketInput.planId ?? null
        let planNotes: string | null = null
        if (planId !== null) {
          const plan = this.plans.get(planId)
          assertInvariant(plan !== null, `ticket ${ticketInput.ticketId}: plan ${planId} not found`)
          assertInvariant(plan.status === 'active', `ticket ${ticketInput.ticketId}: plan ${planId} must be active`)
          planNotes = plan.notes
        }
        const topicId = this.resolveTopicForNewTicket(ticketInput, at, follows, planId, createdTopics)
        const created = this.tickets.appendEvent(
          {
            ticketId: ticketInput.ticketId,
            type: 'ticket.created',
            payload: {
              topicId,
              goal: ticketInput.goal,
              acceptance: ticketInput.acceptance ?? null,
              attachments: (ticketInput.attachments ?? []).map(item => ({ ...item })),
              origin: ticketInput.origin ?? 'ria',
              driverId: ticketInput.driverId,
              workspaceCwd: ticketInput.workspaceCwd,
              accessMode: ticketInput.accessMode ?? 'read',
              inspector: ticketInput.inspector ?? false,
              dispatchSpec: ticketInput.dispatchSpec ?? null,
              planId,
              planNotes,
              preferredExecutorId: ticketInput.preferredExecutorId ?? null,
              follows,
              status: ticketInput.status ?? 'open',
              executorId: ticketInput.executorId ?? null,
              attempts: ticketInput.attempts ?? [],
              pendingMessageIds: ticketInput.pendingMessageIds ?? [],
              backgroundWorkIds: ticketInput.backgroundWorkIds ?? [],
              retryNote: ticketInput.retryNote ?? null,
            },
            actor: ticketInput.actor ?? 'system',
            at,
          } as TicketEventDraft,
        )
        touched.set(created.ticketId, created)
      }

      for (const action of input.ticketActions ?? []) {
        const expectedFromAction = (action as TicketBatchAction & { expectedVersion?: number }).expectedVersion
        const expected = expectedFromAction ?? input.expectedVersions?.[action.ticketId]
        const at = action.at ?? fallbackAt
        const actor = action.actor ?? 'system'
        if (action.type === 'update') {
          const current = this.tickets.require(action.ticketId)
          const restored = action.restore ?? current.status === 'blocked'
          const patch: TicketUpdatePatch = { ...action.patch }
          if (current.status === 'open' && current.executorId !== null && patch.executorId === undefined) {
            const preferredChanged = patch.preferredExecutorId !== undefined && patch.preferredExecutorId !== current.executorId
            const executor = this.executors.get(current.executorId)
            const accessBecameIncompatible = patch.accessMode !== undefined
              && patch.accessMode === 'write'
              && executor?.sandboxMode === 'read-only'
            if (preferredChanged || accessBecameIncompatible) patch.executorId = null
          }
          const updated = this.tickets.appendEvent(
            {
              ticketId: action.ticketId,
              type: 'ticket.updated',
              payload: {
                patch,
                restore: restored && current.status === 'blocked',
                retryNote: action.retryNote,
              },
              actor,
              at,
            } as TicketEventDraft,
            expected,
          )
          touched.set(updated.ticketId, updated)
        } else if (action.type === 'reopen') {
          const current = this.tickets.require(action.ticketId)
          const all = this.tickets.list()
          assertInvariant(canReopen(current, hasAppliedFollower(current.ticketId, all)), `ticket ${current.ticketId}: reopen is not allowed`)
          const reopened = this.tickets.appendEvent(
            {
              ticketId: action.ticketId,
              type: 'ticket.reopened',
              payload: {
                preferredExecutorId: action.preferredExecutorId,
                retryNote: action.retryNote,
              },
              actor,
              at,
            } as TicketEventDraft,
            expected,
          )
          touched.set(reopened.ticketId, reopened)
        } else if (action.type === 'mark_reviewed') {
          const reviewed = this.tickets.appendEvent(
            {
              ticketId: action.ticketId,
              type: 'ticket.reviewed',
              payload: { reviewedBy: action.reviewedBy ?? 'user' },
              actor,
              at,
            } as TicketEventDraft,
            expected,
          )
          touched.set(reviewed.ticketId, reviewed)
        } else {
          const current = this.tickets.require(action.ticketId)
          const settled = this.tickets.appendEvent(
            {
              ticketId: action.ticketId,
              type: 'ticket.settled',
              payload: {
                status: 'cancelled',
                resolution: { outcome: 'cancelled', reason: action.reason ?? null },
                attemptMode: current.status === 'running' ? 'finalize_current' : 'none',
                reviewedBy: 'user',
              },
              actor,
              at,
            } as TicketEventDraft,
            expected,
          )
          touched.set(settled.ticketId, settled)
        }
      }

      return {
        tickets: [...touched.values()],
        topics: createdTopics,
      }
    })
  }

  commitCognitionBatch(input: CommitCognitionBatchInput): CommitCognitionBatchResult {
    return this.transaction(() => {
      const fallbackAt = Date.now()
      for (const [id, expected] of Object.entries(input.expectedVersions ?? {})) {
        const existing = this.cognitions.get(id)
        if (!existing) throw new RiaInvariantError(`cognition ${id}: expectedVersions references a missing cognition`)
        assertInvariant(existing.version === expected, `cognition ${id}: optimistic version conflict (expected ${expected}, actual ${existing.version})`)
      }

      const mergedEvents = input.cognitionEvents.filter(event => event.type === 'cognition.merged')
      for (const merged of mergedEvents) {
        for (const sourceId of merged.payload.mergedFromIds) {
          const paired = input.cognitionEvents.some(event =>
            event.type === 'cognition.retired'
            && event.cognitionId === sourceId
            && event.payload.replacedBy === merged.cognitionId
          )
          assertInvariant(paired, `cognition ${merged.cognitionId}: merged event requires a paired retired event for ${sourceId}`)
        }
      }

      const touched = new Map<string, Cognition>()
      let latestAt = 0
      for (const event of input.cognitionEvents) {
        const at = event.at ?? fallbackAt
        if (at > latestAt) latestAt = at
        const next = this.cognitions.appendEvent({ ...event, at } as CognitionEventDraft)
        touched.set(next.cognitionId, next)
      }
      const tagAt = latestAt > 0 ? latestAt : fallbackAt
      for (const update of input.executorTagUpdates ?? []) {
        this.executors.updateTags(update, tagAt)
      }
      return { cognitions: [...touched.values()] }
    })
  }

  // ---------- control table writes ----------

  putPendingDispatch(pending: PendingDispatch): void {
    this.transaction(() => this.control.putPendingDispatch(pending))
  }

  deletePendingDispatch(ticketId: string): void {
    this.transaction(() => this.control.deletePendingDispatch(ticketId))
  }

  putContinuedQuestion(row: ContinuedQuestion): void {
    this.transaction(() => this.control.putContinuedQuestion(row))
  }

  deleteContinuedQuestion(callId: string): void {
    this.transaction(() => this.control.deleteContinuedQuestion(callId))
  }

  deleteContinuedForTicket(ticketId: string): void {
    this.transaction(() => this.control.deleteContinuedForTicket(ticketId))
  }

  backfillContinuedTicketId(executorId: string, ticketId: string): number {
    return this.transaction(() => this.control.backfillContinuedTicketId(executorId, ticketId))
  }

  putReflectionRun(run: ReflectionRun): void {
    this.transaction(() => this.control.putReflectionRun(run))
  }

  // ---------- log integrity ----------

  verifyLogProjections(): boolean {
    const tickets = groupByKey(this.tickets.allEvents(), event => event.ticketId)
    const materializedTickets = this.tickets.list()
    if (materializedTickets.length !== tickets.size) return false
    for (const ticket of materializedTickets) {
      const events = tickets.get(ticket.ticketId)
      if (!events) return false
      const replayed = replayTicket(events)
      if (!jsonEqual(ticket, replayed)) return false
    }

    const cognitions = groupByKey(this.cognitions.allEvents(), event => event.cognitionId)
    const materializedCognitions = this.cognitions.list()
    if (materializedCognitions.length !== cognitions.size) return false
    for (const cognition of materializedCognitions) {
      const events = cognitions.get(cognition.cognitionId)
      if (!events) return false
      const replayed = replayCognition(events)
      if (!jsonEqual(cognition, replayed)) return false
    }
    return true
  }

  rebuildProjectionsFromLog(): { tickets: number; cognitions: number } {
    return this.transaction(() => {
      // Foreign keys referencing materialized projections use ON DELETE NO ACTION DEFERRABLE
      // INITIALLY DEFERRED, so SQLite defers verification to COMMIT while PRAGMA foreign_keys = ON.
      this.tickets.deleteAllProjections()
      this.cognitions.deleteAllProjections()

      const ticketGroups = groupByKey(this.tickets.allEvents(), event => event.ticketId)
      for (const events of ticketGroups.values()) {
        const ticket = replayTicket(events)
        if (ticket) this.tickets.putProjection(ticket)
      }

      const cognitionGroups = groupByKey(this.cognitions.allEvents(), event => event.cognitionId)
      for (const events of cognitionGroups.values()) {
        const cognition = replayCognition(events)
        if (cognition) this.cognitions.putProjection(cognition)
      }
      return { tickets: ticketGroups.size, cognitions: cognitionGroups.size }
    })
  }
}
