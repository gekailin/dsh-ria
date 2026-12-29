import assert from 'node:assert/strict'
import { ExecutorActor } from '../../dist/supervisor/runtime/executor-actor.js'
import { TicketRuntimeState } from '../../dist/supervisor/runtime/ticket-runtime-state.js'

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
  state.contextAssistMessageIds.add('M-1', 'exec-2')
  assert.equal(state.contextAssistMessageIds.has('M-1'), true)
  assert.equal(state.actor('exec-2').contextAssistMessageIds.has('M-1'), true)
  state.contextAssistMessageIds.delete('M-1')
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

console.log('executor actor tests passed')
