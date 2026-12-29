import type { ExecutorRegistry } from '../../executor/registry.ts'
import type { ReadonlyRiaStorage } from '../../storage/storage.ts'
import { listLogDates, readDailyLogsSync, utcDate } from '../../storage/daily-logs.ts'
import type { DailyLogChannel } from '../../storage/daily-logs.ts'
import { normalizeCwd } from '../../storage/rules.ts'
import type { ClockPort } from '../ports.ts'
import { isRecord, isValidDateString } from './report-json.ts'

export const INSPECTOR_TOOL_NAMES = ['ria_session_list', 'ria_session_events', 'ria_inspector_storage_read'] as const
export type InspectorToolName = (typeof INSPECTOR_TOOL_NAMES)[number]

export interface InspectorToolResponse {
  ok: boolean
  error?: string
  data?: unknown
}

export interface InspectorReadonlyTool {
  readonly name: InspectorToolName
  readonly description: string
  readonly parameters: Record<string, unknown>
  execute(input: unknown): Promise<InspectorToolResponse>
}

export interface InspectorReadonlyToolset {
  readonly names: readonly InspectorToolName[]
  readonly tools: readonly InspectorReadonlyTool[]
  get(name: string): InspectorReadonlyTool | undefined
}

export interface InspectorReadonlyToolDeps {
  registry: Pick<ExecutorRegistry, 'listSessions' | 'readTranscript' | 'replaySince'>
  storage: ReadonlyRiaStorage
  riaRoot: string
  clock?: ClockPort
}

const STORAGE_QUERY_KINDS = [
  'ticket_events',
  'cognition_events',
  'plans',
  'tickets',
  'cognitions',
  'workspaces',
  'executors',
  'reflection_runs',
  'verify_log_projections',
  'supervisor-events',
  'judge-context',
  'audit',
] as const
type StorageQueryKind = (typeof STORAGE_QUERY_KINDS)[number]

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function fail(error: string): InspectorToolResponse {
  return { ok: false, error }
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function optionalNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.floor(value)
}

function optionalPositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return undefined
  return Math.floor(value)
}

function trimTail<T>(items: T[], limit: number | undefined): { items: T[]; truncated: boolean } {
  if (limit === undefined || items.length <= limit) return { items, truncated: false }
  return { items: items.slice(items.length - limit), truncated: true }
}

function resolveNow(deps: InspectorReadonlyToolDeps): number {
  return deps.clock ? deps.clock.now() : Date.now()
}

export async function listInspectorSessions(
  deps: InspectorReadonlyToolDeps,
  input: unknown,
): Promise<InspectorToolResponse> {
  try {
    const record = isRecord(input) ? input : {}
    const driverId = optionalString(record.driverId)
    const cwd = optionalString(record.cwd)
    const includeArchived = record.includeArchived === true
    const sessions = await deps.registry.listSessions()
    const filtered = sessions.filter(session => {
      if (driverId !== undefined && session.driverId !== driverId) return false
      if (!includeArchived && session.archived) return false
      if (cwd !== undefined) {
        if (normalizeCwd(session.driverId, session.cwd) !== normalizeCwd(session.driverId, cwd)) return false
      }
      return true
    })
    const data = filtered.map(session => {
      const executor = deps.storage.getExecutor(session.executorId)
      return {
        executorId: session.executorId,
        driverId: session.driverId,
        title: session.title,
        cwd: session.cwd,
        archived: session.archived,
        preset: session.preset ?? null,
        model: session.model ?? null,
        sandboxMode: session.sandboxMode ?? null,
        permissionPreset: session.permissionPreset ?? null,
        ...(executor
          ? {
              createdBy: executor.createdBy,
              mode: executor.mode,
              tags: [...executor.tags],
              posTags: [...executor.posTags],
              negTags: [...executor.negTags],
              profiledAt: executor.profiledAt,
            }
          : {}),
      }
    })
    return { ok: true, data: { sessions: data } }
  } catch (error) {
    return fail(errorMessage(error))
  }
}

export async function readInspectorSessionEvents(
  deps: InspectorReadonlyToolDeps,
  input: unknown,
): Promise<InspectorToolResponse> {
  try {
    if (!isRecord(input)) return fail('input must be an object')
    const executorId = optionalString(input.executorId)
    if (executorId === undefined) return fail('executorId is required')
    const afterSeq = optionalNonNegativeInt(input.afterSeq)
    const mode = input.mode === 'events' || input.mode === 'transcript'
      ? input.mode
      : afterSeq !== undefined ? 'events' : 'transcript'
    if (mode === 'events') {
      const after = afterSeq ?? 0
      const limit = optionalPositiveInt(input.limit) ?? 50
      const all = await deps.registry.replaySince(executorId, after)
      const page = all.slice(0, limit)
      let nextAfterSeq = after
      for (const event of page) {
        const seq = 'seq' in event ? event.seq : undefined
        if (typeof seq === 'number' && seq > nextAfterSeq) nextAfterSeq = seq
      }
      return {
        ok: true,
        data: {
          executorId,
          mode: 'events',
          afterSeq: after,
          events: page,
          hasMore: all.length > page.length,
          nextAfterSeq,
        },
      }
    }
    const transcriptOptions: { fromSeq?: number; toSeq?: number; maxChars?: number } = {}
    const fromSeq = optionalNonNegativeInt(input.fromSeq)
    const toSeq = optionalNonNegativeInt(input.toSeq)
    const maxChars = optionalPositiveInt(input.maxChars)
    if (fromSeq !== undefined) transcriptOptions.fromSeq = fromSeq
    if (toSeq !== undefined) transcriptOptions.toSeq = toSeq
    if (maxChars !== undefined) transcriptOptions.maxChars = maxChars
    const transcript = await deps.registry.readTranscript(executorId, transcriptOptions)
    return { ok: true, data: { executorId, mode: 'transcript', transcript } }
  } catch (error) {
    return fail(errorMessage(error))
  }
}

export async function readInspectorStorage(
  deps: InspectorReadonlyToolDeps,
  input: unknown,
): Promise<InspectorToolResponse> {
  try {
    if (!isRecord(input)) return fail('input must be an object')
    const kind = optionalString(input.kind)
    if (kind === undefined) return fail('kind is required')
    if (!(STORAGE_QUERY_KINDS as readonly string[]).includes(kind)) return fail(`unknown storage query kind: ${kind}`)
    const queryKind: StorageQueryKind = kind as StorageQueryKind
    const limit = optionalPositiveInt(input.limit)
    switch (queryKind) {
      case 'ticket_events': {
        const ticketId = optionalString(input.ticketId)
        const events = ticketId !== undefined ? deps.storage.listTicketEvents(ticketId) : deps.storage.allTicketEvents()
        const page = trimTail(events, limit)
        return { ok: true, data: { kind, ticketId: ticketId ?? null, events: page.items, truncated: page.truncated } }
      }
      case 'cognition_events': {
        const cognitionId = optionalString(input.cognitionId)
        const events = cognitionId !== undefined ? deps.storage.listCognitionEvents(cognitionId) : deps.storage.allCognitionEvents()
        const page = trimTail(events, limit)
        return { ok: true, data: { kind, cognitionId: cognitionId ?? null, events: page.items, truncated: page.truncated } }
      }
      case 'plans': {
        const planId = optionalString(input.planId)
        if (planId !== undefined) {
          const plan = deps.storage.getPlan(planId)
          return { ok: true, data: { kind, planId, plans: plan ? [plan] : [] } }
        }
        const status = optionalString(input.status)
        const plans = deps.storage.listPlans().filter(plan => status === undefined || plan.status === status)
        const page = trimTail(plans, limit)
        return { ok: true, data: { kind, plans: page.items, truncated: page.truncated } }
      }
      case 'tickets': {
        const ticketId = optionalString(input.ticketId)
        const tickets = ticketId !== undefined
          ? (() => { const ticket = deps.storage.getTicket(ticketId); return ticket ? [ticket] : [] })()
          : deps.storage.listTickets()
        const page = trimTail(tickets, limit)
        return { ok: true, data: { kind, tickets: page.items, truncated: page.truncated } }
      }
      case 'cognitions': {
        const cognitionId = optionalString(input.cognitionId)
        const cognitions = cognitionId !== undefined
          ? (() => { const cognition = deps.storage.getCognition(cognitionId); return cognition ? [cognition] : [] })()
          : deps.storage.listCognitions()
        const page = trimTail(cognitions, limit)
        return { ok: true, data: { kind, cognitions: page.items, truncated: page.truncated } }
      }
      case 'workspaces': {
        const page = trimTail(deps.storage.listWorkspaces(), limit)
        return { ok: true, data: { kind, workspaces: page.items, truncated: page.truncated } }
      }
      case 'executors': {
        const page = trimTail(deps.storage.listExecutors(), limit)
        return { ok: true, data: { kind, executors: page.items, truncated: page.truncated } }
      }
      case 'reflection_runs': {
        const page = trimTail(deps.storage.listReflectionRuns(), limit)
        return { ok: true, data: { kind, reflectionRuns: page.items, truncated: page.truncated } }
      }
      case 'verify_log_projections': {
        return { ok: true, data: { kind, consistent: deps.storage.verifyLogProjections() } }
      }
      case 'supervisor-events':
      case 'judge-context':
      case 'audit': {
        const channel: DailyLogChannel = queryKind
        const singleDate = optionalString(input.date)
        const fromDate = optionalString(input.fromDate)
        const toDate = optionalString(input.toDate)
        if (singleDate !== undefined && !isValidDateString(singleDate)) return fail('date must be YYYY-MM-DD')
        if (fromDate !== undefined && !isValidDateString(fromDate)) return fail('fromDate must be YYYY-MM-DD')
        if (toDate !== undefined && !isValidDateString(toDate)) return fail('toDate must be YYYY-MM-DD')
        if (fromDate !== undefined || toDate !== undefined) {
          const dates = listLogDates(deps.riaRoot).filter(date =>
            (fromDate === undefined || date >= fromDate) && (toDate === undefined || date <= toDate),
          )
          const entries = dates.flatMap(date => readDailyLogsSync(deps.riaRoot, channel, date))
          const page = trimTail(entries, limit)
          return { ok: true, data: { kind, channel, dates, entries: page.items, truncated: page.truncated } }
        }
        const date = singleDate ?? utcDate(resolveNow(deps))
        const entries = readDailyLogsSync(deps.riaRoot, channel, date)
        const page = trimTail(entries, limit)
        return { ok: true, data: { kind, channel, date, entries: page.items, truncated: page.truncated } }
      }
      default:
        return fail(`unknown storage query kind: ${kind}`)
    }
  } catch (error) {
    return fail(errorMessage(error))
  }
}

const SESSION_LIST_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    driverId: { type: 'string', description: '仅列出该驱动下的会话' },
    cwd: { type: 'string', description: '仅列出该工作区路径下的会话（按驱动规则归一化）' },
    includeArchived: { type: 'boolean', description: '默认 false，是否包含已归档会话' },
  },
}

const SESSION_EVENTS_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    executorId: { type: 'string', description: '目标会话 executorId' },
    mode: { type: 'string', enum: ['transcript', 'events'], description: 'transcript 读取摘要文本，events 按 seq 分页回放事件' },
    fromSeq: { type: 'number', description: 'transcript 起始 seq' },
    toSeq: { type: 'number', description: 'transcript 截止 seq' },
    afterSeq: { type: 'number', description: 'events 模式只返回 seq > afterSeq 的事件' },
    maxChars: { type: 'number', description: 'transcript 最大字符数' },
    limit: { type: 'number', description: 'events 模式单页最大事件数（默认 50）' },
  },
  required: ['executorId'],
}

const STORAGE_READ_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: [...STORAGE_QUERY_KINDS], description: '只读查询类型' },
    ticketId: { type: 'string' },
    cognitionId: { type: 'string' },
    planId: { type: 'string' },
    status: { type: 'string' },
    date: { type: 'string', description: '日志日期 YYYY-MM-DD（默认当天 UTC）' },
    fromDate: { type: 'string' },
    toDate: { type: 'string' },
    limit: { type: 'number', description: '仅保留尾部最多 limit 条' },
  },
  required: ['kind'],
}

export function createInspectorReadonlyTools(deps: InspectorReadonlyToolDeps): InspectorReadonlyToolset {
  const tools: InspectorReadonlyTool[] = [
    {
      name: 'ria_session_list',
      description: 'Inspector 专属只读工具：经 ExecutorRegistry 列出受管/目标工作区会话元数据（含 executor 的 tags/profiledAt/mode）。绝不暴露给 Chat，绝不写库。',
      parameters: SESSION_LIST_PARAMETERS,
      execute: input => listInspectorSessions(deps, input),
    },
    {
      name: 'ria_session_events',
      description: 'Inspector 专属只读工具：分页回查指定会话的历史摘要或按 seq 回放事件，只读无副作用。',
      parameters: SESSION_EVENTS_PARAMETERS,
      execute: input => readInspectorSessionEvents(deps, input),
    },
    {
      name: 'ria_inspector_storage_read',
      description: 'Inspector 专属只读工具：查询 ticket_events / cognition_events / plans / verifyLogProjections 及 supervisor-events / judge-context / audit 日切日志（透明读取 .jsonl/.zstd），0 写权限。',
      parameters: STORAGE_READ_PARAMETERS,
      execute: input => readInspectorStorage(deps, input),
    },
  ]
  const byName = new Map<string, InspectorReadonlyTool>(tools.map(tool => [tool.name, tool]))
  return {
    names: [...INSPECTOR_TOOL_NAMES],
    tools,
    get: name => byName.get(name),
  }
}
