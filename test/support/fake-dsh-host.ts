// Deterministic in-memory DSH 0.4.0-rc.1 host fixture for driver conformance and integration tests.
import type {
  DshAgent,
  DshAgentContext,
  DshAgentModel,
  DshAgentPresetRow,
  DshAgentPresets,
  DshAgents,
  DshApproval,
  DshApprovalOutcome,
  DshApprovalPolicy,
  DshApprovalRequestEvent,
  DshAskUserQuestionAnswer,
  DshAskUserQuestionItem,
  DshAskUserQuestionRequestEvent,
  DshCommandExecution,
  DshCommands,
  DshAttachments,
  DshCompaction,
  DshCompactionAgentContext,
  DshContentBlock,
  DshFileAttachmentRef,
  DshHostContext,
  DshHostEventMap,
  DshHostListenerOptions,
  DshImageAttachmentRef,
  DshImageMediaType,
  DshInbox,
  DshJobEvent,
  DshJobView,
  DshJobs,
  DshLlm,
  DshLlmModelInfo,
  DshLlmProviderInfo,
  DshModelController,
  DshModelSelection,
  DshPermissionPresets,
  DshPreToolDecision,
  DshProjectionSnapshot,
  DshQuestionTimeoutEvent,
  DshSandboxMode,
  DshSandboxPolicy,
  DshScheduleCatalogEntry,
  DshScheduleCreateRequest,
  DshScheduleEditRequest,
  DshScheduleEditResult,
  DshScheduleService,
  DshScheduleTiming,
  DshSession,
  DshSessionController,
  DshSessionCreateRequest,
  DshSessionCreateValue,
  DshSessionHeader,
  DshSessionLogSnapshot,
  DshSessionProjections,
  DshSessionQuery,
  DshSessionRecord,
  DshSessionRenameRequest,
  DshSessionRenameValue,
  DshSessionState,
  DshSessionStateQueuedItem,
  DshSessionSummary,
  DshSessionTitleSnapshot,
  DshSessions,
  DshSubagentRunEndInfo,
  DshSubagentRunInfo,
  DshSubagents,
  DshSurfaceOp,
  DshToolExecution,
  DshToolRestriction,
  DshToolsService,
  DshTurnBoundary,
  DshUserMessage,
  DshUserQuestions,
  DshUserQuestionProjectionView,
  DshWorkspace,
  DshWorkspaceRegistry,
} from '../../lib/executor/dsh/host-types.ts'
import type { InteractionQuestion } from '../../lib/executor/types.ts'

const SURFACE_EVENT_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])
const IMAGE_MEDIA_TYPES: readonly DshImageMediaType[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
const SANDBOX_MODES: readonly DshSandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function makeCodedError(name: string, code: string, message: string): Error {
  const error = new Error(message)
  error.name = name
  Object.assign(error, { code })
  return error
}

function makeUserQuestionError(message: string, code: string): Error {
  return makeCodedError('UserQuestionError', code, message)
}

function errorCode(error: unknown): string | undefined {
  const record = asRecord(error)
  return asString(record?.code)
}

function isUserQuestionError(error: unknown): error is Error & { code: string } {
  const record = asRecord(error)
  return record !== undefined && record.name === 'UserQuestionError' && typeof record.code === 'string'
}

function restoreUserQuestionError(reason: unknown): unknown {
  if (isUserQuestionError(reason)) return reason
  const record = asRecord(reason)
  if (record && record.name === 'UserQuestionError' && typeof record.message === 'string' && typeof record.code === 'string') {
    return makeUserQuestionError(record.message, record.code)
  }
  return reason
}

function cloneSelection(selection: DshModelSelection): DshModelSelection {
  return {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
  }
}

function textBlock(text: string): DshContentBlock {
  return { type: 'text', text }
}

function contentText(content: readonly DshContentBlock[]): string {
  return content.filter(block => block.type === 'text').map(block => block.text).join('')
}

function combineSignals(signals: readonly (AbortSignal | undefined)[]): AbortSignal {
  const controller = new AbortController()
  for (const signal of signals) {
    if (!signal) continue
    if (signal.aborted) {
      controller.abort(signal.reason)
      return controller.signal
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
  }
  return controller.signal
}

function abortPromise(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

interface FakeAppendOptions {
  readonly surfaceOp?: DshSurfaceOp
  readonly sourceEventSeqs?: readonly number[]
}

interface ListenerEntry {
  fn: (...args: unknown[]) => unknown
  prepend: boolean
}

interface InboxQueueState {
  nextTurn: DshUserMessage[]
  nextStep: DshUserMessage[]
}

interface FakeQuestionState {
  controller: AbortController
  done: Promise<void>
  error: Error
}

interface FakeDeadlineState {
  agentId: string
  id: string
  remainingMs: number
  held: boolean
  controller: AbortController
  error: Error
}

interface FakeJobRecord {
  id: string
  kind: string
  label: string
  description?: string
  owner?: string
  status: DshJobView['status']
  progress?: string
  detail?: string
  exitCode?: number
  startedAt: number
  finishedAt?: number
  killRequested: boolean
  killReason?: string
  output: { total: number; earliest: number }
}

export interface FakeStreamChunk {
  readonly type: string
  readonly text?: string
  readonly reason?: { readonly kind: string; readonly failure?: { readonly message: string; readonly code: string } }
}

export interface FakePreparedCall {
  readonly config: DshModelSelection & { readonly maxTokens?: number }
  stream(options: unknown): AsyncIterable<FakeStreamChunk>
}

export class FakeDshHost implements DshHostContext {
  private readonly listenerMap = new Map<keyof DshHostEventMap, ListenerEntry[]>()
  private readonly sessionMap = new Map<string, FakeSession>()
  private readonly agentMap = new Map<string, FakeAgent>()
  private readonly inboxStates = new Map<string, InboxQueueState>()
  private readonly coldSessionIds = new Set<string>()
  private counter = 0
  private nowValue = 1_000_000
  readonly autoRun: boolean
  defaultModel: DshModelSelection = { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }
  readonly sessionController: FakeSessionController
  readonly sessions: FakeSessions
  readonly agents: FakeAgents
  readonly llm: FakeDshLlm
  readonly sessionQuery: FakeSessionQuery
  readonly sessionProjections: FakeSessionProjections
  readonly modelController: FakeModelController
  readonly agentPresets: FakeAgentPresets
  readonly workingDirectory: FakeWorkingDirectory
  readonly agentDefaultModel: FakeAgentDefaultModel
  readonly sandboxPolicy: FakeSandboxPolicy
  readonly permissionPresets: FakePermissionPresets
  readonly approval: FakeApprovalService
  readonly userQuestions: FakeUserQuestions
  readonly jobs: FakeJobRegistry
  readonly subagents: FakeSubagents
  readonly attachments: FakeAttachments
  readonly compaction: FakeCompaction
  readonly commands: FakeCommands
  readonly workspaceRegistry: FakeWorkspaceRegistry
  readonly schedule: FakeScheduleService
  readonly agentPresetsRows: DshAgentPresetRow[] = [
    { id: 'default', name: 'Default', isDefault: true },
    { id: 'reviewer', name: 'Reviewer', description: 'Review focused' },
    { id: 'broken', name: 'Broken', broken: 'composition failed' },
  ]

  constructor(options: { autoRun?: boolean; now?: number } = {}) {
    this.autoRun = options.autoRun ?? true
    if (options.now !== undefined) this.nowValue = options.now
    this.sandboxPolicy = new FakeSandboxPolicy(this)
    this.llm = new FakeDshLlm(this)
    this.modelController = new FakeModelController(this)
    this.agentDefaultModel = new FakeAgentDefaultModel(this)
    this.permissionPresets = new FakePermissionPresets(this)
    this.approval = new FakeApprovalService(this)
    this.userQuestions = new FakeUserQuestions(this)
    this.jobs = new FakeJobRegistry(this)
    this.subagents = new FakeSubagents(this)
    this.attachments = new FakeAttachments(this)
    this.compaction = new FakeCompaction(this)
    this.commands = new FakeCommands(this)
    this.workspaceRegistry = new FakeWorkspaceRegistry(this)
    this.schedule = new FakeScheduleService(this)
    this.agentPresets = new FakeAgentPresets(this)
    this.workingDirectory = new FakeWorkingDirectory(this)
    this.sessions = new FakeSessions(this)
    this.agents = new FakeAgents(this)
    this.sessionController = new FakeSessionController(this)
    this.sessionQuery = new FakeSessionQuery(this)
    this.sessionProjections = new FakeSessionProjections(this)
    this.llm.addModel('deepseek', 'deepseek-chat', { label: 'DeepSeek Chat', reasoningEfforts: ['high', 'low'], defaultEffort: 'high' })
    this.llm.addModel('deepseek', 'deepseek-reasoner', { label: 'DeepSeek Reasoner' })
  }

  now(): number {
    return this.nowValue
  }

  setNow(value: number): void {
    this.nowValue = value
  }

  advanceNow(ms: number): void {
    this.nowValue += ms
  }

  nextId(prefix: string): string {
    this.counter += 1
    return `${prefix}-${this.counter}`
  }

  on<K extends keyof DshHostEventMap>(event: K, listener: DshHostEventMap[K], options?: DshHostListenerOptions): () => void {
    const entry: ListenerEntry = { fn: listener as unknown as (...args: unknown[]) => unknown, prepend: options?.prepend === true }
    const list = this.listenerMap.get(event) ?? []
    if (entry.prepend) list.unshift(entry)
    else list.push(entry)
    this.listenerMap.set(event, list)
    return () => {
      const current = this.listenerMap.get(event)
      if (!current) return
      const index = current.indexOf(entry)
      if (index >= 0) current.splice(index, 1)
    }
  }

  private listeners(event: keyof DshHostEventMap): readonly ListenerEntry[] {
    return [...(this.listenerMap.get(event) ?? [])]
  }

  emitHostEvent(event: keyof DshHostEventMap, ...args: unknown[]): void {
    for (const entry of this.listeners(event)) entry.fn(...args)
  }

  invokeWaterfall(event: keyof DshHostEventMap, args: unknown[], base: () => Promise<unknown>): Promise<unknown> {
    const entries = this.listeners(event)
    let next = (): Promise<unknown> => base()
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]
      if (!entry) continue
      const downstream = next
      next = () => new Promise<unknown>((resolve, reject) => {
        try { resolve(entry.fn(...args, downstream)) } catch (error) { reject(error) }
      })
    }
    return next()
  }

  private createSession(input: { id?: string; cwd?: string; workspaceId?: string; agentPreset?: string; origin?: string; parentSession?: string }): FakeSession {
    const id = input.id ?? this.nextId('session')
    if (this.sessionMap.has(id)) throw new Error(`session already exists: ${id}`)
    const header: DshSessionHeader = {
      id,
      version: 4,
      createdAt: this.now(),
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.agentPreset === undefined ? {} : { agentPreset: input.agentPreset }),
      ...(input.origin === undefined ? {} : { origin: input.origin }),
      ...(input.parentSession === undefined ? {} : { parentSession: input.parentSession }),
    }
    const session = new FakeSession(this, header)
    this.sessionMap.set(id, session)
    this.inboxStates.set(id, { nextTurn: [], nextStep: [] })
    const agent = new FakeAgent(this, session)
    this.agentMap.set(id, agent)
    return session
  }

  addSession(input: { id?: string; cwd?: string; agentPreset?: string; origin?: string; parentSession?: string } = {}): FakeSession {
    const session = this.createSession(input ?? {})
    if (session.header.origin === 'subagent' && session.header.parentSession) {
      const parent = this.agentMap.get(session.header.parentSession)
      if (parent) {
        this.emitHostEvent('subagent/start', {
          runId: `run-${session.id}`,
          provider: 'in-process',
          parentSessionId: parent.id,
          id: session.id,
          local: true,
        })
      }
    }
    return session
  }

  getSession(id: string): FakeSession | undefined {
    return this.sessionMap.get(id)
  }

  getAgent(id: string): FakeAgent | undefined {
    return this.agentMap.get(id)
  }

  /** Test control: run scoped effects, emit agent/disposed, then keep the session cold. */
  disposeAgent(id: string): void {
    const agent = this.agentMap.get(id)
    if (agent === undefined) return
    agent.disposeEffects()
    this.emitHostEvent('agent/disposed', { agent })
    this.coldSessionIds.add(id)
  }

  /** Test control: keep the persisted session but remove it from live sessions/agents. */
  markSessionCold(executorId: string): void {
    if (!this.sessionMap.has(executorId)) throw new Error(`unknown session: ${executorId}`)
    this.coldSessionIds.add(executorId)
  }

  markSessionLive(executorId: string): void {
    this.coldSessionIds.delete(executorId)
  }

  isColdSession(executorId: string): boolean {
    return this.coldSessionIds.has(executorId)
  }

  allSessions(): FakeSession[] {
    return [...this.sessionMap.values()]
  }

  allAgents(): FakeAgent[] {
    return [...this.agentMap.values()]
  }

  inboxState(agentId: string): InboxQueueState {
    const state = this.inboxStates.get(agentId)
    if (!state) throw new Error(`unknown agent inbox: ${agentId}`)
    return state
  }

  validateSessionAppend(type: string, data: unknown, options?: FakeAppendOptions): void {
    if (SURFACE_EVENT_TYPES.has(type) && options?.surfaceOp === undefined) {
      throw new Error(`session event ${type} requires a surfaceOp`)
    }
    if (type === 'sandbox/mode') {
      const record = asRecord(data)
      if (!record) throw new Error('sandbox/mode payload must be an object')
      const source = record.source
      if (source !== undefined && source !== 'delegation') throw new Error(`sandbox/mode source is not allowed: ${String(source)}`)
      if (typeof record.mode !== 'string' || !(SANDBOX_MODES as readonly string[]).includes(record.mode)) {
        throw new Error(`sandbox/mode invalid mode: ${String(record.mode)}`)
      }
    }
  }

  dispatchSessionEvent(session: FakeSession, event: DshSessionEventLike): void {
    this.userQuestions.handleSessionEvent(session, event)
    this.emitHostEvent('session/event', session, event)
  }

  setDefaultModel(selection: DshModelSelection): void {
    this.defaultModel = cloneSelection(selection)
  }

  selectModelForSession(agentId: string, selection: DshModelSelection): void {
    const agent = this.agentMap.get(agentId)
    if (!agent) throw new Error(`unknown agent: ${agentId}`)
    agent.session.append('model/selection', cloneSelection(selection))
  }

  setSessionRequestHeader(executorId: string, selection: { provider: string; model: string; reasoningEffort?: string }): void {
    const session = this.sessionMap.get(executorId)
    if (!session) throw new Error(`unknown session: ${executorId}`)
    session.setRequestHeader(selection)
  }

  recordedModel(agentId: string): DshModelSelection | undefined {
    const session = this.sessionMap.get(agentId)
    if (!session) return undefined
    for (let index = session.events.length - 1; index >= 0; index -= 1) {
      const event = session.events[index]
      if (event?.type !== 'model/selection') continue
      const data = asRecord(event.data)
      const provider = asString(data?.provider)
      const model = asString(data?.model)
      if (provider !== undefined && model !== undefined) return { provider, model, ...(asString(data?.reasoningEffort) === undefined ? {} : { reasoningEffort: asString(data?.reasoningEffort) }) }
    }
    return undefined
  }

  computeTurnBoundary(session: DshSession): DshTurnBoundary {
    let openTurnStartSeq: number | null = null
    let lastStepStartSeq: number | null = null
    let lastStepBoundary: DshTurnBoundary['lastStepBoundary'] = null
    let lastTurn = 0
    for (const event of session.snapshotEvents(0)) {
      const data = asRecord(event.data)
      if (event.type === 'turn/start') {
        openTurnStartSeq = event.seq
        const turn = data?.turn
        if (typeof turn === 'number') lastTurn = turn
      } else if (event.type === 'turn/end') {
        openTurnStartSeq = null
      } else if (event.type === 'step/start') {
        lastStepStartSeq = event.seq
        lastStepBoundary = { kind: 'start', seq: event.seq }
      } else if (event.type === 'step/end') {
        lastStepBoundary = { kind: 'end', seq: event.seq }
      }
    }
    return { openTurnStartSeq, lastStepStartSeq, lastStepBoundary, lastTurn }
  }

  beginTurn(agent: FakeAgent): boolean {
    const inbox = agent.inbox
    if (inbox.nextTurn.length === 0 && inbox.nextStep.length === 0) return false
    if (agent.status !== 'idle') return false
    const boundary = this.computeTurnBoundary(agent.session)
    const turn = boundary.lastTurn + 1
    const step = 1
    agent.setStatus('running')
    const selection = agent.model.current()
    if (selection !== undefined) {
      agent.session.setRequestHeader({
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      })
    }
    agent.session.append('turn/start', { turn })
    agent.session.append('step/start', { turn, step })
    const claimed = inbox.claim('next-turn', turn)
    for (const message of claimed) agent.session.append('user/message', message, { surfaceOp: 'append' })
    return true
  }

  finishTurn(executorId: string, options: { stopReason?: 'completed' | 'aborted' | 'error' | 'limit' | 'blocked' | 'interrupted' | 'forked'; finalText?: string; error?: string; deliverables?: string[] } = {}): void {
    const agent = this.agentMap.get(executorId)
    if (!agent) throw new Error(`unknown executor: ${executorId}`)
    const boundary = this.computeTurnBoundary(agent.session)
    if (boundary.openTurnStartSeq === null) throw new Error(`no open turn for ${executorId}`)
    const turn = boundary.lastTurn
    const stepStart = agent.session.events.filter(event => event.type === 'step/start').length
    const step = Math.max(stepStart, 1)
    if (options.finalText !== undefined) {
      const messageId = this.nextId('assistant')
      agent.session.append('assistant/message', {
        turn,
        step,
        message: {
          id: messageId,
          role: 'assistant',
          content: [textBlock(options.finalText)],
          source: { kind: 'model', provider: agent.model.current()?.provider ?? 'fake', model: agent.model.current()?.model ?? 'fake' },
        },
        stream: [],
      }, { surfaceOp: 'append' })
    }
    if (options.deliverables && options.deliverables.length > 0) {
      agent.session.append('deliverables/presented', { turn, callId: this.nextId('call'), files: options.deliverables.map(path => ({ path })) })
    }
    agent.session.append('step/end', { turn, step })
    const stopReason = options.stopReason ?? 'completed'
    let reason: unknown
    if (stopReason === 'aborted') reason = { kind: 'aborted', reason: { kind: 'user' } }
    else if (stopReason === 'error') reason = { kind: 'error', error: { message: options.error ?? 'error', code: 'UNKNOWN' } }
    else if (stopReason === 'limit') reason = { kind: 'max-tokens' }
    else if (stopReason === 'blocked') reason = { kind: 'blocked' }
    else if (stopReason === 'interrupted') reason = { kind: 'interrupted' }
    else if (stopReason === 'forked') reason = { kind: 'forked' }
    else reason = { kind: 'completed' }
    agent.session.append('turn/end', { turn, reason })
    agent.setStatus('idle')
  }

  claimNextStep(executorId: string): DshUserMessage[] {
    const agent = this.agentMap.get(executorId)
    if (!agent) throw new Error(`unknown executor: ${executorId}`)
    const boundary = this.computeTurnBoundary(agent.session)
    if (boundary.openTurnStartSeq === null) throw new Error(`no open turn for ${executorId}`)
    const turn = boundary.lastTurn
    const step = agent.session.events.filter(event => event.type === 'step/start').length + 1
    const previousStep = Math.max(step - 1, 1)
    const claimed = agent.inbox.claim('next-step', turn)
    if (claimed.length === 0) return []
    agent.session.append('step/end', { turn, step: previousStep })
    agent.session.append('step/start', { turn, step })
    for (const message of claimed) agent.session.append('user/message', message, { surfaceOp: 'append' })
    return claimed
  }

  requestApproval(executorId: string, options: { toolName: string; callId?: string; reason?: string; displayReason?: Readonly<Record<string, string>>; signal?: AbortSignal }): Promise<DshApprovalOutcome> {
    const agent = this.agentMap.get(executorId)
    if (!agent) throw new Error(`unknown executor: ${executorId}`)
    const req: DshApprovalRequestEvent = { agent, toolName: options.toolName, ...(options.callId === undefined ? {} : { callId: options.callId }), ...(options.reason === undefined ? {} : { reason: options.reason }), ...(options.displayReason === undefined ? {} : { displayReason: options.displayReason }), ...(options.signal === undefined ? {} : { signal: options.signal }) }
    return this.approval.request(req)
  }

  async preExecuteTool(executorId: string, options: { callId: string; name: string; arguments: unknown; signal?: AbortSignal }): Promise<DshPreToolDecision> {
    const agent = this.agentMap.get(executorId)
    if (!agent) throw new Error(`unknown executor: ${executorId}`)
    const exec: DshToolExecution = {
      callId: options.callId,
      rootCallId: options.callId,
      name: options.name,
      arguments: options.arguments,
      agent,
      signal: options.signal ?? new AbortController().signal,
    }
    const result = await this.invokeWaterfall('tools/pre-execute', [exec], () => Promise.resolve({ kind: 'allow' }))
    const record = asRecord(result)
    if (record?.kind === 'deny' && typeof record.reason === 'string') return { kind: 'deny', reason: record.reason }
    if (record?.kind === 'cancel') return { kind: 'cancel' }
    if (record?.kind === 'ask') return { kind: 'ask', ...(typeof record.reason === 'string' ? { reason: record.reason } : {}) }
    return { kind: 'allow' }
  }

  emitToolResult(executorId: string, options: { callId: string; name: string; arguments: unknown; signal?: AbortSignal }, result: unknown = {}): void {
    const agent = this.agentMap.get(executorId)
    if (!agent) throw new Error(`unknown executor: ${executorId}`)
    const exec: DshToolExecution = { callId: options.callId, rootCallId: options.callId, name: options.name, arguments: options.arguments, agent, signal: options.signal ?? new AbortController().signal }
    this.emitHostEvent('tools/result', exec, result)
  }

  projectionValuesFor(sessionId: string): Record<string, unknown> {
    const session = this.sessionMap.get(sessionId)
    if (!session) return {}
    let title: string | null = null
    for (const event of session.events) {
      if (event.type === 'session/title') {
        const data = asRecord(event.data)
        const nextTitle = asString(data?.title)
        if (nextTitle !== undefined) title = nextTitle
      }
    }
    const selection = this.recordedModel(sessionId)
    const modelSelection = selection === undefined ? { lastUsed: null, next: null } : { lastUsed: cloneSelection(selection), next: cloneSelection(selection) }
    return {
      title,
      agentPreset: session.header.agentPreset ?? null,
      permissions: { currentValue: this.permissionPresets.current(session) },
      modelSelection,
      sandboxMode: this.sandboxPolicy.overrideOf(session) ?? this.sandboxPolicy.defaultMode,
      workingDirectory: this.workingDirectory.get(session),
      userQuestions: this.userQuestions.viewFor(sessionId),
    }
  }
}

interface DshSessionEventLike {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: unknown
  readonly surfaceOp?: DshSurfaceOp
  readonly sourceEventSeqs?: readonly number[]
}

class FakeSession implements DshSession {
  readonly host: FakeDshHost
  readonly header: DshSessionHeader
  readonly events: DshSessionEventLike[] = []
  readonly surface: number[] = []
  private requestHeaderValue: { config: { provider: string; model: string; reasoningEffort?: string } } | undefined

  constructor(host: FakeDshHost, header: DshSessionHeader) {
    this.host = host
    this.header = header
  }

  get id(): string {
    return this.header.id
  }

  get seq(): number {
    return this.events.length
  }

  setRequestHeader(selection: { provider: string; model: string; reasoningEffort?: string }): void {
    this.requestHeaderValue = {
      config: {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      },
    }
  }

  requestHeader(): { readonly config: { provider: string; model: string; reasoningEffort?: string } } | undefined {
    return this.requestHeaderValue
  }

  snapshotEvents(fromSeq = 0, toSeqExclusive = this.events.length): readonly DshSessionEventLike[] {
    return this.events.slice(fromSeq, toSeqExclusive)
  }

  append(type: string, data: unknown, options?: FakeAppendOptions): DshSessionEventLike {
    this.host.validateSessionAppend(type, data, options)
    const seq = this.events.length
    const event: DshSessionEventLike = {
      type,
      seq,
      time: this.host.now(),
      data,
      ...(options?.surfaceOp === undefined ? {} : { surfaceOp: options.surfaceOp }),
      ...(options?.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }),
    }
    this.events.push(event)
    if (options?.surfaceOp !== undefined) {
      if (options.surfaceOp === 'append') this.surface.push(seq)
      else {
        const startIndex = this.surface.indexOf(options.surfaceOp.startSeq)
        const endIndex = this.surface.indexOf(options.surfaceOp.endSeq)
        if (startIndex >= 0 && endIndex >= startIndex) this.surface.splice(startIndex, endIndex - startIndex + 1, seq)
        else this.surface.push(seq)
      }
    }
    this.host.dispatchSessionEvent(this, event)
    return event
  }
}

class FakeInbox implements DshInbox {
  private readonly host: FakeDshHost
  private readonly session: FakeSession
  private readonly state: InboxQueueState

  constructor(host: FakeDshHost, session: FakeSession, state: InboxQueueState) {
    this.host = host
    this.session = session
    this.state = state
  }

  get nextTurn(): readonly DshUserMessage[] {
    return this.state.nextTurn
  }

  get nextStep(): readonly DshUserMessage[] {
    return this.state.nextStep
  }

  private listFor(target: 'next-turn' | 'next-step'): DshUserMessage[] {
    return target === 'next-turn' ? this.state.nextTurn : this.state.nextStep
  }

  private locate(messageId: string): { target: 'next-turn' | 'next-step'; index: number } | undefined {
    for (const target of ['next-turn', 'next-step'] as const) {
      const index = this.listFor(target).findIndex(message => message.id === messageId)
      if (index >= 0) return { target, index }
    }
    return undefined
  }

  private mutate(target: 'next-turn' | 'next-step', start: number, deleteCount: number, inserted: DshUserMessage[], discardRemoved: boolean): DshUserMessage[] {
    const list = this.listFor(target)
    const truncatedStart = Math.trunc(start)
    const offset = Number.isNaN(truncatedStart) ? 0 : truncatedStart
    const actualStart = offset < 0 ? Math.max(list.length + offset, 0) : Math.min(offset, list.length)
    const truncatedDeleteCount = Math.trunc(deleteCount)
    const actualDeleteCount = Math.min(Math.max(Number.isNaN(truncatedDeleteCount) ? 0 : truncatedDeleteCount, 0), list.length - actualStart)
    if (actualDeleteCount === 0 && inserted.length === 0) return []
    const outcome = discardRemoved && actualDeleteCount > 0 ? 'canceled' : undefined
    const removed = list.splice(actualStart, actualDeleteCount, ...inserted)
    this.session.append('agent/inbox/spliced', {
      target,
      start: actualStart,
      ...(actualDeleteCount === 0 ? {} : { removedCount: actualDeleteCount }),
      inserted,
      ...(outcome === undefined ? {} : { outcome }),
    })
    return removed
  }

  remove(messageId: string): boolean {
    const location = this.locate(messageId)
    if (!location) return false
    this.mutate(location.target, location.index, 1, [], true)
    return true
  }

  clear(): void {
    this.mutate('next-step', 0, this.state.nextStep.length, [], true)
    this.mutate('next-turn', 0, this.state.nextTurn.length, [], true)
  }

  append(target: 'next-turn' | 'next-step', message: DshUserMessage): void {
    this.mutate(target, this.listFor(target).length, 0, [message], true)
  }

  prepend(target: 'next-turn' | 'next-step', message: DshUserMessage): void {
    this.mutate(target, 0, 0, [message], true)
  }

  replace(messageId: string, newMessage: DshUserMessage): boolean {
    const location = this.locate(messageId)
    if (!location) return false
    this.mutate(location.target, location.index, 1, [newMessage], true)
    return true
  }

  splice(target: 'next-turn' | 'next-step', start: number, deleteCount: number, inserted: DshUserMessage[]): DshUserMessage[] {
    return this.mutate(target, start, deleteCount, inserted, true)
  }

  claim(target: 'next-turn' | 'next-step', turn: number): DshUserMessage[] {
    void turn
    const claimed = this.mutate('next-step', 0, this.state.nextStep.length, [], false)
    if (target === 'next-turn') claimed.push(...this.mutate('next-turn', 0, 1, [], false))
    return claimed
  }
}

class FakeAgentModel implements DshAgentModel {
  private readonly host: FakeDshHost
  private readonly agentId: string

  constructor(host: FakeDshHost, agentId: string) {
    this.host = host
    this.agentId = agentId
  }

  current(): Readonly<DshModelSelection> | undefined {
    return this.host.recordedModel(this.agentId) ?? this.host.agentDefaultModel.currentSelection()
  }

  select(selection: Readonly<DshModelSelection>): void {
    if (selection.provider.length === 0 || selection.model.length === 0) throw new Error('model selection requires provider and model')
    this.host.selectModelForSession(this.agentId, cloneSelection(selection))
  }
}

class FakeAgent implements DshAgent {
  readonly host: FakeDshHost
  readonly id: string
  readonly session: FakeSession
  readonly ctx: DshAgentContext
  readonly inbox: FakeInbox
  readonly model: FakeAgentModel
  readonly promptSections: unknown[]
  readonly effectDisposers: Array<() => void>
  readonly options: { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string }
  readonly whenIdle?: () => Promise<void>
  wakeCalls = 0
  private statusValue: 'idle' | 'running' = 'idle'
  private maintenanceController: AbortController | undefined
  private idleWaiters: Array<() => void> = []

  constructor(host: FakeDshHost, session: FakeSession) {
    this.host = host
    this.id = session.id
    this.session = session
    this.inbox = new FakeInbox(host, session, host.inboxState(session.id))
    this.model = new FakeAgentModel(host, session.id)
    const fallback = host.agentDefaultModel.currentSelection()
    this.options = {
      ...(fallback.provider === undefined ? {} : { provider: fallback.provider }),
      ...(fallback.model === undefined ? {} : { model: fallback.model }),
      ...(fallback.reasoningEffort === undefined ? {} : { reasoningEffort: fallback.reasoningEffort }),
    }
    if (host.autoRun) {
      this.whenIdle = async () => {
        if (this.statusValue === 'idle' && this.maintenanceController === undefined) return
        await new Promise<void>(resolve => { this.idleWaiters.push(resolve) })
      }
    }
    this.promptSections = []
    this.effectDisposers = []
    this.ctx = {
      tools: new FakeToolsService(),
      systemPrompt: {
        section: spec => {
          this.promptSections.push(spec)
          return () => {
            const index = this.promptSections.indexOf(spec)
            if (index >= 0) this.promptSections.splice(index, 1)
          }
        },
      },
      effect: callback => {
        const result = callback()
        if (typeof result === 'function') this.effectDisposers.push(result)
        return result
      },
    }
  }

  disposeEffects(): void {
    for (const dispose of this.effectDisposers.splice(0).reverse()) {
      try { dispose() } catch { /* ignore */ }
    }
  }

  get status(): 'idle' | 'running' {
    return this.statusValue
  }

  setStatus(status: 'idle' | 'running'): void {
    if (this.statusValue === status) return
    this.statusValue = status
    this.host.emitHostEvent('agent/status', { agent: this, status })
    if (status === 'idle') {
      for (const resolve of this.idleWaiters.splice(0)) resolve()
    }
  }

  followup(input: DshUserMessage): void {
    this.inbox.append('next-turn', input)
    if (this.host.autoRun) this.wake()
  }

  steer(input: DshUserMessage): void {
    this.inbox.append('next-step', input)
    if (this.host.autoRun) this.wake()
  }

  inject(input: DshUserMessage): void {
    this.inbox.append('next-step', input)
  }

  wake(): void {
    this.wakeCalls += 1
    if (this.inbox.nextTurn.length === 0 && this.inbox.nextStep.length === 0) return
    if (this.statusValue === 'running') return
    if (this.maintenanceController) return
    this.host.beginTurn(this)
  }

  cancel(cause: { readonly kind: string; readonly reason?: string }, options: { keepInbox?: boolean } = {}): void {
    if (!options.keepInbox) this.inbox.clear()
    const boundary = this.host.computeTurnBoundary(this.session)
    if (boundary.openTurnStartSeq !== null) {
      this.session.append('turn/end', { turn: boundary.lastTurn, reason: { kind: 'aborted', reason: cause.kind === 'user' ? { kind: 'user' } : cause.kind === 'parent' ? { kind: 'parent' } : cause.kind === 'disposed' ? { kind: 'disposed' } : { kind: 'hook', reason: cause.reason ?? 'cancelled' } } })
    }
    this.maintenanceController?.abort(cause)
    this.maintenanceController = undefined
    this.setStatus('idle')
  }

  async runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.statusValue !== 'idle' || this.maintenanceController !== undefined) throw new Error(`agent ${this.id} already has active work`)
    const controller = new AbortController()
    this.maintenanceController = controller
    try {
      return await task(controller.signal)
    } finally {
      if (this.maintenanceController === controller) this.maintenanceController = undefined
    }
  }

}

class FakeAgents implements DshAgents {
  private readonly host: FakeDshHost
  constructor(host: FakeDshHost) { this.host = host }
  get(id: string): DshAgent | undefined {
    return this.host.isColdSession(id) ? undefined : this.host.getAgent(id)
  }
  list(): readonly DshAgent[] {
    return this.host.allAgents().filter(agent => !this.host.isColdSession(agent.id))
  }
  turnBoundaryOf(session: DshSession): DshTurnBoundary { return this.host.computeTurnBoundary(session) }
}

class FakeSessions implements DshSessions {
  private readonly host: FakeDshHost
  constructor(host: FakeDshHost) { this.host = host }
  get(id: string): DshSession | undefined {
    return this.host.isColdSession(id) ? undefined : this.host.getSession(id)
  }
  list(): readonly DshSession[] {
    return this.host.allSessions().filter(session => !this.host.isColdSession(session.id))
  }
  async flush(session: DshSession): Promise<boolean> { return this.host.getSession(session.id) === session }
}

class FakeSessionController implements DshSessionController {
  private readonly host: FakeDshHost
  readonly createCalls: DshSessionCreateRequest[] = []
  readonly renameCalls: DshSessionRenameRequest[] = []
  readonly listCalls: Array<{ request: { readonly cursor?: string }; signal: AbortSignal }> = []
  readonly selectModelCalls: Array<{ sessionId: string; provider: string; model: string; reasoningEffort?: string }> = []
  constructor(host: FakeDshHost) { this.host = host }
  async create(request: DshSessionCreateRequest): Promise<DshSessionCreateValue> {
    this.createCalls.push(request)
    if (request.cwd === undefined && request.workspaceId === undefined) throw new Error('session create requires cwd or workspaceId')
    const session = this.host.addSession({ ...(request.sessionId === undefined ? {} : { id: request.sessionId }), ...(request.cwd === undefined ? {} : { cwd: request.cwd }), ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) })
    return { sessionId: session.id, ...(session.header.agentPreset === undefined ? {} : { agentPreset: session.header.agentPreset }) }
  }
  async resolveAgent(sessionId: string): Promise<{ readonly agent: DshAgent } | { readonly error: unknown }> {
    const agent = this.host.getAgent(sessionId)
    if (!agent) return { error: makeCodedError('Error', 'session/not-found', `session not found: ${sessionId}`) }
    return { agent }
  }
  async rename(request: DshSessionRenameRequest): Promise<DshSessionRenameValue> {
    this.renameCalls.push(request)
    const session = this.host.getSession(request.sessionId)
    if (!session) throw makeCodedError('Error', 'session/not-found', `session not found: ${request.sessionId}`)
    const title = request.title.trim()
    if (title.length === 0) throw new Error('session title must not be empty')
    const event = session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
    return { title, seq: event.seq }
  }
  async list(request: { readonly cursor?: string }, signal: AbortSignal): Promise<{ readonly items: readonly DshSessionSummary[] }> {
    signal.throwIfAborted()
    this.listCalls.push({ request, signal })
    const items: DshSessionSummary[] = []
    for (const session of this.host.allSessions()) {
      const agent = this.host.getAgent(session.id)
      const last = session.events[session.events.length - 1]
      items.push({
        sessionId: session.id,
        updatedAt: last?.time ?? session.header.createdAt,
        running: agent?.status === 'running',
        agentAvailable: agent !== undefined,
        blank: !session.events.some(event => event.type === 'turn/start'),
        ...(session.header.parentSession === undefined ? {} : { parentSessionId: session.header.parentSession }),
        ...(session.header.origin === undefined ? {} : { origin: session.header.origin }),
        ...(session.header.cwd === undefined ? {} : { cwd: session.header.cwd }),
        projections: { values: this.host.projectionValuesFor(session.id) },
      })
    }
    return { items }
  }
  async state(request: { readonly sessionId: string }, signal: AbortSignal): Promise<DshSessionState> {
    signal.throwIfAborted()
    const session = this.host.getSession(request.sessionId)
    if (!session) throw makeCodedError('Error', 'session/not-found', `session not found: ${request.sessionId}`)
    const cold = this.host.isColdSession(request.sessionId)
    const agent = cold ? undefined : this.host.getAgent(request.sessionId)
    const inbox = this.host.inboxState(request.sessionId)
    const queue: DshSessionStateQueuedItem[] = [
      ...inbox.nextStep.map(message => ({
        id: message.id,
        placement: 'steering' as const,
        ...(message.source.rpcId === undefined ? {} : { rpcId: message.source.rpcId }),
      })),
      ...inbox.nextTurn.map(message => ({
        id: message.id,
        placement: 'queued' as const,
        ...(message.source.rpcId === undefined ? {} : { rpcId: message.source.rpcId }),
      })),
    ]
    return {
      // Real DSH reports the last committed seq (session.seq - 1) and no queue
      // for a cold Session whose Agent is not live.
      cursor: session.seq - 1,
      active: agent?.status === 'running',
      running: agent?.status === 'running',
      queue: cold ? null : queue,
      pendingInput: [],
    }
  }
  async selectModel(request: { sessionId: string; provider: string; model: string; reasoningEffort?: string }): Promise<{ selected: DshModelSelection }> {
    this.selectModelCalls.push(request)
    const selected: DshModelSelection = { provider: request.provider, model: request.model, ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }) }
    this.host.setDefaultModel(selected)
    return { selected }
  }
}

class FakeToolsService implements DshToolsService {
  readonly restrictions: DshToolRestriction[] = []
  readonly history: DshToolRestriction[] = []
  readonly registeredTools: unknown[] = []
  restrict(filter: DshToolRestriction): () => void {
    this.restrictions.push(filter)
    this.history.push(filter)
    return () => {
      const index = this.restrictions.indexOf(filter)
      if (index >= 0) this.restrictions.splice(index, 1)
    }
  }
  register(tool?: unknown): () => void {
    if (tool !== undefined) this.registeredTools.push(tool)
    return () => {
      const index = this.registeredTools.indexOf(tool)
      if (index >= 0) this.registeredTools.splice(index, 1)
    }
  }
}

class FakeModelEntry {
  readonly provider: string
  readonly model: string
  readonly label: string
  readonly description?: string
  readonly reasoningEfforts?: readonly string[]
  readonly defaultEffort?: string
  constructor(provider: string, model: string, label: string, description: string | undefined, reasoningEfforts: readonly string[] | undefined, defaultEffort: string | undefined) {
    this.provider = provider
    this.model = model
    this.label = label
    this.description = description
    this.reasoningEfforts = reasoningEfforts
    this.defaultEffort = defaultEffort
  }
}

export class FakeDshLlm implements DshLlm {
  private readonly host: FakeDshHost
  private readonly models = new Map<string, FakeModelEntry>()
  private readonly script: FakeStreamChunk[][] = []
  readonly resolveCalls: DshModelSelection[] = []
  readonly prepareCalls: Array<DshModelSelection & { maxTokens?: number }> = []
  constructor(host: FakeDshHost) { this.host = host }
  addModel(provider: string, model: string, options: { label?: string; description?: string; reasoningEfforts?: readonly string[]; defaultEffort?: string } = {}): void {
    this.models.set(`${provider}/${model}`, new FakeModelEntry(provider, model, options.label ?? model, options.description, options.reasoningEfforts, options.defaultEffort))
  }
  scriptResponse(chunks: readonly FakeStreamChunk[]): void {
    this.script.push([...chunks])
  }
  private find(provider: string, model: string): FakeModelEntry | undefined {
    return this.models.get(`${provider}/${model}`)
  }
  listProviders(): readonly DshLlmProviderInfo[] {
    const seen = new Set<string>()
    const providers: DshLlmProviderInfo[] = []
    for (const entry of this.models.values()) {
      if (seen.has(entry.provider)) continue
      seen.add(entry.provider)
      providers.push({ id: entry.provider, name: entry.provider })
    }
    return providers
  }
  async listModels(provider: string): Promise<readonly DshLlmModelInfo[]> {
    return [...this.models.values()].filter(entry => entry.provider === provider).map(entry => ({ provider: entry.provider, id: entry.model, name: entry.label, ...(entry.description === undefined ? {} : { description: entry.description }) }))
  }
  async resolveCallConfig(config: DshModelSelection, signal?: AbortSignal): Promise<DshModelSelection> {
    signal?.throwIfAborted()
    this.resolveCalls.push(config)
    if (typeof config.provider !== 'string' || config.provider.length === 0 || typeof config.model !== 'string' || config.model.length === 0) {
      throw makeCodedError('Error', 'INVALID_MODEL', 'model selection requires provider and model')
    }
    const entry = this.find(config.provider, config.model)
    if (!entry) throw makeCodedError('Error', 'MODEL_NOT_FOUND', `model not found: ${config.provider}/${config.model}`)
    if (config.reasoningEffort !== undefined && entry.reasoningEfforts !== undefined && !entry.reasoningEfforts.includes(config.reasoningEffort)) {
      throw makeCodedError('Error', 'INVALID_REASONING_EFFORT', `unsupported reasoning effort: ${config.reasoningEffort}`)
    }
    return cloneSelection(config)
  }
  async prepareCall(config: DshModelSelection & { readonly maxTokens?: number }, signal?: AbortSignal): Promise<FakePreparedCall> {
    signal?.throwIfAborted()
    this.prepareCalls.push(config)
    const resolved = await this.resolveCallConfig(config, signal)
    return {
      config: { ...resolved, ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }) },
      stream: (options: unknown) => this.streamFromOptions(options, signal),
    }
  }
  stream(options: unknown): AsyncIterable<FakeStreamChunk> {
    return this.streamFromOptions(options, undefined)
  }
  private async *streamFromOptions(options: unknown, signal?: AbortSignal): AsyncIterable<FakeStreamChunk> {
    const record = asRecord(options)
    const selectedSignal = record?.signal instanceof AbortSignal ? record.signal : signal
    const chunks = this.script.shift() ?? [{ type: 'text-delta', text: '' }, { type: 'finish', reason: { kind: 'stop' } }]
    for (const chunk of chunks) {
      if (selectedSignal?.aborted) throw selectedSignal.reason ?? makeCodedError('Error', 'ABORTED', 'aborted')
      yield chunk
    }
  }
  catalogGroups(): Array<{ id: string; name: string; models: Array<{ id: string; name: string; description?: string; reasoning?: { efforts: Array<{ id: string; name: string }>; defaultEffort?: string } }> }> {
    const groups = new Map<string, { id: string; name: string; models: Array<{ id: string; name: string; description?: string; reasoning?: { efforts: Array<{ id: string; name: string }>; defaultEffort?: string } }> }>()
    for (const entry of this.models.values()) {
      const group = groups.get(entry.provider) ?? { id: entry.provider, name: entry.provider, models: [] }
      group.models.push({
        id: entry.model,
        name: entry.label,
        ...(entry.description === undefined ? {} : { description: entry.description }),
        ...(entry.reasoningEfforts === undefined || entry.reasoningEfforts.length === 0 ? {} : { reasoning: { efforts: entry.reasoningEfforts.map(effort => ({ id: effort, name: effort })), ...(entry.defaultEffort === undefined ? {} : { defaultEffort: entry.defaultEffort }) } }),
      })
      groups.set(entry.provider, group)
    }
    return [...groups.values()]
  }
}

class FakeModelController implements DshModelController {
  private readonly host: FakeDshHost
  constructor(host: FakeDshHost) { this.host = host }
  async catalog(): Promise<{ readonly groups: ReturnType<FakeDshLlm['catalogGroups']> }> {
    return { groups: this.host.llm.catalogGroups() }
  }
}

class FakeAgentDefaultModel implements DshModelSelectionSource {
  private readonly host: FakeDshHost
  constructor(host: FakeDshHost) { this.host = host }
  currentSelection(): DshModelSelection {
    return cloneSelection(this.host.defaultModel)
  }
}

interface DshModelSelectionSource { currentSelection(): DshModelSelection }

class FakeAgentPresets implements DshAgentPresets {
  private readonly host: FakeDshHost
  constructor(host: FakeDshHost) { this.host = host }
  async remoteExportList(): Promise<{ readonly presets: readonly DshAgentPresetRow[] }> {
    return { presets: this.host.agentPresetsRows.map(row => ({ ...row })) }
  }
  async list(): Promise<readonly DshAgentPresetRow[]> {
    return this.host.agentPresetsRows.map(row => ({ ...row }))
  }
  addPreset(row: DshAgentPresetRow): void {
    this.host.agentPresetsRows.push({ ...row })
  }
}

class FakeSandboxPolicy implements DshSandboxPolicy {
  private readonly host: FakeDshHost
  private modeValue: DshSandboxMode = 'read-only'
  constructor(host: FakeDshHost) { this.host = host }
  get defaultMode(): DshSandboxMode { return this.modeValue }
  setDefaultMode(mode: DshSandboxMode): void { this.modeValue = mode }
  overrideOf(session: DshSession): DshSandboxMode | undefined {
    const live = this.host.getSession(session.id) ?? session
    const events = 'events' in live && Array.isArray(live.events) ? live.events : live.snapshotEvents(0)
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (!event || event.type !== 'sandbox/mode') continue
      const data = asRecord(event.data)
      const mode = asString(data?.mode)
      if (mode === 'read-only' || mode === 'workspace-write' || mode === 'danger-full-access') return mode
    }
    return undefined
  }
}

interface FakePresetBundle { sandbox: DshSandboxMode; approval: DshApprovalPolicy; name: string }

class FakePermissionPresets implements DshPermissionPresets {
  private readonly host: FakeDshHost
  readonly table = new Map<string, FakePresetBundle>([
    ['read-only', { sandbox: 'read-only', approval: 'ask', name: 'Read-only' }],
    ['workspace-write', { sandbox: 'workspace-write', approval: 'ask', name: 'Workspace' }],
    ['danger-full-access', { sandbox: 'danger-full-access', approval: 'never', name: 'Full access' }],
  ])
  constructor(host: FakeDshHost) { this.host = host }
  addPreset(name: string, bundle: FakePresetBundle): void { this.table.set(name, bundle) }
  private knobState(session: DshSession): { preset: string | null; sandbox: DshSandboxMode; approval: DshApprovalPolicy } {
    const live = this.host.getSession(session.id) ?? session
    let preset: string | null = null
    let sandbox: DshSandboxMode | undefined
    let approval: DshApprovalPolicy | undefined
    for (const event of live.snapshotEvents(0)) {
      const data = asRecord(event.data)
      if (event.type === 'permission/preset') preset = asString(data?.preset) ?? preset
      else if (event.type === 'sandbox/mode') {
        const mode = asString(data?.mode)
        if (mode === 'read-only' || mode === 'workspace-write' || mode === 'danger-full-access') sandbox = mode
      } else if (event.type === 'approval/policy') {
        const policy = asString(data?.policy)
        if (policy === 'ask' || policy === 'never') approval = policy
      }
    }
    return { preset, sandbox: sandbox ?? this.host.sandboxPolicy.defaultMode, approval: approval ?? 'ask' }
  }
  current(session: DshSession): string {
    const state = this.knobState(session)
    if (state.preset !== null) {
      const bundle = this.table.get(state.preset)
      if (bundle && bundle.sandbox === state.sandbox && bundle.approval === state.approval) return state.preset
    }
    for (const [name, bundle] of this.table) {
      if (bundle.sandbox === state.sandbox && bundle.approval === state.approval) return name
    }
    return 'custom'
  }
  set(session: DshSession, name: string): void {
    const live = this.host.getSession(session.id)
    if (!live) throw new Error(`session is not live: ${session.id}`)
    const bundle = this.table.get(name)
    if (!bundle) throw new Error(`unknown permission preset: ${name}`)
    const state = this.knobState(live)
    if (this.current(live) === name && state.sandbox === bundle.sandbox && state.approval === bundle.approval) return
    live.append('permission/preset', { preset: name })
    if (state.sandbox !== bundle.sandbox) live.append('sandbox/mode', { mode: bundle.sandbox })
    if (state.approval !== bundle.approval) live.append('approval/policy', { policy: bundle.approval })
  }
}

class FakeApprovalService implements DshApproval {
  private readonly host: FakeDshHost
  private readonly policies = new Map<string, DshApprovalPolicy>()
  readonly requests: Array<{ agentId: string; toolName: string; callId?: string }> = []
  constructor(host: FakeDshHost) { this.host = host }
  setPolicy(agent: DshAgent, policy: DshApprovalPolicy): void {
    if (policy !== 'ask' && policy !== 'never') throw new Error(`invalid approval policy: ${String(policy)}`)
    const previous = this.policyOf(agent)
    this.policies.set(agent.id, policy)
    if (previous !== policy) agent.session.append('approval/policy', { policy })
  }
  policyOf(agent: DshAgent): DshApprovalPolicy {
    return this.policies.get(agent.id) ?? 'ask'
  }
  async request(req: DshApprovalRequestEvent): Promise<DshApprovalOutcome> {
    const agent = this.host.getAgent(req.agent.id)
    if (!agent) throw new Error(`approval request needs a live agent: ${req.agent.id}`)
    const boundary = this.host.computeTurnBoundary(agent.session)
    if (boundary.openTurnStartSeq === null) throw new Error('approval.request() outside an open turn')
    this.requests.push({ agentId: agent.id, toolName: req.toolName, ...(req.callId === undefined ? {} : { callId: req.callId }) })
    if (this.policyOf(agent) === 'never') return 'rejected'
    const outcome = await this.host.invokeWaterfall('approval/request', [req], () => Promise.resolve('unavailable'))
    if (outcome === 'allowed-once' || outcome === 'rejected' || outcome === 'cancelled' || outcome === 'unavailable') return outcome
    return 'unavailable'
  }
}

class FakeUserQuestions implements DshUserQuestions {
  private readonly host: FakeDshHost
  private readonly waits = new Map<string, Map<string, FakeQuestionState>>()
  private readonly deadlines = new Map<string, FakeDeadlineState>()
  private readonly views = new Map<string, DshUserQuestionProjectionView>()
  private deadlineCounter = 0
  constructor(host: FakeDshHost) { this.host = host }
  private view(sessionId: string): DshUserQuestionProjectionView {
    const existing = this.views.get(sessionId)
    if (existing) return existing
    const created: DshUserQuestionProjectionView = { active: [], settled: [] }
    this.views.set(sessionId, created)
    return created
  }
  viewFor(sessionId: string): DshUserQuestionProjectionView {
    const value = this.view(sessionId)
    return { active: value.active.map(item => ({ ...item })), settled: [...value.settled] }
  }
  seedQuestion(executorId: string, callId: string, questions: readonly DshAskUserQuestionItem[], state: 'open' | 'continued' = 'continued'): void {
    const value = this.view(executorId)
    const nextActive = value.active.filter(item => item.callId !== callId)
    nextActive.push({ callId, questions: questions.map(item => ({ ...item })), state })
    this.views.set(executorId, { active: nextActive, settled: value.settled })
  }
  private assertLiveRoot(agent: DshAgent): void {
    if (this.host.getAgent(agent.id) !== agent) throw makeUserQuestionError('human interaction requires the exact live calling agent', 'CALLER_NOT_LIVE')
    if (agent.session.header.origin === 'subagent') throw makeUserQuestionError('delegated caller cannot ask the user', 'DELEGATED_CALLER')
  }
  private validateQuestions(questions: readonly DshAskUserQuestionItem[]): void {
    if (!Array.isArray(questions) || questions.length === 0) throw makeUserQuestionError('ask_user_question requires at least one question', 'EMPTY_QUESTIONS')
  }
  private settle(sessionId: string, callId: string, answers: unknown): void {
    const value = this.view(sessionId)
    const question = value.active.find(item => item.callId === callId)
    if (!question) return
    this.views.set(sessionId, {
      active: value.active.filter(item => item.callId !== callId),
      settled: [...value.settled, { callId, answers }],
    })
  }
  handleSessionEvent(session: DshSession, event: DshSessionEventLike): void {
    if (event.type !== 'user/message') return
    const data = asRecord(event.data)
    const source = asRecord(data?.source)
    if (source?.kind !== 'user-question-reply') return
    const callId = asString(source.callId)
    if (callId === undefined) return
    let answers: unknown = []
    const text = contentText(Array.isArray(data?.content) ? data.content as DshContentBlock[] : [])
    try {
      const parsed = asRecord(JSON.parse(text))
      if (Array.isArray(parsed?.answers)) answers = parsed.answers
    } catch { /* ignore */ }
    this.settle(session.id, callId, answers)
  }
  answer(agent: DshAgent, callId: string, answer: DshAskUserQuestionAnswer): boolean {
    this.assertLiveRoot(agent)
    const value = this.view(agent.id)
    const question = value.active.find(item => item.callId === callId && item.state === 'continued')
    if (!question) return false
    const answered = new Set(answer.answers.map(item => item.id))
    if (answered.size !== answer.answers.length || question.questions.length !== answer.answers.length || !question.questions.every(item => answered.has(item.id))) {
      throw makeUserQuestionError(`the answer batch for ${callId} must name each question exactly once`, 'BAD_ANSWER')
    }
    const alreadyQueued = agent.inbox.nextTurn.some(message => message.source.kind === 'user-question-reply' && message.source.callId === callId) || agent.inbox.nextStep.some(message => message.source.kind === 'user-question-reply' && message.source.callId === callId)
    if (alreadyQueued) throw makeUserQuestionError('a reply is already queued for this question', 'REPLY_QUEUED')
    const message: DshUserMessage = {
      id: this.host.nextId('reply'),
      role: 'user',
      content: [textBlock(JSON.stringify({ kind: 'answer_to_pending_question', tool: 'ask_user_question', callId, questions: question.questions, answers: answer.answers }))],
      source: { kind: 'user-question-reply', callId, outcome: 'answered' },
    }
    agent.steer(message)
    return true
  }
  async askTimed(request: Omit<DshAskUserQuestionRequestEvent, 'wait' | 'timeout'> & { agent: DshAgent }, callId: string, timeoutMs: number): Promise<DshAskUserQuestionAnswer | { pending: true; callId: string }> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw makeUserQuestionError('timeout must be positive', 'BAD_TIMEOUT')
    this.assertLiveRoot(request.agent)
    this.validateQuestions(request.questions)
    const calls = this.waits.get(request.agent.id) ?? new Map<string, FakeQuestionState>()
    if (calls.has(callId)) throw makeUserQuestionError('the question call already has a foreground wait', 'DUPLICATE_WAIT')
    const controller = new AbortController()
    let resolveDone: () => void = () => {}
    const done = new Promise<void>(resolve => { resolveDone = resolve })
    const error = makeUserQuestionError('ask_user_question timed out before the user answered', 'ASK_TIMED_OUT')
    const wait: FakeQuestionState = { controller, done, error }
    controller.signal.addEventListener('abort', () => resolveDone(), { once: true })
    calls.set(callId, wait)
    this.waits.set(request.agent.id, calls)
    this.seedQuestion(request.agent.id, callId, request.questions, 'open')
    const signal = combineSignals([request.signal, controller.signal])
    try {
      const inner: DshAskUserQuestionRequestEvent = { ...request, signal, wait: { callId, timed: true } }
      const answer = await this.host.invokeWaterfall('user-questions/request', [inner], () => Promise.reject(makeUserQuestionError('no user-questions answerer accepted the request', 'NO_PROVIDER')))
      this.settle(request.agent.id, callId, answer)
      return answer as DshAskUserQuestionAnswer
    } catch (caught) {
      const restored = restoreUserQuestionError(caught)
      const code = errorCode(restored)
      if (code === 'NO_PROVIDER') {
        await done
        if (isUserQuestionError(controller.signal.reason) && controller.signal.reason.code === 'ASK_TIMED_OUT') {
          this.seedQuestion(request.agent.id, callId, request.questions, 'continued')
          return { pending: true, callId }
        }
        throw makeUserQuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED')
      }
      if (code === 'ASK_TIMED_OUT') {
        this.seedQuestion(request.agent.id, callId, request.questions, 'continued')
        return { pending: true, callId }
      }
      if (controller.signal.aborted) throw makeUserQuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED')
      throw restored instanceof Error ? restored : new Error(String(restored))
    } finally {
      calls.delete(callId)
      if (calls.size === 0) this.waits.delete(request.agent.id)
    }
  }
  async ask(request: { agent?: DshAgent; questions: DshAskUserQuestionItem[]; signal?: AbortSignal; timeoutMs?: number }): Promise<DshAskUserQuestionAnswer> {
    this.validateQuestions(request.questions)
    if (request.signal?.aborted) throw makeUserQuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED')
    if (request.agent !== undefined) this.assertLiveRoot(request.agent)
    if (request.timeoutMs === undefined) {
      const inner: DshAskUserQuestionRequestEvent = { questions: request.questions, ...(request.agent === undefined ? {} : { agent: request.agent }), ...(request.signal === undefined ? {} : { signal: request.signal }) }
      try {
        return await this.host.invokeWaterfall('user-questions/request', [inner], () => Promise.reject(makeUserQuestionError('no user-questions answerer accepted the request', 'NO_PROVIDER'))) as DshAskUserQuestionAnswer
      } catch (caught) {
        const restored = restoreUserQuestionError(caught)
        throw restored instanceof Error ? restored : new Error(String(restored))
      }
    }
    if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs <= 0) throw makeUserQuestionError('timeout must be positive', 'BAD_TIMEOUT')
    const id = `timeout-${++this.deadlineCounter}`
    const controller = new AbortController()
    const error = makeUserQuestionError('user question timed out before the user answered', 'ASK_TIMED_OUT')
    const deadline: FakeDeadlineState = { agentId: request.agent?.id ?? '', id, remainingMs: request.timeoutMs, held: false, controller, error }
    this.deadlines.set(id, deadline)
    const signal = combineSignals([request.signal, controller.signal])
    const inner: DshAskUserQuestionRequestEvent = { questions: request.questions, ...(request.agent === undefined ? {} : { agent: request.agent }), signal, timeout: { id } }
    try {
      const answer = await Promise.race([
        abortPromise(signal),
        this.host.invokeWaterfall('user-questions/request', [inner], () => Promise.reject(makeUserQuestionError('no user-questions answerer accepted the request', 'NO_PROVIDER'))) as Promise<DshAskUserQuestionAnswer>,
      ])
      return answer
    } catch (caught) {
      if (controller.signal.aborted && controller.signal.reason === error) throw error
      if (signal.aborted) throw makeUserQuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED')
      const restored = restoreUserQuestionError(caught)
      throw restored instanceof Error ? restored : new Error(String(restored))
    } finally {
      this.deadlines.delete(id)
    }
  }
  expireWait(executorId: string, callId: string): boolean {
    const wait = this.waits.get(executorId)?.get(callId)
    if (!wait) return false
    wait.controller.abort(wait.error)
    return true
  }
  expireAllWaits(executorId?: string): number {
    let count = 0
    for (const [agentId, calls] of this.waits) {
      if (executorId !== undefined && executorId !== agentId) continue
      for (const wait of calls.values()) {
        if (!wait.controller.signal.aborted) { wait.controller.abort(wait.error); count += 1 }
      }
    }
    return count
  }
  expireDeadline(executorId: string, id?: string): boolean {
    for (const [deadlineId, deadline] of this.deadlines) {
      if (id !== undefined && deadlineId !== id) continue
      if (executorId.length > 0 && deadline.agentId !== executorId) continue
      if (deadline.held) return false
      deadline.controller.abort(deadline.error)
      return true
    }
    return false
  }
  async *watchTimeout(agent: DshAgent, id: string, signal: AbortSignal): AsyncIterable<DshQuestionTimeoutEvent> {
    void signal
    this.assertLiveRoot(agent)
    const deadline = this.deadlines.get(id)
    if (!deadline || deadline.agentId !== agent.id) return
    if (deadline.held) yield { held: true }
    else yield { remainingMs: deadline.remainingMs }
  }
  holdTimeout(agent: DshAgent, id: string): boolean {
    this.assertLiveRoot(agent)
    const deadline = this.deadlines.get(id)
    if (!deadline || deadline.agentId !== agent.id) return false
    deadline.held = true
    return true
  }
  restoreUserQuestionError(reason: unknown): unknown { return restoreUserQuestionError(reason) }
}

class FakeSessionQuery implements DshSessionQuery {
  private readonly host: FakeDshHost
  constructor(host: FakeDshHost) { this.host = host }
  async listSessions(signal?: AbortSignal): Promise<readonly DshSessionRecord[]> {
    signal?.throwIfAborted()
    return this.host.allSessions().map(session => ({
      header: session.header,
      live: !this.host.isColdSession(session.id) && this.host.getAgent(session.id) !== undefined,
      persisted: true,
    }))
  }
  async readSession(sessionId: string): Promise<DshSessionLogSnapshot> {
    const session = this.host.getSession(sessionId)
    if (!session) throw makeCodedError('Error', 'session/not-found', `session not found: ${sessionId}`)
    return { session: session.header, events: [...session.events] }
  }
  async readTitle(sessionId: string, signal?: AbortSignal): Promise<DshSessionTitleSnapshot | undefined> {
    signal?.throwIfAborted()
    const session = this.host.getSession(sessionId)
    if (!session) return undefined
    for (let index = session.events.length - 1; index >= 0; index -= 1) {
      const event = session.events[index]
      if (!event || event.type !== 'session/title') continue
      const data = asRecord(event.data)
      const title = asString(data?.title)
      if (title !== undefined) return { title, eventSeq: event.seq, updatedAt: event.time }
    }
    return undefined
  }
}

class FakeSessionProjections implements DshSessionProjections {
  private readonly host: FakeDshHost
  constructor(host: FakeDshHost) { this.host = host }
  private select(values: Record<string, unknown>, keys?: readonly string[]): Readonly<Record<string, unknown>> {
    if (keys === undefined) return { ...values }
    const selected: Record<string, unknown> = {}
    for (const key of keys) if (key in values) selected[key] = values[key]
    return selected
  }
  getProjections(subject: DshSession, keys?: readonly string[]): DshProjectionSnapshot {
    const values = this.host.projectionValuesFor(subject.id)
    return { values: this.select(values, keys), asOfSeq: subject.seq }
  }
  getProjectionsFromCache(header: DshSessionHeader, keys?: readonly string[]): DshProjectionSnapshot | undefined {
    const session = this.host.getSession(header.id)
    if (!session) return undefined
    const values = this.host.projectionValuesFor(header.id)
    return { values: this.select(values, keys), asOfSeq: session.seq }
  }
}

class FakeJobRegistry implements DshJobs {
  private readonly host: FakeDshHost
  private readonly records = new Map<string, FakeJobRecord>()
  private readonly subscribers: Array<{ filter: { readonly owner?: string; readonly owners?: 'all' | 'scope' }; listener: (event: DshJobEvent) => void }> = []
  readonly events: DshJobs['events']
  private counter = 0
  constructor(host: FakeDshHost) {
    this.host = host
    this.events = {
      subscribe: (filter, listener) => {
        const entry = { filter, listener }
        this.subscribers.push(entry)
        return () => {
          const index = this.subscribers.indexOf(entry)
          if (index >= 0) this.subscribers.splice(index, 1)
        }
      },
    }
  }
  private viewOf(job: FakeJobRecord): DshJobView {
    return {
      id: job.id,
      kind: job.kind,
      label: job.label,
      ...(job.description === undefined ? {} : { description: job.description }),
      ...(job.owner === undefined ? {} : { owner: job.owner }),
      status: job.status,
      ...(job.progress === undefined ? {} : { progress: job.progress }),
      ...(job.detail === undefined ? {} : { detail: job.detail }),
      ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
      startedAt: job.startedAt,
      ...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
      output: { total: job.output.total, earliest: job.output.earliest },
    }
  }
  private emit(event: DshJobEvent): void {
    const owner = 'job' in event && event.job ? event.job.owner : 'id' in event ? event.owner : undefined
    for (const subscriber of [...this.subscribers]) {
      const filter = subscriber.filter
      if (filter.owner !== undefined) {
        if (owner !== undefined && owner !== filter.owner) continue
      }
      subscriber.listener(event)
    }
  }
  startJob(options: { owner?: string; kind?: string; label?: string; description?: string } = {}): DshJobView {
    const id = `job-${++this.counter}`
    const record: FakeJobRecord = {
      id,
      kind: options.kind ?? 'bash',
      label: options.label ?? id,
      ...(options.description === undefined ? {} : { description: options.description }),
      ...(options.owner === undefined ? {} : { owner: options.owner }),
      status: 'running',
      startedAt: this.host.now(),
      killRequested: false,
      output: { total: 0, earliest: 0 },
    }
    this.records.set(id, record)
    if (record.owner !== undefined) {
      const session = this.host.getSession(record.owner)
      if (session) session.append('job/registered', { jobId: id, owner: record.owner, kind: record.kind, label: record.label, startedAt: record.startedAt })
    }
    const view = this.viewOf(record)
    this.emit({ type: 'registered', job: view })
    return view
  }
  provideJob(id: string, text: string): boolean {
    const record = this.records.get(id)
    if (!record) return false
    record.output.total += text.length
    this.emit({ type: 'progress', job: this.viewOf(record) })
    return true
  }
  list(caller?: string): readonly DshJobView[] {
    return [...this.records.values()].filter(job => caller === undefined ? job.owner === undefined : job.owner === caller || job.owner === undefined).map(job => this.viewOf(job))
  }
  kill(id: string, caller?: string, reason?: string): 'requested' | 'already-finished' {
    const job = this.records.get(id)
    if (!job) throw new Error(`unknown job: ${id}`)
    if (job.owner !== undefined && caller !== undefined && job.owner !== caller) throw new Error(`job ${id} belongs to another session`)
    if (job.status === 'completed' || job.status === 'killed' || job.status === 'failed') return 'already-finished'
    job.status = 'stopping'
    job.killRequested = true
    if (reason !== undefined) job.killReason = reason
    this.emit({ type: 'stopping', job: this.viewOf(job) })
    return 'requested'
  }
  settle(id: string, options: { status?: 'completed' | 'killed' | 'failed'; detail?: string; exitCode?: number; cause?: 'producer' | 'kill' | 'teardown'; deliverSettlement?: boolean } = {}): DshJobView {
    const job = this.records.get(id)
    if (!job) throw new Error(`unknown job: ${id}`)
    if (job.status === 'completed' || job.status === 'killed' || job.status === 'failed') return this.viewOf(job)
    const status = options.status ?? (job.killRequested ? 'killed' : 'completed')
    const cause = options.cause ?? (job.killRequested ? 'kill' : 'producer')
    const finishedAt = this.host.now()
    job.status = status
    job.finishedAt = finishedAt
    if (options.detail !== undefined) job.detail = options.detail
    else if (status === 'killed' && job.killReason !== undefined) job.detail = job.killReason
    if (options.exitCode !== undefined) job.exitCode = options.exitCode
    if (job.owner !== undefined) {
      const session = this.host.getSession(job.owner)
      if (session) {
        session.append('job/settled', {
          jobId: job.id,
          owner: job.owner,
          kind: job.kind,
          label: job.label,
          startedAt: job.startedAt,
          finishedAt,
          status,
          cause,
          producerReported: true,
          ...(job.detail === undefined ? {} : { detail: job.detail }),
        })
      }
    }
    if (options.deliverSettlement !== false) this.deliverSettlement(job)
    const view = this.viewOf(job)
    this.emit({ type: 'settled', job: view, cause, awaited: false })
    this.emit({ type: 'output', id: job.id, ...(job.owner === undefined ? {} : { owner: job.owner }), total: job.output.total })
    return view
  }
  deliverSettlement(job: FakeJobRecord): boolean {
    if (job.owner === undefined) return false
    const agent = this.host.getAgent(job.owner)
    if (!agent) return false
    const message: DshUserMessage = {
      id: this.host.nextId('settlement'),
      role: 'user',
      content: [textBlock(`[job ${job.id} ${job.status}] ${job.label}${job.detail === undefined ? '' : ` (${job.detail})`}`)],
      source: { kind: 'tool-jobs', summary: job.label, outcome: job.status, rpcId: `job:${job.id}` },
    }
    agent.inject(message)
    return true
  }
}

class FakeSubagents implements DshSubagents {
  private readonly host: FakeDshHost
  readonly interrupts: Array<{ targetSessionId: string; authorityKind: string }> = []
  constructor(host: FakeDshHost) { this.host = host }
  interrupt(targetSessionId: string, authority: { readonly kind: 'user' } | { readonly kind: 'ancestor'; readonly agent: DshAgent }): void {
    if (authority.kind === 'ancestor' && this.host.getAgent(authority.agent.id) !== authority.agent) throw new Error('subagent interrupt unauthorized')
    this.interrupts.push({ targetSessionId, authorityKind: authority.kind })
  }
  start(info: DshSubagentRunInfo): void { this.host.emitHostEvent('subagent/start', info) }
  end(info: DshSubagentRunEndInfo): void { this.host.emitHostEvent('subagent/end', info) }
}

class FakeAttachments implements DshAttachments {
  private readonly host: FakeDshHost
  readonly images: DshImageAttachmentRef[] = []
  readonly files: DshFileAttachmentRef[] = []
  constructor(host: FakeDshHost) { this.host = host }
  async saveImage(input: { readonly data: Uint8Array; readonly mediaType: string; readonly name?: string }): Promise<DshImageAttachmentRef> {
    if (!(input.data instanceof Uint8Array)) throw new Error('image attachment data must be bytes')
    const mediaType = input.mediaType
    if (!(IMAGE_MEDIA_TYPES as readonly string[]).includes(mediaType)) throw new Error(`unsupported image media type: ${mediaType}`)
    const ref: DshImageAttachmentRef = {
      attachmentId: this.host.nextId('img'),
      mediaType: mediaType as DshImageMediaType,
      bytes: input.data.byteLength,
      width: 1,
      height: 1,
      ...(input.name === undefined || input.name.length === 0 ? {} : { name: input.name }),
    }
    this.images.push(ref)
    return ref
  }
  async saveFile(input: { readonly data: Uint8Array; readonly name?: string }): Promise<DshFileAttachmentRef> {
    if (!(input.data instanceof Uint8Array)) throw new Error('file attachment data must be bytes')
    const name = input.name !== undefined && input.name.length > 0 ? input.name : 'file'
    const ref: DshFileAttachmentRef = { attachmentId: this.host.nextId('file'), name, bytes: input.data.byteLength }
    this.files.push(ref)
    return ref
  }
}

class FakeCommands implements DshCommands {
  private readonly host: FakeDshHost
  mode: 'success' | 'unregistered' | 'error' | 'throw' = 'success'
  readonly calls: Array<{ agentId: string; line: string; attachments: number }> = []
  constructor(host: FakeDshHost) { this.host = host }
  async execute(
    agent: DshAgent,
    line: string,
    submittedAttachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<DshCommandExecution | undefined> {
    signal.throwIfAborted()
    this.calls.push({ agentId: agent.id, line, attachments: submittedAttachments.length })
    if (this.mode === 'unregistered') return undefined
    if (this.mode === 'error') {
      return { commandId: this.host.nextId('command'), result: { kind: 'error', text: 'fake compact failed' } }
    }
    if (this.mode === 'throw') throw new Error('fake command threw')
    if (line !== '/compact') return undefined
    const target = this.host.getAgent(agent.id)
    if (!target) throw new Error(`unknown agent for command: ${agent.id}`)
    const selection = target.model.current()
    await this.host.compaction.compactNow({
      session: target.session,
      options: {
        ...(selection?.provider === undefined ? {} : { provider: selection.provider }),
        ...(selection?.model === undefined ? {} : { model: selection.model }),
      },
      runMaintenance: task => target.runMaintenance(task),
    }, signal, this.host.nextId('command'))
    return { commandId: this.host.nextId('command'), result: { kind: 'success', text: 'compacted' } }
  }
}

class FakeCompaction implements DshCompaction {
  private readonly host: FakeDshHost
  readonly calls: Array<{ sessionId: string; sourceCommandId?: string }> = []
  constructor(host: FakeDshHost) { this.host = host }
  async compactNow(agentContext: DshCompactionAgentContext & { runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> }, signal: AbortSignal, sourceCommandId?: string): Promise<unknown> {
    signal.throwIfAborted()
    return await agentContext.runMaintenance(async maintenanceSignal => {
      maintenanceSignal.throwIfAborted()
      const session = this.host.getSession(agentContext.session.id)
      if (!session) throw new Error(`cannot compact unknown session: ${agentContext.session.id}`)
      if (session.surface.length === 0) return null
      this.calls.push({ sessionId: session.id, ...(sourceCommandId === undefined ? {} : { sourceCommandId }) })
      const shadowedSeqs = [...session.surface]
      const startSeq = shadowedSeqs[0] ?? 0
      const endSeq = shadowedSeqs[shadowedSeqs.length - 1] ?? startSeq
      const compactionId = this.host.nextId('compaction')
      const model = agentContext.options.model ?? 'fake'
      const provider = agentContext.options.provider ?? 'fake'
      session.append('compaction/start', { compactionId, ...(sourceCommandId === undefined ? {} : { sourceCommandId }), turn: null })
      session.append('compaction/summary', {
        compactionId,
        ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
        summary: [textBlock('Compacted summary')],
        shadowedRange: { start: startSeq, end: endSeq },
        shadowedSeqs,
        shadowedTokenCount: 0,
        provider,
        model,
      })
      const message: DshUserMessage = {
        id: this.host.nextId('summary'),
        role: 'user',
        content: [textBlock('Compacted summary')],
        source: { kind: 'compact-checkpoint', compactionId, ...(sourceCommandId === undefined ? {} : { sourceCommandId }) },
      }
      session.append('user/message', message, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: shadowedSeqs })
      session.append('compaction/end', { compactionId, ...(sourceCommandId === undefined ? {} : { sourceCommandId }), turn: null })
      maintenanceSignal.throwIfAborted()
      return { compactionId, summary: message.content, shadowedRange: { start: startSeq, end: endSeq }, shadowedSeqs }
    })
  }
}

class FakeWorkspace implements DshWorkspace {
  readonly id: string
  readonly title: string
  readonly sessionIds: string[] = []
  private readonly host: FakeDshHost
  readonly attachCalls: string[] = []
  attachFailure: string | null = null
  constructor(host: FakeDshHost, id: string, title = id) {
    this.host = host
    this.id = id
    this.title = title
  }
  async attachSession(sessionId: string): Promise<void> {
    if (this.attachFailure !== null) throw new Error(this.attachFailure)
    if (!this.host.getSession(sessionId)) throw new Error(`cannot attach unknown session: ${sessionId}`)
    this.attachCalls.push(sessionId)
    if (!this.sessionIds.includes(sessionId)) this.sessionIds.push(sessionId)
  }
}

class FakeWorkspaceRegistry implements DshWorkspaceRegistry {
  private readonly host: FakeDshHost
  private readonly workspaces = new Map<string, FakeWorkspace>()
  private readonly archived = new Set<string>()
  readonly archiveCalls: string[] = []
  readonly createCalls: Array<{ path: string; title?: string }> = []
  private counter = 0
  constructor(host: FakeDshHost) { this.host = host }
  get archivedSessionIds(): readonly string[] { return [...this.archived] }
  resolveByPath(path: string): Promise<DshWorkspace | undefined> { return Promise.resolve(this.workspaces.get(path)) }
  resolveBySession(sessionId: string): FakeWorkspace | undefined {
    for (const workspace of this.workspaces.values()) {
      if (workspace.sessionIds.includes(sessionId)) return workspace
    }
    return undefined
  }
  async create(path: string, title?: string): Promise<FakeWorkspace> {
    this.createCalls.push({ path, ...(title === undefined ? {} : { title }) })
    const existing = this.workspaces.get(path)
    if (existing !== undefined) return existing
    const workspace = new FakeWorkspace(this.host, `workspace-${++this.counter}`, title ?? path)
    this.workspaces.set(path, workspace)
    return workspace
  }
  async archiveSession(sessionId: string, options?: { stopActivity?: boolean }): Promise<void> {
    void options
    if (this.archived.has(sessionId)) return
    this.archived.add(sessionId)
    this.archiveCalls.push(sessionId)
    this.host.emitHostEvent('workspace/session-archived', { sessionId })
  }
  addWorkspace(path: string, options: { id?: string } = {}): FakeWorkspace {
    const workspace = new FakeWorkspace(this.host, options.id ?? `workspace-${++this.counter}`)
    this.workspaces.set(path, workspace)
    return workspace
  }
  getWorkspace(path: string): FakeWorkspace | undefined { return this.workspaces.get(path) }
  removeWorkspace(path: string): void { this.workspaces.delete(path) }
}

function cloneScheduleEntry(entry: DshScheduleCatalogEntry): DshScheduleCatalogEntry {
  return {
    ...entry,
    ...(entry.target === undefined ? {} : { target: { ...entry.target, ...(entry.target.create === undefined ? {} : { create: { ...entry.target.create } }) } }),
    ...(entry.lastDelivery === undefined ? {} : { lastDelivery: { ...entry.lastDelivery } }),
  }
}

function scheduleTimingFields(timing: DshScheduleTiming): Partial<DshScheduleCatalogEntry> {
  switch (timing.kind) {
    case 'after': return { afterSeconds: timing.after_seconds }
    case 'every': return { everySeconds: timing.every_seconds }
    case 'daily': return { time: timing.daily.time, timeZone: timing.daily.time_zone }
    case 'weekly': return { time: timing.weekly.time, timeZone: timing.weekly.time_zone, weekdays: [...timing.weekly.weekdays] }
    case 'cron': return { expression: timing.cron.expression, timeZone: timing.cron.time_zone }
    case 'rrule': return { rrule: timing.rrule }
    case 'at': return {}
  }
}

function clearScheduleTimingFields(entry: DshScheduleCatalogEntry): DshScheduleCatalogEntry {
  const {
    afterSeconds: _afterSeconds,
    everySeconds: _everySeconds,
    time: _time,
    timeZone: _timeZone,
    weekdays: _weekdays,
    expression: _expression,
    rrule: _rrule,
    ...rest
  } = entry
  return rest
}

function validateScheduleTiming(timing: unknown): DshScheduleTiming {
  const record = asRecord(timing)
  if (!record || typeof record.kind !== 'string') throw makeCodedError('Error', 'invalid_rule', 'schedule timing is required')
  const kind = record.kind
  if (kind === 'after' || kind === 'every') {
    const seconds = record.after_seconds ?? record.every_seconds
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) throw makeCodedError('Error', 'invalid_rule', `schedule ${kind} timing requires positive seconds`)
    return kind === 'after' ? { kind, after_seconds: seconds } : { kind: 'every', every_seconds: seconds }
  }
  if (kind === 'at') {
    const at = record.at
    if (typeof at === 'number' && Number.isFinite(at)) return { kind: 'at', at }
    if (typeof at === 'string' && at.trim().length > 0) return { kind: 'at', at }
    if (isRecord(at) && typeof at.date === 'string' && typeof at.time === 'string' && (typeof at.time_zone === 'string' || typeof at.timeZone === 'string')) {
      const zone = asString(at.time_zone) ?? asString(at.timeZone) ?? 'UTC'
      return { kind: 'at', at: { date: at.date, time: at.time, time_zone: zone } }
    }
    throw makeCodedError('Error', 'invalid_selector', 'invalid schedule at timing')
  }
  if (kind === 'daily') {
    const daily = asRecord(record.daily)
    if (!daily || typeof daily.time !== 'string' || typeof (daily.time_zone ?? daily.timeZone) !== 'string') throw makeCodedError('Error', 'invalid_selector', 'daily timing requires time and time_zone')
    return { kind: 'daily', daily: { time: daily.time, time_zone: asString(daily.time_zone) ?? asString(daily.timeZone) ?? 'UTC' } }
  }
  if (kind === 'weekly') {
    const weekly = asRecord(record.weekly)
    const weekdays = weekly?.weekdays
    if (!weekly || typeof weekly.time !== 'string' || !Array.isArray(weekdays) || weekdays.length === 0 || !weekdays.every(item => typeof item === 'number')) throw makeCodedError('Error', 'invalid_selector', 'weekly timing requires time, time_zone and weekdays')
    return { kind: 'weekly', weekly: { time: weekly.time, time_zone: asString(weekly.time_zone) ?? asString(weekly.timeZone) ?? 'UTC', weekdays: weekdays.filter((item): item is number => typeof item === 'number') } }
  }
  if (kind === 'cron') {
    const cron = asRecord(record.cron)
    if (!cron || typeof cron.expression !== 'string') throw makeCodedError('Error', 'invalid_selector', 'cron timing requires expression and time_zone')
    return { kind: 'cron', cron: { expression: cron.expression, time_zone: asString(cron.time_zone) ?? asString(cron.timeZone) ?? 'UTC' } }
  }
  if (kind === 'rrule') {
    const source = isRecord(record.rrule) ? record.rrule : record
    const rrule = asString(source.rrule)
    if (rrule === undefined) throw makeCodedError('Error', 'invalid_rule', 'rrule timing requires rrule')
    return { kind: 'rrule', rrule }
  }
  throw makeCodedError('Error', 'invalid_rule', `unsupported schedule timing kind: ${kind}`)
}

class FakeWorkingDirectory {
  private readonly host: FakeDshHost
  constructor(host: FakeDshHost) { this.host = host }
  get(session: DshSession): string {
    let cwd = session.header.cwd ?? ''
    for (const event of session.snapshotEvents(0)) {
      if (event.type !== 'workspace-root/change') continue
      const next = asString(asRecord(event.data)?.cwd)
      if (next !== undefined) cwd = next
    }
    return cwd
  }
  set(session: DshSession, cwd: string): void {
    session.append('workspace-root/change', { cwd })
  }
}

class FakeScheduleService implements DshScheduleService {
  private readonly host: FakeDshHost
  private readonly entries = new Map<string, DshScheduleCatalogEntry>()
  private counter = 0
  readonly createCalls: Array<{ request: DshScheduleCreateRequest; actorSessionId?: string; signal?: AbortSignal }> = []
  readonly editCalls: Array<{ request: DshScheduleEditRequest; actorSessionId?: string; signal?: AbortSignal }> = []
  readonly viewCalls: Array<{ id: string }> = []
  readonly deliverCalls: Array<{ id: string; receipt: { scheduledAt: string; deliveredAt: string; messageId: string; targetSessionId?: string } }> = []
  constructor(host: FakeDshHost) { this.host = host }
  private scheduledAtFor(timing: DshScheduleTiming): string {
    const now = this.host.now()
    if (timing.kind === 'after') return new Date(now + timing.after_seconds * 1000).toISOString()
    if (timing.kind === 'every') return new Date(now + timing.every_seconds * 1000).toISOString()
    if (timing.kind === 'at') {
      if (typeof timing.at === 'number') return new Date(timing.at).toISOString()
      if (typeof timing.at === 'string') {
        const parsed = Date.parse(timing.at)
        return Number.isFinite(parsed) ? new Date(parsed).toISOString() : timing.at
      }
      return timing.at.date
    }
    return new Date(now + 86_400_000).toISOString()
  }
  private requireTitle(title: unknown): string {
    const value = typeof title === 'string' ? title.trim() : ''
    if (value.length === 0 || value.length > 120) throw makeCodedError('Error', 'invalid_prompt', 'schedule title must be 1..120 characters')
    return value
  }
  private requirePrompt(prompt: unknown): string {
    const value = typeof prompt === 'string' ? prompt.trim() : ''
    if (value.length === 0) throw makeCodedError('Error', 'invalid_prompt', 'schedule prompt must not be empty')
    return value
  }
  async create(request: DshScheduleCreateRequest, actorSessionId?: string, signal?: AbortSignal): Promise<DshScheduleCatalogEntry> {
    signal?.throwIfAborted()
    this.createCalls.push({ request, ...(actorSessionId === undefined ? {} : { actorSessionId }), ...(signal === undefined ? {} : { signal }) })
    const title = this.requireTitle(request.title)
    const prompt = this.requirePrompt(request.prompt)
    const timing = validateScheduleTiming(request.timing)
    const id = `schedule-${++this.counter}`
    const nowIso = new Date(this.host.now()).toISOString()
    const entry: DshScheduleCatalogEntry = {
      id,
      kind: timing.kind,
      title,
      prompt,
      status: 'active',
      scheduledAt: this.scheduledAtFor(timing),
      createdAt: nowIso,
      updatedAt: nowIso,
      ...scheduleTimingFields(timing),
      ...(request.target === undefined ? {} : { target: { ...request.target } }),
    }
    this.entries.set(id, entry)
    this.host.emitHostEvent('schedule/changed')
    return cloneScheduleEntry(entry)
  }
  async view(request: { readonly id: string }): Promise<DshScheduleCatalogEntry | { readonly id: string; readonly code: 'schedule_not_found' }> {
    this.viewCalls.push({ id: request.id })
    const entry = this.entries.get(request.id)
    return entry ? cloneScheduleEntry(entry) : { id: request.id, code: 'schedule_not_found' }
  }
  async catalog(): Promise<readonly DshScheduleCatalogEntry[]> {
    return [...this.entries.values()].map(cloneScheduleEntry)
  }
  async list(request?: { readonly active?: boolean }): Promise<{ readonly items: readonly DshScheduleCatalogEntry[]; readonly shown: number; readonly total: number; readonly limit: number; readonly offset: number }> {
    const items = [...this.entries.values()].filter(entry => request?.active === undefined ? true : request.active ? entry.status === 'active' : entry.status !== 'active').map(cloneScheduleEntry)
    return { items, shown: items.length, total: items.length, limit: items.length, offset: 0 }
  }
  async edit(request: DshScheduleEditRequest, actorSessionId?: string, signal?: AbortSignal): Promise<DshScheduleEditResult> {
    signal?.throwIfAborted()
    this.editCalls.push({ request, ...(actorSessionId === undefined ? {} : { actorSessionId }), ...(signal === undefined ? {} : { signal }) })
    const entry = this.entries.get(request.id)
    if (request.action === 'delete') {
      if (!entry) return { id: request.id, deleted: false, code: 'schedule_not_found' }
      if (request.expectedUpdatedAt !== undefined && request.expectedUpdatedAt !== null && request.expectedUpdatedAt !== entry.updatedAt) return { id: request.id, code: 'schedule_conflict' }
      this.entries.delete(request.id)
      this.host.emitHostEvent('schedule/changed')
      return { id: request.id, deleted: true }
    }
    if (!entry) return { id: request.id, code: 'schedule_not_found' }
    if (request.expectedUpdatedAt !== undefined && request.expectedUpdatedAt !== null && request.expectedUpdatedAt !== entry.updatedAt) return { id: request.id, code: 'schedule_conflict' }
    const patch = request.patch
    if (typeof patch !== 'object' || patch === null) throw makeCodedError('Error', 'invalid_rule', 'schedule update requires a patch')
    const timing = patch.timing === undefined ? undefined : validateScheduleTiming(patch.timing)
    const base = timing === undefined ? entry : clearScheduleTimingFields(entry)
    const next: DshScheduleCatalogEntry = {
      ...base,
      ...(patch.title === undefined ? {} : { title: this.requireTitle(patch.title) }),
      ...(patch.prompt === undefined ? {} : { prompt: this.requirePrompt(patch.prompt) }),
      ...(timing === undefined ? {} : { kind: timing.kind, scheduledAt: this.scheduledAtFor(timing), ...scheduleTimingFields(timing) }),
      ...(patch.target === undefined ? {} : { target: { ...patch.target } }),
      ...(patch.active === undefined ? {} : { status: patch.active ? 'active' as const : 'paused' as const }),
      updatedAt: new Date(this.host.now()).toISOString(),
    }
    this.entries.set(request.id, next)
    this.host.emitHostEvent('schedule/changed')
    return cloneScheduleEntry(next)
  }
  deliver(id: string, options: { targetSessionId?: string; scheduledAt?: string; deliveredAt?: string; messageId?: string } = {}): boolean {
    const entry = this.entries.get(id)
    if (!entry) return false
    const receipt = {
      messageId: options.messageId ?? this.host.nextId('delivery'),
      scheduledAt: options.scheduledAt ?? entry.scheduledAt ?? new Date(this.host.now()).toISOString(),
      deliveredAt: options.deliveredAt ?? new Date(this.host.now()).toISOString(),
      ...(options.targetSessionId === undefined ? {} : { targetSessionId: options.targetSessionId }),
    }
    this.entries.set(id, { ...entry, lastDelivery: receipt, updatedAt: new Date(this.host.now()).toISOString() })
    this.deliverCalls.push({ id, receipt })
    this.host.emitHostEvent('schedule/changed')
    return true
  }
}
