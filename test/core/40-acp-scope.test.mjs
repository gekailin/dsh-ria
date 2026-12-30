import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AcpDriver, createRegistryResolveEnvironment, gateIntent } from '../../dist/index.js'
import { ScopeCoordinator } from '../../dist/supervisor/runtime/scope-coordinator.js'
import { SupervisorService } from '../../dist/supervisor/runtime/supervisor-service.js'
import { makeHarness } from '../support/harness.ts'

const fakeAcp = fileURLToPath(new URL('../support/fake-acp-server.mjs', import.meta.url))
const drivers = []
const cleanups = []

function makeRoot(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function readTrace(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line))
}

function makeDriver(name, env) {
  const driver = new AcpDriver({ name, command: process.execPath, args: [fakeAcp], env })
  drivers.push(driver)
  return driver
}

function collect(driver) {
  const events = []
  driver.subscribe(event => { events.push(event) })
  return { events }
}

function count(collector, type, predicate = () => true) {
  return collector.events.filter(event => event.type === type && predicate(event)).length
}

async function waitForCount(collector, type, previous, label, predicate = () => true) {
  for (let i = 0; i < 50000; i += 1) {
    const matches = collector.events.filter(event => event.type === type && predicate(event))
    if (matches.length > previous) return matches[matches.length - 1]
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error(`timed out waiting for ${label}; recent=${JSON.stringify(collector.events.slice(-8))}`)
}

function humanTurnSnapshot(text) {
  const message = { seq: 1, turn: 1, at: 1000, channel: 'web', text }
  return {
    messages: [message], activeTurn: 1, isHumanTurn: true,
    activeTurnWakePlanIds: new Set(), activeTurnWakeTicketIds: new Set(),
    usedContextAssistTicketIds: new Set(), currentTurnHumanMessages: [message],
  }
}

function createScopeHarness() {
  const h = makeHarness({ withDriver: false })
  cleanups.push(() => h.cleanup())
  const env = createRegistryResolveEnvironment(h.registry, {
    allocateId: prefix => h.ids.next(prefix),
    currentBootId: 'boot-acp-scope',
  })
  const coordinator = new ScopeCoordinator({
    storage: h.storage,
    registry: h.registry,
    clock: h.clock,
    ids: h.ids,
    unfollowExecutor: executorId => h.runtime.applyScopeUnfollow(executorId),
    syncManagedForDriver: async () => undefined,
    setObserveAutoApprove: () => undefined,
  })
  const submitScope = async (op, text) => {
    const outcome = await gateIntent({
      intent: { tool: 'ria_chat_scope', ops: [op] },
      snapshot: humanTurnSnapshot(text),
      settings: h.runtime.currentSettings(),
      storage: h.storage,
      env,
      clock: h.clock,
      semanticGate: { review: async () => ({ decision: 'approve' }) },
    })
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    return { outcome, applied: await coordinator.apply(outcome.resolvedPlan) }
  }
  return { h, submitScope }
}

try {
  // 1. ACP sessions discovered through session/list are adopted by
  //    ria_chat_scope without a workspaceHint. One workspace is auto-created
  //    per (driverId, cwd), shared by sessions in the same directory, and the
  //    adopted executor can then take a normal ticket dispatch/probe flow.
  {
    const { h, submitScope } = createScopeHarness()
    const cwd = makeRoot('acp-scope-cwd-')
    const traceFile = join(makeRoot('acp-scope-trace-'), 'trace.jsonl')
    const driver = makeDriver('scope', {
      FAKE_ACP_PRELOAD_COUNT: '2',
      FAKE_ACP_CWD: cwd,
      FAKE_ACP_TRACE_FILE: traceFile,
    })
    h.registry.registerDriver(driver)
    const collector = collect(driver)
    const firstId = 'acp:scope:ses_preloaded'
    const secondId = 'acp:scope:ses_preloaded_2'

    const { outcome, applied } = await submitScope({
      action: 'takeover',
      targetType: 'sessions',
      targets: [firstId, secondId],
    }, '接管两个既有 ACP 会话')
    assert.equal(applied.ok, true, JSON.stringify(applied))
    const plan = outcome.resolvedPlan
    assert.equal(plan.newWorkspaces.length, 1, 'both sessions share one auto-created workspace')
    const draft = plan.newWorkspaces[0]
    assert.equal(draft.driverId, 'acp:scope')
    assert.equal(draft.cwd, cwd)
    assert.equal(plan.sessionChanges.length, 2)
    for (const change of plan.sessionChanges) {
      assert.equal(change.driverId, 'acp:scope')
      assert.equal(change.fromMode, null)
      assert.equal(change.toMode, 'dispatch')
      assert.equal(change.workspaceId, draft.workspaceId)
    }
    assert.ok(plan.touchedWorkspaceIds.includes(draft.workspaceId))
    assert.ok(plan.reconWorkspaceLocators.some(locator => locator.driverId === 'acp:scope' && locator.cwd === cwd))
    assert.deepEqual(applied.workspaceIds, [draft.workspaceId])
    assert.equal(h.storage.listWorkspaces().length, 1, 'one workspace row for the shared locator')
    assert.ok(h.storage.getWorkspaceByLocator('acp:scope', cwd))

    for (const executorId of [firstId, secondId]) {
      const executor = h.storage.getExecutor(executorId)
      assert.ok(executor, `executor ${executorId} must be adopted`)
      assert.equal(executor.mode, 'dispatch')
      assert.equal(executor.driverId, 'acp:scope')
      assert.equal(executor.cwd, cwd)
      assert.deepEqual(executor.model, { provider: 'opencode', model: 'model-a' })
      assert.equal(executor.permissionPreset, 'build')
      assert.equal(executor.lastObservedSeq, 0)
    }
    assert.deepEqual(readTrace(traceFile), [], 'scope adoption/resume must not prompt, close, delete or reconfigure')

    assert.deepEqual(await h.registry.probe(firstId), { status: 'idle', lastSeq: 0 })
    assert.deepEqual(readTrace(traceFile), [], 'fast probe must remain non-mutating')
    h.judge.verdictHandler = input => ({ kind: 'done', summary: input.snapshot.finalText.slice(0, 120) })
    const previousTurns = count(collector, 'turn_end')
    const created = await h.runtime.createTicket({
      ticketId: 'T-acp-scope',
      goal: 'reply with a short acknowledgement',
      driverId: 'acp:scope',
      workspaceCwd: cwd,
      preferredExecutorId: firstId,
    })
    assert.equal(created.status, 'running')
    const claimed = h.storage.getTicket('T-acp-scope')
    assert.equal(claimed.attempts[0].claimedSeq, 0, 'ACP takeover message starts at the adopted cursor')
    const turnEnd = await waitForCount(collector, 'turn_end', previousTurns, 'ACP takeover ticket turn_end')
    assert.equal(turnEnd.stopReason, 'completed')
    await h.runtime.drain()
    const settled = h.storage.getTicket('T-acp-scope')
    assert.equal(settled.status, 'done')
    assert.equal(settled.attempts[0].claimedSeq, 0)
    assert.equal(settled.attempts[0].endSeq, turnEnd.seq)
    assert.equal(settled.attempts[0].outcome, 'done')
    assert.equal(h.storage.getExecutor(firstId).lastObservedSeq, turnEnd.seq)
    assert.equal(h.judge.verdictInputs.length, 1)
    assert.equal(h.storage.verifyLogProjections(), true)
    const afterTicket = readTrace(traceFile)
    assert.equal(afterTicket.filter(entry => entry.method === 'session/prompt').length, 1)
    assert.equal(afterTicket.some(entry => entry.method === 'session/close' || entry.method === 'session/delete'), false)
  }

  // 2. Observe adopts an existing ACP session, receives metadata updates from
  //    the ACP connection (session_info_update/current_mode_update), and an
  //    unfollow (or an archive on the discovered user session) leaves the
  //    remote session untouched. ACP v1 has no external-client turn feed;
  //    this test deliberately corroborates only metadata observation.
  {
    const { h, submitScope } = createScopeHarness()
    const cwd = makeRoot('acp-observe-cwd-')
    const traceFile = join(makeRoot('acp-observe-trace-'), 'trace.jsonl')
    const driver = makeDriver('observe', {
      FAKE_ACP_PRELOAD: '1',
      FAKE_ACP_CWD: cwd,
      FAKE_ACP_RESUME_MODE: 'plan',
      FAKE_ACP_LIST_UPDATE_TITLE: 'Observed live title',
      FAKE_ACP_TRACE_FILE: traceFile,
    })
    h.registry.registerDriver(driver)
    const executorId = 'acp:observe:ses_preloaded'

    const observed = await submitScope({
      action: 'observe',
      targetType: 'sessions',
      targets: [executorId],
    }, '关注既有 ACP 会话')
    assert.equal(observed.applied.ok, true, JSON.stringify(observed.applied))
    assert.equal(observed.outcome.resolvedPlan.newWorkspaces.length, 1, 'observe auto-creates the missing workspace')
    assert.equal(observed.outcome.resolvedPlan.newWorkspaces[0].driverId, 'acp:observe')
    assert.equal(observed.outcome.resolvedPlan.newWorkspaces[0].cwd, cwd)
    const observedExecutor = h.storage.getExecutor(executorId)
    assert.ok(observedExecutor)
    assert.equal(observedExecutor.mode, 'observe')
    assert.match(observedExecutor.title, /^Observed live title \d+$/, 'session_info_update is reflected in the adopted executor')
    assert.equal(observedExecutor.permissionPreset, 'plan', 'current_mode_update is reflected in the adopted executor')
    assert.equal(observedExecutor.sandboxMode, 'read-only')
    assert.deepEqual(observedExecutor.model, { provider: 'opencode', model: 'model-a' })
    assert.deepEqual(readTrace(traceFile), [], 'observe attach must not prompt, close, delete or reconfigure')

    // A later metadata notification on the same ACP connection updates the
    // already-managed observe executor (not just the initial attach snapshot).
    const titleBeforeList = h.storage.getExecutor(executorId).title
    await driver.listSessions()
    await h.runtime.tasks.drain()
    await h.runtime.drain()
    const titleAfterList = h.storage.getExecutor(executorId).title
    assert.notEqual(titleAfterList, titleBeforeList, 'session_info_update must update the observed executor')
    assert.match(titleAfterList, /^Observed live title \d+$/)
    assert.deepEqual(readTrace(traceFile), [], 'metadata observation must not prompt, close, delete or reconfigure')

    const unfollowed = await submitScope({
      action: 'unfollow',
      targetType: 'sessions',
      targets: [executorId],
    }, '取关 ACP 会话')
    assert.equal(unfollowed.applied.ok, true, JSON.stringify(unfollowed.applied))
    assert.equal(h.storage.getExecutor(executorId).mode, 'unfollowed')
    assert.deepEqual(readTrace(traceFile), [], 'unfollow must not close, delete, prompt or reconfigure the user ACP session')

    await h.registry.archive(executorId, { permanent: true })
    assert.deepEqual(readTrace(traceFile), [], 'archiving a discovered user ACP session must stay local-only')
    assert.equal((await h.registry.probe(executorId)).status, 'archived')
  }

  // 3. ria_chat_forward reaches a managed ACP session through the real
  //    Supervisor path. There is no per-driver forward gate; the driver uses
  //    the existing session, preserves model/mode, and creates no extra
  //    executor or ticket.
  {
    const { h, submitScope } = createScopeHarness()
    const cwd = makeRoot('acp-forward-supervisor-cwd-')
    const traceFile = join(makeRoot('acp-forward-supervisor-trace-'), 'trace.jsonl')
    const driver = makeDriver('fwd', {
      FAKE_ACP_PRELOAD: '1',
      FAKE_ACP_CWD: cwd,
      FAKE_ACP_TRACE_FILE: traceFile,
    })
    h.registry.registerDriver(driver)
    const collector = collect(driver)
    const target = 'acp:fwd:ses_preloaded'
    const scope = await submitScope({
      action: 'takeover',
      targetType: 'sessions',
      targets: [target],
    }, '接管 ACP 会话后转发')
    assert.equal(scope.applied.ok, true, JSON.stringify(scope.applied))
    const beforeExecutor = h.storage.getExecutor(target)
    assert.ok(beforeExecutor)

    const service = new SupervisorService({
      core: h.runtime,
      chat: h.chat,
      hostSchedule: h.schedule,
      semanticGate: { review: async () => ({ decision: 'approve' }) },
      timeZone: 'UTC',
    })
    const outcome = await service.submit({
      tool: 'ria_chat_forward',
      target,
      content: 'forward through supervisor',
    }, humanTurnSnapshot('把这句话原样转给 ACP 会话'))
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    assert.equal(outcome.tool, 'ria_chat_forward')
    assert.equal(outcome.result.executorId, target)
    assert.equal(typeof outcome.result.messageId, 'string')

    const input = collector.events.find(event => event.type === 'input_committed')
    assert.ok(input)
    assert.equal(input.origin, 'ria_forward')
    assert.equal(input.text, 'forward through supervisor')
    const end = await waitForCount(collector, 'turn_end', 0, 'supervisor forward turn_end')
    assert.equal(end.stopReason, 'completed')
    assert.equal(end.finalText, 'echo:forward through supervisor|images=0')
    await h.runtime.tasks.drain()
    await h.runtime.drain()

    const afterExecutor = h.storage.getExecutor(target)
    assert.deepEqual(afterExecutor.model, beforeExecutor.model)
    assert.equal(afterExecutor.permissionPreset, beforeExecutor.permissionPreset)
    assert.equal(afterExecutor.mode, 'dispatch')
    assert.equal(h.storage.listExecutors().length, 1, 'forward must not create another executor')
    assert.equal(h.storage.listTickets().length, 0, 'forward must not create a ticket by itself')
    const trace = readTrace(traceFile)
    assert.equal(trace.filter(entry => entry.method === 'session/prompt').length, 1)
    assert.equal(trace.some(entry => entry.method === 'session/new'), false)
    assert.equal(trace.some(entry => entry.method === 'session/set_config_option' || entry.method === 'session/set_mode'), false)
  }

  console.log('40-acp-scope ok')
} finally {
  for (const driver of drivers.splice(0).reverse()) {
    try { driver.dispose() } catch { /* ignore */ }
  }
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { cleanup() } catch { /* ignore */ }
  }
}
