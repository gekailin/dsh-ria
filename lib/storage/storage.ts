import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { RiaInvariantError, assertInvariant, canReopen, firstLinePreview, hasAppliedFollower, normalizeCwd, validatePlanItem } from './rules.ts'
import { executorBindingIssue } from './executor-binding.ts'
import type { ExecutorBindingSubject } from './executor-binding.ts'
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
import type { CommittedDomainEvent } from './domain-events.ts'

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
  listOpenTicketsForExecutor(executorId: string): Ticket[]
  listRunningTicketsForExecutor(executorId: string): Ticket[]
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
  getReflectionRun(runId: string): ReflectionRun | null
  listTicketEvents(ticketId: string): TicketEvent[]
  allTicketEvents(): TicketEvent[]
  listCognitionEvents(cognitionId: string): CognitionEvent[]
  allCognitionEvents(): CognitionEvent[]
  verifyLogProjections(): boolean
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(item => (item === undefined ? 'null' : stableStringify(item))).join(',') + ']'
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).filter(key => record[key] !== undefined).sort()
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
  private readonly pendingDomainEvents: CommittedDomainEvent[] = []
  private transactionDepth = 0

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
    return this.transactionWithEvents(fn).result
  }

  /**
   * Run a synchronous SQLite transaction and return committed domain events
   * when the outermost transaction commits. Nested calls buffer into the outer
   * transaction and return an empty event list; any thrown error rolls back
   * both SQLite state and buffered events.
   */
  transactionWithEvents<T>(fn: () => T): { result: T; events: CommittedDomainEvent[] } {
    const outer = this.transactionDepth === 0
    const eventStart = this.pendingDomainEvents.length
    this.transactionDepth += 1
    try {
      const result = this.db.transaction(fn)
      this.transactionDepth -= 1
      let events: CommittedDomainEvent[] = []
      if (outer) {
        events = [...this.pendingDomainEvents]
        this.pendingDomainEvents.length = 0
      }
      return { result, events }
    } catch (error) {
      this.transactionDepth -= 1
      this.pendingDomainEvents.length = eventStart
      throw error
    }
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

  getReflectionRun(runId: string): ReflectionRun | null {
    return this.control.getReflectionRun(runId)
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

  insertWorkspace(workspace: Workspace): void {
    this.transaction(() => {
      this.workspaces.insert({
        ...workspace,
        cwd: normalizeCwd(workspace.driverId, workspace.cwd),
      })
    })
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

  private applyFollowEffectsSync(ticketId: string, follows: readonly string[], at: number): Ticket[] {
    const cancelledUpstreams: Ticket[] = []
    for (const upstreamId of follows) {
      const upstream = this.tickets.get(upstreamId)
      if (!upstream) throw new RiaInvariantError(`ticket ${ticketId}: follow references missing ticket ${upstreamId}`)
      if (upstream.status === 'open' || upstream.status === 'running') {
        throw new RiaInvariantError(
          `ticket ${ticketId}: cannot apply follow while upstream ${upstreamId} is still ${upstream.status}`,
        )
      }
      if (upstream.status === 'blocked') {
        const cancelled = this.tickets.appendEvent(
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
            at: Math.max(at, upstream.updatedAt),
          },
        )
        cancelledUpstreams.push(cancelled)
        this.recordDomainEvent({ type: 'follow.cancelled', ticket: cancelled })
        this.control.deleteContinuedForTicket(upstreamId)
      } else if (upstream.status === 'done' || upstream.status === 'failed' || upstream.status === 'cancelled') {
        if (upstream.reviewedBy !== 'auto_thread') {
          this.tickets.appendEvent(
            {
              ticketId: upstreamId,
              type: 'ticket.reviewed',
              payload: { reviewedBy: 'auto_thread' },
              actor: 'system:follow',
              at: Math.max(at, upstream.updatedAt),
            },
          )
        }
        if (upstream.status !== 'done') this.control.deleteContinuedForTicket(upstreamId)
      }
    }
    return cancelledUpstreams
  }



  private recordDomainEvent(event: CommittedDomainEvent): void {
    this.pendingDomainEvents.push(event)
  }

  private settlementReason(ticket: Ticket): string | undefined {
    if (ticket.status === 'blocked') return ticket.blockerMessage ?? undefined
    if (ticket.status === 'failed') return ticket.resolution?.reason ?? ticket.blockerMessage ?? undefined
    if (ticket.status === 'cancelled') return ticket.resolution?.reason ?? undefined
    return undefined
  }

  private assertExecutorBindingForSubject(
    subject: ExecutorBindingSubject,
    executorId: string | null,
    context: string,
  ): void {
    if (executorId === null) return
    const executor = this.executors.get(executorId)
    const issue = executorBindingIssue(subject, executor)
    assertInvariant(issue === null, `${context}: ${issue?.message ?? '执行者绑定不合法'}`)
  }

  private assertEventExecutorBinding(draft: TicketEventDraft): void {
    if (draft.type === 'ticket.dispatched' || draft.type === 'ticket.queued') {
      const ticket = this.tickets.get(draft.ticketId)
      if (ticket) this.assertExecutorBindingForSubject(ticket, draft.payload.executorId, `ticket ${draft.ticketId}`)
      return
    }
    if (draft.type === 'ticket.created' && draft.payload.executorId != null) {
      this.assertExecutorBindingForSubject({
        driverId: draft.payload.driverId,
        workspaceCwd: draft.payload.workspaceCwd,
        accessMode: draft.payload.accessMode ?? 'read',
      }, draft.payload.executorId, `ticket ${draft.ticketId}`)
      return
    }
    if (draft.type === 'ticket.updated' && draft.payload.patch.executorId != null) {
      const ticket = this.tickets.get(draft.ticketId)
      if (ticket) {
        this.assertExecutorBindingForSubject({
          driverId: ticket.driverId,
          workspaceCwd: ticket.workspaceCwd,
          accessMode: draft.payload.patch.accessMode ?? ticket.accessMode,
        }, draft.payload.patch.executorId, `ticket ${draft.ticketId}`)
      }
    }
  }

  private assertFollowsAcyclic(ticketId: string, follows: readonly string[]): void {
    assertInvariant(new Set(follows).size === follows.length, `ticket ${ticketId}: follows must not contain duplicates`)
    const visited = new Set<string>()
    const queue = [...follows]
    for (const upstreamId of follows) {
      assertInvariant(upstreamId !== ticketId, `ticket ${ticketId}: follows must not reference itself`)
      assertInvariant(this.tickets.get(upstreamId) !== null, `ticket ${ticketId}: follow references missing ticket ${upstreamId}`)
    }
    while (queue.length > 0) {
      const currentId = queue.shift()!
      if (currentId === ticketId) {
        throw new RiaInvariantError(`ticket ${ticketId}: follows creates a cycle`)
      }
      if (visited.has(currentId)) continue
      visited.add(currentId)
      const node = this.tickets.get(currentId)
      if (!node) continue
      for (const nextId of node.follows) queue.push(nextId)
    }
  }

  appendTicketEvent(
    draft: TicketEventDraft,
    expectedVersion?: number,
    advanceCursor?: CursorAdvance | null,
    notificationReason?: string,
  ): Ticket {
    return this.transaction(() => {
      this.assertEventExecutorBinding(draft)
      const before = draft.type === 'ticket.dispatched' ? this.tickets.get(draft.ticketId) : null
      const applyFollow = draft.type === 'ticket.dispatched'
        && before !== null
        && before.follows.length > 0
        && before.followAppliedAt === null
      const next = this.tickets.appendEvent(draft, expectedVersion)
      if (draft.type === 'ticket.settled') {
        this.recordDomainEvent({
          type: 'ticket.settled',
          ticket: next,
          reason: notificationReason ?? this.settlementReason(next),
          ...(draft.actor === undefined ? {} : { actor: draft.actor }),
        })
      }
      if (advanceCursor) {
        this.executors.updateObservedSeq(advanceCursor.executorId, advanceCursor.seq, advanceCursor.at)
      }
      if (draft.type === 'ticket.settled' && draft.payload.status === 'cancelled') {
        this.control.deleteContinuedForTicket(draft.ticketId)
      }
      if (applyFollow && before) {
        this.applyFollowEffectsSync(draft.ticketId, before.follows, draft.at)
      }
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
    notificationReason?: string,
  ): Ticket {
    const draft: TicketEventDraft = {
      ticketId,
      type: 'ticket.settled',
      payload: { status, ...payload },
      actor,
      at,
    }
    return this.appendTicketEvent(draft, expectedVersion, advanceCursor, notificationReason)
  }

  /**
   * Atomically remove the pending dispatch intent, append ticket.dispatched and apply
   * execution-time Follow effects to all upstream tickets.
   */
  completeDispatch(input: CompleteDispatchInput): Ticket {
    return this.transaction(() => {
      const before = this.tickets.require(input.ticketId)
      this.assertExecutorBindingForSubject(before, input.payload.executorId, `ticket ${input.ticketId}`)
      const applyFollow = before.follows.length > 0 && before.followAppliedAt === null
      const dispatched = this.tickets.appendEvent(
        {
          ticketId: input.ticketId,
          type: 'ticket.dispatched',
          payload: input.payload,
          actor: input.actor,
          at: input.at,
        },
        input.expectedVersion,
      )
      this.control.deletePendingDispatch(input.ticketId)
      if (input.advanceCursor) {
        this.executors.updateObservedSeq(input.advanceCursor.executorId, input.advanceCursor.seq, input.advanceCursor.at)
      }
      if (applyFollow) {
        this.applyFollowEffectsSync(input.ticketId, before.follows, input.at)
      }
      return dispatched
    })
  }

  private resolveTopicForNewTicket(input: NewTicketInput, at: number, follows: readonly string[], planId: string | null, createdTopics: Topic[]): string {
    const cleanTitle = (input.topicTitle ?? '').trim()
    const effectiveTitle = cleanTitle.length > 0 ? cleanTitle : previewTopicTitle(input.goal)
    const planTopicId = planId !== null ? this.tickets.findLastTopicIdForPlan(planId) : null
    const upstreamTopicIds = new Set<string>()
    for (const upstreamId of follows) {
      const upstream = this.tickets.get(upstreamId)
      if (upstream) upstreamTopicIds.add(upstream.topicId)
    }

    let topicId: string | null = input.topicId ?? null
    if (topicId !== null) {
      const existing = this.topics.get(topicId)
      if (existing !== null && this.tickets.hasTicketsInTopic(topicId)) {
        if (follows.length === 0) {
          assertInvariant(
            planTopicId !== null && topicId === planTopicId,
            `ticket ${input.ticketId}: standalone ticket without matching planTopicId must not attach to unrelated existing topic ${topicId}`,
          )
        } else {
          const allowed = upstreamTopicIds.has(topicId) || (planTopicId !== null && topicId === planTopicId)
          assertInvariant(
            allowed,
            `ticket ${input.ticketId}: follow ticket topic ${topicId} must belong to an upstream topic, planTopicId, or a new topic`,
          )
        }
      }
    } else {
      if (follows.length > 0) {
        const upstream = this.tickets.get(follows[0] ?? '')
        if (upstream) topicId = upstream.topicId
      }
      if (topicId === null && planTopicId !== null) {
        topicId = planTopicId
      }
    }

    if (topicId !== null) {
      const existing = this.topics.get(topicId)
      if (existing === null) {
        const topic: Topic = {
          topicId,
          title: effectiveTitle,
          createdAt: at,
          updatedAt: at,
        }
        this.topics.insert(topic)
        createdTopics.push(topic)
      } else if (cleanTitle.length > 0 && cleanTitle !== existing.title) {
        this.topics.updateTitle(topicId, cleanTitle, Math.max(at, existing.updatedAt))
      }
      return topicId
    }
    const generatedId = `topic-${input.ticketId}`
    const generated: Topic = {
      topicId: generatedId,
      title: effectiveTitle,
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
      this.validateBatchExpectedVersions(input.expectedVersions, creatingIds)
      const createdTopics = this.insertBatchRecords(input, fallbackAt)
      const batchCancelledIds = new Set((input.ticketActions ?? [])
        .filter(action => action.type === 'cancel')
        .map(action => action.ticketId))

      const touched = new Map<string, Ticket>()
      for (const ticketInput of input.tickets ?? []) {
        const created = this.createTicketFromBatch(ticketInput, fallbackAt, createdTopics, batchCancelledIds)
        touched.set(created.ticketId, created)
      }

      for (const action of input.ticketActions ?? []) {
        const expected = action.expectedVersion ?? (touched.has(action.ticketId) ? undefined : input.expectedVersions?.[action.ticketId])
        this.applyBatchTicketAction(action, expected, touched, fallbackAt)
      }

      return {
        tickets: [...touched.values()],
        topics: createdTopics,
      }
    })
  }

  private validateBatchExpectedVersions(
    expectedVersions: CommitTicketBatchInput['expectedVersions'],
    creatingIds: ReadonlySet<string>,
  ): void {
    for (const [id, expected] of Object.entries(expectedVersions ?? {})) {
      const existing = this.tickets.get(id)
      if (!existing) {
        if (!creatingIds.has(id)) throw new RiaInvariantError(`ticket ${id}: expectedVersions references a missing ticket`)
        assertInvariant(expected === 0, `ticket ${id}: a newly created ticket must be expected at version 0`)
        continue
      }
      assertInvariant(existing.version === expected, `ticket ${id}: optimistic version conflict (expected ${expected}, actual ${existing.version})`)
    }
  }

  private insertBatchRecords(input: CommitTicketBatchInput, fallbackAt: number): Topic[] {
    const createdTopics: Topic[] = []
    for (const topic of input.newTopics ?? []) {
      this.topics.insert(topic)
      createdTopics.push(topic)
    }
    for (const update of input.topicTitleUpdates ?? []) {
      this.topics.updateTitle(update.topicId, update.title, update.at ?? fallbackAt)
    }
    for (const workspace of input.newWorkspaces ?? []) {
      this.workspaces.insert({
        ...workspace,
        cwd: normalizeCwd(workspace.driverId, workspace.cwd),
      })
    }
    for (const executor of input.observeExecutors ?? []) {
      this.executors.observe({
        ...executor,
        cwd: normalizeCwd(executor.driverId, executor.cwd),
      })
    }
    return createdTopics
  }

  private createTicketFromBatch(
    ticketInput: NewTicketInput,
    fallbackAt: number,
    createdTopics: Topic[],
    batchCancelledIds: ReadonlySet<string>,
  ): Ticket {
    const at = ticketInput.at ?? fallbackAt
    const follows = ticketInput.follows ?? []
    this.assertFollowsAcyclic(ticketInput.ticketId, follows)
    const waitingUpstream = follows.some(upstreamId => {
      if (batchCancelledIds.has(upstreamId)) return false
      const upstream = this.tickets.get(upstreamId)
      return upstream !== null && (upstream.status === 'open' || upstream.status === 'running')
    })
    const planId = ticketInput.planId ?? null
    let planNotes: string | null = null
    if (planId !== null) {
      const plan = this.plans.get(planId)
      assertInvariant(plan !== null, `ticket ${ticketInput.ticketId}: plan ${planId} not found`)
      assertInvariant(plan.status === 'active', `ticket ${ticketInput.ticketId}: plan ${planId} must be active`)
      planNotes = plan.notes
    }
    const topicId = this.resolveTopicForNewTicket(ticketInput, at, follows, planId, createdTopics)
    if (ticketInput.executorId != null) {
      this.assertExecutorBindingForSubject({
        driverId: ticketInput.driverId,
        workspaceCwd: normalizeCwd(ticketInput.driverId, ticketInput.workspaceCwd),
        accessMode: ticketInput.accessMode ?? 'read',
      }, ticketInput.executorId, `ticket ${ticketInput.ticketId}`)
    }
    return this.tickets.appendEvent(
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
          workspaceCwd: normalizeCwd(ticketInput.driverId, ticketInput.workspaceCwd),
          accessMode: ticketInput.accessMode ?? 'read',
          inspector: ticketInput.inspector ?? false,
          dispatchSpec: ticketInput.dispatchSpec ?? null,
          planId,
          planNotes,
          preferredExecutorId: ticketInput.preferredExecutorId ?? null,
          follows,
          ...(waitingUpstream ? { waitingUpstream: true as const } : {}),
          status: ticketInput.status ?? 'open',
          executorId: ticketInput.executorId ?? null,
          attempts: ticketInput.attempts ?? [],
          pendingMessageIds: ticketInput.pendingMessageIds ?? [],
          backgroundWorkIds: ticketInput.backgroundWorkIds ?? [],
          retryNote: ticketInput.retryNote ?? null,
        },
        actor: ticketInput.actor ?? 'system',
        at,
      },
    )
  }

  private applyBatchTicketAction(
    action: TicketBatchAction,
    expected: number | undefined,
    touched: Map<string, Ticket>,
    fallbackAt: number,
  ): void {
    const at = action.at ?? fallbackAt
    const actor = action.actor ?? 'system'
    switch (action.type) {
      case 'update':
        this.applyBatchUpdate(action, expected, at, actor, touched)
        break
      case 'reopen':
        this.applyBatchReopen(action, expected, at, actor, touched)
        break
      case 'mark_reviewed':
        this.applyBatchMarkReviewed(action, expected, at, actor, touched)
        break
      case 'cancel':
        this.applyBatchCancel(action, expected, at, actor, touched)
        break
    }
  }

  private applyBatchUpdate(
    action: Extract<TicketBatchAction, { type: 'update' }>,
    expected: number | undefined,
    at: number,
    actor: string,
    touched: Map<string, Ticket>,
  ): void {
    const current = this.tickets.require(action.ticketId)
    if (action.patch.follows !== undefined) {
      this.assertFollowsAcyclic(action.ticketId, action.patch.follows)
    }
    const restored = action.restore ?? current.status === 'blocked'
    const patch: TicketUpdatePatch = { ...action.patch }
    if (patch.planId !== undefined) {
      if (patch.planId === null) {
        patch.planNotes = null
      } else {
        if (current.planId !== null && current.planId !== patch.planId) {
          throw new RiaInvariantError(`ticket ${action.ticketId}: cannot rebind plan ${current.planId} to ${patch.planId}`)
        }
        const plan = this.plans.get(patch.planId)
        if (plan === null) throw new RiaInvariantError(`ticket ${action.ticketId}: plan ${patch.planId} not found`)
        if (plan.status !== 'active') {
          throw new RiaInvariantError(`ticket ${action.ticketId}: plan ${patch.planId} must be active`)
        }
        patch.planNotes = plan.notes
      }
    }
    if (current.status === 'open' && current.executorId !== null && patch.executorId === undefined) {
      const preferredChanged = patch.preferredExecutorId !== undefined && patch.preferredExecutorId !== current.executorId
      const executor = this.executors.get(current.executorId)
      const accessBecameIncompatible = patch.accessMode !== undefined
        && patch.accessMode === 'write'
        && executor?.sandboxMode === 'read-only'
      if (preferredChanged || accessBecameIncompatible) patch.executorId = null
    }
    if (patch.executorId != null) {
      this.assertExecutorBindingForSubject({
        driverId: current.driverId,
        workspaceCwd: current.workspaceCwd,
        accessMode: patch.accessMode ?? current.accessMode,
      }, patch.executorId, `ticket ${action.ticketId}`)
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
        at: Math.max(at, current.updatedAt),
      },
      expected,
    )
    touched.set(updated.ticketId, updated)
  }

  private applyBatchReopen(
    action: Extract<TicketBatchAction, { type: 'reopen' }>,
    expected: number | undefined,
    at: number,
    actor: string,
    touched: Map<string, Ticket>,
  ): void {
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
        at: Math.max(at, current.updatedAt),
      },
      expected,
    )
    touched.set(reopened.ticketId, reopened)
  }

  private applyBatchMarkReviewed(
    action: Extract<TicketBatchAction, { type: 'mark_reviewed' }>,
    expected: number | undefined,
    at: number,
    actor: string,
    touched: Map<string, Ticket>,
  ): void {
    const current = this.tickets.require(action.ticketId)
    const reviewed = this.tickets.appendEvent(
      {
        ticketId: action.ticketId,
        type: 'ticket.reviewed',
        payload: { reviewedBy: action.reviewedBy ?? 'user' },
        actor,
        at: Math.max(at, current.updatedAt),
      },
      expected,
    )
    touched.set(reviewed.ticketId, reviewed)
  }

  private applyBatchCancel(
    action: Extract<TicketBatchAction, { type: 'cancel' }>,
    expected: number | undefined,
    at: number,
    actor: string,
    touched: Map<string, Ticket>,
  ): void {
    const current = this.tickets.require(action.ticketId)
    if (current.status === 'cancelled') {
      if (expected !== undefined) {
        assertInvariant(current.version === expected, `ticket ${current.ticketId}: optimistic version conflict (expected ${expected}, actual ${current.version})`)
      }
      touched.set(current.ticketId, current)
      return
    }
    const settled = this.tickets.appendEvent(
      {
        ticketId: action.ticketId,
        type: 'ticket.settled',
        payload: {
          status: 'cancelled',
          resolution: { outcome: 'cancelled', reason: action.reason ?? null },
          attemptMode: current.status === 'running' ? 'finalize_current' : 'none',
          reviewedBy: 'user',
          ...(action.endSeq !== undefined ? { endSeq: action.endSeq } : {}),
          ...(action.latestReply !== undefined ? { latestReply: action.latestReply } : {}),
        },
        actor,
        at: Math.max(at, current.updatedAt),
      },
      expected,
    )
    this.recordDomainEvent({
      type: 'ticket.settled',
      ticket: settled,
      reason: this.settlementReason(settled),
      actor,
    })
    this.control.deleteContinuedForTicket(action.ticketId)
    touched.set(settled.ticketId, settled)
  }

  commitCognitionBatch(input: CommitCognitionBatchInput): CommitCognitionBatchResult {
    return this.transaction(() => {
      const fallbackAt = Date.now()
      const creatingIds = new Set(
        input.cognitionEvents
          .filter(event => event.type === 'cognition.created')
          .map(event => event.cognitionId),
      )
      for (const [id, expected] of Object.entries(input.expectedVersions ?? {})) {
        const existing = this.cognitions.get(id)
        if (!existing) {
          if (!creatingIds.has(id)) throw new RiaInvariantError(`cognition ${id}: expectedVersions references a missing cognition`)
          assertInvariant(expected === 0, `cognition ${id}: a newly created cognition must be expected at version 0`)
          continue
        }
        assertInvariant(existing.version === expected, `cognition ${id}: optimistic version conflict (expected ${expected}, actual ${existing.version})`)
      }

      const mergedEvents = input.cognitionEvents.filter(event => event.type === 'cognition.merged')
      for (const merged of mergedEvents) {
        assertInvariant(
          new Set(merged.payload.mergedFromIds).size === merged.payload.mergedFromIds.length,
          `cognition ${merged.cognitionId}: mergedFromIds must not contain duplicates`,
        )
        for (const sourceId of merged.payload.mergedFromIds) {
          const paired = input.cognitionEvents.some(event =>
            event.type === 'cognition.retired'
            && event.cognitionId === sourceId
            && event.payload.replacedBy === merged.cognitionId
            && event.source === merged.source
            && event.reason.trim().length > 0
          )
          assertInvariant(paired, `cognition ${merged.cognitionId}: merged event requires a paired retired event for ${sourceId} with matching source`)
        }
      }

      const hasNonUserEvents = input.cognitionEvents.length > 0
        && input.cognitionEvents.every(event => event.source !== 'user')
      if (hasNonUserEvents) {
        for (const update of input.executorTagUpdates ?? []) {
          assertInvariant(
            update.posTags === undefined && update.negTags === undefined,
            `executor ${update.executorId}: non-user cognition batch must not overwrite posTags or negTags`,
          )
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
    this.transaction(() => {
      const ticket = this.tickets.get(pending.ticketId)
      assertInvariant(
        ticket !== null && (ticket.status === 'open' || ticket.status === 'running'),
        `pending dispatch ${pending.ticketId}: target ticket must be open or running (got ${ticket?.status ?? 'missing'})`,
      )
      this.control.putPendingDispatch(pending)
    })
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

  listTicketEvents(ticketId: string): TicketEvent[] {
    return this.tickets.eventsFor(ticketId)
  }

  allTicketEvents(): TicketEvent[] {
    return this.tickets.allEvents()
  }

  listCognitionEvents(cognitionId: string): CognitionEvent[] {
    return this.cognitions.eventsFor(cognitionId)
  }

  allCognitionEvents(): CognitionEvent[] {
    return this.cognitions.allEvents()
  }

  // ---------- log integrity ----------

  verifyLogProjections(): boolean {
    try {
      const tickets = groupByKey(this.tickets.allEvents(), event => event.ticketId)
      const materializedTickets = this.tickets.list()
      if (materializedTickets.length !== tickets.size) return false
      for (const ticket of materializedTickets) {
        const events = tickets.get(ticket.ticketId)
        if (!events) return false
        const sorted = [...events].sort((left, right) => left.version - right.version)
        const replayed = replayTicket(sorted)
        if (!jsonEqual(ticket, replayed)) return false
      }

      const cognitions = groupByKey(this.cognitions.allEvents(), event => event.cognitionId)
      const materializedCognitions = this.cognitions.list()
      if (materializedCognitions.length !== cognitions.size) return false
      for (const cognition of materializedCognitions) {
        const events = cognitions.get(cognition.cognitionId)
        if (!events) return false
        const sorted = [...events].sort((left, right) => left.version - right.version)
        const replayed = replayCognition(sorted)
        if (!jsonEqual(cognition, replayed)) return false
      }
      return true
    } catch {
      return false
    }
  }

  rebuildProjectionsFromLog(): { tickets: number; cognitions: number } {
    return this.transaction(() => {
      // Foreign keys referencing materialized projections use ON DELETE NO ACTION DEFERRABLE
      // INITIALLY DEFERRED, so SQLite defers verification to COMMIT while PRAGMA foreign_keys = ON.
      this.tickets.deleteAllProjections()
      this.cognitions.deleteAllProjections()

      // allEvents() is ordered by seq ASC, so group insertion order preserves original creation rowid order.
      const ticketGroups = groupByKey(this.tickets.allEvents(), event => event.ticketId)
      for (const events of ticketGroups.values()) {
        const sorted = [...events].sort((left, right) => left.version - right.version)
        const ticket = replayTicket(sorted)
        if (ticket) this.tickets.putProjection(ticket)
      }

      const cognitionGroups = groupByKey(this.cognitions.allEvents(), event => event.cognitionId)
      for (const events of cognitionGroups.values()) {
        const sorted = [...events].sort((left, right) => left.version - right.version)
        const cognition = replayCognition(sorted)
        if (cognition) this.cognitions.putProjection(cognition)
      }
      return { tickets: ticketGroups.size, cognitions: cognitionGroups.size }
    })
  }
}
