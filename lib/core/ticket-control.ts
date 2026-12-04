// Steer, manager inbox delivery, stop, resume, and redispatch control plane.
import { createHash, randomUUID } from 'node:crypto'
import { RIA_REQUEST_PREFIX } from '../channels/request-ids.ts'
import { makeNotice } from './notice.ts'
import { isChatRole } from '../roles/roles.ts'
import { clip } from './prompts.ts'
import { now, text } from './shared.ts'
import { dispatchBrief, isCoManaged } from '../roles/co-managed.ts'
import { INBOX_DELIVERY_MODES, RIA_STEER_PREFIX, STEER_MAX_DELIVERY_ATTEMPTS, TERMINAL, newId } from './controller-helpers.ts'

const DEFAULT_TICKET_MAX_ATTEMPTS = 3
const PROGRESS_NOTE_LIMIT = 20

const CONTEXT_ASSIST_PREFIX = '[Ria 辅助参考] 以下是补充的背景信息，你可以参考，也可以忽略：\n'

class Mixin {
  declare state: any;
  declare ctx: any;
  declare service: any;
  declare routerEvent: any;
  declare notifyChat: any;
  declare notifyTicketStatus: any;
  declare log: any;
  declare releaseExecutorForTicket: any;
  declare steerDeliveryLocks: any;
  declare turnStartedAt: any;
  declare deliveringInbox: any;
  declare promptSession: any;
  declare withExecutorLock: any;
  declare injectUserMessage: any;
  declare withTicketLock: any;
  declare executorTicketId: any;
  declare stoppingExecutors: any;
  declare notifySageResearchResult: any;
  declare clearExecutorRuntimeState: any;
  declare roleFor: any;
  declare chatRequest: any;
  declare clearApprovalsForTicket: any;
  declare createAdvisorForTicket: any;
  declare dispatchExecutorSelection: any;
  declare archivedSessionIds: any;
  declare dispatchTicket: any;
  declare ticketBundle: any;
  steerSummary(message) {
    return clip(String(message == null ? '' : message), 120)
  }

  /** True when a manager-inbox steer for this ticket is still undelivered. */
  hasPendingSteer(ticketId, executorId) {
    return this.state.pendingInbox(ticketId, executorId).some(entry => this.managerInboxSource(entry) === 'steer')
  }

  /**
   * Ria steer messages still waiting in the live agent inbox. Reads both
   * nextStep (agent.steer) and nextTurn (fallback prompt) so a steer that landed
   * just before turn/end defers settlement instead of being lost.
   */
  async pendingNativeSteers(sessionId, ticketId) {
    let agent
    try {
      const resolved = await this.ctx.sessionController.resolveAgent(String(sessionId))
      if (!resolved || resolved.error || !resolved.agent) return []
      agent = resolved.agent
    } catch { return [] }
    const inbox = agent.inbox
    if (!inbox) return []
    const lists = [inbox.nextStep, inbox.nextTurn].filter(Array.isArray)
    const wanted = String(ticketId || '')
    return lists.flat().filter(message => {
      const source = message && message.source
      if (!source || String(source.rpcId || '').indexOf(RIA_STEER_PREFIX) !== 0) return false
      const sourceTicket = String(source.ticketId || '')
      return !sourceTicket || !wanted || sourceTicket === wanted
    })
  }

  /** Drop a steer whose ticket no longer owns this Executor; never reopen it. */
  async dropStaleSteer(ticketId, executorId, reason, detail = '', phase = 'chat_steer', source = 'steer') {
    const ticket = this.service.tickets.ticket(ticketId)
    this.routerEvent({
      event: 'steer.dropped_stale', ticketId, sessionId: executorId || '', actor: 'router', reason,
      payload: {
        ticketId, executorId: executorId || null, phase, source,
        ticketStatus: ticket ? ticket.status : 'missing',
        detail: clip(String(detail || ''), 300),
        at: new Date(now()).toISOString(),
      },
    })
    try {
      await this.notifyChat(makeNotice({
        kind: 'ticket.steer_undelivered',
        ticketId: String(ticketId),
        detail: String(detail || reason || 'unknown'),
      }))
    } catch { /* Chat notice is best effort */ }
    return { ok: false, code: 'ticket_closed', dropped: true, notified: true, ticketId, executorId: executorId || null }
  }

  /**
   * Remove steering that no longer belongs to the Executor's active ticket:
   * manager-inbox entries for closed/switched tickets and live ria_steer_
   * messages queued for another ticket. This is the pre-step gate that keeps T2
   * from consuming a T1 steer. Idempotent.
   */
  async stripStaleSteers(executorId, activeTicketId, phase = 'pre-step') {
    const id = String(executorId || '')
    const active = text(activeTicketId)
    if (!id) return { dropped: 0, native: 0 }
    let dropped = 0
    const byTicket = new Map()
    for (const entry of this.state.pendingInboxForExecutor(id)) {
      const ticket = this.service.tickets.ticket(entry.ticketId)
      const owns = ticket && ticket.status === 'working' && String(ticket.executor) === id
      if (owns) continue
      if (!byTicket.has(entry.ticketId)) byTicket.set(entry.ticketId, { ticket, entries: [] })
      byTicket.get(entry.ticketId).entries.push(entry)
    }
    for (const [ticketId, item] of byTicket) {
      this.state.discardInboxForTicket(ticketId, { reason: 'steer.dropped_stale', by: 'router' })
      this.routerEvent({
        event: 'steer.dropped_stale', ticketId, sessionId: id, actor: 'router', reason: 'ticket_no_longer_owned',
        payload: {
          ticketId, executorId: id, phase, source: 'manager_inbox',
          ticketStatus: item.ticket ? item.ticket.status : 'missing',
          inboxIds: item.entries.map(entry => entry.id),
          summary: item.entries.map(entry => this.steerSummary(entry.message)).join(' / '),
          at: new Date(now()).toISOString(),
        },
      })
      dropped += item.entries.length
    }
    let native = 0
    let agent
    try {
      const resolved = await this.ctx.sessionController.resolveAgent(id)
      if (resolved && !resolved.error && resolved.agent) agent = resolved.agent
    } catch { agent = null }
    const inbox = agent && agent.inbox
    if (inbox) {
      for (const list of [inbox.nextStep, inbox.nextTurn]) {
        if (!Array.isArray(list)) continue
        for (const message of [...list]) {
          const source = message && message.source
          if (!source || String(source.rpcId || '').indexOf(RIA_STEER_PREFIX) !== 0) continue
          const sourceTicket = String(source.ticketId || '')
          // Attribute by the source ticket when present: it stays valid while
          // that ticket is working on this Executor. Without a ticket id we
          // cannot attribute safely; only an idle Executor makes it stale.
          let stale
          if (sourceTicket) {
            const sourceTicketRow = this.service.tickets.ticket(sourceTicket)
            stale = !(sourceTicketRow && sourceTicketRow.status === 'working' && String(sourceTicketRow.executor) === id)
          } else {
            stale = !active
          }
          if (!stale) continue
          try { if (typeof inbox.remove === 'function') inbox.remove(message.id) } catch { /* best effort */ }
          this.routerEvent({
            event: 'steer.dropped_stale', ticketId: sourceTicket || active || null, sessionId: id, actor: 'router',
            reason: 'ticket_no_longer_owned',
            payload: {
              ticketId: sourceTicket || null, executorId: id, phase, source: 'native_inbox',
              activeTicketId: active || null, messageId: message.id || null,
              rpcId: source.rpcId || null, at: new Date(now()).toISOString(),
            },
          })
          native += 1
        }
      }
    }
    return { dropped, native }
  }

  managerInboxSource(entry) {
    return entry.source === 'resume' ? 'resume' : 'steer'
  }

  managerInboxText(entries) {
    const resumeOnly = entries.every(entry => this.managerInboxSource(entry) === 'resume')
    const lines = [resumeOnly ? '[Manager resume]' : '[Manager steer · 未读指令]']
    for (const entry of entries) {
      lines.push('- ' + (!resumeOnly && this.managerInboxSource(entry) === 'resume' ? '[Manager resume] ' : '') + entry.message)
    }
    return lines.join('\n')
  }

  /** @param {'immediate' | 'pre-step' | 'done-retry'} deliveryMode */
  recordInboxDelivered(entries, executorId, deliveryMode, attempts = 1, trigger = deliveryMode) {
    if (!INBOX_DELIVERY_MODES.has(deliveryMode)) throw new TypeError('Unsupported manager inbox delivery mode: ' + deliveryMode)
    const delivered = entries.filter(entry => !entry.deliveredAt && !entry.discardedAt)
    if (!delivered.length) return
    const inboxIds = delivered.map(entry => entry.id)
    const ticketIds = [...new Set(delivered.map(entry => entry.ticketId))]
    const sources = [...new Set(delivered.map(entry => this.managerInboxSource(entry)))]
    this.state.markInboxDelivered(inboxIds, now(), { deliveryMode, deliveryAttempts: attempts })
    this.routerEvent({
      event: 'steer.delivered', ticketId: ticketIds[0], sessionId: executorId, actor: 'router', reason: trigger,
      payload: { count: delivered.length, attempts, deliveryMode, inboxIds, ticketIds,
        source: sources.length === 1 ? sources[0] : 'mixed', sources,
        messages: delivered.map(entry => ({ inboxId: entry.id, ticketId: entry.ticketId, executorId, source: this.managerInboxSource(entry) })),
      },
    })
  }

  async recordSteerUndelivered(ticketId, executorId, trigger, attempts = 0) {
    const pending = this.state.pendingInbox(ticketId, executorId)
    if (!pending.length) return []
    for (const entry of pending) {
      this.routerEvent({
        event: 'steer.undelivered', ticketId, sessionId: executorId, actor: 'router', reason: trigger,
        payload: { inboxId: entry.id, source: this.managerInboxSource(entry), executorId, ticketId,
          summary: this.steerSummary(entry.message), at: new Date(entry.at || now()).toISOString(), trigger, attempts },
      })
    }
    try {
      await this.notifyTicketStatus(ticketId, 'blocked', pending.length + ' 条指令未送达', { waitingOn: 'user', reason: trigger })
    } catch (error) {
      this.log('warn', 'could not notify Chat of undelivered inbox: ' + String(error && error.message ? error.message : error))
    }
    return pending
  }

  async blockUndeliveredSteer(ticketId, executorId, trigger, attempts) {
    const pending = this.state.pendingInbox(ticketId, executorId)
    if (!pending.length) return false
    const ticket = this.service.tickets.ticket(ticketId)
    if (ticket && ticket.status === 'working' && String(ticket.executor) === executorId) {
      const moved = this.service.tickets.transitionTicket(ticketId, 'blocked', {
        actor: 'router', executor: executorId, waitingOn: 'user',
        blockedReason: '有未读指令未能送达：' + pending.map(item => this.steerSummary(item.message)).join('；'),
        attention: { kind: 'question', question: '有未读指令没送到，请处理后 resume。' },
        reason: 'pending manager inbox undelivered at ' + trigger,
      })
      if (moved.ok) {
        this.state.setTicketMeta(ticketId, { phase: 'blocked' })
        this.releaseExecutorForTicket(ticketId, 'steer.undelivered')
      }
    }
    await this.recordSteerUndelivered(ticketId, executorId, trigger, attempts)
    return false
  }

  /** @param {'immediate' | 'pre-step' | 'done-retry'} deliveryMode */
  async deliverSteerInbox(ticketId, executorId, trigger, deliveryMode = 'done-retry', options: Record<string, any> = {}) {
    if (!INBOX_DELIVERY_MODES.has(deliveryMode)) throw new TypeError('Unsupported manager inbox delivery mode: ' + deliveryMode)
    // Resume and steer share one delivery owner; a pre-step cannot
    // consume the same ids while an immediate/done prompt is being admitted.
    const previous = this.steerDeliveryLocks.get(executorId) || Promise.resolve()
    const running = previous.catch(() => {}).then(async () => {
      const ticket = this.service.tickets.ticket(ticketId)
      if (!ticket || ticket.status !== 'working' || String(ticket.executor) !== executorId) return false
      if (deliveryMode === 'immediate' && !options.dispatch) {
        const busy = await this.service.executorBusy(executorId)
        if (busy.busy || busy.unknown || this.turnStartedAt.has(executorId)) return false
      }
      // A pre-step may have consumed entries while state() awaited.
      const current = this.service.tickets.ticket(ticketId)
      if (!current || current.status !== 'working' || String(current.executor) !== executorId) return false
      const pending = this.state.pendingInbox(ticketId, executorId).filter(entry => !this.deliveringInbox.has(entry.id))
      if (!pending.length) return true
      const workOrder = this.state.workOrder(ticketId)
      const executor = this.state.executor(executorId) || {}
      const brief = options.brief ?? (workOrder ? dispatchBrief({ executor, ticket, workOrder }) : '')
      const textBody = this.managerInboxText(pending) + (brief ? '\n\n' + brief : '')
      // Reuse one request id across attempts, including a lost acceptance reply.
      const requestId = options.requestId || RIA_REQUEST_PREFIX + 'inbox-' + createHash('sha256').update(pending.map(entry => entry.id).join('|')).digest('hex').slice(0, 24)
      for (const entry of pending) this.deliveringInbox.add(entry.id)
      try {
        for (let attempt = 1; attempt <= STEER_MAX_DELIVERY_ATTEMPTS; attempt += 1) {
          const latest = this.service.tickets.ticket(ticketId)
          if (!latest || latest.status !== 'working' || String(latest.executor) !== executorId) return false
          if (pending.every(entry => entry.deliveredAt || entry.discardedAt)) return true
          try {
            await this.promptSession(executorId, textBody, 'queue', requestId)
            this.recordInboxDelivered(pending, executorId, deliveryMode, attempt, trigger)
            return true
          } catch (error) {
            this.log('warn', 'could not deliver pending manager inbox for ' + ticketId + ' attempt ' + attempt + ': ' + String(error && error.message ? error.message : error))
          }
        }
      } finally { for (const entry of pending) this.deliveringInbox.delete(entry.id) }
      return await this.blockUndeliveredSteer(ticketId, executorId, trigger, STEER_MAX_DELIVERY_ATTEMPTS)
    })
    const settled = running.catch(() => {})
    this.steerDeliveryLocks.set(executorId, settled)
    void settled.then(() => { if (this.steerDeliveryLocks.get(executorId) === settled) this.steerDeliveryLocks.delete(executorId) })
    return await running
  }

  async deliverManagerInboxIfIdle(ticketId, executorId, trigger) {
    const busy = await this.service.executorBusy(executorId)
    if (busy.busy || busy.unknown || this.turnStartedAt.has(executorId)) return { ok: true, queued: true, deliveryMode: 'pre-step' }
    const delivered = await this.deliverSteerInbox(ticketId, executorId, trigger, 'immediate')
    const current = this.service.tickets.ticket(ticketId)
    if (!delivered && current?.status === 'blocked') return { ok: false, code: 'steer_undelivered', status: 'blocked', message: 'pending manager inbox could not be delivered' }
    const queued = this.state.pendingInbox(ticketId, executorId).length > 0
    return { ok: true, queued, deliveryMode: queued ? 'pre-step' : 'immediate' }
  }

  async retryManagerInboxAtTurnEnd(ticketId, executorId) {
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket || ticket.status !== 'working' || String(ticket.executor) !== executorId) return
    if (this.state.pendingInbox(ticketId, executorId).length) await this.deliverSteerInbox(ticketId, executorId, 'turn-end', 'done-retry')
  }

  async chatSteer(args, exec) {
    const ticketId = text(args.ticketId)
    const ticket = ticketId ? this.service.tickets.ticket(ticketId) : null
    const meta = ticket ? this.state.ticketMeta(ticketId) : null
    const executorId = text(meta && meta.executorId)
      || (ticket && ticket.executor !== 'advisor' && ticket.executor !== 'self' ? text(ticket.executor) : '')
    if (!ticket || !executorId) return await this.chatSteerLocked(args, exec)
    return await this.withExecutorLock(executorId, () => this.chatSteerLocked(args, exec))
  }

  async chatSteerLocked(args, exec) {
    const ticketId = text(args.ticketId)
    const rawMessage = text(args.message)
    const kind = text(args.kind) === 'assist' ? 'assist' : 'steer'
    if (!ticketId || !rawMessage) return { ok: false, code: 'invalid_input', message: 'ticketId and message are required' }
    if (kind === 'assist') {
      const settings = this.service && this.service.store && typeof this.service.store.settings === 'function'
        ? this.service.store.settings() : {}
      if (settings.contextAssist !== true) {
        return {
          ok: false,
          code: 'context_assist_disabled',
          message: 'contextAssist is disabled in Ria settings; drop this supplement and do NOT work around it with ria_chat_forward or ria_chat_steer(kind="steer")',
        }
      }
    }
    const message = kind === 'assist'
      ? (rawMessage.startsWith('[Ria 辅助参考]') ? rawMessage : CONTEXT_ASSIST_PREFIX + rawMessage)
      : rawMessage
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId }
    const meta = this.state.ticketMeta(ticketId)
    const boundExecutor = text(meta.executorId)
      || (ticket.executor !== 'advisor' && ticket.executor !== 'self' ? text(ticket.executor) : '')
    // Ownership gate: a steer for a closed ticket is stale. Drop it, tell Chat,
    // and never reopen the old ticket or hand the text to whatever runs next.
    if (TERMINAL.has(ticket.status)) {
      return await this.dropStaleSteer(ticketId, boundExecutor, 'ticket_closed',
        'ticket is already ' + ticket.status, 'chat_steer')
    }
    if (ticket.status !== 'working') {
      // An open ticket that already has a WorkOrder is recoverable: resume now
      // re-dispatches instead of leaving steer as a dead end.
      const resumable = (ticket.status === 'open' && this.state.workOrder(ticketId)) || ticket.status === 'blocked'
      return {
        ok: false,
        code: 'ticket_not_working',
        message: 'ticket is ' + ticket.status + (resumable ? '; use ria_chat_resume to restart its Executor' : ''),
        hint: resumable ? '调用 ria_chat_resume（可带 message）可恢复/重新派发这张 ticket' : undefined,
      }
    }
    const executorId = boundExecutor
    if (!executorId) return { ok: false, code: 'executor_not_assigned', message: 'Advisor has not dispatched this ticket yet' }
    // Clear any steer that belonged to an earlier ticket before adding this one.
    await this.stripStaleSteers(executorId, ticketId, 'chat_steer')
    const by = String(exec && exec.agent ? exec.agent.id : '')
    const entry = this.addManagerInbox(ticketId, executorId, message, by, 'steer')
    if (kind === 'assist') {
      this.routerEvent({
        event: 'steer.assist_sent',
        ticketId,
        sessionId: executorId,
        actor: 'chat',
        reason: 'context assist supplement',
        payload: { ticketId, executorId, inboxId: entry.id, chars: message.length, digest: clip(rawMessage, 120), at: new Date(now()).toISOString() },
      })
    }
    const busy = await this.service.executorBusy(executorId)
    if (busy.busy || busy.unknown || this.turnStartedAt.has(executorId)) {
      // The running turn will pick this up at its next agent/pre-step boundary.
      return {
        ok: true, ticketId, executorId, inboxId: entry.id, queued: true, deliveryMode: 'pre-step',
        message: 'Executor 正在执行，会在下一步开始前读取（不打断当前工具）。',
      }
    }
    // The idle probe awaits the host. A concurrent pre-step may already have
    // consumed this entry, and a settlement/stop may have closed the ticket.
    const latest = this.service.tickets.ticket(ticketId)
    if (!latest || latest.status !== 'working' || String(latest.executor) !== executorId) {
      this.state.discardInboxForTicket(ticketId, { reason: 'steer.dropped_stale', by: 'router' })
      return await this.dropStaleSteer(ticketId, executorId, 'ticket_changed_during_steer',
        latest ? 'ticket is now ' + latest.status : 'ticket disappeared', 'chat_steer')
    }
    if (!this.state.pendingInbox(ticketId, executorId).some(item => item.id === entry.id)) {
      return {
        ok: true, ticketId, executorId, inboxId: entry.id, queued: false, deliveryMode: 'pre-step',
        message: '已在步骤边界交给 Executor。',
      }
    }
    // Idle: use DSH native steer with an attributed ria_steer_ rpcId.
    const requestId = RIA_STEER_PREFIX + randomUUID()
    try {
      await this.injectUserMessage(executorId, this.managerInboxText([entry]), 'user', requestId, {
        ticketId, form: 'steer', source: 'steer',
      })
    } catch (error) {
      await this.blockUndeliveredSteer(ticketId, executorId, 'idle-direct', 1)
      return {
        ok: false, code: 'steer_undelivered', ticketId, executorId, inboxId: entry.id,
        message: 'steer 投递失败：' + String(error && error.message ? error.message : error),
      }
    }
    this.recordInboxDelivered([entry], executorId, 'immediate')
    return {
      ok: true, ticketId, executorId, inboxId: entry.id, queued: false,
      deliveryMode: 'immediate', requestId, message: '已交给 Executor。',
    }
  }

  /**
   * Force-stop a ticket (Chat only). DSH exposes sessionController.cancel(),
   * which aborts the active turn the same way the user's own stop does. The
   * ticket is cancelled first so the cancellation watcher sees no working ticket
   * and cannot re-park it. When the abort is unavailable or the turn was not
   * running, a durable soft-stop marker makes the next pre-step end the turn.
   */
  async chatStopTicket(args, exec) {
    const ticketId = text(args.ticketId)
    if (!ticketId) return await this.stopTicketLocked(args, exec)
    return await this.withTicketLock(ticketId, () => this.stopTicketLocked(args, exec))
  }

  async stopTicketLocked(args, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may stop a ticket' }
    const ticketId = text(args.ticketId)
    const ticket = this.service.tickets.ticket(ticketId)
    const meta = this.state.ticketMeta(ticketId)
    const executorId = text(meta.executorId) || text(ticket && ticket.executor)
    const executor = this.state.executor(executorId)
    const assigned = this.executorTicketId(executor)
    const guard = ticket && !TERMINAL.has(ticket.status) && executor && (!assigned || assigned === ticketId)
      && !this.stoppingExecutors.has(executorId)
    // Lifecycle release happens before cancel()/notifications await. Prevent a
    // concurrent dispatch from starting a new ticket that this cancel would abort.
    if (guard) this.stoppingExecutors.add(executorId)
    try {
      return await this.stopTicketInternal(args, exec)
    } finally {
      if (guard) this.stoppingExecutors.delete(executorId)
    }
  }

  async stopTicketInternal(args, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may stop a ticket' }
    const ticketId = text(args.ticketId)
    const reason = text(args.reason)
    if (!ticketId) return { ok: false, code: 'invalid_input', message: 'ticketId is required' }
    if (!reason) return { ok: false, code: 'invalid_input', message: 'reason is required' }
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId }
    // A repeated stop is a successful no-op: no second transition, no second
    // ticket.cancelled event, and the pending inbox stays empty.
    if (ticket.status === 'cancelled') {
      return { ok: true, ticketId, status: 'cancelled', stopped: true, idempotent: true, message: '工单已经是 cancelled，无需重复停止。' }
    }
    if (ticket.status === 'done') {
      return { ok: false, code: 'ticket_done', message: '工单已 done，不能停止；状态保持不变。', ticketId, status: 'done' }
    }
    if (TERMINAL.has(ticket.status)) {
      return { ok: false, code: 'ticket_closed', message: '工单已 ' + ticket.status + '，不能停止。', ticketId, status: ticket.status }
    }
    const meta = this.state.ticketMeta(ticketId)
    const executorId = text(meta.executorId)
      || (ticket.executor !== 'advisor' && ticket.executor !== 'self' ? text(ticket.executor) : '')
    const previousStatus = ticket.status
    const by = String(exec && exec.agent ? exec.agent.id : '')
    let resolution: Record<string, any> = {
      kind: 'cancelled',
      reason,
      by: 'chat',
      source: 'ria_chat_stop_ticket',
      stoppedAt: now(),
    }
    const transition = () => this.service.tickets.transitionTicket(ticketId, 'cancelled', {
      actor: 'chat',
      ...(ticket.executor ? { executor: ticket.executor } : {}),
      resolution,
      reason: 'ria_chat_stop_ticket',
    })
    let moved = transition()
    if (!moved.ok && moved.code === 'checklist_pending') {
      // A forced stop must not be blocked by unfinished checklist steps; the
      // waiver is explicit and recorded in resolution.
      resolution = { ...resolution, waiver: '用户强制停止工单：未完成的 checklist 步骤不再执行' }
      moved = transition()
    }
    if (!moved.ok) {
      return { ok: false, code: moved.code, message: moved.message, ticketId, status: ticket.status, ...(moved.checklistPending ? { checklistPending: moved.checklistPending } : {}) }
    }
    // The unified terminal hook already released this ticket; keep this
    // idempotent check for legacy rows and never clear another ticket's binding.
    this.releaseExecutorForTicket(ticketId, 'ria_chat_stop_ticket')
    const inboxCleared = this.state.discardInboxForTicket(ticketId, { reason: 'ticket stopped by chat', by: 'chat' })
    this.state.setTicketMeta(ticketId, { phase: 'cancelled' })
    this.notifySageResearchResult(moved.ticket, 'cancelled', { summary: reason })
    try { await this.service.grants.onTicketChanged(moved.ticket) } catch (error) {
      this.log('warn', 'could not restore grants for stopped ticket ' + ticketId + ': ' + String(error && error.message ? error.message : error))
    }
    let hardAbort = false
    let abortAvailable = false
    let abortError = ''
    const busy = executorId ? await this.service.executorBusy(executorId) : { busy: false, running: false }
    const bound = executorId ? this.state.executor(executorId) : null
    const boundTicketId = this.executorTicketId(bound)
    const ownsAnotherTicket = boundTicketId && boundTicketId !== ticketId
    if (executorId && !ownsAnotherTicket) {
      const controller = this.ctx.sessionController
      if (controller && typeof controller.cancel === 'function') {
        abortAvailable = true
        try {
          await controller.cancel({ sessionId: executorId })
          hardAbort = busy.running === true
        } catch (error) {
          abortError = String(error && error.message ? error.message : error)
          this.log('warn', 'could not abort executor ' + executorId + ' for stopped ticket ' + ticketId + ': ' + abortError)
        }
      }
      if (hardAbort) {
        // The active turn is gone: clear its runtime marker before leaving the
        // soft-stop guard, otherwise a cancelled abort could keep the Executor
        // unselectable forever.
        this.clearExecutorRuntimeState(executorId, 'turn.aborted', { ticketId, clearTurn: true })
        // DSH keeps pending inbox work on cancel. Leave a guard marker so any
        // retained/queued turn still ends at its next pre-step instead of
        // resuming work on a cancelled ticket.
        this.state.requestExecutorStop(executorId, { ticketId, reason, at: now(), hardAbort: true })
      } else if (busy.running === true || busy.unknown || (busy.queued || 0) > 0) {
        // The executor may still be inside a tool or have a queued turn. The
        // marker makes the next pre-step end it instead of continuing.
        this.state.requestExecutorStop(executorId, { ticketId, reason, at: now(), hardAbort: false })
      } else {
        // Nothing is running and nothing is queued: there is no turn for the
        // stop to land on, and a stale marker would reject a later resume.
        this.state.clearExecutorStop(executorId)
      }
    }
    const softStop = Boolean(executorId) && !ownsAnotherTicket && !hardAbort && Boolean(this.state.executorStop(executorId))
    this.routerEvent({
      event: 'ticket.cancelled',
      ticketId,
      sessionId: executorId || null,
      actor: 'chat',
      reason: 'ria_chat_stop_ticket',
      payload: {
        reason,
        previousStatus,
        executorId: executorId || null,
        inboxCleared,
        hardAbort,
        abortAvailable,
        ...(abortError ? { abortError } : {}),
        by,
      },
    })
    // The tool result keeps its own one-line summary; the user-facing notice is
    // the structured object rendered by the delivery boundary.
    const message = hardAbort
      ? '已立即停止：ticket ' + ticketId + ' 已取消，Executor 当前回合已中断。'
      : softStop
        ? '已请求停止，当前步骤结束后生效：ticket ' + ticketId + ' 已取消，Executor 会在下一步开始前收到终止说明并结束回合。'
        : '已停止：ticket ' + ticketId + ' 已取消' + (executorId ? '（Executor 当前没有运行中的步骤）。' : '（没有绑定 Executor）。')
    await this.notifyChat(makeNotice({
      kind: 'ticket.stopped',
      ticketId: String(ticketId),
      mode: hardAbort ? 'hard' : (softStop ? 'soft' : 'plain'),
      bound: Boolean(executorId),
      reason: String(reason || ''),
    }))
    return {
      ok: true,
      ticketId,
      status: 'cancelled',
      stopped: true,
      idempotent: false,
      executorId: executorId || null,
      inboxCleared,
      hardAbort,
      softStop,
      abortAvailable,
      ...(abortError ? { abortError } : {}),
      message,
    }
  }

  chatCaller(exec) {
    return isChatRole(this.roleFor(exec && exec.agent ? exec.agent.id : ''))
  }

  /** Retry budget: attempts per ticket, configurable via options.ticketMaxAttempts. */
  maxTicketAttempts() {
    const raw = this.service && this.service.options ? this.service.options.ticketMaxAttempts : undefined
    const value = Number(raw)
    return Number.isSafeInteger(value) && value >= 1 && value <= 10 ? value : DEFAULT_TICKET_MAX_ATTEMPTS
  }

  /** Append-only failure history; the current failure is backfilled once. */
  retryFailureRecords(ticket, attempt) {
    const list = Array.isArray(ticket && ticket.failures) ? ticket.failures.slice() : []
    const current = ticket && ticket.failure && typeof ticket.failure === 'object' ? ticket.failure : null
    if (current) {
      const at = Number.isFinite(current.at) ? current.at : now()
      const code = String(current.code || '')
      const message = String(current.message || '')
      const duplicate = list.some(item => item && (
        (Number.isFinite(current.at) && Number(item.at) === at && String(item.code || '') === code)
        || (!Number.isFinite(current.at) && String(item.code || '') === code && String(item.message || '') === message)))
      if (!duplicate) {
        list.push({
          attempt: Number.isSafeInteger(attempt) ? attempt : null,
          code,
          message: String(current.message || ''),
          executorId: String(ticket.executor || ''),
          at,
        })
      }
    }
    return list
  }

  recordTicketFailure(ticketId, failure: Record<string, any> = {}) {
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket) return false
    const attempt = Number.isSafeInteger(ticket.attempt && ticket.attempt.count) ? ticket.attempt.count : null
    const at = Number.isFinite(failure.at) ? failure.at : now()
    const code = String(failure.code || '')
    const list = Array.isArray(ticket.failures) ? ticket.failures.slice() : []
    if (list.some(item => item && Number(item.at) === at && String(item.code || '') === code)) return false
    list.push({ attempt, code, message: String(failure.message || ''), executorId: String(failure.executorId || ticket.executor || ''), at })
    try {
      this.service.tickets.updateTicket(ticketId, { failures: list })
      return true
    } catch (error) {
      this.log('warn', 'could not record failure history for ' + ticketId + ': ' + String(error && error.message ? error.message : error))
      return false
    }
  }

  /** Progress the Executor must skip on a retry. */
  progressSkipNote(ticket) {
    const progress = ticket && ticket.progress && typeof ticket.progress === 'object' ? ticket.progress : {}
    const steps = Array.isArray(progress.completedSteps) ? progress.completedSteps : []
    const files = Array.isArray(progress.files) ? progress.files : []
    const commits = Array.isArray(progress.commits) ? progress.commits : []
    if (!steps.length && !files.length && !commits.length) return ''
    const lines = ['这张工单是重试：下面列出的工作已经完成，直接跳过，不要重复执行、重复写文件或重复提交。']
    if (steps.length) lines.push('已完成 step：' + steps.slice(0, PROGRESS_NOTE_LIMIT).join('；'))
    if (files.length) lines.push('已写文件：' + files.slice(0, PROGRESS_NOTE_LIMIT).join('；'))
    if (commits.length) lines.push('已提交 commit：' + commits.slice(0, PROGRESS_NOTE_LIMIT).join('；'))
    return lines.join('\n')
  }

  /**
   * Retry must never stall in an intermediate state: a failed ticket is moved
   * to open first (legal edge), then parked as blocked with the real reason.
   */
  async blockRetry(ticketId, { code, message, attempt = null, executorId = '', waitingOn = 'executor' }: Record<string, any> = {}) {
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId, ticketId }
    if (ticket.status === 'failed') {
      const opened = this.service.tickets.transitionTicket(ticketId, 'open', {
        actor: 'router', executor: 'advisor', waitingOn: 'ria', failure: null, reason: 'retry attempt blocked',
      })
      if (!opened.ok) return { ok: false, code: opened.code, message: opened.message, ticketId }
    }
    const current = this.service.tickets.ticket(ticketId)
    const moved = current && current.status === 'open'
      ? this.service.tickets.transitionTicket(ticketId, 'blocked', {
        actor: 'router', executor: text(executorId) || current.executor || 'advisor', waitingOn,
        blockedReason: text(message) || '重试失败', failure: { code, message: text(message) || code, at: now() },
        reason: 'retry blocked: ' + code,
      })
      : { ok: false, code: 'ticket_not_open', message: 'ticket is ' + (current ? current.status : 'missing') }
    if (!moved.ok) {
      return { ok: false, code, message: text(message), ticketId, attempt, status: current ? current.status : undefined }
    }
    this.state.setTicketMeta(ticketId, { phase: 'blocked' })
    this.routerEvent({
      event: 'dispatch.blocked', ticketId, sessionId: text(executorId) || '', actor: 'router', reason: 'retry blocked',
      payload: { code, message: text(message), attempt, waitingOn },
    })
    await this.notifyTicketStatus(ticketId, 'blocked', '重试失败', { waitingOn, reason: text(message) })
    return { ok: false, code, message: text(message), ticketId, attempt, status: 'blocked', waitingOn }
  }

  async retryFailedTicket(ticketId, { message = '', by = '' }: Record<string, any> = {}) {
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket || ticket.status !== 'failed') {
      return { ok: false, code: 'ticket_not_failed', message: 'ticket is ' + (ticket ? ticket.status : 'missing'), ticketId }
    }
    // Retry must reuse the stored WorkOrder: re-planning would burn Advisor
    // tokens for a plan that already exists.
    const workOrder = this.state.workOrder(ticketId)
    if (!workOrder) {
      return { ok: false, code: 'work_order_missing', ticketId, status: 'failed', message: 'failed 工单没有可复用的 WorkOrder，需要重新规划' }
    }
    const maxAttempts = this.maxTicketAttempts()
    const attempt = Number.isSafeInteger(ticket.attempt && ticket.attempt.count) ? ticket.attempt.count : 1
    const nextAttempt = attempt + 1
    if (nextAttempt > maxAttempts) {
      return await this.blockRetry(ticketId, {
        code: 'retry_limit',
        message: '重试次数已达上限（' + maxAttempts + ' 次），需要人工介入排查后决定重建或取消',
        attempt,
      })
    }
    // Append this round's failure before incrementing attempt, so older records
    // survive every retry.
    const failures = this.retryFailureRecords(ticket, attempt)
    const opened = this.service.tickets.transitionTicket(ticketId, 'open', {
      actor: 'router',
      executor: 'advisor',
      waitingOn: 'ria',
      failure: null,
      failures,
      reason: 'retry failed ticket',
    })
    if (!opened.ok) return { ok: false, code: opened.code, message: opened.message, ticketId }
    this.state.setTicketMeta(ticketId, { phase: 'planned' })
    const progressNote = this.progressSkipNote(opened.ticket)
    const result = await this.redispatch(ticketId, {
      message, by, progressNote, ignoreBinding: true, retryWaitingOn: 'executor',
    })
    const latest = this.service.tickets.ticket(ticketId)
    const attemptNow = latest && latest.attempt && Number.isSafeInteger(latest.attempt.count) ? latest.attempt.count : nextAttempt
    return {
      ...result,
      ticketId,
      attempt: attemptNow,
      retried: true,
      failures: Array.isArray(latest && latest.failures) ? latest.failures.length : failures.length,
      progressSkipped: Boolean(progressNote),
      advisorReinvoked: false,
    }
  }

  /**
   * Board entry point for the ticket-detail dialog. It owns no state-machine
   * rules of its own: every action delegates to the Chat tool path
   * (chatResume / chatSteer / chatStopTicket / chatRequest), so migration
   * constraints and audit events stay single-sourced.
   */
  async boardTicketAction({ ticketId, action, message = '', target = '', reopen = false }: Record<string, any> = {}) {
    const id = text(ticketId)
    const act = text(action) || 'say'
    if (!id) return { ok: false, action: act, code: 'invalid_input', message: 'ticketId is required' }
    const body = text(message)
    // The board acts for the same principal as the Chat: Ria's session. The
    // HTTP layer already gated the request with the same origin/token check as
    // every other board endpoint, so the Chat-level caller check still applies.
    const exec = { agent: { id: String(this.state.chatSessionId || '') }, source: 'board' }
    let ticket = this.service.tickets.ticket(id)
    if (!ticket) {
      // A just-archived done ticket is no longer an active row. For the board's
      // say action, follow it instead of failing: create a NEW ticket that
      // follows the archived one; never reopen or mutate the original.
      if (act === 'say') {
        const known = this.service.tickets.knownTicket(id)
        if (known && known.status === 'done') {
          if (!body) return { ok: false, action: act, ticketId: id, from: known.status, code: 'message_required', message: '请输入要下达的指示' }
          const result = await this.chatRequest({ goal: body, follows: [id], source: 'board' }, exec)
          return { ...result, action: act, ticketId: result && result.ticketId ? result.ticketId : null, from: known.status, followedTicketId: id, archived: true }
        }
        if (known && known.status === 'cancelled') {
          return {
            ok: false, action: act, ticketId: id, from: known.status, code: 'cancelled_requires_reopen',
            message: 'cancelled 是终态：请先显式 reopen，再对重开的工单下达指示',
          }
        }
      }
      return { ok: false, action: act, ticketId: id, code: 'ticket_missing', message: 'ticket not found: ' + id }
    }
    const from = ticket.status
    const waitingOn = ticket.waitingOn || null
    let result
    if (act === 'say') {
      if (!body) return { ok: false, action: act, ticketId: id, from, code: 'message_required', message: '请输入要下达的指示' }
      if (from === 'working') {
        result = await this.chatSteer({ ticketId: id, message: body }, exec)
      } else if (from === 'blocked' || from === 'failed') {
        result = await this.chatResume({ ticketId: id, message: body }, exec)
      } else if (from === 'done') {
        result = await this.chatRequest({ goal: body, follows: [id], source: 'board' }, exec)
      } else if (from === 'cancelled') {
        result = {
          ok: false, code: 'cancelled_requires_reopen',
          message: 'cancelled 是终态：请先显式 reopen，再对重开的工单下达指示',
        }
      } else {
        result = { ok: false, code: 'invalid_state', message: '当前状态不支持「说」：' + from }
      }
    } else if (act === 'transition') {
      const to = text(target)
      if (!to) return { ok: false, action: act, ticketId: id, from, code: 'target_required', message: 'target is required' }
      if (to === 'working') {
        if (from === 'done') {
          result = {
            ok: false, code: 'done_requires_followup',
            message: 'done 不能直接改回 working；请在「说」里让 Ria 基于这张工单新建后续工单',
          }
        } else if (from === 'cancelled' && reopen !== true) {
          result = { ok: false, code: 'cancelled_requires_reopen', message: 'cancelled 需要显式 reopen 才能恢复' }
        } else if (from === 'working') {
          result = { ok: true, ticketId: id, status: 'working', unchanged: true }
        } else if (from === 'blocked' || from === 'failed' || from === 'cancelled') {
          result = await this.chatResume({ ticketId: id, message: body, ...(reopen === true ? { reopen: true } : {}) }, exec)
        } else {
          result = { ok: false, code: 'invalid_transition', message: '不支持从 ' + from + ' 迁移到 working' }
        }
      } else if (to === 'cancelled') {
        result = await this.chatStopTicket({ ticketId: id, reason: body || '用户在看板上取消' }, exec)
      } else {
        result = { ok: false, code: 'invalid_transition', message: '看板只支持迁移到 working 或 cancelled，收到 ' + to }
      }
    } else {
      result = { ok: false, code: 'invalid_action', message: 'action 必须是 say 或 transition' }
    }
    const after = this.service.tickets.ticket(id)
    const output = {
      action: act,
      ticketId: id,
      from,
      ...(waitingOn ? { fromWaitingOn: waitingOn } : {}),
      to: after ? after.status : null,
      ...(result && typeof result === 'object' ? result : {}),
    }
    try {
      this.routerEvent({
        event: 'ticket.board_action',
        ticketId: id,
        sessionId: exec.agent.id,
        actor: 'user',
        reason: 'board.' + act,
        payload: {
          ticketId: id,
          action: act,
          ...(target ? { target: text(target) } : {}),
          from,
          ...(waitingOn ? { fromWaitingOn: waitingOn } : {}),
          to: output.to,
          ok: Boolean(result && result.ok),
          code: result && result.code ? String(result.code) : null,
          chars: body ? body.length : 0,
          at: new Date(now()).toISOString(),
        },
      })
    } catch { /* audit must never change the action result */ }
    return output
  }

  async chatResume(args, exec) {
    const ticketId = text(args.ticketId)
    if (!ticketId) return await this.resumeTicketLocked(args, exec)
    return await this.withTicketLock(ticketId, () => this.resumeTicketLocked(args, exec))
  }

  async resumeTicketLocked(args, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may resume a ticket' }
    const ticketId = text(args.ticketId)
    const message = text(args.message)
    if (!ticketId) return { ok: false, code: 'invalid_input', message: 'ticketId is required' }
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId }
    const workOrder = this.state.workOrder(ticketId)
    const by = String(exec && exec.agent ? exec.agent.id : '')
    // failed: retry is a re-dispatch, never a status flip. It reuses the stored
    // WorkOrder (no Advisor planning call) and walks failed -> open -> working.
    if (ticket.status === 'failed') {
      return await this.retryFailedTicket(ticketId, { message, by })
    }
    // cancelled: terminal by default. Only an explicit reopen:true reopens it.
    if (ticket.status === 'cancelled') {
      if (args.reopen !== true) {
        return {
          ok: false,
          code: 'cancelled_requires_reopen',
          ticketId,
          status: 'cancelled',
          message: 'cancelled 是终态，默认不恢复；确实要重开请显式传 reopen:true',
        }
      }
      if (!workOrder) {
        return { ok: false, code: 'work_order_missing', ticketId, status: 'cancelled', message: 'cancelled 工单没有可复用的 WorkOrder，需要重新规划' }
      }
      const reopened = this.service.tickets.transitionTicket(ticketId, 'open', {
        actor: 'user',
        executor: 'advisor',
        waitingOn: 'ria',
        failure: null,
        reopenedBy: 'user',
        reason: 'user reopened the cancelled ticket',
      })
      if (!reopened.ok) return { ok: false, code: reopened.code, message: reopened.message, ticketId }
      this.state.setTicketMeta(ticketId, { phase: 'planned' })
      const result = await this.redispatch(ticketId, { message, by, ignoreBinding: true, retryWaitingOn: 'executor' })
      return { ...result, ticketId, reopenedBy: 'user', reopened: true }
    }
    // Idempotent recovery: a blocked ticket is the normal case, but an already
    // reopened ticket with a WorkOrder is a stuck ticket whose dispatch was
    // lost (today's bug). Only refuse when there is nothing to recover.
    // waitingOn=ria means the planned ticket is waiting for Ria to dispatch it;
    // a dependency-waiting ticket must not be force-dispatched.
    const stuckOpen = ticket.status === 'open' && Boolean(workOrder) && ticket.waitingOn === 'ria'
    if (ticket.status !== 'blocked' && !stuckOpen) {
      return { ok: false, code: 'ticket_not_blocked', message: 'ticket is ' + ticket.status + (workOrder ? '' : ' and has no WorkOrder') }
    }
    if (ticket.status === 'blocked' && !['user', 'environment', 'approval'].includes(ticket.waitingOn)) {
      return { ok: false, code: 'not_resumable', message: 'ticket is waiting on ' + ticket.waitingOn }
    }
    const meta = this.state.ticketMeta(ticketId)
    const executor = text(ticket.executor)
    const executorId = executor && executor !== 'advisor' && (!this.roleFor(executor) || this.roleFor(executor) === 'executor')
      ? executor : text(meta.executorId)
    let resumed = ticket
    if (ticket.status === 'blocked') {
      const reopened = this.service.tickets.transitionTicket(ticketId, 'open', {
        actor: 'router',
        executor: 'advisor',
        waitingOn: 'ria',
        // Resuming clears the reason the ticket was parked, including a
        // recorded approval denial.
        failure: null,
        reason: 'user resumed the ticket',
      })
      if (!reopened.ok) return { ok: false, code: reopened.code, message: reopened.message, ticketId }
      // A manual resume overrides the pending approval: a late decision must not
      // flip the ticket again.
      this.clearApprovalsForTicket(ticketId)
      resumed = reopened.ticket
    }
    this.state.setTicketMeta(ticketId, { phase: workOrder ? 'planned' : 'advisor' })
    if (workOrder) {
      // One recovery path for blocked resumes, stuck open/planned tickets and
      // (optionally) startup recovery. It never returns while the ticket is
      // still open/planned: every failure ends blocked with a readable reason.
      return await this.redispatch(ticketId, { executorId, message, by })
    }
    try {
      const request = meta.requestId ? this.state.request(meta.requestId) : null
      const advisorResult = await this.createAdvisorForTicket(resumed, meta, request, message ? '用户回复: ' + message : '')
      const current = this.service.tickets.ticket(ticketId)
      const currentMeta = this.state.ticketMeta(ticketId)
      return { ok: true, ticketId, status: current ? current.status : 'open', phase: currentMeta.phase, ...(advisorResult && advisorResult.stateless ? { stateless: true } : {}), advisorResult }
    } catch (error) {
      const failure = String(error && error.message ? error.message : error)
      const blocked = this.service.tickets.transitionTicket(ticketId, 'blocked', {
        actor: 'router',
        executor: 'advisor',
        waitingOn: 'environment',
        blockedReason: 'Advisor 不可用：' + failure,
        reason: 'could not resume the Advisor',
      })
      if (blocked.ok) this.state.setTicketMeta(ticketId, { phase: 'blocked' })
      return { ok: false, code: 'advisor_unavailable', message: failure, ticketId }
    }
  }

  /**
   * Re-dispatch an open ticket that already has a WorkOrder. This is the only
   * recovery path for resume, and it is exhaustive: a successful dispatch ends
   * working, a Executor still busy on the same ticket is re-armed to working, and
   * every other failure ends blocked with a durable failure record instead of
   * leaving the ticket silently open/planned.
   */
  async redispatch(ticketId, options: Record<string, any> = {}) {
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId, ticketId }
    if (ticket.status !== 'open') return { ok: false, code: 'ticket_not_open', message: 'ticket is ' + ticket.status, ticketId }
    const workOrder = this.state.workOrder(ticketId)
    if (!workOrder) return { ok: false, code: 'work_order_missing', message: 'call ria_ticket_plan first', ticketId }
    const selected = this.dispatchExecutorSelection(ticketId, options.executorId, { ignoreBinding: options.ignoreBinding === true })
    const executorId = selected.executorId || ''
    if (selected.error) return await this.blockResumeExecutor(ticketId, executorId, selected.error, { executorSeq: selected.executorSeq })
    const message = text(options.message)
    const by = text(options.by)
    let dispatched = await this.tryDispatch(ticketId, executorId, message, by, options)
    // The same Executor can still be running a turn for this very ticket (it was
    // parked by the 60s confirmation sweep, not by the Executor). Do not create a
    // replacement Executor: re-arm the ticket and queue the user's reply.
    if (!dispatched.ok && dispatched.code === 'executor_busy' && executorId) {
      const executor = this.state.executor(executorId)
      const owner = this.executorTicketId(executor)
      if (executor && (!owner || owner === ticketId) && !this.archivedSessionIds().has(executorId)
        && !this.stoppingExecutors.has(executorId)
        && (String(executor.currentTicketId || '') === ticketId || this.turnStartedAt.has(executorId))) {
        return await this.rearmWorkingTicket(ticketId, executorId, message, by)
      }
    }
    // Shared inbox exhaustion already parked/notified this ticket; preserve
    // its delivery failure instead of rewriting it as executor selection failure.
    if (!dispatched.ok && dispatched.code === 'steer_undelivered') return dispatched
    // Dependency gate is not a dispatch failure: keep the ticket open/dependency
    // so redispatch never parks it as blocked(environment/user).
    if (!dispatched.ok && dispatched.code === 'dependency_pending') return dispatched
    // A bound executor is a hard affinity, not a preference. Only the user may
    // choose another executor when that session cannot resume.
    if (!dispatched.ok && executorId) return await this.blockResumeExecutor(ticketId, executorId, dispatched)
    if (dispatched.ok) {
      return { ok: true, ticketId, status: 'working', executorSessionId: dispatched.executorSessionId, redispatch: true, deliveryMode: message ? 'immediate' : undefined }
    }
    // dispatchTicket's prompt failure already parks the ticket as blocked.
    if (dispatched.code === 'dispatch_failed') return dispatched
    return await this.blockRedispatch(ticketId, dispatched, { executorId, by, waitingOn: options.retryWaitingOn || '' })
  }

  async blockResumeExecutor(ticketId, executorId, failure, {
    code = 'resume_executor_unavailable', event = 'resume.executor_unavailable', executorSeq,
  }: Record<string, any> = {}) {
    let ticket = this.service.tickets.ticket(ticketId)
    if (!ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId, ticketId }
    // A stop/report can win while host resolution was in flight. Preserve it.
    if (!['open', 'blocked'].includes(ticket.status)) {
      return { ...failure, ok: false, ticketId, status: ticket.status, waitingOn: ticket.waitingOn }
    }
    const executorRecord = executorId ? this.state.executor(executorId) : null
    const selector = executorId || 'seq=' + String(executorSeq)
    const label = executorRecord && executorRecord.title ? executorRecord.title + '/' + selector : selector
    const reason = '指定 executor ' + label + ' 不可用（' + (text(failure && failure.message) || text(failure && failure.code) || '未知原因') + '），需要你决定：换 executor / 重建 executor / 取消'
    const executor = executorId || ticket.executor || 'advisor'
    // updateTicket deliberately does not change waitingOn. A failed prompt
    // already parked on environment must take legal edges to wait on the user.
    if (ticket.status === 'blocked' && ticket.waitingOn !== 'user') {
      const reopened = this.service.tickets.transitionTicket(ticketId, 'open', { actor: 'router', executor,
        waitingOn: 'ria', failure: null, reason: 'specified executor requires a user decision' })
      if (!reopened.ok) return { ok: false, code: reopened.code, message: reopened.message, ticketId }
      // SQLite returns snapshots rather than mutating the previous read.
      ticket = reopened.ticket
    }
    if (ticket.status === 'blocked') {
      this.service.tickets.updateTicket(ticketId, { executor, blockedReason: reason,
        attention: { kind: 'decision', question: reason }, failure: { code, message: reason, at: now() } })
    } else {
      const moved = this.service.tickets.transitionTicket(ticketId, 'blocked', { actor: 'router', executor,
        waitingOn: 'user', blockedReason: reason, attention: { kind: 'decision', question: reason },
        failure: { code, message: reason, at: now() }, reason: 'specified executor unavailable' })
      if (!moved.ok) return { ok: false, code: moved.code, message: moved.message, ticketId }
    }
    this.state.setTicketMeta(ticketId, { phase: 'blocked', ...(executorId ? { executorId } : {}) })
    this.routerEvent({ event, ticketId, sessionId: executorId || null, actor: 'router',
      reason: 'specified executor unavailable', payload: { executorId: executorId || null,
        ...(executorSeq !== undefined ? { executorSeq } : {}), cause: failure && failure.code, message: reason } })
    await this.notifyTicketStatus(ticketId, 'blocked', 'executor 不可用', { waitingOn: 'user', reason })
    return { ok: false, code, cause: failure && failure.code, ticketId, executorSessionId: executorId || null,
      status: 'blocked', waitingOn: 'user', message: reason }
  }

  async tryDispatch(ticketId, executorId, message, by, options: Record<string, any> = {}) {
    try {
      // Resume has its own same-ticket re-arm path before it blocks on failure.
      return await this.dispatchTicket(ticketId, executorId, message, {
        blockSpecifiedFailure: false,
        inboxSource: 'resume',
        by,
        progressNote: text(options.progressNote),
        ignoreBinding: options.ignoreBinding === true,
        retryWaitingOn: options.retryWaitingOn || '',
      })
    } catch (error) {
      return { ok: false, code: 'dispatch_failed', message: String(error && error.message ? error.message : error), ticketId }
    }
  }

  addManagerInbox(ticketId, executorId, message, by, source = 'steer') {
    const entry = this.state.addInbox({
      id: newId('inbox_'), ticketId, executorId, message, from: 'chat', by, source, at: now(),
    })
    this.routerEvent({
      event: 'steer.queued', ticketId, sessionId: executorId, actor: 'chat',
      reason: source === 'resume' ? 'ria_chat_resume' : 'ria_chat_steer',
      payload: { inboxId: entry.id, source, executorId, ticketId,
        summary: this.steerSummary(message), at: new Date(entry.at).toISOString() },
    })
    return entry
  }

  async rearmWorkingTicket(ticketId, executorId, message, by) {
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId, ticketId }
    const moved = this.service.tickets.transitionTicket(ticketId, 'working', {
      actor: 'router',
      executor: executorId,
      waitingOn: 'executor',
      // The Executor is demonstrably executing this ticket, so the attempt is
      // confirmed even though no new prompt is sent.
      attempt: { confirmedAt: now(), rearmedAt: now() },
      reason: 'executor is still running this ticket; resumed without a new dispatch',
    })
    if (!moved.ok) {
      return await this.blockRedispatch(ticketId, { code: moved.code || 'dispatch_failed', message: moved.message }, { executorId, by })
    }
    this.state.setTicketMeta(ticketId, { phase: 'working', executorId })
    this.state.addExecutor(executorId, { status: 'working', currentTicketId: ticketId }, { trigger: 'ticket.rearmed' })
    if (message) this.addManagerInbox(ticketId, executorId, message, by, 'resume')
    const delivery: Record<string, any> = message
      ? await this.deliverManagerInboxIfIdle(ticketId, executorId, 'resume-rearm')
      : { ok: true, queued: false }
    if (!delivery.ok) return { ...delivery, ticketId, executorSessionId: executorId, rearmed: true }
    return {
      ok: true,
      ticketId,
      status: 'working',
      waitingOn: 'executor',
      executorSessionId: executorId,
      rearmed: true,
      queued: delivery.queued,
      deliveryMode: delivery.deliveryMode,
      message: delivery.queued
        ? 'Executor 仍在执行这张 ticket；已恢复为 working，回复将在下一 step 边界消费。'
        : '已恢复为 working 并投递回复。',
    }
  }

  async blockRedispatch(ticketId, failure, options: Record<string, any> = {}) {
    const waitingOn = options.waitingOn === 'executor' ? 'executor' : 'environment'
    const message = text(failure && failure.message) || '重新派发失败'
    const reason = '重新派发失败：' + message
    const ticket = this.service.tickets.ticket(ticketId)
    if (ticket && ticket.status === 'open') {
      const moved = this.service.tickets.transitionTicket(ticketId, 'blocked', {
        actor: 'router',
        executor: text(options.executorId) || ticket.executor || 'advisor',
        waitingOn,
        blockedReason: reason,
        failure: { code: 'dispatch_failed', message, at: now() },
        reason: 'redispatch failed',
      })
      if (moved.ok) {
        this.state.setTicketMeta(ticketId, { phase: 'blocked' })
        this.routerEvent({
          event: 'dispatch.blocked',
          ticketId,
          sessionId: text(options.executorId) || ticket.executor || 'advisor',
          actor: 'router',
          reason: 'redispatch failed',
          payload: { message, cause: text(failure && failure.code) || 'dispatch_failed' },
        })
        await this.notifyTicketStatus(ticketId, 'blocked', '重新派发失败', { waitingOn: 'environment', reason: message })
      } else {
        this.log('warn', 'could not block ticket ' + ticketId + ' after failed redispatch: ' + moved.code + ' ' + moved.message)
      }
    }
    const current = this.service.tickets.ticket(ticketId)
    return {
      ok: false,
      code: 'dispatch_failed',
      cause: text(failure && failure.code) || 'dispatch_failed',
      message,
      ticketId,
      status: current ? current.status : undefined,
      waitingOn,
    }
  }

  advisorCaller(exec) {
    return this.roleFor(exec && exec.agent ? exec.agent.id : '') === 'advisor'
  }

  /** Only a managed Executor of type reflection may use the retrospective tools. */
  reflectionCaller(exec) {
    const sessionId = String(exec && exec.agent && exec.agent.id !== undefined ? exec.agent.id : '')
    if (!sessionId || this.roleFor(sessionId) !== 'executor') return false
    const executor = this.state.executor(sessionId)
    return Boolean(executor && executor.executorType === 'reflection')
  }

  executorCaller(exec) {
    return this.roleFor(exec && exec.agent ? exec.agent.id : '') === 'executor'
  }

  async ticketRead(args, exec) {
    if (!this.advisorCaller(exec)) return { ok: false, code: 'forbidden', message: 'only an Advisor may read tickets' }
    const ticketId = text(args.ticketId)
    const ticket = this.service.tickets.knownTicket(ticketId)
    if (!ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId }
    return { ok: true, ...this.ticketBundle(ticket) }
  }

}

export function installTicketControl(targetClass) {
  for (const name of Object.getOwnPropertyNames(Mixin.prototype)) {
    if (name === 'constructor') continue
    Object.defineProperty(targetClass.prototype, name, Object.getOwnPropertyDescriptor(Mixin.prototype, name))
  }
}
