import type { ExecutorEvent } from '../../executor/types.ts'
import { blockerOwner, hasAppliedFollower, ticketExecutorId } from '../../storage/rules.ts'
import { executorCompatibilityIssue } from './executor-compat.ts'
import type { CursorAdvance } from '../../storage/storage.ts'
import type { Executor, Ticket } from '../../storage/types.ts'
import type { TurnEndSnapshot, TurnVerdict } from '../ports.ts'
import { invalidTurnVerdictReason } from '../judge/validators.ts'
import type { TicketEngineHost } from './ticket-engine-host.ts'
import type { AnswerContinuedResult } from './ticket-engine.ts'

export class TicketPostHocController {
  private readonly host: TicketEngineHost

  constructor(host: TicketEngineHost) {
    this.host = host
  }

  private executorCanResumeTicket(ticket: Ticket, executor: Executor): boolean {
    if (ticket.follows.length > 0 && ticket.followAppliedAt === null) {
      const hasActiveUpstream = ticket.follows.some(upstreamId => {
        const upstream = this.host.deps.storage.getTicket(upstreamId)
        return upstream !== null && (upstream.status === 'open' || upstream.status === 'running')
      })
      if (hasActiveUpstream) return false
    }
    const driver = this.host.deps.registry.getDriver(executor.driverId)
    return executorCompatibilityIssue(ticket, executor, driver?.capabilities) === null
  }


  async answerContinuedQuestion(callId: string, answers: unknown): Promise<AnswerContinuedResult> {
    const row = this.host.deps.storage.getContinuedQuestion(callId)
    if (!row) {
      return { ok: false, code: 'not_found', reason: `continued question ${callId} not found` }
    }
    const execute = async (): Promise<AnswerContinuedResult> => {
      const currentRow = this.host.deps.storage.getContinuedQuestion(callId)
      if (!currentRow) {
        return { ok: false, code: 'not_found', reason: `continued question ${callId} not found` }
      }
      const running = this.host.runningTicket(currentRow.executorId)
      if (running && running.ticketId !== currentRow.ticketId) {
        return {
          ok: false,
          code: 'crosstalk_blocked',
          runningTicketId: running.ticketId,
          reason: `执行者 ${currentRow.executorId} 当前正在运行无关工单 ${running.ticketId}，请等待其结束后再补答`,
        }
      }
      try {
        await this.host.deps.registry.answerContinuedQuestion(currentRow.executorId, callId, answers)
      } catch (error) {
        return { ok: false, code: 'delivery_failed', reason: error instanceof Error ? error.message : String(error) }
      }
      this.host.deps.storage.deleteContinuedQuestion(callId)
      let resumed: Ticket | null = null
      if (currentRow.ticketId !== null && !running) {
        const ticket = this.host.deps.storage.getTicket(currentRow.ticketId)
        const executor = this.host.deps.storage.getExecutor(currentRow.executorId)
        if (
          ticket
          && executor
          && ticket.status === 'blocked'
          && blockerOwner(ticket.blockerCode) === 'user'
          && this.executorCanResumeTicket(ticket, executor)
        ) {
          const now = Math.max(this.host.deps.clock.now(), ticket.updatedAt)
          resumed = this.host.deps.storage.appendTicketEvent(
            {
              ticketId: ticket.ticketId,
              type: 'ticket.dispatched',
              payload: {
                executorId: currentRow.executorId,
                dispatchMessageId: `continued-${callId}`,
                trigger: 'human_direct',
                claimedAt: now,
                claimedSeq: executor.lastObservedSeq,
                pendingMessageIds: [],
              },
              actor: 'system:respond',
              at: now,
            },
            ticket.version,
            null,
          )
        }
      }
      return { ok: true, ticket: resumed }
    }

    const result = row.ticketId !== null
      ? await this.host.deps.locks.withTicketLock(row.ticketId, () => this.host.deps.locks.withExecutorLock(row.executorId, execute))
      : await this.host.deps.locks.withExecutorLock(row.executorId, execute)
    await this.host.effects.flush()
    if (result.ok && result.ticket) {
      await this.host.notifier.notifyTicket('ticket.dispatched', result.ticket, 'continued_reply')
    }
    return result
  }


  async resumeFromContinued(
    ticketId: string,
    event: Extract<ExecutorEvent, { type: 'input_committed' }>,
    expectedGeneration?: number,
  ): Promise<void> {
    let resumed: Ticket | null = null
    let crossTalkRunningId: string | null = null
    let stillCurrent = true
    try {
      await this.host.deps.locks.withTicketLock(ticketId, () => this.host.deps.locks.withExecutorLock(event.executorId, () => {
        if (expectedGeneration !== undefined && !this.host.state.isCurrentGeneration(event.executorId, expectedGeneration)) {
          stillCurrent = false
          return
        }
        const running = this.host.runningTicket(event.executorId)
        if (running && running.ticketId !== ticketId) {
          crossTalkRunningId = running.ticketId
          this.host.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
          return
        }
        const ticket = this.host.deps.storage.getTicket(ticketId)
        const executor = this.host.deps.storage.getExecutor(event.executorId)
        if (
          !ticket
          || !executor
          || ticket.status !== 'blocked'
          || blockerOwner(ticket.blockerCode) !== 'user'
          || running
          || !this.executorCanResumeTicket(ticket, executor)
        ) {
          this.host.deps.storage.updateExecutorObservedSeq(event.executorId, event.seq, event.at)
          return
        }
        const now = Math.max(this.host.deps.clock.now(), ticket.updatedAt)
        resumed = this.host.deps.storage.appendTicketEvent(
          {
            ticketId,
            type: 'ticket.dispatched',
            payload: {
              executorId: event.executorId,
              dispatchMessageId: event.messageId ?? null,
              trigger: 'human_direct',
              claimedAt: now,
              claimedSeq: event.seq,
              pendingMessageIds: [],
            },
            actor: 'system:executor',
            at: now,
          },
          ticket.version,
          { executorId: event.executorId, seq: event.seq, at: now },
        )
      }))
    } finally {
      await this.host.deps.locks.withExecutorLock(event.executorId, () => {
        this.host.state.exitContinuedWindow(event.executorId, expectedGeneration)
      })
    }
    if (!stillCurrent) return
    await this.host.effects.flush()
    if (crossTalkRunningId) {
      await this.host.notifier.notifyAlert(
        `续答属于工单 ${ticketId}，但执行者正在运行另一张工单 ${crossTalkRunningId}，拒绝串台`,
        'other',
        event.executorId,
        ticketId,
      )
    } else if (resumed) {
      await this.host.notifier.notifyTicket('ticket.dispatched', resumed, 'continued_reply')
    }
    await this.host.drainDeferred(event.executorId)
    if (!resumed && !this.host.hasOccupancy(event.executorId)) {
      await this.host.dispatcher.wakeExecutorQueue(event.executorId)
    }
  }

  // ---------- post-hoc attribution ----------


  postHocCandidates(executorId: string): Ticket[] {
    const blockedAndFailed = this.host.deps.storage.listTicketsByStatuses(['blocked', 'failed'])
    const blocked = blockedAndFailed.filter(ticket =>
      ticket.status === 'blocked'
      && ticketExecutorId(ticket) === executorId
    )
    const allTickets = this.host.deps.storage.listTickets()
    const latestFailed = blockedAndFailed
      .filter(ticket =>
        ticket.status === 'failed'
        && ticketExecutorId(ticket) === executorId
        && !hasAppliedFollower(ticket.ticketId, allTickets)
      )
      .sort((left, right) => right.createdAt - left.createdAt)[0]
    return latestFailed ? [...blocked, latestFailed] : blocked
  }


  async runPostHocWindow(
    executorId: string,
    candidate: Ticket,
    snapshot: TurnEndSnapshot,
    error?: string,
    expectedGeneration?: number,
  ): Promise<void> {
    let outcome: { status: 'unrelated' | 'ambiguous' } | { status: 'settled'; ticket: Ticket } = { status: 'ambiguous' }
    let stillCurrent = true
    try {
      outcome = await this.attributePostHoc({ executorId, ticket: candidate, snapshot, expectedGeneration })
    } catch {
      outcome = { status: 'ambiguous' }
    } finally {
      await this.host.deps.locks.withExecutorLock(executorId, () => {
        if (expectedGeneration !== undefined && !this.host.state.isCurrentGeneration(executorId, expectedGeneration)) {
          stillCurrent = false
          return
        }
        this.host.deps.storage.updateExecutorObservedSeq(executorId, snapshot.endSeq, Math.max(this.host.deps.clock.now(), snapshot.at))
        this.host.state.exitPostHocWindow(executorId, expectedGeneration)
      })
    }
    if (!stillCurrent) return
    if (outcome.status === 'settled') {
      await this.host.effects.flush()
    } else {
      await this.host.notifier.replyToSession(executorId, snapshot.finalText, snapshot.stopReason, error)
    }
    await this.host.drainDeferred(executorId)
    if (!this.host.hasOccupancy(executorId)) {
      if (outcome.status === 'settled' && (outcome.ticket.status === 'blocked' || outcome.ticket.status === 'failed')) {
        await this.host.applyRelease(executorId, 'block_queued')
      } else {
        await this.host.dispatcher.wakeExecutorQueue(executorId)
      }
    }
  }


  async attributePostHoc(
    input: { executorId: string; ticket: Ticket; snapshot: TurnEndSnapshot; expectedGeneration?: number },
  ): Promise<{ status: 'unrelated' | 'ambiguous' } | { status: 'settled'; ticket: Ticket }> {
    const executor = this.host.deps.storage.getExecutor(input.executorId)
    if (!executor) return { status: 'ambiguous' }
    const adjustedSnapshot: TurnEndSnapshot = { ...input.snapshot, ticketId: input.ticket.ticketId, executorId: input.executorId }
    let verdict: TurnVerdict
    try {
      verdict = await this.host.deps.judge.evaluateTurnVerdict({
        ticket: input.ticket,
        executor,
        snapshot: adjustedSnapshot,
        humanSteers: [],
        contextAssistSeen: false,
      })
    } catch {
      return { status: 'ambiguous' }
    }
    if (invalidTurnVerdictReason(verdict) !== null) return { status: 'ambiguous' }
    if (verdict.kind === 'unrelated') return { status: 'unrelated' }
    if (verdict.kind === 'waiting_background' || verdict.kind === 'request_references') return { status: 'ambiguous' }

    let settled: Ticket | null = null
    const now = Math.max(this.host.deps.clock.now(), input.ticket.updatedAt, adjustedSnapshot.at)
    const cursor: CursorAdvance = { executorId: input.executorId, seq: adjustedSnapshot.endSeq, at: now }
    await this.host.deps.locks.withTicketLock(input.ticket.ticketId, () => this.host.deps.locks.withExecutorLock(input.executorId, () => {
      if (input.expectedGeneration !== undefined && !this.host.state.isCurrentGeneration(input.executorId, input.expectedGeneration)) {
        return
      }
      const current = this.host.deps.storage.getTicket(input.ticket.ticketId)
      if (!current || current.version !== input.ticket.version) return
      if (current.status !== 'blocked' && current.status !== 'failed') return
      const completedAttempt = {
        attemptNo: current.attempts.length + 1,
        executorId: input.executorId,
        dispatchMessageId: null,
        trigger: 'human_direct' as const,
        startedAt: now,
        claimedAt: now,
        claimedSeq: adjustedSnapshot.claimedSeq || null,
        endSeq: adjustedSnapshot.endSeq,
        finishedAt: now,
        outcome: verdict.kind,
        summary: verdict.kind === 'blocked' ? verdict.blockerMessage : (verdict.summary ?? null),
        error: verdict.kind === 'failed' ? verdict.error : null,
      }
      if (verdict.kind === 'done') {
        settled = this.host.deps.storage.transaction(() => {
          const next = this.host.deps.storage.settleTicket(
            current.ticketId,
            'done',
            {
              attemptMode: 'append_completed',
              attemptOutcome: 'done',
              resolution: { outcome: 'done', summary: verdict.summary ?? null, deliverables: verdict.deliverables },
              summary: verdict.summary,
              latestReply: adjustedSnapshot.finalText,
              endSeq: adjustedSnapshot.endSeq,
              attempt: completedAttempt,
            },
            'system:post-hoc',
            now,
            current.version,
            cursor,
            'post_hoc_attribution',
          )
          this.host.applyOptionalTopicTitleSync(current.topicId, verdict.topicTitle, now)
          return next
        })
      } else if (verdict.kind === 'failed') {
        settled = this.host.deps.storage.transaction(() => {
          const next = this.host.deps.storage.settleTicket(
            current.ticketId,
            'failed',
            {
              attemptMode: 'append_completed',
              attemptOutcome: 'failed',
              resolution: { outcome: 'failed', summary: verdict.summary ?? null, reason: verdict.error },
              summary: verdict.summary,
              error: verdict.error,
              latestReply: adjustedSnapshot.finalText,
              endSeq: adjustedSnapshot.endSeq,
              attempt: completedAttempt,
            },
            'system:post-hoc',
            now,
            current.version,
            cursor,
            'post_hoc_attribution',
          )
          this.host.applyOptionalTopicTitleSync(current.topicId, verdict.topicTitle, now)
          return next
        })
      } else if (verdict.kind === 'blocked') {
        settled = this.host.deps.storage.transaction(() => {
          const next = this.host.deps.storage.settleTicket(
            current.ticketId,
            'blocked',
            {
              blockerCode: verdict.blockerCode,
              blockerMessage: verdict.blockerMessage,
              attemptMode: 'append_completed',
              attemptOutcome: 'blocked',
              endSeq: adjustedSnapshot.endSeq,
              latestReply: adjustedSnapshot.finalText,
              summary: verdict.blockerMessage,
              attempt: completedAttempt,
            },
            'system:post-hoc',
            now,
            current.version,
            cursor,
            'post_hoc_attribution',
          )
          this.host.applyOptionalTopicTitleSync(current.topicId, verdict.topicTitle, now)
          return next
        })
      }
    }))
    if (!settled) return { status: 'ambiguous' }
    return { status: 'settled', ticket: settled }
  }

  // ---------- replay & reconcile facade ----------

}
