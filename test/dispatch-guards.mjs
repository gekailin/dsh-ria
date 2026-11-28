import assert from 'node:assert/strict'
import { createFixture } from './support/ria-fixture.mjs'

// Batch B item 1+2: dispatch must not bypass dependsOn, and it must not send a
// prompt after the ticket was cancelled or re-dispatched.

const mkTicket = (fixture, patch) => fixture.service.store.addTicket({
  goal: 'dispatch guard ticket', acceptance: 'done', executor: 'session-guard', ...patch,
})

// dependsOn is a hard gate: an unfinished upstream blocks dispatch entirely.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    const upstream = mkTicket(fixture, { status: 'working', goal: 'upstream' })
    const downstream = mkTicket(fixture, { status: 'open', executor: undefined, dependsOn: [upstream.ticketId] })
    const blocked = controller.dispatchDependencyBlock(fixture.service.tickets.ticket(downstream.ticketId))
    assert.ok(blocked, 'an unfinished dependency blocks dispatch')
    assert.equal(blocked.code, 'dependency_pending')
    assert.equal(blocked.ok, false)
    assert.deepEqual(blocked.blockedBy, [{ ticketId: upstream.ticketId, status: 'working' }])
    assert.match(blocked.message, /上游依赖未完成/)
    assert.equal(fixture.service.tickets.ticket(downstream.ticketId).status, 'open', 'the ticket stays open')

    // No attempt was written and no prompt was sent.
    const fresh = fixture.service.tickets.ticket(downstream.ticketId)
    assert.equal(Boolean(fresh.attempt && fresh.attempt.lastRequestId), false, 'no dispatch attempt is recorded')
    assert.equal(fixture.prompts.length, 0, 'nothing was prompted')
  } finally { fixture.cleanup() }
}

// Once the upstream is done the gate opens; follows never blocks.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    const upstream = mkTicket(fixture, { status: 'done', goal: 'upstream' })
    const downstream = mkTicket(fixture, { status: 'open', dependsOn: [upstream.ticketId] })
    assert.equal(controller.dispatchDependencyBlock(fixture.service.tickets.ticket(downstream.ticketId)), null, 'upstream done -> dispatchable')

    const followed = mkTicket(fixture, { status: 'open', follows: [upstream.ticketId] })
    assert.equal(controller.dispatchDependencyBlock(fixture.service.tickets.ticket(followed.ticketId)), null, 'follows is not a dependency')

    const noDeps = mkTicket(fixture, { status: 'open' })
    assert.equal(controller.dispatchDependencyBlock(fixture.service.tickets.ticket(noDeps.ticketId)), null, 'no dependsOn -> dispatchable')

    // dispatchTicket returns dependency_pending without parking the ticket as a
    // dispatch failure (it must stay open, not blocked(environment)).
    const blockedTicket = mkTicket(fixture, { status: 'open', dependsOn: [mkTicket(fixture, { status: 'working' }).ticketId] })
    const result = await controller.dispatchTicket(blockedTicket.ticketId, '')
    assert.equal(result.code, 'dependency_pending')
    const after = fixture.service.tickets.ticket(blockedTicket.ticketId)
    assert.equal(after.status, 'open', 'dependency_pending never parks the ticket')
    assert.equal(fixture.prompts.length, 0)
  } finally { fixture.cleanup() }
}

// Item 1: a cancel that lands between the attempt write and the send must stop
// the dispatch before the prompt.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    const chat = controller.state.chatSessionId
    const ticket = mkTicket(fixture, { status: 'working', goal: 'cancel race', executor: 'session-guard' })
    // The ticket is re-dispatched (requestId changes) right before the prompt.
    const changed = controller.dispatchTargetUnchanged(ticket.ticketId, 'req_stale')
    assert.equal(changed, false, 'a mismatched requestId is no longer the target')

    // And a cancelled ticket is never a valid dispatch target.
    fixture.service.store.transitionTicket(ticket.ticketId, 'cancelled', { actor: 'user', reason: 'user stopped it' })
    assert.equal(controller.dispatchTargetUnchanged(ticket.ticketId, ticket.attempt.lastRequestId), false, 'cancelled tickets are not dispatchable')
    assert.equal(chat.length > 0, true)
  } finally { fixture.cleanup() }
}

// The queue-ready notice must name the current tool, not the deleted one.
{
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../lib/outbox/pump.mjs', import.meta.url), 'utf8')
  assert.ok(source.includes('用 ria_chat_request 派发并带上 queueToken'), 'the queue notice names ria_chat_request')
  assert.equal(source.includes('用 ria_request 派发'), false, 'the deleted ria_request tool is gone from the notice')
}

console.log('dispatch guards ok')
