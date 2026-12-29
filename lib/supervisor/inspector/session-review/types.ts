/**
 * Shared TypeScript types for Ria's portable Inspector session review module.
 * Models the subset of DSH core services we rely on, plus normalized session & analyzer outputs.
 */

export interface SessionHeader {
  id?: string
  cwd?: string | null
  createdAt?: number | null
  agentPreset?: string | null
  parentSession?: string | null
  origin?: string | null
  [key: string]: unknown
}

export interface RawSessionEvent {
  type: string
  seq?: number
  time?: number
  data?: Record<string, unknown>
}

export interface PersistedSessionSnapshot {
  id?: string
  header?: SessionHeader
  mtimeMs?: number
  revision?: string
  eventCount?: number
  sizeBytes?: number
  inheritedEventCount?: number
}

export interface SessionReadHandle {
  id?: string
  header?: SessionHeader
  read(
    fromSeq?: number,
    limit?: number,
    options?: { signal?: AbortSignal },
  ): Promise<{ events: RawSessionEvent[] }>
  close(): Promise<void>
}

export interface LiveSession {
  id?: string
  header?: SessionHeader
  events?: () => RawSessionEvent[]
  snapshotEvents?: (fromSeq?: number, toSeqExclusive?: number) => readonly RawSessionEvent[]
}

export interface ProjectionModelSelectionEntry {
  provider?: string
  model?: string
  reasoningEffort?: string | null
}

export interface ProjectionSnapshot {
  values?: {
    title?: string | { title?: string } | null
    sessionStats?: { turns?: number; steps?: number } | null
    modelSelection?:
      | (ProjectionModelSelectionEntry & {
          lastUsed?: ProjectionModelSelectionEntry | null
          next?: ProjectionModelSelectionEntry | null
          pending?: ProjectionModelSelectionEntry | null
        })
      | null
    turnBoundary?: { lastTurn?: number; openTurnStartSeq?: number | null } | null
    sessionListMetadata?: { lastPromptAt?: number } | null
    mobilePushLifecycle?: {
      openTurn?: number | null
      lastTurnEnd?: { turn?: number; reason?: string | null } | null
    } | null
    [key: string]: unknown
  }
}

export interface ToolExecutionContext {
  signal?: AbortSignal
}

export interface ToolOutputSpec {
  schema: Record<string, unknown>
  render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }>
}

export interface SessionReviewHost {
  sessions: {
    get?(id: string): LiveSession | undefined
  }
  sessionPersistence: {
    list(options?: { signal?: AbortSignal }): Promise<PersistedSessionSnapshot[]>
    stat(
      id: string,
      options?: { signal?: AbortSignal },
    ): Promise<PersistedSessionSnapshot | undefined | null>
    open(
      id: string,
      mode: 'read',
      options?: { signal?: AbortSignal },
    ): Promise<SessionReadHandle>
  }
  sessionProjectionCache?: {
    cachedSnapshot?(
      header: SessionHeader,
      keys?: readonly string[],
    ): ProjectionSnapshot | undefined | null
  }
  workspaceRegistry?: {
    archivedSessionIds?: unknown[]
  }
}

export interface StrippedUserNoise {
  systemReminders?: number
  timeHeaders?: number
}

export interface TruncateResult {
  text: string
  truncated: boolean
  originalChars: number
}

export interface ModelSelectionEntry {
  seq: number
  time: number
  provider: string
  model: string
  reasoningEffort?: string
}

export interface TokenUsage {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  totalTokens?: number
}

export interface AssistantStepRecord {
  step: number
  seq: number
  time: number
  text: string
  reasoning: string
  usage: TokenUsage | null
  interrupted: boolean
}

export interface PtcSubCallRecord {
  subCallId: string
  parentCallId: string
  name: string
  args: unknown
  startTime: number | null
  endTime: number | null
  durationMs: number | null
  isError: boolean
  resultText: string
  errorCode: string | null
  errorReason: string | null
  exitCode: number | null
  sandboxDenied: boolean
  seq: number
}

export interface ToolCallRecord {
  callId: string
  turn: number
  step: number
  callSeq: number
  resultSeq: number | null
  name: string
  args: unknown
  startTime: number | null
  endTime: number | null
  durationMs: number | null
  isError: boolean
  resultText: string
  errorCode: string | null
  errorReason: string | null
  exitCode: number | null
  sandboxDenied: boolean
  subCalls: PtcSubCallRecord[]
}

export interface RetryRecord {
  seq: number
  time: number
  reason: string
  attempt?: unknown
}

export interface CompactionRecord {
  seq: number
  time: number
  type: string
  error?: string
}

export interface FilteredUserMessageRecord {
  seq: number
  time: number
  sourceKind: string
  text: string
}

export interface NormalizedTurn {
  turn: number
  startSeq: number
  endSeq: number | null
  startedAt: number | null
  endedAt: number | null
  durationMs: number | null
  endKind: string | null
  endError: string | null
  steps: number
  userMessages: string[]
  rawUserMessages: string[]
  strippedUserNoise: StrippedUserNoise | null
  filteredUserMessages: FilteredUserMessageRecord[]
  filteredUserSources: Record<string, number> | null
  assistantTexts: string[]
  assistantSteps: AssistantStepRecord[]
  toolCalls: ToolCallRecord[]
  retries: RetryRecord[]
  compactions: CompactionRecord[]
  modelSwitches: ModelSelectionEntry[]
  hasToolError: boolean
  hasTurnError: boolean
  hasAbnormalEnd: boolean
  hasInterruptedStep: boolean
  failedAttempts: number
  hasRetry: boolean
  hasCompaction: boolean
  hasModelSwitch: boolean
  jobWaitMs: number
}

export interface LiteEvent {
  seq: number
  time: number
  turn: number
  type: string
  data: {
    text?: string
    rawText?: string
    sourceKind?: string
    filteredUser?: boolean
    step?: number
    name?: string
    args?: unknown
    isError?: boolean
    resultText?: string
    errorText?: string
    reason?: string
  }
}

export interface SessionMetrics {
  turns: number
  steps: number
  wallClockMs: number
  llmMs: number
  toolMs: number
  jobWaitMs: number
  compactions: number
  prunes: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  totalTokens: number
  cacheHitRate: number
}

export interface NormalizedSession {
  id: string
  header: SessionHeader | undefined
  lastSeq: number
  title: string | null
  createdAt: number | null
  lastEventAt: number | null
  cwd: string | null
  agentPreset: string | null
  sandboxMode: string | null
  approvalPolicy: string | null
  permissionPreset: string | null
  models: ModelSelectionEntry[]
  latestGoal: unknown
  latestTodos: unknown
  latestPlan: unknown
  turns: NormalizedTurn[]
  allToolCalls: ToolCallRecord[]
  rawEventsLite: LiteEvent[]
  metrics: SessionMetrics
}

export interface SessionSnapshotItem {
  sessionId: string
  title: string | null
  cwd: string | null
  createdAt: number | null
  lastActiveAt: number | null
  turns: number | null
  steps: number | null
  model: string | null
  parentSession: string | null
  origin: string | null
  agentPreset: string | null
  archived: boolean
  isLive: boolean
  lastTurnStatus: string | null
  header: SessionHeader | undefined
  /** Optional Ria mode/tag profile when the caller provides ReadonlyRiaStorage. */
  ria?: {
    mode: string
    createdBy: string
    tags: string[]
    posTags: string[]
    negTags: string[]
    profiledAt: number | null
  }
}

export type ResolveSessionResult =
  | { id: string }
  | { error: string; candidates?: string[] }

export interface LineageInfo {
  parentSessionId: string | null
  parentTitle: string | null
  childrenCount: number
  childrenTruncated?: boolean
  children: Array<{
    sessionId: string
    title: string | null
    origin: string | null
    turns: number | null
    steps: number | null
    createdAt: string | null
  }>
}

export type TurnOutlineFilter =
  | 'all'
  | 'errors'
  | 'interruptions'
  | 'long_running'
  | 'compactions'
  | 'retries'

export type TurnDetailLevel = 'messages' | 'tools' | 'full'

export type DiagnosticCategory =
  | 'tool_failures'
  | 'tmp_sandbox'
  | 'interruptions'
  | 'file_hotspots'
  | 'job_waits'
  | 'retries'

export type SearchScope =
  | 'user'
  | 'assistant'
  | 'tool_args'
  | 'tool_result'
  | 'error'

export interface EffectiveToolCall {
  kind: 'outer' | 'ptc_sub'
  parentName?: string
  name: string
  turn: number
  step: number
  seq: number
  args: unknown
  durationMs: number | null
  isError: boolean
  supersededBySubError: boolean
  exitCode: number | null
  sandboxDenied: boolean
  errorCode: string | null
  errorReason: string | null
  resultText: string
}
