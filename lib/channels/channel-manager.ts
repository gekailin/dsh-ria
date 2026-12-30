import type { RiaSettings } from '../storage/types.ts'
import type {
  ChannelInboundAttachment,
  ChannelLoginView,
  ChannelSendRequest,
  ChannelSendResult,
  ChannelSlotChange,
  ChannelStatusSnapshot,
  ExternalChannelAdapter,
  ExternalChannelId,
  InboundChannelMessage,
  OutboundChannelNotice,
} from './types.ts'
import { ChannelOutboundQueue } from './outbound-queue.ts'
import { validateOutboundPath } from './path-guard.ts'
import { WechatClawAdapter } from './wechat-claw/adapter.ts'
import { QqBotAdapter } from './qq-bot/adapter.ts'
import type { QqBotLike } from './qq-bot/adapter.ts'

export interface ChannelInboundSubmission {
  channel: 'wechat' | 'qq'
  text: string
  attachments?: ChannelInboundAttachment[]
  messageId?: string
}

export interface ChannelManagerOptions {
  riaRoot: string
  getSettings: () => RiaSettings
  submitHumanMessage(input: ChannelInboundSubmission): Promise<unknown>
  now?: () => number
  fetchImpl?: typeof fetch
  adapters?: Partial<Record<ExternalChannelId, ExternalChannelAdapter>>
  createQqBot?: (creds: { appId: string; appSecret: string }) => QqBotLike | Promise<QqBotLike>
  autoPollLogin?: boolean
  autoMonitor?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assistantText(event: { type: string; data?: unknown }): string {
  if (event.type !== 'assistant/message') return ''
  const data = isRecord(event.data) ? event.data : {}
  const message = isRecord(data.message) ? data.message : data
  const content = message.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

function renderCard(card: Extract<ChannelSlotChange, { kind: 'opened' }>['card']): string {
  const lines = [
    '[RIA_INTERACTION_CARD]',
    `requestId: ${card.requestId}`,
    `kind: ${card.kind}`,
    `executor: ${card.executorTitle} (${card.executorId})`,
    ...(card.ticketId === null ? [] : [`ticketId: ${card.ticketId}`]),
    ...(card.toolName === undefined ? [] : [`toolName: ${card.toolName}`]),
  ]
  if (card.detail !== undefined) {
    let detail: string
    try {
      detail = typeof card.detail === 'string' ? card.detail : JSON.stringify(card.detail, null, 2) ?? String(card.detail)
    } catch {
      detail = String(card.detail)
    }
    lines.push('detail:', detail.length > 4000 ? `${detail.slice(0, 4000)}...` : detail)
  }
  if (card.questions !== undefined && card.questions.length > 0) {
    lines.push('questions:')
    for (const question of card.questions) {
      lines.push(`- ${question.question}`)
    }
  }
  if (card.timeoutMode !== undefined) lines.push(`timeoutMode: ${card.timeoutMode}`)
  if (card.remainingMs !== undefined) lines.push(`remainingMs: ${card.remainingMs}`)
  if (card.hint !== undefined) lines.push(`hint: ${card.hint}`)
  lines.push('请直接回复你的决定或答案；阿汐会通过 ria_chat_respond 提交。')
  return lines.join('\n')
}

/**
 * Owns both external channel adapters, serializes outbound notices, mirrors
 * live interaction cards, and forwards inbound human messages into Chat.
 */
export class ChannelManager {
  private readonly options: ChannelManagerOptions
  private readonly adapters = new Map<ExternalChannelId, ExternalChannelAdapter>()
  private readonly queues = new Map<ExternalChannelId, ChannelOutboundQueue>()
  private readonly manualPaused = new Map<ExternalChannelId, boolean>()

  constructor(options: ChannelManagerOptions) {
    this.options = options
    const onInbound = async (message: InboundChannelMessage): Promise<void> => {
      await this.ingestInbound(message)
    }
    const wechat = options.adapters?.['wechat-claw'] ?? new WechatClawAdapter({
      riaRoot: options.riaRoot,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      onInbound,
      ...(options.autoPollLogin === undefined ? {} : { autoPollLogin: options.autoPollLogin }),
      ...(options.autoMonitor === undefined ? {} : { autoMonitor: options.autoMonitor }),
    })
    const qq = options.adapters?.['qq-bot'] ?? new QqBotAdapter({
      riaRoot: options.riaRoot,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      onInbound,
      ...(options.createQqBot === undefined ? {} : { createBot: options.createQqBot }),
      ...(options.autoMonitor === undefined ? {} : { autoStartGateway: options.autoMonitor }),
    })
    this.adapters.set('wechat-claw', wechat)
    this.adapters.set('qq-bot', qq)
    const maxChars = options.getSettings().channels.maxChars
    for (const [channelId, adapter] of this.adapters) {
      const queue = new ChannelOutboundQueue({
        maxChars,
        send: async text => {
          const result = await adapter.sendNotice({ channelId, kind: 'text', text })
          if (!result.ok) throw new Error(result.error ?? '通道发送失败')
        },
        onError: (error, text) => {
          try {
            options.getSettings()
          } catch { /* ignore */ }
          void text
          void error
        },
      })
      this.queues.set(channelId, queue)
    }
  }

  /** Entry point used by adapters and tests; routes an inbound message into Chat. */
  ingestInbound(message: InboundChannelMessage): Promise<unknown> {
    if (message.channelId === 'wechat-claw') {
      return this.options.submitHumanMessage({
        channel: 'wechat',
        text: message.text,
        ...(message.attachments === undefined ? {} : { attachments: message.attachments }),
        ...(message.messageId === undefined ? {} : { messageId: message.messageId }),
      })
    }
    return this.options.submitHumanMessage({
      channel: 'qq',
      text: message.text,
      ...(message.attachments === undefined ? {} : { attachments: message.attachments }),
      ...(message.messageId === undefined ? {} : { messageId: message.messageId }),
    })
  }

  private globalPaused(): boolean {
    return this.options.getSettings().channels.paused === true
  }

  private channelPaused(channelId: ExternalChannelId): boolean {
    return this.globalPaused() || this.manualPaused.get(channelId) === true
  }

  /** Reconcile global settings with per-channel pause state. */
  syncFromSettings(): boolean {
    const paused = this.globalPaused()
    const maxChars = this.options.getSettings().channels.maxChars
    for (const queue of this.queues.values()) queue.setMaxChars(maxChars)
    for (const [channelId, adapter] of this.adapters) {
      adapter.setPaused?.(paused || this.manualPaused.get(channelId) === true)
    }
    return paused
  }

  async startFromSavedCredentials(): Promise<void> {
    this.syncFromSettings()
    for (const adapter of this.adapters.values()) {
      try {
        await adapter.startFromSavedCredentials?.()
      } catch { /* a missing credential must not block the other channel */ }
    }
  }

  statusSnapshots(): ChannelStatusSnapshot[] {
    const snapshots: ChannelStatusSnapshot[] = []
    for (const [channelId, adapter] of this.adapters) {
      snapshots.push({ ...adapter.status(), paused: this.channelPaused(channelId) })
    }
    return snapshots
  }

  statusOf(channelId: ExternalChannelId): ChannelStatusSnapshot {
    const adapter = this.adapters.get(channelId)
    if (adapter === undefined) throw new Error('未知通道：' + channelId)
    return { ...adapter.status(), paused: this.channelPaused(channelId) }
  }

  async startLogin(channelId: ExternalChannelId): Promise<ChannelLoginView> {
    const adapter = this.adapters.get(channelId)
    if (adapter === undefined) throw new Error('未知通道：' + channelId)
    return await adapter.startLogin?.() ?? { channelId, phase: 'error', error: '通道不支持扫码登录' }
  }

  async pollLogin(channelId: ExternalChannelId): Promise<ChannelLoginView> {
    const adapter = this.adapters.get(channelId)
    if (adapter === undefined) throw new Error('未知通道：' + channelId)
    return await adapter.pollLogin?.() ?? { channelId, phase: 'error', error: '通道不支持扫码登录' }
  }

  async logout(channelId: ExternalChannelId): Promise<void> {
    const adapter = this.adapters.get(channelId)
    if (adapter === undefined) throw new Error('未知通道：' + channelId)
    await adapter.logout?.()
  }

  async reconnect(channelId: ExternalChannelId): Promise<void> {
    const adapter = this.adapters.get(channelId)
    if (adapter === undefined) throw new Error('未知通道：' + channelId)
    await adapter.reconnect?.()
  }

  setChannelPaused(channelId: ExternalChannelId, paused: boolean): ChannelStatusSnapshot {
    const adapter = this.adapters.get(channelId)
    if (adapter === undefined) throw new Error('未知通道：' + channelId)
    this.manualPaused.set(channelId, paused)
    adapter.setPaused?.(paused || this.globalPaused())
    return { ...adapter.status(), paused: this.channelPaused(channelId) }
  }

  private enqueueText(text: string, priority: 'normal' | 'high' = 'normal'): void {
    if (text.length === 0) return
    for (const [channelId, queue] of this.queues) {
      if (this.channelPaused(channelId)) continue
      queue.enqueue({ text, priority, coalescable: priority !== 'high' })
    }
  }

  /** Mirror a Chat assistant message to every unpaused channel. */
  handleChatEvent(event: { type: string; data?: unknown }): void {
    const text = assistantText(event)
    if (text.length > 0) this.enqueueText(text)
  }

  /** Mirror a live interaction card; settlement only retires the actionable state. */
  handleSlotChanged(event: ChannelSlotChange): void {
    if (event.kind === 'opened') {
      this.enqueueText(renderCard(event.card), 'high')
      return
    }
    for (const [channelId, adapter] of this.adapters) {
      if (this.channelPaused(channelId)) continue
      const withdraw = adapter.withdrawCard
      if (withdraw === undefined) continue
      void withdraw.call(adapter, event.requestId).catch(() => undefined)
    }
  }

  async sendMedia(request: ChannelSendRequest): Promise<ChannelSendResult> {
    if (this.globalPaused()) return { ok: false, error: '外部通道全局暂停' }
    const explicitChannel = request.channel === undefined || request.channel === 'auto' ? undefined : request.channel
    const retentionDays = this.options.getSettings().logRetentionDays
    const guarded = validateOutboundPath(request.filePath, {
      riaRoot: this.options.riaRoot,
      ...(explicitChannel === undefined ? {} : { channelId: explicitChannel }),
      ...(typeof retentionDays === 'number' ? { retentionDays } : {}),
    })
    if (!guarded.ok) return { ok: false, error: guarded.reason }
    const filePath = guarded.realPath
    const targets: ExternalChannelId[] = request.channel === undefined || request.channel === 'auto'
      ? ['wechat-claw', 'qq-bot']
      : [request.channel]
    let last: ChannelSendResult = { ok: false, error: '没有可用的外部通道' }
    for (const channelId of targets) {
      const adapter = this.adapters.get(channelId)
      if (adapter === undefined) continue
      if (this.channelPaused(channelId)) {
        last = { ok: false, error: '通道已暂停' }
        continue
      }
      const notice: OutboundChannelNotice = {
        channelId,
        kind: 'file',
        filePath,
        ...(request.caption === undefined ? {} : { caption: request.caption }),
      }
      const result = await adapter.sendNotice(notice)
      if (result.ok) return result
      last = result
    }
    return last
  }

  async drain(): Promise<void> {
    await Promise.all([...this.queues.values()].map(queue => queue.drain()))
  }

  dispose(): void {
    for (const queue of this.queues.values()) queue.dispose()
    this.queues.clear()
    for (const adapter of this.adapters.values()) {
      try { adapter.dispose() } catch { /* ignore */ }
    }
    this.adapters.clear()
    this.manualPaused.clear()
  }
}
