// In-process WeChat File Transfer Helper connection for Ria.
//
// There is no bridge process and no port: the DSH host owns the WebWax client,
// receives user text, injects it into Ria as an ordinary user
// message, and forwards every assistant text message back to WeChat.

import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { imageFailureText, imageMediaType, isImageMessage, normalizeWechatImageOptions, parseImageContent, receiveInboundImage } from './image.mjs'
import { beginLogin } from './login.mjs'
import { decideMarkdownFile, markdownFileName, normalizeMarkdownFileOptions } from './markdown.mjs'
import { isAutoPauseEnabled } from './auto-pause.mjs'
import { Outbound, PauseError } from './outbound.mjs'
import { WECHAT_REQUEST_PREFIX, isRiaRequestId, isWechatRequestId } from './request-ids.mjs'
import { isQqRequestId, isWechatClawRequestId } from '../channels/request-ids.mjs'
import { deliverInboundPrompt } from '../channels/inbound-delivery.mjs'
import { InboundImageBuffer } from '../channels/image-buffer.mjs'
import { FILEHELPER_APPID, FILEHELPER_BASE, FILEHELPER_LOGIN, WebWxClient } from './wxweb.mjs'

const PEER = 'filehelper'
const SEEN_LIMIT = 500
const OUTBOX_LIMIT = 50
const LOGIN_PHASES = new Set(['connecting', 'waiting', 'scanned', 'starting'])
const FATAL_CODES = new Set([1100, 1101, 1102])
const FILE_NOTICE = '（内容较长，已转为 Markdown 文件发送）'
const FILE_FALLBACK_NOTICE = '（原回复已转为 Markdown 文件，但文件发送失败，以下改为文本）'
const DEFAULT_PAUSE_REASON = '微信推送已暂停'
const PAUSE_BY_MANUAL = 'manual'
const PAUSE_BY_CHANNEL = 'channel'
const USER_SOURCE_LIMIT = 500
const DROP_PREVIEW_LIMIT = 120
const MAX_IMAGE_BYTES = 20 * 1024 * 1024

function attachmentStore(ctx) {
  try {
    return ctx && typeof ctx.get === 'function' ? ctx.get('attachments') : undefined
  } catch {
    return undefined
  }
}

function inboundImageMaxBytes(ctx) {
  const store = attachmentStore(ctx)
  const limit = store && store.imageLimits && store.imageLimits.maxImageBytes
  return Number.isFinite(limit) && limit > 0 ? Math.min(MAX_IMAGE_BYTES, limit) : MAX_IMAGE_BYTES
}

const MARKDOWN_IMAGE_RE = /!\[([^\]\n]*)\]\(\s*(<[^>\n]+>|[^)\n]+?)\s*\)/g

function preview(text, limit = DROP_PREVIEW_LIMIT) {
  const value = String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
  return value.length > limit ? value.slice(0, limit - 3) + '...' : value
}

function isPauseError(error) {
  return Boolean(error && error.code === 'WECHAT_PAUSED')
}

function imageFailureReason(error) {
  const raw = error && typeof error.reason === 'string' && error.reason
    ? error.reason
    : error && error.message
      ? error.message
      : String(error)
  return String(raw).replace(/\s+/g, ' ').trim() || '未知错误'
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
}

function writeAtomic(file, text) {
  ensureDir(dirname(file))
  const temp = file + '.' + process.pid + '.' + randomUUID().slice(0, 8) + '.tmp'
  const fd = openSync(temp, 'w', 0o600)
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temp, file)
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}

/** Small persisted state: inbound dedupe, failed outbound text, and push pause. */
class WechatState {
  constructor(file) {
    this.file = file
    this.data = {
      version: 2,
      seen: [],
      outbox: [],
      paused: false,
      pausedBy: null,
      pauseReason: null,
      pausedAt: null,
      resumedAt: null,
      resumedBy: null,
    }
    const loaded = readJson(file)
    if (loaded && typeof loaded === 'object') {
      if (Array.isArray(loaded.seen)) this.data.seen = loaded.seen.filter(item => typeof item === 'string').slice(-SEEN_LIMIT)
      if (Array.isArray(loaded.outbox)) {
        this.data.outbox = loaded.outbox
          .filter(item => item && typeof item.text === 'string')
          .slice(-OUTBOX_LIMIT)
      }
      if (loaded.paused === true) {
        this.data.paused = true
        this.data.pausedBy = loaded.pausedBy === PAUSE_BY_MANUAL ? PAUSE_BY_MANUAL : PAUSE_BY_CHANNEL
        this.data.pauseReason = typeof loaded.pauseReason === 'string' && loaded.pauseReason ? loaded.pauseReason : DEFAULT_PAUSE_REASON
        this.data.pausedAt = typeof loaded.pausedAt === 'string' ? loaded.pausedAt : null
      }
      if (typeof loaded.resumedAt === 'string') this.data.resumedAt = loaded.resumedAt
      if (loaded.resumedBy === PAUSE_BY_MANUAL || loaded.resumedBy === PAUSE_BY_CHANNEL) this.data.resumedBy = loaded.resumedBy
    }
  }

  get paused() { return this.data.paused === true }

  hasSeen(id) { return this.data.seen.includes(String(id)) }

  markSeen(id) {
    this.data.seen.push(String(id))
    if (this.data.seen.length > SEEN_LIMIT) this.data.seen.splice(0, this.data.seen.length - SEEN_LIMIT)
    this.save()
  }

  addOutbox(text) {
    this.data.outbox.push({ text, at: new Date().toISOString() })
    if (this.data.outbox.length > OUTBOX_LIMIT) this.data.outbox.splice(0, this.data.outbox.length - OUTBOX_LIMIT)
    this.save()
  }

  removeOutbox(items) {
    // A send can await while addOutbox trims the queue. Remove only the
    // original objects, never whatever has since moved into their positions.
    const removed = new Set(items)
    const remaining = this.data.outbox.filter(item => !removed.has(item))
    if (remaining.length === this.data.outbox.length) return
    this.data.outbox = remaining
    this.save()
  }

  save() {
    writeAtomic(this.file, JSON.stringify(this.data, null, 2) + '\n')
  }
}

/** Pull only the assistant text blocks out of one committed session event. */
export function assistantText(event) {
  const content = event && event.data && event.data.message && event.data.message.content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string' && block.text.trim())
    .map(block => block.text)
    .join('\n')
}

function insideFence(text, index) {
  const before = text.slice(0, index)
  const fences = before.match(/^(?:```|~~~)/gm)
  return Boolean(fences && fences.length % 2 === 1)
}

function imageTarget(raw) {
  let target = String(raw || '').trim()
  if (target.startsWith('<') && target.endsWith('>')) return target.slice(1, -1).trim()
  target = target.replace(/\s+(?:"[^"]*"|'[^']*')$/, '').trim()
  return target
}

function localImage(raw, roots) {
  let target = String(raw || '').trim()
  try { target = decodeURIComponent(target) } catch { /* keep the literal path */ }
  if (!target || target.includes('\0')) return undefined
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith('/')) return undefined
  const candidates = isAbsolute(target) ? [target] : roots.map(root => resolve(root, target))
  for (const file of candidates) {
    try {
      const info = statSync(file)
      if (!info.isFile() || info.size <= 0 || info.size > MAX_IMAGE_BYTES) continue
      const buffer = readFileSync(file)
      const mime = imageMediaType(buffer)
      if (!mime) continue
      return { name: basename(file), buffer, mime, path: file }
    } catch {
      // Missing or unreadable candidates fall through; the caller keeps the text.
    }
  }
  return undefined
}

/** Split assistant text into sendable local images and the remaining text. */
export function extractAssistantImages(text, roots = []) {
  const value = String(text == null ? '' : text)
  const matches = [...value.matchAll(MARKDOWN_IMAGE_RE)]
  if (!matches.length) return { text: value, images: [] }
  let out = ''
  let cursor = 0
  const images = []
  for (const match of matches) {
    const raw = match[0]
    if (insideFence(value, match.index)) {
      out += value.slice(cursor, match.index + raw.length)
      cursor = match.index + raw.length
      continue
    }
    out += value.slice(cursor, match.index)
    const image = localImage(imageTarget(match[2]), roots)
    if (image) images.push(image)
    else out += raw
    cursor = match.index + raw.length
  }
  out += value.slice(cursor)
  if (!images.length) return { text: value, images: [] }
  out = out.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n').trim()
  return { text: out, images }
}

/** Serial inbound message handling: one WeChat message at a time. Exported for tests. */
export class InboundBridge {
  constructor(service) {
    this.service = service
    this.chain = Promise.resolve()
    this.inFlight = new Set()
    this.lastUnsupportedAt = 0
  }

  submit(message) {
    this.chain = this.chain
      .then(() => this.handle(message))
      .catch(error => this.service.log('warn', 'WeChat inbound failed: ' + String(error && error.message ? error.message : error)))
    return this.chain
  }

  async handle(message) {
    if (!message || message.to !== PEER) return
    if (this.service.isOwnMessage(message)) return

    const image = isImageMessage(message) && this.service.image.inbound
    if (message.type !== 1 && !image) {
      if (![51, 10000, 10002].includes(message.type) && Date.now() - this.lastUnsupportedAt > 60_000) {
        this.lastUnsupportedAt = Date.now()
        this.service.notifyWechat('目前只能接收文本消息。').catch(() => {})
      }
      return
    }
    const text = image ? '' : String(message.text == null ? '' : message.text)
    if (!image && !text.trim()) return
    const id = message.id ?? message.raw?.MsgId
    const hasId = id !== undefined && id !== null && String(id) !== ''
    const key = hasId ? (message.from ? JSON.stringify([String(message.from), String(id)]) : String(id)) : ''
    // Missing ids must not all collapse into the literal 'undefined'.
    if (hasId && (this.inFlight.has(key) || this.service.state.hasSeen(key) || this.service.state.hasSeen(String(id)))) return
    if (hasId) this.inFlight.add(key)
    try {
      if (image) {
        await this.service.deliverImageFromWechat(message)
      } else {
        await this.service.deliverFromWechat(text, message)
      }
    } catch (error) {
      const reason = String(error && error.message ? error.message : error)
      this.service.log('warn', 'could not deliver WeChat message: ' + reason)
      try { await this.service.notifyWechat('消息未能交给 Ria：' + reason) } catch { /* no session */ }
    } finally {
      if (hasId) {
        this.inFlight.delete(key)
        this.service.state.markSeen(key)
      }
    }
  }
}

export class WechatService {
  constructor({ ctx, stateDir, ensureRia, getRiaId, log = () => {}, isRiaBusy, markdownFile, wechatImage, imageBufferOptions, imageBufferClock, onChannelEvent, autoPauseEnabled, onAutoPause, onAutoPauseEvent, onResume, onHumanMessage, getOutboxStats } = {}) {
    this.ctx = ctx
    this.stateDir = stateDir
    this.ensureRia = ensureRia
    this.getRiaId = getRiaId
    this._log = typeof log === 'function' ? log : () => {}
    this.isRiaBusy = typeof isRiaBusy === 'function' ? isRiaBusy : () => false
    this.autoPauseEnabled = typeof autoPauseEnabled === 'function' ? autoPauseEnabled : () => true
    this.onAutoPause = typeof onAutoPause === 'function' ? onAutoPause : undefined
    this.onAutoPauseEvent = typeof onAutoPauseEvent === 'function' ? onAutoPauseEvent : undefined
    this.onResume = typeof onResume === 'function' ? onResume : undefined
    this.onHumanMessage = typeof onHumanMessage === 'function' ? onHumanMessage : undefined
    this.getOutboxStats = typeof getOutboxStats === 'function' ? getOutboxStats : undefined
    this.markdownOptions = normalizeMarkdownFileOptions(markdownFile)
    this.image = normalizeWechatImageOptions(wechatImage)
    this.inboundImageMaxBytes = inboundImageMaxBytes(ctx)
    this.workspaceRoots = [stateDir, process.cwd()]
    this.dir = join(stateDir, 'wechat')
    this.imageBuffer = new InboundImageBuffer({
      channel: 'wechat', file: join(this.dir, 'image-buffer.json'),
      options: imageBufferOptions, clock: imageBufferClock,
      event: onChannelEvent, log: (level, message) => this.log(level, message),
      requestId: () => WECHAT_REQUEST_PREFIX + randomUUID().replace(/-/g, '').slice(0, 20),
      deliver: (sessionId, content, requestId) => this.promptInboundContent(sessionId, content, requestId),
    })
    this.imageBuffer.suspend()
    this.credsFile = join(this.dir, 'creds.json')
    this.state = new WechatState(join(this.dir, 'state.json'))
    this.session = undefined
    this.bridge = undefined
    this.outbound = undefined
    this.loginNonce = 0
    this.loginAbort = undefined
    this.deliveryAbort = new AbortController()
    this.login = { phase: 'idle', message: '' }
    this.lastError = undefined
    // Last inbound WeChat message; used to route dispatch/approval notes to the
    // WeChat-side channel the user talked to most recently.
    this.lastInboundAt = 0
    this.lastFileSend = undefined
    this.started = false
    this.timer = undefined
    this.flushing = false
    this.seenUserSources = new Set()
    this.reconcileAutoPauseSetting()
  }

  /** Resume a persisted channel pause when the opt-out is disabled. */
  reconcileAutoPauseSetting() {
    if (!this.state || !this.state.paused || this.state.data.pausedBy !== PAUSE_BY_CHANNEL) return false
    if (this.autoPauseEnabledNow()) return false
    this.setPaused(false, { by: PAUSE_BY_CHANNEL, reason: 'wechatAutoPause disabled' })
    this.onAutoPauseEvent?.({ channel: 'wechat', reason: 'wechatAutoPause disabled', wechatAutoPause: false, suppressed: false, autoPauseDisabled: true, reconciled: true })
    return true
  }

  log(level, message) {
    this._log(level, message)
  }

  subscribe() {
    return this.ctx.on('session/event', (session, event) => this.onSessionEvent(session, event))
  }

  onSessionEvent(session, event) {
    const riaId = this.getRiaId && this.getRiaId()
    if (!riaId || String(session.header.id) !== String(riaId)) return

    if (event.type === 'user/message') {
      this.observeUserMessage(event.data)
      return
    }
    if (event.type === 'agent/inbox/spliced') {
      const inserted = event.data && Array.isArray(event.data.inserted) ? event.data.inserted : []
      for (const message of inserted) this.observeUserMessage(message)
      return
    }
    if (!this.session || event.type !== 'assistant/message') return
    if (event.data && event.data.interrupted === true) return
    const text = assistantText(event)
    if (!text) return
    this.forwardAssistant(text)
  }

  /** Read the opt-out flag without letting a settings failure block WeChat. */
  autoPauseEnabledNow() {
    try {
      return isAutoPauseEnabled(this.autoPauseEnabled)
    } catch (error) {
      this.log('warn', 'could not read wechatAutoPause: ' + String(error && error.message ? error.message : error))
      return false
    }
  }

  /** Track one user message source. Host notifications and schedules are not channel activity. */
  observeUserMessage(message) {
    const source = message && message.source
    if (!source || source.kind !== 'user') return
    const rpcId = typeof source.rpcId === 'string' ? source.rpcId : ''
    if (!rpcId || isRiaRequestId(rpcId)) return
    if (this.seenUserSources.has(rpcId)) return
    this.seenUserSources.add(rpcId)
    if (this.seenUserSources.size > USER_SOURCE_LIMIT) {
      const oldest = this.seenUserSources.values().next().value
      if (oldest !== undefined) this.seenUserSources.delete(oldest)
    }
    // Record the anchor before autoResume runs: the resume callback reconciles
    // the backlog against this exact moment.
    this.onHumanMessage?.(Number.isFinite(message.time) ? message.time : Date.now())

    if (isWechatRequestId(rpcId)) {
      this.lastInboundAt = Date.now()
      this.autoResume('微信消息')
    } else {
      // autoPause owns the config gate and the suppressed event so a disabled
      // setting never pauses and is still observable.
      if (isWechatClawRequestId(rpcId)) this.autoPause('微信 Claw 通道消息')
      else if (isQqRequestId(rpcId)) this.autoPause('QQ 通道消息')
      else this.autoPause('非微信通道消息')
    }
  }

  start(delayMs = 1200) {
    if (this.started) return
    this.started = true
    this.timer = setTimeout(() => { void this.autoStart() }, delayMs)
    if (this.timer.unref) this.timer.unref()
  }

  async autoStart() {
    if (!existsSync(this.credsFile)) {
      this.login = { phase: 'idle', message: '未连接微信' }
      return
    }
    try {
      await this.startFromCreds()
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      this.lastError = message
      this.login = { phase: 'error', message: '上次的微信登录不可用：' + message }
      this.log('warn', 'WeChat auto-start failed: ' + message)
    }
  }

  async startFromCreds() {
    if (this.session) return this.statusView()
    const creds = readJson(this.credsFile)
    if (!creds || typeof creds !== 'object') throw new Error('缺少微信登录凭据')
    await this.startSession(creds)
    return this.statusView()
  }

  async startSession(creds) {
    await this.stopSession()
    const client = new WebWxClient(creds, { log: message => this.log('info', '[wx] ' + message) })
    const init = await client.init()
    const session = {
      client,
      self: init.User,
      startedAt: new Date().toISOString(),
      lastError: undefined,
      abort: new AbortController(),
      stopping: false,
    }
    this.session = session
    this.imageBuffer.resume()
    this.outbound = new Outbound({
      send: text => client.sendText(PEER, text),
      sendFile: (name, buffer, mime) => client.sendFile(PEER, { name, buffer, mime }),
      sendImage: (name, buffer, mime) => client.sendImage(PEER, { name, buffer, mime }),
      log: message => this.log('warn', '[wx outbound] ' + message),
      prefix: '🌊 ',
    })
    if (this.state.paused) {
      this.outbound.setPaused(true, { onDrop: job => this.logDroppedJob(job) })
    }
    this.bridge = new InboundBridge(this)
    this.lastError = undefined
    this.login = { phase: 'success', message: '已登录: ' + (init.User && init.User.NickName ? init.User.NickName : '微信') }
    this.log('info', 'WeChat connected: ' + (init.User && init.User.NickName ? init.User.NickName : 'unknown'))
    void this.flushOutbox()
    client.run({
      signal: session.abort.signal,
      onMessage: message => { this.bridge.submit(message) },
      onError: error => {
        session.lastError = String(error && error.message ? error.message : error)
        this.log('warn', '[wx sync] ' + session.lastError)
      },
    }).catch(error => {
      if (session.stopping || session.abort.signal.aborted) return
      void this.sessionClosed(session, error)
    })
    return session
  }

  async sessionClosed(session, error) {
    if (this.session !== session) return
    this.imageBuffer.suspend()
    const message = String(error && error.message ? error.message : error)
    const code = Number(error && error.code)
    this.lastError = message
    this.session = undefined
    this.outbound = undefined
    this.bridge = undefined
    this.login = { phase: 'idle', message: '微信连接已断开：' + message }
    this.log('warn', 'WeChat session closed: ' + message)
    if (FATAL_CODES.has(code)) {
      rmSync(this.credsFile, { force: true })
      this.login = { phase: 'error', message: '微信登录已失效，请重新扫码' }
    }
  }

  async stopSession({ notify = false } = {}) {
    this.imageBuffer.suspend()
    const current = this.session
    if (!current) return { notified: null }
    current.stopping = true
    current.abort.abort()
    await this.bridge?.chain?.catch(() => {})
    let notified = null
    if (notify) {
      try { notified = await current.client.logout() } catch { notified = false }
    }
    this.session = undefined
    this.outbound = undefined
    this.bridge = undefined
    return { notified }
  }

  async shutdown() {
    if (this.timer) clearTimeout(this.timer)
    this.loginNonce += 1
    this.loginAbort?.abort()
    this.deliveryAbort.abort()
    await this.stopSession()
    await this.imageBuffer.shutdown()
  }

  isOwnMessage(message) {
    const client = this.session && this.session.client
    if (!client) return false
    const id = String(message.id)
    return Boolean(client.sentIds && client.sentIds.has(id))
  }

  async promptContent(sessionId, content, signal, requestId = WECHAT_REQUEST_PREFIX + randomUUID().replace(/-/g, '').slice(0, 20)) {
    return deliverInboundPrompt({
      sessionController: this.ctx.sessionController,
      sessionId,
      content,
      requestId,
      isRiaBusy: this.isRiaBusy,
      signal,
      log: (level, message) => this.log(level, message),
      channel: 'wechat',
    })
  }

  async promptText(sessionId, text, signal) {
    await this.promptContent(sessionId, [{ type: 'text', text }], signal)
  }

  async promptInboundContent(sessionId, content, requestId) {
    const signal = this.deliveryAbort.signal
    try { return await this.promptContent(sessionId, content, signal, requestId) }
    catch (error) {
      if (requestId || !content.some(part => part.type === 'image')) throw error
      const reason = '投递失败：' + imageFailureReason(error)
      this.log('warn', '[wx inbound] image could not be delivered; retrying text only: ' + reason)
      const text = content.filter(part => part.type === 'text').map(part => part.text).join('\n')
      return this.promptText(sessionId, text + '\n[图片接收失败：' + reason + ']', signal)
    }
  }

  async deliverFromWechat(text, message = {}) {
    this.onHumanMessage?.(Date.now())
    this.setPaused(false, { by: PAUSE_BY_CHANNEL, reason: '微信消息' })
    if (!this.ensureRia) throw new Error('Ria service is unavailable')
    this.imageBuffer.resume()
    return this.imageBuffer.submit({
      sessionId: () => this.ensureRia(), peerId: String(message.from || PEER),
      messageId: message.id ?? message.raw?.MsgId, receivedAt: this.imageBuffer.now(),
      prepare: async () => ({ hasText: true, imageOnly: false, content: [{ type: 'text', text }] }),
    })
  }

  /** Download/validate now, but do not open a turn for a bare image. */
  async deliverImageFromWechat(message) {
    this.onHumanMessage?.(Date.now())
    this.setPaused(false, { by: PAUSE_BY_CHANNEL, reason: '微信图片' })
    if (!this.ensureRia) throw new Error('Ria service is unavailable')
    this.imageBuffer.resume()
    const receivedAt = this.imageBuffer.now()
    return this.imageBuffer.submit({
      sessionId: () => this.ensureRia(), peerId: String(message.from || PEER),
      messageId: message.id ?? message.raw?.MsgId, receivedAt,
      prepare: async () => {
        const { attrs, caption } = parseImageContent(message.raw?.Content || message.text)
        const label = String(message.id ?? message.raw?.MsgId ?? '(no id)')
        const timestamp = message.time ?? message.raw?.CreateTime ?? receivedAt
        let received
        let failure
        try {
          received = await receiveInboundImage(message, {
            client: this.session && this.session.client, signal: this.deliveryAbort.signal,
            stateDir: this.stateDir, maxBytes: this.inboundImageMaxBytes,
            log: (level, text) => this.log(level, '[wx inbound] ' + text),
          })
          try { await this.validateInboundImage(received.part) }
          catch (error) { throw new Error('附件校验失败：' + imageFailureReason(error)) }
        } catch (error) {
          failure = imageFailureReason(error)
          this.log('warn', '[wx inbound] image ' + label + ' rejected: ' + failure)
        }
        const image = {
          part: failure ? null : received.part,
          path: received?.path, fileName: attrs.filename || message.raw?.FileName || received?.name || label,
          size: received?.bytes ?? (Number(attrs.length) || 0),
          mime: received?.mediaType || '', timestamp, failure,
        }
        const content = failure
          ? [{ type: 'text', text: imageFailureText(message, failure) }]
          : [{ type: 'text', text: received.text }, received.part]
        return { imageOnly: !caption, hasText: Boolean(caption), images: [image], content }
      },
    })
  }

  /** Mirror the host's own attachment checks before a prompt carries an image. */
  async validateInboundImage(part) {
    const store = attachmentStore(this.ctx)
    if (!store) return
    const input = {
      data: Buffer.from(part.data, 'base64'),
      mediaType: part.mediaType,
      name: part.name,
    }
    if (typeof store.validateImageBatch === 'function') store.validateImageBatch([input])
    if (typeof store.validateImage === 'function') await store.validateImage(input)
  }

  /** Auto pause on a real non-WeChat channel message; never overwrite an explicit manual pause. */
  autoPause(reason) {
    if (!this.autoPauseEnabledNow()) {
      this.onAutoPauseEvent?.({ channel: 'wechat', reason, wechatAutoPause: false, suppressed: true, autoPauseDisabled: true })
      return false
    }
    if (this.state.paused) {
      if (this.state.data.pausedBy === PAUSE_BY_MANUAL) {
        this.log('info', 'auto pause ignored: manual pause is active')
      }
      return false
    }
    const status = this.setPaused(true, { by: PAUSE_BY_CHANNEL, reason })
    this.onAutoPauseEvent?.({ channel: 'wechat', reason, wechatAutoPause: true, suppressed: false, autoPauseDisabled: false })
    // statusView marks paused only for a live session; this transition is real
    // regardless, and the notice has its own preflight.
    if (status && status.pausedBy === PAUSE_BY_CHANNEL) {
      try {
        this.onAutoPause?.({ ...status, paused: true })
      } catch (error) {
        this.log('warn', 'auto-pause callback failed: ' + String(error && error.message ? error.message : error))
      }
    }
    return true
  }

  /** Auto resume on a WeChat message, including after a manual pause. */
  autoResume(reason) {
    if (!this.state.paused) return false
    this.setPaused(false, { by: PAUSE_BY_CHANNEL, reason })
    return true
  }

  /**
   * Manual or automatic pause/resume. Persist first, then gate the outbound queue:
   * queued messages are dropped with a log, an in-flight message finishes.
   */
  setPaused(paused, { by = PAUSE_BY_MANUAL, reason = '' } = {}) {
    const nextBy = by === PAUSE_BY_CHANNEL ? PAUSE_BY_CHANNEL : PAUSE_BY_MANUAL
    if (paused) {
      if (this.state.paused && this.state.data.pausedBy === PAUSE_BY_MANUAL && nextBy === PAUSE_BY_CHANNEL) {
        this.log('info', 'auto pause ignored: manual pause is active')
        return this.statusView()
      }
      const now = new Date().toISOString()
      const already = this.state.paused
      this.state.data.paused = true
      this.state.data.pausedBy = nextBy
      this.state.data.pauseReason = String(reason || '').trim() || DEFAULT_PAUSE_REASON
      // An automatic pause keeps the original start time; an explicit pause restarts it.
      this.state.data.pausedAt = already && nextBy === PAUSE_BY_CHANNEL && this.state.data.pausedAt
        ? this.state.data.pausedAt
        : now
      this.state.data.resumedAt = null
      this.state.data.resumedBy = null
      this.state.save()
      const dropped = this.outbound?.setPaused?.(true, { onDrop: job => this.logDroppedJob(job) }) || 0
      const record = {
        at: now,
        pausedBy: nextBy,
        reason: this.state.data.pauseReason,
        dropped,
        inFlight: Boolean(this.outbound && this.outbound.current),
      }
      this.log('warn', 'pause: ' + JSON.stringify(record))
      return this.statusView()
    }

    if (!this.state.paused) return this.statusView()
    const previousBy = this.state.data.pausedBy
    const now = new Date().toISOString()
    this.state.data.paused = false
    this.state.data.pausedBy = null
    this.state.data.pauseReason = null
    this.state.data.pausedAt = null
    this.state.data.resumedAt = now
    this.state.data.resumedBy = nextBy
    this.state.save()
    this.outbound?.setPaused?.(false)
    this.log('info', 'resume: ' + JSON.stringify({
      at: now,
      resumedBy: nextBy,
      reason: String(reason || ''),
      previousPausedBy: previousBy,
    }))
    try {
      this.onResume?.(this.statusView(), { at: Date.now(), lastInboundAt: this.lastInboundAt, reason: String(reason || '') })
    } catch (error) {
      this.log('warn', 'resume callback failed: ' + String(error && error.message ? error.message : error))
    }
    void this.flushOutbox()
    return this.statusView()
  }

  logDroppedJob(job) {
    if (job.image) {
      this.logDropped('image', {
        name: job.name,
        bytes: Buffer.isBuffer(job.buffer) ? job.buffer.length : undefined,
      })
    } else if (job.file) {
      this.logDropped('file', {
        name: job.name,
        bytes: Buffer.isBuffer(job.buffer) ? job.buffer.length : undefined,
      })
    } else {
      this.logDropped('text', { chars: String(job.text || '').length, preview: preview(job.text) })
    }
  }

  logDropped(kind, details) {
    const record = {
      at: new Date().toISOString(),
      riaSessionId: (this.getRiaId && this.getRiaId()) || null,
      to: PEER,
      kind,
      pausedBy: this.state.data.pausedBy,
      reason: this.state.data.pauseReason,
      ...details,
    }
    this.log('warn', 'dropped outbound while paused: ' + JSON.stringify(record))
  }

  async notifyWechat(text) {
    const value = String(text == null ? '' : text)
    if (this.state.paused) {
      this.logDropped('system', { chars: value.length, preview: preview(value) })
      return null
    }
    const outbound = this.outbound
    if (!outbound) throw new Error('微信未登录')
    return await outbound.enqueue(value)
  }

  /** One short note before a file; paused channels return false. */
  async sendNote(text, { kind, prefix } = {}) {
    const value = String(text == null ? '' : text).trim()
    if (!value) return false
    if (this.state.paused) return false
    const outbound = this.outbound
    if (!outbound) throw new Error('微信未登录')
    const ownPrefix = value.startsWith('⚠️') || value.startsWith('🚨') || value.startsWith('🔔')
      || value.startsWith('📌') || value.startsWith('🔐') || value.startsWith('📎') || value.startsWith('🌊')
    const resolvedKind = kind || (ownPrefix ? 'raw' : 'assistant')
    return outbound.enqueue(value, { kind: resolvedKind, ...(prefix !== undefined ? { prefix } : {}) })
  }

  forwardAssistant(text) {
    const value = String(text == null ? '' : text)
    const outbound = this.outbound
    if (!outbound) return
    if (this.state.paused) {
      this.logDropped('assistant', { chars: value.length, preview: preview(value) })
      return
    }
    void this.deliverAssistant(outbound, value).catch(error => {
      if (isPauseError(error)) {
        this.logDropped('assistant', { chars: value.length, preview: preview(value) })
        return
      }
      const message = String(error && error.message ? error.message : error)
      this.log('warn', 'could not send assistant text to WeChat: ' + message)
      this.state.addOutbox(value)
    })
  }

  /**
   * Send the one notice that explains an automatic pause. It deliberately
   * bypasses the pause gate (allowPaused), so exactly this message can go out
   * while every ordinary push stays blocked.
   */
  async sendPauseNotice(text, { durable = false } = {}) {
    const value = String(text == null ? '' : text).trim()
    if (!value) return false
    const outbound = this.outbound
    if (!outbound) {
      this.log('info', 'WeChat is not connected; skipped auto-pause notice')
      return durable ? { deferred: true } : false
    }
    try {
      if (typeof outbound.enqueueSystem === 'function') {
        await outbound.enqueueSystem(value, { prefix: false })
      } else {
        await outbound.enqueue(value, { prefix: false })
      }
      return true
    } catch (error) {
      const reason = String(error && error.message ? error.message : error)
      this.log('warn', 'could not send auto-pause notice to WeChat: ' + reason)
      if (durable) throw error
      return false
    }
  }

  /** One summary after a resume folded a backlog; sent as a system message. */
  async sendRecoveryNotice(text, { durable = false } = {}) {
    const value = String(text == null ? '' : text).trim()
    if (!value) return false
    const outbound = this.outbound
    if (!outbound) {
      this.log('info', 'WeChat is not connected; skipped recovery notice')
      return durable ? { deferred: true } : false
    }
    try {
      if (typeof outbound.enqueueSystem === 'function') {
        await outbound.enqueueSystem(value, { prefix: false })
      } else {
        await outbound.enqueue(value, { prefix: false })
      }
      return true
    } catch (error) {
      const reason = String(error && error.message ? error.message : error)
      this.log('warn', 'could not send recovery notice to WeChat: ' + reason)
      if (durable) throw error
      return false
    }
  }

  /**
   * Send the dispatch note to WeChat as an ordinary queued text message.
   *
   * The note is a user-facing confirmation, not an assistant reply, so it uses
   * the same Outbound queue and pause rules but never enters the retry outbox:
   * a failed notification is only logged and must not delay the dispatch.
   * Durable callers distinguish a paused/offline deferral from a send failure.
   */
  async sendDispatchNote(note, { isTask = true, durable = false } = {}) {
    const value = String(note == null ? '' : note).trim()
    if (!value) return false
    const message = (isTask ? '📌 任务已派发：' : '📌 消息已转交：') + value
    const outbound = this.outbound
    if (!outbound) {
      this.log('info', 'WeChat is not connected; skipped dispatch note')
      return durable ? { deferred: true } : false
    }
    if (this.state.paused) {
      this.logDropped('dispatch-note', { chars: message.length, preview: preview(message) })
      return durable ? { deferred: true } : false
    }
    try {
      await this.deliverAssistant(outbound, message, { kind: 'raw' })
      return true
    } catch (error) {
      if (isPauseError(error)) {
        this.logDropped('dispatch-note', { chars: message.length, preview: preview(message) })
        return durable ? { deferred: true } : false
      }
      const reason = String(error && error.message ? error.message : error)
      this.log('warn', 'could not send dispatch note to WeChat: ' + reason)
      if (durable) throw error
      return false
    }
  }

  /**
   * Send a executor approval notice. It uses the same queue and pause rules as a
   * dispatch note, but a distinct prefix so the user can tell it apart.
   */
  async sendApprovalNote(note, { durable = false } = {}) {
    const value = String(note == null ? '' : note).trim()
    if (!value) return false
    const message = '🔐 等待权限审批：' + value
    const outbound = this.outbound
    if (!outbound) {
      this.log('info', 'WeChat is not connected; skipped approval note')
      return durable ? { deferred: true } : false
    }
    if (this.state.paused) {
      this.logDropped('approval-note', { chars: message.length, preview: preview(message) })
      return durable ? { deferred: true } : false
    }
    try {
      await this.deliverAssistant(outbound, message, { kind: 'raw' })
      return true
    } catch (error) {
      if (isPauseError(error)) {
        this.logDropped('approval-note', { chars: message.length, preview: preview(message) })
        return durable ? { deferred: true } : false
      }
      const reason = String(error && error.message ? error.message : error)
      this.log('warn', 'could not send approval note to WeChat: ' + reason)
      if (durable) throw error
      return false
    }
  }

  /** Send one file to the file transfer helper without going through the queue. */
  async sendFile(name, buffer, mime = 'application/octet-stream') {
    const session = this.session
    if (!session) throw new Error('微信未登录')
    if (this.state.paused) throw new PauseError()
    return session.client.sendFile(PEER, { name, buffer, mime })
  }

  recordFileSend(record) {
    const value = record && typeof record === 'object' ? record : {}
    this.lastFileSend = {
      at: new Date().toISOString(),
      delivered: value.delivered === true,
      name: String(value.name || ''),
      bytes: Number.isFinite(value.bytes) ? value.bytes : 0,
      path: String(value.path || ''),
      ...(value.code ? { code: String(value.code) } : {}),
      ...(value.error ? { error: String(value.error) } : {}),
      ...(Number.isFinite(value.ret) ? { ret: value.ret } : {}),
      ...(value.errmsg ? { errmsg: String(value.errmsg) } : {}),
    }
    return this.lastFileSend
  }

  async deliverAssistant(outbound, text, { kind = 'assistant', prefix } = {}) {
    if (this.state.paused) throw new PauseError()
    const value = String(text == null ? '' : text)
    const extracted = this.image.outbound && typeof outbound.enqueueImage === 'function'
      ? extractAssistantImages(value, this.workspaceRoots)
      : { text: value, images: [] }
    const clean = extracted.text
    const decision = decideMarkdownFile(clean, this.markdownOptions)
    if (!decision.file) {
      if (clean) await outbound.enqueue(clean, { kind, ...(prefix !== undefined ? { prefix } : {}) })
      await this.sendAssistantImages(outbound, extracted.images)
      return
    }
    const name = markdownFileName(this.getRiaId && this.getRiaId())
    try { await outbound.enqueue(FILE_NOTICE) } catch { /* the file may still be deliverable */ }
    try {
      await outbound.enqueueFile({ name, buffer: Buffer.from(clean, 'utf8'), mime: 'text/markdown' })
    } catch (error) {
      if (isPauseError(error)) throw error
      this.log('warn', 'could not send Markdown file ' + name + ': ' + String(error && error.message ? error.message : error))
      await outbound.enqueue(FILE_FALLBACK_NOTICE + '\n\n' + clean)
    }
    await this.sendAssistantImages(outbound, extracted.images)
  }

  /** Send extracted images; a failed upload must deliver an explicit text fallback. */
  async sendAssistantImages(outbound, images) {
    for (const image of images || []) {
      try {
        await outbound.enqueueImage({ name: image.name, buffer: image.buffer, mime: image.mime })
      } catch (error) {
        if (isPauseError(error)) throw error
        this.log('warn', 'could not send image ' + image.path + ' to WeChat: ' + String(error && error.message ? error.message : error))
        await outbound.enqueue('（图片 ' + image.name + ' 发送失败，请在 Ria 会话中查看原图）')
      }
    }
  }

  async flushOutbox() {
    if (this.flushing || this.state.paused) return
    this.flushing = true
    try {
      const backlog = this.state.data.outbox.length
      if (this.outbound && backlog > 10) {
        const skipped = backlog - 10
        const skippedItems = this.state.data.outbox.slice(0, skipped)
        await this.outbound.enqueue('（微信重连：跳过 ' + skipped + ' 条积压消息，只补发最后 10 条）')
        this.state.removeOutbox(skippedItems)
      }
      while (this.outbound && this.state.data.outbox.length) {
        if (this.state.paused) return
        const item = this.state.data.outbox[0]
        await this.deliverAssistant(this.outbound, item.text)
        this.state.removeOutbox([item])
      }
    } catch (error) {
      if (isPauseError(error)) return
      this.lastError = String(error && error.message ? error.message : error)
      this.log('warn', 'could not flush WeChat outbox: ' + this.lastError)
    } finally {
      this.flushing = false
    }
  }

  foldedStatus() {
    if (!this.getOutboxStats) return { folded: 0, lastFoldedAt: null }
    try {
      const stats = this.getOutboxStats() || {}
      return {
        folded: Number.isSafeInteger(stats.folded) && stats.folded >= 0 ? stats.folded : 0,
        lastFoldedAt: Number.isFinite(stats.lastFoldedAt) ? stats.lastFoldedAt : null,
      }
    } catch {
      return { folded: 0, lastFoldedAt: null }
    }
  }

  statusView() {
    const session = this.session
    const login = { phase: this.login.phase, message: this.login.message }
    const folded = this.foldedStatus()
    if (this.login.qr) login.qr = this.login.qr
    return {
      ok: true,
      loggedIn: Boolean(session),
      ...(session && session.self ? { nick: session.self.NickName, user: session.self.UserName } : {}),
      ...(session ? { since: session.startedAt } : {}),
      ...(session && session.lastError ? { error: session.lastError } : this.lastError ? { error: this.lastError } : {}),
      pendingOutbox: this.state.data.outbox.length,
      lastFileSend: this.lastFileSend || null,
      folded: folded.folded,
      lastFoldedAt: folded.lastFoldedAt,
      wechatAutoPause: this.autoPauseEnabledNow(),
      paused: Boolean(session) && this.state.paused,
      pausedBy: this.state.data.pausedBy ?? null,
      pauseReason: this.state.data.pauseReason ?? null,
      pausedAt: this.state.data.pausedAt ?? null,
      resumedAt: this.state.data.resumedAt ?? null,
      resumedBy: this.state.data.resumedBy ?? null,
      login,
    }
  }

  async startLogin() {
    if (this.session) return this.statusView()
    if (LOGIN_PHASES.has(this.login.phase)) return this.statusView()
    const nonce = ++this.loginNonce
    this.loginAbort?.abort()
    const abort = new AbortController()
    this.loginAbort = abort
    this.login = { phase: 'connecting', message: '正在获取二维码…' }
    let flow
    try {
      flow = await beginLogin({
        loginBase: process.env.WX_LOGIN_BASE || FILEHELPER_LOGIN,
        base: process.env.WX_BASE || FILEHELPER_BASE,
        appId: process.env.WX_APPID || FILEHELPER_APPID,
        signal: abort.signal,
        onStatus: (text, phase) => {
          if (nonce !== this.loginNonce) return
          if (phase) this.login.phase = phase
          this.login.message = text
        },
      })
    } catch (error) {
      if (nonce === this.loginNonce) {
        this.login = { phase: 'error', message: String(error && error.message ? error.message : error) }
      }
      return this.statusView()
    }
    if (nonce !== this.loginNonce) {
      abort.abort()
      return this.statusView()
    }
    this.login.qr = 'data:image/jpeg;base64,' + flow.qr.toString('base64')
    const initial = flow.status()
    this.login.phase = initial.phase
    this.login.message = initial.message
    flow.done
      .then(async ({ creds, user }) => {
        if (nonce !== this.loginNonce) return
        this.login = { phase: 'starting', message: '登录成功，正在连接…' }
        writeAtomic(this.credsFile, JSON.stringify(creds, null, 2) + '\n')
        try {
          await this.startSession(creds)
          if (nonce !== this.loginNonce) {
            await this.stopSession({ notify: true })
            return
          }
          this.login = { phase: 'success', message: '已登录: ' + (user && user.NickName ? user.NickName : '微信') }
        } catch (error) {
          if (nonce !== this.loginNonce) return
          this.login = { phase: 'error', message: '连接失败: ' + String(error && error.message ? error.message : error) }
        }
      })
      .catch(error => {
        if (nonce !== this.loginNonce) return
        this.login = { phase: 'error', message: String(error && error.message ? error.message : error) }
      })
    return this.statusView()
  }

  async logout() {
    this.loginNonce += 1
    this.loginAbort?.abort()
    this.loginAbort = undefined
    const result = await this.stopSession({ notify: true })
    rmSync(this.credsFile, { force: true })
    this.login = {
      phase: 'idle',
      message: result.notified === false ? '已退出登录，但微信服务器未确认' : '已退出登录',
    }
    this.lastError = undefined
    return this.statusView()
  }
}
