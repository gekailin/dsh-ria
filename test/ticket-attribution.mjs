import assert from 'node:assert/strict'
import { createFixture } from './support/ria-fixture.mjs'

// Batch B item 3: a report is settlement evidence only for the dispatch attempt
// it was written for. Item 4: a late noWorkOrder settle must bind its turn.

// 3a. The host binds requestId when a report is recorded.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    const ticket = fixture.service.store.addTicket({
      status: 'working', executor: 'session-attr', goal: 'attr',
      attempt: { count: 2, lastRequestId: 'req_new', startedAt: Date.now(), legacy: false },
    })
    controller.state.addExecutor('session-attr', { kind: 'managed', status: 'working', currentTicketId: ticket.ticketId, lastUsedAt: Date.now() })
    const result = await controller.executorReport({
      ticketId: ticket.ticketId, status: 'progress', summary: 'working on it',
    }, { agent: { id: 'session-attr' } })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.report.requestId, 'req_new', 'the host binds the current attempt requestId')
  } finally { fixture.cleanup() }
}

// 3b. An older attempt's done report cannot settle the current attempt, while
//     the same report stays readable for display.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    const ticket = fixture.service.store.addTicket({ status: 'working', executor: 'session-attr', goal: 'attr' })
    fixture.service.store.updateTicket(ticket.ticketId, {
      attempt: { count: 2, lastRequestId: 'req_new', startedAt: Date.now(), legacy: false },
    })
    const at = Date.now()
    controller.state.addReport({ reportId: 'r_old', ticketId: ticket.ticketId, executorId: 'session-attr', status: 'done', summary: 'old attempt', evidence: ['x'], at, requestId: 'req_old' })
    controller.state.addReport({ reportId: 'r_legacy', ticketId: ticket.ticketId, executorId: 'session-attr', status: 'done', summary: 'legacy unattributed', evidence: ['x'], at: at + 1 })

    const scoped = controller.latestExecutorReport(ticket.ticketId, 'session-attr', { terminalOnly: true, requestId: 'req_new' })
    assert.equal(scoped, null, 'other attempts and unattributable reports are not settlement evidence')

    const unbound = controller.latestExecutorReport(ticket.ticketId, 'session-attr', { terminalOnly: true })
    assert.equal(unbound.reportId, 'r_legacy', 'without a scope the newest report is still readable')
    const all = controller.state.reportsFor(ticket.ticketId, 100)
    assert.equal(all.length, 2, 'historical reports remain queryable')

    // A report bound to the current attempt IS evidence.
    controller.state.addReport({ reportId: 'r_new', ticketId: ticket.ticketId, executorId: 'session-attr', status: 'done', summary: 'new attempt', evidence: ['y'], at: at + 2, requestId: 'req_new' })
    const current = controller.latestExecutorReport(ticket.ticketId, 'session-attr', { terminalOnly: true, requestId: 'req_new' })
    assert.equal(current.reportId, 'r_new')
  } finally { fixture.cleanup() }
}

// 4. The final assistant text of a turn is bound to that turn: a late settle
//    cannot read the previous turn's prose.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    const sid = 'session-turn-bind'
    fixture.ctx.sessionController.state = async () => ({ cursor: 10, running: false, queue: [], pendingInput: null })
    fixture.ctx.sessionController.events = async () => ({
      records: [
        { type: 'event', event: { type: 'assistant/message', seq: 1, data: { turn: 1, message: { content: [{ type: 'text', text: '第一轮的回复' }] } } } },
        { type: 'event', event: { type: 'assistant/message', seq: 2, data: { turn: 2, message: { content: [{ type: 'text', text: '第二轮的回复' }] } } } },
      ],
      hasMore: false,
      cursor: 2,
    })
    assert.equal(await controller.finalAssistantTextForTurn(sid, 2), '第二轮的回复')
    assert.equal(await controller.finalAssistantTextForTurn(sid, 1), '第一轮的回复')
    assert.equal(await controller.finalAssistantTextForTurn(sid, 99), '', 'an unknown turn never falls back to the session tail')

    // When turn is null but afterSeq is provided, only prose after the
    // triggering user/message and before the next user/message is returned.
    fixture.ctx.sessionController.events = async () => ({
      records: [
        { type: 'event', event: { type: 'assistant/message', seq: 10, data: { turn: 1, message: { content: [{ type: 'text', text: '上一轮的无关回复' }] } } } },
        { type: 'event', event: { type: 'user/message', seq: 20, data: { content: [{ type: 'text', text: '本轮触发消息' }] } } },
        { type: 'event', event: { type: 'user/message', seq: 30, data: { content: [{ type: 'text', text: '下一轮消息' }] } } },
        { type: 'event', event: { type: 'assistant/message', seq: 35, data: { turn: 3, message: { content: [{ type: 'text', text: '下一轮回复' }] } } } },
      ],
      hasMore: false,
      cursor: 35,
    })
    assert.equal(await controller.finalAssistantTextForTurn(sid, null, { afterSeq: 20 }), '', 'empty turn after seq=20 must not read seq=10 or seq=35')
  } finally { fixture.cleanup() }
}

console.log('ticket attribution ok')
