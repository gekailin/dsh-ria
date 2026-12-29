import assert from 'node:assert/strict'
import { SupervisorService } from '../../dist/supervisor/runtime/supervisor-service.js'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'

const approveAll = { review: async () => ({ decision: 'approve' }) }

function humanTurnSnapshot(text) {
  const message = { seq: 1, turn: 1, at: 1000, channel: 'web', text }
  return {
    messages: [message],
    activeTurn: 1,
    isHumanTurn: true,
    activeTurnWakePlanIds: new Set(),
    activeTurnWakeTicketIds: new Set(),
    usedContextAssistTicketIds: new Set(),
    currentTurnHumanMessages: [message],
  }
}

function okOrFail(outcome, label) {
  assert.equal(outcome.ok, true, `${label}: ${JSON.stringify(outcome)}`)
  return outcome
}

// End-to-end SupervisorService flow with real Gate/Resolve on the simulated DSH transport.
{
  const h = makeHarness()
  try {
    const cwd = '/tmp/e2e-supervisor'
    const { executorId, workspaceId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-e2e', title: 'Executor One', workspaceName: 'E2E Workspace' })
    const workspace = h.storage.getWorkspace(workspaceId)
    assert.ok(workspace)
    h.storage.updateWorkspace({ ...workspace, overview: 'E2E workspace overview', onboardedAt: 900, onboardedHead: 'sim-head-0' })
    h.storage.updateExecutorTags({ executorId, profiledAt: 900 }, 900)
    const service = new SupervisorService({
      core: h.runtime,
      chat: h.chat,
      hostSchedule: h.schedule,
      semanticGate: approveAll,
      timeZone: 'UTC',
      phaseA: async input => ({
        workspace: { kind: 'existing', workspaceId },
        accessMode: 'write',
        preferredExecutorId: executorId,
        concurrentWriteConflict: false,
        ...(input.create.acceptance !== null ? { acceptance: input.create.acceptance } : {}),
      }),
    })
    const snapshot = humanTurnSnapshot('please handle these tasks')

    // Case 07: remember a durable user rule and retrieve it through the read-only query service.
    const memoryOutcome = okOrFail(await service.submit({
      tool: 'ria_chat_memory',
      ops: [{
        action: 'upsert',
        scopeHint: 'global',
        kind: 'rule',
        title: 'Report status on s',
        body: 'When the user sends s, report all running and review-pending tickets.',
        reason: 'user shortcut preference',
      }],
    }, snapshot), 'memory upsert')
    assert.equal(memoryOutcome.tool, 'ria_chat_memory')
    assert.equal(memoryOutcome.result.ok, true)
    const memoryQuery = service.query([{ view: 'cognitions', filter: { scope: 'global', status: 'active' } }])
    assert.equal(memoryQuery.results[0].view, 'cognitions')
    assert.ok(memoryQuery.results[0].items.some(cognition => cognition.title === 'Report status on s' && cognition.source === 'user'))

    // Case 11: create an active Plan, switch a session's model, attach a ticket, stop it, then finalize the plan.
    const planOutcome = okOrFail(await service.submit({
      tool: 'ria_chat_plan',
      ops: [{ action: 'create', status: 'active', notes: 'E2E plan notes\nStep 1 review, Step 2 fix' }],
    }, snapshot), 'plan create')
    assert.equal(planOutcome.tool, 'ria_chat_plan')
    assert.equal(planOutcome.result.ok, true)
    const planId = planOutcome.result.applied[0].planId
    assert.ok(planId)
    assert.equal(h.storage.getPlan(planId).notes, 'E2E plan notes\nStep 1 review, Step 2 fix')

    const sessionOutcome = okOrFail(await service.submit({
      tool: 'ria_chat_session',
      ops: [{
        action: 'update',
        target: executorId,
        model: { provider: 'sim', model: 'sim-model' },
        planId,
        reason: 'switch model for review',
      }],
    }, snapshot), 'session model update')
    assert.equal(sessionOutcome.tool, 'ria_chat_session')
    assert.ok(sessionOutcome.result.applied.some(op => op.executorId === executorId && op.action === 'update'))
    assert.deepEqual(h.driver.selectedModels.at(-1), { executorId, model: { provider: 'sim', model: 'sim-model' } })

    const ticketOutcome = okOrFail(await service.submit({
      tool: 'ria_chat_tickets',
      create: [{ goal: 'E2E review step', workspaceHint: 'E2E Workspace', executorHint: 'Executor One', planId }],
    }, snapshot), 'ticket create')
    assert.equal(ticketOutcome.tool, 'ria_chat_tickets')
    const ticketId = ticketOutcome.result.ticketIds[0]
    assert.ok(ticketId)
    const ticket = h.storage.getTicket(ticketId)
    assert.ok(ticket)
    assert.equal(ticket.planId, planId)
    assert.equal(ticket.planNotes, 'E2E plan notes\nStep 1 review, Step 2 fix')
    assert.equal(ticket.status, 'running')
    await h.runtime.drain()

    const stopOutcome = okOrFail(await service.submit({
      tool: 'ria_chat_stop',
      mode: 'cancel',
      scope: 'ticket',
      target: ticketId,
      reason: 'end-to-end cleanup',
    }, snapshot), 'ticket stop')
    assert.equal(stopOutcome.tool, 'ria_chat_stop')
    assert.equal(h.storage.getTicket(ticketId).status, 'cancelled')
    await h.runtime.drain()

    const finalizeOutcome = okOrFail(await service.submit({
      tool: 'ria_chat_plan',
      ops: [{ action: 'set_status', planId, status: 'done', reason: 'all steps completed' }],
    }, humanTurnSnapshot('finish that plan')), 'plan finalize')
    assert.equal(finalizeOutcome.tool, 'ria_chat_plan')
    assert.equal(h.storage.getPlan(planId), null)


    // Scheduled plan: Resolve + PlanCoordinator create the host schedule, and cancellation deletes it.
    h.runtime.stateConfig.updateStateConfig(current => { current.chatSessionId = 'chat-1' })
    const scheduledOutcome = okOrFail(await service.submit({
      tool: 'ria_chat_plan',
      ops: [{
        action: 'create',
        status: 'active',
        notes: 'scheduled end-to-end plan',
        trigger: { kind: 'schedule', timing: { kind: 'at', at: 90000 } },
      }],
    }, humanTurnSnapshot('schedule this plan')), 'scheduled plan create')
    const scheduledPlanId = scheduledOutcome.result.applied[0].planId
    const scheduledPlan = h.storage.getPlan(scheduledPlanId)
    assert.ok(scheduledPlan)
    assert.equal(scheduledPlan.trigger.kind, 'schedule')
    assert.ok(scheduledPlan.trigger.scheduleId)
    assert.ok(h.schedule.views.has(scheduledPlan.trigger.scheduleId))
    const canceledScheduleOutcome = okOrFail(await service.submit({
      tool: 'ria_chat_plan',
      ops: [{ action: 'set_status', planId: scheduledPlanId, status: 'cancelled', reason: 'test cleanup' }],
    }, humanTurnSnapshot('cancel the scheduled plan')), 'scheduled plan cancel')
    assert.equal(canceledScheduleOutcome.result.ok, true)
    assert.equal(h.storage.getPlan(scheduledPlanId), null)
    assert.equal(h.schedule.views.has(scheduledPlan.trigger.scheduleId), false)

    // Case 01: create a dedicated executor in a ready workspace, then observe an existing session.
    const scopeOutcome = okOrFail(await service.submit({
      tool: 'ria_chat_scope',
      ops: [{
        action: 'create_executor',
        workspaceHint: workspace.name,
        title: 'Reviewer',
        preset: 'reviewer',
        model: { provider: 'sim', model: 'sim-model' },
        sandboxMode: 'read-only',
        posTags: ['review'],
        negTags: ['code-change'],
      }],
    }, humanTurnSnapshot('create a reviewer for this workspace')), 'scope create_executor')
    assert.equal(scopeOutcome.tool, 'ria_chat_scope')
    assert.equal(scopeOutcome.result.ok, true)
    const createdId = scopeOutcome.result.createdExecutorIds[0]
    assert.ok(createdId)
    const created = h.storage.getExecutor(createdId)
    assert.ok(created)
    assert.equal(created.title, 'Reviewer')
    assert.equal(created.mode, 'dispatch')
    assert.equal(created.createdBy, 'ria')
    assert.equal(created.sandboxMode, 'read-only')
    assert.deepEqual(created.posTags, ['review'])
    assert.deepEqual(created.negTags, ['code-change'])
    assert.ok(h.storage.listCognitions().some(cognition =>
      cognition.scope === `project:${workspaceId}` && cognition.source === 'user' && cognition.status === 'active',
    ))
    assert.ok(h.driver.listSessions !== undefined)

    const observeOutcome = okOrFail(await service.submit({
      tool: 'ria_chat_scope',
      ops: [{ action: 'observe', targetType: 'sessions', targets: [executorId] }],
    }, humanTurnSnapshot('observe that session')), 'scope observe')
    assert.equal(observeOutcome.tool, 'ria_chat_scope')
    assert.equal(observeOutcome.result.ok, true)
    assert.equal(h.storage.getExecutor(executorId).mode, 'observe')
    await h.runtime.drain()
  } finally {
    h.cleanup()
  }
}

console.log('supervisor service end-to-end tests passed')
