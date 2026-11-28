import assert from 'node:assert/strict'
import { installChannelBridge } from '../lib/channels/channel-bridge.mjs'
import { WECHAT_ASSISTANT_NOTE_KIND } from '../lib/outbox.mjs'

// Minimal outbox seam: only the methods collapseAssistantBacklog uses. The test
// deliberately does not copy Outbox internals; it asserts the public outcome.
function makeHost(entries) {
  const store = {
    entries: entries.map(entry => ({ ...entry })),
    all() { return this.entries.map(entry => ({ ...entry })) },
    removeWhere(predicate) {
      const before = this.entries.length
      this.entries = this.entries.filter(entry => !predicate(entry))
      return before - this.entries.length
    },
    enqueue({ kind, payload }) {
      const entry = {
        id: 'outbox_summary_' + this.entries.length,
        kind,
        status: 'pending',
        attempts: 0,
        createdAt: 10_000 + this.entries.length,
        eventAt: 10_000 + this.entries.length,
        payload,
      }
      this.entries.push(entry)
      return { entry, created: true }
    },
  }
  class Host {}
  installChannelBridge(Host)
  const host = new Host()
  host.outbox = store
  host.log = () => {}
  return { host, store }
}

const note = (id, status, createdAt, attempts = 0) => ({
  id,
  key: 'wechat_assistant_note:' + id,
  kind: WECHAT_ASSISTANT_NOTE_KIND,
  status,
  attempts,
  createdAt,
  eventAt: createdAt,
  due: createdAt,
  payload: { text: id, reason: 'assistant' },
})

// A. Mixed backlog: 5 pending + 5 failed + 2 delivered.
{
  const delivered = [note('d1', 'delivered', 1), note('d2', 'delivered', 2)]
  const entries = [
    ...Array.from({ length: 5 }, (_, i) => note('p' + i, 'pending', 10 + i)),
    ...Array.from({ length: 5 }, (_, i) => note('f' + i, 'failed', 20 + i, 6)),
    ...delivered,
  ]
  const { host, store } = makeHost(entries)
  const beforeDelivered = store.entries.filter(entry => entry.status === 'delivered').map(entry => ({ ...entry }))
  const removed = host.collapseAssistantBacklog(5)
  assert.equal(removed, 5, 'five oldest undelivered entries must be folded')
  const remaining = store.entries.filter(entry => entry.status !== 'delivered')
  assert.ok(remaining.length <= 6, 'undelivered backlog must be <= 5 originals + 1 summary, got ' + remaining.length)
  assert.ok(remaining.some(entry => entry.payload && entry.payload.reason === 'summary'), 'one summary must be enqueued')
  assert.equal(remaining.filter(entry => entry.payload && entry.payload.reason !== 'summary').length, 5)
  const afterDelivered = store.entries.filter(entry => entry.status === 'delivered').map(entry => ({ ...entry }))
  assert.deepEqual(afterDelivered, beforeDelivered, 'delivered entries must not be modified')
}

// B. Normal, no backlog: one to three pending notes are untouched.
{
  const entries = [note('p1', 'pending', 10), note('p2', 'pending', 11), note('p3', 'pending', 12)]
  const { host, store } = makeHost(entries)
  const before = store.entries.map(entry => ({ ...entry }))
  assert.equal(host.collapseAssistantBacklog(5), 0)
  assert.deepEqual(store.entries, before)
  assert.ok(!store.entries.some(entry => entry.payload && entry.payload.reason === 'summary'))
}

// C. All delivered: no folding and no summary.
{
  const entries = [note('d1', 'delivered', 1), note('d2', 'delivered', 2)]
  const { host, store } = makeHost(entries)
  const before = store.entries.map(entry => ({ ...entry }))
  assert.equal(host.collapseAssistantBacklog(5), 0)
  assert.deepEqual(store.entries, before)
}

console.log('claw backlog collapse ok')
