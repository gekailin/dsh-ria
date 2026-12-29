import { normalizeCwd } from '../../storage/rules.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { CognitionEventDraft, Executor, ExecutorTagUpdate, Ticket, Workspace } from '../../storage/types.ts'
import type { ChatOutboundPort, ClockPort } from '../ports.ts'
import type { TaskTracker } from './locks.ts'
import { extractStructuredObject, isRecord } from '../inspector/report-json.ts'

export interface WorkspaceLocatorInput {
  driverId: string
  cwd: string
}

export interface WorkspaceProfileSyncerDeps {
  chat?: ChatOutboundPort
  clock?: ClockPort
  tasks?: TaskTracker
}

interface OnboardCognitionDraft {
  kind: 'fact' | 'rule'
  title: string
  body: string
}

interface OnboardStructuredResult {
  overview?: string
  onboardedHead?: string
  sessionTags?: Record<string, string[]>
  cognitions?: OnboardCognitionDraft[]
}

const ONBOARD_COGNITION_REASON = '工作区摸底沉淀'

function isTicket(value: Ticket | WorkspaceLocatorInput): value is Ticket {
  return 'ticketId' in value
}

function nonEmptyTrimmed(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function parseOnboardStructured(text: string | null): OnboardStructuredResult | null {
  const raw = extractStructuredObject(text)
  if (raw === null) return null
  const result: OnboardStructuredResult = {}
  const overview = nonEmptyTrimmed(raw.overview)
  if (overview !== null) result.overview = overview
  const onboardedHead = nonEmptyTrimmed(raw.onboardedHead)
  if (onboardedHead !== null) result.onboardedHead = onboardedHead
  if (isRecord(raw.sessionTags)) {
    const sessionTags: Record<string, string[]> = {}
    for (const [executorId, value] of Object.entries(raw.sessionTags)) {
      if (!Array.isArray(value)) continue
      const tags = value
        .filter((item): item is string => typeof item === 'string')
        .map(item => item.trim())
        .filter(item => item.length > 0)
      if (tags.length > 0) sessionTags[executorId] = [...new Set(tags)]
    }
    if (Object.keys(sessionTags).length > 0) result.sessionTags = sessionTags
  }
  if (Array.isArray(raw.cognitions)) {
    const cognitions: OnboardCognitionDraft[] = []
    for (const item of raw.cognitions) {
      if (!isRecord(item)) continue
      const kind = item.kind === 'fact' || item.kind === 'rule' ? item.kind : null
      const title = nonEmptyTrimmed(item.title)
      const body = nonEmptyTrimmed(item.body)
      if (kind === null || title === null || body === null) continue
      cognitions.push({ kind, title, body })
    }
    if (cognitions.length > 0) result.cognitions = cognitions
  }
  return result
}

function sameWorkspaceCwd(workspace: Workspace, executor: Executor): boolean {
  if (executor.driverId !== workspace.driverId) return false
  return normalizeCwd(executor.driverId, executor.cwd) === normalizeCwd(workspace.driverId, workspace.cwd)
}

/**
 * Keeps workspace profiling pointers/overview in sync without ever touching user-locked
 * rule tags or cognitions. Every transition is idempotent: unchanged rows are not rewritten.
 */
export class WorkspaceProfileSyncer {
  private readonly storage: SupervisorStorage
  private readonly deps: WorkspaceProfileSyncerDeps

  constructor(storage: SupervisorStorage, deps: WorkspaceProfileSyncerDeps = {}) {
    this.storage = storage
    this.deps = deps
  }

  private isReflectionTicket(ticketId: string): boolean {
    return this.storage.listReflectionRuns().some(run => run.ticketId === ticketId)
  }

  private isTemporaryInspectorExecutor(executorId: string): boolean {
    const executor = this.storage.getExecutor(executorId)
    if (!executor || executor.createdBy !== 'ria') return false
    return this.storage.listTickets().some(ticket =>
      ticket.inspector && (ticket.executorId === executorId || ticket.attempts.some(attempt => attempt.executorId === executorId)),
    )
  }

  /** Reverse lookup: bound profile pointer first, then exact locator, then a unique cwd fallback for degraded local inspectors. */
  private workspaceForTicket(ticket: Ticket): Workspace | null {
    const bound = this.storage.listWorkspaces().find(workspace => workspace.activeProfileTicketId === ticket.ticketId)
    if (bound) return bound
    const exact = this.storage.getWorkspaceByLocator(ticket.driverId, ticket.workspaceCwd)
    if (exact) return exact
    try {
      const target = normalizeCwd(ticket.driverId, ticket.workspaceCwd)
      const candidates = this.storage.listWorkspaces().filter(workspace => {
        try { return normalizeCwd(workspace.driverId, workspace.cwd) === target } catch { return false }
      })
      return candidates.length === 1 ? candidates[0] ?? null : null
    } catch {
      return null
    }
  }

  syncWorkspaceProfile(target: Ticket | WorkspaceLocatorInput): Workspace | null {
    if (!isTicket(target)) {
      const workspace = this.storage.getWorkspaceByLocator(target.driverId, target.cwd)
      if (!workspace) return null
      if (workspace.activeProfileTicketId === null) return workspace
      const ticket = this.storage.getTicket(workspace.activeProfileTicketId)
      return ticket ? this.syncWorkspaceProfile(ticket) : workspace
    }
    const ticket = target
    // A reflection audit ticket is a system ticket; it must never bind to a workspace profile pointer.
    if (this.isReflectionTicket(ticket.ticketId)) return null
    if (!ticket.inspector) return null
    const workspace = this.workspaceForTicket(ticket)
    if (!workspace) return null
    const next: Workspace = { ...workspace }
    const at = ticket.finishedAt ?? ticket.updatedAt
    let profileCompleted = false
    let structured: OnboardStructuredResult | null = null

    if (ticket.status === 'open' || ticket.status === 'running') {
      if (next.activeProfileTicketId === null) next.activeProfileTicketId = ticket.ticketId
    } else if (ticket.status === 'blocked') {
      // Only blocked(user_paused) keeps the profile ticket pointer intact; other blockers release it so onboarding can retry.
      if (ticket.blockerCode !== 'user_paused' && next.activeProfileTicketId === ticket.ticketId) {
        next.activeProfileTicketId = null
      }
    } else if (ticket.status === 'done') {
      if (next.activeProfileTicketId === ticket.ticketId) {
        const latest = nonEmptyTrimmed(ticket.latestReply)
        const summary = nonEmptyTrimmed(ticket.resolution?.summary)
        const replyText = latest ?? summary
        structured = parseOnboardStructured(replyText)
        next.activeProfileTicketId = null
        next.onboardedAt = at
        if (structured?.onboardedHead !== undefined) next.onboardedHead = structured.onboardedHead
        const overview = structured?.overview ?? replyText
        if (overview !== null && overview.trim().length > 0) next.overview = overview
        profileCompleted = true
      }
    } else if (ticket.status === 'failed' || ticket.status === 'cancelled') {
      if (next.activeProfileTicketId === ticket.ticketId) next.activeProfileTicketId = null
    }

    const changed = next.activeProfileTicketId !== workspace.activeProfileTicketId
      || next.onboardedAt !== workspace.onboardedAt
      || next.onboardedHead !== workspace.onboardedHead
      || next.overview !== workspace.overview
    if (!changed) return workspace
    next.updatedAt = Math.max(workspace.updatedAt, at)

    let tagUpdates: ExecutorTagUpdate[] = []
    const cognitionEvents: CognitionEventDraft[] = []
    const expectedCognitionVersions: Record<string, number> = {}
    if (profileCompleted) {
      const scope = `project:${workspace.workspaceId}` as const
      const existingActiveTitles = new Set(
        this.storage.listCognitions()
          .filter(cognition => cognition.scope === scope && cognition.status === 'active')
          .map(cognition => cognition.title.trim()),
      )
      const seenTitles = new Set<string>()
      let createdIndex = 0
      for (const draft of structured?.cognitions ?? []) {
        const title = draft.title.trim()
        const body = draft.body.trim()
        if (title.length === 0 || body.length === 0) continue
        if (existingActiveTitles.has(title) || seenTitles.has(title)) continue
        seenTitles.add(title)
        createdIndex += 1
        const cognitionId = `C-ob-${ticket.ticketId}-${createdIndex}`
        cognitionEvents.push({
          cognitionId,
          type: 'cognition.created',
          payload: {
            scope,
            kind: draft.kind,
            status: 'active',
            important: false,
            title,
            body,
          },
          source: 'inspector_onboard',
          sourceRef: ticket.ticketId,
          reason: ONBOARD_COGNITION_REASON,
          at,
        })
        expectedCognitionVersions[cognitionId] = 0
      }
      const seenExecutors = new Set<string>()
      for (const [executorId, tags] of Object.entries(structured?.sessionTags ?? {})) {
        if (seenExecutors.has(executorId)) continue
        const executor = this.storage.getExecutor(executorId)
        if (!executor) continue
        if (!sameWorkspaceCwd(workspace, executor)) continue
        if (executor.mode === 'unfollowed' || executor.archived) continue
        seenExecutors.add(executorId)
        tagUpdates.push({ executorId, tags: [...new Set(tags)], profiledAt: at })
      }
    }

    this.storage.transaction(() => {
      this.storage.updateWorkspace(next)
      if (profileCompleted) {
        // Only auto tags/profiledAt and new inspector_onboard cognitions; posTags/negTags and user entries stay untouched.
        this.storage.commitCognitionBatch({ cognitionEvents, executorTagUpdates: tagUpdates, expectedVersions: expectedCognitionVersions })
      }
    })

    if (profileCompleted) this.notifyOnboardBrief(next, ticket)
    return next
  }

  private notifyOnboardBrief(workspace: Workspace, ticket: Ticket): void {
    const chat = this.deps.chat
    if (!chat) return
    const managed = this.storage.listExecutorsByDriver(workspace.driverId).filter(executor => {
      if (executor.mode === 'unfollowed' || executor.archived) return false
      if (!sameWorkspaceCwd(workspace, executor)) return false
      if (this.isTemporaryInspectorExecutor(executor.executorId)) return false
      return true
    })
    if (managed.length === 0) return
    const lines = [
      '【接管摸底简报】',
      `工作区：${workspace.name}（${workspace.cwd}）`,
      `概览：${workspace.overview ?? '（未提供）'}`,
      '纳管会话：',
      ...managed.map(executor => {
        const tags = executor.tags.length > 0 ? executor.tags.join('、') : '（暂无标签）'
        return `- ${executor.title} [${executor.executorId}]：${tags}`
      }),
    ]
    let pending: Promise<void>
    try {
      pending = chat.notifySystemAlert({ kind: 'other', message: lines.join('\n'), ticketId: ticket.ticketId })
    } catch {
      return
    }
    const tracked = pending.catch(() => {})
    if (this.deps.tasks) this.deps.tasks.track(tracked)
  }

  onTicketSettled(ticket: Ticket): Workspace | null {
    return this.syncWorkspaceProfile(ticket)
  }
}
