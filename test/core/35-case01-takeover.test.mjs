import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { CoreRuntime, ExecutorRegistry } from '../../dist/index.js'
import { DshSessionDriver } from '../../dist/executor/dsh/index.js'
import { SupervisorService } from '../../dist/supervisor/runtime/supervisor-service.js'
import { migrateLegacyInspectorSessionTitles } from '../../lib/supervisor/inspector/session-title.ts'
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

function reportFor(cwd) {
  if (cwd === '/home/dev/proj/ticket-system') {
    return {
      overview: 'Node.js + TS 工单服务；npm run typecheck / npm test',
      onboardedHead: 'head-ticket-system-file',
      sessionTags: {
        sess_cheng: ['backend', 'api', 'state-machine'],
        sess_wen: ['docs', 'openapi'],
        sess_ce: ['testing', 'regression'],
      },
      cognitions: [{ kind: 'fact', title: '构建与测试', body: 'npm run typecheck / npm test' }],
    }
  }
  return {
    overview: '向量索引与记忆管理服务',
    onboardedHead: 'head-memory-manager-file',
    sessionTags: { sess_mem1: ['memory', 'vector-index'] },
    cognitions: [{ kind: 'fact', title: '主要职责', body: '记忆索引与召回' }],
  }
}

async function settle(runtime) {
  await runtime.tasks.drain()
  await runtime.drain()
  await runtime.tasks.drain()
  await runtime.drain()
}

async function runCase01() {
  const root = makeRoot('case01-')
  const fake = new FakeDshHost({ autoRun: false })
  const inspectorRoot = join(root, 'inspectors')
  const driver = new DshSessionDriver(fake, { inspectorRoot })
  const registry = new ExecutorRegistry()
  registry.registerDriver(driver)
  const judge = new FakeJudgePort()
  const chat = new RecordingChatOutboundPort()
  const schedule = new FakeHostSchedulePort()
  const clock = new ManualClock(1000)
  const ids = new SequentialIds()
  const runtime = new CoreRuntime({
    riaRoot: root, registry, judge, chat, schedule, clock, ids, bootId: 'boot-case01',
  })
  const storage = runtime.storage
  try {
    const specs = [
      ['ticket-system', '/home/dev/proj/ticket-system'],
      ['memory-manager', '/home/dev/proj/memory-manager'],
      ['sandbox-test', '/home/dev/proj/sandbox-test'],
    ]
    const hostWorkspaces = new Map()
    for (const [title, cwd] of specs) {
      const workspace = await fake.workspaceRegistry.create(cwd, title)
      hostWorkspaces.set(title, { workspace, id: workspace.id, title, cwd })
    }
    async function hostSession(cwd, title, sessionId) {
      const created = await fake.sessionController.create({ cwd, agentPreset: 'standard', sessionId })
      await fake.sessionController.rename({ sessionId: created.sessionId, title })
      return created.sessionId
    }
    const ticketCwd = '/home/dev/proj/ticket-system'
    const memoryCwd = '/home/dev/proj/memory-manager'
    const sandboxCwd = '/home/dev/proj/sandbox-test'
    const sessCheng = await hostSession(ticketCwd, '阿程', 'sess_cheng')
    const sessWen = await hostSession(ticketCwd, '阿文', 'sess_wen')
    const sessCe = await hostSession(ticketCwd, '阿测', 'sess_ce')
    const sessMem = await hostSession(memoryCwd, '向量索引优化', 'sess_mem1')
    const sessTmp = await hostSession(sandboxCwd, '临时压测', 'sess_tmp')
    const sessOld = await hostSession(ticketCwd, '旧归档会话', 'sess_old_arch')
    const sessSub = await hostSession(ticketCwd + '/web', '子目录会话', 'sess_sub')
    for (const id of [sessCheng, sessWen, sessCe, sessOld]) await hostWorkspaces.get('ticket-system').workspace.attachSession(id)
    await hostWorkspaces.get('memory-manager').workspace.attachSession(sessMem)
    await hostWorkspaces.get('sandbox-test').workspace.attachSession(sessTmp)
    await fake.workspaceRegistry.archiveSession(sessOld)
    const now0 = clock.now()
    runtime.runtimeStorage.upsertExecutor({
      executorId: sessCe, driverId: 'dsh', title: '阿测', cwd: ticketCwd, mode: 'observe',
      sandboxMode: 'workspace-write', permissionPreset: null, createdBy: 'user',
      posTags: [], negTags: [], tags: [], profiledAt: null, lastObservedSeq: 0, model: null,
      archived: false, createdAt: now0, updatedAt: now0,
    })
    const resolveHostWorkspace = hint => {
      const entry = [...hostWorkspaces.values()].find(item => item.title === hint || item.id === hint || item.cwd === hint)
      return entry ? { workspaceId: entry.id, name: entry.title, driverId: 'dsh', cwd: entry.cwd } : null
    }
    const service = new SupervisorService({
      core: runtime, chat, hostSchedule: schedule, semanticGate: approveAll, timeZone: 'UTC', resolveHostWorkspace,
    })
    const outcome = await service.submit({
      tool: 'ria_chat_scope',
      ops: [{ action: 'takeover', targetType: 'workspaces', targets: ['ticket-system', 'memory-manager'] }],
    }, humanTurnSnapshot('接管 ticket-system 和 memory-manager 工作区'))
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    assert.equal(outcome.result.reconScheduled, true)
    await settle(runtime)

    const workspaces = storage.listWorkspaces()
    assert.equal(workspaces.length, 2, 'only the two requested workspaces may be registered')
    const ticketSystem = workspaces.find(workspace => workspace.cwd === ticketCwd)
    const memoryManager = workspaces.find(workspace => workspace.cwd === memoryCwd)
    assert.ok(ticketSystem)
    assert.ok(memoryManager)
    assert.ok(ticketSystem.activeProfileTicketId)
    assert.ok(memoryManager.activeProfileTicketId)
    assert.equal(workspaces.some(workspace => workspace.cwd === sandboxCwd), false)

    const executors = storage.listExecutors()
    const byId = new Map(executors.map(executor => [executor.executorId, executor]))
    assert.equal(byId.get(sessCheng)?.mode, 'dispatch')
    assert.equal(byId.get(sessWen)?.mode, 'dispatch')
    assert.equal(byId.get(sessCe)?.mode, 'dispatch', 'existing observe session upgrades to dispatch')
    assert.equal(byId.get(sessMem)?.mode, 'dispatch')
    assert.equal(byId.has(sessTmp), false, 'unrequested workspace session is untouched')
    assert.equal(byId.has(sessSub), false, 'subdirectory session is excluded by exact cwd')
    assert.equal(byId.has(sessOld), false, 'archived session is excluded')

    const inspectorTickets = storage.listTickets().filter(ticket => ticket.inspector)
    assert.equal(inspectorTickets.length, 2, 'one onboarding ticket per workspace')
    const inspectorWorkspace = fake.workspaceRegistry.getWorkspace(inspectorRoot)
    assert.ok(inspectorWorkspace, 'inspectorRoot must be registered as a workspace')
    assert.equal(inspectorWorkspace.title, 'Ria Inspectors')
    for (const ticket of inspectorTickets) {
      assert.equal(ticket.status, 'running')
      assert.equal(ticket.workspaceCwd, inspectorRoot)
      assert.ok(ticket.executorId)
      assert.equal(ticket.attempts.length, 1)
      assert.equal(ticket.attempts[0].executorId, ticket.executorId)
      assert.equal(fake.getSession(ticket.executorId)?.header.cwd, inspectorRoot)
      assert.ok(inspectorWorkspace.sessionIds.includes(ticket.executorId))
      const targetCwd = ticket.goal.split('\n')[0].split(' cwd=')[1]?.trim()
      const targetWorkspace = [...hostWorkspaces.values()].find(item => item.cwd === targetCwd)
      assert.ok(targetWorkspace)
      const expectedTitle = '摸底 · ' + targetWorkspace.title
      assert.equal(storage.getExecutor(ticket.executorId).title, expectedTitle)
      const titleEvent = fake.getSession(ticket.executorId).events.findLast(event => event.type === 'session/title')
      assert.equal(titleEvent?.data?.title, expectedTitle)
      for (const target of ['ticket-system', 'memory-manager']) {
        assert.equal(
          hostWorkspaces.get(target).workspace.attachCalls.includes(ticket.executorId),
          false,
          'inspector sessions must not pollute target workspaces',
        )
      }
    }

    for (const ticket of inspectorTickets) {
      const agent = fake.getAgent(ticket.executorId)
      assert.ok(agent)
      const targetCwd = /cwd=(\S+)/.exec(ticket.goal)?.[1]
      assert.ok(targetCwd)
      agent.wake()
      await runtime.drain()
      fake.finishTurn(ticket.executorId, {
        finalText: '```json\n' + JSON.stringify(reportFor(targetCwd)) + '\n```',
        stopReason: 'completed',
      })
      await settle(runtime)
    }

    const afterTicket = storage.getWorkspace(ticketSystem.workspaceId)
    const afterMemory = storage.getWorkspace(memoryManager.workspaceId)
    assert.equal(afterTicket.activeProfileTicketId, null)
    assert.notEqual(afterTicket.onboardedAt, null)
    assert.equal(afterTicket.onboardedHead, 'head-ticket-system-file')
    assert.match(afterTicket.overview, /工单服务/)
    assert.equal(afterMemory.activeProfileTicketId, null)
    assert.notEqual(afterMemory.onboardedAt, null)
    assert.equal(afterMemory.onboardedHead, 'head-memory-manager-file')
    assert.match(afterMemory.overview, /记忆管理/)
    assert.deepEqual(storage.getExecutor(sessCheng).tags, ['backend', 'api', 'state-machine'])
    assert.deepEqual(storage.getExecutor(sessWen).tags, ['docs', 'openapi'])
    assert.deepEqual(storage.getExecutor(sessCe).tags, ['testing', 'regression'])
    assert.deepEqual(storage.getExecutor(sessMem).tags, ['memory', 'vector-index'])
    for (const id of [sessCheng, sessWen, sessCe, sessMem]) assert.notEqual(storage.getExecutor(id).profiledAt, null)
    for (const ticket of inspectorTickets) {
      const finished = storage.getTicket(ticket.ticketId)
      assert.equal(finished.status, 'done')
      assert.notEqual(finished.inspectorCleanedAt, null)
      const executor = storage.getExecutor(ticket.executorId)
      assert.equal(executor.archived, true)
      assert.ok(fake.workspaceRegistry.archivedSessionIds.includes(ticket.executorId))
    }
    assert.equal(chat.alerts.length, 2)
    assert.ok(chat.alerts.some(alert => alert.message.includes('ticket-system') && alert.message.includes('工单服务')))
    assert.ok(chat.alerts.some(alert => alert.message.includes('memory-manager') && alert.message.includes('记忆管理')))
  } finally {
    try { runtime.dispose() } catch { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

async function runOrphanCleanup() {
  const root = makeRoot('case01-orphan-')
  const fake = new FakeDshHost({ autoRun: false })
  const driver = new DshSessionDriver(fake, { inspectorRoot: join(root, 'inspectors') })
  const registry = new ExecutorRegistry()
  registry.registerDriver(driver)
  const judge = new FakeJudgePort()
  const chat = new RecordingChatOutboundPort()
  const schedule = new FakeHostSchedulePort()
  const clock = new ManualClock(1000)
  const ids = new SequentialIds()
  const runtime = new CoreRuntime({
    riaRoot: root, registry, judge, chat, schedule, clock, ids, bootId: 'boot-orphan',
  })
  try {
    const cwd = '/home/dev/proj/orphan-target'
    const now = clock.now()
    runtime.storage.insertWorkspace({
      workspaceId: 'W-orphan', name: 'orphan-target', driverId: 'dsh', cwd, kind: 'project',
      activeProfileTicketId: null, onboardedAt: null, onboardedHead: null, overview: null, createdAt: now, updatedAt: now,
    })
    const ticket = await runtime.createTicket({
      ticketId: 'T-orphan-inspector', goal: '[RIA_ONBOARD] mode=full driver=dsh cwd=' + cwd,
      driverId: 'dsh', workspaceCwd: cwd, accessMode: 'read', inspector: true, origin: 'ria',
    })
    assert.ok(ticket)
    await runtime.drain()
    await runtime.dispatchTicket(ticket.ticketId)
    await settle(runtime)
    const blocked = runtime.storage.getTicket(ticket.ticketId)
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.blockerCode, 'environment_lost')
    const created = runtime.storage.listExecutors().filter(executor => executor.createdBy === 'ria')
    assert.equal(created.length, 1, 'a failed dispatch must leave exactly the created executor tracking row')
    assert.equal(created[0].archived, true, 'the newly created executor must be archived when dispatch immediately blocks')
    assert.ok(fake.workspaceRegistry.archivedSessionIds.includes(created[0].executorId))
  } finally {
    try { runtime.dispose() } catch { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

async function runLegacyTitleMigration() {
  const root = makeRoot('case01-title-')
  const fake = new FakeDshHost({ autoRun: false })
  const inspectorRoot = join(root, 'inspectors')
  const driver = new DshSessionDriver(fake, { inspectorRoot })
  const registry = new ExecutorRegistry()
  registry.registerDriver(driver)
  const clock = new ManualClock(5000)
  const runtime = new CoreRuntime({
    riaRoot: root, registry, judge: new FakeJudgePort(), chat: new RecordingChatOutboundPort(),
    schedule: new FakeHostSchedulePort(), clock, ids: new SequentialIds(), bootId: 'boot-title',
  })
  try {
    const now = clock.now()
    const sessions = []
    for (const [ticketId, title, goal] of [
      ['T-title-onboard', '[RIA_ONBOARD] mode=full driver=dsh cwd=/home/dev/proj/demo',
        '[RIA_ONBOARD] mode=full driver=dsh cwd=/home/dev/proj/demo\n\n- workspaceName: （未命名）'],
      ['T-title-audit', '[RIA_REFLECTION_AUDIT] forDate=2026-01-02 runId=r1',
        '[RIA_REFLECTION_AUDIT] forDate=2026-01-02 runId=r1'],
      ['T-title-custom', '我的巡检', '普通只读巡检'],
    ]) {
      const session = await driver.create({ cwd: inspectorRoot, title, inspector: true })
      runtime.storage.upsertExecutor({
        executorId: session.executorId,
        driverId: session.driverId,
        title: session.title,
        cwd: session.cwd,
        mode: 'observe',
        sandboxMode: 'read-only',
        permissionPreset: null,
        createdBy: 'ria',
        posTags: [],
        negTags: [],
        tags: [],
        profiledAt: null,
        lastObservedSeq: 0,
        model: null,
        archived: false,
        createdAt: now,
        updatedAt: now,
      })
      sessions.push({ ticketId, title, goal, executorId: session.executorId })
    }
    runtime.storage.commitTicketBatch({
      tickets: sessions.map(session => ({
        ticketId: session.ticketId,
        goal: session.goal,
        origin: 'ria',
        driverId: 'dsh',
        workspaceCwd: inspectorRoot,
        accessMode: 'read',
        inspector: true,
        status: 'running',
        executorId: session.executorId,
        attempts: [{
          attemptNo: 1,
          executorId: session.executorId,
          trigger: 'ria',
          startedAt: now,
          outcome: 'running',
        }],
        at: now,
      })),
    })
    const migrated = await migrateLegacyInspectorSessionTitles({
      storage: runtime.storage,
      registry,
      clock,
    })
    assert.deepEqual(
      migrated.sort(),
      [sessions[0].executorId, sessions[1].executorId].sort(),
    )
    assert.equal(runtime.storage.getExecutor(sessions[0].executorId).title, '摸底 · demo')
    assert.equal(runtime.storage.getExecutor(sessions[1].executorId).title, '定期反思 · 2026-01-02')
    assert.equal(runtime.storage.getExecutor(sessions[2].executorId).title, '我的巡检')
    const titleOf = executorId => fake.getSession(executorId).events.findLast(event => event.type === 'session/title')?.data?.title
    assert.equal(titleOf(sessions[0].executorId), '摸底 · demo')
    assert.equal(titleOf(sessions[1].executorId), '定期反思 · 2026-01-02')
    assert.deepEqual(
      await migrateLegacyInspectorSessionTitles({ storage: runtime.storage, registry, clock }),
      [],
    )
  } finally {
    try { runtime.dispose() } catch { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

async function runLegacyTitleReuse() {
  const root = makeRoot('case01-title-reuse-')
  const fake = new FakeDshHost({ autoRun: false })
  const inspectorRoot = join(root, 'inspectors')
  const driver = new DshSessionDriver(fake, { inspectorRoot })
  const registry = new ExecutorRegistry()
  registry.registerDriver(driver)
  const clock = new ManualClock(6000)
  const runtime = new CoreRuntime({
    riaRoot: root, registry, judge: new FakeJudgePort(), chat: new RecordingChatOutboundPort(),
    schedule: new FakeHostSchedulePort(), clock, ids: new SequentialIds(), bootId: 'boot-title-reuse',
  })
  try {
    const now = clock.now()
    const snapshot = await driver.create({
      cwd: inspectorRoot,
      title: '[RIA_ONBOARD] mode=full driver=dsh cwd=/home/dev/proj/demo',
      inspector: true,
    })
    runtime.storage.upsertExecutor({
      executorId: snapshot.executorId,
      driverId: 'dsh',
      title: snapshot.title,
      cwd: snapshot.cwd,
      mode: 'observe',
      sandboxMode: 'read-only',
      permissionPreset: null,
      createdBy: 'ria',
      posTags: [],
      negTags: [],
      tags: [],
      profiledAt: null,
      lastObservedSeq: 0,
      model: null,
      archived: false,
      createdAt: now,
      updatedAt: now,
    })
    const ticket = await runtime.createTicket({
      ticketId: 'T-title-reuse',
      goal: '[RIA_ONBOARD] mode=full driver=dsh cwd=/home/dev/proj/demo\n\n- workspaceName: （未命名）',
      origin: 'ria',
      driverId: 'dsh',
      workspaceCwd: inspectorRoot,
      accessMode: 'read',
      inspector: true,
      preferredExecutorId: snapshot.executorId,
    })
    assert.ok(ticket)
    await runtime.drain()
    await runtime.dispatchTicket(ticket.ticketId)
    await runtime.drain()
    assert.equal(runtime.storage.getExecutor(snapshot.executorId).title, '摸底 · demo')
    const titleEvent = fake.getSession(snapshot.executorId).events.findLast(event => event.type === 'session/title')
    assert.equal(titleEvent?.data?.title, '摸底 · demo')
  } finally {
    try { runtime.dispose() } catch { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

await runCase01()
await runOrphanCleanup()
await runLegacyTitleMigration()
await runLegacyTitleReuse()
console.log('35-case01-takeover ok')
