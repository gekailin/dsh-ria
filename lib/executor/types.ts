// Pure transport contracts for executors. This module must never import storage or supervisor.

export type ExecutorDriverKind = 'dsh' | 'acp'

export interface ModelRef {
  provider?: string
  model?: string
  reasoningEffort?: string
}

export interface WorkspaceLocator {
  driverId: string
  cwd: string
}

export interface ExecutorCapabilities {
  supportsMidTurnSteer: boolean
  supportsImages: boolean
  supportsReadOnlyInspector: boolean
}

export interface BackgroundWorkRef {
  id: string
  kind: 'job' | 'subagent'
  label: string
  startedDuringTurn?: boolean
}

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

export interface SessionSnapshot {
  executorId: string
  driverId: string
  title: string
  cwd: string
  archived: boolean
  preset?: string | null
  model?: ModelRef
  sandboxMode?: SandboxMode
  permissionPreset?: string | null
}

export interface SessionListReport {
  sessions: SessionSnapshot[]
  /** Present when a remote connection or session/list refresh failed; sessions may be cached. */
  error?: string
}

export interface DispatchPayload {
  messageId: string
  text: string
  attachments?: Array<{ path: string; mime: string; name?: string }>
}

export type InteractionResolution =
  | { kind: 'allow_once' }
  | { kind: 'reject'; note?: string }
  | { kind: 'answer'; answers: unknown }
  | { kind: 'continued'; callId: string }
  | { kind: 'timed_out' }
  | { kind: 'cancelled' }

export type NativeInteractionOutcome =
  | InteractionResolution
  | { kind: 'unavailable' }

export type InteractionDecision =
  | InteractionResolution
  | { kind: 'passthrough_to_native' }

export interface InteractionTimeout {
  mode: 'continue_in_background' | 'fail_closed'
  remainingMs?: number
  callId?: string
  hold?: () => boolean | Promise<boolean>
}

export interface InteractionQuestion {
  id?: string
  question: string
  options?: Array<{ id: string; kind?: string; label: string }>
  multiSelect?: boolean
}

export type InteractionAbortReason =
  | { kind: 'ask_timed_out'; callId: string }
  | { kind: 'timeout' }
  | { kind: 'turn_aborted' }
  | { kind: 'peer_cancelled' }

interface ExecutorInteractionBase {
  requestId: string
  executorId: string
  timeout?: InteractionTimeout
  signal: AbortSignal
  fallbackToNativeUi?: (opts: { signal: AbortSignal }) => Promise<NativeInteractionOutcome>
}

export type ExecutorInteractionRequest =
  | (ExecutorInteractionBase & {
      kind: 'approval'
      toolName: string
      detail?: unknown
    })
  | (ExecutorInteractionBase & {
      kind: 'question'
      intent: 'question' | 'approval' | 'plan_review'
      questions: InteractionQuestion[]
    })

export type InputOrigin =
  | 'ria_dispatch'
  | 'ria_steer'
  | 'ria_forward'
  | 'human'
  | 'continued_reply'
  | 'internal'

export type TurnStopReason =
  | 'completed'
  | 'aborted'
  | 'error'
  | 'limit'
  | 'blocked'
  | 'interrupted'
  | 'refusal'

export type ExecutorEvent =
  | {
      seq: number
      type: 'input_committed'
      executorId: string
      origin: InputOrigin
      messageId?: string
      text: string
      callId?: string
      /** True when this steer was injected as non-binding context by a context_assist. */
      contextAssist?: boolean
      at: number
    }
  | {
      seq: number
      type: 'input_discarded'
      executorId: string
      messageId: string
      reason?: string
      at: number
    }
  | {
      seq: number
      type: 'turn_end'
      executorId: string
      stopReason: TurnStopReason
      finalText: string
      deliverables?: string[]
      error?: string
      activeBackground: BackgroundWorkRef[]
      at: number
    }
  | {
      seq?: number
      type: 'background_settled'
      executorId: string
      settledIds: string[]
      summary: string
      wokeNextTurn: boolean
      at: number
    }
  | {
      seq?: number
      type: 'meta_changed'
      executorId: string
      patch: {
        title?: string
        cwd?: string
        sandboxMode?: SandboxMode
        permissionPreset?: string | null
        model?: ModelRef
        archived?: boolean
      }
      at: number
    }
  | {
      type: 'anomaly'
      executorId: string
      kind: 'idle_without_turn_end' | 'error' | 'unreachable'
      at: number
    }
  | {
      type: 'closed'
      executorId: string
      reason: string
      at: number
    }

export interface ProbeResult {
  status: 'idle' | 'busy' | 'unreachable' | 'archived'
  lastSeq?: number
  pendingInputIds?: string[]
  activeBackground?: BackgroundWorkRef[]
  continuedQuestions?: Array<{ callId: string; questions: InteractionQuestion[] }>
  /** True when the state came from a persisted/cold Session rather than a live Agent. */
  cold?: boolean
  /** True when the cold inbox/continued projections are caught up with the persisted log watermark. */
  projectionFresh?: boolean
  /** True when a full cold-log read was intentionally deferred (e.g. oversized log) and must not be replayed. */
  coldReadDeferred?: boolean
  /** Optional driver diagnostic (for example ACP stderr) exposed with an unreachable probe. */
  diagnostic?: string
}

export interface SteerOptions {
  messageId: string
  afterMessageId?: string
  ifBusyOnly?: boolean
  interruptAndContinue?: boolean
  contextAssist?: boolean
}

export interface CancelOptions {
  removeMessageIds?: string[]
  stopBackgroundIds?: string[]
  abortTurn?: boolean
}

export interface ArchiveOptions {
  permanent?: boolean
}

export interface ProbeOptions {
  /**
   * 'fast' avoids decompressing cold session logs when cached projections are absent
   * (used for scheduling probes where a cold session has no live Agent running).
   * Defaults to 'full', which may still perform a single cold read on cache miss.
   */
  readonly mode?: 'full' | 'fast'
}

export interface ExecutorDriver {
  readonly kind: ExecutorDriverKind
  readonly driverId: string
  readonly capabilities: ExecutorCapabilities

  listSessions(): Promise<SessionSnapshot[]>
  /** Optional diagnostic listing so callers can expose remote connection failures. */
  listSessionsReport?(): Promise<SessionListReport>
  probe(executorId: string, opts?: ProbeOptions): Promise<ProbeResult>
  create(spec: {
    cwd: string
    title?: string
    /** Optional display title for a host workspace created to group this session. */
    workspaceTitle?: string
    preset?: string
    inspector?: boolean
    model?: ModelRef
    sandboxMode?: SandboxMode
    /** Optional inherited-tool allowlist for inspector sessions (empty array blocks read/glob/grep). */
    allowInheritedTools?: readonly string[]
  }): Promise<SessionSnapshot>

  dispatch(executorId: string, payload: DispatchPayload): Promise<{ messageId: string; baseSeq: number }>
  steer(executorId: string, message: string, meta: SteerOptions): Promise<{ delivered: boolean; reason?: string }>
  /** Deliver raw user content without ticket creation or model/session recreation; every driver must support it. */
  forward(executorId: string, rawContent: string, opts?: { requestId: string; attachments?: Array<{ path: string; mime: string; name?: string }> }): Promise<{ messageId: string }>
  cancel(executorId: string, opts?: CancelOptions): Promise<{ signalSent: boolean; removedMessageIds: string[] }>
  archive(executorId: string, opts?: ArchiveOptions): Promise<void>
  answerContinuedQuestion?(executorId: string, callId: string, answers: unknown): Promise<void>
  readTranscript(executorId: string, opts?: { fromSeq?: number; toSeq?: number; maxChars?: number }): Promise<{ text: string; at?: number } | null>
  replaySince(executorId: string, afterSeq: number): Promise<ExecutorEvent[]>
  subscribe(listener: (event: ExecutorEvent) => void): () => void
  setInteractionBridge(bridge: {
    isManaged: (executorId: string) => boolean
    onInteraction: (req: ExecutorInteractionRequest) => Promise<InteractionDecision>
  }): () => void

  syncManagedExecutors?(executorIds: readonly string[]): Promise<void>
  listModels?(): Promise<Array<{ provider: string; model: string; label?: string; reasoningEfforts?: string[] }>>
  listPresets?(): Promise<Array<{ id: string; name?: string; description?: string; isDefault?: boolean }>>
  updateSession?(executorId: string, patch: { title?: string; model?: ModelRef; sandboxMode?: SandboxMode; permission?: string }): Promise<void>
  compact?(executorId: string): Promise<void>
  probeWorkspaceHead?(cwd: string): Promise<string | null>
  /** Release host listeners/bridges owned by this driver (hot reload / runtime disposal). */
  dispose?(): void
}
