import { basename } from 'node:path'
import type { ExecutorRegistry } from '../../executor/registry.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import { firstLinePreview } from '../../storage/rules.ts'
import type { Ticket } from '../../storage/types.ts'
import type { ClockPort } from '../ports.ts'
import { ONBOARD_TICKET_MARKER, REFLECTION_TICKET_MARKER } from './markers.ts'

const UNNAMED_WORKSPACE = '（未命名）'

/** Old Inspector sessions used the raw first line of the ticket goal as their title. */
export function isLegacyInspectorSessionTitle(title: string): boolean {
  return title.startsWith(ONBOARD_TICKET_MARKER) || title.startsWith(REFLECTION_TICKET_MARKER)
}

function firstLine(goal: string): string {
  return goal.split(/\r?\n/, 1)[0]?.trim() ?? ''
}

function onboardTargetName(goal: string, targetCwd: string): string {
  const workspaceName = /^-\s*workspaceName:\s*(.*)$/m.exec(goal)?.[1]?.trim() ?? ''
  if (workspaceName.length > 0 && workspaceName !== UNNAMED_WORKSPACE) return workspaceName
  if (targetCwd.length === 0) return ''
  return basename(targetCwd) || targetCwd
}

/**
 * Human-readable title for an Inspector session. Non-Inspector tickets keep
 * firstLinePreview at the call site so user-visible titles never change.
 */
export function inspectorSessionTitle(ticket: Ticket): string {
  const line = firstLine(ticket.goal)
  if (line.startsWith(ONBOARD_TICKET_MARKER)) {
    const mode = /(?:^|\s)mode=(\S+)/.exec(line)?.[1] ?? 'full'
    const targetCwd = /(?:^|\s)cwd=(.*)$/.exec(line)?.[1]?.trim() ?? ''
    const name = onboardTargetName(ticket.goal, targetCwd) || ticket.ticketId
    if (mode === 'sessions_only') return `会话画像 · ${name}`
    if (mode === 'degraded_transcript') return `降级摸底 · ${name}`
    return `摸底 · ${name}`
  }
  if (line.startsWith(REFLECTION_TICKET_MARKER)) {
    const forDate = /(?:^|\s)forDate=(\S+)/.exec(line)?.[1] ?? ''
    return forDate.length > 0 ? `定期反思 · ${forDate}` : '定期反思'
  }
  const summary = firstLinePreview(ticket.goal, 40)
  return `只读巡检 · ${summary.length > 0 ? summary : ticket.ticketId}`
}

export interface InspectorTitleMigrationDeps {
  storage: SupervisorStorage
  registry: ExecutorRegistry
  clock: ClockPort
  onAudit?: (entry: Record<string, unknown>) => void
}

/**
 * Best-effort startup migration for Inspector sessions whose persisted title is
 * still the legacy goal first line. Only titles with the internal markers are
 * touched; user-chosen titles and ordinary executor sessions stay untouched.
 */
export async function migrateLegacyInspectorSessionTitles(
  deps: InspectorTitleMigrationDeps,
): Promise<string[]> {
  const ticketByExecutor = new Map<string, Ticket>()
  for (const ticket of deps.storage.listTickets()) {
    if (!ticket.inspector) continue
    const executorIds = new Set<string>()
    if (ticket.executorId !== null) executorIds.add(ticket.executorId)
    for (const attempt of ticket.attempts) executorIds.add(attempt.executorId)
    for (const executorId of executorIds) {
      const previous = ticketByExecutor.get(executorId)
      if (previous === undefined || ticket.updatedAt >= previous.updatedAt) {
        ticketByExecutor.set(executorId, ticket)
      }
    }
  }
  const migrated: string[] = []
  for (const [executorId, ticket] of ticketByExecutor) {
    const executor = deps.storage.getExecutor(executorId)
    if (executor === null || !isLegacyInspectorSessionTitle(executor.title)) continue
    const title = inspectorSessionTitle(ticket)
    if (title === executor.title) continue
    try {
      await deps.registry.updateSession(executorId, { title })
      deps.storage.applyExecutorMetaPatch(executorId, { title }, deps.clock.now())
      migrated.push(executorId)
    } catch (error) {
      deps.onAudit?.({
        event: 'inspector.title_migration_failed',
        executorId,
        ticketId: ticket.ticketId,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return migrated
}
