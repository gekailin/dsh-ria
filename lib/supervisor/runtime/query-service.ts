import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type {
  Cognition,
  CognitionEvent,
  CognitionKind,
  CognitionScope,
  CognitionSource,
  CognitionStatus,
  Executor,
  ExecutorMode,
  PlanItem,
  PlanStatus,
  Ticket,
  TicketEvent,
  TicketResolution,
  TicketStatus,
  Topic,
  Workspace,
  WorkspaceKind,
} from '../../storage/types.ts'
import { firstLinePreview, needsReview, normalizeCwd, workspaceProfileStatus } from '../../storage/rules.ts'

export type QueryView = 'workspaces' | 'sessions' | 'tickets' | 'topics' | 'plans' | 'cognitions'

export interface QueryFilter {
  id?: string
  ticketId?: string
  topicId?: string
  planId?: string
  workspaceId?: string
  executorId?: string
  cognitionId?: string
  driverId?: string
  cwd?: string
  status?: string
  statuses?: readonly string[]
  mode?: ExecutorMode
  archived?: boolean
  enrolled?: boolean
  kind?: string
  scope?: CognitionScope
  source?: string
  important?: boolean
  profileStatus?: 'unprofiled' | 'profiling' | 'ready'
  triggerKind?: string
  fired?: boolean
  activeOrNeedsReview?: boolean
  needsReview?: boolean
  titleContains?: string
  textContains?: string
  inspector?: boolean
  reviewable?: boolean
}

export interface QueryRequest {
  view: QueryView
  filter?: QueryFilter
  limit?: number
  includeReply?: boolean
  includeLog?: boolean
  /** Return bounded previews instead of multi-KB ticket bodies; low-level default is full. */
  compact?: boolean
}

export interface WorkspaceQueryItem extends Workspace {
  profileStatus: 'unprofiled' | 'profiling' | 'ready'
}

export interface SessionQueryItem extends Executor {
  workspaceId: string | null
  enrolled: boolean
}

export interface TicketQueryItem extends Omit<Ticket, 'latestReply'> {
  latestReply?: string | null
  needsReview: boolean
  events?: TicketEvent[]
}

/** Chat-safe ticket projection: keeps state and bounded previews, never full goal/acceptance/notes/attempts. */
export interface CompactTicketQueryItem {
  ticketId: string
  topicId: string
  status: TicketStatus
  version: number
  origin: Ticket['origin']
  driverId: string
  workspaceCwd: string
  accessMode: Ticket['accessMode']
  inspector: boolean
  planId: string | null
  preferredExecutorId: string | null
  executorId: string | null
  resolution: TicketResolution | null
  blockerCode: string | null
  blockerMessage: string | null
  reviewedAt: number | null
  reviewedBy: string | null
  finishedAt: number | null
  createdAt: number
  updatedAt: number
  needsReview: boolean
  goalPreview: string
  goalLength: number
  acceptancePreview: string | null
  acceptanceLength: number
  planNotesPreview: string | null
  planNotesLength: number
  attachmentCount: number
  attemptCount: number
  latestReply?: string | null
  events?: TicketEvent[]
}

export type TopicQueryItem = Topic

export interface PlanQueryItem extends PlanItem {
  displayTitle: string
  tickets: Array<Pick<Ticket, 'ticketId' | 'goal' | 'status' | 'executorId' | 'updatedAt'> & { goalLength?: number }>
}

export interface CognitionQueryItem extends Cognition {
  events?: CognitionEvent[]
}

export type QueryViewResult =
  | { view: 'workspaces'; items: WorkspaceQueryItem[]; total: number; limited: boolean }
  | { view: 'sessions'; items: SessionQueryItem[]; total: number; limited: boolean }
  | { view: 'tickets'; items: Array<TicketQueryItem | CompactTicketQueryItem>; total: number; limited: boolean }
  | { view: 'topics'; items: TopicQueryItem[]; total: number; limited: boolean }
  | { view: 'plans'; items: PlanQueryItem[]; total: number; limited: boolean }
  | { view: 'cognitions'; items: CognitionQueryItem[]; total: number; limited: boolean }

export interface QueryBatchResult {
  results: QueryViewResult[]
}

export interface DashboardWorkspaceItem {
  workspaceId: string
  name: string
  driverId: string
  cwd: string
  kind: WorkspaceKind
  profileStatus: 'unprofiled' | 'profiling' | 'ready'
  activeProfileTicketId: string | null
  onboardedAt: number | null
  updatedAt: number
  overviewPreview: string | null
}

export interface DashboardSessionItem {
  executorId: string
  driverId: string
  title: string
  cwd: string
  mode: ExecutorMode
  archived: boolean
  enrolled: boolean
  workspaceId: string | null
  profiledAt: number | null
  tags: string[]
  updatedAt: number
}

export interface DashboardTicketItem {
  ticketId: string
  topicId: string
  goalPreview: string
  status: TicketStatus
  inspector: boolean
  executorId: string | null
  needsReview: boolean
  resolutionOutcome: TicketResolution['outcome'] | null
  createdAt: number
  updatedAt: number
}

export interface DashboardTopicItem {
  topicId: string
  title: string
  ticketCount: number
  updatedAt: number
}

export interface DashboardPlanItem {
  planId: string
  displayTitle: string
  notesPreview: string
  status: PlanStatus
  triggerKind: string | null
  ticketCount: number
  updatedAt: number
}

export interface DashboardCognitionItem {
  cognitionId: string
  scope: CognitionScope
  kind: CognitionKind
  source: CognitionSource
  status: CognitionStatus
  important: boolean
  title: string
  updatedAt: number
}

export interface DashboardSummary {
  workspaces: { total: number; items: DashboardWorkspaceItem[] }
  sessions: { total: number; enrolled: number; items: DashboardSessionItem[] }
  tickets: {
    total: number
    counts: Record<TicketStatus, number>
    recent: DashboardTicketItem[]
  }
  topics: { total: number; items: DashboardTopicItem[] }
  plans: { total: number; items: DashboardPlanItem[] }
  cognitions: {
    total: number
    active: number
    pendingReview: number
    important: number
    items: DashboardCognitionItem[]
  }
}

const DEFAULT_LIMIT = 200
const MAX_LIMIT = 1000
const DASHBOARD_LIST_LIMIT = 50
const DASHBOARD_RECENT_TICKET_LIMIT = 20
const DASHBOARD_COGNITION_LIMIT = 30

function containsIgnoreCase(value: string, needle: string | undefined): boolean {
  if (!needle) return true
  return value.toLowerCase().includes(needle.toLowerCase())
}

/**
 * Read-only backend for ria_chat_query. Every view reads the materialized
 * projections/logs through SupervisorStorage and never mutates them.
 */
export class SupervisorQueryService {
  private readonly storage: SupervisorStorage

  constructor(storage: SupervisorStorage) {
    this.storage = storage
  }

  query(queries: readonly QueryRequest[]): QueryBatchResult {
    return { results: queries.map(request => this.queryOne(request)) }
  }

  queryOne(request: QueryRequest): QueryViewResult {
    const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(request.limit ?? DEFAULT_LIMIT)))
    const filter = request.filter ?? {}
    switch (request.view) {
      case 'workspaces': return this.queryWorkspaces(filter, limit)
      case 'sessions': return this.querySessions(filter, limit)
      case 'tickets': return this.queryTickets(filter, limit, request)
      case 'topics': return this.queryTopics(filter, limit)
      case 'plans': return this.queryPlans(filter, limit, request)
      case 'cognitions': return this.queryCognitions(filter, limit, request)
      default: throw new Error(`unknown query view: ${String(request.view)}`)
    }
  }

  /**
   * Read-only dashboard projection. Deliberately omits bodies, ticket replies,
   * acceptance text, attachments and credential-adjacent executor configuration.
   */
  dashboardSummary(): DashboardSummary {
    const workspaces = this.storage.listWorkspaces()
    const executors = this.storage.listExecutors()
    const tickets = this.storage.listTickets()
    const topics = this.storage.listTopics()
    const plans = this.storage.listPlans()
    const cognitions = this.storage.listCognitions()
    const workspaceIdByKey = new Map<string, string>()
    for (const workspace of workspaces) {
      try {
        workspaceIdByKey.set(workspace.driverId + '|' + normalizeCwd(workspace.driverId, workspace.cwd), workspace.workspaceId)
      } catch { /* malformed legacy locator still shows on the workspace list */ }
    }
    const workspaceIdOf = (driverId: string, cwd: string): string | null => {
      try {
        return workspaceIdByKey.get(driverId + '|' + normalizeCwd(driverId, cwd)) ?? null
      } catch {
        return null
      }
    }
    const previewOf = (text: string | null | undefined, maxLength: number): string | null => {
      if (text === undefined || text === null) return null
      const preview = firstLinePreview(text, maxLength)
      return preview.length > 0 ? preview : null
    }
    const workspaceItems = workspaces.slice()
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, DASHBOARD_LIST_LIMIT)
      .map(workspace => ({
        workspaceId: workspace.workspaceId,
        name: workspace.name,
        driverId: workspace.driverId,
        cwd: workspace.cwd,
        kind: workspace.kind,
        profileStatus: workspaceProfileStatus(workspace),
        activeProfileTicketId: workspace.activeProfileTicketId,
        onboardedAt: workspace.onboardedAt,
        updatedAt: workspace.updatedAt,
        overviewPreview: previewOf(workspace.overview, 160),
      }))
    const sessionItems = executors.map(executor => ({
      executorId: executor.executorId,
      driverId: executor.driverId,
      title: executor.title,
      cwd: executor.cwd,
      mode: executor.mode,
      archived: executor.archived,
      enrolled: executor.mode !== 'unfollowed' && !executor.archived,
      workspaceId: workspaceIdOf(executor.driverId, executor.cwd),
      profiledAt: executor.profiledAt,
      tags: [...executor.tags],
      updatedAt: executor.updatedAt,
    }))
    sessionItems.sort((left, right) =>
      Number(right.enrolled) - Number(left.enrolled) || right.updatedAt - left.updatedAt)
    const ticketCounts: Record<TicketStatus, number> = {
      open: 0, running: 0, blocked: 0, done: 0, failed: 0, cancelled: 0,
    }
    const topicTicketCounts = new Map<string, number>()
    const planTicketCounts = new Map<string, number>()
    for (const ticket of tickets) {
      ticketCounts[ticket.status] += 1
      topicTicketCounts.set(ticket.topicId, (topicTicketCounts.get(ticket.topicId) ?? 0) + 1)
      if (ticket.planId !== null) {
        planTicketCounts.set(ticket.planId, (planTicketCounts.get(ticket.planId) ?? 0) + 1)
      }
    }
    const recentTickets = tickets.slice()
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, DASHBOARD_RECENT_TICKET_LIMIT)
      .map(ticket => ({
        ticketId: ticket.ticketId,
        topicId: ticket.topicId,
        goalPreview: firstLinePreview(ticket.goal, 140),
        status: ticket.status,
        inspector: ticket.inspector,
        executorId: ticket.executorId,
        needsReview: needsReview(ticket, tickets),
        resolutionOutcome: ticket.resolution?.outcome ?? null,
        createdAt: ticket.createdAt,
        updatedAt: ticket.updatedAt,
      }))
    const topicItems = topics.slice()
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, DASHBOARD_LIST_LIMIT)
      .map(topic => ({
        topicId: topic.topicId,
        title: topic.title,
        ticketCount: topicTicketCounts.get(topic.topicId) ?? 0,
        updatedAt: topic.updatedAt,
      }))
    const planItems = plans.slice()
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, DASHBOARD_LIST_LIMIT)
      .map(plan => ({
        planId: plan.planId,
        displayTitle: this.planDisplayTitle(plan),
        notesPreview: firstLinePreview(plan.notes, 100),
        status: plan.status,
        triggerKind: plan.trigger?.kind ?? null,
        ticketCount: planTicketCounts.get(plan.planId) ?? 0,
        updatedAt: plan.updatedAt,
      }))
    const activeCognitions = cognitions.filter(cognition => cognition.status === 'active').length
    const pendingCognitions = cognitions.filter(cognition => cognition.status === 'pending_review').length
    const importantCognitions = cognitions.filter(cognition => cognition.important).length
    const statusRank = (status: CognitionStatus): number =>
      status === 'active' ? 0 : status === 'pending_review' ? 1 : 2
    const cognitionItems = cognitions.slice()
      .sort((left, right) =>
        Number(right.important) - Number(left.important)
        || statusRank(left.status) - statusRank(right.status)
        || right.updatedAt - left.updatedAt)
      .slice(0, DASHBOARD_COGNITION_LIMIT)
      .map(cognition => ({
        cognitionId: cognition.cognitionId,
        scope: cognition.scope,
        kind: cognition.kind,
        source: cognition.source,
        status: cognition.status,
        important: cognition.important,
        title: cognition.title,
        updatedAt: cognition.updatedAt,
      }))
    return {
      workspaces: { total: workspaces.length, items: workspaceItems },
      sessions: {
        total: executors.length,
        enrolled: sessionItems.filter(item => item.enrolled).length,
        items: sessionItems.slice(0, DASHBOARD_LIST_LIMIT),
      },
      tickets: { total: tickets.length, counts: ticketCounts, recent: recentTickets },
      topics: { total: topics.length, items: topicItems },
      plans: { total: plans.length, items: planItems },
      cognitions: {
        total: cognitions.length,
        active: activeCognitions,
        pendingReview: pendingCognitions,
        important: importantCognitions,
        items: cognitionItems,
      },
    }
  }

  private finish<T>(view: QueryView, all: readonly T[], limit: number): { items: T[]; total: number; limited: boolean } {
    const items = all.slice(0, limit)
    return { items, total: all.length, limited: items.length < all.length }
  }

  private cwdMatches(filter: QueryFilter, driverId: string, cwd: string): boolean {
    if (filter.cwd === undefined) return true
    try {
      return normalizeCwd(driverId, cwd) === normalizeCwd(filter.driverId ?? driverId, filter.cwd)
    } catch {
      return cwd === filter.cwd
    }
  }

  private queryWorkspaces(filter: QueryFilter, limit: number): QueryViewResult {
    const items = this.storage.listWorkspaces()
      .map(workspace => ({ ...workspace, profileStatus: workspaceProfileStatus(workspace) }))
      .filter(workspace => {
        if (filter.id !== undefined && workspace.workspaceId !== filter.id) return false
        if (filter.workspaceId !== undefined && workspace.workspaceId !== filter.workspaceId) return false
        if (filter.driverId !== undefined && workspace.driverId !== filter.driverId) return false
        if (!this.cwdMatches(filter, workspace.driverId, workspace.cwd)) return false
        if (filter.profileStatus !== undefined && workspace.profileStatus !== filter.profileStatus) return false
        if (!containsIgnoreCase(workspace.name, filter.titleContains)) return false
        if (filter.textContains !== undefined && !containsIgnoreCase(workspace.overview ?? '', filter.textContains)) return false
        return true
      })
    return { view: 'workspaces', ...this.finish('workspaces', items, limit) }
  }

  private querySessions(filter: QueryFilter, limit: number): QueryViewResult {
    const items = this.storage.listExecutors()
      .map(executor => ({
        ...executor,
        workspaceId: this.storage.getWorkspaceByLocator(executor.driverId, executor.cwd)?.workspaceId ?? null,
        enrolled: executor.mode !== 'unfollowed' && !executor.archived,
      }))
      .filter(session => {
        if (filter.id !== undefined && session.executorId !== filter.id) return false
        if (filter.executorId !== undefined && session.executorId !== filter.executorId) return false
        if (filter.driverId !== undefined && session.driverId !== filter.driverId) return false
        if (filter.workspaceId !== undefined && session.workspaceId !== filter.workspaceId) return false
        if (!this.cwdMatches(filter, session.driverId, session.cwd)) return false
        if (filter.mode !== undefined && session.mode !== filter.mode) return false
        if (filter.archived !== undefined && session.archived !== filter.archived) return false
        if (filter.enrolled !== undefined && session.enrolled !== filter.enrolled) return false
        if (!containsIgnoreCase(session.title, filter.titleContains)) return false
        return true
      })
    return { view: 'sessions', ...this.finish('sessions', items, limit) }
  }

  private queryTickets(filter: QueryFilter, limit: number, request: QueryRequest): QueryViewResult {
    const allTickets = this.storage.listTickets()
    const items = allTickets
      .filter(ticket => {
        if (filter.id !== undefined && ticket.ticketId !== filter.id) return false
        if (filter.ticketId !== undefined && ticket.ticketId !== filter.ticketId) return false
        if (filter.planId !== undefined && ticket.planId !== filter.planId) return false
        if (filter.topicId !== undefined && ticket.topicId !== filter.topicId) return false
        if (filter.executorId !== undefined && ticket.executorId !== filter.executorId) return false
        if (filter.workspaceId !== undefined) {
          const workspace = this.storage.getWorkspaceByLocator(ticket.driverId, ticket.workspaceCwd)
          if (workspace?.workspaceId !== filter.workspaceId) return false
        }
        if (filter.driverId !== undefined && ticket.driverId !== filter.driverId) return false
        if (!this.cwdMatches(filter, ticket.driverId, ticket.workspaceCwd)) return false
        if (filter.status !== undefined && ticket.status !== filter.status) return false
        if (filter.statuses !== undefined && !filter.statuses.includes(ticket.status)) return false
        if (filter.inspector !== undefined && ticket.inspector !== filter.inspector) return false
        if (filter.needsReview !== undefined && needsReview(ticket, allTickets) !== filter.needsReview) return false
        if (filter.activeOrNeedsReview === true) {
          const active = ticket.status === 'open' || ticket.status === 'running'
          if (!active && !needsReview(ticket, allTickets)) return false
        }
        if (!containsIgnoreCase(ticket.goal, filter.titleContains)) return false
        if (filter.textContains !== undefined && !containsIgnoreCase(ticket.latestReply ?? '', filter.textContains)) return false
        return true
      })
      .map(ticket => {
        const review = needsReview(ticket, allTickets)
        const events = request.includeLog === true ? this.storage.listTicketEvents(ticket.ticketId) : undefined
        if (request.compact === true) {
          const compact: CompactTicketQueryItem = {
            ticketId: ticket.ticketId,
            topicId: ticket.topicId,
            status: ticket.status,
            version: ticket.version,
            origin: ticket.origin,
            driverId: ticket.driverId,
            workspaceCwd: ticket.workspaceCwd,
            accessMode: ticket.accessMode,
            inspector: ticket.inspector,
            planId: ticket.planId,
            preferredExecutorId: ticket.preferredExecutorId,
            executorId: ticket.executorId,
            resolution: ticket.resolution,
            blockerCode: ticket.blockerCode,
            blockerMessage: ticket.blockerMessage,
            reviewedAt: ticket.reviewedAt,
            reviewedBy: ticket.reviewedBy,
            finishedAt: ticket.finishedAt,
            createdAt: ticket.createdAt,
            updatedAt: ticket.updatedAt,
            needsReview: review,
            goalPreview: firstLinePreview(ticket.goal, 160),
            goalLength: ticket.goal.length,
            acceptancePreview: ticket.acceptance === null ? null : firstLinePreview(ticket.acceptance, 160),
            acceptanceLength: ticket.acceptance?.length ?? 0,
            planNotesPreview: ticket.planNotes === null ? null : firstLinePreview(ticket.planNotes, 160),
            planNotesLength: ticket.planNotes?.length ?? 0,
            attachmentCount: ticket.attachments.length,
            attemptCount: ticket.attempts.length,
          }
          if (request.includeReply === true) compact.latestReply = ticket.latestReply
          if (events !== undefined) compact.events = events
          return compact
        }
        if (request.includeReply !== true) {
          const { latestReply: _latestReply, ...withoutReply } = ticket
          return { ...withoutReply, needsReview: review, ...(events !== undefined ? { events } : {}) }
        }
        const item: TicketQueryItem = { ...ticket, needsReview: review }
        return events !== undefined ? { ...item, events } : item
      })
    return { view: 'tickets', ...this.finish('tickets', items, limit) }
  }

  private queryTopics(filter: QueryFilter, limit: number): QueryViewResult {
    const items = this.storage.listTopics().filter(topic => {
      if (filter.id !== undefined && topic.topicId !== filter.id) return false
      if (filter.topicId !== undefined && topic.topicId !== filter.topicId) return false
      if (!containsIgnoreCase(topic.title, filter.titleContains)) return false
      return true
    })
    return { view: 'topics', ...this.finish('topics', items, limit) }
  }

  private planDisplayTitle(plan: PlanItem): string {
    const lastTopicId = this.storage.findLastTopicIdForPlan(plan.planId)
    if (lastTopicId !== null) {
      const topic = this.storage.getTopic(lastTopicId)
      if (topic) return topic.title
    }
    const firstLine = plan.notes.split(/\r?\n/).map(line => line.trim()).find(line => line.length > 0)
    return firstLine ? firstLine.slice(0, 80) : '未命名计划'
  }

  private queryPlans(filter: QueryFilter, limit: number, request: QueryRequest): QueryViewResult {
    const items = this.storage.listPlans().filter(plan => {
      if (filter.id !== undefined && plan.planId !== filter.id) return false
      if (filter.planId !== undefined && plan.planId !== filter.planId) return false
      if (filter.status !== undefined && plan.status !== filter.status) return false
      if (filter.statuses !== undefined && !filter.statuses.includes(plan.status)) return false
      if (filter.triggerKind !== undefined && plan.trigger?.kind !== filter.triggerKind) return false
      if (filter.fired !== undefined) {
        const fired = plan.trigger != null && plan.trigger.firedAt !== null
        if (fired !== filter.fired) return false
      }
      if (filter.topicId !== undefined) {
        if (this.storage.findLastTopicIdForPlan(plan.planId) !== filter.topicId) return false
      }
      if (!containsIgnoreCase(plan.notes, filter.textContains)) return false
      return true
    }).map(plan => ({
      ...plan,
      displayTitle: this.planDisplayTitle(plan),
      tickets: this.storage.listTicketsByPlan(plan.planId).map(ticket => ({
        ticketId: ticket.ticketId,
        goal: request.compact === true ? firstLinePreview(ticket.goal, 160) : ticket.goal,
        ...(request.compact === true ? { goalLength: ticket.goal.length } : {}),
        status: ticket.status,
        executorId: ticket.executorId,
        updatedAt: ticket.updatedAt,
      })),
    }))
    return { view: 'plans', ...this.finish('plans', items, limit) }
  }

  private queryCognitions(filter: QueryFilter, limit: number, request: QueryRequest): QueryViewResult {
    const items = this.storage.listCognitions()
      .filter(cognition => {
        if (filter.id !== undefined && cognition.cognitionId !== filter.id) return false
        if (filter.cognitionId !== undefined && cognition.cognitionId !== filter.cognitionId) return false
        if (filter.scope !== undefined && cognition.scope !== filter.scope) return false
        if (filter.kind !== undefined && cognition.kind !== filter.kind) return false
        if (filter.status !== undefined && cognition.status !== filter.status) return false
        if (filter.source !== undefined && cognition.source !== filter.source) return false
        if (filter.important !== undefined && cognition.important !== filter.important) return false
        if (!containsIgnoreCase(cognition.title, filter.titleContains)) return false
        if (filter.textContains !== undefined && !containsIgnoreCase(cognition.body, filter.textContains)) return false
        return true
      })
      .map(cognition => request.includeLog === true
        ? { ...cognition, events: this.storage.listCognitionEvents(cognition.cognitionId) }
        : { ...cognition })
    return { view: 'cognitions', ...this.finish('cognitions', items, limit) }
  }
}
