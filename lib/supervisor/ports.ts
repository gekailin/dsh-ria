import type { BackgroundWorkRef, ExecutorEvent, ExecutorInteractionRequest, InteractionResolution, ModelRef, TurnStopReason } from '../executor/types.ts'
import type {
  AttachmentRef,
  BlockerCode,
  Cognition,
  Executor,
  PlanItem,
  PlanTrigger,
  RiaSettings,
  Ticket,
  TicketResolution,
} from '../storage/types.ts'

export interface ClockPort {
  now(): number
}

export interface IdGeneratorPort {
  next(prefix?: string): string
}

export interface TurnEndSnapshot {
  ticketId: string
  executorId: string
  attemptNo: number
  claimedSeq: number
  endSeq: number
  stopReason: TurnStopReason
  finalText: string
  deliverables: string[]
  activeBackground: BackgroundWorkRef[]
  at: number
}

export interface TurnVerdictInput {
  ticket: Ticket
  executor: Executor
  snapshot: TurnEndSnapshot
  humanSteers: Array<{ seq: number; text: string; origin: 'human' | 'ria_steer' | 'ria_forward'; messageId?: string }>
  contextAssistSeen: boolean
  allowWaitingBackground?: boolean
  /** Allowed active reference catalog (global + project cognitions and virtual project overview). */
  allowedCognitions?: readonly Cognition[]
  /** Already delivered `<cognitionId>@<version>` keys for this ticket and current turn. */
  deliveredRefKeys?: readonly string[]
}

export type TurnVerdict =
  | { kind: 'done'; summary?: string; deliverables?: string[]; resolution?: TicketResolution; topicTitle?: string | null }
  | { kind: 'failed'; error: string; summary?: string; topicTitle?: string | null }
  | { kind: 'blocked'; blockerCode: BlockerCode; blockerMessage: string; summary?: string; topicTitle?: string | null }
  | { kind: 'waiting_background'; backgroundWorkIds: string[]; summary?: string }
  | { kind: 'request_references'; cognitionIds: string[]; summary?: string }
  | { kind: 'unrelated' }

export interface ObservedTurnMessage {
  seq: number
  text: string
  origin: 'human' | 'ria_forward'
  msgId?: string
}

export interface ObservedTurnInput {
  executorId: string
  executor: Executor
  messages: readonly ObservedTurnMessage[]
  endedSnapshot: TurnEndSnapshot | null
  blockedTickets: readonly Ticket[]
  settings: RiaSettings
}

export type ObservedTurnClassification =
  | { kind: 'new_task'; goal: string; topicTitle?: string | null; accessMode: 'read' | 'write'; acceptance?: string | null }
  | { kind: 'resume_existing'; ticketId: string }
  | { kind: 'ignore' }

export interface ApprovalRiskInput {
  request: Extract<ExecutorInteractionRequest, { kind: 'approval' }>
  ticket: Ticket | null
  executor: Executor
  settings: RiaSettings
}

export interface ApprovalRiskAssessment {
  decision: 'allow_once' | 'ask_human' | 'hard_deny'
  reason?: string
}

export interface QuestionAssessmentInput {
  request: Extract<ExecutorInteractionRequest, { kind: 'question' }>
  ticket: Ticket | null
  executor: Executor
  settings: RiaSettings
  allowedCognitions: readonly Cognition[]
  deliveredRefKeys: readonly string[]
}

export type QuestionAssessment =
  | { kind: 'reference_request'; cognitionIds: string[]; reason?: string }
  | { kind: 'ask_human'; reason?: string }

export type P6ProbeState = 'idle' | 'busy' | 'unreachable' | 'archived'

export interface P6TicketInfo {
  ticketId?: string
  goal?: string
  driverId: string
  workspaceCwd: string
  accessMode: 'read' | 'write'
  attachments?: readonly AttachmentRef[]
}

export interface P6SelectionInput {
  ticket: P6TicketInfo
  driverId: string
  candidates: readonly Executor[]
  excludedExecutorIds: readonly string[]
  probes: Readonly<Record<string, P6ProbeState>>
  hasProjectDispatchRules: boolean
  accessMode: 'read' | 'write'
  hasImages: boolean
}

export type P6Selection =
  | { kind: 'dispatch'; executorId: string }
  | { kind: 'create'; driverId: string; model?: ModelRef }
  | { kind: 'ask'; reason?: string }

export interface JudgePort {
  evaluateTurnVerdict(input: TurnVerdictInput): Promise<TurnVerdict>
  classifyObservedTurn(input: ObservedTurnInput): Promise<ObservedTurnClassification>
  assessApprovalRisk(input: ApprovalRiskInput): Promise<ApprovalRiskAssessment>
  assessQuestion(input: QuestionAssessmentInput): Promise<QuestionAssessment>
  selectExecutorP6(input: P6SelectionInput): Promise<P6Selection>
}

export interface TicketNotification {
  event: string
  ticket: Ticket
  at: number
  messageId?: string
  reason?: string
  /** Originating actor (e.g. ria_chat for tools whose results the Chat already received). */
  actor?: string
  plan?: PlanItem | null
  relatedTickets?: Ticket[]
}

export interface SessionUserMessage {
  executorId: string
  executorTitle: string
  text: string
  runningTicketId?: string
}

export interface SessionReplyMessage {
  executorId: string
  executorTitle: string
  text: string
  stopReason?: TurnStopReason
  error?: string
  ticketId?: string
}

export interface InteractionCardNotice {
  requestId: string
  executorId: string
  kind: 'approval' | 'question'
  ticketId?: string
  toolName?: string
  /** Approval request detail (tool name, arguments, escalation reason) for human review. */
  detail?: unknown
  questions?: Array<{ id?: string; question: string; options?: Array<{ id: string; kind?: string; label: string }>; multiSelect?: boolean }>
  timeoutMode?: 'continue_in_background' | 'fail_closed'
  remainingMs?: number
  callId?: string
  hint?: string
}

export interface InteractionSettledNotice {
  requestId: string
  executorId: string
  kind: 'approval' | 'question'
  ticketId?: string
  winner: string
  outcome: string
}

export interface PlanTriggerNotice {
  plan: PlanItem
  trigger: PlanTrigger | null
  reason?: string
  ticketId?: string
}

export interface PlanWatchDegradedNotice {
  plan: PlanItem
  ticket: Ticket
  reason: string
}

export interface SystemAlert {
  kind: 'environment_lost' | 'executor_unreachable' | 'reconcile' | 'other'
  message: string
  executorId?: string
  ticketId?: string
  /** Tickets explicitly described by this alert, used as causal wake ids. */
  ticketIds?: readonly string[]
}

export interface ChatOutboundPort {
  notifyTicketEvent(notice: TicketNotification): Promise<void>
  notifySessionUserMessage(message: SessionUserMessage): Promise<string>
  notifySessionReply(message: SessionReplyMessage): Promise<void>
  notifyInteractionCard(card: InteractionCardNotice): Promise<void>
  /** Optional lightweight status when another endpoint (e.g. native UI) settles a card first. */
  notifyInteractionSettled?(notice: InteractionSettledNotice): Promise<void>
  notifyPlanTrigger(notice: PlanTriggerNotice): Promise<string>
  notifyPlanWatchDegraded(notice: PlanWatchDegradedNotice): Promise<void>
  notifySystemAlert(alert: SystemAlert): Promise<void>
}

export interface HostScheduleView {
  id: string
  status: 'active' | 'paused' | 'ended'
  lastDelivery?: { messageId: string; scheduledAt?: number; deliveredAt?: number } | null
  title?: string
  /** Optional normalized timing/prompt details used by idempotent host-schedule sync. */
  timing?: unknown
  prompt?: string
}

export interface HostScheduleEditRequest {
  id: string
  action: 'update' | 'delete'
  patch?: { active?: boolean; title?: string; timing?: unknown; prompt?: string }
}

export interface HostScheduleCreateRequest {
  id?: string
  name?: string
  title?: string
  prompt: string
  timing?: unknown
  target?: { kind: 'session'; sessionId: string }
  actorSessionId?: string
}

export interface HostSchedulePort {
  view(input: { id: string }): Promise<HostScheduleView | null>
  edit(req: HostScheduleEditRequest, actorSessionId: string): Promise<void>
  delete(id: string, actorSessionId: string): Promise<void>
  create?(req: HostScheduleCreateRequest, actorSessionId: string): Promise<{ id: string }>
  list?(): Promise<HostScheduleView[]>
}

export type ExecutorEventListener = (event: ExecutorEvent) => void

export type InteractionResponder = (
  requestId: string,
  resolution: InteractionResolution,
) => Promise<{ ok: boolean; code?: string; winner?: string; outcome?: InteractionResolution; reason?: string }>
