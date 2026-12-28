import assert from 'node:assert/strict'
import { readDailyLogs, utcDate } from '../../dist/index.js'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'

const harnesses = []
function fresh(options = {}) {
  const h = makeHarness(options)
  harnesses.push(h)
  const seeded = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-interactions' })
  return { h, executorId: seeded.executorId, workspaceId: seeded.workspaceId, driverId: h.driver.driverId }
}
function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}
async function waitUntil(check, message = 'condition not reached') {
  for (let index = 0; index < 400; index += 1) {
    if (check()) return
    await Promise.resolve()
  }
  assert.fail(message)
}
let requestCounter = 0
function approval(executorId, extra = {}) {
  return {
    requestId: `approval-${++requestCounter}`,
    executorId,
    kind: 'approval',
    toolName: 'bash',
    signal: new AbortController().signal,
    ...extra,
  }
}
function question(executorId, extra = {}) {
  return {
    requestId: `question-${++requestCounter}`,
    executorId,
    kind: 'question',
    intent: 'question',
    questions: [{ question: 'which reference?' }],
    signal: new AbortController().signal,
    ...extra,
  }
}
async function runningTicket(h, executorId, ticketId, overrides = {}) {
  await h.runtime.createTicket({
    ticketId,
    goal: `goal ${ticketId}`,
    driverId: h.driver.driverId,
    workspaceCwd: '/tmp/ticket-interactions',
    preferredExecutorId: executorId,
    accessMode: 'write',
    ...overrides,
  })
  await h.runtime.drain()
  h.driver.claimNext(executorId, h.clock.now())
  await h.runtime.drain()
  return h.storage.getTicket(ticketId)
}
function cognitionCreated(id, overrides = {}) {
  return {
    cognitionId: id,
    type: 'cognition.created',
    source: 'user',
    reason: 'seed',
    at: 1,
    payload: {
      scope: 'global',
      kind: 'fact',
      status: 'active',
      important: false,
      title: `Title ${id}`,
      body: `Body of ${id}`,
      ...overrides,
    },
  }
}

try {
  // Approval auto-approval emits a silent audit record.
  {
    const { h, executorId } = fresh()
    await runningTicket(h, executorId, 'T-allow')
    h.judge.approvals.push({ decision: 'allow_once', reason: 'low risk' })
    const req = approval(executorId)
    const decision = await h.runtime.onInteraction(req)
    assert.equal(decision.kind, 'allow_once')
    assert.equal(h.judge.approvalInputs.length, 1)
    const logs = await readDailyLogs(h.root, 'audit', utcDate(h.clock.now()))
    assert.ok(logs.some(entry => entry.event === 'approval.auto_allow'))
  }

  // Strict approval policy skips the risk judge and waits for a human.
  {
    const { h, executorId } = fresh({ settings: { approvalPolicy: 'strict' } })
    await runningTicket(h, executorId, 'T-strict')
    const req = approval(executorId)
    const pending = h.runtime.onInteraction(req)
    const response = await h.runtime.respondInteraction(req.requestId, { kind: 'allow_once' })
    assert.equal(response.ok, true)
    assert.equal((await pending).kind, 'allow_once')
    assert.equal(h.judge.approvalInputs.length, 0)
  }

  // Observe mode without global auto-approval also waits for a human.
  {
    const { h, executorId } = fresh()
    const observed = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-interactions', executorId: 'obs-1', mode: 'observe' })
    await runningTicket(h, observed.executorId, 'T-observe')
    const req = approval(observed.executorId)
    const pending = h.runtime.onInteraction(req)
    await waitUntil(() => h.chat.cards.some(card => card.requestId === req.requestId), 'observe approval should become a human card')
    await h.runtime.respondInteraction(req.requestId, { kind: 'allow_once' })
    assert.equal((await pending).kind, 'allow_once')
    assert.equal(h.judge.approvalInputs.length, 0)
  }

  // observeAutoApprove=true enables low-risk auto approval only for observe sessions.
  {
    const { h } = fresh({ settings: { observeAutoApprove: true } })
    const observed = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-interactions', executorId: 'obs-auto', mode: 'observe' })
    await runningTicket(h, observed.executorId, 'T-observe-auto')
    h.judge.approvals.push({ decision: 'allow_once' })
    const decision = await h.runtime.onInteraction(approval(observed.executorId))
    assert.equal(decision.kind, 'allow_once')
    assert.equal(h.judge.approvalInputs.length, 1)
  }

  // Read-only tickets are never auto-approved, even when the risk judge says allow_once.
  {
    const { h, executorId } = fresh()
    await runningTicket(h, executorId, 'T-readonly', { accessMode: 'read' })
    h.judge.approvals.push({ decision: 'allow_once' })
    const req = approval(executorId)
    const pending = h.runtime.onInteraction(req)
    await h.runtime.respondInteraction(req.requestId, { kind: 'allow_once' })
    assert.equal((await pending).kind, 'allow_once')
    assert.equal(h.judge.approvalInputs.length, 0)
  }

  // Inspector temporary sessions are hard-denied without a judge call.
  {
    const { h } = fresh()
    const inspector = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-interactions', executorId: 'insp-9', createdBy: 'ria', title: 'Inspector' })
    await runningTicket(h, inspector.executorId, 'T-inspector', { inspector: true })
    h.judge.approvals.push({ decision: 'allow_once' })
    const decision = await h.runtime.onInteraction(approval(inspector.executorId))
    assert.equal(decision.kind, 'reject')
    assert.match(decision.note, /inspector/)
    assert.equal(h.judge.approvalInputs.length, 0)
  }

  // Approval / question multi-end races.
  {
    const { h, executorId } = fresh()
    await runningTicket(h, executorId, 'T-race')
    // Chat wins; the native fallback is aborted and a late chat call returns already_decided.
    let fallbackSignal
    let holdCalls = 0
    const called = deferred()
    const nativeResult = deferred()
    const req1 = approval(executorId, {
      timeout: { mode: 'fail_closed', remainingMs: 1234, hold: async () => { holdCalls += 1; return true } },
      fallbackToNativeUi: async ({ signal }) => {
        fallbackSignal = signal
        called.resolve()
        return await nativeResult.promise
      },
    })
    const pending1 = h.runtime.onInteraction(req1)
    await called.promise
    assert.equal(fallbackSignal.aborted, false)
    assert.ok(fallbackSignal !== req1.signal)
    const card = h.chat.cards.find(item => item.requestId === req1.requestId)
    assert.equal(card.timeoutMode, 'fail_closed')
    assert.equal(card.remainingMs, 1234)
    assert.equal(await h.runtime.holdInteraction(req1.requestId), true)
    assert.equal(holdCalls, 1)
    await h.runtime.respondInteraction(req1.requestId, { kind: 'allow_once' })
    assert.equal((await pending1).kind, 'allow_once')
    assert.equal(fallbackSignal.aborted, true)
    nativeResult.resolve({ kind: 'allow_once' })
    await Promise.resolve()
    const late = await h.runtime.respondInteraction(req1.requestId, { kind: 'allow_once' })
    assert.equal(late.ok, false)
    assert.equal(late.code, 'already_decided')
    assert.equal(late.winner, 'chat')

    // Native UI wins; a late chat response returns already_decided with winner native_ui.
    const nativeWin = deferred()
    const called2 = deferred()
    const req2 = approval(executorId, {
      fallbackToNativeUi: async () => {
        called2.resolve()
        return await nativeWin.promise
      },
    })
    const pending2 = h.runtime.onInteraction(req2)
    await called2.promise
    nativeWin.resolve({ kind: 'allow_once' })
    assert.equal((await pending2).kind, 'allow_once')
    const late2 = await h.runtime.respondInteraction(req2.requestId, { kind: 'reject' })
    assert.equal(late2.ok, false)
    assert.equal(late2.code, 'already_decided')
    assert.equal(late2.winner, 'native_ui')

    // 'unavailable' native UI keeps the slot alive until chat answers.
    const called3 = deferred()
    const req3 = approval(executorId, {
      fallbackToNativeUi: async () => {
        called3.resolve()
        return { kind: 'unavailable' }
      },
    })
    const pending3 = h.runtime.onInteraction(req3)
    await called3.promise
    await Promise.resolve()
    assert.ok(h.runtime.liveDecision.activeSlots(executorId).some(slot => slot.requestId === req3.requestId))
    await h.runtime.respondInteraction(req3.requestId, { kind: 'allow_once' })
    assert.equal((await pending3).kind, 'allow_once')
  }

  // Reference catalog questions answer silently within scope, then fail closed on duplicates and retired items.
  {
    const { h, executorId, workspaceId } = fresh()
    h.storage.commitCognitionBatch({
      cognitionEvents: [
        cognitionCreated('C-01', { important: true }),
        cognitionCreated('C-02', { scope: `project:${workspaceId}` }),
        cognitionCreated('C-03', { scope: 'user' }),
        cognitionCreated('C-04', { scope: 'project:other-workspace' }),
        cognitionCreated('C-06', { scope: 'global' }),
        cognitionCreated('C-07', { status: 'pending_review' }),
      ],
    })
    h.storage.commitCognitionBatch({
      cognitionEvents: [{
        cognitionId: 'C-06',
        type: 'cognition.retired',
        source: 'user',
        reason: 'retire',
        at: 2,
        payload: { replacedBy: 'C-01' },
      }],
    })
    await runningTicket(h, executorId, 'T-ref-question')
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: ['C-01', 'C-02'] })
    const first = await h.runtime.onInteraction(question(executorId))
    assert.equal(first.kind, 'answer')
    assert.match(first.answers, /Body of C-01/)
    assert.match(first.answers, /Body of C-02/)
    const allowed = h.judge.questionInputs[0].allowedCognitions.map(item => item.cognitionId).sort()
    assert.deepEqual(allowed, ['C-01', 'C-02'])
    assert.equal(h.runtime.liveDecision.getTurnDeliveredRefKeys(executorId).has('C-01@1'), true)

    const dupReq = question(executorId, { requestId: 'question-dup' })
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: ['C-01'] })
    const dupPending = h.runtime.onInteraction(dupReq)
    await waitUntil(() => h.chat.cards.some(item => item.requestId === dupReq.requestId), 'duplicate reference should become a human card')
    await h.runtime.respondInteraction(dupReq.requestId, { kind: 'cancelled' })
    assert.equal((await dupPending).kind, 'cancelled')

    const retiredReq = question(executorId, { requestId: 'question-retired' })
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: ['C-06'] })
    const retiredPending = h.runtime.onInteraction(retiredReq)
    await waitUntil(() => h.chat.cards.some(item => item.requestId === retiredReq.requestId), 'retired reference should become a human card')
    await h.runtime.respondInteraction(retiredReq.requestId, { kind: 'cancelled' })
    assert.equal((await retiredPending).kind, 'cancelled')

    const outOfScopeReq = question(executorId, { requestId: 'question-out-of-scope' })
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: ['C-04'] })
    const outOfScopePending = h.runtime.onInteraction(outOfScopeReq)
    await waitUntil(() => h.chat.cards.some(item => item.requestId === outOfScopeReq.requestId), 'out-of-scope reference should become a human card')
    await h.runtime.respondInteraction(outOfScopeReq.requestId, { kind: 'cancelled' })
    assert.equal((await outOfScopePending).kind, 'cancelled')
  }

  // Abort reason routing: continued, timed_out, cancelled.
  {
    const { h, executorId } = fresh()
    await runningTicket(h, executorId, 'T-abort')
    const askController = new AbortController()
    const askReq = question(executorId, { requestId: 'abort-continued', signal: askController.signal, timeout: { mode: 'continue_in_background', callId: 'cont-1' } })
    askController.abort({ kind: 'ask_timed_out', callId: 'cont-1' })
    const askDecision = await h.runtime.onInteraction(askReq)
    assert.deepEqual(askDecision, { kind: 'continued', callId: 'cont-1' })
    assert.equal(h.storage.getContinuedQuestion('cont-1').ticketId, 'T-abort')

    const timeoutController = new AbortController()
    const timeoutReq = question(executorId, { requestId: 'abort-timeout', signal: timeoutController.signal })
    timeoutController.abort({ kind: 'timeout' })
    assert.deepEqual(await h.runtime.onInteraction(timeoutReq), { kind: 'timed_out' })

    const turnController = new AbortController()
    const turnReq = approval(executorId, { requestId: 'abort-turn', signal: turnController.signal })
    turnController.abort({ kind: 'turn_aborted' })
    assert.deepEqual(await h.runtime.onInteraction(turnReq), { kind: 'cancelled' })

    const peerController = new AbortController()
    const peerReq = question(executorId, { requestId: 'abort-peer', signal: peerController.signal })
    peerController.abort({ kind: 'peer_cancelled' })
    assert.deepEqual(await h.runtime.onInteraction(peerReq), { kind: 'cancelled' })
    assert.equal(h.storage.getContinuedQuestion('cont-1').ticketId, 'T-abort')
    await h.runtime.stopTickets({ mode: 'cancel', scope: 'ticket', ticketIds: ['T-abort'] })
    await h.runtime.drain()
    assert.equal(h.storage.getContinuedQuestion('cont-1'), null)
  }

  // Native continued reply resumes a blocked original ticket deterministically.
  {
    const { h, executorId } = fresh()
    await runningTicket(h, executorId, 'T-continued')
    const controller = new AbortController()
    const req = question(executorId, { requestId: 'abort-resume', signal: controller.signal, timeout: { mode: 'continue_in_background', callId: 'cont-resume' } })
    controller.abort({ kind: 'ask_timed_out', callId: 'cont-resume' })
    await h.runtime.onInteraction(req)
    await h.runtime.stopTickets({ mode: 'pause', scope: 'ticket', ticketIds: ['T-continued'] })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-continued').status, 'blocked')
    h.driver.emitInputCommitted(executorId, 'continued-reply-1', 'the missing answer', {
      origin: 'continued_reply',
      callId: 'cont-resume',
      at: h.clock.now(),
    })
    await h.runtime.drain()
    const resumed = h.storage.getTicket('T-continued')
    assert.equal(resumed.status, 'running')
    assert.equal(resumed.blockerCode, null)
    assert.equal(resumed.attempts.length, 2)
    assert.equal(resumed.attempts.at(-1).trigger, 'human_direct')
    assert.equal(resumed.attempts.at(-1).claimedSeq !== null, true)
    assert.equal(h.storage.getContinuedQuestion('cont-resume'), null)
  }

  // A continued reply for a blocked T1 must not be inserted into an unrelated running T2.
  {
    const { h, executorId } = fresh()
    await runningTicket(h, executorId, 'T-continued-1')
    const controller = new AbortController()
    const req = question(executorId, { requestId: 'abort-crosstalk', signal: controller.signal, timeout: { mode: 'continue_in_background', callId: 'cont-cross' } })
    controller.abort({ kind: 'ask_timed_out', callId: 'cont-cross' })
    await h.runtime.onInteraction(req)
    await h.runtime.stopTickets({ mode: 'pause', scope: 'ticket', ticketIds: ['T-continued-1'] })
    await h.runtime.drain()
    await runningTicket(h, executorId, 'T-continued-2')
    h.driver.emitInputCommitted(executorId, 'continued-cross-reply', 'wrong session', {
      origin: 'continued_reply',
      callId: 'cont-cross',
      at: h.clock.now(),
    })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-continued-1').status, 'blocked')
    assert.equal(h.storage.getTicket('T-continued-2').status, 'running')
    assert.ok(h.chat.alerts.some(alert => /拒绝串台/.test(alert.message)))
  }

  // TurnVerdict.request_references delivers full bodies on the same slot and keeps running.
  {
    const { h, executorId } = fresh()
    h.storage.commitCognitionBatch({ cognitionEvents: [cognitionCreated('C-01', { important: true })] })
    await runningTicket(h, executorId, 'T-verdict-refs')
    h.judge.verdicts.push({ kind: 'request_references', cognitionIds: ['C-01'], summary: 'needs the full reference' })
    h.clock.advance(100)
    h.driver.emitTurnEnd(executorId, { finalText: 'please send C-01', at: h.clock.now() })
    await h.runtime.drain()
    const referenceTicket = h.storage.getTicket('T-verdict-refs')
    assert.equal(referenceTicket.status, 'running')
    assert.equal(referenceTicket.attempts.length, 2)
    assert.equal(referenceTicket.attempts[0].outcome, 'reference_requested')
    assert.equal(referenceTicket.attempts[1].trigger, 'reference_delivery')
    assert.deepEqual(referenceTicket.attempts[1].deliveredRefKeys, ['C-01@1'])
    assert.equal(referenceTicket.pendingMessageIds.length, 1)
    assert.equal(h.driver.getSession(executorId).inbox.length, 1)
    assert.match(h.driver.getSession(executorId).inbox[0].text, /Body of C-01/)
    h.driver.claimNext(executorId, h.clock.now())
    await h.runtime.drain()
    h.clock.advance(100)
    h.driver.emitTurnEnd(executorId, { finalText: 'used the reference', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-verdict-refs').status, 'done')
  }

  // A reference already delivered by a question cannot be requested again by TurnVerdict.
  {
    const { h, executorId } = fresh()
    h.storage.commitCognitionBatch({ cognitionEvents: [cognitionCreated('C-01')] })
    await runningTicket(h, executorId, 'T-verdict-dup')
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: ['C-01'] })
    const answer = await h.runtime.onInteraction(question(executorId))
    assert.equal(answer.kind, 'answer')
    h.judge.verdicts.push({ kind: 'request_references', cognitionIds: ['C-01'] })
    h.clock.advance(100)
    h.driver.emitTurnEnd(executorId, { finalText: 'need it again', at: h.clock.now() })
    await h.runtime.drain()
    const blocked = h.storage.getTicket('T-verdict-dup')
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.blockerCode, 'need_clarification')
    assert.match(blocked.blockerMessage, /重复索取/)
  }

  // Human interjection in the settlement window prevents a silent reference dispatch.
  {
    const { h, executorId } = fresh()
    h.storage.commitCognitionBatch({ cognitionEvents: [cognitionCreated('C-01')] })
    await runningTicket(h, executorId, 'T-verdict-human')
    const gate = deferred()
    const started = deferred()
    h.judge.verdictHandler = async () => {
      started.resolve()
      await gate.promise
      return { kind: 'request_references', cognitionIds: ['C-01'] }
    }
    h.clock.advance(100)
    h.driver.emitTurnEnd(executorId, { finalText: 'need reference', at: h.clock.now() })
    await started.promise
    h.driver.enqueueHuman(executorId, 'human-in-window', 'actually do something else', h.clock.now())
    await waitUntil(() => h.runtime.engine.deferredEventCount(executorId) === 1, 'human interjection not queued in settlement window')
    gate.resolve()
    await h.runtime.drain()
    const blocked = h.storage.getTicket('T-verdict-human')
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.blockerCode, 'need_clarification')
    assert.match(blocked.blockerMessage, /人类插话/)
    assert.equal(blocked.latestReply, 'need reference')
    assert.ok(h.judge.observedInputs.length >= 1, 'window human interjection must drain into observedSlot after verdict exit')
  }

  // turnDeliveredRefKeys is cleared on normal turn_end settlement, allowing a fresh ticket to request C-01@1.
  {
    const { h, executorId } = fresh()
    h.storage.commitCognitionBatch({ cognitionEvents: [cognitionCreated('C-01')] })
    await runningTicket(h, executorId, 'T-ref-clear-1')
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: ['C-01'] })
    const first = await h.runtime.onInteraction(question(executorId))
    assert.equal(first.kind, 'answer')
    assert.equal(h.runtime.liveDecision.getTurnDeliveredRefKeys(executorId).has('C-01@1'), true)
    h.clock.advance(100)
    h.driver.emitTurnEnd(executorId, { finalText: 'finished 1', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-ref-clear-1').status, 'done')
    assert.equal(h.runtime.liveDecision.getTurnDeliveredRefKeys(executorId).size, 0)

    await runningTicket(h, executorId, 'T-ref-clear-2')
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: ['C-01'] })
    const second = await h.runtime.onInteraction(question(executorId))
    assert.equal(second.kind, 'answer')
  }

  // DSH reject(note) records audit and injects note same-turn via ifBusyOnly steer.
  {
    const { h, executorId } = fresh()
    await runningTicket(h, executorId, 'T-reject-note')
    const req = approval(executorId)
    const pending = h.runtime.onInteraction(req)
    await waitUntil(() => h.chat.cards.some(card => card.requestId === req.requestId), 'approval card missing')
    await h.runtime.respondInteraction(req.requestId, { kind: 'reject', note: 'do not run rm -rf' })
    const decision = await pending
    await h.runtime.drain()
    assert.equal(decision.kind, 'reject')
    assert.ok(h.driver.getSession(executorId).inbox.some(msg => msg.origin === 'ria_steer' && msg.ifBusyOnly === true && msg.text === 'do not run rm -rf'))
  }

  // Reference delivery failure settles Fail-closed.
  {
    const { h, executorId } = fresh()
    h.storage.commitCognitionBatch({ cognitionEvents: [cognitionCreated('C-01')] })
    await runningTicket(h, executorId, 'T-verdict-fail')
    h.judge.verdicts.push({ kind: 'request_references', cognitionIds: ['C-01'] })
    h.driver.failNextDispatch(executorId, 'reference dispatch failed')
    h.clock.advance(100)
    h.driver.emitTurnEnd(executorId, { finalText: 'need reference', at: h.clock.now() })
    await h.runtime.drain()
    const failed = h.storage.getTicket('T-verdict-fail')
    assert.equal(failed.status, 'blocked')
    assert.equal(failed.blockerCode, 'environment_lost')
    assert.match(failed.blockerMessage, /参考资料投递失败/)
  }

  console.log('interaction, racing, abort, continued and reference tests passed')
} finally {
  for (const h of harnesses) h.cleanup()
}
