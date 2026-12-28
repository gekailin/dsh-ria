import { RiaInvariantError, assertInvariant, normalizeCwd, validateTicketInvariants } from '../rules.ts'
import { MAX_LATEST_REPLY_BYTES, applyTicketEvent, truncateLatestReply } from '../reducers.ts'
import type { LatestReplyPointer } from '../reducers.ts'
import type { AttemptRecord, AttachmentRef, DispatchSpec, Ticket, TicketEvent, TicketEventDraft, TicketResolution } from '../types.ts'
import type { SqliteDatabase } from './db.ts'

interface TicketRow {
  ticket_id: string
  topic_id: string
  goal: string
  acceptance: string | null
  attachments_json: string
  status: Ticket['status']
  version: number
  origin: Ticket['origin']
  driver_id: string
  workspace_cwd: string
  access_mode: Ticket['accessMode']
  inspector: number
  inspector_cleaned_at: number | null
  dispatch_spec_json: string | null
  plan_id: string | null
  plan_notes: string | null
  follows_json: string
  follow_applied_at: number | null
  preferred_executor_id: string | null
  executor_id: string | null
  pending_message_ids_json: string
  background_work_ids_json: string
  retry_note: string | null
  latest_reply: string | null
  resolution_json: string | null
  blocker_code: Ticket['blockerCode']
  blocker_message: string | null
  reviewed_at: number | null
  reviewed_by: Ticket['reviewedBy']
  finished_at: number | null
  created_at: number
  updated_at: number
  attempts_json: string
}

interface TicketEventRow {
  seq: number
  ticket_id: string
  version: number
  type: TicketEvent['type']
  payload: string
  actor: string
  at: number
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (text === null) return fallback
  return JSON.parse(text) as T
}

function stringifyJson(value: unknown): string {
  return JSON.stringify(value)
}

export function decodeTicketRow(row: TicketRow): Ticket {
  return {
    ticketId: row.ticket_id,
    topicId: row.topic_id,
    goal: row.goal,
    acceptance: row.acceptance,
    attachments: parseJson<AttachmentRef[]>(row.attachments_json, []),
    status: row.status,
    version: row.version,
    origin: row.origin,
    driverId: row.driver_id,
    workspaceCwd: row.workspace_cwd,
    accessMode: row.access_mode,
    inspector: row.inspector === 1,
    inspectorCleanedAt: row.inspector_cleaned_at,
    dispatchSpec: parseJson<DispatchSpec | null>(row.dispatch_spec_json, null),
    planId: row.plan_id,
    planNotes: row.plan_notes,
    follows: parseJson<string[]>(row.follows_json, []),
    followAppliedAt: row.follow_applied_at,
    preferredExecutorId: row.preferred_executor_id,
    executorId: row.executor_id,
    pendingMessageIds: parseJson<string[]>(row.pending_message_ids_json, []),
    backgroundWorkIds: parseJson<string[]>(row.background_work_ids_json, []),
    retryNote: row.retry_note,
    latestReply: row.latest_reply,
    resolution: parseJson<TicketResolution | null>(row.resolution_json, null),
    blockerCode: row.blocker_code,
    blockerMessage: row.blocker_message,
    reviewedAt: row.reviewed_at,
    reviewedBy: row.reviewed_by,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    attempts: parseJson<AttemptRecord[]>(row.attempts_json, []),
  }
}

export function decodeTicketEventRow(row: TicketEventRow): TicketEvent {
  return {
    seq: row.seq,
    ticketId: row.ticket_id,
    version: row.version,
    type: row.type,
    payload: JSON.parse(row.payload) as never,
    actor: row.actor,
    at: row.at,
  } as TicketEvent
}

const TICKET_UPSERT_SQL = `
INSERT INTO tickets (
  ticket_id, topic_id, goal, acceptance, attachments_json, status, version, origin,
  driver_id, workspace_cwd, access_mode, inspector, inspector_cleaned_at, dispatch_spec_json,
  plan_id, plan_notes, follows_json, follow_applied_at, preferred_executor_id, executor_id,
  pending_message_ids_json, background_work_ids_json, retry_note, latest_reply, resolution_json,
  blocker_code, blocker_message, reviewed_at, reviewed_by, finished_at, created_at, updated_at, attempts_json
) VALUES (
  ?, ?, ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?, ?, ?, ?
)
ON CONFLICT(ticket_id) DO UPDATE SET
  topic_id = excluded.topic_id,
  goal = excluded.goal,
  acceptance = excluded.acceptance,
  attachments_json = excluded.attachments_json,
  status = excluded.status,
  version = excluded.version,
  origin = excluded.origin,
  driver_id = excluded.driver_id,
  workspace_cwd = excluded.workspace_cwd,
  access_mode = excluded.access_mode,
  inspector = excluded.inspector,
  inspector_cleaned_at = excluded.inspector_cleaned_at,
  dispatch_spec_json = excluded.dispatch_spec_json,
  plan_id = excluded.plan_id,
  plan_notes = excluded.plan_notes,
  follows_json = excluded.follows_json,
  follow_applied_at = excluded.follow_applied_at,
  preferred_executor_id = excluded.preferred_executor_id,
  executor_id = excluded.executor_id,
  pending_message_ids_json = excluded.pending_message_ids_json,
  background_work_ids_json = excluded.background_work_ids_json,
  retry_note = excluded.retry_note,
  latest_reply = excluded.latest_reply,
  resolution_json = excluded.resolution_json,
  blocker_code = excluded.blocker_code,
  blocker_message = excluded.blocker_message,
  reviewed_at = excluded.reviewed_at,
  reviewed_by = excluded.reviewed_by,
  finished_at = excluded.finished_at,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at,
  attempts_json = excluded.attempts_json
`

function ticketParams(ticket: Ticket): Array<string | number | null> {
  return [
    ticket.ticketId,
    ticket.topicId,
    ticket.goal,
    ticket.acceptance,
    stringifyJson(ticket.attachments),
    ticket.status,
    ticket.version,
    ticket.origin,
    ticket.driverId,
    ticket.workspaceCwd,
    ticket.accessMode,
    ticket.inspector ? 1 : 0,
    ticket.inspectorCleanedAt,
    ticket.dispatchSpec === null ? null : stringifyJson(ticket.dispatchSpec),
    ticket.planId,
    ticket.planNotes,
    stringifyJson(ticket.follows),
    ticket.followAppliedAt,
    ticket.preferredExecutorId,
    ticket.executorId,
    stringifyJson(ticket.pendingMessageIds),
    stringifyJson(ticket.backgroundWorkIds),
    ticket.retryNote,
    ticket.latestReply,
    ticket.resolution === null ? null : stringifyJson(ticket.resolution),
    ticket.blockerCode,
    ticket.blockerMessage,
    ticket.reviewedAt,
    ticket.reviewedBy,
    ticket.finishedAt,
    ticket.createdAt,
    ticket.updatedAt,
    stringifyJson(ticket.attempts),
  ]
}

function pointerForDraft(prev: Ticket | null, draft: TicketEventDraft): LatestReplyPointer | null {
  if (draft.type === 'ticket.settled') {
    const attempt = draft.payload.attempt ?? prev?.attempts[prev.attempts.length - 1]
    if (!attempt) return null
    return {
      executorId: attempt.executorId,
      claimedSeq: attempt.claimedSeq ?? null,
      endSeq: draft.payload.endSeq ?? attempt.endSeq ?? null,
    }
  }
  if (draft.type === 'ticket.dispatched') {
    const prevAttempt = prev?.attempts[prev.attempts.length - 1]
    if (!prevAttempt) return null
    return {
      executorId: prevAttempt.executorId,
      claimedSeq: prevAttempt.claimedSeq ?? null,
      endSeq: draft.payload.prevEndSeq ?? prevAttempt.endSeq ?? null,
    }
  }
  return null
}

function sanitizeEventDraft(prev: Ticket | null, draft: TicketEventDraft): TicketEventDraft {
  if (draft.type !== 'ticket.settled' && draft.type !== 'ticket.dispatched') return draft
  const payload = { ...draft.payload }
  if (payload.latestReply !== undefined && payload.latestReply !== null) {
    payload.latestReply = truncateLatestReply(payload.latestReply, MAX_LATEST_REPLY_BYTES, pointerForDraft(prev, draft))
  }
  return { ...draft, payload } as TicketEventDraft
}

export class TicketRepo {
  private readonly db: SqliteDatabase

  constructor(db: SqliteDatabase) {
    this.db = db
  }

  get(ticketId: string): Ticket | null {
    const row = this.db.prepare('SELECT * FROM tickets WHERE ticket_id = ?').get(ticketId) as unknown as TicketRow | undefined
    return row ? decodeTicketRow(row) : null
  }

  require(ticketId: string): Ticket {
    const ticket = this.get(ticketId)
    if (!ticket) throw new RiaInvariantError(`ticket ${ticketId} not found`)
    return ticket
  }

  list(): Ticket[] {
    const rows = this.db.prepare('SELECT * FROM tickets ORDER BY created_at ASC, rowid ASC').all() as unknown as TicketRow[]
    return rows.map(decodeTicketRow)
  }

  listOpenByExecutor(executorId: string): Ticket[] {
    const rows = this.db.prepare(`
      SELECT * FROM tickets WHERE status = 'open' AND executor_id = ?
      ORDER BY created_at ASC, rowid ASC
    `).all(executorId) as unknown as TicketRow[]
    return rows.map(decodeTicketRow)
  }

  listRunningByExecutor(executorId: string): Ticket[] {
    const rows = this.db.prepare(`
      SELECT * FROM tickets WHERE status = 'running' AND executor_id = ?
      ORDER BY created_at ASC, rowid ASC
    `).all(executorId) as unknown as TicketRow[]
    return rows.map(decodeTicketRow)
  }

  listRunning(): Ticket[] {
    const rows = this.db.prepare(`SELECT * FROM tickets WHERE status = 'running' ORDER BY created_at ASC, rowid ASC`).all() as unknown as TicketRow[]
    return rows.map(decodeTicketRow)
  }

  listOpen(): Ticket[] {
    const rows = this.db.prepare(`SELECT * FROM tickets WHERE status = 'open' ORDER BY created_at ASC, rowid ASC`).all() as unknown as TicketRow[]
    return rows.map(decodeTicketRow)
  }

  listOpenWithoutExecutor(): Ticket[] {
    const rows = this.db.prepare(`SELECT * FROM tickets WHERE status = 'open' AND executor_id IS NULL ORDER BY created_at ASC, rowid ASC`).all() as unknown as TicketRow[]
    return rows.map(decodeTicketRow)
  }

  listOpenWithoutExecutorByDriver(driverId: string): Ticket[] {
    const rows = this.db.prepare(`
      SELECT * FROM tickets WHERE status = 'open' AND executor_id IS NULL AND driver_id = ?
      ORDER BY created_at ASC, rowid ASC
    `).all(driverId) as unknown as TicketRow[]
    return rows.map(decodeTicketRow)
  }

  hasActiveForExecutor(executorId: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS hit FROM tickets WHERE executor_id = ? AND status IN ('open', 'running') LIMIT 1
    `).get(executorId) as unknown as { hit: number } | undefined
    return row !== undefined
  }

  listByStatuses(statuses: readonly Ticket['status'][]): Ticket[] {
    if (statuses.length === 0) return []
    const placeholders = statuses.map(() => '?').join(', ')
    const rows = this.db.prepare(`
      SELECT * FROM tickets WHERE status IN (${placeholders}) ORDER BY created_at ASC, rowid ASC
    `).all(...statuses) as unknown as TicketRow[]
    return rows.map(decodeTicketRow)
  }

  listRunningByLocator(driverId: string, workspaceCwd: string, excludeTicketId?: string): Ticket[] {
    const targetCwd = normalizeCwd(driverId, workspaceCwd)
    const rows = excludeTicketId
      ? this.db.prepare(`
          SELECT * FROM tickets
          WHERE status = 'running' AND driver_id = ? AND ticket_id != ? AND executor_id IS NOT NULL
          ORDER BY created_at ASC, rowid ASC
        `).all(driverId, excludeTicketId) as unknown as TicketRow[]
      : this.db.prepare(`
          SELECT * FROM tickets
          WHERE status = 'running' AND driver_id = ? AND executor_id IS NOT NULL
          ORDER BY created_at ASC, rowid ASC
        `).all(driverId) as unknown as TicketRow[]
    return rows
      .map(decodeTicketRow)
      .filter(ticket => normalizeCwd(ticket.driverId, ticket.workspaceCwd) === targetCwd)
  }

  hasTicketsInTopic(topicId: string): boolean {
    const row = this.db.prepare('SELECT 1 AS hit FROM tickets WHERE topic_id = ? LIMIT 1').get(topicId) as unknown as { hit: number } | undefined
    return row !== undefined
  }

  existingTicketIds(ids: readonly string[]): Set<string> {
    if (ids.length === 0) return new Set()
    const unique = [...new Set(ids)]
    const placeholders = unique.map(() => '?').join(', ')
    const rows = this.db.prepare(`
      SELECT ticket_id FROM tickets WHERE ticket_id IN (${placeholders})
    `).all(...unique) as unknown as Array<{ ticket_id: string }>
    return new Set(rows.map(row => row.ticket_id))
  }

  maxUpdatedAt(): number {
    const row = this.db.prepare('SELECT MAX(updated_at) AS max_at FROM tickets').get() as unknown as { max_at: number | null } | undefined
    return row?.max_at ?? 0
  }

  listInspectorUnclean(): Ticket[] {
    const rows = this.db.prepare(`
      SELECT * FROM tickets WHERE inspector = 1 AND inspector_cleaned_at IS NULL
        AND status IN ('done', 'failed', 'cancelled')
      ORDER BY created_at ASC, rowid ASC
    `).all() as unknown as TicketRow[]
    return rows.map(decodeTicketRow)
  }

  listByPlan(planId: string): Ticket[] {
    const rows = this.db.prepare(`
      SELECT * FROM tickets WHERE plan_id = ? ORDER BY created_at ASC, rowid ASC
    `).all(planId) as unknown as TicketRow[]
    return rows.map(decodeTicketRow)
  }

  findLastTopicIdForPlan(planId: string): string | null {
    const row = this.db.prepare(`
      SELECT topic_id FROM tickets WHERE plan_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(planId) as unknown as { topic_id: string } | undefined
    return row?.topic_id ?? null
  }

  allEvents(): TicketEvent[] {
    const rows = this.db.prepare(`
      SELECT seq, ticket_id, version, type, payload, actor, at
      FROM ticket_events ORDER BY seq ASC
    `).all() as unknown as TicketEventRow[]
    return rows.map(decodeTicketEventRow)
  }

  eventsFor(ticketId: string): TicketEvent[] {
    const rows = this.db.prepare(`
      SELECT seq, ticket_id, version, type, payload, actor, at
      FROM ticket_events WHERE ticket_id = ? ORDER BY version ASC
    `).all(ticketId) as unknown as TicketEventRow[]
    return rows.map(decodeTicketEventRow)
  }

  /** Append one event, reduce it, validate and materialize the projection. */
  appendEvent(draft: TicketEventDraft, expectedVersion?: number): Ticket {
    return this.db.transaction(() => {
      const prev = this.get(draft.ticketId)
      if (prev === null) {
        assertInvariant(draft.type === 'ticket.created', `ticket ${draft.ticketId}: first event must be ticket.created`)
        assertInvariant(expectedVersion === undefined || expectedVersion === 0, `ticket ${draft.ticketId}: new ticket expected version must be 0`)
      } else {
        assertInvariant(draft.type !== 'ticket.created', `ticket ${draft.ticketId}: ticket already exists`)
        if (expectedVersion !== undefined) {
          assertInvariant(prev.version === expectedVersion, `ticket ${draft.ticketId}: optimistic version conflict (expected ${expectedVersion}, actual ${prev.version})`)
        }
      }
      const version = prev ? prev.version + 1 : 1
      const safeDraft = sanitizeEventDraft(prev, draft)
      const inserted = this.db.prepare(`
        INSERT INTO ticket_events (ticket_id, version, type, payload, actor, at)
        VALUES (?, ?, ?, ?, ?, ?) RETURNING seq
      `).get(
        safeDraft.ticketId,
        version,
        safeDraft.type,
        stringifyJson(safeDraft.payload),
        safeDraft.actor,
        safeDraft.at,
      ) as unknown as { seq: number }
      const event = { ...safeDraft, seq: Number(inserted.seq), version } as TicketEvent
      const next = applyTicketEvent(prev, event)
      validateTicketInvariants(next)
      this.db.prepare(TICKET_UPSERT_SQL).run(...ticketParams(next))
      if (next.status !== 'open' && next.status !== 'running') {
        this.db.prepare('DELETE FROM pending_dispatches WHERE ticket_id = ?').run(next.ticketId)
      }
      if (next.status === 'done' || next.status === 'failed' || next.status === 'cancelled') {
        this.db.prepare('DELETE FROM continued_questions WHERE ticket_id = ?').run(next.ticketId)
      }
      return next
    })
  }

  putProjection(ticket: Ticket): void {
    this.db.prepare(TICKET_UPSERT_SQL).run(...ticketParams(ticket))
  }

  deleteAllProjections(): void {
    this.db.exec('DELETE FROM tickets')
  }

  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM tickets').get() as unknown as { count: number }
    return Number(row.count)
  }
}
