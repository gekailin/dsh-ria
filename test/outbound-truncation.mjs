import assert from 'node:assert/strict'
import { CHANNEL_NOTICE_MAX_CHARS, CHANNEL_TRUNCATION_HINT, boundChannelText } from '../lib/core/notifications.mjs'
import { Outbound } from '../lib/channels/shared/outbound.mjs'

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

// 7. The Claw/QQ outbound queue applies the same bound before chunking.
{
  const sent = []
  const outbound = new Outbound({ send: async text => { sent.push(text); return 'ok' }, prefix: '', gapMs: 0 })
  await outbound.enqueue('长'.repeat(4000), { kind: 'assistant' })
  assert.equal(sent.length, 1, 'bounded text fits in one chunk')
  assert.ok(limitOf(sent[0]) <= CHANNEL_NOTICE_MAX_CHARS, 'delivered text respects the budget: ' + limitOf(sent[0]))
  assert.ok(sent[0].endsWith(HINT), 'the phone copy says it was truncated')
  assert.equal(sent[0].includes('长'.repeat(600)), false)
}

// 8. Nothing changes when the message already fits.
{
  const sent = []
  const outbound = new Outbound({ send: async text => { sent.push(text); return 'ok' }, prefix: '', gapMs: 0 })
  await outbound.enqueue('ticket_abc done · 完成', { kind: 'notice' })
  assert.deepEqual(sent, ['🔔 ticket_abc done · 完成'], 'a fitting notice is delivered verbatim (with its prefix)')
}

console.log('outbound truncation ok')
