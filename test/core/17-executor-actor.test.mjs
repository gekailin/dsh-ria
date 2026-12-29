import assert from 'node:assert/strict'
import { ExecutorActor } from '../../dist/supervisor/runtime/executor-actor.js'
import { applyExecutorReset } from '../../dist/supervisor/runtime/executor-reset.js'
import { TicketRuntimeState } from '../../dist/supervisor/runtime/ticket-runtime-state.js'
import { TurnContextAssistQuota } from '../../dist/supervisor/runtime/turn-quota.js'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'

// 1. Window union and generation transitions.
{
  const actor = new ExecutorActor()
  assert.equal(actor.windowState.kind, 'idle')
  const g0 = actor.generation
  actor.setVerdict({
    ticketId: 'T-1', executorId: 'exec-1', attemptNo: 1, claimedSeq: 1, endSeq: 2, commitSeq: 2,
    baseVersion: 3, snapshot: {}, transientRetry: false, transientError: null, allowWaitingBackground: true,
  })
  assert.equal(actor.windowState.kind, 'verdict')
  assert.ok(actor.generation > g0)
  assert.equal(actor.clearVerdict('T-other'), false)
  assert.equal(actor.clearVerdict('T-1'), true)
  assert.equal(actor.windowState.kind, 'idle')
  actor.setPostHoc(); assert.equal(actor.windowState.kind, 'posthoc')
  assert.equal(actor.clearPostHoc(), true); assert.equal(actor.windowState.kind, 'idle')
  actor.setContinued(null); assert.equal(actor.windowState.kind, 'continued')
  assert.equal(actor.clearContinued(), true); assert.equal(actor.windowState.kind, 'idle')
  actor.setObserved(true); assert.equal(actor.windowState.kind, 'observed')
  actor.setObserved(false); assert.equal(actor.windowState.kind, 'idle')
}

// 2. Runtime state facades are backed by per-executor actors.
{
  const state = new TicketRuntimeState()
  state.activeVerdicts.set('T-2', {
    ticketId: 'T-2', executorId: 'exec-2', attemptNo: 1, claimedSeq: 1, endSeq: 2, commitSeq: 2,
    baseVersion: 1, snapshot: {}, transientRetry: false, transientError: null, allowWaitingBackground: true,
  })
  assert.equal(state.actor('exec-2').windowState.kind, 'verdict')
  assert.equal(state.activeVerdicts.has('T-2'), true)
  assert.equal(state.activeVerdicts.delete('T-2'), true)
  assert.equal(state.actor('exec-2').windowState.kind, 'idle')
  state.postHocBusy.add('exec-2')
  assert.equal(state.actor('exec-2').windowState.kind, 'posthoc')
  state.postHocBusy.delete('exec-2')
  state.continuedResumeBusy.add('exec-2')
  assert.equal(state.actor('exec-2').windowState.kind, 'continued')
  state.continuedResumeBusy.delete('exec-2')
  state.setObservedWindow('exec-2', true)
  assert.equal(state.actor('exec-2').windowState.kind, 'observed')
  state.setObservedWindow('exec-2', false)
  state.deferredEvents.set('exec-2', [{ type: 'anomaly', executorId: 'exec-2', kind: 'error', at: 1 }])
  assert.equal(state.deferredEventCount('exec-2'), 1)
  state.deferredEvents.delete('exec-2')
  assert.equal(state.deferredEventCount('exec-2'), 0)
  assert.equal(state.turnContextAssistQuota.reserve('T-quota'), true)
  assert.equal(state.turnContextAssistQuota.hasUsed('T-quota'), true)
  assert.equal(state.turnContextAssistQuota.commit('T-quota'), true)
  assert.deepEqual(state.turnContextAssistQuota.snapshotUsed(), ['T-quota'])
  state.clearTurnScopedSets()
  assert.equal(state.turnContextAssistQuota.hasUsed('T-quota'), false)
}

// 2b. TurnContextAssistQuota distinguishes in-flight reservations from committed uses.
{
  const quota = new TurnContextAssistQuota()
  assert.equal(quota.reserve('T-a'), true)
  assert.equal(quota.reserve('T-a'), false, 'concurrent second reservation must fail')
  assert.equal(quota.hasUsed('T-a'), true)
  assert.deepEqual(quota.snapshotUsed(), [], 'in-flight reservation is not reported as committed')
  assert.equal(quota.commit('T-a'), true)
  assert.equal(quota.isCommitted('T-a'), true)
  assert.deepEqual(quota.snapshotUsed(), ['T-a'])
  assert.equal(quota.reserve('T-a'), false)
  quota.release('T-a')
  assert.equal(quota.hasUsed('T-a'), true, 'release must not undo a committed use')
  assert.equal(quota.reserve('T-b'), true)
  quota.release('T-b')
  assert.equal(quota.reserve('T-b'), true, 'releasing an in-flight reservation allows retry')
  quota.resetForNewTurn()
  assert.equal(quota.hasUsed('T-a'), false)
}

// 3. Per-executor FIFO mailbox serializes async work.
{
  const state = new TicketRuntimeState()
  const order = []
  const first = state.enqueue('exec-3', async () => {
    order.push('start-1')
    await Promise.resolve()
    order.push('end-1')
  })
  const second = state.enqueue('exec-3', async () => {
    order.push('start-2')
    order.push('end-2')
  })
  await Promise.all([first, second])
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2'])
}

// 4. Strict window exclusivity: cannot overwrite an active window, and stale generation cannot clear a newer window.
{
  const actor = new ExecutorActor()
  const gObserved = actor.tryEnterObserved()
  assert.ok(gObserved !== null && gObserved > 0)
  assert.equal(actor.tryEnterObserved(), null, 'tryEnterObserved must fail closed when non-idle')
  assert.throws(() => actor.setPostHoc(), /window transition violation/)
  assert.throws(() => actor.setContinued('T-x'), /window transition violation/)
  assert.throws(() => actor.setVerdict({
    ticketId: 'T-x', executorId: 'exec-x', attemptNo: 1, claimedSeq: 1, endSeq: 2, commitSeq: 2,
    baseVersion: 1, snapshot: {}, transientRetry: false, transientError: null, allowWaitingBackground: true,
  }), /window transition violation/)
  assert.equal(actor.clearObserved(gObserved + 99), false, 'stale generation must not clear active observed window')
  assert.equal(actor.windowState.kind, 'observed')
  assert.equal(actor.clearObserved(gObserved), true)
  assert.equal(actor.windowState.kind, 'idle')
}

// 5. Outbound Chat effect inside onExecutorEvent never deadlocks or blocks same-executor control/domain events.
{
  const h = makeHarness()
  try {
    const cwd = '/tmp/actor-no-deadlock'
    const { executorId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-live', mode: 'observe' })
    let releaseChat
    const chatGate = new Promise(resolve => { releaseChat = resolve })
    let chatEntered
    const chatEnteredPromise = new Promise(resolve => { chatEntered = resolve })
    let reentrantCompleted = false

    const originalUserMsg = h.chat.notifySessionUserMessage.bind(h.chat)
    h.chat.notifySessionUserMessage = async msg => {
      chatEntered()
      // Re-entrantly deliver and await a same-executor control event while outbound Chat IO is in flight.
      await h.runtime.onExecutorEvent({
        type: 'meta_changed',
        executorId,
        patch: { title: 'Renamed While Notifying' },
        at: 1005,
      })
      reentrantCompleted = true
      await chatGate
      await originalUserMsg(msg)
    }

    // Short confirmation triggers outbound notifySessionUserMessage directly without opening observed window.
    const firstEvent = h.runtime.onExecutorEvent({
      type: 'input_committed',
      executorId,
      seq: 1,
      origin: 'human',
      text: 'ok',
      at: 1001,
    })
    await chatEnteredPromise
    // While firstEvent's outbound Chat notification is blocked, another domain event on the same executor must also not block.
    await h.runtime.onExecutorEvent({
      type: 'meta_changed',
      executorId,
      patch: { archived: true },
      at: 1006,
    })
    assert.equal(reentrantCompleted, true, 're-entrant same-executor event must complete without deadlocking actor mailbox')
    assert.equal(h.storage.getExecutor(executorId).archived, true, 'archived control event must not be head-of-line blocked by slow Chat IO')
    releaseChat()
    await firstEvent
    await h.runtime.drain()
  } finally {
    h.cleanup()
  }
}

// 6. Stale post-hoc attribution cancelled by executor close must not commit a late settlement.
{
  const h = makeHarness()
  try {
    const cwd = '/tmp/actor-posthoc-gen'
    const { executorId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-posthoc' })
    await h.runtime.createTicket({
      ticketId: 'T-ph',
      goal: 'blocked candidate for posthoc',
      driverId: 'dsh',
      workspaceCwd: cwd,
      preferredExecutorId: executorId,
      at: 1000,
    })
    h.driver.claimNext(executorId, 1001)
    await h.runtime.drain()
    h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'need details' })
    h.driver.emitTurnEnd(executorId, { finalText: 'please clarify', at: 1002 })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-ph').status, 'blocked')

    let releaseJudge
    const judgeGate = new Promise(resolve => { releaseJudge = resolve })
    let judgeEntered
    const judgeEnteredPromise = new Promise(resolve => { judgeEntered = resolve })
    h.judge.verdictHandler = async () => {
      judgeEntered()
      await judgeGate
      return { kind: 'done', summary: 'stale late done' }
    }

    h.driver.emitTurnEnd(executorId, { finalText: 'user finished directly', at: 1003 })
    await judgeEnteredPromise
    // Executor closes while post-hoc judge is still in flight; generation advances.
    await h.runtime.onExecutorEvent({ type: 'closed', executorId, reason: 'process exited', at: 1004 })
    releaseJudge()
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-ph').status, 'blocked', 'stale post-hoc completion after close must not settle ticket')
  } finally {
    h.cleanup()
  }
}

// 9. Turn-scoped context lives on the actor; delivery ref keys are shared with LiveDecisionSlot.
{
  const actor = new ExecutorActor()
  actor.turnInputs.push({ seq: 1, text: 'hi', origin: 'human', contextAssist: false })
  actor.heldTurnEnd = { type: 'turn_end', executorId: 'exec-1', seq: 2, stopReason: 'completed', finalText: '', activeBackground: [], at: 2 }
  actor.expectStoppedAbort = true
  actor.addDeliveredRefKey('C-1@2')
  actor.resetTurnContext({ keepExpectStoppedAbort: true })
  assert.deepEqual(actor.turnInputs, [])
  assert.equal(actor.heldTurnEnd, null)
  assert.equal(actor.expectStoppedAbort, true)
  assert.equal(actor.getDeliveredRefKeys().size, 0)
  actor.addDeliveredRefKeys(['C-2@1', 'C-1@1'])
  assert.deepEqual(actor.consumeDeliveredRefKeys(), ['C-1@1', 'C-2@1'])
  assert.equal(actor.getDeliveredRefKeys().size, 0)
  actor.resetTurnContext()
  assert.equal(actor.expectStoppedAbort, false)
}
{
  const h = makeHarness()
  try {
    const { executorId } = seedWorkspaceAndExecutor(h, { cwd: '/tmp/actor-turn-refs', executorId: 'exec-turn-refs' })
    const actor = h.runtime.engine.state.actor(executorId)
    actor.addDeliveredRefKey('C-2@1')
    actor.addDeliveredRefKey('C-1@1')
    assert.equal(h.runtime.liveDecision.getTurnDeliveredRefKeys(executorId).has('C-1@1'), true)
    assert.deepEqual(h.runtime.liveDecision.consumeTurnDeliveredRefKeys(executorId), ['C-1@1', 'C-2@1'])
    assert.equal(actor.getDeliveredRefKeys().size, 0)
    actor.addDeliveredRefKey('C-3@1')
    h.runtime.liveDecision.clearTurnDeliveredRefKeys(executorId)
    assert.equal(actor.getDeliveredRefKeys().size, 0)
  } finally {
    h.cleanup()
  }
}

// 10. Observed window payload is owned by the actor; clearing aborts it and resets ignoring.
{
  const actor = new ExecutorActor()
  const abort = new AbortController()
  const slot = { abort, message: { seq: 1, text: 'hi', origin: 'human', msgId: 'M-1' } }
  const generation = actor.tryEnterObserved(1, slot)
  assert.ok(generation !== null)
  assert.equal(actor.observedSlot(), slot)
  actor.setIgnoringCurrentTurn(true)
  assert.equal(actor.clearObserved(generation + 99), false)
  assert.equal(abort.signal.aborted, false)
  assert.equal(actor.clearAnyWindow(), 'observed')
  assert.equal(abort.signal.aborted, true)
  assert.equal(actor.isIgnoringCurrentTurn(), false)
  const secondAbort = new AbortController()
  actor.tryEnterObserved(2, { abort: secondAbort, message: { seq: 2, text: 'again', origin: 'human', msgId: 'M-2' } })
  assert.equal(actor.clearObserved(), true)
  assert.equal(secondAbort.signal.aborted, true)
}

// 11. applyExecutorReset clears stale expectStoppedAbort when abortTurn is false.
{
  const actor = new ExecutorActor()
  actor.expectStoppedAbort = true
  applyExecutorReset(actor, 'stop_running', { abortTurn: false })
  assert.equal(actor.expectStoppedAbort, false)
  applyExecutorReset(actor, 'stop_running', { abortTurn: true })
  assert.equal(actor.expectStoppedAbort, true)
  applyExecutorReset(actor, 'unfollow_keep_tickets')
  assert.equal(actor.expectStoppedAbort, true, 'unfollow_keep_tickets preserves turn context')
}

console.log('executor actor tests passed')
