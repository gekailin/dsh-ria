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
}


// 4. A runtime settlement emits exactly one Chat settled notice through the committed domain-event exit.
{
  const h = fresh()
  const cwd = '/tmp/domain-event-effect'
  seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-effect' })
  await h.runtime.createTicket({
    ticketId: 'T-effect',
    goal: 'settle through effect exit',
    driverId: 'dsh',
    workspaceCwd: cwd,
    at: 1000,
  })
  await h.runtime.stopTickets({ mode: 'cancel', scope: 'ticket', ticketIds: ['T-effect'], reason: 'test cancel' })
  await h.runtime.drain()
  const settled = h.chat.ticketEvents.filter(notice => notice.event === 'ticket.settled' && notice.ticket.ticketId === 'T-effect')
  assert.equal(settled.length, 1, `expected exactly one settled notice, got ${settled.length}`)
}

for (const h of harnesses) h.cleanup()
console.log('guarded judge and executor binding tests passed')
