import type {
  ExecutorDriver,
  ExecutorInteractionRequest,
  InteractionDecision,
  InteractionQuestion,
  InteractionResolution,
  NativeInteractionOutcome,
} from '../../executor/types.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import { deliveredRefKeys, runningPhase } from '../../storage/rules.ts'
import type { Executor, RiaSettings, Ticket } from '../../storage/types.ts'
import type { ChatOutboundPort, ClockPort, JudgePort } from '../ports.ts'
import type { PendingInteractionSummary } from '../judge/gate-types.ts'
import {
  allowedCognitionsFor,
  formatSelectedReferenceAnswer,
  selectReferenceDeliveries,
  selectedReferenceIds,
} from './question-reference-policy.ts'

export type SlotState = 'assessing' | 'waiting_human' | 'settled'
export type SlotWinner = 'assessing' | 'chat' | 'board' | 'native_ui' | 'signal' | 'stop' | 'unfollow' | 'timeout'
export type InteractionCardIntent = 'approval' | 'question' | 'plan_review'

/** Complete card snapshot for channel mirrors and Step 4 board projections. */
export interface PendingInteractionCard {
  requestId: string
  kind: 'approval' | 'question'
  intent: InteractionCardIntent
  executorId: string
  executorTitle: string
  ticketId: string | null
  toolName?: string
  detail?: unknown
  questions?: InteractionQuestion[]
  timeoutMode?: 'continue_in_background' | 'fail_closed'
  remainingMs?: number
  callId?: string
  createdAt: number
  hint?: string
}

export type InteractionSlotChangeEvent =
  | { kind: 'opened'; card: PendingInteractionCard }
  | { kind: 'settled'; requestId: string; executorId: string; ticketId: string | null; winner: SlotWinner }

export type InteractionSlotListener = (event: InteractionSlotChangeEvent) => void

/** Narrow storage for turn-delivered reference keys, normally owned by ExecutorActor. */
export interface TurnRefKeyStore {
  get(executorId: string): ReadonlySet<string>
  add(executorId: string, keys: Iterable<string>): void
  clear(executorId: string): void
  consume(executorId: string): string[]
}

export interface LiveDecisionSlotDeps {
  storage: SupervisorStorage
  judge: JudgePort
  clock: ClockPort
  chat: ChatOutboundPort
  getSettings: () => RiaSettings
  driverFor: (executorId: string) => ExecutorDriver | undefined
  audit?: (entry: Record<string, unknown>) => void
  isInspectorSession?: (executorId: string) => boolean
  onRejectNote?: (executorId: string, note: string) => void | Promise<void>
  isActiveVerdict?: (ticketId: string) => boolean
  turnRefKeys?: TurnRefKeyStore
}

interface Slot {
  request: ExecutorInteractionRequest
  executor: Executor
  ticket: Ticket | null
  state: SlotState
  createdAt: number
  ticketId: string | null
  winner: SlotWinner | null
  decision: InteractionDecision | null
  settledAt: number | null
  resolve: (decision: InteractionDecision) => void
  downstreamAbort: AbortController | null
  abortListener: (() => void) | null
  cardNotified: boolean
  hint?: string
}

interface SettledRecord {
  winner: SlotWinner
  decision: InteractionDecision
  settledAt: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function abortDecisionFor(reason: unknown): { decision: InteractionDecision; continuedCallId: string | null; askTimedOut: boolean } {
  if (isRecord(reason) && reason.kind === 'ask_timed_out' && typeof reason.callId === 'string') {
    return { decision: { kind: 'continued', callId: reason.callId }, continuedCallId: reason.callId, askTimedOut: true }
  }
  if (isRecord(reason) && reason.kind === 'timeout') {
    return { decision: { kind: 'timed_out' }, continuedCallId: null, askTimedOut: false }
  }
  return { decision: { kind: 'cancelled' }, continuedCallId: null, askTimedOut: false }
}

export class LiveDecisionSlotManager {
  private readonly deps: LiveDecisionSlotDeps
  private readonly active = new Map<string, Slot>()
  private readonly settled = new Map<string, SettledRecord>()
  private readonly fallbackTurnRefKeys = new Map<string, Set<string>>()
  private readonly slotListeners = new Set<InteractionSlotListener>()
  private readonly settledLimit = 256

  constructor(deps: LiveDecisionSlotDeps) {
    this.deps = deps
  }

  isEnrolled(executorId: string): boolean {
    const executor = this.deps.storage.getExecutor(executorId)
    return executor !== null && executor.mode !== 'unfollowed'
  }

  hasActiveTickets(executorId: string): boolean {
    return this.deps.storage.hasActiveTicketsForExecutor(executorId)
  }

  isBridgeActive(executorId: string): boolean {
    const executor = this.deps.storage.getExecutor(executorId)
    if (!executor || executor.archived) return false
    return executor.mode !== 'unfollowed' || this.hasActiveTickets(executorId)
  }

  private owningTicket(executorId: string): Ticket | null {
    const running = this.deps.storage.listRunningTicketsForExecutor(executorId)
    for (const ticket of running) {
      const phase = runningPhase(ticket, this.deps.isActiveVerdict?.(ticket.ticketId) ?? false)
      if (phase === 'executing' || phase === 'steering' || phase === 'waiting_background') {
        return ticket
      }
    }
    return null
  }

  isTicketOwningCurrentTurn(executorId: string): boolean {
    return this.owningTicket(executorId) !== null
  }

  activeSlots(executorId?: string): Array<{ requestId: string; executorId: string; state: SlotState; ticketId: string | null }> {
    return [...this.active.values()]
      .filter(slot => executorId === undefined || slot.request.executorId === executorId)
      .map(slot => ({
        requestId: slot.request.requestId,
        executorId: slot.request.executorId,
        state: slot.state,
        ticketId: slot.ticketId,
      }))
  }

  /** Read-only summaries for Resolve/Gate evidence; never mutates slots. */
  activeInteractionSummaries(): PendingInteractionSummary[] {
    return [...this.active.values()].map(slot => {
      const request = slot.request
      const base = {
        requestId: request.requestId,
        kind: request.kind,
        executorId: request.executorId,
        executorTitle: slot.executor.title,
        ticketId: slot.ticketId,
        createdAt: slot.createdAt,
      } satisfies Omit<PendingInteractionSummary, 'toolName' | 'callId' | 'question' | 'questions'>
      if (request.kind === 'approval') {
        return { ...base, toolName: request.toolName }
      }
      return {
        ...base,
        ...(request.timeout?.callId ? { callId: request.timeout.callId } : {}),
        ...(request.questions[0]?.question ? { question: request.questions[0].question } : {}),
        questions: request.questions.map(item => ({
          ...(item.id !== undefined ? { id: item.id } : {}),
          question: item.question,
        })),
      }
    })
  }

  /** Read-only complete cards for currently waiting-human slots. */
  activeInteractionCards(): PendingInteractionCard[] {
    return [...this.active.values()]
      .filter(slot => slot.state === 'waiting_human')
      .map(slot => this.cardFor(slot))
  }

  /** Subscribe to waiting-human card opening and CAS settlement. */
  onSlotChanged(listener: InteractionSlotListener): () => void {
    this.slotListeners.add(listener)
    return () => { this.slotListeners.delete(listener) }
  }

  private cardFor(slot: Slot): PendingInteractionCard {
    const request = slot.request
    const base = {
      requestId: request.requestId,
      kind: request.kind,
      intent: request.kind === 'approval' ? 'approval' as const : request.intent,
      executorId: request.executorId,
      executorTitle: slot.executor.title,
      ticketId: slot.ticketId,
      createdAt: slot.createdAt,
      ...(request.timeout?.mode !== undefined ? { timeoutMode: request.timeout.mode } : {}),
      ...(request.timeout?.remainingMs !== undefined ? { remainingMs: request.timeout.remainingMs } : {}),
      ...(request.timeout?.callId !== undefined ? { callId: request.timeout.callId } : {}),
      ...(slot.hint !== undefined ? { hint: slot.hint } : {}),
    } satisfies Omit<PendingInteractionCard, 'toolName' | 'detail' | 'questions'>
    if (request.kind === 'approval') {
      return {
        ...base,
        toolName: request.toolName,
        ...(request.detail !== undefined ? { detail: request.detail } : {}),
      }
    }
    return { ...base, questions: request.questions }
  }

  private emitSlotChange(event: InteractionSlotChangeEvent): void {
    for (const listener of [...this.slotListeners]) {
      try { listener(event) } catch { /* observers must not break interaction settlement */ }
    }
  }

  getTurnDeliveredRefKeys(executorId: string): Set<string> {
    return new Set(this.readTurnRefKeys(executorId))
  }

  consumeTurnDeliveredRefKeys(executorId: string): string[] {
    if (this.deps.turnRefKeys) return this.deps.turnRefKeys.consume(executorId)
    const keys = [...(this.fallbackTurnRefKeys.get(executorId) ?? [])].sort()
    this.fallbackTurnRefKeys.delete(executorId)
    return keys
  }

  clearTurnDeliveredRefKeys(executorId: string): void {
    if (this.deps.turnRefKeys) {
      this.deps.turnRefKeys.clear(executorId)
      return
    }
    this.fallbackTurnRefKeys.delete(executorId)
  }

  private readTurnRefKeys(executorId: string): ReadonlySet<string> {
    if (this.deps.turnRefKeys) return this.deps.turnRefKeys.get(executorId)
    return this.fallbackTurnRefKeys.get(executorId) ?? new Set<string>()
  }

  private addTurnRefKeys(executorId: string, keys: Iterable<string>): void {
    if (this.deps.turnRefKeys) {
      this.deps.turnRefKeys.add(executorId, keys)
      return
    }
    const current = this.fallbackTurnRefKeys.get(executorId) ?? new Set<string>()
    for (const key of keys) current.add(key)
    this.fallbackTurnRefKeys.set(executorId, current)
  }

  managedExecutorIds(): string[] {
    return this.deps.storage.listExecutors()
      .filter(executor => this.isBridgeActive(executor.executorId))
      .map(executor => executor.executorId)
  }

  syncManagedExecutors(): string[] {
    return this.managedExecutorIds()
  }

  private audit(entry: Record<string, unknown>): void {
    try { this.deps.audit?.(entry) } catch { /* audit failure must not break interaction handling */ }
  }

  private isSettled(slot: Slot): boolean {
    return slot.state === 'settled'
  }

  async handleInteraction(req: ExecutorInteractionRequest): Promise<InteractionDecision> {
    const executor = this.deps.storage.getExecutor(req.executorId)
    if (!executor || !this.isBridgeActive(req.executorId)) {
      return { kind: 'passthrough_to_native' }
    }
    const ticket = this.owningTicket(req.executorId)
    if (!this.isEnrolled(req.executorId) && ticket === null) {
      // Extended monitoring on an unfollowed session only intercepts turns owned by an active ticket.
      return { kind: 'passthrough_to_native' }
    }

    let resolveSlot: (decision: InteractionDecision) => void = () => { /* replaced below */ }
    const promise = new Promise<InteractionDecision>(resolve => { resolveSlot = resolve })
    const slot: Slot = {
      request: req,
      executor,
      ticket,
      state: 'assessing',
      createdAt: this.deps.clock.now(),
      ticketId: ticket?.ticketId ?? null,
      winner: null,
      decision: null,
      settledAt: null,
      resolve: resolveSlot,
      downstreamAbort: null,
      abortListener: null,
      cardNotified: false,
    }
    this.active.set(req.requestId, slot)
    const abortListener = (): void => { this.onAbort(slot) }
    slot.abortListener = abortListener
    req.signal.addEventListener('abort', abortListener, { once: true })
    if (req.signal.aborted) {
      queueMicrotask(() => this.onAbort(slot))
    } else {
      void this.assess(slot)
    }
    return promise
  }

  private onAbort(slot: Slot): void {
    if (this.isSettled(slot)) return
    const req = slot.request
    const { decision, continuedCallId, askTimedOut } = abortDecisionFor(req.signal.reason)
    if (askTimedOut && continuedCallId) {
      try {
        const questions = req.kind === 'question' ? req.questions : []
        this.deps.storage.putContinuedQuestion({
          callId: continuedCallId,
          ticketId: slot.ticketId,
          executorId: req.executorId,
          questionsJson: JSON.stringify(questions),
          createdAt: this.deps.clock.now(),
        })
        if (slot.ticketId !== null) {
          this.deps.storage.backfillContinuedTicketId(req.executorId, slot.ticketId)
        }
      } catch {
        // Fall through to the cancelled resolution; a storage error must not keep the slot hanging.
      }
      this.audit({
        event: 'interaction.continued',
        requestId: req.requestId,
        executorId: req.executorId,
        ticketId: slot.ticketId,
        callId: continuedCallId,
      })
      void this.deps.chat.notifySystemAlert({
        kind: 'other',
        message: `执行者 ${req.executorId} 的提问前台已超时（${continuedCallId}），已转后台待答，后续仍可补答`,
        executorId: req.executorId,
        ticketId: slot.ticketId ?? undefined,
      }).catch(() => {})
    } else if (decision.kind === 'timed_out') {
      this.audit({
        event: 'interaction.timed_out',
        requestId: req.requestId,
        executorId: req.executorId,
        ticketId: slot.ticketId,
        kind: req.kind,
      })
      void this.deps.chat.notifySystemAlert({
        kind: 'other',
        message: `[已超时] 执行者 ${req.executorId} 的${req.kind === 'approval' ? '审批' : '提问'}请求 ${req.requestId} 已超时失效`,
        executorId: req.executorId,
        ticketId: slot.ticketId ?? undefined,
      }).catch(() => {})
    }
    this.settleSlot(slot, decision, decision.kind === 'timed_out' ? 'timeout' : 'signal')
  }

  private async assess(slot: Slot): Promise<void> {
    const { request } = slot
    if (this.isSettled(slot)) return
    try {
      const decision = request.kind === 'approval'
        ? await this.assessApproval(slot, request)
        : await this.assessQuestion(slot, request)
      if (decision) {
        this.settleSlot(slot, decision, 'assessing')
        return
      }
      await this.enterWaitingHuman(slot)
    } catch {
      if (this.isSettled(slot)) return
      await this.enterWaitingHuman(slot)
    }
  }

  private async assessApproval(
    slot: Slot,
    request: Extract<ExecutorInteractionRequest, { kind: 'approval' }>,
  ): Promise<InteractionDecision | null> {
    const { executor, ticket } = slot
    const settings = this.deps.getSettings()
    const isInspector = ticket?.inspector === true || this.deps.isInspectorSession?.(executor.executorId) === true
    const readOnlyTicket = ticket?.accessMode === 'read'
    const readOnlyExecutor = executor.sandboxMode === 'read-only'

    if (isInspector) {
      this.audit({ event: 'approval.hard_deny', reason: 'inspector escalation', requestId: request.requestId, executorId: executor.executorId })
      return { kind: 'reject', note: 'inspector read-only session escalation denied' }
    }
    if (settings.approvalPolicy === 'strict') {
      return null
    }
    if (executor.mode !== 'dispatch' && !settings.observeAutoApprove) {
      return null
    }
    if (readOnlyTicket || readOnlyExecutor) {
      return null
    }
    try {
      const risk = await this.deps.judge.assessApprovalRisk({ request, ticket, executor, settings })
      if (risk.decision === 'allow_once') {
        this.audit({ event: 'approval.auto_allow', requestId: request.requestId, executorId: executor.executorId, toolName: request.toolName, reason: risk.reason ?? 'low risk' })
        return { kind: 'allow_once' }
      }
      if (risk.decision === 'hard_deny') {
        this.audit({ event: 'approval.hard_deny', requestId: request.requestId, executorId: executor.executorId, reason: risk.reason ?? 'risk' })
        return { kind: 'reject', note: risk.reason ?? 'approval denied' }
      }
      return null
    } catch {
      return null
    }
  }

  private async assessQuestion(
    slot: Slot,
    request: Extract<ExecutorInteractionRequest, { kind: 'question' }>,
  ): Promise<InteractionDecision | null> {
    if (request.intent !== 'question') return null
    const { executor, ticket } = slot
    const settings = this.deps.getSettings()
    const { allowed } = allowedCognitionsFor(this.deps.storage, executor)
    const delivered = new Set<string>(ticket ? [...deliveredRefKeys(ticket)] : [])
    for (const key of this.readTurnRefKeys(executor.executorId)) delivered.add(key)
    let assessment
    try {
      assessment = await this.deps.judge.assessQuestion({
        request,
        ticket,
        executor,
        settings,
        allowedCognitions: allowed,
        deliveredRefKeys: [...delivered],
      })
    } catch {
      return null
    }
    if (this.isSettled(slot) || request.signal.aborted) return null
    if (
      assessment.kind !== 'reference_request'
      || !Array.isArray(assessment.cognitionIds)
      || assessment.cognitionIds.length === 0
    ) return null
    const currentExecutor = this.deps.storage.getExecutor(executor.executorId) ?? executor
    const { allowed: currentAllowed } = allowedCognitionsFor(this.deps.storage, currentExecutor)
    const allowedById = new Map(currentAllowed.map(cognition => [cognition.cognitionId, cognition]))
    const currentTicket = slot.ticketId !== null ? this.deps.storage.getTicket(slot.ticketId) : null
    const currentDelivered = new Set<string>(currentTicket ? [...deliveredRefKeys(currentTicket)] : [])
    for (const key of this.readTurnRefKeys(executor.executorId)) currentDelivered.add(key)
    const selection = selectReferenceDeliveries({
      cognitionIds: assessment.cognitionIds,
      allowedById,
      delivered: currentDelivered,
      retiredReplacement: cognitionId => {
        const existing = this.deps.storage.getCognition(cognitionId)
        return existing?.status === 'retired' && existing.replacedBy ? existing.replacedBy : null
      },
    })
    if (selection.kind === 'retired') {
      slot.hint = `参考资料 ${selection.cognitionId} 已废弃，已由 ${selection.replacedBy} 替代`
      this.audit({
        event: 'question.reference_retired',
        requestId: request.requestId,
        executorId: executor.executorId,
        cognitionId: selection.cognitionId,
        replacedBy: selection.replacedBy,
      })
      return null
    }
    if (selection.kind !== 'ok') return null
    const chosen = selection.chosen
    this.addTurnRefKeys(executor.executorId, selection.keys)
    const text = formatSelectedReferenceAnswer(chosen)
    this.audit({ event: 'question.reference_delivery', requestId: request.requestId, executorId: executor.executorId, cognitionIds: selectedReferenceIds(chosen) })
    return { kind: 'answer', answers: text }
  }

  private async enterWaitingHuman(slot: Slot): Promise<void> {
    if (this.isSettled(slot)) return
    if (slot.state === 'assessing') {
      slot.state = 'waiting_human'
    } else {
      return
    }
    slot.cardNotified = true
    this.emitSlotChange({ kind: 'opened', card: this.cardFor(slot) })
    const request = slot.request
    try {
      await this.deps.chat.notifyInteractionCard({
        requestId: request.requestId,
        executorId: request.executorId,
        kind: request.kind,
        ticketId: slot.ticketId ?? undefined,
        toolName: request.kind === 'approval' ? request.toolName : undefined,
        ...(request.kind === 'approval' && request.detail !== undefined ? { detail: request.detail } : {}),
        questions: request.kind === 'question' ? request.questions : undefined,
        timeoutMode: request.timeout?.mode,
        remainingMs: request.timeout?.remainingMs,
        callId: request.timeout?.callId,
        ...(slot.hint ? { hint: slot.hint } : {}),
      })
    } catch {
      // A missing notification channel must not prevent the slot from accepting a later answer.
    }
    if (this.isSettled(slot)) return
    if (!slot.request.fallbackToNativeUi) return
    const downstreamAbort = new AbortController()
    slot.downstreamAbort = downstreamAbort
    const fallback = slot.request.fallbackToNativeUi
    void fallback({ signal: downstreamAbort.signal })
      .then((outcome: NativeInteractionOutcome) => {
        if (outcome.kind === 'unavailable') return
        this.settleSlot(slot, outcome, 'native_ui')
      })
      .catch(() => { /* aborted by a winning chat/board decision or by unfollow */ })
  }

  private settleSlot(slot: Slot, decision: InteractionDecision, winner: SlotWinner): void {
    if (this.isSettled(slot)) return
    slot.state = 'settled'
    slot.winner = winner
    slot.decision = decision
    slot.settledAt = this.deps.clock.now()
    if (slot.abortListener) slot.request.signal.removeEventListener('abort', slot.abortListener)
    if (winner !== 'native_ui' && slot.downstreamAbort) {
      try { slot.downstreamAbort.abort() } catch { /* ignore */ }
    }
    if (decision.kind === 'reject' && decision.note) {
      this.audit({ event: 'approval.reject_note', requestId: slot.request.requestId, executorId: slot.request.executorId, note: decision.note })
      try { void this.deps.onRejectNote?.(slot.request.executorId, decision.note) } catch { /* ignore */ }
    }
    this.active.delete(slot.request.requestId)
    this.settled.set(slot.request.requestId, { winner, decision, settledAt: slot.settledAt })
    while (this.settled.size > this.settledLimit) {
      const first = this.settled.keys().next()
      if (first.done) break
      this.settled.delete(first.value)
    }
    // Only slots that actually emitted an opened card may emit a paired settlement.
    if (winner !== 'assessing' && slot.cardNotified) {
      this.emitSlotChange({
        kind: 'settled',
        requestId: slot.request.requestId,
        executorId: slot.request.executorId,
        ticketId: slot.ticketId,
        winner,
      })
    }
    if (winner === 'native_ui' && slot.cardNotified) {
      try {
        const notify = this.deps.chat.notifyInteractionSettled
        if (notify !== undefined) {
          void notify.call(this.deps.chat, {
            requestId: slot.request.requestId,
            executorId: slot.request.executorId,
            kind: slot.request.kind,
            ...(slot.ticketId !== null ? { ticketId: slot.ticketId } : {}),
            winner,
            outcome: decision.kind,
          }).catch(() => { /* Chat sync must not block settlement */ })
        }
      } catch { /* optional notification channel */ }
    }
    slot.resolve(decision)
  }

  trySettle(
    requestId: string,
    decision: InteractionResolution,
    winner: SlotWinner = 'chat',
  ): { ok: boolean; code?: string; winner?: string; outcome?: InteractionDecision; reason?: string } {
    const slot = this.active.get(requestId)
    if (!slot) {
      const settled = this.settled.get(requestId)
      if (settled) return { ok: false, code: 'already_decided', winner: settled.winner, outcome: settled.decision }
      return { ok: false, code: 'not_found', reason: 'interaction request not found' }
    }
    this.settleSlot(slot, decision, winner)
    return { ok: true, winner, outcome: decision }
  }

  async respondInteraction(
    requestId: string,
    resolution: InteractionResolution,
    winner: SlotWinner = 'chat',
  ): Promise<{ ok: boolean; code?: string; winner?: string; outcome?: InteractionDecision; reason?: string }> {
    const result = this.trySettle(requestId, resolution, winner)
    return result
  }

  /** Board/UI calls this when the user opens a fail-closed card to start answering. */
  async holdInteraction(requestId: string): Promise<boolean> {
    const slot = this.active.get(requestId)
    if (!slot || slot.state === 'settled') return false
    const hold = slot.request.timeout?.hold
    if (!hold) return false
    try {
      return await hold()
    } catch {
      return false
    }
  }

  settleAllForStop(executorId: string, mode: 'reject' | 'cancelled' | 'timed_out' = 'reject'): number {
    const decision: InteractionResolution = mode === 'reject'
      ? { kind: 'reject' }
      : mode === 'cancelled'
        ? { kind: 'cancelled' }
        : { kind: 'timed_out' }
    let count = 0
    for (const slot of [...this.active.values()]) {
      if (slot.request.executorId !== executorId) continue
      this.settleSlot(slot, decision, 'stop')
      count += 1
    }
    return count
  }

  settleAllForInterruptSteer(executorId: string): number {
    return this.settleAllForStop(executorId, 'cancelled')
  }

  backfillActiveTicketId(executorId: string, ticketId: string): number {
    const ticket = this.deps.storage.getTicket(ticketId)
    let count = 0
    for (const slot of this.active.values()) {
      if (slot.request.executorId !== executorId || slot.ticketId !== null) continue
      slot.ticketId = ticketId
      slot.ticket = ticket
      count += 1
    }
    return count
  }

  settleUnownedForUnfollow(executorId: string): number {
    let count = 0
    for (const slot of [...this.active.values()]) {
      if (slot.request.executorId !== executorId || slot.ticketId !== null) continue
      this.settleSlot(slot, { kind: 'passthrough_to_native' }, 'unfollow')
      count += 1
    }
    return count
  }

  settleAllForUnfollow(executorId: string): InteractionDecision {
    for (const slot of [...this.active.values()]) {
      if (slot.request.executorId !== executorId) continue
      this.settleSlot(slot, { kind: 'passthrough_to_native' }, 'unfollow')
    }
    this.clearTurnDeliveredRefKeys(executorId)
    return { kind: 'passthrough_to_native' }
  }

  /** Test / diagnostics helper; does not introduce a timer. */
  async drain(): Promise<void> {
    // Assessment work settles the returned promise, so callers waiting on handleInteraction are
    // already synchronized. This hook exists for call sites that want a deterministic barrier.
    await Promise.resolve()
  }
}
