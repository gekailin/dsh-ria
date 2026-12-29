import assert from 'node:assert/strict'
import { TrackedReadonlyStorage } from '../../dist/supervisor/judge/tracked-storage.js'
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
  const afterMissing = tracked.toPreconditions()
  assert.equal(afterMissing.expectedTicketVersions['T-missing'], undefined)
  assert.equal(afterMissing.expectedExecutorSnapshots.has('exec-missing'), false)
  assert.equal(afterMissing.expectedCognitionVersions['C-missing'], undefined)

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
} finally {
  h.cleanup()
}

console.log('tracked readonly storage tests passed')