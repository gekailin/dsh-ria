import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { Ticket, Workspace } from '../../storage/types.ts'
import type { ChatOutboundPort, ClockPort } from '../ports.ts'
import type { TaskTracker } from './locks.ts'

export interface WorkspaceLocatorInput {
  driverId: string
  cwd: string
}

export interface WorkspaceProfileSyncerDeps {
  chat?: ChatOutboundPort
  clock?: ClockPort
  tasks?: TaskTracker
}

function isTicket(value: Ticket | WorkspaceLocatorInput): value is Ticket {
  return 'ticketId' in value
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

  syncWorkspaceProfile(target: Ticket | WorkspaceLocatorInput): Workspace | null {
    if (!isTicket(target)) {
      const workspace = this.storage.getWorkspaceByLocator(target.driverId, target.cwd)
      if (!workspace) return null
      if (workspace.activeProfileTicketId === null) return workspace
      const ticket = this.storage.getTicket(workspace.activeProfileTicketId)
      return ticket ? this.syncWorkspaceProfile(ticket) : workspace
    }
    const ticket = target
    if (!ticket.inspector) return null
    const workspace = this.storage.getWorkspaceByLocator(ticket.driverId, ticket.workspaceCwd)
    if (!workspace) return null
    const next: Workspace = { ...workspace }
    const at = ticket.finishedAt ?? ticket.updatedAt

    if (ticket.status === 'open' || ticket.status === 'running') {
      if (next.activeProfileTicketId === null) next.activeProfileTicketId = ticket.ticketId
    } else if (ticket.status === 'blocked') {
      // Only blocked(user_paused) keeps the profile ticket pointer intact; other blockers release it so onboarding can retry.
      if (ticket.blockerCode !== 'user_paused' && next.activeProfileTicketId === ticket.ticketId) {
        next.activeProfileTicketId = null
      }
    } else if (ticket.status === 'done') {
      if (next.activeProfileTicketId === ticket.ticketId) {
        next.activeProfileTicketId = null
        next.onboardedAt = at
        const reply = ticket.latestReply && ticket.latestReply.trim().length > 0
          ? ticket.latestReply
          : (ticket.resolution?.summary && ticket.resolution.summary.trim().length > 0 ? ticket.resolution.summary : null)
        if (reply !== null) next.overview = reply
      }
    } else if (ticket.status === 'failed' || ticket.status === 'cancelled') {
      if (next.activeProfileTicketId === ticket.ticketId) next.activeProfileTicketId = null
    }

    if (
      next.activeProfileTicketId === workspace.activeProfileTicketId
      && next.onboardedAt === workspace.onboardedAt
      && next.onboardedHead === workspace.onboardedHead
      && next.overview === workspace.overview
    ) {
      return workspace
    }
    next.updatedAt = Math.max(workspace.updatedAt, at)
    this.storage.updateWorkspace(next)
    return next
  }

  onTicketSettled(ticket: Ticket): Workspace | null {
    return this.syncWorkspaceProfile(ticket)
  }
}
