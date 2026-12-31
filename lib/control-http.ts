import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  ChannelLoginView,
  ChannelStatusSnapshot,
  ExternalChannelId,
} from './channels/types.ts'
import type {
  DashboardSummary,
  DashboardTicketDetail,
  DashboardTicketLog,
} from './supervisor/runtime/query-service.ts'
import type { StateConfig } from './storage/types.ts'

export const CONTROL_HTTP_PREFIX = '/plugins/dsh-ria/api'
const MAX_BODY_BYTES = 64 * 1024
const CSRF_HEADER = 'x-dsh-ria'

export interface ControlHttpSettingsStore {
  read(): StateConfig
  updateStateConfig(mutator: (current: StateConfig) => StateConfig | void): StateConfig
}

export interface ControlHttpSupervisorPort {
  runReflection(options?: { force?: boolean; forDate?: string }): Promise<unknown>
  syncReflectionSchedule(): Promise<unknown>
  dashboard(): DashboardSummary
  dashboardTicket(ticketId: string): DashboardTicketDetail | null
  dashboardTicketLog(ticketId: string): DashboardTicketLog | null
}

export interface ControlHttpChannelPort {
  statusSnapshots(): ChannelStatusSnapshot[]
  startLogin(channelId: ExternalChannelId): Promise<ChannelLoginView>
  pollLogin(channelId: ExternalChannelId): Promise<ChannelLoginView>
  logout(channelId: ExternalChannelId): Promise<void>
  reconnect(channelId: ExternalChannelId): Promise<void>
  setChannelPaused(channelId: ExternalChannelId, paused: boolean): ChannelStatusSnapshot
  syncFromSettings?(): boolean
}

export interface ControlHttpRoute {
  kind: 'prefix'
  path: string
  auth: 'required'
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
}

export interface ControlHttpServer {
  register(route: ControlHttpRoute): () => void
}

export interface ControlHttpDeps {
  role: 'master' | 'relay'
  bootId: string
  getChatSessionId(): string | null
  ensureChatSession(): Promise<string>
  getChatModel(): Promise<{ provider: string; model: string; reasoningEffort?: string } | null>
  supervisor: ControlHttpSupervisorPort
  stateConfig: ControlHttpSettingsStore
  channelManager: ControlHttpChannelPort
  writeAudit(entry: Record<string, unknown>): void
}

class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()]
  if (Array.isArray(value)) return value[0]
  return typeof value === 'string' ? value : undefined
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_BODY_BYTES) throw new HttpError(413, '请求体过大')
    chunks.push(buffer)
  }
  if (total === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text.length === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON')
  }
  if (!isRecord(parsed)) throw new HttpError(400, '请求体必须是 JSON 对象')
  return parsed
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(body)),
  })
  res.end(body)
}

const BOOLEAN_SETTINGS = ['observeAutoApprove', 'contextAssist', 'allowHighRiskSessionOps'] as const
const SECURITY_KEYS = ['observeAutoApprove', 'approvalPolicy', 'contextAssist', 'allowHighRiskSessionOps'] as const

function requireBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
  if (!(key in record)) return undefined
  const value = record[key]
  if (typeof value !== 'boolean') throw new HttpError(400, key + ' 必须是布尔值')
  return value
}

function validateStylePatch(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) throw new HttpError(400, 'style 必须是对象')
  const allowed = new Set(['enabled', 'preset', 'custom'])
  for (const key of Object.keys(raw)) if (!allowed.has(key)) throw new HttpError(400, '未知的 style 字段：' + key)
  const out: Record<string, unknown> = {}
  const enabled = requireBoolean(raw, 'enabled')
  if (enabled !== undefined) out.enabled = enabled
  if ('preset' in raw) {
    if (raw.preset !== 'concise' && raw.preset !== 'warm' && raw.preset !== 'formal' && raw.preset !== 'playful') {
      throw new HttpError(400, 'style.preset 取值无效')
    }
    out.preset = raw.preset
  }
  if ('custom' in raw) {
    if (typeof raw.custom !== 'string') throw new HttpError(400, 'style.custom 必须是字符串')
    out.custom = raw.custom
  }
  return out
}

function validateChannelsPatch(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) throw new HttpError(400, 'channels 必须是对象')
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(raw)) {
    if (key !== 'maxChars' && key !== 'paused') throw new HttpError(400, '未知的 channels 字段：' + key)
  }
  if ('maxChars' in raw) {
    const value = raw.maxChars
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw new HttpError(400, 'channels.maxChars 必须是正整数')
    }
    out.maxChars = value
  }
  const paused = requireBoolean(raw, 'paused')
  if (paused !== undefined) out.paused = paused
  return out
}

function validateReflectionAuditPatch(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) throw new HttpError(400, 'reflection.audit 必须是对象')
  const allowed = new Set([
    'experiences', 'cognitionMaintenance', 'checkSystemHealth',
    'includeDevSuggestions', 'notifyChat', 'archiveReport',
  ])
  for (const key of Object.keys(raw)) if (!allowed.has(key)) throw new HttpError(400, '未知的 reflection.audit 字段：' + key)
  const out: Record<string, unknown> = {}
  if ('experiences' in raw) {
    if (raw.experiences !== 'review' && raw.experiences !== 'auto' && raw.experiences !== 'off') {
      throw new HttpError(400, 'reflection.audit.experiences 取值无效')
    }
    out.experiences = raw.experiences
  }
  if ('cognitionMaintenance' in raw) {
    if (raw.cognitionMaintenance !== 'suggest' && raw.cognitionMaintenance !== 'auto_non_user' && raw.cognitionMaintenance !== 'off') {
      throw new HttpError(400, 'reflection.audit.cognitionMaintenance 取值无效')
    }
    out.cognitionMaintenance = raw.cognitionMaintenance
  }
  for (const key of ['checkSystemHealth', 'includeDevSuggestions', 'archiveReport']) {
    const value = requireBoolean(raw, key)
    if (value !== undefined) out[key] = value
  }
  if ('notifyChat' in raw) {
    if (raw.notifyChat !== 'always' && raw.notifyChat !== 'on_findings' && raw.notifyChat !== 'never') {
      throw new HttpError(400, 'reflection.audit.notifyChat 取值无效')
    }
    out.notifyChat = raw.notifyChat
  }
  return out
}

function validateReflectionPatch(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) throw new HttpError(400, 'reflection 必须是对象')
  const allowed = new Set(['enabled', 'cadence', 'time', 'weekday', 'audit'])
  for (const key of Object.keys(raw)) if (!allowed.has(key)) throw new HttpError(400, '未知的 reflection 字段：' + key)
  const out: Record<string, unknown> = {}
  const enabled = requireBoolean(raw, 'enabled')
  if (enabled !== undefined) out.enabled = enabled
  if ('cadence' in raw) {
    if (raw.cadence !== 'daily' && raw.cadence !== 'weekly') throw new HttpError(400, 'reflection.cadence 取值无效')
    out.cadence = raw.cadence
  }
  if ('time' in raw) {
    if (typeof raw.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(raw.time)) {
      throw new HttpError(400, 'reflection.time 必须是 HH:MM')
    }
    out.time = raw.time
  }
  if ('weekday' in raw) {
    if (typeof raw.weekday !== 'number' || !Number.isInteger(raw.weekday) || raw.weekday < 1 || raw.weekday > 7) {
      throw new HttpError(400, 'reflection.weekday 必须是 1-7')
    }
    out.weekday = raw.weekday
  }
  if ('audit' in raw) out.audit = validateReflectionAuditPatch(raw.audit)
  return out
}

function validateSettingsPatch(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) throw new HttpError(400, 'settings 补丁必须是对象')
  const allowed = new Set([
    'observeAutoApprove', 'approvalPolicy', 'contextAssist', 'allowHighRiskSessionOps',
    'style', 'reflection', 'channels', 'logRetentionDays',
  ])
  for (const key of Object.keys(raw)) if (!allowed.has(key)) throw new HttpError(400, '未知的设置字段：' + key)
  const out: Record<string, unknown> = {}
  for (const key of BOOLEAN_SETTINGS) {
    const value = requireBoolean(raw, key)
    if (value !== undefined) out[key] = value
  }
  if ('approvalPolicy' in raw) {
    if (raw.approvalPolicy !== 'default' && raw.approvalPolicy !== 'strict') {
      throw new HttpError(400, 'approvalPolicy 取值无效')
    }
    out.approvalPolicy = raw.approvalPolicy
  }
  if ('logRetentionDays' in raw) {
    const value = raw.logRetentionDays
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw new HttpError(400, 'logRetentionDays 必须是正整数')
    }
    out.logRetentionDays = value
  }
  if ('style' in raw) out.style = validateStylePatch(raw.style)
  if ('channels' in raw) out.channels = validateChannelsPatch(raw.channels)
  if ('reflection' in raw) out.reflection = validateReflectionPatch(raw.reflection)
  return out
}

function applySettingsPatch(config: StateConfig, patch: Record<string, unknown>): StateConfig {
  const next = structuredClone(config)
  const settings = next.settings
  for (const key of BOOLEAN_SETTINGS) {
    const value = patch[key]
    if (typeof value === 'boolean') settings[key] = value
  }
  if (patch.approvalPolicy === 'default' || patch.approvalPolicy === 'strict') settings.approvalPolicy = patch.approvalPolicy
  if (typeof patch.logRetentionDays === 'number') settings.logRetentionDays = patch.logRetentionDays
  if (isRecord(patch.style)) {
    if (typeof patch.style.enabled === 'boolean') settings.style.enabled = patch.style.enabled
    if (patch.style.preset === 'concise' || patch.style.preset === 'warm' || patch.style.preset === 'formal' || patch.style.preset === 'playful') {
      settings.style.preset = patch.style.preset
    }
    if (typeof patch.style.custom === 'string') settings.style.custom = patch.style.custom
  }
  if (isRecord(patch.channels)) {
    if (typeof patch.channels.maxChars === 'number') settings.channels.maxChars = patch.channels.maxChars
    if (typeof patch.channels.paused === 'boolean') settings.channels.paused = patch.channels.paused
  }
  if (isRecord(patch.reflection)) {
    if (typeof patch.reflection.enabled === 'boolean') settings.reflection.enabled = patch.reflection.enabled
    if (patch.reflection.cadence === 'daily' || patch.reflection.cadence === 'weekly') settings.reflection.cadence = patch.reflection.cadence
    if (typeof patch.reflection.time === 'string') settings.reflection.time = patch.reflection.time
    if (typeof patch.reflection.weekday === 'number') settings.reflection.weekday = patch.reflection.weekday
    if (isRecord(patch.reflection.audit)) {
      const audit = patch.reflection.audit
      if (audit.experiences === 'review' || audit.experiences === 'auto' || audit.experiences === 'off') {
        settings.reflection.audit.experiences = audit.experiences
      }
      if (audit.cognitionMaintenance === 'suggest' || audit.cognitionMaintenance === 'auto_non_user' || audit.cognitionMaintenance === 'off') {
        settings.reflection.audit.cognitionMaintenance = audit.cognitionMaintenance
      }
      if (typeof audit.checkSystemHealth === 'boolean') settings.reflection.audit.checkSystemHealth = audit.checkSystemHealth
      if (typeof audit.includeDevSuggestions === 'boolean') settings.reflection.audit.includeDevSuggestions = audit.includeDevSuggestions
      if (audit.notifyChat === 'always' || audit.notifyChat === 'on_findings' || audit.notifyChat === 'never') {
        settings.reflection.audit.notifyChat = audit.notifyChat
      }
      if (typeof audit.archiveReport === 'boolean') settings.reflection.audit.archiveReport = audit.archiveReport
    }
  }
  return next
}

function channelIdOf(segment: string): ExternalChannelId {
  if (segment !== 'wechat-claw' && segment !== 'qq-bot') throw new HttpError(404, '未知通道：' + segment)
  return segment
}

/** Thin headless REST surface under /plugins/dsh-ria/api for Step 3 operations. */
export class ControlHttpRouter {
  private readonly deps: ControlHttpDeps

  constructor(deps: ControlHttpDeps) {
    this.deps = deps
  }

  attach(server: ControlHttpServer): () => void {
    return server.register({
      kind: 'prefix',
      path: CONTROL_HTTP_PREFIX,
      auth: 'required',
      handler: (req, res) => this.handle(req, res),
    })
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = (req.method ?? 'GET').toUpperCase()
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = url.pathname
      if (!pathname.startsWith(CONTROL_HTTP_PREFIX)) throw new HttpError(404, 'not_found')
      const relative = pathname.slice(CONTROL_HTTP_PREFIX.length) || '/'
      const isRead = method === 'GET' || method === 'HEAD'
      if (!isRead && headerValue(req, CSRF_HEADER) !== '1') {
        throw new HttpError(403, '缺少 ' + CSRF_HEADER + ': 1 请求头')
      }
      if (relative === '/meta' && method === 'GET') {
        writeJson(res, 200, {
          chatSessionId: this.deps.getChatSessionId(),
          role: this.deps.role,
          bootId: this.deps.bootId,
          chatModel: await this.deps.getChatModel(),
        })
        return
      }
      if (relative === '/chat/ensure' && method === 'POST') {
        const chatSessionId = await this.deps.ensureChatSession()
        writeJson(res, 200, { chatSessionId })
        return
      }
      if (relative === '/chat/session' && method === 'GET') {
        writeJson(res, 200, { chatSessionId: this.deps.getChatSessionId() })
        return
      }
      if (relative === '/dashboard' && method === 'GET') {
        writeJson(res, 200, this.deps.supervisor.dashboard())
        return
      }
      const dashboardTicketMatch = /^\/dashboard\/tickets\/([^/]+)(\/log)?$/.exec(relative)
      if (dashboardTicketMatch !== null && method === 'GET') {
        let ticketId: string
        try {
          ticketId = decodeURIComponent(dashboardTicketMatch[1] ?? '')
        } catch {
          throw new HttpError(400, '工单 ID 无效')
        }
        if (ticketId.length === 0) throw new HttpError(400, '工单 ID 无效')
        if (dashboardTicketMatch[2] === '/log') {
          const log = this.deps.supervisor.dashboardTicketLog(ticketId)
          if (log === null) throw new HttpError(404, '工单不存在')
          writeJson(res, 200, log)
          return
        }
        const detail = this.deps.supervisor.dashboardTicket(ticketId)
        if (detail === null) throw new HttpError(404, '工单不存在')
        writeJson(res, 200, detail)
        return
      }
      if (relative === '/settings' && method === 'GET') {
        writeJson(res, 200, this.deps.stateConfig.read().settings)
        return
      }
      if (relative === '/settings' && method === 'PATCH') {
        const body = await readJsonBody(req)
        const patch = validateSettingsPatch(body)
        const current = this.deps.stateConfig.read()
        const securityChanged = SECURITY_KEYS.filter(key => {
          const next = patch[key]
          if (next === undefined) return false
          return current.settings[key] !== next
        })
        const reflectionChanged = patch.reflection !== undefined
        const updated = this.deps.stateConfig.updateStateConfig(state => applySettingsPatch(state, patch))
        if (securityChanged.length > 0) {
          try {
            this.deps.writeAudit({
              event: 'settings.security_changed',
              changed: securityChanged,
              settings: Object.fromEntries(securityChanged.map(key => [key, updated.settings[key]])),
            })
          } catch { /* audit failure must not undo the settings write */ }
        }
        if (reflectionChanged) {
          try { await this.deps.supervisor.syncReflectionSchedule() } catch { /* schedule sync is best effort */ }
        }
        this.deps.channelManager.syncFromSettings?.()
        writeJson(res, 200, updated.settings)
        return
      }
      if (relative === '/reflection/run' && method === 'POST') {
        const body = await readJsonBody(req)
        const options: { force?: boolean; forDate?: string } = {}
        if ('force' in body) {
          if (typeof body.force !== 'boolean') throw new HttpError(400, 'force 必须是布尔值')
          options.force = body.force
        }
        if ('forDate' in body) {
          if (typeof body.forDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.forDate)) {
            throw new HttpError(400, 'forDate 必须是 YYYY-MM-DD')
          }
          options.forDate = body.forDate
        }
        const result = await this.deps.supervisor.runReflection(options)
        writeJson(res, 200, result ?? { ok: true })
        return
      }
      if (relative === '/channels' && method === 'GET') {
        writeJson(res, 200, { channels: this.deps.channelManager.statusSnapshots() })
        return
      }
      const channelMatch = /^\/channels\/([^/]+)\/(login|logout|reconnect|pause)$/.exec(relative)
      const pollMatch = /^\/channels\/([^/]+)\/login\/poll$/.exec(relative)
      if (channelMatch !== null && method === 'POST') {
        const channelId = channelIdOf(decodeURIComponent(channelMatch[1] ?? ''))
        const action = channelMatch[2]
        if (action === 'login') {
          writeJson(res, 200, await this.deps.channelManager.startLogin(channelId))
          return
        }
        if (action === 'logout') {
          await this.deps.channelManager.logout(channelId)
          writeJson(res, 200, { ok: true, status: this.deps.channelManager.statusSnapshots().find(item => item.channelId === channelId) })
          return
        }
        if (action === 'reconnect') {
          await this.deps.channelManager.reconnect(channelId)
          writeJson(res, 200, { ok: true, status: this.deps.channelManager.statusSnapshots().find(item => item.channelId === channelId) })
          return
        }
        const body = await readJsonBody(req)
        if (typeof body.paused !== 'boolean') throw new HttpError(400, 'paused 必须是布尔值')
        writeJson(res, 200, this.deps.channelManager.setChannelPaused(channelId, body.paused))
        return
      }
      if (pollMatch !== null && method === 'POST') {
        const channelId = channelIdOf(decodeURIComponent(pollMatch[1] ?? ''))
        writeJson(res, 200, await this.deps.channelManager.pollLogin(channelId))
        return
      }
      throw new HttpError(404, 'not_found')
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500
      const message = error instanceof HttpError ? error.message : errorText(error)
      if (!res.headersSent) {
        writeJson(res, status, { error: message })
      } else {
        try { res.end() } catch { /* ignore */ }
      }
    }
  }
}

export function createControlHttpRouter(deps: ControlHttpDeps): ControlHttpRouter {
  return new ControlHttpRouter(deps)
}
