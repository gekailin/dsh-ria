import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import {
  CoreRuntime,
  ExecutorRegistry,
  appendDailyLog,
  createDefaultStateConfig,
  maintainDailyLogs,
  readDailyLogsSync,
  resolveExecutor,
  utcDate,
} from '../../dist/index.js'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'
import { FakeHostSchedulePort, FakeJudgePort, RecordingChatOutboundPort } from '../support/fake-ports.ts'
import { SimExecutorDriver } from '../support/sim-driver.ts'

function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

async function waitUntil(check, message) {
  for (let index = 0; index < 1000; index += 1) {
    if (check()) return
    await Promise.resolve()
  }
  throw new Error(message)
}

function question(executorId, requestId) {
  return {
    requestId,
    executorId,
    kind: 'question',
    intent: 'question',
    questions: [{ question: 'which reference?' }],
    signal: new AbortController().signal,
  }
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

function plan(id, ticketIds) {
  return {
    planId: id,
    status: 'active',
    notes: `plan ${id}`,
    statusReason: null,
    trigger: {
      kind: 'on_tickets',
      ticketIds,
      mode: 'all',
      match: 'done',
      condition: null,
      firedAt: null,
    },
    createdAt: 1,
    updatedAt: 2,
  }
}

async function withHarness(fn, options = {}) {
  const h = makeHarness(options)
  try {
    await fn(h)
  } finally {
    h.cleanup()
  }
}

function fresh(h, cwd, overrides = {}) {
  return seedWorkspaceAndExecutor(h, { cwd, ...overrides })
}

async function runningTicket(h, executorId, ticketId, cwd, overrides = {}) {
  await h.runtime.createTicket({
    ticketId,
    goal: `goal ${ticketId}`,
    driverId: h.driver.driverId,
    workspaceCwd: cwd,
    preferredExecutorId: executorId,
    accessMode: 'write',
    ...overrides,
  })
  await h.runtime.drain()
  h.driver.claimNext(executorId, h.clock.now())
  await h.runtime.drain()
  return h.storage.getTicket(ticketId)
}

const cases = []
function check(name, fn) {
  cases.push({ name, fn })
}

check('meta_changed must not advance cursor past deferred events', async () => {
  await withHarness(async h => {
    const cwd = '/tmp/review-meta-cursor'
    const { executorId } = fresh(h, cwd)
    const verdictGate = deferred()
    const verdictEntered = deferred()
    h.judge.verdictHandler = async () => {
      verdictEntered.resolve()
      await verdictGate.promise
      return { kind: 'done', summary: 'done' }
    }
    await h.runtime.createTicket({ ticketId: 'T-meta', goal: 'meta cursor', driverId: 'dsh', workspaceCwd: cwd, preferredExecutorId: executorId, accessMode: 'write' })
    await h.runtime.drain()
    h.driver.claimNext(executorId, h.clock.now())
    await h.runtime.drain()
    h.driver.emitTurnEnd(executorId, { finalText: 'done', at: h.clock.now() })
    await verdictEntered.promise
    h.driver.enqueueHuman(executorId, 'M-meta-1', 'ok', h.clock.now())
    h.driver.enqueueHuman(executorId, 'M-meta-2', 'ok', h.clock.now())
    await waitUntil(() => h.runtime.engine.deferredEventCount(executorId) === 2, 'human inputs were not deferred inside the verdict window')
    const notifyGate = deferred()
    const notifyEntered = deferred()
    let firstNotify = true
    const originalNotify = h.chat.notifySessionUserMessage.bind(h.chat)
    h.chat.notifySessionUserMessage = async message => {
      if (firstNotify) {
        firstNotify = false
        notifyEntered.resolve()
        await notifyGate.promise
      }
      return originalNotify(message)
    }
    verdictGate.resolve()
    await notifyEntered.promise
    h.driver.emitMetaChanged(executorId, { title: 'meta during drain' }, { seq: 999999, at: h.clock.now() })
    for (let index = 0; index < 100; index += 1) await Promise.resolve()
    notifyGate.resolve()
    await h.runtime.drain()
    assert.ok(
      h.chat.userMessages.filter(message => message.text === 'ok').length === 2,
      'both deferred human messages must be delivered despite a sequenced meta_changed',
    )
  })
})

check('observeExecutors must not re-enroll an unfollowed executor', async () => {
  await withHarness(async h => {
    const { executorId } = fresh(h, '/tmp/review-unfollow')
    await h.runtime.applyScopeUnfollow(executorId)
    await h.runtime.drain()
    const existing = h.storage.getExecutor(executorId)
    h.storage.commitTicketBatch({
      observeExecutors: [{ ...existing, mode: 'observe', archived: false, updatedAt: existing.updatedAt + 1 }],
    })
    assert.ok(
      h.storage.getExecutor(executorId).mode === 'unfollowed',
      'observeExecutors must not flip unfollowed back to observe',
    )
  })
})

check('unknown TurnVerdict kind must fail closed, not settle done', async () => {
  await withHarness(async h => {
    const cwd = '/tmp/review-verdict-kind'
    const { executorId } = fresh(h, cwd)
    await runningTicket(h, executorId, 'T-bad-kind', cwd)
    h.judge.verdicts.push({ kind: 'not_a_verdict_kind', summary: 'made up' })
    h.clock.advance(10)
    h.driver.emitTurnEnd(executorId, { finalText: 'x', at: h.clock.now() })
    await h.runtime.drain()
    const ticket = h.storage.getTicket('T-bad-kind')
    assert.ok(
      ticket.status === 'blocked' && ticket.blockerCode === 'verdict_unavailable',
      `unknown TurnVerdict kind settled as ${ticket.status}/${ticket.blockerCode}`, 
    )
  })
})

check('invalid TurnVerdict blockerCode must fail closed, not strand running', async () => {
  await withHarness(async h => {
    const cwd = '/tmp/review-verdict-blocker'
    const { executorId } = fresh(h, cwd)
    await runningTicket(h, executorId, 'T-bad-blocker', cwd)
    h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'not_a_valid_blocker', blockerMessage: 'x' })
    h.clock.advance(10)
    h.driver.emitTurnEnd(executorId, { finalText: 'x', at: h.clock.now() })
    await h.runtime.drain()
    const ticket = h.storage.getTicket('T-bad-blocker')
    assert.ok(
      ticket.status === 'blocked' && ticket.blockerCode === 'verdict_unavailable',
      `invalid blockerCode left ticket as ${ticket.status}/${ticket.blockerCode}`, 
    )
  })
})

check('submitTicketBatch cancel action must be atomic with the rest of the batch', async () => {
  await withHarness(async h => {
    const cwd = '/tmp/review-batch-cancel'
    const { executorId } = fresh(h, cwd)
    const before = await runningTicket(h, executorId, 'T-batch-old', cwd)
    let threw = false
    try {
      await h.runtime.submitTicketBatch({
        tickets: [{
          ticketId: 'T-batch-new',
          goal: 'new ticket',
          driverId: 'dsh',
          workspaceCwd: cwd,
          preferredExecutorId: executorId,
          accessMode: 'write',
          planId: 'PL-missing-review',
        }],
        ticketActions: [{ type: 'cancel', ticketId: 'T-batch-old', expectedVersion: before.version, reason: 'replace' }],
      })
    } catch {
      threw = true
    }
    assert.ok(threw, 'invalid remainder of the batch must throw')
    assert.ok(
      h.storage.getTicket('T-batch-old').status === 'running',
      'cancel side effect must not commit when another batch member fails',
    )
  })
})

check('repeating a batch cancel on an already cancelled ticket is idempotent', async () => {
  await withHarness(async h => {
    const cwd = '/tmp/review-cancel-idempotent'
    const { executorId } = fresh(h, cwd)
    await runningTicket(h, executorId, 'T-cancel-idempotent', cwd)
    await h.runtime.submitTicketBatch({
      ticketActions: [{ type: 'cancel', ticketId: 'T-cancel-idempotent', reason: 'replace' }],
    })
    await h.runtime.drain()
    const cancelsBefore = h.driver.cancelCalls.length
    const repeated = await h.runtime.submitTicketBatch({
      ticketActions: [{ type: 'cancel', ticketId: 'T-cancel-idempotent', reason: 'again' }],
    })
    await h.runtime.drain()
    assert.ok(h.storage.getTicket('T-cancel-idempotent').status === 'cancelled', 'ticket must stay cancelled')
    assert.ok(
      repeated.tickets.some(ticket => ticket.ticketId === 'T-cancel-idempotent'),
      'idempotent cancel must still return the final ticket',
    )
    assert.equal(
      h.driver.cancelCalls.length,
      cancelsBefore,
      'idempotent repeated cancel must not call driver.cancel again',
    )
  })
})

check('fresh runtime with reset id generator must not collide with existing tickets', async () => {
  await withHarness(async h => {
    h.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-1',
        topicId: 'topic-history',
        topicTitle: 'History',
        goal: 'existing ticket',
        driverId: 'dsh',
        workspaceCwd: '/tmp/review-id-history',
        at: 1000,
      }],
    })
    const driver2 = new SimExecutorDriver({ driverId: 'dsh' })
    const registry2 = new ExecutorRegistry()
    registry2.registerDriver(driver2)
    const judge2 = new FakeJudgePort()
    const chat2 = new RecordingChatOutboundPort()
    const runtime2 = new CoreRuntime({
      riaRoot: h.root,
      registry: registry2,
      judge: judge2,
      chat: chat2,
      schedule: new FakeHostSchedulePort(),
      clock: h.clock,
      bootId: 'boot-2',
      settings: createDefaultStateConfig().settings,
    })
    try {
      const h2 = {
        root: h.root,
        storage: runtime2.storage,
        registry: registry2,
        driver: driver2,
        runtime: runtime2,
        judge: judge2,
        chat: chat2,
        clock: h.clock,
        schedule: new FakeHostSchedulePort(),
        cleanup() {},
      }
      const seeded = seedWorkspaceAndExecutor(h2, {
        cwd: '/tmp/review-id-restart',
        executorId: 'E-restart',
        mode: 'observe',
      })
      judge2.observedResults.push({ kind: 'new_task', goal: 'fresh task after restart', accessMode: 'read' })
      driver2.enqueueHuman(seeded.executorId, 'M-restart', 'please handle this fresh native task in detail', h.clock.now())
      await runtime2.drain()
      assert.ok(
        chat2.ticketEvents.some(notice => notice.event === 'ticket.created'),
        'observed new task must create a ticket with a non-colliding id after restart',
      )
    } finally {
      runtime2.dispose()
    }
  })
})

check('concurrent question assessments must not deliver the same reference twice', async () => {
  await withHarness(async h => {
    const cwd = '/tmp/review-questions'
    const { executorId } = fresh(h, cwd)
    h.storage.commitCognitionBatch({ cognitionEvents: [cognitionCreated('C-01')] })
    await runningTicket(h, executorId, 'T-concurrent-q', cwd)
    const gate = deferred()
    h.judge.questionHandler = async () => {
      await gate.promise
      return { kind: 'reference_request', cognitionIds: ['C-01'] }
    }
    const q1 = question(executorId, 'q-concurrent-1')
    const q2 = question(executorId, 'q-concurrent-2')
    let resolved1 = false
    let resolved2 = false
    const p1 = h.runtime.onInteraction(q1).then(decision => { resolved1 = true; return decision })
    const p2 = h.runtime.onInteraction(q2).then(decision => { resolved2 = true; return decision })
    await waitUntil(() => h.judge.questionInputs.length === 2, 'both question assessments did not start')
    gate.resolve()
    await waitUntil(
      () => (resolved1 && resolved2) || ((resolved1 || resolved2) && h.runtime.liveDecision.activeSlots().some(slot => slot.state === 'waiting_human')),
      'question assessments neither both returned nor left one waiting for a human',
    )
    const automaticAnswers = Number(resolved1) + Number(resolved2)
    if (!resolved1) await h.runtime.respondInteraction(q1.requestId, { kind: 'answer', answers: 'human fallback' })
    if (!resolved2) await h.runtime.respondInteraction(q2.requestId, { kind: 'answer', answers: 'human fallback' })
    await Promise.all([p1, p2])
    assert.ok(
      automaticAnswers === 1,
      `same-turn duplicate guard allowed ${automaticAnswers} automatic reference answers`, 
    )
  })
})

check('observed resume_existing must re-check read-only and workspace guards', async () => {
  await withHarness(async h => {
    const cwd = '/tmp/review-observed-resume'
    const { executorId } = fresh(h, cwd)
    await runningTicket(h, executorId, 'T-observed-guard', cwd)
    await h.runtime.stopTickets({ mode: 'pause', scope: 'ticket', ticketIds: ['T-observed-guard'], includeQueued: false, reason: 'pause' })
    await h.runtime.drain()
    h.driver.emitMetaChanged(executorId, { sandboxMode: 'read-only' }, { at: h.clock.now() })
    await h.runtime.drain()
    h.judge.observedResults.push({ kind: 'resume_existing', ticketId: 'T-observed-guard' })
    h.driver.enqueueHuman(executorId, 'M-observed-guard', 'please continue that stopped task with full context', h.clock.now())
    await h.runtime.drain()
    assert.ok(
      h.storage.getTicket('T-observed-guard').status === 'blocked',
      'observed resume must not turn a write ticket running on a read-only executor',
    )
  })
})

check('observed new_task must not create a write ticket on a read-only executor', async () => {
  await withHarness(async h => {
    const cwd = '/tmp/review-observed-readonly'
    const { executorId } = fresh(h, cwd, { mode: 'observe', sandboxMode: 'read-only' })
    h.judge.observedResults.push({ kind: 'new_task', goal: 'implement feature', accessMode: 'write' })
    h.driver.enqueueHuman(executorId, 'M-observed-readonly', 'please implement this feature in the repo', h.clock.now())
    await h.runtime.drain()
    const observed = h.storage.listTickets().filter(ticket => ticket.origin === 'observed')
    const illegal = observed.filter(ticket => ticket.accessMode === 'write')
    assert.ok(
      illegal.length === 0,
      `observedSlot created write ticket(s) on a read-only executor: ${illegal.map(ticket => ticket.ticketId).join(', ')}`,
    )
  })
})

check('follow cancellation of a watched blocked ticket must notify plan degradation', async () => {
  await withHarness(async h => {
    const cwd = '/tmp/review-follow-plan'
    const { executorId } = fresh(h, cwd)
    await runningTicket(h, executorId, 'T-follow-up', cwd)
    await h.runtime.stopTickets({ mode: 'pause', scope: 'ticket', ticketIds: ['T-follow-up'], includeQueued: false, reason: 'pause' })
    await h.runtime.drain()
    h.storage.insertPlan(plan('PL-follow-review', ['T-follow-up']))
    await h.runtime.createTicket({
      ticketId: 'T-follow-child',
      goal: 'follow after blocked',
      driverId: 'dsh',
      workspaceCwd: cwd,
      preferredExecutorId: executorId,
      accessMode: 'write',
      follows: ['T-follow-up'],
    })
    await h.runtime.drain()
    assert.ok(
      h.storage.getTicket('T-follow-up').status === 'cancelled',
      'follow dispatch should cancel the blocked upstream',
    )
    assert.ok(
      h.chat.planDegraded.some(notice => notice.plan.planId === 'PL-follow-review'),
      'follow auto-cancellation must emit onTicketSettled so PlanTriggerEngine can degrade',
    )
  })
})

check('inspector cleanup must not use a stale ticket version after archive', async () => {
  await withHarness(async h => {
    const cwd = '/tmp/review-inspector-version'
    const { executorId } = fresh(h, cwd, { createdBy: 'ria' })
    await h.runtime.createTicket({
      ticketId: 'T-inspector-version',
      goal: 'inspect workspace',
      driverId: 'dsh',
      workspaceCwd: cwd,
      preferredExecutorId: executorId,
      accessMode: 'read',
      inspector: true,
    })
    await h.runtime.drain()
    h.driver.claimNext(executorId, h.clock.now())
    await h.runtime.drain()
    const barrier = h.driver.installBarrier('beforeArchive')
    let archiveEntered = false
    barrier.entered.then(() => { archiveEntered = true })
    h.judge.verdicts.push({ kind: 'done', summary: 'inspection complete' })
    h.clock.advance(10)
    h.driver.emitTurnEnd(executorId, { finalText: 'inspection complete', at: h.clock.now() })
    await waitUntil(() => archiveEntered, 'inspector cleanup never reached archive')
    const current = h.storage.getTicket('T-inspector-version')
    const markPromise = h.runtime.submitTicketBatch({
      ticketActions: [{
        type: 'mark_reviewed',
        ticketId: 'T-inspector-version',
        reviewedBy: 'user',
        expectedVersion: current.version,
      }],
    })
    await Promise.resolve()
    barrier.release()
    await markPromise
    await h.runtime.drain()
    assert.ok(
      h.storage.getExecutor(executorId).archived === true,
      'driver archive must be reflected in the executors table',
    )
    assert.ok(
      h.storage.getTicket('T-inspector-version').inspectorCleanedAt !== null,
      'inspector_cleaned must still commit after a concurrent review update',
    )
  })
})

check('idle_without_turn_end retry failure must not leave an unowned running ticket', async () => {
  await withHarness(async h => {
    const cwd = '/tmp/review-idle-retry'
    const { executorId } = fresh(h, cwd)
    await h.runtime.createTicket({ ticketId: 'T-idle-fail', goal: 'idle retry', driverId: 'dsh', workspaceCwd: cwd, preferredExecutorId: executorId, accessMode: 'write' })
    await h.runtime.drain()
    h.driver.failNextDispatch(executorId, 'transient network failure')
    h.clock.advance(10)
    h.driver.emitAnomaly(executorId, 'idle_without_turn_end', h.clock.now())
    await h.runtime.drain()
    const ticket = h.storage.getTicket('T-idle-fail')
    const session = h.driver.getSession(executorId)
    const pendingDeliverable = ticket.pendingMessageIds.every(id => session.inbox.some(message => message.messageId === id))
    assert.ok(
      ticket.status !== 'running' || pendingDeliverable,
      `idle retry failure left status=${ticket.status} with pending=[${ticket.pendingMessageIds.join(',')}] absent from inbox`,
    )
  })
})

check('aborted turn must not leave a queued steer to leak into later turns', async () => {
  await withHarness(async h => {
    const cwd = '/tmp/review-abort-steer'
    const { executorId } = fresh(h, cwd)
    await runningTicket(h, executorId, 'T-abort-steer', cwd)
    const steered = await h.runtime.steerTicket({ ticketId: 'T-abort-steer', message: 'stale steer text' })
    assert.ok(steered.ok, 'setup steer must succeed')
    h.clock.advance(10)
    h.driver.emitTurnEnd(executorId, { stopReason: 'aborted', finalText: 'aborted', at: h.clock.now() })
    await h.runtime.drain()
    const leftover = h.driver.getSession(executorId).inbox.filter(message => message.origin === 'ria_steer')
    assert.ok(
      leftover.length === 0,
      `queued steer remained after aborted settlement: ${leftover.map(message => message.text).join(', ')}`,
    )
  })
})

check('startup boot must run daily log maintenance at least once', async () => {
  await withHarness(async h => {
    const now = Date.UTC(2026, 0, 2, 10, 0, 0)
    const oldAt = now - 24 * 60 * 60 * 1000
    h.clock.set(now)
    appendDailyLog(h.root, 'audit', { event: 'old' }, oldAt, 90)
    const plain = join(h.root, 'logs', utcDate(oldAt), 'audit.jsonl')
    assert.ok(existsSync(plain), 'fixture plain log must exist')
    await h.runtime.reconcileOnBoot()
    await h.runtime.drain()
    assert.ok(
      !existsSync(plain) && existsSync(plain + '.zstd'),
      'startup reconcile did not compress historical daily logs',
    )
  })
})

check('daily log read must tolerate the rename/unlink crash window', async () => {
  await withHarness(async h => {
    const now = Date.UTC(2026, 0, 3, 10, 0, 0)
    const oldAt = now - 24 * 60 * 60 * 1000
    appendDailyLog(h.root, 'audit', { event: 'crash-window' }, oldAt, 90)
    const source = join(h.root, 'logs', utcDate(oldAt), 'audit.jsonl')
    const target = source + '.zstd'
    writeFileSync(target, zstdCompressSync(Buffer.from(readFileSync(source, 'utf8'), 'utf8')))
    const before = readDailyLogsSync(h.root, 'audit', utcDate(oldAt)).length
    await maintainDailyLogs(h.root, now, 90)
    const after = readDailyLogsSync(h.root, 'audit', utcDate(oldAt)).length
    assert.ok(
      before === 1 && after === 1,
      `crash window duplicated log entries (before=${before}, after=${after})`,
    )
  })
})

check('P6 create selection must not switch the ticket to a different driver', async () => {
  const capabilities = { rawForward: true, supportsMidTurnSteer: true, supportsImages: true, supportsReadOnlyInspector: true }
  const makeExecutor = executorId => ({
    executorId,
    driverId: 'dsh',
    title: executorId,
    cwd: '/tmp/review-p6',
    mode: 'dispatch',
    sandboxMode: 'workspace-write',
    permissionPreset: null,
    createdBy: 'user',
    posTags: [],
    negTags: [],
    tags: [],
    profiledAt: null,
    lastObservedSeq: 0,
    model: null,
    archived: false,
    createdAt: 1,
    updatedAt: 2,
  })
  const decision = await resolveExecutor(
    { driverId: 'dsh', workspaceCwd: '/tmp/review-p6', accessMode: 'read', attachments: [], dispatchSpec: null, preferredExecutorId: null, attempts: [] },
    {
      executors: [makeExecutor('E-p6-1'), makeExecutor('E-p6-2')],
      capabilitiesByDriver: { dsh: capabilities },
      mode: 'create',
      hasProjectDispatchRules: false,
      probes: { 'E-p6-1': 'idle', 'E-p6-2': 'idle' },
    },
    { selectP6: async () => ({ kind: 'create', driverId: 'acp:other' }) },
  )
  assert.ok(
    decision.kind !== 'create' || decision.driverId === 'dsh',
    `P6 create switched ticket driver to ${decision.kind === 'create' ? decision.driverId : decision.kind}`,
  )
})

check('explicit dispatch must not send a ticket to a different driver executor', async () => {
  await withHarness(async h => {
    const cwd = '/tmp/review-cross-driver'
    const dsh = fresh(h, cwd)
    const acp = new SimExecutorDriver({ driverId: 'acp:sim' })
    h.registry.registerDriver(acp)
    await h.runtime.drain()
    const acpExec = fresh(h, cwd, { driver: acp, driverId: 'acp:sim' })
    h.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-cross-driver',
        goal: 'cross driver dispatch',
        driverId: 'dsh',
        workspaceCwd: cwd,
        at: h.clock.now(),
      }],
    })
    await h.runtime.dispatchTicket('T-cross-driver', acpExec.executorId)
    await h.runtime.drain()
    const ticket = h.storage.getTicket('T-cross-driver')
    const executor = ticket.executorId === null ? null : h.storage.getExecutor(ticket.executorId)
    assert.ok(
      ticket.status !== 'running' || executor?.driverId === ticket.driverId,
      `ticket driver ${ticket.driverId} was dispatched to ${executor?.driverId}`,
    )
    void dsh
  })
})

const failures = []
for (const item of cases) {
  try {
    await item.fn()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const detail = message.split('\n').find(line => line.trim().length > 0) ?? message
    failures.push({ name: item.name, detail })
    console.error(`FAIL ${item.name}: ${detail}`)
  }
}

if (failures.length > 0) {
  throw new Error(
    `${failures.length} of ${cases.length} review regression checks failed:\n` +
    failures.map(failure => `- ${failure.name}: ${failure.detail}`).join('\n'),
  )
}
console.log(`review regression tests passed: ${cases.length} cases`)
