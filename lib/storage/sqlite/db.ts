import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { StatementSync } from 'node:sqlite'
import { RiaInvariantError, isAsyncFunction, isThenable } from '../rules.ts'

export const DB_SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS topics (
  topic_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS plans (
  plan_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'paused')),
  notes TEXT NOT NULL,
  status_reason TEXT,
  trigger_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
  ticket_id TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL REFERENCES topics(topic_id),
  goal TEXT NOT NULL,
  acceptance TEXT,
  attachments_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'running', 'blocked', 'done', 'failed', 'cancelled')),
  version INTEGER NOT NULL CHECK (version > 0),
  origin TEXT NOT NULL CHECK (origin IN ('ria', 'observed')),
  driver_id TEXT NOT NULL,
  workspace_cwd TEXT NOT NULL,
  access_mode TEXT NOT NULL CHECK (access_mode IN ('read', 'write')),
  inspector INTEGER NOT NULL CHECK (inspector IN (0, 1)),
  inspector_cleaned_at INTEGER,
  dispatch_spec_json TEXT,
  plan_id TEXT,
  plan_notes TEXT,
  follows_json TEXT NOT NULL,
  follow_applied_at INTEGER,
  preferred_executor_id TEXT,
  executor_id TEXT,
  pending_message_ids_json TEXT NOT NULL,
  background_work_ids_json TEXT NOT NULL,
  retry_note TEXT,
  latest_reply TEXT,
  resolution_json TEXT,
  blocker_code TEXT CHECK (blocker_code IS NULL OR blocker_code IN (
    'user_paused', 'need_clarification', 'choose_executor', 'executor_interrupted',
    'concurrent_write_conflict', 'turn_aborted', 'environment_lost', 'verdict_unavailable'
  )),
  blocker_message TEXT,
  reviewed_at INTEGER,
  reviewed_by TEXT CHECK (reviewed_by IS NULL OR reviewed_by IN ('user', 'auto_thread')),
  finished_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  attempts_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tickets_status_executor_created
  ON tickets(status, executor_id, created_at ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_one_running_per_executor
  ON tickets(executor_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_tickets_executor ON tickets(executor_id);
CREATE INDEX IF NOT EXISTS idx_tickets_plan ON tickets(plan_id);
CREATE INDEX IF NOT EXISTS idx_tickets_topic ON tickets(topic_id);
CREATE INDEX IF NOT EXISTS idx_tickets_inspector
  ON tickets(inspector, inspector_cleaned_at, status);

CREATE TABLE IF NOT EXISTS ticket_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  actor TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE(ticket_id, version)
);

CREATE INDEX IF NOT EXISTS idx_ticket_events_ticket_version
  ON ticket_events(ticket_id, version ASC);

CREATE TRIGGER IF NOT EXISTS ticket_events_no_update
BEFORE UPDATE ON ticket_events
BEGIN
  SELECT RAISE(ABORT, 'ticket_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS ticket_events_no_delete
BEFORE DELETE ON ticket_events
BEGIN
  SELECT RAISE(ABORT, 'ticket_events is append-only');
END;

CREATE TABLE IF NOT EXISTS cognitions (
  cognition_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL CHECK (version > 0),
  scope TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('preference', 'rule', 'fact', 'experience')),
  source TEXT NOT NULL CHECK (source IN ('user', 'inspector_onboard', 'inspector_audit')),
  status TEXT NOT NULL CHECK (status IN ('pending_review', 'active', 'retired')),
  important INTEGER NOT NULL CHECK (important IN (0, 1)),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  replaced_by TEXT REFERENCES cognitions(cognition_id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cognitions_scope_status ON cognitions(scope, status);
CREATE INDEX IF NOT EXISTS idx_cognitions_replaced_by ON cognitions(replaced_by);

CREATE TABLE IF NOT EXISTS cognition_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  cognition_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  source TEXT NOT NULL,
  source_ref TEXT,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE(cognition_id, version)
);

CREATE INDEX IF NOT EXISTS idx_cognition_events_cognition_version
  ON cognition_events(cognition_id, version ASC);

CREATE TRIGGER IF NOT EXISTS cognition_events_no_update
BEFORE UPDATE ON cognition_events
BEGIN
  SELECT RAISE(ABORT, 'cognition_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS cognition_events_no_delete
BEFORE DELETE ON cognition_events
BEGIN
  SELECT RAISE(ABORT, 'cognition_events is append-only');
END;

CREATE TABLE IF NOT EXISTS workspaces (
  workspace_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  driver_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('project', 'temp')),
  active_profile_ticket_id TEXT REFERENCES tickets(ticket_id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  onboarded_at INTEGER,
  onboarded_head TEXT,
  overview TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(driver_id, cwd)
);

CREATE TABLE IF NOT EXISTS executors (
  executor_id TEXT PRIMARY KEY,
  driver_id TEXT NOT NULL,
  title TEXT NOT NULL,
  cwd TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('dispatch', 'observe', 'unfollowed')),
  sandbox_mode TEXT CHECK (sandbox_mode IN ('read-only', 'workspace-write', 'danger-full-access')),
  permission_preset TEXT,
  created_by TEXT NOT NULL CHECK (created_by IN ('user', 'ria')),
  pos_tags_json TEXT NOT NULL,
  neg_tags_json TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  profiled_at INTEGER,
  last_observed_seq INTEGER NOT NULL,
  model_json TEXT,
  archived INTEGER NOT NULL CHECK (archived IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_executors_driver_cwd ON executors(driver_id, cwd);
CREATE INDEX IF NOT EXISTS idx_executors_mode ON executors(mode);

CREATE TABLE IF NOT EXISTS pending_dispatches (
  ticket_id TEXT PRIMARY KEY REFERENCES tickets(ticket_id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  executor_id TEXT NOT NULL,
  dispatch_message_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  commit_seq INTEGER,
  dispatched_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_dispatches_executor ON pending_dispatches(executor_id);

CREATE TABLE IF NOT EXISTS continued_questions (
  call_id TEXT PRIMARY KEY,
  ticket_id TEXT REFERENCES tickets(ticket_id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  executor_id TEXT NOT NULL,
  questions_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_continued_questions_ticket ON continued_questions(ticket_id);
CREATE INDEX IF NOT EXISTS idx_continued_questions_executor ON continued_questions(executor_id);

CREATE TABLE IF NOT EXISTS reflection_runs (
  run_id TEXT PRIMARY KEY,
  for_date TEXT NOT NULL,
  ticket_id TEXT REFERENCES tickets(ticket_id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  error TEXT
);

CREATE INDEX IF NOT EXISTS idx_reflection_runs_for_date ON reflection_runs(for_date);
`

/** Small wrapper over node:sqlite DatabaseSync with strict synchronous transactions. */
export class SqliteDatabase {
  readonly db: DatabaseSync
  private depth = 0
  private savepointCounter = 0

  constructor(filename: string) {
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true })
    this.db = new DatabaseSync(filename)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
    this.db.exec(DB_SCHEMA)
    this.db.exec('PRAGMA foreign_keys = ON;')
  }

  prepare(sql: string): StatementSync {
    return this.db.prepare(sql)
  }

  exec(sql: string): void {
    this.db.exec(sql)
  }

  transaction<T>(fn: () => T): T {
    if (isAsyncFunction(fn)) throw new RiaInvariantError('RiaStorage.transaction() rejects AsyncFunction callbacks')
    const outer = this.depth === 0
    const savepoint = `ria_sp_${++this.savepointCounter}`
    if (outer) this.db.exec('BEGIN IMMEDIATE')
    else this.db.exec(`SAVEPOINT ${savepoint}`)
    this.depth += 1
    let result: T
    try {
      result = fn()
      if (isThenable(result)) {
        throw new RiaInvariantError('RiaStorage.transaction() rejects asynchronous return values')
      }
      if (outer) this.db.exec('COMMIT')
      else this.db.exec(`RELEASE ${savepoint}`)
      this.depth -= 1
      return result
    } catch (error) {
      this.depth -= 1
      try {
        if (outer) this.db.exec('ROLLBACK')
        else this.db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`)
      } catch {
        // Preserve the original failure; the transaction may already have rolled back.
      }
      throw error
    }
  }

  close(): void {
    this.db.close()
  }
}
