import assert from 'node:assert/strict'
import { GuardedJudgePort, JudgeOutputInvalidError } from '../../dist/supervisor/judge/guarded-judge.js'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'
import { FakeJudgePort } from '../support/fake-ports.ts'

const harnesses = []
function fresh(options = {}) {
  const h = makeHarness(options)
  harnesses.push(h)
  return h
}

// 1. GuardedJudgePort validates all five output kinds and fails closed.
{
  const raw = new FakeJudgePort()
  const invalid = []
  const guard = new GuardedJudgePort(raw, { onInvalid: info => invalid.push(info) })
  raw.verdicts.push({ kind: 'not_a_verdict_kind', summary: 'bad' })
  await assert.rejects(
    () => guard.evaluateTurnVerdict({ snapshot: { finalText: 'x' } }),
    JudgeOutputInvalidError,
  )
  raw.observedResults.push({ kind: 'new_task', goal: '', accessMode: 'write' })
  assert.deepEqual(await guard.classifyObservedTurn({}), { kind: 'ignore' })
  raw.approvals.push({ decision: 'not_a_decision' })
  assert.equal((await guard.assessApprovalRisk({})).decision, 'ask_human')
  raw.questions.push({ kind: 'reference_request', cognitionIds: [1] })
  assert.equal((await guard.assessQuestion({})).kind, 'ask_human')
  raw.p6Results.push({ kind: 'dispatch', executorId: '' })
  assert.equal((await guard.selectExecutorP6({})).kind, 'ask')
  assert.equal(invalid.length, 5)

  raw.verdicts.push({ kind: 'done', summary: 'ok' })
  assert.equal((await guard.evaluateTurnVerdict({ snapshot: { finalText: 'x' } })).kind, 'done')

  // Empty arrays, whitespace-only IDs and null optional strings must fail closed.
  raw.verdicts.push({ kind: 'request_references', cognitionIds: [] })
  await assert.rejects(() => guard.evaluateTurnVerdict({ snapshot: { finalText: 'x' } }), JudgeOutputInvalidError)
  raw.verdicts.push({ kind: 'waiting_background', backgroundWorkIds: [] })
  await assert.rejects(() => guard.evaluateTurnVerdict({ snapshot: { finalText: 'x' } }), JudgeOutputInvalidError)
  raw.verdicts.push({ kind: 'waiting_background', backgroundWorkIds: ['   '] })
  await assert.rejects(() => guard.evaluateTurnVerdict({ snapshot: { finalText: 'x' } }), JudgeOutputInvalidError)
  raw.questions.push({ kind: 'reference_request', cognitionIds: [] })
  assert.equal((await guard.assessQuestion({})).kind, 'ask_human')
  raw.approvals.push({ decision: 'allow_once', reason: null })
  assert.equal((await guard.assessApprovalRisk({})).decision, 'ask_human')
  raw.p6Results.push({ kind: 'create', driverId: 'dsh', model: { provider: null } })
  assert.equal((await guard.selectExecutorP6({})).kind, 'ask')
}

// 2. Storage enforces executor binding on running creation and dispatch.
{
  const h = fresh()
  const cwd = '/tmp/guarded-binding'
  const { executorId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-bind', sandboxMode: 'workspace-write' })
  h.storage.commitTicketBatch({ tickets: [{ ticketId: 'T-bind', goal: 'binding', driverId: 'dsh', workspaceCwd: cwd, accessMode: 'write', at: 1000 }] })
  const ticket = h.storage.getTicket('T-bind')
  h.storage.applyExecutorMetaPatch(executorId, { archived: true }, 1001)
  assert.throws(() => h.storage.appendTicketEvent({
    ticketId: ticket.ticketId,
    type: 'ticket.dispatched',
    payload: { executorId, dispatchMessageId: 'M-bind', trigger: 'ria', claimedAt: 1001, claimedSeq: 1, pendingMessageIds: [] },
    actor: 'test',
    at: 1001,
  }, ticket.version), /归档/)
  assert.throws(() => h.storage.commitTicketBatch({ tickets: [{
    ticketId: 'T-bind-missing',
    goal: 'missing executor',
    driverId: 'dsh',
    workspaceCwd: cwd,
    status: 'running',
    executorId: 'exec-does-not-exist',
    attempts: [{ attemptNo: 1, executorId: 'exec-does-not-exist', dispatchMessageId: 'M', trigger: 'ria', startedAt: 1, claimedAt: 1, claimedSeq: 1, endSeq: null, finishedAt: null, outcome: 'running', error: null, summary: null }],
    at: 1002,
  }] }), /目标执行者不存在/)
}

// 3. Read-only executor cannot receive a write ticket.
{
  const h = fresh()
  const cwd = '/tmp/guarded-readonly'
  const { executorId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-ro', sandboxMode: 'read-only' })
  h.storage.commitTicketBatch({ tickets: [{ ticketId: 'T-ro', goal: 'write task', driverId: 'dsh', workspaceCwd: cwd, accessMode: 'write', at: 1000 }] })
  const ticket = h.storage.getTicket('T-ro')
  assert.throws(() => h.storage.appendTicketEvent({
    ticketId: ticket.ticketId,
    type: 'ticket.dispatched',
    payload: { executorId, dispatchMessageId: 'M-ro', trigger: 'ria', claimedAt: 1001, claimedSeq: 1, pendingMessageIds: [] },
    actor: 'test',
    at: 1001,
  }, ticket.version), /只读执行者/)
  assert.throws(() => h.storage.appendTicketEvent({
    ticketId: ticket.ticketId,
    type: 'ticket.queued',
    payload: { executorId },
    actor: 'test',
    at: 1001,
  }, ticket.version), /只读执行者/)
  assert.throws(() => h.storage.commitTicketBatch({
    ticketActions: [{ type: 'update', ticketId: ticket.ticketId, patch: { executorId } }],
  }), /只读执行者/)
}


// 4. Runtime settlements emit immediately without drain() even via direct engine.* calls, while raw storage stays pure.
{
  const h = fresh()
  const cwd = '/tmp/domain-event-effect'
  seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-effect' })
  // Direct raw storage writes must not emit runtime notices.
  h.storage.commitTicketBatch({
    tickets: [{ ticketId: 'T-raw', goal: 'raw fixture', driverId: 'dsh', workspaceCwd: cwd, at: 900 }],
  })
  h.storage.settleTicket('T-raw', 'cancelled', { attemptMode: 'none', resolution: { outcome: 'cancelled', reason: 'fixture' } }, 'test', 901)
  assert.equal(h.chat.ticketEvents.length, 0, 'raw storage writes must remain pure and side-effect free')

  await h.runtime.createTicket({
    ticketId: 'T-effect',
    goal: 'settle through effect exit',
    driverId: 'dsh',
    workspaceCwd: cwd,
    at: 1000,
  })
  // Call engine.stopTickets directly (bypassing CoreRuntime wrapper) and do NOT call drain() first.
  await h.runtime.engine.stopTickets({ mode: 'cancel', scope: 'ticket', ticketIds: ['T-effect'], reason: 'test cancel' })
  const settled = h.chat.ticketEvents.filter(notice => notice.event === 'ticket.settled' && notice.ticket.ticketId === 'T-effect')
  assert.equal(settled.length, 1, `expected settled notice flushed before stopTickets resolved, got ${settled.length}`)
}

// 5. Busy read-only executor immediately blocks an explicitly dispatched write ticket instead of queueing it.
{
  const h = fresh()
  const cwd = '/tmp/busy-ro-reject'
  const { executorId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-busy-ro', sandboxMode: 'read-only' })
  await h.runtime.createTicket({
    ticketId: 'T-ro-read',
    goal: 'running read ticket',
    driverId: 'dsh',
    workspaceCwd: cwd,
    accessMode: 'read',
    preferredExecutorId: executorId,
    at: 1000,
  })
  h.driver.claimNext(executorId, 1001)
  await h.runtime.drain()
  assert.equal(h.storage.getTicket('T-ro-read').status, 'running')

  await h.runtime.createTicket({
    ticketId: 'T-ro-write',
    goal: 'incompatible write ticket',
    driverId: 'dsh',
    workspaceCwd: cwd,
    accessMode: 'write',
    preferredExecutorId: executorId,
    at: 1002,
  })
  const writeTicket = h.storage.getTicket('T-ro-write')
  assert.equal(writeTicket.status, 'blocked', 'write ticket must be blocked immediately even when read-only executor is busy')
  assert.equal(writeTicket.blockerCode, 'choose_executor')
}

// 6. reconcileOnBoot survives post-crash executor binding drift (e.g. switched to read-only) without aborting recovery.
{
  const h = fresh()
  const cwd = '/tmp/reconcile-drift'
  const { executorId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-drift', sandboxMode: 'workspace-write' })
  seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-healthy', sandboxMode: 'workspace-write' })
  h.storage.commitTicketBatch({
    tickets: [
      { ticketId: 'T-drift', goal: 'write pending before crash', driverId: 'dsh', workspaceCwd: cwd, accessMode: 'write', at: 1000 },
      { ticketId: 'T-healthy', goal: 'healthy pending before crash', driverId: 'dsh', workspaceCwd: cwd, accessMode: 'write', at: 1000 },
    ],
  })
  await h.driver.dispatch(executorId, { messageId: 'M-drift', text: 'write brief' })
  await h.driver.dispatch('exec-healthy', { messageId: 'M-healthy', text: 'healthy brief' })
  h.storage.putPendingDispatch({
    ticketId: 'T-drift',
    executorId,
    dispatchMessageId: 'M-drift',
    payloadJson: JSON.stringify({ executorId, dispatchMessageId: 'M-drift', trigger: 'ria', pendingMessageIds: ['M-drift'] }),
    commitSeq: null,
    dispatchedAt: 1001,
  })
  h.storage.putPendingDispatch({
    ticketId: 'T-healthy',
    executorId: 'exec-healthy',
    dispatchMessageId: 'M-healthy',
    payloadJson: JSON.stringify({ executorId: 'exec-healthy', dispatchMessageId: 'M-healthy', trigger: 'ria', pendingMessageIds: ['M-healthy'] }),
    commitSeq: null,
    dispatchedAt: 1001,
  })
  // Executor drifted to read-only before boot reconciliation.
  h.storage.applyExecutorMetaPatch(executorId, { sandboxMode: 'read-only' }, 1002)

  const boot = await h.runtime.reconcileOnBoot()
  await h.runtime.drain()
  const drifted = h.storage.getTicket('T-drift')
  assert.equal(drifted.status, 'blocked')
  assert.equal(drifted.blockerCode, 'choose_executor')
  assert.equal(h.storage.listPendingDispatchesByExecutor(executorId).length, 0, 'failed pending dispatch must be removed')
  assert.equal(h.storage.getTicket('T-healthy').status, 'running', 'other executors must still reconcile cleanly')
  assert.ok(boot.drivers.some(report => report.recoveredPending.includes('T-healthy')))
}

// 7. Causal order: T1 ticket.settled completes strictly before queued T2 ticket.dispatched even with slow async Chat delivery.
{
  const h = fresh()
  const cwd = '/tmp/causal-order'
  const { executorId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-causal' })
  const timeline = []
  let releaseT1Notice
  const t1NoticeGate = new Promise(resolve => { releaseT1Notice = resolve })
  let t1NoticeEntered
  const t1EnteredPromise = new Promise(resolve => { t1NoticeEntered = resolve })
  const originalNotify = h.chat.notifyTicketEvent.bind(h.chat)
  h.chat.notifyTicketEvent = async notice => {
    timeline.push(`start:${notice.event}:${notice.ticket.ticketId}`)
    if (notice.event === 'ticket.settled' && notice.ticket.ticketId === 'T-c1') {
      t1NoticeEntered()
      await t1NoticeGate
    }
    await originalNotify(notice)
    timeline.push(`end:${notice.event}:${notice.ticket.ticketId}`)
  }

  await h.runtime.createTicket({
    ticketId: 'T-c1',
    goal: 'first ticket',
    driverId: 'dsh',
    workspaceCwd: cwd,
    preferredExecutorId: executorId,
    at: 1000,
  })
  h.driver.claimNext(executorId, 1001)
  await h.runtime.drain()
  await h.runtime.createTicket({
    ticketId: 'T-c2',
    goal: 'queued second ticket',
    driverId: 'dsh',
    workspaceCwd: cwd,
    preferredExecutorId: executorId,
    at: 1002,
  })
  assert.equal(h.storage.getTicket('T-c2').status, 'open')

  h.judge.verdicts.push({ kind: 'done', summary: 'first done' })
  h.driver.emitTurnEnd(executorId, { finalText: 'done 1', at: 1003 })
  await t1EnteredPromise
  // Yield microtasks while T1 settled notice is still in flight; T2 must NOT dispatch yet.
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
  assert.equal(h.storage.getTicket('T-c2').status, 'open', 'T2 must wait until T1 settlement effects complete')
  releaseT1Notice()
  await h.runtime.drain()
  assert.equal(h.storage.getTicket('T-c2').status, 'running')
  const t1EndIdx = timeline.indexOf('end:ticket.settled:T-c1')
  const t2StartIdx = timeline.indexOf('start:ticket.dispatched:T-c2')
  assert.ok(t1EndIdx >= 0 && t2StartIdx > t1EndIdx, `expected T1 settled end before T2 dispatched start, got ${JSON.stringify(timeline)}`)
}

for (const h of harnesses) h.cleanup()
console.log('guarded judge and executor binding tests passed')
