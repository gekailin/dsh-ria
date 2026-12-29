import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DshHostSchedulePort, DshSessionDriver } from '../../dist/executor/dsh/index.js'
import { SimExecutorDriver } from '../support/sim-driver.ts'
import { FakeDshHost } from '../support/fake-dsh-host.ts'
import { runDriverConformanceSuite } from '../support/driver-conformance.ts'

// 1. Shared L4 contract: SimExecutorDriver('dsh') and DshSessionDriver(FakeDshHost).
await runDriverConformanceSuite(async () => {
  const sim = new SimExecutorDriver({ driverId: 'dsh' })
  return {
    name: 'sim-dsh',
    cwd: '/tmp/conformance-sim',
    driver: sim,
    openTurn: executorId => { sim.claimNext(executorId) },
    endTurn: (executorId, options) => {
      sim.emitTurnEnd(executorId, {
        stopReason: options?.stopReason,
        finalText: options?.finalText,
        ...(options?.error !== undefined ? { error: options.error } : {}),
      })
    },
    emitSeqlessBackground: executorId => {
      sim.emitBackgroundSettled(executorId, { settledIds: ['bg-conformance'], summary: 'done', wokeNextTurn: false })
    },
    triggerApproval: async executorId => {
      const decision = await sim.emitInteraction({ executorId, kind: 'approval', request: { toolName: 'bash' } })
      return decision.kind === 'allow_once'
    },
    captureDefaultModel: () => undefined,
    assertDefaultModelUnchanged: () => {},
    cleanup: () => {},
  }
})

await runDriverConformanceSuite(async () => {
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  let subagentCounter = 0
  return {
    name: 'dsh-driver',
    cwd: '/tmp/conformance-dsh',
    driver,
    openTurn: () => {},
    endTurn: (executorId, options) => {
      fake.finishTurn(executorId, {
        stopReason: options?.stopReason,
        finalText: options?.finalText,
        ...(options?.error !== undefined ? { error: options.error } : {}),
      })
    },
    emitSeqlessBackground: async executorId => {
      subagentCounter += 1
      const id = `sub-conformance-${subagentCounter}`
      const runId = `run-conformance-${subagentCounter}`
      fake.subagents.start({ runId, provider: 'in-process', parentSessionId: executorId, id, local: true })
      fake.subagents.end({ runId, provider: 'in-process', parentSessionId: executorId, id, local: true, stopReason: 'completed' })
      for (let index = 0; index < 8; index += 1) await Promise.resolve()
    },
    triggerApproval: async (executorId, callId) => {
      await fake.preExecuteTool(executorId, { callId, name: 'bash', arguments: { cmd: 'ls' } })
      const outcome = await fake.requestApproval(executorId, { toolName: 'bash', callId })
      return outcome === 'allowed-once'
    },
    captureDefaultModel: () => fake.agentDefaultModel.currentSelection(),
    assertDefaultModelUnchanged: before => {
      assert.deepEqual(fake.agentDefaultModel.currentSelection(), before)
      assert.equal(fake.sessionController.selectModelCalls.length, 0)
    },
    cleanup: () => {},
  }
})

// 2. DSH-specific: inspector create is strongly read-only and isolated from workspaces/tools.
{
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  const root = mkdtempSync(join(tmpdir(), 'dsh-conformance-inspector-'))
  try {
    const workspace = fake.workspaceRegistry.addWorkspace(root)
    const inspector = await driver.create({ cwd: root, title: 'Inspector', inspector: true })
    assert.equal(inspector.sandboxMode, 'read-only')
    const agent = fake.getAgent(inspector.executorId)
    assert.ok(agent)
    assert.equal(fake.approval.policyOf(agent), 'never')
    assert.deepEqual(agent.ctx.tools.restrictions[0]?.allow, ['read', 'glob', 'grep'])
    assert.equal(workspace.attachCalls.includes(inspector.executorId), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// 3. DSH-specific: schedule port create/view/list/edit/delete round-trip.
{
  const fake = new FakeDshHost()
  const port = new DshHostSchedulePort(fake)
  assert.equal(port.available, true)
  const oneShot = await port.create({
    title: 'one-shot',
    prompt: 'once',
    timing: { kind: 'at', at: '2030-01-01T00:00:00.000Z' },
    target: { kind: 'session', sessionId: 'chat-1' },
  }, 'actor-1')
  const daily = await port.create({
    name: 'daily',
    prompt: 'every day',
    timing: { kind: 'daily', daily: { time: '09:00', time_zone: 'UTC' } },
  }, '')
  assert.equal(fake.schedule.createCalls[0]?.actorSessionId, 'actor-1')
  assert.equal(fake.schedule.createCalls[1]?.actorSessionId, undefined)
  assert.equal((await port.view({ id: oneShot.id }))?.status, 'active')
  assert.equal(await port.view({ id: 'missing' }), null)
  fake.schedule.deliver(oneShot.id, {
    scheduledAt: '2030-01-01T00:00:00.000Z',
    deliveredAt: '2030-01-01T00:00:05.000Z',
    messageId: 'm-delivery',
    targetSessionId: 'chat-1',
  })
  const delivered = await port.view({ id: oneShot.id })
  assert.equal(delivered.lastDelivery?.messageId, 'm-delivery')
  assert.equal(delivered.lastDelivery?.scheduledAt, Date.parse('2030-01-01T00:00:00.000Z'))
  assert.equal((await port.list()).length, 2)
  await port.edit({ id: daily.id, action: 'update', patch: { active: false, title: 'paused' } }, 'actor-2')
  assert.equal(fake.schedule.editCalls[0]?.actorSessionId, 'actor-2')
  assert.equal((await port.view({ id: daily.id }))?.status, 'paused')
  await port.delete(oneShot.id, 'actor-3')
  assert.equal(await port.view({ id: oneShot.id }), null)
  assert.ok(fake.schedule.editCalls.some(call => call.request.action === 'delete' && call.actorSessionId === 'actor-3'))
}

// 4. DSH-specific interaction bridge: private signal isolation, both askTimed timeout paths, reject without duplicate inject.
async function interactionSetup() {
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  const session = await driver.create({ cwd: '/tmp/dsh-interactions', title: 'Interactions', sandboxMode: 'workspace-write' })
  await driver.dispatch(session.executorId, { messageId: 'm-open', text: 'open turn' })
  return { fake, driver, executorId: session.executorId, agent: fake.getAgent(session.executorId) }
}
{
  const { fake, driver, executorId } = await interactionSetup()
  const upstream = new AbortController()
  let capturedDuringNative
  let nativeRequest
  fake.on('approval/request', async req => {
    nativeRequest = req
    capturedDuringNative = req.signal
    return 'rejected'
  })
  let bridgeRequest
  driver.setInteractionBridge({
    isManaged: id => id === executorId,
    onInteraction: async request => {
      bridgeRequest = request
      const downstream = new AbortController()
      const outcome = await request.fallbackToNativeUi({ signal: downstream.signal })
      assert.equal(capturedDuringNative, downstream.signal)
      downstream.abort(new Error('frontend closed'))
      assert.equal(upstream.signal.aborted, false)
      return outcome
    },
  })
  const outcome = await fake.requestApproval(executorId, { toolName: 'bash', callId: 'call-signal', signal: upstream.signal })
  assert.equal(outcome, 'rejected')
  assert.notEqual(capturedDuringNative, upstream.signal)
  assert.equal(nativeRequest.signal, upstream.signal)
  assert.equal(upstream.signal.aborted, false)
  assert.equal(bridgeRequest.kind, 'approval')
  fake.finishTurn(executorId, { finalText: 'done' })
}
{
  const { fake, driver, executorId, agent } = await interactionSetup()
  let seenRequest
  driver.setInteractionBridge({
    isManaged: id => id === executorId,
    onInteraction: request => {
      seenRequest = request
      return new Promise(resolve => {
        request.signal.addEventListener('abort', () => {
          resolve({ kind: 'continued', callId: request.timeout?.callId ?? 'missing' })
        }, { once: true })
      })
    },
  })
  const pending = fake.userQuestions.askTimed({ agent, questions: [{ id: 'q1', question: 'Proceed?' }] }, 'call-timed', 5000)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(seenRequest.kind, 'question')
  assert.deepEqual(seenRequest.timeout, { mode: 'continue_in_background', callId: 'call-timed' })
  assert.equal(fake.userQuestions.expireWait(executorId, 'call-timed'), true)
  assert.deepEqual(await pending, { pending: true, callId: 'call-timed' })
  assert.ok((await driver.probe(executorId)).continuedQuestions?.some(item => item.callId === 'call-timed'))
  fake.finishTurn(executorId, { finalText: 'done' })
}
{
  const { fake, driver, executorId, agent } = await interactionSetup()
  fake.on('user-questions/request', async () => {
    const error = new Error('ask timed out')
    error.name = 'UserQuestionError'
    Object.assign(error, { code: 'ASK_TIMED_OUT' })
    throw error
  })
  driver.setInteractionBridge({
    isManaged: id => id === executorId,
    onInteraction: async request => {
      assert.equal(request.timeout?.mode, 'continue_in_background')
      const outcome = await request.fallbackToNativeUi({ signal: new AbortController().signal })
      assert.deepEqual(outcome, { kind: 'continued', callId: 'call-native' })
      return outcome
    },
  })
  const result = await fake.userQuestions.askTimed({ agent, questions: [{ id: 'q1', question: 'Proceed?' }] }, 'call-native', 5000)
  assert.deepEqual(result, { pending: true, callId: 'call-native' })
  assert.ok((await driver.probe(executorId)).continuedQuestions?.some(item => item.callId === 'call-native'))
  fake.finishTurn(executorId, { finalText: 'done' })
}
{
  const { fake, driver, executorId } = await interactionSetup()
  const agent = fake.getAgent(executorId)
  const before = agent.inbox.nextStep.length + agent.inbox.nextTurn.length
  driver.setInteractionBridge({
    isManaged: id => id === executorId,
    onInteraction: async () => ({ kind: 'reject', note: 'no' }),
  })
  const outcome = await fake.requestApproval(executorId, { toolName: 'bash', callId: 'call-reject' })
  assert.equal(outcome, 'rejected')
  assert.equal(agent.inbox.nextStep.length + agent.inbox.nextTurn.length, before)
  fake.finishTurn(executorId, { finalText: 'done' })
}

console.log('driver conformance and DSH-specific tests passed')
