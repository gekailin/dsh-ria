import { normalizeCwd } from './rules.ts'
import type { Executor, Ticket } from './types.ts'

export interface ExecutorBindingIssue {
  blockerCode: 'environment_lost' | 'choose_executor'
  message: string
}

export type ExecutorBindingSubject = Pick<Ticket, 'driverId' | 'workspaceCwd' | 'accessMode'>

export function executorIdentityIssue(subject: ExecutorBindingSubject, executor: Executor | null): ExecutorBindingIssue | null {
  if (!executor) return { blockerCode: 'environment_lost', message: '目标执行者不存在' }
  if (executor.driverId !== subject.driverId) {
    return {
      blockerCode: 'choose_executor',
      message: `执行者驱动 (${executor.driverId}) 与工单驱动 (${subject.driverId}) 不一致`,
    }
  }
  if (executor.archived) return { blockerCode: 'environment_lost', message: '目标执行者已归档' }
  return null
}

export function executorWorkspaceIssue(subject: ExecutorBindingSubject, executor: Executor): ExecutorBindingIssue | null {
  if (normalizeCwd(executor.driverId, executor.cwd) !== normalizeCwd(subject.driverId, subject.workspaceCwd)) {
    return { blockerCode: 'environment_lost', message: '执行者工作目录与工单不一致' }
  }
  if (subject.accessMode === 'write' && executor.sandboxMode === 'read-only') {
    return { blockerCode: 'choose_executor', message: '只读执行者不能承接写工单' }
  }
  return null
}

export function executorBindingIssue(subject: ExecutorBindingSubject, executor: Executor | null): ExecutorBindingIssue | null {
  const identity = executorIdentityIssue(subject, executor)
  if (identity !== null || executor === null) return identity
  return executorWorkspaceIssue(subject, executor)
}
