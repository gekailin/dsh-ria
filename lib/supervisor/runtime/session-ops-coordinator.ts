import type { ExecutorRegistry } from '../../executor/registry.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { RiaSettings } from '../../storage/types.ts'
import { appendDailyLog } from '../../storage/daily-logs.ts'
import { reject, verifyResolvedPreconditions } from '../judge/gate-types.ts'
import type { GateRejectDetails, ResolvedSessionBatch, ResolvedSessionOp } from '../judge/gate-types.ts'
import type { ClockPort } from '../ports.ts'
import type { LockManager } from './locks.ts'
import type { TicketEngine } from './ticket-engine.ts'

export interface SessionOpsCoordinatorDeps {
  storage: SupervisorStorage
  registry: ExecutorRegistry
  locks: LockManager
  engine: Pick<TicketEngine, 'hasOccupancy' | 'runningTicket'>
  clock: ClockPort
  getSettings: () => RiaSettings
  writeAudit?: (entry: Record<string, unknown>) => void
}

export interface SessionOpApplied {
  executorId: string
  action: ResolvedSessionOp['action']
  title: string | null
  model: string | null
  sandboxMode: string | null
  permission: string | null
}

export interface SessionOpsApplySuccess {
  ok: true
  applied: SessionOpApplied[]
}

export type SessionOpsApplyResult = SessionOpsApplySuccess | GateRejectDetails

class CoordinatorReject extends Error {
  readonly details: GateRejectDetails
  constructor(details: GateRejectDetails) {
    super(details.reason)
    this.name = 'CoordinatorReject'
    this.details = details
  }
}

function modelLabel(model: { provider?: string; model?: string; reasoningEffort?: string } | null): string | null {
  if (!model) return null
  if (model.provider && model.model) return `${model.provider}/${model.model}${model.reasoningEffort ? '#' + model.reasoningEffort : ''}`
  return model.model ?? model.provider ?? null
}

/**
 * Applies approved ria_chat_session operations under the executor lock. Every
 * configuration change is preceded by a durable audit entry; busy sessions
 * refuse model/sandbox/permission/compact/archive changes. Title-only updates
 * do not wait for an idle session.
 */
export class SessionOpsCoordinator {
  private readonly deps: SessionOpsCoordinatorDeps
  private readonly writeAudit: (entry: Record<string, unknown>) => void

  constructor(deps: SessionOpsCoordinatorDeps) {
    this.deps = deps
    this.writeAudit = deps.writeAudit ?? (entry => {
      appendDailyLog(
        deps.storage.riaRoot,
        'audit',
        entry,
        deps.clock.now(),
        deps.getSettings().logRetentionDays,
      )
    })
  }

  async apply(batch: ResolvedSessionBatch): Promise<SessionOpsApplyResult> {
    const pre = verifyResolvedPreconditions(this.deps.storage, batch)
    if (pre) return pre
    const applied: SessionOpApplied[] = []
    for (const op of batch.ops) {
      const result = await this.applyOp(op)
      if (!result.ok) return result
      applied.push(result.applied)
    }
    return { ok: true, applied }
  }

  private async applyOp(op: ResolvedSessionOp): Promise<{ ok: true; applied: SessionOpApplied } | GateRejectDetails> {
    return this.deps.locks.withExecutorLock(op.executorId, async () => {
      const pre = verifyResolvedPreconditions(this.deps.storage, op)
      if (pre) return pre
      const executor = this.deps.storage.getExecutor(op.executorId)
      if (!executor) {
        return reject({ code: 'need_user_confirm', reason: `会话 ${op.executorId} 已不存在，请重新确认`, candidates: [op.executorId] })
      }
      if (executor.driverId !== op.driverId) {
        return reject({ code: 'need_user_confirm', reason: `会话 ${op.executorId} 的驱动在裁决期间已变化，请重新确认`, candidates: [op.executorId] })
      }
      if (op.highRisk && !this.deps.getSettings().allowHighRiskSessionOps) {
        return reject({
          code: 'need_user_confirm',
          reason: '高风险会话运维未开启，请先在设置页开启 allowHighRiskSessionOps 后再重新确认',
        })
      }
      const driver = this.deps.registry.getDriver(executor.driverId)
      if (!driver) {
        return reject({ code: 'need_user_confirm', reason: `会话 ${op.executorId} 的驱动 ${executor.driverId} 未注册` })
      }
      if (op.action === 'update' && op.title === null && op.model === null && op.sandboxMode === null && op.permission === null) {
        return reject({ code: 'invalid_intent', reason: 'update 操作没有提供任何可修改字段' })
      }
      const titleOnly = op.action === 'update' && op.title !== null
        && op.model === null && op.sandboxMode === null && op.permission === null
      const requiresIdle = !titleOnly
      if (op.action === 'update' && !driver.updateSession) {
        return reject({ code: 'need_user_confirm', reason: `驱动 ${executor.driverId} 不支持会话配置更新` })
      }
      if (op.action === 'compact' && !driver.compact) {
        return reject({ code: 'need_user_confirm', reason: `驱动 ${executor.driverId} 不支持会话压缩` })
      }
      if (requiresIdle) {
        if (this.deps.engine.hasOccupancy(op.executorId)) {
          return reject({
            code: 'executor_busy',
            reason: `会话 ${op.executorId} 正在执行工单或占用窗口中，不能执行 ${op.action}`,
            ...(this.deps.engine.runningTicket(op.executorId) ? { runningTicketId: this.deps.engine.runningTicket(op.executorId)?.ticketId } : {}),
          })
        }
        let probe: Awaited<ReturnType<ExecutorRegistry['probe']>>
        try { probe = await this.deps.registry.probe(op.executorId) } catch { probe = { status: 'unreachable' } }
        if (probe.status === 'busy') {
          return reject({
            code: 'executor_busy',
            reason: `会话 ${op.executorId} 当前忙，请等待当前回合结束后重试`,
            ...(this.deps.engine.runningTicket(op.executorId) ? { runningTicketId: this.deps.engine.runningTicket(op.executorId)?.ticketId } : {}),
          })
        }
        if (probe.status !== 'idle') {
          return reject({ code: 'need_user_confirm', reason: `会话 ${op.executorId} 当前状态为 ${probe.status}，无法执行 ${op.action}` })
        }
        if (op.action === 'archive') {
          const openIds = this.deps.storage.listOpenTicketsForExecutor(op.executorId).map(ticket => ticket.ticketId)
          if (openIds.length > 0) {
            return reject({
              code: 'executor_busy',
              reason: `会话 ${op.executorId} 仍有排队工单 ${openIds.join('、')}，不能归档`,
            })
          }
        }
      }

      const oldValue = {
        title: executor.title,
        model: modelLabel(executor.model),
        sandboxMode: executor.sandboxMode,
        permissionPreset: executor.permissionPreset,
        mode: executor.mode,
        archived: executor.archived,
      }
      const newValue = {
        ...(op.title !== null ? { title: op.title } : {}),
        ...(op.model !== null ? { model: modelLabel(op.model) } : {}),
        ...(op.sandboxMode !== null ? { sandboxMode: op.sandboxMode } : {}),
        ...(op.permission !== null ? { permissionPreset: op.permission } : {}),
        ...(op.action === 'compact' ? { compact: true } : {}),
        ...(op.action === 'archive' ? { archived: true } : {}),
      }
      try {
        this.writeAudit({
          event: 'session.op',
          action: op.action,
          executorId: op.executorId,
          executorTitle: executor.title,
          driverId: executor.driverId,
          cwd: executor.cwd,
          oldValue,
          newValue,
          ...(op.planId !== null ? { planId: op.planId } : {}),
          reason: op.reason,
          actor: 'ria_chat_session',
          outcome: 'approved',
          highRisk: op.highRisk,
        })
      } catch (error) {
        return reject({
          code: 'need_user_confirm',
          reason: `审计日志写入失败，拒绝执行会话操作：${error instanceof Error ? error.message : String(error)}`,
        })
      }

      try {
        if (op.action === 'update') {
          await this.deps.registry.updateSession(op.executorId, {
            ...(op.title !== null ? { title: op.title } : {}),
            ...(op.model !== null ? { model: op.model } : {}),
            ...(op.sandboxMode !== null ? { sandboxMode: op.sandboxMode } : {}),
            ...(op.permission !== null ? { permission: op.permission } : {}),
          })
        } else if (op.action === 'compact') {
          await this.deps.registry.compact(op.executorId)
        } else if (op.action === 'archive') {
          await this.deps.registry.archive(op.executorId, { permanent: false })
        }
        // Mirror the session configuration immediately inside the executor lock so
        // callers never observe stale storage while waiting for the driver's async
        // meta_changed event (and non-emitting drivers still keep the projection).
        const appliedAt = this.deps.clock.now()
        if (op.action === 'update') {
          this.deps.storage.applyExecutorMetaPatch(op.executorId, {
            ...(op.title !== null ? { title: op.title } : {}),
            ...(op.model !== null ? { model: op.model } : {}),
            ...(op.sandboxMode !== null ? { sandboxMode: op.sandboxMode } : {}),
            ...(op.permission !== null ? { permissionPreset: op.permission } : {}),
          }, appliedAt)
        } else if (op.action === 'archive') {
          this.deps.storage.applyExecutorMetaPatch(op.executorId, { archived: true }, appliedAt)
        }
      } catch (error) {
        return reject({
          code: 'need_user_confirm',
          reason: `会话 ${op.action} 执行失败：${error instanceof Error ? error.message : String(error)}`,
        })
      }
      return {
        ok: true as const,
        applied: {
          executorId: op.executorId,
          action: op.action,
          title: op.title,
          model: op.model?.model ?? null,
          sandboxMode: op.sandboxMode,
          permission: op.permission,
        },
      }
    })
  }
}
