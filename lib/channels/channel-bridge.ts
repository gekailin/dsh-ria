// Channel bridge methods for RiaService: WeChat / WeChat Claw / QQ Bot resume,
// note routing, file sending, auto-pause notices, and assistant fallback folding.
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { errorText } from './common.ts'
import { formatFileSize, normalizeWechatClawFileOptions, safeClawFileName } from './wechat-claw-file.ts'
import { WECHAT_ASSISTANT_NOTE_KIND } from '../outbox.ts'
import { channelPauseNoticeText, makeNotice, renderNotice } from '../core/notice.ts'

const now = () => Date.now()
const asString = value => typeof value === 'string' ? value.trim() : ''
const newId = prefix => prefix + Date.now().toString(36) + '_' + randomUUID().replace(/-/g, '').slice(0, 10)

function isPausedError(error) {
  return Boolean(error && error.code === 'WECHAT_PAUSED')
}

function sideEffectKey(ticketId, note, turn) {
  return {
    ticketId: ticketId ? String(ticketId) : '',
    note: typeof note === 'string' ? note : String(note == null ? '' : note),
    turn: Number.isSafeInteger(turn) ? turn : null,
  }
}

export const channelBridgeMethods = {
  /**
   * Reconcile queued WeChat notifications when the user comes back to WeChat.
   * Anything created before the user's latest message is suppressed because
   * the user has already read it. No fold summary is generated.
   */
  handleWechatResume(status, info: Record<string, any> = {}) {
    const at = now()
    const anchor = this.store.lastHumanMessageAt
    this.collapseAssistantBacklog(5)
    let result
    try {
      result = this.outbox.resumeChannelBacklog(anchor, at)
    } catch (error) {
      this.log('warn', 'could not reconcile queued WeChat notifications: ' + String(error && error.message ? error.message : error))
      return { suppressed: 0, replay: 0 }
    }
    this.log('info', 'WeChat resumed via ' + String((status && status.id) || 'wechat')
      + '; anchor=' + (anchor || 0) + ' suppressed=' + result.suppressed + ' replay=' + result.replay)
    if (result.replay > 0) void this.pumpOutbox('wechat-resume')
    return result
  },

  /**
   * WeChat-side destinations for dispatch/approval notes: the legacy
   * "file transfer helper" connection and the WeChat Claw bot. QQ is not a
   * WeChat target. The most recently active channel goes first; equal times
   * keep the legacy channel ahead (stable sort).
   */
  wechatNoteChannels() {
    const channels = []
    if (this.wechat) channels.push({ name: 'wechat', service: this.wechat })
    if (this.wechatClaw) channels.push({ name: 'wechat-claw', service: this.wechatClaw })
    channels.sort((a, b) => (Number(b.service.lastInboundAt) || 0) - (Number(a.service.lastInboundAt) || 0))
    return channels
  },

  /**
   * Deliver one WeChat note to the first channel that can send it. A paused,
   * disconnected or targetless channel returns {deferred:true}, which keeps the
   * outbox entry pending without spending an attempt. A real send error is
   * remembered and thrown only if no channel accepted the note.
   */
  async deliverWechatNote(kind, payload) {
    let failure
    for (const channel of this.wechatNoteChannels()) {
      let sent
      try {
        if (kind === 'dispatch') {
          sent = await channel.service.sendDispatchNote(payload.note, { isTask: payload.isTicket !== false, durable: true })
        } else if (kind === 'approval') {
          sent = await channel.service.sendApprovalNote(payload.note, { durable: true })
        } else if (kind === 'pause') {
          sent = await channel.service.sendPauseNotice(payload.text, { durable: true })
        } else if (kind === 'fold') {
          sent = await channel.service.sendRecoveryNotice(payload.text, { durable: true })
        } else {
          throw new Error('unknown WeChat note kind: ' + String(kind))
        }
      } catch (error) {
        this.log('warn', 'WeChat ' + kind + ' note failed on ' + channel.name + ': ' + String(error && error.message ? error.message : error))
        if (!failure) failure = error
        continue
      }
      if (sent && sent.deferred) continue
      if (sent === true) {
        this.log('info', 'WeChat ' + kind + ' note sent via ' + channel.name)
        return true
      }
      if (!failure) failure = new Error('WeChat ' + channel.name + ' did not accept the ' + kind + ' note')
    }
    if (failure) throw failure
    return { deferred: true }
  },

  /**
   * Queue the WeChat mirror. A failure is retried by the outbox instead of being
   * dropped; the dispatch itself never depends on WeChat being connected.
   */
  notifyDispatchNote(note, isTicket, ticketId, noteId) {
    const id = noteId || newId('note_')
    const linked = this.outbox.all().find(entry => entry.kind === 'dispatch_note' && entry.payload && entry.payload.noteId === id)
    const turn = linked && Number.isSafeInteger(linked.payload.turn) ? linked.payload.turn : undefined
    const payload: any = { note, isTicket: Boolean(isTicket), noteId: id }
    if (ticketId) payload.ticketId = String(ticketId)
    try {
      this.outbox.enqueue({ kind: 'wechat_dispatch_note', dedupeKey: sideEffectKey(ticketId, note, turn), payload })
    } catch (error) {
      this.log('warn', 'could not queue WeChat dispatch note: ' + String(error && error.message ? error.message : error))
    }
  },

  /** Effective file-transfer options for one channel. */
  channelFileOptions(channel) {
    const channels = this.options && this.options.channels && typeof this.options.channels === 'object' ? this.options.channels : {}
    const config = channels[channel]
    return normalizeWechatClawFileOptions(config && config.files)
  },

  /** A connected service that can send a file, or undefined. */
  channelFileService(channel) {
    if (channel === 'wechat') return this.wechat && this.wechat.outbound ? this.wechat : undefined
    if (channel === 'wechat-claw') return this.wechatClaw && this.wechatClaw.session ? this.wechatClaw : undefined
    if (channel === 'qq-bot') return this.qqBot && this.qqBot.session ? this.qqBot : undefined
    return undefined
  },

  /** Whether the channel has a reply target right now. */
  channelFileHasTarget(channel) {
    if (channel === 'wechat') return Boolean(this.wechat && this.wechat.outbound)
    if (channel === 'wechat-claw') return Boolean(this.wechatClaw && this.wechatClaw.noteTarget())
    if (channel === 'qq-bot') return Boolean(this.qqBot && this.qqBot.noteTarget())
    return false
  },

  channelFileIsPaused(channel) {
    return Boolean(this.channelPauseState(channel).paused)
  },

  async deliverChannelFile(payload, entry) {
    const channel = asString(payload.channel)
    const service = this.channelFileService(channel)
    if (!service) {
      if (entry && Number.isFinite(entry.createdAt) && now() - entry.createdAt > 24 * 60 * 60 * 1000) {
        throw new Error(channel + ' 超过 24 小时未连接，文件不再重试')
      }
      return { deferred: true }
    }
    if (!this.channelFileHasTarget(channel)) return { deferred: true }
    if (this.channelFileIsPaused(channel)) return { deferred: true }
    const options = this.channelFileOptions(channel)
    if (!options.enabled) throw new Error('当前通道的文件发送已关闭')
    const path = asString(payload.path)
    const name = safeClawFileName(asString(payload.name) || basename(path))
    let stats
    try {
      stats = statSync(path)
    } catch {
      throw new Error('文件已不存在：' + path)
    }
    if (!stats.isFile() || !stats.size) throw new Error('文件不可用：' + path)
    if (stats.size > options.maxBytes) throw new Error('文件超过 ' + formatFileSize(options.maxBytes) + ' 上限')
    const buffer = readFileSync(path)
    try {
      await service.sendFile(name, buffer)
    } catch (error) {
      if (isPausedError(error)) return { deferred: true }
      service.recordFileSend({
        delivered: false,
        name,
        bytes: stats.size,
        path,
        code: (error && error.code) || 'file_send_failed',
        error: errorText(error),
        ret: error && error.ret,
        errmsg: error && error.errmsg,
      })
      throw error
    }
    service.recordFileSend({ delivered: true, name, bytes: stats.size, path })
    const note = asString(payload.note)
    if (note) {
      try {
        await service.sendNote('📎 ' + note, { kind: 'raw' })
      } catch (error) {
        this.log('warn', 'file note failed after delivering ' + name + ': ' + errorText(error))
      }
    }
    return true
  },

  channelPauseService(channel) {
    if (channel === 'wechat') return this.wechat && this.wechat.outbound ? this.wechat : undefined
    if (channel === 'wechat-claw') return this.wechatClaw && this.wechatClaw.noteTarget() ? this.wechatClaw : undefined
    if (channel === 'qq-bot') return this.qqBot && this.qqBot.noteTarget() ? this.qqBot : undefined
    return undefined
  },

  channelPauseState(channel) {
    if (channel === 'wechat') {
      const state = this.wechat ? this.wechat.state : undefined
      return {
        paused: Boolean(state && state.paused),
        pausedAt: state && state.data && typeof state.data.pausedAt === 'string' ? state.data.pausedAt : '',
      }
    }
    const service = channel === 'wechat-claw' ? this.wechatClaw : (channel === 'qq-bot' ? this.qqBot : undefined)
    return {
      paused: Boolean(service && service.paused),
      pausedAt: service && typeof service.pausedAt === 'string' ? service.pausedAt : '',
    }
  },

  recordAutoPauseEvent(channel, info) {
    const value = info && typeof info === 'object' ? info : {}
    const payload = {
      ...value,
      channel: value.channel || channel,
      wechatAutoPause: value.wechatAutoPause === true,
      suppressed: value.suppressed === true,
      autoPauseDisabled: value.wechatAutoPause !== true,
      at: Date.now(),
    }
    this.routerEvent({
      event: payload.suppressed ? 'channel.auto_pause.suppressed' : 'channel.auto_pause',
      ticketId: null,
      sessionId: '',
      actor: 'router',
      reason: String(payload.reason || 'auto-pause'),
      payload,
    })
  },

  reconcileAutoPauseSettings() {
    for (const channel of [this.wechat, this.wechatClaw, this.qqBot]) {
      try { channel?.reconcileAutoPauseSetting?.() } catch (error) { this.log('warn', 'auto-pause reconcile failed: ' + String(error && error.message ? error.message : error)) }
    }
  },

  notifyChannelAutoPause(channel, status) {
    if (!status || status.paused !== true || status.pausedBy !== 'channel') return false
    if (!this.channelPauseService(channel)) {
      this.log('info', 'no connected target for the ' + channel + ' auto-pause notice; skipped')
      return false
    }
    const pausedAt = typeof status.pausedAt === 'string' ? status.pausedAt : ''
    if (!pausedAt) {
      this.log('warn', 'could not queue ' + channel + ' auto-pause notice: pausedAt is missing')
      return false
    }
    const pausedMs = Date.parse(pausedAt)
    const notice = makeNotice({ kind: 'channel.pause', channel, reason: status.pauseReason == null ? '' : String(status.pauseReason) })
    try {
      this.outbox.enqueue({
        kind: 'channel_pause_notice',
        dedupeKey: channel + ':' + pausedAt,
        ...(Number.isFinite(pausedMs) ? { eventAt: pausedMs } : {}),
        payload: {
          channel,
          notice,
          text: renderNotice(notice),
          pausedAt,
          pauseReason: status.pauseReason || '',
        },
      })
    } catch (error) {
      this.log('warn', 'could not queue ' + channel + ' auto-pause notice: ' + String(error && error.message ? error.message : error))
      return false
    }
    void this.pumpOutbox('auto-pause')
    return true
  },

  notifyWechatAutoPause(status) {
    return this.notifyChannelAutoPause('wechat', status)
  },

  async deliverChannelPauseNotice(payload) {
    const channel = asString(payload.channel)
    const service = this.channelPauseService(channel)
    if (!service) {
      this.log('info', 'dropped ' + channel + ' auto-pause notice: channel is not connected')
      return true
    }
    const pausedAt = asString(payload.pausedAt)
    const current = this.channelPauseState(channel)
    if (!current.paused || current.pausedAt !== pausedAt) {
      this.log('info', 'dropped stale ' + channel + ' auto-pause notice')
      return true
    }
    const text = asString(payload.text) || channelPauseNoticeText(channel, payload.pauseReason)
    const sent = await service.sendPauseNotice(text, { durable: true })
    if (sent && sent.deferred) {
      this.log('info', 'dropped ' + channel + ' auto-pause notice: no reply target')
      return true
    }
    if (sent !== true) throw new Error(channel + ' did not accept the auto-pause notice')
    this.log('info', channel + ' auto-pause notice sent')
    return true
  },

  notifyClawDegraded(status) {
    const degraded = status && status.degraded ? status.degraded : null
    try {
      this.routerEvent({
        event: 'channel.degraded',
        ticketId: null,
        sessionId: '',
        actor: 'router',
        reason: 'wechat-claw-peer-rejected',
        payload: {
          channel: 'wechat-claw',
          code: degraded && degraded.code ? degraded.code : 'WECHAT_CLAW_DEGRADED',
          ret: degraded && Number.isFinite(degraded.ret) ? degraded.ret : null,
          at: degraded && degraded.at ? degraded.at : new Date().toISOString(),
        },
      })
    } catch (error) {
      this.log('warn', 'could not record Claw degraded event: ' + String(error && error.message ? error.message : error))
    }
    return true
  },

  notifyWechatAssistantFallback(info) {
    const claw = this.wechatClaw
    const text = info && typeof info.text === 'string' ? info.text : ''
    if (!claw || !text.trim()) return false
    if (!claw.lastInboundAt && !claw.pausedAt && !claw.peer) {
      this.log('info', 'WeChat Claw has never received a message; skipped assistant fallback')
      return false
    }
    const chars = [...text]
    const clipped = chars.length > 24000
      ? chars.slice(0, 24000).join('') + '\n…（补发内容已截断，完整内容见 Ria 会话）'
      : text
    const sourceSession = asString(info.sessionId)
    const sessionId = sourceSession || this.store.riaSessionId || 'ria'
    const fallbackAt = asString(info.at)
    const parsedAt = fallbackAt ? Date.parse(fallbackAt) : NaN
    const eventAt = Number.isFinite(info.eventAt) && info.eventAt > 0
      ? info.eventAt
      : (Number.isFinite(parsedAt) ? parsedAt : now())
    const key = Number.isFinite(info.eventSeq)
      ? sessionId + ':' + info.eventSeq
      : sessionId + ':' + eventAt + ':' + chars.length
    const payload: any = {
      text: clipped,
      reason: asString(info.reason),
      chars: chars.length,
      at: fallbackAt || new Date(eventAt).toISOString(),
      eventAt,
      truncated: clipped !== text,
      ...(sourceSession ? { sourceSessionId: sourceSession } : {}),
      ...(Number.isSafeInteger(info.turn) ? { turn: info.turn } : {}),
    }
    if (Number.isFinite(info.eventSeq)) payload.eventSeq = info.eventSeq
    try {
      const queued = this.outbox.enqueue({
        kind: WECHAT_ASSISTANT_NOTE_KIND,
        dedupeKey: 'assistant:' + key,
        payload,
        eventAt,
      })
      this.log('info', 'queued WeChat Claw assistant fallback (' + payload.reason + ', ' + chars.length + ' chars)')
      void this.pumpOutbox('wechat-assistant-fallback')
      return Boolean(queued.entry)
    } catch (error) {
      this.log('warn', 'could not queue WeChat Claw assistant fallback: ' + String(error && error.message ? error.message : error))
      return false
    }
  },

  collapseAssistantBacklog(max = 5) {
    let pending
    try {
      // Fold every not-yet-delivered assistant note, not just pending: after a
      // credential outage several entries exhaust their retry budget and become
      // failed. retryWhere() re-arms them all on the next inbound, so excluding
      // failed here made recovery replay the whole backlog at once.
      pending = this.outbox.all().filter(entry => entry.kind === WECHAT_ASSISTANT_NOTE_KIND && entry.status !== 'delivered')
    } catch (error) {
      this.log('warn', 'could not inspect assistant fallback backlog: ' + String(error && error.message ? error.message : error))
      return 0
    }
    if (pending.length <= max) return 0
    const sorted = pending.slice().sort((left, right) =>
      (Number(left.eventAt) || 0) - (Number(right.eventAt) || 0) || (left.createdAt || 0) - (right.createdAt || 0))
    const drop = sorted.slice(0, sorted.length - max)
    const ids = new Set(drop.map(item => item.id))
    let removed = 0
    try {
      removed = this.outbox.removeWhere(entry => ids.has(entry.id))
    } catch (error) {
      this.log('warn', 'could not fold assistant fallback backlog: ' + String(error && error.message ? error.message : error))
      return 0
    }
    if (!removed) return 0
    const summary = '另有 ' + removed + ' 条较早的补发消息未送达，完整内容见 Ria 会话。'
    try {
      this.outbox.enqueue({
        kind: WECHAT_ASSISTANT_NOTE_KIND,
        dedupeKey: 'assistant-backlog-summary:' + now(),
        payload: { text: summary, reason: 'summary', chars: [...summary].length, at: new Date().toISOString(), truncated: false },
        eventAt: now(),
      })
    } catch (error) {
      this.log('warn', 'could not enqueue the assistant backlog summary: ' + String(error && error.message ? error.message : error))
    }
    this.log('info', 'folded ' + removed + ' older assistant fallback(s) into one summary')
    return removed
  },

  async handleWechatClawInbound() {
    this.collapseAssistantBacklog(5)
    let changed = 0
    try {
      changed = this.outbox.retryWhere(entry => entry.kind === WECHAT_ASSISTANT_NOTE_KIND)
    } catch (error) {
      this.log('warn', 'could not re-arm WeChat Claw assistant fallbacks: ' + String(error && error.message ? error.message : error))
      return 0
    }
    if (!changed) return 0
    this.log('info', 're-armed ' + changed + ' WeChat Claw assistant fallback(s) after inbound; next outbox tick delivers')
    return changed
  },
}

export function installChannelBridge(ServiceClass) {
  Object.assign(ServiceClass.prototype, channelBridgeMethods)
}
