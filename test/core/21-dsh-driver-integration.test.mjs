import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { CoreRuntime, ExecutorRegistry, RiaStorage } from '../../dist/index.js'
import { DshSessionDriver } from '../../dist/executor/dsh/index.js'
import { FakeDshHost } from '../support/fake-dsh-host.ts'
import { FakeHostSchedulePort, FakeJudgePort, ManualClock, RecordingChatOutboundPort, SequentialIds } from '../support/fake-ports.ts'
import { makeRoot } from '../support/harness.ts'

function createRuntime(root, fake, bootId = 'boot-1', clockStart = 1000) {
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
  })
  return { runtime, driver, registry, storage, judge, chat, clock, ids, schedule }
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
  assert.ok(driverEvents.slice(eventCountBeforeCompact).some(event =>
    event.type === 'input_committed' && event.origin === 'internal',
  ), 'compact messages must normalize to origin=internal')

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
  const approvalOutcome = await fake.requestApproval(executorId, { toolName: 'bash', callId: 'dsh-call-1' })
  assert.equal(approvalOutcome, 'allowed-once')
  assert.ok(first.judge.approvalInputs.length >= 1)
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

console.log('dsh driver integration tests passed')
