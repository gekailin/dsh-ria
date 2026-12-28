import { RiaInvariantError } from '../rules.ts'
import type { PlanItem, PlanStatus, PlanTrigger } from '../types.ts'
import type { SqliteDatabase } from './db.ts'

interface PlanRow {
  plan_id: string
  status: PlanStatus
  notes: string
  status_reason: string | null
  trigger_json: string | null
  created_at: number
  updated_at: number
}

function decode(row: PlanRow): PlanItem {
  return {
    planId: row.plan_id,
    status: row.status,
    notes: row.notes,
    statusReason: row.status_reason,
    trigger: row.trigger_json === null ? null : JSON.parse(row.trigger_json) as PlanTrigger,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function encodeTrigger(trigger: PlanItem['trigger']): string | null {
  return trigger == null ? null : JSON.stringify(trigger)
}

function assertTriggerMonotonic(
  planId: string,
  previous: PlanTrigger | null | undefined,
  next: PlanTrigger | null | undefined,
): void {
  if (!previous || previous.firedAt == null) return
  if (next == null) return
  if (next.kind !== previous.kind) {
    throw new RiaInvariantError(`plan ${planId}: cannot replace a fired ${previous.kind} trigger with ${next.kind}`)
  }
  if (next.firedAt == null || next.firedAt !== previous.firedAt) {
    throw new RiaInvariantError(`plan ${planId}: fired trigger cannot be re-armed or have firedAt modified`)
  }
}

export class PlanRepo {
  private readonly db: SqliteDatabase

  constructor(db: SqliteDatabase) {
    this.db = db
  }

  get(planId: string): PlanItem | null {
    const row = this.db.prepare('SELECT * FROM plans WHERE plan_id = ?').get(planId) as unknown as PlanRow | undefined
    return row ? decode(row) : null
  }

  require(planId: string): PlanItem {
    const plan = this.get(planId)
    if (!plan) throw new RiaInvariantError(`plan ${planId} not found`)
    return plan
  }

  list(): PlanItem[] {
    const rows = this.db.prepare('SELECT * FROM plans ORDER BY created_at ASC, rowid ASC').all() as unknown as PlanRow[]
    return rows.map(decode)
  }

  listActive(): PlanItem[] {
    const rows = this.db.prepare(`SELECT * FROM plans WHERE status = 'active' ORDER BY created_at ASC, rowid ASC`).all() as unknown as PlanRow[]
    return rows.map(decode)
  }

  insert(plan: PlanItem): void {
    this.db.prepare(`
      INSERT INTO plans (plan_id, status, notes, status_reason, trigger_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(plan.planId, plan.status, plan.notes, plan.statusReason ?? null, encodeTrigger(plan.trigger), plan.createdAt, plan.updatedAt)
  }

  update(plan: PlanItem): void {
    const existing = this.require(plan.planId)
    assertTriggerMonotonic(plan.planId, existing.trigger, plan.trigger)
    const result = this.db.prepare(`
      UPDATE plans SET status = ?, notes = ?, status_reason = ?, trigger_json = ?, updated_at = ?
      WHERE plan_id = ?
    `).run(plan.status, plan.notes, plan.statusReason ?? null, encodeTrigger(plan.trigger), plan.updatedAt, plan.planId)
    if (Number(result.changes) !== 1) throw new RiaInvariantError(`plan ${plan.planId} not found`)
  }

  delete(planId: string): void {
    this.db.prepare('DELETE FROM plans WHERE plan_id = ?').run(planId)
  }

  setStatus(planId: string, status: PlanStatus, statusReason: string | null, at: number): PlanItem {
    const plan = this.require(planId)
    plan.status = status
    plan.statusReason = statusReason
    plan.updatedAt = at
    this.update(plan)
    return plan
  }

  setTrigger(planId: string, trigger: PlanTrigger | null | undefined, at: number): PlanItem {
    const plan = this.require(planId)
    const normalized = trigger ?? null
    assertTriggerMonotonic(planId, plan.trigger, normalized)
    plan.trigger = normalized
    plan.updatedAt = at
    this.update(plan)
    return plan
  }

  markTriggerFired(planId: string, firedAt: number, deliveryMessageId: string | null, at: number): PlanItem {
    const plan = this.require(planId)
    const trigger = plan.trigger
    if (trigger == null) throw new RiaInvariantError(`plan ${planId}: trigger is not configured`)
    if (trigger.firedAt !== null) throw new RiaInvariantError(`plan ${planId}: trigger already fired`)
    if (trigger.kind === 'schedule') {
      plan.trigger = { ...trigger, firedAt, deliveryMessageId }
    } else {
      plan.trigger = { ...trigger, firedAt }
    }
    plan.updatedAt = at
    this.update(plan)
    return plan
  }

  /** Freeze active plans related to the given tickets in the current transaction. */
  pauseActivePlansForTickets(ticketIds: readonly string[], at: number, reason = 'user_paused'): string[] {
    if (ticketIds.length === 0) return []
    const placeholders = ticketIds.map(() => '?').join(', ')
    const rows = this.db.prepare(`
      SELECT DISTINCT plan_id FROM tickets
      WHERE ticket_id IN (${placeholders}) AND plan_id IS NOT NULL
    `).all(...ticketIds) as unknown as Array<{ plan_id: string }>
    const paused: string[] = []
    for (const row of rows) {
      const plan = this.get(row.plan_id)
      if (!plan || plan.status !== 'active') continue
      plan.status = 'paused'
      plan.statusReason = reason
      plan.updatedAt = at
      this.update(plan)
      paused.push(plan.planId)
    }
    return paused
  }

  /** Pause active plans that have no open/running tickets and are currently executing. */
  pauseExecutingActivePlans(at: number, reason = 'user_paused'): string[] {
    const plans = this.listActive()
    const paused: string[] = []
    for (const plan of plans) {
      if (plan.trigger != null && plan.trigger.firedAt === null) continue
      plan.status = 'paused'
      plan.statusReason = reason
      plan.updatedAt = at
      this.update(plan)
      paused.push(plan.planId)
    }
    return paused
  }
}
