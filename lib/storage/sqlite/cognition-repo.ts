import { RiaInvariantError, assertInvariant, validateCognitionInvariants } from '../rules.ts'
import { applyCognitionEvent } from '../reducers.ts'
import type { Cognition, CognitionEvent, CognitionEventDraft } from '../types.ts'
import type { SqliteDatabase } from './db.ts'

interface CognitionRow {
  cognition_id: string
  version: number
  scope: Cognition['scope']
  kind: Cognition['kind']
  source: Cognition['source']
  status: Cognition['status']
  important: number
  title: string
  body: string
  replaced_by: string | null
  created_at: number
  updated_at: number
}

interface CognitionEventRow {
  seq: number
  cognition_id: string
  version: number
  type: CognitionEvent['type']
  payload: string
  source: Cognition['source']
  source_ref: string | null
  reason: string
  at: number
}

function decode(row: CognitionRow): Cognition {
  return {
    cognitionId: row.cognition_id,
    version: row.version,
    scope: row.scope,
    kind: row.kind,
    source: row.source,
    status: row.status,
    important: row.important === 1,
    title: row.title,
    body: row.body,
    replacedBy: row.replaced_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function decodeEvent(row: CognitionEventRow): CognitionEvent {
  return {
    seq: row.seq,
    cognitionId: row.cognition_id,
    version: row.version,
    type: row.type,
    payload: JSON.parse(row.payload) as never,
    source: row.source,
    sourceRef: row.source_ref,
    reason: row.reason,
    at: row.at,
  } as CognitionEvent
}

const UPSERT_SQL = `
INSERT INTO cognitions (
  cognition_id, version, scope, kind, source, status, important, title, body,
  replaced_by, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(cognition_id) DO UPDATE SET
  version = excluded.version, scope = excluded.scope, kind = excluded.kind,
  source = excluded.source, status = excluded.status, important = excluded.important,
  title = excluded.title, body = excluded.body, replaced_by = excluded.replaced_by,
  updated_at = excluded.updated_at
`

function params(cognition: Cognition): Array<string | number | null> {
  return [
    cognition.cognitionId,
    cognition.version,
    cognition.scope,
    cognition.kind,
    cognition.source,
    cognition.status,
    cognition.important ? 1 : 0,
    cognition.title,
    cognition.body,
    cognition.replacedBy,
    cognition.createdAt,
    cognition.updatedAt,
  ]
}

export class CognitionRepo {
  private readonly db: SqliteDatabase

  constructor(db: SqliteDatabase) {
    this.db = db
  }

  get(cognitionId: string): Cognition | null {
    const row = this.db.prepare('SELECT * FROM cognitions WHERE cognition_id = ?').get(cognitionId) as unknown as CognitionRow | undefined
    return row ? decode(row) : null
  }

  require(cognitionId: string): Cognition {
    const cognition = this.get(cognitionId)
    if (!cognition) throw new RiaInvariantError(`cognition ${cognitionId} not found`)
    return cognition
  }

  list(): Cognition[] {
    const rows = this.db.prepare('SELECT * FROM cognitions ORDER BY cognition_id ASC').all() as unknown as CognitionRow[]
    return rows.map(decode)
  }

  listActive(): Cognition[] {
    const rows = this.db.prepare(`SELECT * FROM cognitions WHERE status = 'active' ORDER BY cognition_id ASC`).all() as unknown as CognitionRow[]
    return rows.map(decode)
  }

  allEvents(): CognitionEvent[] {
    const rows = this.db.prepare(`
      SELECT seq, cognition_id, version, type, payload, source, source_ref, reason, at
      FROM cognition_events ORDER BY cognition_id ASC, version ASC
    `).all() as unknown as CognitionEventRow[]
    return rows.map(decodeEvent)
  }

  eventsFor(cognitionId: string): CognitionEvent[] {
    const rows = this.db.prepare(`
      SELECT seq, cognition_id, version, type, payload, source, source_ref, reason, at
      FROM cognition_events WHERE cognition_id = ? ORDER BY version ASC
    `).all(cognitionId) as unknown as CognitionEventRow[]
    return rows.map(decodeEvent)
  }

  appendEvent(draft: CognitionEventDraft, expectedVersion?: number): Cognition {
    return this.db.transaction(() => {
      const prev = this.get(draft.cognitionId)
      if (prev === null) {
        assertInvariant(draft.type === 'cognition.created', `cognition ${draft.cognitionId}: first event must be cognition.created`)
        assertInvariant(expectedVersion === undefined || expectedVersion === 0, `cognition ${draft.cognitionId}: new cognition expected version must be 0`)
      } else {
        assertInvariant(draft.type !== 'cognition.created', `cognition ${draft.cognitionId}: cognition already exists`)
        if (expectedVersion !== undefined) {
          assertInvariant(prev.version === expectedVersion, `cognition ${draft.cognitionId}: optimistic version conflict (expected ${expectedVersion}, actual ${prev.version})`)
        }
      }
      const version = prev ? prev.version + 1 : 1
      if (draft.version !== undefined) {
        assertInvariant(draft.version === version, `cognition ${draft.cognitionId}: supplied event version mismatch`)
      }
      const inserted = this.db.prepare(`
        INSERT INTO cognition_events (cognition_id, version, type, payload, source, source_ref, reason, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq
      `).get(
        draft.cognitionId,
        version,
        draft.type,
        JSON.stringify(draft.payload),
        draft.source,
        draft.sourceRef ?? null,
        draft.reason,
        draft.at,
      ) as unknown as { seq: number }
      const event = { ...draft, seq: Number(inserted.seq), version } as CognitionEvent
      const next = applyCognitionEvent(prev, event)
      validateCognitionInvariants(next, event)
      this.db.prepare(UPSERT_SQL).run(...params(next))
      return next
    })
  }

  putProjection(cognition: Cognition): void {
    this.db.prepare(UPSERT_SQL).run(...params(cognition))
  }

  deleteAllProjections(): void {
    this.db.exec('DELETE FROM cognitions')
  }

  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM cognitions').get() as unknown as { count: number }
    return Number(row.count)
  }
}
