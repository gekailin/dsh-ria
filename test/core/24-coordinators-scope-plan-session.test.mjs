import assert from 'node:assert/strict'
import { SupervisorQueryService } from '../../dist/supervisor/runtime/query-service.js'
import { ScopeCoordinator } from '../../dist/supervisor/runtime/scope-coordinator.js'
import { PlanCoordinator, PlanSchedulePreStepHandler } from '../../dist/supervisor/runtime/plan-coordinator.js'
import { SessionOpsCoordinator } from '../../dist/supervisor/runtime/session-ops-coordinator.js'
import { CognitionCoordinator } from '../../dist/supervisor/runtime/cognition-coordinator.js'
import { emptyPreconditions } from '../../dist/supervisor/judge/gate-types.js'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'

function snapshotOfExecutor(executor) {
  return {
    executorId: executor.executorId,
    mode: executor.mode,
    archived: executor.archived,
    driverId: executor.driverId,
    cwd: executor.cwd,
    sandboxMode: executor.sandboxMode,
    title: executor.title,
    permissionPreset: executor.permissionPreset,
    createdBy: executor.createdBy,
    model: executor.model,
  }
}

function preconditionsForExecutor(executor) {
  return {
    ...emptyPreconditions(),
    expectedExecutorSnapshots: new Map([[executor.executorId, snapshotOfExecutor(executor)]]),
  }
}

function scopePlan(overrides = {}) {
  return {
    ...emptyPreconditions(),
    ops: [],
    sessionChanges: [],
    newWorkspaces: [],
    createExecutors: [],
    userRules: [],
    observeAutoApprove: null,
    touchedWorkspaceIds: [],
    reconWorkspaceLocators: [],
    forceRecon: false,
    ...overrides,
  }
}

function planOp(overrides = {}) {
  return {
    ...emptyPreconditions(),
    action: 'create',
    planId: 'PL-test',
    existingPlan: null,
    status: 'active',
    finalize: null,
    notes: 'Plan notes',
    statusReason: null,
    trigger: null,
    topicTitle: null,
    topicId: null,
    displayTitle: 'Plan',
    scheduleCreate: null,
    scheduleEdit: null,
    inFlightTicketIds: [],
    requiresHighRiskOps: false,
    highRiskReasons: [],
    requiresHumanTurn: true,
    actor: 'user',
    ...overrides,
  }
}

function planBatch(ops) {
  return { ...emptyPreconditions(), ops, inFlightTicketIds: [] }
}

function sessionBatchFor(executor, opOverrides = {}) {
  const pre = preconditionsForExecutor(executor)
  const base = {
    ...pre,
    action: 'update',
    executorId: executor.executorId,
    driverId: executor.driverId,
    cwd: executor.cwd,
    title: null,
    model: null,
    sandboxMode: null,
    permission: null,
    planId: null,
    reason: 'test session operation',
    highRisk: false,
    requiresIdle: false,
    openTicketIds: [],
    runningTicketIds: [],
  }
  return { ...pre, ops: [{ ...base, ...opOverrides }] }
}

function cognitionPlan(overrides = {}) {
  return {
    ...emptyPreconditions(),
    cognitionEvents: [],
    executorTagUpdates: [],
    expectedVersions: {},
    source: 'user',
    reason: 'test memory batch',
    summary: null,
    operations: [],
    ...overrides,
  }
}

function workspaceDraft(overrides = {}) {
  return {
    workspaceId: 'W-scope-new',
    name: 'Scope Workspace',
    driverId: 'dsh',
    cwd: '/tmp/scope-new',
    kind: 'project',
    activeProfileTicketId: null,
    onboardedAt: null,
    onboardedHead: null,
    overview: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

function makePlanCoordinator(h, events = [], rechecks = []) {
  return new PlanCoordinator({
    storage: h.runtime.runtimeStorage,
    locks: h.runtime.locks,
    clock: h.clock,
    hostSchedule: h.schedule,
    getChatSessionId: () => 'chat-1',
    getSettings: () => h.runtime.currentSettings(),
    recheckPlan: async planId => { rechecks.push(planId); return null },
    writeSupervisorEvent: entry => events.push(entry),
  })
}

// Query service: six read-only views, derived fields, and log/reply switches.
{
  const h = makeHarness()
  try {
    const cwd = '/tmp/query-workspace'
    const { executorId, workspaceId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-query' })
    const workspace = h.storage.getWorkspace(workspaceId)
    assert.ok(workspace)
    h.storage.updateWorkspace({ ...workspace, overview: 'Query overview', onboardedAt: 900, onboardedHead: 'abc123' })
    h.runtime.runtimeStorage.insertPlan({
      planId: 'PL-q',
      status: 'active',
      notes: 'Query plan\nsecond line',
      statusReason: null,
      trigger: null,
      createdAt: 1000,
      updatedAt: 1000,
    })
    await h.runtime.createTicket({
      ticketId: 'T-q',
      topicTitle: 'Query Topic',
      goal: 'query a ticket',
      driverId: 'dsh',
      workspaceCwd: cwd,
      preferredExecutorId: executorId,
      planId: 'PL-q',
      at: 1001,
    })
    await h.runtime.drain()
    const before = h.storage.getTicket('T-q')
    assert.ok(before)
    assert.equal(before.planNotes, 'Query plan\nsecond line')
    h.storage.settleTicket('T-q', 'done', {
      attemptMode: 'finalize_current',
      attemptOutcome: 'done',
      resolution: { outcome: 'done', summary: 'query done' },
      latestReply: 'the complete reply body',
      endSeq: 2,
      finishedAt: 1002,
    }, 'test', 1002, before.version)
    h.storage.commitCognitionBatch({
      cognitionEvents: [{
        cognitionId: 'C-q',
        type: 'cognition.created',
        source: 'user',
        sourceRef: 'test-seed',
        reason: 'seed memory',
        at: 1000,
        payload: { scope: `project:${workspaceId}`, kind: 'rule', status: 'active', important: true, title: 'Query rule', body: 'Use typecheck before commit' },
      }],
    })
    const service = new SupervisorQueryService(h.runtime.runtimeStorage)
    const beforeTicketEvents = h.storage.allTicketEvents().length
    const beforeCognitionEvents = h.storage.allCognitionEvents().length
    const { results } = service.query([
      { view: 'workspaces', filter: { workspaceId } },
      { view: 'sessions', filter: { workspaceId } },
      { view: 'tickets', filter: { ticketId: 'T-q' }, includeReply: true, includeLog: true },
      { view: 'topics', filter: { topicId: h.storage.getTicket('T-q').topicId } },
      { view: 'plans', filter: { planId: 'PL-q' } },
      { view: 'cognitions', filter: { scope: `project:${workspaceId}`, status: 'active', important: true }, includeLog: true },
    ])
    assert.equal(results.length, 6)
    const workspaces = results[0]
    assert.equal(workspaces.view, 'workspaces')
    assert.equal(workspaces.items[0].workspaceId, workspaceId)
    assert.equal(workspaces.items[0].profileStatus, 'ready')
    assert.equal(workspaces.items[0].overview, 'Query overview')
    const sessions = results[1]
    assert.equal(sessions.view, 'sessions')
    assert.equal(sessions.items[0].executorId, executorId)
    assert.equal(sessions.items[0].workspaceId, workspaceId)
    assert.equal(sessions.items[0].enrolled, true)
    assert.ok(Array.isArray(sessions.items[0].tags))
    assert.ok('sandboxMode' in sessions.items[0])
    assert.ok('permissionPreset' in sessions.items[0])
    assert.ok('posTags' in sessions.items[0])
    assert.ok('negTags' in sessions.items[0])
    const tickets = results[2]
    assert.equal(tickets.view, 'tickets')
    assert.equal(tickets.items.length, 1)
    assert.equal(tickets.items[0].latestReply, 'the complete reply body')
    assert.equal(tickets.items[0].planNotes, 'Query plan\nsecond line')
    assert.equal(tickets.items[0].needsReview, true)
    assert.ok(tickets.items[0].events.some(event => event.type === 'ticket.settled'))
    const topics = results[3]
    assert.equal(topics.view, 'topics')
    assert.equal(topics.items[0].title, 'Query Topic')
    const plans = results[4]
    assert.equal(plans.view, 'plans')
    assert.equal(plans.items.length, 1)
    assert.equal(plans.items[0].displayTitle, 'Query plan')
    assert.deepEqual(plans.items[0].tickets.map(t => t.ticketId), ['T-q'])
    assert.equal(plans.items[0].trigger, null)
    const cognitions = results[5]
    assert.equal(cognitions.view, 'cognitions')
    assert.equal(cognitions.items.length, 1)
    assert.equal(cognitions.items[0].title, 'Query rule')
    assert.equal(cognitions.items[0].important, true)
    assert.equal(cognitions.items[0].events[0].sourceRef, 'test-seed')
    // includeReply=false omits the full reply while keep the rest of the ticket readable.
    const withoutReply = service.queryOne({ view: 'tickets', filter: { ticketId: 'T-q' } })
    assert.equal(withoutReply.view, 'tickets')
    assert.equal('latestReply' in withoutReply.items[0], false)
    assert.equal(withoutReply.items[0].goal, 'query a ticket')
    // activeOrNeedsReview selects open/running plus unreviewed settled tickets.
    const activeOrReview = service.queryOne({ view: 'tickets', filter: { activeOrNeedsReview: true } })
    assert.equal(activeOrReview.view, 'tickets')
    assert.ok(activeOrReview.items.some(ticket => ticket.ticketId === 'T-q'))
    // Read-only dashboard aggregate: compact projections without reply/body/attachment payloads.
    const dashboard = service.dashboardSummary()
    assert.equal(dashboard.workspaces.total, 1)
    assert.equal(dashboard.workspaces.items[0].workspaceId, workspaceId)
    assert.equal(dashboard.workspaces.items[0].profileStatus, 'ready')
    assert.equal(dashboard.workspaces.items[0].overviewPreview, 'Query overview')
    assert.equal(dashboard.sessions.total, 1)
    assert.equal(dashboard.sessions.enrolled, 1)
    assert.equal(dashboard.sessions.items[0].workspaceId, workspaceId)
    assert.equal(dashboard.tickets.total, 1)
    assert.equal(dashboard.tickets.counts.done, 1)
    assert.equal(dashboard.tickets.recent[0].ticketId, 'T-q')
    assert.equal('latestReply' in dashboard.tickets.recent[0], false)
    assert.equal('acceptance' in dashboard.tickets.recent[0], false)
    assert.equal('attachments' in dashboard.tickets.recent[0], false)
    assert.equal(dashboard.topics.items[0].title, 'Query Topic')
    assert.equal(dashboard.topics.items[0].ticketCount, 1)
    assert.equal(dashboard.plans.items[0].displayTitle, 'Query plan')
    assert.equal(dashboard.plans.items[0].ticketCount, 1)
    assert.equal(dashboard.cognitions.total, 1)
    assert.equal(dashboard.cognitions.active, 1)
    assert.equal(dashboard.cognitions.important, 1)
    assert.equal(dashboard.cognitions.items[0].title, 'Query rule')
    assert.equal('body' in dashboard.cognitions.items[0], false)
    // Querying must not write events or projections.
    assert.equal(h.storage.allTicketEvents().length, beforeTicketEvents)
    assert.equal(h.storage.allCognitionEvents().length, beforeCognitionEvents)
    // Unknown view is rejected rather than silently returning nothing.
    assert.throws(() => service.queryOne({ view: 'unknown' }), /view|switch|undefined/)
    // Dashboard ticket detail/log projections are read-only, bounded, and never expose raw payloads.
    const detail = service.dashboardTicket('T-q')
    assert.ok(detail)
    assert.equal(detail.ticketId, 'T-q')
    assert.equal(detail.goal, 'query a ticket')
    assert.equal(detail.acceptance, null)
    assert.equal(detail.status, 'done')
    assert.equal(detail.executorId, executorId)
    assert.equal(detail.driverId, 'dsh')
    assert.equal(detail.workspaceCwd, cwd)
    assert.equal(detail.workspaceName, h.storage.getWorkspace(workspaceId).name)
    assert.equal(detail.planId, 'PL-q')
    assert.equal(detail.planTitle, 'Query plan')
    assert.equal(detail.latestReply, 'the complete reply body')
    assert.equal(detail.resolution.outcome, 'done')
    assert.equal(detail.resolution.summary, 'query done')
    assert.ok(detail.attemptCount >= 1)
    assert.equal(detail.attempts.length, detail.attemptCount)
    assert.equal('attachments' in detail, false)
    assert.equal('dispatchSpec' in detail, false)
    assert.equal('follows' in detail, false)
    const log = service.dashboardTicketLog('T-q')
    assert.ok(log)
    assert.equal(log.ticketId, 'T-q')
    assert.equal(log.total, log.events.length)
    assert.equal(log.truncated, false)
    assert.ok(log.events.some(event => event.type === 'ticket.created' && event.summary.includes('创建工单')))
    assert.ok(log.events.some(event => event.type === 'ticket.settled' && event.summary.includes('结算为 done')))
    assert.equal(log.events.every(event => !('payload' in event)), true)
    assert.equal(service.dashboardTicket('T-missing'), null)
    assert.equal(service.dashboardTicketLog('T-missing'), null)

    // Credentials in ticket bodies, replies, resolution, attempts, and events are redacted.
    await h.runtime.createTicket({
      ticketId: 'T-q-sensitive',
      topicTitle: 'Sensitive Topic',
      goal: 'goal Bearer goal-token-123 api_key=sk-goal123456',
      acceptance: 'accept --token accept-token-123',
      driverId: 'dsh',
      workspaceCwd: cwd,
      preferredExecutorId: executorId,
      planId: 'PL-q',
      at: 1004,
    })
    await h.runtime.drain()
    const sensitiveBefore = h.storage.getTicket('T-q-sensitive')
    assert.ok(sensitiveBefore)
    h.storage.settleTicket('T-q-sensitive', 'failed', {
      attemptMode: 'finalize_current',
      attemptOutcome: 'failed',
      resolution: {
        outcome: 'failed',
        summary: 'summary api_key=sk-summary123456',
        reason: 'reason --token reason-token-123',
      },
      latestReply: 'reply Bearer reply-token-123',
      error: 'attempt error Bearer attempt-token-123',
      endSeq: 2,
      finishedAt: 1005,
    }, 'test', 1005, sensitiveBefore.version)
    const sensitiveDetail = service.dashboardTicket('T-q-sensitive')
    assert.ok(sensitiveDetail)
    assert.match(sensitiveDetail.goal, /\[REDACTED\]/)
    assert.match(sensitiveDetail.acceptance, /\[REDACTED\]/)
    assert.match(sensitiveDetail.latestReply, /\[REDACTED\]/)
    assert.match(sensitiveDetail.resolution.summary, /\[REDACTED\]/)
    assert.match(sensitiveDetail.resolution.reason, /\[REDACTED\]/)
    const sensitiveBody = JSON.stringify(sensitiveDetail)
    for (const secret of ['goal-token-123', 'accept-token-123', 'reply-token-123', 'reason-token-123', 'attempt-token-123', 'sk-goal123456', 'sk-summary123456']) {
      assert.equal(sensitiveBody.includes(secret), false, 'dashboard detail must not leak ' + secret)
    }
    const sensitiveLog = service.dashboardTicketLog('T-q-sensitive')
    assert.ok(sensitiveLog)
    const sensitiveLogBody = JSON.stringify(sensitiveLog)
    assert.match(sensitiveLogBody, /\[REDACTED\]/)
    assert.equal(sensitiveLogBody.includes('reason-token-123'), false)
    assert.equal(sensitiveLogBody.includes('sk-summary123456'), false)
    // Adding another ticket/topic must not make the Plan displayTitle jump.
    await h.runtime.createTicket({
      ticketId: 'T-q2',
      topicTitle: 'Later Topic',
      goal: 'later ticket',
      driverId: 'dsh',
      workspaceCwd: cwd,
      preferredExecutorId: executorId,
      planId: 'PL-q',
      at: 1003,
    })
    await h.runtime.drain()
    const serviceAfter = new SupervisorQueryService(h.runtime.runtimeStorage)
    const planAfter = serviceAfter.queryOne({ view: 'plans', filter: { planId: 'PL-q' } })
    assert.equal(planAfter.items[0].displayTitle, 'Query plan', 'plan title stays on the stable notes first line')
    assert.equal(
      serviceAfter.dashboardSummary().plans.items.find(plan => plan.planId === 'PL-q').displayTitle,
      'Query plan',
    )
  } finally {
    h.cleanup()
  }
}

// ScopeCoordinator: create executors + workspace + user rule, then unfollow.
{
  const h = makeHarness()
  try {
    const cwd = '/tmp/scope-new'
    const draft = workspaceDraft({ cwd })
    const createExecutor = {
      title: 'Docs Executor',
      driverId: 'dsh',
      cwd,
      workspace: {
        workspaceId: 'W-scope-new',
        driverId: 'dsh',
        name: 'Scope Workspace',
        cwd,
        kind: 'project',
        create: true,
        draft,
      },
      preset: null,
      model: null,
      sandboxMode: 'workspace-write',
      mode: 'dispatch',
      posTags: ['docs'],
      negTags: ['no-code'],
      ruleTitle: '文档分工规则',
      ruleBody: '负责文档与 README，不承接后端逻辑',
      createSpec: { cwd, title: 'Docs Executor', sandboxMode: 'workspace-write' },
    }
    const reconCalls = []
    const syncCalls = []
    let observeAutoApprove = null
    const coordinator = new ScopeCoordinator({
      storage: h.runtime.runtimeStorage,
      registry: h.registry,
      clock: h.clock,
      ids: h.ids,
      recon: { ensureWorkspaceRecon: async request => { reconCalls.push(request); return { action: 'created' } } },
      unfollowExecutor: async executorId => h.runtime.applyScopeUnfollow(executorId),
      syncManagedForDriver: async driverId => { syncCalls.push(driverId) },
      setObserveAutoApprove: value => { observeAutoApprove = value },
    })
    const plan = scopePlan({
      expectedWorkspaceLocators: [{ workspaceId: null, driverId: 'dsh', cwd, exists: false }],
      newWorkspaces: [draft],
      createExecutors: [createExecutor],
      reconWorkspaceLocators: [{ driverId: 'dsh', cwd }],
      observeAutoApprove: true,
    })
    const result = await coordinator.apply(plan)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.createdExecutorIds.length, 1)
    assert.equal(observeAutoApprove, true)
    assert.ok(syncCalls.includes('dsh'))
    assert.ok(reconCalls.some(call => call.locator.driverId === 'dsh' && call.locator.cwd === cwd))
    const executorId = result.createdExecutorIds[0]
    const workspace = h.storage.getWorkspace('W-scope-new')
    assert.ok(workspace)
    assert.equal(workspace.cwd, cwd)
    const executor = h.storage.getExecutor(executorId)
    assert.ok(executor)
    assert.equal(executor.mode, 'dispatch')
    assert.deepEqual(executor.posTags, ['docs'])
    assert.deepEqual(executor.negTags, ['no-code'])
    assert.equal(executor.createdBy, 'ria')
    assert.notEqual(executor.profiledAt, null)
    assert.ok(h.storage.listCognitions().some(cognition =>
      cognition.scope === 'project:W-scope-new'
      && cognition.kind === 'rule'
      && cognition.source === 'user'
      && cognition.status === 'active'
      && cognition.important === false
      && cognition.title === '文档分工规则'
    ))

    const current = h.storage.getExecutor(executorId)
    const unfollowPlan = scopePlan({
      expectedExecutorSnapshots: new Map([[executorId, snapshotOfExecutor(current)]]),
      sessionChanges: [{
        executorId,
        driverId: 'dsh',
        cwd,
        title: current.title,
        fromMode: 'dispatch',
        toMode: 'unfollowed',
        workspaceId: 'W-scope-new',
      }],
    })
    const result2 = await coordinator.apply(unfollowPlan)
    assert.equal(result2.ok, true, JSON.stringify(result2))
    assert.deepEqual(result2.unfollowedExecutorIds, [executorId])
    await h.runtime.drain()
    assert.equal(h.storage.getExecutor(executorId).mode, 'unfollowed')
  } finally {
    h.cleanup()
  }
}

// ScopeCoordinator: a failed create rolls back every previously created session.
{
  const h = makeHarness()
  try {
    const cwd = '/tmp/scope-fail'
    const originalCreate = h.driver.create.bind(h.driver)
    let createCalls = 0
    h.driver.create = async spec => {
      createCalls += 1
      if (createCalls === 2) throw new Error('create boom')
      return originalCreate(spec)
    }
    const draft = workspaceDraft({ workspaceId: 'W-scope-fail', name: 'Fail Workspace', cwd })
    const makeCreate = title => ({
      title,
      driverId: 'dsh',
      cwd,
      workspace: {
        workspaceId: 'W-scope-fail',
        driverId: 'dsh',
        name: 'Fail Workspace',
        cwd,
        kind: 'project',
        create: true,
        draft,
      },
      preset: null,
      model: null,
      sandboxMode: 'workspace-write',
      mode: 'dispatch',
      posTags: [],
      negTags: [],
      ruleTitle: null,
      ruleBody: null,
      createSpec: { cwd, title, sandboxMode: 'workspace-write' },
    })
    const coordinator = new ScopeCoordinator({
      storage: h.runtime.runtimeStorage,
      registry: h.registry,
      clock: h.clock,
      ids: h.ids,
      recon: { ensureWorkspaceRecon: async () => ({ action: 'skipped' }) },
      unfollowExecutor: async () => false,
      syncManagedForDriver: async () => {},
      setObserveAutoApprove: () => {},
    })
    const plan = scopePlan({
      expectedWorkspaceLocators: [{ workspaceId: null, driverId: 'dsh', cwd, exists: false }],
      newWorkspaces: [draft],
      createExecutors: [makeCreate('Executor A'), makeCreate('Executor B')],
    })
    const result = await coordinator.apply(plan)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'need_user_confirm')
    assert.match(result.reason, /create boom/)
    assert.equal(h.storage.getWorkspaceByLocator('dsh', cwd), null)
    assert.equal(h.storage.listExecutors().length, 0)
    assert.equal(h.driver.archivedCalls.length, 1)
  } finally {
    h.cleanup()
  }
}

// PlanCoordinator: schedule two-phase create, compensation, terminal guard and events.
{
  const h = makeHarness()
  try {
    const events = []
    const rechecks = []
    const coordinator = makePlanCoordinator(h, events, rechecks)
    const timing = { kind: 'at', at: 20000 }
    const op = planOp({
      planId: 'PL-sched',
      notes: 'scheduled plan notes',
      displayTitle: 'Scheduled Plan',
      trigger: {
        kind: 'schedule',
        timing,
        triggerVersion: 1,
        scheduleId: null,
        firedAt: null,
        deliveryMessageId: null,
        createSchedule: true,
      },
      scheduleCreate: { title: 'Scheduled Plan', prompt: 'do scheduled work', timing },
    })
    const result = await coordinator.apply(planBatch([op]))
    assert.equal(result.ok, true, JSON.stringify(result))
    const plan = h.storage.getPlan('PL-sched')
    assert.ok(plan)
    assert.equal(plan.status, 'active')
    assert.equal(plan.trigger.kind, 'schedule')
    assert.ok(plan.trigger.scheduleId)
    const view = await h.schedule.view({ id: plan.trigger.scheduleId })
    assert.ok(view)
    assert.equal(view.status, 'active')
    assert.equal(view.title, 'Scheduled Plan')
    assert.match(view.prompt, /\[RIA_PLAN_SCHEDULE planId=PL-sched triggerVersion=1\]/)
    assert.match(view.prompt, /do scheduled work/)
    assert.equal(h.schedule.creates[0].req.target.sessionId, 'chat-1')
    assert.equal(h.schedule.creates[0].actorSessionId, 'chat-1')
    assert.equal(rechecks.length, 0)

    // Creating a plan over an existing id fails inside the transaction and deletes the new schedule.
    h.runtime.runtimeStorage.insertPlan({
      planId: 'PL-existing',
      status: 'pending',
      notes: 'old notes',
      statusReason: null,
      trigger: null,
      createdAt: 1000,
      updatedAt: 1000,
    })
    const keysBefore = [...h.schedule.views.keys()].sort()
    const conflicting = planOp({
      planId: 'PL-existing',
      trigger: {
        kind: 'schedule',
        timing,
        triggerVersion: 1,
        scheduleId: null,
        firedAt: null,
        deliveryMessageId: null,
        createSchedule: true,
      },
      scheduleCreate: { title: 'Conflicting Plan', prompt: 'never', timing },
    })
    const failed = await coordinator.apply(planBatch([conflicting]))
    assert.equal(failed.ok, false)
    assert.equal(failed.code, 'need_user_confirm')
    assert.deepEqual([...h.schedule.views.keys()].sort(), keysBefore)
    assert.equal(h.storage.getPlan('PL-existing').notes, 'old notes')
    assert.equal(events.length, 0)

    // Terminal status is refused while a linked ticket is still open/running.
    h.runtime.runtimeStorage.insertPlan({
      planId: 'PL-blocked',
      status: 'active',
      notes: 'blocking plan',
      statusReason: null,
      trigger: null,
      createdAt: 1001,
      updatedAt: 1001,
    })
    h.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-plan-child',
        goal: 'still open',
        driverId: 'dsh',
        workspaceCwd: '/tmp/plan-child',
        planId: 'PL-blocked',
        at: 1002,
      }],
    })
    const blocking = h.storage.getPlan('PL-blocked')
    const finish = planOp({
      action: 'set_status',
      planId: 'PL-blocked',
      existingPlan: blocking,
      status: 'active',
      finalize: 'done',
      expectedPlanUpdatedAt: { 'PL-blocked': blocking.updatedAt },
    })
    const guarded = await coordinator.apply(planBatch([finish]))
    assert.equal(guarded.ok, false)
    assert.equal(guarded.code, 'need_user_confirm')
    assert.match(guarded.reason, /在途工单/)
    assert.ok(h.storage.getPlan('PL-blocked'))

    // A clean finalization deletes the plan row and records the supervisor event.
    h.runtime.runtimeStorage.insertPlan({
      planId: 'PL-finish',
      status: 'active',
      notes: 'finish me',
      statusReason: null,
      trigger: null,
      createdAt: 1003,
      updatedAt: 1003,
    })
    const finalPlan = h.storage.getPlan('PL-finish')
    const finalize = planOp({
      action: 'set_status',
      planId: 'PL-finish',
      existingPlan: finalPlan,
      status: 'active',
      finalize: 'cancelled',
      statusReason: 'user cancelled the plan',
      expectedPlanUpdatedAt: { 'PL-finish': finalPlan.updatedAt },
    })
    const finalized = await coordinator.apply(planBatch([finalize]))
    assert.equal(finalized.ok, true, JSON.stringify(finalized))
    assert.equal(h.storage.getPlan('PL-finish'), null)
    assert.ok(events.some(event => event.event === 'plan.finalized' && event.planId === 'PL-finish' && event.outcome === 'cancelled'))
  } finally {
    h.cleanup()
  }
}

// PlanSchedulePreStepHandler: downstream priority, returnClaims retry, first fire, stale empty jump and idle wake.
{
  const h = makeHarness()
  try {
    const events = []
    h.runtime.runtimeStorage.insertPlan({
      planId: 'PL-trig',
      status: 'active',
      notes: 'triggered plan notes',
      statusReason: null,
      trigger: {
        kind: 'schedule',
        timing: { kind: 'at', at: 20000 },
        scheduleId: 'sched-trig',
        triggerVersion: 1,
        firedAt: null,
        deliveryMessageId: null,
      },
      createdAt: 1000,
      updatedAt: 1000,
    })
    h.schedule.setView({ id: 'sched-trig', status: 'active', title: 'Triggered Plan' })
    const handler = new PlanSchedulePreStepHandler({
      storage: h.runtime.runtimeStorage,
      locks: h.runtime.locks,
      clock: h.clock,
      hostSchedule: h.schedule,
      getChatSessionId: () => 'chat-1',
      getSettings: () => h.runtime.currentSettings(),
      writeSupervisorEvent: entry => events.push(entry),
    })
    let nextCalls = 0
    const planMessage = {
      id: 'm-plan',
      role: 'user',
      content: [{ type: 'text', text: '[RIA_PLAN_SCHEDULE planId=PL-trig triggerVersion=1] scheduled prompt' }],
      source: { kind: 'schedule' },
    }
    const humanMessage = {
      id: 'm-human',
      role: 'user',
      content: [{ type: 'text', text: 'hello' }],
      source: { kind: 'user' },
    }
    const wake = new Set()
    const agent = { id: 'chat-1', status: 'running', inbox: { nextTurn: [], nextStep: [], remove: () => true }, wake: () => {}, ctx: { on: () => () => {} } }
    const output = await handler.handle(
      { agent, activeTurnWakePlanIds: wake },
      async () => { nextCalls += 1; return { kind: 'enter', messages: [planMessage, humanMessage] } },
    )
    assert.equal(nextCalls, 1)
    const fired = h.storage.getPlan('PL-trig')
    assert.ok(fired.trigger.firedAt !== null)
    assert.equal(fired.trigger.deliveryMessageId, 'm-plan')
    assert.equal(fired.trigger.scheduleId, null)
    assert.ok(wake.has('PL-trig'))
    assert.equal(h.schedule.views.has('sched-trig'), false)
    assert.equal(output.kind, 'enter')
    assert.equal(output.messages.length, 2)
    const replaced = output.messages.find(message => message.id === 'm-plan')
    assert.match(replaced.content[0].text, /\[RIA_PLAN_CONTEXT planId=PL-trig/)
    assert.match(replaced.content[0].text, /triggered plan notes/)
    assert.equal(events.filter(event => event.event === 'plan.trigger_fired').length, 1)

    // returnClaims retry uses the same message id: no second firing and no duplicate event.
    const retryWake = new Set()
    const retryOut = await handler.handle(
      { agent, activeTurnWakePlanIds: retryWake },
      async () => ({ kind: 'enter', messages: [planMessage] }),
    )
    assert.ok(retryWake.has('PL-trig'))
    assert.match(retryOut.messages[0].content[0].text, /triggered plan notes/)
    assert.equal(h.storage.getPlan('PL-trig').trigger.firedAt, fired.trigger.firedAt)
    assert.equal(events.filter(event => event.event === 'plan.trigger_fired').length, 1)

    // A truly duplicate delivery with another message id is stripped; clearing only runtime-context
    // yields messages: [] and wakes queued inbox work on the idle boundary.
    let statusListener = null
    let wakeCalls = 0
    const wakeAgent = {
      id: 'chat-1',
      status: 'running',
      inbox: { nextTurn: [{ id: 'queued-1', content: [] }], nextStep: [], remove: () => true },
      wake: () => { wakeCalls += 1 },
      ctx: { on: (event, listener) => { statusListener = listener; return () => { statusListener = null } } },
    }
    const staleOut = await handler.handle(
      { agent: wakeAgent },
      async () => ({
        kind: 'enter',
        messages: [
          {
            id: 'm-duplicate',
            role: 'user',
            content: [{ type: 'text', text: '[RIA_PLAN_SCHEDULE planId=PL-trig triggerVersion=1] duplicate delivery' }],
            source: { kind: 'schedule' },
          },
          {
            id: 'm-context',
            role: 'user',
            content: [{ type: 'text', text: 'runtime context only' }],
            source: { kind: 'runtime-context' },
          },
        ],
      }),
    )
    assert.deepEqual(staleOut.messages, [])
    assert.equal(typeof statusListener, 'function')
    statusListener({ agent: { id: 'chat-1' }, status: 'idle' })
    assert.equal(wakeCalls, 1)

    // A rejected downstream decision is returned untouched with zero writes.
    const beforeReject = h.storage.getPlan('PL-trig')
    const rejected = { kind: 'reject' }
    const rejectedOut = await handler.handle({ agent }, async () => rejected)
    assert.equal(rejectedOut, rejected)
    assert.equal(h.storage.getPlan('PL-trig').updatedAt, beforeReject.updatedAt)
  } finally {
    h.cleanup()
  }
}


// SessionOpsCoordinator: busy rejection, title-only allowance, audit failure, high-risk gate, idle operations.
{
  const h = makeHarness()
  try {
    const cwd = '/tmp/session-ops'
    const { executorId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-ops' })
    await h.runtime.createTicket({
      ticketId: 'T-ops-busy',
      goal: 'keep the executor busy',
      driverId: 'dsh',
      workspaceCwd: cwd,
      preferredExecutorId: executorId,
      at: 1000,
    })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-ops-busy').status, 'running')
    const busy = h.storage.getExecutor(executorId)
    const audit = []
    const settings = h.runtime.currentSettings()
    const coordinator = new SessionOpsCoordinator({
      storage: h.runtime.runtimeStorage,
      registry: h.registry,
      locks: h.runtime.locks,
      engine: h.runtime.engine,
      clock: h.clock,
      getSettings: () => h.runtime.currentSettings(),
      writeAudit: entry => audit.push(entry),
    })
    const busyModel = await coordinator.apply(sessionBatchFor(busy, { model: { provider: 'deepseek', model: 'v4' }, requiresIdle: true }))
    assert.equal(busyModel.ok, false)
    assert.equal(busyModel.code, 'executor_busy')
    assert.equal(busyModel.runningTicketId, 'T-ops-busy')
    assert.equal(audit.length, 0)
    assert.equal(h.driver.selectedModels.length, 0)
    const busyTitle = await coordinator.apply(sessionBatchFor(busy, { title: 'Renamed While Busy' }))
    assert.equal(busyTitle.ok, true, JSON.stringify(busyTitle))
    assert.equal(h.driver.getSession(executorId).title, 'Renamed While Busy')
    assert.equal(audit.length, 1)
    assert.equal(audit[0].oldValue.title, busy.title)
    assert.equal(audit[0].newValue.title, 'Renamed While Busy')

    const failingAudit = new SessionOpsCoordinator({
      storage: h.runtime.runtimeStorage,
      registry: h.registry,
      locks: h.runtime.locks,
      engine: h.runtime.engine,
      clock: h.clock,
      getSettings: () => settings,
      writeAudit: () => { throw new Error('disk full') },
    })
    const auditFailed = await failingAudit.apply(sessionBatchFor(busy, { title: 'Must Not Apply' }))
    assert.equal(auditFailed.ok, false)
    assert.equal(auditFailed.code, 'need_user_confirm')
    assert.match(auditFailed.reason, /审计日志/)
    assert.equal(h.driver.getSession(executorId).title, 'Renamed While Busy')

    const highRiskDisabled = await coordinator.apply(sessionBatchFor(busy, { sandboxMode: 'danger-full-access', highRisk: true, requiresIdle: true }))
    assert.equal(highRiskDisabled.ok, false)
    assert.equal(highRiskDisabled.code, 'need_user_confirm')

    await h.runtime.stopTickets({ mode: 'cancel', scope: 'ticket', ticketIds: ['T-ops-busy'], reason: 'free the executor' })
    await h.runtime.drain()
    const idle = h.storage.getExecutor(executorId)
    const modelResult = await coordinator.apply(sessionBatchFor(idle, { model: { provider: 'deepseek', model: 'v4' }, requiresIdle: true }))
    assert.equal(modelResult.ok, true, JSON.stringify(modelResult))
    assert.deepEqual(h.driver.selectedModels.at(-1), { executorId, model: { provider: 'deepseek', model: 'v4' } })
    const highRiskEnabled = new SessionOpsCoordinator({
      storage: h.runtime.runtimeStorage,
      registry: h.registry,
      locks: h.runtime.locks,
      engine: h.runtime.engine,
      clock: h.clock,
      getSettings: () => ({ ...h.runtime.currentSettings(), allowHighRiskSessionOps: true }),
      writeAudit: entry => audit.push(entry),
    })
    const riskResult = await highRiskEnabled.apply(sessionBatchFor(idle, { sandboxMode: 'danger-full-access', highRisk: true, requiresIdle: true }))
    assert.equal(riskResult.ok, true, JSON.stringify(riskResult))
    assert.equal(h.driver.getSession(executorId).sandboxMode, 'danger-full-access')
    assert.equal(h.storage.getExecutor(executorId).sandboxMode, 'danger-full-access')
    const compactResult = await coordinator.apply(sessionBatchFor(h.storage.getExecutor(executorId), { action: 'compact', requiresIdle: true }))
    assert.equal(compactResult.ok, true, JSON.stringify(compactResult))
    assert.ok(h.driver.compactionCalls.includes(executorId))
  } finally {
    h.cleanup()
  }
}

// SessionOpsCoordinator: archive refuses an idle executor with queued open tickets.
{
  const h = makeHarness()
  try {
    const cwd = '/tmp/session-archive-queue'
    const { executorId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-archive' })
    h.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-archive-queue',
        goal: 'queued ticket',
        driverId: 'dsh',
        workspaceCwd: cwd,
        executorId,
        accessMode: 'read',
        at: 1000,
      }],
    })
    const coordinator = new SessionOpsCoordinator({
      storage: h.runtime.runtimeStorage,
      registry: h.registry,
      locks: h.runtime.locks,
      engine: h.runtime.engine,
      clock: h.clock,
      getSettings: () => h.runtime.currentSettings(),
      writeAudit: () => {},
    })
    const blocked = await coordinator.apply(sessionBatchFor(h.storage.getExecutor(executorId), { action: 'archive', requiresIdle: true }))
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'executor_busy')
    assert.match(blocked.reason, /排队工单/)
    assert.equal(h.driver.archivedCalls.length, 0)
    h.storage.settleTicket('T-archive-queue', 'cancelled', {
      attemptMode: 'none',
      resolution: { outcome: 'cancelled', reason: 'test cleanup' },
      finishedAt: 1001,
    }, 'test', 1001, h.storage.getTicket('T-archive-queue').version)
    const archived = await coordinator.apply(sessionBatchFor(h.storage.getExecutor(executorId), { action: 'archive', requiresIdle: true }))
    assert.equal(archived.ok, true, JSON.stringify(archived))
    assert.deepEqual(h.driver.archivedCalls, [executorId])
  } finally {
    h.cleanup()
  }
}

// CognitionCoordinator: optimistic versions, tag updates, and atomic rejection on drift.
{
  const h = makeHarness()
  try {
    const cwd = '/tmp/cognition-coord'
    const { executorId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-memory' })
    h.storage.commitCognitionBatch({
      cognitionEvents: [{
        cognitionId: 'C-mem',
        type: 'cognition.created',
        source: 'user',
        reason: 'seed memory',
        at: 1000,
        payload: {
          scope: 'global',
          kind: 'rule',
          status: 'active',
          important: false,
          title: 'Old title',
          body: 'Old body',
        },
      }],
    })
    const current = h.storage.getCognition('C-mem')
    const executor = h.storage.getExecutor(executorId)
    const coordinator = new CognitionCoordinator(h.runtime.runtimeStorage)
    const plan = cognitionPlan({
      expectedCognitionVersions: { 'C-mem': current.version },
      expectedVersions: { 'C-mem': current.version },
      expectedExecutorSnapshots: new Map([[executorId, snapshotOfExecutor(executor)]]),
      cognitionEvents: [{
        cognitionId: 'C-mem',
        type: 'cognition.updated',
        source: 'user',
        reason: 'user edits memory',
        at: 2000,
        payload: { patch: { title: 'New title', important: true } },
      }],
      executorTagUpdates: [{ executorId, tags: ['backend', 'sql'], profiledAt: 2000 }],
    })
    const result = coordinator.apply(plan)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(h.storage.getCognition('C-mem').title, 'New title')
    assert.equal(h.storage.getCognition('C-mem').important, true)
    assert.deepEqual(h.storage.getExecutor(executorId).tags, ['backend', 'sql'])
    assert.equal(h.storage.getExecutor(executorId).profiledAt, 2000)

    const versionNow = h.storage.getCognition('C-mem').version
    const executorNow = h.storage.getExecutor(executorId)
    const stale = cognitionPlan({
      expectedCognitionVersions: { 'C-mem': versionNow + 50 },
      expectedVersions: { 'C-mem': versionNow + 50 },
      expectedExecutorSnapshots: new Map([[executorId, snapshotOfExecutor(executorNow)]]),
      cognitionEvents: [{
        cognitionId: 'C-mem',
        type: 'cognition.updated',
        source: 'user',
        reason: 'stale edit',
        at: 3000,
        payload: { patch: { title: 'Should Not Land' } },
      }],
      executorTagUpdates: [{ executorId, tags: ['should-not-land'], profiledAt: 3000 }],
    })
    const rejected = coordinator.apply(stale)
    assert.equal(rejected.ok, false)
    assert.equal(rejected.code, 'need_user_confirm')
    assert.equal(h.storage.getCognition('C-mem').title, 'New title')
    assert.deepEqual(h.storage.getExecutor(executorId).tags, ['backend', 'sql'])
  } finally {
    h.cleanup()
  }
}

// ScopeCoordinator: adopting an unmanaged Session starts its cursor at the host's latest seq.
{
  const h = makeHarness()
  try {
    const cwd = '/tmp/scope-adopt'
    const session = h.driver.addSession({ executorId: 'adopt-1', title: 'Adopt', cwd, sandboxMode: 'workspace-write' })
    session.seq = 7
    const coordinator = new ScopeCoordinator({
      storage: h.runtime.runtimeStorage,
      registry: h.registry,
      clock: h.clock,
      ids: h.ids,
      unfollowExecutor: async () => false,
      syncManagedForDriver: async () => {},
      setObserveAutoApprove: () => {},
    })
    const plan = scopePlan({
      sessionChanges: [{
        executorId: 'adopt-1',
        driverId: 'dsh',
        cwd,
        title: 'Adopt',
        fromMode: null,
        toMode: 'observe',
        workspaceId: null,
      }],
      expectedExecutorSnapshots: new Map([['adopt-1', {
        executorId: 'adopt-1',
        present: false,
        mode: 'unfollowed',
        archived: false,
        driverId: 'dsh',
        cwd,
        sandboxMode: 'workspace-write',
      }]]),
    })
    const result = await coordinator.apply(plan)
    assert.equal(result.ok, true, JSON.stringify(result))
    const executor = h.storage.getExecutor('adopt-1')
    assert.ok(executor)
    assert.equal(executor.mode, 'observe')
    assert.equal(executor.lastObservedSeq, 7, 'adoption must skip host history before the latest seq')
    await h.runtime.drain()
  } finally {
    h.cleanup()
  }
}

console.log('coordinator and query tests passed')
