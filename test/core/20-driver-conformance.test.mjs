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
    const restricted = await driver.create({ cwd: root, title: 'Restricted Inspector', inspector: true, allowInheritedTools: [] })
    const restrictedAgent = fake.getAgent(restricted.executorId)
    assert.ok(restrictedAgent)
    assert.deepEqual(restrictedAgent.ctx.tools.restrictions.at(-1)?.allow, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// 2b. DSH-specific: a configured inspectorRoot holds every Inspector session and is its workspace.
{
  const fake = new FakeDshHost()
  const root = mkdtempSync(join(tmpdir(), 'dsh-conformance-inspector-root-'))
  const inspectorRoot = join(root, 'inspectors')
  try {
    const targetWorkspace = fake.workspaceRegistry.addWorkspace(root)
    const driver = new DshSessionDriver(fake, { inspectorRoot })
    const inspector = await driver.create({ cwd: root, title: 'Inspector', inspector: true })
    const session = fake.getSession(inspector.executorId)
    assert.ok(session)
    assert.equal(session.header.cwd, inspectorRoot)
    assert.equal(inspector.cwd, inspectorRoot)
    const workspace = fake.workspaceRegistry.getWorkspace(inspectorRoot)
    assert.ok(workspace, 'inspectorRoot must be registered as a workspace')
    assert.equal(workspace.title, 'Ria Inspectors')
    assert.ok(workspace.attachCalls.includes(inspector.executorId))
    assert.equal(targetWorkspace.attachCalls.includes(inspector.executorId), false)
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
  const oneShotView = await port.view({ id: oneShot.id })
  assert.equal(oneShotView?.status, 'active')
  assert.equal(oneShotView?.prompt, 'once')
  assert.deepEqual(oneShotView?.timing, { kind: 'at', at: '2030-01-01T00:00:00.000Z' })
  const dailyView = await port.view({ id: daily.id })
  assert.equal(dailyView?.prompt, 'every day')
  assert.deepEqual(dailyView?.timing, { kind: 'daily', daily: { time: '09:00:00', time_zone: 'UTC' } })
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
  // Async native waterfall: dsh-api-remotes queues the shared request object
  // and api-gateway reads request.signal only after next() returned. Chat
  // winning must still cancel the exact native request (modal closes).
  const { fake, driver, executorId } = await interactionSetup()
  const upstream = new AbortController()
  let nativeRequest
  let nativeSignal
  let nativeCancelled = false
  fake.on('approval/request', req => {
    nativeRequest = req
    return new Promise((_resolve, reject) => {
      queueMicrotask(() => {
        nativeSignal = req.signal
        const cancel = () => {
          nativeCancelled = true
          reject(new Error('native approval cancelled'))
        }
        if (req.signal?.aborted) cancel()
        else req.signal?.addEventListener('abort', cancel, { once: true })
      })
    })
  })
  let fallbackPromise
  driver.setInteractionBridge({
    isManaged: id => id === executorId,
    onInteraction: async request => {
      const downstream = new AbortController()
      fallbackPromise = request.fallbackToNativeUi({ signal: downstream.signal })
      for (let i = 0; i < 8; i += 1) await Promise.resolve()
      assert.equal(nativeSignal, downstream.signal, 'native gateway must bind the isolated downstream signal')
      downstream.abort(new Error('chat approved'))
      return { kind: 'allow_once' }
    },
  })
  const outcome = await fake.requestApproval(executorId, { toolName: 'bash', callId: 'call-async-signal', signal: upstream.signal })
  assert.equal(outcome, 'allowed-once')
  for (let i = 0; i < 20 && !nativeCancelled; i += 1) await Promise.resolve()
  assert.equal(nativeCancelled, true, 'Chat win must cancel the native approval via the downstream signal')
  assert.deepEqual(await fallbackPromise, { kind: 'unavailable' })
  assert.equal(nativeRequest.signal, upstream.signal, 'shared request signal must be restored after the downstream settles')
  assert.equal(upstream.signal.aborted, false)
  fake.finishTurn(executorId, { finalText: 'done' })
}
{
  // Native GUI wins after an asynchronous signal read; Ria must accept the
  // native decision once and restore the shared request's upstream signal.
  const { fake, driver, executorId } = await interactionSetup()
  const upstream = new AbortController()
  let nativeRequest
  let observedSignal
  let bridgeCalls = 0
  let downstreamSignal
  fake.on('approval/request', req => {
    nativeRequest = req
    return (async () => {
      await Promise.resolve()
      await Promise.resolve()
      observedSignal = req.signal
      return 'rejected'
    })()
  })
  driver.setInteractionBridge({
    isManaged: id => id === executorId,
    onInteraction: async request => {
      bridgeCalls += 1
      const downstream = new AbortController()
      downstreamSignal = downstream.signal
      return await request.fallbackToNativeUi({ signal: downstream.signal })
    },
  })
  const outcome = await fake.requestApproval(executorId, { toolName: 'bash', callId: 'call-native-wins', signal: upstream.signal })
  assert.equal(outcome, 'rejected')
  assert.equal(bridgeCalls, 1, 'native winner must not re-enter the bridge')
  assert.equal(observedSignal, downstreamSignal)
  assert.notEqual(observedSignal, upstream.signal)
  assert.equal(nativeRequest.signal, upstream.signal)
  assert.equal(upstream.signal.aborted, false)
  fake.finishTurn(executorId, { finalText: 'done' })
}
{
  // Parallel approvals must be isolated per request: aborting A's downstream
  // signal cancels only A; B stays open until its own decision.
  const { fake, driver, executorId } = await interactionSetup()
  const upstreamA = new AbortController()
  const upstreamB = new AbortController()
  const nativeRequests = new Map()
  const nativeSignals = new Map()
  const nativeCancelled = new Set()
  fake.on('approval/request', req => new Promise((_resolve, reject) => {
    queueMicrotask(() => {
      nativeRequests.set(req.toolName, req)
      nativeSignals.set(req.toolName, req.signal)
      const cancel = () => {
        nativeCancelled.add(req.toolName)
        reject(new Error(`native cancelled ${req.toolName}`))
      }
      if (req.signal?.aborted) cancel()
      else req.signal?.addEventListener('abort', cancel, { once: true })
    })
  }))
  const bridges = new Map()
  driver.setInteractionBridge({
    isManaged: id => id === executorId,
    onInteraction: request => {
      const downstream = new AbortController()
      let resolveBridge
      const deferred = new Promise(resolve => { resolveBridge = resolve })
      const fallback = request.fallbackToNativeUi({ signal: downstream.signal })
      fallback.catch(() => undefined)
      bridges.set(request.toolName, { request, downstream, fallback, resolve: resolveBridge })
      if (request.toolName === 'bash-a') {
        return (async () => {
          for (let i = 0; i < 8; i += 1) await Promise.resolve()
          downstream.abort(new Error('chat approved A'))
          return { kind: 'allow_once' }
        })()
      }
      return deferred
    },
  })
  const first = fake.requestApproval(executorId, { toolName: 'bash-a', callId: 'parallel-a', signal: upstreamA.signal })
  const second = fake.requestApproval(executorId, { toolName: 'bash-b', callId: 'parallel-b', signal: upstreamB.signal })
  for (let i = 0; i < 80 && (bridges.size < 2 || nativeSignals.size < 2); i += 1) await Promise.resolve()
  assert.equal(bridges.size, 2, 'both parallel approvals must reach the bridge')
  assert.equal(nativeSignals.size, 2, 'both native approvals must be forwarded')
  assert.equal(await first, 'allowed-once')
  for (let i = 0; i < 20 && !nativeCancelled.has('bash-a'); i += 1) await Promise.resolve()
  assert.equal(nativeCancelled.has('bash-a'), true)
  assert.equal(nativeSignals.get('bash-a')?.aborted, true)
  assert.equal(nativeCancelled.has('bash-b'), false, 'parallel approval B must stay open')
  assert.equal(nativeSignals.get('bash-b')?.aborted, false)
  const bridgeB = bridges.get('bash-b')
  bridgeB.downstream.abort(new Error('chat rejected B'))
  bridgeB.resolve({ kind: 'reject' })
  assert.equal(await second, 'rejected')
  for (let i = 0; i < 20 && !nativeCancelled.has('bash-b'); i += 1) await Promise.resolve()
  assert.equal(nativeCancelled.has('bash-b'), true)
  assert.equal(upstreamA.signal.aborted, false)
  assert.equal(upstreamB.signal.aborted, false)
  await Promise.allSettled([bridges.get('bash-a').fallback, bridgeB.fallback])
  assert.equal(nativeRequests.get('bash-a').signal, upstreamA.signal)
  assert.equal(nativeRequests.get('bash-b').signal, upstreamB.signal)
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

// 5. DSH-specific: dispose is idempotent and detaches host listeners.
{
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  const session = await driver.create({ cwd: '/tmp/dsh-dispose', title: 'Dispose' })
  const agent = fake.getAgent(session.executorId)
  assert.ok(agent)
  driver.dispose()
  driver.dispose()
  const events = []
  driver.subscribe(event => events.push(event))
  fake.emitHostEvent('agent/error', { agent, error: new Error('after dispose') })
  assert.equal(events.length, 0)
}

// 6. DSH-specific: workspace-root/change drives the reported cwd.
{
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  const session = await driver.create({ cwd: '/tmp/dsh-cwd', title: 'Cwd' })
  const agent = fake.getAgent(session.executorId)
  assert.ok(agent)
  fake.workingDirectory.set(agent.session, '/tmp/dsh-cwd-moved')
  const listed = await driver.listSessions()
  assert.equal(listed.find(item => item.executorId === session.executorId)?.cwd, '/tmp/dsh-cwd-moved')
  // A cold Session reads the persisted workingDirectory projection, not the original header cwd.
  fake.markSessionCold(session.executorId)
  const coldListed = await driver.listSessions()
  assert.equal(coldListed.find(item => item.executorId === session.executorId)?.cwd, '/tmp/dsh-cwd-moved')
  fake.markSessionLive(session.executorId)
}

// 6b. DSH-specific: seq is surfaced 1-based so raw 0 is observable and lastSeq is the last emitted seq.
{
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  const session = await driver.create({ cwd: '/tmp/dsh-seq', title: 'Seq', sandboxMode: 'workspace-write' })
  const events = []
  driver.subscribe(event => events.push(event))
  await fake.sessionController.rename({ sessionId: session.executorId, title: 'Renamed' })
  const raw = fake.getSession(session.executorId).events
  const lastRawSeq = raw[raw.length - 1]?.seq ?? 0
  assert.equal(lastRawSeq, 2)
  assert.equal(events.find(event => event.type === 'meta_changed' && event.patch.title === 'Renamed')?.seq, lastRawSeq + 1)
  assert.equal((await driver.probe(session.executorId)).lastSeq, lastRawSeq + 1)
}

// 6c. DSH-specific: unowned jobs never count as this session's background work.
{
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  const session = await driver.create({ cwd: '/tmp/dsh-unowned-job', title: 'Jobs', sandboxMode: 'workspace-write' })
  const unowned = fake.jobs.startJob({ label: 'shared-job' })
  const probe = await driver.probe(session.executorId)
  assert.equal(probe.status, 'idle')
  assert.equal(probe.activeBackground?.some(item => item.id === unowned.id) ?? false, false)
}

// 6d. DSH-specific: a cold Session recovers durable pending inbox ids from its log.
{
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  const session = await driver.create({ cwd: '/tmp/dsh-cold-pending', title: 'Cold', sandboxMode: 'workspace-write' })
  const agent = fake.getAgent(session.executorId)
  assert.ok(agent)
  agent.inbox.append('next-turn', {
    id: 'cold-pending-msg',
    role: 'user',
    content: [{ type: 'text', text: 'queued before shutdown' }],
    source: { kind: 'user', rpcId: 'ria:dispatch:cold-pending-msg' },
  })
  fake.markSessionCold(session.executorId)
  const probe = await driver.probe(session.executorId)
  assert.equal(probe.status, 'busy')
  assert.deepEqual(probe.pendingInputIds, ['cold-pending-msg'])
  assert.equal(probe.lastSeq, fake.getSession(session.executorId).seq)
}

// 6e. DSH-specific: context_assist rpcIds survive replay with contextAssist=true.
{
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  const session = await driver.create({ cwd: '/tmp/dsh-assist-replay', title: 'Assist Replay' })
  fake.getSession(session.executorId).append('user/message', {
    id: 'S-replay',
    role: 'user',
    content: [{ type: 'text', text: 'optional reference' }],
    source: { kind: 'user', rpcId: 'ria:assist:S-replay' },
  }, { surfaceOp: 'append' })
  const replayed = await driver.replaySince(session.executorId, 0)
  const committed = replayed.find(event => event.type === 'input_committed' && event.messageId === 'S-replay')
  assert.ok(committed, 'replayed context_assist input_committed missing')
  assert.equal(committed.origin, 'ria_steer')
  assert.equal(committed.contextAssist, true)
}

// 6f. DSH-specific: live context_assist injects ria:assist and is cleaned without input_discarded.
{
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  const session = await driver.create({ cwd: '/tmp/dsh-assist-live', title: 'Assist Live' })
  const events = []
  driver.subscribe(event => events.push(event))
  await driver.dispatch(session.executorId, { messageId: 'D-assist', text: 'open the turn' })
  const delivered = await driver.steer(session.executorId, 'optional reference', {
    messageId: 'S-live',
    ifBusyOnly: true,
    contextAssist: true,
  })
  assert.equal(delivered.delivered, true)
  const agent = fake.getAgent(session.executorId)
  assert.ok(agent.inbox.nextStep.some(message => message.source.rpcId === 'ria:assist:S-live'))
  fake.finishTurn(session.executorId, { stopReason: 'aborted', finalText: 'aborted' })
  assert.equal(agent.inbox.nextStep.some(message => message.source.rpcId === 'ria:assist:S-live'), false)
  assert.equal(events.some(event => event.type === 'input_discarded' && event.messageId === 'S-live'), false)
}

// 6g. DSH-specific: archiving a Session drops every per-session cache.
{
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  const session = await driver.create({ cwd: '/tmp/dsh-cache-cleanup', title: 'Cache', inspector: true, sandboxMode: 'read-only' })
  const id = session.executorId
  await driver.dispatch(id, { messageId: 'D-cache', text: 'populate caches' })
  fake.getSession(id).append('assistant/message', {
    message: { content: [{ type: 'text', text: 'cached reply' }] },
  }, { surfaceOp: 'append' })
  fake.subagents.start({ runId: 'run-cache', provider: 'in-process', parentSessionId: id, id: 'sub-cache', local: true })
  driver.setInteractionBridge({ isManaged: executorId => executorId === id, onInteraction: async () => ({ kind: 'allow_once' }) })
  await fake.preExecuteTool(id, { callId: 'call-cache', name: 'bash', arguments: { cmd: 'ls' } })
  assert.equal(driver.inspectorSessionIds.has(id), true)
  assert.equal(driver.inboxMirrors.has(id), true)
  assert.equal(driver.turnCaches.has(id), true)
  assert.equal(driver.subagentRuns.has(id), true)
  assert.ok([...driver.toolArgsCache.keys()].some(key => key.startsWith(`${id}:`)))
  await driver.archive(id)
  assert.equal(driver.inspectorSessionIds.has(id), false)
  assert.equal(driver.inboxMirrors.has(id), false)
  assert.equal(driver.turnCaches.has(id), false)
  assert.equal(driver.subagentRuns.has(id), false)
  assert.equal([...driver.toolArgsCache.keys()].some(key => key.startsWith(`${id}:`)), false)
}

// 6h. DSH-specific: jobSettledSeq stays bounded under a long stream of job/settled events.
{
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  const session = await driver.create({ cwd: '/tmp/dsh-job-bound', title: 'Bound' })
  const raw = fake.getSession(session.executorId)
  for (let index = 0; index < 1_200; index += 1) {
    raw.append('job/settled', {
      jobId: `bounded-job-${index}`,
      owner: session.executorId,
      kind: 'bash',
      label: `job ${index}`,
      startedAt: 1,
      finishedAt: 2,
      status: 'completed',
      cause: 'producer',
    })
  }
  assert.ok(driver.jobSettledSeq.size <= 1_000, 'jobSettledSeq must remain bounded')
  assert.equal(driver.jobSettledSeq.size, 1_000)
}

// 7. DSH-specific: replaySince ignores teardown job settlements.
{
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  const session = await driver.create({ cwd: '/tmp/dsh-teardown', title: 'Teardown' })
  const job = fake.jobs.startJob({ owner: session.executorId, label: 'teardown-job' })
  fake.jobs.settle(job.id, { cause: 'teardown', deliverSettlement: false })
  const replayed = await driver.replaySince(session.executorId, 0)
  assert.equal(replayed.some(event => event.type === 'background_settled' && event.settledIds.includes(job.id)), false)
}

// 8. DSH-specific: pre-existing live inbox entries seed the driver mirror.
{
  const fake = new FakeDshHost()
  const session = fake.addSession({ id: 'seeded-inbox', cwd: '/tmp/dsh-seeded-inbox' })
  const agent = fake.getAgent(session.id)
  assert.ok(agent)
  agent.inbox.append('next-turn', {
    id: 'seeded-message',
    role: 'user',
    content: [{ type: 'text', text: 'already queued' }],
    source: { kind: 'user', rpcId: 'ria:dispatch:seeded-message' },
  })
  const driver = new DshSessionDriver(fake)
  const events = []
  driver.subscribe(event => events.push(event))
  agent.inbox.remove('seeded-message')
  assert.ok(events.some(event => event.type === 'input_discarded' && event.messageId === 'seeded-message'))
}

// 9. DSH-specific: native question NO_PROVIDER maps to unavailable; active abort is not a timed-out wait.
{
  const { fake, driver, executorId, agent } = await interactionSetup()
  fake.on('user-questions/request', async () => {
    const error = new Error('no answerer')
    error.name = 'UserQuestionError'
    Object.assign(error, { code: 'NO_PROVIDER' })
    throw error
  })
  let outcome
  driver.setInteractionBridge({
    isManaged: id => id === executorId,
    onInteraction: async request => {
      outcome = await request.fallbackToNativeUi({ signal: new AbortController().signal })
      return { kind: 'cancelled' }
    },
  })
  await assert.rejects(
    fake.userQuestions.askTimed({ agent, questions: [{ id: 'q1', question: 'Proceed?' }] }, 'call-no-provider', 5000),
    error => error?.code === 'ASK_ABORTED',
  )
  assert.deepEqual(outcome, { kind: 'unavailable' })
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
        request.signal.addEventListener('abort', () => resolve({ kind: 'cancelled' }), { once: true })
      })
    },
  })
  const upstream = new AbortController()
  const pending = fake.userQuestions.askTimed({ agent, signal: upstream.signal, questions: [{ id: 'q1', question: 'Proceed?' }] }, 'call-abort', 5000)
  for (let index = 0; index < 20 && seenRequest === undefined; index += 1) await Promise.resolve()
  assert.ok(seenRequest)
  upstream.abort(Object.assign(new Error('user aborted'), { name: 'UserQuestionError', code: 'ASK_ABORTED' }))
  await assert.rejects(pending, error => error?.code === 'ASK_ABORTED')
  assert.deepEqual(seenRequest.signal.reason, { kind: 'turn_aborted' })
  fake.finishTurn(executorId, { finalText: 'done' })
}

// 2c. A normal new executor in a directory with no Workspace creates and attaches one.
{
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  const root = mkdtempSync(join(tmpdir(), 'dsh-conformance-workspace-create-'))
  try {
    const created = await driver.create({ cwd: root, title: 'Worker', workspaceTitle: 'U2 连接测试' })
    const workspace = fake.workspaceRegistry.getWorkspace(root)
    assert.ok(workspace, 'a missing host workspace must be created for a new executor cwd')
    assert.equal(workspace.title, 'U2 连接测试')
    assert.ok(fake.workspaceRegistry.createCalls.some(call => call.path === root && call.title === 'U2 连接测试'))
    assert.ok(workspace.attachCalls.includes(created.executorId))
    assert.ok(workspace.sessionIds.includes(created.executorId))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// 2d. An existing Workspace is reused without creating a duplicate.
{
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  const root = mkdtempSync(join(tmpdir(), 'dsh-conformance-workspace-existing-'))
  try {
    const workspace = fake.workspaceRegistry.addWorkspace(root, { id: 'W-existing' })
    const beforeCreates = fake.workspaceRegistry.createCalls.length
    const created = await driver.create({ cwd: root, title: 'Worker', workspaceTitle: 'Ignored title' })
    assert.equal(fake.workspaceRegistry.createCalls.length, beforeCreates, 'an existing Workspace must not be recreated')
    assert.ok(workspace.attachCalls.includes(created.executorId))
    assert.ok(fake.workspaceRegistry.resolveBySession(created.executorId) === workspace)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// 2e. Attach failures are audited and never block session creation.
{
  const fake = new FakeDshHost()
  const audits = []
  const driver = new DshSessionDriver(fake, { onAudit: entry => audits.push(entry) })
  const root = mkdtempSync(join(tmpdir(), 'dsh-conformance-workspace-fail-'))
  try {
    const workspace = fake.workspaceRegistry.addWorkspace(root, { id: 'W-fail' })
    workspace.attachFailure = 'attach boom'
    const created = await driver.create({ cwd: root, title: 'Worker' })
    assert.ok(created.executorId)
    const failure = audits.find(entry => entry.event === 'workspace.attach_failed')
    assert.ok(failure, 'attach failure must emit a diagnostic audit entry')
    assert.equal(failure.sessionId, created.executorId)
    assert.equal(failure.cwd, root)
    assert.equal(failure.workspaceId, 'W-fail')
    assert.match(String(failure.error), /attach boom/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

console.log('driver conformance and DSH-specific tests passed')
