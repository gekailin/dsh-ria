// Declarative Chat intents, read-only Resolve inputs, Resolved*Plan shapes and the
// unified binary GateOutcome. This module is pure types plus deterministic helpers;
// it never imports runtime orchestration or SQLite internals.

import type {
  ExecutorCapabilities,
  ExecutorInteractionRequest,
  InteractionResolution,
  ProbeOptions,
  ProbeResult,
  SessionSnapshot,
} from '../../executor/types.ts'
import type { ReadonlyRiaStorage } from '../../storage/storage.ts'
import type {
  AttachmentRef,
  BlockerCode,
  CognitionEventDraft,
  CognitionKind,
  CognitionScope,
  CognitionStatus,
  DispatchSpec,
  Executor,
  ExecutorMode,
  ExecutorTagUpdate,
  ModelRef,
  PlanItem,
  PlanStatus,
  RiaSettings,
  SandboxMode,
  ScheduleTiming,
  Ticket,
  TicketResolution,
  TicketStatus,
  TicketUpdatePatch,
  Workspace,
  WorkspaceKind,
} from '../../storage/types.ts'
import type { HostSchedulePort, P6ProbeState, P6Selection, P6SelectionInput } from '../ports.ts'
import type { ResolveExecutorDecision } from './resolve-executor.ts'

// ---------------------------------------------------------------------------
// Shared primitive shapes
// ---------------------------------------------------------------------------

export type IdCollection = readonly string[] | ReadonlySet<string>

export function hasId(collection: IdCollection | undefined | null, id: string): boolean {
  if (collection === undefined || collection === null) return false
  if (Array.isArray(collection)) return (collection as readonly string[]).includes(id)
  return (collection as ReadonlySet<string>).has(id)
}

export function idList(collection: IdCollection | undefined | null): string[] {
  if (collection === undefined || collection === null) return []
  if (Array.isArray(collection)) return [...(collection as readonly string[])]
  return [...(collection as ReadonlySet<string>)]
}

export interface ResolvedOptionReply {
  label: string
  text: string
  sourceTurn: number
}

export interface PendingWorkspaceDraft {
  /** Chat turn on which this draft was presented via need_user_confirm. */
  sourceTurn: number
  tool: 'ria_chat_tickets' | 'ria_chat_scope'
  workspaceId: string
  name: string
  driverId: string
  cwd: string
  kind: WorkspaceKind
  executorTitle: string | null
  sandboxMode: SandboxMode | null
  accessMode: 'read' | 'write' | null
}

export interface PendingConfirmationContext {
  sourceTurn: number
  tool: ChatToolName
  reason: string
  question?: string
  options?: readonly string[]
  candidates?: readonly string[]
  workspaceDrafts?: readonly PendingWorkspaceDraft[]
}

export interface ResolvedConfirmationReply {
  kind: 'option' | 'affirmative' | 'sandbox_choice'
  label?: string
  text: string
  sandboxMode?: SandboxMode
  sourceTurn: number
}

/** Maximum Chat turn span a pending confirmation or workspace draft stays active (zero timers). */
export const MAX_PENDING_CONFIRMATION_TURN_SPAN = 4

export function isPendingConfirmationFresh(
  pending: PendingConfirmationContext | null | undefined,
  activeTurn: number,
): pending is PendingConfirmationContext {
  if (pending === undefined || pending === null) return false
  if (activeTurn <= 0) return true
  if (activeTurn < pending.sourceTurn) return false
  return activeTurn - pending.sourceTurn <= MAX_PENDING_CONFIRMATION_TURN_SPAN
}

export function activePendingConfirmation(snapshot: RecentUserSnapshot): PendingConfirmationContext | null {
  const pending = snapshot.pendingConfirmation ?? null
  if (!isPendingConfirmationFresh(pending, snapshot.activeTurn)) return null
  if (snapshot.activeTurn > 0 && pending.sourceTurn >= snapshot.activeTurn) return null
  return pending
}

export function activePendingWorkspaceDrafts(
  snapshot: RecentUserSnapshot,
  options: { allowSameTurn?: boolean } = {},
): readonly PendingWorkspaceDraft[] {
  const raw = snapshot.pendingWorkspaceDrafts ?? snapshot.pendingConfirmation?.workspaceDrafts ?? []
  if (raw.length === 0) return []
  const activeTurn = snapshot.activeTurn
  return raw.filter(draft => {
    if (activeTurn <= 0) return true
    if (activeTurn < draft.sourceTurn) return false
    if (activeTurn - draft.sourceTurn > MAX_PENDING_CONFIRMATION_TURN_SPAN) return false
    return options.allowSameTurn === true ? draft.sourceTurn <= activeTurn : draft.sourceTurn < activeTurn
  })
}

const CONFIRMATION_NEGATION_RE = /不同意|不确认|不要|不批准|拒绝|取消|暂不|先不|算了|否\b|别建|不新建|不改|cancel|reject|deny|abort|\bno\b/i
const AFFIRMATIVE_SHORT_RE = /^(?:(?:好的?|行|可以|同意|确认|同意授权|批准|通过|没问题|就这样|就按这个|按这个来|按上述(?:要求|方案)?(?:执行|追加|处理|办理)?|是的?|嗯|ok|okay|yes|confirm|confirmed|approve|approved|go\s+ahead)[，,。.!！\s]*)+$/i
const AFFIRMATIVE_PREFIX_RE = /^(?:确认|同意|同意授权|批准|允许|可以|就用|用这个|用新的临时工作区|用临时工作区|按上述|是的?|confirm|approve|yes)/i
const ASSISTANT_PROMPT_CUE_RE = /[?？]|是否|请(?:确认|回复|选择|告知)|需要你(?:先)?确认|选择|选项|沙箱|read-only|workspace-write|授权/i

export function extractSandboxModeChoice(text: string): SandboxMode | null {
  const trimmed = text.trim()
  if (trimmed.length === 0 || CONFIRMATION_NEGATION_RE.test(trimmed)) return null
  const hasDanger = /danger-full-access|完全访问/i.test(trimmed)
  const hasWrite = /workspace-write/i.test(trimmed)
  const hasReadOnly = /read-only|只读/i.test(trimmed)
  const count = (hasDanger ? 1 : 0) + (hasWrite ? 1 : 0) + (hasReadOnly ? 1 : 0)
  if (count !== 1) return null
  if (hasDanger) return 'danger-full-access'
  if (hasWrite) return 'workspace-write'
  return 'read-only'
}

export function resolveConfirmationReply(snapshot: RecentUserSnapshot): ResolvedConfirmationReply | null {
  const option = resolvePreviousOptionReply(snapshot)
  if (option !== null) {
    const sandboxMode = extractSandboxModeChoice(option.text)
    return {
      kind: 'option',
      label: option.label,
      text: option.text,
      ...(sandboxMode === null ? {} : { sandboxMode }),
      sourceTurn: option.sourceTurn,
    }
  }
  const messages = snapshot.currentTurnHumanMessages
    ?? snapshot.messages.filter(message => message.turn === snapshot.activeTurn)
  const latest = [...messages].reverse().find(message => message.text.trim().length > 0)
  if (latest === undefined) return null
  const reply = latest.text.trim()
  if (reply.length === 0 || reply.length > 120 || CONFIRMATION_NEGATION_RE.test(reply)) return null

  const pending = activePendingConfirmation(snapshot)
  let sourceTurn: number | null = pending?.sourceTurn ?? null
  if (sourceTurn === null) {
    const loggedCurrent = snapshot.messages.filter(message =>
      message.turn === snapshot.activeTurn && message.text.trim().length > 0)
    const latestLogged = [...loggedCurrent].reverse().find(message => message.text === latest.text)
      ?? loggedCurrent[loggedCurrent.length - 1]
    const cutoffSeq = latestLogged !== undefined && latestLogged.seq > 0 ? latestLogged.seq : null
    const assistants = (snapshot.recentAssistantMessages ?? [])
      .filter(message =>
        message.turn < snapshot.activeTurn
        && (cutoffSeq === null || message.seq < cutoffSeq)
        && message.text.trim().length > 0)
      .sort((left, right) => left.seq - right.seq)
    const assistant = assistants[assistants.length - 1]
    if (assistant !== undefined && ASSISTANT_PROMPT_CUE_RE.test(assistant.text)) {
      sourceTurn = assistant.turn
    }
  }
  if (sourceTurn === null) return null

  const sandboxChoice = extractSandboxModeChoice(reply)
  if (sandboxChoice !== null && reply.length <= 80) {
    return {
      kind: 'sandbox_choice',
      text: reply,
      sandboxMode: sandboxChoice,
      sourceTurn,
    }
  }
  if (AFFIRMATIVE_SHORT_RE.test(reply) || (reply.length <= 60 && AFFIRMATIVE_PREFIX_RE.test(reply))) {
    return {
      kind: 'affirmative',
      text: reply,
      sourceTurn,
    }
  }
  return null
}

function requestedOptionLabel(reply: string): string | null {
  const stripped = reply.trim()
    .replace(/[。.!！\s]+$/g, '')
    .replace(/^(?:请)?(?:选择|选|第)\s*/u, '')
    .replace(/^选项\s*/u, '')
    .replace(/\s*(?:个|项|号)$/u, '')
  if (/^[A-Za-z]$/.test(stripped)) return stripped.toUpperCase()
  if (/^[1-9]\d?$/.test(stripped)) return stripped
  return null
}

function parseAssistantOptions(text: string): Map<string, string[]> {
  const options = new Map<string, string[]>()
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
      .replace(/^(?:[-*•]\s*)/, '')
      .replace(/\*\*|__|\x60/g, '')
    if (line.length === 0 || line.length > 2000) continue
    const match = /^(?:[-*•]\s*)?(?:[（(]\s*([A-Za-z]|\d{1,2})\s*[)）]|([A-Za-z]|\d{1,2})\s*[.、:：)）]|([A-Za-z])\s+)\s*(.+)$/.exec(line)
    if (match === null) continue
    const label = (match[1] ?? match[2] ?? match[3] ?? '').toUpperCase()
    const optionText = (match[4] ?? '').trim()
    if (label.length === 0 || optionText.length === 0) continue
    const values = options.get(label) ?? []
    values.push(optionText.slice(0, 500))
    options.set(label, values)
  }
  return options
}

/**
 * Deterministically resolve a short user reply (A/B/1/选A or the literal option
 * text) against options shown in the previous assistant message. Duplicate or
 * ambiguous labels return null so the Gate can ask the user to restate.
 */
export function resolveOptionReplyFromAssistant(assistantText: string, userReply: string): ResolvedOptionReply | null {
  const reply = userReply.trim()
  if (reply.length === 0 || reply.length > 40) return null
  const options = parseAssistantOptions(assistantText)
  if (options.size === 0) return null
  for (const [label, values] of options) {
    if (values.length === 1 && values[0] === reply) {
      return { label, text: values[0] ?? reply, sourceTurn: 0 }
    }
  }
  const label = requestedOptionLabel(reply)
  if (label === null) return null
  const values = options.get(label)
  if (values === undefined || values.length !== 1) return null
  return { label, text: values[0] ?? '', sourceTurn: 0 }
}

export function resolvePreviousOptionReply(snapshot: RecentUserSnapshot): ResolvedOptionReply | null {
  const messages = snapshot.currentTurnHumanMessages
    ?? snapshot.messages.filter(message => message.turn === snapshot.activeTurn)
  const latest = [...messages].reverse().find(message => message.text.trim().length > 0)
  if (latest === undefined) return null
  const loggedCurrent = snapshot.messages.filter(message =>
    message.turn === snapshot.activeTurn && message.text.trim().length > 0)
  const latestLogged = [...loggedCurrent].reverse().find(message => message.text === latest.text)
    ?? loggedCurrent[loggedCurrent.length - 1]
  const cutoffSeq = latestLogged !== undefined && latestLogged.seq > 0 ? latestLogged.seq : null
  const assistants = (snapshot.recentAssistantMessages ?? [])
    .filter(message =>
      message.turn < snapshot.activeTurn
      && (cutoffSeq === null || message.seq < cutoffSeq)
      && message.text.trim().length > 0)
    .sort((left, right) => left.seq - right.seq)
  const assistant = assistants[assistants.length - 1]
  if (assistant === undefined) return null
  const match = resolveOptionReplyFromAssistant(assistant.text, latest.text)
  return match === null ? null : { ...match, sourceTurn: assistant.turn }
}

export interface RecentUserMessage {
  seq: number
  turn: number
  at: number
  channel: 'web' | 'wechat' | 'qq' | 'board'
  text: string
  attachments?: AttachmentRef[]
  /**
   * Trusted host-side origin for human input that did not arrive as a regular
   * user/message. Currently only ask_user_question answers use this marker.
   */
  origin?: 'question_answer'
}

/** Recent Chat assistant output, used only to resolve references to options it offered. */
export interface RecentAssistantMessage {
  seq: number
  turn: number
  at: number
  text: string
}

/**
 * Snapshot of the Chat-side RecentUserBuffer plus the turn-scoped causal wake sets
 * and DSH scheduler turn flags. All sets may be provided as arrays or Sets.
 */
export interface RecentUserSnapshot {
  /** Recent real human messages, oldest first (bounded by the Chat buffer). */
  messages: readonly RecentUserMessage[]
  /** Recent assistant messages, oldest first (bounded; never human authorization). */
  recentAssistantMessages?: readonly RecentAssistantMessage[]
  /** Most recent unresolved need_user_confirm context from a prior turn (turn-bounded, zero timers). */
  pendingConfirmation?: PendingConfirmationContext | null
  /** Pending new-workspace confirmation drafts cached across turns so workspaceId stays stable. */
  pendingWorkspaceDrafts?: readonly PendingWorkspaceDraft[]
  /** True once the current Chat turn called ria_chat_forward, even if it failed. */
  forwardAttemptedThisTurn?: boolean
  /** Current Chat turn number. */
  activeTurn: number
  /** True only when this turn actually claimed at least one real human message. */
  isHumanTurn: boolean
  /** Plan ids derived from this turn's actually claimed messages (monotonic union within the turn). */
  activeTurnWakePlanIds: IdCollection
  /** Ticket ids derived from this turn's actually claimed messages (monotonic union within the turn). */
  activeTurnWakeTicketIds: IdCollection
  /** Per-turn context_assist reservation set (one per ticket per Chat turn). */
  usedContextAssistTicketIds: IdCollection
  /**
   * Current-turn real human messages. When omitted, callers fall back to messages
   * whose turn === activeTurn; earlier-turn confirmations must never satisfy a
   * same-turn interrupt confirmation requirement.
   */
  currentTurnHumanMessages?: readonly RecentUserMessage[]
  /** DSH native periodic scheduler turn (source.kind === 'schedule' && not [SCHEDULE CHANGE]). */
  isScheduleTurn?: boolean
  /** True when the scheduler turn is a [SCHEDULE CHANGE] system notice. */
  isScheduleChange?: boolean
  /** Optional runtime-memory activeVerdicts ticket ids (for context_assist level 1). */
  activeVerdictTicketIds?: IdCollection
}

// ---------------------------------------------------------------------------
// Resolve environment ports (all read-only; no runtime import)
// ---------------------------------------------------------------------------

export interface ResolveModelEntry {
  provider: string
  model: string
  label?: string
  reasoningEfforts?: readonly string[]
}

export interface ResolvePresetEntry {
  id: string
  name?: string
  description?: string
  isDefault?: boolean
}

export interface ResolveSessionOpsSupport {
  updateSession?: boolean
  compact?: boolean
  archive?: boolean
  answerContinuedQuestion?: boolean
}

/** Structural read-only projection of one ExecutorDriver. */
export interface ResolveDriverPort {
  readonly driverId: string
  readonly capabilities: ExecutorCapabilities
  listSessions(): Promise<readonly SessionSnapshot[]>
  listModels?(): Promise<readonly ResolveModelEntry[]>
  listPresets?(): Promise<readonly ResolvePresetEntry[]>
  probe?(executorId: string, opts?: ProbeOptions): Promise<ProbeResult>
  probeWorkspaceHead?(cwd: string): Promise<string | null>
  supportsSessionOps?: ResolveSessionOpsSupport
}

export interface HostWorkspaceCandidate {
  workspaceId?: string
  name?: string
  driverId?: string
  cwd: string
}

export interface PendingInteractionSummary {
  requestId: string
  kind: 'approval' | 'question'
  executorId: string
  executorTitle?: string
  ticketId?: string | null
  toolName?: string
  callId?: string
  question?: string
  questions?: ReadonlyArray<{ id?: string; question: string }>
  createdAt?: number
}

/** Everything Resolve/Gate may read. None of these methods may mutate storage or disk. */
export interface ResolveEnvironment {
  getDriver(driverId: string): ResolveDriverPort | undefined
  listDriverIds(): readonly string[]
  /** Unique host workspace lookup by path hint (for create_executor preflight). */
  resolveHostWorkspace?(hint: string): Promise<HostWorkspaceCandidate | null> | HostWorkspaceCandidate | null
  /** DSH native schedule port; presence (and create) gates one-shot schedule Plans. */
  hostSchedule?: HostSchedulePort
  /** Current Ria process boot id, needed to arm on_boot triggers. */
  currentBootId?: string
  /** Whether a driver is currently online (for on_driver_ready validation). */
  isDriverOnline?(driverId: string): boolean
  /** Root for scratch workspace paths. */
  riaRoot?: string
  /** Pending in-memory approval/question slots for ria_chat_respond resolution. */
  listPendingInteractions?(): readonly PendingInteractionSummary[]
  /** Host-wide or per-driver model catalog for memory rule model validation. */
  listModels?(driverId?: string): Promise<readonly ResolveModelEntry[]> | readonly ResolveModelEntry[]
  /** Optional id allocator for planId / workspaceId / cognitionId preallocation. */
  allocateId?(prefix: string): string
  /** Chat session id (used to reject forwarding to an internal role session). */
  chatSessionId?: string | null
}

// ---------------------------------------------------------------------------
// Declarative Chat intents (8 core orthogonal tools + 1 session-ops write tool)
// ---------------------------------------------------------------------------

export type ChatToolName =
  | 'ria_chat_query'
  | 'ria_chat_scope'
  | 'ria_chat_plan'
  | 'ria_chat_tickets'
  | 'ria_chat_stop'
  | 'ria_chat_forward'
  | 'ria_chat_respond'
  | 'ria_chat_memory'
  | 'ria_chat_session'

export interface RiaQueryRequest {
  view: 'workspaces' | 'sessions' | 'tickets' | 'topics' | 'plans' | 'cognitions'
  filter?: Record<string, unknown>
  limit?: number
  includeReply?: boolean
  includeLog?: boolean
  /** Tickets default to compact in Chat; pass false to retrieve full goal/notes/attempts. */
  compact?: boolean
}

export interface RiaChatQueryIntent {
  tool: 'ria_chat_query'
  queries: RiaQueryRequest[]
}

export interface ScopeOpIntent {
  action: 'takeover' | 'observe' | 'unfollow' | 'set_observe_auto_approve' | 'create_executor'
  targetType?: 'all_workspaces' | 'workspaces' | 'sessions' | 'auto'
  targets?: string[]
  forceRecon?: boolean
  enabled?: boolean
  workspaceHint?: string
  driverHint?: string
  title?: string
  presetHint?: string
  preset?: string
  posTags?: string[]
  negTags?: string[]
  modelHint?: string
  model?: ModelRef
  sandboxMode?: SandboxMode
  mode?: 'dispatch' | 'observe'
}

export interface RiaChatScopeIntent {
  tool: 'ria_chat_scope'
  ops: ScopeOpIntent[]
  chatContext?: string
}

export interface PlanTriggerIntent {
  kind: 'schedule' | 'on_boot' | 'on_tickets' | 'on_driver_ready'
  timing?: ScheduleTiming
  watchTicketHints?: string[]
  mode?: 'all' | 'any'
  match?: 'done' | 'terminal'
  condition?: string
  driverHint?: string
}

export interface PlanOpIntent {
  action: 'create' | 'update' | 'set_status' | 'set_trigger' | 'clear_trigger'
  planId?: string
  topicTitle?: string
  notes?: string
  status?: PlanStatus | 'done' | 'cancelled'
  reason?: string
  trigger?: PlanTriggerIntent
  /** Optional structured hint that the notes contain high-risk session ops. */
  highRiskSessionOps?: boolean
}

export interface RiaChatPlanIntent {
  tool: 'ria_chat_plan'
  ops: PlanOpIntent[]
  chatContext?: string
}

export interface TicketCreateIntent {
  goal: string
  acceptance?: string
  workspaceHint?: string
  executorHint?: string
  /**
   * Explicitly create a dedicated executor for this ticket instead of reusing
   * the current dispatch pool. This is the single-action path for
   * "create a new executor and dispatch this task immediately".
   */
  newExecutor?: NewExecutorIntent
  followsHint?: string
  planId?: string
  attachments?: AttachmentRef[]
}

export interface NewExecutorIntent {
  title?: string
  preset?: string
  model?: ModelRef
  sandboxMode?: SandboxMode
}

export interface TicketUpdateIntentPatch extends TicketUpdatePatch {
  executorHint?: string
}

export interface TicketActionIntent {
  action: 'update' | 'steer' | 'cancel' | 'reopen' | 'mark_reviewed'
  ticketId: string
  kind?: 'user' | 'context_assist'
  message?: string
  reason?: string
  patch?: TicketUpdateIntentPatch
  retryNote?: string | null
  preferredExecutorId?: string | null
  /** Optional explicit access mode for update patches. */
  accessMode?: 'read' | 'write'
  attachments?: AttachmentRef[]
  follows?: string[]
}

export interface RiaChatTicketsIntent {
  tool: 'ria_chat_tickets'
  create?: TicketCreateIntent[]
  actions?: TicketActionIntent[]
  chatContext?: string
}

export interface RiaChatStopIntent {
  tool: 'ria_chat_stop'
  mode: 'pause' | 'cancel'
  scope: 'ticket' | 'executor' | 'workspace' | 'all'
  target?: string
  includeQueued?: boolean
  reason?: string
  chatContext?: string
}

export interface RiaChatForwardIntent {
  tool: 'ria_chat_forward'
  target: string
  content: string
  attachments?: AttachmentRef[]
  chatContext?: string
}

export interface RespondItemIntent {
  targetHint?: string
  kind?: 'approval' | 'question' | 'continued_question'
  decision?: 'allow_once' | 'reject'
  answers?: unknown
  note?: string
}

export interface RiaChatRespondIntent {
  tool: 'ria_chat_respond'
  responses: RespondItemIntent[]
  chatContext?: string
}

export interface MemoryUpsertIntent {
  action: 'upsert'
  scopeHint?: 'global' | 'user' | string
  kind?: CognitionKind
  cognitionId?: string
  important?: boolean
  title: string
  body: string
  reason?: string
  replacesHint?: string
}

export interface MemoryMergeIntent {
  action: 'merge'
  mergedFromIds: string[]
  cognitionId?: string
  scopeHint?: 'global' | 'user' | string
  kind?: CognitionKind
  important?: boolean
  title: string
  body: string
  reason?: string
}

export interface MemoryApproveDraftIntent {
  action: 'approve_draft'
  targetHint: string
  important?: boolean
  editedTitle?: string
  editedBody?: string
  reason?: string
}

export interface MemoryRetireIntent {
  action: 'retire'
  targetHint: string
  reason?: string
}

export type MemoryOpIntent = MemoryUpsertIntent | MemoryMergeIntent | MemoryApproveDraftIntent | MemoryRetireIntent

export interface RiaChatMemoryIntent {
  tool: 'ria_chat_memory'
  ops: MemoryOpIntent[]
  chatContext?: string
}

export interface SessionOpIntent {
  action: 'update' | 'compact' | 'archive'
  target: string
  title?: string
  modelHint?: string
  model?: ModelRef
  sandboxMode?: SandboxMode
  permission?: string
  /** Requesting a preset change on an existing session is always rejected. */
  preset?: string
  presetHint?: string
  planId?: string
  reason?: string
}

export interface RiaChatSessionIntent {
  tool: 'ria_chat_session'
  ops: SessionOpIntent[]
  chatContext?: string
}

export type ChatToolIntent =
  | RiaChatQueryIntent
  | RiaChatScopeIntent
  | RiaChatPlanIntent
  | RiaChatTicketsIntent
  | RiaChatStopIntent
  | RiaChatForwardIntent
  | RiaChatRespondIntent
  | RiaChatMemoryIntent
  | RiaChatSessionIntent

// ---------------------------------------------------------------------------
// GateOutcome (unified binary return)
// ---------------------------------------------------------------------------

export type GateRejectCode = 'invalid_intent' | 'need_user_confirm' | 'executor_busy' | 'already_decided'

export interface GateRejectDetails {
  ok: false
  code: GateRejectCode
  reason: string
  question?: string
  options?: string[]
  candidates?: string[]
  runningTicketId?: string
  winner?: string
  outcome?: InteractionResolution
  /** Internal: fixed new-workspace drafts presented by this need_user_confirm for next-turn reuse. */
  pendingWorkspaceDrafts?: PendingWorkspaceDraft[]
}

export interface GateApprove<T> {
  ok: true
  resolvedPlan: T
}

export type GateOutcome<T> = GateApprove<T> | GateRejectDetails

export function approve<T>(resolvedPlan: T): GateApprove<T> {
  return { ok: true, resolvedPlan }
}

export function reject(details: Omit<GateRejectDetails, 'ok'>): GateRejectDetails {
  return { ok: false, ...details }
}

// ---------------------------------------------------------------------------
// Read-time precondition summary shared by every Resolved*Plan
// ---------------------------------------------------------------------------

export interface ExpectedExecutorSnapshot {
  /** Optional id echo; the Map key is authoritative. */
  executorId?: string
  /** false means no executors row was expected to exist (unmanaged host session). Defaults to true. */
  present?: boolean
  mode: ExecutorMode
  archived: boolean
  driverId: string
  cwd: string
  sandboxMode: SandboxMode | null
  title?: string
  permissionPreset?: string | null
  createdBy?: 'user' | 'ria'
  model?: ModelRef | null
}

export interface ExpectedWorkspaceLocator {
  workspaceId: string | null
  driverId: string
  cwd: string
  exists: boolean
  name?: string
}

export interface ResolvedPreconditions {
  expectedTicketVersions: Record<string, number>
  /** Running user-steer targets verified by status=running + executorId (tolerates intermediate version ticks). */
  expectedRunningSteerTargets?: Record<string, string>
  expectedCognitionVersions: Record<string, number>
  expectedPlanUpdatedAt: Record<string, number>
  expectedExecutorSnapshots: Map<string, ExpectedExecutorSnapshot>
  expectedWorkspaceLocators: ExpectedWorkspaceLocator[]
}

export function emptyPreconditions(): ResolvedPreconditions {
  return {
    expectedTicketVersions: {},
    expectedRunningSteerTargets: {},
    expectedCognitionVersions: {},
    expectedPlanUpdatedAt: {},
    expectedExecutorSnapshots: new Map(),
    expectedWorkspaceLocators: [],
  }
}

export function clonePreconditions(input: ResolvedPreconditions): ResolvedPreconditions {
  return {
    expectedTicketVersions: { ...input.expectedTicketVersions },
    expectedRunningSteerTargets: { ...(input.expectedRunningSteerTargets ?? {}) },
    expectedCognitionVersions: { ...input.expectedCognitionVersions },
    expectedPlanUpdatedAt: { ...input.expectedPlanUpdatedAt },
    expectedExecutorSnapshots: new Map(input.expectedExecutorSnapshots),
    expectedWorkspaceLocators: input.expectedWorkspaceLocators.map(item => ({ ...item })),
  }
}

export function mergePreconditions(target: ResolvedPreconditions, source: ResolvedPreconditions): ResolvedPreconditions {
  Object.assign(target.expectedTicketVersions, source.expectedTicketVersions)
  if (source.expectedRunningSteerTargets !== undefined) {
    target.expectedRunningSteerTargets = {
      ...(target.expectedRunningSteerTargets ?? {}),
      ...source.expectedRunningSteerTargets,
    }
  }
  Object.assign(target.expectedCognitionVersions, source.expectedCognitionVersions)
  Object.assign(target.expectedPlanUpdatedAt, source.expectedPlanUpdatedAt)
  for (const [id, snap] of source.expectedExecutorSnapshots) target.expectedExecutorSnapshots.set(id, snap)
  for (const locator of source.expectedWorkspaceLocators) {
    const index = target.expectedWorkspaceLocators.findIndex(item =>
      item.driverId === locator.driverId && item.cwd === locator.cwd
    )
    if (index >= 0) target.expectedWorkspaceLocators[index] = { ...locator }
    else target.expectedWorkspaceLocators.push({ ...locator })
  }
  return target
}

/**
 * Runtime-side read-time precondition verification. Coordinators call this inside
 * the synchronous write transaction (or immediately before applying) and convert a
 * non-null result into the whole-batch need_user_confirm rejection. It never writes.
 */
export function verifyResolvedPreconditions(
  storage: ReadonlyRiaStorage,
  plan: ResolvedPreconditions,
): GateRejectDetails | null {
  for (const [ticketId, expected] of Object.entries(plan.expectedTicketVersions)) {
    const ticket = storage.getTicket(ticketId)
    if (ticket === null) {
      return reject({ code: 'need_user_confirm', reason: `工单 ${ticketId} 已不存在，计划已过期，请重新确认`, candidates: [ticketId] })
    }
    if (ticket.version !== expected) {
      return reject({
        code: 'need_user_confirm',
        reason: `工单 ${ticketId} 在裁决期间已变更（读时版本 ${expected}，当前版本 ${ticket.version}），整批未执行，请重新确认`,
        candidates: [ticketId],
      })
    }
  }
  for (const [ticketId, expectedExecutorId] of Object.entries(plan.expectedRunningSteerTargets ?? {})) {
    const ticket = storage.getTicket(ticketId)
    if (ticket === null) {
      return reject({ code: 'need_user_confirm', reason: `工单 ${ticketId} 已不存在，计划已过期，请重新确认`, candidates: [ticketId] })
    }
    if (ticket.status !== 'running') {
      return reject({
        code: 'need_user_confirm',
        reason: `工单 ${ticketId} 在裁决期间已不再处于 running（当前状态 ${ticket.status}），整批未执行，请重新确认`,
        candidates: [ticketId],
      })
    }
    if (ticket.executorId !== expectedExecutorId) {
      return reject({
        code: 'need_user_confirm',
        reason: `工单 ${ticketId} 的绑定执行者在裁决期间已变更（读时 ${expectedExecutorId}，当前 ${ticket.executorId ?? '无'}），整批未执行，请重新确认`,
        candidates: [ticketId],
      })
    }
  }
  for (const [cognitionId, expected] of Object.entries(plan.expectedCognitionVersions)) {
    const cognition = storage.getCognition(cognitionId)
    if (expected === 0) {
      if (cognition !== null) {
        return reject({
          code: 'need_user_confirm',
          reason: `新记忆编号 ${cognitionId} 在裁决期间已被占用，整批未执行，请重新确认`,
          candidates: [cognitionId],
        })
      }
      continue
    }
    if (cognition === null) {
      return reject({ code: 'need_user_confirm', reason: `记忆 ${cognitionId} 已不存在，请重新确认`, candidates: [cognitionId] })
    }
    if (cognition.version !== expected) {
      return reject({
        code: 'need_user_confirm',
        reason: `记忆 ${cognitionId} 在裁决期间已变更（读时版本 ${expected}，当前版本 ${cognition.version}），整批未执行，请重新确认`,
        candidates: [cognitionId],
      })
    }
  }
  for (const [planId, expectedUpdatedAt] of Object.entries(plan.expectedPlanUpdatedAt)) {
    const item = storage.getPlan(planId)
    if (item === null) {
      return reject({ code: 'need_user_confirm', reason: `计划 ${planId} 已不存在，请重新确认`, candidates: [planId] })
    }
    if (item.updatedAt !== expectedUpdatedAt) {
      return reject({
        code: 'need_user_confirm',
        reason: `计划 ${planId} 在裁决期间已变更（读时 updatedAt ${expectedUpdatedAt}，当前 ${item.updatedAt}），整批未执行，请重新确认`,
        candidates: [planId],
      })
    }
  }
  for (const [executorId, snap] of plan.expectedExecutorSnapshots) {
    const executor = storage.getExecutor(executorId)
    if (snap.present === false) {
      if (executor !== null) {
        return reject({
          code: 'need_user_confirm',
          reason: `会话 ${executorId} 在裁决期间已纳管，状态发生变化，整批未执行，请重新确认`,
          candidates: [executorId],
        })
      }
      continue
    }
    if (executor === null) {
      return reject({ code: 'need_user_confirm', reason: `会话 ${executorId} 已不存在，请重新确认`, candidates: [executorId] })
    }
    if (
      executor.mode !== snap.mode
      || executor.archived !== snap.archived
      || executor.driverId !== snap.driverId
      || executor.cwd !== snap.cwd
      || executor.sandboxMode !== snap.sandboxMode
    ) {
      return reject({
        code: 'need_user_confirm',
        reason: `会话 ${executorId} 在裁决期间状态已漂移（纳管模式/归档/驱动/工作区/沙箱不一致），整批未执行，请重新确认`,
        candidates: [executorId],
      })
    }
  }
  for (const locator of plan.expectedWorkspaceLocators) {
    const workspace = storage.getWorkspaceByLocator(locator.driverId, locator.cwd)
    if (locator.exists === false) {
      if (workspace !== null) {
        return reject({
          code: 'need_user_confirm',
          reason: `工作区 ${locator.cwd} 在裁决期间已纳管，整批未执行，请重新确认`,
          candidates: [workspace.workspaceId],
        })
      }
      continue
    }
    if (workspace === null) {
      return reject({
        code: 'need_user_confirm',
        reason: `工作区 ${locator.cwd} 已不存在，整批未执行，请重新确认`,
      })
    }
    if (locator.workspaceId !== null && workspace.workspaceId !== locator.workspaceId) {
      return reject({
        code: 'need_user_confirm',
        reason: `工作区 ${locator.cwd} 的标识在裁决期间已变更，整批未执行，请重新确认`,
        candidates: [workspace.workspaceId],
      })
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Phase A (single no-session LLM call for ticket creation) ports
// ---------------------------------------------------------------------------

export interface PhaseACognitionEntry {
  cognitionId: string
  scope: CognitionScope
  kind: CognitionKind
  title: string
  body: string
  important: boolean
}

export interface PhaseAExecutorProfile {
  executorId: string
  title: string
  mode: ExecutorMode
  createdBy: 'user' | 'ria'
  sandboxMode: SandboxMode | null
  permissionPreset: string | null
  posTags: string[]
  negTags: string[]
  tags: string[]
  archived: boolean
  model: ModelRef | null
}

export interface PhaseAWorkspaceProfile {
  workspaceId: string
  name: string
  driverId: string
  cwd: string
  kind: WorkspaceKind
  overview: string | null
  executors: PhaseAExecutorProfile[]
  rules: PhaseACognitionEntry[]
}

export interface PhaseATicketCreate {
  goal: string
  acceptance: string | null
  workspaceHint: string | null
  executorHint: string | null
  newExecutor?: NewExecutorIntent | null
  follows: string[]
  planId: string | null
  attachments: AttachmentRef[]
}

export interface PhaseASettingsSummary {
  observeAutoApprove: boolean
  contextAssist: boolean
  allowHighRiskSessionOps: boolean
}

export interface PhaseAConcurrentWrite {
  ticketId: string
  goal: string
  driverId: string
  workspaceCwd: string
  executorId: string | null
  status: TicketStatus
}

export interface PhaseAInput {
  create: PhaseATicketCreate
  chatContext: string | null
  recentUserMessages: readonly RecentUserMessage[]
  recentAssistantMessages?: readonly RecentAssistantMessage[]
  resolvedOptionReply?: ResolvedOptionReply | null
  resolvedConfirmationReply?: ResolvedConfirmationReply | null
  pendingConfirmation?: PendingConfirmationContext | null
  globalRules: readonly PhaseACognitionEntry[]
  userRules: readonly PhaseACognitionEntry[]
  workspaces: readonly PhaseAWorkspaceProfile[]
  plans: readonly PlanItem[]
  /** Same-repository running write tickets; the only valid basis for concurrentWriteConflict. */
  concurrentWrites: readonly PhaseAConcurrentWrite[]
  drivers: readonly string[]
  scratchRoot: string | null
  settings: PhaseASettingsSummary
}

export type PhaseAWorkspaceDecision =
  | { kind: 'existing'; workspaceId: string }
  | { kind: 'create'; name: string; path: string; driverId?: string }
  | { kind: 'temp'; name?: string }
  | { kind: 'need_user_confirm'; reason: string; options?: string[] }

export interface PhaseAResult {
  workspace: PhaseAWorkspaceDecision
  accessMode: 'read' | 'write'
  acceptance?: string | null
  preferredExecutorId?: string | null
  ruleTargetExecutorId?: string | null
  excludedExecutorIds?: string[]
  dispatchSpec?: DispatchSpec | null
  concurrentWriteConflict: boolean
  topicTitle?: string | null
  planId?: string | null
  follows?: string[]
  /** True when a project rule requires post-ticket wrap-up (archive/compact/restore) and a Plan must wrap this ticket. */
  requiresPlanForWrapUp?: boolean
  requiresPlanReason?: string | null
}

export type PhaseAHandler = (input: PhaseAInput) => Promise<PhaseAResult>

// ---------------------------------------------------------------------------
// Resolved plans
// ---------------------------------------------------------------------------

export interface ResolvedQueryIntent {
  tool: 'ria_chat_query'
  queries: RiaQueryRequest[]
}

export interface ResolvedScopeWorkspace {
  workspaceId: string | null
  driverId: string
  name: string
  cwd: string
  kind: WorkspaceKind
  create: boolean
  draft?: Workspace
}

export interface ResolvedScopeSessionChange {
  executorId: string
  driverId: string
  cwd: string
  title: string
  fromMode: ExecutorMode | null
  toMode: ExecutorMode
  workspaceId: string | null
}

export interface ResolvedScopeCreateExecutor {
  title: string
  driverId: string
  cwd: string
  workspace: ResolvedScopeWorkspace
  preset: string | null
  model: ModelRef | null
  sandboxMode: SandboxMode | null
  mode: 'dispatch' | 'observe'
  posTags: string[]
  negTags: string[]
  ruleTitle: string | null
  ruleBody: string | null
  createSpec: {
    cwd: string
    title: string
    workspaceTitle?: string
    preset?: string
    model?: ModelRef
    sandboxMode?: SandboxMode
  }
}

export interface ResolvedScopeRule {
  title: string
  body: string
  executorId: string | null
  posTags: string[]
  negTags: string[]
}

export interface ResolvedScopeOp {
  action: ScopeOpIntent['action']
  forceRecon: boolean
  sessionChanges: ResolvedScopeSessionChange[]
  workspaceIds: string[]
  observeAutoApprove: boolean | null
  createExecutor: ResolvedScopeCreateExecutor | null
  rule: ResolvedScopeRule | null
}

export interface ResolvedScopePlan extends ResolvedPreconditions {
  ops: ResolvedScopeOp[]
  sessionChanges: ResolvedScopeSessionChange[]
  newWorkspaces: Workspace[]
  createExecutors: ResolvedScopeCreateExecutor[]
  userRules: ResolvedScopeRule[]
  observeAutoApprove: boolean | null
  touchedWorkspaceIds: string[]
  reconWorkspaceLocators: Array<{ driverId: string; cwd: string; force?: boolean }>
  forceRecon: boolean
}

/**
 * A scope operation only needs workspace recon when the session is newly
 * adopted or still has no profile. Pure mode changes of already-profiled
 * sessions stay out of the onboarding path, including when the workspace HEAD
 * drifted.
 */
export function scopeSessionChangeNeedsRecon(
  change: Pick<ResolvedScopeSessionChange, 'fromMode' | 'toMode'>,
  profiledAt: number | null | undefined,
): boolean {
  if (change.toMode === 'unfollowed') return false
  if (change.fromMode === null) return true
  return profiledAt === null
}

/** A persisted workspace needs recon when it has never completed onboarding. */
export function scopeWorkspaceNeedsRecon(
  workspace: Pick<Workspace, 'onboardedAt'> | null | undefined,
): boolean {
  return workspace === null || workspace === undefined || workspace.onboardedAt === null
}

export type ResolvedPlanTrigger =
  | {
      kind: 'schedule'
      timing: ScheduleTiming
      triggerVersion: number
      scheduleId: string | null
      firedAt: number | null
      deliveryMessageId: string | null
      createSchedule: boolean
    }
  | { kind: 'on_boot'; armedBootId: string; firedAt: null }
  | { kind: 'on_tickets'; ticketIds: string[]; mode: 'all' | 'any'; match: 'done' | 'terminal'; condition: string | null; firedAt: null }
  | { kind: 'on_driver_ready'; driverId: string; firedAt: null }

export interface ResolvedPlanScheduleCreate {
  title: string
  prompt: string
  timing: ScheduleTiming
}

export interface ResolvedPlanScheduleEdit {
  scheduleId: string
  action: 'update' | 'delete'
  patch?: { active?: boolean; title?: string; timing?: unknown; prompt?: string }
}

export interface ResolvedPlanOp extends ResolvedPreconditions {
  action: PlanOpIntent['action']
  planId: string
  existingPlan: PlanItem | null
  status: PlanStatus
  finalize: 'done' | 'cancelled' | null
  notes: string
  statusReason: string | null
  trigger: ResolvedPlanTrigger | null
  topicTitle: string | null
  topicId: string | null
  displayTitle: string
  scheduleCreate: ResolvedPlanScheduleCreate | null
  scheduleEdit: ResolvedPlanScheduleEdit | null
  inFlightTicketIds: string[]
  requiresHighRiskOps: boolean
  highRiskReasons: string[]
  requiresHumanTurn: boolean
  actor: 'user' | 'system'
}

export interface ResolvedPlanBatch extends ResolvedPreconditions {
  ops: ResolvedPlanOp[]
  inFlightTicketIds: string[]
}

export type ResolvedWorkspaceChoice =
  | { kind: 'existing'; workspaceId: string; name: string; driverId: string; cwd: string }
  | { kind: 'create'; workspaceId: string; name: string; driverId: string; cwd: string; draft: Workspace }
  | { kind: 'temp'; workspaceId: string; name: string; driverId: string; cwd: string; draft: Workspace }

export interface ResolvedTicketCreate {
  goal: string
  acceptance: string | null
  attachments: AttachmentRef[]
  driverId: string
  workspaceCwd: string
  accessMode: 'read' | 'write'
  follows: string[]
  planId: string | null
  preferredExecutorId: string | null
  dispatchSpec: DispatchSpec | null
  topicTitle: string | null
  workspace: ResolvedWorkspaceChoice
  executorDecision: ResolveExecutorDecision
  observeExecutor: Executor | null
  ruleTargetExecutorId: string | null
  excludedExecutorIds: string[]
  concurrentWriteConflict: boolean
  requiresPlanForWrapUp: boolean
}

export type ResolvedTicketAction =
  | {
      type: 'update'
      ticketId: string
      patch: TicketUpdatePatch
      restore: boolean
      retryNote?: string | null
      reason: string | null
      expectedVersion: number
    }
  | {
      type: 'reopen'
      ticketId: string
      preferredExecutorId: string | null
      retryNote: string | null
      expectedVersion: number
    }
  | { type: 'mark_reviewed'; ticketId: string; reviewedBy: 'user'; expectedVersion: number }
  | { type: 'cancel'; ticketId: string; reason: string | null; expectedVersion: number }
  | {
      type: 'steer'
      ticketId: string
      kind: 'user' | 'context_assist'
      message: string
      targetExecutorId: string
      expectedVersion: number
      interruptAndContinue: boolean
    }

export interface ResolvedBatchPlan extends ResolvedPreconditions {
  creates: ResolvedTicketCreate[]
  actions: ResolvedTicketAction[]
  newWorkspaces: Workspace[]
  observeExecutors: Executor[]
  topicTitle: string | null
  concurrentWriteConflict: boolean
  ruleTargetExecutorId: string | null
  excludedExecutorIds: string[]
  dispatchSpec: DispatchSpec | null
  accessMode: 'read' | 'write' | null
  markReviewedOnly: boolean
}

export type ResolvedStopResolutionKind = 'all' | 'single_ticket' | 'single_executor' | 'explicit_workspace' | 'nearest_workspace'

export interface ResolvedStopTicket {
  ticketId: string
  status: TicketStatus
  executorId: string | null
  planId: string | null
  goal: string
  version: number
  workspaceCwd: string
  driverId: string
}

export interface ResolvedStopWorkspace {
  workspaceId: string | null
  name: string
  driverId: string
  cwd: string
}

export interface ResolvedStopOtherWorkspace {
  workspaceId: string | null
  driverId: string
  cwd: string
  label: string
  runningTicketIds: string[]
  openTicketIds: string[]
}

export interface ResolvedStopPlan extends ResolvedPreconditions {
  mode: 'pause' | 'cancel'
  scope: 'ticket' | 'executor' | 'workspace' | 'all'
  includeQueued: boolean
  reason: string
  resolution: ResolvedStopResolutionKind
  targetWorkspace: ResolvedStopWorkspace | null
  targetTicketIds: string[]
  runningTicketIds: string[]
  openTicketIds: string[]
  abortSessionIds: string[]
  pausePlanIds: string[]
  schedulePauses: Array<{ planId: string; scheduleId: string }>
  armedPlanIds: string[]
  otherRunningWorkspaces: ResolvedStopOtherWorkspace[]
  targetTickets: ResolvedStopTicket[]
}

export interface ResolvedForwardPlan extends ResolvedPreconditions {
  executorId: string
  driverId: string
  cwd: string
  content: string
  attachments: AttachmentRef[]
  enrollObserve: boolean
  observeExecutor: Executor | null
}

export type ResolvedRespondTargetKind = 'approval' | 'question' | 'continued_question'

export interface ResolvedRespondTarget {
  kind: ResolvedRespondTargetKind
  requestId: string | null
  callId: string | null
  ticketId: string | null
  executorId: string
  executorTitle: string | null
  decision: 'allow_once' | 'reject' | null
  answers: unknown
  note: string | null
}

export interface ResolvedRespondPlan extends ResolvedPreconditions {
  responses: ResolvedRespondTarget[]
}

export interface ResolvedCognitionOperation {
  action: MemoryOpIntent['action']
  cognitionIds: string[]
  scope: CognitionScope | null
}

export interface ResolvedCognitionPlan extends ResolvedPreconditions {
  cognitionEvents: CognitionEventDraft[]
  executorTagUpdates: ExecutorTagUpdate[]
  expectedVersions: Record<string, number>
  source: 'user'
  reason: string
  summary: string | null
  operations: ResolvedCognitionOperation[]
}

export interface ResolvedSessionOp extends ResolvedPreconditions {
  action: SessionOpIntent['action']
  executorId: string
  driverId: string
  cwd: string
  title: string | null
  model: ModelRef | null
  sandboxMode: SandboxMode | null
  permission: string | null
  planId: string | null
  reason: string
  highRisk: boolean
  requiresIdle: boolean
  openTicketIds: string[]
  runningTicketIds: string[]
}

export interface ResolvedSessionBatch extends ResolvedPreconditions {
  ops: ResolvedSessionOp[]
}

export type ResolvedToolPlan =
  | ResolvedQueryIntent
  | ResolvedScopePlan
  | ResolvedPlanBatch
  | ResolvedBatchPlan
  | ResolvedStopPlan
  | ResolvedForwardPlan
  | ResolvedRespondPlan
  | ResolvedCognitionPlan
  | ResolvedSessionBatch

// ---------------------------------------------------------------------------
// Binary semantic Gate port
// ---------------------------------------------------------------------------

export interface SemanticTicketSummary {
  ticketId: string
  topicId: string
  status: TicketStatus
  goal: string
  acceptance: string | null
  latestReply: string | null
  resolution: TicketResolution | null
  blockerCode: BlockerCode | null
  blockerMessage: string | null
  planId: string | null
  planNotes: string | null
  workspaceCwd: string
  driverId: string
  accessMode: 'read' | 'write'
  origin: 'ria' | 'observed'
  version: number
  updatedAt: number
}

export interface SemanticExecutorSummary {
  executorId: string
  driverId: string
  title: string
  cwd: string
  mode: ExecutorMode
  sandboxMode: SandboxMode | null
  permissionPreset: string | null
  createdBy: 'user' | 'ria'
  posTags: string[]
  negTags: string[]
  tags: string[]
  archived: boolean
  model: ModelRef | null
}

export interface SemanticRuleSummary {
  cognitionId: string
  scope: CognitionScope
  kind: CognitionKind
  status: CognitionStatus
  important: boolean
  title: string
  body: string
}

export interface SemanticGateEvidence {
  recentUserMessages: readonly RecentUserMessage[]
  recentAssistantMessages: readonly RecentAssistantMessage[]
  resolvedOptionReply?: ResolvedOptionReply | null
  resolvedConfirmationReply?: ResolvedConfirmationReply | null
  pendingConfirmation?: PendingConfirmationContext | null
  currentTurnHumanMessages: readonly RecentUserMessage[]
  activeTopics: ReadonlyArray<{ topicId: string; title: string; updatedAt: number }>
  recentTickets: readonly SemanticTicketSummary[]
  targetTickets: readonly SemanticTicketSummary[]
  targetExecutors: readonly SemanticExecutorSummary[]
  relevantPlans: readonly PlanItem[]
  relevantRules: readonly SemanticRuleSummary[]
  activeTurnWakePlanIds: string[]
  activeTurnWakeTicketIds: string[]
  usedContextAssistTicketIds: string[]
  isScheduleTurn: boolean
  isScheduleChange: boolean
}

export type SemanticGateDecision =
  | { decision: 'approve' }
  | {
      decision: 'reject'
      code?: GateRejectCode
      reason: string
      question?: string
      options?: string[]
      candidates?: string[]
    }

export interface SemanticGateInput {
  tool: ChatToolName
  intent: ChatToolIntent
  resolvedPlan: ResolvedToolPlan
  snapshot: RecentUserSnapshot
  settings: RiaSettings
  evidence: SemanticGateEvidence
}

export interface SemanticGatePort {
  review(input: SemanticGateInput): Promise<SemanticGateDecision>
}

const GATE_REJECT_CODES = new Set<string>(['invalid_intent', 'need_user_confirm', 'executor_busy', 'already_decided'])

export function isGateRejectCode(value: unknown): value is GateRejectCode {
  return typeof value === 'string' && GATE_REJECT_CODES.has(value)
}

/** Validate an untrusted semantic Gate payload; anything malformed fails closed to need_user_confirm. */
export function normalizeSemanticGateDecision(value: unknown): SemanticGateDecision {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { decision: 'reject', code: 'need_user_confirm', reason: '语义 Gate 返回了无效结构' }
  }
  const record = value as Record<string, unknown>
  if (record.decision === 'approve') return { decision: 'approve' }
  if (record.decision === 'reject') {
    const reason = typeof record.reason === 'string' && record.reason.trim().length > 0
      ? record.reason
      : '语义 Gate 拒绝执行'
    const decision: Extract<SemanticGateDecision, { decision: 'reject' }> = {
      decision: 'reject',
      reason,
      code: isGateRejectCode(record.code) ? record.code : 'need_user_confirm',
    }
    if (typeof record.question === 'string') decision.question = record.question
    if (Array.isArray(record.options) && record.options.every(item => typeof item === 'string')) {
      decision.options = [...record.options]
    }
    if (Array.isArray(record.candidates) && record.candidates.every(item => typeof item === 'string')) {
      decision.candidates = [...record.candidates]
    }
    return decision
  }
  return { decision: 'reject', code: 'need_user_confirm', reason: '语义 Gate 未给出 approve/reject 二元结论' }
}

export function semanticGateReject(decision: Extract<SemanticGateDecision, { decision: 'reject' }>): GateRejectDetails {
  return reject({
    code: decision.code ?? 'need_user_confirm',
    reason: decision.reason,
    ...(decision.question !== undefined ? { question: decision.question } : {}),
    ...(decision.options !== undefined ? { options: decision.options } : {}),
    ...(decision.candidates !== undefined ? { candidates: decision.candidates } : {}),
  })
}

export function normalizePhaseAResult(value: unknown): PhaseAResult | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const workspaceRaw = record.workspace
  if (workspaceRaw === null || typeof workspaceRaw !== 'object' || Array.isArray(workspaceRaw)) return null
  const w = workspaceRaw as Record<string, unknown>
  let workspace: PhaseAWorkspaceDecision | null = null
  if (w.kind === 'existing' && typeof w.workspaceId === 'string' && w.workspaceId.trim().length > 0) {
    workspace = { kind: 'existing', workspaceId: w.workspaceId }
  } else if (
    w.kind === 'create'
    && typeof w.name === 'string' && w.name.trim().length > 0
    && typeof w.path === 'string' && w.path.trim().length > 0
  ) {
    workspace = {
      kind: 'create',
      name: w.name,
      path: w.path,
      ...(typeof w.driverId === 'string' && w.driverId.trim().length > 0 ? { driverId: w.driverId } : {}),
    }
  } else if (w.kind === 'temp') {
    workspace = {
      kind: 'temp',
      ...(typeof w.name === 'string' && w.name.trim().length > 0 ? { name: w.name } : {}),
    }
  } else if (w.kind === 'need_user_confirm' && typeof w.reason === 'string' && w.reason.trim().length > 0) {
    const options = Array.isArray(w.options) && w.options.every(item => typeof item === 'string')
      ? [...w.options]
      : undefined
    workspace = { kind: 'need_user_confirm', reason: w.reason, ...(options !== undefined ? { options } : {}) }
  }
  if (workspace === null) return null
  if (record.accessMode !== 'read' && record.accessMode !== 'write') return null
  const result: PhaseAResult = {
    workspace,
    accessMode: record.accessMode,
    concurrentWriteConflict: record.concurrentWriteConflict === true,
  }
  if (typeof record.acceptance === 'string') result.acceptance = record.acceptance
  else if (record.acceptance === null) result.acceptance = null
  if (typeof record.preferredExecutorId === 'string' && record.preferredExecutorId.trim().length > 0) {
    result.preferredExecutorId = record.preferredExecutorId
  } else if (record.preferredExecutorId === null) {
    result.preferredExecutorId = null
  }
  if (typeof record.ruleTargetExecutorId === 'string' && record.ruleTargetExecutorId.trim().length > 0) {
    result.ruleTargetExecutorId = record.ruleTargetExecutorId
  } else if (record.ruleTargetExecutorId === null) {
    result.ruleTargetExecutorId = null
  }
  if (Array.isArray(record.excludedExecutorIds) && record.excludedExecutorIds.every(item => typeof item === 'string')) {
    result.excludedExecutorIds = [...record.excludedExecutorIds]
  }
  if (record.dispatchSpec === null) {
    result.dispatchSpec = null
  } else if (record.dispatchSpec !== null && typeof record.dispatchSpec === 'object' && !Array.isArray(record.dispatchSpec)) {
    const spec = record.dispatchSpec as Record<string, unknown>
    const out: DispatchSpec = {}
    if (typeof spec.preset === 'string' && spec.preset.trim().length > 0) out.preset = spec.preset
    if (typeof spec.title === 'string' && spec.title.trim().length > 0) out.title = spec.title
    if (spec.sandboxMode === 'read-only' || spec.sandboxMode === 'workspace-write' || spec.sandboxMode === 'danger-full-access') {
      out.sandboxMode = spec.sandboxMode
    }
    if (spec.model !== undefined && spec.model !== null && typeof spec.model === 'object' && !Array.isArray(spec.model)) {
      const m = spec.model as Record<string, unknown>
      const model: ModelRef = {}
      if (typeof m.provider === 'string' && m.provider.trim().length > 0) model.provider = m.provider
      if (typeof m.model === 'string' && m.model.trim().length > 0) model.model = m.model
      if (typeof m.reasoningEffort === 'string' && m.reasoningEffort.trim().length > 0) model.reasoningEffort = m.reasoningEffort
      if (Object.keys(model).length > 0) out.model = model
    }
    result.dispatchSpec = out
  }
  if (typeof record.topicTitle === 'string') result.topicTitle = record.topicTitle
  else if (record.topicTitle === null) result.topicTitle = null
  if (typeof record.planId === 'string' && record.planId.trim().length > 0) result.planId = record.planId
  else if (record.planId === null) result.planId = null
  if (Array.isArray(record.follows) && record.follows.every(item => typeof item === 'string')) {
    result.follows = [...record.follows]
  }
  if (typeof record.requiresPlanForWrapUp === 'boolean') result.requiresPlanForWrapUp = record.requiresPlanForWrapUp
  if (typeof record.requiresPlanReason === 'string') result.requiresPlanReason = record.requiresPlanReason
  else if (record.requiresPlanReason === null) result.requiresPlanReason = null
  return result
}

// ---------------------------------------------------------------------------
// Convenience types for tool-specific resolution inputs (implemented in resolve-intent.ts)
// ---------------------------------------------------------------------------

export interface ResolvedIntentBase {
  snapshot: RecentUserSnapshot
  settings: RiaSettings
  storage: ReadonlyRiaStorage
  env: ResolveEnvironment
  clock?: { now(): number }
  phaseA?: PhaseAHandler
  selectP6?: (input: P6SelectionInput) => Promise<P6Selection>
  sourceRef?: string | null
}

export type P6SelectionHandler = (input: P6SelectionInput) => Promise<P6Selection>

export type { P6ProbeState, P6Selection, P6SelectionInput, ExecutorInteractionRequest }
