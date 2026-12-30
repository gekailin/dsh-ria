// Format the one-time Chat notice emitted after startup reconciliation.
// The message is intentionally compact: PID/bootId/timing/recovery count plus
// at most a short list of interrupted, cold-deferred, or still-running tickets.

export interface RestartNoticeTicketRef {
  ticketId: string
  status: string
}

export interface RestartNoticeInput {
  pid: number
  bootId: string
  startupMs: number
  recoveredCount: number
  blocked: readonly RestartNoticeTicketRef[]
  /** Blocked tickets that already existed before this boot (not newly interrupted). */
  existingBlocked?: readonly RestartNoticeTicketRef[]
  deferred: readonly RestartNoticeTicketRef[]
  running: readonly RestartNoticeTicketRef[]
}

const MAX_LISTED_TICKETS = 8

interface RankedTicket {
  ref: RestartNoticeTicketRef
  note: string
  priority: number
}

export function formatRestartNotice(input: RestartNoticeInput): string {
  const byId = new Map<string, RankedTicket>()
  const add = (ref: RestartNoticeTicketRef, note: string, priority: number): void => {
    if (ref.ticketId.length === 0 || byId.has(ref.ticketId)) return
    byId.set(ref.ticketId, { ref, note, priority })
  }
  // Deferred wins over blocked/running: a cold-deferred ticket is rendered
  // once with the stronger 'needs confirmation' label.
  for (const ref of input.deferred) add(ref, '待确认（冷日志）', 0)
  for (const ref of input.blocked) add(ref, '重启中断', 1)
  for (const ref of input.existingBlocked ?? []) add(ref, '既有阻塞（待确认）', 2)
  for (const ref of input.running) add(ref, '需关注', 3)
  const tickets = [...byId.values()].sort((left, right) =>
    left.priority - right.priority || left.ref.ticketId.localeCompare(right.ref.ticketId))
  const pid = Number.isSafeInteger(input.pid) && input.pid > 0 ? input.pid : '?'
  const bootId = input.bootId.length > 0 ? input.bootId : 'unknown'
  const startupMs = Number.isFinite(input.startupMs) && input.startupMs >= 0 ? input.startupMs : 0
  const seconds = (startupMs / 1000).toFixed(1)
  const recovered = Number.isSafeInteger(input.recoveredCount) && input.recoveredCount > 0 ? input.recoveredCount : 0
  const headline = `Ria 已重启（PID ${String(pid)}，bootId ${bootId}，启动耗时 ${seconds} s，恢复工单 ${recovered} 张）。`
  if (tickets.length === 0) return `${headline}需关注：无。`
  const shown = tickets.slice(0, MAX_LISTED_TICKETS)
  const items = shown.map(item => `${item.ref.ticketId} [${item.ref.status}] ${item.note}`)
  const extra = tickets.length > shown.length ? `；…另有 ${tickets.length - shown.length} 张` : ''
  return `${headline}需关注（${tickets.length}）：${items.join('；')}${extra}。`
}
