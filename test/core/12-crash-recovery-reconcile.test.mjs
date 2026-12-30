import assert from 'node:assert/strict'
import { CoreRuntime } from '../../dist/index.js'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'
import { FakeJudgePort, RecordingChatOutboundPort, SequentialIds } from '../support/fake-ports.ts'

const harnesses = []
const extraCleanups = []
function fresh(options = {}) {
  const h = makeHarness(options)
  harnesses.push(h)
  const seeded = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-reconcile' })
  return { h, executorId: seeded.executorId, workspaceId: seeded.workspaceId }
}
async function createTicket(h, executorId, ticketId, overrides = {}) {
  await h.runtime.createTicket({
    ticketId,
    goal: `goal ${ticketId}`,
    driverId: h.driver.driverId,
    workspaceCwd: '/tmp/ticket-reconcile',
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
function testTicket(h, executorId, ticketId, overrides = {}) {
  return {
    ticketId,
    goal: `stuck ${ticketId}`,
    driverId: h.driver.driverId,
    workspaceCwd: '/tmp/ticket-reconcile',
    preferredExecutorId: executorId,
    accessMode: 'write',
    ...overrides,
  }
}

try {
  // DSH pending dispatch crash for an initial open ticket is recovered from the inbox + WAL.
  {
    const { h, executorId } = fresh()
    h.storage.commitTicketBatch({ tickets: [testTicket(h, executorId, 'T-open-crash', { at: 1000 })] })
    await h.driver.dispatch(executorId, { messageId: 'M-open-crash', text: 'complete me' })
    h.storage.putPendingDispatch({
      ticketId: 'T-open-crash',
      executorId,
      dispatchMessageId: 'M-open-crash',
      payloadJson: JSON.stringify({ executorId, dispatchMessageId: 'M-open-crash', trigger: 'ria', pendingMessageIds: ['M-open-crash'] }),
      commitSeq: null,
      dispatchedAt: h.clock.now(),
    })
    const report = await h.runtime.reconcileDriver('dsh')
    await h.runtime.drain()
    const ticket = h.storage.getTicket('T-open-crash')
    assert.equal(ticket.status, 'running')
    assert.deepEqual(ticket.pendingMessageIds, ['M-open-crash'])
    assert.equal(h.storage.getPendingDispatch('T-open-crash'), null)
    assert.ok(report.recoveredPending.includes('T-open-crash'))
  }

  // DSH pending dispatch crash preserves auto_retry metadata and completes the previous attempt as transient_error.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-pending-retry')
    await claimNext(h, executorId)
    const before = h.storage.getTicket('T-pending-retry')
    await h.driver.dispatch(executorId, { messageId: 'M-retry-crash', text: 'continue' })
    const prevEndSeq = h.storage.getExecutor(executorId).lastObservedSeq
    h.storage.putPendingDispatch({
      ticketId: 'T-pending-retry',
      executorId,
      dispatchMessageId: 'M-retry-crash',
      payloadJson: JSON.stringify({
        executorId,
        dispatchMessageId: 'M-retry-crash',
        trigger: 'auto_retry',
        prevOutcome: 'transient_error',
        prevEndSeq,
        prevError: '429',
        pendingMessageIds: ['M-retry-crash'],
      }),
      commitSeq: prevEndSeq,
      dispatchedAt: h.clock.now(),
    })
    const report = await h.runtime.reconcileDriver('dsh')
    assert.ok(report.recoveredPending.includes('T-pending-retry'))
    const ticket = h.storage.getTicket('T-pending-retry')
    assert.equal(ticket.status, 'running')
    assert.equal(ticket.attempts.length, 2)
    assert.equal(ticket.attempts[0].attemptNo, before.attempts[0].attemptNo)
    assert.equal(ticket.attempts[0].outcome, 'transient_error')
    assert.equal(ticket.attempts[1].trigger, 'auto_retry')
    assert.deepEqual(ticket.pendingMessageIds, ['M-retry-crash'])
    assert.equal(h.storage.getPendingDispatch('T-pending-retry'), null)
  }

  // DSH pending dispatch crash preserves reference_delivery metadata.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-pending-ref')
    await claimNext(h, executorId)
    await h.driver.dispatch(executorId, { messageId: 'M-ref-crash', text: 'reference body' })
    const prevRefSeq = h.storage.getExecutor(executorId).lastObservedSeq
    h.storage.putPendingDispatch({
      ticketId: 'T-pending-ref',
      executorId,
      dispatchMessageId: 'M-ref-crash',
      payloadJson: JSON.stringify({
        executorId,
        dispatchMessageId: 'M-ref-crash',
        trigger: 'reference_delivery',
        prevOutcome: 'reference_requested',
        prevEndSeq: prevRefSeq,
        prevSummary: 'need reference',
        deliveredRefKeys: ['C-01@1'],
        pendingMessageIds: ['M-ref-crash'],
      }),
      commitSeq: prevRefSeq,
      dispatchedAt: h.clock.now(),
    })
    const report = await h.runtime.reconcileDriver('dsh')
    assert.ok(report.recoveredPending.includes('T-pending-ref'))
    const ticket = h.storage.getTicket('T-pending-ref')
    assert.equal(ticket.attempts.length, 2)
    assert.equal(ticket.attempts[0].outcome, 'reference_requested')
    assert.equal(ticket.attempts[1].trigger, 'reference_delivery')
    assert.deepEqual(ticket.attempts[1].deliveredRefKeys, ['C-01@1'])
    assert.deepEqual(ticket.pendingMessageIds, ['M-ref-crash'])
  }

  // ACP pending dispatch crash is Fail-closed even if a message is visible.
  {
    const { h, executorId } = fresh({
      driverId: 'acp:sim',
      capabilities: { supportsMidTurnSteer: false, rawForward: false, supportsImages: false, supportsReadOnlyInspector: false },
    })
    h.storage.commitTicketBatch({ tickets: [testTicket(h, executorId, 'T-acp-pending', { at: 1000 })] })
    await h.driver.dispatch(executorId, { messageId: 'M-acp-crash', text: 'hello' })
    h.storage.putPendingDispatch({
      ticketId: 'T-acp-pending',
      executorId,
      dispatchMessageId: 'M-acp-crash',
      payloadJson: JSON.stringify({ executorId, dispatchMessageId: 'M-acp-crash', trigger: 'ria', pendingMessageIds: ['M-acp-crash'] }),
      commitSeq: null,
      dispatchedAt: h.clock.now(),
    })
    const report = await h.runtime.reconcileDriver('acp:sim')
    await h.runtime.drain()
    const ticket = h.storage.getTicket('T-acp-pending')
    assert.equal(ticket.status, 'blocked')
    assert.equal(ticket.blockerCode, 'environment_lost')
    assert.equal(h.storage.getPendingDispatch('T-acp-pending'), null)
    assert.ok(report.blockedTicketIds.includes('T-acp-pending'))
  }

  // Remote DSH unreachable preserves running + pending, then recovers on reconnect.
  {
    const { h, executorId } = fresh({ driverId: 'dsh:remote' })
    await createTicket(h, executorId, 'T-remote')
    await claimNext(h, executorId)
    await h.driver.dispatch(executorId, { messageId: 'M-remote-retry', text: 'continue remotely' })
    const remotePrevSeq = h.storage.getExecutor(executorId).lastObservedSeq
    h.storage.putPendingDispatch({
      ticketId: 'T-remote',
      executorId,
      dispatchMessageId: 'M-remote-retry',
      payloadJson: JSON.stringify({
        executorId,
        dispatchMessageId: 'M-remote-retry',
        trigger: 'auto_retry',
        prevOutcome: 'transient_error',
        prevEndSeq: remotePrevSeq,
        prevError: 'network',
        pendingMessageIds: ['M-remote-retry'],
      }),
      commitSeq: remotePrevSeq,
      dispatchedAt: h.clock.now(),
    })
    h.driver.setUnreachable(executorId, true)
    const offline = await h.runtime.reconcileDriver('dsh:remote')
    assert.equal(h.storage.getTicket('T-remote').status, 'running')
    assert.notEqual(h.storage.getPendingDispatch('T-remote'), null)
    assert.equal(h.storage.getTicket('T-remote').attempts.length, 1)
    assert.equal(offline.recoveredPending.includes('T-remote'), false)

    h.driver.setUnreachable(executorId, false)
    const online = await h.runtime.reconcileDriver('dsh:remote')
    assert.ok(online.recoveredPending.includes('T-remote'))
    const recovered = h.storage.getTicket('T-remote')
    assert.equal(recovered.attempts.length, 2)
    assert.equal(recovered.attempts[1].trigger, 'auto_retry')
    assert.equal(h.storage.getPendingDispatch('T-remote'), null)
  }

  // An unregistered ACP driver fails closed on boot for its running ticket.
  {
    const h = makeHarness({ withDriver: false })
    harnesses.push(h)
    const seeded = seedWorkspaceAndExecutor(h, { driverId: 'acp:ghost', cwd: '/tmp/ticket-reconcile', executorId: 'ghost-exec' })
    h.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-ghost',
        goal: 'unregistered acp session',
        driverId: 'acp:ghost',
        workspaceCwd: '/tmp/ticket-reconcile',
        accessMode: 'write',
        status: 'running',
        executorId: seeded.executorId,
        attempts: [{
          attemptNo: 1,
          executorId: seeded.executorId,
          dispatchMessageId: 'M-ghost',
          trigger: 'ria',
          startedAt: 1000,
          claimedAt: 1000,
          claimedSeq: 1,
          endSeq: null,
          finishedAt: null,
          outcome: 'running',
          error: null,
          summary: null,
        }],
        pendingMessageIds: [],
        at: 1000,
      }],
    })
    await h.runtime.reconcileOnBoot()
    await h.runtime.drain()
    const ghost = h.storage.getTicket('T-ghost')
    assert.equal(ghost.status, 'blocked')
    assert.equal(ghost.blockerCode, 'environment_lost')
  }

  // Crash inside activeVerdicts replays the uncommitted turn_end after restart and settles via TurnVerdict.
  {
    const h1 = makeHarness()
    const seeded = seedWorkspaceAndExecutor(h1, { cwd: '/tmp/ticket-reconcile' })
    const { executorId } = seeded
    await createTicket(h1, executorId, 'T-crash-verdict')
    await claimNext(h1, executorId)
    let release
    const gate = new Promise(resolve => { release = resolve })
    let startedResolve
    const started = new Promise(resolve => { startedResolve = resolve })
    h1.judge.verdictHandler = async () => {
      startedResolve()
      await gate
      return { kind: 'done' }
    }
    h1.clock.advance(100)
    const turnEnd = h1.driver.emitTurnEnd(executorId, { finalText: 'answer before crash', at: h1.clock.now() })
    await started
    const beforeCrash = h1.storage.getTicket('T-crash-verdict')
    assert.equal(beforeCrash.status, 'running')
    assert.equal(h1.runtime.engine.activeVerdictViews().length, 1)
    assert.ok(h1.storage.getExecutor(executorId).lastObservedSeq < turnEnd.seq)
    h1.runtime.dispose()

    const judge2 = new FakeJudgePort()
    const chat2 = new RecordingChatOutboundPort()
    const runtime2 = new CoreRuntime({
      riaRoot: h1.root,
      registry: h1.registry,
      judge: judge2,
      chat: chat2,
      clock: h1.clock,
      ids: new SequentialIds(),
      bootId: 'boot-after-crash',
    })
    extraCleanups.push(() => { try { runtime2.dispose() } catch { /* ignore */ } })
    await runtime2.reconcileDriver('dsh')
    await runtime2.drain()
    const recovered = runtime2.storage.getTicket('T-crash-verdict')
    assert.equal(recovered.status, 'done')
    assert.equal(recovered.latestReply, 'answer before crash')
    assert.equal(judge2.verdictInputs.length, 1)
    assert.equal(judge2.verdictInputs[0].snapshot.finalText, 'answer before crash')
    extraCleanups.push(() => h1.cleanup())
  }

  // turn_end(interrupted) directly blocks with environment_lost.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-interrupted')
    await claimNext(h, executorId)
    h.clock.advance(100)
    h.driver.emitTurnEnd(executorId, { stopReason: 'interrupted', finalText: 'cut off', at: h.clock.now() })
    await h.runtime.drain()
    const ticket = h.storage.getTicket('T-interrupted')
    assert.equal(ticket.status, 'blocked')
    assert.equal(ticket.blockerCode, 'environment_lost')
    assert.equal(ticket.latestReply, 'cut off')
    assert.equal(ticket.attempts.at(-1).outcome, 'blocked')
    assert.equal(h.judge.verdictInputs.length, 0)
  }

  // Continued questions are reconciled bidirectionally with the driver projection.
  {
    const { h, executorId } = fresh()
    h.driver.addContinuedQuestion(executorId, 'remote-q', [{ question: 'pending remotely?' }])
    h.storage.putContinuedQuestion({
      callId: 'local-only-q',
      ticketId: null,
      executorId,
      questionsJson: '[]',
      createdAt: 1,
    })
    const report = await h.runtime.reconcileDriver('dsh')
    assert.ok(report.continuedAdded.includes('remote-q'))
    assert.ok(report.continuedRemoved.includes('local-only-q'))
    const remote = h.storage.getContinuedQuestion('remote-q')
    assert.ok(remote)
    assert.equal(remote.ticketId, null)
    assert.equal(JSON.parse(remote.questionsJson)[0].question, 'pending remotely?')
    assert.equal(h.storage.getContinuedQuestion('local-only-q'), null)
  }

  // Startup reconciliation cleans up terminal inspector tickets left uncleaned.
  {
    const { h } = fresh()
    const insp = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-reconcile', executorId: 'insp-reconcile', createdBy: 'ria', title: 'Inspector' })
    const executorId = insp.executorId
    h.storage.commitTicketBatch({
      tickets: [testTicket(h, executorId, 'T-inspector-reconcile', { inspector: true, at: 1000 })],
    })
    let ticket = h.storage.getTicket('T-inspector-reconcile')
    ticket = h.storage.appendTicketEvent({
      ticketId: ticket.ticketId,
      type: 'ticket.dispatched',
      payload: { executorId, dispatchMessageId: 'M-insp', trigger: 'ria', claimedAt: 1000, claimedSeq: 1, pendingMessageIds: [] },
      actor: 'test',
      at: 1000,
    }, ticket.version)
    ticket = h.storage.appendTicketEvent({
      ticketId: ticket.ticketId,
      type: 'ticket.settled',
      payload: {
        status: 'done',
        attemptMode: 'finalize_current',
        attemptOutcome: 'done',
        resolution: { outcome: 'done' },
        latestReply: 'inspector result',
        endSeq: 2,
      },
      actor: 'test',
      at: 1001,
    }, ticket.version)
    assert.equal(ticket.inspectorCleanedAt, null)
    const report = await h.runtime.reconcileDriver('dsh')
    assert.ok(report.inspectorCleaned.includes('T-inspector-reconcile'))
    const cleaned = h.storage.getTicket('T-inspector-reconcile')
    assert.ok(cleaned.inspectorCleanedAt !== null)
    assert.ok(h.driver.archivedCalls.includes(executorId))
    assert.equal(h.storage.getExecutor(executorId).archived, true)
  }

  // Idle enrolled sessions align lastObservedSeq to probe.lastSeq.
  {
    const { h, executorId } = fresh()
    h.driver.getSession(executorId).seq = 7
    assert.equal(h.storage.getExecutor(executorId).lastObservedSeq, 0)
    const probes = []
    const originalProbe = h.driver.probe.bind(h.driver)
    h.driver.probe = async (id, opts) => {
      probes.push({ id, mode: opts?.mode ?? 'full' })
      return originalProbe(id, opts)
    }
    await h.runtime.reconcileDriver('dsh')
    assert.equal(h.storage.getExecutor(executorId).lastObservedSeq, 7)
    assert.ok(probes.length > 0, 'idle executor should still be probed')
    assert.ok(probes.every(call => call.id === executorId && call.mode === 'fast'), 'idle boot reconciliation must use fast probes')
  }

  // Executors with in-flight work still get full probes at boot so inbox and
  // continued-question state are exact; they are the only ones allowed to read logs.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-reconcile-running-full')
    await claimNext(h, executorId)
    const probes = []
    const originalProbe = h.driver.probe.bind(h.driver)
    h.driver.probe = async (id, opts) => {
      probes.push({ id, mode: opts?.mode ?? 'full' })
      return originalProbe(id, opts)
    }
    await h.runtime.reconcileDriver('dsh')
    assert.ok(probes.some(call => call.id === executorId && call.mode === 'full'), 'executor with running work must use a full probe')
  }

  // An oversized cold log is deferred instead of being read at boot (no replay,
  // no pending confirmation, no queue wake), but its running ticket must not be
  // left silently running: fail closed to blocked and mark it deferred for the
  // restart notice's "needs confirmation" section.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-reconcile-cold-deferred')
    await claimNext(h, executorId)
    let replayCalls = 0
    h.driver.replaySince = async () => {
      replayCalls += 1
      return []
    }
    h.driver.probe = async () => ({
      status: 'idle',
      lastSeq: 7,
      pendingInputIds: [],
      activeBackground: [],
      continuedQuestions: [],
      cold: true,
      projectionFresh: false,
      coldReadDeferred: true,
    })
    const report = await h.runtime.reconcileDriver('dsh')
    await h.runtime.drain()
    const ticket = h.storage.getTicket('T-reconcile-cold-deferred')
    assert.equal(replayCalls, 0, 'deferred cold log must not be replayed')
    assert.equal(ticket.status, 'blocked', 'a cold-deferred running ticket must fail closed to blocked')
    assert.equal(ticket.blockerCode, 'environment_lost')
    assert.match(ticket.blockerMessage, /冷日志/)
    assert.ok(report.blockedTicketIds.includes('T-reconcile-cold-deferred'))
    assert.ok(report.deferredTicketIds.includes('T-reconcile-cold-deferred'))
  }

  // A pending dispatch on a deferred cold log is resolved by fail-closed
  // settlement (the running ticket is blocked and its stale WAL intent is
  // cleared), without guessing a completion from stale cache.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-cold-pending')
    await claimNext(h, executorId)
    h.storage.putPendingDispatch({
      ticketId: 'T-cold-pending',
      executorId,
      dispatchMessageId: 'M-cold-pending',
      payloadJson: JSON.stringify({
        executorId,
        dispatchMessageId: 'M-cold-pending',
        trigger: 'ria',
        pendingMessageIds: ['M-cold-pending'],
      }),
      commitSeq: null,
      dispatchedAt: h.clock.now(),
    })
    h.driver.probe = async () => ({
      status: 'idle',
      lastSeq: 9,
      pendingInputIds: [],
      activeBackground: [],
      continuedQuestions: [],
      cold: true,
      projectionFresh: false,
      coldReadDeferred: true,
    })
    const report = await h.runtime.reconcileDriver('dsh')
    assert.equal(h.storage.getPendingDispatch('T-cold-pending'), null, 'fail-closed settlement clears the stale pending WAL')
    const pendingTicket = h.storage.getTicket('T-cold-pending')
    assert.equal(pendingTicket.status, 'blocked')
    assert.equal(pendingTicket.blockerCode, 'environment_lost')
    assert.ok(report.deferredTicketIds.includes('T-cold-pending'))
  }

  // An open ticket with executorId=null is rescued by reconcileOnBoot through the normal dispatch funnel.
  {
    const { h, executorId } = fresh()
    h.storage.commitTicketBatch({
      tickets: [testTicket(h, executorId, 'T-stuck-open', { at: 1000 })],
    })
    assert.equal(h.storage.getTicket('T-stuck-open').status, 'open')
    assert.equal(h.storage.getTicket('T-stuck-open').executorId, null)
    await h.runtime.reconcileOnBoot()
    await h.runtime.drain()
    const rescued = h.storage.getTicket('T-stuck-open')
    assert.equal(rescued.status, 'running')
    assert.equal(rescued.executorId, executorId)
  }

  // DSH crash AFTER executor already claimed M_d (input_committed in log, inbox empty) BEFORE completeDispatch
  // must recover without double-dispatching!
  {
    const { h, executorId } = fresh()
    h.storage.commitTicketBatch({ tickets: [testTicket(h, executorId, 'T-claimed-before-commit', { at: 1000 })] })
    await h.driver.dispatch(executorId, { messageId: 'M-already-claimed', text: 'do work once' })
    h.storage.putPendingDispatch({
      ticketId: 'T-claimed-before-commit',
      executorId,
      dispatchMessageId: 'M-already-claimed',
      payloadJson: JSON.stringify({ executorId, dispatchMessageId: 'M-already-claimed', trigger: 'ria', pendingMessageIds: ['M-already-claimed'] }),
      commitSeq: null,
      dispatchedAt: h.clock.now(),
    })
    // Simulate executor claiming the message while Ria was down (remove listener / simulate pre-boot log)
    const session = h.driver.getSession(executorId)
    session.inbox.shift()
    session.openTurn = true
    session.seq += 1
    session.events.push({
      seq: session.seq,
      type: 'input_committed',
      executorId,
      origin: 'ria_dispatch',
      messageId: 'M-already-claimed',
      text: 'do work once',
      at: 1050,
    })
    const report = await h.runtime.reconcileDriver('dsh')
    await h.runtime.drain()
    assert.ok(report.recoveredPending.includes('T-claimed-before-commit'))
    const ticket = h.storage.getTicket('T-claimed-before-commit')
    assert.equal(ticket.status, 'running')
    assert.equal(ticket.attempts.length, 1, 'must NOT double-dispatch an already-claimed WAL message')
    assert.equal(ticket.attempts[0].claimedSeq, session.seq)
    assert.deepEqual(ticket.pendingMessageIds, [])
    assert.equal(session.inbox.length, 0)
  }

  // Reconcile fails closed a running ticket in 'steering' phase whose steer vanished and session is idle.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-lost-steer')
    await claimNext(h, executorId)
    const steered = await h.runtime.steerTicket({ ticketId: 'T-lost-steer', message: 'extra instruction' })
    assert.equal(steered.ok, true)
    const session = h.driver.getSession(executorId)
    session.inbox = []
    session.openTurn = false
    const report = await h.runtime.reconcileDriver('dsh')
    await h.runtime.drain()
    assert.ok(report.blockedTicketIds.includes('T-lost-steer'))
    const blocked = h.storage.getTicket('T-lost-steer')
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.blockerCode, 'environment_lost')
  }

  // reconcilePlansOnBoot ensures paused plans with active host scheduleId are disabled on startup.
  {
    const { h } = fresh()
    h.schedule.setView({ id: 'sched-paused-boot', status: 'active', title: 'Paused plan' })
    h.storage.insertPlan({
      planId: 'plan-paused-boot',
      status: 'paused',
      notes: 'paused before crash',
      statusReason: 'user_paused',
      trigger: { kind: 'schedule', timing: { kind: 'at', at: 9_999_999 }, scheduleId: 'sched-paused-boot', triggerVersion: 1, firedAt: null, deliveryMessageId: null },
      createdAt: 1000,
      updatedAt: 1000,
    })
    await h.runtime.reconcileOnBoot()
    assert.equal((await h.schedule.view({ id: 'sched-paused-boot' })).status, 'paused')
  }

  // reconcileContinued associates a newly discovered continued question with the executor's claimed running ticket.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-cont-reconcile')
    await claimNext(h, executorId)
    h.driver.addContinuedQuestion(executorId, 'remote-running-q', [{ question: 'still running?' }])
    const report = await h.runtime.reconcileDriver('dsh')
    assert.ok(report.continuedAdded.includes('remote-running-q'))
    assert.equal(h.storage.getContinuedQuestion('remote-running-q').ticketId, 'T-cont-reconcile')
  }

  // Reconcile checks background work even while mid-turn steers keep the probe busy.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-bg-masked')
    await claimNext(h, executorId)
    const steered = await h.runtime.steerTicket({ ticketId: 'T-bg-masked', message: 'extra instruction' })
    assert.equal(steered.ok, true)
    const current = h.storage.getTicket('T-bg-masked')
    h.storage.appendTicketEvent({
      ticketId: 'T-bg-masked',
      type: 'ticket.background_updated',
      payload: { backgroundWorkIds: ['bg-lost'] },
      actor: 'system:executor',
      at: h.clock.now(),
    }, current.version)
    const session = h.driver.getSession(executorId)
    session.activeBackground = []
    assert.ok(session.inbox.length > 0, 'the pending steer keeps probe.status busy')
    const report = await h.runtime.reconcileDriver('dsh')
    await h.runtime.drain()
    assert.ok(report.blockedTicketIds.includes('T-bg-masked'))
    const blocked = h.storage.getTicket('T-bg-masked')
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.blockerCode, 'environment_lost')
    assert.match(blocked.blockerMessage, /后台工作已丢失/)
  }

  console.log('crash recovery and reconcile tests passed')
} finally {
  for (const cleanup of extraCleanups) cleanup()
  for (const h of harnesses) h.cleanup()
}
