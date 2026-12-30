import assert from 'node:assert/strict'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'

const harnesses = []
function fresh() {
  const h = makeHarness()
  harnesses.push(h)
  const seeded = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-observed' })
  return { h, executorId: seeded.executorId, workspaceId: seeded.workspaceId }
}
function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}
async function waitUntil(check, message = 'condition not reached') {
  for (let index = 0; index < 500; index += 1) {
    if (check()) return
    await Promise.resolve()
  }
  assert.fail(message)
}
async function runningTicket(h, executorId, ticketId) {
  await h.runtime.createTicket({
    ticketId,
    goal: `goal ${ticketId}`,
    driverId: h.driver.driverId,
    workspaceCwd: '/tmp/ticket-observed',
    preferredExecutorId: executorId,
    accessMode: 'write',
  })
  await h.runtime.drain()
  h.driver.claimNext(executorId, h.clock.now())
  await h.runtime.drain()
  return h.storage.getTicket(ticketId)
}
async function makeBlocked(h, executorId, ticketId) {
  await runningTicket(h, executorId, ticketId)
  h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'need details' })
  h.clock.advance(100)
  h.driver.emitTurnEnd(executorId, { finalText: 'need details', at: h.clock.now() })
  await h.runtime.drain()
  assert.equal(h.storage.getTicket(ticketId).status, 'blocked')
  return h.storage.getTicket(ticketId)
}

async function makeFailed(h, executorId, ticketId) {
  await runningTicket(h, executorId, ticketId)
  h.judge.verdicts.push({ kind: 'failed', error: 'remote executor failure' })
  h.clock.advance(100)
  h.driver.emitTurnEnd(executorId, { finalText: 'failed', at: h.clock.now() })
  await h.runtime.drain()
  assert.equal(h.storage.getTicket(ticketId).status, 'failed')
  return h.storage.getTicket(ticketId)
}

try {
  // Live human input creates an observed ticket immediately and enters a claimed running attempt.
  {
    const { h, executorId } = fresh()
    h.judge.observedResults.push({ kind: 'new_task', goal: 'observed task', accessMode: 'write', topicTitle: 'Observed topic' })
    h.driver.enqueueHuman(executorId, 'human-m1', 'please fix this bug', 1100)
    await h.runtime.drain()
    const tickets = h.storage.listTickets()
    assert.equal(tickets.length, 1)
    const ticket = tickets[0]
    assert.equal(ticket.origin, 'observed')
    assert.equal(ticket.status, 'running')
    assert.equal(ticket.executorId, executorId)
    assert.equal(ticket.goal, 'observed task')
    assert.equal(ticket.attempts.length, 1)
    assert.equal(ticket.attempts[0].trigger, 'human_direct')
    assert.equal(ticket.attempts[0].claimedSeq, 1)
    assert.equal(h.storage.getExecutor(executorId).lastObservedSeq, 1)
    assert.ok(h.chat.ticketEvents.some(notice => notice.ticket.ticketId === ticket.ticketId))
    h.clock.advance(100)
    h.driver.emitTurnEnd(executorId, { finalText: 'fixed', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket(ticket.ticketId).status, 'done')
  }

  // turn_end arriving while classification is still running is cached and replayed through TurnVerdict.
  {
    const { h, executorId } = fresh()
    const gate = deferred()
    const started = deferred()
    h.judge.observedHandler = async () => {
      started.resolve()
      await gate.promise
      return { kind: 'new_task', goal: 'classification before turn end', accessMode: 'write' }
    }
    h.driver.enqueueHuman(executorId, 'human-m1', 'task while ending', 1100)
    await started.promise
    h.driver.emitTurnEnd(executorId, { finalText: 'finished while classifying', at: 1200 })
    await waitUntil(() => h.runtime.engine.deferredEventCount(executorId) === 1, 'turn_end was not deferred while classifying')
    gate.resolve()
    await h.runtime.drain()
    const tickets = h.storage.listTickets()
    assert.equal(tickets.length, 1)
    assert.equal(tickets[0].status, 'done')
    assert.equal(tickets[0].latestReply, 'finished while classifying')
    assert.equal(h.judge.verdictInputs.length, 1)
    assert.equal(h.judge.verdictInputs[0].snapshot.finalText, 'finished while classifying')
  }

  // Same-turn consecutive messages append to one observed turn, not two LLM classifications.
  {
    const { h, executorId } = fresh()
    const gate = deferred()
    const started = deferred()
    h.judge.observedHandler = async () => {
      started.resolve()
      await gate.promise
      return { kind: 'new_task', goal: 'combined task', accessMode: 'write' }
    }
    h.driver.enqueueHuman(executorId, 'human-m1', 'first part', 1100)
    await started.promise
    h.driver.enqueueHuman(executorId, 'human-m2', 'second part', 1101)
    await waitUntil(() => h.runtime.engine.deferredEventCount(executorId) === 1, 'same-turn message was not deferred')
    gate.resolve()
    await h.runtime.drain()
    const tickets = h.storage.listTickets()
    assert.equal(tickets.length, 1)
    assert.equal(h.judge.observedInputs.length, 1)
    assert.equal(h.judge.observedInputs[0].messages.length, 1)
    const secondNotice = h.chat.userMessages.find(message => message.text === 'second part')
    assert.ok(secondNotice)
    assert.equal(secondNotice.runningTicketId, tickets[0].ticketId)
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'combined done', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.judge.verdictInputs.at(-1).humanSteers.some(s => s.text === 'second part'), true)
  }

  // Same-turn follow-up message after ignore does NOT invoke a second classification LLM (ignoringCurrentTurn).
  {
    const { h, executorId } = fresh()
    const gate = deferred()
    const started = deferred()
    h.judge.observedHandler = async () => {
      started.resolve()
      await gate.promise
      return { kind: 'ignore' }
    }
    h.driver.enqueueHuman(executorId, 'human-ig-1', 'first casual remark', 1100)
    await started.promise
    h.driver.enqueueHuman(executorId, 'human-ig-2', 'second casual remark in same turn', 1101)
    await waitUntil(() => h.runtime.engine.deferredEventCount(executorId) === 1, 'follow-up remark not deferred')
    gate.resolve()
    await h.runtime.drain()
    assert.equal(h.judge.observedInputs.length, 1, 'must not re-classify same-turn follow-up after ignore')
    assert.ok(h.chat.userMessages.some(m => m.text === 'first casual remark'))
    assert.ok(h.chat.userMessages.some(m => m.text === 'second casual remark in same turn'))
    h.driver.emitTurnEnd(executorId, { finalText: 'casual reply', at: 1200 })
    await h.runtime.drain()
    // After turn_end clears ignoringCurrentTurn, a new turn triggers classification again.
    h.judge.observedHandler = async () => ({ kind: 'new_task', goal: 'real task next turn', accessMode: 'write' })
    h.driver.enqueueHuman(executorId, 'human-ig-3', 'now fix the build', 1300)
    await h.runtime.drain()
    assert.equal(h.judge.observedInputs.length, 2)
    assert.equal(h.storage.listTickets().length, 1)
  }

  // A following turn that arrives before the first classification finishes is drained after the verdict.
  {
    const { h, executorId } = fresh()
    const gate = deferred()
    const started = deferred()
    let calls = 0
    h.judge.observedHandler = async () => {
      calls += 1
      if (calls === 1) {
        started.resolve()
        await gate.promise
        return { kind: 'new_task', goal: 'first queued turn', accessMode: 'write' }
      }
      return { kind: 'ignore' }
    }
    h.driver.enqueueHuman(executorId, 'human-m1', 'first turn', 1100)
    await started.promise
    h.driver.emitTurnEnd(executorId, { finalText: 'first turn done', at: 1150 })
    await waitUntil(() => h.runtime.engine.deferredEventCount(executorId) === 1, 'first turn end not deferred')
    h.driver.enqueueHuman(executorId, 'human-m2', 'second turn', 1200)
    await waitUntil(() => h.runtime.engine.deferredEventCount(executorId) === 2, 'second turn was not deferred')
    gate.resolve()
    await h.runtime.drain()
    assert.equal(h.storage.listTickets().length, 1)
    assert.equal(h.storage.listTickets()[0].status, 'done')
    assert.equal(h.judge.observedInputs.length, 2)
    assert.ok(h.chat.userMessages.some(message => message.text === 'second turn'))
    assert.equal(h.runtime.engine.activeVerdictViews().length, 0)
  }

  // Short confirmations are pre-filtered when no blocked user ticket exists, but go to classification otherwise.
  {
    const { h, executorId } = fresh()
    h.driver.enqueueHuman(executorId, 'human-short', '好', 1100)
    await h.runtime.drain()
    assert.equal(h.judge.observedInputs.length, 0)
    assert.ok(h.chat.userMessages.some(message => message.text === '好'))
    assert.equal(h.storage.listTickets().length, 0)

    const second = fresh()
    await makeBlocked(second.h, second.executorId, 'T-blocked-short')
    second.h.judge.observedResults.push({ kind: 'ignore' })
    second.h.driver.enqueueHuman(second.executorId, 'human-short-2', '好', 1200)
    await second.h.runtime.drain()
    assert.equal(second.h.judge.observedInputs.length, 1)
    assert.equal(second.h.judge.observedInputs[0].blockedTickets.length, 1)
  }

  // Ignore with a candidate triggers post-hoc attribution; done settles the candidate.
  {
    const { h, executorId } = fresh()
    const blocked = await makeBlocked(h, executorId, 'T-posthoc')
    const gate = deferred()
    const started = deferred()
    h.judge.observedHandler = async () => {
      started.resolve()
      await gate.promise
      return { kind: 'ignore' }
    }
    h.driver.enqueueHuman(executorId, 'human-posthoc', 'I finished the task in the native UI', 1300)
    await started.promise
    h.driver.emitTurnEnd(executorId, { finalText: 'native task finished', at: 1400 })
    await waitUntil(() => h.runtime.engine.deferredEventCount(executorId) === 1, 'posthoc turn end not deferred')
    gate.resolve()
    await h.runtime.drain()
    const settled = h.storage.getTicket(blocked.ticketId)
    assert.equal(settled.status, 'done')
    assert.equal(settled.latestReply, 'native task finished')
    assert.equal(h.judge.verdictInputs.length, 2)
    assert.ok(h.chat.userMessages.some(message => message.text === 'I finished the task in the native UI'))
    assert.equal(h.storage.getExecutor(executorId).lastObservedSeq, 4)
  }

  // Ignore + unrelated leaves the candidate untouched and still forwards session_reply.
  {
    const { h, executorId } = fresh()
    const blocked = await makeBlocked(h, executorId, 'T-unrelated')
    h.judge.verdicts.push({ kind: 'unrelated' })
    const gate = deferred()
    const started = deferred()
    h.judge.observedHandler = async () => {
      started.resolve()
      await gate.promise
      return { kind: 'ignore' }
    }
    h.driver.enqueueHuman(executorId, 'human-unrelated', 'just checking something else', 1300)
    await started.promise
    h.driver.emitTurnEnd(executorId, { finalText: 'unrelated answer', at: 1400 })
    await waitUntil(() => h.runtime.engine.deferredEventCount(executorId) === 1, 'unrelated turn end not deferred')
    gate.resolve()
    await h.runtime.drain()
    assert.equal(h.storage.getTicket(blocked.ticketId).status, 'blocked')
    assert.equal(h.judge.verdictInputs.length, 2)
    assert.ok(h.chat.replies.some(reply => reply.text === 'unrelated answer'))
    assert.equal(h.storage.getExecutor(executorId).lastObservedSeq, 4)
  }

  // resume_existing reopens a blocked user ticket deterministically without a new ticket.
  {
    const { h, executorId } = fresh()
    const blocked = await makeBlocked(h, executorId, 'T-resume')
    h.judge.observedResults.push({ kind: 'resume_existing', ticketId: blocked.ticketId })
    h.driver.enqueueHuman(executorId, 'human-resume', 'here is the missing information', 1300)
    await h.runtime.drain()
    const resumed = h.storage.getTicket(blocked.ticketId)
    assert.equal(resumed.status, 'running')
    assert.equal(resumed.attempts.length, 2)
    assert.equal(resumed.attempts[1].trigger, 'human_direct')
    assert.equal(resumed.attempts[1].claimedSeq !== null, true)
    assert.equal(h.storage.listTickets().length, 1)
  }

  // A version change during classification degrades resume_existing to ignore safely.
  {
    const { h, executorId } = fresh()
    const blocked = await makeBlocked(h, executorId, 'T-resume-drift')
    const gate = deferred()
    const started = deferred()
    h.judge.observedHandler = async () => {
      started.resolve()
      await gate.promise
      return { kind: 'resume_existing', ticketId: blocked.ticketId }
    }
    h.driver.enqueueHuman(executorId, 'human-resume-drift', 'maybe continue', 1300)
    await started.promise
    h.storage.appendTicketEvent({
      ticketId: blocked.ticketId,
      type: 'ticket.reviewed',
      payload: { reviewedBy: 'user' },
      actor: 'test',
      at: h.clock.now(),
    })
    gate.resolve()
    await h.runtime.drain()
    assert.equal(h.storage.getTicket(blocked.ticketId).status, 'blocked')
    assert.equal(h.judge.observedInputs.length, 1)
    assert.ok(h.chat.userMessages.some(message => message.text === 'maybe continue'))
  }

  // unfollow invalidates an in-flight classification epoch and prevents a ghost ticket.
  {
    const { h, executorId } = fresh()
    const gate = deferred()
    const started = deferred()
    h.judge.observedHandler = async () => {
      started.resolve()
      await gate.promise
      return { kind: 'new_task', goal: 'ghost task', accessMode: 'write' }
    }
    h.driver.enqueueHuman(executorId, 'human-ghost', 'do not create a ghost', 1100)
    await started.promise
    await h.runtime.applyScopeUnfollow(executorId)
    gate.resolve()
    await h.runtime.drain()
    assert.equal(h.storage.listTickets().length, 0)
    assert.equal(h.storage.getExecutor(executorId).mode, 'unfollowed')
  }

  // Classification exceptions degrade to ignore and still inform Chat, releasing the slot.
  {
    const { h, executorId } = fresh()
    h.judge.observedHandler = async () => { throw new Error('classifier exploded') }
    h.driver.enqueueHuman(executorId, 'human-explode', 'please classify me', 1100)
    await h.runtime.drain()
    assert.equal(h.storage.listTickets().length, 0)
    assert.equal(h.runtime.observed.hasSlot(executorId), false)
    assert.ok(h.chat.userMessages.some(message => message.text === 'please classify me'))
  }

  // A continued question with ticketId=null is backfilled when an observed ticket is later created.
  {
    const { h, executorId } = fresh()
    const controller = new AbortController()
    controller.abort({ kind: 'ask_timed_out', callId: 'cont-null' })
    const decision = await h.runtime.onInteraction({
      requestId: 'question-null-ticket',
      executorId,
      kind: 'question',
      intent: 'question',
      questions: [{ question: 'still there?' }],
      timeout: { mode: 'continue_in_background', callId: 'cont-null' },
      signal: controller.signal,
    })
    assert.deepEqual(decision, { kind: 'continued', callId: 'cont-null' })
    assert.equal(h.storage.getContinuedQuestion('cont-null').ticketId, null)
    h.judge.observedResults.push({ kind: 'new_task', goal: 'ticket gets the question', accessMode: 'write' })
    h.driver.enqueueHuman(executorId, 'human-backfill', 'create a ticket here', 1200)
    await h.runtime.drain()
    const ticket = h.storage.listTickets()[0]
    assert.ok(ticket)
    assert.equal(h.storage.getContinuedQuestion('cont-null').ticketId, ticket.ticketId)
  }

  // References delivered mid-turn stay in executor turnDeliveredRefKeys across observedSlot landing,
  // prevent duplicate TurnVerdict requests, and clear automatically on turn_end settlement.
  {
    const { h, executorId } = fresh()
    h.storage.commitCognitionBatch({
      cognitionEvents: [{
        cognitionId: 'C-obs-1',
        type: 'cognition.created',
        source: 'user',
        reason: 'seed',
        at: 1,
        payload: {
          scope: 'global',
          kind: 'fact',
          status: 'active',
          important: false,
          title: 'Observed reference',
          body: 'Observed reference body',
        },
      }],
    })
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: ['C-obs-1'] })
    const answer = await h.runtime.onInteraction({
      requestId: 'observed-question',
      executorId,
      kind: 'question',
      intent: 'question',
      questions: [{ question: 'give me the reference' }],
      signal: new AbortController().signal,
    })
    assert.equal(answer.kind, 'answer')
    assert.equal(h.runtime.liveDecision.getTurnDeliveredRefKeys(executorId).has('C-obs-1@1'), true)
    h.judge.observedResults.push({ kind: 'new_task', goal: 'task after reference', accessMode: 'write' })
    h.driver.enqueueHuman(executorId, 'human-observed-ref', 'create the task now', 1200)
    await h.runtime.drain()
    const ticket = h.storage.listTickets()[0]
    assert.ok(ticket)
    assert.equal(h.runtime.liveDecision.getTurnDeliveredRefKeys(executorId).has('C-obs-1@1'), true)
    h.judge.verdicts.push({ kind: 'request_references', cognitionIds: ['C-obs-1'] })
    h.driver.emitTurnEnd(executorId, { finalText: 'send C-obs-1 again', at: 1300 })
    await h.runtime.drain()
    const settled = h.storage.getTicket(ticket.ticketId)
    assert.equal(settled.status, 'blocked')
    assert.equal(settled.blockerCode, 'need_clarification')
    assert.match(settled.blockerMessage, /重复索取/)
    assert.equal(h.runtime.liveDecision.getTurnDeliveredRefKeys(executorId).size, 0)
  }

  // Post-hoc attribution settles the latest unfollowed FAILED ticket to done (previously crashed in applySettled).
  {
    const { h, executorId } = fresh()
    await runningTicket(h, executorId, 'T-posthoc-failed')
    h.judge.verdicts.push({ kind: 'failed', error: 'broken build' })
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'build failed', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-posthoc-failed').status, 'failed')

    h.judge.observedResults.push({ kind: 'ignore' })
    h.judge.verdicts.push({ kind: 'done', summary: 'user fixed it natively', topicTitle: 'Fixed Build Topic' })
    h.driver.enqueueHuman(executorId, 'h-fix-failed', 'fix the build directly', 1500)
    await h.runtime.drain()
    h.driver.emitTurnEnd(executorId, { finalText: 'build is green now', at: 1550 })
    await h.runtime.drain()
    const fixed = h.storage.getTicket('T-posthoc-failed')
    assert.equal(fixed.status, 'done')
    assert.equal(fixed.latestReply, 'build is green now')
    assert.equal(fixed.attempts.at(-1).trigger, 'human_direct')
    assert.equal(h.storage.getTopic(fixed.topicId).title, 'Fixed Build Topic')
  }

  // Post-hoc attribution settles blocked(user_paused) to done and wakes a queued open ticket AFTER postHocBusy clears.
  {
    const { h, executorId } = fresh()
    await runningTicket(h, executorId, 'T-posthoc-paused')
    await h.runtime.stopTickets({ mode: 'pause', scope: 'ticket', ticketIds: ['T-posthoc-paused'] })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-posthoc-paused').blockerCode, 'user_paused')

    // Put a queued open ticket behind this executor while a human turn runs.
    h.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-posthoc-queued',
        goal: 'queued behind paused',
        driverId: 'dsh',
        workspaceCwd: '/tmp/ticket-observed',
        preferredExecutorId: executorId,
        executorId,
        status: 'open',
        at: 1600,
      }],
    })
    h.judge.observedResults.push({ kind: 'ignore' })
    h.judge.verdicts.push({ kind: 'done', summary: 'finished paused task natively' })
    h.driver.enqueueHuman(executorId, 'h-finish-paused', 'go ahead and finish the paused work', 1650)
    h.driver.emitTurnEnd(executorId, { finalText: 'paused work completed', at: 1700 })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-posthoc-paused').status, 'done')
    assert.equal(h.storage.getTicket('T-posthoc-queued').status, 'running', 'queued ticket must wake after postHocBusy clears')
  }

  // origin='ria_forward' with no running ticket bypasses observedSlot, is never
  // post-hoc attributed to an old failed ticket, and replies directly to Chat.
  {
    const { h, executorId } = fresh()
    const failed = await makeFailed(h, executorId, 'T-forward-old-failed')
    const eventsBefore = h.storage.listTicketEvents(failed.ticketId).length
    const verdictsBefore = h.judge.verdictInputs.length
    const observedBefore = h.judge.observedInputs.length
    h.clock.advance(10)
    h.driver.emitInputCommitted(executorId, 'F-forward-1', 'original forwarded text', { origin: 'ria_forward', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.judge.observedInputs.length, observedBefore, 'forward must not enter observedSlot')
    h.clock.advance(10)
    h.driver.emitTurnEnd(executorId, { finalText: 'forwarded reply', at: h.clock.now() })
    await h.runtime.drain()
    const after = h.storage.getTicket(failed.ticketId)
    assert.equal(after.status, 'failed', 'forward must not settle an old failed ticket')
    assert.equal(after.latestReply, failed.latestReply)
    assert.equal(h.storage.listTicketEvents(failed.ticketId).length, eventsBefore, 'forward must not append a post-hoc settlement')
    assert.equal(h.judge.verdictInputs.length, verdictsBefore, 'forward must not run the post-hoc verdict judge')
    assert.ok(h.chat.replies.some(reply => reply.text === 'forwarded reply'), 'forward reply must reach Chat via replyToSession')
    assert.equal(h.storage.listTickets().length, 1)
    assert.equal(h.chat.userMessages.length, 0)
  }

  // origin='ria_forward' reply path keeps empty-finalText suppression and
  // carries stopReason for non-empty output.
  {
    const { h, executorId } = fresh()
    const observedBefore = h.judge.observedInputs.length
    h.driver.emitInputCommitted(executorId, 'fwd-1', 'please check status', { origin: 'ria_forward', at: 1100 })
    await h.runtime.drain()
    assert.equal(h.judge.observedInputs.length, observedBefore, 'forward must not enter observedSlot')
    assert.equal(h.chat.userMessages.some(m => m.text === 'please check status'), false)
    h.driver.emitTurnEnd(executorId, { stopReason: 'completed', finalText: '   ', at: 1150 })
    await h.runtime.drain()
    assert.equal(h.chat.replies.length, 0)
    h.driver.emitTurnEnd(executorId, { stopReason: 'completed', finalText: 'all clear', at: 1200 })
    await h.runtime.drain()
    assert.equal(h.chat.replies.length, 1)
    assert.equal(h.chat.replies[0].stopReason, 'completed')
  }

  // Concurrent forward while a running ticket is still unclaimed must also bypass post-hoc attribution.
  {
    const { h, executorId } = fresh()
    await h.runtime.createTicket({
      ticketId: 'T-forward-unclaimed',
      goal: 'unclaimed target',
      driverId: h.driver.driverId,
      workspaceCwd: '/tmp/ticket-observed',
      preferredExecutorId: executorId,
      accessMode: 'write',
    })
    await h.runtime.drain()
    const running = h.storage.getTicket('T-forward-unclaimed')
    assert.equal(running.status, 'running')
    assert.equal(running.attempts[0].claimedAt, null)
    const verdictsBefore = h.judge.verdictInputs.length
    h.clock.advance(10)
    h.driver.emitInputCommitted(executorId, 'F-forward-unclaimed', 'forwarded while running', {
      origin: 'ria_forward',
      at: h.clock.now(),
    })
    await h.runtime.drain()
    h.driver.emitTurnEnd(executorId, { finalText: 'unclaimed forward reply', at: h.clock.now() })
    await h.runtime.drain()
    assert.ok(h.chat.replies.some(reply => reply.text === 'unclaimed forward reply'))
    assert.equal(h.judge.verdictInputs.length, verdictsBefore, 'forward on an unclaimed running ticket must not run post-hoc')
    assert.equal(h.storage.getTicket('T-forward-unclaimed').status, 'running')
  }

  // resume_existing on a blocked ticket with unapplied follows atomically settles its blocked upstream.
  {
    const { h, executorId } = fresh()
    const upstream = await makeBlocked(h, executorId, 'T-obs-up')
    h.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-obs-child',
        goal: 'follow child',
        driverId: 'dsh',
        workspaceCwd: '/tmp/ticket-observed',
        follows: [upstream.ticketId],
        preferredExecutorId: executorId,
        at: 1300,
      }],
    })
    h.storage.settleTicket('T-obs-child', 'blocked', {
      blockerCode: 'need_clarification',
      blockerMessage: 'clarify before start',
      attemptMode: 'none',
    }, 'test', 1310)
    assert.equal(h.storage.getTicket(upstream.ticketId).status, 'blocked')
    h.judge.observedResults.push({ kind: 'resume_existing', ticketId: 'T-obs-child' })
    h.driver.enqueueHuman(executorId, 'h-res-follow', 'start T-obs-child now', 1320)
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-obs-child').status, 'running')
    assert.notEqual(h.storage.getTicket('T-obs-child').followAppliedAt, null)
    assert.equal(h.storage.getTicket(upstream.ticketId).status, 'cancelled')
    assert.equal(h.storage.getTicket(upstream.ticketId).resolution.reason, 'superseded_by_follow')
  }

  console.log('observedSlot, attribution, resume and epoch tests passed')
} finally {
  for (const h of harnesses) h.cleanup()
}
