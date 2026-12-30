import type { ExecutorEvent } from '../../executor/types.ts'
import type { ExecutorRegistry } from '../../executor/registry.ts'
import { autoRetryCount, currentAttempt, deliveredRefKeys, pendingSteerMessageIds, runningPhase } from '../../storage/rules.ts'
import type { CursorAdvance } from '../../storage/storage.ts'
import type { BlockerCode, Executor, Ticket } from '../../storage/types.ts'
import type { TurnEndSnapshot, TurnVerdict, TurnVerdictInput } from '../ports.ts'
import { isRetryableTurnEnd } from './ticket-dispatcher.ts'
import { invalidTurnVerdictReason } from '../judge/validators.ts'
import {
  allowedCognitionsFor,
  buildReferenceCollections,
  formatSelectedReferenceAnswer,
  isReferenceCollectionId,
  referenceCollectionScopeOf,
  selectReferenceDeliveries,
  workspaceIdFromOverviewRefId,
} from './question-reference-policy.ts'
import { decideRunningTurnEnd, planVerdict, snapshotFromTurnEnd } from './ticket-transitions.ts'
import type { ReleaseMode } from './ticket-transitions.ts'
import type { ActiveVerdictEntry } from './ticket-runtime-state.ts'
import type { TicketEngineHost } from './ticket-engine-host.ts'

export class TicketVerdictWindow {
  private readonly host: TicketEngineHost

  constructor(host: TicketEngineHost) {
    this.host = host
  }

  enterTurnEndVerdictSync(
    event: Extract<ExecutorEvent, { type: 'turn_end' }>,
    running: Ticket,
    commitSeq: number,
    effects: Array<() => Promise<void>>,
  ): void {
    const attempt = currentAttempt(running)
    if (!attempt || attempt.claimedSeq == null) return
    const snapshot = snapshotFromTurnEnd(event, running.ticketId, attempt.attemptNo, attempt.claimedSeq)
    const transientRetry = isRetryableTurnEnd(event.stopReason, event.error, event.finalText) && autoRetryCount(running) < 1
    const entry: ActiveVerdictEntry = {
      ticketId: running.ticketId,
      executorId: event.executorId,
      attemptNo: attempt.attemptNo,
      claimedSeq: attempt.claimedSeq,
      endSeq: event.seq,
      commitSeq,
      baseVersion: running.version,
      snapshot,
      transientRetry,
      transientError: event.error ?? (event.stopReason === 'limit' ? 'turn_limit_reached' : null),
      allowWaitingBackground: true,
    }
    this.host.state.activeVerdicts.set(running.ticketId, entry)
    effects.push(async () => {
      this.host.deps.tasks.track(this.host.deps.locks.outside(() => this.processVerdict(running.ticketId)))
    })
  }


  handleTurnEndSync(
    event: Extract<ExecutorEvent, { type: 'turn_end' }>,
    executor: Executor,
    effects: Array<() => Promise<void>>,
  ): void {
    const forwardTurn = this.host.state.forwardTurn.delete(event.executorId)
    const running = this.host.runningTicket(event.executorId)
    const phase = running ? runningPhase(running, this.host.state.activeVerdicts.has(running.ticketId)) : null

    if (!running || phase === null || phase === 'unclaimed') {
      // Non-Ria turn finished (or prior human turn while a ticket sits unclaimed in inbox).
      this.host.observed?.clearIgnoringCurrentTurn(event.executorId)
      this.host.deps.liveDecision.clearTurnDeliveredRefKeys(event.executorId)
      if (event.stopReason === 'aborted' && this.host.state.expectStoppedAbort.delete(event.executorId)) {
        // Late turn_end(aborted) from an explicit stop/pause/cancel: idempotently consume cursor only.
        this.host.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
        return
      }
      const snapshot = snapshotFromTurnEnd(event)
      if (executor.mode === 'unfollowed') {
        this.host.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
        return
      }
      if (forwardTurn) {
        // Plain forwards have no ticket semantics. Reply to Chat directly and
        // never let a stale failed/blocked ticket hijack the turn via post-hoc.
        this.host.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
        effects.push(() => this.host.notifier.replyToSession(event.executorId, snapshot.finalText, event.stopReason, event.error))
        return
      }
      const allowPostHoc = event.stopReason !== 'aborted' && event.stopReason !== 'interrupted'
      const candidates = allowPostHoc ? this.host.postHoc.postHocCandidates(event.executorId) : []
      if (candidates.length === 1) {
        // Hold committed cursor & pause subsequent events until async post-hoc attribution finishes.
        const generation = this.host.state.enterPostHocWindow(event.executorId, event.seq)
        const candidate = candidates[0]!
        effects.push(async () => {
          this.host.deps.tasks.track(this.host.deps.locks.outside(() => this.host.postHoc.runPostHocWindow(event.executorId, candidate, snapshot, event.error, generation)))
        })
        return
      }
      this.host.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
      if (candidates.length > 1) {
        effects.push(() => this.host.notifier.notifyAlert('多个候选工单需要用户确认，已保守跳过事后归因', 'other', event.executorId))
      }
      effects.push(() => this.host.notifier.replyToSession(event.executorId, snapshot.finalText, event.stopReason, event.error))
      return
    }

    const cursor: CursorAdvance = { executorId: event.executorId, seq: event.seq, at: event.at }
    const decision = decideRunningTurnEnd({
      phase,
      stopReason: event.stopReason,
      pendingSteerMessageIds: pendingSteerMessageIds(running),
    })
    if (decision.kind === 'settle_blocked') {
      this.host.state.deferredSteeringTurnEnd.delete(event.executorId)
      const staleMessageIds = [...running.pendingMessageIds]
      const blocked = this.host.deps.storage.settleTicket(
        running.ticketId,
        'blocked',
        {
          blockerCode: decision.blockerCode,
          blockerMessage: decision.message,
          attemptMode: 'finalize_current',
          attemptOutcome: 'blocked',
          endSeq: event.seq,
          latestReply: event.finalText,
          summary: decision.summary,
        },
        'system:ticket-engine',
        Math.max(event.at, running.updatedAt),
        running.version,
        cursor,
      )
      this.host.deps.liveDecision.clearTurnDeliveredRefKeys(event.executorId)
      this.host.queueOrphanMessageCleanup(event.executorId, staleMessageIds, effects)
      effects.push(async () => this.host.postSettlement(blocked, { claimed: true, executorId: event.executorId, release: 'block_queued' }))
      return
    }
    if (decision.kind === 'hold_for_steer') {
      // A steer is still queued behind this turn; hold settlement and remember this turn_end in case the steer is later discarded.
      this.host.state.deferredSteeringTurnEnd.set(event.executorId, event)
      return
    }

    this.host.state.deferredSteeringTurnEnd.delete(event.executorId)
    this.enterTurnEndVerdictSync(event, running, event.seq, effects)
  }


  handleBackgroundSettledSync(
    event: Extract<ExecutorEvent, { type: 'background_settled' }>,
    executor: Executor,
    probeStatus: 'idle' | 'busy' | 'unreachable' | 'archived',
    effects: Array<() => Promise<void>>,
  ): void {
    const running = this.host.runningTicket(event.executorId)
    if (!running) {
      if (event.seq != null) this.host.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
      return
    }
    const remaining = running.backgroundWorkIds.filter(id => !event.settledIds.includes(id))
    if (remaining.length > 0 || event.wokeNextTurn || probeStatus === 'busy' || probeStatus === 'unreachable') {
      const updated = this.host.deps.storage.appendTicketEvent(
        {
          ticketId: running.ticketId,
          type: 'ticket.background_updated',
          payload: { backgroundWorkIds: remaining },
          actor: 'system:executor',
          at: Math.max(event.at, running.updatedAt),
        },
        running.version,
        event.seq != null ? { executorId: event.executorId, seq: event.seq, at: event.at } : null,
      )
      effects.push(() => this.host.notifier.notifyTicket('ticket.background_updated', updated))
      return
    }

    // All background work settled, host did not wake a new turn, and session is idle -> single verdict with allowWaitingBackground=false.
    const attempt = currentAttempt(running)
    if (!attempt || attempt.claimedSeq == null) return
    const lastSeq = event.seq ?? executor.lastObservedSeq
    const snapshot: TurnEndSnapshot = {
      ticketId: running.ticketId,
      executorId: event.executorId,
      attemptNo: attempt.attemptNo,
      claimedSeq: attempt.claimedSeq,
      endSeq: lastSeq,
      stopReason: 'completed',
      finalText: event.summary,
      deliverables: [],
      activeBackground: [],
      at: event.at,
    }
    this.host.state.activeVerdicts.set(running.ticketId, {
      ticketId: running.ticketId,
      executorId: event.executorId,
      attemptNo: attempt.attemptNo,
      claimedSeq: attempt.claimedSeq,
      endSeq: lastSeq,
      commitSeq: event.seq ?? null,
      baseVersion: running.version,
      snapshot,
      transientRetry: false,
      transientError: null,
      allowWaitingBackground: false,
    })
    effects.push(async () => {
      this.host.deps.tasks.track(this.host.deps.locks.outside(() => this.processVerdict(running.ticketId)))
    })
  }

  // ---------- unified activeVerdicts exit & verdict processing ----------


  private turnSteersFor(entry: ActiveVerdictEntry): { humanSteers: TurnVerdictInput['humanSteers']; contextAssistSeen: boolean } {
    const list = this.host.state.turnInputs.get(entry.executorId) ?? []
    const humanSteers: TurnVerdictInput['humanSteers'] = []
    let contextAssistSeen = false
    for (const input of list) {
      if (input.seq < entry.claimedSeq || input.seq > entry.endSeq) continue
      if (input.contextAssist) {
        contextAssistSeen = true
        continue
      }
      if (input.origin === 'human' || input.origin === 'ria_steer' || input.origin === 'ria_forward') {
        humanSteers.push({ seq: input.seq, text: input.text, origin: input.origin, messageId: input.messageId })
      }
    }
    return { humanSteers, contextAssistSeen }
  }


  private async evaluateVerdictOnce(
    entry: ActiveVerdictEntry,
    ticket: Ticket,
    executor: Executor,
    steers: { humanSteers: TurnVerdictInput['humanSteers']; contextAssistSeen: boolean },
    allowWaitingBackground: boolean,
  ): Promise<Exclude<TurnVerdict, { kind: 'unrelated' }>> {
    const { allowed } = allowedCognitionsFor(this.host.deps.storage, executor)
    const delivered = [
      ...new Set<string>([
        ...deliveredRefKeys(ticket),
        ...this.host.deps.liveDecision.getTurnDeliveredRefKeys(executor.executorId),
      ]),
    ]
    let verdict: TurnVerdict
    try {
      verdict = await this.host.deps.judge.evaluateTurnVerdict({
        ticket,
        executor,
        snapshot: entry.snapshot,
        humanSteers: steers.humanSteers,
        contextAssistSeen: steers.contextAssistSeen,
        allowWaitingBackground,
        allowedCognitions: allowed,
        deliveredRefKeys: delivered,
      })
    } catch (error) {
      verdict = {
        kind: 'blocked',
        blockerCode: 'verdict_unavailable',
        blockerMessage: `回合裁决不可用：${error instanceof Error ? error.message : String(error)}`,
      }
    }
    const invalidReason = invalidTurnVerdictReason(verdict)
    if (invalidReason !== null) {
      return { kind: 'blocked', blockerCode: 'verdict_unavailable', blockerMessage: `回合裁决格式无效：${invalidReason}` }
    }
    if (verdict.kind === 'unrelated') {
      return { kind: 'blocked', blockerCode: 'verdict_unavailable', blockerMessage: '回合裁决返回 unrelated，按 Fail-closed 处理' }
    }
    if (verdict.kind === 'waiting_background' && !allowWaitingBackground) {
      return { kind: 'blocked', blockerCode: 'verdict_unavailable', blockerMessage: '后台工作已全部结清但裁决仍返回 waiting_background，按 Fail-closed 处理' }
    }
    return verdict
  }


  private async processVerdict(ticketId: string): Promise<void> {
    const entry = this.host.state.activeVerdicts.get(ticketId)
    if (!entry) return
    const ticket = this.host.deps.storage.getTicket(ticketId)
    const executor = this.host.deps.storage.getExecutor(entry.executorId)
    if (!ticket || !executor) {
      this.host.state.activeVerdicts.delete(ticketId)
      this.host.deps.liveDecision.clearTurnDeliveredRefKeys(entry.executorId)
      await this.host.effects.finishExecutorExit(entry.executorId, { release: 'none' })
      return
    }
    if (entry.transientRetry) {
      await this.retryTransientInSlot(entry)
      return
    }
    const steers = this.turnSteersFor(entry)
    let verdict = await this.evaluateVerdictOnce(entry, ticket, executor, steers, entry.allowWaitingBackground)

    if (verdict.kind === 'waiting_background') {
      let probe: Awaited<ReturnType<ExecutorRegistry['probe']>>
      try { probe = await this.host.deps.registry.probe(entry.executorId) } catch { probe = { status: 'unreachable' } }
      const requested = [...new Set(verdict.backgroundWorkIds)]
      const liveSet = probe.activeBackground ? new Set(probe.activeBackground.map(item => item.id)) : null
      const liveWaitIds = liveSet ? requested.filter(id => liveSet.has(id)) : requested
      if (liveWaitIds.length > 0) {
        verdict = { ...verdict, backgroundWorkIds: liveWaitIds }
      } else if (this.host.hasDeferredTurnEnd(entry.executorId) || probe.status === 'busy' || probe.status === 'unreachable') {
        // Background already settled into a new turn (or a newer turn_end is buffered): clear backgroundWorkIds and wait for it.
        verdict = { ...verdict, backgroundWorkIds: [] }
      } else {
        // Background already finished and session is idle without waking a new turn: re-run TurnVerdict once with allowWaitingBackground=false.
        if (this.host.state.activeVerdicts.get(ticketId) !== entry) return
        verdict = await this.evaluateVerdictOnce(entry, ticket, executor, steers, false)
      }
    }

    await this.applyVerdict(entry, verdict)
  }

  /**
   * THE single exit protocol for activeVerdicts: commits ticket event + lastObservedSeq
   * in ONE atomic SQLite transaction, removes activeVerdicts, clears turnDeliveredRefKeys,
   * drains deferredEvents[E], and applies the uniform slot-release invariant.
   */

  private async exitActiveVerdict(
    entry: ActiveVerdictEntry,
    commit: (
      current: Ticket,
      cursor: CursorAdvance | null,
      now: number,
      releaseEntry: () => void,
    ) => { ticket: Ticket | null; event: string; release: ReleaseMode; reason?: string } | Promise<{ ticket: Ticket | null; event: string; release: ReleaseMode; reason?: string }>,
  ): Promise<void> {
    let outcome: { ticket: Ticket | null; event: string; release: ReleaseMode; reason?: string } | null = null
    const releaseEntry = (): void => {
      if (this.host.state.activeVerdicts.get(entry.ticketId) === entry) {
        this.host.state.activeVerdicts.delete(entry.ticketId)
      }
      this.host.deps.liveDecision.clearTurnDeliveredRefKeys(entry.executorId)
    }
    await this.host.deps.locks.withTicketLock(entry.ticketId, () => this.host.deps.locks.withExecutorLock(entry.executorId, async () => {
      if (this.host.state.activeVerdicts.get(entry.ticketId) !== entry) return
      if (entry.generation !== undefined && !this.host.state.isCurrentGeneration(entry.executorId, entry.generation)) return
      const current = this.host.deps.storage.getTicket(entry.ticketId)
      if (!current || current.status !== 'running' || current.version !== entry.baseVersion) {
        releaseEntry()
        return
      }
      const now = Math.max(this.host.deps.clock.now(), current.updatedAt, entry.snapshot.at)
      const cursor: CursorAdvance | null = entry.commitSeq != null
        ? { executorId: entry.executorId, seq: entry.commitSeq, at: now }
        : null
      try {
        const res = commit(current, cursor, now, releaseEntry)
        outcome = res instanceof Promise ? await res : res
      } finally {
        releaseEntry()
      }
    }))

    if (!outcome) {
      await this.host.effects.finishExecutorExit(entry.executorId, { release: 'none' })
      return
    }
    const resolved = outcome as { ticket: Ticket | null; event: string; release: ReleaseMode; reason?: string }
    await this.host.effects.flush()
    if (resolved.ticket && resolved.event !== 'ticket.settled') {
      await this.host.notifier.notifyTicket(resolved.event, resolved.ticket, resolved.reason)
    }
    await this.host.effects.finishExecutorExit(entry.executorId, { release: resolved.release })
  }


  private async applyVerdict(
    entry: ActiveVerdictEntry,
    verdict: Exclude<TurnVerdict, { kind: 'unrelated' }>,
  ): Promise<void> {
    await this.exitActiveVerdict(entry, (current, cursor, now, releaseEntry) => {
      if (verdict.kind === 'request_references') {
        return this.commitRequestReferences(entry, current, verdict, cursor, now, releaseEntry)
      }
      const plan = planVerdict(entry, verdict)
      if (plan.kind === 'background') {
        const updated = this.host.deps.storage.appendTicketEvent(
          {
            ticketId: entry.ticketId,
            type: 'ticket.background_updated',
            payload: { backgroundWorkIds: plan.backgroundWorkIds },
            actor: 'system:verdict',
            at: now,
          },
          current.version,
          cursor,
        )
        releaseEntry()
        return { ticket: updated, event: 'ticket.background_updated', release: 'none' }
      }
      const settled = this.host.deps.storage.transaction(() => {
        const next = this.host.deps.storage.settleTicket(
          entry.ticketId,
          plan.status,
          plan.payload,
          'system:verdict',
          now,
          current.version,
          cursor,
        )
        this.host.applyOptionalTopicTitleSync(current.topicId, plan.topicTitle, now)
        return next
      })
      releaseEntry()
      return { ticket: settled, event: 'ticket.settled', release: plan.release, reason: plan.reason }
    })
  }


  private async commitRequestReferences(
    entry: ActiveVerdictEntry,
    current: Ticket,
    verdict: Extract<TurnVerdict, { kind: 'request_references' }>,
    cursor: CursorAdvance | null,
    now: number,
    releaseEntry: () => void,
  ): Promise<{ ticket: Ticket | null; event: string; release: ReleaseMode; reason?: string }> {
    const executor = this.host.deps.storage.getExecutor(entry.executorId)
    if (!executor) {
      releaseEntry()
      return { ticket: null, event: 'ticket.settled', release: 'none' }
    }

    const blockWith = (code: BlockerCode, message: string) => {
      const settled = this.host.deps.storage.settleTicket(
        current.ticketId,
        'blocked',
        {
          blockerCode: code,
          blockerMessage: message,
          attemptMode: 'finalize_current',
          attemptOutcome: 'blocked',
          endSeq: entry.endSeq,
          latestReply: entry.snapshot.finalText,
          summary: message,
        },
        'system:verdict',
        now,
        current.version,
        cursor,
      )
      releaseEntry()
      return { ticket: settled, event: 'ticket.settled', release: 'block_queued' as const, reason: message }
    }

    // Check settlement-window human interjection (events queued while TurnVerdict ran) AND executor busyness.
    if (this.host.hasDeferredHumanInput(entry.executorId)) {
      return blockWith('need_clarification', '结算期间出现人类插话，请确认后再继续')
    }
    const { allowed, scopes } = allowedCognitionsFor(this.host.deps.storage, executor)
    const allowedById = new Map(allowed.map(cognition => [cognition.cognitionId, cognition]))
    const collectionsById = new Map(
      buildReferenceCollections(allowed).map(collection => [collection.collectionId, collection]),
    )
    const delivered = deliveredRefKeys(current)
    const turnKeys = this.host.deps.liveDecision.getTurnDeliveredRefKeys(entry.executorId)
    const selection = selectReferenceDeliveries({
      cognitionIds: verdict.cognitionIds,
      allowedById,
      collectionsById,
      delivered: new Set<string>([...delivered, ...turnKeys]),
      retiredReplacement: cognitionId => {
        const existing = this.host.deps.storage.getCognition(cognitionId)
        return existing?.status === 'retired' && existing.replacedBy ? existing.replacedBy : null
      },
    })
    if (selection.kind === 'retired') {
      return blockWith('need_clarification', `请求的参考资料不可用：${selection.cognitionId}，已由 ${selection.replacedBy} 替代`)
    }
    if (selection.kind === 'rejected') {
      if (selection.reason === 'duplicate') {
        return blockWith('need_clarification', `参考资料同版本已交付，重复索取：${selection.duplicateKey ?? selection.referenceId}`)
      }
      const referenceId = selection.referenceId
      if (isReferenceCollectionId(referenceId)) {
        const scope = referenceCollectionScopeOf(referenceId)
        if (scope !== null && !scopes.has(scope)) {
          return blockWith('need_clarification', `请求的参考资料超出允许范围：${referenceId}`)
        }
        return blockWith('need_clarification', `请求的参考资料不存在：${referenceId}`)
      }
      const overviewWsId = workspaceIdFromOverviewRefId(referenceId)
      if (overviewWsId !== null) {
        const targetWorkspace = this.host.deps.storage.getWorkspace(overviewWsId)
        if (targetWorkspace !== null && !scopes.has(`project:${targetWorkspace.workspaceId}`)) {
          return blockWith('need_clarification', `请求的参考资料超出允许范围：${referenceId}`)
        }
        return blockWith('need_clarification', `请求的参考资料不存在：${referenceId}`)
      }
      const stored = this.host.deps.storage.getCognition(referenceId)
      if (!stored) return blockWith('need_clarification', `请求的参考资料不存在：${referenceId}`)
      if (stored.status !== 'active') {
        const hint = stored.replacedBy ? `，已由 ${stored.replacedBy} 替代` : ''
        return blockWith('need_clarification', `请求的参考资料不可用：${referenceId}${hint}`)
      }
      if (!scopes.has(stored.scope)) {
        return blockWith('need_clarification', `请求的参考资料超出允许范围：${referenceId}`)
      }
      return blockWith('need_clarification', `请求的参考资料不可用：${referenceId}`)
    }
    const requested = selection.chosen
    if (requested.length === 0) return blockWith('need_clarification', '资料索取为空')

    let probeStatus: 'idle' | 'busy' | 'unreachable' | 'archived' = 'busy'
    try { probeStatus = (await this.host.deps.registry.probe(entry.executorId, { mode: 'fast' })).status } catch { /* busy */ }
    if (probeStatus === 'busy' || probeStatus === 'unreachable') {
      return blockWith('need_clarification', '执行者在结算窗内仍忙碌，无法交付参考资料')
    }

    const deliveredList = [...new Set<string>([...delivered, ...turnKeys, ...selection.keys])].sort()
    const text = formatSelectedReferenceAnswer(requested)
    const wal = await this.host.dispatcher.continueInSlot({
      ticket: current,
      executor,
      text,
      trigger: 'reference_delivery',
      prevOutcome: 'reference_requested',
      prevEndSeq: entry.endSeq,
      prevSummary: verdict.summary ?? null,
      deliveredRefKeys: deliveredList,
      actor: 'system:verdict',
      at: now,
      commitSeq: entry.commitSeq,
    })
    if (!wal.ok) {
      return blockWith('environment_lost', `参考资料投递失败：${wal.error}`)
    }
    this.host.deps.liveDecision.consumeTurnDeliveredRefKeys(entry.executorId)
    releaseEntry()
    return { ticket: wal.ticket, event: 'ticket.dispatched', release: 'none', reason: 'reference_delivery' }
  }


  private async retryTransientInSlot(entry: ActiveVerdictEntry): Promise<void> {
    await this.exitActiveVerdict(entry, async (current, cursor, now, releaseEntry) => {
      const executor = this.host.deps.storage.getExecutor(entry.executorId)
      if (!executor) {
        releaseEntry()
        return { ticket: null, event: 'ticket.settled', release: 'none' }
      }
      const text = this.host.dispatcher.buildFullBrief(current, executor, 'in_slot_transient')
      const prevError = entry.transientError ?? entry.snapshot.finalText
      const wal = await this.host.dispatcher.continueInSlot({
        ticket: current,
        executor,
        text,
        trigger: 'auto_retry',
        prevOutcome: 'transient_error',
        prevEndSeq: entry.endSeq,
        prevError,
        actor: 'system:verdict',
        at: now,
        commitSeq: entry.commitSeq,
      })
      if (!wal.ok) {
        const failed = this.host.deps.storage.settleTicket(
          current.ticketId,
          'failed',
          {
            attemptMode: 'finalize_current',
            attemptOutcome: 'failed',
            resolution: { outcome: 'failed', summary: null, reason: wal.error },
            error: wal.error,
            latestReply: entry.snapshot.finalText,
            endSeq: entry.endSeq,
          },
          'system:verdict',
          now,
          current.version,
          cursor,
        )
        releaseEntry()
        return { ticket: failed, event: 'ticket.settled', release: 'block_queued', reason: wal.error }
      }
      releaseEntry()
      return { ticket: wal.ticket, event: 'ticket.dispatched', release: 'none', reason: 'in_slot_transient_retry' }
    })
  }

  // ---------- dispatch facade ----------

}
