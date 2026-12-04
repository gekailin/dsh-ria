// Executor turn-end settlement engine, completion auto-tags, and co-managed stats backfill.
import { basename } from 'node:path'
import { clip } from './prompts.ts'
import { now, text } from './shared.ts'
import { isCoManaged, parseAssistantReport } from '../roles/co-managed.ts'
import { TURN_VERDICT_TIMEOUT_MS, judgeTurnOutcome } from '../router/turn-verdict.ts'
import { AUTO_TAG_LEDGER_LIMIT, AUTO_TAG_TURN_THRESHOLD, TAG_LIMIT, mergeTags, normalizeAutoTagTurnThreshold, normalizeAutoTags, normalizeTags } from '../store/tags.ts'
import { normalizeExecutorStats } from '../store/executor-stats.ts'
import { TERMINAL, arrayOfText, assistantProse, eventOf, newId, turnEndDetail, turnEndKind, turnEndRawError } from './controller-helpers.ts'

class Mixin {
  declare onApprovalAsked: any;
  declare onApprovalDecided: any;
  declare service: any;
  declare executorWorkingTicket: any;
  declare state: any;
  declare withExecutorLock: any;
  declare hijackedTurns: any;
  declare latestExecutorReport: any;
  declare supersedeTicketApprovals: any;
  declare resumeAfterApproval: any;
  declare pendingNativeSteers: any;
  declare hasPendingSteer: any;
  declare routerEvent: any;
  declare pendingApprovals: any;
  declare ctx: any;
  declare chatModelFor: any;
  declare log: any;
  declare deliverSteerInbox: any;
  declare releaseExecutorForTicket: any;
  declare notifyTicketStatus: any;
  declare notifySageResearchResult: any;
  declare recordTicketFailure: any;
  declare recordSteerUndelivered: any;
  async settleTicketFromExecutorEvent(sessionId, event: Record<string, any> = {}, options: Record<string, any> = {}) {
    const sid = String(sessionId || '')
    if (!sid) return { ok: false, code: 'invalid_event', message: 'sessionId is required' }
    const type = String(event && event.type || '')
    if (type === 'approval/asked') { this.onApprovalAsked(sid, event); return { ok: true, settled: 'approval-asked', ticketId: null } }
    if (type === 'approval/decided') { this.onApprovalDecided(sid, event); return { ok: true, settled: 'approval-decided', ticketId: null } }
    const eventTicketId = event && event.data && event.data.ticketId ? String(event.data.ticketId) : ''
    let ticket = eventTicketId ? this.service.tickets.ticket(eventTicketId) : null
    if (ticket && String(ticket.executor || '') !== sid) ticket = null
    if (!ticket) ticket = this.executorWorkingTicket(sid)
    if (!ticket) {
      const executor = this.state.executor(sid)
      const bound = executor && executor.currentTicketId ? this.service.tickets.ticket(executor.currentTicketId) : null
      if (bound) ticket = bound
    }
    if (!ticket || TERMINAL.has(ticket.status)) return { ok: true, settled: false, reason: 'terminal_or_no_ticket' }
    if (type === 'user-question') return await this.settleQuestionEvent(ticket, sid, event)
    if (type === 'session/end-seed' || type === 'session/ended' || type === 'session/disposed') return await this.settleSessionEndEvent(ticket, sid, event, type)
    if (type === 'ria_chat_stop_ticket' || type === 'human-abort' || type === 'session/interrupted') {
      return await this.settleTurnAborted(ticket, sid, {
        type: 'turn/end',
        data: { ticketId: ticket.ticketId, reason: { kind: 'aborted', reason: { kind: 'user' } } },
      })
    }
    if (type !== 'turn/end') return { ok: true, settled: false, reason: 'ignored_event' }
    const reason = event.data && event.data.reason && typeof event.data.reason === 'object' ? event.data.reason : {}
    const kind = turnEndKind(reason)
    if (kind === 'error') return await this.settleTurnError(ticket, sid, event)
    if (kind === 'aborted') return await this.settleTurnAborted(ticket, sid, event)
    if (kind !== 'completed') return await this.settleTurnEnvironment(ticket, sid, event, kind)
    if (options && options.locked) return await this.settleCompletedTurnLocked(ticket, sid, event)
    return await this.settleCompletedTurn(ticket, sid, event)
  }

  async settleCompletedTurn(ticket, sessionId, event: Record<string, any> = {}) {
    return await this.withExecutorLock(sessionId, () => this.settleCompletedTurnLocked(ticket, sessionId, event))
  }

  async settleCompletedTurnLocked(ticket, sessionId, event: Record<string, any> = {}) {
    const turn = Number.isSafeInteger(event && event.data && event.data.turn) && event.data.turn >= 0 ? event.data.turn : null
    if (turn !== null && this.hijackedTurns.get(String(sessionId)) === turn) {
      this.hijackedTurns.delete(String(sessionId))
      return { ok: true, settled: false, reason: 'hijacked_turn', ticketId: ticket.ticketId }
    }
    const current = this.service.tickets.ticket(ticket.ticketId)
    if (!current || TERMINAL.has(current.status)) return { ok: true, settled: false, reason: 'terminal' }
    if (current.status === 'blocked') {
      if (current.waitingOn !== 'approval') return { ok: true, settled: false, reason: 'blocked_' + (current.waitingOn || 'unknown') }
      const report = this.latestExecutorReport(current.ticketId, sessionId, { terminalOnly: true, turn, requestId: current.attempt && current.attempt.lastRequestId })
      if (!report || report.status !== 'done') return { ok: true, settled: false, reason: 'approval_pending' }
      this.supersedeTicketApprovals(current.ticketId, { reason: 'executor completion supersedes obsolete approval', outcome: 'rejected' })
      this.resumeAfterApproval(current.ticketId, 'completed work superseded obsolete approval')
      const resumed = this.service.tickets.ticket(current.ticketId)
      if (!resumed || TERMINAL.has(resumed.status)) return { ok: true, settled: false, reason: 'approval_resume_failed' }
      return await this.settleDoneReport(resumed, report, sessionId, turn)
    }
    if (current.status !== 'working') return { ok: true, settled: false, reason: 'not_working' }
    // A steer that is already queued for this ticket belongs to this ticket.
    // Defer settlement so the next turn consumes it in T1 instead of closing the
    // ticket first and leaving the text to contaminate a later ticket.
    const pendingNativeSteers = await this.pendingNativeSteers(sessionId, current.ticketId)
    const pendingManagerSteer = this.hasPendingSteer(current.ticketId, sessionId)
    if (pendingNativeSteers.length || pendingManagerSteer) {
      this.routerEvent({
        event: 'steer.settlement.deferred', ticketId: current.ticketId, sessionId, actor: 'router',
        reason: 'pending_steer',
        payload: {
          ticketId: current.ticketId, executorId: sessionId,
          nativePending: pendingNativeSteers.length, managerInboxPending: pendingManagerSteer,
          turn, at: new Date(now()).toISOString(),
        },
      })
      return { ok: true, settled: false, reason: 'pending_steer', ticketId: current.ticketId }
    }
    const pendingApproval = [...this.pendingApprovals.values()].find(record => record && String(record.ticketId) === String(current.ticketId))
    if (pendingApproval) return { ok: true, settled: false, reason: 'approval_pending' }
    // Settlement follows the newest terminal report (done/blocked/failed),
    // verified against the turn's final assistant reply by the Router LLM
    // verdict. Explicit blocked/failed reports are always respected; done
    // reports and no-report turns go through the unified Router verdict so
    // plain-text questions or report/reply mismatches park as blocked(user).
    const report = this.latestExecutorReport(current.ticketId, sessionId, { terminalOnly: true, turn, requestId: current.attempt && current.attempt.lastRequestId })
    if (!report) {
      if (this.state.pendingInbox(current.ticketId, sessionId).length) return { ok: true, settled: false, reason: 'pending_inbox' }
      return await this.settleCompletedTurnFallback(current, sessionId, turn)
    }
    if (report.status === 'done') {
      const assistantReply = await this.finalAssistantTextForTurn(sessionId, turn)
      if (assistantReply) {
        const verdict = await this.runTurnVerdict(current, sessionId, { report, assistantText: assistantReply, turn })
        if (verdict && verdict.ok && (verdict.verdict === 'blocked_user' || verdict.consistent === false)) {
          const question = verdict.question || clip(assistantReply, 300)
          const detail = verdict.reason || 'executor final reply contradicts done report or asks for user input'
          const overrideReport = {
            reportId: newId('report_'),
            ticketId: current.ticketId,
            executorId: String(current.executor || sessionId),
            status: 'blocked',
            summary: detail,
            evidence: ['router verdict: report/reply mismatch'],
            question,
            next: '',
            at: now(),
            verdictOverride: true,
            originalReportId: report.reportId || null,
            turn,
          }
          this.state.addReport(overrideReport)
          this.routerEvent({
            event: 'ticket.settlement_overridden',
            ticketId: current.ticketId,
            sessionId: String(current.executor || sessionId),
            actor: 'router',
            reason: detail,
            payload: {
              ticketId: current.ticketId,
              executorId: String(current.executor || sessionId),
              originalStatus: 'done',
              verdict: verdict.verdict,
              consistent: verdict.consistent,
              question,
              turn,
              at: new Date(now()).toISOString(),
            },
          })
          return await this.settleBlockedReport(current, overrideReport, sessionId)
        }
      }
      return await this.settleDoneReport(current, report, sessionId, turn)
    }
    if (report.status === 'blocked') return await this.settleBlockedReport(current, report, sessionId)
    if (report.status === 'failed') return await this.settleFailedReport(current, report, sessionId)
    return { ok: true, settled: false, reason: 'progress_report' }
  }

  /**
   * Run the stateless Router LLM verdict on a completed turn. Fails safe to
   * null when LLM/model is unavailable, times out, or returns unparseable
   * output so settlement never stalls.
   */
  async runTurnVerdict(ticket, sessionId, { report = null, assistantText = '', turn = null }: Record<string, any> = {}) {
    const llm = this.service && (this.service.routerLlm || (this.ctx && typeof this.ctx.get === 'function' ? this.ctx.get('llm') : null))
    if (!llm || typeof llm.stream !== 'function') return null
    let selection
    try {
      selection = typeof this.chatModelFor === 'function'
        ? await this.chatModelFor(this.state && this.state.chatSessionId)
        : undefined
    } catch {
      selection = undefined
    }
    if (!selection || !selection.provider || !selection.model) return null
    const timeoutOpt = this.service && this.service.options && Number(this.service.options.turnVerdictTimeoutMs)
    const timeoutMs = Number.isFinite(timeoutOpt) && timeoutOpt > 0 ? timeoutOpt : TURN_VERDICT_TIMEOUT_MS
    try {
      const verdict: any = await judgeTurnOutcome({
        llm,
        provider: selection.provider,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        ticket,
        report,
        assistantText,
        timeoutMs,
      })
      if (!verdict || !verdict.ok) {
        this.log('warn', 'turn verdict invalid for ' + ticket.ticketId + ': ' + String(verdict && verdict.code || 'unknown'))
        return null
      }
      this.routerEvent({
        event: 'ticket.turn_verdict',
        ticketId: ticket.ticketId,
        sessionId: String(ticket.executor || sessionId),
        actor: 'router',
        reason: verdict.reason || verdict.verdict,
        payload: {
          ticketId: ticket.ticketId,
          executorId: String(ticket.executor || sessionId),
          hasReport: Boolean(report),
          reportStatus: report ? report.status : null,
          verdict: verdict.verdict,
          consistent: verdict.consistent,
          question: verdict.question || '',
          latencyMs: verdict.latencyMs || 0,
          turn,
          at: new Date(now()).toISOString(),
        },
      })
      return verdict
    } catch (error) {
      this.log('warn', 'turn verdict failed for ' + ticket.ticketId + ': ' + String(error && error.message ? error.message : error))
      return null
    }
  }

  /** Final assistant text of one turn, used only by the no-report fallback. */
  async finalAssistantTextForTurn(sessionId, turn, { afterSeq = null }: Record<string, any> = {}) {
    const wanted = Number.isSafeInteger(turn) ? turn : null
    const minSeq = Number.isSafeInteger(afterSeq) ? afterSeq : null
    let records = []
    try {
      const resolved = await this.ctx.sessionController.resolveAgent(String(sessionId))
      if (resolved && !resolved.error && resolved.agent && resolved.agent.session
        && typeof resolved.agent.session.snapshotEvents === 'function') {
        records = resolved.agent.session.snapshotEvents()
      }
    } catch { records = [] }
    if (!Array.isArray(records) || !records.length) {
      try {
        const state = await this.ctx.sessionController.state({ sessionId: String(sessionId) }, new AbortController().signal)

        const page = await this.ctx.sessionController.events({
          address: { kind: 'session', sessionId: String(sessionId) },
          throughSeq: Number.isSafeInteger(state && state.cursor) ? state.cursor : undefined,
          maxMessages: 400,
        }, new AbortController().signal)
        records = Array.isArray(page && page.records) ? page.records : []
      } catch { records = [] }
    }
    let text = ''
    for (const record of Array.isArray(records) ? records : []) {
      const event = eventOf(record)
      if (!event) continue
      const eventSeq = Number.isSafeInteger(event.seq) ? event.seq : (Number.isSafeInteger(record && record.seq) ? record.seq : null)
      if (minSeq !== null && eventSeq !== null) {
        if (eventSeq <= minSeq) continue
        // Stop at the next user/message so a later turn never leaks into this settle.
        if (event.type === 'user/message') break
      }
      if (event.type !== 'assistant/message') continue
      const eventTurn = event.data && Number.isSafeInteger(event.data.turn) ? event.data.turn : null
      // Strictly bind to the settling turn when the event carries one.
      if (wanted !== null && eventTurn !== null && eventTurn !== wanted) continue
      const prose = assistantProse(record)
      if (prose) text = prose
    }
    return text
  }

  /**
   * Single no-report fallback entry. It records the final assistant text as a
   * done report and delegates to settleDoneReport (so terminalOnly handling and
   * completion autoTags stay on the normal path). recordCoManagedReport only
   * records progress evidence; this method is the settlement authority.
   */
  async settleCompletedTurnFallback(ticket, sessionId, turn = null, options: Record<string, any> = {}) {
    const ticketId = ticket.ticketId
    const executorId = String(ticket.executor || sessionId)
    const textValue = await this.finalAssistantTextForTurn(sessionId, turn, options)
    if (!textValue) return await this.settleEmptyTurn(ticket, sessionId, turn)
    const verdict = await this.runTurnVerdict(ticket, sessionId, { report: null, assistantText: textValue, turn })
    if (verdict && verdict.ok && verdict.verdict === 'blocked_user') {
      const question = verdict.question || clip(textValue, 300)
      const report = {
        reportId: newId('report_'), ticketId, executorId, status: 'blocked',
        summary: verdict.reason || textValue, evidence: ['turn/end router verdict: blocked_user'],
        question, next: '', at: now(), fallback: 'turn_end', turn,
      }
      this.state.addReport(report)
      return await this.settleBlockedReport(ticket, report, executorId)
    }
    if (verdict && verdict.ok && verdict.verdict === 'failed') {
      const report = {
        reportId: newId('report_'), ticketId, executorId, status: 'failed',
        summary: verdict.reason || textValue, evidence: ['turn/end router verdict: failed'],
        question: '', next: '', at: now(), fallback: 'turn_end', turn,
      }
      this.state.addReport(report)
      return await this.settleFailedReport(ticket, report, executorId)
    }
    const report = {
      reportId: newId('report_'), ticketId, executorId, status: 'done',
      summary: textValue, evidence: ['turn/end fallback: final assistant message'],
      question: '', next: '', at: now(), fallback: 'turn_end', turn,
    }
    this.state.addReport(report)
    this.routerEvent({
      event: 'ticket.fallback_settled', ticketId, sessionId: executorId, actor: 'router',
      reason: 'no terminal report; final assistant text used', payload: { ticketId, executorId, turn, chars: textValue.length, at: new Date(now()).toISOString() },
    })
    return await this.settleDoneReport(ticket, report, executorId, turn)
  }

  async settleDoneReport(ticket, report, sessionId, turn = null) {
    const ticketId = ticket.ticketId
    const executorId = String(ticket.executor || sessionId)
    // Re-check after any await: a steer may have landed while the report was
    // read. Defer instead of delivering it after the ticket is already done.
    if (this.hasPendingSteer(ticketId, executorId)) {
      return { ok: true, settled: false, reason: 'pending_steer', ticketId }
    }
    const pendingBeforeDone = this.state.pendingInbox(ticketId, executorId)
    if (pendingBeforeDone.length) {
      const delivered = await this.deliverSteerInbox(ticketId, executorId, 'done', 'done-retry')
      if (!delivered) {
        const current = this.service.tickets.ticket(ticketId)
        return { ok: false, code: 'steer_undelivered', ticketId, status: current ? current.status : ticket.status }
      }
      // Pending inbox items were just dispatched into a follow-up turn; defer
      // closing the ticket until that follow-up turn ends.
      return { ok: true, settled: false, reason: 'pending_inbox_retried', ticketId }
    }
    this.supersedeTicketApprovals(ticketId, { reason: 'executor completion supersedes obsolete approval', outcome: 'rejected' })
    const moved = this.service.tickets.transitionTicket(ticketId, 'done', {
      actor: 'executor', executor: executorId, failure: null,
      resolution: { kind: 'done', summary: report.summary, evidence: arrayOfText(report.evidence) },
      reason: 'executor reported done',
    })
    if (!moved.ok) return { ok: false, code: moved.code, message: moved.message, ticketId }
    try { await this.service.grants.onTicketChanged(moved.ticket) } catch (error) {
      this.log('warn', 'could not restore grants for ' + ticketId + ': ' + String(error && error.message ? error.message : error))
    }
    this.state.setTicketMeta(ticketId, { phase: 'done' })
    try {
      const canonical = this.service.writeReflectionCanonicalFromTicket(ticketId, report)
      if (canonical) report.reflectionCanonical = canonical
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      this.log('warn', 'could not write canonical reflection report for ' + ticketId + ': ' + message)
      report.reflectionCanonicalError = message
    }
    this.releaseExecutorForTicket(ticketId, 'ticket.done')
    this.applyTicketCompletionToExecutor(executorId, ticketId, now(), turn)
    await this.notifyTicketStatus(ticketId, 'done', report.summary)
    this.notifySageResearchResult(moved.ticket, 'done', report)
    return { ok: true, settled: true, status: 'done', ticketId, report }
  }

  /** No terminal report and no assistant text: park as empty_turn, not no_report. */
  async settleEmptyTurn(ticket, sessionId, turn = null) {
    const ticketId = ticket.ticketId
    const executorId = String(ticket.executor || sessionId)
    const summary = 'executor turn/end completed without a report or assistant text'
    const moved = this.service.tickets.transitionTicket(ticketId, 'blocked', {
      actor: 'router', executor: executorId, failure: null, waitingOn: 'executor',
      blockedReason: summary, reason: 'empty_turn',
    })
    if (!moved.ok) return { ok: false, code: moved.code, message: moved.message, ticketId }
    this.state.setTicketMeta(ticketId, { phase: 'blocked', empty_turn: true, no_report: false, executing: false })
    try { await this.service.grants.onTicketChanged(moved.ticket) } catch (error) {
      this.log('warn', 'could not restore grants for ' + ticketId + ': ' + String(error && error.message ? error.message : error))
    }
    this.releaseExecutorForTicket(ticketId, 'ticket.blocked.empty_turn')
    await this.notifyTicketStatus(ticketId, 'blocked', '阻塞：executor 回合没有结论', { waitingOn: 'executor', reason: 'empty_turn' })
    this.notifySageResearchResult(moved.ticket, 'blocked', { summary })
    return { ok: true, settled: true, status: 'blocked', waitingOn: 'executor', ticketId, empty_turn: true, report: null, turn }
  }

  async settleBlockedReport(ticket, report, sessionId) {
    const ticketId = ticket.ticketId
    const executorId = String(ticket.executor || sessionId)
    // A router verdict saying "asks the user" can also be an executor that ended
    // its turn while a background job it started is still running. That needs no
    // human decision: park it as blocked(background), which is silent, and the
    // job-completion wake-up resumes the work.
    const runningJobs = (report.verdictOverride === true || report.fallback === 'turn_end')
      && typeof this.service.runningBackgroundJobs === 'function'
      ? this.service.runningBackgroundJobs(executorId)
      : []
    const waitingOnJob = Array.isArray(runningJobs) && runningJobs.length > 0
    const message = waitingOnJob
      ? '等待后台任务完成：' + runningJobs.map(job => String(job && job.id ? job.id : '')).filter(Boolean).join('、')
      : (report.summary || report.question || 'executor needs the user')
    const moved = this.service.tickets.transitionTicket(ticketId, 'blocked', {
      actor: 'executor', executor: executorId,
      waitingOn: waitingOnJob ? 'background' : 'user',
      blockedReason: message,
      ...(waitingOnJob ? {} : { attention: { kind: 'question', question: report.question || message } }),
      reason: waitingOnJob ? 'executor is waiting for a background job' : 'executor needs the user',
    })
    if (!moved.ok) return { ok: false, code: moved.code, message: moved.message, ticketId }
    this.state.setTicketMeta(ticketId, { phase: 'blocked', ...(waitingOnJob ? { waitingOnJob: true } : {}) })
    this.releaseExecutorForTicket(ticketId, waitingOnJob ? 'ticket.blocked.background' : 'executor.report.blocked')
    if (waitingOnJob) {
      this.routerEvent({
        event: 'ticket.blocked.background', ticketId, sessionId: executorId, actor: 'router',
        reason: 'executor is waiting for a background job',
        payload: { ticketId, executorId, jobs: runningJobs.map(job => String(job && job.id ? job.id : '')).filter(Boolean), at: new Date(now()).toISOString() },
      })
    }
    // The blocked edge itself enqueues the compact blocked notice (user only).
    return { ok: true, settled: true, status: 'blocked', waitingOn: waitingOnJob ? 'background' : 'user', ticketId, report }
  }

  async settleFailedReport(ticket, report, sessionId) {
    const ticketId = ticket.ticketId
    const executorId = String(ticket.executor || sessionId)
    const summary = report.summary || 'executor reported failure'
    const at = now()
    const moved = this.service.tickets.transitionTicket(ticketId, 'failed', {
      actor: 'executor', executor: executorId, failure: { code: 'executor_failed', message: summary, at }, reason: 'executor reported failure',
    })
    if (!moved.ok) return { ok: false, code: moved.code, message: moved.message, ticketId }
    this.state.setTicketMeta(ticketId, { phase: 'failed' })
    this.recordTicketFailure(ticketId, { code: 'executor_failed', message: summary, executorId, at })
    await this.recordSteerUndelivered(ticketId, executorId, 'failed')
    this.releaseExecutorForTicket(ticketId, 'ticket.failed')
    await this.notifyTicketStatus(ticketId, 'failed', summary)
    this.notifySageResearchResult(moved.ticket, 'failed', report)
    return { ok: true, settled: true, status: 'failed', ticketId, report }
  }

  async settleTurnError(ticket, sessionId, event) {
    const ticketId = ticket.ticketId
    const executorId = String(ticket.executor || sessionId)
    const reason = event.data && event.data.reason && typeof event.data.reason === 'object' ? event.data.reason : {}
    const raw = turnEndRawError(reason)
    const code = reason && reason.error && typeof reason.error === 'object' && reason.error.code ? String(reason.error.code) : 'turn_failed'
    const at = now()
    const moved = this.service.tickets.transitionTicket(ticketId, 'failed', {
      actor: 'router', executor: executorId, failure: { code, message: raw, at }, reason: 'executor turn error',
    })
    if (!moved.ok) return { ok: false, code: moved.code, message: moved.message, ticketId, status: ticket.status }
    this.state.setTicketMeta(ticketId, { phase: 'failed', failure: { code, message: raw, at } })
    this.recordTicketFailure(ticketId, { code, message: raw, executorId, at })
    await this.recordSteerUndelivered(ticketId, executorId, 'failed')
    this.releaseExecutorForTicket(ticketId, 'turn.failed')
    await this.notifyTicketStatus(ticketId, 'failed', raw)
    this.notifySageResearchResult(moved.ticket, 'failed', { summary: raw })
    return { ok: true, settled: true, status: 'failed', failureCode: 'turn_failed', detail: raw, ticketId }
  }

  async settleTurnAborted(ticket, sessionId, event) {
    const ticketId = ticket.ticketId
    const executorId = String(ticket.executor || sessionId)
    const reason = event.data && event.data.reason && typeof event.data.reason === 'object' ? event.data.reason : {}
    const by = reason && reason.reason && typeof reason.reason === 'object' ? text(reason.reason.kind) : ''
    const human = by === 'user'
    const detail = 'turn aborted' + (by ? '(' + by + ')' : '')
    const moved = this.service.tickets.transitionTicket(ticketId, 'blocked', {
      actor: 'router', executor: executorId, waitingOn: human ? 'user' : 'environment', blockedReason: detail,
      ...(human ? {} : { failure: { code: 'turn_aborted', message: detail, at: now() } }),
      reason: human ? 'executor turn aborted by user' : 'executor turn aborted',
    })
    if (!moved.ok) return { ok: false, code: moved.code, message: moved.message, ticketId, status: ticket.status }
    this.state.setTicketMeta(ticketId, { phase: 'blocked' })
    this.releaseExecutorForTicket(ticketId, 'turn.aborted')
    // A blocked(user) transition already emits the user notice; only the
    // environment branch needs the explicit Chat notice.
    if (!human) await this.notifyTicketStatus(ticketId, 'blocked', detail, { waitingOn: 'environment', reason: detail })
    return { ok: true, settled: true, status: 'blocked', waitingOn: human ? 'user' : 'environment', failureCode: human ? null : 'turn_aborted', detail, ticketId }
  }

  async settleTurnEnvironment(ticket, sessionId, event, kind) {
    const ticketId = ticket.ticketId
    const executorId = String(ticket.executor || sessionId)
    const reason = event.data && event.data.reason && typeof event.data.reason === 'object' ? event.data.reason : {}
    const detail = turnEndDetail(reason, kind)
    const moved = this.service.tickets.transitionTicket(ticketId, 'blocked', {
      actor: 'router', executor: executorId, waitingOn: 'environment',
      blockedReason: 'executor turn ended ' + detail, failure: { code: 'turn_failed', message: detail, at: now() },
      reason: 'executor turn ended ' + kind,
    })
    if (!moved.ok) return { ok: false, code: moved.code, message: moved.message, ticketId, status: ticket.status }
    this.state.setTicketMeta(ticketId, { phase: 'blocked' })
    this.releaseExecutorForTicket(ticketId, 'turn.failed')
    await this.notifyTicketStatus(ticketId, 'blocked', detail, { waitingOn: 'environment', reason: detail })
    return { ok: true, settled: true, status: 'blocked', waitingOn: 'environment', failureCode: 'turn_failed', detail, ticketId }
  }

  async settleQuestionEvent(ticket, sessionId, event) {
    const ticketId = ticket.ticketId
    const question = text(event && event.data && (event.data.question || event.data.questions && event.data.questions[0] && event.data.questions[0].question))
      || 'executor is waiting for a question answer'
    const moved = this.service.tickets.transitionTicket(ticketId, 'blocked', {
      actor: 'router', executor: String(ticket.executor || sessionId), waitingOn: 'user',
      blockedReason: question, attention: { kind: 'question', question }, reason: 'executor question',
    })
    if (!moved.ok) return { ok: false, code: moved.code, message: moved.message, ticketId, status: ticket.status }
    this.state.setTicketMeta(ticketId, { phase: 'blocked' })
    this.releaseExecutorForTicket(ticketId, 'executor.question')
    return { ok: true, settled: true, status: 'blocked', waitingOn: 'user', ticketId }
  }

  async settleSessionEndEvent(ticket, sessionId, event, type) {
    const ticketId = ticket.ticketId
    const message = 'executor session ended (' + type + ')'
    const moved = this.service.tickets.transitionTicket(ticketId, 'blocked', {
      actor: 'router', executor: String(ticket.executor || sessionId), waitingOn: 'environment',
      blockedReason: message, failure: { code: 'session_ended', message, at: now() }, reason: 'executor session ended',
    })
    if (!moved.ok) return { ok: false, code: moved.code, message: moved.message, ticketId, status: ticket.status }
    this.state.setTicketMeta(ticketId, { phase: 'blocked' })
    this.releaseExecutorForTicket(ticketId, 'session_ended')
    return { ok: true, settled: true, status: 'blocked', waitingOn: 'environment', ticketId }
  }


  /**
   * The single writer of learned autoTags / lastTurn / lastUsedAt. Both the
   * ticket-done path and the co-managed observation path call this method; no
   * other code writes autoTags. Idempotent per ticket through the ledger.
   */
  recordExecutorAutoTags(executorId, rawTags, { turn = null, at = now(), ticketId = null, trigger = 'executor.auto-tags', recentTopics = null }: Record<string, any> = {}) {
    try {
      const id = String(executorId || '')
      const tid = text(ticketId)
      if (!id) return { ok: false, applied: false, reason: 'invalid_input' }
      const executor = this.state.executor(id)
      if (!executor) return { ok: false, applied: false, reason: 'missing_executor' }
      const ledger = Array.isArray(executor.autoTaggedTicketIds) ? executor.autoTaggedTicketIds : []
      if (tid && ledger.includes(tid)) {
        return { ok: true, applied: false, reason: 'already_tagged', autoTags: normalizeAutoTags(executor.autoTags) }
      }
      const currentTurn = Number.isSafeInteger(turn) && turn >= 0
        ? turn
        : (Number.isSafeInteger(executor.lastTurn) && executor.lastTurn >= 0 ? executor.lastTurn : 0)
      const explicit = normalizeTags(executor.tags, TAG_LIMIT)
      const learned = mergeTags(rawTags).filter(tag => !explicit.includes(tag))
      const autoTags = normalizeAutoTags(executor.autoTags)
      for (const tag of learned) {
        // Keep a larger lastTurn from out-of-order observations; never remove
        // entries here (the 100-entry cap is the only eviction).
        const previous = Object.hasOwn(autoTags, tag) ? autoTags[tag] : null
        if (previous === null || currentTurn > previous) autoTags[tag] = currentTurn
      }
      const cappedAutoTags = normalizeAutoTags(autoTags)
      const autoTaggedTicketIds = tid ? [...ledger, tid].slice(-AUTO_TAG_LEDGER_LIMIT) : ledger
      const lastUsedAt = Number.isFinite(at) ? at : now()
      const nextRecentTopics = Array.isArray(recentTopics) ? recentTopics.slice(0, 5) : (executor.recentTopics || [])
      // Write back to coManagement[].stats first. addExecutor mirrors the same
      // values again and owns the single save, so a co-managed record cannot
      // diverge from its durable stats carrier.
      this.state.patchCoManagedStats(id, {
        autoTags: cappedAutoTags,
        autoTaggedTicketIds,
        lastUsedAt,
        lastTurn: currentTurn,
      }, { save: false })
      this.state.addExecutor(id, {
        autoTags: cappedAutoTags,
        autoTaggedTicketIds,
        recentTopics: nextRecentTopics,
        lastTurn: currentTurn,
        lastUsedAt,
      }, { trigger })
      return { ok: true, applied: true, autoTags: cappedAutoTags, autoTaggedTicketIds, lastUsedAt, lastTurn: currentTurn }
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      this.log('warn', 'could not record autoTags for ' + executorId + ': ' + message)
      return { ok: false, applied: false, reason: 'internal_error', message }
    }
  }

  /**
   * Done settlement entry. It only collects the completion tag set and hands it
   * to recordExecutorAutoTags; cancelled/failed/blocked paths never call this.
   */
  applyTicketCompletionToExecutor(executorId, ticketId, completedAt = now(), turn = null) {
    const id = String(executorId || '')
    const tid = String(ticketId || '')
    if (!id || !tid) return { ok: false, applied: false, reason: 'invalid_input' }
    const meta = this.state.ticketMeta(tid)
    const workOrder = this.state.workOrder(tid)
    const primaryTopicId = this.service.store.primaryTopicFor(tid)
    const topic = primaryTopicId ? this.service.store.topic(primaryTopicId) : null
    const ticketTags = mergeTags(
      meta.routingTags,
      workOrder && workOrder.routing ? workOrder.routing.tags : [],
      topic && Array.isArray(topic.tags) ? topic.tags : [],
    )
    const executor = this.state.executor(id)
    const recentTopics = primaryTopicId
      ? [primaryTopicId, ...((executor && executor.recentTopics) || []).filter(topicId => topicId !== primaryTopicId)].slice(0, 5)
      : ((executor && executor.recentTopics) || [])
    return this.recordExecutorAutoTags(id, ticketTags, {
      turn, at: completedAt, ticketId: tid, trigger: 'ticket.done.auto-tags', recentTopics,
    })
  }

  /**
   * Observation entry for a ticket-free co-managed session. Candidates are
   * matched against the known tag vocabulary (topic tags + Executor explicit/
   * learned tags); arbitrary words are never invented as tags.
   */
  observeCoManagedAutoTags(sessionId, textValue, event: Record<string, any> = {}) {
    const id = String(sessionId || '')
    const executor = id ? this.state.executor(id) : null
    if (!executor || !isCoManaged(executor)) return { ok: false, applied: false, reason: 'not_co_managed' }
    const vocab = new Set<string>()
    try {
      for (const topic of this.service.store.topics()) {
        for (const tag of Array.isArray(topic && topic.tags) ? topic.tags : []) vocab.add(String(tag))
      }
    } catch { /* vocabulary is best effort */ }
    for (const item of this.state.executors()) {
      for (const tag of Array.isArray(item.tags) ? item.tags : []) vocab.add(String(tag))
      for (const tag of Object.keys(item.autoTags || {})) vocab.add(String(tag))
    }
    if (executor.cwd) vocab.add(basename(executor.cwd))
    const body = String(textValue || '').toLowerCase()
    const matched = [...vocab].filter(tag => tag && body.includes(tag.toLowerCase()))
    if (!matched.length) return { ok: true, applied: false, reason: 'no_matching_tags' }
    const turn = Number.isSafeInteger(event && event.data && event.data.turn)
      ? event.data.turn
      : (Number.isSafeInteger(executor.lastTurn) && executor.lastTurn >= 0 ? executor.lastTurn : 0)
    return this.recordExecutorAutoTags(id, matched, {
      turn, at: now(), trigger: 'co-managed.observe',
    })
  }

  /**
   * One-off, idempotent repair for co-managed completion stats that were lost
   * before coManagement[].stats existed. It reads done tickets from SQLite,
   * groups them by executor session and fills only missing autoTags/ledger
   * entries and empty timestamps. Existing values are never overwritten.
   *
   * Turn assignment: each group is ordered by closed_at; the newest completion
   * gets max(current lastTurn, completion count), older completions step down
   * by one. A tag therefore records the synthetic turn of its latest
   * completion, and the newest tags stay inside the routing turn window.
   */
  backfillCoManagedExecutorStats() {
    const result = {
      ok: true, scannedTickets: 0, matchedTickets: 0, coManagedSessions: 0,
      matchedSessions: 0, updatedSessions: 0, tagsAdded: 0, ledgerAdded: 0,
    }
    try {
      const co = Array.isArray(this.state.data.coManagement) ? this.state.data.coManagement : []
      result.coManagedSessions = co.length
      if (!co.length) return result
      const rows = this.service.runtime && typeof this.service.runtime.doneTicketRows === 'function'
        ? this.service.runtime.doneTicketRows()
        : []
      result.scannedTickets = rows.length
      const bySession = new Map()
      for (const row of rows) {
        let parsed
        try { parsed = JSON.parse(row.meta || '{}') } catch { continue }
        const meta = parsed && parsed.state && typeof parsed.state === 'object' ? parsed.state : {}
        const ticketMeta = parsed && parsed.ticket && typeof parsed.ticket === 'object' ? parsed.ticket : {}
        const executorId = String(meta.executorSessionId || meta.executorId || row.executor || ticketMeta.executor || '')
        if (!executorId) continue
        const tags = normalizeTags(meta.routingTags || [])
        if (!tags.length) continue
        const closedAt = Number.isFinite(row.closed_at) ? row.closed_at : (Number.isFinite(row.updated_at) ? row.updated_at : 0)
        if (!bySession.has(executorId)) bySession.set(executorId, [])
        bySession.get(executorId).push({ ticketId: String(row.id), closedAt, tags })
      }
      for (const item of co) {
        const sessionId = String(item && item.sessionId ? item.sessionId : '')
        const completions = bySession.get(sessionId)
        if (!sessionId || !completions || !completions.length) continue
        result.matchedSessions += 1
        result.matchedTickets += completions.length
        const executor = this.state.executor(sessionId)
        const stats = this.state.getCoManagedStats(sessionId) || normalizeExecutorStats(executor || {})
        const autoTags = normalizeAutoTags(stats.autoTags)
        const ledger = Array.isArray(stats.autoTaggedTicketIds) ? stats.autoTaggedTicketIds.slice() : []
        const ledgerSet = new Set(ledger)
        const ordered = completions.slice().sort((left, right) => left.closedAt - right.closedAt || left.ticketId.localeCompare(right.ticketId))
        const baseTurn = Math.max(stats.lastTurn, ordered.length)
        const existingTags = new Set(Object.keys(autoTags))
        // For a tag seen on several tickets, its turn is the latest completion
        // that carried it. Existing autoTags entries are never overwritten.
        const latestTagAt = new Map()
        ordered.forEach((completion, index) => {
          for (const tag of completion.tags) {
            const known = latestTagAt.get(tag)
            if (!known || completion.closedAt >= known.closedAt) latestTagAt.set(tag, { index, closedAt: completion.closedAt })
          }
        })
        let changed = false
        for (const [tag, latest] of latestTagAt) {
          if (existingTags.has(tag)) continue
          autoTags[tag] = baseTurn - (ordered.length - 1 - latest.index)
          result.tagsAdded += 1
          changed = true
        }
        for (const completion of ordered) {
          if (ledgerSet.has(completion.ticketId)) continue
          ledgerSet.add(completion.ticketId)
          ledger.push(completion.ticketId)
          result.ledgerAdded += 1
          changed = true
        }
        const latestClosedAt = ordered[ordered.length - 1].closedAt
        let lastUsedAt = Number.isFinite(stats.lastUsedAt) ? stats.lastUsedAt : null
        if (!lastUsedAt || lastUsedAt <= 0) {
          lastUsedAt = latestClosedAt || null
          if (lastUsedAt) changed = true
        }
        const lastTurn = Math.max(stats.lastTurn, baseTurn)
        if (lastTurn !== stats.lastTurn) changed = true
        if (!changed) continue
        const cappedAutoTags = normalizeAutoTags(autoTags)
        const cappedLedger = ledger.slice(-AUTO_TAG_LEDGER_LIMIT)
        this.state.patchCoManagedStats(sessionId, {
          autoTags: cappedAutoTags,
          autoTaggedTicketIds: cappedLedger,
          lastUsedAt,
          lastTurn,
        }, { save: false })
        result.updatedSessions += 1
        // Keep the in-memory binding aligned without waiting for a restart.
        // addExecutor mirrors stats again and owns the save.
        if (executor) {
          this.state.addExecutor(sessionId, {
            autoTags: cappedAutoTags,
            autoTaggedTicketIds: cappedLedger,
            lastUsedAt,
            lastTurn,
          }, { trigger: 'co-managed.stats.backfill' })
        } else {
          this.state.save()
        }
      }
      if (result.updatedSessions) {
        this.log('info', 'co-managed stats backfill: ' + result.updatedSessions + ' session(s), '
          + result.tagsAdded + ' tag(s), ' + result.ledgerAdded + ' ledger id(s)')
      }
      return result
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      this.log('warn', 'co-managed stats backfill failed: ' + message)
      return { ...result, ok: false, error: message }
    }
  }

}

export function installTurnSettlement(targetClass) {
  for (const name of Object.getOwnPropertyNames(Mixin.prototype)) {
    if (name === 'constructor') continue
    Object.defineProperty(targetClass.prototype, name, Object.getOwnPropertyDescriptor(Mixin.prototype, name))
  }
}
