import assert from 'node:assert/strict'
import { createFixture } from './support/ria-fixture.mjs'

// Regression: a noWorkOrder ticket observes a turn the user already started, so
// there is no dispatch to confirm. Before this fix the missing
// attempt.confirmedAt made reconcileDispatchConfirmations() park a running
// ticket as blocked(waitingOn=environment, failure.code=dispatch_unconfirmed)
// 60 seconds after creation, and the ticket could not finish on its own.

const settle = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms))
const SID = 'session-observed-dispatch'

const makeFixture = async ({ running = true } = {}) => {
  const replies = { classify: JSON.stringify({ isTask: true, goal: '修复登录超时', reason: '明确任务' }), verdict: null }
  const fixture = await createFixture({
    stateDefault: true,
    extraSessions: [{ sessionId: SID, running, blank: false, updatedAt: 1, cwd: '/work/demo', projections: { values: { title: 'Demo' } } }],
    llmReply: request => {
      const system = String(request && request.system || '')
      if (system.includes('任务识别器')) return replies.classify
      if (system.includes('结单裁决器')) return replies.verdict
      return JSON.stringify({ action: 'block', block: { reason: 'unused' } })
    },
  })
  const chat = fixture.service.controller.state.chatSessionId
  await fixture.service.ensure()
  const added = await fixture.callAs(chat, 'ria_chat_co_manage', { action: 'add', sessionId: SID, cwd: '/work/demo', allowDispatch: false })
  assert.equal(added.ok, true, JSON.stringify(added))
  const origEvents = fixture.ctx.sessionController.events.bind(fixture.ctx.sessionController)
  let reply = null
  fixture.ctx.sessionController.events = async request => {
    const id = request && request.address ? String(request.address.sessionId) : ''
    if (id === SID && reply) {
      return {
        records: [{ type: 'event', event: { type: 'assistant/message', seq: 20, at: Date.now(), data: { turn: reply.turn, message: { content: [{ type: 'text', text: reply.text }] } } } }],
        hasMore: false,
        cursor: 20,
      }
    }
    return await origEvents(request)
  }
  return { fixture, replies, setReply: value => { reply = value } }
}

const observe = (fixture, seq, text = '帮我查一下登录超时并修掉') => fixture.service.onSessionEvent(
  { header: { id: SID } },
  { type: 'user/message', seq, time: Date.now(), data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } },
)

const onlyTicket = fixture => {
  const tickets = fixture.service.store.tickets()
  assert.equal(tickets.length, 1, 'exactly one observed ticket')
  return tickets[0]
}

const expireAttempt = (fixture, ticketId) => {
  const ticket = fixture.service.store.ticket(ticketId)
  ticket.attempt.startedAt = Date.now() - 61_000
  fixture.service.store.save()
  return ticket
}

// T1: created while the executor is running -> confirmed at creation, never
// dispatch_unconfirmed, and the normal turn/end settles it.
{
  const { fixture, replies, setReply } = await makeFixture({ running: true })
  try {
    fixture.setRunning(SID, true)
    observe(fixture, 1)
    await settle()
    const ticket = onlyTicket(fixture)
    assert.equal(ticket.noWorkOrder, true)
    assert.equal(typeof ticket.attempt.confirmedAt, 'number', 'a noWorkOrder ticket is confirmed at creation')

    expireAttempt(fixture, ticket.ticketId)
    assert.equal(fixture.service.reconcileDispatchConfirmations('test'), 0, 'reconcile must not park a running noWorkOrder ticket')
    assert.equal(fixture.service.store.ticket(ticket.ticketId).status, 'working')
    assert.notEqual((fixture.service.store.ticket(ticket.ticketId).failure || {}).code, 'dispatch_unconfirmed')

    setReply({ turn: 1, text: '已修复登录超时，单测通过。' })
    replies.verdict = JSON.stringify({ verdict: 'done', consistent: true, question: '', reason: '已完成' })
    const settled = await fixture.service.controller.settleTicketFromExecutorEvent(SID, {
      type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } },
    })
    assert.equal(settled.status, 'done')
    assert.equal(fixture.service.store.ticket(ticket.ticketId).status, 'done')
  } finally {
    fixture.cleanup()
  }
}

// T2: the classifier outlived a short turn (executor already idle at creation)
// -> settle from that turn's reply immediately instead of leaving it in working.
{
  const { fixture, replies, setReply } = await makeFixture({ running: true })
  try {
    fixture.setRunning(SID, false)
    // Even when Chat's currentRiaTurn is undefined (the normal real-world case
    // when a user types directly in a co-managed session), the late settle must
    // bind via the triggering user/message seq and read only that turn's reply.
    fixture.service.currentRiaTurn = undefined
    setReply({ turn: 1, text: '已经处理好了，结论如下。' })
    replies.verdict = JSON.stringify({ verdict: 'done', consistent: true, question: '', reason: '已完成' })
    const calls = []
    const original = fixture.service.controller.settleCompletedTurnFallback.bind(fixture.service.controller)
    fixture.service.controller.settleCompletedTurnFallback = async (ticket, sessionId, turn, opts) => {
      calls.push({ ticketId: ticket.ticketId, sessionId, turn, opts })
      return await original(ticket, sessionId, turn, opts)
    }
    observe(fixture, 2)
    await settle(80)
    const ticket = onlyTicket(fixture)
    assert.equal(calls.length, 1, 'an idle creation settles immediately')
    assert.equal(calls[0].sessionId, SID)
    assert.equal(calls[0].ticketId, ticket.ticketId)
    assert.equal(calls[0].opts && calls[0].opts.afterSeq, 2, 'late settle scopes by triggering seq')
    assert.equal(fixture.service.store.ticket(ticket.ticketId).status, 'done', 'the ticket must not hang in working')
  } finally {
    fixture.cleanup()
  }
}

// T3: the startup/periodic reconcile sweep skips historical noWorkOrder tickets
// even when their attempt looks expired and unconfirmed.
{
  const { fixture } = await makeFixture({ running: true })
  try {
    fixture.setRunning(SID, true)
    observe(fixture, 3)
    await settle()
    const ticket = onlyTicket(fixture)
    // Simulate a ticket written by an older build: no confirmedAt at all.
    const stored = fixture.service.store.ticket(ticket.ticketId)
    delete stored.attempt.confirmedAt
    stored.attempt.startedAt = Date.now() - 120_000
    fixture.service.store.save()

    assert.equal(fixture.service.reconcileDispatchConfirmations('startup'), 0, 'startup sweep skips noWorkOrder')
    const after = fixture.service.store.ticket(ticket.ticketId)
    assert.equal(after.status, 'working', 'status is unchanged by the sweep')
    assert.notEqual(after.waitingOn, 'environment', 'the sweep must not park it on the environment')
    assert.notEqual((after.failure || {}).code, 'dispatch_unconfirmed')
  } finally {
    fixture.cleanup()
  }
}

// T4: queued > 0 with running = false is "not picked up yet", not "finished":
// the ticket is confirmed but must not be settled from a missing reply.
{
  const { fixture } = await makeFixture({ running: true })
  try {
    fixture.setRunning(SID, false)
    const busyCalls = []
    fixture.service.executorBusy = async sessionId => {
      busyCalls.push(sessionId)
      return { running: false, busy: true, queued: 2 }
    }
    const calls = []
    fixture.service.controller.settleCompletedTurnFallback = async () => { calls.push(1) }
    observe(fixture, 4)
    await settle()
    const ticket = onlyTicket(fixture)
    assert.equal(busyCalls.length >= 1, true, 'busy state is probed at creation')
    assert.equal(typeof ticket.attempt.confirmedAt, 'number', 'a queued observation is confirmed')
    assert.equal(calls.length, 0, 'a queued turn is not settled early')
    assert.equal(fixture.service.store.ticket(ticket.ticketId).status, 'working')
  } finally {
    fixture.cleanup()
  }
}

console.log('observed ticket dispatch ok')
