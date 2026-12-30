// Core domain types for the Ria storage layer.
// This module is intentionally free of business-layer imports and side effects.

export type TicketStatus = 'open' | 'running' | 'blocked' | 'done' | 'failed' | 'cancelled'

export type RunningPhase = 'unclaimed' | 'verdict' | 'waiting_background' | 'steering' | 'executing'

export type BlockerCode =
  | 'user_paused'
  | 'need_clarification'
  | 'choose_executor'
  | 'executor_interrupted'
  | 'concurrent_write_conflict'
  | 'turn_aborted'
  | 'environment_lost'
  | 'verdict_unavailable'

export type BlockerOwner = 'user' | 'environment'

export type AttemptTrigger = 'ria' | 'auto_retry' | 'reopen' | 'human_direct' | 'reference_delivery'

export type AttemptOutcome =
  | 'running'
  | 'done'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'transient_error'
  | 'reference_requested'

export interface ModelRef {
  provider?: string
  model?: string
  reasoningEffort?: string
}

export interface AttachmentRef {
  path: string
  mime: string
  name?: string
}

export interface DispatchSpec {
  model?: ModelRef
  preset?: string
  title?: string
  sandboxMode?: SandboxMode
}

export interface AttemptRecord {
  attemptNo: number
  executorId: string
  dispatchMessageId?: string | null
  trigger: AttemptTrigger
  deliveredRefKeys?: string[]
  startedAt: number
  claimedAt?: number | null
  claimedSeq?: number | null
  endSeq?: number | null
  finishedAt?: number | null
  outcome: AttemptOutcome
  error?: string | null
  summary?: string | null
}

export interface TicketResolution {
  outcome: 'done' | 'failed' | 'cancelled'
  summary?: string | null
  reason?: string | null
  deliverables?: string[]
}

export interface Ticket {
  ticketId: string
  topicId: string
  goal: string
  acceptance: string | null
  attachments: AttachmentRef[]
  status: TicketStatus
  version: number
  origin: 'ria' | 'observed'
  driverId: string
  workspaceCwd: string
  accessMode: 'read' | 'write'
  inspector: boolean
  inspectorCleanedAt: number | null
  dispatchSpec: DispatchSpec | null
  planId: string | null
  planNotes: string | null
  follows: string[]
  followAppliedAt: number | null
  preferredExecutorId: string | null
  executorId: string | null
  pendingMessageIds: string[]
  backgroundWorkIds: string[]
  retryNote: string | null
  latestReply: string | null
  resolution: TicketResolution | null
  blockerCode: BlockerCode | null
  blockerMessage: string | null
  reviewedAt: number | null
  reviewedBy: 'user' | 'auto_thread' | null
  finishedAt: number | null
  createdAt: number
  updatedAt: number
  attempts: AttemptRecord[]
}

export interface TicketCreatedPayload {
  topicId: string
  goal: string
  acceptance?: string | null
  attachments?: AttachmentRef[]
  origin?: 'ria' | 'observed'
  driverId: string
  workspaceCwd: string
  accessMode?: 'read' | 'write'
  inspector?: boolean
  dispatchSpec?: DispatchSpec | null
  planId?: string | null
  planNotes?: string | null
  preferredExecutorId?: string | null
  follows?: string[]
  /** Internal marker: this Follow was created while an upstream was still open/running. */
  waitingUpstream?: true
  status?: 'open' | 'running'
  executorId?: string | null
  attempts?: AttemptRecord[]
  pendingMessageIds?: string[]
  backgroundWorkIds?: string[]
  retryNote?: string | null
}

export interface TicketUpdatePatch {
  goal?: string
  acceptance?: string | null
  attachments?: AttachmentRef[]
  follows?: string[]
  topicId?: string
  preferredExecutorId?: string | null
  executorId?: string | null
  accessMode?: 'read' | 'write'
  dispatchSpec?: DispatchSpec | null
  retryNote?: string | null
  /** Bind an existing ticket to an active Plan (null clears the binding). */
  planId?: string | null
  /** Internal: filled by storage from the target Plan when planId changes. */
  planNotes?: string | null
}

export interface TicketUpdatedPayload {
  patch: TicketUpdatePatch
  restore?: boolean
  retryNote?: string | null
}

export interface TicketQueuedPayload {
  executorId: string
  /** Internal marker: this open Follow was queued while an upstream was still open/running. */
  waitingUpstream?: true
}

export interface TicketDispatchedPayload {
  executorId: string
  dispatchMessageId?: string | null
  trigger?: AttemptTrigger
  deliveredRefKeys?: string[]
  claimedAt?: number | null
  claimedSeq?: number | null
  pendingMessageIds?: string[]
  /** Pre-attempts appended before the new running attempt (e.g. a failed initial delivery). */
  preAttempts?: AttemptRecord[]
  /** Finalize the previous attempt before appending the new attempt. */
  prevOutcome?: AttemptOutcome
  prevEndSeq?: number | null
  prevSummary?: string | null
  prevError?: string | null
  /** Optimisation: a reference delivery keeps the previous turn's latestReply. */
  latestReply?: string | null
}

export interface TicketClaimedPayload {
  messageId?: string | null
  claimedAt?: number
  claimedSeq: number
}

export interface TicketSteeredPayload {
  messageId: string
}

export interface TicketMessageSettledPayload {
  messageId: string
}

export interface TicketBackgroundUpdatedPayload {
  backgroundWorkIds: string[]
}

export interface TicketSettledPayload {
  status: 'blocked' | 'done' | 'failed' | 'cancelled'
  resolution?: TicketResolution | null
  blockerCode?: BlockerCode | null
  blockerMessage?: string | null
  latestReply?: string
  attemptMode: 'finalize_current' | 'append_completed' | 'none'
  preAttempts?: AttemptRecord[]
  attemptOutcome?: AttemptOutcome
  attempt?: AttemptRecord
  endSeq?: number | null
  summary?: string | null
  error?: string | null
  reviewedAt?: number | null
  reviewedBy?: 'user' | 'auto_thread' | null
  finishedAt?: number | null
}

export interface TicketReopenedPayload {
  preferredExecutorId?: string | null
  retryNote?: string | null
}

export interface TicketReviewedPayload {
  reviewedBy: 'user' | 'auto_thread'
}

export interface TicketInspectorCleanedPayload {
  cleanedAt?: number
}

interface TicketEventBase {
  seq: number
  ticketId: string
  version: number
  actor: string
  at: number
}

export type TicketEvent =
  | (TicketEventBase & { type: 'ticket.created'; payload: TicketCreatedPayload })
  | (TicketEventBase & { type: 'ticket.updated'; payload: TicketUpdatedPayload })
  | (TicketEventBase & { type: 'ticket.queued'; payload: TicketQueuedPayload })
  | (TicketEventBase & { type: 'ticket.dispatched'; payload: TicketDispatchedPayload })
  | (TicketEventBase & { type: 'ticket.claimed'; payload: TicketClaimedPayload })
  | (TicketEventBase & { type: 'ticket.steered'; payload: TicketSteeredPayload })
  | (TicketEventBase & { type: 'ticket.message_settled'; payload: TicketMessageSettledPayload })
  | (TicketEventBase & { type: 'ticket.background_updated'; payload: TicketBackgroundUpdatedPayload })
  | (TicketEventBase & { type: 'ticket.settled'; payload: TicketSettledPayload })
  | (TicketEventBase & { type: 'ticket.reopened'; payload: TicketReopenedPayload })
  | (TicketEventBase & { type: 'ticket.reviewed'; payload: TicketReviewedPayload })
  | (TicketEventBase & { type: 'ticket.inspector_cleaned'; payload: TicketInspectorCleanedPayload })

export type TicketEventType = TicketEvent['type']

/** A domain event before the storage assigns its immutable seq/version. */
export type TicketEventDraft = TicketEvent extends infer E
  ? E extends TicketEvent
    ? Omit<E, 'seq' | 'version'>
    : never
  : never

export interface Topic {
  topicId: string
  title: string
  createdAt: number
  updatedAt: number
}

export type PlanStatus = 'pending' | 'active' | 'paused'

export type ScheduleTiming =
  | { kind: 'at'; at: number }
  | { kind: 'after'; afterSeconds: number }

export type PlanTrigger =
  | {
      kind: 'schedule'
      timing: ScheduleTiming
      scheduleId: string | null
      triggerVersion: number
      firedAt: number | null
      deliveryMessageId: string | null
    }
  | {
      kind: 'on_boot'
      armedBootId: string
      firedAt: number | null
    }
  | {
      kind: 'on_tickets'
      ticketIds: string[]
      mode: 'all' | 'any'
      match: 'done' | 'terminal'
      condition: string | null
      firedAt: number | null
    }
  | {
      kind: 'on_driver_ready'
      driverId: string
      firedAt: number | null
    }

export interface PlanItem {
  planId: string
  status: PlanStatus
  notes: string
  statusReason?: string | null
  trigger?: PlanTrigger | null
  createdAt: number
  updatedAt: number
}

export type WorkspaceKind = 'project' | 'temp'

export interface Workspace {
  workspaceId: string
  name: string
  driverId: string
  cwd: string
  kind: WorkspaceKind
  activeProfileTicketId: string | null
  onboardedAt: number | null
  onboardedHead: string | null
  overview: string | null
  createdAt: number
  updatedAt: number
}

export type ExecutorMode = 'dispatch' | 'observe' | 'unfollowed'

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

export interface Executor {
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
  profiledAt: number | null
  lastObservedSeq: number
  model: ModelRef | null
  archived: boolean
  createdAt: number
  updatedAt: number
}

export type CognitionScope = 'global' | 'user' | `project:${string}`
export type CognitionKind = 'preference' | 'rule' | 'fact' | 'experience'
export type CognitionSource = 'user' | 'inspector_onboard' | 'inspector_audit'
export type CognitionStatus = 'pending_review' | 'active' | 'retired'

export interface Cognition {
  cognitionId: string
  version: number
  scope: CognitionScope
  kind: CognitionKind
  source: CognitionSource
  status: CognitionStatus
  important: boolean
  title: string
  body: string
  replacedBy: string | null
  createdAt: number
  updatedAt: number
}

export interface CognitionCreatedPayload {
  scope: CognitionScope
  kind: CognitionKind
  status: 'pending_review' | 'active'
  important?: boolean
  title: string
  body: string
}

export interface CognitionUpdatedPayload {
  patch: {
    title?: string
    body?: string
    scope?: CognitionScope
    kind?: CognitionKind
    important?: boolean
  }
}

export interface CognitionMergedPayload {
  mergedFromIds: string[]
  title: string
  body: string
  scope?: CognitionScope
  kind?: CognitionKind
  important?: boolean
}

export interface CognitionApprovedPayload {
  patch?: {
    title?: string
    body?: string
    scope?: CognitionScope
    kind?: CognitionKind
    important?: boolean
  }
}

export interface CognitionRetiredPayload {
  replacedBy?: string | null
}

interface CognitionEventBase {
  seq: number
  cognitionId: string
  version: number
  source: CognitionSource
  sourceRef?: string | null
  reason: string
  at: number
}

export type CognitionEvent =
  | (CognitionEventBase & { type: 'cognition.created'; payload: CognitionCreatedPayload })
  | (CognitionEventBase & { type: 'cognition.updated'; payload: CognitionUpdatedPayload })
  | (CognitionEventBase & { type: 'cognition.merged'; payload: CognitionMergedPayload })
  | (CognitionEventBase & { type: 'cognition.approved'; payload: CognitionApprovedPayload })
  | (CognitionEventBase & { type: 'cognition.retired'; payload: CognitionRetiredPayload })

export type CognitionEventDraft = CognitionEvent extends infer E
  ? E extends CognitionEvent
    ? Omit<E, 'seq' | 'version'> & { version?: number }
    : never
  : never

export interface PendingDispatch {
  ticketId: string
  executorId: string
  dispatchMessageId: string
  payloadJson: string
  commitSeq: number | null
  dispatchedAt: number
}

export interface ContinuedQuestion {
  callId: string
  ticketId: string | null
  executorId: string
  questionsJson: string
  createdAt: number
}

export interface ReflectionRun {
  runId: string
  forDate: string
  ticketId: string | null
  status: 'running' | 'completed' | 'failed'
  startedAt: number
  finishedAt: number | null
  error: string | null
}

export interface StyleSettings {
  enabled: boolean
  preset: 'concise' | 'warm' | 'formal' | 'playful'
  custom: string
}

export interface ReflectionAuditSettings {
  experiences: 'review' | 'auto' | 'off'
  cognitionMaintenance: 'suggest' | 'auto_non_user' | 'off'
  checkSystemHealth: boolean
  includeDevSuggestions: boolean
  notifyChat: 'always' | 'on_findings' | 'never'
  archiveReport: boolean
}

export interface ReflectionSettings {
  enabled: boolean
  cadence: 'daily' | 'weekly'
  time: string
  weekday: number
  audit: ReflectionAuditSettings
}

export interface ChannelSettings {
  maxChars: number
  paused: boolean
}

export interface RiaSettings {
  observeAutoApprove: boolean
  approvalPolicy: 'default' | 'strict'
  contextAssist: boolean
  allowHighRiskSessionOps: boolean
  style: StyleSettings
  reflection: ReflectionSettings
  channels: ChannelSettings
  logRetentionDays: number
}

export interface AcpDriverConfig {
  command: string
  args?: string[]
  env?: Record<string, string>
}

export interface DriversConfig {
  acp?: Record<string, AcpDriverConfig>
  remoteDsh?: Record<string, Record<string, unknown>>
}

export interface StateConfig {
  role: 'master' | 'relay'
  chatSessionId: string | null
  settings: RiaSettings
  drivers: DriversConfig
}

export interface NewTicketInput {
  ticketId: string
  /** Omit to let commitTicketBatch derive the topic from plan/follows or create a new one. */
  topicId?: string | null
  topicTitle?: string | null
  goal: string
  acceptance?: string | null
  attachments?: AttachmentRef[]
  origin?: 'ria' | 'observed'
  driverId: string
  workspaceCwd: string
  accessMode?: 'read' | 'write'
  inspector?: boolean
  dispatchSpec?: DispatchSpec | null
  planId?: string | null
  follows?: string[]
  preferredExecutorId?: string | null
  status?: 'open' | 'running'
  executorId?: string | null
  attempts?: AttemptRecord[]
  pendingMessageIds?: string[]
  backgroundWorkIds?: string[]
  retryNote?: string | null
  actor?: string
  at?: number
}

export type TicketBatchAction =
  | { type: 'update'; ticketId: string; patch: TicketUpdatePatch; restore?: boolean; retryNote?: string | null; actor?: string; at?: number; expectedVersion?: number }
  | { type: 'reopen'; ticketId: string; preferredExecutorId?: string | null; retryNote?: string | null; actor?: string; at?: number; expectedVersion?: number }
  | { type: 'mark_reviewed'; ticketId: string; reviewedBy?: 'user' | 'auto_thread'; actor?: string; at?: number; expectedVersion?: number }
  | { type: 'cancel'; ticketId: string; actor?: string; at?: number; reason?: string; expectedVersion?: number; endSeq?: number; latestReply?: string }

export interface CommitTicketBatchInput {
  newTopics?: Topic[]
  topicTitleUpdates?: Array<{ topicId: string; title: string; at?: number }>
  newWorkspaces?: Workspace[]
  observeExecutors?: Executor[]
  tickets?: NewTicketInput[]
  ticketActions?: TicketBatchAction[]
  expectedVersions?: Record<string, number>
}

export interface ExecutorTagUpdate {
  executorId: string
  posTags?: string[]
  negTags?: string[]
  tags?: string[]
  profiledAt?: number | null
}

export interface CommitCognitionBatchInput {
  cognitionEvents: CognitionEventDraft[]
  executorTagUpdates?: ExecutorTagUpdate[]
  expectedVersions?: Record<string, number>
}

export interface CommitTicketBatchResult {
  tickets: Ticket[]
  topics: Topic[]
}

export interface CommitCognitionBatchResult {
  cognitions: Cognition[]
}
