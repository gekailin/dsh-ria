import assert from 'node:assert/strict'
import { DshSessionDriver } from '../../dist/executor/dsh/index.js'
import { FakeDshHost } from './fake-dsh-host.ts'

async function setup() {
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  const session = await driver.create({ cwd: '/tmp/work', title: 'Interactions', sandboxMode: 'workspace-write' })
  await driver.dispatch(session.executorId, { messageId: 'm-open', text: 'open' })
  return { fake, driver, executorId: session.executorId, agent: fake.getAgent(session.executorId) }
}

async function testApprovalSignalIsolation() {
  const { fake, driver, executorId } = await setup()
  const upstream = new AbortController()
  let capturedDuringNative
  let nativeReq
  fake.on('approval/request', async req => {
    nativeReq = req
    capturedDuringNative = req.signal
    return 'rejected'
  })
  let driverRequest
  driver.setInteractionBridge({
    isManaged: id => id === executorId,
    onInteraction: async request => {
      driverRequest = request
      const downstream = new AbortController()
      const outcome = await request.fallbackToNativeUi({ signal: downstream.signal })
      assert.equal(capturedDuringNative, downstream.signal)
      downstream.abort(new Error('frontend closed'))
      assert.equal(upstream.signal.aborted, false)
      return outcome
    },
  })
  const result = await fake.requestApproval(executorId, { toolName: 'bash', callId: 'c1', signal: upstream.signal })
  assert.equal(result, 'rejected')
  assert.notEqual(capturedDuringNative, upstream.signal)
  assert.equal(nativeReq.signal, upstream.signal)
  assert.equal(upstream.signal.aborted, false)
  assert.equal(driverRequest.kind, 'approval')
  assert.deepEqual(driverRequest.detail, { argsUnknown: true })
  fake.finishTurn(executorId, { finalText: 'done' })
  console.log('approval signal isolation ok')
}

async function testAskTimedSignalTimeout() {
  const { fake, driver, executorId, agent } = await setup()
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
  const probe = await driver.probe(executorId)
  assert.ok(probe.continuedQuestions?.some(item => item.callId === 'call-timed'))
  fake.finishTurn(executorId, { finalText: 'done' })
  console.log('askTimed signal timeout ok')
}

async function testAskTimedNativeTimeout() {
  const { fake, driver, executorId, agent } = await setup()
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
  const probe = await driver.probe(executorId)
  assert.ok(probe.continuedQuestions?.some(item => item.callId === 'call-native'))
  fake.finishTurn(executorId, { finalText: 'done' })
  console.log('askTimed native timeout ok')
}

async function testBlockingTimeoutAndHold() {
  const { fake, driver, executorId, agent } = await setup()
  let seenRequest
  let holdTrue
  driver.setInteractionBridge({
    isManaged: id => id === executorId,
    onInteraction: request => {
      seenRequest = request
      holdTrue = request.timeout?.hold?.()
      return new Promise(resolve => {
        request.signal.addEventListener('abort', () => resolve({ kind: 'timed_out' }), { once: true })
      })
    },
  })
  const pending = fake.userQuestions.ask({ agent, questions: [{ id: 'q1', question: 'Approve?' }], timeoutMs: 500 })
  for (let i = 0; i < 20 && !seenRequest; i += 1) await Promise.resolve()
  assert.equal(seenRequest.kind, 'question')
  assert.equal(seenRequest.timeout?.mode, 'fail_closed')
  assert.equal(seenRequest.timeout?.remainingMs, 500)
  assert.equal(holdTrue, true)
  // held deadline must no longer expire
  assert.equal(fake.userQuestions.expireDeadline(executorId), false)
  fake.finishTurn(executorId, { finalText: 'done' })
  void pending
  console.log('blocking timeout hold ok')
}

async function testRejectDoesNotInjectNote() {
  const { fake, driver, executorId } = await setup()
  const agent = fake.getAgent(executorId)
  const before = agent.inbox.nextStep.length + agent.inbox.nextTurn.length
  driver.setInteractionBridge({
    isManaged: id => id === executorId,
    onInteraction: async () => ({ kind: 'reject', note: 'no' }),
  })
  const outcome = await fake.requestApproval(executorId, { toolName: 'bash', callId: 'c2' })
  assert.equal(outcome, 'rejected')
  assert.equal(agent.inbox.nextStep.length + agent.inbox.nextTurn.length, before)
  fake.finishTurn(executorId, { finalText: 'done' })
  console.log('reject no double inject ok')
}

for (const test of [testApprovalSignalIsolation, testAskTimedSignalTimeout, testAskTimedNativeTimeout, testBlockingTimeoutAndHold, testRejectDoesNotInjectNote]) {
  await test()
}
console.log('dsh interactions smoke ok')
