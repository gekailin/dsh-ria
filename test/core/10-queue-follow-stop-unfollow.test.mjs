import assert from 'node:assert/strict'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'
import { SimExecutorDriver } from '../support/sim-driver.ts'

const harnesses = []
function fresh(options = {}) {
  const h = makeHarness(options)
  harnesses.push(h)
  const seeded = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-queue' })
  return { h, executorId: seeded.executorId, workspaceId: seeded.workspaceId }
}
function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}
async function waitUntil(check, message = 'condition not reached') {
  for (let index = 0; index < 400; index += 1) {
    if (check()) return
    await Promise.resolve()
  }
  assert.fail(message)
}
async function createTicket(h, executorId, ticketId, overrides = {}) {
  await h.runtime.createTicket({
    ticketId,
    goal: `goal ${ticketId}`,
    driverId: h.driver.driverId,
    workspaceCwd: '/tmp/ticket-queue',
    preferredExecutorId: executorId,
    accessMode: 'write',
    ...overrides,
  })
  await h.runtime.drain()
  return h.storage.getTicket(ticketId)
}
async function claimAndTurnEnd(h, executorId, finalText = 'done') {
  h.driver.claimNext(executorId, h.clock.now())
  await h.runtime.drain()
  h.clock.advance(50)
  h.driver.emitTurnEnd(executorId, { finalText, at: h.clock.now() })
  await h.runtime.drain()
}
async function makeBlocked(h, executorId, ticketId) {
  await createTicket(h, executorId, ticketId)
  h.driver.claimNext(executorId, h.clock.now())
  await h.runtime.drain()
  h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'need details' })
  h.clock.advance(50)
  h.driver.emitTurnEnd(executorId, { finalText: 'blocked reply', at: h.clock.now() })
  await h.runtime.drain()
  return h.storage.getTicket(ticketId)
}
function settleBlockedWithoutEffects(h, ticketId) {
  const ticket = h.storage.getTicket(ticketId)
  return h.storage.settleTicket(
    ticketId,
    'blocked',
    {
      blockerCode: 'environment_lost',
      blockerMessage: 'simulated reconcile race',
      attemptMode: 'finalize_current',
      attemptOutcome: 'blocked',
      summary: 'simulated reconcile race',
    },
    'test:race',
    h.clock.now(),
    ticket.version,
  )
}

try {
  // FIFO queue and a goal-only update preserve queue position.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-q1')
    await createTicket(h, executorId, 'T-q2')
    await createTicket(h, executorId, 'T-q3')
    assert.equal(h.storage.getTicket('T-q1').status, 'running')
    assert.equal(h.storage.getTicket('T-q2').status, 'open')
    assert.equal(h.storage.getTicket('T-q2').executorId, executorId)
    assert.equal(h.storage.getTicket('T-q3').status, 'open')
    await h.runtime.submitTicketBatch({
      ticketActions: [{ type: 'update', ticketId: 'T-q2', patch: { goal: 'changed queued goal' } }],
    })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-q2').goal, 'changed queued goal')
    assert.equal(h.storage.getTicket('T-q2').executorId, executorId)
    assert.equal(h.storage.getTicket('T-q2').status, 'open')
    await assert.rejects(h.runtime.submitTicketBatch({
      ticketActions: [{ type: 'update', ticketId: 'T-q2', patch: { goal: 'must rollback' } }],
      expectedVersions: { 'T-q2': 0 },
    }), /optimistic version conflict/)
    assert.equal(h.storage.getTicket('T-q2').goal, 'changed queued goal')
    await claimAndTurnEnd(h, executorId, 'q1 done')
    assert.equal(h.storage.getTicket('T-q1').status, 'done')
    assert.equal(h.storage.getTicket('T-q2').status, 'running')
    assert.equal(h.storage.getTicket('T-q3').status, 'open')
  }

  // Changing preferredExecutorId detaches an open ticket from E1 and redispatches it to E2.
  {
    const { h, executorId } = fresh()
    const second = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-queue', executorId: 'exec-two' })
    await createTicket(h, executorId, 'T-redirect-1')
    await createTicket(h, executorId, 'T-redirect-2')
    assert.equal(h.storage.getTicket('T-redirect-2').executorId, executorId)
    await h.runtime.submitTicketBatch({
      ticketActions: [{ type: 'update', ticketId: 'T-redirect-2', patch: { preferredExecutorId: second.executorId } }],
    })
    await h.runtime.drain()
    const redirected = h.storage.getTicket('T-redirect-2')
    assert.equal(redirected.status, 'running')
    assert.equal(redirected.executorId, second.executorId)
    assert.equal(redirected.preferredExecutorId, second.executorId)
  }

  // meta_changed(cwd) unbinds queued tickets, clears automatic tags and downgrades unmanaged sessions.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-meta-1')
    await createTicket(h, executorId, 'T-meta-2')
    h.clock.advance(100)
    h.driver.emitMetaChanged(executorId, { cwd: '/tmp/other-directory' }, { at: h.clock.now() })
    await h.runtime.drain()
    const unbind = h.storage.getTicket('T-meta-2')
    assert.equal(unbind.status, 'blocked')
    assert.equal(unbind.blockerCode, 'environment_lost')
    assert.equal(unbind.executorId, null)
    assert.equal(h.storage.getTicket('T-meta-1').status, 'running')
    const executor = h.storage.getExecutor(executorId)
    assert.equal(executor.cwd, '/tmp/other-directory')
    assert.equal(executor.mode, 'observe')
  }

  // A read-only drift is caught by the wake/pre-dispatch guard.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-sandbox-1')
    await createTicket(h, executorId, 'T-sandbox-2')
    h.clock.advance(100)
    h.driver.emitMetaChanged(executorId, { sandboxMode: 'read-only' }, { at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-sandbox-2').status, 'open')
    await claimAndTurnEnd(h, executorId, 'first finished')
    const second = h.storage.getTicket('T-sandbox-2')
    assert.equal(second.status, 'blocked')
    assert.equal(second.blockerCode, 'choose_executor')
  }

  // Follow is applied atomically only after a successful dispatch.
  {
    const { h, executorId } = fresh()
    const blocked = await makeBlocked(h, executorId, 'T-follow-upstream')
    h.storage.putContinuedQuestion({
      callId: 'follow-cq',
      ticketId: blocked.ticketId,
      executorId,
      questionsJson: '[]',
      createdAt: h.clock.now(),
    })
    await createTicket(h, executorId, 'T-follow-child', { follows: [blocked.ticketId] })
    const upstream = h.storage.getTicket(blocked.ticketId)
    assert.equal(upstream.status, 'cancelled')
    assert.equal(upstream.resolution.reason, 'superseded_by_follow')
    assert.equal(upstream.reviewedBy, 'auto_thread')
    assert.equal(upstream.latestReply, 'blocked reply')
    assert.equal(h.storage.getContinuedQuestion('follow-cq'), null)
    const child = h.storage.getTicket('T-follow-child')
    assert.equal(child.status, 'running')
    assert.notEqual(child.followAppliedAt, null)
    await claimAndTurnEnd(h, executorId, 'child done')
    await createTicket(h, executorId, 'T-follow-grandchild', { follows: ['T-follow-child'] })
    assert.equal(h.storage.getTicket('T-follow-child').reviewedBy, 'auto_thread')
  }

  // A follow queued behind a busy executor does not touch its upstream until dispatch succeeds.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-follow-busy-base')
    await claimAndTurnEnd(h, executorId, 'base done')
    assert.equal(h.storage.getTicket('T-follow-busy-base').status, 'done')
    await createTicket(h, executorId, 'T-follow-busy-runner')
    assert.equal(h.storage.getTicket('T-follow-busy-runner').status, 'running')
    await createTicket(h, executorId, 'T-follow-busy-child', { follows: ['T-follow-busy-base'] })
    const queuedChild = h.storage.getTicket('T-follow-busy-child')
    assert.equal(queuedChild.status, 'open')
    assert.equal(queuedChild.followAppliedAt, null)
    assert.equal(h.storage.getTicket('T-follow-busy-base').reviewedBy, null)
    await claimAndTurnEnd(h, executorId, 'runner done')
    const dispatchedChild = h.storage.getTicket('T-follow-busy-child')
    assert.equal(dispatchedChild.status, 'running')
    assert.notEqual(dispatchedChild.followAppliedAt, null)
    assert.equal(h.storage.getTicket('T-follow-busy-base').reviewedBy, 'auto_thread')
  }

  // A cross-executor follow with a still-running upstream waits open (not blocked)
  // and advances automatically once the upstream settles.
  {
    const { h, executorId: upstreamExecutor, workspaceId } = fresh()
    const second = seedWorkspaceAndExecutor(h, {
      cwd: '/tmp/ticket-queue',
      executorId: 'exec-follow-cross',
      title: 'Follow Cross',
      workspaceId,
    })
    await createTicket(h, upstreamExecutor, 'T-follow-upstream-running')
    h.driver.claimNext(upstreamExecutor, h.clock.now())
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-follow-upstream-running').status, 'running')
    await createTicket(h, second.executorId, 'T-follow-cross-child', {
      follows: ['T-follow-upstream-running'],
    })
    const waiting = h.storage.getTicket('T-follow-cross-child')
    assert.equal(waiting.status, 'open', 'follow ticket must wait, not block, while upstream runs')
    assert.equal(waiting.blockerCode, null)
    assert.equal(waiting.followAppliedAt, null)
    h.clock.advance(50)
    h.driver.emitTurnEnd(upstreamExecutor, { finalText: 'upstream done', at: h.clock.now() })
    await h.runtime.drain()
    const child = h.storage.getTicket('T-follow-cross-child')
    assert.equal(child.status, 'running', 'upstream settlement must wake the waiting follow ticket')
    assert.equal(child.executorId, second.executorId)
    assert.notEqual(child.followAppliedAt, null)
    await claimAndTurnEnd(h, second.executorId, 'child done')
    assert.equal(h.storage.getTicket('T-follow-cross-child').status, 'done')
  }

  // Upstream running -> blocked / failed must not wake the waiting Follow or supersede upstream.
  for (const outcome of ['blocked', 'failed']) {
    const { h, executorId: upstreamExecutor, workspaceId } = fresh()
    const follower = seedWorkspaceAndExecutor(h, {
      cwd: '/tmp/ticket-queue',
      executorId: `exec-follow-${outcome}`,
      title: `Follow ${outcome}`,
      workspaceId,
    })
    await createTicket(h, upstreamExecutor, `T-follow-upstream-${outcome}`)
    h.driver.claimNext(upstreamExecutor, h.clock.now())
    await h.runtime.drain()
    await createTicket(h, follower.executorId, `T-follow-child-${outcome}`, {
      follows: [`T-follow-upstream-${outcome}`],
    })
    if (outcome === 'blocked') {
      h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'need input' })
    } else {
      h.judge.verdicts.push({ kind: 'failed', error: 'upstream failed' })
    }
    h.clock.advance(50)
    h.driver.emitTurnEnd(upstreamExecutor, { finalText: `upstream ${outcome}`, at: h.clock.now() })
    await h.runtime.drain()
    const upstream = h.storage.getTicket(`T-follow-upstream-${outcome}`)
    assert.equal(upstream.status, outcome)
    assert.notEqual(upstream.resolution?.reason, 'superseded_by_follow', `${outcome} upstream must not be silently superseded`)
    const child = h.storage.getTicket(`T-follow-child-${outcome}`)
    assert.equal(child.status, 'blocked', `follow child must park on a human decision while upstream is ${outcome}`)
    assert.equal(child.blockerCode, 'need_clarification')
    assert.equal(child.followAppliedAt, null)
  }

  // A parked Follow explicitly restored by a human must dispatch and finish;
  // it must not be re-parked by stale createdAt/updatedAt comparisons.
  {
    const { h, executorId: upstreamExecutor, workspaceId } = fresh()
    const followerExecutor = seedWorkspaceAndExecutor(h, {
      cwd: '/tmp/ticket-queue',
      executorId: 'exec-follow-restore',
      title: 'Follow Restore',
      workspaceId,
    }).executorId
    await createTicket(h, upstreamExecutor, 'T-follow-restore-upstream')
    h.driver.claimNext(upstreamExecutor, h.clock.now())
    await h.runtime.drain()
    await createTicket(h, followerExecutor, 'T-follow-restore-child', {
      follows: ['T-follow-restore-upstream'],
    })
    h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'upstream blocked' })
    h.clock.advance(50)
    h.driver.emitTurnEnd(upstreamExecutor, { finalText: 'upstream blocked', at: h.clock.now() })
    await h.runtime.drain()
    const parked = h.storage.getTicket('T-follow-restore-child')
    assert.equal(parked.status, 'blocked')
    assert.equal(parked.blockerCode, 'need_clarification')
    assert.equal(parked.followAppliedAt, null)
    assert.equal(h.storage.getTicket('T-follow-restore-upstream').status, 'blocked')
    await h.runtime.submitTicketBatch({
      ticketActions: [{ type: 'update', ticketId: 'T-follow-restore-child', patch: {}, restore: true }],
    })
    await h.runtime.drain()
    const restored = h.storage.getTicket('T-follow-restore-child')
    assert.equal(restored.status, 'running', 'human-restored Follow must dispatch, not re-park')
    assert.equal(restored.blockerCode, null)
    assert.notEqual(restored.followAppliedAt, null)
    const superseded = h.storage.getTicket('T-follow-restore-upstream')
    assert.equal(superseded.status, 'cancelled')
    assert.equal(superseded.resolution?.reason, 'superseded_by_follow')
    await claimAndTurnEnd(h, followerExecutor, 'restored child done')
    assert.equal(h.storage.getTicket('T-follow-restore-child').status, 'done')
  }

  // A same-millisecond upstream -> blocked settlement must still park the
  // waiting Follow, never misclassify it as Case 04 or supersede the upstream.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-follow-samems-upstream')
    h.driver.claimNext(executorId, h.clock.now())
    await h.runtime.drain()
    await createTicket(h, executorId, 'T-follow-samems-child', {
      follows: ['T-follow-samems-upstream'],
    })
    const upstreamBefore = h.storage.getTicket('T-follow-samems-upstream')
    const childBefore = h.storage.getTicket('T-follow-samems-child')
    assert.equal(childBefore.createdAt, upstreamBefore.updatedAt, 'test must align Follow creation and upstream mtime')
    h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'same-ms blocked' })
    h.driver.emitTurnEnd(executorId, { finalText: 'upstream same-ms blocked', at: h.clock.now() })
    await h.runtime.drain()
    const upstream = h.storage.getTicket('T-follow-samems-upstream')
    assert.equal(upstream.status, 'blocked')
    assert.equal(upstream.updatedAt, childBefore.createdAt)
    assert.notEqual(upstream.resolution?.reason, 'superseded_by_follow')
    const child = h.storage.getTicket('T-follow-samems-child')
    assert.equal(child.status, 'blocked')
    assert.equal(child.blockerCode, 'need_clarification')
    assert.equal(child.followAppliedAt, null)
  }

  // Case 04: a Follow created against an already-blocked upstream stays queued
  // behind a busy executor and must still dispatch after that upstream is marked reviewed.
  {
    const { h, executorId: upstreamExecutor, workspaceId } = fresh()
    const followerExecutor = seedWorkspaceAndExecutor(h, {
      cwd: '/tmp/ticket-queue',
      executorId: 'exec-case04-review',
      title: 'Case04 Review',
      workspaceId,
    }).executorId
    await makeBlocked(h, upstreamExecutor, 'T-case04-review-upstream')
    await createTicket(h, followerExecutor, 'T-case04-review-runner')
    assert.equal(h.storage.getTicket('T-case04-review-runner').status, 'running')
    await createTicket(h, followerExecutor, 'T-case04-review-child', {
      follows: ['T-case04-review-upstream'],
    })
    const queued = h.storage.getTicket('T-case04-review-child')
    assert.equal(queued.status, 'open')
    assert.equal(queued.followAppliedAt, null)
    h.clock.advance(100)
    await h.runtime.submitTicketBatch({
      ticketActions: [{ type: 'mark_reviewed', ticketId: 'T-case04-review-upstream', reviewedBy: 'user' }],
    })
    await h.runtime.drain()
    const reviewed = h.storage.getTicket('T-case04-review-upstream')
    assert.equal(reviewed.reviewedBy, 'user')
    assert.ok(reviewed.updatedAt > queued.createdAt, 'mark_reviewed moves upstream mtime beyond Follow creation')
    await claimAndTurnEnd(h, followerExecutor, 'runner done')
    const child = h.storage.getTicket('T-case04-review-child')
    assert.equal(child.status, 'running', 'Case 04 replacement must dispatch after human review')
    assert.notEqual(child.followAppliedAt, null)
    const superseded = h.storage.getTicket('T-case04-review-upstream')
    assert.equal(superseded.status, 'cancelled')
    assert.equal(superseded.resolution?.reason, 'superseded_by_follow')
    await claimAndTurnEnd(h, followerExecutor, 'case04 child done')
    assert.equal(h.storage.getTicket('T-case04-review-child').status, 'done')
  }

  // Startup reconciliation / crash race: T1 is already blocked while T2 still has
  // a persisted waiting marker and blockWaitingFollowersOf has not run. A direct
  // queue wake must park T2 in the lock instead of dispatching and cancelling T1.
  {
    const { h, executorId: upstreamExecutor, workspaceId } = fresh()
    const followerExecutor = seedWorkspaceAndExecutor(h, {
      cwd: '/tmp/ticket-queue',
      executorId: 'exec-follow-race',
      title: 'Follow Race',
      workspaceId,
    }).executorId
    await createTicket(h, upstreamExecutor, 'T-follow-race-upstream')
    h.driver.claimNext(upstreamExecutor, h.clock.now())
    await h.runtime.drain()
    await createTicket(h, followerExecutor, 'T-follow-race-child', {
      follows: ['T-follow-race-upstream'],
    })
    const waiting = h.storage.getTicket('T-follow-race-child')
    assert.equal(waiting.status, 'open')
    assert.equal(h.storage.listTicketEvents('T-follow-race-child').some(event =>
      event.type === 'ticket.queued' && event.payload.waitingUpstream === true), true)
    settleBlockedWithoutEffects(h, 'T-follow-race-upstream')
    assert.equal(h.storage.getTicket('T-follow-race-upstream').status, 'blocked')
    await h.runtime.engine.wakeExecutorQueue(followerExecutor)
    await h.runtime.drain()
    const upstream = h.storage.getTicket('T-follow-race-upstream')
    assert.equal(upstream.status, 'blocked')
    assert.notEqual(upstream.resolution?.reason, 'superseded_by_follow')
    const child = h.storage.getTicket('T-follow-race-child')
    assert.equal(child.status, 'blocked')
    assert.equal(child.blockerCode, 'need_clarification')
    assert.equal(child.followAppliedAt, null)
  }

  // Background-creation window: ticket.created already carries the waiting
  // marker, so even before any ticket.queued event T2 parks if T1 settles first.
  {
    const { h, executorId: upstreamExecutor, workspaceId } = fresh()
    const followerExecutor = seedWorkspaceAndExecutor(h, {
      cwd: '/tmp/ticket-queue',
      executorId: 'exec-follow-created-window',
      title: 'Follow Created Window',
      workspaceId,
    }).executorId
    await createTicket(h, upstreamExecutor, 'T-follow-created-window-upstream')
    h.driver.claimNext(upstreamExecutor, h.clock.now())
    await h.runtime.drain()
    h.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-follow-created-window-child',
        goal: 'goal created window',
        driverId: h.driver.driverId,
        workspaceCwd: '/tmp/ticket-queue',
        preferredExecutorId: followerExecutor,
        accessMode: 'write',
        follows: ['T-follow-created-window-upstream'],
      }],
    })
    const events = h.storage.listTicketEvents('T-follow-created-window-child')
    assert.equal(events.length, 1)
    assert.equal(events[0].type, 'ticket.created')
    assert.equal(events[0].payload.waitingUpstream, true)
    settleBlockedWithoutEffects(h, 'T-follow-created-window-upstream')
    await h.runtime.engine.tryAutoDispatch('T-follow-created-window-child')
    await h.runtime.drain()
    const upstream = h.storage.getTicket('T-follow-created-window-upstream')
    assert.equal(upstream.status, 'blocked')
    assert.notEqual(upstream.resolution?.reason, 'superseded_by_follow')
    const child = h.storage.getTicket('T-follow-created-window-child')
    assert.equal(child.status, 'blocked')
    assert.equal(child.blockerCode, 'need_clarification')
    assert.equal(child.followAppliedAt, null)
  }

  // Queue head waiting upstream must not starve independent or ready-follow tickets behind it.
  {
    const { h, executorId: slowExecutor, workspaceId } = fresh()
    const queueExecutor = seedWorkspaceAndExecutor(h, {
      cwd: '/tmp/ticket-queue',
      executorId: 'exec-queue-head',
      title: 'Queue Head',
      workspaceId,
    }).executorId
    await createTicket(h, slowExecutor, 'T-slow-head')
    h.driver.claimNext(slowExecutor, h.clock.now())
    await h.runtime.drain()
    await createTicket(h, queueExecutor, 'T-hold-head')
    h.driver.claimNext(queueExecutor, h.clock.now())
    await h.runtime.drain()
    await createTicket(h, queueExecutor, 'T-wait-head', { follows: ['T-slow-head'] })
    await createTicket(h, queueExecutor, 'T-indep-head')
    assert.deepEqual(
      h.storage.listOpenTicketsForExecutor(queueExecutor).map(ticket => ticket.ticketId),
      ['T-wait-head', 'T-indep-head'],
    )
    h.clock.advance(50)
    h.driver.emitTurnEnd(queueExecutor, { finalText: 'hold done', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-wait-head').status, 'open')
    assert.equal(h.storage.getTicket('T-indep-head').status, 'running', 'independent ticket must not be starved by waiting follow head')
    assert.equal(h.storage.getTicket('T-slow-head').status, 'running')
  }
  {
    const { h, executorId: slowExecutor, workspaceId } = fresh()
    const queueExecutor = seedWorkspaceAndExecutor(h, {
      cwd: '/tmp/ticket-queue',
      executorId: 'exec-queue-follow',
      title: 'Queue Follow',
      workspaceId,
    }).executorId
    const fastExecutor = seedWorkspaceAndExecutor(h, {
      cwd: '/tmp/ticket-queue',
      executorId: 'exec-queue-fast',
      title: 'Queue Fast',
      workspaceId,
    }).executorId
    await createTicket(h, slowExecutor, 'T-wait2-slow')
    h.driver.claimNext(slowExecutor, h.clock.now())
    await h.runtime.drain()
    await createTicket(h, fastExecutor, 'T-wait2-fast')
    h.driver.claimNext(fastExecutor, h.clock.now())
    await h.runtime.drain()
    await createTicket(h, queueExecutor, 'T-wait2-first', { follows: ['T-wait2-slow'] })
    await createTicket(h, queueExecutor, 'T-wait2-second', { follows: ['T-wait2-fast'] })
    h.clock.advance(50)
    h.driver.emitTurnEnd(fastExecutor, { finalText: 'fast done', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-wait2-first').status, 'open')
    assert.equal(h.storage.getTicket('T-wait2-second').status, 'running', 'ready follow behind waiting head must be dispatched')
  }

  // stop(pause, scope=executor) freezes open queue, pauses an active plan, and disables its schedule.
  {
    const { h, executorId } = fresh()
    h.schedule.setView({ id: 'sched-1', status: 'active', title: 'Plan schedule' })
    h.storage.insertPlan({
      planId: 'plan-stop',
      status: 'active',
      notes: 'stop-aware plan',
      statusReason: null,
      trigger: { kind: 'schedule', timing: { kind: 'at', at: 9_999_999 }, scheduleId: 'sched-1', triggerVersion: 1, firedAt: null, deliveryMessageId: null },
      createdAt: h.clock.now(),
      updatedAt: h.clock.now(),
    })
    await createTicket(h, executorId, 'T-stop-pause-plan', { planId: 'plan-stop' })
    await createTicket(h, executorId, 'T-stop-pause-queued', { planId: 'plan-stop' })
    h.driver.claimNext(executorId, h.clock.now())
    await h.runtime.drain()
    const result = await h.runtime.stopTickets({ mode: 'pause', scope: 'executor', executorIds: [executorId] })
    await h.runtime.drain()
    assert.equal(result.pausedPlanIds.includes('plan-stop'), true)
    assert.equal(h.storage.getPlan('plan-stop').status, 'paused')
    assert.equal(h.storage.getTicket('T-stop-pause-plan').status, 'blocked')
    assert.equal(h.storage.getTicket('T-stop-pause-plan').blockerCode, 'user_paused')
    assert.equal(h.storage.getTicket('T-stop-pause-queued').status, 'blocked')
    assert.equal(h.storage.getTicket('T-stop-pause-queued').blockerCode, 'user_paused')
    assert.equal(h.storage.getTicket('T-stop-pause-queued').executorId, null)
    assert.ok(h.schedule.edits.some(edit => edit.req.id === 'sched-1' && edit.req.patch.active === false))
    assert.equal(h.driver.cancelCalls.at(-1).opts.abortTurn, true)
    h.clock.advance(100)
    h.driver.emitTurnEnd(executorId, { stopReason: 'aborted', finalText: 'late', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-stop-pause-plan').status, 'blocked')
    assert.equal(h.storage.getTicket('T-stop-pause-plan').blockerCode, 'user_paused')
  }

  // stop(cancel, scope=executor) cancels both the running and queued tickets with reviewedBy=user.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-stop-cancel-run')
    await createTicket(h, executorId, 'T-stop-cancel-queued')
    h.driver.claimNext(executorId, h.clock.now())
    await h.runtime.drain()
    await h.runtime.stopTickets({ mode: 'cancel', scope: 'executor', executorIds: [executorId] })
    await h.runtime.drain()
    for (const id of ['T-stop-cancel-run', 'T-stop-cancel-queued']) {
      const ticket = h.storage.getTicket(id)
      assert.equal(ticket.status, 'cancelled')
      assert.equal(ticket.reviewedBy, 'user')
    }
    assert.equal(h.driver.cancelCalls.at(-1).opts.abortTurn, true)
  }

  // A paused inspector ticket blocked by pause is not archived early.
  {
    const { h } = fresh()
    const inspector = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-queue', executorId: 'insp-pause', createdBy: 'ria', title: 'Inspector' })
    await createTicket(h, inspector.executorId, 'T-inspector-pause', { inspector: true })
    h.driver.claimNext(inspector.executorId, h.clock.now())
    await h.runtime.drain()
    await h.runtime.stopTickets({ mode: 'pause', scope: 'ticket', ticketIds: ['T-inspector-pause'] })
    await h.runtime.drain()
    const paused = h.storage.getTicket('T-inspector-pause')
    assert.equal(paused.status, 'blocked')
    assert.equal(paused.blockerCode, 'user_paused')
    assert.equal(paused.inspectorCleanedAt, null)
    assert.equal(h.driver.archivedCalls.includes(inspector.executorId), false)
  }

  // Pause hitting the activeVerdict window passes abortTurn=false and ignores the late judge.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-pause-verdict')
    h.driver.claimNext(executorId, h.clock.now())
    await h.runtime.drain()
    const gate = deferred()
    const started = deferred()
    h.judge.verdictHandler = async () => {
      started.resolve()
      await gate.promise
      return { kind: 'done' }
    }
    h.clock.advance(100)
    h.driver.emitTurnEnd(executorId, { finalText: 'in verdict', at: h.clock.now() })
    await started.promise
    assert.equal(h.runtime.engine.activeVerdictViews().length, 1)
    await h.runtime.stopTickets({ mode: 'pause', scope: 'ticket', ticketIds: ['T-pause-verdict'] })
    assert.equal(h.driver.cancelCalls.at(-1).opts.abortTurn, false)
    assert.equal(h.storage.getTicket('T-pause-verdict').status, 'blocked')
    assert.equal(h.storage.getTicket('T-pause-verdict').blockerCode, 'user_paused')
    gate.resolve()
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-pause-verdict').status, 'blocked')
    assert.equal(h.storage.getTicket('T-pause-verdict').blockerCode, 'user_paused')
    assert.equal(h.runtime.engine.activeVerdictViews().length, 0)
  }

  // unfollow extends monitoring only while active tickets exist, then stops observing.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-unfollow-run')
    h.driver.claimNext(executorId, h.clock.now())
    await h.runtime.drain()
    assert.equal(await h.runtime.applyScopeUnfollow(executorId), true)
    assert.equal(h.storage.getExecutor(executorId).mode, 'unfollowed')
    assert.equal(h.runtime.liveDecision.isBridgeActive(executorId), true)
    assert.equal(h.runtime.liveDecision.isTicketOwningCurrentTurn(executorId), true)
    h.driver.enqueueHuman(executorId, 'human-during-unfollow', 'related follow-up', h.clock.now())
    await h.runtime.drain()
    assert.equal(h.chat.userMessages.at(-1).runningTicketId, 'T-unfollow-run')
    await claimAndTurnEnd(h, executorId, 'finished after unfollow')
    assert.equal(h.storage.getTicket('T-unfollow-run').status, 'done')
    assert.equal(h.runtime.liveDecision.isBridgeActive(executorId), false)
    h.driver.enqueueHuman(executorId, 'human-after-unfollow', 'should not be observed', h.clock.now())
    await h.runtime.drain()
    assert.equal(h.storage.listTickets().length, 1)
    assert.equal(h.chat.ticketEvents.some(notice => notice.ticket.goal === 'should not be observed'), false)
  }

  // Unfollow with no active tickets silently hands a pending interaction back to native UI.
  {
    const { h, executorId } = fresh()
    const req = {
      requestId: 'unfollow-interaction',
      executorId,
      kind: 'approval',
      toolName: 'bash',
      signal: new AbortController().signal,
    }
    const pending = h.runtime.onInteraction(req)
    await waitUntil(() => h.chat.cards.some(card => card.requestId === req.requestId), 'approval card was not created')
    await h.runtime.applyScopeUnfollow(executorId)
    const decision = await pending
    assert.deepEqual(decision, { kind: 'passthrough_to_native' })
    assert.equal(h.storage.getExecutor(executorId).mode, 'unfollowed')
    assert.deepEqual(h.driver.syncCalls.at(-1), [], 'syncManagedExecutors must propagate empty list when last executor is unfollowed')
  }

  // Unfollow with only a blocked ticket immediately drops bridge; unfollow with unclaimed running ticket
  // passes unrelated interactions through to native UI and suppresses unrelated session_user_message.
  {
    const { h, executorId } = fresh()
    await makeBlocked(h, executorId, 'T-unf-blocked')
    await h.runtime.applyScopeUnfollow(executorId)
    assert.equal(h.runtime.liveDecision.isBridgeActive(executorId), false, 'blocked ticket must not keep bridge active after unfollow')
    const blockedDecision = await h.runtime.onInteraction({
      requestId: 'unf-blocked-req',
      executorId,
      kind: 'approval',
      toolName: 'bash',
      signal: new AbortController().signal,
    })
    assert.deepEqual(blockedDecision, { kind: 'passthrough_to_native' })

    const second = fresh()
    second.h.driver.setOpenTurn(second.executorId, true)
    await createTicket(second.h, second.executorId, 'T-unf-unclaimed')
    await createTicket(second.h, second.executorId, 'T-unf-queued')
    await second.h.runtime.applyScopeUnfollow(second.executorId)
    assert.equal(second.h.runtime.liveDecision.isBridgeActive(second.executorId), true)
    assert.equal(second.h.runtime.liveDecision.isTicketOwningCurrentTurn(second.executorId), false)
    assert.ok(
      second.h.chat.alerts.some(alert => alert.message.includes('T-unf-unclaimed') && alert.message.includes('T-unf-queued')),
      'unfollow must inform user about remaining running/queued tickets',
    )
    const unrelatedDecision = await second.h.runtime.onInteraction({
      requestId: 'unf-unclaimed-req',
      executorId: second.executorId,
      kind: 'approval',
      toolName: 'bash',
      signal: new AbortController().signal,
    })
    assert.deepEqual(unrelatedDecision, { kind: 'passthrough_to_native' }, 'extended monitoring must passthrough when current turn is not owned by a claimed ticket')
    const noticesBefore = second.h.chat.userMessages.length
    second.h.driver.enqueueHuman(second.executorId, 'human-unrelated-unclaimed', 'chatting before ticket claim', second.h.clock.now())
    await second.h.runtime.drain()
    assert.equal(second.h.chat.userMessages.length, noticesBefore, 'unfollowed session must not forward unrelated session_user_message')
    // Both running and queued tickets still finish naturally when user does not cancel/reassign.
    await claimAndTurnEnd(second.h, second.executorId, 'first done')
    await claimAndTurnEnd(second.h, second.executorId, 'second done')
    assert.equal(second.h.storage.getTicket('T-unf-unclaimed').status, 'done')
    assert.equal(second.h.storage.getTicket('T-unf-queued').status, 'done')
    assert.equal(second.h.runtime.liveDecision.isBridgeActive(second.executorId), false)
  }

  // stop(pause, scope=all) pauses executing active plans even with no running tickets, while keeping armed future plans.
  {
    const { h } = fresh()
    h.storage.insertPlan({
      planId: 'plan-executing',
      status: 'active',
      notes: 'in progress plan',
      statusReason: null,
      trigger: null,
      createdAt: 100,
      updatedAt: 100,
    })
    h.storage.insertPlan({
      planId: 'plan-armed',
      status: 'active',
      notes: 'future boot plan',
      statusReason: null,
      trigger: { kind: 'on_boot', armedBootId: 'boot-1', firedAt: null },
      createdAt: 101,
      updatedAt: 101,
    })
    const res = await h.runtime.stopTickets({ mode: 'pause', scope: 'all' })
    assert.ok(res.pausedPlanIds.includes('plan-executing'))
    assert.equal(res.pausedPlanIds.includes('plan-armed'), false)
    assert.equal(h.storage.getPlan('plan-executing').status, 'paused')
    assert.equal(h.storage.getPlan('plan-armed').status, 'active')
  }

  // stopTickets: cancels blocked tickets, isolates (driverId, cwd) via workspaceLocators,
  // supports idempotent repeated stop, custom reason, abortSessions, late aborted suppression, and rejects pending approval on cancel.
  {
    const { h, executorId } = fresh()
    const remoteDriver = new SimExecutorDriver({ driverId: 'dsh:remote' })
    h.registry.registerDriver(remoteDriver)
    const remoteSeed = seedWorkspaceAndExecutor(h, {
      driver: remoteDriver,
      driverId: 'dsh:remote',
      cwd: '/tmp/ticket-queue',
      workspaceId: 'ws-remote-same-cwd',
    })
    await createTicket(h, executorId, 'T-local-ws')
    await h.runtime.createTicket({
      ticketId: 'T-remote-ws',
      goal: 'remote same cwd',
      driverId: 'dsh:remote',
      workspaceCwd: '/tmp/ticket-queue',
      preferredExecutorId: remoteSeed.executorId,
      accessMode: 'write',
    })
    await h.runtime.drain()
    h.driver.claimNext(executorId, h.clock.now())
    remoteDriver.claimNext(remoteSeed.executorId, h.clock.now())
    await h.runtime.drain()

    const stopLocal = await h.runtime.stopTickets({
      mode: 'pause',
      scope: 'workspace',
      workspaceLocators: [{ driverId: 'dsh', cwd: '/tmp/ticket-queue/' }],
      reason: '只停本机',
    })
    await h.runtime.drain()
    assert.deepEqual(stopLocal.stoppedTicketIds, ['T-local-ws'])
    assert.equal(h.storage.getTicket('T-local-ws').blockerMessage, '只停本机')
    assert.equal(h.storage.getTicket('T-remote-ws').status, 'running', 'workspace stop must isolate by (driverId, cwd)')

    // Repeated pause on already user_paused ticket is idempotent.
    const repeat = await h.runtime.stopTickets({ mode: 'pause', scope: 'ticket', ticketIds: ['T-local-ws'] })
    assert.equal(repeat.idempotent, true)
    assert.deepEqual(repeat.stoppedTicketIds, [])

    // Late turn_end(aborted) after stopTickets must NOT trigger post-hoc attribution or spurious session_reply.
    const verdictsBefore = h.judge.verdictInputs.length
    const repliesBefore = h.chat.replies.length
    h.driver.emitTurnEnd(executorId, { stopReason: 'aborted', finalText: 'late aborted text', at: h.clock.now() + 10 })
    await h.runtime.drain()
    assert.equal(h.judge.verdictInputs.length, verdictsBefore)
    assert.equal(h.chat.replies.length, repliesBefore)
    assert.equal(h.storage.getTicket('T-local-ws').status, 'blocked')

    // mode='cancel' cancels blocked tickets with custom reason.
    const cancelBlocked = await h.runtime.stopTickets({
      mode: 'cancel',
      scope: 'ticket',
      ticketIds: ['T-local-ws'],
      reason: '用户放弃此单',
    })
    await h.runtime.drain()
    assert.deepEqual(cancelBlocked.stoppedTicketIds, ['T-local-ws'])
    assert.equal(h.storage.getTicket('T-local-ws').status, 'cancelled')
    assert.equal(h.storage.getTicket('T-local-ws').resolution.reason, '用户放弃此单')

    // mode='cancel' on running ticket rejects pending interaction (consistent with pause); abortSessions cancels ticketless busy session.
    const req = {
      requestId: 'cancel-live-req',
      executorId: remoteSeed.executorId,
      kind: 'approval',
      toolName: 'bash',
      signal: new AbortController().signal,
    }
    const pendingDecision = h.runtime.onInteraction(req)
    await waitUntil(() => h.chat.cards.some(c => c.requestId === 'cancel-live-req'), 'card missing')
    await h.runtime.stopTickets({ mode: 'cancel', scope: 'ticket', ticketIds: ['T-remote-ws'] })
    assert.equal((await pendingDecision).kind, 'reject')

    h.driver.setOpenTurn(executorId, true)
    const abortRes = await h.runtime.stopTickets({ mode: 'pause', scope: 'executor', executorIds: [executorId], abortSessions: [executorId] })
    assert.deepEqual(abortRes.abortedSessionIds, [executorId])
  }

  // submitTicketBatch cancel action routes through stopTickets (calls driver.cancel & emits settled);
  // update adding image attachment on supportsImages=false driver detaches queued ticket from executor.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-batch-cancel-run')
    h.driver.claimNext(executorId, h.clock.now())
    await h.runtime.drain()
    const cancelsBefore = h.driver.cancelCalls.length
    await h.runtime.submitTicketBatch({
      ticketActions: [{ type: 'cancel', ticketId: 'T-batch-cancel-run', reason: 'switch plan' }],
      tickets: [{
        ticketId: 'T-batch-follow',
        goal: 'follow after batch cancel',
        driverId: 'dsh',
        workspaceCwd: '/tmp/ticket-queue',
        preferredExecutorId: executorId,
        follows: ['T-batch-cancel-run'],
      }],
    })
    await h.runtime.drain()
    assert.ok(h.driver.cancelCalls.length > cancelsBefore, 'submitTicketBatch cancel must invoke driver.cancel')
    assert.equal(h.storage.getTicket('T-batch-cancel-run').status, 'cancelled')
    assert.equal(h.storage.getTicket('T-batch-follow').status, 'running')

    const noImg = makeHarness({ driverId: 'dsh:noimg', capabilities: { supportsImages: false } })
    harnesses.push(noImg)
    const seededNoImg = seedWorkspaceAndExecutor(noImg, { cwd: '/tmp/noimg-ws' })
    await noImg.runtime.createTicket({
      ticketId: 'T-ni-1', goal: 'occupy', driverId: 'dsh:noimg', workspaceCwd: '/tmp/noimg-ws', preferredExecutorId: seededNoImg.executorId,
    })
    await noImg.runtime.createTicket({
      ticketId: 'T-ni-2', goal: 'queued', driverId: 'dsh:noimg', workspaceCwd: '/tmp/noimg-ws', preferredExecutorId: seededNoImg.executorId,
    })
    await noImg.runtime.drain()
    assert.equal(noImg.storage.getTicket('T-ni-2').executorId, seededNoImg.executorId)
    await noImg.runtime.submitTicketBatch({
      ticketActions: [{
        type: 'update',
        ticketId: 'T-ni-2',
        patch: { attachments: [{ path: '/tmp/a.png', mime: 'image/png' }] },
      }],
    })
    await noImg.runtime.drain()
    assert.equal(noImg.storage.getTicket('T-ni-2').executorId, null)
    assert.equal(noImg.storage.getTicket('T-ni-2').status, 'blocked')
    assert.equal(noImg.storage.getTicket('T-ni-2').blockerCode, 'choose_executor')
  }

  // Unfollow while observedSlot + queued open ticket exist: clears observedSlot, wakes queued ticket,
  // passes unowned interaction through to native UI, and calls syncManagedExecutors([]) once last ticket finishes.
  {
    const { h, executorId } = fresh()
    const gate = deferred()
    const started = deferred()
    h.judge.observedHandler = async () => {
      started.resolve()
      await gate.promise
      return { kind: 'new_task', goal: 'ghost', accessMode: 'write' }
    }
    h.driver.enqueueHuman(executorId, 'h-obs-unf', 'start observing', 1100)
    await started.promise
    await h.runtime.createTicket({
      ticketId: 'T-queued-under-obs',
      goal: 'goal T-queued-under-obs',
      driverId: h.driver.driverId,
      workspaceCwd: '/tmp/ticket-queue',
      preferredExecutorId: executorId,
      accessMode: 'write',
    })
    assert.equal(h.storage.getTicket('T-queued-under-obs').status, 'open')
    assert.equal(h.storage.getTicket('T-queued-under-obs').executorId, executorId)

    const unownedReq = {
      requestId: 'unowned-during-obs',
      executorId,
      kind: 'approval',
      toolName: 'bash',
      signal: new AbortController().signal,
    }
    const unownedDecision = h.runtime.onInteraction(unownedReq)
    await waitUntil(() => h.chat.cards.some(c => c.requestId === 'unowned-during-obs'), 'unowned card missing')

    await h.runtime.applyScopeUnfollow(executorId)
    gate.resolve()
    await h.runtime.drain()
    assert.deepEqual(await unownedDecision, { kind: 'passthrough_to_native' })
    assert.equal(h.storage.getTicket('T-queued-under-obs').status, 'running', 'queued ticket must wake when observedSlot is cleared by unfollow')

    await claimAndTurnEnd(h, executorId, 'final unfollow queued done')
    assert.equal(h.storage.getTicket('T-queued-under-obs').status, 'done')
    assert.deepEqual(h.driver.syncCalls.at(-1), [], 'syncManagedExecutors must propagate empty list after last extended-monitoring ticket settles')
  }

  // stopTickets awaits every running exit: the queued ticket is already blocked when it resolves.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-await-run')
    await createTicket(h, executorId, 'T-await-queued')
    h.driver.claimNext(executorId, h.clock.now())
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-await-queued').status, 'open')
    await h.runtime.stopTickets({ mode: 'cancel', scope: 'ticket', ticketIds: ['T-await-run'] })
    const queued = h.storage.getTicket('T-await-queued')
    assert.equal(queued.status, 'blocked', 'queued ticket must be blocked before stopTickets resolves')
    assert.equal(queued.blockerCode, 'executor_interrupted')
    await h.runtime.drain()
  }

  // Batch cancellation locks abortTurn synchronously across multiple running tickets
  // so a verdict finishing during the first executor's cancel cannot flip the second's abortTurn.
  {
    const { h, executorId: exec1 } = fresh()
    const { executorId: exec2 } = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-queue', executorId: 'exec-batch-2' })
    await createTicket(h, exec1, 'T-batch-c1')
    await createTicket(h, exec2, 'T-batch-c2')
    h.driver.claimNext(exec1, h.clock.now())
    h.driver.claimNext(exec2, h.clock.now())
    await h.runtime.drain()

    const verdictGate = deferred()
    const verdictStarted = deferred()
    h.judge.verdictHandler = async () => {
      verdictStarted.resolve()
      await verdictGate.promise
      return { kind: 'done' }
    }
    h.clock.advance(50)
    h.driver.emitTurnEnd(exec2, { finalText: 'done before cancel', at: h.clock.now() })
    await verdictStarted.promise
    assert.equal(h.runtime.engine.hasActiveVerdict('T-batch-c2'), true)

    // Hold exec1's cancel long enough for exec2's verdict to finish after DB commit.
    const cancelBarrier = h.driver.installBarrier('beforeCancel')
    const submitPromise = h.runtime.submitTicketBatch({
      ticketActions: [
        { type: 'cancel', ticketId: 'T-batch-c1', reason: 'switch plan' },
        { type: 'cancel', ticketId: 'T-batch-c2', reason: 'switch plan' },
      ],
    })
    await cancelBarrier.entered
    verdictGate.resolve()
    await Promise.resolve()
    await Promise.resolve()
    cancelBarrier.release()
    await submitPromise
    await h.runtime.drain()
    const cancel1 = h.driver.cancelCalls.find(call => call.executorId === exec1)
    const cancel2 = h.driver.cancelCalls.find(call => call.executorId === exec2)
    assert.ok(cancel1 && cancel2)
    assert.equal(cancel1.opts.abortTurn, true, 'executing ticket must abort its turn')
    assert.equal(cancel2.opts.abortTurn, false, 'ticket already in activeVerdicts must never flip to abortTurn=true')
  }

  console.log('queue, follow, stop and unfollow tests passed')
} finally {
  for (const h of harnesses) h.cleanup()
}
