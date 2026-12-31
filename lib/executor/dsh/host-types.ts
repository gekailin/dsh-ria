// Structured contracts for the local DSH 0.4.0-rc.1 host.
// This module intentionally imports nothing outside node:*/executor/* so the
// real Cordis ctx and the test FakeDshHost are structurally interchangeable.

export type DshSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type DshApprovalPolicy = 'ask' | 'never'
export type DshApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
export type DshAgentStatus = 'idle' | 'running'

export type DshImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export interface DshImageAttachmentRef {
  readonly attachmentId: string
  readonly mediaType: DshImageMediaType
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly coordinateSpace?: { readonly width: number; readonly height: number }
  readonly name?: string
  readonly originalDimensions?: { readonly width: number; readonly height: number }
}

export interface DshFileAttachmentRef {
  readonly attachmentId: string
  readonly name: string
  readonly bytes: number
}

export interface DshSaveImageAttachment {
  readonly data: Uint8Array
  readonly mediaType: string
  readonly name?: string
}

export interface DshSaveFileAttachment {
  readonly data: Uint8Array
  readonly name?: string
}

export interface DshAttachments {
  saveImage?(input: DshSaveImageAttachment): Promise<DshImageAttachmentRef>
  saveFile?(input: DshSaveFileAttachment): Promise<DshFileAttachmentRef>
}

export type DshContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'reasoning'; readonly text: string }
  | { readonly type: 'image'; readonly attachment: DshImageAttachmentRef; readonly offloaded?: true }
  | { readonly type: 'file'; readonly attachment: DshFileAttachmentRef }
  | { readonly type: 'tool-call'; readonly id: string; readonly name: string; readonly arguments: string }
  | { readonly type: 'tool-addition'; readonly toolName: string }
  | { readonly type: 'tool-removal'; readonly toolName: string }

export interface DshMessageSource {
  readonly kind: string
  readonly rpcId?: string
  readonly callId?: string
  readonly outcome?: string
  readonly form?: string
  readonly summary?: string
  readonly stopReason?: string
  readonly senderSessionId?: string
  readonly compactionId?: string
  readonly sourceCommandId?: string
}

export interface DshUserMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly DshContentBlock[]
  readonly source: DshMessageSource
}

export type DshSurfaceOp = 'append' | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }

export interface DshSessionEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: unknown
  readonly surfaceOp?: DshSurfaceOp
  readonly sourceEventSeqs?: readonly number[]
  readonly ignorable?: true
}

export interface DshSessionHeader {
  readonly id: string
  readonly version?: number
  readonly createdAt: number
  readonly cwd?: string
  readonly parentSession?: string
  readonly isSeeded?: boolean
  readonly origin?: string
  readonly delegationDepth?: number
  readonly agentPreset?: string
}

export interface DshTurnBoundary {
  readonly openTurnStartSeq: number | null
  readonly lastStepStartSeq?: number | null
  readonly lastStepBoundary?: { readonly kind: 'start' | 'end'; readonly seq: number } | null
  readonly lastTurn: number
}

export interface DshSession {
  readonly id: string
  readonly header: DshSessionHeader
  readonly seq: number
  snapshotEvents(fromSeq?: number, toSeqExclusive?: number): readonly DshSessionEvent[]
  append(type: string, data: unknown, options?: { readonly surfaceOp?: DshSurfaceOp }): DshSessionEvent
  /** Latest durable routed request header, when the host exposes it. */
  requestHeader?(): DshRequestHeader | undefined
}

export interface DshRequestHeader {
  readonly config?: {
    readonly provider?: string
    readonly model?: string
    readonly reasoningEffort?: string
  }
}

export interface DshModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface DshAgentModel {
  current(): Readonly<DshModelSelection> | undefined
  select(selection: Readonly<DshModelSelection>): void
}

export interface DshInbox {
  readonly nextTurn: readonly DshUserMessage[]
  readonly nextStep: readonly DshUserMessage[]
  remove(messageId: string): boolean
  clear(): void
  append(target: 'next-turn' | 'next-step', message: DshUserMessage): void
  prepend(target: 'next-turn' | 'next-step', message: DshUserMessage): void
  replace(messageId: string, newMessage: DshUserMessage): boolean
  splice(target: 'next-turn' | 'next-step', start: number, deleteCount: number, inserted: DshUserMessage[]): DshUserMessage[]
}

export interface DshToolRestriction {
  readonly allow?: readonly string[]
  readonly deny?: readonly string[]
}

export interface DshToolsService {
  restrict(filter: DshToolRestriction): () => void
  register?(tool: unknown): () => void
  /** Optional lookup of an inherited registration; used to narrow allow lists safely. */
  getRegistration?(name: string, scope?: unknown): unknown
}

export interface DshSystemPromptSectionSpec {
  readonly name: string
  readonly order: number
  readonly text: string | ((context?: unknown) => string)
  readonly interpolate?: boolean
}

export interface DshSystemPromptService {
  section(spec: DshSystemPromptSectionSpec): () => void
}

export interface DshAgentContext {
  readonly tools: DshToolsService
  readonly systemPrompt?: DshSystemPromptService
  /** Scoped Cordis effect; extensions registered on an agent must be disposed with it. */
  effect?<T>(callback: () => T, label?: string): T
}

export interface DshAgentCancelCause {
  readonly kind: string
  readonly reason?: string
}

export interface DshAgent {
  readonly id: string
  readonly session: DshSession
  readonly status: DshAgentStatus
  /** Route fallback used before a recorded model selection or request header. */
  readonly options?: {
    readonly provider?: string
    readonly model?: string
    readonly reasoningEffort?: string
  }
  readonly ctx: DshAgentContext
  readonly inbox: DshInbox
  readonly model: DshAgentModel
  followup(input: DshUserMessage): void
  steer(input: DshUserMessage): void
  inject(input: DshUserMessage): void
  wake(): void
  whenIdle?(): Promise<void>
  cancel(cause: DshAgentCancelCause, options?: { keepInbox?: boolean }): void
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
}

export interface DshSessionSummary {
  readonly sessionId: string
  readonly updatedAt: number
  readonly running?: boolean
  readonly agentAvailable?: boolean
  readonly blank?: boolean
  readonly parentSessionId?: string
  readonly origin?: string
  readonly cwd?: string
  readonly projections?: { readonly values?: Readonly<Record<string, unknown>> }
}

export interface DshSessionCreateRequest {
  readonly workspaceId?: string
  readonly cwd?: string
  readonly sessionId?: string
  readonly agentPreset?: string
}

export interface DshSessionCreateValue {
  readonly sessionId: string
  readonly agentPreset?: string
}

export interface DshSessionRenameRequest {
  readonly sessionId: string
  readonly title: string
}

export interface DshSessionRenameValue {
  readonly title: string
  readonly seq: number
}

export interface DshSessionStateQueuedItem {
  readonly id: string
  readonly placement?: 'queued' | 'steering' | 'context'
  readonly rpcId?: string
}

export interface DshSessionState {
  readonly cursor: number
  readonly active: boolean
  readonly running: boolean
  readonly queue?: readonly DshSessionStateQueuedItem[] | null
  readonly pendingInput?: readonly string[]
}

export interface DshSessionController {
  create(request: DshSessionCreateRequest): Promise<DshSessionCreateValue>
  resolveAgent(sessionId: string): Promise<{ readonly agent: DshAgent } | { readonly error: unknown }>
  rename(request: DshSessionRenameRequest): Promise<DshSessionRenameValue>
  list(request: { readonly cursor?: string }, signal: AbortSignal): Promise<{ readonly items: readonly DshSessionSummary[] }>
  /** Passive persisted/live state; works for cold sessions without resuming an Agent. */
  state?(request: { readonly sessionId: string }, signal: AbortSignal): Promise<DshSessionState>
}

export interface DshSessions {
  get(id: string): DshSession | undefined
  list(): readonly DshSession[]
  flush(session: DshSession): Promise<boolean>
}

export interface DshAgents {
  get(id: string): DshAgent | undefined
  list(): readonly DshAgent[]
  turnBoundaryOf(session: DshSession): DshTurnBoundary
}

export interface DshLlmProviderInfo {
  readonly id: string
  readonly name: string
}

export interface DshLlmModelInfo {
  readonly provider: string
  readonly id: string
  readonly name: string
  readonly description?: string
}

export interface DshLlm {
  listProviders(): readonly DshLlmProviderInfo[]
  listModels(provider: string): Promise<readonly DshLlmModelInfo[]>
  resolveCallConfig(config: DshModelSelection, signal?: AbortSignal): Promise<DshModelSelection>
}

export interface DshReasoningEffortInfo {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export interface DshCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: { readonly efforts: readonly DshReasoningEffortInfo[]; readonly defaultEffort?: string }
}

export interface DshCatalogGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly DshCatalogModel[]
}

export interface DshModelCatalog {
  readonly groups: readonly DshCatalogGroup[]
}

export interface DshModelController {
  catalog(): Promise<DshModelCatalog>
}

export interface DshAgentPresetRow {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly isDefault?: boolean
  readonly broken?: string
}

export interface DshAgentPresets {
  remoteExportList?(): Promise<{ readonly presets: readonly DshAgentPresetRow[] }>
  list?(): Promise<readonly DshAgentPresetRow[]>
}

export interface DshAgentDefaultModel {
  currentSelection(): DshModelSelection
}

export interface DshSandboxPolicy {
  readonly defaultMode: DshSandboxMode
  overrideOf(session: DshSession): DshSandboxMode | undefined
}

export interface DshPermissionPresets {
  current(session: DshSession): string
  set(session: DshSession, name: string): void
}

export interface DshApproval {
  setPolicy(agent: DshAgent, policy: DshApprovalPolicy): void
}

export interface DshAskUserQuestionOption {
  readonly label: string
  readonly description?: string
}

export interface DshAskUserQuestionIntent {
  readonly kind: string
  readonly approve?: string
  readonly reject?: string
  readonly remember?: { readonly approve: string; readonly reject: string }
  readonly callId?: string
}

export interface DshAskUserQuestionItem {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: readonly DshAskUserQuestionOption[]
  readonly multiSelect?: boolean
  readonly intent?: DshAskUserQuestionIntent
}

export interface DshAskUserQuestionAnswerItem {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

export interface DshAskUserQuestionAnswer {
  readonly answers: readonly DshAskUserQuestionAnswerItem[]
}

export interface DshPendingUserQuestion {
  readonly callId: string
  readonly questions: readonly DshAskUserQuestionItem[]
  readonly state: 'open' | 'continued'
}

export interface DshUserQuestionProjectionView {
  readonly active: readonly DshPendingUserQuestion[]
  readonly settled: readonly unknown[]
}

export interface DshAskUserQuestionRequestEvent {
  readonly questions: readonly DshAskUserQuestionItem[]
  readonly agent?: DshAgent
  signal?: AbortSignal
  readonly wait?: { readonly callId: string; readonly timed?: boolean }
  readonly timeout?: { readonly id: string }
}

export interface DshQuestionTimeoutEvent {
  readonly remainingMs?: number
  readonly held?: true
}

export interface DshUserQuestions {
  answer(agent: DshAgent, callId: string, answer: DshAskUserQuestionAnswer): boolean
  holdTimeout(agent: DshAgent, id: string): boolean
  watchTimeout(agent: DshAgent, id: string, signal: AbortSignal): AsyncIterable<DshQuestionTimeoutEvent>
}

export interface DshJobView {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly description?: string
  readonly owner?: string
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
  readonly progress?: string
  readonly detail?: string
  readonly exitCode?: number
  readonly startedAt: number
  readonly finishedAt?: number
  readonly output: { readonly total: number; readonly earliest: number; readonly spillPaths?: readonly string[] }
}

export type DshJobEvent =
  | { readonly type: 'registered' | 'progress' | 'stopping' | 'detached' | 'removed'; readonly job: DshJobView }
  | { readonly type: 'settled'; readonly job: DshJobView; readonly cause: 'producer' | 'kill' | 'teardown'; readonly awaited: boolean }
  | { readonly type: 'output'; readonly id: string; readonly owner?: string; readonly total: number }

export interface DshJobs {
  readonly events: {
    subscribe(filter: { readonly owner?: string; readonly owners?: 'all' | 'scope' }, listener: (event: DshJobEvent) => void): () => void
  }
  list(caller?: string): readonly DshJobView[]
  kill(id: string, caller?: string, reason?: string): 'requested' | 'already-finished'
}

export interface DshSubagentRunInfo {
  readonly runId: string
  readonly provider: string
  readonly parentSessionId: string
  readonly id: string
  readonly local: boolean
}

export interface DshSubagentRunEndInfo extends DshSubagentRunInfo {
  readonly stopReason: string
  readonly lastAssistantMessage?: readonly DshContentBlock[]
}

export interface DshSubagents {
  interrupt(targetSessionId: string, authority: { readonly kind: 'user' } | { readonly kind: 'ancestor'; readonly agent: DshAgent }): void
}

export interface DshCompactionAgentContext {
  readonly session: DshSession
  readonly options: { readonly provider?: string; readonly model?: string }
}

export interface DshManualCompactionAgentContext extends DshCompactionAgentContext {
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
}

export interface DshCompaction {
  compactNow(agent: DshManualCompactionAgentContext, signal: AbortSignal, sourceCommandId?: string): Promise<unknown>
}

export type DshCommandResult =
  | { readonly kind: 'success'; readonly text?: string; readonly sourceEventSeq?: number }
  | { readonly kind: 'error'; readonly text: string }

export interface DshCommandExecution {
  readonly commandId: string
  readonly result: DshCommandResult
}

export interface DshCommands {
  execute(
    agent: DshAgent,
    line: string,
    submittedAttachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<DshCommandExecution | undefined>
}

export interface DshToolExecution {
  readonly callId: string
  readonly rootCallId?: string
  readonly name: string
  readonly arguments: unknown
  readonly agent?: DshAgent
  readonly signal: AbortSignal
}

export type DshPreToolDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly reason: string; readonly info?: unknown }
  | { readonly kind: 'cancel' }
  | { readonly kind: 'ask'; readonly reason?: string; readonly displayReason?: Readonly<Record<string, string>> }

export interface DshApprovalRequestEvent {
  readonly agent: DshAgent
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly displayReason?: Readonly<Record<string, string>>
  signal?: AbortSignal
}

export interface DshWorkspace {
  readonly id?: string
  readonly title?: string
  readonly defaultEnvironmentId?: string
  readonly sessionIds: readonly string[]
  attachSession(sessionId: string): Promise<void>
}

export interface DshEnvironmentStore {
  mainDirectory(id: string): string
}

export interface DshWorkspaceRegistry {
  readonly archivedSessionIds: readonly string[]
  readonly environments?: DshEnvironmentStore
  list?(): readonly DshWorkspace[]
  create?(path: string, title?: string): Promise<DshWorkspace>
  resolveByPath?(path: string): Promise<DshWorkspace | undefined>
  resolveBySession?(sessionId: string): DshWorkspace | undefined
  archiveSession(sessionId: string, options?: { stopActivity?: boolean }): Promise<void>
}

export interface DshSessionRecord {
  readonly header: DshSessionHeader
  readonly live?: boolean
  readonly persisted?: boolean
}

export interface DshSessionLogSnapshot {
  readonly session: DshSessionHeader
  readonly events: readonly DshSessionEvent[]
}

export interface DshSessionTitleSnapshot {
  readonly title: string
  readonly eventSeq?: number
  readonly updatedAt?: number
}

export interface DshProjectionSnapshot {
  readonly values: Readonly<Record<string, unknown>>
  readonly asOfSeq?: number
  readonly meta?: unknown
  readonly error?: unknown
}

export interface DshSessionProjections {
  getProjections(subject: DshSession, keys?: readonly string[]): DshProjectionSnapshot
  getProjectionsFromCache(header: DshSessionHeader, keys?: readonly string[]): DshProjectionSnapshot | undefined
}

export interface DshSessionQuery {
  listSessions(signal?: AbortSignal): Promise<readonly DshSessionRecord[]>
  readSession(sessionId: string): Promise<DshSessionLogSnapshot>
  readTitle(sessionId: string, signal?: AbortSignal): Promise<DshSessionTitleSnapshot | undefined>
}

export interface DshSessionPersistenceSnapshot {
  readonly header?: {
    readonly id?: string
    readonly createdAt?: number | null
    readonly cwd?: string | null
    readonly origin?: string | null
    readonly parentSession?: string | null
    readonly agentPreset?: string | null
  }
  readonly revision?: string
  readonly eventCount?: number
  readonly sizeBytes?: number
}

export interface DshSessionPersistenceHandle {
  readonly id?: string
  readonly header?: DshSessionPersistenceSnapshot['header']
  read(offset?: number, length?: number, options?: { readonly signal?: AbortSignal }): Promise<{ readonly events: readonly { readonly type: string; readonly seq?: number; readonly time?: number; readonly data?: unknown; readonly surfaceOp?: unknown }[] }>
  close(): Promise<void>
}

export interface DshSessionPersistence {
  stat?(id: string, options?: { readonly signal?: AbortSignal }): Promise<DshSessionPersistenceSnapshot | null | undefined>
  open?(id: string, access: 'read', options?: { readonly signal?: AbortSignal }): Promise<DshSessionPersistenceHandle>
  list?(options?: { readonly signal?: AbortSignal }): Promise<readonly DshSessionPersistenceSnapshot[]>
}

export type DshScheduleTiming =
  | { readonly kind: 'after'; readonly after_seconds: number }
  | { readonly kind: 'at'; readonly at: string | number | { readonly date: string; readonly time: string; readonly time_zone: string } }
  | { readonly kind: 'every'; readonly every_seconds: number }
  | { readonly kind: 'daily'; readonly daily: { readonly time: string; readonly time_zone: string } }
  | { readonly kind: 'weekly'; readonly weekly: { readonly time: string; readonly time_zone: string; readonly weekdays: readonly number[] } }
  | { readonly kind: 'cron'; readonly cron: { readonly expression: string; readonly time_zone: string } }
  | { readonly kind: 'rrule'; readonly rrule: string }

export interface DshScheduleTarget {
  readonly kind: 'session' | 'new_once' | 'new'
  readonly sessionId?: string
  readonly create?: { readonly workspaceId?: string; readonly cwd?: string; readonly agentPreset?: string }
}

export interface DshScheduleCreateRequest {
  readonly title: string
  readonly prompt: string
  readonly timing: DshScheduleTiming
  readonly target?: DshScheduleTarget
}

export interface DshScheduleDeliveryReceipt {
  readonly scheduledAt: string
  readonly deliveredAt: string
  readonly messageId: string
  readonly targetSessionId?: string
}

export interface DshScheduleCatalogEntry {
  readonly id: string
  readonly kind: string
  readonly title: string
  readonly prompt?: string
  readonly status: 'active' | 'paused' | 'ended'
  readonly scheduledAt?: string
  readonly createdAt?: string
  readonly updatedAt?: string
  /** Flat timing fields mirroring DSH's ScheduleRecord variants. */
  readonly afterSeconds?: number
  readonly everySeconds?: number
  readonly time?: string
  readonly timeZone?: string
  readonly weekdays?: readonly number[]
  readonly expression?: string
  readonly rrule?: string
  readonly target?: DshScheduleTarget
  readonly lastDelivery?: DshScheduleDeliveryReceipt
}

export type DshScheduleViewResult =
  | DshScheduleCatalogEntry
  | { readonly id: string; readonly code: 'schedule_not_found' }

export interface DshSchedulePatch {
  readonly title?: string
  readonly prompt?: string
  readonly timing?: DshScheduleTiming
  readonly target?: DshScheduleTarget
  readonly active?: boolean
}

export type DshScheduleEditRequest =
  | { readonly id: string; readonly action: 'update'; readonly patch: DshSchedulePatch; readonly expectedUpdatedAt?: string | null }
  | { readonly id: string; readonly action: 'delete'; readonly expectedUpdatedAt?: string | null }

export type DshScheduleEditResult =
  | DshScheduleCatalogEntry
  | { readonly id: string; readonly deleted: true }
  | { readonly id: string; readonly deleted: false; readonly code: 'schedule_not_found' }
  | { readonly id: string; readonly code: 'schedule_not_found' | 'schedule_conflict' }

export interface DshScheduleService {
  create(request: DshScheduleCreateRequest, actorSessionId?: string, signal?: AbortSignal): Promise<DshScheduleCatalogEntry>
  view(request: { readonly id: string }): Promise<DshScheduleViewResult>
  catalog(): Promise<readonly DshScheduleCatalogEntry[]>
  list?(request?: { readonly active?: boolean }): Promise<{ readonly items: readonly DshScheduleCatalogEntry[] }>
  edit(request: DshScheduleEditRequest, actorSessionId?: string, signal?: AbortSignal): Promise<DshScheduleEditResult>
}

export interface DshHostListenerOptions {
  readonly prepend?: boolean
}

export interface DshPreStepMessage {
  readonly id: string
  readonly role?: string
  readonly content: readonly unknown[] | string
  readonly source?: unknown
}

export interface DshPreStepDecision {
  readonly kind: 'reject' | 'enter'
  readonly messages?: readonly DshPreStepMessage[]
  readonly startsRequestSeries?: true
}

export interface DshPreStepPayload {
  readonly agent: DshAgent
  readonly messages?: readonly DshPreStepMessage[]
  readonly turn?: number
  readonly step?: number
  readonly signal?: AbortSignal
}

export interface DshHostEventMap {
  'agent/created': (payload: {
    readonly agent: DshAgent
    readonly source?: unknown
    readonly signal?: AbortSignal
  }) => undefined | Promise<undefined>
  'agent/disposed': (payload: { readonly agent: DshAgent }) => void
  'agent/pre-step': (
    payload: DshPreStepPayload,
    next: () => Promise<DshPreStepDecision>,
  ) => Promise<DshPreStepDecision>
  'session/event': (session: DshSession, event: DshSessionEvent) => void
  'workspace/session-archived': (request: { readonly sessionId: string }) => void
  'agent/status': (payload: { readonly agent: DshAgent; readonly status: DshAgentStatus }) => void
  'agent/error': (payload: { readonly agent: DshAgent; readonly turn: number; readonly step: number; readonly error: unknown }) => void
  'subagent/start': (info: DshSubagentRunInfo) => void
  'subagent/end': (info: DshSubagentRunEndInfo) => void
  'approval/request': (req: DshApprovalRequestEvent, next: () => Promise<DshApprovalOutcome>) => Promise<DshApprovalOutcome>
  'user-questions/request': (request: DshAskUserQuestionRequestEvent, next: () => Promise<DshAskUserQuestionAnswer>) => Promise<DshAskUserQuestionAnswer>
  'tools/pre-execute': (exec: DshToolExecution, next: () => Promise<DshPreToolDecision>) => Promise<DshPreToolDecision>
  'tools/result': (exec: DshToolExecution, result: unknown) => unknown
  'schedule/changed': () => void
}

export interface DshHostContext {
  on<K extends keyof DshHostEventMap>(event: K, listener: DshHostEventMap[K], options?: DshHostListenerOptions): () => void
  readonly sessionController: DshSessionController
  readonly sessions: DshSessions
  readonly agents: DshAgents
  readonly llm: DshLlm
  readonly sessionQuery?: DshSessionQuery
  readonly sessionPersistence?: DshSessionPersistence
  readonly sessionProjections?: DshSessionProjections
  readonly modelController?: DshModelController
  readonly agentPresets?: DshAgentPresets
  readonly agentDefaultModel?: DshAgentDefaultModel
  readonly sandboxPolicy?: DshSandboxPolicy
  readonly permissionPresets?: DshPermissionPresets
  readonly approval?: DshApproval
  readonly userQuestions?: DshUserQuestions
  readonly jobs?: DshJobs
  readonly subagents?: DshSubagents
  readonly attachments?: DshAttachments
  readonly compaction?: DshCompaction
  readonly commands?: DshCommands
  readonly workspaceRegistry?: DshWorkspaceRegistry
  readonly schedule?: DshScheduleService
  /** Current Session directory service (optional host capability). */
  readonly workingDirectory?: { get(session: DshSession): string }
}
