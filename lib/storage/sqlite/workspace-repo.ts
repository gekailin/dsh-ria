import { RiaInvariantError, normalizeCwd } from '../rules.ts'
import type { Workspace } from '../types.ts'
import type { SqliteDatabase } from './db.ts'

interface WorkspaceRow {
  workspace_id: string
  name: string
  driver_id: string
  cwd: string
  kind: Workspace['kind']
  active_profile_ticket_id: string | null
  onboarded_at: number | null
  onboarded_head: string | null
  overview: string | null
  created_at: number
  updated_at: number
}

function decode(row: WorkspaceRow): Workspace {
  return {
    workspaceId: row.workspace_id,
    name: row.name,
    driverId: row.driver_id,
    cwd: row.cwd,
    kind: row.kind,
    activeProfileTicketId: row.active_profile_ticket_id,
    onboardedAt: row.onboarded_at,
    onboardedHead: row.onboarded_head,
    overview: row.overview,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export class WorkspaceRepo {
  private readonly db: SqliteDatabase

  constructor(db: SqliteDatabase) {
    this.db = db
  }

  get(workspaceId: string): Workspace | null {
    const row = this.db.prepare('SELECT * FROM workspaces WHERE workspace_id = ?').get(workspaceId) as unknown as WorkspaceRow | undefined
    return row ? decode(row) : null
  }

  getByLocator(driverId: string, cwd: string): Workspace | null {
    const exact = this.db.prepare(`SELECT * FROM workspaces WHERE driver_id = ? AND cwd = ?`).get(driverId, cwd) as unknown as WorkspaceRow | undefined
    if (exact) return decode(exact)
    const target = normalizeCwd(driverId, cwd)
    const rows = this.db.prepare(`SELECT * FROM workspaces WHERE driver_id = ?`).all(driverId) as unknown as WorkspaceRow[]
    for (const row of rows) {
      if (normalizeCwd(driverId, row.cwd) === target) return decode(row)
    }
    return null
  }

  require(workspaceId: string): Workspace {
    const workspace = this.get(workspaceId)
    if (!workspace) throw new RiaInvariantError(`workspace ${workspaceId} not found`)
    return workspace
  }

  list(): Workspace[] {
    const rows = this.db.prepare('SELECT * FROM workspaces ORDER BY created_at ASC, rowid ASC').all() as unknown as WorkspaceRow[]
    return rows.map(decode)
  }

  insert(workspace: Workspace): void {
    this.db.prepare(`
      INSERT INTO workspaces (
        workspace_id, name, driver_id, cwd, kind, active_profile_ticket_id,
        onboarded_at, onboarded_head, overview, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      workspace.workspaceId,
      workspace.name,
      workspace.driverId,
      workspace.cwd,
      workspace.kind,
      workspace.activeProfileTicketId,
      workspace.onboardedAt,
      workspace.onboardedHead,
      workspace.overview,
      workspace.createdAt,
      workspace.updatedAt,
    )
  }

  update(workspace: Workspace): void {
    const result = this.db.prepare(`
      UPDATE workspaces SET name = ?, driver_id = ?, cwd = ?, kind = ?,
        active_profile_ticket_id = ?, onboarded_at = ?, onboarded_head = ?, overview = ?,
        updated_at = ?
      WHERE workspace_id = ?
    `).run(
      workspace.name,
      workspace.driverId,
      workspace.cwd,
      workspace.kind,
      workspace.activeProfileTicketId,
      workspace.onboardedAt,
      workspace.onboardedHead,
      workspace.overview,
      workspace.updatedAt,
      workspace.workspaceId,
    )
    if (Number(result.changes) !== 1) throw new RiaInvariantError(`workspace ${workspace.workspaceId} not found`)
  }
}
