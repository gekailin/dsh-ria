import type {
  ArchiveOptions,
  CancelOptions,
  DispatchPayload,
  ExecutorCapabilities,
  ExecutorDriver,
  ExecutorDriverKind,
  ExecutorEvent,
  ExecutorInteractionRequest,
  InteractionDecision,
  ModelRef,
  ProbeResult,
  SessionSnapshot,
  SteerOptions,
} from '../../lib/executor/types.ts'
import type {
  ApprovalRiskAssessment,
  ApprovalRiskInput,
  ChatOutboundPort,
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
} from '../../lib/supervisor/ports.ts'

export class SeededRng {
  private state: number

  constructor(seed: number) {
    this.state = (seed >>> 0) || 1
  }

  next(): number {
    let x = this.state >>> 0
    x ^= (x << 13) >>> 0
    x >>>= 0
    x ^= x >>> 17
    x >>>= 0
    x ^= (x << 5) >>> 0
    x >>>= 0
    this.state = x
    return x / 0x1_0000_0000
  }

  int(max: number): number {
    return max <= 0 ? 0 : Math.floor(this.next() * max)
  }

  pick<T>(list: readonly T[]): T {
    return list[this.int(list.length)]!
  }

  chance(probability: number): boolean {
    return this.next() < probability
  }
}

export async function yieldMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

interface PendingGate {
  id: number
  label: string
  release: () => void
}

/**
 * Deterministic zero-timer async scheduler. When paused, async Port calls
 * register a gate and suspend until the simulator picks which gate to complete
 * next — letting a single seed explore arbitrary out-of-order async interleavings.
 */
export class AsyncFaultScheduler {
  private gates: PendingGate[] = []
  private nextId = 0
  private paused = false
  private readonly rng: SeededRng
  readonly stats = { gated: 0, released: 0 }

  constructor(rng: SeededRng) {
    this.rng = rng
  }

  get pendingCount(): number {
    return this.gates.length
  }

  setPaused(paused: boolean): void {
    this.paused = paused
  }

  gate(label: string): Promise<void> {
    if (!this.paused) return Promise.resolve()
    this.stats.gated += 1
    return new Promise<void>(resolve => {
      this.gates.push({ id: ++this.nextId, label, release: resolve })
    })
  }

  /** Release one pending gate chosen deterministically by rng (out-of-order). */
  async stepRandom(): Promise<boolean> {
    if (this.gates.length === 0) return false
    const idx = this.rng.int(this.gates.length)
    const [picked] = this.gates.splice(idx, 1)
    if (!picked) return false
    this.stats.released += 1
    picked.release()
    await yieldMicrotasks(6)
    return true
  }

  /** Release up to `count` random pending gates. */
  async stepMany(count: number): Promise<number> {
    let released = 0
    for (let i = 0; i < count; i += 1) {
      if (!(await this.stepRandom())) break
      released += 1
    }
    return released
  }

  /** Drain all pending gates in deterministic random order until quiescence. */
  async flushAll(maxSteps = 4000): Promise<void> {
    const prevPaused = this.paused
    this.paused = false
    try {
      for (let step = 0; step < maxSteps; step += 1) {
        if (this.gates.length === 0) {
          await yieldMicrotasks(6)
          if (this.gates.length === 0) return
        }
        const idx = this.rng.int(this.gates.length)
        const [picked] = this.gates.splice(idx, 1)
        if (!picked) break
        this.stats.released += 1
        picked.release()
        await yieldMicrotasks(6)
      }
      if (this.gates.length > 0) {
        throw new Error(`AsyncFaultScheduler.flushAll exceeded ${maxSteps} steps with ${this.gates.length} gates still pending: ${this.gates.map(g => g.label).join(', ')}`)
      }
    } finally {
      this.paused = prevPaused
    }
  }

  /** Release all suspended gates without running new ones (for simulated process kill). */
  releaseAllImmediately(): void {
    this.paused = false
    const copy = this.gates.splice(0, this.gates.length)
    for (const gate of copy) {
      this.stats.released += 1
      gate.release()
    }
  }
}

export interface AdversarialJudgeOptions {
  scheduler: AsyncFaultScheduler
  rng: SeededRng
  corruptRate?: number
  throwRate?: number
}

/**
 * Wraps a JudgePort with deterministic out-of-order async completion and
 * adversarial malformed-output / transient-exception injection.
 */
export class AdversarialJudgePort implements JudgePort {
  private readonly inner: JudgePort
  private readonly scheduler: AsyncFaultScheduler
  private readonly rng: SeededRng
  private readonly corruptRate: number
  private readonly throwRate: number
  readonly faults = { corrupted: 0, thrown: 0 }

  constructor(inner: JudgePort, options: AdversarialJudgeOptions) {
    this.inner = inner
    this.scheduler = options.scheduler
    this.rng = options.rng
    this.corruptRate = options.corruptRate ?? 0.15
    this.throwRate = options.throwRate ?? 0.05
  }

  private maybeThrow(method: string): void {
    if (this.rng.chance(this.throwRate)) {
      this.faults.thrown += 1
      throw new Error(`injected judge error in ${method}`)
    }
  }

  async evaluateTurnVerdict(input: TurnVerdictInput): Promise<TurnVerdict> {
    await this.scheduler.gate('judge:verdict')
    this.maybeThrow('evaluateTurnVerdict')
    if (this.rng.chance(this.corruptRate)) {
      this.faults.corrupted += 1
      const dirty: unknown[] = [
        null,
        { kind: 'invented_kind', summary: 'bad' },
        { kind: 'blocked', blockerCode: 'made_up_blocker', blockerMessage: 'x' },
        { kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: '   ' },
        { kind: 'failed', error: '' },
        { kind: 'request_references', cognitionIds: [] },
        { kind: 'waiting_background', backgroundWorkIds: [] },
        { kind: 'waiting_background', backgroundWorkIds: ['  '] },
        { kind: 'done', resolution: { outcome: 'failed' } },
      ]
      return this.rng.pick(dirty) as TurnVerdict
    }
    return this.inner.evaluateTurnVerdict(input)
  }

  async classifyObservedTurn(input: ObservedTurnInput): Promise<ObservedTurnClassification> {
    await this.scheduler.gate('judge:observed')
    this.maybeThrow('classifyObservedTurn')
    if (this.rng.chance(this.corruptRate)) {
      this.faults.corrupted += 1
      const dirty: unknown[] = [
        'bad',
        { kind: 'new_task', goal: '  ', accessMode: 'read' },
        { kind: 'new_task', goal: 'valid goal', accessMode: 'sudo' },
        { kind: 'resume_existing', ticketId: '   ' },
        { kind: 'unknown_obs' },
      ]
      return this.rng.pick(dirty) as ObservedTurnClassification
    }
    return this.inner.classifyObservedTurn(input)
  }

  async assessApprovalRisk(input: ApprovalRiskInput): Promise<ApprovalRiskAssessment> {
    await this.scheduler.gate('judge:approval')
    this.maybeThrow('assessApprovalRisk')
    if (this.rng.chance(this.corruptRate)) {
      this.faults.corrupted += 1
      const dirty: unknown[] = [
        { decision: 'auto_approve_everything' },
        { decision: 'allow_once', reason: null },
        42,
      ]
      return this.rng.pick(dirty) as ApprovalRiskAssessment
    }
    return this.inner.assessApprovalRisk(input)
  }

  async assessQuestion(input: QuestionAssessmentInput): Promise<QuestionAssessment> {
    await this.scheduler.gate('judge:question')
    this.maybeThrow('assessQuestion')
    if (this.rng.chance(this.corruptRate)) {
      this.faults.corrupted += 1
      const dirty: unknown[] = [
        { kind: 'reference_request', cognitionIds: [] },
        { kind: 'reference_request', cognitionIds: [''] },
        { kind: 'ask_human', reason: null },
        { kind: 'bogus_question' },
      ]
      return this.rng.pick(dirty) as QuestionAssessment
    }
    return this.inner.assessQuestion(input)
  }

  async selectExecutorP6(input: P6SelectionInput): Promise<P6Selection> {
    await this.scheduler.gate('judge:p6')
    this.maybeThrow('selectExecutorP6')
    if (this.rng.chance(this.corruptRate)) {
      this.faults.corrupted += 1
      const dirty: unknown[] = [
        { kind: 'dispatch', executorId: '' },
        { kind: 'create', driverId: 'acp:wrong-driver' },
        { kind: 'create', driverId: input.driverId, model: { provider: null } },
        { kind: 'ask', reason: null },
        { kind: 'teleport' },
      ]
      return this.rng.pick(dirty) as P6Selection
    }
    return this.inner.selectExecutorP6(input)
  }
}

export interface AdversarialChatOptions {
  scheduler: AsyncFaultScheduler
  rng: SeededRng
  errorRate?: number
  onReentrantUserMessage?: (msg: SessionUserMessage) => Promise<void>
}

/**
 * Wraps ChatOutboundPort with deterministic out-of-order async delays,
 * optional re-entrant callback injection, and optional transient errors.
 */
export class AdversarialChatPort implements ChatOutboundPort {
  private readonly inner: ChatOutboundPort
  private readonly scheduler: AsyncFaultScheduler
  private readonly rng: SeededRng
  private readonly errorRate: number
  private readonly onReentrantUserMessage?: (msg: SessionUserMessage) => Promise<void>
  readonly stats = { errors: 0, reentrant: 0 }

  constructor(inner: ChatOutboundPort, options: AdversarialChatOptions) {
    this.inner = inner
    this.scheduler = options.scheduler
    this.rng = options.rng
    this.errorRate = options.errorRate ?? 0
    this.onReentrantUserMessage = options.onReentrantUserMessage
  }

  async notifyTicketEvent(notice: TicketNotification): Promise<void> {
    await this.scheduler.gate(`chat:ticket:${notice.event}`)
    await this.inner.notifyTicketEvent(notice)
    if (this.rng.chance(this.errorRate)) {
      this.stats.errors += 1
      throw new Error('injected chat notifyTicketEvent failure')
    }
  }

  async notifySessionUserMessage(message: SessionUserMessage): Promise<string> {
    await this.scheduler.gate('chat:user_msg')
    if (this.onReentrantUserMessage && this.rng.chance(0.25)) {
      this.stats.reentrant += 1
      await this.onReentrantUserMessage(message)
    }
    return this.inner.notifySessionUserMessage(message)
  }

  async notifySessionReply(message: SessionReplyMessage): Promise<void> {
    await this.scheduler.gate('chat:reply')
    await this.inner.notifySessionReply(message)
  }

  async notifyInteractionCard(card: InteractionCardNotice): Promise<void> {
    await this.scheduler.gate('chat:card')
    await this.inner.notifyInteractionCard(card)
  }

  async notifyInteractionSettled(notice: InteractionSettledNotice): Promise<void> {
    await this.scheduler.gate('chat:interaction_settled')
    await this.inner.notifyInteractionSettled?.(notice)
  }

  async notifyPlanTrigger(notice: PlanTriggerNotice): Promise<string> {
    await this.scheduler.gate('chat:plan_trigger')
    return this.inner.notifyPlanTrigger(notice)
  }

  async notifyPlanWatchDegraded(notice: PlanWatchDegradedNotice): Promise<void> {
    await this.scheduler.gate('chat:plan_degraded')
    await this.inner.notifyPlanWatchDegraded(notice)
  }

  async notifySystemAlert(alert: SystemAlert): Promise<void> {
    await this.scheduler.gate('chat:alert')
    await this.inner.notifySystemAlert(alert)
  }
}

/**
 * Wraps an ExecutorDriver so probe/dispatch/steer/cancel/archive suspend on
 * the deterministic scheduler — exposing cross-await races in dispatcher,
 * stop controller, inspector cleanup, and background_settled pre-probes.
 */
export class AdversarialDriverProxy implements ExecutorDriver {
  private readonly inner: ExecutorDriver
  private readonly scheduler: AsyncFaultScheduler

  constructor(inner: ExecutorDriver, scheduler: AsyncFaultScheduler) {
    this.inner = inner
    this.scheduler = scheduler
  }

  get kind(): ExecutorDriverKind { return this.inner.kind }
  get driverId(): string { return this.inner.driverId }
  get capabilities(): ExecutorCapabilities { return this.inner.capabilities }

  listSessions(): Promise<SessionSnapshot[]> { return this.inner.listSessions() }
  createSession(opts: { cwd: string; title?: string; model?: ModelRef; preset?: string; readOnly?: boolean }): Promise<SessionSnapshot> {
    return this.inner.createSession(opts)
  }
  async probe(executorId: string): Promise<ProbeResult> {
    await this.scheduler.gate(`driver:probe:${executorId}`)
    return this.inner.probe(executorId)
  }
  async dispatch(executorId: string, payload: DispatchPayload): Promise<{ accepted: boolean; immediateClaim?: boolean; baseSeq: number }> {
    await this.scheduler.gate(`driver:dispatch:${executorId}`)
    return this.inner.dispatch(executorId, payload)
  }
  async steer(executorId: string, text: string, opts?: SteerOptions): Promise<{ delivered: boolean; reason?: string }> {
    await this.scheduler.gate(`driver:steer:${executorId}`)
    return this.inner.steer(executorId, text, opts)
  }
  async forward(executorId: string, rawContent: string, opts?: { requestId: string; attachments?: Array<{ path: string; mime: string; name?: string }> }): Promise<{ messageId: string }> {
    await this.scheduler.gate(`driver:forward:${executorId}`)
    return this.inner.forward(executorId, rawContent, opts)
  }
  async cancel(executorId: string, opts?: CancelOptions): Promise<void> {
    await this.scheduler.gate(`driver:cancel:${executorId}`)
    return this.inner.cancel(executorId, opts)
  }
  async archive(executorId: string, opts?: ArchiveOptions): Promise<void> {
    await this.scheduler.gate(`driver:archive:${executorId}`)
    return this.inner.archive(executorId, opts)
  }
  readTranscript(executorId: string, opts?: { afterSeq?: number; maxChars?: number }): Promise<{ text: string; fromSeq: number; toSeq: number }> {
    return this.inner.readTranscript(executorId, opts)
  }
  replaySince(executorId: string, afterSeq: number): Promise<ExecutorEvent[]> {
    return this.inner.replaySince(executorId, afterSeq)
  }
  subscribe(listener: (event: ExecutorEvent) => void): () => void {
    return this.inner.subscribe(listener)
  }
  setInteractionBridge(bridge: { isManaged: (executorId: string) => boolean; onInteraction: (req: ExecutorInteractionRequest) => Promise<InteractionDecision> }): () => void {
    return this.inner.setInteractionBridge(bridge)
  }
  selectModel?(executorId: string, model: ModelRef): Promise<void> {
    return this.inner.selectModel ? this.inner.selectModel(executorId, model) : Promise.resolve()
  }
  triggerCompaction?(executorId: string): Promise<void> {
    return this.inner.triggerCompaction ? this.inner.triggerCompaction(executorId) : Promise.resolve()
  }
  syncManagedExecutors?(executorIds: readonly string[]): Promise<void> {
    return this.inner.syncManagedExecutors ? this.inner.syncManagedExecutors(executorIds) : Promise.resolve()
  }
  answerContinuedQuestion?(executorId: string, callId: string, answers: unknown): Promise<void> {
    return this.inner.answerContinuedQuestion ? this.inner.answerContinuedQuestion(executorId, callId, answers) : Promise.resolve()
  }
}
