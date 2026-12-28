import type { RiaStorage } from '../../storage/storage.ts'
import type { Ticket, Workspace } from '../../storage/types.ts'

export interface WorkspaceLocatorInput {
  driverId: string
  cwd: string
}

function isTicket(value: Ticket | WorkspaceLocatorInput): value is Ticket {
  return 'ticketId' in value
}

/**
 * Keeps workspace profiling pointers/overview in sync without ever touching user-locked
 * rule tags or cognitions. Every transition is idempotent: unchanged rows are not rewritten.
 */
export class WorkspaceProfileSyncer {
  private readonly storage: RiaStorage

  constructor(storage: RiaStorage) {
    this.storage = storage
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
      // blocked(user_paused) and other non-terminal blockers keep the profile ticket pointer intact.
    } else if (ticket.status === 'done') {
      const isCurrent = next.activeProfileTicketId === ticket.ticketId || next.activeProfileTicketId === null
      if (isCurrent) {
        const wasActive = next.activeProfileTicketId === ticket.ticketId
        next.activeProfileTicketId = null
        next.onboardedAt = wasActive ? at : (next.onboardedAt ?? at)
        if (ticket.latestReply && ticket.latestReply.trim().length > 0) next.overview = ticket.latestReply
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
