import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import QRCode from 'qrcode'
import { writeAtomic } from '../../storage/state-config.ts'
import type {
  ChannelLoginView,
  ChannelSendResult,
  ChannelStatusSnapshot,
  ExternalChannelAdapter,
  InboundChannelMessage,
  OutboundChannelNotice,
} from '../types.ts'
import {
  DEFAULT_CLAW_CDN_BASE,
  aesKeyOf,
  detectImageMediaType,
  downloadClawMedia,
  imageExtension,
  resolveDownloadUrl,
  safeSegment,
  saveInboundMedia,
  uploadClawMedia,
} from './crypto.ts'

const DEFAULT_BASE = 'https://ilinkai.weixin.qq.com'
const BOT_TYPE = '3'
const CHANNEL_VERSION = '1.0.3'
const LONG_POLL_TIMEOUT_MS = 45_000
const LOGIN_POLL_TIMEOUT_MS = 35_000
const MAX_INBOUND_MEDIA_BYTES = 20 * 1024 * 1024
const PEER_TTL_MS = 7 * 24 * 60 * 60 * 1000
const SEEN_LIMIT = 500

interface WechatClawPeer {
  userId: string
  contextToken: string
  at: number
}

interface WechatClawCreds {
  version?: number
  accountId?: string
  rawAccountId?: string
  token: string
  baseUrl?: string
  userId?: string
  savedAt?: string
  replyTarget?: WechatClawPeer
}

interface WechatClawSession {
  accountId: string
  token: string
  baseUrl: string
  userId: string
  abort: AbortController
}

export interface WechatClawAdapterOptions {
  riaRoot: string
  baseUrl?: string
  now?: () => number
  fetchImpl?: typeof fetch
  onInbound?: (message: InboundChannelMessage) => void | Promise<void>
  onStatus?: (status: ChannelStatusSnapshot) => void
  autoPollLogin?: boolean
  autoMonitor?: boolean
  maxLoginPolls?: number
  fastFailThresholdMs?: number
  fastFailCount?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function normalizeAccountId(value: string): string {
  if (value.endsWith('-im-bot')) return value.slice(0, -'-im-bot'.length) + '@im.bot'
  if (value.endsWith('-im-wechat')) return value.slice(0, -'-im-wechat'.length) + '@im.wechat'
  return value
}

function botHeaders(token: string): Record<string, string> {
  const uin = randomBytes(4).readUInt32BE(0)
  return {
    'content-type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': Buffer.from(String(uin), 'utf8').toString('base64'),
    ...(token.length > 0 ? { authorization: 'Bearer ' + token } : {}),
  }
}

function baseInfo(): Record<string, unknown> {
  return { channel_version: CHANNEL_VERSION }
}

function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function textOfMessage(message: unknown): string {
  if (!isRecord(message)) return ''
  const items = Array.isArray(message.item_list) ? message.item_list : []
  const parts: string[] = []
  for (const item of items) {
    if (!isRecord(item)) continue
    if (Number(item.type) === 1 && isRecord(item.text_item) && typeof item.text_item.text === 'string') {
      parts.push(item.text_item.text)
    }
  }
  return parts.join('\n').trim()
}

function messageIdOf(message: Record<string, unknown>): string {
  const candidates = [message.message_id, message.msg_id, message.client_id]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
    if (typeof candidate === 'number') return String(candidate)
  }
  return ''
}

/**
 * WeChat Claw (iLink bot) adapter. Inbound is event-driven by a blocking
 * getupdates long poll; a three-strike fast-fail breaker exits the loop when
 * the server keeps failing immediately. No timers are used.
 */
export class WechatClawAdapter implements ExternalChannelAdapter {
  readonly channelId = 'wechat-claw' as const
  private readonly riaRoot: string
  private readonly dir: string
  private readonly credsFile: string
  private readonly cursorFile: string
  private readonly baseUrl: string
  private readonly now: () => number
  private readonly fetchImpl: typeof fetch
  private readonly onInbound: ((message: InboundChannelMessage) => void | Promise<void>) | undefined
  private readonly onStatus: ((status: ChannelStatusSnapshot) => void) | undefined
  private readonly autoPollLogin: boolean
  private readonly autoMonitor: boolean
  private readonly maxLoginPolls: number
  private readonly fastFailThresholdMs: number
  private readonly fastFailCount: number
  private readonly seenMessages = new Set<string>()
  private session: WechatClawSession | undefined
  private monitorPromise: Promise<void> | undefined
  private peer: WechatClawPeer | undefined
  private paused = false
  private login: ChannelLoginView = { channelId: 'wechat-claw', phase: 'idle' }
  private loginQrcode = ''
  private loginAbort: AbortController | undefined
  private statusValue: ChannelStatusSnapshot

  constructor(options: WechatClawAdapterOptions) {
    this.riaRoot = options.riaRoot
    this.dir = join(options.riaRoot, 'channels', 'wechat-claw')
    this.credsFile = join(this.dir, 'creds.json')
    this.cursorFile = join(this.dir, 'cursor.json')
    this.baseUrl = (options.baseUrl ?? process.env.WX_CLAW_BASE ?? DEFAULT_BASE).replace(/\/$/, '')
    this.now = options.now ?? (() => Date.now())
    this.fetchImpl = options.fetchImpl ?? fetch
    this.onInbound = options.onInbound
    this.onStatus = options.onStatus
    this.autoPollLogin = options.autoPollLogin !== false
    this.autoMonitor = options.autoMonitor !== false
    this.maxLoginPolls = options.maxLoginPolls ?? 15
    this.fastFailThresholdMs = options.fastFailThresholdMs ?? 1000
    this.fastFailCount = options.fastFailCount ?? 3
    this.statusValue = {
      channelId: 'wechat-claw',
      phase: 'stopped',
      connected: false,
      loggedIn: false,
      paused: false,
      updatedAt: this.now(),
    }
  }

  status(): ChannelStatusSnapshot {
    return { ...this.statusValue }
  }

  private updateStatus(patch: Partial<ChannelStatusSnapshot>): void {
    this.statusValue = { ...this.statusValue, ...patch, updatedAt: this.now() }
    try { this.onStatus?.({ ...this.statusValue }) } catch { /* observers must not break the channel */ }
  }

  private readCreds(): WechatClawCreds | null {
    try {
      if (!existsSync(this.credsFile)) return null
      const raw = JSON.parse(readFileSync(this.credsFile, 'utf8')) as unknown
      if (!isRecord(raw) || typeof raw.token !== 'string' || raw.token.length === 0) return null
      const replyTarget = isRecord(raw.replyTarget)
        && typeof raw.replyTarget.userId === 'string'
        && typeof raw.replyTarget.contextToken === 'string'
        && typeof raw.replyTarget.at === 'number'
        ? { userId: raw.replyTarget.userId, contextToken: raw.replyTarget.contextToken, at: raw.replyTarget.at }
        : undefined
      return {
        token: raw.token,
        ...(typeof raw.accountId === 'string' ? { accountId: raw.accountId } : {}),
        ...(typeof raw.rawAccountId === 'string' ? { rawAccountId: raw.rawAccountId } : {}),
        ...(typeof raw.baseUrl === 'string' ? { baseUrl: raw.baseUrl } : {}),
        ...(typeof raw.userId === 'string' ? { userId: raw.userId } : {}),
        ...(typeof raw.savedAt === 'string' ? { savedAt: raw.savedAt } : {}),
        ...(replyTarget === undefined ? {} : { replyTarget }),
      }
    } catch {
      return null
    }
  }

  private writeCreds(creds: WechatClawCreds): void {
    writeAtomic(this.credsFile, JSON.stringify(creds, null, 2) + '\n', 0o600)
  }

  private savePeerIntoCreds(): void {
    if (this.peer === undefined) return
    const creds = this.readCreds()
    if (creds === null) return
    creds.replyTarget = { ...this.peer }
    this.writeCreds(creds)
  }

  private readCursor(): string {
    try {
      if (!existsSync(this.cursorFile)) return ''
      const raw = JSON.parse(readFileSync(this.cursorFile, 'utf8')) as unknown
      return isRecord(raw) && typeof raw.cursor === 'string' ? raw.cursor : ''
    } catch {
      return ''
    }
  }

  private writeCursor(cursor: string): void {
    writeAtomic(this.cursorFile, JSON.stringify({ cursor, savedAt: new Date(this.now()).toISOString() }, null, 2) + '\n', 0o600)
  }

  private async requestJson(
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: unknown },
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(url, {
      method: init.method ?? 'GET',
      headers: init.headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: requestSignal(signal, timeoutMs),
    })
    const text = await response.text()
    let parsed: unknown = {}
    try {
      parsed = text.length > 0 ? JSON.parse(text) : {}
    } catch {
      throw new Error('HTTP ' + response.status + ' 返回了非 JSON 内容')
    }
    if (!response.ok) {
      const detail = isRecord(parsed) ? (asString(parsed.message) ?? asString(parsed.msg)) : undefined
      throw new Error('HTTP ' + response.status + (detail === undefined ? '' : ': ' + detail))
    }
    return isRecord(parsed) ? parsed : {}
  }

  private async qrDataUrl(text: string): Promise<string> {
    const buffer = await QRCode.toBuffer(text, {
      type: 'png',
      width: 320,
      margin: 1,
      errorCorrectionLevel: 'M',
    })
    return 'data:image/png;base64,' + buffer.toString('base64')
  }

  async start(): Promise<void> {
    await this.startFromSavedCredentials()
  }

  async startFromSavedCredentials(): Promise<void> {
    const creds = this.readCreds()
    if (creds === null) {
      this.updateStatus({ phase: 'error', connected: false, loggedIn: false, lastError: '未找到微信 Claw 凭据' })
      return
    }
    this.startSession(creds, this.autoMonitor)
  }

  private startSession(creds: WechatClawCreds, monitor: boolean): void {
    this.stopSession()
    const session: WechatClawSession = {
      accountId: normalizeAccountId(creds.accountId ?? creds.rawAccountId ?? ''),
      token: creds.token,
      baseUrl: (creds.baseUrl ?? this.baseUrl).replace(/\/$/, ''),
      userId: creds.userId ?? '',
      abort: new AbortController(),
    }
    this.session = session
    this.lastError = undefined
    if (
      creds.replyTarget !== undefined
      && this.now() - creds.replyTarget.at <= PEER_TTL_MS
    ) {
      this.peer = { ...creds.replyTarget }
    }
    this.updateStatus({
      phase: 'running',
      connected: true,
      loggedIn: true,
      accountId: session.accountId,
      lastError: undefined,
    })
    this.login = { channelId: 'wechat-claw', phase: 'confirmed' }
    if (monitor) {
      this.monitorPromise = this.monitor(session).catch(() => undefined).finally(() => {
        this.monitorPromise = undefined
      })
    }
  }

  private lastError: string | undefined

  private stopSession(): void {
    const session = this.session
    if (session === undefined) return
    this.session = undefined
    try { session.abort.abort() } catch { /* ignore */ }
    this.updateStatus({ phase: 'stopped', connected: false, loggedIn: false })
  }

  private failSession(session: WechatClawSession, message: string): void {
    if (this.session !== session) return
    this.session = undefined
    this.lastError = message
    this.updateStatus({ phase: 'error', connected: false, loggedIn: false, lastError: message })
  }

  /** Run exactly one getupdates request; exposed for deterministic tests and reconnect probes. */
  async pollOnce(): Promise<void> {
    const session = this.session
    if (session === undefined) throw new Error('微信 Claw 未登录')
    await this.pollBatch(session)
  }

  private async pollBatch(session: WechatClawSession): Promise<void> {
    const cursor = this.readCursor()
    const data = await this.requestJson(
      session.baseUrl + '/ilink/bot/getupdates',
      {
        method: 'POST',
        headers: botHeaders(session.token),
        body: { get_updates_buf: cursor, base_info: baseInfo() },
      },
      session.abort.signal,
      LONG_POLL_TIMEOUT_MS,
    )
    if (typeof data.ret === 'number' && data.ret !== 0) {
      throw new Error('getupdates ret=' + data.ret + (data.errcode === undefined ? '' : ' errcode=' + String(data.errcode)))
    }
    if (typeof data.errcode === 'number' && data.errcode !== 0) throw new Error('getupdates errcode=' + data.errcode)
    const messages = Array.isArray(data.msgs) ? data.msgs : []
    await this.processMessages(session, messages)
    const nextCursor = typeof data.get_updates_buf === 'string' ? data.get_updates_buf : null
    if (nextCursor !== null && nextCursor !== cursor) this.writeCursor(nextCursor)
  }

  private async monitor(session: WechatClawSession): Promise<void> {
    let fastFailures = 0
    while (this.session === session && !session.abort.signal.aborted) {
      const startedAt = Date.now()
      try {
        await this.pollBatch(session)
        fastFailures = 0
        this.lastError = undefined
      } catch (error) {
        if (this.session !== session || session.abort.signal.aborted) break
        const elapsed = Date.now() - startedAt
        const message = errorText(error)
        this.lastError = message
        this.updateStatus({ lastError: message })
        if (elapsed < this.fastFailThresholdMs) fastFailures += 1
        else fastFailures = 0
        if (fastFailures >= this.fastFailCount) {
          this.failSession(session, '连续 ' + fastFailures + ' 次快速失败，已熔断：' + message)
          return
        }
      }
    }
  }

  private async processMessages(session: WechatClawSession, messages: readonly unknown[]): Promise<void> {
    interface Group {
      senderId: string
      text: string[]
      attachments: Array<{ path: string; mime: string; name?: string }>
      messageId: string
      receivedAt: number
    }
    const groups: Group[] = []
    for (const raw of messages) {
      if (!isRecord(raw)) continue
      if (raw.message_type === 2) continue
      const senderId = asString(raw.from_user_id) ?? ''
      if (senderId.length === 0) continue
      const id = messageIdOf(raw)
      if (id.length > 0) {
        const key = senderId + ':' + id
        if (this.seenMessages.has(key)) continue
        this.seenMessages.add(key)
        if (this.seenMessages.size > SEEN_LIMIT) {
          const oldest = this.seenMessages.values().next().value
          if (oldest !== undefined) this.seenMessages.delete(oldest)
        }
      }
      const contextToken = asString(raw.context_token) ?? ''
      if (contextToken.length > 0) {
        this.peer = { userId: senderId, contextToken, at: this.now() }
        this.savePeerIntoCreds()
      }
      const text = textOfMessage(raw)
      const attachments: Array<{ path: string; mime: string; name?: string }> = []
      const items = Array.isArray(raw.item_list) ? raw.item_list : []
      for (const item of items) {
        if (!isRecord(item)) continue
        if (Number(item.type) === 2 && isRecord(item.image_item)) {
          const attachment = await this.receiveImage(session, item.image_item, id)
          if (attachment !== undefined) attachments.push(attachment)
        } else if (Number(item.type) === 4 && isRecord(item.file_item)) {
          const attachment = await this.receiveFile(session, item.file_item, id)
          if (attachment !== undefined) attachments.push(attachment)
        }
      }
      if (text.length === 0 && attachments.length === 0) continue
      const receivedAt = typeof raw.create_time_ms === 'number' ? raw.create_time_ms : this.now()
      const last = groups[groups.length - 1]
      if (last !== undefined && last.senderId === senderId) {
        if (text.length > 0) last.text.push(text)
        last.attachments.push(...attachments)
        if (last.messageId.length === 0) last.messageId = id
      } else {
        groups.push({
          senderId,
          text: text.length === 0 ? [] : [text],
          attachments: [...attachments],
          messageId: id,
          receivedAt,
        })
      }
    }
    for (const group of groups) {
      const message: InboundChannelMessage = {
        channelId: 'wechat-claw',
        senderId: group.senderId,
        text: group.text.join('\n'),
        ...(group.attachments.length === 0 ? {} : { attachments: group.attachments }),
        ...(group.messageId.length === 0 ? {} : { messageId: group.messageId }),
        receivedAt: group.receivedAt,
      }
      try { await this.onInbound?.(message) } catch { /* inbound handler failure must not kill the poll loop */ }
    }
  }

  private async receiveImage(
    session: WechatClawSession,
    item: Record<string, unknown>,
    messageId: string,
  ): Promise<{ path: string; mime: string; name: string } | undefined> {
    try {
      const url = resolveDownloadUrl(item, process.env.WX_CLAW_CDN_BASE ?? DEFAULT_CLAW_CDN_BASE)
      const key = aesKeyOf(item)
      const bytes = await downloadClawMedia({
        url,
        ...(key === undefined ? {} : { key }),
        maxBytes: MAX_INBOUND_MEDIA_BYTES,
        signal: session.abort.signal,
        fetchImpl: this.fetchImpl,
      })
      const mediaType = detectImageMediaType(bytes) ?? 'application/octet-stream'
      const path = saveInboundMedia(
        join(this.riaRoot, 'channels', 'wechat-claw', 'inbound'),
        messageId,
        bytes,
        imageExtension(mediaType),
      )
      return { path, mime: mediaType, name: basename(path) }
    } catch {
      return undefined
    }
  }

  private async receiveFile(
    session: WechatClawSession,
    item: Record<string, unknown>,
    messageId: string,
  ): Promise<{ path: string; mime: string; name: string } | undefined> {
    try {
      const url = resolveDownloadUrl(item, process.env.WX_CLAW_CDN_BASE ?? DEFAULT_CLAW_CDN_BASE)
      const key = aesKeyOf(item)
      const bytes = await downloadClawMedia({
        url,
        ...(key === undefined ? {} : { key }),
        maxBytes: MAX_INBOUND_MEDIA_BYTES,
        signal: session.abort.signal,
        fetchImpl: this.fetchImpl,
      })
      const originalName = safeSegment(asString(item.file_name) ?? 'file.bin', 'file.bin')
      const extension = extname(originalName).replace(/^\./, '').toLowerCase() || 'bin'
      const path = saveInboundMedia(
        join(this.riaRoot, 'channels', 'wechat-claw', 'inbound'),
        messageId,
        bytes,
        extension,
      )
      return { path, mime: 'application/octet-stream', name: originalName }
    } catch {
      return undefined
    }
  }

  private peerOrThrow(): WechatClawPeer {
    const peer = this.peer
    if (peer === undefined || peer.userId.length === 0 || peer.contextToken.length === 0) {
      throw new Error('微信 Claw 尚未收到可回复的消息')
    }
    if (this.now() - peer.at > PEER_TTL_MS) {
      this.peer = undefined
      throw new Error('微信 Claw 回复目标已过期，请先发一条微信消息刷新')
    }
    return peer
  }

  private async sendItems(session: WechatClawSession, items: unknown[]): Promise<ChannelSendResult> {
    const peer = this.peerOrThrow()
    const response = await this.requestJson(
      session.baseUrl + '/ilink/bot/sendmessage',
      {
        method: 'POST',
        headers: botHeaders(session.token),
        body: {
          msg: {
            from_user_id: '',
            to_user_id: peer.userId,
            client_id: 'dsh-ria-' + randomUUID().replace(/-/g, '').slice(0, 24),
            message_type: 2,
            message_state: 2,
            item_list: items,
            context_token: peer.contextToken,
          },
          base_info: baseInfo(),
        },
      },
      session.abort.signal,
      20_000,
    )
    if (typeof response.ret === 'number' && response.ret !== 0) {
      throw new Error('sendmessage ret=' + response.ret)
    }
    return { ok: true, channelId: 'wechat-claw' }
  }

  private async sendText(session: WechatClawSession, text: string): Promise<ChannelSendResult> {
    return await this.sendItems(session, [{ type: 1, text_item: { text } }])
  }

  private async sendFile(session: WechatClawSession, filePath: string, caption: string | undefined): Promise<ChannelSendResult> {
    const bytes = readFileSync(filePath)
    const fileName = basename(filePath)
    const extension = extname(fileName).replace(/^\./, '').toLowerCase()
    const isImage = ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(extension)
    const peer = this.peerOrThrow()
    if (caption !== undefined && caption.trim().length > 0) {
      await this.sendText(session, caption.trim())
    }
    const uploaded = await uploadClawMedia({
      baseUrl: session.baseUrl,
      headers: botHeaders(session.token),
      baseInfo: baseInfo(),
      toUserId: peer.userId,
      buffer: bytes,
      mediaType: isImage ? 1 : 3,
      signal: session.abort.signal,
      fetchImpl: this.fetchImpl,
      cdnBaseUrl: process.env.WX_CLAW_CDN_BASE ?? DEFAULT_CLAW_CDN_BASE,
    })
    const media = {
      encrypt_query_param: uploaded.downloadEncryptedQueryParam,
      aes_key: Buffer.from(uploaded.aeskey, 'utf8').toString('base64'),
      encrypt_type: 1,
    }
    const item = isImage
      ? { type: 2, image_item: { media, mid_size: uploaded.ciphertextSize } }
      : { type: 4, file_item: { media, file_name: fileName, len: String(uploaded.rawsize) } }
    return await this.sendItems(session, [item])
  }

  async sendNotice(notice: OutboundChannelNotice): Promise<ChannelSendResult> {
    if (this.paused) return { ok: false, channelId: 'wechat-claw', error: '微信 Claw 推送已暂停' }
    const session = this.session
    if (session === undefined) return { ok: false, channelId: 'wechat-claw', error: '微信 Claw 未登录' }
    try {
      if (notice.kind === 'file' || notice.filePath !== undefined) {
        const filePath = notice.filePath ?? ''
        if (filePath.length === 0) return { ok: false, channelId: 'wechat-claw', error: '缺少文件路径' }
        return await this.sendFile(session, filePath, notice.caption)
      }
      const text = notice.text ?? ''
      if (text.length === 0) return { ok: false, channelId: 'wechat-claw', error: '消息内容为空' }
      return await this.sendText(session, text)
    } catch (error) {
      const message = errorText(error)
      this.lastError = message
      return { ok: false, channelId: 'wechat-claw', error: message }
    }
  }

  private async fetchQr(abort: AbortSignal): Promise<{ qrcode: string; qrDataUrl: string }> {
    const start = await this.requestJson(
      this.baseUrl + '/ilink/bot/get_bot_qrcode?bot_type=' + BOT_TYPE,
      { headers: botHeaders('') },
      abort,
      20_000,
    )
    const qrcode = asString(start.qrcode) ?? ''
    if (qrcode.length === 0) throw new Error('微信 Claw 没有返回二维码')
    const content = asString(start.qrcode_img_content) ?? qrcode
    return { qrcode, qrDataUrl: await this.qrDataUrl(content) }
  }

  async startLogin(): Promise<ChannelLoginView> {
    if (this.session !== undefined && this.login.phase === 'confirmed') return this.login
    this.loginAbort?.abort()
    const abort = new AbortController()
    this.loginAbort = abort
    this.login = { channelId: 'wechat-claw', phase: 'pending', expiresAt: this.now() + 480_000 }
    try {
      const qr = await this.fetchQr(abort.signal)
      this.loginQrcode = qr.qrcode
      this.login = {
        channelId: 'wechat-claw',
        phase: 'pending',
        qrDataUrl: qr.qrDataUrl,
        expiresAt: this.now() + 480_000,
        message: '使用微信扫描二维码，以完成连接。',
      }
      if (this.autoPollLogin) void this.pollLoginLoop(abort)
      return this.login
    } catch (error) {
      const message = errorText(error)
      this.login = { channelId: 'wechat-claw', phase: 'error', error: message }
      return this.login
    }
  }

  private async pollLoginLoop(abort: AbortController): Promise<void> {
    try {
      for (let attempt = 0; attempt < this.maxLoginPolls; attempt += 1) {
        if (abort.signal.aborted) return
        const view = await this.pollLogin()
        if (view.phase === 'confirmed' || view.phase === 'error') return
        if (view.phase === 'expired') {
          try {
            const refreshed = await this.fetchQr(abort.signal)
            this.loginQrcode = refreshed.qrcode
            this.login = { ...view, phase: 'pending', qrDataUrl: refreshed.qrDataUrl, message: '二维码已刷新，请继续扫码。' }
          } catch (error) {
            this.login = { channelId: 'wechat-claw', phase: 'error', error: errorText(error) }
            return
          }
        }
      }
    } catch {
      // Abort or retry exhaustion simply ends the login loop.
    } finally {
      if (this.loginAbort === abort) this.loginAbort = undefined
    }
  }

  async pollLogin(): Promise<ChannelLoginView> {
    const qrcode = this.loginQrcode
    if (qrcode.length === 0) return this.login
    try {
      const status = await this.requestJson(
        this.baseUrl + '/ilink/bot/get_qrcode_status?qrcode=' + encodeURIComponent(qrcode),
        { headers: { 'iLink-App-ClientVersion': '1' } },
        this.loginAbort?.signal,
        LOGIN_POLL_TIMEOUT_MS,
      )
      const state = asString(status.status) ?? ''
      if (state === 'scaned') {
        this.login = { ...this.login, phase: 'scanned', message: '已扫码，请在微信继续操作…' }
        return this.login
      }
      if (state === 'expired') {
        this.login = { ...this.login, phase: 'expired', message: '二维码已过期' }
        return this.login
      }
      if (state === 'confirmed') {
        const token = asString(status.bot_token) ?? ''
        if (token.length === 0) throw new Error('微信 Claw 没有返回登录凭证')
        const rawAccountId = asString(status.ilink_bot_id) ?? ''
        const creds: WechatClawCreds = {
          version: 1,
          accountId: normalizeAccountId(rawAccountId),
          rawAccountId,
          token,
          baseUrl: (asString(status.baseurl) ?? this.baseUrl).replace(/\/$/, ''),
          userId: asString(status.ilink_user_id) ?? '',
          savedAt: new Date(this.now()).toISOString(),
        }
        this.writeCreds(creds)
        this.login = { channelId: 'wechat-claw', phase: 'confirmed', message: '已连接微信 Claw' }
        this.startSession(creds, this.autoMonitor)
        return this.login
      }
      this.login = { ...this.login, phase: 'pending', message: '等待扫码…' }
      return this.login
    } catch (error) {
      const message = errorText(error)
      this.login = { ...this.login, phase: 'error', error: message }
      return this.login
    }
  }

  async logout(): Promise<void> {
    this.loginAbort?.abort()
    this.loginAbort = undefined
    this.loginQrcode = ''
    this.stopSession()
    try { rmSync(this.credsFile, { force: true }) } catch { /* ignore */ }
    this.peer = undefined
    this.login = { channelId: 'wechat-claw', phase: 'idle', message: '已退出登录' }
    this.updateStatus({ phase: 'stopped', connected: false, loggedIn: false, lastError: undefined })
  }

  async reconnect(): Promise<void> {
    this.stopSession()
    this.updateStatus({ lastError: undefined })
    await this.startFromSavedCredentials()
  }

  setPaused(paused: boolean): void {
    this.paused = paused
    this.updateStatus({ paused })
  }

  async withdrawCard(_requestId: string): Promise<void> {
    // A withdrawn card simply stops being actionable; no server-side retract API exists.
  }

  dispose(): void {
    this.loginAbort?.abort()
    this.loginAbort = undefined
    this.stopSession()
    try { this.session?.abort.abort() } catch { /* ignore */ }
    this.monitorPromise = undefined
  }
}
