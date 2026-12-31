import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { CoreRuntime, ExecutorRegistry, RiaStorage, createDefaultStateConfig } from '../../dist/index.js'
import { DshSessionDriver } from '../../dist/executor/dsh/index.js'
import { FakeDshHost } from '../support/fake-dsh-host.ts'
import { FakeHostSchedulePort, FakeJudgePort, ManualClock, RecordingChatOutboundPort, SequentialIds } from '../support/fake-ports.ts'
import { makeRoot } from '../support/harness.ts'

function createRuntime(root, fake, bootId = 'boot-1', clockStart = 1000, settings) {
  const driver = new DshSessionDriver(fake)
  const registry = new ExecutorRegistry()
  registry.registerDriver(driver)
  const storage = new RiaStorage(root)
  const judge = new FakeJudgePort()
  const chat = new RecordingChatOutboundPort()
  const clock = new ManualClock(clockStart)
  const ids = new SequentialIds()
  const schedule = new FakeHostSchedulePort()
  const runtime = new CoreRuntime({
    riaRoot: root,
    storage,
    registry,
    judge,
    chat,
    schedule,
    clock,
    ids,
    bootId,
    ...(settings === undefined ? {} : { settings }),
  })
  return { runtime, driver, registry, storage, judge, chat, clock, ids, schedule }
}

function seedExecutor(runtime, snapshot, cwd, workspaceId) {
  const now = runtime.clock.now()
  runtime.runtimeStorage.insertWorkspace({
    workspaceId,
    name: workspaceId,
    driverId: 'dsh',
    cwd,
    kind: 'project',
    activeProfileTicketId: null,
    onboardedAt: now,
    onboardedHead: 'fake-head',
    overview: 'extra workspace',
    createdAt: now,
    updatedAt: now,
  })
  runtime.runtimeStorage.upsertExecutor({
    executorId: snapshot.executorId,
    driverId: 'dsh',
    title: 'Extra Executor',
    cwd,
    mode: 'dispatch',
    sandboxMode: snapshot.sandboxMode ?? 'workspace-write',
    permissionPreset: snapshot.permissionPreset ?? null,
    createdBy: 'user',
    posTags: [],
    negTags: [],
    tags: [],
    profiledAt: now,
    lastObservedSeq: 0,
    model: snapshot.model ?? null,
    archived: false,
    createdAt: now,
    updatedAt: now,
  })
  return snapshot.executorId
}

const root = makeRoot('dsh-runtime-integration-')
const cwd = '/tmp/dsh-runtime-integration'
const fake = new FakeDshHost({ autoRun: false })
const live = []
const first = createRuntime(root, fake)
try {
  const snapshot = await first.driver.create({
    cwd,
    title: 'DSH Executor',
    sandboxMode: 'workspace-write',
  })
  const executorId = snapshot.executorId
  const now = first.clock.now()
  first.runtime.runtimeStorage.insertWorkspace({
    workspaceId: 'W-dsh-int',
    name: 'DSH Integration',
    driverId: 'dsh',
    cwd,
    kind: 'project',
    activeProfileTicketId: null,
    onboardedAt: now,
    onboardedHead: 'fake-head',
    overview: 'DSH integration workspace',
    createdAt: now,
    updatedAt: now,
  })
  first.runtime.runtimeStorage.upsertExecutor({
    executorId,
    driverId: 'dsh',
    title: 'DSH Executor',
    cwd,
    mode: 'dispatch',
    sandboxMode: snapshot.sandboxMode ?? 'workspace-write',
    permissionPreset: snapshot.permissionPreset ?? null,
    createdBy: 'user',
    posTags: [],
    negTags: [],
    tags: [],
    profiledAt: now,
    lastObservedSeq: 0,
    model: snapshot.model ?? null,
    archived: false,
    createdAt: now,
    updatedAt: now,
  })
  const driverEvents = []
  first.driver.subscribe(event => driverEvents.push(event))

  // Ticket dispatch -> input committed -> turn/end -> verdict settlement.
  await first.runtime.createTicket({
    ticketId: 'T-dsh-1',
    goal: 'finish through the real DSH transport driver',
    driverId: 'dsh',
    workspaceCwd: cwd,
    preferredExecutorId: executorId,
    at: now,
  })
  await first.runtime.drain()
  fake.getAgent(executorId).wake()
  await first.runtime.drain()
  assert.equal(first.storage.getTicket('T-dsh-1').status, 'running')
  assert.ok(driverEvents.some(event =>
    event.type === 'input_committed' && event.origin === 'ria_dispatch' && event.text.includes('finish through'),
  ))
  fake.finishTurn(executorId, { finalText: 'dsh turn completed' })
  await first.runtime.drain()
  assert.equal(first.storage.getTicket('T-dsh-1').status, 'done')
  assert.equal(first.storage.getTicket('T-dsh-1').latestReply, 'dsh turn completed')

  // Compaction replacement messages are internal and must not spawn observed tickets.
  const ticketCountBeforeCompact = first.storage.listTickets().length
  const eventCountBeforeCompact = driverEvents.length
  await first.driver.compact(executorId)
  await first.runtime.drain()
  assert.equal(first.storage.listTickets().length, ticketCountBeforeCompact)
  assert.ok(fake.compaction.calls.length >= 1)
  assert.ok(
    fake.commands.calls.some(call => call.agentId === executorId && call.line === '/compact'),
    'DSH compact must go through the root /compact command',
  )
  assert.ok(driverEvents.slice(eventCountBeforeCompact).some(event =>
    event.type === 'input_committed' && event.origin === 'internal',
  ), 'compact messages must normalize to origin=internal')
  fake.commands.mode = 'unregistered'
  await assert.rejects(
    () => first.driver.compact(executorId),
    /\/compact command is not registered/,
  )
  fake.commands.mode = 'error'
  await assert.rejects(
    () => first.driver.compact(executorId),
    /fake compact failed/,
  )
  fake.commands.mode = 'success'

  // Approval via CoreRuntime's LiveDecisionSlot bridge (auto-allow once).
  first.judge.approvals.push({ decision: 'allow_once' })
  await first.runtime.createTicket({
    ticketId: 'T-dsh-2',
    goal: 'approve a tool call',
    driverId: 'dsh',
    workspaceCwd: cwd,
    accessMode: 'write',
    preferredExecutorId: executorId,
    at: first.clock.now(),
  })
  await first.runtime.drain()
  fake.getAgent(executorId).wake()
  await first.runtime.drain()
  assert.equal(first.storage.getTicket('T-dsh-2').status, 'running')
  await fake.preExecuteTool(executorId, { callId: 'dsh-call-1', name: 'bash', arguments: { cmd: 'ls' } })
  const approvalOutcome = await fake.requestApproval(executorId, {
    toolName: 'bash',
    callId: 'dsh-call-1',
    reason: '需要读取工作区文件',
  })
  assert.equal(approvalOutcome, 'allowed-once')
  assert.ok(first.judge.approvalInputs.length >= 1)
  const approvalRequestDetail = first.judge.approvalInputs.at(-1).request.detail
  assert.equal(approvalRequestDetail.toolName, 'bash')
  assert.equal(approvalRequestDetail.reason, '需要读取工作区文件')
  fake.finishTurn(executorId, { finalText: 'approved and done' })
  await first.runtime.drain()
  assert.equal(first.storage.getTicket('T-dsh-2').status, 'done')

  // Session configuration through the driver updates projections and never overwrites the global default model.
  const defaultBefore = fake.agentDefaultModel.currentSelection()
  await first.runtime.registry.updateSession(executorId, {
    title: 'DSH Renamed',
    model: { provider: 'deepseek', model: 'deepseek-reasoner' },
    sandboxMode: 'read-only',
    permission: 'read-only',
  })
  await first.runtime.drain()
  const updatedExecutor = first.storage.getExecutor(executorId)
  assert.equal(updatedExecutor.title, 'DSH Renamed')
  assert.equal(updatedExecutor.model?.model, 'deepseek-reasoner')
  assert.equal(updatedExecutor.sandboxMode, 'read-only')
  assert.equal(updatedExecutor.permissionPreset, 'read-only')
  assert.deepEqual(fake.agentDefaultModel.currentSelection(), defaultBefore)
  assert.equal(fake.sessionController.selectModelCalls.length, 0)

  // Leave a running ticket in the fake host, drop the first runtime, and reconcile on a new boot.
  await first.runtime.createTicket({
    ticketId: 'T-dsh-3',
    goal: 'survive a host restart',
    driverId: 'dsh',
    workspaceCwd: cwd,
    accessMode: 'read',
    preferredExecutorId: executorId,
    at: first.clock.now(),
  })
  await first.runtime.drain()
  fake.getAgent(executorId).wake()
  await first.runtime.drain()
  assert.equal(first.storage.getTicket('T-dsh-3').status, 'running')
  first.runtime.dispose()
  live.push('disposed-first')

  const second = createRuntime(root, fake, 'boot-2', 2000)
  live.push(second)
  await second.runtime.reconcileOnBoot()
  fake.finishTurn(executorId, { finalText: 'finished after reboot' })
  await second.runtime.drain()
  const recovered = second.storage.getTicket('T-dsh-3')
  assert.equal(recovered.status, 'done')
  assert.equal(recovered.latestReply, 'finished after reboot')
  second.runtime.dispose()
  live.push('disposed-second')
} finally {
  for (const item of live) {
    if (typeof item === 'object' && item !== null && typeof item.runtime?.dispose === 'function') {
      try { item.runtime.dispose() } catch { /* already disposed */ }
    }
  }
  try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
}

// Stale routed headers must be refreshed with an internal follow-up turn before
// the official /compact command runs, and that internal turn must never leak
// turn_end("OK") into the TicketEngine (post-hoc attribution or Chat reply).
{
  const staleRoot = makeRoot('dsh-compact-stale-')
  const staleCwd = '/tmp/dsh-compact-stale'
  const staleFake = new FakeDshHost({ autoRun: true })
  const stale = createRuntime(staleRoot, staleFake, 'boot-stale', 4000)
  try {
    const created = await stale.driver.create({
      cwd: staleCwd,
      title: 'Stale header',
      sandboxMode: 'workspace-write',
    })
    const executorId = seedExecutor(stale.runtime, created, staleCwd, 'W-stale')
    staleFake.setSessionRequestHeader(executorId, { provider: 'deepseek', model: 'deepseek-chat' })
    await stale.driver.updateSession(executorId, {
      model: { provider: 'deepseek', model: 'deepseek-reasoner' },
    })
    const agent = staleFake.getAgent(executorId)
    assert.ok(agent)

    const now = stale.clock.now()
    const failed = stale.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-stale-failed',
        goal: 'old failed task on the observed executor',
        driverId: 'dsh',
        workspaceCwd: staleCwd,
        preferredExecutorId: executorId,
        executorId,
        accessMode: 'write',
        status: 'running',
        attempts: [{
          attemptNo: 1,
          executorId,
          dispatchMessageId: 'M-stale-failed',
          trigger: 'ria',
          startedAt: now,
          claimedAt: now,
          claimedSeq: 1,
          endSeq: null,
          finishedAt: null,
          outcome: 'running',
          error: null,
          summary: null,
        }],
        at: now,
      }],
    }).tickets[0]
    stale.storage.settleTicket('T-stale-failed', 'failed', {
      attemptMode: 'finalize_current',
      attemptOutcome: 'failed',
      resolution: { outcome: 'failed', summary: null, reason: 'old failure' },
      endSeq: 2,
    }, 'test', now + 1, failed.version)

    const turns = []
    stale.driver.subscribe(event => {
      if (event.type === 'turn_end') turns.push(event)
    })
    const verdictsBefore = stale.judge.verdictInputs.length
    const observedBefore = stale.judge.observedInputs.length
    const repliesBefore = stale.chat.replies.length
    const compacting = stale.driver.compact(executorId)
    for (let index = 0; index < 1000 && agent.status !== 'running'; index += 1) {
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.equal(agent.status, 'running', 'stale header refresh must start a follow-up turn')
    assert.equal(
      agent.inbox.nextTurn.length + agent.inbox.nextStep.length,
      0,
      'the refresh follow-up must be claimed by the running turn',
    )
    staleFake.finishTurn(executorId, { finalText: 'OK' })
    await compacting
    await stale.runtime.drain()
    assert.equal(
      staleFake.commands.calls.filter(call => call.agentId === executorId && call.line === '/compact').length,
      1,
    )
    const header = agent.session.requestHeader()
    assert.equal(header?.config?.provider, 'deepseek')
    assert.equal(header?.config?.model, 'deepseek-reasoner')
    assert.ok(
      agent.session.snapshotEvents(0).some(event => {
        if (event.type !== 'user/message') return false
        const data = event.data
        return typeof data === 'object' && data !== null
          && data.source?.kind === 'ria-compact-refresh'
      }),
      'header refresh must use an internal source kind, not a human message',
    )
    assert.equal(turns.length, 0, 'internal refresh turn_end must not leak to the driver surface')
    assert.equal(stale.judge.verdictInputs.length, verdictsBefore)
    assert.equal(stale.judge.observedInputs.length, observedBefore, 'internal refresh must not trigger post-hoc attribution')
    assert.equal(stale.chat.replies.length, repliesBefore, 'internal refresh must not reply to Chat')
    assert.equal(stale.chat.replies.some(reply => reply.text === 'OK'), false)
  } finally {
    stale.runtime.dispose()
  }
}

// Extra CoreRuntime-side regression scenarios.
{
  const extraRoot = makeRoot('dsh-runtime-extra-')
  const extraCwd = '/tmp/dsh-runtime-extra'
  const extraFake = new FakeDshHost({ autoRun: false })
  const settings = { ...createDefaultStateConfig().settings, contextAssist: true }
  const extra = createRuntime(extraRoot, extraFake, 'boot-extra', 3000, settings)
  let disposed = false
  try {
    const snapshot = await extra.driver.create({ cwd: extraCwd, title: 'Extra Executor', sandboxMode: 'workspace-write' })
    const executorId = seedExecutor(extra.runtime, snapshot, extraCwd, 'W-extra')
    const agent = extraFake.getAgent(executorId)
    assert.ok(agent)
    const events = []
    extra.driver.subscribe(event => events.push(event))
    const startRunningTicket = async ticketId => {
      await extra.runtime.createTicket({
        ticketId,
        goal: `run ${ticketId}`,
        driverId: 'dsh',
        workspaceCwd: extraCwd,
        accessMode: 'write',
        preferredExecutorId: executorId,
        at: extra.clock.now(),
      })
      await extra.runtime.drain()
      extraFake.getAgent(executorId).wake()
      await extra.runtime.drain()
      assert.equal(extra.storage.getTicket(ticketId).status, 'running')
    }

    // Cold persisted Session stays probeable; only a genuinely unknown id is unreachable.
    await startRunningTicket('T-extra-cold')
    extraFake.finishTurn(executorId, { finalText: 'cold-ready' })
    await extra.runtime.drain()
    const warmProbe = await extra.driver.probe(executorId)
    assert.equal(warmProbe.status, 'idle')
    extraFake.markSessionCold(executorId)
    const coldProbe = await extra.driver.probe(executorId)
    assert.equal(coldProbe.status, 'idle')
    assert.ok((coldProbe.lastSeq ?? 0) > 0)
    assert.equal((await extra.driver.probe('missing-executor')).status, 'unreachable')
    extraFake.markSessionLive(executorId)

    // Context assist is pulled out of the inbox when the turn ends abnormally.
    await startRunningTicket('T-extra-assist')
    assert.notEqual(extra.storage.getTicket('T-extra-assist').attempts.at(-1).claimedSeq, null)
    const assist = await extra.runtime.steerTicket({
      ticketId: 'T-extra-assist',
      message: 'use this extra context',
      kind: 'context_assist',
      activeTurnWakeTicketIds: new Set(['T-extra-assist']),
    })
    assert.equal(assist.ok, true, JSON.stringify(assist))
    assert.ok(agent.inbox.nextStep.some(message => message.id === assist.messageId))
    extraFake.finishTurn(executorId, { stopReason: 'aborted', finalText: 'turn aborted' })
    await extra.runtime.drain()
    assert.equal(agent.inbox.nextStep.some(message => message.id === assist.messageId), false)
    assert.equal(agent.inbox.nextTurn.some(message => message.id === assist.messageId), false)
    assert.equal(events.some(event => event.type === 'input_discarded' && event.messageId === assist.messageId), false)

    // Background job and subagent settlements wake the waiting ticket instead of settling it early.
    await startRunningTicket('T-extra-bg')
    const job = extraFake.jobs.startJob({ owner: executorId, label: 'bg-job' })
    extraFake.jobs.settle(job.id, { detail: 'job done' })
    await extra.runtime.drain()
    assert.ok(events.some(event => event.type === 'background_settled' && event.settledIds.includes(job.id)))
    assert.equal(extra.storage.getTicket('T-extra-bg').status, 'running')
    extraFake.subagents.start({ runId: 'run-bg', provider: 'in-process', parentSessionId: executorId, id: 'sub-bg', local: true })
    extraFake.subagents.end({ runId: 'run-bg', provider: 'in-process', parentSessionId: executorId, id: 'sub-bg', local: true, stopReason: 'completed' })
    for (let index = 0; index < 8; index += 1) await Promise.resolve()
    await extra.runtime.drain()
    assert.ok(events.some(event => event.type === 'background_settled' && event.settledIds.includes('sub-bg')))
    assert.equal(extra.storage.getTicket('T-extra-bg').status, 'running')
    for (const message of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) agent.inbox.remove(message.id)
    extraFake.finishTurn(executorId, { finalText: 'background finished' })
    await extra.runtime.drain()
    assert.equal(extra.storage.getTicket('T-extra-bg').status, 'done')

    // askTimed expires into a continued question and the later chat answer queues a DSH reply.
    await startRunningTicket('T-extra-question')
    const askPending = extraFake.userQuestions.askTimed({ agent, questions: [{ id: 'q1', question: 'Proceed?' }] }, 'call-q1', 5000)
    for (let index = 0; index < 100 && extra.chat.cards.length === 0; index += 1) await Promise.resolve()
    assert.ok(extra.chat.cards.length > 0)
    assert.equal(extraFake.userQuestions.expireWait(executorId, 'call-q1'), true)
    const askResult = await askPending
    assert.deepEqual(askResult, { pending: true, callId: 'call-q1' })
    await extra.runtime.drain()
    assert.ok(extra.storage.listContinuedQuestions().some(row => row.callId === 'call-q1'))
    const answerResult = await extra.runtime.answerContinuedQuestion('call-q1', 'Proceed')
    assert.equal(answerResult.ok, true, JSON.stringify(answerResult))
    assert.equal(extra.storage.getContinuedQuestion('call-q1'), null)
    const reply = agent.inbox.nextStep.find(message => message.source.kind === 'user-question-reply' && message.source.callId === 'call-q1')
    assert.ok(reply, 'answered continued question must queue a DSH reply message')
    agent.inbox.remove(reply.id)
    extraFake.finishTurn(executorId, { finalText: 'question answered' })
    await extra.runtime.drain()
    assert.equal(extra.storage.getTicket('T-extra-question').status, 'done')

    // CoreRuntime bridge signals are isolated from the host request signal while still tracking its abort.
    await startRunningTicket('T-extra-signal')
    let judgeSignal
    let releaseJudge
    extra.judge.approvalHandler = input => {
      judgeSignal = input.request.signal
      return new Promise(resolve => { releaseJudge = () => resolve({ decision: 'allow_once' }) })
    }
    await extraFake.preExecuteTool(executorId, { callId: 'sig-call', name: 'bash', arguments: { cmd: 'ls' } })
    const upstream = new AbortController()
    const approvalPending = extraFake.requestApproval(executorId, { toolName: 'bash', callId: 'sig-call', signal: upstream.signal })
    for (let index = 0; index < 100 && judgeSignal === undefined; index += 1) await Promise.resolve()
    assert.ok(judgeSignal, 'approval assessment should start')
    assert.notEqual(judgeSignal, upstream.signal)
    assert.equal(upstream.signal.aborted, false)
    upstream.abort(Object.assign(new Error('user cancelled'), { name: 'UserQuestionError', code: 'ASK_ABORTED' }))
    const approvalOutcome = await approvalPending
    assert.equal(approvalOutcome, 'cancelled')
    assert.equal(judgeSignal.aborted, true)
    releaseJudge?.()
    await extra.runtime.drain()
    extraFake.finishTurn(executorId, { finalText: 'signal handled' })
    await extra.runtime.drain()
    assert.equal(extra.storage.getTicket('T-extra-signal').status, 'done')
  } finally {
    if (!disposed) {
      extra.runtime.dispose()
      disposed = true
    }
    try { rmSync(extraRoot, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

// A host that emits session events synchronously inside dispatch/steer must not poison the lock context.
{
  const root = makeRoot('dsh-sync-events-')
  const fake = new FakeDshHost({ autoRun: true })
  const env = createRuntime(root, fake, 'boot-sync', 5500)
  try {
    const snapshot = await env.driver.create({ cwd: '/tmp/dsh-sync-events', title: 'Sync', sandboxMode: 'workspace-write' })
    const id = snapshot.executorId
    seedExecutor(env.runtime, snapshot, '/tmp/dsh-sync-events', 'W-sync')
    await env.runtime.drain()
    await env.runtime.createTicket({ ticketId: 'T-sync-1', goal: 'sync events inside dispatch', driverId: 'dsh', workspaceCwd: '/tmp/dsh-sync-events', accessMode: 'write', preferredExecutorId: id, at: env.clock.now() })
    await env.runtime.drain()
    const claimed = env.storage.getTicket('T-sync-1')
    assert.equal(claimed.status, 'running')
    assert.notEqual(claimed.attempts.at(-1)?.claimedSeq, null)
    fake.finishTurn(id, { finalText: 'sync turn completed' })
    await env.runtime.drain()
    const settled = env.storage.getTicket('T-sync-1')
    assert.equal(settled.status, 'done')
    assert.equal(settled.latestReply, 'sync turn completed')
  } finally {
    env.runtime.dispose()
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

// Reconcile aligns the observed cursor to the last emitted seq, so the next event is not dropped.
{
  const root = makeRoot('dsh-cursor-')
  const fake = new FakeDshHost({ autoRun: false })
  const env = createRuntime(root, fake, 'boot-cursor', 5000)
  try {
    const snapshot = await env.driver.create({ cwd: '/tmp/dsh-cursor', title: 'Cursor', sandboxMode: 'workspace-write' })
    const id = snapshot.executorId
    seedExecutor(env.runtime, snapshot, '/tmp/dsh-cursor', 'W-cursor')
    await env.runtime.drain()
    const probe = await env.driver.probe(id)
    assert.equal(probe.lastSeq, fake.getSession(id).seq)
    await env.runtime.reconcileOnBoot()
    const aligned = env.storage.getExecutor(id).lastObservedSeq
    assert.equal(aligned, fake.getSession(id).seq)
    fake.getSession(id).append('user/message', {
      id: 'post-reconcile',
      role: 'user',
      content: [{ type: 'text', text: 'after reconcile' }],
      source: { kind: 'user', rpcId: 'ria:dispatch:post-reconcile' },
    }, { surfaceOp: 'append' })
    await env.runtime.drain()
    assert.equal(env.storage.getExecutor(id).lastObservedSeq, aligned + 1)
  } finally {
    env.runtime.dispose()
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

// Zero-log-load cold probe & listSessions: stat + projection cache must avoid reading cold logs.
{
  const coldId = 'session-giant-cold'
  const uncachedId = 'session-uncached-cold'
  const staleId = 'session-stale-cold'
  const giantStaleId = 'session-giant-stale-cold'
  let readSessionCalls = 0
  let stateCalls = 0
  let readTitleCalls = 0
  let openCalls = 0
  const headers = new Map([
    [coldId, { id: coldId, createdAt: 100, cwd: '/tmp/giant' }],
    [uncachedId, { id: uncachedId, createdAt: 200, cwd: '/tmp/giant' }],
    [staleId, { id: staleId, createdAt: 300, cwd: '/tmp/giant' }],
    [giantStaleId, { id: giantStaleId, createdAt: 400, cwd: '/tmp/giant' }],
  ])
  const host = {
    on: () => () => {},
    sessions: { get: () => undefined, list: () => [], flush: async () => true },
    agents: { get: () => undefined, list: () => [], turnBoundaryOf: () => ({ openTurnStartSeq: null }) },
    llm: { listProviders: async () => [], listModels: async () => [], resolveCallConfig: async cfg => cfg },
    sessionController: {
      create: async () => { throw new Error('unused') },
      resolveAgent: async () => { throw new Error('unused') },
      rename: async () => {},
      list: async () => ({ items: [] }),
      state: async () => { stateCalls += 1; throw new Error('cold probe must not call state() when persistence.stat succeeds') },
    },
    sessionPersistence: {
      stat: async id => {
        const header = headers.get(id)
        if (!header) return undefined
        return {
          header,
          revision: 'rev-1',
          // The real JSONL backend returns sizeBytes but not eventCount; the
          // oversized-stale fixture deliberately mirrors that shape.
          ...(id === giantStaleId ? {} : { eventCount: id === coldId ? 125255 : id === staleId ? 10 : 1 }),
          sizeBytes: id === coldId || id === giantStaleId ? 5 * 1024 * 1024 : 1 * 1024 * 1024,
        }
      },
      open: async id => {
        openCalls += 1
        return {
          id,
          header: headers.get(id),
          read: async () => ({
            events: id === staleId
              ? [{
                  type: 'agent/inbox/spliced',
                  seq: 0,
                  time: 10,
                  data: {
                    target: 'next-turn',
                    start: 0,
                    removedCount: 0,
                    inserted: [{ id: 'msg-fresh', source: { kind: 'user', rpcId: 'ria:dispatch:D-fresh' } }],
                  },
                }]
              : [{ type: 'turn/start', seq: 0, time: 10, data: { turn: 1 } }],
          }),
          close: async () => {},
        }
      },
    },
    sessionProjections: {
      getProjections: () => ({ values: {} }),
      getProjectionsFromCache: (header, keys) => {
        if (header.id === giantStaleId) {
          const cachedValues = {}
          if (!keys || keys.includes('inbox')) {
            cachedValues.inbox = {
              'next-turn': [{ id: 'msg-giant-stale', role: 'user', content: [], source: { kind: 'user', rpcId: 'ria:dispatch:D-giant-stale' } }],
              'next-step': [],
            }
          }
          if (!keys || keys.includes('userQuestions')) cachedValues.userQuestions = { active: [] }
          return { asOfSeq: 3, values: cachedValues }
        }
        if (header.id === staleId) {
          const staleValues = {}
          if (!keys || keys.includes('inbox')) {
            staleValues.inbox = {
              'next-turn': [{ id: 'msg-stale', role: 'user', content: [], source: { kind: 'user', rpcId: 'ria:dispatch:D-stale' } }],
              'next-step': [],
            }
          }
          if (!keys || keys.includes('userQuestions')) staleValues.userQuestions = { active: [] }
          return { asOfSeq: 3, values: staleValues }
        }
        if (header.id !== coldId) return undefined
        const values = {}
        if (!keys || keys.includes('inbox')) {
          values.inbox = {
            'next-turn': [{ id: 'msg-1', role: 'user', content: [], source: { kind: 'user', rpcId: 'ria:dispatch:D-cached' } }],
            'next-step': [],
          }
        }
        if (!keys || keys.includes('userQuestions')) {
          values.userQuestions = { active: [{ state: 'continued', callId: 'cq-1', questions: [{ id: 'q1', question: 'Confirm?' }] }] }
        }
        return { asOfSeq: 125254, values }
      },
    },
    sessionQuery: {
      listSessions: async () => [...headers.values()].map(header => ({ header, live: false, persisted: true })),
      readSession: async () => { readSessionCalls += 1; throw new Error('cold probe must not call readSession()') },
      readTitle: async () => { readTitleCalls += 1; throw new Error('listSessions must not call readTitle() when sessionProjections is mounted') },
    },
  }
  const driver = new DshSessionDriver(host)
  const cachedProbe = await driver.probe(coldId)
  assert.equal(cachedProbe.status, 'busy')
  assert.equal(cachedProbe.lastSeq, 125255)
  assert.deepEqual(cachedProbe.pendingInputIds, ['D-cached'])
  assert.equal(cachedProbe.continuedQuestions?.length, 1)
  assert.equal(cachedProbe.continuedQuestions?.[0]?.callId, 'cq-1')
  assert.equal(cachedProbe.cold, true)
  assert.equal(cachedProbe.projectionFresh, true)
  assert.equal(cachedProbe.coldReadDeferred, true, 'oversized cold logs must not be read even when a fresh cache exists')
  assert.equal(readSessionCalls, 0)
  assert.equal(stateCalls, 0)
  assert.equal(openCalls, 0)

  const fastMiss = await driver.probe(uncachedId, { mode: 'fast' })
  assert.equal(fastMiss.status, 'idle')
  assert.equal(openCalls, 0, 'fast probe on cache miss must never open cold logs')
  assert.equal(readSessionCalls, 0)
  assert.equal(stateCalls, 0)

  const missingProbe = await driver.probe('session-absent')
  assert.equal(missingProbe.status, 'unreachable')
  assert.equal(openCalls, 0)

  const staleProbe = await driver.probe(staleId, { mode: 'full' })
  assert.equal(staleProbe.status, 'busy')
  assert.equal(staleProbe.lastSeq, 10)
  assert.deepEqual(staleProbe.pendingInputIds, ['D-fresh'])
  assert.equal(staleProbe.cold, true)
  assert.equal(staleProbe.projectionFresh, true)
  assert.equal(staleProbe.coldReadDeferred, false)
  assert.equal(openCalls, 1, 'full probe must not trust a projection cache behind the log watermark')

  const giantStaleProbe = await driver.probe(giantStaleId, { mode: 'full' })
  assert.equal(giantStaleProbe.status, 'busy')
  assert.deepEqual(giantStaleProbe.pendingInputIds, ['D-giant-stale'])
  assert.equal(giantStaleProbe.cold, true)
  assert.equal(giantStaleProbe.projectionFresh, false)
  assert.equal(giantStaleProbe.coldReadDeferred, true)
  assert.equal(openCalls, 1, 'oversized stale cold logs must never be opened even in full mode')

  const openCallsBeforeFullMiss = openCalls
  const fullMiss = await driver.probe(uncachedId, { mode: 'full' })
  assert.equal(fullMiss.status, 'idle')
  assert.equal(fullMiss.lastSeq, 1)
  assert.equal(openCalls, openCallsBeforeFullMiss + 1, 'full probe on cache miss must read the log at most once via persistence.open')
  assert.equal(readSessionCalls, 0)
  assert.equal(stateCalls, 0)

  const listed = await driver.listSessions()
  assert.equal(listed.length, 4)
  assert.equal(readTitleCalls, 0, 'listSessions must not decompress untitled cold sessions when sessionProjections is mounted')
  driver.dispose()
}

console.log('dsh driver integration tests passed')
