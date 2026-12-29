import type { ExecutorCapabilities } from '../../executor/types.ts'
import type { Executor, Ticket } from '../../storage/types.ts'
import { executorBindingIssue } from '../../storage/executor-binding.ts'
import type { ExecutorBindingIssue } from '../../storage/executor-binding.ts'

export function executorImageIssue(
  ticket: Pick<Ticket, 'attachments'>,
  capabilities: ExecutorCapabilities | undefined,
): ExecutorBindingIssue | null {
  if (
    ticket.attachments.some(item => item.mime.startsWith('image/'))
    && capabilities?.supportsImages === false
  ) {
    return { blockerCode: 'choose_executor', message: '执行者驱动不支持图片附件' }
  }
  return null
}

export function executorCompatibilityIssue(
  ticket: Pick<Ticket, 'driverId' | 'workspaceCwd' | 'accessMode' | 'attachments'>,
  executor: Executor | null,
  capabilities?: ExecutorCapabilities,
  options?: { requireEnrolled?: boolean },
): ExecutorBindingIssue | null {
  if (options?.requireEnrolled && executor?.mode === 'unfollowed') {
    return { blockerCode: 'choose_executor', message: '执行者已取关' }
  }
  return executorBindingIssue(ticket, executor) ?? executorImageIssue(ticket, capabilities)
}
