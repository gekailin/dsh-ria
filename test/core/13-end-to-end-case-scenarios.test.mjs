import assert from 'node:assert/strict'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'
import { SimExecutorDriver } from '../support/sim-driver.ts'

const harnesses = []
function fresh() {
  const h = makeHarness()
  harnesses.push(h)
  const seeded = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-e2e' })
  return { h, executorId: seeded.executorId, workspaceId: seeded.workspaceId }
}
async function createTicket(h, executorId, ticketId, overrides = {}) {
  await h.runtime.createTicket({
    ticketId,
    goal: `goal ${ticketId}`,
    driverId: h.driver.driverId,
    workspaceCwd: '/tmp/ticket-e2e',
    preferredExecutorId: executorId,
    accessMode: 'write',
    ...overrides,
  })
  await h.runtime.drain()
  return h.storage.getTicket(ticketId)
}
async function claimNext(h, executorId) {
  h.driver.claimNext(executorId, h.clock.now())
  await h.runtime.drain()
}
async function turnEnd(h, executorId, text) {
  h.clock.advance(100)
  h.driver.emitTurnEnd(executorId, { finalText: text, at: h.clock.now() })
  await h.runtime.drain()
}
function cognitionCreated(id) {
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
    },
  }
}

try {
  // Single dispatch, done, and rework Follow.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-e2e-1')
    await claimNext(h, executorId)
    await turnEnd(h, executorId, 'first version delivered')
    assert.equal(h.storage.getTicket('T-e2e-1').status, 'done')
    await createTicket(h, executorId, 'T-e2e-rework', { follows: ['T-e2e-1'], goal: 'fix review comments' })
    assert.equal(h.storage.getTicket('T-e2e-1').reviewedBy, 'auto_thread')
    assert.equal(h.storage.getTicket('T-e2e-rework').status, 'running')
    assert.notEqual(h.storage.getTicket('T-e2e-rework').followAppliedAt, null)
    await claimNext(h, executorId)
    await turnEnd(h, executorId, 'review comments fixed')
    assert.equal(h.storage.getTicket('T-e2e-rework').status, 'done')
    assert.equal(h.storage.verifyLogProjections(), true)
  }

  // Blocked ticket is resumed in place; another blocked ticket is superseded by a Follow.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-inline')
    await claimNext(h, executorId)
    h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'which branch?' })
    await turnEnd(h, executorId, 'which branch?')
    assert.equal(h.storage.getTicket('T-inline').status, 'blocked')
    await h.runtime.submitTicketBatch({
      ticketActions: [{ type: 'update', ticketId: 'T-inline', patch: { goal: 'use main branch' }, retryNote: 'main' }],
    })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-inline').status, 'running')
    await claimNext(h, executorId)
    await turnEnd(h, executorId, 'done on main')
    assert.equal(h.storage.getTicket('T-inline').status, 'done')

    await createTicket(h, executorId, 'T-superseded')
    await claimNext(h, executorId)
    h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'choose approach' })
    await turnEnd(h, executorId, 'choose approach')
    assert.equal(h.storage.getTicket('T-superseded').status, 'blocked')
    await createTicket(h, executorId, 'T-follow-new-approach', {
      follows: ['T-superseded'],
      goal: 'use the new approach',
    })
    assert.equal(h.storage.getTicket('T-superseded').status, 'cancelled')
    assert.equal(h.storage.getTicket('T-superseded').resolution.reason, 'superseded_by_follow')
    assert.equal(h.storage.getTicket('T-superseded').reviewedBy, 'auto_thread')
    assert.equal(h.storage.getTicket('T-follow-new-approach').status, 'running')
  }

  // Emergency pause across all executors, then users resume both tickets in place.
  {
    const { h, executorId } = fresh()
    const second = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-e2e', executorId: 'exec-e2e-2' })
    await createTicket(h, executorId, 'T-stop-a')
    await createTicket(h, second.executorId, 'T-stop-b')
    h.driver.claimNext(executorId, h.clock.now())
    h.driver.claimNext(second.executorId, h.clock.now())
    await h.runtime.drain()
    const paused = await h.runtime.stopTickets({ mode: 'pause', scope: 'all' })
    await h.runtime.drain()
    assert.deepEqual(paused.stoppedTicketIds.sort(), ['T-stop-a', 'T-stop-b'])
    for (const id of ['T-stop-a', 'T-stop-b']) {
      assert.equal(h.storage.getTicket(id).status, 'blocked')
      assert.equal(h.storage.getTicket(id).blockerCode, 'user_paused')
    }
    await h.runtime.submitTicketBatch({
      ticketActions: [
        { type: 'update', ticketId: 'T-stop-a', patch: {} },
        { type: 'update', ticketId: 'T-stop-b', patch: {} },
      ],
    })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-stop-a').status, 'running')
    assert.equal(h.storage.getTicket('T-stop-b').status, 'running')
    h.driver.claimNext(executorId, h.clock.now())
    h.driver.claimNext(second.executorId, h.clock.now())
    await h.runtime.drain()
    await turnEnd(h, executorId, 'resumed a')
    await turnEnd(h, second.executorId, 'resumed b')
    assert.equal(h.storage.getTicket('T-stop-a').status, 'done')
    assert.equal(h.storage.getTicket('T-stop-b').status, 'done')
  }

  // Direct native input creates an observed ticket; Chat steers it and a human interjects mid-turn.
  {
    const { h, executorId } = fresh()
    h.judge.observedResults.push({ kind: 'new_task', goal: 'observed e2e task', accessMode: 'write' })
    h.driver.enqueueHuman(executorId, 'human-e2e', 'please handle this directly', 1100)
    await h.runtime.drain()
    const tickets = h.storage.listTickets()
    assert.equal(tickets.length, 1)
    const ticketId = tickets[0].ticketId
    const steered = await h.runtime.steerTicket({ ticketId, message: 'also check tests' })
    assert.equal(steered.ok, true)
    h.driver.enqueueHuman(executorId, 'human-mid', 'make sure docs stay in sync', 1200)
    await h.runtime.drain()
    assert.equal(h.chat.userMessages.find(item => item.text === 'make sure docs stay in sync').runningTicketId, ticketId)
    await claimNext(h, executorId)
    await turnEnd(h, executorId, 'direct work finished')
    assert.equal(h.storage.getTicket(ticketId).status, 'done')
    const verdict = h.judge.verdictInputs.at(-1)
    assert.equal(verdict.humanSteers.some(item => item.origin === 'human'), true)
    assert.equal(verdict.humanSteers.some(item => item.origin === 'ria_steer'), true)
  }

  // DSH and ACP drivers run different tickets in parallel without cross-talk.
  {
    const { h, executorId } = fresh()
    const acp = new SimExecutorDriver({
      driverId: 'acp:sim',
      capabilities: { supportsMidTurnSteer: false, rawForward: false, supportsImages: false, supportsReadOnlyInspector: false },
    })
    h.registry.registerDriver(acp)
    const acpSeed = seedWorkspaceAndExecutor(h, {
      driver: acp,
      driverId: 'acp:sim',
      cwd: '/tmp/ticket-e2e-acp',
      workspaceId: 'workspace-e2e-acp',
    })
    await h.runtime.createTicket({
      ticketId: 'T-dsh-parallel',
      goal: 'dsh parallel work',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-e2e',
      preferredExecutorId: executorId,
      accessMode: 'write',
    })
    await h.runtime.drain()
    await h.runtime.createTicket({
      ticketId: 'T-acp-parallel',
      goal: 'acp parallel work',
      driverId: 'acp:sim',
      workspaceCwd: '/tmp/ticket-e2e-acp',
      preferredExecutorId: acpSeed.executorId,
      accessMode: 'write',
    })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-dsh-parallel').status, 'running')
    assert.equal(h.storage.getTicket('T-acp-parallel').status, 'running')
    h.driver.claimNext(executorId, h.clock.now())
    acp.claimNext(acpSeed.executorId, h.clock.now())
    await h.runtime.drain()
    await turnEnd(h, executorId, 'dsh parallel done')
    h.clock.advance(100)
    acp.emitTurnEnd(acpSeed.executorId, { finalText: 'acp parallel done', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-dsh-parallel').status, 'done')
    assert.equal(h.storage.getTicket('T-acp-parallel').status, 'done')
  }

  // Reference catalog is delivered across multiple same-slot rounds, merging delivered keys.
  {
    const { h, executorId } = fresh()
    h.storage.commitCognitionBatch({ cognitionEvents: [cognitionCreated('C-e2e-1'), cognitionCreated('C-e2e-2')] })
    await createTicket(h, executorId, 'T-ref-rounds')
    await claimNext(h, executorId)
    h.judge.verdicts.push(
      { kind: 'request_references', cognitionIds: ['C-e2e-1'], summary: 'first reference' },
      { kind: 'request_references', cognitionIds: ['C-e2e-2'], summary: 'second reference' },
      { kind: 'done', summary: 'both references used' },
    )
    await turnEnd(h, executorId, 'need the first reference')
    assert.equal(h.storage.getTicket('T-ref-rounds').status, 'running')
    assert.ok(h.storage.getTicket('T-ref-rounds').pendingMessageIds.length === 1)
    await claimNext(h, executorId)
    await turnEnd(h, executorId, 'still need the second reference')
    assert.equal(h.storage.getTicket('T-ref-rounds').status, 'running')
    await claimNext(h, executorId)
    await turnEnd(h, executorId, 'used both references')
    const done = h.storage.getTicket('T-ref-rounds')
    assert.equal(done.status, 'done')
    assert.equal(done.attempts.length, 3)
    assert.equal(done.attempts[0].trigger, 'ria')
    assert.equal(done.attempts[1].trigger, 'reference_delivery')
    assert.equal(done.attempts[2].trigger, 'reference_delivery')
    assert.deepEqual(done.attempts[2].deliveredRefKeys, ['C-e2e-1@1', 'C-e2e-2@1'])
    assert.equal(h.storage.verifyLogProjections(), true)
  }

  console.log('end-to-end case scenarios passed')
} finally {
  for (const h of harnesses) h.cleanup()
}
