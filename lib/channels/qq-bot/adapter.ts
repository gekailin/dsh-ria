import { createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import QRCode from 'qrcode'
import { writeAtomic } from '../../storage/state-config.ts'
import {
  detectImageMediaType,
  imageExtension,
  safeSegment,
  saveInboundMedia,
} from '../wechat-claw/crypto.ts'
import type {
  ChannelLoginView,
  ChannelSendResult,
  ChannelStatusSnapshot,
  ExternalChannelAdapter,
  InboundChannelMessage,
  OutboundChannelNotice,
} from '../types.ts'

const DEFAULT_BIND_HOST = 'https://q.qq.com'
const BIND_PATH = '/qqbot/openclaw/connect.html'
const SEEN_LIMIT = 500
const MAX_INBOUND_MEDIA_BYTES = 20 * 1024 * 1024
const MEDIA_DOWNLOAD_TIMEOUT_MS = 30_000

export function decryptBindSecret(encryptedSecret: string, bindKey: string): string {
  const payload = Buffer.from(encryptedSecret, 'base64')
  const key = Buffer.from(bindKey, 'base64')
  if (payload.length <= 28) throw new Error('QQ 返回的加密凭据格式无效')
  if (key.length !== 32) throw new Error('QQ 绑定密钥格式无效')
  const iv = payload.subarray(0, 12)
  const tag = payload.subarray(payload.length - 16)
  const ciphertext = payload.subarray(12, payload.length - 16)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}

interface QqPeerTarget {
  scope: 'c2c' | 'group'
  targetId: string
  msgId?: string
}

export interface QqBotLike {
  use(middleware: unknown): unknown
  on(event: string, handler: (...args: unknown[]) => void): unknown
  start(signal?: AbortSignal): Promise<void>
  stop(): void
  sendText(target: QqPeerTarget, content: string): Promise<unknown>
  sendImage?(
    target: QqPeerTarget,
    source: { buffer?: Buffer; localPath?: string },
    options?: { content?: string },
  ): Promise<unknown>
  sendFile(
    target: QqPeerTarget,
    source: { buffer?: Buffer; localPath?: string },
    options?: { fileName?: string; content?: string },
  ): Promise<unknown>
}

interface QqCreds {
  version?: number
  appId: string
  appSecret: string
  userOpenid?: string
  replyTarget?: Pick<QqPeerTarget, 'scope' | 'targetId'>
  savedAt?: string
}

interface QqSession {
  bot: QqBotLike
  appId: string
  abort: AbortController
  ready: boolean
}

interface QqBindTask {
  taskId: string
  bindKey: string
  abort: AbortController
}

export interface QqBotAdapterOptions {
  riaRoot: string
  bindHost?: string
  now?: () => number
  fetchImpl?: typeof fetch
  onInbound?: (message: InboundChannelMessage) => void | Promise<void>
  onStatus?: (status: ChannelStatusSnapshot) => void
  createBot?: (creds: { appId: string; appSecret: string }) => QqBotLike | Promise<QqBotLike>
  autoStartGateway?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function bindStatusOf(data: unknown): number {
  if (!isRecord(data)) return 0
  const value = data.status
  if (typeof value === 'number') return value
  if (typeof value === 'string') {
    const upper = value.toUpperCase()
    if (upper === 'COMPLETED') return 2
    if (upper === 'PENDING') return 1
    if (upper === 'EXPIRED') return 3
  }
  return 0
}

async function defaultCreateBot(creds: { appId: string; appSecret: string }): Promise<QqBotLike> {
  const sdk = await import('@tencent-connect/qqbot-nodejs')
  const bot = new sdk.QQBot({
    appId: creds.appId,
    appSecret: creds.appSecret,
    userAgent: 'dsh-ria/0.1',
  })
  bot.use(sdk.messageFilter())
  bot.use(sdk.contentSanitizer({ stripBotMention: true }))
  bot.use(sdk.mentionGate({ requireMentionInGroup: true, alwaysAnswerC2C: true }))
  return bot as unknown as QqBotLike
}

/** QQ Open Platform bot adapter: QR bind (AES-256-GCM secret) + event-driven gateway. */
export class QqBotAdapter implements ExternalChannelAdapter {
  readonly channelId = 'qq-bot' as const
  private readonly riaRoot: string
  private readonly dir: string
  private readonly credsFile: string
  private readonly bindHost: string
  private readonly now: () => number
  private readonly fetchImpl: typeof fetch
  private readonly onInbound: ((message: InboundChannelMessage) => void | Promise<void>) | undefined
  private readonly onStatus: ((status: ChannelStatusSnapshot) => void) | undefined
  private readonly createBot: (creds: { appId: string; appSecret: string }) => QqBotLike | Promise<QqBotLike>
  private readonly autoStartGateway: boolean
  private readonly seenMessages = new Set<string>()
  private session: QqSession | undefined
  private peer: QqPeerTarget | undefined
  private paused = false
  private login: ChannelLoginView = { channelId: 'qq-bot', phase: 'idle' }
  private bindTask: QqBindTask | undefined
  private statusValue: ChannelStatusSnapshot

  constructor(options: QqBotAdapterOptions) {
    this.riaRoot = options.riaRoot
    this.dir = join(options.riaRoot, 'channels', 'qq-bot')
    this.credsFile = join(this.dir, 'creds.json')
    this.bindHost = (options.bindHost ?? process.env.QQ_BIND_HOST ?? DEFAULT_BIND_HOST).replace(/\/$/, '')
    this.now = options.now ?? (() => Date.now())
    this.fetchImpl = options.fetchImpl ?? fetch
    this.onInbound = options.onInbound
    this.onStatus = options.onStatus
    this.createBot = options.createBot ?? defaultCreateBot
    this.autoStartGateway = options.autoStartGateway !== false
    this.statusValue = {
      channelId: 'qq-bot',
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

  private readCreds(): QqCreds | null {
    try {
      if (!existsSync(this.credsFile)) return null
      const raw = JSON.parse(readFileSync(this.credsFile, 'utf8')) as unknown
      if (!isRecord(raw) || typeof raw.appId !== 'string' || typeof raw.appSecret !== 'string') return null
      return {
        appId: raw.appId,
        appSecret: raw.appSecret,
        ...(typeof raw.userOpenid === 'string' ? { userOpenid: raw.userOpenid } : {}),
        ...(isRecord(raw.replyTarget)
          && (raw.replyTarget.scope === 'c2c' || raw.replyTarget.scope === 'group')
          && typeof raw.replyTarget.targetId === 'string'
          && raw.replyTarget.targetId.length > 0
          ? {
              // Never restore stale msgId across restarts; QQ passive reply ids expire quickly.
              replyTarget: {
                scope: raw.replyTarget.scope,
                targetId: raw.replyTarget.targetId,
              },
            }
          : {}),
        ...(typeof raw.savedAt === 'string' ? { savedAt: raw.savedAt } : {}),
        ...(typeof raw.version === 'number' ? { version: raw.version } : {}),
      }
    } catch {
      return null
    }
  }

  private writeCreds(creds: QqCreds): void {
    writeAtomic(this.credsFile, JSON.stringify(creds, null, 2) + '\n', 0o600)
  }

  private persistPeer(): void {
    const peer = this.peer
    if (peer === undefined) return
    const creds = this.readCreds()
    if (creds === null) return
    creds.replyTarget = { scope: peer.scope, targetId: peer.targetId }
    this.writeCreds(creds)
  }

  private async requestJson(
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: unknown },
  ): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(url, {
      method: init.method ?? 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'dsh-ria/0.1 (+qq-bot)', ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(20_000),
    })
    const text = await response.text()
    let parsed: unknown = {}
    try {
      parsed = text.length > 0 ? JSON.parse(text) : {}
    } catch {
      throw new Error('HTTP ' + response.status + ' 返回了非 JSON 内容')
    }
    if (!response.ok) throw new Error('HTTP ' + response.status)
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
      this.updateStatus({ phase: 'stopped', connected: false, loggedIn: false, lastError: undefined })
      return
    }
    await this.startSession(creds)
  }

  private async startSession(creds: QqCreds): Promise<void> {
    this.stopSession()
    this.peer = creds.replyTarget !== undefined
      ? { ...creds.replyTarget }
      : (creds.userOpenid !== undefined && creds.userOpenid.length > 0
          ? { scope: 'c2c', targetId: creds.userOpenid }
          : undefined)
    this.updateStatus({ phase: 'starting', loggedIn: true, connected: false, accountId: creds.appId, lastError: undefined })
    let bot: QqBotLike
    try {
      bot = await this.createBot({ appId: creds.appId, appSecret: creds.appSecret })
    } catch (error) {
      const message = errorText(error)
      this.updateStatus({ phase: 'error', connected: false, loggedIn: false, lastError: message })
      return
    }
    const session: QqSession = { bot, appId: creds.appId, abort: new AbortController(), ready: false }
    this.session = session
    bot.on('message', (_ctx: unknown, message: unknown) => {
      void this.handleMessage(session, message)
    })
    bot.on('ready', () => {
      session.ready = true
      this.updateStatus({ phase: 'running', connected: true, loggedIn: true, lastError: undefined })
      this.login = { channelId: 'qq-bot', phase: 'confirmed', message: '已连接 QQ 机器人' }
    })
    bot.on('resumed', () => {
      session.ready = true
      this.updateStatus({ phase: 'running', connected: true, loggedIn: true, lastError: undefined })
    })
    bot.on('disconnected', () => {
      session.ready = false
      if (this.session === session) {
        this.updateStatus({ phase: 'error', connected: false, lastError: 'QQ 网关连接已断开' })
      }
    })
    bot.on('error', (error: unknown) => {
      const message = errorText(error)
      if (this.session === session) this.updateStatus({ lastError: message })
    })
    this.login = { channelId: 'qq-bot', phase: 'confirmed', message: '已连接 QQ 机器人' }
    if (this.autoStartGateway) {
      void bot.start(session.abort.signal).catch(error => {
        if (this.session === session) {
          this.updateStatus({ phase: 'error', connected: false, lastError: errorText(error) })
        }
      })
    }
  }

  private stopSession(): void {
    const session = this.session
    if (session === undefined) return
    this.session = undefined
    try { session.abort.abort() } catch { /* ignore */ }
    try { session.bot.stop() } catch { /* ignore */ }
    this.updateStatus({ phase: 'stopped', connected: false, loggedIn: false })
  }

  private async handleMessage(session: QqSession, raw: unknown): Promise<void> {
    if (this.session !== session || !isRecord(raw)) return
    if (raw.senderIsBot === true) return
    const replyTarget = isRecord(raw.replyTarget) ? raw.replyTarget : undefined
    if (replyTarget === undefined) return
    const scope = replyTarget.scope
    const targetId = asString(replyTarget.targetId) ?? ''
    if ((scope !== 'c2c' && scope !== 'group') || targetId.length === 0) return
    const id = typeof raw.messageId === 'string' ? raw.messageId : ''
    if (id.length > 0) {
      if (this.seenMessages.has(id)) return
      this.seenMessages.add(id)
      if (this.seenMessages.size > SEEN_LIMIT) {
        const oldest = this.seenMessages.values().next().value
        if (oldest !== undefined) this.seenMessages.delete(oldest)
      }
    }
    this.peer = {
      scope,
      targetId,
      ...(id.length === 0 ? {} : { msgId: id }),
    }
    this.persistPeer()
    const text = typeof raw.content === 'string' ? raw.content.trim() : ''
    const attachments: NonNullable<InboundChannelMessage['attachments']> = []
    if (Array.isArray(raw.attachments)) {
      for (const item of raw.attachments) {
        if (!isRecord(item)) continue
        const url = asString(item.url) ?? ''
        if (url.length === 0) continue
        const mime = asString(item.content_type) ?? 'application/octet-stream'
        const name = asString(item.filename)
        const downloaded = await this.downloadInboundAttachment(session, url, mime, name, id)
        attachments.push(downloaded ?? { path: url, mime, ...(name === undefined ? {} : { name }) })
      }
    }
    if (text.length === 0 && attachments.length === 0) return
    const message: InboundChannelMessage = {
      channelId: 'qq-bot',
      senderId: targetId,
      text,
      ...(attachments.length === 0 ? {} : { attachments }),
      ...(id.length === 0 ? {} : { messageId: id }),
      receivedAt: this.now(),
    }
    try { await this.onInbound?.(message) } catch { /* inbound handler failure must not break the gateway */ }
  }

  private async downloadInboundAttachment(
    session: QqSession,
    url: string,
    declaredMime: string,
    declaredName: string | undefined,
    messageId: string,
  ): Promise<{ path: string; mime: string; name?: string } | undefined> {
    try {
      const timeout = AbortSignal.timeout(MEDIA_DOWNLOAD_TIMEOUT_MS)
      const signal = AbortSignal.any([session.abort.signal, timeout])
      const response = await this.fetchImpl(url, { method: 'GET', signal })
      if (!response.ok) return undefined
      const bytes = Buffer.from(await response.arrayBuffer())
      if (bytes.length === 0 || bytes.length > MAX_INBOUND_MEDIA_BYTES) return undefined
      const detectedImage = detectImageMediaType(bytes)
      const mime = detectedImage ?? declaredMime
      const safeName = declaredName === undefined ? undefined : safeSegment(declaredName, 'file.bin')
      const declaredExt = safeName === undefined ? '' : extname(safeName).replace(/^\./, '').toLowerCase()
      const extension = detectedImage !== undefined
        ? imageExtension(detectedImage)
        : (declaredExt.length > 0 ? declaredExt : 'bin')
      const localPath = saveInboundMedia(
        join(this.riaRoot, 'channels', 'qq-bot', 'inbound'),
        messageId.length > 0 ? messageId : 'qq',
        bytes,
        extension,
      )
      return {
        path: localPath,
        mime,
        name: safeName ?? basename(localPath),
      }
    } catch {
      return undefined
    }
  }

  private async sendMediaWithProactiveFallback(
    peer: QqPeerTarget,
    deliver: (target: QqPeerTarget) => Promise<unknown>,
  ): Promise<void> {
    const proactive: QqPeerTarget = { scope: peer.scope, targetId: peer.targetId }
    if (peer.msgId === undefined) {
      await deliver(proactive)
      return
    }
    try {
      await deliver({ scope: peer.scope, targetId: peer.targetId, msgId: peer.msgId })
    } catch {
      // QQ passive reply msg_id expires quickly; retry once as proactive send and clear the stale id.
      if (this.peer === peer) this.peer = proactive
      await deliver(proactive)
    }
  }

  async sendNotice(notice: OutboundChannelNotice): Promise<ChannelSendResult> {
    if (this.paused) return { ok: false, channelId: 'qq-bot', error: 'QQ 推送已暂停' }
    const session = this.session
    if (session === undefined) return { ok: false, channelId: 'qq-bot', error: 'QQ 机器人未登录' }
    const peer = this.peer
    if (peer === undefined) return { ok: false, channelId: 'qq-bot', error: 'QQ 机器人尚未收到可回复的消息' }
    try {
      if (notice.kind === 'file' || notice.filePath !== undefined) {
        const filePath = notice.filePath ?? ''
        if (filePath.length === 0) return { ok: false, channelId: 'qq-bot', error: '缺少文件路径' }
        const buffer = readFileSync(filePath)
        const isImage = ['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(extname(filePath).toLowerCase())
        if (isImage && typeof session.bot.sendImage === 'function') {
          await this.sendMediaWithProactiveFallback(peer, target =>
            session.bot.sendImage!(target, { buffer }, {
              ...(notice.caption === undefined ? {} : { content: notice.caption }),
            }),
          )
        } else {
          await this.sendMediaWithProactiveFallback(peer, target =>
            session.bot.sendFile(
              target,
              { buffer },
              {
                fileName: basename(filePath),
                ...(notice.caption === undefined ? {} : { content: notice.caption }),
              },
            ),
          )
        }
        return { ok: true, channelId: 'qq-bot' }
      }
      const text = notice.text ?? ''
      if (text.length === 0) return { ok: false, channelId: 'qq-bot', error: '消息内容为空' }
      // Always use proactive { scope, targetId } for text notices so delayed updates never fail on an expired msg_id.
      await session.bot.sendText({ scope: peer.scope, targetId: peer.targetId }, text)
      return { ok: true, channelId: 'qq-bot' }
    } catch (error) {
      const message = errorText(error)
      this.updateStatus({ lastError: message })
      return { ok: false, channelId: 'qq-bot', error: message }
    }
  }

  async startLogin(): Promise<ChannelLoginView> {
    this.bindTask?.abort.abort()
    const bindKey = randomBytes(32).toString('base64')
    const abort = new AbortController()
    this.login = { channelId: 'qq-bot', phase: 'pending' }
    try {
      const created = await this.requestJson(this.bindHost + '/lite/create_bind_task', {
        method: 'POST',
        body: { key: bindKey },
      })
      if (created.retcode !== 0 || !isRecord(created.data) || typeof created.data.task_id !== 'string') {
        throw new Error('创建绑定任务失败：' + JSON.stringify(created))
      }
      const taskId = created.data.task_id
      const source = process.env.QQ_BIND_SOURCE ?? 'dsh-ria'
      const url = this.bindHost + BIND_PATH + '?task_id=' + encodeURIComponent(taskId)
        + '&source=' + encodeURIComponent(source) + '&_wv=2'
      this.bindTask = { taskId, bindKey, abort }
      this.login = {
        channelId: 'qq-bot',
        phase: 'pending',
        qrDataUrl: await this.qrDataUrl(url),
        expiresAt: this.now() + 300_000,
        message: '请使用手机 QQ 扫描二维码完成绑定。',
      }
      return this.login
    } catch (error) {
      const message = errorText(error)
      this.login = { channelId: 'qq-bot', phase: 'error', error: message }
      return this.login
    }
  }

  async pollLogin(): Promise<ChannelLoginView> {
    const task = this.bindTask
    if (task === undefined) return this.login
    try {
      const result = await this.requestJson(this.bindHost + '/lite/poll_bind_result', {
        method: 'POST',
        body: { task_id: task.taskId },
      })
      if (result.retcode !== 0 || !isRecord(result.data)) {
        throw new Error('查询绑定结果失败：' + JSON.stringify(result))
      }
      const status = bindStatusOf(result.data)
      if (status === 1) {
        this.login = { ...this.login, phase: 'pending', message: '等待手机 QQ 完成绑定…' }
        return this.login
      }
      if (status === 3) {
        this.login = { ...this.login, phase: 'expired', message: '二维码已过期' }
        return this.login
      }
      if (status === 2) {
        const appId = asString(result.data.bot_appid)
        const encryptedSecret = asString(result.data.bot_encrypt_secret)
        if (appId === undefined || encryptedSecret === undefined) throw new Error('QQ 没有返回机器人凭据')
        const appSecret = decryptBindSecret(encryptedSecret, task.bindKey)
        const creds: QqCreds = {
          version: 1,
          appId,
          appSecret,
          ...(typeof result.data.user_openid === 'string' ? { userOpenid: result.data.user_openid } : {}),
          savedAt: new Date(this.now()).toISOString(),
        }
        this.writeCreds(creds)
        this.login = { channelId: 'qq-bot', phase: 'confirmed', message: '已连接 QQ 机器人' }
        await this.startSession(creds)
        return this.login
      }
      this.login = { ...this.login, phase: 'pending' }
      return this.login
    } catch (error) {
      const message = errorText(error)
      this.login = { ...this.login, phase: 'error', error: message }
      return this.login
    }
  }

  async logout(): Promise<void> {
    this.bindTask?.abort.abort()
    this.bindTask = undefined
    this.stopSession()
    try { rmSync(this.credsFile, { force: true }) } catch { /* ignore */ }
    this.peer = undefined
    this.login = { channelId: 'qq-bot', phase: 'idle', message: '已退出登录' }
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
    // No server-side retract API; the card simply stops being actionable.
  }

  dispose(): void {
    this.bindTask?.abort.abort()
    this.bindTask = undefined
    this.stopSession()
  }
}
