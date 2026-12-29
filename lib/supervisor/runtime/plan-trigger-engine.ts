import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { PlanItem, PlanTrigger, Ticket } from '../../storage/types.ts'
import type { ChatOutboundPort, ClockPort, HostSchedulePort } from '../ports.ts'
import type { LockManager } from './locks.ts'

export interface PlanTriggerEngineDeps {
  storage: SupervisorStorage
  locks: LockManager
  clock: ClockPort
  chat: ChatOutboundPort
  hostSchedule?: HostSchedulePort
  getChatSessionId?: () => string | null
  isDriverReady?: (driverId: string) => boolean
  wasMessageDelivered?: (messageId: string) => boolean
  syncPausedPlanSchedule?: (planId: string) => Promise<void>
}

export interface PlanTriggerReconcileResult {
  firedPlanIds: string[]
  degradedPlanIds: string[]
  resumedPlanIds: string[]
}

function terminalStatus(ticket: Ticket): boolean {
  return ticket.status === 'done' || ticket.status === 'failed' || ticket.status === 'cancelled'
}

export class PlanTriggerEngine {
  private readonly deps: PlanTriggerEngineDeps

  constructor(deps: PlanTriggerEngineDeps) {
    this.deps = deps
  }

  private actorSessionId(): string {
    return this.deps.getChatSessionId?.() ?? ''
  }

  private statusSatisfied(trigger: Extract<PlanTrigger, { kind: 'on_tickets' }>, tickets: readonly Ticket[]): boolean {
    if (tickets.length === 0) return false
    const matches = (ticket: Ticket): boolean => trigger.match === 'terminal' ? terminalStatus(ticket) : ticket.status === 'done'
    return trigger.mode === 'all' ? tickets.every(matches) : tickets.some(matches)
  }

  private statusDegraded(trigger: Extract<PlanTrigger, { kind: 'on_tickets' }>, tickets: readonly Ticket[]): boolean {
    if (trigger.match !== 'done') return false
    if (tickets.length === 0) return false
    const isBad = (ticket: Ticket): boolean =>
      ticket.status === 'blocked' || ticket.status === 'failed' || ticket.status === 'cancelled'
    return trigger.mode === 'all' ? tickets.some(isBad) : tickets.every(isBad)
  }

  private async firePlan(planId: string, reason: string, ticketId?: string): Promise<PlanItem | null> {
    const fired = await this.deps.locks.withPlanLock(planId, () => this.deps.storage.transaction(() => {
      const plan = this.deps.storage.getPlan(planId)
      if (!plan || plan.status !== 'active') return null
      if (!plan.trigger || plan.trigger.firedAt !== null) return null
      const at = this.deps.clock.now()
      const next = this.deps.storage.markPlanTriggerFired(planId, at, null, at)
      return next
    }))
    if (!fired) return null
    if (fired.trigger?.kind === 'schedule' && fired.trigger.scheduleId) {
      const scheduleId = fired.trigger.scheduleId
      try {
        await this.deps.hostSchedule?.delete(scheduleId, this.actorSessionId())
      } catch { /* schedule may already be gone */ }
      await this.deps.locks.withPlanLock(fired.planId, () => {
        const current = this.deps.storage.getPlan(fired.planId)
        if (current && current.trigger?.kind === 'schedule' && current.trigger.scheduleId === scheduleId) {
          this.deps.storage.setPlanTrigger(current.planId, { ...current.trigger, scheduleId: null }, this.deps.clock.now())
        }
      })
    }
    try {
      await this.deps.chat.notifyPlanTrigger({ plan: fired, trigger: fired.trigger as PlanTrigger, reason, ticketId })
    } catch { /* notification failure must not roll back firing */ }
    return fired
  }

  async onTicketSettled(ticket: Ticket): Promise<void> {
    const plans = this.deps.storage.listActivePlans()
    for (const plan of plans) {
      if (plan.trigger?.kind !== 'on_tickets' || plan.trigger.firedAt !== null) continue
      if (!plan.trigger.ticketIds.includes(ticket.ticketId)) continue
      const tickets = plan.trigger.ticketIds
        .map(ticketId => this.deps.storage.getTicket(ticketId))
        .filter((item): item is Ticket => item !== null)
      if (this.statusSatisfied(plan.trigger, tickets)) {
        await this.firePlan(plan.planId, 'on_tickets', ticket.ticketId)
      } else if (this.statusDegraded(plan.trigger, tickets)) {
        try {
          await this.deps.chat.notifyPlanWatchDegraded({
            plan,
            ticket,
            reason: `监听工单 ${ticket.ticketId} 进入 ${ticket.status}，计划 ${plan.planId} 未点火`,
          })
        } catch { /* ignore */ }
      }
    }
  }

  async onDriverReady(driverId: string): Promise<void> {
    const plans = this.deps.storage.listActivePlans()
    for (const plan of plans) {
      if (plan.trigger?.kind !== 'on_driver_ready' || plan.trigger.firedAt !== null) continue
      if (plan.trigger.driverId !== driverId) continue
      await this.firePlan(plan.planId, 'on_driver_ready')
    }
  }

  /**
   * Re-evaluate a newly active (or restored) armed plan immediately so a
   * condition that became true while the plan was paused/pending is not lost.
   * Only on_tickets and on_driver_ready can be checked synchronously here.
   */
  async recheckPlan(planId: string): Promise<PlanItem | null> {
    const plan = this.deps.storage.getPlan(planId)
    if (!plan || plan.status !== 'active' || !plan.trigger || plan.trigger.firedAt !== null) return null
    const trigger = plan.trigger
    if (trigger.kind === 'on_tickets') {
      const tickets = trigger.ticketIds
        .map(ticketId => this.deps.storage.getTicket(ticketId))
        .filter((item): item is Ticket => item !== null)
      if (this.statusSatisfied(trigger, tickets)) {
        return this.firePlan(plan.planId, 'on_tickets_recheck')
      }
      if (this.statusDegraded(trigger, tickets)) {
        const degraded = tickets.find(ticket => ticket.status === 'blocked' || ticket.status === 'failed' || ticket.status === 'cancelled')
        if (degraded) {
          try {
            await this.deps.chat.notifyPlanWatchDegraded({
              plan,
              ticket: degraded,
              reason: `计划 ${plan.planId} 激活时监听工单 ${degraded.ticketId} 已进入 ${degraded.status}`,
            })
          } catch { /* ignore */ }
        }
      }
      return null
    }
    if (trigger.kind === 'on_driver_ready' && (this.deps.isDriverReady?.(trigger.driverId) ?? false)) {
      return this.firePlan(plan.planId, 'on_driver_ready_recheck')
    }
    return null
  }

  async syncPausedPlanSchedule(planId: string): Promise<void> {
    await this.deps.locks.withPlanLock(planId, async () => {
      const plan = this.deps.storage.getPlan(planId)
      if (!plan || plan.status !== 'paused' || plan.trigger?.kind !== 'schedule' || !plan.trigger.scheduleId) return
      const scheduleId = plan.trigger.scheduleId
      try {
        await this.deps.hostSchedule?.edit({ id: scheduleId, action: 'update', patch: { active: false } }, this.actorSessionId())
      } catch { /* host schedule may have been deleted; nothing else to do */ }
    })
  }

  async reconcilePlansOnBoot(currentBootId: string): Promise<PlanTriggerReconcileResult> {
    const result: PlanTriggerReconcileResult = { firedPlanIds: [], degradedPlanIds: [], resumedPlanIds: [] }
    for (const plan of this.deps.storage.listPlans()) {
      if (plan.status === 'paused' && plan.trigger?.kind === 'schedule' && plan.trigger.scheduleId) {
        await this.syncPausedPlanSchedule(plan.planId)
      }
    }
    const plans = this.deps.storage.listActivePlans()
    for (const plan of plans) {
      const trigger = plan.trigger
      if (!trigger || trigger.firedAt !== null) {
        // Executable active plan (no trigger or already fired): resume Chat if no open/running/blocked tickets remain.
        const linked = this.deps.storage.listTicketsByPlan(plan.planId)
        const hasNonTerminal = linked.some(ticket =>
          ticket.status === 'open' || ticket.status === 'running' || ticket.status === 'blocked'
        )
        if (!hasNonTerminal) {
          result.resumedPlanIds.push(plan.planId)
          try {
            await this.deps.chat.notifyPlanTrigger({
              plan,
              trigger: trigger ?? null,
              reason: 'boot_resume_executable',
            })
          } catch { /* ignore */ }
        }
        continue
      }
      if (trigger.kind === 'on_boot') {
        if (trigger.armedBootId !== currentBootId) {
          const fired = await this.firePlan(plan.planId, 'on_boot')
          if (fired) result.firedPlanIds.push(fired.planId)
        }
        continue
      }
      if (trigger.kind === 'on_driver_ready') {
        if (this.deps.isDriverReady?.(trigger.driverId) ?? false) {
          const fired = await this.firePlan(plan.planId, 'on_driver_ready')
          if (fired) result.firedPlanIds.push(fired.planId)
        }
        continue
      }
      if (trigger.kind === 'on_tickets') {
        const tickets = trigger.ticketIds
          .map(ticketId => this.deps.storage.getTicket(ticketId))
          .filter((item): item is Ticket => item !== null)
        if (this.statusSatisfied(trigger, tickets)) {
          const fired = await this.firePlan(plan.planId, 'on_tickets_reconcile')
          if (fired) result.firedPlanIds.push(fired.planId)
        } else if (this.statusDegraded(trigger, tickets)) {
          const degradedTicket = tickets.find(ticket => ticket.status === 'blocked' || ticket.status === 'failed' || ticket.status === 'cancelled')
          if (degradedTicket) {
            result.degradedPlanIds.push(plan.planId)
            try {
              await this.deps.chat.notifyPlanWatchDegraded({
                plan,
                ticket: degradedTicket,
                reason: `启动对账发现监听工单 ${degradedTicket.ticketId} 为 ${degradedTicket.status}`,
              })
            } catch { /* ignore */ }
          }
        }
        continue
      }
      if (trigger.kind === 'schedule') {
        if (!trigger.scheduleId || !this.deps.hostSchedule) continue
        let view: Awaited<ReturnType<HostSchedulePort['view']>> = null
        try { view = await this.deps.hostSchedule.view({ id: trigger.scheduleId }) } catch { view = null }
        if (view && view.status === 'ended' && view.lastDelivery) {
          const messageId = view.lastDelivery.messageId
          if (this.deps.wasMessageDelivered?.(messageId) === true) continue
          const fired = await this.deps.locks.withPlanLock(plan.planId, () => this.deps.storage.transaction(() => {
            const current = this.deps.storage.getPlan(plan.planId)
            if (!current || current.status !== 'active' || current.trigger?.kind !== 'schedule') return null
            if (current.trigger.firedAt !== null) return null
            const at = this.deps.clock.now()
            return this.deps.storage.markPlanTriggerFired(plan.planId, at, messageId, at)
          }))
          if (fired) {
            result.firedPlanIds.push(fired.planId)
            try {
              await this.deps.chat.notifyPlanTrigger({ plan: fired, trigger: fired.trigger as PlanTrigger, reason: 'schedule_lost_delivery', ticketId: undefined })
            } catch { /* ignore */ }
          }
        }
      }
    }
    return result
  }

  planDisplayTitle(plan: PlanItem): string {
    const lastTopicId = this.deps.storage.findLastTopicIdForPlan(plan.planId)
    if (lastTopicId) {
      const topic = this.deps.storage.getTopic(lastTopicId)
      if (topic) return topic.title
    }
    const first = plan.notes.split(/\r?\n/).map(line => line.trim()).find(line => line.length > 0)
    return first ? first.slice(0, 80) : '未命名计划'
  }
}
