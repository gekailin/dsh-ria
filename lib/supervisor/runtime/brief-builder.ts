import type { Cognition, Ticket, Workspace } from '../../storage/types.ts'
import { currentAttempt, isClaimed } from '../../storage/rules.ts'
import { buildReferenceCatalog, collectAvailableReferences } from './question-reference-policy.ts'

export interface BuildDispatchBriefInput {
  ticket: Ticket
  workspace?: Workspace | null
  executorId?: string | null
  cognitions: readonly Cognition[]
  followers?: readonly Ticket[]
  allTickets?: readonly Ticket[]
  concurrentPeers?: readonly Ticket[]
  sharedWorkspace?: boolean
  followsTickets?: readonly Ticket[]
  transcripts?: Readonly<Record<string, string>>
  followsContext?: string
  retryMode?: 'full' | 'in_slot_transient' | 'blocked_resume'
}

export interface BuildFollowsContextInput {
  ticket: Ticket
  tickets: readonly Ticket[]
  executorId?: string | null
  transcripts?: Readonly<Record<string, string>>
  maxHops?: number
}

function formatTime(at: number): string {
  const iso = new Date(at).toISOString()
  return iso.slice(0, 16).replace('T', ' ')
}

function clip(text: string, max = 1200): string {
  if (text.length <= max) return text
  return text.slice(0, max) + '…'
}

const RESUME_NOTE_MAX = 200
// Generic continuation notes add no information beyond the short resume line
// itself; Chat often forwards the user's "继续" as retryNote.
const PURE_CONTINUATION_NOTE = /^(?:请)?(?:继续(?:吧|一下|执行|完成)?\s*(?:(?:刚才|当前|之前|原来|上述|这个|该)(?:的)?(?:任务|工作)|工单\s*[A-Za-z0-9_-]+)?|(?:please\s+)?(?:continue|resume)(?:\s+(?:the\s+)?(?:task|work))?)[。.!！~～\s]*$/i

function buildBlockedResumeBrief(ticket: Ticket): string {
  const note = (ticket.retryNote ?? '').replace(/\s+/g, ' ').trim()
  if (note.length === 0 || PURE_CONTINUATION_NOTE.test(note)) return '继续刚才的任务'
  const shortNote = note.length > RESUME_NOTE_MAX ? note.slice(0, RESUME_NOTE_MAX) + '…' : note
  return `继续刚才的任务
补充：${shortNote}`
}

function summarizeTicket(ticket: Ticket): string {
  const reply = ticket.latestReply ?? ticket.resolution?.summary ?? ticket.resolution?.reason ?? ''
  return `[${ticket.ticketId}] ${ticket.status}：${clip(ticket.goal, 240)}${reply ? ` — ${clip(reply, 600)}` : ''}`
}

function executorOfAttempt(ticket: Ticket): string | null {
  const last = ticket.attempts[ticket.attempts.length - 1]
  return last?.executorId ?? null
}

export function buildFollowsContext(input: BuildFollowsContextInput): string {
  const byId = new Map<string, Ticket>(input.tickets.map(ticket => [ticket.ticketId, ticket]))
  const lines: string[] = []
  const directIds = new Set(input.ticket.follows)
  for (const upstreamId of input.ticket.follows) {
    const upstream = byId.get(upstreamId)
    if (!upstream) continue
    const targetExecutor = input.executorId ?? null
    const upstreamExecutor = executorOfAttempt(upstream)
    const crossExecutor = targetExecutor !== null && upstreamExecutor !== null && targetExecutor !== upstreamExecutor
    lines.push(`- ${summarizeTicket(upstream)}`)
    if (crossExecutor) {
      lines.push('  跨执行者交接：以下是直接上游的详细结论。')
      const reply = upstream.latestReply ?? upstream.resolution?.summary ?? ''
      if (reply) lines.push('  上游最终回复：' + clip(reply, 1800))
      const transcript = input.transcripts?.[upstreamId]
      if (transcript) lines.push('  上游末轮记录摘要：' + clip(transcript, 1800))
      if (upstream.accessMode === 'write' && (upstream.status === 'blocked' || upstream.status === 'failed')) {
        lines.push('  上游为写工单且异常收口：开始前先执行 git status / git diff 核查工作区残留未提交改动，不要覆盖或丢弃既有改动。')
      }
    }
  }

  const maxHops = input.maxHops ?? 3
  const visited = new Set<string>([input.ticket.ticketId, ...directIds])
  let frontier = [...directIds]
  for (let depth = 1; depth <= maxHops; depth += 1) {
    const next: string[] = []
    for (const id of frontier) {
      const ticket = byId.get(id)
      if (!ticket || ticket.followAppliedAt === null) continue
      for (const ancestorId of ticket.follows) {
        if (visited.has(ancestorId)) continue
        const ancestor = byId.get(ancestorId)
        if (!ancestor || ancestor.topicId !== input.ticket.topicId) continue
        visited.add(ancestorId)
        next.push(ancestorId)
        lines.push(`  - 第 ${depth + 1} 跳祖先 ${summarizeTicket(ancestor)}`)
      }
    }
    frontier = next
    if (frontier.length === 0) break
  }
  return lines.join('\n')
}

export function buildDispatchBrief(input: BuildDispatchBriefInput): string {
  const { ticket } = input
  const executorId = input.executorId ?? null
  if (
    input.retryMode === 'in_slot_transient'
    && isClaimed(ticket)
    && currentAttempt(ticket)?.executorId === executorId
  ) {
    return `继续完成工单 ${ticket.ticketId}`
  }

  const lastAttempt = ticket.attempts[ticket.attempts.length - 1] ?? null
  const sameExecutorBlockedAttempt = lastAttempt !== null
    && lastAttempt.outcome === 'blocked'
    && lastAttempt.executorId === executorId
  const blockedResume = sameExecutorBlockedAttempt
    && (input.retryMode === 'blocked_resume' || (input.retryMode !== 'full' && ticket.status === 'open'))
  if (blockedResume) return buildBlockedResumeBrief(ticket)

  const parts: string[] = []
  parts.push('## 工单')
  parts.push(`- 工单号：${ticket.ticketId}`)
  parts.push(`- 目标：${ticket.goal}`)
  if (ticket.acceptance) parts.push(`- 验收标准：${ticket.acceptance}`)
  parts.push(`- 访问模式：${ticket.accessMode === 'write' ? '可读写' : '只读'}`)
  parts.push(`- 工作区：${ticket.workspaceCwd}`)
  if (ticket.retryNote) parts.push(`- 上一轮补充说明：${ticket.retryNote}`)
  if (executorId) parts.push(`- 当前执行者：${executorId}`)

  const availableReferences = collectAvailableReferences(input.cognitions, input.workspace)
  const availableCatalog = buildReferenceCatalog(availableReferences)

  const inline = availableReferences.filter(cognition => cognition.important)
  if (inline.length > 0) {
    parts.push('')
    parts.push('## 重要参考资料（内联）')
    for (const cognition of inline) {
      parts.push(`### [${cognition.cognitionId}] ${cognition.title}`)
      parts.push(cognition.body)
    }
  }

  if (availableCatalog.length > 0) {
    parts.push('')
    parts.push('## 可用的参考资料')
    parts.push('如需完整内容（含项目概览单条与按 scope/kind 分组的参考合集），请按编号或短 ID 向我索取；也兼容按已知单条 cognitionId / REF-overview ID 精确索取。以下目录只列项目概览与合集（包含已内联的重要条目所属合集）。')
    availableCatalog.forEach((entry, index) => {
      if (entry.kind === 'overview') {
        parts.push(`${index + 1}. [${entry.reference.cognitionId}] ${entry.reference.title}（最后更新时间 ${formatTime(entry.reference.updatedAt)}）`)
        return
      }
      parts.push(`${index + 1}. [${entry.collection.collectionId}] ${entry.collection.title}（成员 ${entry.collection.members.length}，最后更新时间 ${formatTime(entry.collection.updatedAt)}）`)
    })
  }

  const followsText = input.followsContext
    ?? (ticket.follows.length > 0
      ? buildFollowsContext({
          ticket,
          tickets: input.followsTickets ?? input.allTickets ?? [],
          executorId,
          transcripts: input.transcripts,
        })
      : '')
  if (followsText.trim().length > 0) {
    parts.push('')
    parts.push('## 上游上下文')
    parts.push(followsText)
  }

  if (ticket.accessMode === 'read') {
    parts.push('')
    parts.push('本单为只读工单，禁止修改代码或文件。')
  }

  const peers = input.concurrentPeers ?? []
  if (peers.length > 0) {
    parts.push('')
    parts.push('## 同仓并发同伴')
    for (const peer of peers) parts.push(`- ${summarizeTicket(peer)}`)
  }
  if (ticket.accessMode === 'write' && (peers.length > 0 || input.sharedWorkspace === true)) {
    parts.push('')
    parts.push('## 共享仓库 Git 安全礼仪')
    parts.push('- 收敛改动范围，只修改本单相关文件。')
    parts.push('- 严禁对非本单未暂存改动执行 git checkout -- . / git reset --hard / git clean -fd，严禁随意切换分支。')
    parts.push('- 遇到直接文件冲突或同伴未提交改动时，停下并向阿汐汇报，不要覆盖。')
  }

  return parts.join('\n')
}
