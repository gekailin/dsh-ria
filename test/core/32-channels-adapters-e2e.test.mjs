import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SupervisorService } from '../../dist/supervisor/runtime/supervisor-service.js'
import {
  ChannelManager,
} from '../../lib/channels/channel-manager.ts'
import { QqBotAdapter, decryptBindSecret } from '../../lib/channels/qq-bot/adapter.ts'
import { WechatClawAdapter } from '../../lib/channels/wechat-claw/adapter.ts'
import {
  aesEcbPaddedSize,
  decryptAesEcb,
  encryptAesEcb,
  parseAesKey,
} from '../../lib/channels/wechat-claw/crypto.ts'
import { ChatSessionController, RecentUserBuffer } from '../../lib/chat/index.ts'
import { readDailyLogsSync, utcDate } from '../../lib/storage/daily-logs.ts'
import { FakeChatHost } from '../support/fake-chat-host.mjs'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'

const roots = []
const harnesses = []
function freshRoot(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}
async function flushMicrotasks(rounds = 100) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}
function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}
function encryptBindSecret(secret, bindKeyBase64) {
  const key = Buffer.from(bindKeyBase64, 'base64')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
  return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64')
}

try {
  // 1. WeChat Claw AES-128-ECB helpers.
  {
    const key = randomBytes(16)
    const plain = Buffer.from('wechat-claw-media-plain-text')
    const ciphertext = encryptAesEcb(plain, key)
    assert.equal(ciphertext.length, aesEcbPaddedSize(plain.length))
    assert.deepEqual(decryptAesEcb(ciphertext, key), plain)
    assert.deepEqual(parseAesKey(key.toString('base64')), key)
    assert.deepEqual(parseAesKey(Buffer.from(key.toString('hex')).toString('base64')), key)
  }

  // 2. WeChat Claw QR login (0o600 credentials), inbound aggregation, dedupe, outbound file.
  {
    const riaRoot = freshRoot('dsh-ria-wechat-')
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('PNGDATA'),
    ])
    const keys = [randomBytes(16), randomBytes(16), randomBytes(16)]
    const ciphertexts = keys.map(key => encryptAesEcb(png, key))
    const messages = [
      {
        message_type: 1,
        from_user_id: 'wx-user',
        message_id: 'wx-m1',
        context_token: 'ctx-1',
        create_time_ms: 1001,
        item_list: [{
          type: 2,
          image_item: { media: { full_url: 'https://cdn.test/img-0', aes_key: keys[0].toString('base64') } },
        }],
      },
      {
        message_type: 1,
        from_user_id: 'wx-user',
        message_id: 'wx-m2',
        context_token: 'ctx-1',
        create_time_ms: 1002,
        item_list: [{
          type: 2,
          image_item: { media: { full_url: 'https://cdn.test/img-1', aes_key: keys[1].toString('base64') } },
        }],
      },
      {
        message_type: 1,
        from_user_id: 'wx-user',
        message_id: 'wx-m3',
        context_token: 'ctx-1',
        create_time_ms: 1003,
        item_list: [
          { type: 1, text_item: { text: '看这三张图' } },
          {
            type: 2,
            image_item: { media: { full_url: 'https://cdn.test/img-2', aes_key: keys[2].toString('base64') } },
          },
        ],
      },
    ]
    const outboundBodies = []
    const fetchImpl = async (url, init = {}) => {
      const href = String(url)
      if (href.includes('/ilink/bot/get_bot_qrcode')) {
        return json({ qrcode: 'qr-wx', qrcode_img_content: 'https://wechat.example/qr-wx' })
      }
      if (href.includes('/ilink/bot/get_qrcode_status')) {
        return json({
          status: 'confirmed',
          bot_token: 'tok-wx',
          ilink_bot_id: 'bot-wx-im-bot',
          baseurl: 'https://ilink.wx.test',
          ilink_user_id: 'user-wx',
        })
      }
      if (href.includes('/ilink/bot/getupdates')) {
        return json({ ret: 0, get_updates_buf: 'cursor-1', msgs: messages })
      }
      if (href.startsWith('https://cdn.test/img-')) {
        const index = Number(href.split('-').pop())
        return new Response(ciphertexts[index], { status: 200 })
      }
      if (href.includes('/ilink/bot/getuploadurl')) {
        return json({ ret: 0, upload_full_url: 'https://cdn.test/upload-wx' })
      }
      if (href === 'https://cdn.test/upload-wx') {
        return new Response('', { status: 200, headers: { 'x-encrypted-param': 'enc-param-1' } })
      }
      if (href.includes('/ilink/bot/sendmessage')) {
        outboundBodies.push(JSON.parse(String(init.body)))
        return json({ ret: 0 })
      }
      throw new Error('unexpected fetch ' + href)
    }
    const inbound = []
    const adapter = new WechatClawAdapter({
      riaRoot,
      fetchImpl,
      autoPollLogin: false,
      autoMonitor: false,
      onInbound: message => { inbound.push(message) },
    })
    const login = await adapter.startLogin()
    assert.equal(login.phase, 'pending')
    assert.ok(login.qrDataUrl?.startsWith('data:image/png;base64,'))
    const confirmed = await adapter.pollLogin()
    assert.equal(confirmed.phase, 'confirmed', JSON.stringify(confirmed))
    const credsPath = join(riaRoot, 'channels', 'wechat-claw', 'creds.json')
    assert.equal(existsSync(credsPath), true)
    assert.equal(statSync(credsPath).mode & 0o777, 0o600)
    const creds = JSON.parse(readFileSync(credsPath, 'utf8'))
    assert.equal(creds.token, 'tok-wx')
    assert.equal(creds.accountId, 'bot-wx@im.bot')

    await adapter.pollOnce()
    assert.equal(inbound.length, 1)
    assert.equal(inbound[0].text, '看这三张图')
    assert.equal(inbound[0].attachments.length, 3)
    for (const attachment of inbound[0].attachments) {
      assert.equal(existsSync(attachment.path), true)
      assert.equal(attachment.mime, 'image/png')
    }
    // Same message ids in the next batch are deduped.
    await adapter.pollOnce()
    assert.equal(inbound.length, 1)

    const textResult = await adapter.sendNotice({ kind: 'text', text: '回复文本' })
    assert.equal(textResult.ok, true)
    assert.equal(outboundBodies[0].msg.context_token, 'ctx-1')
    assert.equal(outboundBodies[0].msg.item_list[0].text_item.text, '回复文本')

    const outboundFile = join(riaRoot, 'report.txt')
    writeFileSync(outboundFile, 'file-content')
    const fileResult = await adapter.sendNotice({ kind: 'file', filePath: outboundFile, caption: '文件说明' })
    assert.equal(fileResult.ok, true)
    const captionBody = outboundBodies[outboundBodies.length - 2]
    assert.equal(captionBody.msg.item_list[0].text_item.text, '文件说明')
    const lastBody = outboundBodies[outboundBodies.length - 1]
    assert.equal(lastBody.msg.item_list[0].type, 4)
    assert.equal(lastBody.msg.item_list[0].file_item.file_name, 'report.txt')
    adapter.dispose()
  }

  // 3. WeChat Claw fast-fail breaker and reconnect recovery.
  {
    const riaRoot = freshRoot('dsh-ria-wechat-fast-')
    const credsDir = join(riaRoot, 'channels', 'wechat-claw')
    mkdirSync(credsDir, { recursive: true })
    writeFileSync(
      join(credsDir, 'creds.json'),
      JSON.stringify({ token: 'tok', accountId: 'bot@im.bot', baseUrl: 'https://ilink.fast.test' }) + '\n',
      { mode: 0o600 },
    )
    let healthy = false
    let getupdatesCalls = 0
    const inbound = []
    const fetchImpl = async url => {
      const href = String(url)
      if (href.includes('/ilink/bot/getupdates')) {
        getupdatesCalls += 1
        if (!healthy) return new Response('nope', { status: 500 })
        return json({
          ret: 0,
          get_updates_buf: 'cursor-ok',
          msgs: [{
            message_type: 1,
            from_user_id: 'wx-user',
            message_id: 'recovered-1',
            context_token: 'ctx-ok',
            item_list: [{ type: 1, text_item: { text: '恢复了' } }],
          }],
        })
      }
      throw new Error('unexpected fetch ' + href)
    }
    let adapter
    adapter = new WechatClawAdapter({
      riaRoot,
      fetchImpl,
      autoPollLogin: false,
      autoMonitor: true,
      fastFailThresholdMs: 60_000,
      fastFailCount: 3,
      onInbound: message => {
        inbound.push(message)
        adapter.dispose()
      },
    })
    await adapter.start()
    await flushMicrotasks(200)
    assert.equal(getupdatesCalls, 3, 'breaker must stop after exactly three fast failures')
    assert.equal(adapter.status().phase, 'error')
    assert.match(adapter.status().lastError ?? '', /熔断/)

    healthy = true
    await adapter.reconnect()
    await flushMicrotasks(200)
    assert.equal(inbound.length, 1)
    assert.equal(inbound[0].text, '恢复了')
    adapter.dispose()
  }

  // 4. QQ bind secret AES-256-GCM, QR login, gateway inbound and outbound.
  {
    const bindKey = randomBytes(32)
    const secret = 'qq-bot-app-secret'
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', bindKey, iv)
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    const unitPayload = Buffer.concat([iv, ciphertext, tag]).toString('base64')
    assert.equal(decryptBindSecret(unitPayload, bindKey.toString('base64')), secret)

    class FakeBot {
      constructor() {
        this.handlers = new Map()
        this.sentTexts = []
        this.sentImages = []
        this.sentFiles = []
        this.stopped = 0
      }
      use() {}
      on(event, handler) { this.handlers.set(event, handler); return this }
      emit(event, ...args) {
        const handler = this.handlers.get(event)
        if (handler) handler(...args)
      }
      async start() {}
      stop() { this.stopped += 1 }
      async sendText(target, content) { this.sentTexts.push({ target, content }); return {} }
      async sendImage(target, source, options) { this.sentImages.push({ target, source, options }); return {} }
      async sendFile(target, source, options) { this.sentFiles.push({ target, source, options }); return {} }
    }
    const bot = new FakeBot()
    let currentBot = bot
    const createdCreds = []
    const inbound = []
    let capturedBindKey = ''
    const qqPngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x01])
    const fetchImpl = async (url, init = {}) => {
      const href = String(url)
      if (href.endsWith('/lite/create_bind_task')) {
        capturedBindKey = String(JSON.parse(String(init.body)).key)
        return json({ retcode: 0, data: { task_id: 'qq-task-1' } })
      }
      if (href.endsWith('/lite/poll_bind_result')) {
        return json({
          retcode: 0,
          data: {
            status: 2,
            bot_appid: 'qq-app-1',
            bot_encrypt_secret: encryptBindSecret(secret, capturedBindKey),
            user_openid: 'qq-open-1',
          },
        })
      }
      if (href === 'https://qq.test/a.png') {
        return new Response(qqPngBytes, { status: 200, headers: { 'content-type': 'image/png' } })
      }
      if (href === 'https://qq.test/missing.png') {
        return new Response('not found', { status: 404 })
      }
      throw new Error('unexpected fetch ' + href)
    }
    const riaRoot = freshRoot('dsh-ria-qq-')
    const adapter = new QqBotAdapter({
      riaRoot,
      fetchImpl,
      autoStartGateway: false,
      createBot: creds => {
        createdCreds.push(creds)
        return currentBot
      },
      onInbound: message => { inbound.push(message) },
    })
    const login = await adapter.startLogin()
    assert.equal(login.phase, 'pending')
    assert.ok(login.qrDataUrl?.startsWith('data:image/png;base64,'))
    const confirmed = await adapter.pollLogin()
    assert.equal(confirmed.phase, 'confirmed')
    assert.deepEqual(createdCreds, [{ appId: 'qq-app-1', appSecret: secret }])
    const credsPath = join(riaRoot, 'channels', 'qq-bot', 'creds.json')
    assert.equal(existsSync(credsPath), true)
    assert.equal(statSync(credsPath).mode & 0o777, 0o600)
    assert.equal(JSON.parse(readFileSync(credsPath, 'utf8')).appSecret, secret)
    assert.equal(adapter.status().loggedIn, true)

    bot.emit('ready')
    assert.equal(adapter.status().connected, true)
    const message = {
      senderIsBot: false,
      replyTarget: { scope: 'c2c', targetId: 'qq-user' },
      messageId: 'qq-m1',
      content: '你好 QQ',
    }
    bot.emit('message', {}, message)
    await flushMicrotasks(20)
    assert.equal(inbound.length, 1)
    assert.equal(inbound[0].text, '你好 QQ')
    assert.equal(inbound[0].senderId, 'qq-user')
    bot.emit('message', {}, message)
    await flushMicrotasks(20)
    assert.equal(inbound.length, 1, 'duplicate QQ messageId must be deduped')

    const attachmentMessage = {
      senderIsBot: false,
      replyTarget: { scope: 'c2c', targetId: 'qq-user' },
      messageId: 'qq-m2',
      content: '',
      attachments: [{ content_type: 'image/png', url: 'https://qq.test/a.png', filename: 'a.png' }],
    }
    bot.emit('message', {}, attachmentMessage)
    await flushMicrotasks(20)
    assert.equal(inbound.length, 2, 'pure-attachment QQ message must not be dropped')
    assert.equal(inbound[1].text, '')
    assert.equal(inbound[1].attachments?.length, 1)
    const downloadedPath = inbound[1].attachments[0].path
    assert.ok(downloadedPath.startsWith(join(riaRoot, 'channels', 'qq-bot', 'inbound')), 'QQ attachment must download to local inbound dir')
    assert.equal(existsSync(downloadedPath), true)
    assert.equal(statSync(downloadedPath).mode & 0o777, 0o600)
    assert.deepEqual(readFileSync(downloadedPath), qqPngBytes)
    assert.equal(inbound[1].attachments[0].mime, 'image/png')
    assert.equal(inbound[1].attachments[0].name, 'a.png')
    bot.emit('message', {}, attachmentMessage)
    await flushMicrotasks(20)
    assert.equal(inbound.length, 2)

    // Failed QQ media downloads degrade gracefully to the remote URL instead of dropping the message.
    bot.emit('message', {}, {
      senderIsBot: false,
      replyTarget: { scope: 'c2c', targetId: 'qq-user' },
      messageId: 'qq-m3',
      content: '',
      attachments: [{ content_type: 'image/png', url: 'https://qq.test/missing.png', filename: 'missing.png' }],
    })
    await flushMicrotasks(20)
    assert.equal(inbound.length, 3)
    assert.deepEqual(inbound[2].attachments, [{ path: 'https://qq.test/missing.png', mime: 'image/png', name: 'missing.png' }])

    // Persisted replyTarget strips volatile msgId so delayed/post-restart sends never use an expired passive reply id.
    const savedQqCreds = JSON.parse(readFileSync(credsPath, 'utf8'))
    assert.deepEqual(savedQqCreds.replyTarget, { scope: 'c2c', targetId: 'qq-user' })

    const sent = await adapter.sendNotice({ kind: 'text', text: 'QQ 回复' })
    assert.equal(sent.ok, true)
    assert.equal(bot.sentTexts.length, 1)
    assert.equal(bot.sentTexts[0].target.targetId, 'qq-user')
    assert.equal(bot.sentTexts[0].target.msgId, undefined, 'QQ text notices must use proactive target without msgId')
    const file = join(riaRoot, 'qq-report.txt')
    writeFileSync(file, 'qq-file')
    const fileSent = await adapter.sendNotice({ kind: 'file', filePath: file, caption: 'QQ 文件' })
    assert.equal(fileSent.ok, true)
    assert.equal(bot.sentFiles.length, 1)
    assert.equal(bot.sentFiles[0].options.fileName, 'qq-report.txt')
    const image = join(riaRoot, 'qq-image.png')
    writeFileSync(image, 'qq-image')
    const imageSent = await adapter.sendNotice({ kind: 'file', filePath: image, caption: 'QQ 图片' })
    assert.equal(imageSent.ok, true)
    assert.equal(bot.sentImages.length, 1)
    assert.equal(bot.sentImages[0].options.content, 'QQ 图片')
    assert.equal(bot.sentFiles.length, 1)

    // If a passive reply msgId expires on sendImage/sendFile, retry proactively and clear the stale msgId.
    let expiredRejects = 0
    const origSendImage = bot.sendImage.bind(bot)
    bot.sendImage = async (target, source, options) => {
      if (target.msgId !== undefined) {
        expiredRejects += 1
        throw new Error('msg_id expired')
      }
      return await origSendImage(target, source, options)
    }
    const retryImage = await adapter.sendNotice({ kind: 'file', filePath: image, caption: '重试主动图' })
    assert.equal(retryImage.ok, true)
    assert.equal(expiredRejects, 1)
    assert.equal(bot.sentImages.at(-1).target.msgId, undefined)
    const afterClear = await adapter.sendNotice({ kind: 'file', filePath: image, caption: '已清旧 msgId' })
    assert.equal(afterClear.ok, true)
    assert.equal(expiredRejects, 1, 'stale msgId must be cleared after fallback')
    adapter.dispose()
    assert.ok(bot.stopped >= 1)

    // Restart restores the persistent replyTarget from creds.
    currentBot = new FakeBot()
    const restarted = new QqBotAdapter({
      riaRoot,
      fetchImpl,
      autoStartGateway: false,
      createBot: () => currentBot,
      onInbound: message => { inbound.push(message) },
    })
    await restarted.startFromSavedCredentials()
    const restartedSent = await restarted.sendNotice({ kind: 'text', text: '重启后回复' })
    assert.equal(restartedSent.ok, true)
    assert.equal(currentBot.sentTexts[0].target.targetId, 'qq-user')
    restarted.dispose()

    // Without replyTarget, creds.userOpenid seeds the c2c peer.
    const strippedCreds = JSON.parse(readFileSync(credsPath, 'utf8'))
    delete strippedCreds.replyTarget
    writeFileSync(credsPath, JSON.stringify(strippedCreds, null, 2) + '\n', { mode: 0o600 })
    currentBot = new FakeBot()
    const openidRestart = new QqBotAdapter({
      riaRoot,
      fetchImpl,
      autoStartGateway: false,
      createBot: () => currentBot,
      onInbound: message => { inbound.push(message) },
    })
    await openidRestart.startFromSavedCredentials()
    const openidSent = await openidRestart.sendNotice({ kind: 'text', text: 'openid 回复' })
    assert.equal(openidSent.ok, true)
    assert.equal(currentBot.sentTexts[0].target.targetId, 'qq-open-1')
    openidRestart.dispose()
  }

  // 4b. Fresh unpaired channels stay stopped instead of reporting a startup error.
  {
    const wechat = new WechatClawAdapter({
      riaRoot: freshRoot('dsh-ria-unpaired-wechat-'),
      autoPollLogin: false,
      autoMonitor: false,
      fetchImpl: async () => { throw new Error('network should not be called') },
    })
    await wechat.start()
    assert.equal(wechat.status().phase, 'stopped')
    assert.equal(wechat.status().lastError, undefined)
    wechat.dispose()

    const qq = new QqBotAdapter({
      riaRoot: freshRoot('dsh-ria-unpaired-qq-'),
      autoStartGateway: false,
    })
    await qq.start()
    assert.equal(qq.status().phase, 'stopped')
    assert.equal(qq.status().lastError, undefined)
    qq.dispose()
  }

  // 5. ChannelManager: card mirroring, pause, global pause, media, inbound routing.
  {
    class FakeAdapter {
      constructor(channelId) {
        this.channelId = channelId
        this.paused = false
        this.sent = []
        this.withdrawn = []
        this.disposed = false
      }
      status() {
        return {
          channelId: this.channelId,
          phase: 'running',
          connected: true,
          loggedIn: true,
          paused: this.paused,
          updatedAt: 1,
        }
      }
      setPaused(paused) { this.paused = paused }
      async sendNotice(notice) { this.sent.push(notice); return { ok: true, channelId: this.channelId } }
      async withdrawCard(requestId) { this.withdrawn.push(requestId) }
      dispose() { this.disposed = true }
    }
    const wechat = new FakeAdapter('wechat-claw')
    const qq = new FakeAdapter('qq-bot')
    let settings = { channels: { maxChars: 2000, paused: false } }
    const submissions = []
    const managerRoot = freshRoot('dsh-ria-manager-')
    const manager = new ChannelManager({
      riaRoot: managerRoot,
      getSettings: () => settings,
      adapters: { 'wechat-claw': wechat, 'qq-bot': qq },
      submitHumanMessage: async input => { submissions.push(input) },
    })

    manager.handleSlotChanged({
      kind: 'opened',
      card: {
        requestId: 'req-card-1',
        kind: 'question',
        intent: 'question',
        executorId: 'E-1',
        executorTitle: 'Executor One',
        ticketId: 'T-1',
        questions: [{ question: '继续吗？' }],
        timeoutMode: 'fail_closed',
        remainingMs: 1000,
        createdAt: 1,
      },
    })
    await manager.drain()
    for (const adapter of [wechat, qq]) {
      assert.equal(adapter.sent.length, 1)
      assert.match(adapter.sent[0].text, /RIA_INTERACTION_CARD/)
      assert.match(adapter.sent[0].text, /req-card-1/)
      assert.match(adapter.sent[0].text, /继续吗？/)
    }
    manager.handleSlotChanged({
      kind: 'settled',
      requestId: 'req-card-1',
      executorId: 'E-1',
      ticketId: 'T-1',
      winner: 'chat',
    })
    await flushMicrotasks(20)
    assert.deepEqual(wechat.withdrawn, ['req-card-1'])
    assert.deepEqual(qq.withdrawn, ['req-card-1'])

    manager.handleChatEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '聊天回复' }] } },
    })
    await manager.drain()
    assert.equal(wechat.sent.at(-1).text, '聊天回复')
    assert.equal(qq.sent.at(-1).text, '聊天回复')

    wechat.sent.length = 0
    qq.sent.length = 0
    manager.setChannelPaused('wechat-claw', true)
    manager.handleChatEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '只发 QQ' }] } },
    })
    await manager.drain()
    assert.equal(wechat.sent.length, 0)
    assert.equal(qq.sent.at(-1).text, '只发 QQ')
    manager.setChannelPaused('wechat-claw', false)

    settings = { channels: { maxChars: 2000, paused: true } }
    manager.syncFromSettings()
    wechat.sent.length = 0
    qq.sent.length = 0
    manager.handleChatEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '全局暂停' }] } },
    })
    await manager.drain()
    assert.equal(wechat.sent.length, 0)
    assert.equal(qq.sent.length, 0)
    const mediaPaused = await manager.sendMedia({ channel: 'qq-bot', filePath: '/tmp/x.pdf' })
    assert.equal(mediaPaused.ok, false)

    settings = { channels: { maxChars: 2000, paused: false } }
    manager.syncFromSettings()
    const mediaFile = join(managerRoot, 'doc.pdf')
    writeFileSync(mediaFile, 'pdf-content')
    const media = await manager.sendMedia({ channel: 'qq-bot', filePath: mediaFile, caption: '说明' })
    assert.equal(media.ok, true)
    assert.equal(qq.sent.at(-1).kind, 'file')
    assert.equal(qq.sent.at(-1).filePath, realpathSync(mediaFile))

    // sendMedia resolves symlinks and validates the final target.
    const mediaLink = join(managerRoot, 'link.pdf')
    symlinkSync(mediaFile, mediaLink)
    const linked = await manager.sendMedia({ channel: 'qq-bot', filePath: mediaLink })
    assert.equal(linked.ok, true)
    assert.equal(qq.sent.at(-1).filePath, realpathSync(mediaFile))
    const sensitive = join(managerRoot, '.env')
    writeFileSync(sensitive, 'SECRET=1')
    const denied = await manager.sendMedia({ channel: 'qq-bot', filePath: sensitive })
    assert.equal(denied.ok, false)
    const deniedAudit = readDailyLogsSync(managerRoot, 'audit', utcDate(Date.now()))
    assert.ok(deniedAudit.some(entry => entry.event === 'channel.send_denied'))

    // maxChars changes take effect on the existing queues.
    settings = { channels: { maxChars: 4, paused: false } }
    manager.syncFromSettings()
    wechat.sent.length = 0
    qq.sent.length = 0
    manager.handleChatEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'abcdefgh' }] } },
    })
    await manager.drain()
    assert.ok(qq.sent.length >= 2)
    assert.ok(qq.sent.every(item => item.text.length <= 4))
    assert.equal(qq.sent.map(item => item.text).join(''), 'abcdefgh')

    await manager.ingestInbound({ channelId: 'wechat-claw', senderId: 'u', text: '微信来消息', messageId: 'wm', receivedAt: 1 })
    await manager.ingestInbound({ channelId: 'qq-bot', senderId: 'q', text: 'QQ来消息', messageId: 'qm', receivedAt: 2 })
    assert.deepEqual(submissions.map(item => item.channel), ['wechat', 'qq'])
    assert.equal(submissions[0].text, '微信来消息')
    assert.equal(submissions[1].text, 'QQ来消息')
    manager.dispose()
    assert.equal(wechat.disposed, true)
  }

  // 6. Phone reply -> Chat -> ria_chat_respond settles a waiting LiveDecisionSlot via CAS.
  {
    const h = makeHarness()
    harnesses.push(h)
    const seeded = seedWorkspaceAndExecutor(h, { cwd: '/tmp/chat-channel-cas' })
    const host = new FakeChatHost()
    const supervisor = new SupervisorService({
      core: h.runtime,
      chat: h.chat,
      hostSchedule: h.schedule,
      semanticGate: { review: async () => ({ decision: 'approve' }) },
    })
    const buffer = new RecentUserBuffer({
      getChatSessionId: () => h.runtime.stateConfig.read().chatSessionId,
      host,
      clock: h.clock,
      clearTurnScopedSets: () => { h.runtime.clearTurnScopedSets() },
    })
    const controller = new ChatSessionController({
      host,
      supervisor,
      buffer,
      hostQuery: { readTranscript: async () => null, listModels: async () => [], listPresets: async () => [] },
      riaRoot: h.root,
    })
    const sessionId = await controller.ensureChatSession()
    const agent = host.getAgent(sessionId)
    assert.ok(agent)
    const wechat = {
      channelId: 'wechat-claw',
      sent: [],
      status: () => ({ channelId: 'wechat-claw', phase: 'running', connected: true, loggedIn: true, paused: false, updatedAt: 1 }),
      sendNotice: async notice => { wechat.sent.push(notice); return { ok: true, channelId: 'wechat-claw' } },
      setPaused: () => {},
      withdrawCard: async () => {},
      dispose: () => {},
    }
    const qq = {
      channelId: 'qq-bot',
      sent: [],
      status: () => ({ channelId: 'qq-bot', phase: 'running', connected: true, loggedIn: true, paused: false, updatedAt: 1 }),
      sendNotice: async notice => { qq.sent.push(notice); return { ok: true, channelId: 'qq-bot' } },
      setPaused: () => {},
      withdrawCard: async () => {},
      dispose: () => {},
    }
    const manager = new ChannelManager({
      riaRoot: h.root,
      getSettings: () => h.runtime.stateConfig.read().settings,
      adapters: { 'wechat-claw': wechat, 'qq-bot': qq },
      submitHumanMessage: async input => {
        const result = await controller.submitHumanMessage(input)
        const message = agent.followups.at(-1)
        if (message !== undefined) buffer.onPreStepClaimed(1, [message])
        return result
      },
    })
    const offSlot = h.runtime.liveDecision.onSlotChanged(event => { manager.handleSlotChanged(event) })
    const abort = new AbortController()
    const decisionPromise = h.runtime.liveDecision.handleInteraction({
      requestId: 'req-phone-1',
      executorId: seeded.executorId,
      kind: 'approval',
      toolName: 'bash',
      detail: { command: 'echo ok' },
      signal: abort.signal,
    })
    await flushMicrotasks(100)
    await manager.drain()
    assert.ok(wechat.sent.some(notice => String(notice.text).includes('req-phone-1')))
    assert.ok(qq.sent.some(notice => String(notice.text).includes('req-phone-1')))

    await manager.ingestInbound({
      channelId: 'qq-bot',
      senderId: 'qq-user',
      text: '同意执行',
      messageId: 'phone-msg-1',
      receivedAt: 10,
    })
    const respondTool = agent.registeredTools.find(tool => tool.name === 'ria_chat_respond')
    assert.ok(respondTool)
    const outcome = await respondTool.execute(
      { responses: [{ targetHint: 'req-phone-1', decision: 'allow_once' }] },
      { signal: new AbortController().signal },
    )
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    const decision = await decisionPromise
    assert.equal(decision.kind, 'allow_once')
    assert.equal(h.runtime.liveDecision.activeInteractionSummaries().length, 0)
    const late = h.runtime.liveDecision.trySettle('req-phone-1', { kind: 'allow_once' }, 'chat')
    assert.equal(late.ok, false)
    assert.equal(late.code, 'already_decided')
    assert.equal(late.winner, 'chat')
    offSlot()
    controller.dispose()
    manager.dispose()
    supervisor.dispose()
  }

  console.log('32-channels-adapters-e2e ok')
} finally {
  for (const h of harnesses) h.cleanup()
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}
