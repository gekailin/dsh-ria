import { Buffer } from 'node:buffer'
import { realpathSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import type {
  BlockerCode,
  BlockerOwner,
  Cognition,
  CognitionEvent,
  CognitionEventDraft,
  Executor,
  PlanItem,
  RunningPhase,
  Ticket,
  TicketStatus,
  Workspace,
} from './types.ts'

export class RiaInvariantError extends Error {
  override readonly name = 'RiaInvariantError'
}

function fail(message: string): never {
  throw new RiaInvariantError(message)
}

export function assertInvariant(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message)
}

const BLOCKER_CODES = new Set<string>([
  'user_paused',
  'need_clarification',
  'choose_executor',
  'executor_interrupted',
  'concurrent_write_conflict',
  'turn_aborted',
  'environment_lost',
  'verdict_unavailable',
])

export function isTicketStatus(value: unknown): value is TicketStatus {
  return value === 'open' || value === 'running' || value === 'blocked' || value === 'done' || value === 'failed' || value === 'cancelled'
}

export function isBlockerCode(value: unknown): value is BlockerCode {
  return typeof value === 'string' && BLOCKER_CODES.has(value)
}

export function blockerOwner(code: BlockerCode | null): BlockerOwner | null {
  if (code === null) return null
  return code === 'environment_lost' ? 'environment' : 'user'
}

export function workspaceProfileStatus(workspace: Workspace): 'profiling' | 'ready' | 'unprofiled' {
  if (workspace.activeProfileTicketId !== null) return 'profiling'
  return workspace.onboardedAt !== null ? 'ready' : 'unprofiled'
}

export function driverKindOf(driverId: string): 'dsh' | 'acp' {
  return driverId === 'dsh' || driverId.startsWith('dsh:') ? 'dsh' : 'acp'
}

export function isLocalDriver(driverId: string): boolean {
  return driverId === 'dsh'
}

function stripTrailingSlash(value: string): string {
  if (value.length > 1 && value.endsWith('/')) return value.slice(0, -1)
  return value
}

export function normalizeCwd(driverId: string, cwd: string): string {
  if (driverId === 'dsh') {
    const fallback = resolvePath(cwd)
    try {
      return stripTrailingSlash(realpathSync(fallback))
    } catch {
      return stripTrailingSlash(fallback)
    }
  }
  return normalizeLexicalPath(cwd)
}

/** Pure lexical path normalization for remote drivers; never touches the local filesystem. */
export function normalizeLexicalPath(input: string): string {
  const value = input.trim()
  if (value.length === 0) return '.'
  const absolute = value.startsWith('/')
  const parts = value.split('/')
  const out: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop()
      else if (!absolute) out.push('..')
      continue
    }
    out.push(part)
  }
  if (absolute) return out.length === 0 ? '/' : '/' + out.join('/')
  return out.length === 0 ? '.' : out.join('/')
}

export function currentAttempt(ticket: Ticket): Ticket['attempts'][number] | null {
  if (ticket.status !== 'running') return null
  return ticket.attempts[ticket.attempts.length - 1] ?? null
}

export function isClaimed(ticket: Ticket): boolean {
  return currentAttempt(ticket)?.claimedSeq != null
}

/** Pure derived internal sub-phase of a running ticket (external model stays 6-state). */
export function runningPhase(ticket: Ticket, isVerdictActive = false): RunningPhase | null {
  if (ticket.status !== 'running') return null
  if (!isClaimed(ticket)) return 'unclaimed'
  if (isVerdictActive) return 'verdict'
  if (ticket.pendingMessageIds.length > 0) return 'steering'
  if (ticket.backgroundWorkIds.length > 0) return 'waiting_background'
  return 'executing'
}

/** The current attempt's initial dispatch message while it is still unclaimed. */
export function unclaimedDispatchMessageId(ticket: Ticket): string | null {
  if (ticket.status !== 'running') return null
  const attempt = currentAttempt(ticket)
  if (!attempt || attempt.claimedSeq != null) return null
  return attempt.dispatchMessageId ?? null
}

/** pendingMessageIds that are mid-turn steers, excluding an unclaimed dispatch message. */
export function pendingSteerMessageIds(ticket: Ticket): string[] {
  const dispatchMessageId = unclaimedDispatchMessageId(ticket)
  return ticket.pendingMessageIds.filter(id => id !== dispatchMessageId)
}

/** The executor that owns or last owned this ticket, including blocked/failed terminal records. */
export function ticketExecutorId(ticket: Ticket): string | null {
  return ticket.executorId ?? ticket.attempts[ticket.attempts.length - 1]?.executorId ?? null
}

export function autoRetryCount(ticket: Ticket): number {
  let count = 0
  for (let index = ticket.attempts.length - 1; index >= 0; index -= 1) {
    const attempt = ticket.attempts[index]
    if (!attempt) break
    if (attempt.trigger === 'auto_retry') {
      count += 1
      continue
    }
    if (attempt.trigger === 'reference_delivery') continue
    break
  }
  return count
}

export function deliveredRefKeys(ticket: Ticket): Set<string> {
  const keys = new Set<string>()
  for (let index = ticket.attempts.length - 1; index >= 0; index -= 1) {
    const attempt = ticket.attempts[index]
    if (!attempt) break
    for (const key of attempt.deliveredRefKeys ?? []) keys.add(key)
    if (attempt.trigger === 'ria' || attempt.trigger === 'reopen' || attempt.trigger === 'human_direct') break
  }
  return keys
}

export function isTriggerFired(trigger: NonNullable<PlanItem['trigger']>): boolean {
  return trigger.firedAt != null
}

/** True when a plan's free-form notes mention this ticket id as a standalone token. */
export function planReferencesTicket(plan: Pick<PlanItem, 'notes'> | string, ticketId: string): boolean {
  const id = ticketId.trim().toLowerCase()
  if (id.length === 0) return false
  const notes = typeof plan === 'string' ? plan : plan.notes
  return notes.toLowerCase().split(/[^a-z0-9_-]+/).includes(id)
}

export function hasAppliedFollower(ticketId: string, allTickets: readonly Ticket[]): boolean {
  return allTickets.some(candidate =>
    candidate.followAppliedAt !== null && candidate.follows.includes(ticketId)
  )
}

export function needsReview(ticket: Ticket, allTickets: readonly Ticket[] = []): boolean {
  const reviewable: TicketStatus[] = ['done', 'failed', 'blocked']
  if (!reviewable.includes(ticket.status)) return false
  if (ticket.reviewedAt !== null) return false
  return !hasAppliedFollower(ticket.ticketId, allTickets)
}

export function canReopen(ticket: Ticket, hasAppliedFollow: boolean): boolean {
  if (ticket.status !== 'failed' && ticket.status !== 'cancelled') return false
  return !hasAppliedFollow
}

export function validateTicketInvariants(ticket: Ticket): void {
  assertInvariant(isTicketStatus(ticket.status), `ticket ${ticket.ticketId}: invalid status ${String(ticket.status)}`)
  assertInvariant(ticket.version > 0, `ticket ${ticket.ticketId}: version must be positive`)
  assertInvariant(ticket.attempts.every((attempt, index) => attempt.attemptNo === index + 1), `ticket ${ticket.ticketId}: attempts must be consecutive`)
  assertInvariant(!ticket.follows.includes(ticket.ticketId), `ticket ${ticket.ticketId}: follows must not reference itself`)
  assertInvariant(new Set(ticket.follows).size === ticket.follows.length, `ticket ${ticket.ticketId}: follows must not contain duplicates`)
  assertInvariant((ticket.planId === null) === (ticket.planNotes === null), `ticket ${ticket.ticketId}: planId and planNotes must be paired`)

  if (ticket.status === 'open' || ticket.status === 'running') {
    assertInvariant(ticket.blockerCode === null, `ticket ${ticket.ticketId}: ${ticket.status} must not have blockerCode`)
    assertInvariant(ticket.blockerMessage === null, `ticket ${ticket.ticketId}: ${ticket.status} must not have blockerMessage`)
    assertInvariant(ticket.resolution === null, `ticket ${ticket.ticketId}: ${ticket.status} must not have resolution`)
    assertInvariant(ticket.finishedAt === null, `ticket ${ticket.ticketId}: ${ticket.status} must not have finishedAt`)
    assertInvariant(ticket.reviewedAt === null && ticket.reviewedBy === null, `ticket ${ticket.ticketId}: ${ticket.status} must not be reviewed`)
  }

  assertInvariant((ticket.reviewedAt === null) === (ticket.reviewedBy === null), `ticket ${ticket.ticketId}: reviewedAt and reviewedBy must be paired`)

  if (ticket.status !== 'running') {
    assertInvariant(ticket.backgroundWorkIds.length === 0, `ticket ${ticket.ticketId}: non-running ticket must not have backgroundWorkIds`)
    assertInvariant(ticket.pendingMessageIds.length === 0, `ticket ${ticket.ticketId}: non-running ticket must not have pendingMessageIds`)
    assertInvariant(
      ticket.attempts.every(attempt => attempt.outcome !== 'running'),
      `ticket ${ticket.ticketId}: non-running ticket must not have a running attempt`,
    )
  }

  if (ticket.status === 'running') {
    assertInvariant(ticket.attempts.length > 0, `ticket ${ticket.ticketId}: running ticket requires an attempt`)
    assertInvariant(ticket.executorId !== null, `ticket ${ticket.ticketId}: running ticket requires executorId`)
    const active = currentAttempt(ticket)
    assertInvariant(active !== null && active.outcome === 'running', `ticket ${ticket.ticketId}: current attempt must be running`)
    assertInvariant(active.executorId === ticket.executorId, `ticket ${ticket.ticketId}: current attempt executorId must match ticket.executorId`)
    assertInvariant(
      ticket.attempts.slice(0, -1).every(attempt => attempt.outcome !== 'running'),
      `ticket ${ticket.ticketId}: only the latest attempt may be running`,
    )
  }

  if (ticket.status === 'blocked') {
    assertInvariant(ticket.executorId === null, `ticket ${ticket.ticketId}: blocked ticket must not have executorId`)
    assertInvariant(isBlockerCode(ticket.blockerCode), `ticket ${ticket.ticketId}: blocked ticket requires a valid blockerCode`)
    assertInvariant(ticket.resolution === null, `ticket ${ticket.ticketId}: blocked ticket must not have resolution`)
    assertInvariant(ticket.finishedAt === null, `ticket ${ticket.ticketId}: blocked ticket must not have finishedAt`)
  }

  if (ticket.status === 'done' || ticket.status === 'failed' || ticket.status === 'cancelled') {
    assertInvariant(ticket.executorId === null, `ticket ${ticket.ticketId}: terminal ticket must not have executorId`)
    assertInvariant(ticket.finishedAt != null, `ticket ${ticket.ticketId}: terminal ticket requires finishedAt`)
    assertInvariant(ticket.blockerCode === null, `ticket ${ticket.ticketId}: terminal ticket must not have blockerCode`)
    assertInvariant(ticket.resolution !== null, `ticket ${ticket.ticketId}: terminal ticket requires resolution`)
    assertInvariant(ticket.resolution.outcome === ticket.status, `ticket ${ticket.ticketId}: resolution.outcome must match terminal status`)
  }

  assertInvariant(ticket.createdAt <= ticket.updatedAt, `ticket ${ticket.ticketId}: createdAt must not be after updatedAt`)
  assertInvariant(ticket.inspector || ticket.inspectorCleanedAt === null, `ticket ${ticket.ticketId}: inspectorCleanedAt requires inspector`)
}

export function validatePlanItem(plan: PlanItem, existingTicketIds?: ReadonlySet<string>): void {
  assertInvariant(plan.notes.trim().length > 0, `plan ${plan.planId}: notes must not be empty`)
  assertInvariant(plan.status === 'pending' || plan.status === 'active' || plan.status === 'paused', `plan ${plan.planId}: invalid status`)
  assertInvariant(plan.createdAt <= plan.updatedAt, `plan ${plan.planId}: createdAt must not be after updatedAt`)
  if (plan.status === 'pending') {
    assertInvariant(plan.trigger == null, `plan ${plan.planId}: pending plan must not have trigger`)
    assertInvariant(plan.statusReason == null, `plan ${plan.planId}: pending plan must not have statusReason`)
  }
  if (plan.status === 'active') {
    assertInvariant(plan.statusReason == null, `plan ${plan.planId}: active plan must not have statusReason`)
  }
  if (plan.trigger?.kind === 'on_tickets') {
    assertInvariant(plan.trigger.ticketIds.length > 0, `plan ${plan.planId}: on_tickets requires ticketIds`)
    assertInvariant(new Set(plan.trigger.ticketIds).size === plan.trigger.ticketIds.length, `plan ${plan.planId}: on_tickets ticketIds must not contain duplicates`)
    assertInvariant(plan.trigger.mode === 'all' || plan.trigger.mode === 'any', `plan ${plan.planId}: invalid on_tickets mode`)
    assertInvariant(plan.trigger.match === 'done' || plan.trigger.match === 'terminal', `plan ${plan.planId}: invalid on_tickets match`)
    if (existingTicketIds) {
      for (const ticketId of plan.trigger.ticketIds) {
        assertInvariant(existingTicketIds.has(ticketId), `plan ${plan.planId}: on_tickets references unknown ticket ${ticketId}`)
      }
    }
  } else if (plan.trigger?.kind === 'on_boot') {
    assertInvariant(plan.trigger.armedBootId.trim().length > 0, `plan ${plan.planId}: on_boot requires armedBootId`)
  } else if (plan.trigger?.kind === 'on_driver_ready') {
    assertInvariant(plan.trigger.driverId.trim().length > 0, `plan ${plan.planId}: on_driver_ready requires driverId`)
  } else if (plan.trigger?.kind === 'schedule') {
    assertInvariant(Number.isInteger(plan.trigger.triggerVersion) && plan.trigger.triggerVersion >= 1, `plan ${plan.planId}: schedule requires positive triggerVersion`)
  }
}

const COGNITION_SCOPES = new Set(['global', 'user'])
const COGNITION_KINDS = new Set(['preference', 'rule', 'fact', 'experience'])
const COGNITION_SOURCES = new Set(['user', 'inspector_onboard', 'inspector_audit'])
const COGNITION_STATUSES = new Set(['pending_review', 'active', 'retired'])

export function isValidCognitionScope(scope: string): boolean {
  return COGNITION_SCOPES.has(scope) || /^project:.+/.test(scope)
}

export function validateCognitionInvariants(
  cognition: Cognition,
  event?: CognitionEvent | CognitionEventDraft,
): void {
  assertInvariant(isValidCognitionScope(cognition.scope), `cognition ${cognition.cognitionId}: invalid scope ${cognition.scope}`)
  assertInvariant(COGNITION_KINDS.has(cognition.kind), `cognition ${cognition.cognitionId}: invalid kind ${cognition.kind}`)
  assertInvariant(COGNITION_SOURCES.has(cognition.source), `cognition ${cognition.cognitionId}: invalid source ${cognition.source}`)
  assertInvariant(COGNITION_STATUSES.has(cognition.status), `cognition ${cognition.cognitionId}: invalid status ${cognition.status}`)
  assertInvariant(cognition.version > 0, `cognition ${cognition.cognitionId}: version must be positive`)
  assertInvariant(cognition.title.trim().length > 0, `cognition ${cognition.cognitionId}: title must not be empty`)
  assertInvariant(cognition.body.trim().length > 0, `cognition ${cognition.cognitionId}: body must not be empty`)
  assertInvariant(cognition.createdAt <= cognition.updatedAt, `cognition ${cognition.cognitionId}: createdAt must not be after updatedAt`)
  if (cognition.replacedBy !== null) {
    assertInvariant(cognition.status === 'retired', `cognition ${cognition.cognitionId}: replacedBy requires retired`)
    assertInvariant(cognition.replacedBy !== cognition.cognitionId, `cognition ${cognition.cognitionId}: replacedBy must not reference itself`)
  }
  if (!event) return
  assertInvariant(event.cognitionId === cognition.cognitionId, `cognition ${cognition.cognitionId}: event id mismatch`)
  assertInvariant(event.reason.trim().length > 0, `cognition ${cognition.cognitionId}: event reason must not be empty`)
  if (event.type === 'cognition.approved') {
    assertInvariant(event.source === 'user', `cognition ${cognition.cognitionId}: only user can approve`)
  }
  const mutating = event.type === 'cognition.updated' || event.type === 'cognition.merged' || event.type === 'cognition.retired'
  if (mutating && event.source !== 'user' && cognition.source === 'user') {
    fail(`cognition ${cognition.cognitionId}: non-user source cannot mutate a user cognition`)
  }
  if (event.type !== 'cognition.retired' && cognition.important && event.source !== 'user') {
    fail(`cognition ${cognition.cognitionId}: only user can set important`)
  }
}

export function hasActiveTickets(tickets: readonly Ticket[], executorId: string): boolean {
  return tickets.some(ticket =>
    ticket.executorId === executorId && (ticket.status === 'open' || ticket.status === 'running')
  )
}

export function executorIsEligibleForDispatch(executor: Executor): boolean {
  return executor.mode === 'dispatch' && !executor.archived
}

export function executorIsEnrolledAndActive(executor: Executor): boolean {
  return executor.mode !== 'unfollowed' && !executor.archived
}

export function firstLinePreview(text: string, maxLength = 80): string {
  const first = text.split(/\r?\n/).find(line => line.trim().length > 0)?.trim() ?? ''
  return first.length > maxLength ? first.slice(0, maxLength) : first
}

export function truncateUtf8(text: string, maxBytes: number): string {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let result = ''
  let used = 0
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (used + size > maxBytes) break
    result += ch
    used += size
  }
  return result
}

export function isThenable(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === 'object' || typeof value === 'function') && typeof (value as { then?: unknown }).then === 'function'
}

export function isAsyncFunction(fn: unknown): boolean {
  if (typeof fn !== 'function') return false
  return Object.prototype.toString.call(fn) === '[object AsyncFunction]' || fn.constructor.name === 'AsyncFunction'
}
