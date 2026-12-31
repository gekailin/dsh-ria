import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { appendDailyLog } from './storage/daily-logs.ts'
import { RiaStorage } from './storage/storage.ts'
import { normalizeCwd } from './storage/rules.ts'
import { StateConfigStore, cleanupStateTmp } from './storage/state-config.ts'
import { ExecutorRegistry } from './executor/registry.ts'
import { DshHostSchedulePort, DshSessionDriver } from './executor/dsh/index.ts'
import { AcpDriver } from './executor/acp/index.ts'
import type { AcpDriverOptions } from './executor/acp/index.ts'
import { inspectorRootFor } from './executor/dsh/inspector-root.ts'
import type {
  DshAgent,
  DshHostContext,
  DshSession,
  DshSessionEvent,
} from './executor/dsh/host-types.ts'
import type { DshInspectorCreatedResult } from './executor/dsh/dsh-driver.ts'
import { CoreRuntime } from './supervisor/runtime/core-runtime.ts'
import { SupervisorService } from './supervisor/runtime/supervisor-service.ts'
import type { SupervisorBootReconcileResult } from './supervisor/runtime/supervisor-service.ts'
import { formatRestartNotice } from './supervisor/runtime/restart-notice.ts'
import type { RestartNoticeTicketRef } from './supervisor/runtime/restart-notice.ts'
import type { PlanPreStepDecision, PlanPreStepNext, PlanPreStepPayload } from './supervisor/runtime/plan-coordinator.ts'
import {
  LlmJudgePort,
  createLlmPhaseAPort,
  createLlmSemanticGatePort,
  createReadonlyJudgeContext,
} from './supervisor/judge/llm-judge.ts'
import { DshJudgeLlmClient } from './supervisor/judge/llm-client.ts'
import type { DshJudgeLlmHost, JudgeLlmRoute } from './supervisor/judge/llm-client.ts'
import type { HostQueryPort, ChatHostPort, ChatSessionDrivePort } from './chat/types.ts'
import { RecentUserBuffer } from './chat/recent-user-buffer.ts'
import { ChatOutboundAdapter } from './chat/outbound.ts'
import { ChatAgentsMdSyncer } from './chat/agents-md-syncer.ts'
import { ChatSessionController } from './chat/chat-controller.ts'
import { ChannelManager } from './channels/channel-manager.ts'
import { validateOutboundPath } from './channels/path-guard.ts'
import { ControlHttpRouter } from './control-http.ts'
import type { ControlHttpServer } from './control-http.ts'
import { createInspectorReadonlyTools } from './supervisor/inspector/readonly-tools.ts'
import { createInspectorSessionReviewTools } from './supervisor/inspector/session-review/index.ts'
import { migrateLegacyInspectorSessionTitles } from './supervisor/inspector/session-title.ts'
import type { SessionReviewHost, SessionSnapshotItem } from './supervisor/inspector/session-review/types.ts'
import type { InspectorReadonlyTool, InspectorReadonlyToolset } from './supervisor/inspector/readonly-tools.ts'
import type { InspectorSessionReviewToolset } from './supervisor/inspector/session-review/toolset.ts'

export interface AcpDriverDeclaration {
  name: string
  command: string
  args?: string[]
  env?: Record<string, string>
}

export interface RiaPluginConfig {
  stateDir?: string
  role?: 'master' | 'relay'
  chatPreset?: string
  /**
   * Additional ACP v1 drivers registered as `acp:<name>`. Merged with
   * `state.json` `drivers.acp`; when both declare the same name, this list wins.
   */
  acpDrivers?: AcpDriverDeclaration[]
}

export interface RiaPluginContext extends DshHostContext {
  readonly webServer?: ControlHttpServer
  readonly sessionPersistence?: SessionReviewHost['sessionPersistence']
  readonly sessionProjectionCache?: SessionReviewHost['sessionProjectionCache']
  readonly logger?: {
    info?(message: string): void
    warn?(message: string): void
    error?(message: string): void
  }
  effect?<T>(callback: () => T, label?: string): T
  get?<T = unknown>(name: string): T | undefined
}

function resolveDshHome(): string {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim().length > 0) return configured
  return join(homedir(), '.dsh')
}

function optionalService<T>(ctx: RiaPluginContext, name: string): T | undefined {
  let getter: RiaPluginContext['get']
  try {
    getter = ctx.get
  } catch {
    getter = undefined
  }
  if (typeof getter === 'function') {
    try {
      const viaGetter = getter.call(ctx, name) as T | undefined
      if (viaGetter !== undefined) return viaGetter
    } catch { /* fall back to direct property access */ }
  }
  try {
    const direct = (ctx as unknown as Record<string, unknown>)[name]
    return direct as T | undefined
  } catch {
    return undefined
  }
}

/**
 * Builds a structural host slice for Step 2 helpers whose direct property
 * reads would otherwise require every optional service in the plugin's inject
 * list. Optional services still resolve through ctx.get() as designed.
 */
function createSafeHostContext(ctx: RiaPluginContext): DshHostContext {
  return {
    on: ((event, listener, options) => ctx.on(event, listener, options)) as DshHostContext['on'],
    sessionController: ctx.sessionController,
    sessions: ctx.sessions,
    agents: ctx.agents,
    llm: ctx.llm,
    get sessionQuery() { return optionalService<DshHostContext['sessionQuery']>(ctx, 'sessionQuery') },
    get sessionPersistence() { return optionalService<DshHostContext['sessionPersistence']>(ctx, 'sessionPersistence') },
    get sessionProjections() { return optionalService<DshHostContext['sessionProjections']>(ctx, 'sessionProjections') },
    get modelController() { return optionalService<DshHostContext['modelController']>(ctx, 'modelController') },
    get agentPresets() { return optionalService<DshHostContext['agentPresets']>(ctx, 'agentPresets') },
    get agentDefaultModel() { return optionalService<DshHostContext['agentDefaultModel']>(ctx, 'agentDefaultModel') },
    get sandboxPolicy() { return optionalService<DshHostContext['sandboxPolicy']>(ctx, 'sandboxPolicy') },
    get permissionPresets() { return optionalService<DshHostContext['permissionPresets']>(ctx, 'permissionPresets') },
    get approval() { return optionalService<DshHostContext['approval']>(ctx, 'approval') },
    get userQuestions() { return optionalService<DshHostContext['userQuestions']>(ctx, 'userQuestions') },
    get jobs() { return optionalService<DshHostContext['jobs']>(ctx, 'jobs') },
    get subagents() { return optionalService<DshHostContext['subagents']>(ctx, 'subagents') },
    get attachments() { return optionalService<DshHostContext['attachments']>(ctx, 'attachments') },
    get compaction() { return optionalService<DshHostContext['compaction']>(ctx, 'compaction') },
    get commands() { return optionalService<DshHostContext['commands']>(ctx, 'commands') },
    get workspaceRegistry() { return optionalService<DshHostContext['workspaceRegistry']>(ctx, 'workspaceRegistry') },
    get schedule() { return optionalService<DshHostContext['schedule']>(ctx, 'schedule') },
    get workingDirectory() { return optionalService<DshHostContext['workingDirectory']>(ctx, 'workingDirectory') },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeAcpDriverOption(name: string, raw: unknown): AcpDriverOptions | null {
  if (!isRecord(raw)) return null
  if (name.trim().length === 0 || name !== name.trim() || /[\s:]/.test(name)) return null
  const command = raw.command
  if (typeof command !== 'string' || command.trim().length === 0) return null
  let args: string[] | undefined
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || !raw.args.every(item => typeof item === 'string')) return null
    args = [...raw.args]
  }
  let env: Record<string, string> | undefined
  if (raw.env !== undefined) {
    if (!isRecord(raw.env)) return null
    env = {}
    for (const [key, value] of Object.entries(raw.env)) {
      if (typeof value !== 'string') return null
      env[key] = value
    }
  }
  return {
    name,
    command,
    ...(args === undefined ? {} : { args }),
    ...(env === undefined ? {} : { env }),
  }
}

function collectAcpDriverOptions(
  configDrivers: readonly AcpDriverDeclaration[] | undefined,
  stateDrivers: Readonly<Record<string, { command: string; args?: string[]; env?: Record<string, string> }>> | undefined,
): { options: AcpDriverOptions[]; issues: string[] } {
  const options = new Map<string, AcpDriverOptions>()
  const issues: string[] = []
  for (const [name, raw] of Object.entries(stateDrivers ?? {})) {
    const option = normalizeAcpDriverOption(name, raw)
    if (option === null) issues.push(`state drivers.acp.${name}: invalid name, command, args or env`)
    else options.set(option.name, option)
  }
  for (const rawDriver of configDrivers ?? []) {
    const raw = isRecord(rawDriver) ? rawDriver : undefined
    const name = typeof raw?.name === 'string' ? raw.name : ''
    const option = normalizeAcpDriverOption(name, raw)
    if (option === null) {
      issues.push(`config.acpDrivers entry ${JSON.stringify(name)}: invalid name, command, args or env`)
      continue
    }
    options.set(option.name, option)
  }
  return { options: [...options.values()], issues }
}

function uniqueTicketIds(ids: readonly string[]): string[] {
  return [...new Set(ids)]
}

function routeOf(selection: unknown): JudgeLlmRoute | undefined {
  if (!isRecord(selection)) return undefined
  const provider = selection.provider
  const model = selection.model
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (typeof model !== 'string' || model.length === 0) return undefined
  const reasoningEffort = selection.reasoningEffort
  return {
    provider,
    model,
    ...(typeof reasoningEffort === 'string' && reasoningEffort.length > 0 ? { reasoningEffort } : {}),
  }
}

function routeFromModelSelectionProjection(values: unknown): JudgeLlmRoute | undefined {
  if (!isRecord(values) || !isRecord(values.modelSelection)) return undefined
  const selection = values.modelSelection
  for (const candidate of [selection.pending, selection.next, selection.current, selection.lastUsed, selection]) {
    const route = routeOf(candidate)
    if (route !== undefined) return route
  }
  return undefined
}

/**
 * Supervisor Judge calls follow the Chat session's current model selection.
 * The live Agent wins; a cold session falls back to its request header and then
 * projections; a brand-new Chat session returns null for the built-in fallback.
 */
export async function resolveChatModelRoute(
  ctx: RiaPluginContext,
  getChatSessionId: () => string | null,
  signal?: AbortSignal,
): Promise<JudgeLlmRoute | null> {
  signal?.throwIfAborted()
  const sessionId = getChatSessionId()
  if (sessionId === null) return null
  const agent = ctx.agents.get(sessionId)
  const live = routeOf(agent?.model.current())
  if (live !== undefined) return live
  const session = ctx.sessions.get(sessionId) as unknown as {
    requestHeader?(): unknown
  } | undefined
  if (typeof session?.requestHeader === 'function') {
    try {
      const header = session.requestHeader()
      if (isRecord(header) && isRecord(header.config)) {
        const configRoute = routeOf(header.config)
        if (configRoute !== undefined) return configRoute
      }
    } catch { /* fall through to projections */ }
  }
  // Zero-I/O cache lookup before falling back to full cold projection load.
  const persistence = optionalService<DshHostContext['sessionPersistence']>(ctx, 'sessionPersistence')
  const projections = optionalService<DshHostContext['sessionProjections']>(ctx, 'sessionProjections')
  if (persistence?.stat !== undefined && projections !== undefined) {
    try {
      const stat = await persistence.stat(sessionId, signal === undefined ? undefined : { signal })
      const rawHeader = stat?.header
      if (rawHeader !== undefined && typeof rawHeader.id === 'string' && rawHeader.id.length > 0) {
        const cached = projections.getProjectionsFromCache({
          id: rawHeader.id,
          createdAt: typeof rawHeader.createdAt === 'number' ? rawHeader.createdAt : 0,
          ...(typeof rawHeader.cwd === 'string' ? { cwd: rawHeader.cwd } : {}),
          ...(typeof rawHeader.origin === 'string' ? { origin: rawHeader.origin } : {}),
          ...(typeof rawHeader.parentSession === 'string' ? { parentSession: rawHeader.parentSession } : {}),
          ...(typeof rawHeader.agentPreset === 'string' ? { agentPreset: rawHeader.agentPreset } : {}),
        }, ['modelSelection'])
        const route = routeFromModelSelectionProjection(cached?.values)
        if (route !== undefined) return route
      }
    } catch { /* fall through to sessionController.projections */ }
  }
  const controller = ctx.sessionController as unknown as {
    projections?(request: { sessionId: string }, signal: AbortSignal): Promise<unknown>
  }
  if (typeof controller.projections === 'function') {
    try {
      const projection = await controller.projections(
        { sessionId },
        signal ?? new AbortController().signal,
      )
      const values = isRecord(projection) && isRecord(projection.values) ? projection.values : projection
      const route = routeFromModelSelectionProjection(values)
      if (route !== undefined) return route
    } catch { /* no persisted projection yet */ }
  }
  return null
}

/** Resolve a host workspace hint using its title and default environment directory. */
export async function resolveHostWorkspaceCandidate(
  ctx: RiaPluginContext,
  hint: string,
): Promise<{ workspaceId?: string; name?: string; driverId: string; cwd: string } | null> {
  const registry = optionalService<DshHostContext['workspaceRegistry']>(ctx, 'workspaceRegistry')
  if (registry === undefined) return null
  const trimmed = hint.trim()
  if (trimmed.length === 0) return null
  const mainDirectoryOf = (workspace: { readonly defaultEnvironmentId?: string }): string | undefined => {
    const environmentId = workspace.defaultEnvironmentId
    if (environmentId === undefined || registry.environments === undefined) return undefined
    try {
      const dir = registry.environments.mainDirectory(environmentId)
      return typeof dir === 'string' && dir.length > 0 ? dir : undefined
    } catch {
      return undefined
    }
  }
  if (typeof registry.resolveByPath === 'function') {
    try {
      const byPath = await registry.resolveByPath(trimmed)
      if (byPath !== undefined) {
        const cwd = mainDirectoryOf(byPath) ?? trimmed
        return {
          ...(byPath.id === undefined ? {} : { workspaceId: byPath.id }),
          ...(byPath.title === undefined ? {} : { name: byPath.title }),
          driverId: 'dsh',
          cwd,
        }
      }
    } catch {
      // DSH resolveByPath rejects during realpath when the hint is a title or missing path.
    }
  }
  if (typeof registry.list === 'function') {
    const needle = trimmed.toLowerCase()
    const all = registry.list()
    const exactId = all.filter(workspace => workspace.id !== undefined && workspace.id.toLowerCase() === needle)
    const matches = exactId.length > 0
      ? exactId
      : all.filter(workspace => workspace.title !== undefined && workspace.title.trim().toLowerCase() === needle)
    if (matches.length === 1 && matches[0] !== undefined) {
      const matched = matches[0]
      const cwd = mainDirectoryOf(matched)
      if (cwd !== undefined) {
        return {
          ...(matched.id === undefined ? {} : { workspaceId: matched.id }),
          ...(matched.title === undefined ? {} : { name: matched.title }),
          driverId: 'dsh',
          cwd,
        }
      }
    }
  }
  return null
}

function createChatHostPort(ctx: RiaPluginContext): ChatHostPort {
  const persistence = optionalService<RiaPluginContext['sessionPersistence']>(ctx, 'sessionPersistence')
  const attachments = optionalService<ChatHostPort['attachments']>(ctx, 'attachments')
  const workspaceRegistry = optionalService<DshHostContext['workspaceRegistry']>(ctx, 'workspaceRegistry')
  return {
    ...(attachments === undefined ? {} : { attachments }),
    async createSession(request) {
      const created = await ctx.sessionController.create({
        cwd: request.cwd,
        agentPreset: request.agentPreset,
      })
      return { sessionId: created.sessionId }
    },
    async attachWorkspaceSession(sessionId, cwd) {
      if (workspaceRegistry === undefined) return
      try {
        const workspace = typeof workspaceRegistry.create === 'function'
          ? await workspaceRegistry.create(cwd, 'Ria')
          : await workspaceRegistry.resolveByPath?.(cwd)
        if (workspace !== undefined) await workspace.attachSession(sessionId)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const logger = optionalService<RiaPluginContext['logger']>(ctx, 'logger')
        try { logger?.warn?.('dsh-ria: could not attach Chat session ' + sessionId + ' to workspace for ' + cwd + ': ' + message) } catch { /* best effort */ }
      }
    },
    async resolveAgent(sessionId) {
      const resolved = await ctx.sessionController.resolveAgent(sessionId)
      return 'agent' in resolved ? resolved.agent : undefined
    },
    getAgent(sessionId) {
      return ctx.agents.get(sessionId)
    },
    async listSessions(signal) {
      const listed = await ctx.sessionController.list({}, signal)
      const archived = new Set(
        (workspaceRegistry?.archivedSessionIds ?? []).map(item => String(item)),
      )
      return listed.items.map(item => {
        const metadata = item.projections?.values?.sessionListMetadata
        let lastPromptAt: number | null | undefined
        if (isRecord(metadata)) {
          if (metadata.lastPromptAt === null) lastPromptAt = null
          else if (typeof metadata.lastPromptAt === 'number') lastPromptAt = metadata.lastPromptAt
        }
        return {
          sessionId: item.sessionId,
          archived: archived.has(item.sessionId) || item.projections?.values?.archived === true,
          ...(item.blank === undefined ? {} : { blank: item.blank }),
          ...(typeof item.projections?.values?.title === 'string' ? { title: item.projections.values.title } : {}),
          ...(lastPromptAt === undefined ? {} : { lastPromptAt }),
        }
      })
    },
    async renameSession(sessionId, title) {
      await ctx.sessionController.rename({ sessionId, title })
    },
    async flushSession(session) {
      await ctx.sessions.flush(session)
    },
    async readSessionEvents(sessionId, options, signal) {
      const live = ctx.sessions.get(sessionId)
      if (live !== undefined) return live.snapshotEvents()
      const controller = ctx.sessionController as unknown as {
        events?(
          request: { address: { kind: 'session'; sessionId: string }; maxMessages?: number },
          signal: AbortSignal,
        ): Promise<{ records?: readonly { type?: string; event?: DshSessionEvent }[] }>
      }
      if (typeof controller.events === 'function') {
        try {
          const page = await controller.events(
            { address: { kind: 'session', sessionId }, maxMessages: options.maxMessages },
            signal,
          )
          const events: DshSessionEvent[] = []
          for (const record of page.records ?? []) {
            if (record.type === 'event' && record.event !== undefined) events.push(record.event)
          }
          return events
        } catch { /* fall through to persistence */ }
      }
      if (persistence !== undefined) {
        try {
          const handle = await persistence.open(sessionId, 'read', { signal })
          try {
            const { events } = await handle.read(0, undefined, { signal })
            const mapped: DshSessionEvent[] = []
            for (let index = 0; index < events.length; index += 1) {
              const event = events[index]
              if (event === undefined) continue
              const record = event as unknown as Record<string, unknown>
              const surfaceOp = record.surfaceOp
              mapped.push({
                type: event.type,
                seq: typeof event.seq === 'number' ? event.seq : index,
                time: typeof event.time === 'number' ? event.time : 0,
                data: event.data ?? {},
                ...(surfaceOp === undefined ? {} : { surfaceOp: surfaceOp as DshSessionEvent['surfaceOp'] }),
              })
            }
            return mapped
          } finally {
            await handle.close()
          }
        } catch { /* best-effort cold hydration */ }
      }
      return []
    },
  }
}

function renderSessionReviewHost(ctx: RiaPluginContext): SessionReviewHost | null {
  const persistence = optionalService<RiaPluginContext['sessionPersistence']>(ctx, 'sessionPersistence')
  if (persistence === undefined) return null
  const projectionCache = optionalService<RiaPluginContext['sessionProjectionCache']>(ctx, 'sessionProjectionCache')
  const workspaceRegistry = optionalService<SessionReviewHost['workspaceRegistry']>(ctx, 'workspaceRegistry')
  return {
    sessions: ctx.sessions as unknown as SessionReviewHost['sessions'],
    sessionPersistence: persistence,
    ...(projectionCache === undefined ? {} : { sessionProjectionCache: projectionCache }),
    ...(workspaceRegistry === undefined ? {} : { workspaceRegistry }),
  }
}

export class RiaBootstrap {
  readonly ctx: RiaPluginContext
  readonly config: RiaPluginConfig
  readonly riaRoot: string
  readonly role: 'master' | 'relay'
  readonly bootId: string
  readonly stateConfig: StateConfigStore
  storage: RiaStorage | undefined
  registry: ExecutorRegistry | undefined
  driver: DshSessionDriver | undefined
  readonly acpDrivers: AcpDriver[] = []
  core: CoreRuntime | undefined
  supervisor: SupervisorService | undefined
  recentUserBuffer: RecentUserBuffer | undefined
  chatOutbound: ChatOutboundAdapter | undefined
  agentsMdSyncer: ChatAgentsMdSyncer | undefined
  chatController: ChatSessionController | undefined
  channelManager: ChannelManager | undefined
  controlHttp: ControlHttpRouter | undefined
  private readonly disposers: Array<() => void> = []
  private readonly inspectorDisposers = new Map<string, () => void>()
  private startPromise: Promise<void> | null = null
  private restartNoticePending: string | null = null
  private restartNoticeSending: Promise<void> | null = null
  private restartNoticeTicketIds: string[] = []
  private restartNoticeSent = false
  private disposed = false

  constructor(ctx: RiaPluginContext, config: RiaPluginConfig = {}) {
    this.ctx = ctx
    this.config = config
    this.riaRoot = config.stateDir ?? join(resolveDshHome(), 'state', 'ria')
    mkdirSync(this.riaRoot, { recursive: true, mode: 0o700 })
    cleanupStateTmp(this.riaRoot)
    this.stateConfig = new StateConfigStore(this.riaRoot)
    this.role = config.role ?? this.stateConfig.read().role
    this.bootId = 'boot-' + randomBytes(4).toString('hex')
    if (this.role === 'relay') {
      try {
        this.driver = new DshSessionDriver(createSafeHostContext(ctx), { inspectorRoot: inspectorRootFor(this.riaRoot) })
      } catch { /* relay stays a lightweight placeholder even without full host services */ }
      this.log('info', 'dsh-ria relay mode: state.sqlite, Chat, Supervisor, reflection and channels are disabled')
      return
    }
    this.setupMaster()
  }

  private log(level: 'info' | 'warn' | 'error', message: string): void {
    const logger = optionalService<RiaPluginContext['logger']>(this.ctx, 'logger')
    const target = logger?.[level]
    if (typeof target === 'function') {
      try { target.call(logger, message) } catch { /* logging is best effort */ }
    }
  }

  reportError(error: unknown): void {
    this.log('error', error instanceof Error ? error.message : String(error))
  }

  private writeAudit(entry: Record<string, unknown>): void {
    try {
      appendDailyLog(
        this.riaRoot,
        'audit',
        entry,
        Date.now(),
        this.stateConfig.read().settings.logRetentionDays,
      )
    } catch { /* audit failure must not break control flow */ }
  }

  private setupMaster(): void {
    const ctx = this.ctx
    const host = createSafeHostContext(ctx)
    const storage = new RiaStorage(this.riaRoot)
    this.storage = storage
    const registry = new ExecutorRegistry()
    this.registry = registry
    const getChatSessionId = (): string | null => this.stateConfig.read().chatSessionId
    const getSettings = (): ReturnType<StateConfigStore['read']>['settings'] => this.stateConfig.read().settings
    const driver = new DshSessionDriver(host, {
      inspectorRoot: inspectorRootFor(this.riaRoot),
      onInspectorCreated: (agent, spec) => this.mountInspectorTools(agent, spec),
      onAudit: entry => this.writeAudit(entry),
    })
    this.driver = driver
    registry.registerDriver(driver)
    const acpConfig = collectAcpDriverOptions(this.config.acpDrivers, this.stateConfig.read().drivers.acp)
    for (const issue of acpConfig.issues) {
      this.log('warn', `dsh-ria: skipped ACP driver config: ${issue}`)
    }
    for (const option of acpConfig.options) {
      let acpDriver: AcpDriver | undefined
      try {
        acpDriver = new AcpDriver({
          ...option,
          seedSeq: executorId => storage.getExecutor(executorId)?.lastObservedSeq ?? 0,
          onAudit: entry => this.writeAudit(entry),
        })
        registry.registerDriver(acpDriver)
        this.acpDrivers.push(acpDriver)
        this.writeAudit({ event: 'acp.driver.registered', driverId: acpDriver.driverId, scope: 'startup' })
      } catch (error) {
        try { acpDriver?.dispose() } catch { /* ignore cleanup failure */ }
        this.log('warn', `dsh-ria: failed to register ACP driver ${option.name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const hostSchedule = new DshHostSchedulePort(host)
    const chatHost = createChatHostPort(ctx)
    const buffer = new RecentUserBuffer({
      getChatSessionId,
      host: chatHost,
      clearTurnScopedSets: () => { this.core?.clearTurnScopedSets() },
      getUsedContextAssistTickets: () => this.core?.contextAssistUsedTickets() ?? [],
      getActiveVerdictTicketIds: () => {
        const core = this.core
        if (core === undefined) return []
        return [...core.engine.state.activeVerdicts.values()].map(entry => entry.ticketId)
      },
    })
    this.recentUserBuffer = buffer
    const outbound = new ChatOutboundAdapter({
      buffer,
      host: chatHost,
      storage,
      getChatSessionId,
      writeAudit: entry => this.writeAudit(entry),
    })
    this.chatOutbound = outbound

    // Shared Chat model resolver; future Settings page can layer
    // `supervisorConfig.model ?? resolveChatModel(signal)` and
    // `inspectorConfig.model ?? resolveChatModel(signal)` here.
    const resolveChatModel = (signal?: AbortSignal): Promise<JudgeLlmRoute | null> =>
      resolveChatModelRoute(ctx, getChatSessionId, signal)
    const judgeClient = new DshJudgeLlmClient({
      riaRoot: this.riaRoot,
      host: host as unknown as DshJudgeLlmHost,
      resolveRoute: signal => resolveChatModel(signal),
      logRetentionDays: () => getSettings().logRetentionDays,
    })
    const judge = new LlmJudgePort(judgeClient, { context: createReadonlyJudgeContext(storage) })
    const core = new CoreRuntime({
      riaRoot: this.riaRoot,
      storage,
      registry,
      judge,
      chat: outbound,
      schedule: hostSchedule,
      stateConfig: this.stateConfig,
      bootId: this.bootId,
      getChatModel: () => resolveChatModel(),
      wasMessageDelivered: messageId => outbound.wasMessageDelivered(messageId),
    })
    this.core = core
    const supervisor = new SupervisorService({
      core,
      chat: outbound,
      hostSchedule,
      semanticGate: createLlmSemanticGatePort(judgeClient),
      phaseA: createLlmPhaseAPort(judgeClient),
      resolveHostWorkspace: hint => resolveHostWorkspaceCandidate(ctx, hint),
      writeAudit: entry => this.writeAudit(entry),
    })
    this.supervisor = supervisor

    const syncer = new ChatAgentsMdSyncer({
      riaRoot: this.riaRoot,
      storage,
      getSettings,
    })
    this.agentsMdSyncer = syncer

    const channelManager = new ChannelManager({
      riaRoot: this.riaRoot,
      getSettings,
      submitHumanMessage: input => {
        const controller = this.chatController
        if (controller === undefined) return Promise.reject(new Error('Chat controller is not ready'))
        return controller.submitHumanMessage(input)
      },
    })
    this.channelManager = channelManager

    const hostQuery: HostQueryPort = {
      readTranscript: async (target, options) => registry.readTranscript(target, options),
      listModels: async driverId => registry.listModels(driverId ?? 'dsh'),
      listPresets: async driverId => registry.listPresets(driverId ?? 'dsh'),
      listDrivers: async () => registry.listDrivers()
        .slice()
        .sort()
        .flatMap(driverId => {
          const driver = registry.getDriver(driverId)
          return driver === undefined
            ? []
            : [{ driverId, kind: driver.kind, capabilities: driver.capabilities }]
        }),
      listHostSessions: async options => {
        const groups = await registry.listSessionsByDriver()
        const executors = new Map(storage.listExecutors().map(executor => [executor.executorId, executor]))
        const sessions = []
        const errors: Array<{ driverId: string; error: string }> = []
        for (const group of groups) {
          if (options?.driverId !== undefined && group.driverId !== options.driverId) continue
          if (group.error !== undefined) errors.push({ driverId: group.driverId, error: group.error })
          for (const snapshot of group.sessions) {
            const executor = executors.get(snapshot.executorId)
            sessions.push({
              ...snapshot,
              managed: executor !== undefined,
              mode: executor?.mode ?? null,
              enrolled: executor !== undefined && executor.mode !== 'unfollowed' && !executor.archived,
            })
          }
        }
        sessions.sort((left, right) =>
          left.driverId.localeCompare(right.driverId) || left.executorId.localeCompare(right.executorId))
        errors.sort((left, right) => left.driverId.localeCompare(right.driverId))
        return { sessions, errors }
      },
    }
    const chatController = new ChatSessionController({
      host: chatHost,
      supervisor,
      buffer,
      hostQuery,
      riaRoot: this.riaRoot,
      ...(this.config.chatPreset === undefined ? {} : { chatPreset: this.config.chatPreset }),
      hostSchedule,
      channelSend: channelManager,
      channelPathGuard: filePath => {
        const guarded = validateOutboundPath(filePath, {
          riaRoot: this.riaRoot,
          retentionDays: getSettings().logRetentionDays,
        })
        return guarded.ok ? { ok: true } : { ok: false, reason: guarded.reason }
      },
      writeAudit: entry => this.writeAudit(entry),
    })
    this.chatController = chatController

    const controlHttp = new ControlHttpRouter({
      role: 'master',
      bootId: this.bootId,
      getChatSessionId,
      ensureChatSession: () => chatController.ensureChatSession(),
      getChatModel: () => resolveChatModelRoute(ctx, getChatSessionId, new AbortController().signal),
      supervisor,
      stateConfig: this.stateConfig,
      channelManager,
      writeAudit: entry => this.writeAudit(entry),
    })
    this.controlHttp = controlHttp

    const registerAll = (): (() => void) => {
      const listeners: Array<() => void> = []
      listeners.push(ctx.on('agent/created', payload => {
        this.chatController?.onAgentCreated(payload.agent)
        return undefined
      }))
      listeners.push(ctx.on('agent/disposed', payload => {
        this.handleAgentDisposed(payload.agent.id)
      }))
      listeners.push(ctx.on('agent/pre-step', (payload, next) => {
        const controller = this.chatController
        if (controller === undefined) return next()
        return controller.handlePreStep(
          payload as unknown as PlanPreStepPayload,
          next as unknown as PlanPreStepNext,
        ) as unknown as Promise<PlanPreStepDecision>
      }))
      // Run before context-producing pre-step handlers so the internal lock wake
      // ends as an empty turn instead of collecting DSH context and starting a step.
      listeners.push(ctx.on('agent/pre-step', (payload, next) => {
        const controller = this.chatController
        if (controller !== undefined && controller.isLockOnlyPreStep(payload as unknown as PlanPreStepPayload)) {
          controller.appendLockGreeting(payload.agent, payload.turn ?? 0, payload.step ?? 0)
          return Promise.resolve({ kind: 'enter', messages: [] } as PlanPreStepDecision)
        }
        return next()
      }, { prepend: true }))
      listeners.push(ctx.on('session/event', (session, event) => {
        const chatSessionId = getChatSessionId()
        if (chatSessionId === null || session.id !== chatSessionId) return
        buffer.onSessionEvent(session.id, event)
        this.channelManager?.handleChatEvent(event)
      }))
      listeners.push(core.liveDecision.onSlotChanged(event => {
        this.channelManager?.handleSlotChanged(event)
      }))
      listeners.push(core.onCognitionsChanged(() => {
        this.agentsMdSyncer?.sync()
      }))
      listeners.push(this.stateConfig.subscribe(() => {
        this.agentsMdSyncer?.sync()
        this.channelManager?.syncFromSettings()
      }))
      const webServer = optionalService<ControlHttpServer>(ctx, 'webServer')
      if (webServer !== undefined) {
        listeners.push(controlHttp.attach(webServer))
      }
      return () => {
        for (const dispose of listeners.splice(0).reverse()) {
          try { dispose() } catch { /* ignore */ }
        }
      }
    }
    this.disposers.push(
      typeof ctx.effect === 'function'
        ? ctx.effect(() => registerAll(), 'dsh-ria listeners')
        : registerAll(),
    )
    const existingChatId = getChatSessionId()
    if (existingChatId !== null) {
      const existing = ctx.agents.get(existingChatId)
      if (existing !== undefined) chatController.onAgentCreated(existing)
    }
  }

  private mountInspectorTools(
    agent: DshAgent,
    spec: { allowInheritedTools?: readonly string[] },
  ): DshInspectorCreatedResult | void {
    if (this.disposed) return
    const storage = this.storage
    const registry = this.registry
    if (storage === undefined || registry === undefined) return
    const degraded = spec.allowInheritedTools !== undefined && spec.allowInheritedTools.length === 0
    const readonlyTools: InspectorReadonlyToolset = createInspectorReadonlyTools({
      registry,
      storage,
      riaRoot: this.riaRoot,
      ...(this.core === undefined ? {} : { clock: this.core.clock }),
    })
    let reviewTools: InspectorSessionReviewToolset | undefined
    if (!degraded) {
      const host = renderSessionReviewHost(this.ctx)
      if (host !== null) {
        reviewTools = createInspectorSessionReviewTools({
          host,
          storage,
          includeArchivedByDefault: false,
        })
      }
    }
    const definitions: unknown[] = []
    const readonlyOutput = {
      schema: { type: 'object', additionalProperties: true },
      render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
    }
    for (const tool of readonlyTools.tools) {
      // Non-degraded Inspectors use the richer session-review surface; the two
      // legacy transcript tools stay mounted only on degraded sessions.
      if (!degraded && tool.name !== 'ria_inspector_storage_read') continue
      definitions.push({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        output: readonlyOutput,
        isConcurrencySafe: () => true,
        execute: async (args: unknown) => tool.execute(args),
      })
    }
    for (const tool of reviewTools?.tools ?? []) {
      definitions.push({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        output: tool.output,
        isConcurrencySafe: () => true,
        execute: async (args: unknown, exec?: { signal?: AbortSignal }) =>
          tool.execute(args as Record<string, unknown> | undefined, exec),
      })
    }
    const toolsService = agent.ctx.tools
    const register = toolsService.register
    if (typeof register === 'function') {
      let registered: (() => void) | undefined
      const apply = (): (() => void) => {
        const disposers: Array<() => void> = []
        for (const definition of definitions) {
          const disposer = register.call(toolsService, definition)
          if (typeof disposer === 'function') disposers.push(disposer)
        }
        return () => {
          if (registered !== undefined && this.inspectorDisposers.get(agent.id) === registered) {
            this.inspectorDisposers.delete(agent.id)
          }
          for (const dispose of disposers.splice(0).reverse()) {
            try { dispose() } catch { /* ignore */ }
          }
        }
      }
      const dispose = typeof agent.ctx.effect === 'function'
        ? agent.ctx.effect(() => apply(), 'dsh-ria inspector tools')
        : apply()
      registered = dispose
      this.inspectorDisposers.set(agent.id, dispose)
    }
    return degraded ? { allowInheritedTools: [] } : undefined
  }

  /** Drop per-agent registrations when the host reclaims an agent so resume can remount. */
  handleAgentDisposed(agentId: string): void {
    this.chatController?.onAgentDisposed(agentId)
    const dispose = this.inspectorDisposers.get(agentId)
    this.inspectorDisposers.delete(agentId)
    if (dispose !== undefined) {
      try { dispose() } catch { /* the host already disposed the agent effect */ }
    }
  }

  /**
   * Idempotently adopt Ria-managed DSH sessions that the host never grouped.
   * Only Ria-created, still-managed top-level sessions are candidates; user
   * sessions, Inspectors, archived executors, subagents and side sessions are
   * left untouched. Failures are logged and never block startup.
   */
  private async reconcileWorkspaceSessions(): Promise<void> {
    const storage = this.storage
    const driver = this.driver
    if (storage === undefined || driver === undefined) return
    const registry = optionalService<DshHostContext['workspaceRegistry']>(this.ctx, 'workspaceRegistry')
    if (registry === undefined || typeof registry.resolveBySession !== 'function') return
    const archivedIds = new Set(registry.archivedSessionIds ?? [])
    const inspectorRoot = normalizeCwd('dsh', inspectorRootFor(normalizeCwd('dsh', this.riaRoot)))
    const candidates = storage.listExecutors().filter(executor =>
      executor.driverId === 'dsh'
      && executor.createdBy === 'ria'
      && executor.mode !== 'unfollowed'
      && !executor.archived
      && !archivedIds.has(executor.executorId)
      && normalizeCwd('dsh', executor.cwd) !== inspectorRoot)
    if (candidates.length === 0) return
    let items: readonly { readonly sessionId: string; readonly origin?: string; readonly cwd?: string }[]
    try {
      items = (await this.ctx.sessionController.list({}, new AbortController().signal)).items
    } catch (error) {
      this.log('warn', 'dsh-ria: workspace reconciliation could not list sessions: ' + (error instanceof Error ? error.message : String(error)))
      return
    }
    const summaries = new Map(items.map(item => [item.sessionId, item]))
    let attached = 0
    for (const executor of candidates) {
      if (this.disposed) return
      const summary = summaries.get(executor.executorId)
      if (summary === undefined) continue
      if (summary.origin === 'subagent' || summary.origin === 'side') continue
      if (registry.resolveBySession(executor.executorId) !== undefined) continue
      const cwd = summary.cwd ?? executor.cwd
      if (cwd.length === 0) continue
      if (normalizeCwd('dsh', cwd) === inspectorRoot) continue
      const workspaceTitle = storage.getWorkspaceByLocator(executor.driverId, executor.cwd)?.name
        ?? (basename(cwd) || cwd)
      const attachedOk = await driver.ensureWorkspaceMembership(executor.executorId, cwd, { workspaceTitle })
      if (attachedOk) {
        attached += 1
      } else {
        this.log('warn', 'dsh-ria: could not attach Ria session ' + executor.executorId + ' to a workspace for ' + cwd)
      }
    }
    if (attached > 0) this.log('info', 'dsh-ria: attached ' + attached + ' Ria session(s) to host workspaces')
  }

  start(): Promise<void> {
    if (this.startPromise !== null) return this.startPromise
    if (this.role === 'relay') {
      this.startPromise = Promise.resolve()
      return this.startPromise
    }
    const promise = (async () => {
      if (this.disposed) return
      const startupStartedAt = Date.now()
      this.agentsMdSyncer?.sync()
      if (this.disposed) return
      await this.chatController?.ensureChatSession()
      if (this.disposed) return
      try {
        await this.reconcileWorkspaceSessions()
      } catch (error) {
        this.log('warn', 'dsh-ria: workspace reconciliation failed: ' + (error instanceof Error ? error.message : String(error)))
      }
      if (this.disposed) return
      this.chatOutbound?.beginBootReconcile()
      let reconcileResult: SupervisorBootReconcileResult | undefined
      try {
        reconcileResult = await this.supervisor?.reconcileOnBoot()
        if (this.disposed) return
        if (reconcileResult !== undefined) {
          // Flush boot reconciliation effects while blocked-settlement notices are
          // still captured, so the single restart alert covers all of them.
          await this.core?.drain()
          const coveredIds = uniqueTicketIds([
            ...reconcileResult.drivers.flatMap(report => report.blockedTicketIds),
            ...reconcileResult.drivers.flatMap(report => report.deferredTicketIds ?? []),
          ])
          await this.chatOutbound?.endBootReconcile(coveredIds)
          try {
            this.armRestartNotice(reconcileResult, startupStartedAt)
          } catch (error) {
            await this.chatOutbound?.releaseBootCovered()
            this.log('warn', `dsh-ria: could not arm restart notice: ${error instanceof Error ? error.message : String(error)}`)
          }
          if (this.chatOutbound !== undefined
            && this.restartNoticePending === null && this.restartNoticeSending === null) {
            await this.chatOutbound.releaseBootCovered()
          }
        } else {
          await this.chatOutbound?.endBootReconcile([])
        }
      } finally {
        await this.chatOutbound?.endBootReconcile([])
      }
      await this.migrateLegacyInspectorTitles()
      if (this.disposed) return
      this.agentsMdSyncer?.sync()
      if (this.disposed) return
      await this.channelManager?.startFromSavedCredentials()
    })()
    this.startPromise = promise
    return promise
  }

  /**
   * Build the one-time startup notice from this boot's reconcile reports and
   * start delivering it without awaiting (a slow Chat must never block startup).
   */
  private armRestartNotice(reports: SupervisorBootReconcileResult, startedAt: number): void {
    if (this.role !== 'master' || this.disposed || this.restartNoticeSent) return
    if (this.restartNoticePending !== null || this.restartNoticeSending !== null) return
    const storage = this.storage
    const outbound = this.chatOutbound
    if (storage === undefined || outbound === undefined) return
    const drivers = reports.drivers
    const recoveredIds = uniqueTicketIds(drivers.flatMap(report => report.recoveredPending))
    const reportBlockedIds = uniqueTicketIds(drivers.flatMap(report => report.blockedTicketIds))
    const existingBlockedIds = uniqueTicketIds(
      storage.listTickets()
        .filter(ticket => ticket.status === 'blocked')
        .map(ticket => ticket.ticketId),
    )
    const reportBlockedSet = new Set(reportBlockedIds)
    const preExistingBlockedIds = existingBlockedIds.filter(ticketId => !reportBlockedSet.has(ticketId))
    const blockedIds = uniqueTicketIds([...reportBlockedIds, ...existingBlockedIds])
    const deferredIds = uniqueTicketIds(drivers.flatMap(report => report.deferredTicketIds ?? []))
    const recoveredSet = new Set(recoveredIds)
    const blockedSet = new Set(blockedIds)
    const deferredSet = new Set(deferredIds)
    const ticketRef = (ticketId: string): RestartNoticeTicketRef => ({
      ticketId,
      status: storage.getTicket(ticketId)?.status ?? 'unknown',
    })
    const runningIds = uniqueTicketIds(
      storage.listTickets()
        .filter(ticket => ticket.status === 'running')
        .map(ticket => ticket.ticketId)
        .filter(ticketId => !recoveredSet.has(ticketId) && !blockedSet.has(ticketId) && !deferredSet.has(ticketId)),
    )
    const message = formatRestartNotice({
      pid: process.pid,
      bootId: this.bootId,
      startupMs: Math.max(0, Date.now() - startedAt),
      recoveredCount: recoveredIds.length,
      blocked: reportBlockedIds.filter(ticketId => !deferredSet.has(ticketId)).map(ticketRef),
      existingBlocked: preExistingBlockedIds.filter(ticketId => !deferredSet.has(ticketId)).map(ticketRef),
      deferred: deferredIds.map(ticketRef),
      running: runningIds.map(ticketRef),
    })
    this.restartNoticeTicketIds = uniqueTicketIds([...blockedIds, ...deferredIds, ...runningIds])
    this.restartNoticePending = message
    void this.flushRestartNotice()
  }

  /**
   * Deliver the pending restart notice at most once. `start()` always awaits
   * ensureChatSession before arming the notice; a missing session id is left
   * pending rather than treated as a failed delivery, and delivery itself is
   * fire-and-forget for startup. Zero timers are involved.
   */
  private async flushRestartNotice(): Promise<void> {
    if (this.role !== 'master' || this.disposed || this.restartNoticeSent) return
    if (this.restartNoticePending === null) return
    if (this.restartNoticeSending !== null) {
      await this.restartNoticeSending
      return
    }
    const outbound = this.chatOutbound
    if (outbound === undefined) return
    if (this.stateConfig.read().chatSessionId === null) return
    const message = this.restartNoticePending
    const ticketIds = this.restartNoticeTicketIds
    this.restartNoticeSending = (async () => {
      try {
        await outbound.notifySystemAlert({ kind: 'reconcile', message, ticketIds })
        if (this.restartNoticePending === message) {
          this.restartNoticePending = null
          this.restartNoticeSent = true
          outbound.commitBootCovered()
          this.writeAudit({
            event: 'restart.notice',
            scope: 'startup',
            bootId: this.bootId,
            pid: process.pid,
            message,
          })
        }
        await this.resumeQueuedChatMessages().catch(() => undefined)
      } catch (error) {
        await outbound.releaseBootCovered()
        const detail = error instanceof Error ? error.message : String(error)
        this.log('warn', `dsh-ria: restart notice could not be delivered: ${detail}`)
        this.writeAudit({
          event: 'restart.notice_failed',
          scope: 'startup',
          bootId: this.bootId,
          pid: process.pid,
          error: detail,
        })
      } finally {
        this.restartNoticeSending = null
      }
    })()
    await this.restartNoticeSending
  }

  /**
   * A system notice can start a Chat turn while the user submits a real
   * message. DSH may then leave that new message in nextTurn with the agent
   * idle after the notice turn ends. Once the notice turn is idle, wake any
   * remaining actionable message so a boot notice never strands user input.
   * Notices and the internal lock wake are excluded, so a host that does not
   * auto-run (e.g. tests) is unaffected.
   */
  private async resumeQueuedChatMessages(): Promise<void> {
    if (this.disposed) return
    const sessionId = this.stateConfig.read().chatSessionId
    if (sessionId === null) return
    const agent = this.ctx.agents.get(sessionId)
    if (agent === undefined) return
    const whenIdle = agent.whenIdle
    if (typeof whenIdle !== 'function') return
    try { await whenIdle.call(agent) } catch { return }
    if (agent.status !== 'idle') return
    const pending = [...agent.inbox.nextTurn, ...agent.inbox.nextStep]
    const actionable = pending.some(message => {
      const kind = message.source.kind
      return kind !== 'notice' && kind !== 'ria-chat-lock'
    })
    if (!actionable) return
    try { agent.wake() } catch { /* best effort; the host may be shutting down */ }
  }

  private async migrateLegacyInspectorTitles(): Promise<void> {
    const core = this.core
    if (core === undefined) return
    try {
      await migrateLegacyInspectorSessionTitles({
        storage: core.runtimeStorage,
        registry: core.registry,
        clock: core.clock,
        onAudit: entry => this.writeAudit(entry),
      })
    } catch (error) {
      this.writeAudit({
        event: 'inspector.title_migration_failed',
        scope: 'startup',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.restartNoticePending = null
    try { await this.startPromise?.catch(() => undefined) } catch { /* ignore */ }
    try { this.channelManager?.dispose() } catch { /* ignore */ }
    for (const dispose of this.disposers.splice(0).reverse()) {
      try { await dispose() } catch { /* ignore */ }
    }
    try { this.chatController?.dispose() } catch { /* ignore */ }
    for (const dispose of this.inspectorDisposers.values()) {
      try { await dispose() } catch { /* ignore */ }
    }
    this.inspectorDisposers.clear()
    try { this.supervisor?.dispose() } catch { /* ignore */ }
    try { this.driver?.dispose() } catch { /* ignore */ }
    for (const acpDriver of this.acpDrivers.splice(0)) {
      try { acpDriver.dispose() } catch { /* ignore */ }
    }
    try { this.core?.dispose() } catch { /* ignore */ }
  }
}

export function createRiaBootstrap(ctx: RiaPluginContext, config: RiaPluginConfig = {}): RiaBootstrap {
  return new RiaBootstrap(ctx, config)
}

export function applyRiaPlugin(ctx: RiaPluginContext, config: RiaPluginConfig = {}): RiaBootstrap {
  const bootstrap = new RiaBootstrap(ctx, config)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => bootstrap.dispose(), 'dsh-ria plugin')
  }
  void bootstrap.start().catch(error => { bootstrap.reportError(error) })
  return bootstrap
}

export type { ChatSessionDrivePort, DshSession }
