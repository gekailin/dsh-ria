import assert from 'node:assert/strict'
import { isClaimed, runningPhase, validateTicketInvariants } from '../../dist/index.js'

export function assertSystemInvariants(runtime, storage) {
  assert.equal(storage.verifyLogProjections(), true, 'ticket/cognition log projections must match replay')
  const tickets = storage.listTickets()
  const ticketsById = new Map(tickets.map(ticket => [ticket.ticketId, ticket]))
  for (const ticket of tickets) {
    validateTicketInvariants(ticket)
    if (ticket.executorId !== null) {
      const exec = storage.getExecutor(ticket.executorId)
      assert.ok(exec, `ticket ${ticket.ticketId} references a missing executor ${ticket.executorId}`)
    }
    if (ticket.status !== 'running') {
      assert.equal(ticket.pendingMessageIds.length, 0, `non-running ticket ${ticket.ticketId} has pendingMessageIds`)
      assert.equal(ticket.backgroundWorkIds.length, 0, `non-running ticket ${ticket.ticketId} has backgroundWorkIds`)
      assert.equal(runningPhase(ticket, false), null, `non-running ticket ${ticket.ticketId} must have null runningPhase`)
    } else {
      assert.notEqual(runningPhase(ticket, runtime.engine.hasActiveVerdict(ticket.ticketId)), null)
    }
    if (ticket.status === 'done') assert.ok(ticket.finishedAt !== null, `done ticket ${ticket.ticketId} lacks finishedAt`)
  }

  const executors = storage.listExecutors()
  for (const executor of executors) {
    assert.ok(executor.lastObservedSeq >= 0, `executor ${executor.executorId} lastObservedSeq must be non-negative`)
    const running = tickets.filter(ticket => ticket.status === 'running' && ticket.executorId === executor.executorId)
    assert.ok(running.length <= 1, `executor ${executor.executorId} must have at most one running ticket, got ${running.length}`)
    if (running.length > 0) {
      assert.equal(
        runtime.observed.hasSlot(executor.executorId),
        false,
        `executor ${executor.executorId} cannot hold both a running ticket and an active observedSlot`,
      )
    }
    const openQueue = tickets
      .filter(ticket => ticket.status === 'open' && ticket.executorId === executor.executorId)
      .sort((left, right) => left.createdAt - right.createdAt)
    for (let index = 1; index < openQueue.length; index += 1) {
      assert.ok(openQueue[index - 1].createdAt <= openQueue[index].createdAt, 'open queue must be ordered by createdAt')
    }
  }

  for (const view of runtime.engine.activeVerdictViews()) {
    const ticket = ticketsById.get(view.ticketId)
    assert.ok(ticket, `activeVerdict references missing ticket ${view.ticketId}`)
    assert.equal(ticket.status, 'running', `activeVerdict ticket ${view.ticketId} must be running`)
    assert.equal(ticket.executorId, view.executorId, `activeVerdict executor mismatch on ${view.ticketId}`)
    assert.equal(isClaimed(ticket), true, `activeVerdict ticket ${view.ticketId} must be claimed`)
  }

  for (const row of storage.listContinuedQuestions()) {
    if (row.ticketId !== null) {
      const ticket = ticketsById.get(row.ticketId)
      assert.ok(ticket, `continued question ${row.callId} references a missing ticket ${row.ticketId}`)
      assert.equal(
        ticket.status === 'done' || ticket.status === 'failed' || ticket.status === 'cancelled',
        false,
        `terminal ticket ${row.ticketId} must not retain continued question ${row.callId}`,
      )
    }
  }

  for (const pending of storage.listPendingDispatches()) {
    const ticket = ticketsById.get(pending.ticketId)
    assert.ok(ticket, `pending dispatch ${pending.ticketId} references a missing ticket`)
    assert.ok(ticket.status === 'open' || ticket.status === 'running', `pending dispatch ${pending.ticketId} must be open or running`)
    assert.ok(storage.getExecutor(pending.executorId), `pending dispatch ${pending.ticketId} references a missing executor ${pending.executorId}`)
    assert.doesNotThrow(() => JSON.parse(pending.payloadJson), `pending dispatch ${pending.ticketId} must contain valid payloadJson`)
  }
}
