import assert from 'node:assert/strict'
import { createRegistryResolveEnvironment, resolveIntent } from '../../dist/supervisor/judge/resolve-intent.js'
import { TrackedReadonlyStorage, untrackedStorage } from '../../dist/supervisor/judge/tracked-storage.js'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'

const h = makeHarness()
try {
  const { executorId } = seedWorkspaceAndExecutor(h, {
    cwd: '/tmp/tracked-storage',
    executorId: 'exec-track',
    workspaceId: 'W-track',
  })
  await h.runtime.createTicket({
    ticketId: 'T-track',
    goal: 'tracked ticket',
    driverId: 'dsh',
    workspaceCwd: '/tmp/tracked-storage',
    preferredExecutorId: executorId,
    accessMode: 'write',
    at: 1000,
  })
  await h.runtime.drain()
  await h.runtime.createTicket({
    ticketId: 'T-other',
    goal: 'untouched ticket',
    driverId: 'dsh',
    workspaceCwd: '/tmp/tracked-storage',
    preferredExecutorId: executorId,
    accessMode: 'write',
    at: 1001,
  })
  await h.runtime.drain()
  h.storage.insertPlan({
    planId: 'P-track',
    status: 'active',
    notes: 'tracked plan',
    statusReason: null,
    trigger: null,
    createdAt: 1000,
    updatedAt: 1000,
  })
  h.storage.commitCognitionBatch({
    cognitionEvents: [{
      cognitionId: 'C-track',
      type: 'cognition.created',
      source: 'user',
      reason: 'seed',
      at: 1000,
      payload: {
        scope: 'global',
        kind: 'fact',
        status: 'active',
        important: false,
        title: 'Tracked',
        body: 'Tracked body',
      },
    }],
  })
  const tracked = new TrackedReadonlyStorage(h.storage)

  // list* scans never auto-record unrelated entities.
  tracked.listTickets()
  tracked.listExecutors()
  tracked.listWorkspaces()
  tracked.listPlans()
  tracked.listCognitions()
  const afterLists = tracked.toPreconditions()
  assert.deepEqual(afterLists.expectedTicketVersions, {})
  assert.equal(afterLists.expectedExecutorSnapshots.size, 0)
  assert.equal(afterLists.expectedWorkspaceLocators.length, 0)
  assert.deepEqual(afterLists.expectedPlanUpdatedAt, {})
  assert.deepEqual(afterLists.expectedCognitionVersions, {})
  assert.equal(tracked.toEvidenceTargets().ticketIds.size, 0)
  assert.equal(tracked.toEvidenceTargets().executorIds.size, 0)
  assert.equal(tracked.toEvidenceTargets().planIds.size, 0)
  assert.equal(tracked.toEvidenceTargets().workspaceIds.size, 0)

  // Point lookups auto-record preconditions and evidence.
  const ticket = tracked.getTicket('T-track')
  assert.ok(ticket)
  const executor = tracked.getExecutor('exec-track')
  assert.ok(executor)
  const workspace = tracked.getWorkspace('W-track')
  assert.ok(workspace)
  const plan = tracked.getPlan('P-track')
  assert.ok(plan)
  const cognition = tracked.getCognition('C-track')
  assert.ok(cognition)
  const byLocator = tracked.getWorkspaceByLocator('dsh', '/tmp/tracked-storage')
  assert.ok(byLocator)
  const preconditions = tracked.toPreconditions()
  assert.equal(preconditions.expectedTicketVersions['T-track'], ticket.version)
  assert.equal(preconditions.expectedTicketVersions['T-other'], undefined)
  assert.equal(preconditions.expectedExecutorSnapshots.get('exec-track')?.present, true)
  assert.equal(preconditions.expectedExecutorSnapshots.get('exec-track')?.mode, 'dispatch')
  assert.equal(preconditions.expectedPlanUpdatedAt['P-track'], plan.updatedAt)
  assert.equal(preconditions.expectedCognitionVersions['C-track'], cognition.version)
  assert.ok(preconditions.expectedWorkspaceLocators.some(locator =>
    locator.driverId === 'dsh' && locator.cwd === '/tmp/tracked-storage' && locator.exists === true && locator.workspaceId === 'W-track'))
  const evidence = tracked.toEvidenceTargets()
  assert.deepEqual([...evidence.ticketIds], ['T-track'])
  assert.deepEqual([...evidence.executorIds], ['exec-track'])
  assert.deepEqual([...evidence.planIds], ['P-track'])
  assert.deepEqual([...evidence.workspaceIds], ['W-track'])

  // Missing point reads do not fabricate preconditions; absence must be explicit.
  assert.equal(tracked.getTicket('T-missing'), null)
  assert.equal(tracked.getExecutor('exec-missing'), null)
  assert.equal(tracked.getCognition('C-missing'), null)
  assert.equal(tracked.getWorkspaceByLocator('dsh', '/tmp/missing-workspace'), null)
  // Peek / untracked reads never record preconditions or evidence even on hits.
  assert.ok(untrackedStorage(tracked).getTicket('T-other'))
  const afterMissing = tracked.toPreconditions()
  assert.equal(afterMissing.expectedTicketVersions['T-missing'], undefined)
  assert.equal(afterMissing.expectedTicketVersions['T-other'], undefined)
  assert.equal(afterMissing.expectedExecutorSnapshots.has('exec-missing'), false)
  assert.equal(afterMissing.expectedCognitionVersions['C-missing'], undefined)
  assert.equal(
    afterMissing.expectedWorkspaceLocators.some(locator => locator.cwd === '/tmp/missing-workspace'),
    false,
    'missing getWorkspaceByLocator must not fabricate an absent precondition',
  )

  // Explicit trackers cover list-selected and absent entities.
  const other = h.storage.getTicket('T-other')
  assert.ok(other)
  tracked.trackTicket(other)
  tracked.trackAbsentExecutor({
    executorId: 'host-absent',
    driverId: 'dsh',
    title: 'Host',
    cwd: '/tmp/host-absent',
    archived: false,
    sandboxMode: 'workspace-write',
    permissionPreset: null,
    model: null,
  })
  tracked.trackAbsentCognition('C-absent')
  tracked.trackAbsentWorkspace('dsh', '/tmp/workspace-absent')
  const final = tracked.toPreconditions()
  assert.equal(final.expectedTicketVersions['T-other'], other.version)
  assert.equal(final.expectedExecutorSnapshots.get('host-absent')?.present, false)
  assert.equal(final.expectedCognitionVersions['C-absent'], 0)
  assert.ok(final.expectedWorkspaceLocators.some(locator =>
    locator.cwd === '/tmp/workspace-absent' && locator.exists === false))
  assert.ok(tracked.toEvidenceTargets().ticketIds.has('T-other'))
  assert.ok(tracked.toEvidenceTargets().executorIds.has('host-absent'))

  // Resolver integration: probe/display scans must not pollute preconditions.
  const second = seedWorkspaceAndExecutor(h, {
    cwd: '/tmp/tracked-storage-other',
    executorId: 'exec-other',
    workspaceId: 'W-other',
    workspaceName: 'Other Workspace',
  })
  await h.runtime.createTicket({
    ticketId: 'T-other-ws',
    goal: 'running on another workspace',
    driverId: 'dsh',
    workspaceCwd: '/tmp/tracked-storage-other',
    preferredExecutorId: second.executorId,
    accessMode: 'write',
    at: 1002,
  })
  await h.runtime.drain()
  h.storage.insertPlan({
    planId: 'P-1',
    status: 'active',
    notes: 'existing colliding plan',
    statusReason: null,
    trigger: null,
    createdAt: 1000,
    updatedAt: 1000,
  })
  const humanMsg = { seq: 1, turn: 1, at: 1000, channel: 'web', text: 'do it' }
  const snapshot = {
    messages: [humanMsg],
    activeTurn: 1,
    isHumanTurn: true,
    activeTurnWakePlanIds: [],
    activeTurnWakeTicketIds: [],
    usedContextAssistTicketIds: [],
    currentTurnHumanMessages: [humanMsg],
  }
  const env = createRegistryResolveEnvironment(h.registry, {
    currentBootId: 'boot-1',
    riaRoot: h.root,
    listPendingInteractions: () => [
      { requestId: 'req-a', kind: 'approval', executorId: 'exec-track', executorTitle: 'Track', ticketId: 'T-track', createdAt: 1000, toolName: 'bash' },
      { requestId: 'req-b', kind: 'approval', executorId: 'exec-other', executorTitle: 'Other', ticketId: 'T-other-ws', createdAt: 1000, toolName: 'bash' },
    ],
  })

  // 1) allocateId colliding with existing P-1 must not record P-1 into new plan's preconditions.
  const planResolved = await resolveIntent({
    intent: { tool: 'ria_chat_plan', ops: [{ action: 'create', notes: 'new independent plan' }] },
    snapshot,
    settings: h.runtime.currentSettings(),
    storage: h.storage,
    env,
    clock: h.clock,
  })
  assert.equal(planResolved.ok, true, JSON.stringify(planResolved))
  assert.equal(planResolved.resolvedPlan.ops[0].planId, 'P-2')
  assert.equal(planResolved.resolvedPlan.expectedPlanUpdatedAt['P-1'], undefined, 'allocateId collision must not track unrelated P-1')

  // 2) ria_chat_respond targeting req-a must not record unrelated exec-other from candidate enumeration.
  const respondResolved = await resolveIntent({
    intent: { tool: 'ria_chat_respond', responses: [{ targetHint: 'req-a', decision: 'allow_once' }] },
    snapshot,
    settings: h.runtime.currentSettings(),
    storage: h.storage,
    env,
    clock: h.clock,
  })
  assert.equal(respondResolved.ok, true, JSON.stringify(respondResolved))
  assert.equal(respondResolved.resolvedPlan.expectedExecutorSnapshots.has('exec-track'), true)
  assert.equal(respondResolved.resolvedPlan.expectedExecutorSnapshots.has('exec-other'), false, 'unrelated pending executor must not be tracked')

  // 3) ria_chat_stop(workspace) must not record otherRunningWorkspaces into expectedWorkspaceLocators.
  const stopResolved = await resolveIntent({
    intent: { tool: 'ria_chat_stop', mode: 'pause', scope: 'workspace', target: 'W-track' },
    snapshot,
    settings: h.runtime.currentSettings(),
    storage: h.storage,
    env,
    clock: h.clock,
  })
  assert.equal(stopResolved.ok, true, JSON.stringify(stopResolved))
  assert.equal(stopResolved.resolvedPlan.targetWorkspace?.workspaceId, 'W-track')
  assert.equal(stopResolved.resolvedPlan.otherRunningWorkspaces.length, 1)
  assert.equal(stopResolved.resolvedPlan.otherRunningWorkspaces[0].workspaceId, 'W-other')
  assert.equal(
    stopResolved.resolvedPlan.expectedWorkspaceLocators.some(locator => locator.workspaceId === 'W-track'),
    true,
  )
  assert.equal(
    stopResolved.resolvedPlan.expectedWorkspaceLocators.some(locator => locator.workspaceId === 'W-other'),
    false,
    'otherRunningWorkspaces display lookup must not pollute stop preconditions',
  )
} finally {
  h.cleanup()
}

console.log('tracked readonly storage tests passed')
