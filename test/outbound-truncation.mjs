import assert from 'node:assert/strict'
import { CHANNEL_NOTICE_MAX_CHARS, CHANNEL_TRUNCATION_HINT, boundChannelText } from '../dist/core/notifications.js'
import { Outbound } from '../dist/channels/shared/outbound.js'

// The outbound boundary bounds every channel message. These cases pin the
// policy: 600 characters, keep the head, add one hint, never break a code block
// / table row / ticket id.

const HINT = CHANNEL_TRUNCATION_HINT
const limitOf = text => [...text].length

// 1. A short message is delivered untouched (no hint, no rewrite).
{
  const short = '好的，已完成。'
  assert.equal(boundChannelText(short), short)
  assert.equal(boundChannelText(short).includes(HINT), false)
}

// 2. A long message keeps its head and carries exactly one hint.
{
  const long = '长'.repeat(3000)
  const out = boundChannelText(long)
  assert.ok(limitOf(out) <= CHANNEL_NOTICE_MAX_CHARS, 'bounded to the channel budget: ' + limitOf(out))
  assert.ok(out.endsWith(HINT), 'ends with the truncation hint')
  assert.ok(out.startsWith('长'.repeat(400)), 'keeps a readable head')
  assert.equal(out.split(HINT).length, 2, 'exactly one hint')
}

// 3. maxChars = 0 disables the bound (existing opt-out semantics).
{
  const long = 'x'.repeat(1200)
  assert.equal(boundChannelText(long, 0), long)
}

// 4. A cut inside a fenced code block falls back to before the fence.
{
  const text = '前文说明\n\n```js\n' + 'const a = 1\n'.repeat(200) + '```\n\n后文'
  const out = boundChannelText(text)
  assert.ok(out.startsWith('前文说明'), 'keeps the prose head')
  assert.equal((out.match(/^```/gm) || []).length % 2, 0, 'no unclosed fence: ' + out.slice(0, 120))
  assert.equal(out.includes('const a = 1'), false, 'the unfinished block is dropped, not half-kept')
}

// 5. A cut inside a table keeps whole rows only.
{
  const rows = Array.from({ length: 120 }, (_, i) => '| 行' + i + ' | 值' + i + ' |').join('\n')
  const text = '| 列A | 列B |\n| --- | --- |\n' + rows
  const out = boundChannelText(text)
  const body = out.slice(0, out.length - [...HINT].length)
  const lines = body.split('\n')
  assert.ok(lines.length > 2, 'keeps table rows')
  for (const line of lines) assert.ok(line.startsWith('|') && line.endsWith('|'), 'no half row: ' + JSON.stringify(line))
}

// 6. A complete ticket id is never cut in half.
{
  const text = 'x'.repeat(570) + 'ticket_abcdef12_3456789012' + ' 后面的说明'
  const out = boundChannelText(text)
  const body = out.slice(0, out.length - [...HINT].length)
  assert.equal(/ticket_[0-9a-z_]*$/.test(body), false, 'no dangling ticket id fragment: ' + JSON.stringify(body.slice(-40)))
  assert.equal(body.includes('ticket_abc'), false, 'the partial token is dropped entirely')
}

// 7. The outbound queue itself does NOT truncate: an ordinary 2000-character
//    assistant reply is delivered verbatim (only segmented, never shortened).
{
  const sent = []
  const outbound = new Outbound({ send: async text => { sent.push(text); return 'ok' }, prefix: '', gapMs: 0 })
  const reply = ('正常回复内容' + '，细节').repeat(300) // ~2000 chars
  assert.ok(limitOf(reply) >= 2000)
  await outbound.enqueue(reply, { kind: 'assistant' })
  const delivered = sent.join('')
  assert.equal(limitOf(delivered), limitOf(reply), 'outbound must not shorten an ordinary reply')
  assert.equal(delivered, reply, 'content is byte-identical')
  assert.equal(delivered.includes(HINT), false, 'no truncation hint on a normal reply')
}

// 8. The only truncating delivery path is the co-managed relay notice: its Claw
//    copy is bounded, while the same turn's ordinary reply above is not.
{
  const { createFixture } = await import('./support/ria-fixture.mjs')
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    const watch = { watchId: 'watch-bound-trunc', sessionId: 'session-bound-trunc', titleSnapshot: 'Rebuild' }
    const body = '众源重建的结论：\n' + '细节很多。'.repeat(400) // ~2000 chars
    await controller.sendWatchRelay(watch, body, { riaTaskTurn: true })
    const relayed = controller.watchRelayLog.at(-1).text
    const head = '【协管·Rebuild】\n'
    assert.ok(relayed.startsWith(head), 'keeps the co-managed heading')
    const copy = relayed.slice(head.length)
    assert.ok(limitOf(copy) <= CHANNEL_NOTICE_MAX_CHARS, 'relay copy is bounded: ' + limitOf(copy))
    assert.ok(copy.endsWith(HINT), 'relay copy carries the truncation hint')
    assert.ok(limitOf(copy) < limitOf(body), 'the relay copy is shorter than the raw body')
  } finally {
    fixture.cleanup()
  }
}

// 9. Nothing changes when the message already fits.
{
  const sent = []
  const outbound = new Outbound({ send: async text => { sent.push(text); return 'ok' }, prefix: '', gapMs: 0 })
  await outbound.enqueue('ticket_abc done · 完成', { kind: 'notice' })
  assert.deepEqual(sent, ['🔔 ticket_abc done · 完成'], 'a fitting notice is delivered verbatim (with its prefix)')
}

console.log('outbound truncation ok')
