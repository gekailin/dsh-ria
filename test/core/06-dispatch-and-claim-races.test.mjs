import assert from 'node:assert/strict'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'

const harnesses = []
function fresh() {
  const h = makeHarness()
  harnesses.push(h)
  const seeded = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-races' })
  return { h, executorId: seeded.executorId }
}

try {
  // pending_dispatches WAL is written before driver.dispatch and removed by the commit transaction.
  {
    const { h, executorId } = fresh()
    let sawPending = false
    const original = h.driver.dispatch.bind(h.driver)
    h.driver.dispatch = async (id, payload) => {
      const pending = h.storage.getPendingDispatch('T-wal')
      sawPending = pending !== null
        && pending.dispatchMessageId === payload.messageId
        && pending.executorId === id
      return original(id, payload)
    }
    await h.runtime.createTicket({
      ticketId: 'T-wal',
      goal: 'wal test',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-races',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    assert.equal(sawPending, true)
    assert.equal(h.storage.getPendingDispatch('T-wal'), null)
    assert.equal(h.storage.getTicket('T-wal').status, 'running')
    assert.equal(h.storage.getTicket('T-wal').pendingMessageIds.length, 1)
  }

  // A final commit failure compensates by canceling the delivered message and removing the WAL.
  {
    const { h, executorId } = fresh()
    const originalComplete = h.storage.completeDispatch.bind(h.storage)
    let failures = 0
    h.storage.completeDispatch = (...args) => {
      failures += 1
      throw new Error('simulated commit failure')
    }
    await h.runtime.createTicket({
      ticketId: 'T-commit-fail',
      goal: 'commit failure',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-races',
      preferredExecutorId: executorId,
    })
    h.storage.completeDispatch = originalComplete
    await h.runtime.drain()
    assert.equal(failures, 1)
    const ticket = h.storage.getTicket('T-commit-fail')
    assert.equal(ticket.status, 'open')
    assert.deepEqual(ticket.pendingMessageIds, [])
    assert.equal(h.storage.getPendingDispatch('T-commit-fail'), null)
    assert.equal(h.driver.getSession(executorId).inbox.length, 0)
  }

  // Unclaimed ticket: prior human turn_end is ignored; human input is not attributed to the ticket;
  // a steer can still queue behind it; clearing the dispatch message blocks the ticket.
  {
    const { h, executorId } = fresh()
    h.driver.setOpenTurn(executorId, true)
    await h.runtime.createTicket({
      ticketId: 'T-unclaimed',
      goal: 'wait for claim',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-races',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    let ticket = h.storage.getTicket('T-unclaimed')
    assert.equal(ticket.status, 'running')
    assert.equal(ticket.attempts[0].claimedSeq, null)
    const originalMessageId = ticket.attempts[0].dispatchMessageId

    h.clock.set(1100)
    h.driver.emitTurnEnd(executorId, { finalText: 'prior human turn', at: 1100 })
    await h.runtime.drain()
    ticket = h.storage.getTicket('T-unclaimed')
    assert.equal(ticket.status, 'running')
    assert.equal(ticket.attempts.length, 1)
    assert.equal(ticket.attempts[0].claimedSeq, null)
    assert.ok(h.chat.replies.some(reply => reply.text === 'prior human turn'))

    h.driver.enqueueHuman(executorId, 'human-1', 'a human message', 1200)
    await h.runtime.drain()
    assert.ok(h.chat.userMessages.length >= 1)
    assert.equal(h.chat.userMessages.at(-1).text, 'a human message')
    assert.equal(h.chat.userMessages.at(-1).runningTicketId, undefined)
    ticket = h.storage.getTicket('T-unclaimed')
    assert.equal(ticket.attempts[0].claimedSeq, null)

    const steer = await h.runtime.steerTicket({ ticketId: 'T-unclaimed', message: 'queued steer' })
    assert.equal(steer.ok, true)
    ticket = h.storage.getTicket('T-unclaimed')
    assert.ok(ticket.pendingMessageIds.includes(originalMessageId))
    assert.ok(ticket.pendingMessageIds.includes(steer.messageId))
    assert.equal(h.driver.getSession(executorId).inbox.length, 2)

    await h.driver.cancel(executorId, { removeMessageIds: [originalMessageId], abortTurn: false })
    h.driver.emitInputDiscarded(executorId, originalMessageId, 'user cleared the queue', 1300)
    await h.runtime.drain()
    ticket = h.storage.getTicket('T-unclaimed')
    assert.equal(ticket.status, 'blocked')
    assert.equal(ticket.blockerCode, 'environment_lost')
    assert.equal(ticket.executorId, null)
    assert.deepEqual(ticket.pendingMessageIds, [])
    assert.equal(ticket.attempts[0].claimedSeq, null)
  }

  // anomaly(idle_without_turn_end) removes a stuck dispatch message and retries once in place.
  // A prior human turn_end while a ticket is still unclaimed also runs post-hoc attribution.
  {
    const { h, executorId } = fresh()
    await h.runtime.createTicket({
      ticketId: 'T-prior-blocked',
      goal: 'blocked candidate',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-races',
      preferredExecutorId: executorId,
      accessMode: 'write',
    })
    await h.runtime.drain()
    h.driver.claimNext(executorId, h.clock.now())
    await h.runtime.drain()
    h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'need input' })
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'need input', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-prior-blocked').status, 'blocked')
    h.driver.setOpenTurn(executorId, true)
    await h.runtime.createTicket({
      ticketId: 'T-after-human',
      goal: 'queued behind unclaimed human turn',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-races',
      preferredExecutorId: executorId,
      accessMode: 'write',
    })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-after-human').status, 'running')
    assert.equal(h.storage.getTicket('T-after-human').attempts[0].claimedSeq, null)
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'finished in the native human turn', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-prior-blocked').status, 'done')
    assert.equal(h.storage.getTicket('T-prior-blocked').latestReply, 'finished in the native human turn')
    assert.equal(h.storage.getTicket('T-after-human').status, 'running')
    assert.equal(h.storage.getTicket('T-after-human').attempts[0].claimedSeq, null)
  }

  // anomaly(idle_without_turn_end) removes a stuck dispatch message and retries once in place.
  {
    const { h, executorId } = fresh()
    await h.runtime.createTicket({
      ticketId: 'T-anomaly',
      goal: 'stuck in inbox',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-races',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    const before = h.storage.getTicket('T-anomaly')
    const stuckId = before.attempts[0].dispatchMessageId
    h.driver.emitAnomaly(executorId, 'idle_without_turn_end', 1100)
    await h.runtime.drain()
    const retried = h.storage.getTicket('T-anomaly')
    assert.equal(retried.status, 'running')
    assert.equal(retried.attempts.length, 2)
    assert.equal(retried.attempts[0].outcome, 'transient_error')
    assert.equal(retried.attempts[0].dispatchMessageId, stuckId)
    assert.equal(retried.attempts[1].trigger, 'auto_retry')
    assert.equal(retried.attempts[1].claimedSeq, null)
    assert.notEqual(retried.pendingMessageIds[0], stuckId)
    assert.equal(h.driver.getSession(executorId).inbox.length, 1)
    assert.equal(h.driver.getSession(executorId).inbox[0].messageId, retried.pendingMessageIds[0])
  }

  // stop(pause, scope=ticket) on an unclaimed ticket clears its message and wakes the same-executor queue.
  {
    const { h, executorId } = fresh()
    await h.runtime.createTicket({
      ticketId: 'T-pause',
      goal: 'pause me early',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-races',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    await h.runtime.createTicket({
      ticketId: 'T-pause-queued',
      goal: 'next in queue',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-races',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-pause-queued').status, 'open')
    assert.equal(h.storage.getTicket('T-pause-queued').executorId, executorId)
    const result = await h.runtime.stopTickets({ mode: 'pause', scope: 'ticket', ticketIds: ['T-pause'] })
    await h.runtime.drain()
    assert.deepEqual(result.stoppedTicketIds, ['T-pause'])
    const paused = h.storage.getTicket('T-pause')
    assert.equal(paused.status, 'blocked')
    assert.equal(paused.blockerCode, 'user_paused')
    const next = h.storage.getTicket('T-pause-queued')
    assert.equal(next.status, 'running')
    assert.equal(next.attempts[0].claimedSeq, null)
    h.driver.emitTurnEnd(executorId, { stopReason: 'aborted', finalText: 'late abort', at: 1200 })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-pause').status, 'blocked')
    assert.equal(h.storage.getTicket('T-pause').blockerCode, 'user_paused')
  }

  // stop(cancel, scope=ticket) on an unclaimed ticket also wakes the next queued ticket.
  {
    const { h, executorId } = fresh()
    await h.runtime.createTicket({
      ticketId: 'T-cancel',
      goal: 'cancel me early',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-races',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    await h.runtime.createTicket({
      ticketId: 'T-cancel-queued',
      goal: 'next after cancel',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-races',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    const result = await h.runtime.stopTickets({ mode: 'cancel', scope: 'ticket', ticketIds: ['T-cancel'] })
    await h.runtime.drain()
    assert.deepEqual(result.stoppedTicketIds, ['T-cancel'])
    const cancelled = h.storage.getTicket('T-cancel')
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(cancelled.reviewedBy, 'user')
    assert.equal(h.storage.getTicket('T-cancel-queued').status, 'running')
  }

  // Barrier test: concurrent stop(cancel) arriving during driver.dispatch serializes via locks without orphans.
  {
    const { h, executorId } = fresh()
    const barrier = h.driver.installBarrier('beforeDispatch')
    const creating = h.runtime.createTicket({
      ticketId: 'T-barrier-race',
      goal: 'barrier dispatch vs stop',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-races',
      preferredExecutorId: executorId,
    })
    await barrier.entered
    const stopping = h.runtime.stopTickets({ mode: 'cancel', scope: 'ticket', ticketIds: ['T-barrier-race'] })
    barrier.release()
    await Promise.all([creating, stopping])
    await h.runtime.drain()
    const ticket = h.storage.getTicket('T-barrier-race')
    assert.equal(ticket.status, 'cancelled')
    assert.equal(h.storage.getPendingDispatch('T-barrier-race'), null)
    assert.equal(h.driver.getSession(executorId).inbox.length, 0)
  }

  console.log('dispatch, claim, anomaly and stop races passed')
} finally {
  for (const h of harnesses) h.cleanup()
}
