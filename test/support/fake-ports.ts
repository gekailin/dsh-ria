import type {
  ApprovalRiskAssessment,
  ChatOutboundPort,
  ClockPort,
  HostScheduleCreateRequest,
  HostScheduleEditRequest,
  HostSchedulePort,
  HostScheduleView,
  IdGeneratorPort,
  InteractionCardNotice,
  InteractionSettledNotice,
  JudgePort,
  ObservedTurnClassification,
  ObservedTurnInput,
  P6Selection,
  P6SelectionInput,
  PlanTriggerNotice,
  PlanWatchDegradedNotice,
  QuestionAssessment,
  QuestionAssessmentInput,
  SessionReplyMessage,
  SessionUserMessage,
  SystemAlert,
  TicketNotification,
  TurnVerdict,
  TurnVerdictInput,
  ApprovalRiskInput,
  QuestionAssessmentInput as QuestionInput,
} from '../../lib/supervisor/ports.ts'

export class ManualClock implements ClockPort {
  private current: number
  constructor(start = 1_000) {
    this.current = start
  }
  now(): number {
    return this.current
  }
  set(value: number): void {
    this.current = value
  }
  advance(ms: number): void {
    this.current += ms
  }
}

export class SequentialIds implements IdGeneratorPort {
  private counter = 0
  next(prefix = 'id'): string {
    this.counter += 1
    return `${prefix}-${this.counter}`
  }
}

export interface WakeMapping {
  messageId: string
  kind: 'session_user_message' | 'plan_trigger' | 'ticket_event'
  planIds: string[]
  ticketIds: string[]
  executorIds: string[]
}

export class RecordingChatOutboundPort implements ChatOutboundPort {
  readonly ticketEvents: TicketNotification[] = []
  readonly userMessages: Array<SessionUserMessage & { messageId: string }> = []
  readonly replies: SessionReplyMessage[] = []
  readonly cards: InteractionCardNotice[] = []
  readonly interactionSettled: InteractionSettledNotice[] = []
  readonly planTriggers: Array<PlanTriggerNotice & { messageId: string }> = []
  readonly planDegraded: PlanWatchDegradedNotice[] = []
  readonly alerts: SystemAlert[] = []
  readonly wakeMappings: WakeMapping[] = []
  private counter = 0

  async notifyTicketEvent(notice: TicketNotification): Promise<void> {
    this.ticketEvents.push(notice)
    this.wakeMappings.push({
      messageId: notificationMessageId('ticket', this.ticketEvents.length),
      kind: 'ticket_event',
      planIds: notice.plan ? [notice.plan.planId] : [],
      ticketIds: [notice.ticket.ticketId],
      executorIds: notice.ticket.executorId ? [notice.ticket.executorId] : [],
    })
  }

  async notifySessionUserMessage(message: SessionUserMessage): Promise<string> {
    this.counter += 1
    const messageId = `notice-user-${this.counter}`
    this.userMessages.push({ ...message, messageId })
    this.wakeMappings.push({
      messageId,
      kind: 'session_user_message',
      planIds: [],
      ticketIds: message.runningTicketId ? [message.runningTicketId] : [],
      executorIds: [message.executorId],
    })
    return messageId
  }

  async notifySessionReply(message: SessionReplyMessage): Promise<void> {
    this.replies.push(message)
  }

  async notifyInteractionCard(card: InteractionCardNotice): Promise<void> {
    this.cards.push(card)
  }

  async notifyInteractionSettled(notice: InteractionSettledNotice): Promise<void> {
    this.interactionSettled.push(notice)
  }

  async notifyPlanTrigger(notice: PlanTriggerNotice): Promise<string> {
    this.counter += 1
    const messageId = `notice-plan-${this.counter}`
    this.planTriggers.push({ ...notice, messageId })
    this.wakeMappings.push({
      messageId,
      kind: 'plan_trigger',
      planIds: [notice.plan.planId],
      ticketIds: notice.ticketId ? [notice.ticketId] : [],
      executorIds: [],
    })
    return messageId
  }

  async notifyPlanWatchDegraded(notice: PlanWatchDegradedNotice): Promise<void> {
    this.planDegraded.push(notice)
  }

  async notifySystemAlert(alert: SystemAlert): Promise<void> {
    this.alerts.push(alert)
  }

  wakePlanIds(messageId: string): string[] {
    return this.wakeMappings.find(item => item.messageId === messageId)?.planIds ?? []
  }

  wakeTicketIds(messageId: string): string[] {
    return this.wakeMappings.find(item => item.messageId === messageId)?.ticketIds ?? []
  }
}

function notificationMessageId(kind: string, index: number): string {
  return `${kind}-${index}`
}

export type VerdictHandler = (input: TurnVerdictInput) => Promise<TurnVerdict> | TurnVerdict
export type ObservedHandler = (input: ObservedTurnInput) => Promise<ObservedTurnClassification> | ObservedTurnClassification
export type ApprovalHandler = (input: ApprovalRiskInput) => Promise<ApprovalRiskAssessment> | ApprovalRiskAssessment
export type QuestionHandler = (input: QuestionInput) => Promise<QuestionAssessment> | QuestionAssessment
export type P6Handler = (input: P6SelectionInput) => Promise<P6Selection> | P6Selection

export class FakeJudgePort implements JudgePort {
  readonly verdictInputs: TurnVerdictInput[] = []
  readonly observedInputs: ObservedTurnInput[] = []
  readonly approvalInputs: ApprovalRiskInput[] = []
  readonly questionInputs: QuestionInput[] = []
  readonly p6Inputs: P6SelectionInput[] = []
  readonly verdicts: TurnVerdict[] = []
  readonly observedResults: ObservedTurnClassification[] = []
  readonly approvals: ApprovalRiskAssessment[] = []
  readonly questions: QuestionAssessment[] = []
  readonly p6Results: P6Selection[] = []
  verdictHandler?: VerdictHandler
  observedHandler?: ObservedHandler
  approvalHandler?: ApprovalHandler
  questionHandler?: QuestionHandler
  p6Handler?: P6Handler

  async evaluateTurnVerdict(input: TurnVerdictInput): Promise<TurnVerdict> {
    this.verdictInputs.push(input)
    if (this.verdictHandler) return this.verdictHandler(input)
    return this.verdicts.shift() ?? { kind: 'done', summary: input.snapshot.finalText }
  }

  async classifyObservedTurn(input: ObservedTurnInput): Promise<ObservedTurnClassification> {
    this.observedInputs.push(input)
    if (this.observedHandler) return this.observedHandler(input)
    return this.observedResults.shift() ?? { kind: 'ignore' }
  }

  async assessApprovalRisk(input: ApprovalRiskInput): Promise<ApprovalRiskAssessment> {
    this.approvalInputs.push(input)
    if (this.approvalHandler) return this.approvalHandler(input)
    return this.approvals.shift() ?? { decision: 'ask_human' }
  }

  async assessQuestion(input: QuestionInput): Promise<QuestionAssessment> {
    this.questionInputs.push(input)
    if (this.questionHandler) return this.questionHandler(input)
    return this.questions.shift() ?? { kind: 'ask_human' }
  }

  async selectExecutorP6(input: P6SelectionInput): Promise<P6Selection> {
    this.p6Inputs.push(input)
    if (this.p6Handler) return this.p6Handler(input)
    return this.p6Results.shift() ?? { kind: 'ask', reason: 'no p6 selection configured' }
  }
}

export class FakeHostSchedulePort implements HostSchedulePort {
  readonly views = new Map<string, HostScheduleView>()
  readonly edits: Array<{ req: HostScheduleEditRequest; actorSessionId: string }> = []
  readonly deletes: Array<{ id: string; actorSessionId: string }> = []
  readonly creates: Array<{ req: HostScheduleCreateRequest; actorSessionId: string; id: string }> = []
  private counter = 0

  setView(view: HostScheduleView): void {
    this.views.set(view.id, { ...view })
  }

  async view(input: { id: string }): Promise<HostScheduleView | null> {
    const view = this.views.get(input.id)
    return view ? { ...view, lastDelivery: view.lastDelivery ? { ...view.lastDelivery } : view.lastDelivery } : null
  }

  async list(): Promise<HostScheduleView[]> {
    return [...this.views.values()].map(view => ({
      ...view,
      lastDelivery: view.lastDelivery ? { ...view.lastDelivery } : view.lastDelivery,
    }))
  }

  async edit(req: HostScheduleEditRequest, actorSessionId: string): Promise<void> {
    this.edits.push({ req, actorSessionId })
    const view = this.views.get(req.id)
    if (!view) return
    if (req.action === 'delete') {
      this.views.delete(req.id)
      return
    }
    if (req.patch?.active === false && view.status === 'active') view.status = 'paused'
    if (req.patch?.active === true && view.status === 'paused') view.status = 'active'
    if (req.patch?.title !== undefined) view.title = req.patch.title
    if (req.patch?.timing !== undefined) view.timing = req.patch.timing
    if (req.patch?.prompt !== undefined) view.prompt = req.patch.prompt
  }

  async delete(id: string, actorSessionId: string): Promise<void> {
    this.deletes.push({ id, actorSessionId })
    this.views.delete(id)
  }

  async create(req: HostScheduleCreateRequest, actorSessionId: string): Promise<{ id: string }> {
    this.counter += 1
    const id = req.id ?? `schedule-${this.counter}`
    this.views.set(id, { id, status: 'active', title: req.title ?? req.name, timing: req.timing, prompt: req.prompt })
    this.creates.push({ req, actorSessionId, id })
    return { id }
  }
}
