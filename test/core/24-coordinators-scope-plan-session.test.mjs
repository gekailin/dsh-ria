import assert from 'node:assert/strict'
import { SupervisorQueryService } from '../../dist/supervisor/runtime/query-service.js'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'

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
    assert.equal(plans.items[0].displayTitle, 'Query Topic')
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
    // Querying must not write events or projections.
    assert.equal(h.storage.allTicketEvents().length, beforeTicketEvents)
    assert.equal(h.storage.allCognitionEvents().length, beforeCognitionEvents)
    // Unknown view is rejected rather than silently returning nothing.
    assert.throws(() => service.queryOne({ view: 'unknown' }), /view|switch|undefined/)
  } finally {
    h.cleanup()
  }
}

console.log('query service tests passed')
