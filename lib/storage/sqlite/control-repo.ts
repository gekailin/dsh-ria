import type {
  ContinuedQuestion,
  PendingDispatch,
  ReflectionRun,
} from '../types.ts'
import type { SqliteDatabase } from './db.ts'

interface PendingRow {
  ticket_id: string
  executor_id: string
  dispatch_message_id: string
  payload_json: string
  commit_seq: number | null
  dispatched_at: number
}

interface ContinuedRow {
  call_id: string
  ticket_id: string | null
  executor_id: string
  questions_json: string
  created_at: number
}

interface ReflectionRow {
  run_id: string
  for_date: string
  ticket_id: string | null
  status: ReflectionRun['status']
  started_at: number
  finished_at: number | null
  error: string | null
}

export class ControlRepo {
  private readonly db: SqliteDatabase

  constructor(db: SqliteDatabase) {
    this.db = db
  }

  putPendingDispatch(pending: PendingDispatch): void {
    this.db.prepare(`
      INSERT INTO pending_dispatches (
        ticket_id, executor_id, dispatch_message_id, payload_json, commit_seq, dispatched_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(ticket_id) DO UPDATE SET
        executor_id = excluded.executor_id,
        dispatch_message_id = excluded.dispatch_message_id,
        payload_json = excluded.payload_json,
        commit_seq = excluded.commit_seq,
        dispatched_at = excluded.dispatched_at
    `).run(
      pending.ticketId,
      pending.executorId,
      pending.dispatchMessageId,
      pending.payloadJson,
      pending.commitSeq,
      pending.dispatchedAt,
    )
  }

  private mapPending(row: PendingRow): PendingDispatch {
    return {
      ticketId: row.ticket_id,
      executorId: row.executor_id,
      dispatchMessageId: row.dispatch_message_id,
      payloadJson: row.payload_json,
      commitSeq: row.commit_seq,
      dispatchedAt: row.dispatched_at,
    }
  }

  getPendingDispatch(ticketId: string): PendingDispatch | null {
    const row = this.db.prepare('SELECT * FROM pending_dispatches WHERE ticket_id = ?').get(ticketId) as unknown as PendingRow | undefined
    return row ? this.mapPending(row) : null
  }

  listPendingDispatches(): PendingDispatch[] {
    const rows = this.db.prepare('SELECT * FROM pending_dispatches ORDER BY dispatched_at ASC, rowid ASC').all() as unknown as PendingRow[]
    return rows.map(row => this.mapPending(row))
  }

  listPendingDispatchesByExecutor(executorId: string): PendingDispatch[] {
    const rows = this.db.prepare('SELECT * FROM pending_dispatches WHERE executor_id = ? ORDER BY dispatched_at ASC, rowid ASC').all(executorId) as unknown as PendingRow[]
    return rows.map(row => this.mapPending(row))
  }

  deletePendingDispatch(ticketId: string): void {
    this.db.prepare('DELETE FROM pending_dispatches WHERE ticket_id = ?').run(ticketId)
  }

  putContinuedQuestion(row: ContinuedQuestion): void {
    this.db.prepare(`
      INSERT INTO continued_questions (call_id, ticket_id, executor_id, questions_json, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(call_id) DO UPDATE SET
        ticket_id = COALESCE(excluded.ticket_id, continued_questions.ticket_id),
        executor_id = excluded.executor_id,
        questions_json = excluded.questions_json
    `).run(row.callId, row.ticketId, row.executorId, row.questionsJson, row.createdAt)
  }

  getContinuedQuestion(callId: string): ContinuedQuestion | null {
    const row = this.db.prepare('SELECT * FROM continued_questions WHERE call_id = ?').get(callId) as unknown as ContinuedRow | undefined
    return row ? this.mapContinued(row) : null
  }

  listContinuedQuestions(): ContinuedQuestion[] {
    const rows = this.db.prepare('SELECT * FROM continued_questions ORDER BY created_at ASC, rowid ASC').all() as unknown as ContinuedRow[]
    return rows.map(row => this.mapContinued(row))
  }

  listContinuedByExecutor(executorId: string): ContinuedQuestion[] {
    const rows = this.db.prepare('SELECT * FROM continued_questions WHERE executor_id = ? ORDER BY created_at ASC, rowid ASC').all(executorId) as unknown as ContinuedRow[]
    return rows.map(row => this.mapContinued(row))
  }

  deleteContinuedQuestion(callId: string): void {
    this.db.prepare('DELETE FROM continued_questions WHERE call_id = ?').run(callId)
  }

  deleteContinuedForTicket(ticketId: string): void {
    this.db.prepare('DELETE FROM continued_questions WHERE ticket_id = ?').run(ticketId)
  }

  backfillContinuedTicketId(executorId: string, ticketId: string): number {
    const result = this.db.prepare(`
      UPDATE continued_questions SET ticket_id = ? WHERE executor_id = ? AND ticket_id IS NULL
    `).run(ticketId, executorId)
    return Number(result.changes)
  }

  private mapContinued(row: ContinuedRow): ContinuedQuestion {
    return {
      callId: row.call_id,
      ticketId: row.ticket_id,
      executorId: row.executor_id,
      questionsJson: row.questions_json,
      createdAt: row.created_at,
    }
  }

  listReflectionRuns(): ReflectionRun[] {
    const rows = this.db.prepare('SELECT * FROM reflection_runs ORDER BY started_at DESC, rowid DESC').all() as unknown as ReflectionRow[]
    return rows.map(row => this.mapReflection(row))
  }

  getReflectionRun(runId: string): ReflectionRun | null {
    const row = this.db.prepare('SELECT * FROM reflection_runs WHERE run_id = ?').get(runId) as unknown as ReflectionRow | undefined
    return row ? this.mapReflection(row) : null
  }

  private mapReflection(row: ReflectionRow): ReflectionRun {
    return {
      runId: row.run_id,
      forDate: row.for_date,
      ticketId: row.ticket_id,
      status: row.status,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      error: row.error,
    }
  }

  putReflectionRun(run: ReflectionRun): void {
    this.db.prepare(`
      INSERT INTO reflection_runs (run_id, for_date, ticket_id, status, started_at, finished_at, error)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        for_date = excluded.for_date, ticket_id = excluded.ticket_id, status = excluded.status,
        started_at = excluded.started_at, finished_at = excluded.finished_at, error = excluded.error
    `).run(run.runId, run.forDate, run.ticketId, run.status, run.startedAt, run.finishedAt, run.error)
  }
}
