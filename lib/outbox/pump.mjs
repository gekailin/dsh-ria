// Outbox delivery pump, timer lifecycle, and backlog monitoring for RiaService.
import { randomUUID } from 'node:crypto'
import { OUTBOX_TICK_MS, WECHAT_ASSISTANT_NOTE_KIND } from '../outbox.mjs'
import { RIA_REQUEST_PREFIX } from '../channels/request-ids.mjs'
import { channelPauseNoticeText } from '../core/notice.mjs'

const now = () => Date.now()
const asString = value => typeof value === 'string' ? value.trim() : ''
const newId = prefix => prefix + Date.now().toString(36) + '_' + randomUUID().replace(/-/g, '').slice(0, 10)

export const OUTBOX_STALL_TICKS = 3
export const OUTBOX_BACKLOG_COUNT = 10
export const OUTBOX_BACKLOG_AGE_MS = 2 * 60 * 1000
export const OUTBOX_DEFERRED_ALERT_COUNT = 5
export const OUTBOX_DEFERRED_ALERT_AGE_MS = 2 * 60 * 1000

const NEVER_ABORTED = new AbortController().signal
const WECHAT_AUTO_PAUSE_NOTICE = channelPauseNoticeText('wechat', '非微信通道消息')

export const outboxPumpMethods = {
  /**
   * Serialize pumps so two triggers cannot deliver the same entry twice. A
   * trigger that arrives during a pump (for example turn/start while the
   * startup pump is waiting on WeChat) makes the current pump run one more
   * pass, so a newly opened turn gets its queued card immediately.
   */
  pumpOutbox(reason) {
    if (this.pumping) {
      this.pumpAgain = true
      return this.pumping
    }
    const run = (async () => {
      try {
        do {
          this.pumpAgain = false
          await this.doPumpOutbox(reason)
        } while (this.pumpAgain)
      } catch (error) {
        this.log('warn', 'outbox pump failed: ' + String(error && error.message ? error.message : error))
      }
    })()
    this.pumping = run.finally(() => {
      this.pumping = undefined
      if (this.pumpAgain) {
        this.pumpAgain = false
        void this.pumpOutbox('follow-up')
      }
    })
    return this.pumping
  },

  async doPumpOutbox(reason) {
    try {
      this.reconcileDispatchConfirmations(reason)
    } catch (error) {
      this.log('warn', 'dispatch confirmation scan failed: ' + String(error && error.message ? error.message : error))
    }
    try {
      // Derived on the existing tick: no polling timer is added.
      this.reconcileBackgroundWaits(reason)
    } catch (error) {
      this.log('warn', 'background wait scan failed: ' + String(error && error.message ? error.message : error))
    }
    const at = now()
    const due = this.outbox.due(at)
    if (!due.length) {
      this.outbox.prune(at)
      return
    }
    const handled = new Set()
    for (const entry of due) {
      if (handled.has(entry.id)) continue
      if ((entry.kind === 'dispatch_note' || entry.kind === 'approval_note' || entry.kind === 'dispatch_unconfirmed') && !Number.isSafeInteger(this.currentRiaTurn)) continue
      if ((entry.kind === 'queue_wake' || entry.kind === 'queue_blocked') && Number.isSafeInteger(this.currentRiaTurn)) {
        if (entry.kind === 'queue_wake' && entry.payload) this.scheduleReadyCheck(entry.payload.ticketId, entry.payload.readyAt)
        continue
      }
      if (entry.kind === 'queue_wake' || entry.kind === 'queue_blocked') {
        const batch = due.filter(item => item.kind === entry.kind && !handled.has(item.id))
        for (const item of batch) handled.add(item.id)
        const live = batch.filter(item => this.queueEntryIsCurrent(item))
        for (const stale of batch) {
          if (!live.includes(stale)) this.outbox.markDelivered(stale.id, now())
        }
        if (!live.length) continue
        try {
          await this.deliverQueueEntries(entry.kind, live)
          for (const item of live) {
            this.outbox.markDelivered(item.id, now())
            if (item.kind === 'queue_wake') this.tickets.markReadyNotified(item.payload.ticketId, item.payload.readyAt)
          }
        } catch (error) {
          const message = String(error && error.message ? error.message : error)
          for (const item of live) {
            this.outbox.markFailed(item.id, error, now())
            if (item.kind === 'queue_wake' && item.payload) this.scheduleReadyCheck(item.payload.ticketId, item.payload.readyAt)
          }
          this.log('warn', 'outbox ' + entry.kind + ' batch failed (' + reason + '): ' + message)
        }
        continue
      }
      try {
        const outcome = await this.deliverOutboxEntry(entry)
        if (outcome && outcome.deferred) {
          try {
            this.routerEvent({
              event: 'outbox.send.deferred', ticketId: null, sessionId: '', actor: 'router', reason: 'no_channel_target',
              payload: { entryId: entry.id, kind: entry.kind, attempts: entry.attempts || 0, at: now() },
            })
          } catch { /* observability must not block the pump */ }
          continue
        }
        this.outbox.markDelivered(entry.id, now())
      } catch (error) {
        const message = String(error && error.message ? error.message : error)
        this.outbox.markFailed(entry.id, error, now())
        try {
          this.routerEvent({
            event: 'outbox.send.failed', ticketId: null, sessionId: '', actor: 'router', reason: entry.kind,
            payload: { entryId: entry.id, kind: entry.kind, error: message, code: error && error.code ? error.code : null, attempts: entry.attempts || 0, at: now() },
          })
        } catch { /* observability must not block the pump */ }
        this.log('warn', 'outbox ' + entry.kind + ' ' + entry.id + ' failed (' + reason + '): ' + message)
      }
    }
    this.outbox.prune(now())
  },

  queueEntryIsCurrent(entry) {
    const payload = entry.payload || {}
    const ticket = this.tickets.ticket(asString(payload.ticketId))
    if (!ticket || ticket.status !== 'open') return false
    if (entry.kind === 'queue_wake') {
      return ticket.waitingOn === 'ria' && Number.isFinite(ticket.readyAt) && ticket.readyAt === payload.readyAt
    }
    if (entry.kind === 'queue_blocked') {
      return ticket.waitingOn === 'dependency' && Array.isArray(ticket.dependencyAlerts) && ticket.dependencyAlerts.length > 0
    }
    return false
  },

  async deliverQueueEntries(kind, entries, signal = NEVER_ABORTED) {
    const items = []
    for (const entry of entries) {
      const ticket = this.tickets.ticket(asString(entry.payload && entry.payload.ticketId))
      if (!ticket) continue
      items.push({ ticket, info: this.tickets.queueInfo(ticket) })
    }
    if (!items.length) return
    let sessionId = this.store.riaSessionId
    if (!sessionId) {
      const info = await this.ensure()
      sessionId = info.sessionId
    }
    if (!sessionId) throw new Error('Ria is not registered yet')
    const lines = []
    if (kind === 'queue_wake') {
      lines.push('[Queue ready] 以下工单的依赖都已完成，可以派发：')
      for (const item of items) {
        lines.push('- ticketId=' + item.ticket.ticketId +
          ' | goal=' + item.ticket.goal +
          ' | executor=' + (item.ticket.executor || 'self') +
          ' | queueToken=' + item.info.queueToken)
      }
      lines.push('')
      lines.push('用 ria_chat_request 派发并带上 queueToken。若目标 executor 正在跑 turn，不要用 queue 模式排队：改用 dependsOn 表达先后，或只用 steer 同步信息。')
    } else {
      lines.push('[Queue blocked] 以下工单的上游失败或取消了，先向用户报告并询问怎么处理：')
      for (const item of items) {
        const parts = item.info.dependencyAlerts.map(alert => alert.ticketId + '（' + alert.status + '）')
        lines.push('- ticketId=' + item.ticket.ticketId +
          ' | goal=' + item.ticket.goal +
          ' | blockedBy=' + (parts.join('、') || '上游'))
      }
      lines.push('')
      lines.push('不要自行跳过或改写需求；向用户说明上游状态，让用户决定重试、跳过、取消还是改需求。')
    }
    const content = [{ type: 'text', text: lines.join('\n') }]
    await this.ctx.sessionController.prompt({ requestId: newId(RIA_REQUEST_PREFIX), sessionId, mode: 'queue', content }, signal)
  },

  async deliverOutboxEntry(entry) {
    const payload = entry.payload || {}
    if (entry.kind === 'dispatch_note' || entry.kind === 'approval_note' || entry.kind === 'dispatch_unconfirmed') {
      const approval = entry.kind === 'approval_note'
      const riaId = this.store.riaSessionId
      if (!riaId) throw new Error('Ria is not registered yet')
      const record = this.store.recordDispatchNote({
        noteId: payload.noteId || entry.id,
        sessionId: riaId,
        turn: this.currentRiaTurn,
        note: payload.note,
        kind: approval ? 'approval' : 'dispatch',
        isTicket: approval ? false : payload.isTicket !== false,
        ticketId: payload.ticketId,
      })
      if (!record) throw new Error('dispatch note was rejected by the store')
      return
    }
    if (entry.kind === 'wechat_dispatch_note') {
      return this.deliverWechatNote('dispatch', payload)
    }
    if (entry.kind === 'wechat_approval_note') {
      return this.deliverWechatNote('approval', payload)
    }
    if (entry.kind === 'channel_pause_notice') {
      return this.deliverChannelPauseNotice(payload)
    }
    if (entry.kind === 'channel_file_send') {
      return this.deliverChannelFile(payload, entry)
    }
    if (entry.kind === 'wechat_pause_notice') {
      const text = typeof payload.text === 'string' && payload.text.trim() ? payload.text : WECHAT_AUTO_PAUSE_NOTICE
      return this.deliverWechatNote('pause', { text })
    }
    if (entry.kind === 'wechat_fold_notice') {
      const count = Number.isSafeInteger(payload.count) && payload.count > 0 ? payload.count : 0
      const text = typeof payload.text === 'string' && payload.text.trim()
        ? payload.text
        : '恢复推送：刚才 ' + count + ' 条任务通知已折叠'
      return this.deliverWechatNote('fold', { text, count })
    }
    if (entry.kind === WECHAT_ASSISTANT_NOTE_KIND) {
      const text = typeof payload.text === 'string' ? payload.text : ''
      if (!text.trim()) return
      if (!this.wechatClaw) throw new Error('WeChat Claw is not available')
      const sent = await this.wechatClaw.sendAssistantNote(text, { durable: true })
      if (sent && sent.deferred) return { deferred: true }
      if (sent !== true) throw new Error('WeChat Claw did not accept the assistant fallback')
      return
    }
    throw new Error('unknown outbox entry kind: ' + String(entry.kind))
  },

  startOutbox() {
    if (this.outboxTimer) return
    this.outboxTimer = setInterval(() => { void this.tickOutbox() }, OUTBOX_TICK_MS)
    if (this.outboxTimer.unref) this.outboxTimer.unref()
    this.log('info', 'outbox.pump.started interval=' + Math.round(OUTBOX_TICK_MS / 1000) + 's')
  },

  tickOutbox() {
    if (this.outboxTickRunning) return this.outboxTickRunning
    this.outboxTickRunning = this.pumpOutbox('tick').finally(() => {
      this.outboxTickRunning = undefined
      try { this.afterOutboxTick() } catch (error) {
        this.log('warn', 'outbox tick inspection failed: ' + String(error && error.message ? error.message : error))
      }
    })
    return this.outboxTickRunning
  },

  restartOutboxTimer(reason, pending) {
    if (this.outboxTimer) {
      clearInterval(this.outboxTimer)
      this.outboxTimer = undefined
    }
    this.outboxNoProgressTicks = 0
    this.outboxProgressKey = ''
    this.startOutbox()
    this.log('warn', 'outbox pump rebuilt after no progress (' + reason + ', pending=' + pending + ')')
    try {
      this.routerEvent({
        event: 'outbox.pump.recovered',
        ticketId: null,
        sessionId: '',
        actor: 'router',
        reason: String(reason || 'stalled'),
        payload: { reason: String(reason || 'stalled'), pending, at: Date.now() },
      })
    } catch (error) {
      this.log('warn', 'could not record outbox recovery event: ' + String(error && error.message ? error.message : error))
    }
  },

  afterOutboxTick() {
    let pending
    try {
      pending = this.outbox.all().filter(entry => entry && entry.status === 'pending')
    } catch (error) {
      this.log('warn', 'could not inspect outbox progress: ' + String(error && error.message ? error.message : error))
      return
    }
    if (pending.length === 0) {
      this.outboxNoProgressTicks = 0
      this.outboxProgressKey = ''
      this.outboxBacklogKey = ''
      this.outboxDeferredAlertKey = ''
      return
    }
    const key = pending.map(entry => String(entry.id || '')).sort().join('|')
    if (key === this.outboxProgressKey) this.outboxNoProgressTicks += 1
    else {
      this.outboxProgressKey = key
      this.outboxNoProgressTicks = 0
    }
    if (this.outboxNoProgressTicks >= OUTBOX_STALL_TICKS) {
      this.restartOutboxTimer('stalled', pending.length)
      this.outboxProgressKey = key
      this.outboxNoProgressTicks = 0
    }
    this.checkOutboxBacklog(pending)
    this.checkOutboxDeferredBacklog(pending)
  },

  checkOutboxDeferredBacklog(pending) {
    const deferred = (pending || []).filter(entry => entry && entry.kind === WECHAT_ASSISTANT_NOTE_KIND)
    if (!deferred.length) {
      this.outboxDeferredAlertKey = ''
      return 0
    }
    const events = deferred.map(entry => Number.isFinite(entry.eventAt) ? entry.eventAt : entry.createdAt).filter(Number.isFinite)
    const oldest = events.length ? Math.min(...events) : Date.now()
    const ageMs = Math.max(0, Date.now() - oldest)
    if (deferred.length < OUTBOX_DEFERRED_ALERT_COUNT && ageMs < OUTBOX_DEFERRED_ALERT_AGE_MS) return 0
    const key = deferred.length + ':' + String(deferred[0].id || oldest)
    if (key === this.outboxDeferredAlertKey) return 0
    this.outboxDeferredAlertKey = key
    try {
      this.routerEvent({
        event: 'outbox.deferred.backlog', ticketId: null, sessionId: '', actor: 'router', reason: 'deferred backlog',
        payload: { pending: deferred.length, oldestAgeMs: ageMs, thresholdCount: OUTBOX_DEFERRED_ALERT_COUNT, thresholdAgeMs: OUTBOX_DEFERRED_ALERT_AGE_MS, at: Date.now() },
      })
    } catch (error) {
      this.log('warn', 'could not record deferred backlog event: ' + String(error && error.message ? error.message : error))
    }
    return 1
  },

  checkOutboxBacklog(pendingInput) {
    let pending = pendingInput
    if (!Array.isArray(pending)) {
      try { pending = this.outbox.all().filter(entry => entry && entry.status !== 'delivered') } catch { return }
    }
    if (!pending.length) {
      this.outboxBacklogKey = ''
      return
    }
    const nowMs = Date.now()
    let oldest = nowMs
    for (const entry of pending) {
      const at = Number.isFinite(Number(entry.eventAt)) ? Number(entry.eventAt) : Number(entry.createdAt)
      if (Number.isFinite(at) && at < oldest) oldest = at
    }
    const ageMs = Math.max(0, nowMs - oldest)
    const tooMany = pending.length > OUTBOX_BACKLOG_COUNT
    const tooOld = ageMs > OUTBOX_BACKLOG_AGE_MS
    const key = tooMany || tooOld ? pending.length + ':' + Math.floor(ageMs / 1000) : ''
    if (!key || key === this.outboxBacklogKey) return
    this.outboxBacklogKey = key
    this.log('warn', 'outbox backlog: pending=' + pending.length + ', oldestAgeMs=' + ageMs)
    try {
      this.routerEvent({
        event: 'outbox.backlog',
        ticketId: null,
        sessionId: '',
        actor: 'router',
        reason: 'pending backlog',
        payload: { pending: pending.length, oldestAgeMs: ageMs, thresholdCount: OUTBOX_BACKLOG_COUNT, thresholdAgeMs: OUTBOX_BACKLOG_AGE_MS, at: nowMs },
      })
    } catch (error) {
      this.log('warn', 'could not record outbox backlog event: ' + String(error && error.message ? error.message : error))
    }
  },

  shutdownOutbox() {
    if (this.outboxTimer) {
      clearInterval(this.outboxTimer)
      this.outboxTimer = undefined
    }
    this.outboxTickRunning = undefined
    this.outboxNoProgressTicks = 0
    this.outboxProgressKey = ''
    this.outboxBacklogKey = ''
    for (const [ticketId, record] of this.readyChecks) this.clearReadyCheck(ticketId, record.readyAt)
    this.readyChecks.clear()
  },
}

export function installOutboxPump(ServiceClass) {
  Object.assign(ServiceClass.prototype, outboxPumpMethods)
}
