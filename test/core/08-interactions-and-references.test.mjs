import assert from 'node:assert/strict'
import { overviewCollectionId, readDailyLogs, referenceCollectionId, utcDate, workspaceOverviewRefId } from '../../dist/index.js'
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

  // An assessing slot cancelled before opening emits neither event; opened/settled stay paired.
  {
    const { h, executorId } = fresh()
    const events = []
    const off = h.runtime.liveDecision.onSlotChanged(event => events.push(event))
    const abort = new AbortController()
    abort.abort()
    const aborted = await h.runtime.liveDecision.handleInteraction({
      requestId: 'slot-aborted-before-open',
      executorId,
      kind: 'approval',
      toolName: 'bash',
      signal: abort.signal,
    })
    assert.equal(aborted.kind, 'cancelled')
    assert.deepEqual(events, [], 'unopened assessing slot cancellation must not emit settled')

    const req = {
      requestId: 'slot-paired-1',
      executorId,
      kind: 'approval',
      toolName: 'bash',
      signal: new AbortController().signal,
    }
    const pending = h.runtime.liveDecision.handleInteraction(req)
    await waitUntil(() => events.some(event => event.kind === 'opened' && event.card.requestId === req.requestId))
    const settled = h.runtime.liveDecision.trySettle(req.requestId, { kind: 'allow_once' }, 'chat')
    assert.equal(settled.ok, true)
    await pending
    assert.deepEqual(events.map(event => event.kind), ['opened', 'settled'])
    off()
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
    const nativeDetail = { toolName: 'bash', arguments: { command: 'echo hi' }, reason: '提权审批' }
    const req2 = approval(executorId, {
      detail: nativeDetail,
      fallbackToNativeUi: async () => {
        called2.resolve()
        return await nativeWin.promise
      },
    })
    const pending2 = h.runtime.onInteraction(req2)
    await called2.promise
    assert.deepEqual(h.chat.cards.find(item => item.requestId === req2.requestId)?.detail, nativeDetail)
    nativeWin.resolve({ kind: 'allow_once' })
    assert.equal((await pending2).kind, 'allow_once')
    assert.ok(h.chat.interactionSettled.some(item => item.requestId === req2.requestId
      && item.winner === 'native_ui'
      && item.outcome === 'allow_once'))
    assert.equal(h.chat.interactionSettled.some(item => item.requestId === req1.requestId), false)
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
    assert.ok(h.driver.getSession(executorId).inbox.some(msg =>
      msg.origin === 'ria_steer'
      && msg.ifBusyOnly === true
      && msg.text === '[用户拒绝了上述工具审批并附说明：do not run rm -rf]'
    ))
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

  // Auto-assessment settles with winner='assessing'; retired reference card includes replacedBy hint;
  // timed_out and continued emit audit + system alert.
  {
    const { h, executorId } = fresh()
    h.storage.commitCognitionBatch({
      cognitionEvents: [
        cognitionCreated('C-new'),
        cognitionCreated('C-old'),
        { cognitionId: 'C-old', type: 'cognition.retired', source: 'user', reason: 'superseded', at: 2, payload: { replacedBy: 'C-new' } },
      ],
    })
    await runningTicket(h, executorId, 'T-assess-meta')
    h.judge.approvals.push({ decision: 'allow_once', reason: 'safe' })
    const autoReq = approval(executorId, { requestId: 'req-auto-winner' })
    assert.equal((await h.runtime.onInteraction(autoReq)).kind, 'allow_once')
    const lateAuto = await h.runtime.respondInteraction('req-auto-winner', { kind: 'reject' })
    assert.equal(lateAuto.code, 'already_decided')
    assert.equal(lateAuto.winner, 'assessing')

    h.judge.questions.push({ kind: 'reference_request', cognitionIds: ['C-old'] })
    const retReq = question(executorId, { requestId: 'req-retired-hint' })
    const retPending = h.runtime.onInteraction(retReq)
    await waitUntil(() => h.chat.cards.some(c => c.requestId === 'req-retired-hint'), 'retired card missing')
    const retCard = h.chat.cards.find(c => c.requestId === 'req-retired-hint')
    assert.match(retCard.hint ?? '', /C-new/)
    await h.runtime.respondInteraction('req-retired-hint', { kind: 'cancelled' })
    await retPending

    const tCtrl = new AbortController()
    tCtrl.abort({ kind: 'timeout' })
    await h.runtime.onInteraction(approval(executorId, { requestId: 'req-timeout-audit', signal: tCtrl.signal }))
    const auditLogs = await readDailyLogs(h.root, 'audit', utcDate(h.clock.now()))
    assert.ok(auditLogs.some(e => e.event === 'interaction.timed_out' && e.requestId === 'req-timeout-audit'))
    assert.ok(h.chat.alerts.some(a => /已超时/.test(a.message)))
  }

  // Chat-side answerContinuedQuestion: direct on running, resumes blocked on idle, blocks crosstalk when T2 runs.
  {
    const { h, executorId } = fresh()
    await runningTicket(h, executorId, 'T-chat-cont-1')
    h.storage.putContinuedQuestion({ callId: 'cc-run', ticketId: 'T-chat-cont-1', executorId, questionsJson: '[]', createdAt: 1000 })
    const onRun = await h.runtime.answerContinuedQuestion('cc-run', { a: 'yes' })
    assert.equal(onRun.ok, true)
    assert.equal(h.storage.getContinuedQuestion('cc-run'), null)

    await h.runtime.stopTickets({ mode: 'pause', scope: 'ticket', ticketIds: ['T-chat-cont-1'] })
    await h.runtime.drain()
    h.storage.putContinuedQuestion({ callId: 'cc-blocked', ticketId: 'T-chat-cont-1', executorId, questionsJson: '[]', createdAt: 1001 })
    const onBlocked = await h.runtime.answerContinuedQuestion('cc-blocked', { a: 'resume now' })
    assert.equal(onBlocked.ok, true)
    assert.equal(h.storage.getTicket('T-chat-cont-1').status, 'running')
    assert.equal(h.storage.getContinuedQuestion('cc-blocked'), null)

    await h.runtime.stopTickets({ mode: 'pause', scope: 'ticket', ticketIds: ['T-chat-cont-1'] })
    await h.runtime.drain()
    await runningTicket(h, executorId, 'T-chat-cont-2')
    h.storage.putContinuedQuestion({ callId: 'cc-cross', ticketId: 'T-chat-cont-1', executorId, questionsJson: '[]', createdAt: 1002 })
    const crosstalk = await h.runtime.answerContinuedQuestion('cc-cross', { a: 'nope' })
    assert.equal(crosstalk.ok, false)
    assert.equal(crosstalk.code, 'crosstalk_blocked')
    assert.equal(crosstalk.runningTicketId, 'T-chat-cont-2')
    assert.notEqual(h.storage.getContinuedQuestion('cc-cross'), null)
  }

  // Native continued_reply immediately followed by turn_end must not race past resumeFromContinued.
  {
    const { h, executorId } = fresh()
    await runningTicket(h, executorId, 'T-cont-fast-end')
    await h.runtime.stopTickets({ mode: 'pause', scope: 'ticket', ticketIds: ['T-cont-fast-end'] })
    await h.runtime.drain()
    h.storage.putContinuedQuestion({ callId: 'cc-fast', ticketId: 'T-cont-fast-end', executorId, questionsJson: '[]', createdAt: 1000 })
    h.driver.emitInputCommitted(executorId, 'cont-fast-m', 'answered', { origin: 'continued_reply', callId: 'cc-fast', at: 1100 })
    h.driver.emitTurnEnd(executorId, { finalText: 'completed right after continued reply', at: 1101 })
    await h.runtime.drain()
    const finalTicket = h.storage.getTicket('T-cont-fast-end')
    assert.equal(finalTicket.status, 'done')
    assert.equal(finalTicket.latestReply, 'completed right after continued reply')
  }

  // observedSlot landing backfills ticketId onto an already-active LiveDecisionSlot on the same executor.
  {
    const { h, executorId } = fresh()
    const req = approval(executorId, { requestId: 'req-backfill-slot' })
    const pending = h.runtime.onInteraction(req)
    await waitUntil(() => h.runtime.liveDecision.activeSlots(executorId).length === 1, 'slot not active')
    assert.equal(h.runtime.liveDecision.activeSlots(executorId)[0].ticketId, null)
    h.judge.observedResults.push({ kind: 'new_task', goal: 'backfill active slot', accessMode: 'write' })
    h.driver.enqueueHuman(executorId, 'human-bf', 'do this observed task', 1100)
    await h.runtime.drain()
    const created = h.storage.listTickets()[0]
    assert.equal(h.runtime.liveDecision.activeSlots(executorId)[0].ticketId, created.ticketId)
    await h.runtime.respondInteraction('req-backfill-slot', { kind: 'allow_once' })
    await pending
  }

  // Project overview virtual reference: on-demand delivery across assessQuestion and
  // TurnVerdict.request_references, with same-version dedup, update refresh, and scope isolation.
  {
    const { h, executorId, workspaceId } = fresh()
    const ws = h.storage.getWorkspace(workspaceId)
    h.storage.updateWorkspace({ ...ws, name: 'Alpha', overview: 'ALPHA-OVERVIEW-V1', onboardedAt: 1000, updatedAt: 1000 })
    const otherSeeded = seedWorkspaceAndExecutor(h, { cwd: '/tmp/other-ws-ref', executorId: 'exec-other-ws', workspaceId: 'ws-other', workspaceName: 'Other' })
    const otherWs = h.storage.getWorkspace(otherSeeded.workspaceId)
    h.storage.updateWorkspace({ ...otherWs, overview: 'OTHER-SECRET-OVERVIEW', onboardedAt: 1000, updatedAt: 1000 })
    h.storage.commitCognitionBatch({
      cognitionEvents: [
        cognitionCreated('C-priv-user', { scope: 'user', body: 'PRIVATE-USER-SECRET' }),
        cognitionCreated('C-alpha-fact', { scope: `project:${workspaceId}`, body: 'ALPHA-FACT' }),
      ],
    })
    const overviewId = workspaceOverviewRefId(workspaceId)
    const otherOverviewId = workspaceOverviewRefId(otherSeeded.workspaceId)
    await runningTicket(h, executorId, 'T-overview-ref')

    // 1) assessQuestion delivers overview silently in-turn and excludes user/other-project items.
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: [overviewId] })
    const q1 = await h.runtime.onInteraction(question(executorId, { requestId: 'q-overview-1' }))
    assert.equal(q1.kind, 'answer')
    assert.match(q1.answers, new RegExp(`\\[${overviewId}\\] 项目概览（Alpha）`))
    assert.match(q1.answers, /ALPHA-OVERVIEW-V1/)
    const qAllowedIds = h.judge.questionInputs.at(-1).allowedCognitions.map(item => item.cognitionId)
    assert.equal(qAllowedIds[0], overviewId, 'project overview must appear first in allowedCognitions')
    assert.equal(qAllowedIds.includes('C-priv-user'), false, 'user-scoped cognition must never leak into allowedCognitions')
    assert.equal(qAllowedIds.includes(otherOverviewId), false, 'other workspace overview must never leak into allowedCognitions')

    // 2) Same-version duplicate in assessQuestion fails closed to ask_human.
    const dupQ = question(executorId, { requestId: 'q-overview-dup' })
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: [overviewId] })
    const dupQPending = h.runtime.onInteraction(dupQ)
    await waitUntil(() => h.chat.cards.some(item => item.requestId === dupQ.requestId), 'duplicate overview question must fall back to ask_human')
    await h.runtime.respondInteraction(dupQ.requestId, { kind: 'cancelled' })
    assert.equal((await dupQPending).kind, 'cancelled')

    // 3) Requesting another workspace's overview in assessQuestion fails closed to ask_human.
    const foreignQ = question(executorId, { requestId: 'q-overview-foreign' })
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: [otherOverviewId] })
    const foreignQPending = h.runtime.onInteraction(foreignQ)
    await waitUntil(() => h.chat.cards.some(item => item.requestId === foreignQ.requestId), 'foreign overview question must fail closed to ask_human')
    await h.runtime.respondInteraction(foreignQ.requestId, { kind: 'cancelled' })
    assert.equal((await foreignQPending).kind, 'cancelled')

    // 4) Requesting the already-delivered same overview version via TurnVerdict.request_references in the same turn is blocked (anti-loop across both paths).
    h.judge.verdicts.push({ kind: 'request_references', cognitionIds: [overviewId], summary: 'dup across paths' })
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'please send overview again', at: h.clock.now() })
    await h.runtime.drain()
    const blockedDup = h.storage.getTicket('T-overview-ref')
    assert.equal(blockedDup.status, 'blocked')
    assert.match(blockedDup.blockerMessage, /同版本已交付/)
    // Verify evaluateTurnVerdict also received allowedCognitions containing overviewId without user/foreign leaks.
    const lastVerdictInput = h.judge.verdictInputs.at(-1)
    assert.ok(lastVerdictInput.allowedCognitions.some(item => item.cognitionId === overviewId))
    assert.equal(lastVerdictInput.allowedCognitions.some(item => item.cognitionId === 'C-priv-user'), false)
    assert.equal(lastVerdictInput.allowedCognitions.some(item => item.cognitionId === otherOverviewId), false)

    // 5) Fresh ticket: TurnVerdict.request_references delivers overview body, blocks duplicate,
    //    then allows one new delivery after workspace.overview text actually changes, and blocks foreign overview.
    await h.runtime.stopTickets({ mode: 'cancel', scope: 'ticket', ticketIds: ['T-overview-ref'] })
    await h.runtime.drain()
    await runningTicket(h, executorId, 'T-overview-verdict')
    h.judge.verdicts.push({ kind: 'request_references', cognitionIds: [overviewId], summary: 'needs project overview' })
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'need overview', at: h.clock.now() })
    await h.runtime.drain()
    const afterFirstDelivery = h.storage.getTicket('T-overview-verdict')
    assert.equal(afterFirstDelivery.status, 'running')
    assert.equal(afterFirstDelivery.attempts.length, 2)
    const deliveredPayload = h.driver.getSession(executorId).inbox.at(-1).text
    assert.match(deliveredPayload, /ALPHA-OVERVIEW-V1/)
    h.driver.claimNext(executorId)
    await h.runtime.drain()

    // Updating workspace.overview text changes the content-derived version so one updated delivery succeeds.
    h.storage.updateWorkspace({ ...h.storage.getWorkspace(workspaceId), overview: 'ALPHA-OVERVIEW-V2', onboardedAt: 2000, updatedAt: 2000 })
    h.judge.verdicts.push({ kind: 'request_references', cognitionIds: [overviewId], summary: 'needs updated overview' })
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'need v2 overview', at: h.clock.now() })
    await h.runtime.drain()
    const afterV2Delivery = h.storage.getTicket('T-overview-verdict')
    assert.equal(afterV2Delivery.status, 'running')
    assert.equal(afterV2Delivery.attempts.length, 3)
    const deliveredV2 = h.driver.getSession(executorId).inbox.at(-1).text
    assert.match(deliveredV2, /ALPHA-OVERVIEW-V2/)
    h.driver.claimNext(executorId)
    await h.runtime.drain()

    // Requesting a foreign workspace's overview via TurnVerdict.request_references is rejected as out of scope.
    h.judge.verdicts.push({ kind: 'request_references', cognitionIds: [otherOverviewId], summary: 'foreign overview' })
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'need other workspace overview', at: h.clock.now() })
    await h.runtime.drain()
    const foreignBlocked = h.storage.getTicket('T-overview-verdict')
    assert.equal(foreignBlocked.status, 'blocked')
    assert.match(foreignBlocked.blockerMessage, /超出允许范围/)
  }

  // Reference collections: grouped delivery across both request paths, overview collection,
  // same-version dedup, member-update refresh, foreign-scope isolation and exact-id compatibility.
  {
    const { h, executorId, workspaceId } = fresh()
    const ws = h.storage.getWorkspace(workspaceId)
    h.storage.updateWorkspace({ ...ws, name: 'Collections', overview: 'COLLECTION-OVERVIEW-V1', onboardedAt: 1000, updatedAt: 1000 })
    const other = seedWorkspaceAndExecutor(h, { cwd: '/tmp/collection-other', executorId: 'exec-collection-other', workspaceName: 'Other' })
    h.storage.commitCognitionBatch({
      cognitionEvents: [
        cognitionCreated('C-col-rule-1', { scope: `project:${workspaceId}`, kind: 'rule', title: 'Rule One', body: 'RULE-ONE-BODY' }),
        cognitionCreated('C-col-rule-2', { scope: `project:${workspaceId}`, kind: 'rule', title: 'Rule Two', body: 'RULE-TWO-BODY' }),
        cognitionCreated('C-col-global-rule', { scope: 'global', kind: 'rule', title: 'Global Rule', body: 'GLOBAL-RULE-BODY' }),
        cognitionCreated('C-col-user', { scope: 'user', kind: 'preference', title: 'User Secret', body: 'USER-COLLECTION-SECRET' }),
        cognitionCreated('C-col-other-rule', { scope: `project:${other.workspaceId}`, kind: 'rule', title: 'Other Rule', body: 'OTHER-COLLECTION-BODY' }),
      ],
    })
    const overviewRefId = workspaceOverviewRefId(workspaceId)
    const legacyOverviewAlias = overviewCollectionId(workspaceId)
    const projectRuleCollection = referenceCollectionId(`project:${workspaceId}`, 'rule')
    const foreignRuleCollection = referenceCollectionId(`project:${other.workspaceId}`, 'rule')
    await runningTicket(h, executorId, 'T-collection-refs')

    // 1) assessQuestion: the single overview entry and multi-member collections return complete bodies.
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: [overviewRefId] })
    const overviewAnswer = await h.runtime.onInteraction(question(executorId, { requestId: 'q-col-overview' }))
    assert.equal(overviewAnswer.kind, 'answer')
    assert.ok(overviewAnswer.answers.includes('[' + overviewRefId + '] 项目概览（Collections）'))
    assert.ok(overviewAnswer.answers.includes('COLLECTION-OVERVIEW-V1'))
    assert.equal(overviewAnswer.answers.includes('项目概览合集'), false)

    h.judge.questions.push({ kind: 'reference_request', cognitionIds: [projectRuleCollection] })
    const collectionAnswer = await h.runtime.onInteraction(question(executorId, { requestId: 'q-col-rules' }))
    assert.equal(collectionAnswer.kind, 'answer')
    assert.ok(collectionAnswer.answers.includes('[' + projectRuleCollection + '] 项目规则合集（成员 2）'))
    assert.ok(collectionAnswer.answers.includes('RULE-ONE-BODY'))
    assert.ok(collectionAnswer.answers.includes('RULE-TWO-BODY'))
    assert.equal(collectionAnswer.answers.includes('GLOBAL-RULE-BODY'), false)
    assert.equal(collectionAnswer.answers.includes('USER-COLLECTION-SECRET'), false)
    assert.equal(collectionAnswer.answers.includes('OTHER-COLLECTION-BODY'), false)
    const lastQuestionInput = h.judge.questionInputs.at(-1)
    assert.equal(lastQuestionInput.allowedCognitions.some(item => item.cognitionId === 'C-col-user'), false)
    assert.equal(lastQuestionInput.allowedCognitions.some(item => item.cognitionId === 'C-col-other-rule'), false)

    // 2) Same-version duplicate collection question fails closed to a human card.
    const dupQuestion = question(executorId, { requestId: 'q-col-dup' })
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: [projectRuleCollection] })
    const dupPending = h.runtime.onInteraction(dupQuestion)
    await waitUntil(() => h.chat.cards.some(item => item.requestId === dupQuestion.requestId), 'duplicate collection question must fall back to ask_human')
    await h.runtime.respondInteraction(dupQuestion.requestId, { kind: 'cancelled' })
    assert.equal((await dupPending).kind, 'cancelled')

    // 3) Foreign-project collection question fails closed to a human card.
    const foreignQuestion = question(executorId, { requestId: 'q-col-foreign' })
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: [foreignRuleCollection] })
    const foreignPending = h.runtime.onInteraction(foreignQuestion)
    await waitUntil(() => h.chat.cards.some(item => item.requestId === foreignQuestion.requestId), 'foreign collection question must fall back to ask_human')
    await h.runtime.respondInteraction(foreignQuestion.requestId, { kind: 'cancelled' })
    assert.equal((await foreignPending).kind, 'cancelled')

    // 4) Updating one member changes the collection version and TurnVerdict returns all current members again.
    h.storage.commitCognitionBatch({
      cognitionEvents: [{
        cognitionId: 'C-col-rule-1',
        type: 'cognition.updated',
        source: 'user',
        reason: 'update collection member',
        at: 2,
        payload: { patch: { body: 'RULE-ONE-BODY-V2' } },
      }],
    })
    assert.equal(h.storage.getCognition('C-col-rule-1').version, 2)
    h.judge.verdicts.push({ kind: 'request_references', cognitionIds: [projectRuleCollection], summary: 'need project rules collection' })
    h.clock.advance(100)
    h.driver.emitTurnEnd(executorId, { finalText: 'please send the project rules collection', at: h.clock.now() })
    await h.runtime.drain()
    const delivered = h.storage.getTicket('T-collection-refs')
    assert.equal(delivered.status, 'running')
    assert.equal(delivered.attempts.length, 2)
    assert.equal(delivered.attempts[0].outcome, 'reference_requested')
    assert.equal(delivered.attempts[1].trigger, 'reference_delivery')
    assert.ok(delivered.attempts[1].deliveredRefKeys.some(key => key.startsWith(projectRuleCollection + '@')))
    assert.ok(delivered.attempts[1].deliveredRefKeys.includes('C-col-rule-1@2'))
    assert.ok(delivered.attempts[1].deliveredRefKeys.includes('C-col-rule-2@1'))
    const deliveredText = h.driver.getSession(executorId).inbox.at(-1).text
    assert.ok(deliveredText.includes('[' + projectRuleCollection + '] 项目规则合集（成员 2）'))
    assert.ok(deliveredText.includes('RULE-ONE-BODY-V2'))
    assert.ok(deliveredText.includes('RULE-TWO-BODY'))
    assert.equal(deliveredText.includes('OTHER-COLLECTION-BODY'), false)

    // 5) Repeating the same collection version is blocked.
    h.driver.claimNext(executorId)
    await h.runtime.drain()
    h.judge.verdicts.push({ kind: 'request_references', cognitionIds: [projectRuleCollection], summary: 'duplicate collection' })
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'need the collection again', at: h.clock.now() })
    await h.runtime.drain()
    const dupBlocked = h.storage.getTicket('T-collection-refs')
    assert.equal(dupBlocked.status, 'blocked')
    assert.ok(dupBlocked.blockerMessage.includes('同版本已交付'))

    // 6) Exact single-member ids remain compatible; foreign collection ids stay out of scope.
    await runningTicket(h, executorId, 'T-collection-single')
    h.judge.verdicts.push({ kind: 'request_references', cognitionIds: ['C-col-rule-2'], summary: 'need one member' })
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'need just C-col-rule-2', at: h.clock.now() })
    await h.runtime.drain()
    const singleDelivered = h.storage.getTicket('T-collection-single')
    assert.equal(singleDelivered.status, 'running')
    assert.ok(singleDelivered.attempts[1].deliveredRefKeys.includes('C-col-rule-2@1'))
    h.driver.claimNext(executorId)
    await h.runtime.drain()
    h.judge.verdicts.push({ kind: 'request_references', cognitionIds: [foreignRuleCollection], summary: 'foreign collection' })
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'need foreign collection', at: h.clock.now() })
    await h.runtime.drain()
    const foreignBlocked = h.storage.getTicket('T-collection-single')
    assert.equal(foreignBlocked.status, 'blocked')
    assert.ok(foreignBlocked.blockerMessage.includes('超出允许范围'))

    // 7) A collection plus one of its own member ids in the same request is delivered idempotently.
    await runningTicket(h, executorId, 'T-collection-mixed')
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: [projectRuleCollection, 'C-col-rule-1'] })
    const mixedAnswer = await h.runtime.onInteraction(question(executorId, { requestId: 'q-col-mixed' }))
    assert.equal(mixedAnswer.kind, 'answer')
    assert.ok(mixedAnswer.answers.includes('[' + projectRuleCollection + '] 项目规则合集（成员 2）'))
    assert.ok(mixedAnswer.answers.includes('RULE-ONE-BODY-V2'))
    assert.ok(mixedAnswer.answers.includes('RULE-TWO-BODY'))

    // 8) The legacy overview-collection alias still resolves to the single overview reference.
    await runningTicket(h, executorId, 'T-collection-alias')
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: [legacyOverviewAlias] })
    const aliasAnswer = await h.runtime.onInteraction(question(executorId, { requestId: 'q-col-alias' }))
    assert.equal(aliasAnswer.kind, 'answer')
    assert.ok(aliasAnswer.answers.includes('[' + overviewRefId + '] 项目概览（Collections）'))
    assert.ok(aliasAnswer.answers.includes('COLLECTION-OVERVIEW-V1'))
    assert.equal(aliasAnswer.answers.includes('项目概览合集'), false)
  }

  console.log('interaction, racing, abort, continued and reference tests passed')
} finally {
  for (const h of harnesses) h.cleanup()
}
