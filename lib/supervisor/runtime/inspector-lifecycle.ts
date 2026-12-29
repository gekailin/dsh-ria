import type { ExecutorRegistry } from '../../executor/registry.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { Ticket } from '../../storage/types.ts'
import type { ClockPort } from '../ports.ts'
import type { LockManager } from './locks.ts'

export interface InspectorLifecycleDeps {
  storage: SupervisorStorage
  registry: ExecutorRegistry
  clock: ClockPort
  locks: LockManager
  onExecutorArchived?: (driverId: string) => Promise<void>
}

export class InspectorLifecycle {
  private readonly deps: InspectorLifecycleDeps

  constructor(deps: InspectorLifecycleDeps) {
    this.deps = deps
  }

  async cleanupInspector(ticketId: string): Promise<boolean> {
    const initial = this.deps.storage.getTicket(ticketId)
    if (!initial || !initial.inspector || initial.inspectorCleanedAt !== null) return false
    if (initial.status !== 'done' && initial.status !== 'failed' && initial.status !== 'cancelled') return false
    const executorId = initial.attempts[initial.attempts.length - 1]?.executorId ?? null
    if (!executorId) {
      return this.deps.locks.withTicketLock(ticketId, () => {
        const ticket = this.deps.storage.getTicket(ticketId)
        if (!ticket || !ticket.inspector || ticket.inspectorCleanedAt !== null) return false
        if (ticket.status !== 'done' && ticket.status !== 'failed' && ticket.status !== 'cancelled') return false
        const now = Math.max(this.deps.clock.now(), ticket.updatedAt)
        this.deps.storage.appendTicketEvent({
          ticketId,
          type: 'ticket.inspector_cleaned',
          payload: { cleanedAt: now },
          actor: 'system:inspector',
          at: now,
        }, ticket.version)
        return true
      })
    }
    let archivedDriverId: string | null = null
    const cleaned = await this.deps.locks.withTicketLock(ticketId, () => this.deps.locks.withExecutorLock(executorId, async () => {
      const ticket = this.deps.storage.getTicket(ticketId)
      if (!ticket || !ticket.inspector || ticket.inspectorCleanedAt !== null) return false
      if (ticket.status !== 'done' && ticket.status !== 'failed' && ticket.status !== 'cancelled') return false
      if (this.deps.storage.listRunningTicketsForExecutor(executorId).length > 0) return false
      if (this.deps.storage.listOpenTicketsForExecutor(executorId).length > 0) return false
      const executor = this.deps.storage.getExecutor(executorId)
      if (!executor || executor.createdBy !== 'ria') return false
      try {
        await this.deps.registry.archive(executorId, { permanent: true })
      } catch {
        return false
      }
      archivedDriverId = executor.driverId
      const completed = this.deps.storage.transaction(() => {
        const latest = this.deps.storage.getTicket(ticketId)
        const now = Math.max(this.deps.clock.now(), latest?.updatedAt ?? ticket.updatedAt)
        this.deps.storage.applyExecutorMetaPatch(executorId, { archived: true }, now)
        if (!latest || !latest.inspector || latest.inspectorCleanedAt !== null) return false
        if (latest.status !== 'done' && latest.status !== 'failed' && latest.status !== 'cancelled') return false
        this.deps.storage.appendTicketEvent({
          ticketId,
          type: 'ticket.inspector_cleaned',
          payload: { cleanedAt: now },
          actor: 'system:inspector',
          at: now,
        }, latest.version)
        return true
      })
      return completed
    }))
    if (archivedDriverId && this.deps.onExecutorArchived) {
      await this.deps.onExecutorArchived(archivedDriverId).catch(() => {})
    }
    return cleaned
  }

  async onTicketSettled(ticket: Ticket): Promise<boolean> {
    if (!ticket.inspector) return false
    if (ticket.status !== 'done' && ticket.status !== 'failed' && ticket.status !== 'cancelled') return false
    return this.cleanupInspector(ticket.ticketId)
  }

  async cleanupForDriver(driverId: string): Promise<string[]> {
    const cleaned: string[] = []
    for (const ticket of this.deps.storage.listInspectorUncleanTickets()) {
      const executorId = ticket.attempts[ticket.attempts.length - 1]?.executorId ?? null
      if (executorId !== null) {
        const executor = this.deps.storage.getExecutor(executorId)
        if (!executor || executor.driverId !== driverId) continue
      } else if (ticket.driverId !== driverId) {
        continue
      }
      if (await this.cleanupInspector(ticket.ticketId)) cleaned.push(ticket.ticketId)
    }
    return cleaned
  }

  async cleanupAll(): Promise<string[]> {
    const cleaned: string[] = []
    for (const ticket of this.deps.storage.listInspectorUncleanTickets()) {
      if (await this.cleanupInspector(ticket.ticketId)) cleaned.push(ticket.ticketId)
    }
    return cleaned
  }
}
