import assert from 'node:assert/strict'
import { createFixture } from './support/ria-fixture.mjs'

async function setup() {
  const fixture = await createFixture({ state: true })
  const chat = fixture.service.controller.state.chatSessionId
  return { fixture, chat }
}

async function planned(fixture, chat, goal = 'retryable work') {
  const made = await fixture.callAs(chat, 'ria_chat_request', { goal })
  assert.equal(made.ok, true, JSON.stringify(made))
  const advisor = fixture.service.controller.advisor('global').sessionId
  const plan = await fixture.callAs(advisor, 'ria_ticket_plan', { ticketId: made.ticketId, summary: 'execute the work order' })
  assert.equal(plan.ok, true, JSON.stringify(plan))
  const sent = await fixture.callAs(advisor, 'ria_ticket_dispatch', { ticketId: made.ticketId })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  return { ticketId: made.ticketId, executorId: sent.executorSessionId, advisor }
}

async function failTicket(fixture, executorId, ticketId, summary) {
  const report = await fixture.callAs(executorId, 'ria_executor_report', { ticketId, status: 'failed', summary })
  assert.equal(report.ok, true, JSON.stringify(report))
  assert.equal(fixture.service.store.ticket(ticketId).status, 'failed')
}

function promptsTo(fixture, sessionId, after) {
  return fixture.prompts.slice(after).filter(item => item.sessionId === sessionId)
}

// 1. failed retry re-dispatches through open -> working, bumps attempt, keeps
// the failure record, and never re-invokes the Advisor.
{
  const { fixture, chat } = await setup()
  try {
    const { ticketId, executorId, advisor } = await planned(fixture, chat)
    await failTicket(fixture, executorId, ticketId, 'provider quota exhausted')
    const ticket = fixture.service.store.ticket(ticketId)
    assert.equal(ticket.failures.length, 1, JSON.stringify(ticket.failures))
    assert.equal(ticket.failures[0].code, 'executor_failed')

    // No direct failed -> working edge exists.
    const direct = fixture.service.store.transitionTicket(ticketId, 'working', { executor: executorId })
    assert.equal(direct.ok, false)
    assert.equal(direct.code, 'invalid_transition')

    const advisorBefore = promptsTo(fixture, advisor, 0).length
    const before = fixture.prompts.length
    const resumed = await fixture.callAs(chat, 'ria_chat_resume', { ticketId, message: 'please continue' })
    assert.equal(resumed.ok, true, JSON.stringify(resumed))
    assert.equal(resumed.retried, true)
    assert.equal(resumed.status, 'working')
    assert.equal(resumed.attempt, 2)
    assert.equal(resumed.advisorReinvoked, false)
    const after = fixture.service.store.ticket(ticketId)
    assert.equal(after.status, 'working')
    assert.equal(after.attempt.count, 2)
    assert.equal(after.failures.length, 1, 'first failure must survive the retry')
    assert.equal(promptsTo(fixture, advisor, before).length, 0, 'retry must not call the Advisor')
    assert.equal(promptsTo(fixture, advisor, 0).length, advisorBefore)
    const sent = fixture.prompts.slice(before).find(item => item.sessionId === resumed.executorSessionId)
    assert.ok(sent, 'retry must prompt the Executor')
    assert.match(sent.content[0].text, /please continue/)
  } finally { fixture.cleanup() }
}

// 2. Progress is handed to the retried Executor so finished steps/files/commits
// are skipped, and the failure history keeps every record across retries.
{
  const { fixture, chat } = await setup()
  try {
    const { ticketId, executorId } = await planned(fixture, chat)
    fixture.service.store.updateTicket(ticketId, {
      progress: { completedSteps: ['step one'], files: ['lib/x.mjs'], commits: ['abc1234'] },
    })
    await failTicket(fixture, executorId, ticketId, 'first failure')
    const first = await fixture.callAs(chat, 'ria_chat_resume', { ticketId })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(first.progressSkipped, true)
    const firstPrompt = fixture.prompts.filter(item => item.sessionId === first.executorSessionId).pop()
    assert.match(firstPrompt.content[0].text, /\[已完成进度\]/)
    assert.match(firstPrompt.content[0].text, /lib\/x\.mjs/)
    assert.match(firstPrompt.content[0].text, /abc1234/)
    assert.match(firstPrompt.content[0].text, /step one/)

    await failTicket(fixture, first.executorSessionId, ticketId, 'second failure')
    const second = await fixture.callAs(chat, 'ria_chat_resume', { ticketId })
    assert.equal(second.ok, true, JSON.stringify(second))
    const ticket = fixture.service.store.ticket(ticketId)
    assert.equal(ticket.status, 'working')
    assert.equal(ticket.failures.length, 2, JSON.stringify(ticket.failures))
    assert.deepEqual(ticket.failures.map(item => item.attempt), [1, 2])
    assert.equal(ticket.attempt.count, 3)
  } finally { fixture.cleanup() }
}

// 3. Attempt limit turns the ticket into blocked(waitingOn=executor) instead of
// retrying forever.
{
  const { fixture, chat } = await setup()
  try {
    fixture.service.options.ticketMaxAttempts = 2
    const { ticketId, executorId } = await planned(fixture, chat)
    await failTicket(fixture, executorId, ticketId, 'first failure')
    const retried = await fixture.callAs(chat, 'ria_chat_resume', { ticketId })
    assert.equal(retried.ok, true, JSON.stringify(retried))
    await failTicket(fixture, retried.executorSessionId, ticketId, 'second failure')
    const limited = await fixture.callAs(chat, 'ria_chat_resume', { ticketId })
    assert.equal(limited.ok, false, JSON.stringify(limited))
    assert.equal(limited.code, 'retry_limit')
    assert.equal(limited.status, 'blocked')
    assert.equal(limited.waitingOn, 'executor')
    const ticket = fixture.service.store.ticket(ticketId)
    assert.equal(ticket.status, 'blocked')
    assert.equal(ticket.waitingOn, 'executor')
    assert.match(ticket.blockedReason, /上限/)
  } finally { fixture.cleanup() }
}

// 4. cancelled is terminal unless reopen:true, which records reopenedBy=user.
{
  const { fixture, chat } = await setup()
  try {
    const { ticketId } = await planned(fixture, chat)
    const stopped = await fixture.callAs(chat, 'ria_chat_stop_ticket', { ticketId, reason: 'user cancelled' })
    assert.equal(stopped.ok, true, JSON.stringify(stopped))
    assert.equal(fixture.service.store.ticket(ticketId).status, 'cancelled')
    const denied = await fixture.callAs(chat, 'ria_chat_resume', { ticketId })
    assert.equal(denied.ok, false, JSON.stringify(denied))
    assert.equal(denied.code, 'cancelled_requires_reopen')
    assert.equal(fixture.service.store.ticket(ticketId).status, 'cancelled')

    const reopened = await fixture.callAs(chat, 'ria_chat_resume', { ticketId, reopen: true })
    assert.equal(reopened.ok, true, JSON.stringify(reopened))
    assert.equal(reopened.reopenedBy, 'user')
    const ticket = fixture.service.store.ticket(ticketId)
    assert.equal(ticket.status, 'working')
    assert.equal(ticket.reopenedBy, 'user')
  } finally { fixture.cleanup() }
}

// 5. No usable Executor parks the retry as blocked(waitingOn=executor) instead
// of leaving it open.
{
  const { fixture, chat } = await setup()
  try {
    const { ticketId, executorId } = await planned(fixture, chat)
    await failTicket(fixture, executorId, ticketId, 'quota')
    const original = fixture.service.controller.dispatchTicket
    fixture.service.controller.dispatchTicket = async () => ({ ok: false, code: 'executor_unavailable', message: 'no idle executor' })
    try {
      const resumed = await fixture.callAs(chat, 'ria_chat_resume', { ticketId })
      assert.equal(resumed.ok, false, JSON.stringify(resumed))
      assert.equal(resumed.status, 'blocked')
      assert.equal(resumed.waitingOn, 'executor')
    } finally {
      fixture.service.controller.dispatchTicket = original
    }
    const ticket = fixture.service.store.ticket(ticketId)
    assert.equal(ticket.status, 'blocked')
    assert.equal(ticket.waitingOn, 'executor')
    assert.match(ticket.blockedReason, /no idle executor/)
  } finally { fixture.cleanup() }
}

// 6. A busy original Executor does not force affinity: the retry selects again.
{
  const { fixture, chat } = await setup()
  try {
    const { ticketId, executorId } = await planned(fixture, chat)
    await failTicket(fixture, executorId, ticketId, 'quota')
    fixture.service.controller.turnStartedAt.set(executorId, Date.now())
    fixture.service.controller.state.addExecutor(executorId, { status: 'working', currentTicketId: 'other-ticket' }, { trigger: 'test.busy' })
    const resumed = await fixture.callAs(chat, 'ria_chat_resume', { ticketId })
    assert.equal(resumed.ok, true, JSON.stringify(resumed))
    assert.notEqual(resumed.executorSessionId, executorId, 'busy original Executor must not be forced')
    assert.equal(fixture.service.store.ticket(ticketId).executor, resumed.executorSessionId)
  } finally { fixture.cleanup() }
}

// 7. blocked -> resume behaviour is unchanged (regression guard).
{
  const { fixture, chat } = await setup()
  try {
    const { ticketId, executorId } = await planned(fixture, chat)
    const blocked = await fixture.callAs(executorId, 'ria_executor_report', {
      ticketId, status: 'blocked', summary: 'need a decision', question: 'Markdown or PDF?',
    })
    assert.equal(blocked.ok, true)
    const before = fixture.prompts.length
    const resumed = await fixture.callAs(chat, 'ria_chat_resume', { ticketId, message: 'use Markdown' })
    assert.equal(resumed.ok, true, JSON.stringify(resumed))
    assert.equal(resumed.status, 'working')
    assert.equal(resumed.redispatch, true)
    assert.equal(fixture.service.store.ticket(ticketId).status, 'working')
    const sent = fixture.prompts.slice(before).find(item => item.sessionId === resumed.executorSessionId)
    assert.ok(sent)
    assert.match(sent.content[0].text, /use Markdown/)
  } finally { fixture.cleanup() }
}

console.log('ticket retry/resume ok')