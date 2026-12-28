import assert from 'node:assert/strict'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'

const harnesses = []
function fresh(options = {}) {
  const h = makeHarness(options)
  harnesses.push(h)
  const seeded = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-background' })
  return { h, executorId: seeded.executorId, workspaceId: seeded.workspaceId }
}
async function createTicket(h, executorId, ticketId, overrides = {}) {
  await h.runtime.createTicket({
    ticketId,
    goal: `goal ${ticketId}`,
    driverId: h.driver.driverId,
    workspaceCwd: '/tmp/ticket-background',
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
async function completeRunning(h, executorId, finalText, at) {
  h.clock.advance(50)
  h.driver.emitTurnEnd(executorId, { finalText, at: at ?? h.clock.now() })
  await h.runtime.drain()
}
function plan(id, trigger) {
  return {
    planId: id,
    status: 'active',
    notes: `plan ${id}`,
    statusReason: null,
    trigger,
    createdAt: 1,
    updatedAt: 2,
  }
}

try {
  // Background work stays running across partial settlement, then finalizes with a closed verdict.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-bg')
    await claimNext(h, executorId)
    h.judge.verdicts.push({ kind: 'waiting_background', backgroundWorkIds: ['bg-job', 'bg-sub'], summary: 'waiting' })
    h.driver.emitTurnEnd(executorId, {
      finalText: 'started background work',
      at: 1100,
      activeBackground: [
        { id: 'bg-job', kind: 'job', label: 'job' },
        { id: 'bg-sub', kind: 'subagent', label: 'subagent' },
      ],
    })
    await h.runtime.drain()
    let ticket = h.storage.getTicket('T-bg')
    assert.equal(ticket.status, 'running')
    assert.deepEqual(ticket.backgroundWorkIds, ['bg-job', 'bg-sub'])
    assert.equal(h.judge.verdictInputs.length, 1)

    h.driver.emitBackgroundSettled(executorId, { settledIds: ['bg-job'], summary: 'job done', wokeNextTurn: true, at: 1200 })
    await h.runtime.drain()
    ticket = h.storage.getTicket('T-bg')
    assert.equal(ticket.status, 'running')
    assert.deepEqual(ticket.backgroundWorkIds, ['bg-sub'])
    assert.equal(h.judge.verdictInputs.length, 1)

    h.driver.emitBackgroundSettled(executorId, { settledIds: ['bg-sub'], summary: 'subagent done', wokeNextTurn: false, at: 1300 })
    await h.runtime.drain()
    ticket = h.storage.getTicket('T-bg')
    assert.equal(ticket.status, 'done')
    assert.deepEqual(ticket.backgroundWorkIds, [])
    assert.equal(h.judge.verdictInputs.length, 2)
    assert.equal(h.judge.verdictInputs[1].snapshot.finalText, 'subagent done')
  }

  // wokeNextTurn=true with no remaining work still waits for the next turn_end.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-woke')
    await claimNext(h, executorId)
    h.judge.verdicts.push({ kind: 'waiting_background', backgroundWorkIds: ['bg-one'], summary: 'waiting' })
    h.driver.emitTurnEnd(executorId, {
      finalText: 'started one background job',
      at: 1100,
      activeBackground: [{ id: 'bg-one', kind: 'job', label: 'one' }],
    })
    await h.runtime.drain()
    assert.equal(h.judge.verdictInputs.length, 1)
    h.driver.emitBackgroundSettled(executorId, { settledIds: ['bg-one'], summary: 'job finished', wokeNextTurn: true, at: 1200 })
    await h.runtime.drain()
    let ticket = h.storage.getTicket('T-woke')
    assert.equal(ticket.status, 'running')
    assert.deepEqual(ticket.backgroundWorkIds, [])
    assert.equal(h.judge.verdictInputs.length, 1)
    h.clock.advance(100)
    h.driver.emitTurnEnd(executorId, { finalText: 'woke turn finished', at: h.clock.now() })
    await h.runtime.drain()
    ticket = h.storage.getTicket('T-woke')
    assert.equal(ticket.status, 'done')
    assert.equal(h.judge.verdictInputs.length, 2)
  }

  // PlanTriggerEngine: on_tickets fires only after all observed tickets are done.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-plan-1')
    await createTicket(h, executorId, 'T-plan-2')
    h.storage.insertPlan(plan('plan-tickets', {
      kind: 'on_tickets',
      ticketIds: ['T-plan-1', 'T-plan-2'],
      mode: 'all',
      match: 'done',
      condition: null,
      firedAt: null,
    }))
    await claimNext(h, executorId)
    await completeRunning(h, executorId, 'plan ticket one done')
    assert.equal(h.storage.getPlan('plan-tickets').trigger.firedAt, null)
    assert.equal(h.chat.planTriggers.length, 0)
    assert.equal(h.storage.getTicket('T-plan-2').status, 'running')
    await claimNext(h, executorId)
    await completeRunning(h, executorId, 'plan ticket two done')
    assert.notEqual(h.storage.getPlan('plan-tickets').trigger.firedAt, null)
    assert.equal(h.chat.planTriggers.length, 1)
    assert.equal(h.chat.planTriggers[0].plan.planId, 'plan-tickets')
  }

  // PlanTriggerEngine: on_tickets degraded watcher does not fire and notifies Chat.
  {
    const { h, executorId } = fresh()
    h.driver.failNextDispatch(executorId, 'hard dispatch rejection')
    await createTicket(h, executorId, 'T-plan-failed')
    h.storage.insertPlan(plan('plan-degraded', {
      kind: 'on_tickets',
      ticketIds: ['T-plan-failed'],
      mode: 'all',
      match: 'done',
      condition: null,
      firedAt: null,
    }))
    await h.runtime.planTrigger.onTicketSettled(h.storage.getTicket('T-plan-failed'))
    assert.equal(h.storage.getPlan('plan-degraded').trigger.firedAt, null)
    assert.equal(h.chat.planTriggers.length, 0)
    assert.equal(h.chat.planDegraded.length, 1)
    assert.equal(h.chat.planDegraded[0].plan.planId, 'plan-degraded')
  }

  // PlanTriggerEngine: on_boot, on_driver_ready, and schedule lost-delivery recovery.
  {
    const { h } = fresh()
    h.storage.insertPlan(plan('plan-boot', {
      kind: 'on_boot',
      armedBootId: 'boot-previous',
      firedAt: null,
    }))
    const bootResult = await h.runtime.planTrigger.reconcilePlansOnBoot('boot-current')
    assert.ok(bootResult.firedPlanIds.includes('plan-boot'))
    assert.notEqual(h.storage.getPlan('plan-boot').trigger.firedAt, null)

    const second = fresh()
    second.h.storage.insertPlan(plan('plan-driver', {
      kind: 'on_driver_ready',
      driverId: 'dsh',
      firedAt: null,
    }))
    await second.h.runtime.planTrigger.onDriverReady('dsh')
    assert.notEqual(second.h.storage.getPlan('plan-driver').trigger.firedAt, null)
    assert.equal(second.h.chat.planTriggers.length, 1)

    const third = fresh()
    third.h.storage.insertPlan(plan('plan-schedule-lost', {
      kind: 'schedule',
      timing: { kind: 'at', at: 9_999_999 },
      scheduleId: 'sched-lost',
      triggerVersion: 1,
      firedAt: null,
      deliveryMessageId: null,
    }))
    third.h.schedule.setView({
      id: 'sched-lost',
      status: 'ended',
      title: 'Lost schedule',
      lastDelivery: { messageId: 'message-lost', deliveredAt: 2 },
    })
    const reconcile = await third.h.runtime.planTrigger.reconcilePlansOnBoot('boot-1')
    assert.ok(reconcile.firedPlanIds.includes('plan-schedule-lost'))
    const recovered = third.h.storage.getPlan('plan-schedule-lost')
    assert.notEqual(recovered.trigger.firedAt, null)
    assert.equal(recovered.trigger.deliveryMessageId, 'message-lost')
    assert.equal(third.h.chat.planTriggers.length, 1)
  }

  // syncPausedPlanSchedule re-reads the paused plan under its lock and disables the host schedule.
  {
    const { h } = fresh()
    h.schedule.setView({ id: 'sched-paused', status: 'active' })
    h.storage.insertPlan({
      planId: 'plan-paused',
      status: 'paused',
      notes: 'paused plan',
      statusReason: 'user paused',
      trigger: {
        kind: 'schedule',
        timing: { kind: 'at', at: 9_999_999 },
        scheduleId: 'sched-paused',
        triggerVersion: 1,
        firedAt: null,
        deliveryMessageId: null,
      },
      createdAt: 1,
      updatedAt: 2,
    })
    await h.runtime.planTrigger.syncPausedPlanSchedule('plan-paused')
    assert.ok(h.schedule.edits.some(edit => edit.req.id === 'sched-paused' && edit.req.patch.active === false))
  }

  // WorkspaceProfileSyncer is idempotent, keeps the blocked anchor, and writes done results once.
  {
    const { h, executorId, workspaceId } = fresh()
    h.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-profile',
        goal: 'profile the workspace',
        driverId: 'dsh',
        workspaceCwd: '/tmp/ticket-background',
        inspector: true,
        at: 1000,
      }],
    })
    let ticket = h.storage.getTicket('T-profile')
    h.runtime.workspaceSyncer.syncWorkspaceProfile(ticket)
    assert.equal(h.storage.getWorkspace(workspaceId).activeProfileTicketId, 'T-profile')

    ticket = h.storage.appendTicketEvent({
      ticketId: 'T-profile',
      type: 'ticket.dispatched',
      payload: { executorId, dispatchMessageId: 'profile-m1', trigger: 'ria', claimedAt: 1000, claimedSeq: 1, pendingMessageIds: [] },
      actor: 'test',
      at: 1000,
    }, ticket.version)
    ticket = h.storage.appendTicketEvent({
      ticketId: 'T-profile',
      type: 'ticket.settled',
      payload: {
        status: 'blocked',
        blockerCode: 'user_paused',
        blockerMessage: 'paused',
        attemptMode: 'finalize_current',
        attemptOutcome: 'blocked',
        endSeq: 2,
      },
      actor: 'test',
      at: 1001,
    }, ticket.version)
    h.runtime.workspaceSyncer.syncWorkspaceProfile(ticket)
    assert.equal(h.storage.getWorkspace(workspaceId).activeProfileTicketId, 'T-profile')

    ticket = h.storage.appendTicketEvent({
      ticketId: 'T-profile',
      type: 'ticket.updated',
      payload: { patch: {}, restore: true },
      actor: 'test',
      at: 1002,
    }, ticket.version)
    ticket = h.storage.appendTicketEvent({
      ticketId: 'T-profile',
      type: 'ticket.dispatched',
      payload: { executorId, dispatchMessageId: 'profile-m2', trigger: 'ria', claimedAt: 1002, claimedSeq: 3, pendingMessageIds: [] },
      actor: 'test',
      at: 1002,
    }, ticket.version)
    ticket = h.storage.appendTicketEvent({
      ticketId: 'T-profile',
      type: 'ticket.settled',
      payload: {
        status: 'done',
        attemptMode: 'finalize_current',
        attemptOutcome: 'done',
        resolution: { outcome: 'done', summary: 'profile complete' },
        latestReply: 'PROFILE-OVERVIEW',
        endSeq: 4,
      },
      actor: 'test',
      at: 1003,
    }, ticket.version)
    const updated = h.runtime.workspaceSyncer.syncWorkspaceProfile(ticket)
    assert.equal(updated.activeProfileTicketId, null)
    assert.equal(updated.onboardedAt, 1003)
    assert.equal(updated.overview, 'PROFILE-OVERVIEW')
    const afterFirst = h.storage.getWorkspace(workspaceId)
    h.runtime.workspaceSyncer.syncWorkspaceProfile(ticket)
    const afterSecond = h.storage.getWorkspace(workspaceId)
    assert.equal(afterSecond.updatedAt, afterFirst.updatedAt)
    assert.equal(afterSecond.activeProfileTicketId, afterFirst.activeProfileTicketId)
    assert.equal(afterSecond.onboardedAt, afterFirst.onboardedAt)
    assert.equal(afterSecond.overview, afterFirst.overview)
    assert.equal(h.storage.getExecutor(executorId).mode, 'dispatch')
    assert.deepEqual(h.storage.getExecutor(executorId).posTags, [])
    assert.deepEqual(h.storage.getExecutor(executorId).negTags, [])
  }

  // Inspector terminal cleanup archives the temporary session and records inspectorCleanedAt.
  {
    const { h } = fresh()
    const inspector = seedWorkspaceAndExecutor(h, {
      cwd: '/tmp/ticket-background',
      executorId: 'insp-done',
      createdBy: 'ria',
      title: 'Inspector done',
    })
    await createTicket(h, inspector.executorId, 'T-inspector-done', { inspector: true })
    await claimNext(h, inspector.executorId)
    await completeRunning(h, inspector.executorId, 'inspector finished')
    const done = h.storage.getTicket('T-inspector-done')
    assert.equal(done.status, 'done')
    assert.ok(done.inspectorCleanedAt !== null)
    assert.ok(h.driver.archivedCalls.includes(inspector.executorId))
  }

  // Cancelled inspector tickets are also cleaned deterministically.
  {
    const { h } = fresh()
    const inspector = seedWorkspaceAndExecutor(h, {
      cwd: '/tmp/ticket-background',
      executorId: 'insp-cancel',
      createdBy: 'ria',
      title: 'Inspector cancel',
    })
    await createTicket(h, inspector.executorId, 'T-inspector-cancel', { inspector: true })
    await claimNext(h, inspector.executorId)
    await h.runtime.stopTickets({ mode: 'cancel', scope: 'ticket', ticketIds: ['T-inspector-cancel'] })
    await h.runtime.drain()
    const cancelled = h.storage.getTicket('T-inspector-cancel')
    assert.equal(cancelled.status, 'cancelled')
    assert.ok(cancelled.inspectorCleanedAt !== null)
    assert.ok(h.driver.archivedCalls.includes(inspector.executorId))
    assert.equal(h.storage.getExecutor(inspector.executorId).archived, true)
  }

  // Inspector cleanup never archives a user-created session.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-inspector-user-session', { inspector: true })
    await claimNext(h, executorId)
    await completeRunning(h, executorId, 'done on user session')
    const done = h.storage.getTicket('T-inspector-user-session')
    assert.equal(done.status, 'done')
    assert.equal(done.inspectorCleanedAt, null)
    assert.equal(h.driver.archivedCalls.includes(executorId), false)
  }

  // background_settled idle trigger passes allowWaitingBackground=false and fails closed on repeated waiting_background.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-bg-no-loop')
    await claimNext(h, executorId)
    h.judge.verdicts.push({ kind: 'waiting_background', backgroundWorkIds: ['bg-loop'] })
    h.driver.emitTurnEnd(executorId, {
      finalText: 'waiting',
      at: 1100,
      activeBackground: [{ id: 'bg-loop', kind: 'job', label: 'loop' }],
    })
    await h.runtime.drain()
    h.judge.verdicts.push({ kind: 'waiting_background', backgroundWorkIds: ['bg-loop'] })
    h.driver.emitBackgroundSettled(executorId, { settledIds: ['bg-loop'], summary: 'done', wokeNextTurn: false, at: 1200 })
    await h.runtime.drain()
    assert.equal(h.judge.verdictInputs.at(-1).allowWaitingBackground, false)
    const blocked = h.storage.getTicket('T-bg-no-loop')
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.blockerCode, 'verdict_unavailable')
  }

  // on_tickets(mode='any', match='done') does NOT degrade while another watched ticket can still succeed.
  {
    const { h, executorId } = fresh()
    const second = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-background', executorId: 'exec-any-2' })
    await createTicket(h, executorId, 'T-any-1')
    await createTicket(h, second.executorId, 'T-any-2')
    await claimNext(h, executorId)
    await claimNext(h, second.executorId)
    h.storage.insertPlan(plan('plan-any', {
      kind: 'on_tickets',
      ticketIds: ['T-any-1', 'T-any-2'],
      mode: 'any',
      match: 'done',
      condition: null,
      firedAt: null,
    }))
    h.judge.verdicts.push({ kind: 'failed', error: 'first failed' })
    await completeRunning(h, executorId, 'failed 1')
    assert.equal(h.chat.planDegraded.some(notice => notice.plan.planId === 'plan-any'), false, 'mode=any must not degrade while T-any-2 is still running')
    assert.equal(h.storage.getPlan('plan-any').trigger.firedAt, null)
    await completeRunning(h, second.executorId, 'second succeeded')
    assert.notEqual(h.storage.getPlan('plan-any').trigger.firedAt, null, 'mode=any must fire once T-any-2 succeeds')
  }

  // waiting_background intersects with probe(E).activeBackground:
  // when already finished & idle, re-runs TurnVerdict once with allowWaitingBackground=false.
  {
    const { h, executorId } = fresh()
    await createTicket(h, executorId, 'T-bg-stale')
    await claimNext(h, executorId)
    h.judge.verdicts.push(
      { kind: 'waiting_background', backgroundWorkIds: ['bg-already-gone'] },
      { kind: 'done', summary: 're-evaluated after bg already finished' },
    )
    h.driver.emitTurnEnd(executorId, { finalText: 'bg already done', activeBackground: [], at: 1100 })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-bg-stale').status, 'done')
    assert.equal(h.judge.verdictInputs.length, 2)
    assert.equal(h.judge.verdictInputs[1].allowWaitingBackground, false)
  }

  // PlanTriggerEngine.reconcilePlansOnBoot resumes executable active plans with no open/running/blocked tickets,
  // and ticket notifications carry plan + relatedTickets when ticket.planId is set.
  {
    const { h, executorId } = fresh()
    h.storage.insertPlan({
      planId: 'plan-resume-exec',
      status: 'active',
      notes: '1. done\n2. restore permissions',
      statusReason: null,
      trigger: null,
      createdAt: 100,
      updatedAt: 100,
    })
    await createTicket(h, executorId, 'T-plan-ctx', { planId: 'plan-resume-exec' })
    await claimNext(h, executorId)
    await completeRunning(h, executorId, 'step 1 finished')
    const settledNotice = h.chat.ticketEvents.find(n => n.event === 'ticket.settled' && n.ticket.ticketId === 'T-plan-ctx')
    assert.ok(settledNotice)
    assert.equal(settledNotice.plan?.planId, 'plan-resume-exec')
    assert.equal(settledNotice.relatedTickets?.length, 1)

    const bootRes = await h.runtime.planTrigger.reconcilePlansOnBoot('boot-2')
    assert.ok(bootRes.resumedPlanIds.includes('plan-resume-exec'))
    assert.ok(h.chat.planTriggers.some(n => n.plan.planId === 'plan-resume-exec' && n.reason === 'boot_resume_executable'))
  }

  // WorkspaceProfileSyncer: non-user_paused blocked releases activeProfileTicketId;
  // audit (inspector=true) finishing on a ready workspace must NOT overwrite workspace.overview;
  // done falls back to resolution.summary when latestReply is null.
  {
    const { h, executorId, workspaceId } = fresh()
    h.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-prof-env-lost',
        goal: 'onboard',
        driverId: 'dsh',
        workspaceCwd: '/tmp/ticket-background',
        inspector: true,
        at: 100,
      }],
    })
    h.runtime.workspaceSyncer.syncWorkspaceProfile(h.storage.getTicket('T-prof-env-lost'))
    assert.equal(h.storage.getWorkspace(workspaceId).activeProfileTicketId, 'T-prof-env-lost')
    const envBlocked = h.storage.settleTicket('T-prof-env-lost', 'blocked', {
      blockerCode: 'environment_lost',
      blockerMessage: 'lost',
      attemptMode: 'none',
    }, 'test', 105)
    h.runtime.workspaceSyncer.onTicketSettled(envBlocked)
    assert.equal(h.storage.getWorkspace(workspaceId).activeProfileTicketId, null, 'non-user_paused blocker must release activeProfileTicketId')

    // Onboard completes using resolution.summary fallback when latestReply is empty.
    h.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-prof-summary',
        goal: 'onboard 2',
        driverId: 'dsh',
        workspaceCwd: '/tmp/ticket-background',
        inspector: true,
        at: 110,
      }],
    })
    h.runtime.workspaceSyncer.syncWorkspaceProfile(h.storage.getTicket('T-prof-summary'))
    const profDone = h.storage.settleTicket('T-prof-summary', 'done', {
      attemptMode: 'none',
      resolution: { outcome: 'done', summary: 'REAL-WORKSPACE-OVERVIEW' },
    }, 'test', 115)
    h.runtime.workspaceSyncer.onTicketSettled(profDone)
    assert.equal(h.storage.getWorkspace(workspaceId).overview, 'REAL-WORKSPACE-OVERVIEW')
    assert.equal(h.storage.getWorkspace(workspaceId).activeProfileTicketId, null)

    // A later audit inspector ticket completing must NOT overwrite workspace.overview.
    h.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-audit-later',
        goal: 'daily reflection audit',
        driverId: 'dsh',
        workspaceCwd: '/tmp/ticket-background',
        inspector: true,
        at: 120,
      }],
    })
    const auditDone = h.storage.settleTicket('T-audit-later', 'done', {
      attemptMode: 'none',
      resolution: { outcome: 'done', summary: 'AUDIT REPORT' },
      latestReply: 'SHOULD-NOT-OVERWRITE-OVERVIEW',
    }, 'test', 125)
    h.runtime.workspaceSyncer.onTicketSettled(auditDone)
    assert.equal(h.storage.getWorkspace(workspaceId).overview, 'REAL-WORKSPACE-OVERVIEW')
    void executorId
  }

  // InspectorLifecycle: handles executorId=null cancelled inspector ticket and syncs managed executors after archive.
  {
    const { h } = fresh()
    h.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-insp-no-exec',
        goal: 'never dispatched inspector',
        driverId: 'dsh',
        workspaceCwd: '/tmp/ticket-background',
        inspector: true,
        at: 200,
      }],
    })
    await h.runtime.stopTickets({ mode: 'cancel', scope: 'ticket', ticketIds: ['T-insp-no-exec'] })
    await h.runtime.drain()
    assert.notEqual(h.storage.getTicket('T-insp-no-exec').inspectorCleanedAt, null)

    const inspExec = seedWorkspaceAndExecutor(h, {
      cwd: '/tmp/ticket-background',
      executorId: 'insp-sync-check',
      createdBy: 'ria',
      title: 'Insp sync',
    })
    await createTicket(h, inspExec.executorId, 'T-insp-sync', { inspector: true })
    await claimNext(h, inspExec.executorId)
    await completeRunning(h, inspExec.executorId, 'done')
    assert.equal(h.runtime.liveDecision.managedExecutorIds().includes(inspExec.executorId), false)
    assert.equal(h.driver.syncCalls.at(-1).includes(inspExec.executorId), false)
  }

  console.log('background work, plan triggers, workspace sync and inspector tests passed')
} finally {
  for (const h of harnesses) h.cleanup()
}
