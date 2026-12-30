import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { CoreRuntime, ExecutorRegistry } from '../../dist/index.js'
import { DshSessionDriver } from '../../dist/executor/dsh/index.js'
import { SupervisorService } from '../../dist/supervisor/runtime/supervisor-service.js'
import { FakeDshHost } from '../support/fake-dsh-host.ts'
import { ManualClock, RecordingChatOutboundPort, SequentialIds, FakeHostSchedulePort, FakeJudgePort } from '../support/fake-ports.ts'
import { makeRoot } from '../support/harness.ts'

const approveAll = { review: async () => ({ decision: 'approve' }) }

function humanTurnSnapshot(text) {
  const message = { seq: 1, turn: 1, at: 1000, channel: 'web', text }
  return {
    messages: [message], activeTurn: 1, isHumanTurn: true,
    activeTurnWakePlanIds: new Set(), activeTurnWakeTicketIds: new Set(),
    usedContextAssistTicketIds: new Set(), currentTurnHumanMessages: [message],
  }
}

async function settle(runtime) {
  await runtime.tasks.drain()
  await runtime.drain()
  await runtime.tasks.drain()
  await runtime.drain()
}

async function createScopeEnv(options = {}) {
  const root = makeRoot('scope-recon-')
  const cwd = '/home/dev/proj/scope-recon-target'
  const fake = new FakeDshHost({ autoRun: false })
  const driver = new DshSessionDriver(fake)
  const registry = new ExecutorRegistry()
  registry.registerDriver(driver)
  const chat = new RecordingChatOutboundPort()
  const schedule = new FakeHostSchedulePort()
  const clock = new ManualClock(1000)
  const ids = new SequentialIds()
  const runtime = new CoreRuntime({
    riaRoot: root, registry, judge: new FakeJudgePort(), chat, schedule, clock, ids, bootId: 'boot-scope-recon',
  })
  const storage = runtime.storage
  const now = clock.now()
  const host = await driver.create({ cwd, title: 'Advisor', sandboxMode: 'workspace-write' })
  const workspaceId = 'W-scope-recon'
  storage.insertWorkspace({
    workspaceId, name: 'Scope Recon', driverId: 'dsh', cwd, kind: 'project',
    activeProfileTicketId: null,
    onboardedAt: options.workspaceOnboardedAt !== undefined ? options.workspaceOnboardedAt : now,
    onboardedHead: options.workspaceOnboardedHead !== undefined ? options.workspaceOnboardedHead : 'head-0',
    overview: options.workspaceOverview !== undefined ? options.workspaceOverview : 'Already onboarded',
    createdAt: now, updatedAt: now,
  })
  storage.upsertExecutor({
    executorId: host.executorId, driverId: 'dsh', title: host.title, cwd, mode: 'dispatch',
    sandboxMode: host.sandboxMode ?? 'workspace-write', permissionPreset: host.permissionPreset ?? null,
    createdBy: 'user', posTags: [], negTags: [], tags: [], profiledAt: now, lastObservedSeq: 0,
    model: host.model ?? null, archived: false, createdAt: now, updatedAt: now,
  })
  let head = options.head ?? 'head-advanced'
  let probes = 0
  driver.probeWorkspaceHead = async () => {
    probes += 1
    return head
  }
  const service = new SupervisorService({
    core: runtime, chat, hostSchedule: schedule, semanticGate: approveAll, timeZone: 'UTC',
  })
  const submitScope = async (op, text) => {
    const outcome = await service.submit({ tool: 'ria_chat_scope', ops: [op] }, humanTurnSnapshot(text))
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    return outcome
  }
  const cleanup = () => {
    try { runtime.dispose() } catch { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  return {
    root, cwd, fake, driver, runtime, storage, service, host, workspaceId,
    submitScope, cleanup, probes: () => probes, setHead: value => { head = value },
  }
}

// 1. Mode changes on already-profiled sessions must not request recon, even with HEAD drift.
{
  const env = await createScopeEnv()
  try {
    const { service, runtime, storage, workspaceId } = env
    const observed = await env.submitScope({
      action: 'observe', targetType: 'sessions', targets: [env.host.executorId],
    }, '将顾问降级到关注')
    assert.equal(observed.result.reconScheduled, undefined)
    assert.equal(storage.getExecutor(env.host.executorId).mode, 'observe')
    await settle(runtime)
    assert.equal(env.probes(), 0, 'observe must not probe HEAD or invoke ReconManager')
    assert.equal(storage.listTickets().filter(ticket => ticket.inspector).length, 0)
    assert.equal(storage.getWorkspace(workspaceId).activeProfileTicketId, null)

    const takenOver = await env.submitScope({
      action: 'takeover', targetType: 'workspaces', targets: [workspaceId],
    }, '恢复派单')
    assert.equal(takenOver.result.reconScheduled, undefined)
    assert.equal(storage.getExecutor(env.host.executorId).mode, 'dispatch')
    assert.equal(env.probes(), 0)
    assert.equal(storage.listTickets().filter(ticket => ticket.inspector).length, 0)

    const unfollowed = await env.submitScope({
      action: 'unfollow', targetType: 'sessions', targets: [env.host.executorId],
    }, '取关该会话')
    assert.equal(unfollowed.result.reconScheduled, undefined)
    assert.equal(storage.getExecutor(env.host.executorId).mode, 'unfollowed')
    assert.equal(env.probes(), 0)
    assert.equal(storage.listTickets().filter(ticket => ticket.inspector).length, 0)
  } finally {
    env.cleanup()
  }
}

// 2. A newly adopted, unprofiled session still triggers sessions_only recon;
//    a second one reuses/steers the active profile ticket.
{
  const env = await createScopeEnv({ head: 'head-0' })
  try {
    const { service, runtime, storage, workspaceId } = env
    const newcomer = await env.driver.create({ cwd: env.cwd, title: 'Newcomer', sandboxMode: 'workspace-write' })
    const result = await env.submitScope({
      action: 'observe', targetType: 'sessions', targets: [newcomer.executorId],
    }, '新会话纳入关注')
    assert.equal(result.result.reconScheduled, true)
    await settle(runtime)
    let tickets = storage.listTickets().filter(ticket => ticket.inspector)
    assert.equal(tickets.length, 1)
    assert.match(tickets[0].goal, /mode=sessions_only/)
    assert.equal(storage.getExecutor(newcomer.executorId).mode, 'observe')
    assert.equal(storage.getWorkspace(workspaceId).activeProfileTicketId, tickets[0].ticketId)
    assert.ok(env.probes() >= 1)

    const latecomer = await env.driver.create({ cwd: env.cwd, title: 'Latecomer', sandboxMode: 'workspace-write' })
    const second = await env.submitScope({
      action: 'observe', targetType: 'sessions', targets: [latecomer.executorId],
    }, '另一个新会话')
    assert.equal(second.result.reconScheduled, true)
    await settle(runtime)
    tickets = storage.listTickets().filter(ticket => ticket.inspector)
    assert.equal(tickets.length, 1, 'active profile ticket must be reused')
    assert.ok(storage.listTicketEvents(tickets[0].ticketId).some(event => event.type === 'ticket.steered'))
    assert.equal(storage.getExecutor(latecomer.executorId).mode, 'observe')
  } finally {
    env.cleanup()
  }
}

// 3. Explicit forceRecon still runs a full scan even when the mode is unchanged.
{
  const env = await createScopeEnv()
  try {
    const { runtime, storage, workspaceId } = env
    const result = await env.submitScope({
      action: 'takeover', targetType: 'sessions', targets: [env.host.executorId], forceRecon: true,
    }, '显式重新摸底')
    assert.equal(result.result.reconScheduled, true)
    await settle(runtime)
    const tickets = storage.listTickets().filter(ticket => ticket.inspector)
    assert.equal(tickets.length, 1)
    assert.match(tickets[0].goal, /mode=full/)
    assert.equal(storage.getWorkspace(workspaceId).activeProfileTicketId, tickets[0].ticketId)
    assert.ok(env.probes() >= 1)
  } finally {
    env.cleanup()
  }
}

// 4. Pure unfollow of an unonboarded workspace/session must never trigger recon.
{
  const env = await createScopeEnv({ workspaceOnboardedAt: null, workspaceOverview: null })
  try {
    const { runtime, storage, workspaceId } = env
    const unfollowedWorkspace = await env.submitScope({
      action: 'unfollow', targetType: 'workspaces', targets: [workspaceId],
    }, '取关未完成摸底的工作区')
    assert.equal(unfollowedWorkspace.result.reconScheduled, undefined)
    assert.equal(storage.getExecutor(env.host.executorId).mode, 'unfollowed')
    assert.equal(env.probes(), 0)
    await settle(runtime)
    assert.equal(storage.listTickets().filter(ticket => ticket.inspector).length, 0)
    assert.equal(storage.getWorkspace(workspaceId).activeProfileTicketId, null)
  } finally {
    env.cleanup()
  }

  const env2 = await createScopeEnv({ workspaceOnboardedAt: null, workspaceOverview: null })
  try {
    const { runtime, storage } = env2
    const unfollowedSession = await env2.submitScope({
      action: 'unfollow', targetType: 'sessions', targets: [env2.host.executorId],
    }, '取关未完成摸底工作区的会话')
    assert.equal(unfollowedSession.result.reconScheduled, undefined)
    assert.equal(env2.probes(), 0)
    await settle(runtime)
    assert.equal(storage.listTickets().filter(ticket => ticket.inspector).length, 0)
  } finally {
    env2.cleanup()
  }
}

// 5. Mixed forceRecon applies only to its own non-unfollow target workspace.
{
  const env = await createScopeEnv({ workspaceOnboardedAt: null, workspaceOverview: null })
  try {
    const { runtime, storage, workspaceId } = env
    const cwd2 = '/home/dev/proj/scope-recon-forced'
    const otherHost = await env.driver.create({ cwd: cwd2, title: 'Forced Target', sandboxMode: 'workspace-write' })
    const workspaceId2 = 'W-scope-recon-forced'
    storage.insertWorkspace({
      workspaceId: workspaceId2, name: 'Forced Target', driverId: 'dsh', cwd: cwd2, kind: 'project',
      activeProfileTicketId: null, onboardedAt: 1000, onboardedHead: 'head-0', overview: 'Forced target overview',
      createdAt: 1000, updatedAt: 1000,
    })
    storage.upsertExecutor({
      executorId: otherHost.executorId, driverId: 'dsh', title: otherHost.title, cwd: cwd2, mode: 'dispatch',
      sandboxMode: otherHost.sandboxMode ?? 'workspace-write', permissionPreset: otherHost.permissionPreset ?? null,
      createdBy: 'user', posTags: [], negTags: [], tags: [], profiledAt: 1000, lastObservedSeq: 0,
      model: otherHost.model ?? null, archived: false, createdAt: 1000, updatedAt: 1000,
    })
    const outcome = await env.service.submit({
      tool: 'ria_chat_scope',
      ops: [
        { action: 'unfollow', targetType: 'workspaces', targets: [workspaceId] },
        { action: 'takeover', targetType: 'workspaces', targets: [workspaceId2], forceRecon: true },
      ],
    }, humanTurnSnapshot('取关旧工作区，并强制重新摸底新工作区'))
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    assert.equal(outcome.result.reconScheduled, true)
    await settle(runtime)
    const tickets = storage.listTickets().filter(ticket => ticket.inspector)
    assert.equal(tickets.length, 1)
    assert.ok(tickets[0].goal.includes(cwd2))
    assert.equal(storage.getWorkspace(workspaceId2).activeProfileTicketId, tickets[0].ticketId)
    assert.equal(storage.getWorkspace(workspaceId).activeProfileTicketId, null)
  } finally {
    env.cleanup()
  }
}

// 6. A blank create_executor in an onboarded workspace must not force recon on HEAD drift.
{
  const env = await createScopeEnv()
  try {
    const { runtime, storage } = env
    const created = await env.submitScope({
      action: 'create_executor',
      workspaceHint: 'Scope Recon',
      title: 'Blank New Executor',
      mode: 'dispatch',
      sandboxMode: 'workspace-write',
    }, '新建空白执行者')
    assert.equal(created.result.reconScheduled, undefined)
    assert.equal(created.result.createdExecutorIds.length, 1)
    assert.equal(env.probes(), 0)
    await settle(runtime)
    assert.equal(storage.listTickets().filter(ticket => ticket.inspector).length, 0)
  } finally {
    env.cleanup()
  }
}

console.log('scope recon narrowing ok')
