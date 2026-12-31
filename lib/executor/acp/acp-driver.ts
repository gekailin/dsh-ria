// ACP v1 client driver: a deliberately thin transport adapter for ExecutorDriver.
// It owns ACP handshake/session mapping and translates ACP events into Ria's
// executor events. Ticket, WorkOrder and verdict semantics remain in Ria.
import { readFile } from 'node:fs/promises'
import type {
  ArchiveOptions,
  CancelOptions,
  DispatchPayload,
  ExecutorCapabilities,
  ExecutorDriver,
  ExecutorDriverKind,
  ExecutorEvent,
  ExecutorInteractionRequest,
  InteractionAbortReason,
  InteractionDecision,
  ModelRef,
  ProbeOptions,
  ProbeResult,
  SandboxMode,
  SessionListReport,
  SessionSnapshot,
  SteerOptions,
  TurnStopReason,
} from '../types.ts'
import { AcpRpcError, AcpStdioConnection, redactSensitiveStderr, summarizeStderr } from './jsonrpc-stdio.ts'
import type { AcpStdioHooks } from './jsonrpc-stdio.ts'

const ACP_PROTOCOL_VERSION = 1
const MAX_SESSION_LIST_PAGES = 1000

export class AcpDriverError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AcpDriverError'
  }
}

export interface AcpDriverOptions {
  name: string
  command: string
  args?: readonly string[]
  env?: Record<string, string>
  now?: () => number
  /** Persistent cursor seed for a reattached executor id (typically SQLite lastObservedSeq). */
  seedSeq?: (executorId: string) => number
  /** Optional audit sink for process diagnostics such as ACP stderr. */
  onAudit?: (entry: Record<string, unknown>) => void
}

interface AcpConfigValue {
  value: string | boolean
  name?: string
  description?: string
}

interface AcpConfigOption {
  id: string
  name?: string
  category: string | null
  type: string
  currentValue?: string | boolean
  values: AcpConfigValue[]
}

interface AcpSessionMode {
  id: string
  name?: string
  description?: string
}

interface AcpSessionModes {
  currentModeId: string | null
  availableModes: AcpSessionMode[]
}

interface AcpSessionModel {
  id: string
  name?: string
  description?: string
}

interface AcpSessionModels {
  currentModelId: string | null
  availableModels: AcpSessionModel[]
}

interface AcpModeCandidate {
  id: string
  name?: string
  source: 'modes' | 'config'
  optionId?: string
}

interface AcpPermissionOption {
  optionId: string
  name?: string
  kind?: string
}

interface AcpInterruptSteer {
  messageId: string
  message: string
  contextAssist: boolean
  started: boolean
}

interface AcpActiveTurn {
  kind: 'ria_dispatch' | 'ria_steer' | 'ria_forward'
  messageId: string
  text: string
  chunks: string[]
  baseSeq: number
  steer?: AcpInterruptSteer
  abandoned: boolean
}

interface AcpPendingForward {
  messageId: string
  text: string
  blocks: unknown[]
}

interface AcpTranscriptSegment {
  startSeq: number
  endSeq: number
  text: string
}

interface AcpSessionState {
  rawSessionId: string
  executorId: string
  driverId: string
  /** Only sessions created by this driver instance may be remotely closed/deleted. */
  origin: 'ria' | 'discovered'
  cwd: string
  title: string
  archived: boolean
  attached: boolean
  connection: AcpStdioConnection | null
  seq: number
  activeTurn: AcpActiveTurn | null
  interruptSteer: AcpInterruptSteer | null
  pendingForwards: AcpPendingForward[]
  model?: ModelRef
  sandboxMode?: SandboxMode
  permissionPreset: string | null
  modes?: AcpSessionModes
  models?: AcpSessionModels
  configOptions: AcpConfigOption[]
  events: ExecutorEvent[]
  transcript: AcpTranscriptSegment[]
  createdAt: number
  updatedAt: number
}

interface MetaPatch {
  title?: string
  sandboxMode?: SandboxMode
  permissionPreset?: string | null
  model?: ModelRef
  archived?: boolean
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isPlanLike(value: string): boolean {
  const normalized = value.trim().toLowerCase()
  return normalized.includes('plan') ||
    normalized.includes('read-only') ||
    normalized.includes('readonly') ||
    normalized.includes('read only')
}

function parseModelRef(value: string): ModelRef {
  const slash = value.indexOf('/')
  if (slash < 0) return { model: value }
  const provider = value.slice(0, slash)
  const model = value.slice(slash + 1)
  return { ...(provider.length > 0 ? { provider } : {}), model }
}

function modelMatchesValue(value: string, model: ModelRef): boolean {
  const rawModel = typeof model.model === 'string' ? model.model.trim() : ''
  if (rawModel.length === 0) return false
  const provider = typeof model.provider === 'string' ? model.provider.trim() : ''
  if (provider.length > 0) return value === `${provider}/${rawModel}`
  return value === rawModel || value.endsWith(`/${rawModel}`)
}

function modelsEqual(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort
}

function collectConfigValues(raw: unknown, out: AcpConfigValue[]): void {
  if (!Array.isArray(raw)) return
  for (const entry of raw) {
    const record = asRecord(entry)
    if (!record) continue
    if (Array.isArray(record.options)) {
      collectConfigValues(record.options, out)
      continue
    }
    const value = record.value
    if (typeof value !== 'string' && typeof value !== 'boolean') continue
    const item: AcpConfigValue = { value }
    const name = asString(record.name)
    if (name !== undefined) item.name = name
    const description = asString(record.description)
    if (description !== undefined) item.description = description
    out.push(item)
  }
}

function normalizeConfigOptions(raw: unknown): AcpConfigOption[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const options: AcpConfigOption[] = []
  for (const entry of raw) {
    const record = asRecord(entry)
    if (!record) continue
    const id = asString(record.id)
    if (id === undefined || id.length === 0) continue
    const type = asString(record.type) ?? 'select'
    const values: AcpConfigValue[] = []
    collectConfigValues(record.options, values)
    const option: AcpConfigOption = {
      id,
      type,
      category: asString(record.category) ?? null,
      values,
    }
    const name = asString(record.name)
    if (name !== undefined) option.name = name
    const currentValue = record.currentValue
    if (typeof currentValue === 'string' || typeof currentValue === 'boolean') option.currentValue = currentValue
    options.push(option)
  }
  return options
}

function normalizeModes(raw: unknown): AcpSessionModes | undefined {
  const record = asRecord(raw)
  if (!record) return undefined
  const availableModes: AcpSessionMode[] = []
  if (Array.isArray(record.availableModes)) {
    for (const entry of record.availableModes) {
      const modeRecord = asRecord(entry)
      if (!modeRecord) continue
      const id = asString(modeRecord.id)
      if (id === undefined || id.length === 0) continue
      const mode: AcpSessionMode = { id }
      const name = asString(modeRecord.name)
      if (name !== undefined) mode.name = name
      const description = asString(modeRecord.description)
      if (description !== undefined) mode.description = description
      availableModes.push(mode)
    }
  }
  return { currentModeId: asString(record.currentModeId) ?? null, availableModes }
}

function normalizeModels(raw: unknown): AcpSessionModels | undefined {
  const record = asRecord(raw)
  if (!record) return undefined
  const availableModels: AcpSessionModel[] = []
  if (Array.isArray(record.availableModels)) {
    for (const entry of record.availableModels) {
      const modelRecord = asRecord(entry)
      if (!modelRecord) continue
      const id = asString(modelRecord.modelId) ?? asString(modelRecord.id)
      if (id === undefined || id.length === 0) continue
      const model: AcpSessionModel = { id }
      const name = asString(modelRecord.name)
      if (name !== undefined) model.name = name
      const description = asString(modelRecord.description)
      if (description !== undefined) model.description = description
      availableModels.push(model)
    }
  }
  return { currentModelId: asString(record.currentModelId) ?? null, availableModels }
}

const STDERR_DIAGNOSTIC_LINE = /(?:^[EWF]\d{4}\s)|(?:\b(?:error|warn(?:ing)?|fatal|panic|exception|fail(?:ed|ure)?|denied|unauthorized|invalid)\b)/i

function summarizeDiagnosticStderr(text: string): { text: string; truncated: boolean } | undefined {
  const lines = redactSensitiveStderr(text)
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && STDERR_DIAGNOSTIC_LINE.test(line))
  if (lines.length === 0) return undefined
  const joined = lines.join('\n')
  const summary = summarizeStderr(joined)
  if (summary === undefined) return undefined
  return { text: summary, truncated: joined.length > summary.length }
}

export class AcpDriver implements ExecutorDriver {
  readonly kind: ExecutorDriverKind = 'acp'
  readonly driverId: string
  private readonly command: string
  private readonly args: readonly string[]
  private readonly env: Record<string, string> | undefined
  private readonly nowFn: () => number
  private readonly seedSeq: (executorId: string) => number
  private readonly onAudit?: (entry: Record<string, unknown>) => void
  private readonly capabilityState: ExecutorCapabilities = {
    supportsMidTurnSteer: false,
    supportsImages: false,
    supportsReadOnlyInspector: false,
  }
  private readonly sessions = new Map<string, AcpSessionState>()
  private readonly listeners = new Set<(event: ExecutorEvent) => void>()
  private readonly pendingPermissions = new Map<string, { controller: AbortController; rawSessionId: string }>()
  private bridge: {
    isManaged: (executorId: string) => boolean
    onInteraction: (req: ExecutorInteractionRequest) => Promise<InteractionDecision>
  } | null = null
  private connection: AcpStdioConnection | null = null
  private connectPromise: Promise<AcpStdioConnection> | null = null
  private disposing = false
  private agentCapabilities: Record<string, unknown> = {}
  private sessionCapabilities: Record<string, unknown> = {}
  private interactionCounter = 0
  private forwardCounter = 0
  private lastStderr = ''

  constructor(options: AcpDriverOptions) {
    const name = options.name.trim()
    if (name.length === 0 || /[\s:]/.test(name)) {
      throw new AcpDriverError(`invalid ACP driver name: ${JSON.stringify(options.name)}`)
    }
    if (options.command.trim().length === 0) {
      throw new AcpDriverError('ACP driver command must not be empty')
    }
    this.driverId = `acp:${name}`
    this.command = options.command
    this.args = options.args ?? []
    this.env = options.env
    this.nowFn = options.now ?? (() => Date.now())
    this.seedSeq = options.seedSeq ?? (() => 0)
    this.onAudit = options.onAudit
  }

  get capabilities(): ExecutorCapabilities {
    return this.capabilityState
  }

  private now(): number {
    return this.nowFn()
  }

  private seedSequence(executorId: string): number {
    let seeded = 0
    try {
      const value = this.seedSeq(executorId)
      if (Number.isFinite(value) && value > 0) seeded = Math.floor(value)
    } catch { /* a missing storage row must not block session attach */ }
    return seeded
  }

  private recordStderr(chunk: string): void {
    this.lastStderr = (this.lastStderr + chunk).slice(-8000)
    const diagnostic = summarizeDiagnosticStderr(chunk)
    if (diagnostic === undefined) return
    try {
      this.onAudit?.({
        event: 'acp.stderr',
        driverId: this.driverId,
        stderr: diagnostic.text,
        truncated: diagnostic.truncated,
      })
    } catch { /* diagnostics must never break the protocol stream */ }
  }

  private stderrDiagnostic(): string | undefined {
    return summarizeStderr(this.lastStderr)
  }

  private emit(event: ExecutorEvent): void {
    for (const listener of [...this.listeners]) listener(event)
  }

  private emitMeta(state: AcpSessionState, patch: MetaPatch): void {
    state.updatedAt = this.now()
    const event: ExecutorEvent = {
      type: 'meta_changed',
      executorId: state.executorId,
      patch,
      at: this.now(),
    }
    state.events.push(event)
    this.emit(event)
  }

  private snapshot(state: AcpSessionState): SessionSnapshot {
    return {
      executorId: state.executorId,
      driverId: this.driverId,
      title: state.title,
      cwd: state.cwd,
      archived: state.archived,
      ...(state.model === undefined ? {} : { model: { ...state.model } }),
      ...(state.sandboxMode === undefined ? {} : { sandboxMode: state.sandboxMode }),
      ...(state.permissionPreset === null ? {} : { permissionPreset: state.permissionPreset }),
    }
  }

  private parseExecutorId(executorId: string): string | null {
    const prefix = `${this.driverId}:`
    if (!executorId.startsWith(prefix)) return null
    const raw = executorId.slice(prefix.length)
    return raw.length > 0 ? raw : null
  }

  private requireState(executorId: string): AcpSessionState {
    const raw = this.parseExecutorId(executorId)
    const state = raw === null ? undefined : this.sessions.get(raw)
    if (!state) throw new AcpDriverError(`unknown ACP session: ${executorId}`)
    return state
  }

  private createState(
    rawSessionId: string,
    cwd: string,
    title: string,
    origin: 'ria' | 'discovered',
  ): AcpSessionState {
    const now = this.now()
    const executorId = `${this.driverId}:${rawSessionId}`
    return {
      rawSessionId,
      executorId,
      driverId: this.driverId,
      origin,
      cwd,
      title,
      archived: false,
      attached: false,
      connection: null,
      seq: this.seedSequence(executorId),
      activeTurn: null,
      interruptSteer: null,
      pendingForwards: [],
      permissionPreset: null,
      configOptions: [],
      events: [],
      transcript: [],
      createdAt: now,
      updatedAt: now,
    }
  }

  private hasSessionCapability(key: string): boolean {
    const value = this.sessionCapabilities[key]
    return value !== undefined && value !== null && value !== false
  }

  private hasLoadSession(): boolean {
    return this.agentCapabilities.loadSession === true
  }

  private async initialize(conn: AcpStdioConnection): Promise<void> {
    const response = asRecord(await conn.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: 'dsh-ria-acp-driver', version: '0.1.0' },
    }))
    if (!response) throw new AcpDriverError('ACP initialize returned an invalid response')
    const protocolVersion = response.protocolVersion
    if (protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new AcpDriverError(`unsupported ACP protocol version: ${String(protocolVersion)}`)
    }
    this.agentCapabilities = asRecord(response.agentCapabilities) ?? {}
    this.sessionCapabilities = asRecord(this.agentCapabilities.sessionCapabilities) ?? {}
    const promptCapabilities = asRecord(this.agentCapabilities.promptCapabilities)
    this.capabilityState.supportsImages = promptCapabilities?.image === true
  }

  private async connect(): Promise<AcpStdioConnection> {
    this.lastStderr = ''
    let conn: AcpStdioConnection | null = null
    const hooks: AcpStdioHooks = {
      onNotification: (method, params) => {
        if (this.connection === conn) this.handleNotification(method, params)
      },
      onRequest: (method, params, id) => {
        if (this.connection !== conn) {
          return Promise.reject(new AcpRpcError(-32000, 'ACP connection is no longer current'))
        }
        return this.handleIncomingRequest(method, params, id)
      },
      onClosed: reason => {
        if (conn) this.handleConnectionClosed(conn, reason)
      },
      onStderr: chunk => this.recordStderr(chunk),
    }
    try {
      conn = new AcpStdioConnection({
        command: this.command,
        args: this.args,
        env: { ...process.env, ...(this.env ?? {}) },
      }, hooks)
      this.connection = conn
      await this.initialize(conn)
      return conn
    } catch (error) {
      if (conn) {
        if (this.connection === conn) this.connection = null
        conn.close()
      }
      throw error
    }
  }

  private async ensureConnection(): Promise<AcpStdioConnection> {
    if (this.disposing) throw new AcpDriverError('ACP driver is disposed')
    if (this.connectPromise) return this.connectPromise
    if (this.connection && !this.connection.isClosed) return this.connection
    const promise = this.connect()
    this.connectPromise = promise
    try {
      return await promise
    } finally {
      if (this.connectPromise === promise) this.connectPromise = null
    }
  }

  private handleConnectionClosed(conn: AcpStdioConnection, reason: string): void {
    if (this.disposing) return
    if (this.connection !== null && this.connection !== conn) return
    if (this.connection === conn) this.connection = null
    for (const pending of this.pendingPermissions.values()) {
      const abortReason: InteractionAbortReason = { kind: 'turn_aborted' }
      pending.controller.abort(abortReason)
    }
    this.pendingPermissions.clear()
    const at = this.now()
    for (const state of this.sessions.values()) {
      if (!state.attached) continue
      const turn = state.activeTurn
      if (turn) {
        turn.abandoned = true
        if (turn.chunks.length > 0) {
          this.appendTranscript(state, turn.baseSeq, state.seq, turn.chunks.join(''))
        }
        state.activeTurn = null
      }
      state.interruptSteer = null
      state.pendingForwards = []
      state.attached = false
      state.connection = null
      const event: ExecutorEvent = {
        type: 'closed',
        executorId: state.executorId,
        reason,
        at,
      }
      state.events.push(event)
      this.emit(event)
    }
  }

  private handleNotification(method: string, params: unknown): void {
    if (method === 'session/update') {
      this.handleSessionUpdate(params)
      return
    }
    if (method === '$/cancel_request') {
      const record = asRecord(params)
      const requestId = record?.requestId
      if (typeof requestId === 'string' || typeof requestId === 'number') {
        const pending = this.pendingPermissions.get(String(requestId))
        if (pending) {
          const abortReason: InteractionAbortReason = { kind: 'peer_cancelled' }
          pending.controller.abort(abortReason)
        }
      }
    }
  }

  private handleIncomingRequest(method: string, params: unknown, id: string | number): Promise<unknown> {
    if (method === 'session/request_permission') return this.handlePermissionRequest(id, params)
    return Promise.reject(new AcpRpcError(-32601, `ACP client method not supported: ${method}`))
  }

  private async handlePermissionRequest(id: string | number, params: unknown): Promise<unknown> {
    const cancelled = { outcome: { outcome: 'cancelled' } }
    const request = asRecord(params)
    const rawSessionId = asString(request?.sessionId)
    if (rawSessionId === undefined) return cancelled
    const options: AcpPermissionOption[] = []
    const rawOptions = Array.isArray(request?.options) ? request.options : []
    for (const entry of rawOptions) {
      const option = asRecord(entry)
      const optionId = asString(option?.optionId)
      if (optionId === undefined) continue
      const item: AcpPermissionOption = { optionId }
      const name = asString(option?.name)
      if (name !== undefined) item.name = name
      const kind = asString(option?.kind)
      if (kind !== undefined) item.kind = kind
      options.push(item)
    }
    const state = this.sessions.get(rawSessionId)
    const executorId = state?.executorId ?? `${this.driverId}:${rawSessionId}`
    const bridge = this.bridge
    if (!bridge || !bridge.isManaged(executorId)) return cancelled
    const toolCallRecord = asRecord(request?.toolCall)
    const toolName = this.toolNameOf(toolCallRecord)
    const controller = new AbortController()
    const key = String(id)
    this.pendingPermissions.set(key, { controller, rawSessionId })
    let decision: InteractionDecision
    try {
      const interaction: ExecutorInteractionRequest = {
        requestId: `acp-permission-${++this.interactionCounter}`,
        executorId,
        kind: 'approval',
        toolName,
        detail: { toolCall: request?.toolCall, options: rawOptions },
        signal: controller.signal,
      }
      decision = await bridge.onInteraction(interaction)
    } catch {
      decision = { kind: 'cancelled' }
    } finally {
      this.pendingPermissions.delete(key)
    }
    // The agent may cancel its request (or the turn may be aborted) while the
    // bridge is resolving. An aborted request must never be answered with allow.
    if (controller.signal.aborted) return cancelled
    if (decision.kind === 'allow_once') {
      const option = options.find(item => item.kind === 'allow_once')
      if (option) return { outcome: { outcome: 'selected', optionId: option.optionId } }
      return cancelled
    }
    if (decision.kind === 'reject') {
      const option = options.find(item => item.kind === 'reject_once')
      if (option) return { outcome: { outcome: 'selected', optionId: option.optionId } }
      return cancelled
    }
    return cancelled
  }

  private toolNameOf(toolCall: Record<string, unknown> | undefined): string {
    const title = asString(toolCall?.title)
    if (title !== undefined && title.trim().length > 0) return title
    const kind = asString(toolCall?.kind)
    if (kind !== undefined && kind.trim().length > 0) return kind
    const callId = asString(toolCall?.toolCallId)
    if (callId !== undefined && callId.trim().length > 0) return callId
    return 'acp_tool'
  }

  private appendTranscript(state: AcpSessionState, startSeq: number, endSeq: number, text: string): void {
    if (text.length === 0) return
    state.transcript.push({ startSeq, endSeq, text })
  }

  private emitSequenced(state: AcpSessionState, make: (seq: number, at: number) => ExecutorEvent): void {
    const seq = state.seq + 1
    state.seq = seq
    const at = this.now()
    const event = make(seq, at)
    state.updatedAt = at
    state.events.push(event)
    this.emit(event)
  }

  private emitTurnEnd(state: AcpSessionState, stopReason: TurnStopReason, finalText: string, error?: string): number {
    let endSeq = 0
    this.emitSequenced(state, (seq, at) => {
      endSeq = seq
      return {
        seq,
        type: 'turn_end',
        executorId: state.executorId,
        stopReason,
        finalText,
        ...(error === undefined ? {} : { error }),
        activeBackground: [],
        at,
      }
    })
    return endSeq
  }

  private startPrompt(state: AcpSessionState, conn: AcpStdioConnection, turn: AcpActiveTurn, blocks: unknown[]): void {
    let pending: Promise<unknown>
    try {
      pending = conn.request('session/prompt', {
        sessionId: state.rawSessionId,
        prompt: blocks,
      })
    } catch (error) {
      this.handlePromptError(state, turn, error)
      return
    }
    void pending.then(
      result => { this.handlePromptResult(state, turn, result) },
      error => { this.handlePromptError(state, turn, error) },
    )
  }

  private handlePromptResult(state: AcpSessionState, turn: AcpActiveTurn, result: unknown): void {
    if (turn.abandoned || state.activeTurn !== turn) return
    const response = asRecord(result)
    const stopReason = asString(response?.stopReason)
    if (stopReason === undefined) {
      this.handlePromptError(state, turn, new AcpDriverError('ACP session/prompt returned no stopReason'))
      return
    }
    const finalText = turn.chunks.join('')
    if (turn.kind !== 'ria_steer') {
      const steer = state.interruptSteer
      if (steer !== null && !steer.started) {
        this.appendTranscript(state, turn.baseSeq, state.seq, finalText)
        if (stopReason === 'cancelled' || stopReason === 'end_turn') {
          const conn = this.connection
          if (!conn || conn.isClosed || this.connection !== conn) {
            state.activeTurn = null
            return
          }
          steer.started = true
          const continuation: AcpActiveTurn = {
            kind: 'ria_steer',
            messageId: steer.messageId,
            text: steer.message,
            chunks: [],
            baseSeq: state.seq,
            steer,
            abandoned: false,
          }
          state.activeTurn = continuation
          const blocks = [{ type: 'text', text: steer.message }]
          this.startPrompt(state, conn, continuation, blocks)
          return
        }
        state.interruptSteer = null
        state.activeTurn = null
        this.emitSequenced(state, (seq, at) => ({
          seq,
          type: 'input_discarded',
          executorId: state.executorId,
          messageId: steer.messageId,
          reason: `interrupt_original_ended_${stopReason}`,
          at,
        }))
        this.emitTurnEnd(state, 'error', finalText, `ACP prompt ended with ${stopReason} while interrupt was pending`)
        this.startNextForward(state)
        return
      }
      state.activeTurn = null
      const endSeq = this.emitTurnEnd(state, mapStopReason(stopReason), finalText)
      this.appendTranscript(state, turn.baseSeq, endSeq, finalText)
      this.startNextForward(state)
      return
    }
    const steer = turn.steer
    state.activeTurn = null
    if (state.interruptSteer === steer) state.interruptSteer = null
    let inputSeq = state.seq
    if (steer !== undefined) {
      this.emitSequenced(state, (seq, at) => {
        inputSeq = seq
        return {
          seq,
          type: 'input_committed',
          executorId: state.executorId,
          origin: 'ria_steer',
          messageId: steer.messageId,
          text: steer.message,
          ...(steer.contextAssist ? { contextAssist: true } : {}),
          at,
        }
      })
    }
    const endSeq = this.emitTurnEnd(state, mapStopReason(stopReason), finalText)
    this.appendTranscript(state, inputSeq, endSeq, finalText)
    this.startNextForward(state)
  }

  private handlePromptError(state: AcpSessionState, turn: AcpActiveTurn, error: unknown): void {
    if (turn.abandoned || state.activeTurn !== turn) return
    const message = errorMessage(error)
    const finalText = turn.chunks.join('')
    if (turn.kind !== 'ria_steer') {
      const steer = state.interruptSteer
      this.appendTranscript(state, turn.baseSeq, state.seq, finalText)
      state.activeTurn = null
      if (steer !== null && !steer.started) {
        state.interruptSteer = null
        this.emitSequenced(state, (seq, at) => ({
          seq,
          type: 'input_discarded',
          executorId: state.executorId,
          messageId: steer.messageId,
          reason: 'interrupt_original_failed',
          at,
        }))
      }
      this.emitTurnEnd(state, 'error', finalText, message)
      this.startNextForward(state)
      return
    }
    const steer = turn.steer
    if (state.interruptSteer === steer) state.interruptSteer = null
    state.activeTurn = null
    if (steer !== undefined) {
      this.emitSequenced(state, (seq, at) => ({
        seq,
        type: 'input_discarded',
        executorId: state.executorId,
        messageId: steer.messageId,
        reason: 'interrupt_continuation_failed',
        at,
      }))
    }
    const endSeq = this.emitTurnEnd(state, 'error', finalText, message)
    this.appendTranscript(state, turn.baseSeq, endSeq, finalText)
    this.startNextForward(state)
  }

  private handleSessionUpdate(params: unknown): void {
    const record = asRecord(params)
    const sessionId = asString(record?.sessionId)
    if (sessionId === undefined) return
    const state = this.sessions.get(sessionId)
    if (!state) return
    const update = asRecord(record?.update)
    if (!update) return
    const kind = asString(update.sessionUpdate)
    if (kind === 'agent_message_chunk') {
      const content = asRecord(update.content)
      const text = asString(content?.text)
      if (content?.type === 'text' && text !== undefined && state.activeTurn !== null) {
        state.activeTurn.chunks.push(text)
        state.updatedAt = this.now()
      }
      return
    }
    if (kind === 'current_mode_update') {
      const modeId = asString(update.currentModeId)
      if (modeId === undefined) return
      const beforePermission = state.permissionPreset
      const beforeSandbox = state.sandboxMode
      state.permissionPreset = modeId
      if (state.modes) state.modes = { ...state.modes, currentModeId: modeId }
      const modeOption = this.findModeOption(state)
      if (modeOption) modeOption.currentValue = modeId
      this.refreshDerivedState(state)
      const patch: MetaPatch = {}
      if (state.permissionPreset !== beforePermission) patch.permissionPreset = state.permissionPreset
      if (state.sandboxMode !== beforeSandbox) {
        if (state.sandboxMode !== undefined) patch.sandboxMode = state.sandboxMode
      }
      this.emitMeta(state, patch)
      return
    }
    if (kind === 'config_option_update') {
      if (!('configOptions' in update) && !('models' in update)) return
      const beforePermission = state.permissionPreset
      const beforeSandbox = state.sandboxMode
      const beforeModel = state.model === undefined ? undefined : { ...state.model }
      this.applySessionConfiguration(state, {
        ...('configOptions' in update ? { configOptions: update.configOptions } : {}),
        ...('models' in update ? { models: update.models } : {}),
      })
      this.syncModesFromConfig(state)
      const patch: MetaPatch = {}
      if (state.permissionPreset !== beforePermission) patch.permissionPreset = state.permissionPreset
      if (state.sandboxMode !== beforeSandbox && state.sandboxMode !== undefined) patch.sandboxMode = state.sandboxMode
      if (!modelsEqual(beforeModel, state.model) && state.model !== undefined) patch.model = { ...state.model }
      this.emitMeta(state, patch)
      return
    }
    if (kind === 'session_info_update') {
      if (!('title' in update)) return
      const before = state.title
      const title = asString(update.title)
      state.title = title !== undefined && title.length > 0 ? title : state.rawSessionId
      if (state.title !== before) this.emitMeta(state, { title: state.title })
    }
  }

  private findModeOption(state: AcpSessionState): AcpConfigOption | undefined {
    return state.configOptions.find(option => option.category === 'mode') ??
      state.configOptions.find(option => option.id === 'mode')
  }

  private findModelOption(state: AcpSessionState): AcpConfigOption | undefined {
    return state.configOptions.find(option => option.category === 'model') ??
      state.configOptions.find(option => option.id === 'model')
  }

  /** Model choices from configOptions, falling back to the ACP legacy models catalog. */
  private modelChoices(state: AcpSessionState): Array<{ value: string; name?: string }> {
    const option = this.findModelOption(state)
    const fromOption = option?.values
      .filter((item): item is AcpConfigValue & { value: string } => typeof item.value === 'string')
      .map(item => ({ value: item.value, ...(item.name === undefined ? {} : { name: item.name }) })) ?? []
    if (fromOption.length > 0) return fromOption
    return (state.models?.availableModels ?? []).map(model => ({
      value: model.id,
      ...(model.name === undefined ? {} : { name: model.name }),
    }))
  }

  private currentModeId(state: AcpSessionState): string | null {
    const option = this.findModeOption(state)
    if (option && typeof option.currentValue === 'string') return option.currentValue
    const fromModes = state.modes?.currentModeId ?? null
    // current_mode_update may arrive for an agent that did not advertise a
    // modes/configOption catalog; keep the last authoritative mode id.
    return fromModes ?? state.permissionPreset
  }

  private modeCandidates(state: AcpSessionState): AcpModeCandidate[] {
    const candidates: AcpModeCandidate[] = []
    const seen = new Set<string>()
    const add = (candidate: AcpModeCandidate): void => {
      if (seen.has(candidate.id)) return
      seen.add(candidate.id)
      candidates.push(candidate)
    }
    if (state.modes) {
      for (const mode of state.modes.availableModes) {
        add({ id: mode.id, ...(mode.name === undefined ? {} : { name: mode.name }), source: 'modes' })
      }
    }
    const option = this.findModeOption(state)
    if (option) {
      for (const item of option.values) {
        if (typeof item.value !== 'string') continue
        add({
          id: item.value,
          ...(item.name === undefined ? {} : { name: item.name }),
          source: 'config',
          optionId: option.id,
        })
      }
    }
    return candidates
  }

  private refreshDerivedState(state: AcpSessionState): void {
    const mode = this.currentModeId(state)
    state.permissionPreset = mode
    if (mode !== null && isPlanLike(mode)) {
      state.sandboxMode = 'read-only'
    } else if (state.sandboxMode === 'read-only') {
      state.sandboxMode = 'workspace-write'
    }
    const modelOption = this.findModelOption(state)
    const currentModel = modelOption && typeof modelOption.currentValue === 'string'
      ? modelOption.currentValue
      : state.models?.currentModelId ?? undefined
    if (currentModel !== undefined && currentModel.length > 0) {
      state.model = parseModelRef(currentModel)
    }
  }

  private applySessionConfiguration(state: AcpSessionState, raw: Record<string, unknown>): void {
    if ('configOptions' in raw) {
      if (raw.configOptions === null) {
        state.configOptions = []
      } else {
        const options = normalizeConfigOptions(raw.configOptions)
        if (options !== undefined) state.configOptions = options
      }
    }
    if ('modes' in raw) {
      if (raw.modes === null) {
        state.modes = undefined
      } else {
        const modes = normalizeModes(raw.modes)
        if (modes !== undefined) state.modes = modes
      }
    }
    if ('models' in raw) {
      if (raw.models === null) {
        state.models = undefined
      } else {
        const models = normalizeModels(raw.models)
        if (models !== undefined) state.models = models
      }
    }
    this.refreshDerivedState(state)
  }

  private syncModesFromConfig(state: AcpSessionState): void {
    const mode = this.currentModeId(state)
    if (mode === null) return
    if (state.modes) state.modes = { ...state.modes, currentModeId: mode }
  }

  private async setConfigOption(state: AcpSessionState, conn: AcpStdioConnection, option: AcpConfigOption, value: string | boolean): Promise<void> {
    const params: Record<string, unknown> = {
      sessionId: state.rawSessionId,
      configId: option.id,
      ...(option.type === 'boolean' ? { type: 'boolean' } : {}),
      value,
    }
    const response = asRecord(await conn.request('session/set_config_option', params))
    const hadConfiguration = response !== undefined && ('configOptions' in response || 'modes' in response || 'models' in response)
    if (hadConfiguration) this.applySessionConfiguration(state, response)
    const updated = state.configOptions.find(item => item.id === option.id)
    if (updated) {
      updated.currentValue = value
      this.refreshDerivedState(state)
    }
  }

  private chooseModeCandidate(state: AcpSessionState, wantReadOnly: boolean): AcpModeCandidate | undefined {
    const candidates = this.modeCandidates(state)
    if (wantReadOnly) {
      return candidates.find(candidate =>
        isPlanLike(candidate.id) || (candidate.name !== undefined && isPlanLike(candidate.name)))
    }
    const build = candidates.find(candidate => {
      const label = `${candidate.id} ${candidate.name ?? ''}`.toLowerCase()
      return label.includes('build') || label.includes('write') || label.includes('edit') || label.includes('code') || label.includes('agent')
    })
    if (build) return build
    return candidates.find(candidate =>
      !isPlanLike(candidate.id) && (candidate.name === undefined || !isPlanLike(candidate.name)))
  }

  private async setModeCandidate(state: AcpSessionState, conn: AcpStdioConnection, candidate: AcpModeCandidate): Promise<void> {
    if (candidate.source === 'modes') {
      const response = asRecord(await conn.request('session/set_mode', {
        sessionId: state.rawSessionId,
        modeId: candidate.id,
      }))
      if (response !== undefined && ('configOptions' in response || 'modes' in response || 'models' in response)) {
        this.applySessionConfiguration(state, response)
      }
      if (state.modes) state.modes = { ...state.modes, currentModeId: candidate.id }
      const option = this.findModeOption(state)
      if (option) option.currentValue = candidate.id
    } else {
      const option = state.configOptions.find(item => item.id === candidate.optionId)
      if (!option) throw new AcpDriverError(`ACP mode config option ${String(candidate.optionId)} is unavailable`)
      await this.setConfigOption(state, conn, option, candidate.id)
      if (state.modes) state.modes = { ...state.modes, currentModeId: candidate.id }
    }
    if (state.modes) state.modes = { ...state.modes, currentModeId: candidate.id }
    state.permissionPreset = candidate.id
    if (isPlanLike(candidate.id) || (candidate.name !== undefined && isPlanLike(candidate.name))) {
      state.sandboxMode = 'read-only'
    } else if (state.sandboxMode === 'read-only') {
      state.sandboxMode = 'workspace-write'
    }
  }

  private async setReadOnlyMode(state: AcpSessionState, conn: AcpStdioConnection, wantReadOnly: boolean): Promise<boolean> {
    const current = this.currentModeId(state)
    if (wantReadOnly) {
      if (current !== null && isPlanLike(current)) {
        state.sandboxMode = 'read-only'
        return true
      }
      const candidate = this.chooseModeCandidate(state, true)
      if (!candidate) return false
      await this.setModeCandidate(state, conn, candidate)
      state.sandboxMode = 'read-only'
      return true
    }
    const candidates = this.modeCandidates(state)
    if (current !== null && !isPlanLike(current)) {
      if (state.sandboxMode === 'read-only') state.sandboxMode = 'workspace-write'
      return true
    }
    if (candidates.length === 0) {
      if (current !== null && isPlanLike(current)) return false
      if (state.sandboxMode === 'read-only') state.sandboxMode = 'workspace-write'
      return true
    }
    const candidate = this.chooseModeCandidate(state, false)
    if (!candidate) return false
    await this.setModeCandidate(state, conn, candidate)
    if (state.sandboxMode === 'read-only') state.sandboxMode = 'workspace-write'
    return true
  }

  private async setModelSelection(state: AcpSessionState, conn: AcpStdioConnection, model: ModelRef): Promise<boolean> {
    const rawModel = typeof model.model === 'string' ? model.model.trim() : ''
    if (rawModel.length === 0 || rawModel.includes('MODEL_PLACEHOLDER_')) return false
    const provider = typeof model.provider === 'string' ? model.provider.trim() : ''
    const providerSpecified = provider.length > 0
    const wanted = providerSpecified ? `${provider}/${rawModel}` : rawModel
    if (wanted.includes('MODEL_PLACEHOLDER_')) return false
    const option = this.findModelOption(state)
    const optionChoices = option?.values
      .filter((item): item is AcpConfigValue & { value: string } => typeof item.value === 'string')
      .map(item => ({ value: item.value, ...(item.name === undefined ? {} : { name: item.name }) })) ?? []
    const values = optionChoices.length > 0 ? optionChoices : this.modelChoices(state)
    const useConfigOption = option !== undefined && optionChoices.length > 0
    const selected = values.find(item =>
      modelMatchesValue(item.value, model)
      || (!providerSpecified && (
        item.value.toLowerCase() === rawModel.toLowerCase()
        || (item.name !== undefined && item.name.toLowerCase() === rawModel.toLowerCase())
      )))
    if (!selected) return false
    if (useConfigOption && option !== undefined) {
      await this.setConfigOption(state, conn, option, selected.value)
    } else {
      if (state.models?.currentModelId === selected.value) {
        const current = parseModelRef(selected.value)
        if (model.reasoningEffort !== undefined) current.reasoningEffort = model.reasoningEffort
        state.model = current
        return true
      }
      const response = asRecord(await conn.request('session/set_model', {
        sessionId: state.rawSessionId,
        modelId: selected.value,
      }))
      if (response !== undefined && ('configOptions' in response || 'modes' in response || 'models' in response)) {
        this.applySessionConfiguration(state, response)
      }
      if (state.models) state.models = { ...state.models, currentModelId: selected.value }
    }
    const next = parseModelRef(selected.value)
    if (model.reasoningEffort !== undefined) next.reasoningEffort = model.reasoningEffort
    state.model = next
    return true
  }

  private async closeRemoteSession(conn: AcpStdioConnection, rawSessionId: string): Promise<void> {
    try {
      if (this.hasSessionCapability('close')) {
        await conn.request('session/close', { sessionId: rawSessionId })
        return
      }
      if (this.hasSessionCapability('delete')) {
        await conn.request('session/delete', { sessionId: rawSessionId })
      }
    } catch {
      // Best-effort cleanup; a failure must not mask the caller's error.
    }
  }

  private async discoverSession(conn: AcpStdioConnection, rawSessionId: string): Promise<AcpSessionState | undefined> {
    const existing = this.sessions.get(rawSessionId)
    if (existing) return existing
    try {
      await this.refreshRemoteSessions(conn)
    } catch {
      return this.sessions.get(rawSessionId)
    }
    return this.sessions.get(rawSessionId)
  }

  private async refreshRemoteSessions(conn: AcpStdioConnection): Promise<void> {
    if (!this.hasSessionCapability('list')) return
    let cursor: string | undefined
    const seen = new Set<string>()
    let pages = 0
    while (pages < MAX_SESSION_LIST_PAGES) {
      pages += 1
      const params: Record<string, unknown> = cursor === undefined ? {} : { cursor }
      const response = asRecord(await conn.request('session/list', params))
      const sessionsRaw = response?.sessions
      if (Array.isArray(sessionsRaw)) {
        for (const entry of sessionsRaw) this.mergeRemoteSession(entry)
      }
      const nextCursor = asString(response?.nextCursor)
      if (nextCursor === undefined || nextCursor.length === 0 || seen.has(nextCursor)) break
      seen.add(nextCursor)
      cursor = nextCursor
    }
  }

  private mergeRemoteSession(entry: unknown): void {
    const record = asRecord(entry)
    const rawSessionId = asString(record?.sessionId)
    if (rawSessionId === undefined || rawSessionId.length === 0) return
    const cwd = asString(record?.cwd)
    const title = asString(record?.title)
    const existing = this.sessions.get(rawSessionId)
    if (existing) {
      if (existing.title === existing.rawSessionId && title !== undefined && title.length > 0) existing.title = title
      if (!existing.attached && cwd !== undefined && cwd.length > 0 && existing.cwd.length === 0) existing.cwd = cwd
      return
    }
    if (cwd === undefined || cwd.length === 0) return
    const state = this.createState(
      rawSessionId,
      cwd,
      title !== undefined && title.length > 0 ? title : rawSessionId,
      'discovered',
    )
    this.sessions.set(rawSessionId, state)
  }

  private async attachSession(conn: AcpStdioConnection, state: AcpSessionState): Promise<void> {
    if (state.attached && state.connection === conn) return
    const hasResume = this.hasSessionCapability('resume')
    const hasLoad = this.hasLoadSession()
    if (!hasResume && !hasLoad) throw new AcpDriverError('ACP agent cannot resume or load a detached session')
    const params = { sessionId: state.rawSessionId, cwd: state.cwd, mcpServers: [] }
    let lastError: unknown
    if (hasResume) {
      try {
        const response = asRecord(await conn.request('session/resume', params))
        if (response !== undefined) this.applySessionConfiguration(state, response)
        state.attached = true
        state.connection = conn
        this.refreshDerivedState(state)
        return
      } catch (error) {
        lastError = error
      }
    }
    if (hasLoad) {
      try {
        const response = asRecord(await conn.request('session/load', params))
        if (response !== undefined) this.applySessionConfiguration(state, response)
        state.attached = true
        state.connection = conn
        this.refreshDerivedState(state)
        return
      } catch (error) {
        lastError = error
      }
    }
    throw lastError instanceof Error ? lastError : new AcpDriverError('ACP session resume failed')
  }

  private async ensureAttachedSession(executorId: string): Promise<{ state: AcpSessionState; conn: AcpStdioConnection }> {
    const rawSessionId = this.parseExecutorId(executorId)
    if (rawSessionId === null) throw new AcpDriverError(`invalid ACP executor id: ${executorId}`)
    let state = this.sessions.get(rawSessionId)
    if (state?.archived) throw new AcpDriverError(`ACP session ${executorId} is archived`)
    const conn = await this.ensureConnection()
    if (!state) state = await this.discoverSession(conn, rawSessionId)
    if (!state) throw new AcpDriverError(`unknown ACP session: ${executorId}`)
    if (state.archived) throw new AcpDriverError(`ACP session ${executorId} is archived`)
    if (state.attached && state.connection !== conn) state.attached = false
    if (!state.attached) {
      state.seq = Math.max(state.seq, this.seedSequence(executorId))
      await this.attachSession(conn, state)
    }
    if (this.connection !== conn || conn.isClosed || !state.attached) {
      throw new AcpDriverError(`ACP session ${executorId} is unreachable`)
    }
    return { state, conn }
  }

  async listSessionsReport(): Promise<SessionListReport> {
    let error: string | undefined
    try {
      const conn = await this.ensureConnection()
      await this.refreshRemoteSessions(conn)
    } catch (caught) {
      // A configured but currently unreachable agent must not break the registry list.
      error = errorMessage(caught)
    }
    const sessions = [...this.sessions.values()].map(state => this.snapshot(state))
    return error === undefined ? { sessions } : { sessions, error }
  }

  async listSessions(): Promise<SessionSnapshot[]> {
    return (await this.listSessionsReport()).sessions
  }

  async listModels(): Promise<Array<{ provider: string; model: string; label?: string; reasoningEfforts?: string[] }>> {
    const models: Array<{ provider: string; model: string; label?: string }> = []
    const seen = new Set<string>()
    for (const state of this.sessions.values()) {
      for (const item of this.modelChoices(state)) {
        const parsed = parseModelRef(item.value)
        if (parsed.model === undefined) continue
        const provider = parsed.provider ?? ''
        const key = `${provider}/${parsed.model}`
        if (seen.has(key)) continue
        seen.add(key)
        models.push({
          provider,
          model: parsed.model,
          ...(item.name === undefined ? {} : { label: item.name }),
        })
      }
    }
    return models
  }

  async probe(executorId: string, _opts?: ProbeOptions): Promise<ProbeResult> {
    const rawSessionId = this.parseExecutorId(executorId)
    if (rawSessionId === null) return { status: 'unreachable' }
    const known = this.sessions.get(rawSessionId)
    if (known?.archived) return { status: 'archived', lastSeq: known.seq }
    let state: AcpSessionState
    try {
      const attached = await this.ensureAttachedSession(executorId)
      state = attached.state
    } catch {
      const after = this.sessions.get(rawSessionId)
      if (after?.archived) return { status: 'archived', lastSeq: after.seq }
      const diagnostic = this.stderrDiagnostic()
      return {
        status: 'unreachable',
        ...(diagnostic === undefined ? {} : { diagnostic }),
      }
    }
    if (state.archived) return { status: 'archived', lastSeq: state.seq }
    if (!state.attached) return { status: 'unreachable' }
    return {
      status: state.activeTurn !== null || state.interruptSteer !== null ? 'busy' : 'idle',
      lastSeq: state.seq,
    }
  }

  async create(spec: {
    cwd: string
    title?: string
    workspaceTitle?: string
    preset?: string
    inspector?: boolean
    model?: ModelRef
    sandboxMode?: SandboxMode
    allowInheritedTools?: readonly string[]
  }): Promise<SessionSnapshot> {
    void spec.preset
    void spec.workspaceTitle
    void spec.allowInheritedTools
    const conn = await this.ensureConnection()
    const response = asRecord(await conn.request('session/new', {
      cwd: spec.cwd,
      mcpServers: [],
    }))
    const rawSessionId = asString(response?.sessionId)
    if (rawSessionId === undefined || rawSessionId.length === 0) {
      throw new AcpDriverError('ACP session/new returned no sessionId')
    }
    const title = spec.title !== undefined && spec.title.length > 0 ? spec.title : rawSessionId
    const state = this.createState(rawSessionId, spec.cwd, title, 'ria')
    this.sessions.set(rawSessionId, state)
    if (response !== undefined) this.applySessionConfiguration(state, response)
    try {
      if (spec.model !== undefined) await this.setModelSelection(state, conn, spec.model)
      const wantReadOnly = spec.inspector === true || spec.sandboxMode === 'read-only'
      if (wantReadOnly) {
        const ok = await this.setReadOnlyMode(state, conn, true)
        if (!ok) throw new AcpDriverError('ACP agent does not advertise a read-only/plan mode')
        state.sandboxMode = 'read-only'
      } else if (spec.sandboxMode !== undefined) {
        const current = this.currentModeId(state)
        if (current !== null && isPlanLike(current)) {
          const ok = await this.setReadOnlyMode(state, conn, false)
          if (!ok) throw new AcpDriverError('ACP agent cannot leave its read-only/plan mode')
        }
        state.sandboxMode = spec.sandboxMode
      } else {
        const current = this.currentModeId(state)
        if (current !== null && isPlanLike(current)) state.sandboxMode = 'read-only'
      }
      if (this.connection !== conn || conn.isClosed) {
        throw new AcpDriverError('ACP connection closed while creating session')
      }
      state.attached = true
      state.connection = conn
      state.updatedAt = this.now()
      return this.snapshot(state)
    } catch (error) {
      this.sessions.delete(rawSessionId)
      await this.closeRemoteSession(conn, rawSessionId)
      throw error
    }
  }

  async dispatch(executorId: string, payload: DispatchPayload): Promise<{ messageId: string; baseSeq: number }> {
    const { state, conn } = await this.ensureAttachedSession(executorId)
    if (state.archived) throw new AcpDriverError(`ACP session ${executorId} is archived`)
    if (state.activeTurn !== null) throw new AcpDriverError(`ACP session ${executorId} is busy`)
    const blocks = await this.buildPromptBlocks(payload.text, payload.attachments)
    if (state.activeTurn !== null) throw new AcpDriverError(`ACP session ${executorId} is busy`)
    if (this.connection !== conn || conn.isClosed) {
      throw new AcpDriverError(`ACP session ${executorId} is unreachable`)
    }
    const baseSeq = state.seq
    const turn: AcpActiveTurn = {
      kind: 'ria_dispatch',
      messageId: payload.messageId,
      text: payload.text,
      chunks: [],
      baseSeq,
      abandoned: false,
    }
    state.activeTurn = turn
    state.updatedAt = this.now()
    this.startPrompt(state, conn, turn, blocks)
    return { messageId: payload.messageId, baseSeq }
  }

  private async buildPromptBlocks(text: string, attachments?: Array<{ path: string; mime: string; name?: string }>): Promise<unknown[]> {
    const blocks: unknown[] = [{ type: 'text', text }]
    if (attachments === undefined || attachments.length === 0) return blocks
    for (const attachment of attachments) {
      if (!attachment.mime.toLowerCase().startsWith('image/')) {
        throw new AcpDriverError(`ACP driver does not support attachment mime ${attachment.mime}`)
      }
      if (!this.capabilityState.supportsImages) {
        throw new AcpDriverError('ACP agent does not support image prompts')
      }
      const data = await readFile(attachment.path)
      blocks.push({ type: 'image', data: data.toString('base64'), mimeType: attachment.mime })
    }
    return blocks
  }

  async steer(executorId: string, message: string, meta: SteerOptions): Promise<{ delivered: boolean; reason?: string }> {
    const state = this.requireState(executorId)
    if (state.archived) return { delivered: false, reason: 'archived' }
    if (meta.ifBusyOnly) return { delivered: false, reason: 'mid_turn_steer_unsupported' }
    if (meta.interruptAndContinue !== true) return { delivered: false, reason: 'interrupt_required' }
    if (state.interruptSteer !== null) return { delivered: false, reason: 'interrupt_in_progress' }
    if (state.activeTurn === null || !state.attached) return { delivered: false, reason: 'not_running' }
    const conn = this.connection
    if (!conn || conn.isClosed || state.connection !== conn) return { delivered: false, reason: 'unreachable' }
    const steer: AcpInterruptSteer = {
      messageId: meta.messageId,
      message,
      contextAssist: meta.contextAssist === true,
      started: false,
    }
    state.interruptSteer = steer
    try {
      conn.notify('session/cancel', { sessionId: state.rawSessionId })
    } catch {
      state.interruptSteer = null
      return { delivered: false, reason: 'cancel_failed' }
    }
    return { delivered: true }
  }

  async forward(executorId: string, rawContent: string, opts?: { requestId: string; attachments?: Array<{ path: string; mime: string; name?: string }> }): Promise<{ messageId: string }> {
    const { state, conn } = await this.ensureAttachedSession(executorId)
    if (state.archived) throw new AcpDriverError(`ACP session ${executorId} is archived`)
    if (!state.attached || this.connection !== conn || conn.isClosed) {
      throw new AcpDriverError(`ACP session ${executorId} is unreachable`)
    }
    const blocks = await this.buildPromptBlocks(rawContent, opts?.attachments)
    if (state.archived) throw new AcpDriverError(`ACP session ${executorId} is archived`)
    if (!state.attached || this.connection !== conn || conn.isClosed) {
      throw new AcpDriverError(`ACP session ${executorId} is unreachable`)
    }
    const messageId = opts?.requestId ?? `F-${++this.forwardCounter}`
    const pending: AcpPendingForward = { messageId, text: rawContent, blocks }
    if (state.activeTurn === null && state.pendingForwards.length === 0) {
      this.startForwardTurn(state, conn, pending)
    } else {
      // ACP v1 has no mid-turn steer. Keep the plain message untouched and
      // deliver it, in order, as the next session/prompt once the current turn
      // settles. This also avoids changing the session model or configuration.
      state.pendingForwards.push(pending)
      if (state.activeTurn === null) this.startNextForward(state)
    }
    return { messageId }
  }

  private startForwardTurn(state: AcpSessionState, conn: AcpStdioConnection, pending: AcpPendingForward): void {
    const inputSeq = state.seq + 1
    const turn: AcpActiveTurn = {
      kind: 'ria_forward',
      messageId: pending.messageId,
      text: pending.text,
      chunks: [],
      baseSeq: inputSeq,
      abandoned: false,
    }
    state.activeTurn = turn
    state.updatedAt = this.now()
    this.emitSequenced(state, (seq, at) => ({
      seq,
      type: 'input_committed',
      executorId: state.executorId,
      origin: 'ria_forward',
      messageId: pending.messageId,
      text: pending.text,
      at,
    }))
    this.startPrompt(state, conn, turn, pending.blocks)
  }

  private startNextForward(state: AcpSessionState): void {
    if (state.activeTurn !== null || state.archived || state.pendingForwards.length === 0) return
    if (!state.attached) return
    const conn = this.connection
    if (!conn || conn.isClosed || state.connection !== conn) return
    const pending = state.pendingForwards.shift()
    if (pending) this.startForwardTurn(state, conn, pending)
  }

  private removePendingForwards(state: AcpSessionState, messageIds?: readonly string[]): string[] {
    if (messageIds === undefined || messageIds.length === 0) return []
    const remove = new Set(messageIds)
    const removed: string[] = []
    state.pendingForwards = state.pendingForwards.filter(item => {
      if (!remove.has(item.messageId)) return true
      removed.push(item.messageId)
      return false
    })
    return removed
  }

  async cancel(executorId: string, opts?: CancelOptions): Promise<{ signalSent: boolean; removedMessageIds: string[] }> {
    const state = this.requireState(executorId)
    const removedMessageIds = this.removePendingForwards(state, opts?.removeMessageIds)
    if (opts?.abortTurn === false) return { signalSent: false, removedMessageIds }
    state.interruptSteer = null
    for (const pending of this.pendingPermissions.values()) {
      if (pending.rawSessionId !== state.rawSessionId) continue
      const abortReason: InteractionAbortReason = { kind: 'turn_aborted' }
      pending.controller.abort(abortReason)
    }
    const conn = this.connection
    if (!conn || conn.isClosed || state.activeTurn === null || !state.attached || state.connection !== conn) {
      return { signalSent: false, removedMessageIds }
    }
    try {
      conn.notify('session/cancel', { sessionId: state.rawSessionId })
      return { signalSent: true, removedMessageIds }
    } catch {
      return { signalSent: false, removedMessageIds }
    }
  }

  async archive(executorId: string, opts?: ArchiveOptions): Promise<void> {
    const state = this.requireState(executorId)
    state.pendingForwards = []
    const conn = this.connection
    const permanent = opts?.permanent === true
    for (const pending of this.pendingPermissions.values()) {
      if (pending.rawSessionId !== state.rawSessionId) continue
      const abortReason: InteractionAbortReason = { kind: 'turn_aborted' }
      pending.controller.abort(abortReason)
    }
    // A session discovered through session/list belongs to the user/another
    // ACP client. Archiving it (or unfollowing it) may only change Ria's local
    // view: never send session/close or session/delete against the user's
    // session. Only a session this driver created (session/new, origin='ria')
    // may be remotely closed/deleted, and only while the process still has
    // proof of that origin. After a driver restart a rediscovered session is
    // conservatively treated as user-owned.
    if (state.origin === 'ria' && conn && !conn.isClosed) {
      try {
        if (permanent && this.hasSessionCapability('delete')) {
          await conn.request('session/delete', { sessionId: state.rawSessionId })
          state.attached = false
          state.connection = null
        } else if (this.hasSessionCapability('close')) {
          await conn.request('session/close', { sessionId: state.rawSessionId })
          state.attached = false
          state.connection = null
        }
      } catch {
        // Archiving is still projected locally if the remote session is already gone.
      }
    }
    state.archived = true
    this.emitMeta(state, { archived: true })
  }

  async updateSession(executorId: string, patch: { title?: string; model?: ModelRef; sandboxMode?: SandboxMode; permission?: string }): Promise<void> {
    const { state, conn } = await this.ensureAttachedSession(executorId)
    const out: MetaPatch = {}
    if (patch.title !== undefined) {
      state.title = patch.title
      out.title = patch.title
    }
    if (patch.model !== undefined) {
      const applied = await this.setModelSelection(state, conn, patch.model)
      if (applied && state.model !== undefined) out.model = { ...state.model }
    }
    if (patch.sandboxMode !== undefined) {
      const wantReadOnly = patch.sandboxMode === 'read-only'
      const ok = await this.setReadOnlyMode(state, conn, wantReadOnly)
      if (!ok) throw new AcpDriverError(`ACP agent cannot switch to ${wantReadOnly ? 'read-only' : 'non-read-only'} mode`)
      state.sandboxMode = patch.sandboxMode
      out.sandboxMode = patch.sandboxMode
    }
    if (patch.permission !== undefined) {
      const candidates = this.modeCandidates(state)
      if (candidates.length === 0) throw new AcpDriverError('ACP agent does not advertise session modes')
      const exact = candidates.find(candidate => candidate.id === patch.permission || candidate.name === patch.permission)
      if (exact) {
        await this.setModeCandidate(state, conn, exact)
      } else {
        const wantReadOnly = isPlanLike(patch.permission)
        const ok = await this.setReadOnlyMode(state, conn, wantReadOnly)
        if (!ok) throw new AcpDriverError(`ACP agent cannot apply permission mode ${patch.permission}`)
      }
      if (state.permissionPreset === null) throw new AcpDriverError(`ACP agent cannot apply permission mode ${patch.permission}`)
      out.permissionPreset = state.permissionPreset
      if (state.sandboxMode !== undefined) out.sandboxMode = state.sandboxMode
    }
    if (Object.keys(out).length > 0) this.emitMeta(state, out)
  }

  async readTranscript(executorId: string, opts?: { fromSeq?: number; toSeq?: number; maxChars?: number }): Promise<{ text: string; at?: number } | null> {
    const raw = this.parseExecutorId(executorId)
    const state = raw === null ? undefined : this.sessions.get(raw)
    if (!state) return null
    const fromSeq = opts?.fromSeq ?? 0
    const toSeq = opts?.toSeq ?? Number.POSITIVE_INFINITY
    // Transcript segments are turn-granular: a turn starts at its dispatch
    // baseSeq (or steer input seq) and ends at its turn_end seq. Selecting by
    // segment start keeps a prior turn (endSeq == next baseSeq) out of the next
    // attempt's claimedSeq..endSeq window while retaining interrupted+continued
    // segments that share the original attempt.
    const selected = state.transcript.filter(segment => segment.startSeq >= fromSeq && segment.startSeq <= toSeq)
    let text = selected.map(segment => segment.text).join('\n')
    const maxChars = opts?.maxChars
    if (maxChars !== undefined) {
      if (maxChars <= 0) text = ''
      else if (text.length > maxChars) text = text.slice(text.length - maxChars)
    }
    return { text, at: state.updatedAt }
  }

  async replaySince(executorId: string, afterSeq: number): Promise<ExecutorEvent[]> {
    const raw = this.parseExecutorId(executorId)
    const state = raw === null ? undefined : this.sessions.get(raw)
    if (!state) return []
    return state.events.filter((event): event is ExecutorEvent & { seq: number } =>
      'seq' in event && typeof event.seq === 'number' && event.seq > afterSeq)
  }

  subscribe(listener: (event: ExecutorEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  setInteractionBridge(bridge: {
    isManaged: (executorId: string) => boolean
    onInteraction: (req: ExecutorInteractionRequest) => Promise<InteractionDecision>
  }): () => void {
    this.bridge = bridge
    return () => { if (this.bridge === bridge) this.bridge = null }
  }

  dispose(): void {
    if (this.disposing) return
    this.disposing = true
    this.bridge = null
    for (const pending of this.pendingPermissions.values()) {
      const abortReason: InteractionAbortReason = { kind: 'turn_aborted' }
      pending.controller.abort(abortReason)
    }
    this.pendingPermissions.clear()
    for (const state of this.sessions.values()) {
      if (state.activeTurn) {
        state.activeTurn.abandoned = true
        state.activeTurn = null
      }
      state.interruptSteer = null
      state.attached = false
      state.connection = null
    }
    this.listeners.clear()
    const conn = this.connection
    this.connection = null
    this.connectPromise = null
    if (conn) conn.close()
    this.sessions.clear()
  }
}

function mapStopReason(stopReason: string): 'completed' | 'aborted' | 'error' | 'limit' | 'blocked' | 'interrupted' | 'refusal' {
  switch (stopReason) {
    case 'end_turn':
      return 'completed'
    case 'cancelled':
      return 'aborted'
    case 'max_tokens':
    case 'max_turn_requests':
      return 'limit'
    case 'refusal':
      return 'refusal'
    default:
      return 'error'
  }
}
