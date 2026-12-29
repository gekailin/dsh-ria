import { RiaInvariantError } from '../rules.ts'
import type { Executor, ExecutorTagUpdate, ModelRef } from '../types.ts'
import type { SqliteDatabase } from './db.ts'

interface ExecutorRow {
  executor_id: string
  driver_id: string
  title: string
  cwd: string
  mode: Executor['mode']
  sandbox_mode: Executor['sandboxMode']
  permission_preset: string | null
  created_by: Executor['createdBy']
  pos_tags_json: string
  neg_tags_json: string
  tags_json: string
  profiled_at: number | null
  last_observed_seq: number
  model_json: string | null
  archived: number
  created_at: number
  updated_at: number
}

function parseStringArray(text: string): string[] {
  return JSON.parse(text) as string[]
}

function decode(row: ExecutorRow): Executor {
  return {
    executorId: row.executor_id,
    driverId: row.driver_id,
    title: row.title,
    cwd: row.cwd,
    mode: row.mode,
    sandboxMode: row.sandbox_mode,
    permissionPreset: row.permission_preset,
    createdBy: row.created_by,
    posTags: parseStringArray(row.pos_tags_json),
    negTags: parseStringArray(row.neg_tags_json),
    tags: parseStringArray(row.tags_json),
    profiledAt: row.profiled_at,
    lastObservedSeq: row.last_observed_seq,
    model: row.model_json === null ? null : JSON.parse(row.model_json) as ModelRef,
    archived: row.archived === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export type ExecutorMetaPatch = Partial<Pick<Executor, 'title' | 'cwd' | 'sandboxMode' | 'permissionPreset' | 'model' | 'archived'>>

export class ExecutorRepo {
  private readonly db: SqliteDatabase

  constructor(db: SqliteDatabase) {
    this.db = db
  }

  get(executorId: string): Executor | null {
    const row = this.db.prepare('SELECT * FROM executors WHERE executor_id = ?').get(executorId) as unknown as ExecutorRow | undefined
    return row ? decode(row) : null
  }

  require(executorId: string): Executor {
    const executor = this.get(executorId)
    if (!executor) throw new RiaInvariantError(`executor ${executorId} not found`)
    return executor
  }

  list(): Executor[] {
    const rows = this.db.prepare('SELECT * FROM executors ORDER BY created_at ASC, rowid ASC').all() as unknown as ExecutorRow[]
    return rows.map(decode)
  }

  listByDriver(driverId: string): Executor[] {
    const rows = this.db.prepare('SELECT * FROM executors WHERE driver_id = ? ORDER BY created_at ASC, rowid ASC').all(driverId) as unknown as ExecutorRow[]
    return rows.map(decode)
  }

  upsert(executor: Executor): void {
    this.db.prepare(`
      INSERT INTO executors (
        executor_id, driver_id, title, cwd, mode, sandbox_mode, permission_preset,
        created_by, pos_tags_json, neg_tags_json, tags_json, profiled_at,
        last_observed_seq, model_json, archived, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(executor_id) DO UPDATE SET
        driver_id = excluded.driver_id, title = excluded.title, cwd = excluded.cwd,
        mode = excluded.mode, sandbox_mode = excluded.sandbox_mode,
        permission_preset = excluded.permission_preset, created_by = excluded.created_by,
        pos_tags_json = excluded.pos_tags_json, neg_tags_json = excluded.neg_tags_json,
        tags_json = excluded.tags_json, profiled_at = excluded.profiled_at,
        last_observed_seq = excluded.last_observed_seq, model_json = excluded.model_json,
        archived = excluded.archived, updated_at = excluded.updated_at
    `).run(
      executor.executorId,
      executor.driverId,
      executor.title,
      executor.cwd,
      executor.mode,
      executor.sandboxMode,
      executor.permissionPreset,
      executor.createdBy,
      JSON.stringify(executor.posTags),
      JSON.stringify(executor.negTags),
      JSON.stringify(executor.tags),
      executor.profiledAt,
      executor.lastObservedSeq,
      executor.model === null ? null : JSON.stringify(executor.model),
      executor.archived ? 1 : 0,
      executor.createdAt,
      executor.updatedAt,
    )
  }

  /** Non-destructive registration for commitTicketBatch.observeExecutors. */
  observe(executor: Executor): void {
    const existing = this.get(executor.executorId)
    if (!existing) {
      const archived = executor.archived
      const mode = archived ? 'unfollowed' : executor.mode
      this.upsert({ ...executor, mode, archived })
      return
    }
    const archived = existing.archived || executor.archived
    const mode = archived
      ? 'unfollowed'
      : existing.mode === 'unfollowed' || existing.mode === 'dispatch'
        ? existing.mode
        : executor.mode
    this.upsert({
      ...existing,
      driverId: executor.driverId,
      title: executor.title,
      cwd: executor.cwd,
      mode,
      sandboxMode: executor.sandboxMode ?? existing.sandboxMode,
      permissionPreset: executor.permissionPreset ?? existing.permissionPreset,
      createdBy: existing.createdBy,
      posTags: existing.posTags.length > 0 ? existing.posTags : [...executor.posTags],
      negTags: existing.negTags.length > 0 ? existing.negTags : [...executor.negTags],
      tags: existing.tags.length > 0 ? existing.tags : [...executor.tags],
      profiledAt: existing.profiledAt ?? executor.profiledAt,
      lastObservedSeq: Math.max(existing.lastObservedSeq, executor.lastObservedSeq),
      model: executor.model ?? existing.model,
      archived,
      updatedAt: Math.max(existing.updatedAt, executor.updatedAt),
    })
  }

  updateObservedSeq(executorId: string, seq: number, at: number): number {
    const executor = this.require(executorId)
    const next = Math.max(executor.lastObservedSeq, seq)
    if (next !== executor.lastObservedSeq) {
      this.db.prepare('UPDATE executors SET last_observed_seq = ?, updated_at = ? WHERE executor_id = ?').run(next, at, executorId)
    }
    return next
  }

  setMode(executorId: string, mode: Executor['mode'], at: number): Executor {
    const executor = this.require(executorId)
    if (executor.mode !== mode) {
      executor.mode = mode
      executor.updatedAt = at
      this.upsert(executor)
    }
    return executor
  }

  applyMetaPatch(executorId: string, patch: ExecutorMetaPatch, at: number): Executor {
    const executor = this.require(executorId)
    if (patch.title !== undefined) executor.title = patch.title
    if (patch.cwd !== undefined) executor.cwd = patch.cwd
    if (patch.sandboxMode !== undefined) executor.sandboxMode = patch.sandboxMode
    if (patch.permissionPreset !== undefined) executor.permissionPreset = patch.permissionPreset
    if (patch.model !== undefined) executor.model = patch.model
    if (patch.archived !== undefined) executor.archived = patch.archived
    if (patch.archived === true && executor.mode !== 'unfollowed') executor.mode = 'unfollowed'
    executor.updatedAt = at
    this.upsert(executor)
    return executor
  }

  updateTags(update: ExecutorTagUpdate, at: number): Executor {
    const executor = this.require(update.executorId)
    if (update.posTags !== undefined) executor.posTags = [...update.posTags]
    if (update.negTags !== undefined) executor.negTags = [...update.negTags]
    if (update.tags !== undefined) executor.tags = [...update.tags]
    if (update.profiledAt !== undefined) executor.profiledAt = update.profiledAt
    executor.updatedAt = at
    this.upsert(executor)
    return executor
  }

  removeSessionMetadata(executorId: string, at: number): void {
    const executor = this.require(executorId)
    executor.tags = []
    executor.profiledAt = null
    executor.updatedAt = at
    this.upsert(executor)
  }
}
