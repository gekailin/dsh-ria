// Ticket planning, dispatch reservation/execution, session review tools, and executor reporting.
import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { RIA_REQUEST_PREFIX } from '../channels/request-ids.ts'
import { ESCALATION_POLICIES, normalizeEscalationPolicy } from './risk.ts'
import { makeNotice } from './notice.ts'
import { isCoManaged, acceptsProjectCwd, dispatchBrief } from '../roles/co-managed.ts'
import { unknownWorkOrderTools } from '../tools/tool-catalog.ts'
import { projectKey } from '../roles/cognition.ts'
import { REVIEW_EVENT_TYPES, clipStructuredText, clipText, now, redactSecrets, text } from './shared.ts'
import { clip } from './prompts.ts'
import { DISPATCH_TAG_LIMIT, TAG_LIMIT, mergeTags, normalizeTags } from '../store/tags.ts'
import { rankCandidateExecutors, scoreExecutor } from './executor-pool.ts'
import { isReflectionDate, reflectionDate } from '../reflection.ts'
import { appendRoleContextAsync } from '../role-context.ts'
import { TERMINAL, TERMINAL_REPORT_STATUSES, arrayOfText, eventOf, eventSummary, eventTimeOf, eventTypeMatches, newId, parseTimeArg } from './controller-helpers.ts'

class Mixin {
  declare advisorCaller: any;
  declare service: any;
  declare state: any;
  declare warnUnknownWorkOrderTools: any;
  declare cognition: any;
  declare notifySageProposal: any;
  declare routerEvent: any;
  declare findExecutor: any;
  declare coManagement: any;
  declare roleFor: any;
  declare independentSessionById: any;
  declare dispatchingTickets: any;
  declare blockResumeExecutor: any;
  declare releaseExecutorReservations: any;
  declare executorTurnMap: any;
  declare autoTagTurnThreshold: any;
  declare isExecutorSelectable: any;
  declare log: any;
  declare archivedSessionIds: any;
  declare stoppingExecutors: any;
  declare reserveExecutor: any;
  declare install: any;
  declare ensureReflectionExecutor: any;
  declare ensureExecutor: any;
  declare withExecutorLock: any;
  declare attachTicketWatch: any;
  declare stateDir: any;
  declare queueChatNotice: any;
  declare markRiaTaskTurn: any;
  declare clearRiaTaskTurn: any;
  declare addManagerInbox: any;
  declare deliverSteerInbox: any;
  declare promptSession: any;
  declare releaseExecutorForTicket: any;
  declare notifyTicketStatus: any;
  declare reflectionCaller: any;
  declare ctx: any;
  declare sessionTitle: any;
  declare settleTicketFromExecutorEvent: any;
  declare executorCaller: any;
  async ticketPlan(args, exec) {
    if (!this.advisorCaller(exec)) return { ok: false, code: 'forbidden', message: 'only an Advisor may plan' }
    const ticketId = text(args.ticketId)
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId }
    if (ticket.status !== 'open') return { ok: false, code: 'ticket_not_open', message: 'ticket is ' + ticket.status }
    const summary = text(args.summary)
    if (!summary) return { ok: false, code: 'summary_required', message: 'summary must not be empty' }
    const requestedPolicy = text(args.escalationPolicy)
    const escalationPolicy = normalizeEscalationPolicy(requestedPolicy)
    if (requestedPolicy && !escalationPolicy) {
      return { ok: false, code: 'invalid_escalation_policy', message: 'escalationPolicy must be one of ' + ESCALATION_POLICIES.join(', ') }
    }
    const ticketMeta = this.state.ticketMeta(ticketId)
    const workOrder: Record<string, any> = {
      ticketId,
      summary,
      steps: arrayOfText(args.steps),
      acceptance: text(args.acceptance) || ticket.acceptance,
      artifacts: arrayOfText(args.artifacts),
      notes: text(args.notes),
      ...(Array.isArray(ticketMeta.attachments) && ticketMeta.attachments.length ? { attachments: ticketMeta.attachments } : {}),
      ...(Array.isArray(ticketMeta.attachmentNotes) && ticketMeta.attachmentNotes.length ? { attachmentNotes: ticketMeta.attachmentNotes } : {}),
      by: String(exec.agent.id),
      createdAt: now(),
    }
    if (Array.isArray(args.experience) && args.experience.length) workOrder.experience = args.experience
    const ticketPatch: Record<string, any> = {}
    const planDepends = args.depends !== undefined ? args.depends : args.dependsOn
    if (planDepends !== undefined) ticketPatch.dependsOn = planDepends
    if (args.follows !== undefined) ticketPatch.follows = args.follows
    if (Object.keys(ticketPatch).length) {
      try {
        this.service.tickets.updateTicket(ticketId, ticketPatch)
      } catch (error) {
        return { ok: false, code: error && error.code ? error.code : 'ticket_update_failed', message: String(error && error.message ? error.message : error) }
      }
    }
    this.warnUnknownWorkOrderTools(ticketId, workOrder, 'ticket_plan.workorder')
    this.state.setWorkOrder(ticketId, workOrder)
    const proposal = args.cognitionProposal && typeof args.cognitionProposal === 'object'
      ? this.cognition.propose({
        author: 'advisor',
        source: 'ria_ticket_plan',
        ticketId,
        kind: text(args.cognitionProposal.kind) || 'add',
        targetEntryId: text(args.cognitionProposal.targetEntryId),
        scope: text(args.cognitionProposal.scope) || 'global',
        body: text(args.cognitionProposal.body) || text(args.cognitionProposal.text),
        cause: text(args.cognitionProposal.cause),
        sources: Array.isArray(args.cognitionProposal.sources) ? args.cognitionProposal.sources : [],
        text: text(args.cognitionProposal.text),
        evidence: arrayOfText(args.cognitionProposal.evidence),
      })
      : null
    if (proposal) this.notifySageProposal(proposal)
    this.state.setTicketMeta(ticketId, {
      phase: 'planned',
      ...(escalationPolicy ? { escalationPolicy } : {}),
      ...(proposal ? { cognitionProposalId: proposal.id } : {}),
    })
    this.routerEvent({
      event: 'advisor.plan',
      ticketId,
      sessionId: String(exec.agent.id),
      actor: 'advisor',
      reason: 'ria_ticket_plan',
      payload: { summary: clip(summary, 200), steps: workOrder.steps.length },
    })
    return { ok: true, ticketId, workOrder, ...(escalationPolicy ? { escalationPolicy } : {}), ...(proposal ? { cognitionProposal: proposal } : {}) }
  }


  /**
   * Lessons for one dispatch: the WorkOrder can pin ids, otherwise the ticket's
   * own features are matched against the inverted index (max 3).
   */
  resolveLessonsForDispatch(ticket, workOrder = null, meta = null) {
    const selected = Array.isArray(workOrder && workOrder.experience) ? workOrder.experience : []
    const lessons = selected.map(item => ({
      id: text(item && item.id),
      text: text(item && item.guidance),
      source: 'advisor',
    })).filter(item => item.id && item.text).slice(0, 4)
    return { lessons, source: lessons.length ? 'advisor.selected' : 'advisor.none' }
  }

  async ticketDispatch(args, exec) {
    if (!this.advisorCaller(exec)) return { ok: false, code: 'forbidden', message: 'only an Advisor may dispatch' }
    const ticketId = text(args.ticketId)
    if (!ticketId) return { ok: false, code: 'invalid_input', message: 'ticketId is required' }
    return await this.dispatchTicket(ticketId, text(args.executorSessionId))
  }

  dispatchExecutorSelection(ticketId, requestedExecutorId, { ignoreBinding = false }: Record<string, any> = {}) {
    const meta = this.state.ticketMeta(ticketId)
    // A tool-supplied id is an explicit reassignment, not an automatic fallback.
    // Otherwise the ticket's fixed binding wins over automatic selection.
    // A retry explicitly ignores the old binding so a busy/dead original
    // Executor cannot force the ticket back onto it (normal selection wins).
    if (ignoreBinding && !text(requestedExecutorId)) return { specified: false, executorId: '' }
    const executorId = text(requestedExecutorId) || text(meta.executorId)
    if (executorId) return { specified: true, executorId, executorSeq: meta.executorSeq }
    if (meta.executorSeq !== undefined && meta.executorSeq !== null) {
      if (!Number.isSafeInteger(meta.executorSeq) || meta.executorSeq < 1) {
        return { specified: true, executorSeq: meta.executorSeq,
          error: { ok: false, code: 'invalid_executor_selector', message: 'ticket executorSeq must be a positive integer' } }
      }
      const selected = this.findExecutor({ seq: meta.executorSeq }, { executorType: meta.mode === 'reflection' ? 'reflection' : 'work' })
      if (selected.error) return { specified: true, executorSeq: meta.executorSeq, error: selected.error }
      // Legacy/externally supplied seq-only metadata is resolved once too.
      this.state.setTicketMeta(ticketId, { executorId: selected.executor.sessionId })
      return { specified: true, executorId: selected.executor.sessionId, executorSeq: meta.executorSeq }
    }
    return { specified: false, executorId: '' }
  }

  /**
   * Explicit dispatch to an ordinary, unmanaged Session is also a tracking
   * request: register it with allowDispatch=false so replies/questions relay
   * back. Never change managed/executor/role semantics and never make the
   * dispatch depend on this side effect.
   */
  async autoTrackExplicitExecutor(sessionId, ticketId, { by = 'chat', source = 'dispatch', reason = 'explicit dispatch' }: Record<string, any> = {}) {
    const id = text(sessionId)
    const ticket = text(ticketId)
    if (!id || !ticket) return { ok: false, skipped: 'missing_id' }
    const existing = this.state.executor(id)
    if (existing) {
      if (existing.kind === 'managed' || isCoManaged(existing)) return { ok: true, skipped: 'managed_or_tracked' }
      return { ok: true, skipped: 'executor' }
    }
    if (this.coManagement && this.coManagement.watch(id)) return { ok: true, skipped: 'tracked' }
    if (this.roleFor(id)) return { ok: true, skipped: 'role' }
    const session = await this.independentSessionById(id)
    if (!session) return { ok: false, skipped: 'session_unavailable' }
    const cwd = text(session.cwd)
    if (!cwd || !isAbsolute(cwd)) return { ok: false, skipped: 'cwd_unavailable', message: 'cwd is required' }
    let added
    try {
      added = this.coManagement.add({
        sessionId: id,
        title: text(session.title) || id,
        cwd,
        allowDispatch: false,
        manual: false,
        addedBy: text(by) || 'chat',
        ticketId: ticket,
        reason: text(reason),
      })
    } catch (error) {
      return { ok: false, skipped: 'add_failed', message: String(error && error.message ? error.message : error) }
    }
    if (!added || added.ok === false) return { ok: false, skipped: 'add_failed', message: text(added && added.message) || 'co_manage add failed' }
    this.state.syncCoManagedExecutors()
    this.state.save()
    if (added.existing !== true) {
      this.routerEvent({
        event: 'co.auto_tracked',
        ticketId: ticket,
        sessionId: id,
        actor: 'router',
        reason: text(source) || 'dispatch',
        payload: { sessionId: id, ticketId: ticket, source: text(source) || 'dispatch', allowDispatch: false, cwd },
      })
    }
    return { ok: true, existing: added.existing === true, watch: added.watch }
  }

  /**
   * Hard dependency gate. dependsOn is a blocking contract, not a hint: only a
   * ticket whose every upstream is done may be dispatched. Returns null when the
   * ticket has no dependencies or they are all satisfied, otherwise the
   * dependency_pending result (ticket stays open, no attempt, no request).
   */
  dispatchDependencyBlock(ticket) {
    const ids = Array.isArray(ticket && ticket.dependsOn) ? ticket.dependsOn : []
    if (!ids.length) return null
    const assessment = this.service.tickets.dependencyAssessment(ticket)
    if (assessment && assessment.ready) return null
    const blockedBy = (Array.isArray(assessment && assessment.items) ? assessment.items : [])
      .filter(item => item.status !== 'done')
      .map(item => ({ ticketId: item.ticketId, status: item.status }))
    return {
      ok: false,
      code: 'dependency_pending',
      ticketId: ticket.ticketId,
      status: ticket.status,
      waitingOn: ticket.waitingOn || 'dependency',
      blockedBy,
      message: '上游依赖未完成：' + (blockedBy.map(item => item.ticketId + '(' + item.status + ')').join('、') || ids.join('、')),
    }
  }

  /** True while the attempt we are about to send for is still the ticket's. */
  dispatchTargetUnchanged(ticketId, requestId) {
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket || ticket.status !== 'working') return false
    const current = ticket.attempt && ticket.attempt.lastRequestId ? String(ticket.attempt.lastRequestId) : ''
    return current === String(requestId)
  }

  async dispatchTicket(ticketId, requestedExecutorId, managerNote = '', { blockSpecifiedFailure = true, inboxSource, by, progressNote = '', ignoreBinding = false, retryWaitingOn = '' }: Record<string, any> = {}) {
    if (this.dispatchingTickets.has(ticketId)) return { ok: false, code: 'dispatch_in_progress', message: 'ticket is already being dispatched', ticketId }
    const reservation = Symbol('dispatchTicket')
    this.dispatchingTickets.add(ticketId)
    try {
      const ticket = this.service.tickets.ticket(ticketId)
      if (!ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId }
      if (ticket.status !== 'open') return { ok: false, code: 'ticket_not_open', message: 'ticket is ' + ticket.status }
      // dependsOn is a hard gate (docs/spec/ticket.md): never pick an Executor or
      // write a dispatch attempt for a ticket whose upstream work is unfinished.
      const dependencyBlocked = this.dispatchDependencyBlock(ticket)
      if (dependencyBlocked) return dependencyBlocked
      const selected = this.dispatchExecutorSelection(ticketId, requestedExecutorId, { ignoreBinding })
      // Serialize dispatch against steer/settle on the actual selected Executor.
      // When the executor is known up front, dispatchTicketReserved locks it;
      // automatic selection locks the chosen executor right before claiming it
      // (ticketLock -> executorLock, never reversed).
      let result = selected.error || await this.dispatchTicketReserved(ticketId, selected.executorId, managerNote, reservation, { inboxSource, by, progressNote })
      // A selected Executor can lose the final recheck to a concurrent
      // turn/status change. Automatic dispatch retries once with that Executor
      // excluded instead of parking the ticket for the user to resume by hand.
      if (!selected.error && !text(requestedExecutorId) && result && result.code === 'dispatch_recheck_failed') {
        const failedExecutorId = text(result.executorSessionId)
        const avoidExecutorIds = new Set(failedExecutorId ? [failedExecutorId] : [])
        const retried = await this.dispatchTicketReserved(ticketId, '', managerNote, reservation, { inboxSource, by, avoidExecutorIds, progressNote })
        this.routerEvent({
          event: 'dispatch.recheck.retry', ticketId, sessionId: retried && retried.executorSessionId ? retried.executorSessionId : '',
          actor: 'router', reason: 'dispatch_recheck_failed',
          payload: {
            failedExecutorId: failedExecutorId || null,
            avoidedExecutorIds: [...avoidExecutorIds],
            ok: Boolean(retried && retried.ok),
            code: retried && retried.code ? retried.code : null,
            selectedExecutorId: retried && retried.executorSessionId ? retried.executorSessionId : null,
          },
        })
        if (retried && retried.ok) result = { ...retried, retriedAfterRecheck: true, avoidedExecutorId: failedExecutorId || null }
        else result = retried || result
      }
      const unavailable = ['executor_missing', 'executor_unusable', 'executor_kind_mismatch', 'executor_workspace_mismatch',
        'executor_busy', 'executor_unavailable', 'dispatch_failed', 'invalid_executor_selector'].includes(result.code)
      if (!result.ok && selected.specified && blockSpecifiedFailure && unavailable) {
        return await this.blockResumeExecutor(ticketId, selected.executorId || '', result, {
          code: 'specified_executor_unavailable', event: 'dispatch.executor_unavailable', executorSeq: selected.executorSeq,
        })
      }
      // executor_busy is a retryable race handled by redispatch/rearm; other
      // dispatch failures must not leave the ticket looking alive.
      // A dependency gate is not a dispatch failure: the ticket stays open and
      // waits for its upstream, so it must never be parked as environment.
      if (result && result.code === 'dependency_pending') return result
      if (!result.ok && result.code !== 'executor_busy') {
        const parked = await this.parkDispatchFailure(ticketId, result, { requestedExecutorId: selected.executorId, by, waitingOn: retryWaitingOn || 'environment' })
        if (parked) return { ...result, ok: false, ticketId, status: 'blocked', waitingOn: retryWaitingOn || 'environment' }
      }
      return result
    } finally {
      this.dispatchingTickets.delete(ticketId)
      this.releaseExecutorReservations(reservation)
    }
  }

  /**
   * A dispatch failure must never leave an open ticket looking alive. Park it
   * with the real code/message, write dispatch.blocked, and clear a reflection
   * run's activeRunId so the scheduler can try again.
   */
  async parkDispatchFailure(ticketId, failure, { requestedExecutorId = '', by = '', waitingOn = 'environment' }: Record<string, any> = {}) {
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket || ticket.status !== 'open') return false
    const ignored = new Set(['ticket_missing', 'ticket_not_open', 'work_order_missing', 'dispatch_in_progress', 'invalid_executor_selector', 'stale_revision'])
    const code = text(failure && failure.code) || 'dispatch_failed'
    if (ignored.has(code)) return false
    const message = text(failure && failure.message) || 'dispatch failed'
    const at = now()
    const blockedReason = '派发失败（' + code + '）：' + clip(message, 300)
    const moved = this.service.tickets.transitionTicket(ticketId, 'blocked', {
      actor: 'router',
      executor: text(failure && failure.executorSessionId) || ticket.executor || 'advisor',
      waitingOn,
      blockedReason,
      failure: { code, message, at },
      reason: 'dispatch failed: ' + code,
    })
    if (!moved.ok) return false
    this.state.setTicketMeta(ticketId, {
      phase: 'blocked',
      lastDispatchError: { code, message, at },
    })
    this.routerEvent({
      event: 'dispatch.blocked',
      ticketId,
      sessionId: text(failure && failure.executorSessionId) || '',
      actor: 'router',
      reason: 'dispatch failed',
      payload: {
        code,
        message,
        executorId: text(failure && failure.executorSessionId) || null,
        requestedExecutorId: text(requestedExecutorId) || null,
        ...(text(by) ? { by: text(by) } : {}),
      },
    })
    if (typeof this.service.clearReflectionDispatchFailure === 'function') {
      this.service.clearReflectionDispatchFailure(ticketId, code + ': ' + message)
    }
    return true
  }

  async dispatchTicketReserved(ticketId, requestedExecutorId, managerNote, reservation, { inboxSource, by, avoidExecutorIds, progressNote = '' }: Record<string, any> = {}) {
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId }
    if (ticket.status !== 'open') return { ok: false, code: 'ticket_not_open', message: 'ticket is ' + ticket.status }
    // Second gate at commit time: upstream may have changed while we selected.
    const dependencyBlocked = this.dispatchDependencyBlock(ticket)
    if (dependencyBlocked) return dependencyBlocked
    const workOrder = this.state.workOrder(ticketId)
    if (!workOrder) return { ok: false, code: 'work_order_missing', message: 'call ria_ticket_plan first' }
    const meta = this.state.ticketMeta(ticketId)
    // reflection tickets go to a reflection Executor, everything else to a work
    // Executor. The two kinds are not interchangeable.
    const reflection = meta.mode === 'reflection'
    const wantedKind = reflection ? 'reflection' : 'work'
    // Routing context: user preferredTags (meta), Advisor routing and the
    // ticket's primary topic feed the deterministic affinity ranking. Explicit
    // executor selection still bypasses the tag rules, never the safety checks.
    // Reflection tickets are read-only reviews; reflection Executors have no
    // tags by design, so tag matching must never apply to them. Keep the
    // exemption in one place so candidate selection and the final recheck agree.
    const routingTags = reflection ? [] : mergeTags(meta.routingTags, workOrder.routing && workOrder.routing.tags)
    const primaryTopicId = this.service.store.primaryTopicFor(ticketId)
    const routing = { ticketTags: routingTags, topicId: primaryTopicId }
    // Resolve before dispatch: pinned ids win, otherwise match the ticket's own
    // features. Nothing is scanned outside the index postings.
    const resolvedLessons = this.resolveLessonsForDispatch(ticket, workOrder, meta)
    const roleStarted = Date.now()
    const currentTurnBySession = this.executorTurnMap(this.state.executors())
    const autoTagTurnThreshold = this.autoTagTurnThreshold
    const roleCandidates = this.state.executors()
      .filter(item => (item.executorType || 'work') === wantedKind)
      .map(item => {
        const scoredItem = scoreExecutor(item, { ticketTags: routingTags, primaryTopicId, now: now(), currentTurnBySession, autoTagTurnThreshold })
        return {
          sessionId: item.sessionId,
          score: scoredItem.score,
          matchedExplicitTags: scoredItem.matchedExplicitTags,
          matchedAutoTags: scoredItem.matchedAutoTags,
          matchedTopic: scoredItem.matchedTopic,
          selectable: this.isExecutorSelectable(item, { projectCwd: meta.projectCwd || null, executorType: wantedKind, automatic: true, ticketTags: routingTags, currentTurnBySession, autoTagTurnThreshold }),
        }
      })
    let executor
    try {
      const requested = text(requestedExecutorId)
      if (requested) {
        let autoTrackFailure = null
        if (inboxSource !== 'resume') {
          try {
            const tracked = await this.autoTrackExplicitExecutor(requested, ticketId, { by: 'chat', source: 'dispatch', reason: 'ria_chat_request explicit executorId' })
            if (tracked && tracked.ok === false) {
              autoTrackFailure = tracked
              this.log('warn', 'auto-track failed for ' + requested + ' ticket ' + ticketId + ': ' + (tracked.message || tracked.skipped || 'unknown'))
            }
          } catch (error) {
            autoTrackFailure = { ok: false, skipped: 'exception', message: String(error && error.message ? error.message : error) }
            this.log('warn', 'auto-track failed for ' + requested + ' ticket ' + ticketId + ': ' + (error && error.message ? error.message : error))
          }
        }
        let existing = this.state.executor(requested)
        // Auto-registration is best-effort. If the registration itself failed,
        // still dispatch to the ordinary session; relay will remain absent until
        // a later successful add. Never let a tracking failure park the ticket.
        if (!existing && autoTrackFailure) {
          const ordinary = await this.independentSessionById(requested)
          if (!ordinary || this.roleFor(requested)) {
            return { ok: false, code: 'executor_unusable', message: 'original executor is not a dispatchable ordinary session: ' + requested }
          }
          const cwd = text(ordinary.cwd)
          if (!cwd || !isAbsolute(cwd)) return { ok: false, code: 'executor_unusable', message: 'ordinary session has no absolute cwd: ' + requested }
          this.state.addExecutor(requested, {
            kind: 'co-managed', executorType: 'work', status: 'idle', currentTicketId: null,
            cwd, allowAutoDispatch: false, scope: 'global', projectId: null, projectCwd: null,
          }, { trigger: 'dispatch.auto_track_failed' })
          existing = this.state.executor(requested)
        }
        if (!existing) return { ok: false, code: 'executor_missing', message: 'executor not found: ' + requested }
        if (this.archivedSessionIds().has(requested) || (existing.kind !== 'managed' && !isCoManaged(existing))
          || !['idle', 'working'].includes(existing.status) || this.stoppingExecutors.has(requested)) {
          return { ok: false, code: 'executor_unusable', message: 'original executor is archived or not reusable: ' + requested }
        }
        const actualKind = existing.executorType === 'reflection' ? 'reflection' : 'work'
        if (actualKind !== wantedKind) {
          return {
            ok: false,
            code: 'executor_kind_mismatch',
            message: 'executor ' + requested + ' is a ' + actualKind + ' executor; this ticket needs a ' + wantedKind + ' executor',
          }
        }
        // A work Executor's cwd is fixed at creation and is its sandbox boundary.
        // Do not hand a project ticket to a Executor rooted in another directory.
        // Reflection Executors are rooted in the state directory by design.
        const workspaceOk = isCoManaged(existing)
          ? acceptsProjectCwd(existing, meta.projectCwd)
          : (meta.projectCwd ? existing.cwd === meta.projectCwd : !existing.projectCwd)
        if (!reflection && !workspaceOk) {
          return { ok: false, code: 'executor_workspace_mismatch', message: 'executor ' + requested + ' is rooted at ' + String(existing.cwd) }
        }
        if (existing.currentTicketId && existing.currentTicketId !== ticketId) {
          return { ok: false, code: 'executor_busy', message: 'executor is running ' + existing.currentTicketId }
        }
        if (!this.isExecutorSelectable(existing, { projectCwd: meta.projectCwd || null, executorType: wantedKind, automatic: false }) || !this.reserveExecutor(requested, reservation)) {
          return { ok: false, code: 'executor_busy', message: 'executor is not idle/selectable: ' + requested }
        }
        const resolved = await this.service.resolve(requested)
        if ('error' in resolved) return { ok: false, code: 'executor_missing', message: resolved.error.message }
        const busy = await this.service.executorBusy(requested)
        if (busy.busy || busy.unknown || !this.isExecutorSelectable(this.state.executor(requested), { projectCwd: meta.projectCwd || null, executorType: wantedKind, reservation, automatic: false })) {
          return { ok: false, code: 'executor_busy', message: 'executor has a live turn/queue or is no longer idle: ' + requested }
        }
        this.install(resolved.agent, 'executor')
        this.state.clearExecutorStop(requested)
        executor = { sessionId: requested, meta: this.state.executor(requested) }
      } else if (reflection) {
        executor = await this.ensureReflectionExecutor('global', reservation, ticketId)
      } else {
        executor = await this.ensureExecutor(meta.scope || 'global', meta.projectId || null, meta.projectCwd || undefined, ticketId, meta.executorPreset || null, reservation, { ...routing, avoidExecutorIds })
      }
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      return { ok: false, code: 'executor_unavailable', message }
    }
    // Recheck, claim, and prompt inside the actual selected Executor's lock so
    // automatic and explicit dispatch both serialize cleanly against steer and
    // turn/end settlement on the same Executor.
    return await this.withExecutorLock(executor.sessionId, async () => {
      const latestTicket = this.service.tickets.ticket(ticketId)
      if (!latestTicket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId, ticketId }
      if (latestTicket.status !== 'open') return { ok: false, code: 'ticket_not_open', message: 'ticket is ' + latestTicket.status, ticketId }
      const commitDepBlocked = this.dispatchDependencyBlock(latestTicket)
      if (commitDepBlocked) return commitDepBlocked
      // Use the same selection context as the candidate path (ensureExecutor /
      // ensureReflectionExecutor), plus the reservation and explicit/automatic mode.
      // A failure here is a dispatch failure, not a silent miss: the outer
      // dispatcher parks the ticket and emits dispatch.blocked with this reason.
      const finalContext = {
        scope: text(requestedExecutorId) ? (executor.meta && executor.meta.scope) || meta.scope || 'global' : meta.scope || 'global',
        projectId: text(requestedExecutorId) ? ((executor.meta && executor.meta.projectId) ?? meta.projectId ?? null) : (meta.projectId ?? null),
        projectCwd: meta.projectCwd || null,
        executorType: wantedKind,
        reservation,
        automatic: !text(requestedExecutorId),
        ticketTags: routingTags,
        currentTurnBySession: this.executorTurnMap(this.state.executors()),
        autoTagTurnThreshold: this.autoTagTurnThreshold,
      }
      if (!this.isExecutorSelectable(this.state.executor(executor.sessionId), finalContext)) {
        return { ok: false, code: 'dispatch_recheck_failed', message: 'executor is no longer selectable: ' + executor.sessionId, ticketId, executorSessionId: executor.sessionId }
      }
      const requestId = RIA_REQUEST_PREFIX + randomUUID()
      const moved = this.service.tickets.transitionTicket(ticketId, 'working', {
        actor: 'router',
        executor: executor.sessionId,
        waitingOn: 'executor',
        attempt: { count: (latestTicket.attempt && latestTicket.attempt.count ? latestTicket.attempt.count : 0) + 1, lastRequestId: requestId, startedAt: now(), legacy: false, experienceIds: resolvedLessons.lessons.map(item => item.id) },
        reason: 'dispatched to managed executor',
      })
      if (!moved.ok) return { ok: false, code: moved.code, message: moved.message, ticketId }
      this.state.setTicketMeta(ticketId, { phase: 'working', executorId: executor.sessionId })
      const latestExecutor = this.state.executor(executor.sessionId) || {}
      const scored = scoreExecutor(latestExecutor, { ticketTags: routingTags, primaryTopicId, now: now(), currentTurnBySession: { [executor.sessionId]: latestExecutor.lastTurn || 0 }, autoTagTurnThreshold: this.autoTagTurnThreshold })
      // Dispatch actively maintains managed work Executor tags (LRU, newest first,
      // capped at DISPATCH_TAG_LIMIT) without touching co-managed tags. autoTags
      // and lastUsedAt remain completion-only.
      const existingTags = normalizeTags(latestExecutor.tags, TAG_LIMIT)
      const isManagedWork = !reflection && !isCoManaged(latestExecutor) && (latestExecutor.executorType || 'work') === 'work'
      let nextDispatchTags = null
      if (isManagedWork && routingTags.length) {
        const baseTags = existingTags.length === 1 && existingTags[0] === 'general' ? [] : existingTags
        nextDispatchTags = normalizeTags([...routingTags, ...baseTags], DISPATCH_TAG_LIMIT)
      }
      this.state.addExecutor(executor.sessionId, {
        status: 'working', currentTicketId: ticketId,
        ...(nextDispatchTags ? { tags: nextDispatchTags } : {}),
        ...(primaryTopicId ? { recentTopics: [primaryTopicId, ...(latestExecutor.recentTopics || []).filter(id => id !== primaryTopicId)].slice(0, 5) } : {}),
      }, { trigger: 'ticket.dispatch' })
      // Record execution ownership on the ticket meta. A co-managed session is
      // normally already registered by the user, and relay uses that registration;
      // dispatch never mutates coManagement.
      this.attachTicketWatch(moved.ticket, this.state.executor(executor.sessionId) || executor)
      const loggedCandidates = roleCandidates.some(item => item.sessionId === executor.sessionId)
        ? roleCandidates
        : [...roleCandidates, { sessionId: executor.sessionId, score: scored.score, matchedExplicitTags: scored.matchedExplicitTags, matchedAutoTags: scored.matchedAutoTags, matchedTopic: scored.matchedTopic, selectable: true, selected: true }]
      appendRoleContextAsync(this.stateDir, {
        at: now(),
        role: 'router',
        ticketId,
        phase: 'dispatch',
        model: 'deterministic-affinity',
        durationMs: Date.now() - roleStarted,
        attempt: moved.ticket.attempt ? moved.ticket.attempt.count : 1,
        degraded: false,
        error: null,
        input: {
          goal: clip(latestTicket.goal, 300),
          ticketTags: routingTags,
          primaryTopicId,
          projectCwd: meta.projectCwd || null,
          candidates: loggedCandidates,
        },
        output: {
          selected: executor.sessionId,
          reason: text(requestedExecutorId) ? 'explicit' : 'automatic',
          selectedScore: scored.score,
          rejected: roleCandidates.filter(item => item.sessionId !== executor.sessionId).map(item => ({ sessionId: item.sessionId, score: item.score, reason: item.selectable ? 'lower_score' : 'not_selectable' })),
        },
      }, { retentionDays: this.service.options && Number.isFinite(this.service.options.roleContextRetentionDays) ? this.service.options.roleContextRetentionDays : 14 })
      this.routerEvent({
        event: 'dispatch.attempt',
        ticketId,
        sessionId: executor.sessionId,
        actor: 'router',
        reason: 'dispatched to managed executor',
        payload: {
          executorId: executor.sessionId,
          attemptCount: moved.ticket.attempt ? moved.ticket.attempt.count : 1,
          requestId,
          routing: {
            ticketTags: routingTags,
            topicId: primaryTopicId,
            selectedScore: scored.score,
            matchedExplicitTags: scored.matchedExplicitTags,
            matchedAutoTags: scored.matchedAutoTags,
            matchedTopic: scored.matchedTopic,
            createdNew: Boolean(executor.created),
          },
        },
      })
      try {
        const grantMoves = await this.service.grants.onTicketChanged(moved.ticket)
        for (const grant of grantMoves || []) {
          this.queueChatNotice(makeNotice({
            kind: 'grant.reattached',
            ticketId: String(ticketId),
            executorId: String(executor.sessionId),
            grantId: String(grant.grantId),
          }))
        }
        // Mark before the dispatch prompt: the eventual assistant reply is a
        // task result (🔔), and the marker is consumed by turn/end.
        this.markRiaTaskTurn(executor.sessionId, inboxSource === 'resume' ? 'resume' : 'dispatch', requestId)
        const note = text(managerNote)
        // Reflection tickets are dispatched through the single bound-run builder:
        // it creates the run (runId/forDate), binds the 8 ria_reflect_* tools and
        // returns the reflectionInstruction text. The generic brief is not built
        // for them at all.
        let dispatchText
        if (reflection) {
          dispatchText = await this.service.boundReflectionDispatch(ticketId, executor.sessionId)
        } else {
          const brief = dispatchBrief({ executor: this.state.executor(executor.sessionId) || {}, ticket: moved.ticket, workOrder, lessons: resolvedLessons.lessons })
          dispatchText = note ? brief + '\n\n[用户回复]\n' + note : brief
          // Retry: hand the already-completed progress to the Executor and ask
          // it to skip those steps instead of redoing files/commits.
          if (text(progressNote)) dispatchText += '\n\n[已完成进度]\n' + text(progressNote)
        }
        // A cancel (or a competing re-dispatch) can land between the attempt
        // write and the send. Re-read right before the prompt: never deliver work
        // for a ticket the user already stopped.
        if (!this.dispatchTargetUnchanged(ticketId, requestId)) {
          this.clearRiaTaskTurn(executor.sessionId)
          const current = this.service.tickets.ticket(ticketId)
          return {
            ok: false, code: 'ticket_not_working',
            message: 'ticket is no longer the active dispatch',
            ticketId, status: current ? current.status : null, executorSessionId: executor.sessionId,
          }
        }
        if (inboxSource === 'resume' && note) {
          this.addManagerInbox(ticketId, executor.sessionId, note, by, 'resume')
          const delivered = await this.deliverSteerInbox(ticketId, executor.sessionId, 'resume-dispatch', 'immediate', {
            requestId, brief: dispatchText, dispatch: true,
          })
          if (!delivered) {
            this.clearRiaTaskTurn(executor.sessionId)
            return { ok: false, code: 'steer_undelivered', ticketId, executorSessionId: executor.sessionId, status: 'blocked', message: 'resume reply could not be delivered' }
          }
        } else {
          await this.promptSession(executor.sessionId, dispatchText, 'queue', requestId)
        }
        const afterPrompt = this.service.tickets.ticket(ticketId)
        if (afterPrompt && afterPrompt.status === 'cancelled') {
          return { ok: false, code: 'ticket_not_working', message: 'ticket was stopped during dispatch', ticketId, status: afterPrompt.status }
        }
        return { ok: true, ticketId, executorSessionId: executor.sessionId, status: 'working' }
      } catch (error) {
        this.clearRiaTaskTurn(executor.sessionId)
        const message = String(error && error.message ? error.message : error)
        // A stop or report can win while prompt() is in flight. Do not rewrite
        // its state or release a newer assignment because this prompt failed late.
        const afterError = this.service.tickets.ticket(ticketId)
        if (!afterError || afterError.status !== 'working' || String(afterError.executor) !== executor.sessionId) {
          return { ok: false, code: 'ticket_not_working', message, ticketId, status: afterError ? afterError.status : 'missing' }
        }
        if (reflection && typeof this.service.abortTicketReflectionRun === 'function') {
          try { this.service.abortTicketReflectionRun(ticketId, message) } catch { /* unwinding is best effort */ }
        }
        const at = now()
        this.service.tickets.transitionTicket(ticketId, 'blocked', {
          actor: 'router',
          executor: executor.sessionId,
          waitingOn: 'environment',
          blockedReason: 'Executor 派发失败：' + message,
          failure: { code: 'dispatch_failed', message, at },
          reason: 'dispatch prompt failed',
        })
        this.state.setTicketMeta(ticketId, { phase: 'blocked', lastDispatchError: { code: 'dispatch_failed', message, at } })
        this.releaseExecutorForTicket(ticketId, 'dispatch.failed')
        this.routerEvent({
          event: 'dispatch.blocked',
          ticketId,
          sessionId: executor.sessionId,
          actor: 'router',
          reason: 'dispatch prompt failed',
          payload: { code: 'dispatch_failed', message, executorId: executor.sessionId, requestId },
        })
        if (typeof this.service.clearReflectionDispatchFailure === 'function') {
          this.service.clearReflectionDispatchFailure(ticketId, 'dispatch_failed: ' + message)
        }
        return { ok: false, code: 'dispatch_failed', message, ticketId, executorSessionId: executor.sessionId }
      }
    })
  }

  async ticketBlock(args, exec) {
    if (!this.advisorCaller(exec)) return { ok: false, code: 'forbidden', message: 'only an Advisor may block a ticket' }
    const ticketId = text(args.ticketId)
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId }
    if (ticket.status !== 'open') return { ok: false, code: 'ticket_not_open', message: 'ticket is ' + ticket.status }
    const reason = text(args.reason)
    if (!reason) return { ok: false, code: 'reason_required', message: 'reason must not be empty' }
    const question = text(args.question) || reason
    const moved = this.service.tickets.transitionTicket(ticketId, 'blocked', {
      actor: 'advisor',
      executor: 'advisor',
      waitingOn: 'user',
      blockedReason: reason,
      attention: { kind: 'question', question },
      reason: 'waiting on the user',
    })
    if (!moved.ok) return { ok: false, code: moved.code, message: moved.message }
    this.state.setTicketMeta(ticketId, { phase: 'blocked' })
    await this.notifyTicketStatus(ticketId, 'blocked', question, { waitingOn: 'user', reason: question })
    return { ok: true, ticketId, status: 'blocked' }
  }

  /**
   * Research/knowledge path: the Advisor investigated read-only and answers the
   * user directly. The ticket goes open -> done in one atomic transition, so no
   * WorkOrder and no Executor are ever created for it.
   */

  async sessionList(args, exec) {
    if (!this.reflectionCaller(exec)) return { ok: false, code: 'forbidden', message: 'only a reflection Executor may list sessions' }
    const limit = Number.isSafeInteger(args.limit) ? Math.max(1, Math.min(50, args.limit)) : 20
    const updatedAfter = parseTimeArg(args.updatedAfter)
    const updatedBefore = parseTimeArg(args.updatedBefore)
    if (updatedAfter === null || updatedBefore === null) {
      return { ok: false, code: 'invalid_time', message: 'updatedAfter/updatedBefore must be epoch milliseconds or an ISO 8601 timestamp' }
    }
    if (updatedAfter !== undefined && updatedBefore !== undefined && updatedAfter > updatedBefore) {
      return { ok: false, code: 'invalid_range', message: 'updatedAfter must not be later than updatedBefore' }
    }
    let listed
    try {
      listed = await this.ctx.sessionController.list({})
    } catch (error) {
      return { ok: false, code: 'list_failed', message: String(error && error.message ? error.message : error) }
    }
    const archived = this.archivedSessionIds()
    const idPrefix = text(args.idPrefix).toLowerCase()
    const titleContains = text(args.titleContains).toLowerCase()
    const cwdContains = text(args.cwdContains).toLowerCase()
    const includeSubagents = args.includeSubagents === true
    const includeArchived = args.includeArchived !== false
    const candidates = []
    for (const item of Array.isArray(listed && listed.items) ? listed.items : []) {
      if (!item || !item.sessionId) continue
      const sessionId = String(item.sessionId)
      if (!includeSubagents && (item.origin === 'subagent' || item.parentSessionId)) continue
      const archivedFlag = archived.has(sessionId)
      if (!includeArchived && archivedFlag) continue
      if (idPrefix && !sessionId.toLowerCase().startsWith(idPrefix)) continue
      const cwd = text(item.cwd)
      if (cwdContains && !cwd.toLowerCase().includes(cwdContains)) continue
      const updatedAt = Number(item.updatedAt)
      if (updatedAfter !== undefined && !(updatedAt >= updatedAfter)) continue
      if (updatedBefore !== undefined && !(updatedAt <= updatedBefore)) continue
      if (typeof args.running === 'boolean' && Boolean(item.running) !== args.running) continue
      const agentAvailable = item.agentAvailable !== false
      if (typeof args.agentAvailable === 'boolean' && agentAvailable !== args.agentAvailable) continue
      candidates.push({ item, sessionId, cwd, archived: archivedFlag, agentAvailable })
    }
    // Only fetch titles for rows that already passed the cheap filters. A
    // projection read is read-only and never activates the session.
    const titled = await Promise.all(candidates.map(async entry => {
      let title = ''
      try { title = await this.sessionTitle(entry.item) } catch { title = '' }
      return { ...entry, title }
    }))
    const rows = []
    for (const entry of titled) {
      if (titleContains && !entry.title.toLowerCase().includes(titleContains)) continue
      const updatedAt = Number(entry.item.updatedAt)
      rows.push({
        sessionId: entry.sessionId,
        title: clipText(redactSecrets(entry.title), 300),
        cwd: clipText(redactSecrets(entry.cwd), 300),
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
        running: Boolean(entry.item.running),
        agentAvailable: entry.agentAvailable,
        blank: Boolean(entry.item.blank),
        parentSessionId: entry.item.parentSessionId ? String(entry.item.parentSessionId) : null,
        origin: entry.item.origin === 'subagent' ? 'subagent' : null,
        archived: entry.archived,
      })
    }
    rows.sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId))
    const total = rows.length
    return { ok: true, sessions: rows.slice(0, limit), total, truncated: total > limit }
  }

  // Read-only event-log review. Only sessionController.list/events/state are
  // used: never prompt, append, updateQueue, rename, or any permission write.
  //
  // The log is read backwards in bounded pages. Each page has at most
  // min(200, limit*2) raw records, at most 10 pages are fetched, and the loop
  // stops as soon as limit matching events are collected, so a huge
  // session.v4 log is never materialised into the model context.
  async sessionEvents(args, exec) {
    if (!this.reflectionCaller(exec)) return { ok: false, code: 'forbidden', message: 'only a reflection Executor may read session events' }
    const query = text(args.sessionId)
    if (!query) return { ok: false, code: 'session_required', message: 'sessionId is required' }
    const limit = Number.isSafeInteger(args.limit) ? Math.max(1, Math.min(200, args.limit)) : 50
    const summaryChars = Number.isSafeInteger(args.summaryChars) ? Math.max(1, Math.min(300, args.summaryChars)) : 160
    const fromSeq = Number.isSafeInteger(args.fromSeq) ? Math.max(0, args.fromSeq) : undefined
    const toSeqArg = Number.isSafeInteger(args.toSeq) ? Math.max(0, args.toSeq) : undefined
    const fromTime = parseTimeArg(args.fromTime)
    const toTime = parseTimeArg(args.toTime)
    if (fromTime === null || toTime === null) {
      return { ok: false, code: 'invalid_time', message: 'fromTime/toTime must be epoch milliseconds or an ISO 8601 timestamp' }
    }
    if (fromTime !== undefined && toTime !== undefined && fromTime > toTime) {
      return { ok: false, code: 'invalid_range', message: 'fromTime must not be later than toTime' }
    }
    if (fromSeq !== undefined && toSeqArg !== undefined && fromSeq > toSeqArg) {
      return { ok: false, code: 'invalid_range', message: 'fromSeq must not be greater than toSeq' }
    }
    const patterns = arrayOfText(args.types)
    const keepType = patterns.length
      ? type => eventTypeMatches(type, patterns)
      : type => REVIEW_EVENT_TYPES.includes(type) || /error/i.test(type)

    let listed
    try {
      listed = await this.ctx.sessionController.list({})
    } catch (error) {
      return { ok: false, code: 'list_failed', message: String(error && error.message ? error.message : error) }
    }
    const items = Array.isArray(listed && listed.items) ? listed.items : []
    const wanted = query.toLowerCase()
    let resolved = items.find(item => String(item && item.sessionId ? item.sessionId : '').toLowerCase() === wanted)
    if (!resolved) {
      const matches = items.filter(item => String(item && item.sessionId ? item.sessionId : '').toLowerCase().startsWith(wanted))
      if (matches.length === 0) {
        return { ok: false, code: 'session_not_found', message: 'no session id starts with: ' + query }
      }
      if (matches.length > 1) {
        const candidates = await Promise.all(matches.slice(0, 5).map(async item => ({
          sessionId: String(item.sessionId),
          title: clipText(redactSecrets(await this.sessionTitle(item)), 160),
        })))
        return { ok: false, code: 'session_ambiguous', message: 'session id prefix matches more than one session', candidates }
      }
      resolved = matches[0]
    }
    const sessionId = String(resolved.sessionId)

    let endCursor = toSeqArg
    if (endCursor === undefined) {
      try {
        const state = await this.ctx.sessionController.state({ sessionId }, new AbortController().signal)
        endCursor = Number.isSafeInteger(state && state.cursor) ? state.cursor : undefined
      } catch (error) {
        return { ok: false, code: 'session_unavailable', sessionId, message: String(error && error.message ? error.message : error) }
      }
    }
    if (endCursor === undefined) {
      return { ok: false, code: 'events_unavailable', sessionId, message: 'session has no readable event cursor' }
    }

    const pageSize = Math.min(200, Math.max(1, limit * 2))
    const maxPages = 10
    const events = []
    let scanned = 0
    let pages = 0
    let throughSeq = endCursor
    let more = false
    let exhausted = false
    while (events.length < limit && pages < maxPages && !exhausted) {
      pages += 1
      let page
      try {
        page = await this.ctx.sessionController.events({
          address: { kind: 'session', sessionId },
          throughSeq,
          maxMessages: pageSize,
        }, new AbortController().signal)
      } catch (error) {
        return {
          ok: false,
          code: 'read_failed',
          sessionId,
          message: String(error && error.message ? error.message : error),
          events,
          count: events.length,
          scanned,
          truncated: false,
          more,
          nextThroughSeq: null,
        }
      }
      const records = Array.isArray(page && page.records) ? page.records : []
      if (records.length === 0) { exhausted = true; break }
      const normalized = []
      for (const record of records) {
        const event = eventOf(record)
        if (event) normalized.push(event)
      }
      if (normalized.length === 0) { exhausted = true; break }
      // Newest first: the caller reads the tail of the log.
      normalized.sort((a, b) => {
        const left = Number.isSafeInteger(a.seq) ? a.seq : 0
        const right = Number.isSafeInteger(b.seq) ? b.seq : 0
        return right - left
      })
      let minSeq
      for (const event of normalized) {
        // Stop before examining the next (older) record. nextThroughSeq must
        // point at the first record not yet returned; scanning the whole page
        // after a mid-page limit would skip the records between the last
        // returned event and the page tail.
        if (events.length >= limit) break
        scanned += 1
        const seq = Number.isSafeInteger(event.seq) ? event.seq : undefined
        if (seq !== undefined && (minSeq === undefined || seq < minSeq)) minSeq = seq
        const type = String(event && event.type ? event.type : '')
        if (!keepType(type)) continue
        if (seq !== undefined && fromSeq !== undefined && seq < fromSeq) continue
        if (seq !== undefined && toSeqArg !== undefined && seq > toSeqArg) continue
        const time = eventTimeOf(event)
        if (time !== undefined) {
          if (fromTime !== undefined && time < fromTime) continue
          if (toTime !== undefined && time > toTime) continue
        }
        events.push({
          seq: seq === undefined ? null : seq,
          type,
          time: time === undefined ? null : time,
          summary: eventSummary(event, summaryChars),
        })
      }
      const pageMore = Boolean(page && page.hasMore)
      const nextThroughSeq = minSeq !== undefined ? minSeq - 1 : throughSeq
      if (events.length >= limit || pageMore) more = true
      if (events.length < limit && !pageMore) exhausted = true
      if (nextThroughSeq < 0 || nextThroughSeq === throughSeq) {
        if (nextThroughSeq < 0) more = false
        exhausted = true
        break
      }
      throughSeq = nextThroughSeq
    }
    if (pages >= maxPages && events.length < limit) more = true
    return {
      ok: true,
      sessionId,
      events,
      count: events.length,
      scanned,
      truncated: more,
      more,
      nextThroughSeq: more && throughSeq >= 0 ? throughSeq : null,
      note: 'read-only',
    }
  }

  completedReportFor(ticketId, executorId) {
    const ticket = this.service.tickets.ticket(ticketId)
    const startedAt = ticket && ticket.attempt ? Number(ticket.attempt.startedAt || 0) : 0
    return this.state.reportsFor(ticketId, 100).reverse().find(report => report.status === 'done'
      && String(report.executorId) === String(executorId) && Number(report.at || 0) >= startedAt
      && text(report.summary) && arrayOfText(report.evidence).length) || null
  }

  async finalizeSavedDone(ticketId) {
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket || TERMINAL.has(ticket.status)) return false
    const report = this.completedReportFor(ticketId, ticket.executor)
    if (!report) return false
    const result = await this.settleTicketFromExecutorEvent(String(ticket.executor), {
      type: 'turn/end',
      data: { ticketId, turn: ticket.attempt && ticket.attempt.turn || 0, reason: { kind: 'completed' } },
    })
    return Boolean(result && result.ok && result.status === 'done')
  }

  async executorReport(args, exec) {
    if (!this.executorCaller(exec)) return { ok: false, code: 'forbidden', message: 'only a Executor may report' }
    const ticketId = text(args.ticketId)
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId }
    const executorId = String(exec.agent.id)
    if (String(ticket.executor) !== executorId) return { ok: false, code: 'not_executor', message: 'ticket is assigned to ' + String(ticket.executor) }
    const status = text(args.status)
    if (!['progress', 'blocked', 'done', 'failed'].includes(status)) return { ok: false, code: 'invalid_status', message: 'invalid report status' }
    const approvalBlocked = ticket.status === 'blocked' && ticket.waitingOn === 'approval'
    if (ticket.status !== 'working' && !approvalBlocked) return { ok: false, code: 'ticket_not_working', message: 'ticket is ' + ticket.status }
    const summary = text(args.summary)
    const evidence = arrayOfText(args.evidence)
    const question = text(args.question)
    if (!summary && status !== 'blocked') return { ok: false, code: 'summary_required', message: 'summary must not be empty' }
    if (status === 'blocked' && !summary && !question) return { ok: false, code: 'question_required', message: 'blocked requires summary or question' }
    if (status === 'done' && !summary) return { ok: false, code: 'summary_required', message: 'done requires a summary' }
    if (status === 'done' && evidence.length === 0) return { ok: false, code: 'evidence_required', message: 'done requires evidence: a file, command, diff, or observed result' }
    // Attribution is the host's job, never the model's: bind the report to the
    // dispatch attempt it answers and to the turn it was written in, so an older
    // attempt's done report can never settle a newer retry.
    const reportAttempt = ticket.attempt
    const reportRequestId = text(reportAttempt && reportAttempt.lastRequestId)
    const reportTurn = reportAttempt && Number.isSafeInteger(reportAttempt.turn) ? reportAttempt.turn : null
    const report: Record<string, any> = {
      reportId: newId('report_'), ticketId, executorId, status, summary, evidence, question,
      next: text(args.next), at: now(),
      ...(reportRequestId ? { requestId: reportRequestId } : {}),
      ...(reportTurn !== null ? { turn: reportTurn } : {}),
    }
    let cognitionProposal = null
    if (args.cognitionProposal && typeof args.cognitionProposal === 'object' && text(args.cognitionProposal.text)) {
      try {
        const sourceExecutor = this.state.executor(executorId)
        const author = sourceExecutor && sourceExecutor.executorType === 'reflection' ? 'reflection' : 'executor:' + executorId
        cognitionProposal = this.cognition.propose({
          author, source: 'ria_executor_report', ticketId,
          kind: text(args.cognitionProposal.kind) || 'add',
          targetEntryId: text(args.cognitionProposal.targetEntryId),
          scope: text(args.cognitionProposal.scope) || 'global',
          body: text(args.cognitionProposal.body) || text(args.cognitionProposal.text),
          cause: text(args.cognitionProposal.cause),
          sources: Array.isArray(args.cognitionProposal.sources) ? args.cognitionProposal.sources : [],
          title: text(args.cognitionProposal.title),
          text: text(args.cognitionProposal.text),
          evidence: arrayOfText(args.cognitionProposal.evidence),
        })
        report.cognitionProposal = cognitionProposal
        this.notifySageProposal(cognitionProposal)
      } catch (error) { this.log('warn', 'could not propose cognition: ' + String(error && error.message ? error.message : error)) }
    }
    const cognitionProposalCount = cognitionProposal ? 1 : 0
    this.state.addReport(report)
    const attempt = ticket.attempt
    if (!approvalBlocked && attempt && attempt.lastRequestId && !attempt.confirmedAt) {
      try { this.service.tickets.confirmDispatchAttempt(ticketId, attempt.lastRequestId) } catch (error) {
        this.log('warn', 'could not confirm dispatch for ' + ticketId + ' from executor report: ' + String(error && error.message ? error.message : error))
      }
    }
    if (status === 'progress') {
      this.service.tickets.updateTicket(ticketId, { progress: { lastPhase: summary.slice(0, 200), lastEventAt: now() } })
    }
    this.routerEvent({
      event: 'executor.report.recorded', ticketId, sessionId: executorId, actor: 'executor',
      reason: 'executor report recorded',
      payload: { ticketId, executorId, reportId: report.reportId, status, approvalBlocked, at: report.at },
    })
    return { ok: true, ticketId, status: approvalBlocked && status === 'progress' ? 'blocked' : status, report, recorded: true, settlementDeferred: true, cognitionProposal: cognitionProposalCount }
  }

  /**
   * Most recent report for this ticket/executor. By default the newest report
   * wins regardless of status; pass { terminalOnly: true } to skip trailing
   * progress reports and return the newest terminal report (done/blocked/failed).
   */
  latestExecutorReport(ticketId, executorId, { terminalOnly = false, turn = null, requestId = '' }: Record<string, any> = {}) {
    const reports = this.state.reportsFor(ticketId, 100)
    const wantedTurn = Number.isSafeInteger(turn) ? turn : null
    const wantedRequestId = text(requestId)
    for (let index = reports.length - 1; index >= 0; index -= 1) {
      const report = reports[index]
      if (String(report.executorId) !== String(executorId)) continue
      if (terminalOnly && !TERMINAL_REPORT_STATUSES.has(report.status)) continue
      // Only a report bound to the current attempt is settlement evidence. Older
      // and unattributable reports stay readable (reportsFor) but never close a
      // retry they do not belong to.
      if (wantedRequestId && String(report.requestId || '') !== wantedRequestId) continue
      // A router-synthesized fallback/verdict report from an earlier turn must
      // not shadow a later resumed turn's own outcome.
      if (wantedTurn !== null && Number.isSafeInteger(report.turn) && report.turn < wantedTurn
        && (report.fallback === 'turn_end' || report.verdictOverride === true)) {
        continue
      }
      return report
    }
    return null
  }

  /** The single executor-event settlement entry; kind is display metadata only. */
}

export function installDispatcher(targetClass) {
  for (const name of Object.getOwnPropertyNames(Mixin.prototype)) {
    if (name === 'constructor') continue
    Object.defineProperty(targetClass.prototype, name, Object.getOwnPropertyDescriptor(Mixin.prototype, name))
  }
}
