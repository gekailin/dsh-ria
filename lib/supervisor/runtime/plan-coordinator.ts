import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { PlanItem, PlanTrigger, RiaSettings } from '../../storage/types.ts'
import { appendDailyLog } from '../../storage/daily-logs.ts'
import { firstLinePreview } from '../../storage/rules.ts'
import { reject, verifyResolvedPreconditions } from '../judge/gate-types.ts'
import type { GateRejectDetails, ResolvedPlanBatch, ResolvedPlanOp, ResolvedPlanTrigger } from '../judge/gate-types.ts'
import type { ClockPort, HostSchedulePort } from '../ports.ts'
import type { LockManager } from './locks.ts'

export interface PlanCoordinatorDeps {
  storage: SupervisorStorage
  locks: LockManager
  clock: ClockPort
  hostSchedule?: HostSchedulePort
  getChatSessionId: () => string | null
  getSettings: () => RiaSettings
  recheckPlan?: (planId: string) => Promise<unknown>
  writeSupervisorEvent?: (entry: Record<string, unknown>) => void
}

export interface PlanOpApplied {
  planId: string
  action: ResolvedPlanOp['action']
  status: PlanItem['status'] | 'done' | 'cancelled'
  scheduleId: string | null
  rechecked: unknown
}

export interface PlanApplySuccess {
  ok: true
  applied: PlanOpApplied[]
}

export type PlanApplyResult = PlanApplySuccess | GateRejectDetails

class CoordinatorReject extends Error {
  readonly details: GateRejectDetails
  constructor(details: GateRejectDetails) {
    super(details.reason)
    this.name = 'CoordinatorReject'
    this.details = details
  }
}

function toPlanTrigger(trigger: ResolvedPlanTrigger | null, createdScheduleId: string | null): PlanTrigger | null {
  if (!trigger) return null
  switch (trigger.kind) {
    case 'schedule':
      return {
        kind: 'schedule',
        timing: { ...trigger.timing },
        scheduleId: createdScheduleId ?? trigger.scheduleId,
        triggerVersion: trigger.triggerVersion,
        firedAt: trigger.firedAt,
        deliveryMessageId: trigger.deliveryMessageId,
      }
    case 'on_boot':
      return { kind: 'on_boot', armedBootId: trigger.armedBootId, firedAt: null }
    case 'on_tickets':
      return {
        kind: 'on_tickets',
        ticketIds: [...trigger.ticketIds],
        mode: trigger.mode,
        match: trigger.match,
        condition: trigger.condition,
        firedAt: null,
      }
    case 'on_driver_ready':
      return { kind: 'on_driver_ready', driverId: trigger.driverId, firedAt: null }
  }
}

/**
 * Two-phase plan apply: schedule creation / edits are host-side, plan rows are
 * mutated in one synchronous SQLite transaction per plan with read-time
 * precondition checks. A failed transaction compensates a newly created
 * schedule. Terminal plans are deleted and recorded in supervisor-events.
 */
export class PlanCoordinator {
  private readonly deps: PlanCoordinatorDeps
  private readonly writeSupervisorEvent: (entry: Record<string, unknown>) => void

  constructor(deps: PlanCoordinatorDeps) {
    this.deps = deps
    this.writeSupervisorEvent = deps.writeSupervisorEvent ?? (entry => {
      appendDailyLog(
        deps.storage.riaRoot,
        'supervisor-events',
        entry,
        deps.clock.now(),
        deps.getSettings().logRetentionDays,
      )
    })
  }

  async apply(batch: ResolvedPlanBatch): Promise<PlanApplyResult> {
    const pre = verifyResolvedPreconditions(this.deps.storage, batch)
    if (pre) return pre
    const applied: PlanOpApplied[] = []
    for (const op of batch.ops) {
      const result = await this.applyOp(op)
      if (!result.ok) return result
      applied.push(result.applied)
    }
    return { ok: true, applied }
  }

  async applyOp(op: ResolvedPlanOp): Promise<{ ok: true; applied: PlanOpApplied } | GateRejectDetails> {
    return this.deps.locks.withPlanLock(op.planId, async () => {
      const pre = verifyResolvedPreconditions(this.deps.storage, op)
      if (pre) return pre
      if (op.finalize !== null) {
        const inFlight = this.inFlightTicketIds(op.planId)
        if (inFlight.length > 0) {
          return reject({
            code: 'need_user_confirm',
            reason: `计划 ${op.planId} 仍有在途工单 ${inFlight.join('、')}，不能终结，请先等待或停止`,
            candidates: inFlight,
          })
        }
      }
      const chatSessionId = this.deps.getChatSessionId()
      let createdScheduleId: string | null = null
      if (op.scheduleCreate) {
        if (!this.deps.hostSchedule?.create) {
          return reject({ code: 'need_user_confirm', reason: '宿主定时任务能力不可用，无法创建一次性计划触发器' })
        }
        if (!chatSessionId) {
          return reject({ code: 'need_user_confirm', reason: 'Chat 会话尚未配置，无法创建一次性计划触发器' })
        }
        const header = `[RIA_PLAN_SCHEDULE planId=${op.planId} triggerVersion=${op.trigger?.kind === 'schedule' ? op.trigger.triggerVersion : ''}]`
        const prompt = op.scheduleCreate.prompt.includes('[RIA_PLAN_SCHEDULE')
          ? op.scheduleCreate.prompt
          : `${header} ${op.scheduleCreate.prompt}`
        try {
          const created = await this.deps.hostSchedule.create({
            title: op.scheduleCreate.title,
            prompt,
            timing: op.scheduleCreate.timing,
            target: { kind: 'session', sessionId: chatSessionId },
          }, chatSessionId)
          createdScheduleId = created.id
        } catch (error) {
          return reject({
            code: 'need_user_confirm',
            reason: `创建宿主定时任务失败，计划未写入：${error instanceof Error ? error.message : String(error)}`,
          })
        }
      }

      let committed: { plan: PlanItem | null; finalize: 'done' | 'cancelled' | null }
      try {
        committed = this.deps.storage.transaction(() => {
          const preInside = verifyResolvedPreconditions(this.deps.storage, op)
          if (preInside) throw new CoordinatorReject(preInside)
          const current = this.deps.storage.getPlan(op.planId)
          if (op.action === 'create') {
            if (current !== null) {
              throw new CoordinatorReject(reject({ code: 'need_user_confirm', reason: `计划 ${op.planId} 已存在，请重新确认` }))
            }
          } else if (current === null) {
            throw new CoordinatorReject(reject({ code: 'need_user_confirm', reason: `计划 ${op.planId} 已不存在，请重新确认`, candidates: [op.planId] }))
          }
          if (op.finalize !== null) {
            const stillInFlight = this.inFlightTicketIds(op.planId)
            if (stillInFlight.length > 0) {
              throw new CoordinatorReject(reject({
                code: 'need_user_confirm',
                reason: `计划 ${op.planId} 仍有在途工单 ${stillInFlight.join('、')}，不能终结`,
                candidates: stillInFlight,
              }))
            }
            this.deps.storage.deletePlan(op.planId)
            return { plan: null, finalize: op.finalize }
          }
          const at = this.deps.clock.now()
          const item: PlanItem = {
            planId: op.planId,
            status: op.status,
            notes: op.notes,
            statusReason: op.statusReason,
            trigger: toPlanTrigger(op.trigger, createdScheduleId),
            createdAt: current?.createdAt ?? at,
            updatedAt: at,
          }
          if (current === null) this.deps.storage.insertPlan(item)
          else this.deps.storage.updatePlan(item)
          if (op.topicId !== null && op.topicTitle !== null) {
            this.deps.storage.updateTopicTitle(op.topicId, op.topicTitle, at)
          }
          return { plan: item, finalize: null }
        })
      } catch (error) {
        if (createdScheduleId !== null) await this.deleteScheduleBestEffort(createdScheduleId, chatSessionId)
        if (error instanceof CoordinatorReject) return error.details
        return reject({
          code: 'need_user_confirm',
          reason: `计划写入失败，未产生半提交状态：${error instanceof Error ? error.message : String(error)}`,
        })
      }

      const actorSessionId = chatSessionId ?? ''
      if (committed.plan === null) {
        const oldTrigger = op.existingPlan?.trigger ?? null
        const scheduleId = oldTrigger?.kind === 'schedule' ? oldTrigger.scheduleId : null
        if (oldTrigger?.kind === 'schedule' && scheduleId && op.scheduleEdit?.scheduleId !== scheduleId) {
          await this.deleteScheduleBestEffort(scheduleId, chatSessionId)
        }
        try {
          this.writeSupervisorEvent({
            event: 'plan.finalized',
            planId: op.planId,
            outcome: committed.finalize,
            reason: op.statusReason,
            finalNotes: op.notes,
            actor: op.actor,
          })
        } catch { /* logging must not undo a committed plan finalization */ }
      }

      if (op.scheduleEdit) {
        if (op.scheduleEdit.action === 'delete') {
          if (this.deps.hostSchedule) {
            try { await this.deps.hostSchedule.delete(op.scheduleEdit.scheduleId, actorSessionId) } catch { /* best effort */ }
          }
        } else if (this.deps.hostSchedule) {
          try {
            await this.deps.hostSchedule.edit({
              id: op.scheduleEdit.scheduleId,
              action: 'update',
              ...(op.scheduleEdit.patch ? { patch: op.scheduleEdit.patch } : {}),
            }, actorSessionId)
          } catch { /* best effort */ }
        }
      }

      let rechecked: unknown = null
      const armedTrigger = committed.plan?.trigger ?? null
      if (committed.plan !== null
        && committed.plan.status === 'active'
        && armedTrigger !== null
        && armedTrigger.firedAt === null
        && armedTrigger.kind !== 'schedule'
        && this.deps.recheckPlan) {
        try { rechecked = await this.deps.recheckPlan(op.planId) } catch { rechecked = null }
      }
      const plan = committed.plan
      return {
        ok: true as const,
        applied: {
          planId: op.planId,
          action: op.action,
          status: committed.finalize ?? plan?.status ?? 'pending',
          scheduleId: plan?.trigger?.kind === 'schedule' ? plan.trigger.scheduleId : null,
          rechecked,
        },
      }
    })
  }

  private inFlightTicketIds(planId: string): string[] {
    return this.deps.storage.listTicketsByPlan(planId)
      .filter(ticket => ticket.status === 'open' || ticket.status === 'running')
      .map(ticket => ticket.ticketId)
  }

  private async deleteScheduleBestEffort(scheduleId: string, chatSessionId: string | null): Promise<void> {
    if (!this.deps.hostSchedule) return
    try { await this.deps.hostSchedule.delete(scheduleId, chatSessionId ?? '') } catch { /* best effort */ }
  }
}

// ---------------------------------------------------------------------------
// Chat agent/pre-step handler for one-shot schedule plans
// ---------------------------------------------------------------------------

export interface PlanPreStepMessage {
  readonly id: string
  readonly role?: string
  readonly content: readonly unknown[] | string
  readonly source?: unknown
}

export interface PlanPreStepDecision {
  readonly kind: 'reject' | 'enter'
  readonly messages?: readonly PlanPreStepMessage[]
  readonly startsRequestSeries?: true
}

export interface PlanPreStepAgent {
  readonly id?: string
  readonly status?: 'idle' | 'running'
  readonly inbox: {
    readonly nextTurn: readonly PlanPreStepMessage[]
    readonly nextStep: readonly PlanPreStepMessage[]
    remove?(messageId: string): boolean
  }
  wake?(): void
  followup?(message: unknown): unknown
  readonly ctx?: {
    on?(
      event: 'agent/status',
      listener: (payload: { agent?: { id?: string }; status?: string }) => void,
    ): (() => void) | void
  }
}

export interface PlanPreStepPayload {
  readonly agent: PlanPreStepAgent
  readonly messages?: readonly PlanPreStepMessage[]
  readonly turn?: number
  readonly step?: number
  /** Monotonic per-turn wake set owned by the Chat turn state. */
  readonly activeTurnWakePlanIds?: Set<string>
}

export type PlanPreStepNext = () => Promise<PlanPreStepDecision>

export interface PlanPreStepHandlerDeps {
  storage: SupervisorStorage
  locks: LockManager
  clock: ClockPort
  hostSchedule?: HostSchedulePort
  getChatSessionId: () => string | null
  getSettings: () => RiaSettings
  writeSupervisorEvent?: (entry: Record<string, unknown>) => void
}

const PLAN_SCHEDULE_RE = /\[RIA_PLAN_SCHEDULE\s+planId=([^\s\]]+)\s+triggerVersion=(\d+)\]/

function messageText(message: PlanPreStepMessage): string {
  if (typeof message.content === 'string') return message.content
  const parts: string[] = []
  for (const block of message.content) {
    if (block === null || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    if (record.type === 'text' && typeof record.text === 'string') parts.push(record.text)
  }
  return parts.join('\n')
}

function replaceMessageText(message: PlanPreStepMessage, text: string): PlanPreStepMessage {
  return { ...message, content: [{ type: 'text', text }] }
}

function isRuntimeContextMessage(message: PlanPreStepMessage): boolean {
  if (message.source === null || typeof message.source !== 'object') return false
  return (message.source as { kind?: unknown }).kind === 'runtime-context'
}

function planContextTitle(storage: SupervisorStorage, plan: PlanItem): string {
  const topicId = storage.findLastTopicIdForPlan(plan.planId)
  if (topicId !== null) {
    const topic = storage.getTopic(topicId)
    if (topic) return topic.title
  }
  const line = plan.notes.split(/\r?\n/).map(item => item.trim()).find(item => item.length > 0)
  return line ? line.slice(0, 80) : '未命名计划'
}

function renderPlanContext(storage: SupervisorStorage, plan: PlanItem): string {
  const linked = storage.listTicketsByPlan(plan.planId)
  const lines = [
    `[RIA_PLAN_CONTEXT planId=${plan.planId} status=${plan.status}]`,
    `标题：${planContextTitle(storage, plan)}`,
    '计划全文：',
    plan.notes,
    `触发器：${plan.trigger ? JSON.stringify(plan.trigger) : '无'}`,
    '关联工单：',
  ]
  if (linked.length === 0) lines.push('- 暂无')
  for (const ticket of linked) {
    lines.push(`- ${ticket.ticketId} [${ticket.status}] ${firstLinePreview(ticket.goal)}`)
  }
  return lines.join('\n')
}

type PlanMessageOutcome = { kind: 'keep'; message: PlanPreStepMessage } | { kind: 'stale' }

/**
 * Downstream-first agent/pre-step handler for one-shot schedule plans. It never
 * consumes non-plan messages, distinguishes a returnClaims retry from a true
 * duplicate by deliveryMessageId, and fires a plan trigger at most once inside
 * a synchronous SQLite transaction under the plan lock.
 */
export class PlanSchedulePreStepHandler {
  private readonly deps: PlanPreStepHandlerDeps
  private readonly writeSupervisorEvent: (entry: Record<string, unknown>) => void

  constructor(deps: PlanPreStepHandlerDeps) {
    this.deps = deps
    this.writeSupervisorEvent = deps.writeSupervisorEvent ?? (entry => {
      appendDailyLog(
        deps.storage.riaRoot,
        'supervisor-events',
        entry,
        deps.clock.now(),
        deps.getSettings().logRetentionDays,
      )
    })
  }

  async handle(payload: PlanPreStepPayload, next: PlanPreStepNext): Promise<PlanPreStepDecision> {
    const decision = await next()
    if (decision.kind !== 'enter' || !decision.messages) return decision
    const kept: PlanPreStepMessage[] = []
    let strippedStale = false
    let changed = false
    for (const message of decision.messages) {
      const text = messageText(message)
      const match = PLAN_SCHEDULE_RE.exec(text)
      if (!match) {
        kept.push(message)
        continue
      }
      const planId = match[1] ?? ''
      const triggerVersion = Number(match[2])
      const outcome = await this.processPlanMessage(payload, message, planId, triggerVersion)
      if (outcome.kind === 'keep') {
        kept.push(outcome.message)
        changed = true
      } else {
        strippedStale = true
        changed = true
      }
    }
    if (!changed) return decision
    if (strippedStale && kept.every(isRuntimeContextMessage)) {
      this.scheduleQueueWake(payload.agent)
      return { ...decision, messages: [] }
    }
    return { ...decision, messages: kept }
  }

  private async processPlanMessage(
    payload: PlanPreStepPayload,
    message: PlanPreStepMessage,
    planId: string,
    triggerVersion: number,
  ): Promise<PlanMessageOutcome> {
    const result = await this.deps.locks.withPlanLock(planId, () => this.deps.storage.transaction(() => {
      const plan = this.deps.storage.getPlan(planId)
      if (!plan || plan.status !== 'active' || plan.trigger?.kind !== 'schedule') {
        return { kind: 'stale' as const, plan }
      }
      const trigger = plan.trigger
      if (trigger.firedAt !== null) {
        if (trigger.deliveryMessageId === message.id) return { kind: 'retry' as const, plan }
        return { kind: 'stale' as const, plan }
      }
      if (trigger.triggerVersion !== triggerVersion) return { kind: 'stale' as const, plan }
      const at = this.deps.clock.now()
      const fired = this.deps.storage.setPlanTrigger(planId, {
        ...trigger,
        firedAt: at,
        deliveryMessageId: message.id,
      }, at)
      return { kind: 'fired' as const, plan: fired }
    }))

    if (result.kind === 'stale') {
      if (result.plan) await this.cleanupOrphanedSchedule(result.plan)
      return { kind: 'stale' }
    }
    if (result.kind === 'retry') {
      payload.activeTurnWakePlanIds?.add(planId)
      return { kind: 'keep', message: replaceMessageText(message, renderPlanContext(this.deps.storage, result.plan)) }
    }

    payload.activeTurnWakePlanIds?.add(planId)
    try {
      this.writeSupervisorEvent({
        event: 'plan.trigger_fired',
        planId,
        messageId: message.id,
        triggerVersion,
        reason: 'schedule',
      })
    } catch { /* firing already committed; logging must not undo it */ }
    await this.cleanupOrphanedSchedule(result.plan)
    const latest = this.deps.storage.getPlan(planId) ?? result.plan
    return { kind: 'keep', message: replaceMessageText(message, renderPlanContext(this.deps.storage, latest)) }
  }

  private async cleanupOrphanedSchedule(plan: PlanItem): Promise<void> {
    if (plan.trigger?.kind !== 'schedule') return
    const trigger = plan.trigger
    if (trigger.firedAt === null || trigger.scheduleId === null) return
    const scheduleId = trigger.scheduleId
    const chatSessionId = this.deps.getChatSessionId() ?? ''
    if (this.deps.hostSchedule) {
      try { await this.deps.hostSchedule.delete(scheduleId, chatSessionId) } catch { /* best effort */ }
    }
    await this.deps.locks.withPlanLock(plan.planId, () => {
      const current = this.deps.storage.getPlan(plan.planId)
      if (current?.trigger?.kind === 'schedule' && current.trigger.scheduleId === scheduleId) {
        this.deps.storage.setPlanTrigger(plan.planId, { ...current.trigger, scheduleId: null }, this.deps.clock.now())
      }
    })
  }

  private scheduleQueueWake(agent: PlanPreStepAgent): void {
    if (agent.inbox.nextTurn.length === 0 && agent.inbox.nextStep.length === 0) return
    const wakeNow = (): void => {
      if (agent.wake) {
        try { agent.wake() } catch { /* ignore */ }
        return
      }
      const head = agent.inbox.nextStep[0] ?? agent.inbox.nextTurn[0]
      if (!head) return
      try { agent.inbox.remove?.(head.id) } catch { /* ignore */ }
      try {
        const task = agent.followup?.(head)
        if (task !== null && task !== undefined && typeof (task as PromiseLike<unknown>).then === 'function') {
          void Promise.resolve(task).catch(() => undefined)
        }
      } catch { /* ignore */ }
    }
    if (agent.status === 'idle') {
      wakeNow()
      return
    }
    const ctx = agent.ctx
    if (!ctx?.on) return
    let disposed = false
    let off: (() => void) | void
    const listener = (event: { agent?: { id?: string }; status?: string }): void => {
      if (disposed || event.status !== 'idle') return
      if (event.agent?.id !== undefined && agent.id !== undefined && event.agent.id !== agent.id) return
      disposed = true
      if (typeof off === 'function') { try { off() } catch { /* ignore */ } }
      wakeNow()
    }
    const maybeOff = ctx.on('agent/status', listener)
    off = typeof maybeOff === 'function' ? maybeOff : undefined
  }
}
