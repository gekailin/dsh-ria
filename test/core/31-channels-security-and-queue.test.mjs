import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateOutboundPath } from '../../lib/channels/path-guard.ts'
import { ChannelOutboundQueue } from '../../lib/channels/outbound-queue.ts'
import { createChatTools } from '../../lib/chat/tools.ts'
import { readDailyLogsSync, utcDate } from '../../lib/storage/daily-logs.ts'

function deferred() {
  let resolve
  const promise = new Promise(res => { resolve = res })
  return { promise, resolve }
}

const root = mkdtempSync(join(tmpdir(), 'dsh-ria-channel31-'))
try {
  const now = 1_700_000_000_000
  const riaRoot = join(root, 'ria')
  const filesDir = join(root, 'files')
  mkdirSync(filesDir, { recursive: true })
  mkdirSync(join(filesDir, '.ssh'), { recursive: true })
  const safe = join(filesDir, 'report.pdf')
  writeFileSync(safe, 'safe content')
  const envFile = join(filesDir, '.env')
  writeFileSync(envFile, 'SECRET=1')
  writeFileSync(join(filesDir, '.ssh', 'id_rsa'), 'private')
  writeFileSync(join(filesDir, 'secret.txt'), 'secret')
  writeFileSync(join(filesDir, 'bad.exe'), 'binary')
  const big = join(filesDir, 'big.pdf')
  writeFileSync(big, 'x')
  truncateSync(big, 20 * 1024 * 1024 + 1)
  const dirWithExt = join(filesDir, 'folder.pdf')
  mkdirSync(dirWithExt)
  const link = join(filesDir, 'link.pdf')
  symlinkSync(envFile, link)

  const ok = validateOutboundPath(safe, { riaRoot, channelId: 'wechat-claw', now: () => now })
  assert.equal(ok.ok, true)
  assert.equal(ok.fileName, 'report.pdf')

  const rejected = [
    envFile,
    join(filesDir, '.ssh', 'id_rsa'),
    join(filesDir, 'secret.txt'),
    join(filesDir, 'bad.exe'),
    big,
    dirWithExt,
    link,
    join(filesDir, 'missing.pdf'),
  ]
  for (const target of rejected) {
    const result = validateOutboundPath(target, { riaRoot, channelId: 'wechat-claw', now: () => now })
    assert.equal(result.ok, false, 'must reject ' + target)
    assert.ok(typeof result.reason === 'string' && result.reason.length > 0)
  }
  const auditEntries = readDailyLogsSync(riaRoot, 'audit', utcDate(now))
  const denials = auditEntries.filter(entry => entry.event === 'channel.send_denied')
  assert.ok(denials.length >= rejected.length)
  assert.ok(denials.some(entry => typeof entry.reason === 'string' && entry.reason.includes('敏感文件') === false))

  // Coalescing only for backlog accumulated while a send is in flight.
  {
    const sent = []
    const gate = deferred()
    const queue = new ChannelOutboundQueue({
      maxChars: 100,
      send: async text => {
        sent.push(text)
        if (sent.length === 1) await gate.promise
      },
    })
    queue.enqueue({ text: 'A' })
    queue.enqueue({ text: 'B' })
    queue.enqueue({ text: 'C' })
    gate.resolve()
    await queue.drain()
    assert.deepEqual(sent, ['A', 'B\n\n---\n\nC'])
  }

  // High-priority cards jump the backlog and never merge.
  {
    const sent = []
    const gate = deferred()
    const queue = new ChannelOutboundQueue({
      maxChars: 100,
      send: async text => {
        sent.push(text)
        if (sent.length === 1) await gate.promise
      },
    })
    queue.enqueue({ text: 'A' })
    queue.enqueue({ text: 'B' })
    queue.enqueue({ text: 'H', priority: 'high' })
    queue.enqueue({ text: 'C' })
    gate.resolve()
    await queue.drain()
    assert.deepEqual(sent, ['A', 'H', 'B\n\n---\n\nC'])
  }

  // Long text is split into bounded chunks.
  {
    const sent = []
    const queue = new ChannelOutboundQueue({
      maxChars: 10,
      send: async text => { sent.push(text) },
    })
    queue.enqueue({ text: '0123456789abcdef' })
    await queue.drain()
    assert.ok(sent.length >= 2)
    assert.ok(sent.every(chunk => chunk.length <= 10))
    assert.equal(sent.join(''), '0123456789abcdef')
  }

  // Queue bound drops the oldest normal items but keeps high-priority cards.
  {
    const sent = []
    const gate = deferred()
    const queue = new ChannelOutboundQueue({
      maxChars: 1000,
      maxQueue: 50,
      send: async text => {
        sent.push(text)
        if (sent.length === 1) await gate.promise
      },
    })
    queue.enqueue({ text: 'first', coalescable: false })
    for (let index = 0; index < 60; index += 1) {
      queue.enqueue({ text: 'n' + index, coalescable: false })
    }
    assert.equal(queue.pendingCount(), 50)
    gate.resolve()
    await queue.drain()
    assert.equal(sent.length, 51)
    assert.equal(sent[1], 'n10')
    assert.equal(sent[50], 'n59')
  }

  // maxChars hot update applies to the existing queue.
  {
    const sent = []
    const queue = new ChannelOutboundQueue({ maxChars: 100, send: async text => { sent.push(text) } })
    queue.setMaxChars(4)
    queue.enqueue({ text: 'abcdefgh' })
    await queue.drain()
    assert.ok(sent.length >= 2)
    assert.ok(sent.every(chunk => chunk.length <= 4))
    assert.equal(sent.join(''), 'abcdefgh')
  }

  // ria_channel_send relies on the path guard's single audit write.
  {
    const before = readDailyLogsSync(riaRoot, 'audit', utcDate(now))
      .filter(entry => entry.event === 'channel.send_denied').length
    let writeAuditCalls = 0
    const tools = createChatTools({
      supervisor: {},
      buffer: { ensureHydrated: async () => {}, snapshot: () => ({}) },
      hostQuery: {
        readTranscript: async () => null,
        listModels: async () => [],
        listPresets: async () => [],
      },
      getSettings: () => ({ channels: { maxChars: 2000, paused: false } }),
      channelSend: { sendMedia: async () => ({ ok: true, channelId: 'wechat-claw' }) },
      channelPathGuard: filePath => {
        const result = validateOutboundPath(filePath, { riaRoot, channelId: 'wechat-claw', now: () => now })
        return result.ok ? { ok: true } : { ok: false, reason: result.reason }
      },
      writeAudit: () => { writeAuditCalls += 1 },
    })
    const sendTool = tools.find(tool => tool.name === 'ria_channel_send')
    assert.ok(sendTool)
    const denied = await sendTool.execute({ filePath: envFile }, {})
    assert.equal(denied.ok, false)
    assert.equal(writeAuditCalls, 0, 'tool must not write a second audit record')
    const after = readDailyLogsSync(riaRoot, 'audit', utcDate(now))
      .filter(entry => entry.event === 'channel.send_denied').length
    assert.equal(after, before + 1)
  }

  console.log('31-channels-security-and-queue ok')
} finally {
  rmSync(root, { recursive: true, force: true })
}
