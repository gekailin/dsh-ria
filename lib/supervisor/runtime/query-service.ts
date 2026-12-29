import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type {
  Cognition,
  CognitionEvent,
  CognitionScope,
  Executor,
  ExecutorMode,
  PlanItem,
  Ticket,
  TicketEvent,
  Topic,
  Workspace,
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

export type TopicQueryItem = Topic

export interface PlanQueryItem extends PlanItem {
  displayTitle: string
  tickets: Array<Pick<Ticket, 'ticketId' | 'goal' | 'status' | 'executorId' | 'updatedAt'>>
}

export interface CognitionQueryItem extends Cognition {
  events?: CognitionEvent[]
}

export type QueryViewResult =
  | { view: 'workspaces'; items: WorkspaceQueryItem[]; total: number; limited: boolean }
  | { view: 'sessions'; items: SessionQueryItem[]; total: number; limited: boolean }
  | { view: 'tickets'; items: TicketQueryItem[]; total: number; limited: boolean }
  | { view: 'topics'; items: TopicQueryItem[]; total: number; limited: boolean }
  | { view: 'plans'; items: PlanQueryItem[]; total: number; limited: boolean }
  | { view: 'cognitions'; items: CognitionQueryItem[]; total: number; limited: boolean }

export interface QueryBatchResult {
  results: QueryViewResult[]
}

const DEFAULT_LIMIT = 200
const MAX_LIMIT = 1000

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
      case 'plans': return this.queryPlans(filter, limit)
      case 'cognitions': return this.queryCognitions(filter, limit, request)
      default: throw new Error(`unknown query view: ${String(request.view)}`)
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

  private queryPlans(filter: QueryFilter, limit: number): QueryViewResult {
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
        goal: ticket.goal,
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
