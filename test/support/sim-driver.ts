import type {
  ArchiveOptions,
  BackgroundWorkRef,
  CancelOptions,
  DispatchPayload,
  ExecutorCapabilities,
  ExecutorDriver,
  ExecutorDriverKind,
  ExecutorEvent,
  ExecutorInteractionRequest,
  InteractionDecision,
  InteractionQuestion,
  InteractionResolution,
  InteractionTimeout,
  ModelRef,
  NativeInteractionOutcome,
  ProbeResult,
  SessionSnapshot,
  SteerOptions,
  TurnStopReason,
} from '../../lib/executor/types.ts'

export interface SimSession {
  executorId: string
  driverId: string
  title: string
  cwd: string
  archived: boolean
  model?: ModelRef
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'
  permissionPreset?: string | null
  seq: number
  events: ExecutorEvent[]
  inbox: SimInboxMessage[]
  openTurn: boolean
  activeBackground: BackgroundWorkRef[]
  transcript: string
  continuedQuestions: Array<{ callId: string; questions: InteractionQuestion[] }>
  unreachable: boolean
  interruptInProgress: boolean
  interruptMessage?: { messageId: string; text: string }
  answers?: Record<string, unknown>
  discardedOnTurnEnd: string[]
}

export interface SimInboxMessage {
  messageId: string
  origin: 'ria_dispatch' | 'ria_steer' | 'ria_forward' | 'human' | 'continued_reply' | 'internal'
  text: string
  attachments?: Array<{ path: string; mime: string; name?: string }>
  callId?: string
  ifBusyOnly?: boolean
  contextAssist?: boolean
}

export type SimBarrierHook = 'beforeDispatch' | 'beforeSteer' | 'beforeCancel' | 'beforeArchive'

interface BarrierState {
  entered: Promise<void>
  markEntered: () => void
  gate: Promise<void>
  release: () => void
}

export interface SimDriverOptions {
  driverId: string
  kind?: ExecutorDriverKind
  capabilities?: Partial<ExecutorCapabilities>
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'
  autoClaim?: boolean
}

export interface SimTurnEndOptions {
  stopReason?: TurnStopReason
  finalText?: string
  deliverables?: string[]
  error?: string
  activeBackground?: BackgroundWorkRef[]
  at?: number
  seq?: number
}

export interface SimInteractionOptions {
  kind?: 'approval' | 'question'
  requestId?: string
  request?: Partial<ExecutorInteractionRequest>
  timeout?: InteractionTimeout
  signal?: AbortSignal
  fallbackToNativeUi?: (opts: { signal: AbortSignal }) => Promise<NativeInteractionOutcome>
}

function nowOf(at?: number): number {
  return at ?? Date.now()
}

export class SimExecutorDriver implements ExecutorDriver {
  readonly kind: ExecutorDriverKind
  readonly driverId: string
  readonly capabilities: ExecutorCapabilities
  private readonly sessions = new Map<string, SimSession>()
  private readonly listeners = new Set<(event: ExecutorEvent) => void>()
  private readonly nextDispatchFailures = new Map<string, string[]>()
  private readonly nextSteerFailures = new Map<string, string[]>()
  private readonly barriers = new Map<SimBarrierHook, BarrierState>()
  private bridge: {
    isManaged: (executorId: string) => boolean
    onInteraction: (req: ExecutorInteractionRequest) => Promise<InteractionDecision>
  } | null = null
  private counter = 0
  private interactionCounter = 0
  private readonly autoClaim: boolean
  private readonly defaultSandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access' | undefined
  readonly syncCalls: string[][] = []
  readonly archivedCalls: string[] = []
  readonly compactionCalls: string[] = []
  readonly selectedModels: Array<{ executorId: string; model?: ModelRef }> = []
  readonly cancelCalls: Array<{ executorId: string; opts?: CancelOptions }> = []
  readonly createCalls: Array<{
    executorId: string
    spec: {
      cwd: string
      title?: string
      preset?: string
      inspector?: boolean
      model?: ModelRef
      sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'
      allowInheritedTools?: readonly string[]
    }
  }> = []

  constructor(options: SimDriverOptions) {
    this.driverId = options.driverId
    this.kind = options.kind ?? (options.driverId === 'dsh' || options.driverId.startsWith('dsh:') ? 'dsh' : 'acp')
    const dsh = this.kind === 'dsh'
    this.capabilities = {
      rawForward: options.capabilities?.rawForward ?? dsh,
      supportsMidTurnSteer: options.capabilities?.supportsMidTurnSteer ?? dsh,
      supportsImages: options.capabilities?.supportsImages ?? dsh,
      supportsReadOnlyInspector: options.capabilities?.supportsReadOnlyInspector ?? dsh,
    }
    this.autoClaim = options.autoClaim ?? false
    this.defaultSandboxMode = options.sandboxMode
  }

  private newExecutorId(): string {
    this.counter += 1
    const raw = `sim-session-${this.counter}`
    return this.driverId === 'dsh' ? raw : `${this.driverId}:${raw}`
  }

  private require(executorId: string): SimSession {
    const session = this.sessions.get(executorId)
    if (!session) throw new Error(`sim executor not found: ${executorId}`)
    return session
  }

  private snapshot(session: SimSession): SessionSnapshot {
    return {
      executorId: session.executorId,
      driverId: session.driverId,
      title: session.title,
      cwd: session.cwd,
      archived: session.archived,
      model: session.model,
      sandboxMode: session.sandboxMode,
      permissionPreset: session.permissionPreset,
    }
  }

  private emit(session: SimSession, event: ExecutorEvent): void {
    session.events.push(event)
    for (const listener of [...this.listeners]) listener(event)
  }

  private nextSeq(session: SimSession): number {
    session.seq += 1
    return session.seq
  }

  addSession(input: {
    executorId?: string
    title?: string
    cwd: string
    sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'
    permissionPreset?: string | null
    model?: ModelRef
    archived?: boolean
  }): SimSession {
    const executorId = input.executorId ?? this.newExecutorId()
    const session: SimSession = {
      executorId,
      driverId: this.driverId,
      title: input.title ?? executorId,
      cwd: input.cwd,
      archived: input.archived ?? false,
      model: input.model,
      sandboxMode: input.sandboxMode ?? this.defaultSandboxMode,
      permissionPreset: input.permissionPreset ?? null,
      seq: 0,
      events: [],
      inbox: [],
      openTurn: false,
      activeBackground: [],
      transcript: '',
      continuedQuestions: [],
      unreachable: false,
      interruptInProgress: false,
      discardedOnTurnEnd: [],
    }
    this.sessions.set(executorId, session)
    return session
  }

  getSession(executorId: string): SimSession {
    return this.require(executorId)
  }

  failNextDispatch(executorId: string, message: string): void {
    const list = this.nextDispatchFailures.get(executorId) ?? []
    list.push(message)
    this.nextDispatchFailures.set(executorId, list)
  }

  failNextSteer(executorId: string, mode: 'false' | 'throw' = 'false'): void {
    const list = this.nextSteerFailures.get(executorId) ?? []
    list.push(mode)
    this.nextSteerFailures.set(executorId, list)
  }

  setUnreachable(executorId: string, unreachable: boolean): void {
    this.require(executorId).unreachable = unreachable
  }

  setArchived(executorId: string, archived: boolean): void {
    const session = this.require(executorId)
    session.archived = archived
  }

  setOpenTurn(executorId: string, open: boolean): void {
    this.require(executorId).openTurn = open
  }

  /** Install a one-shot deterministic barrier at a driver hook (zero timers). */
  installBarrier(hook: SimBarrierHook): { entered: Promise<void>; release: () => void } {
    let markEntered!: () => void
    let release!: () => void
    const entered = new Promise<void>(resolve => { markEntered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    this.barriers.set(hook, { entered, markEntered, gate, release })
    return { entered, release }
  }

  private async hitBarrier(hook: SimBarrierHook): Promise<void> {
    const barrier = this.barriers.get(hook)
    if (!barrier) return
    this.barriers.delete(hook)
    barrier.markEntered()
    await barrier.gate
  }

  async listSessions(): Promise<SessionSnapshot[]> {
    return [...this.sessions.values()].map(session => this.snapshot(session))
  }

  async probe(executorId: string): Promise<ProbeResult> {
    const session = this.require(executorId)
    if (session.unreachable) return { status: 'unreachable' }
    if (session.archived) return { status: 'archived', lastSeq: session.seq }
    return {
      status: session.openTurn || session.inbox.length > 0 || session.activeBackground.length > 0 ? 'busy' : 'idle',
      lastSeq: session.seq,
      pendingInputIds: session.inbox.map(message => message.messageId),
      activeBackground: session.activeBackground.map(item => ({ ...item })),
      continuedQuestions: session.continuedQuestions.map(item => ({ callId: item.callId, questions: item.questions.map(question => ({ ...question })) })),
    }
  }

  async create(spec: {
    cwd: string
    title?: string
    preset?: string
    inspector?: boolean
    model?: ModelRef
    sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'
    allowInheritedTools?: readonly string[]
  }): Promise<SessionSnapshot> {
    const session = this.addSession({
      cwd: spec.cwd,
      title: spec.title,
      sandboxMode: spec.sandboxMode,
      model: spec.model,
      permissionPreset: null,
    })
    this.createCalls.push({ executorId: session.executorId, spec: { ...spec } })
    return this.snapshot(session)
  }

  async dispatch(executorId: string, payload: DispatchPayload): Promise<{ messageId: string; baseSeq: number }> {
    await this.hitBarrier('beforeDispatch')
    const session = this.require(executorId)
    const failures = this.nextDispatchFailures.get(executorId)
    if (failures && failures.length > 0) {
      const message = failures.shift() ?? 'dispatch failed'
      throw new Error(message)
    }
    if (session.archived) throw new Error('session archived')
    if (session.unreachable) throw new Error('session unreachable')
    if (this.kind === 'acp') {
      session.openTurn = true
      return { messageId: payload.messageId, baseSeq: session.seq }
    }
    session.inbox.push({
      messageId: payload.messageId,
      origin: 'ria_dispatch',
      text: payload.text,
      ...(payload.attachments ? { attachments: payload.attachments.map(item => ({ ...item })) } : {}),
    })
    if (this.autoClaim) this.claimNext(executorId)
    return { messageId: payload.messageId, baseSeq: session.seq }
  }

  async steer(executorId: string, message: string, meta: SteerOptions): Promise<{ delivered: boolean; reason?: string }> {
    await this.hitBarrier('beforeSteer')
    const session = this.require(executorId)
    const failures = this.nextSteerFailures.get(executorId)
    if (failures && failures.length > 0) {
      const failure = failures.shift()
      if (failure === 'throw') throw new Error('steer failed')
      return { delivered: false, reason: 'simulated_steer_failure' }
    }
    if (session.archived) return { delivered: false, reason: 'archived' }
    if (meta.ifBusyOnly) {
      if (!this.capabilities.supportsMidTurnSteer) return { delivered: false, reason: 'mid_turn_steer_unsupported' }
      if (!session.openTurn) return { delivered: false, reason: 'not_in_open_turn' }
      session.inbox.push({
        messageId: meta.messageId,
        origin: 'ria_steer',
        text: message,
        ifBusyOnly: true,
        ...(meta.contextAssist === true ? { contextAssist: true } : {}),
      })
      return { delivered: true }
    }
    if (!this.capabilities.supportsMidTurnSteer) {
      if (meta.interruptAndContinue !== true) return { delivered: false, reason: 'interrupt_required' }
      if (session.interruptInProgress) return { delivered: false, reason: 'interrupt_in_progress' }
      if (!session.openTurn) return { delivered: false, reason: 'not_running' }
      session.interruptInProgress = true
      session.interruptMessage = { messageId: meta.messageId, text: message }
      return { delivered: true }
    }
    session.inbox.push({
      messageId: meta.messageId,
      origin: 'ria_steer',
      text: message,
      ...(meta.contextAssist === true ? { contextAssist: true } : {}),
    })
    return { delivered: true }
  }

  async forward(executorId: string, rawContent: string, opts?: { requestId: string; attachments?: Array<{ path: string; mime: string; name?: string }> }): Promise<{ messageId: string }> {
    const session = this.require(executorId)
    this.counter += 1
    const messageId = opts?.requestId ?? `forward-${this.counter}`
    session.inbox.push({ messageId, origin: 'ria_forward', text: rawContent })
    return { messageId }
  }

  async cancel(executorId: string, opts?: CancelOptions): Promise<{ signalSent: boolean; removedMessageIds: string[] }> {
    await this.hitBarrier('beforeCancel')
    const session = this.require(executorId)
    this.cancelCalls.push({ executorId, opts })
    const remove = new Set(opts?.removeMessageIds ?? [])
    const removed: string[] = []
    session.inbox = session.inbox.filter(message => {
      if (remove.has(message.messageId)) {
        removed.push(message.messageId)
        return false
      }
      return true
    })
    if (opts?.abortTurn !== false) {
      const kept = []
      for (const message of session.inbox) {
        if (message.ifBusyOnly) {
          session.discardedOnTurnEnd.push(message.messageId)
          if (!removed.includes(message.messageId)) removed.push(message.messageId)
        } else {
          kept.push(message)
        }
      }
      session.inbox = kept
    }
    if (opts?.stopBackgroundIds) {
      const stop = new Set(opts.stopBackgroundIds)
      session.activeBackground = session.activeBackground.filter(item => !stop.has(item.id))
    }
    if (opts?.abortTurn !== false && session.openTurn) {
      session.openTurn = false
    }
    if (opts?.abortTurn !== false) {
      session.interruptInProgress = false
      session.interruptMessage = undefined
    }
    return { signalSent: opts?.abortTurn !== false, removedMessageIds: removed }
  }

  async archive(executorId: string, opts?: ArchiveOptions): Promise<void> {
    await this.hitBarrier('beforeArchive')
    const session = this.require(executorId)
    session.archived = true
    this.archivedCalls.push(executorId)
    void opts
  }

  async answerContinuedQuestion(executorId: string, callId: string, answers: unknown): Promise<void> {
    const session = this.require(executorId)
    session.continuedQuestions = session.continuedQuestions.filter(item => item.callId !== callId)
    session.answers = session.answers ?? {}
    session.answers[callId] = answers
    session.inbox.push({ messageId: `continued-${callId}`, origin: 'continued_reply', text: JSON.stringify(answers), callId })
  }

  async readTranscript(executorId: string, opts?: { fromSeq?: number; toSeq?: number; maxChars?: number }): Promise<{ text: string; at?: number } | null> {
    const session = this.require(executorId)
    let text = session.transcript
    if (opts?.maxChars != null) text = text.slice(-opts.maxChars)
    return { text, at: session.seq }
  }

  async replaySince(executorId: string, afterSeq: number): Promise<ExecutorEvent[]> {
    const session = this.require(executorId)
    return session.events.filter(event => 'seq' in event && event.seq != null && event.seq > afterSeq)
  }

  subscribe(listener: (event: ExecutorEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  setInteractionBridge(bridge: {
    isManaged: (executorId: string) => boolean
    onInteraction: (req: ExecutorInteractionRequest) => Promise<InteractionDecision>
  }): () => void {
    this.bridge = bridge
    return () => {
      if (this.bridge === bridge) this.bridge = null
    }
  }

  async syncManagedExecutors(executorIds: readonly string[]): Promise<void> {
    this.syncCalls.push([...executorIds])
  }

  async listModels(): Promise<Array<{ provider: string; model: string; label?: string; reasoningEfforts?: string[] }>> {
    return [{ provider: 'sim', model: 'sim-model', label: 'Sim Model' }]
  }

  async listPresets(): Promise<Array<{ id: string; name?: string; description?: string; isDefault?: boolean }>> {
    return [
      { id: 'default', name: 'Default', isDefault: true },
      { id: 'reviewer', name: 'Code Reviewer' },
    ]
  }

  async updateSession(executorId: string, patch: { title?: string; model?: ModelRef; sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'; permission?: string }): Promise<void> {
    const session = this.require(executorId)
    if (patch.title !== undefined) session.title = patch.title
    if (patch.model !== undefined) {
      session.model = patch.model
      this.selectedModels.push({ executorId, model: patch.model })
    }
    if (patch.sandboxMode !== undefined) session.sandboxMode = patch.sandboxMode
    if (patch.permission !== undefined) session.permissionPreset = patch.permission
  }

  async compact(executorId: string): Promise<void> {
    this.require(executorId)
    this.compactionCalls.push(executorId)
  }

  async probeWorkspaceHead(cwd: string): Promise<string | null> {
    void cwd
    return 'sim-head-0'
  }

  // ---------- deterministic test controls ----------

  claimNext(executorId: string, at = nowOf()): ExecutorEvent | null {
    const session = this.require(executorId)
    const next = session.inbox.shift()
    if (!next) return null
    session.openTurn = true
    const event: ExecutorEvent = {
      seq: this.nextSeq(session),
      type: 'input_committed',
      executorId,
      origin: next.origin,
      messageId: next.messageId,
      text: next.text,
      callId: next.callId,
      ...(next.contextAssist === true ? { contextAssist: true } : {}),
      at,
    }
    this.emit(session, event)
    return event
  }

  claimAll(executorId: string, at = nowOf()): ExecutorEvent[] {
    const events: ExecutorEvent[] = []
    for (;;) {
      const event = this.claimNext(executorId, at)
      if (!event) break
      events.push(event)
    }
    return events
  }

  enqueueHuman(executorId: string, messageId: string, text: string, at = nowOf()): ExecutorEvent {
    const session = this.require(executorId)
    const event: ExecutorEvent = {
      seq: this.nextSeq(session),
      type: 'input_committed',
      executorId,
      origin: 'human',
      messageId,
      text,
      at,
    }
    session.openTurn = true
    this.emit(session, event)
    return event
  }

  emitInputCommitted(executorId: string, messageId: string, text: string, options?: { origin?: 'ria_dispatch' | 'ria_steer' | 'ria_forward' | 'human' | 'continued_reply' | 'internal'; callId?: string; at?: number }): ExecutorEvent {
    const session = this.require(executorId)
    const event: ExecutorEvent = {
      seq: this.nextSeq(session),
      type: 'input_committed',
      executorId,
      origin: options?.origin ?? 'human',
      messageId,
      text,
      callId: options?.callId,
      at: nowOf(options?.at),
    }
    this.emit(session, event)
    return event
  }

  emitInputDiscarded(executorId: string, messageId: string, reason?: string, at = nowOf()): ExecutorEvent {
    const session = this.require(executorId)
    const event: ExecutorEvent = {
      seq: this.nextSeq(session),
      type: 'input_discarded',
      executorId,
      messageId,
      reason,
      at,
    }
    this.emit(session, event)
    return event
  }

  emitTurnEnd(executorId: string, options: SimTurnEndOptions = {}): ExecutorEvent {
    const session = this.require(executorId)
    const event: ExecutorEvent = {
      seq: options.seq ?? this.nextSeq(session),
      type: 'turn_end',
      executorId,
      stopReason: options.stopReason ?? 'completed',
      finalText: options.finalText ?? '',
      deliverables: options.deliverables,
      error: options.error,
      activeBackground: options.activeBackground ?? session.activeBackground.map(item => ({ ...item })),
      at: nowOf(options.at),
    }
    if (options.activeBackground !== undefined) session.activeBackground = options.activeBackground.map(item => ({ ...item }))
    if (event.stopReason === 'aborted' || event.stopReason === 'error' || event.stopReason === 'blocked') {
      const kept = []
      for (const message of session.inbox) {
        if (message.ifBusyOnly) {
          session.discardedOnTurnEnd.push(message.messageId)
        } else {
          kept.push(message)
        }
      }
      session.inbox = kept
    }
    session.openTurn = false
    session.transcript += event.finalText
    this.emit(session, event)
    return event
  }

  emitBackgroundSettled(executorId: string, options: { settledIds: string[]; summary?: string; wokeNextTurn?: boolean; seq?: number; at?: number }): ExecutorEvent {
    const session = this.require(executorId)
    const event: ExecutorEvent = {
      ...(options.seq !== undefined ? { seq: options.seq } : {}),
      type: 'background_settled',
      executorId,
      settledIds: [...options.settledIds],
      summary: options.summary ?? '',
      wokeNextTurn: options.wokeNextTurn ?? false,
      at: nowOf(options.at),
    }
    const settled = new Set(options.settledIds)
    session.activeBackground = session.activeBackground.filter(item => !settled.has(item.id))
    this.emit(session, event)
    return event
  }

  emitMetaChanged(executorId: string, patch: Extract<ExecutorEvent, { type: 'meta_changed' }>['patch'], options?: { seq?: number; at?: number }): ExecutorEvent {
    const session = this.require(executorId)
    if (patch.title !== undefined) session.title = patch.title
    if (patch.cwd !== undefined) session.cwd = patch.cwd
    if (patch.sandboxMode !== undefined) session.sandboxMode = patch.sandboxMode
    if (patch.permissionPreset !== undefined) session.permissionPreset = patch.permissionPreset
    if (patch.model !== undefined) session.model = patch.model
    if (patch.archived !== undefined) session.archived = patch.archived
    const event: ExecutorEvent = {
      seq: options?.seq,
      type: 'meta_changed',
      executorId,
      patch,
      at: nowOf(options?.at),
    }
    this.emit(session, event)
    return event
  }

  emitAnomaly(executorId: string, kind: Extract<ExecutorEvent, { type: 'anomaly' }>['kind'], at = nowOf()): ExecutorEvent {
    const session = this.require(executorId)
    const event: ExecutorEvent = { type: 'anomaly', executorId, kind, at }
    this.emit(session, event)
    return event
  }

  emitClosed(executorId: string, reason = 'sim closed', at = nowOf()): ExecutorEvent {
    const session = this.require(executorId)
    const event: ExecutorEvent = { type: 'closed', executorId, reason, at }
    this.emit(session, event)
    return event
  }

  async completeInterruptSteer(executorId: string, options: { fail?: boolean; finalText?: string; at?: number } = {}): Promise<void> {
    const session = this.require(executorId)
    const pending = session.interruptMessage
    if (!session.interruptInProgress || !pending) return
    session.interruptInProgress = false
    session.interruptMessage = undefined
    const at = nowOf(options.at)
    if (options.fail) {
      this.emitInputDiscarded(executorId, pending.messageId, 'interrupt_continuation_failed', at)
      this.emitTurnEnd(executorId, { stopReason: 'error', error: 'interrupt continuation failed', finalText: options.finalText ?? '', at })
      return
    }
    const committed: ExecutorEvent = {
      seq: this.nextSeq(session),
      type: 'input_committed',
      executorId,
      origin: 'ria_steer',
      messageId: pending.messageId,
      text: pending.text,
      at,
    }
    this.emit(session, committed)
    this.emitTurnEnd(executorId, { stopReason: 'completed', finalText: options.finalText ?? 'continued', at })
  }

  addContinuedQuestion(executorId: string, callId: string, questions: InteractionQuestion[]): void {
    const session = this.require(executorId)
    session.continuedQuestions.push({ callId, questions })
  }

  async emitInteraction(options: SimInteractionOptions & { executorId: string }): Promise<InteractionDecision> {
    const requestId = options.requestId ?? `sim-interaction-${++this.interactionCounter}`
    const signal = options.signal ?? new AbortController().signal
    let request: ExecutorInteractionRequest
    if (options.kind === 'approval') {
      request = {
        requestId,
        executorId: options.executorId,
        kind: 'approval',
        toolName: typeof options.request === 'object' && 'toolName' in options.request && typeof options.request.toolName === 'string' ? options.request.toolName : 'bash',
        timeout: options.timeout,
        signal,
        fallbackToNativeUi: options.fallbackToNativeUi,
      }
    } else {
      request = {
        requestId,
        executorId: options.executorId,
        kind: 'question',
        intent: 'question',
        questions: typeof options.request === 'object' && 'questions' in options.request && Array.isArray(options.request.questions) ? options.request.questions as InteractionQuestion[] : [{ question: '请确认' }],
        timeout: options.timeout,
        signal,
        fallbackToNativeUi: options.fallbackToNativeUi,
      }
    }
    if (this.bridge) return this.bridge.onInteraction(request)
    if (options.fallbackToNativeUi) {
      const outcome = await options.fallbackToNativeUi({ signal })
      return outcome.kind === 'unavailable' ? { kind: 'passthrough_to_native' } : outcome
    }
    return { kind: 'cancelled' }
  }
}
