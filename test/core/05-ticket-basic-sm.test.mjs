import assert from 'node:assert/strict'
import { autoRetryCount, needsReview } from '../../dist/index.js'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'

const harnesses = []
function fresh() {
  const h = makeHarness()
  harnesses.push(h)
  const seeded = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-basic' })
  return { h, executorId: seeded.executorId }
}

try {
  // Normal flow: open -> running(!claimed) -> running(claimed) -> done -> reviewed.
  {
    const { h, executorId } = fresh()
    const created = await h.runtime.createTicket({
      ticketId: 'T-1',
      goal: 'normal flow',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-basic',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    assert.equal(created.status, 'running')
    let ticket = h.storage.getTicket('T-1')
    assert.equal(ticket.status, 'running')
    assert.equal(ticket.executorId, executorId)
    assert.equal(ticket.pendingMessageIds.length, 1)
    assert.equal(ticket.attempts.length, 1)
    assert.equal(ticket.attempts[0].claimedSeq, null)
    const initialDispatch = h.driver.getSession(executorId).inbox
    assert.equal(initialDispatch.length, 1)
    assert.match(initialDispatch[0].text, /## 工单/)
    assert.match(initialDispatch[0].text, /normal flow/)
    assert.equal(h.storage.verifyLogProjections(), true)
    h.driver.claimNext(executorId, 1100)
    await h.runtime.drain()
    ticket = h.storage.getTicket('T-1')
    assert.equal(ticket.attempts[0].claimedSeq, 1)
    assert.deepEqual(ticket.pendingMessageIds, [])
    h.clock.set(1200)
    h.driver.emitTurnEnd(executorId, { finalText: 'delivered result', at: 1200 })
    await h.runtime.drain()
    ticket = h.storage.getTicket('T-1')
    assert.equal(ticket.status, 'done')
    assert.equal(ticket.latestReply, 'delivered result')
    assert.equal(ticket.resolution.outcome, 'done')
    assert.equal(ticket.finishedAt, 1200)
    assert.equal(ticket.executorId, null)
    assert.equal(ticket.attempts[0].outcome, 'done')
    assert.equal(needsReview(ticket, h.storage.listTickets()), true)
    h.clock.set(1300)
    await h.runtime.submitTicketBatch({ ticketActions: [{ type: 'mark_reviewed', ticketId: 'T-1', reviewedBy: 'user' }] })
    ticket = h.storage.getTicket('T-1')
    assert.equal(ticket.reviewedBy, 'user')
    assert.equal(ticket.reviewedAt, 1300)
    assert.equal(needsReview(ticket, h.storage.listTickets()), false)
    assert.equal(h.storage.verifyLogProjections(), true)
  }

  // Hard dispatch rejection: open -> failed; inspector creation also triggers deterministic cleanup.
  {
    const { h, executorId } = fresh()
    const inspector = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-basic', executorId: 'insp-1', createdBy: 'ria', title: 'Inspector' })
    h.driver.failNextDispatch(executorId, 'permission denied')
    const failed = await h.runtime.createTicket({
      ticketId: 'T-fail',
      goal: 'hard failure',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-basic',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    const failedTicket = h.storage.getTicket('T-fail')
    assert.equal(failed.status, 'failed')
    assert.equal(failedTicket.status, 'failed')
    assert.equal(failedTicket.attempts.length, 1)
    assert.equal(failedTicket.attempts[0].outcome, 'failed')
    assert.match(failedTicket.resolution.reason, /permission denied/)
    assert.equal(failedTicket.executorId, null)

    h.driver.failNextDispatch(inspector.executorId, 'inspector delivery refused')
    await h.runtime.createTicket({
      ticketId: 'T-insp',
      goal: 'inspector work',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-basic',
      preferredExecutorId: inspector.executorId,
      inspector: true,
    })
    await h.runtime.drain()
    const insp = h.storage.getTicket('T-insp')
    assert.equal(insp.status, 'failed')
    assert.equal(insp.inspector, true)
    assert.ok(insp.inspectorCleanedAt !== null)
    assert.ok(h.driver.archivedCalls.includes(inspector.executorId))
  }

  // TurnVerdict blocked / verdict unavailable; blocked -> open clears blocker and consumes retryNote.
  {
    const { h, executorId } = fresh()
    h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'need more info' })
    await h.runtime.createTicket({
      ticketId: 'T-block',
      goal: 'needs clarification',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-basic',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    h.driver.claimNext(executorId, 1100)
    await h.runtime.drain()
    h.clock.set(1200)
    h.driver.emitTurnEnd(executorId, { finalText: 'what do you mean?', at: 1200 })
    await h.runtime.drain()
    let ticket = h.storage.getTicket('T-block')
    assert.equal(ticket.status, 'blocked')
    assert.equal(ticket.blockerCode, 'need_clarification')
    assert.equal(ticket.blockerMessage, 'need more info')
    assert.equal(ticket.executorId, null)
    assert.equal(ticket.finishedAt, null)
    assert.equal(ticket.resolution, null)
    assert.equal(ticket.attempts.at(-1).outcome, 'blocked')

    h.clock.set(1300)
    await h.runtime.submitTicketBatch({
      ticketActions: [{
        type: 'update',
        ticketId: 'T-block',
        patch: { goal: 'refined goal' },
        retryNote: 'please continue with the added context',
      }],
    })
    await h.runtime.drain()
    const blockedResumeInbox = h.driver.getSession(executorId).inbox
    assert.equal(blockedResumeInbox.length, 1)
    assert.equal(
      blockedResumeInbox[0].text,
      '继续刚才的任务\n补充：please continue with the added context',
    )
    assert.equal(blockedResumeInbox[0].text.includes('refined goal'), false)
    assert.equal(blockedResumeInbox[0].text.includes('needs clarification'), false)
    assert.equal(blockedResumeInbox[0].text.includes('## 工单'), false)
    ticket = h.storage.getTicket('T-block')
    assert.equal(ticket.status, 'running')
    assert.equal(ticket.goal, 'refined goal')
    assert.equal(ticket.blockerCode, null)
    assert.equal(ticket.blockerMessage, null)
    assert.equal(ticket.retryNote, null)
    assert.equal(ticket.reviewedBy, null)
    assert.equal(ticket.attempts.length, 2)
    assert.equal(ticket.attempts.at(-1).trigger, 'ria')

    // Judge failure is Fail-closed into verdict_unavailable.
    h.judge.verdictHandler = () => { throw new Error('judge exploded') }
    h.driver.claimNext(executorId, 1400)
    await h.runtime.drain()
    h.driver.emitTurnEnd(executorId, { finalText: 'partial', at: 1500 })
    await h.runtime.drain()
    const unavailable = h.storage.getTicket('T-block')
    assert.equal(unavailable.status, 'blocked')
    assert.equal(unavailable.blockerCode, 'verdict_unavailable')
    assert.equal(unavailable.reviewedAt, null)
    h.judge.verdictHandler = undefined
  }

  // Same-executor blocked resume without a new note sends only the bare continuation.
  {
    const { h, executorId } = fresh()
    h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'need info' })
    await h.runtime.createTicket({
      ticketId: 'T-block-bare',
      goal: 'BLOCKED-BARE-FULL-GOAL',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-basic',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    h.driver.claimNext(executorId, 1100)
    await h.runtime.drain()
    h.clock.set(1200)
    h.driver.emitTurnEnd(executorId, { finalText: 'need info', at: 1200 })
    await h.runtime.drain()
    h.clock.set(1300)
    await h.runtime.submitTicketBatch({
      ticketActions: [{ type: 'update', ticketId: 'T-block-bare', patch: {} }],
    })
    await h.runtime.drain()
    const inbox = h.driver.getSession(executorId).inbox
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0].text, '继续刚才的任务')
    assert.equal(inbox[0].text.includes('BLOCKED-BARE-FULL-GOAL'), false)
  }

  // A generic "继续..." retryNote is swallowed instead of duplicated as an increment.
  {
    const { h, executorId } = fresh()
    h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'need info' })
    await h.runtime.createTicket({
      ticketId: 'T-block-generic',
      goal: 'BLOCKED-GENERIC-FULL-GOAL',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-basic',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    h.driver.claimNext(executorId, 1100)
    await h.runtime.drain()
    h.clock.set(1200)
    h.driver.emitTurnEnd(executorId, { finalText: 'need info', at: 1200 })
    await h.runtime.drain()
    h.clock.set(1300)
    await h.runtime.submitTicketBatch({
      ticketActions: [{
        type: 'update',
        ticketId: 'T-block-generic',
        patch: {},
        retryNote: '继续刚才的任务',
      }],
    })
    await h.runtime.drain()
    const inbox = h.driver.getSession(executorId).inbox
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0].text, '继续刚才的任务')
    assert.equal(inbox[0].text.includes('补充：'), false)
  }

  // Restoring a blocked ticket onto a different executor keeps the full TaskBrief.
  {
    const { h, executorId } = fresh()
    const second = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-basic', executorId: 'exec-alt' })
    h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'which approach?' })
    await h.runtime.createTicket({
      ticketId: 'T-block-other',
      goal: 'BLOCKED-OTHER-FULL-GOAL',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-basic',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    h.driver.claimNext(executorId, 1100)
    await h.runtime.drain()
    h.clock.set(1200)
    h.driver.emitTurnEnd(executorId, { finalText: 'which approach?', at: 1200 })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-block-other').status, 'blocked')
    h.clock.set(1300)
    await h.runtime.submitTicketBatch({
      ticketActions: [{
        type: 'update',
        ticketId: 'T-block-other',
        patch: { preferredExecutorId: second.executorId },
        retryNote: 'switch executor note',
      }],
    })
    await h.runtime.drain()
    const moved = h.storage.getTicket('T-block-other')
    assert.equal(moved.status, 'running')
    assert.equal(moved.executorId, second.executorId)
    const inbox = h.driver.getSession(second.executorId).inbox
    assert.equal(inbox.length, 1)
    assert.match(inbox[0].text, /## 工单/)
    assert.match(inbox[0].text, /BLOCKED-OTHER-FULL-GOAL/)
    assert.match(inbox[0].text, /switch executor note/)
    assert.equal(inbox[0].text.includes('继续刚才的任务'), false)
  }

  // Reopen from failed keeps the full TaskBrief (never downgraded to blocked-resume).
  {
    const { h, executorId } = fresh()
    h.driver.failNextDispatch(executorId, 'hard failure')
    await h.runtime.createTicket({
      ticketId: 'T-reopen-full',
      goal: 'REOPEN-FULL-GOAL',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-basic',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-reopen-full').status, 'failed')
    h.clock.set(1200)
    await h.runtime.submitTicketBatch({
      ticketActions: [{ type: 'reopen', ticketId: 'T-reopen-full', retryNote: 'retry with full context', at: 1200 }],
    })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-reopen-full').status, 'running')
    const inbox = h.driver.getSession(executorId).inbox
    assert.equal(inbox.length, 1)
    assert.match(inbox[0].text, /## 工单/)
    assert.match(inbox[0].text, /T-reopen-full/)
    assert.match(inbox[0].text, /REOPEN-FULL-GOAL/)
    assert.match(inbox[0].text, /retry with full context/)
  }

  // Reopen: allowed only when no applied follower exists; a failed upstream remains failed after Follow.
  {
    const { h, executorId } = fresh()
    h.driver.failNextDispatch(executorId, 'transport hard failure')
    await h.runtime.createTicket({
      ticketId: 'T-failed',
      goal: 'old failed attempt',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-basic',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    const before = h.storage.getTicket('T-failed')
    assert.equal(before.status, 'failed')
    h.clock.set(1200)
    h.storage.commitTicketBatch({
      ticketActions: [{ type: 'reopen', ticketId: 'T-failed', retryNote: 'try again', at: 1200 }],
    })
    const reopened = h.storage.getTicket('T-failed')
    assert.equal(reopened.status, 'open')
    assert.equal(reopened.attempts.length, before.attempts.length)
    assert.equal(autoRetryCount(reopened), 0)
    assert.equal(reopened.retryNote, 'try again')
    assert.equal(reopened.reviewedAt, null)

    // Make the reopened ticket failed again, then dispatch a follower.
    h.driver.failNextDispatch(executorId, 'transport hard failure again')
    await h.runtime.submitTicketBatch({ tickets: [{
      ticketId: 'T-failed-2',
      goal: 'second failed attempt',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-basic',
      preferredExecutorId: executorId,
      at: 1300,
    }] })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-failed-2').status, 'failed')
    h.clock.set(1400)
    await h.runtime.createTicket({
      ticketId: 'T-follow',
      goal: 'follower work',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-basic',
      preferredExecutorId: executorId,
      follows: ['T-failed-2'],
      at: 1400,
    })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-follow').status, 'running')
    assert.equal(h.storage.getTicket('T-failed-2').reviewedBy, 'auto_thread')
    assert.throws(() => h.storage.commitTicketBatch({
      ticketActions: [{ type: 'reopen', ticketId: 'T-failed-2', at: 1500 }],
    }), /reopen is not allowed/)
  }

  // 0ms dispatch retry and turn_end(error) transient retry; second failure blocks the queue.
  {
    const { h, executorId } = fresh()
    h.driver.failNextDispatch(executorId, 'temporary 503 service unavailable')
    await h.runtime.createTicket({
      ticketId: 'T-retry',
      goal: 'retry my delivery',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-basic',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    const retried = h.storage.getTicket('T-retry')
    assert.equal(retried.status, 'running')
    assert.equal(retried.attempts.length, 2)
    assert.equal(retried.attempts[0].outcome, 'transient_error')
    assert.equal(retried.attempts[1].trigger, 'auto_retry')
    assert.equal(retried.attempts[1].outcome, 'running')
    assert.equal(autoRetryCount(retried), 1)
    h.driver.claimNext(executorId, 1200)
    await h.runtime.drain()
    h.clock.set(1210)
    h.driver.emitTurnEnd(executorId, { finalText: 'dispatch retry finished', at: 1210 })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-retry').status, 'done')

    await h.runtime.createTicket({
      ticketId: 'T-turn',
      goal: 'retry the turn',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-basic',
      preferredExecutorId: executorId,
      at: 1300,
    })
    await h.runtime.drain()
    h.driver.claimNext(executorId, 1400)
    await h.runtime.drain()
    h.clock.set(1500)
    h.driver.emitTurnEnd(executorId, { stopReason: 'error', error: '429 rate limit', finalText: 'rate limited', at: 1500 })
    await h.runtime.drain()
    const afterTransient = h.storage.getTicket('T-turn')
    assert.equal(afterTransient.status, 'running')
    assert.equal(afterTransient.attempts.length, 2)
    assert.equal(afterTransient.attempts[0].outcome, 'transient_error')
    assert.equal(afterTransient.attempts[1].trigger, 'auto_retry')
    assert.equal(autoRetryCount(afterTransient), 1)
    assert.equal(h.judge.verdictInputs.length, 1)

    // Queue a ticket behind the retrying one.
    await h.runtime.createTicket({
      ticketId: 'T-queued',
      goal: 'queued behind',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-basic',
      preferredExecutorId: executorId,
      at: 1600,
    })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-queued').status, 'open')
    assert.equal(h.storage.getTicket('T-queued').executorId, executorId)

    h.driver.claimNext(executorId, 1700)
    await h.runtime.drain()
    h.judge.verdicts.push({ kind: 'failed', error: 'second failure after transient retry exhausted' })
    h.clock.set(1800)
    h.driver.emitTurnEnd(executorId, { stopReason: 'error', error: '429 rate limit', finalText: 'rate limited again', at: 1800 })
    await h.runtime.drain()
    const failed = h.storage.getTicket('T-turn')
    assert.equal(failed.status, 'failed')
    assert.equal(failed.resolution.outcome, 'failed')
    assert.equal(h.storage.getTicket('T-queued').status, 'blocked')
    assert.equal(h.storage.getTicket('T-queued').blockerCode, 'executor_interrupted')
    assert.equal(h.storage.verifyLogProjections(), true)
  }

  // 0ms auto_retry on stopReason='limit' (and max_tokens error) sends minimal continue prompt and recovers;
  // attachments are forwarded through driver.dispatch.
  {
    const { h, executorId } = fresh()
    await h.runtime.createTicket({
      ticketId: 'T-limit-retry',
      goal: 'long generation task',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-basic',
      preferredExecutorId: executorId,
      attachments: [{ path: '/tmp/spec.png', mime: 'image/png', name: 'spec.png' }],
      at: 2000,
    })
    await h.runtime.drain()
    const firstInbox = h.driver.getSession(executorId).inbox[0]
    assert.deepEqual(firstInbox.attachments, [{ path: '/tmp/spec.png', mime: 'image/png', name: 'spec.png' }])
    h.driver.claimNext(executorId, 2100)
    await h.runtime.drain()
    h.driver.emitTurnEnd(executorId, { stopReason: 'limit', finalText: 'partial output cut off', at: 2200 })
    await h.runtime.drain()
    const retrying = h.storage.getTicket('T-limit-retry')
    assert.equal(retrying.status, 'running')
    assert.equal(retrying.attempts.length, 2)
    assert.equal(retrying.attempts[0].outcome, 'transient_error')
    assert.equal(retrying.attempts[1].trigger, 'auto_retry')
    assert.equal(h.driver.getSession(executorId).inbox[0].text, '继续完成工单 T-limit-retry')
    h.driver.claimNext(executorId, 2300)
    await h.runtime.drain()
    h.driver.emitTurnEnd(executorId, { stopReason: 'completed', finalText: 'rest of output done', at: 2400 })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-limit-retry').status, 'done')

    // max_tokens error string also triggers 0ms auto_retry.
    await h.runtime.createTicket({
      ticketId: 'T-max-tokens',
      goal: 'max tokens recovery',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-basic',
      preferredExecutorId: executorId,
      at: 2500,
    })
    await h.runtime.drain()
    h.driver.claimNext(executorId, 2600)
    await h.runtime.drain()
    h.driver.emitTurnEnd(executorId, { stopReason: 'error', error: 'API error: max_tokens limit reached', finalText: '', at: 2700 })
    await h.runtime.drain()
    const maxTok = h.storage.getTicket('T-max-tokens')
    assert.equal(maxTok.status, 'running')
    assert.equal(maxTok.attempts.length, 2)
    assert.equal(maxTok.attempts[1].trigger, 'auto_retry')
    assert.equal(h.driver.getSession(executorId).inbox[0].text, '继续完成工单 T-max-tokens')
  }

  console.log('ticket basic state machine tests passed')
} finally {
  for (const h of harnesses) h.cleanup()
}
