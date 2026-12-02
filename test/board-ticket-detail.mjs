import assert from 'node:assert/strict'
import { createFixture } from './support/ria-fixture.mjs'

// The detail endpoint must return the full normalized ticket, not the lean
// board projection: the dialog renders every field from this payload.
const sessionEvents = {}
const fixture = await createFixture({ state: true, sessionEvents })
try {
  const goal = '# 目标\n\n- 步骤一\n- 步骤二'
  const acceptance = '| 项 | 值 |\n| --- | --- |\n| 测试 | 通过 |'
  const ticket = fixture.service.store.addTicket({
    goal,
    acceptance,
    status: 'open',
    executor: 'self',
    checklist: [{ text: 'step one', done: false }],
  })
  const detail = await fixture.service.boardTicketDetail(ticket.ticketId)
  assert.equal(detail.ok, true)
  assert.ok(detail.ticket && typeof detail.ticket === 'object', 'full ticket is returned')
  assert.equal(detail.ticket.goal, goal, 'goal is not truncated')
  assert.equal(detail.ticket.acceptance, acceptance, 'acceptance is not truncated')
  for (const key of ['ticketId', 'status', 'executor', 'waitingOn', 'origin', 'history', 'dependsOn', 'checklist', 'revision', 'createdAt', 'updatedAt', 'closedAt']) {
    assert.ok(Object.hasOwn(detail.ticket, key), 'ticket field missing: ' + key)
  }
  assert.equal(detail.ticket.checklist.length, 1)
  assert.equal(detail.resolution, null)

  const missing = await fixture.service.boardTicketDetail('ticket-does-not-exist')
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'ticket_missing')

  // Executor turn binding: boardTicketDetail prefers the ticket's own turn over a newer session turn.
  const ex = (await fixture.service.controller.ensureExecutor('global')).sessionId
  const failedTicket = fixture.service.store.addTicket({
    goal: 'run migration',
    status: 'working',
    executor: ex,
    attempt: { lastRequestId: 'req_mig_1', turn: 1 },
  })
  fixture.service.store.transitionTicket(failedTicket.ticketId, 'failed', {
    actor: 'executor',
    executor: ex,
    failure: { code: 'executor_failed', message: 'migration failed', at: Date.now() },
    lastExecutorTurn: { turn: 1, at: Date.now() },
    reason: 'migration failed',
  })
  sessionEvents[ex] = [
    { type: 'event', event: { type: 'assistant/message', at: 1000, data: { turn: 1, message: { content: [{ type: 'text', text: '迁移失败：表 users 不存在' }] } } } },
    { type: 'event', event: { type: 'turn/end', at: 1001, data: { turn: 1, reason: { kind: 'completed' } } } },
    { type: 'event', event: { type: 'assistant/message', at: 2000, data: { turn: 2, message: { content: [{ type: 'text', text: '另一张工单的回复' }] } } } },
    { type: 'event', event: { type: 'turn/end', at: 2001, data: { turn: 2, reason: { kind: 'completed' } } } },
  ]
  const failedDetail = await fixture.service.boardTicketDetail(failedTicket.ticketId)
  assert.equal(failedDetail.ok, true)
  assert.equal(failedDetail.lastResult.turn, 1)
  assert.equal(failedDetail.lastResult.text, '迁移失败：表 users 不存在')

  console.log('board ticket detail ok')
} finally {
  fixture.cleanup()
}
