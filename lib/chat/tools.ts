import type { ChannelSendPort, ExternalChannelId } from '../channels/types.ts'
import type { RiaSettings } from '../storage/types.ts'
import type { SupervisorService } from '../supervisor/runtime/supervisor-service.ts'
import type { ChatToolIntent, ChatToolName } from '../supervisor/judge/gate-types.ts'
import type {
  ChatToolDefinition,
  ChatToolOutputSpec,
  HostQueryPort,
} from './types.ts'
import type { RecentUserBuffer } from './recent-user-buffer.ts'

export const CHAT_CORE_TOOL_NAMES = [
  'ria_chat_query',
  'ria_chat_scope',
  'ria_chat_plan',
  'ria_chat_tickets',
  'ria_chat_stop',
  'ria_chat_forward',
  'ria_chat_respond',
  'ria_chat_memory',
] as const satisfies readonly ChatToolName[]

export const CHAT_SESSION_TOOL_NAME = 'ria_chat_session' as const satisfies ChatToolName
export const CHAT_HOST_QUERY_TOOL_NAME = 'ria_host_query' as const
export const CHAT_CHANNEL_SEND_TOOL_NAME = 'ria_channel_send' as const

export type ChatRegisteredToolName =
  | (typeof CHAT_CORE_TOOL_NAMES)[number]
  | typeof CHAT_SESSION_TOOL_NAME
  | typeof CHAT_HOST_QUERY_TOOL_NAME
  | typeof CHAT_CHANNEL_SEND_TOOL_NAME

export interface ChatToolDeps {
  supervisor: SupervisorService
  buffer: RecentUserBuffer
  hostQuery: HostQueryPort
  getSettings: () => RiaSettings
  channelSend?: ChannelSendPort
  channelPathGuard?: (filePath: string) => { ok: boolean; reason?: string }
  writeAudit?: (entry: Record<string, unknown>) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type LosslessJson = null | boolean | number | string | LosslessJson[] | { [key: string]: LosslessJson }

/**
 * Materialize a plain, cycle-safe, lossless JSON value acceptable to DSH's
 * `snapshotJsonValue` (no Map/Set/class instances, no undefined property values,
 * no NaN/Infinity/-0).
 */
export function toLosslessJson(value: unknown, ancestors = new WeakSet<object>()): LosslessJson {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    return Object.is(value, -0) ? 0 : value
  }
  if (typeof value === 'bigint') return value.toString()
  if (typeof value !== 'object') return String(value)
  if (ancestors.has(value)) return '[Circular]'
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      const out: LosslessJson[] = []
      for (let i = 0; i < value.length; i += 1) {
        out.push(toLosslessJson(value[i], ancestors))
      }
      return out
    }
    if (value instanceof Set) {
      const out: LosslessJson[] = []
      for (const item of value) out.push(toLosslessJson(item, ancestors))
      return out
    }
    if (value instanceof Map) {
      const out: { [key: string]: LosslessJson } = {}
      for (const [k, v] of value.entries()) {
        if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue
        out[String(k)] = toLosslessJson(v, ancestors)
      }
      return out
    }
    if (value instanceof Date) {
      return Number.isFinite(value.getTime()) ? value.toISOString() : null
    }
    if (value instanceof Error) {
      return { name: value.name, message: value.message }
    }
    const out: { [key: string]: LosslessJson } = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue
      out[k] = toLosslessJson(v, ancestors)
    }
    return out
  } finally {
    ancestors.delete(value)
  }
}

function formatSupervisorToolOutcome(outcome: unknown): LosslessJson {
  if (isRecord(outcome) && outcome.ok === true && 'resolvedPlan' in outcome) {
    const { resolvedPlan: _internalPlan, ...publicOutcome } = outcome
    return toLosslessJson(publicOutcome)
  }
  if (isRecord(outcome) && outcome.ok === false && 'pendingWorkspaceDrafts' in outcome) {
    const { pendingWorkspaceDrafts: _internalDrafts, ...publicOutcome } = outcome
    return toLosslessJson(publicOutcome)
  }
  return toLosslessJson(outcome)
}

function objectSchema(
  properties: Record<string, unknown>,
  required: readonly string[] = [],
): Record<string, unknown> {
  return {
    type: 'object',
    properties,
    ...(required.length === 0 ? {} : { required }),
    additionalProperties: false,
  }
}

const STRING = { type: 'string' }
const BOOLEAN = { type: 'boolean' }
const INTEGER = { type: 'integer' }
const STRING_ARRAY = { type: 'array', items: { type: 'string' } }
const ATTACHMENT_ARRAY = {
  type: 'array',
  items: objectSchema({ path: STRING, mime: STRING, name: STRING }, ['path', 'mime']),
}
const MODEL_OBJECT = objectSchema({ provider: STRING, model: STRING, reasoningEffort: STRING }, ['provider', 'model'])
const CHAT_CONTEXT = { type: 'string', description: '可选自然语言上下文（≤300 字），由 Gate 结合 RecentUserBuffer 核实。' }

const QUERY_PARAMETERS = objectSchema({
  queries: {
    type: 'array',
    items: objectSchema({
      view: { type: 'string', enum: ['workspaces', 'sessions', 'tickets', 'topics', 'plans', 'cognitions'] },
      filter: { type: 'object', additionalProperties: true },
      limit: INTEGER,
      includeReply: BOOLEAN,
      includeLog: BOOLEAN,
      compact: BOOLEAN,
    }, ['view']),
  },
}, ['queries'])

const SCOPE_PARAMETERS = objectSchema({
  ops: {
    type: 'array',
    items: objectSchema({
      action: {
        type: 'string',
        enum: ['takeover', 'observe', 'unfollow', 'set_observe_auto_approve', 'create_executor'],
      },
      targetType: { type: 'string', enum: ['all_workspaces', 'workspaces', 'sessions', 'auto'] },
      targets: STRING_ARRAY,
      forceRecon: BOOLEAN,
      enabled: BOOLEAN,
      workspaceHint: STRING,
      driverHint: STRING,
      title: STRING,
      presetHint: STRING,
      preset: STRING,
      posTags: STRING_ARRAY,
      negTags: STRING_ARRAY,
      modelHint: STRING,
      model: MODEL_OBJECT,
      sandboxMode: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
      mode: { type: 'string', enum: ['dispatch', 'observe'] },
    }, ['action']),
  },
  chatContext: CHAT_CONTEXT,
}, ['ops'])

const PLAN_PARAMETERS = objectSchema({
  ops: {
    type: 'array',
    items: objectSchema({
      action: { type: 'string', enum: ['create', 'update', 'set_status', 'set_trigger', 'clear_trigger'] },
      planId: STRING,
      topicTitle: STRING,
      notes: STRING,
      status: { type: 'string', enum: ['pending', 'active', 'paused', 'done', 'cancelled'] },
      reason: STRING,
      highRiskSessionOps: BOOLEAN,
      trigger: objectSchema({
        kind: { type: 'string', enum: ['schedule', 'on_boot', 'on_tickets', 'on_driver_ready'] },
        timing: { type: 'object', additionalProperties: true },
        watchTicketHints: STRING_ARRAY,
        mode: { type: 'string', enum: ['all', 'any'] },
        match: { type: 'string', enum: ['done', 'terminal'] },
        condition: STRING,
        driverHint: STRING,
      }, ['kind']),
    }, ['action']),
  },
  chatContext: CHAT_CONTEXT,
}, ['ops'])

const TICKETS_PARAMETERS = objectSchema({
  create: {
    type: 'array',
    items: objectSchema({
      goal: STRING,
      acceptance: STRING,
      workspaceHint: STRING,
      executorHint: { type: 'string', description: '可选：指定既有纳管执行者的准确 ID 或唯一标题；与 newExecutor 互斥。' },
      newExecutor: objectSchema({
        title: STRING,
        preset: STRING,
        model: MODEL_OBJECT,
        sandboxMode: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
      }),
      followsHint: STRING,
      planId: STRING,
      attachments: ATTACHMENT_ARRAY,
    }, ['goal']),
  },
  actions: {
    type: 'array',
    items: objectSchema({
      action: { type: 'string', enum: ['update', 'steer', 'cancel', 'reopen', 'mark_reviewed'] },
      ticketId: STRING,
      kind: { type: 'string', enum: ['user', 'context_assist'] },
      message: STRING,
      reason: STRING,
      patch: { type: 'object', additionalProperties: true },
      retryNote: STRING,
      preferredExecutorId: STRING,
      accessMode: { type: 'string', enum: ['read', 'write'] },
      attachments: ATTACHMENT_ARRAY,
      follows: STRING_ARRAY,
    }, ['action', 'ticketId']),
  },
  chatContext: CHAT_CONTEXT,
})

const STOP_PARAMETERS = objectSchema({
  mode: { type: 'string', enum: ['pause', 'cancel'] },
  scope: { type: 'string', enum: ['ticket', 'executor', 'workspace', 'all'] },
  target: STRING,
  includeQueued: BOOLEAN,
  reason: STRING,
  chatContext: CHAT_CONTEXT,
}, ['mode', 'scope'])

const FORWARD_PARAMETERS = objectSchema({
  target: STRING,
  content: STRING,
  attachments: ATTACHMENT_ARRAY,
  chatContext: CHAT_CONTEXT,
}, ['target', 'content'])

const RESPOND_PARAMETERS = objectSchema({
  responses: {
    type: 'array',
    items: objectSchema({
      targetHint: STRING,
      kind: { type: 'string', enum: ['approval', 'question', 'continued_question'] },
      decision: { type: 'string', enum: ['allow_once', 'reject'] },
      answers: { type: 'object', additionalProperties: true },
      note: STRING,
    }),
  },
  chatContext: CHAT_CONTEXT,
}, ['responses'])

const MEMORY_PARAMETERS = objectSchema({
  ops: {
    type: 'array',
    items: objectSchema({
      action: { type: 'string', enum: ['upsert', 'merge', 'approve_draft', 'retire'] },
      scopeHint: STRING,
      kind: { type: 'string', enum: ['preference', 'rule', 'fact', 'experience'] },
      cognitionId: STRING,
      targetHint: STRING,
      replacesHint: STRING,
      mergedFromIds: STRING_ARRAY,
      important: BOOLEAN,
      title: STRING,
      body: STRING,
      editedTitle: STRING,
      editedBody: STRING,
      reason: STRING,
    }, ['action']),
  },
  chatContext: CHAT_CONTEXT,
}, ['ops'])

const SESSION_PARAMETERS = objectSchema({
  ops: {
    type: 'array',
    items: objectSchema({
      action: { type: 'string', enum: ['update', 'compact', 'archive'] },
      target: STRING,
      title: STRING,
      modelHint: STRING,
      model: MODEL_OBJECT,
      sandboxMode: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
      permission: STRING,
      preset: STRING,
      presetHint: STRING,
      planId: STRING,
      reason: STRING,
    }, ['action', 'target']),
  },
  chatContext: CHAT_CONTEXT,
}, ['ops'])

const HOST_QUERY_PARAMETERS = objectSchema({
  kind: { type: 'string', enum: ['transcript', 'models', 'presets', 'drivers', 'sessions'] },
  target: STRING,
  maxChars: INTEGER,
  driverId: STRING,
  limit: INTEGER,
  unmanagedOnly: BOOLEAN,
}, ['kind'])

const CHANNEL_SEND_PARAMETERS = objectSchema({
  channel: { type: 'string', enum: ['wechat-claw', 'qq-bot', 'auto'] },
  filePath: STRING,
  caption: STRING,
  chatContext: CHAT_CONTEXT,
}, ['filePath'])

const OUTCOME_OUTPUT: ChatToolOutputSpec = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> => [
    { type: 'text', text: JSON.stringify(value) },
  ],
}

const DOMAIN_TOOL_DESCRIPTIONS: Record<ChatToolName, string> = {
  ria_chat_query: 'Ria 领域只读多视角查询（workspaces / sessions / tickets / topics / plans / cognitions），不过 Gate；tickets 默认 compact 摘要（goalPreview/goalLength），需要完整 goal/notes/attempts 时显式 compact:false，完整回复用 includeReply:true。',
  ria_chat_scope: '声明式纳管操作：接管、仅关注、取消关注、切换全局关注代批开关、新建专用执行者（只建执行者；要同时建单派发请用 ria_chat_tickets.create.newExecutor）。',
  ria_chat_plan: '创建或更新轻量一次性计划（pending / active / paused），设置 schedule / on_boot / on_tickets / on_driver_ready 触发器。',
  ria_chat_tickets: '批量创建工单或对既有工单执行 update / steer / cancel / reopen / mark_reviewed；create.newExecutor 可在建单时立即新建专用执行者并派发该工单。',
  ria_chat_stop: '高优先级暂停或急停工单、执行者、工作区与全部任务。',
  ria_chat_forward: '将用户原话逐字转发给指定执行者，不改变任何工单状态。',
  ria_chat_respond: '响应执行者的审批、提问或后台续答，必须等待人类明示决定。',
  ria_chat_memory: '长期记忆 upsert / merge / approve_draft / retire，仅经此工具写入记忆。',
  ria_chat_session: '执行者会话运维：重命名、切换模型、压缩、归档与受控权限调整。',
}

export function createChatTools(deps: ChatToolDeps): ChatToolDefinition[] {
  const tools: ChatToolDefinition[] = []

  const makeDomainTool = (
    name: ChatToolName,
    description: string,
    parameters: Record<string, unknown>,
  ): ChatToolDefinition => ({
    name,
    description,
    parameters,
    output: OUTCOME_OUTPUT,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      if (!isRecord(args)) return { ok: false, code: 'invalid_intent', reason: '工具参数必须是对象' }
      await deps.buffer.ensureHydrated(exec?.signal)
      const intent = { ...args, tool: name } as unknown as ChatToolIntent
      if (name === 'ria_chat_forward') deps.buffer.noteForwardAttempt()
      const snapshot = deps.buffer.snapshot()
      const outcome = await deps.supervisor.submit(intent, snapshot)
      if (outcome.ok === false && outcome.code === 'need_user_confirm') {
        deps.buffer.recordPendingConfirmation({
          sourceTurn: snapshot.activeTurn,
          tool: name,
          reason: outcome.reason,
          ...(outcome.question !== undefined ? { question: outcome.question } : {}),
          ...(outcome.options !== undefined ? { options: outcome.options } : {}),
          ...(outcome.candidates !== undefined ? { candidates: outcome.candidates } : {}),
          ...(outcome.pendingWorkspaceDrafts !== undefined && outcome.pendingWorkspaceDrafts.length > 0
            ? { workspaceDrafts: outcome.pendingWorkspaceDrafts }
            : {}),
        })
      } else if (outcome.ok === true && name !== 'ria_chat_query' && snapshot.isHumanTurn) {
        deps.buffer.clearPendingConfirmation({
          clearWorkspaceDrafts: name === 'ria_chat_tickets' || name === 'ria_chat_scope',
        })
      }
      if (name === 'ria_chat_query' && isRecord(outcome) && outcome.ok === true && isRecord(outcome.result)
        && Array.isArray(outcome.result.results)) {
        const queries = Array.isArray(args.queries) ? args.queries : []
        for (let index = 0; index < outcome.result.results.length; index += 1) {
          const result = outcome.result.results[index]
          const query = isRecord(queries[index]) ? queries[index] : undefined
          if (isRecord(result) && result.view === 'tickets' && Array.isArray(result.items)) {
            deps.buffer.recordObservedTicketVersions(
              result.items as Array<{ ticketId?: unknown; version?: unknown }>,
              query?.includeReply === true,
            )
          }
        }
      }
      return formatSupervisorToolOutcome(outcome)
    },
  })

  tools.push(
    makeDomainTool('ria_chat_query', DOMAIN_TOOL_DESCRIPTIONS.ria_chat_query, QUERY_PARAMETERS),
    makeDomainTool('ria_chat_scope', DOMAIN_TOOL_DESCRIPTIONS.ria_chat_scope, SCOPE_PARAMETERS),
    makeDomainTool('ria_chat_plan', DOMAIN_TOOL_DESCRIPTIONS.ria_chat_plan, PLAN_PARAMETERS),
    makeDomainTool('ria_chat_tickets', DOMAIN_TOOL_DESCRIPTIONS.ria_chat_tickets, TICKETS_PARAMETERS),
    makeDomainTool('ria_chat_stop', DOMAIN_TOOL_DESCRIPTIONS.ria_chat_stop, STOP_PARAMETERS),
    makeDomainTool('ria_chat_forward', DOMAIN_TOOL_DESCRIPTIONS.ria_chat_forward, FORWARD_PARAMETERS),
    makeDomainTool('ria_chat_respond', DOMAIN_TOOL_DESCRIPTIONS.ria_chat_respond, RESPOND_PARAMETERS),
    makeDomainTool('ria_chat_memory', DOMAIN_TOOL_DESCRIPTIONS.ria_chat_memory, MEMORY_PARAMETERS),
    makeDomainTool('ria_chat_session', DOMAIN_TOOL_DESCRIPTIONS.ria_chat_session, SESSION_PARAMETERS),
  )

  tools.push({
    name: CHAT_HOST_QUERY_TOOL_NAME,
    description: '宿主只读查询（不过 Gate）：kind=transcript 读取执行者会话原文；kind=models 查询模型目录；kind=presets 查询 Agent Preset 目录；kind=drivers 查看已注册驱动与能力；kind=sessions 查看包含外部驱动未纳管会话在内的宿主会话及列表错误（可 driverId / unmanagedOnly / limit）。',
    parameters: HOST_QUERY_PARAMETERS,
    output: OUTCOME_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      if (!isRecord(args)) return { ok: false, error: '工具参数必须是对象' }
      const kind = args.kind
      try {
        if (kind === 'transcript') {
          const target = typeof args.target === 'string' ? args.target.trim() : ''
          if (target.length === 0) return { ok: false, error: 'transcript 查询需要非空 target' }
          const maxChars = typeof args.maxChars === 'number' && Number.isFinite(args.maxChars)
            ? Math.max(0, Math.floor(args.maxChars))
            : undefined
          const result = await deps.hostQuery.readTranscript(target, maxChars === undefined ? undefined : { maxChars })
          return toLosslessJson({ ok: true, kind, target, result })
        }
        if (kind === 'models') {
          const driverId = typeof args.driverId === 'string' && args.driverId.trim().length > 0 ? args.driverId.trim() : undefined
          return toLosslessJson({ ok: true, kind, driverId: driverId ?? null, result: await deps.hostQuery.listModels(driverId) })
        }
        if (kind === 'presets') {
          const driverId = typeof args.driverId === 'string' && args.driverId.trim().length > 0 ? args.driverId.trim() : undefined
          return toLosslessJson({ ok: true, kind, driverId: driverId ?? null, result: await deps.hostQuery.listPresets(driverId) })
        }
        if (kind === 'drivers') {
          if (deps.hostQuery.listDrivers === undefined) return { ok: false, error: '当前宿主查询端口不支持 drivers' }
          return toLosslessJson({ ok: true, kind, result: await deps.hostQuery.listDrivers() })
        }
        if (kind === 'sessions') {
          if (deps.hostQuery.listHostSessions === undefined) return { ok: false, error: '当前宿主查询端口不支持 sessions' }
          const driverId = typeof args.driverId === 'string' && args.driverId.trim().length > 0 ? args.driverId.trim() : undefined
          const raw = await deps.hostQuery.listHostSessions(driverId === undefined ? undefined : { driverId })
          const filtered = args.unmanagedOnly === true
            ? raw.sessions.filter(session => !session.managed)
            : raw.sessions
          const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
            ? Math.max(1, Math.min(200, Math.floor(args.limit)))
            : 50
          const shown = filtered.slice(0, limit)
          return toLosslessJson({
            ok: true,
            kind,
            driverId: driverId ?? null,
            result: {
              sessions: shown,
              total: filtered.length,
              limited: filtered.length > shown.length,
              errors: raw.errors,
            },
          })
        }
        return { ok: false, error: 'kind 必须是 transcript、models、presets、drivers 或 sessions' }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
  })

  if (deps.channelSend !== undefined && deps.channelPathGuard !== undefined) {
    tools.push({
      name: CHAT_CHANNEL_SEND_TOOL_NAME,
      description: '向外部通道发送本地图片或文件（敏感路径黑名单校验；通道暂停时拒绝）。',
      parameters: CHANNEL_SEND_PARAMETERS,
      output: OUTCOME_OUTPUT,
      isConcurrencySafe: () => true,
      execute: async args => {
        if (!isRecord(args)) return { ok: false, error: '工具参数必须是对象' }
        const filePath = typeof args.filePath === 'string' ? args.filePath.trim() : ''
        if (filePath.length === 0) return { ok: false, error: 'filePath 不能为空' }
        if (deps.getSettings().channels.paused) {
          return { ok: false, error: '外部通道当前处于暂停状态（settings.channels.paused=true），拒绝发送。' }
        }
        const guard = deps.channelPathGuard?.(filePath)
        if (guard === undefined || !guard.ok) {
          const reason = guard?.reason ?? '敏感路径校验未配置'
          return { ok: false, error: reason }
        }
        const channel = args.channel === 'wechat-claw' || args.channel === 'qq-bot' || args.channel === 'auto'
          ? args.channel as ExternalChannelId | 'auto'
          : undefined
        const caption = typeof args.caption === 'string' ? args.caption.slice(0, 1000) : undefined
        const result = await deps.channelSend?.sendMedia({
          ...(channel === undefined ? {} : { channel }),
          filePath,
          ...(caption === undefined ? {} : { caption }),
        })
        return toLosslessJson(result ?? { ok: false, error: '通道外发端口不可用' })
      },
    })
  }

  return tools
}
