import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'
import { SimExecutorDriver } from '../support/sim-driver.ts'
import { appendDailyLog, readDailyLogsSync, utcDate } from '../../lib/storage/daily-logs.ts'
import { ReconManager, RECON_STEER_MARKER, RECON_FRESH_WINDOW_MS } from '../../lib/supervisor/runtime/recon-manager.ts'
import {
  InspectorAuditController,
  ReflectionScheduler,
  REFLECTION_SCHEDULE_MARKER,
  REFLECTION_TICKET_MARKER,
} from '../../lib/supervisor/inspector/audit-controller.ts'
import { ReflectionResultApplier } from '../../lib/supervisor/inspector/reflection-applier.ts'
import { createInspectorReadonlyTools } from '../../lib/supervisor/inspector/readonly-tools.ts'
import { inspectorSessionTitle, isLegacyInspectorSessionTitle } from '../../lib/supervisor/inspector/session-title.ts'

const harnesses = []

function fresh(options = {}) {
  const h = makeHarness(options)
  harnesses.push(h)
  return h
}

function makeRecon(h) {
  return new ReconManager({
    core: h.runtime,
    storage: h.storage,
    registry: h.registry,
    syncer: h.runtime.workspaceSyncer,
    clock: h.clock,
  })
}

function executorOfTicket(h, ticketId) {
  const ticket = h.storage.getTicket(ticketId)
  assert.ok(ticket, `ticket ${ticketId} should exist`)
  const attempt = ticket.attempts[ticket.attempts.length - 1]
  assert.ok(attempt, `ticket ${ticketId} should have an attempt`)
  return attempt.executorId
}

async function claimAndEnd(h, executorId, finalText, extra = {}) {
  const claimed = h.driver.claimNext(executorId, h.clock.now())
  assert.ok(claimed, `expected a queued message for ${executorId}`)
  await h.runtime.drain()
  h.clock.advance(10)
  h.driver.emitTurnEnd(executorId, { finalText, at: h.clock.now(), ...extra })
  await h.runtime.drain()
}

function seedCognition(h, options) {
  const {
    id,
    scope = 'global',
    kind = 'fact',
    source = 'inspector_audit',
    status = 'active',
    important = false,
    title,
    body,
    at = 1,
    reason = 'seed',
  } = options
  h.storage.commitCognitionBatch({
    cognitionEvents: [{
      cognitionId: id,
      type: 'cognition.created',
      payload: { scope, kind, status, important, title, body },
      source,
      reason,
      at,
    }],
  })
}

function setReflectionSettings(h, patch) {
  h.runtime.stateConfig.updateStateConfig(state => {
    const current = state.settings.reflection
    state.settings.reflection = {
      ...current,
      ...patch,
      audit: { ...current.audit, ...(patch.audit ?? {}) },
    }
    return state
  })
}

const getSettings = h => h.runtime.stateConfig.read().settings

function buildReflector(h) {
  const settings = () => getSettings(h)
  const applier = new ReflectionResultApplier({
    core: h.runtime,
    storage: h.storage,
    clock: h.clock,
    getSettings: settings,
    chat: h.chat,
  })
  const controller = new InspectorAuditController({
    core: h.runtime,
    storage: h.storage,
    clock: h.clock,
    ids: h.ids,
    getSettings: settings,
  })
  return { applier, controller, getSettings: settings }
}

function setAuditClock(h) {
  h.clock.set(Date.UTC(2026, 0, 2, 3, 0, 0))
}

try {
  // ---------------------------------------------------------------------------
  // 1. ReconManager + WorkspaceProfileSyncer: full onboarding writes back once.
  // ---------------------------------------------------------------------------
  {
    const h = fresh()
    const cwd = '/tmp/step2-c-recon-full'
    const seeded = seedWorkspaceAndExecutor(h, {
      cwd,
      executorId: 'exec-1',
      title: '主会话',
      posTags: ['review'],
      negTags: ['infra'],
      tags: ['existing'],
    })
    seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-unfollowed', title: '已取关', mode: 'unfollowed' })
    seedWorkspaceAndExecutor(h, { cwd: '/tmp/step2-c-other', executorId: 'exec-other', title: '别的工作区' })
    const projectScope = `project:${seeded.workspaceId}`
    seedCognition(h, {
      id: 'C-user-1',
      scope: 'global',
      kind: 'rule',
      source: 'user',
      important: true,
      title: 'User rule',
      body: 'never touch',
    })
    seedCognition(h, {
      id: 'C-proj-existing',
      scope: projectScope,
      source: 'inspector_onboard',
      title: '已有事实',
      body: 'existing',
    })

    const recon = makeRecon(h)
    const created = await recon.ensureWorkspaceRecon({ locator: { driverId: 'dsh', cwd } })
    assert.equal(created.action, 'created')
    assert.equal(created.decision, 'full')
    assert.ok(created.ticketId)
    const profileTicket = h.storage.getTicket(created.ticketId)
    assert.equal(profileTicket.inspector, true)
    assert.equal(profileTicket.accessMode, 'read')
    assert.equal(profileTicket.driverId, 'dsh')
    assert.match(profileTicket.goal, /\[RIA_ONBOARD\] mode=full/)
    assert.match(profileTicket.goal, /exec-1/)
    assert.match(profileTicket.goal, /ria_inspector_storage_read/)
    assert.match(profileTicket.goal, /ria_inspector_list_sessions/)
    assert.doesNotMatch(profileTicket.goal, /ria_session_list/)
    assert.doesNotMatch(profileTicket.goal, /ria_session_events/)
    assert.match(profileTicket.goal, /本机驱动/)
    assert.equal(h.storage.getWorkspace(seeded.workspaceId).activeProfileTicketId, created.ticketId)

    const inspectorExecutorId = executorOfTicket(h, created.ticketId)
    assert.equal(h.storage.getExecutor(inspectorExecutorId).title, '摸底 · ' + seeded.workspaceId)
    const report = {
      overview: 'STRUCTURED-OVERVIEW',
      onboardedHead: 'sim-head-0',
      sessionTags: {
        'exec-1': ['backend', 'node'],
        'exec-unfollowed': ['ghost'],
        'exec-other': ['other'],
        'missing-executor': ['none'],
      },
      cognitions: [
        { kind: 'fact', title: '构建命令', body: 'npm test' },
        { kind: 'fact', title: '已有事实', body: 'must be deduped' },
        { kind: 'rule', title: '新规范', body: '不要改共享配置' },
      ],
    }
    await claimAndEnd(h, inspectorExecutorId, '```json\n' + JSON.stringify(report) + '\n```')

    const ws = h.storage.getWorkspace(seeded.workspaceId)
    assert.equal(ws.activeProfileTicketId, null)
    assert.equal(ws.onboardedHead, 'sim-head-0')
    assert.equal(ws.overview, 'STRUCTURED-OVERVIEW')
    assert.notEqual(ws.onboardedAt, null)
    const exec1 = h.storage.getExecutor('exec-1')
    assert.deepEqual(exec1.tags, ['backend', 'node'])
    assert.deepEqual(exec1.posTags, ['review'])
    assert.deepEqual(exec1.negTags, ['infra'])
    assert.notEqual(exec1.profiledAt, null)
    const unfollowed = h.storage.getExecutor('exec-unfollowed')
    assert.deepEqual(unfollowed.tags, [])
    assert.equal(unfollowed.profiledAt, null)
    assert.deepEqual(h.storage.getExecutor('exec-other').tags, [])

    const userCognition = h.storage.getCognition('C-user-1')
    assert.equal(userCognition.source, 'user')
    assert.equal(userCognition.important, true)
    assert.equal(userCognition.title, 'User rule')
    const projectCognitions = h.storage.listCognitions().filter(c => c.scope === projectScope && c.status === 'active')
    assert.equal(projectCognitions.filter(c => c.title === '已有事实').length, 1)
    const createdCognitions = projectCognitions.filter(c => c.source === 'inspector_onboard' && c.title !== '已有事实')
    assert.equal(createdCognitions.length, 2)
    for (const cognition of createdCognitions) {
      assert.equal(cognition.status, 'active')
      assert.equal(cognition.important, false)
      const events = h.storage.listCognitionEvents(cognition.cognitionId)
      assert.equal(events[0].source, 'inspector_onboard')
      assert.equal(events[0].sourceRef, created.ticketId)
      assert.equal(events[0].reason, '工作区摸底沉淀')
    }

    assert.equal(h.chat.alerts.length, 1)
    const brief = h.chat.alerts[0].message
    assert.match(brief, /接管摸底简报/)
    assert.match(brief, /STRUCTURED-OVERVIEW/)
    assert.match(brief, /exec-1/)
    assert.match(brief, /backend/)
    const doneTicket = h.storage.getTicket(created.ticketId)
    assert.equal(doneTicket.status, 'done')
    assert.notEqual(doneTicket.inspectorCleanedAt, null)
    assert.ok(h.driver.archivedCalls.includes(inspectorExecutorId))
    // Second sync/ensure is idempotent and never rewrites the finished workspace.
    const wsBefore = h.storage.getWorkspace(seeded.workspaceId)
    const skipped = await recon.ensureWorkspaceRecon({ locator: { driverId: 'dsh', cwd } })
    assert.equal(skipped.action, 'skipped')
    assert.equal(skipped.decision, 'skip')
    assert.equal(skipped.ticketId, null)
    const wsAfter = h.storage.getWorkspace(seeded.workspaceId)
    assert.equal(wsAfter.updatedAt, wsBefore.updatedAt)
    assert.equal(wsAfter.overview, 'STRUCTURED-OVERVIEW')
    assert.equal(h.chat.alerts.length, 1)
  }

  // ---------------------------------------------------------------------------
  // 2. sessions_only and stale-head full decisions.
  // ---------------------------------------------------------------------------
  {
    const h = fresh()
    const cwd = '/tmp/step2-c-sessions-only'
    const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-a' })
    const ws0 = h.storage.getWorkspace(seeded.workspaceId)
    h.storage.updateWorkspace({ ...ws0, onboardedAt: h.clock.now(), onboardedHead: 'sim-head-0', overview: 'EXISTING' })
    h.storage.updateExecutorTags({ executorId: 'exec-a', tags: ['old'], profiledAt: h.clock.now() }, h.clock.now())
    seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-b', title: 'new session' })
    const recon = makeRecon(h)
    const res = await recon.ensureWorkspaceRecon({ locator: { driverId: 'dsh', cwd } })
    assert.equal(res.action, 'created')
    assert.equal(res.decision, 'sessions_only')
    const ticket = h.storage.getTicket(res.ticketId)
    assert.match(ticket.goal, /mode=sessions_only/)
    assert.match(ticket.goal, /exec-b/)
    assert.match(ticket.goal, /ria_inspector_list_sessions/)
    assert.doesNotMatch(ticket.goal, /ria_session_list/)
    assert.doesNotMatch(ticket.goal, /本机驱动（/)
    assert.match(ticket.goal, /不要触碰本地 FS/)
    const sessionsExecutorId = executorOfTicket(h, res.ticketId)
    assert.equal(h.storage.getExecutor(sessionsExecutorId).title, '会话画像 · ' + seeded.workspaceId)
  }
  {
    const h = fresh()
    const cwd = '/tmp/step2-c-stale-head'
    const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-stale' })
    const ws0 = h.storage.getWorkspace(seeded.workspaceId)
    h.storage.updateWorkspace({ ...ws0, onboardedAt: h.clock.now(), onboardedHead: 'old-head', overview: 'OLD' })
    h.storage.updateExecutorTags({ executorId: 'exec-stale', tags: ['old'], profiledAt: h.clock.now() }, h.clock.now())
    const recon = makeRecon(h)
    const res = await recon.ensureWorkspaceRecon({ locator: { driverId: 'dsh', cwd } })
    assert.equal(res.action, 'created')
    assert.equal(res.decision, 'full')
    assert.match(h.storage.getTicket(res.ticketId).goal, /当前探测到的 Git HEAD: sim-head-0/)
  }
  {
    const h = fresh()
    const cwd = '/tmp/step2-c-time-window'
    h.driver.probeWorkspaceHead = async () => null
    const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-w' })
    const ws0 = h.storage.getWorkspace(seeded.workspaceId)
    h.storage.updateWorkspace({
      ...ws0,
      onboardedAt: h.clock.now() - (RECON_FRESH_WINDOW_MS + 1),
      onboardedHead: null,
      overview: 'OLD',
    })
    h.storage.updateExecutorTags({ executorId: 'exec-w', tags: ['old'], profiledAt: h.clock.now() }, h.clock.now())
    const recon = makeRecon(h)
    const res = await recon.ensureWorkspaceRecon({ locator: { driverId: 'dsh', cwd } })
    assert.equal(res.action, 'created')
    assert.equal(res.decision, 'full')
  }

  // ---------------------------------------------------------------------------
  // 3. Incremental steer on an active profile ticket and pause handling.
  // ---------------------------------------------------------------------------
  {
    const h = fresh()
    const cwd = '/tmp/step2-c-steer'
    seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-s1' })
    const recon = makeRecon(h)
    const first = await recon.ensureWorkspaceRecon({ locator: { driverId: 'dsh', cwd } })
    assert.equal(first.action, 'created')
    const inspectorExecutorId = executorOfTicket(h, first.ticketId)
    seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-s2' })
    const second = await recon.ensureWorkspaceRecon({ locator: { driverId: 'dsh', cwd }, sessionIds: ['exec-s2'] })
    assert.equal(second.action, 'steered')
    assert.equal(second.ticketId, first.ticketId)
    const steeredEvents = h.storage.listTicketEvents(first.ticketId).filter(event => event.type === 'ticket.steered')
    assert.equal(steeredEvents.length, 1)
    const session = h.driver.getSession(inspectorExecutorId)
    assert.ok(session.inbox.some(message => message.origin === 'ria_steer' && message.text.includes(RECON_STEER_MARKER)))
  }
  {
    const h = fresh()
    const cwd = '/tmp/step2-c-paused'
    const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-p' })
    const recon = makeRecon(h)
    const first = await recon.ensureWorkspaceRecon({ locator: { driverId: 'dsh', cwd } })
    assert.equal(first.action, 'created')
    assert.equal(h.storage.getTicket(first.ticketId).status, 'running')
    const pausedResult = await h.runtime.stopTickets({
      mode: 'pause',
      scope: 'ticket',
      ticketIds: [first.ticketId],
      includeQueued: false,
      reason: '紧急全停',
    })
    assert.ok(pausedResult.stoppedTicketIds.includes(first.ticketId))
    await h.runtime.drain()
    const blocked = h.storage.getTicket(first.ticketId)
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.blockerCode, 'user_paused')
    assert.equal(h.storage.getWorkspace(seeded.workspaceId).activeProfileTicketId, first.ticketId)
    const inspectorExecutorId = executorOfTicket(h, first.ticketId)
    const inboxBefore = h.driver.getSession(inspectorExecutorId).inbox.length
    const eventsBefore = h.storage.listTicketEvents(first.ticketId).length
    const again = await recon.ensureWorkspaceRecon({
      locator: { driverId: 'dsh', cwd },
      sessionIds: ['exec-p'],
    })
    assert.equal(again.action, 'paused')
    assert.equal(again.ticketId, first.ticketId)
    assert.match(again.message, /暂停/)
    assert.equal(h.storage.listTicketEvents(first.ticketId).length, eventsBefore)
    assert.equal(h.driver.getSession(inspectorExecutorId).inbox.length, inboxBefore)
  }

  // ---------------------------------------------------------------------------
  // 4. Non-local / unsupported drivers use transcript profiling, never local FS.
  // ---------------------------------------------------------------------------
  {
    const h = fresh({ driverId: 'acp:remote' })
    h.registry.registerDriver(new SimExecutorDriver({ driverId: 'dsh' }))
    await h.runtime.drain()
    const cwd = '/remote/repo'
    const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'acp:remote:seed-1' })
    let probeCalled = false
    h.driver.probeWorkspaceHead = async () => { probeCalled = true; return 'remote-head' }
    const recon = makeRecon(h)
    const res = await recon.ensureWorkspaceRecon({ locator: { driverId: 'acp:remote', cwd } })
    assert.equal(res.action, 'created')
    assert.equal(res.decision, 'degraded_transcript')
    assert.equal(probeCalled, false, 'unsupported read-only drivers must not probe heads or local FS')
    const ticket = h.storage.getTicket(res.ticketId)
    assert.equal(ticket.driverId, 'dsh')
    assert.equal(ticket.workspaceCwd, join(h.storage.riaRoot, 'inspectors'), 'degraded local inspector must anchor at riaRoot/inspectors, never a remote path')
    assert.equal(ticket.inspector, true)
    assert.match(ticket.goal, /mode=degraded_transcript/)
    assert.match(ticket.goal, /禁止使用 read \/ glob \/ grep \/ bash/)
    assert.match(ticket.goal, /严禁触碰 Master 本地 FS/)
    assert.match(ticket.goal, /ria_session_list/)
    assert.match(ticket.goal, /ria_inspector_storage_read/)
    assert.doesNotMatch(ticket.goal, /ria_inspector_diagnose/)
    assert.doesNotMatch(ticket.goal, /本机驱动（/)
    const localInspectors = h.storage.listExecutors().filter(executor => executor.driverId === 'dsh')
    assert.equal(localInspectors.length, 1)
    assert.equal(localInspectors[0].mode, 'observe')
    assert.equal(localInspectors[0].cwd, join(h.storage.riaRoot, 'inspectors'))
    assert.equal(localInspectors[0].title, '降级摸底 · ' + seeded.workspaceId)
    assert.equal(ticket.attempts.at(-1).executorId, localInspectors[0].executorId)
    assert.equal(h.storage.getWorkspace(seeded.workspaceId).activeProfileTicketId, res.ticketId)
    // Verify settling the riaRoot-anchored degraded inspector writes back to the bound ACP workspace.
    const dshDriver = h.registry.getDriver('dsh')
    dshDriver.claimNext(localInspectors[0].executorId, h.clock.now())
    await h.runtime.drain()
    h.clock.advance(50)
    dshDriver.emitTurnEnd(localInspectors[0].executorId, {
      finalText: '```json\n{"overview":"ACP session transcript overview","sessionTags":{"acp:remote:seed-1":["remote-work"]}}\n```',
      at: h.clock.now(),
    })
    await h.runtime.drain()
    const updatedAcpWorkspace = h.storage.getWorkspace(seeded.workspaceId)
    assert.equal(updatedAcpWorkspace.activeProfileTicketId, null)
    assert.equal(updatedAcpWorkspace.overview, 'ACP session transcript overview')
    assert.deepEqual(h.storage.getExecutor('acp:remote:seed-1').tags, ['remote-work'])
  }
  {
    const h = fresh({ driverId: 'dsh:remote', capabilities: { supportsReadOnlyInspector: true } })
    const cwd = '/remote/dsh-repo'
    seedWorkspaceAndExecutor(h, { cwd, executorId: 'dsh:remote:seed-1' })
    const recon = makeRecon(h)
    const res = await recon.ensureWorkspaceRecon({ locator: { driverId: 'dsh:remote', cwd } })
    assert.equal(res.action, 'created')
    assert.equal(res.decision, 'full')
    const ticket = h.storage.getTicket(res.ticketId)
    assert.match(ticket.goal, /严禁访问 Master 本机文件系统/)
    assert.doesNotMatch(ticket.goal, /本机驱动（/)
  }

  // ---------------------------------------------------------------------------
  // 5. All-unfollowed workspace completes silently without a brief.
  // ---------------------------------------------------------------------------
  {
    const h = fresh()
    const cwd = '/tmp/step2-c-silent'
    const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-u', mode: 'unfollowed' })
    const recon = makeRecon(h)
    const res = await recon.ensureWorkspaceRecon({ locator: { driverId: 'dsh', cwd } })
    assert.equal(res.action, 'created')
    const inspectorExecutorId = executorOfTicket(h, res.ticketId)
    await claimAndEnd(h, inspectorExecutorId, JSON.stringify({
      overview: 'SILENT-OVERVIEW',
      sessionTags: { 'exec-u': ['no'] },
      cognitions: [],
    }))
    const ws = h.storage.getWorkspace(seeded.workspaceId)
    assert.equal(ws.overview, 'SILENT-OVERVIEW')
    assert.equal(ws.activeProfileTicketId, null)
    assert.deepEqual(h.storage.getExecutor('exec-u').tags, [])
    assert.equal(h.chat.alerts.length, 0, 'all-unfollowed workspace must stay silent')
  }

  // ---------------------------------------------------------------------------
  // 6. AuditController + ReflectionResultApplier full policy landing.
  // ---------------------------------------------------------------------------
  {
    const h = fresh()
    setAuditClock(h)
    setReflectionSettings(h, {
      enabled: true,
      cadence: 'daily',
      time: '09:30',
      weekday: 1,
      audit: {
        experiences: 'review',
        cognitionMaintenance: 'auto_non_user',
        checkSystemHealth: true,
        includeDevSuggestions: true,
        notifyChat: 'always',
        archiveReport: true,
      },
    })
    // Workspace at riaRoot must never be bound by the reflection ticket guard.
    const rootWorkspace = seedWorkspaceAndExecutor(h, { cwd: h.root, executorId: 'exec-audit' })
    h.storage.updateExecutorTags({
      executorId: 'exec-audit',
      posTags: ['keep-pos'],
      negTags: ['keep-neg'],
      tags: ['keep-tag'],
    }, 5)
    seedCognition(h, { id: 'C-user-1', scope: 'global', source: 'user', important: true, title: '用户重要规则', body: '不要改动' })
    seedCognition(h, { id: 'C-auto-retire', scope: 'project:ws-1', title: '自动旧条目', body: 'old' })
    seedCognition(h, { id: 'C-auto-merge-target', scope: 'project:ws-1', title: '目标条目', body: 'target body' })
    seedCognition(h, { id: 'C-auto-merge-src', scope: 'project:ws-1', title: '来源条目', body: 'source body' })
    seedCognition(h, { id: 'C-health', scope: 'global', title: '健康条目', body: 'intact' })
    seedCognition(h, { id: 'C-auto-important', scope: 'global', title: '被标记重要', body: 'guard me' })
    seedCognition(h, { id: 'C-pos-guard', scope: 'global', title: '标签护栏', body: 'guard tags' })
    // Corrupt two projections directly: one for health detection, one to mark a non-user entry important.
    h.storage.db.prepare('UPDATE cognitions SET body = ? WHERE cognition_id = ?').run('TAMPERED', 'C-health')
    h.storage.db.prepare('UPDATE cognitions SET important = 1 WHERE cognition_id = ?').run('C-auto-important')
    assert.equal(h.storage.verifyLogProjections(), false)

    const { applier, controller } = buildReflector(h)
    const started = await controller.startAudit({ forDate: '2026-01-02' })
    assert.equal(started.started, true)
    assert.ok(started.runId)
    assert.ok(started.ticketId)
    const run0 = h.storage.getReflectionRun(started.runId)
    assert.equal(run0.status, 'running')
    assert.equal(run0.ticketId, started.ticketId)
    const auditTicket = h.storage.getTicket(started.ticketId)
    assert.equal(auditTicket.inspector, true)
    assert.equal(auditTicket.accessMode, 'read')
    assert.equal(auditTicket.workspaceCwd, join(h.root, 'inspectors'))
    assert.equal(auditTicket.driverId, 'dsh')
    assert.match(auditTicket.goal, new RegExp(REFLECTION_TICKET_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.match(auditTicket.goal, /forDate=2026-01-02/)
    assert.match(auditTicket.goal, /ria_inspector_storage_read/)
    assert.match(auditTicket.goal, /ria_inspector_list_sessions/)
    assert.doesNotMatch(auditTicket.goal, /ria_session_list/)
    assert.doesNotMatch(auditTicket.goal, /ria_session_events/)

    const auditInspectorId = executorOfTicket(h, started.ticketId)
    assert.equal(h.storage.getExecutor(auditInspectorId).title, '定期反思 · 2026-01-02')
    const report = {
      summary: '本次反思总结',
      healthFindings: [{ title: '发现一', detail: '证据一', severity: 'high' }],
      experiences: [{
        scope: 'global',
        kind: 'experience',
        title: '经验一',
        body: '经验内容',
        reason: '反复失败',
      }],
      cognitionActions: [
        { action: 'retire', cognitionId: 'C-auto-retire', reason: '过时' },
        {
          action: 'merge',
          targetCognitionId: 'C-auto-merge-target',
          sourceCognitionIds: ['C-auto-merge-src'],
          title: '合并标题',
          body: '合并内容',
          reason: '重复',
        },
        { action: 'retire', cognitionId: 'C-user-1', reason: '想删用户规则' },
        { action: 'merge', targetCognitionId: 'C-user-1', sourceCognitionIds: ['C-pos-guard'], reason: '想并入用户规则' },
        { action: 'retire', cognitionId: 'C-auto-important', reason: '想删重要', important: true },
        { action: 'retire', cognitionId: 'C-pos-guard', posTags: ['hack'], reason: '想改标签' },
      ],
      devSuggestions: ['建议一'],
      markdownReport: '# 完整反思\n详细内容',
    }
    const alertsBefore = h.chat.alerts.length
    await claimAndEnd(h, auditInspectorId, JSON.stringify(report))

    const run = h.storage.getReflectionRun(started.runId)
    assert.equal(run.status, 'completed')
    assert.equal(run.error, null)
    assert.notEqual(run.finishedAt, null)
    const experience = h.storage.listCognitions().find(cognition => cognition.title === '经验一')
    assert.ok(experience)
    assert.equal(experience.status, 'pending_review')
    assert.equal(experience.source, 'inspector_audit')
    assert.equal(experience.important, false)
    const experienceEvent = h.storage.listCognitionEvents(experience.cognitionId)[0]
    assert.equal(experienceEvent.sourceRef, `${started.ticketId} / audit:${started.runId}`)
    assert.ok(experienceEvent.reason.length > 0)

    assert.equal(h.storage.getCognition('C-auto-retire').status, 'retired')
    const merged = h.storage.getCognition('C-auto-merge-target')
    assert.equal(merged.title, '合并标题')
    assert.equal(merged.body, '合并内容')
    assert.equal(merged.status, 'active')
    const mergedSource = h.storage.getCognition('C-auto-merge-src')
    assert.equal(mergedSource.status, 'retired')
    assert.equal(mergedSource.replacedBy, 'C-auto-merge-target')
    const userCognition = h.storage.getCognition('C-user-1')
    assert.equal(userCognition.status, 'active')
    assert.equal(userCognition.title, '用户重要规则')
    assert.equal(userCognition.important, true)
    assert.equal(h.storage.getCognition('C-auto-important').status, 'active')
    assert.equal(h.storage.getCognition('C-auto-important').important, true)
    assert.equal(h.storage.getCognition('C-pos-guard').status, 'active')
    const execAudit = h.storage.getExecutor('exec-audit')
    assert.deepEqual(execAudit.posTags, ['keep-pos'])
    assert.deepEqual(execAudit.negTags, ['keep-neg'])
    assert.deepEqual(execAudit.tags, ['keep-tag'])

    const auditLogs = readDailyLogsSync(h.root, 'audit', utcDate(h.clock.now()))
    const guardLogs = auditLogs.filter(entry => entry.event === 'reflection.guard_blocked')
    assert.ok(guardLogs.length >= 4)
    assert.ok(guardLogs.some(entry => entry.cognitionId === 'C-user-1'))
    assert.ok(guardLogs.some(entry => entry.cognitionId === 'C-auto-important'))
    assert.ok(guardLogs.some(entry => Array.isArray(entry.forbiddenFields) && entry.forbiddenFields.includes('posTags')))

    assert.equal(h.storage.verifyLogProjections(), false)
    assert.equal(h.storage.getCognition('C-health').body, 'TAMPERED', 'broken projection must not be silently rebuilt')

    const archivedPath = join(h.root, 'reflections', '2026-01-02.md')
    assert.equal(existsSync(archivedPath), true)
    const markdown = readFileSync(archivedPath, 'utf8')
    assert.match(markdown, /日志投影一致性核验失败/)
    assert.match(markdown, /发现一/)
    assert.match(markdown, /经验一/)
    assert.match(markdown, /# 完整反思/)
    assert.ok(h.chat.alerts.length > alertsBefore)
    const brief = h.chat.alerts[h.chat.alerts.length - 1].message
    assert.match(brief, /定期反思简报/)
    assert.match(brief, /日志投影一致性核验失败/)
    assert.match(brief, /经验一/)
    assert.match(brief, /护栏拦截/)
    assert.match(brief, /完整报告/)

    const cleanedTicket = h.storage.getTicket(started.ticketId)
    assert.notEqual(cleanedTicket.inspectorCleanedAt, null)
    assert.ok(h.driver.archivedCalls.includes(auditInspectorId))
    const rootWorkspaceAfter = h.storage.getWorkspace(rootWorkspace.workspaceId)
    assert.equal(rootWorkspaceAfter.activeProfileTicketId, null)
    assert.equal(rootWorkspaceAfter.overview, null)
    assert.equal(rootWorkspaceAfter.onboardedAt, null)

    // Same-date rerun is blocked once completed; concurrent same-date triggers start only one.
    const duplicateCompleted = await controller.startAudit({ forDate: '2026-01-02' })
    assert.equal(duplicateCompleted.started, false)
    assert.equal(duplicateCompleted.reason, 'already_completed')
    const [raceA, raceB] = await Promise.all([
      controller.startAudit({ forDate: '2026-01-03' }),
      controller.startAudit({ forDate: '2026-01-03' }),
    ])
    assert.equal([raceA, raceB].filter(result => result.started).length, 1)
    assert.equal([raceA, raceB].filter(result => !result.started && result.reason === 'already_running').length, 1)
    applier.dispose()
  }

  // ---------------------------------------------------------------------------
  // 7. Terminal outcomes: failed/cancelled finalize runs, blocked stays open.
  // ---------------------------------------------------------------------------
  {
    const h = fresh()
    setAuditClock(h)
    setReflectionSettings(h, { audit: { notifyChat: 'always' } })
    const { applier, controller } = buildReflector(h)
    const alertsBefore = h.chat.alerts.length
    const failedStart = await controller.startAudit({ forDate: '2026-02-01' })
    const failedExecutor = executorOfTicket(h, failedStart.ticketId)
    h.judge.verdicts.push({ kind: 'failed', error: 'inspector crashed' })
    await claimAndEnd(h, failedExecutor, 'boom')
    const failedRun = h.storage.getReflectionRun(failedStart.runId)
    assert.equal(failedRun.status, 'failed')
    assert.equal(failedRun.error, 'inspector crashed')
    assert.notEqual(failedRun.finishedAt, null)
    assert.ok(h.chat.alerts.length > alertsBefore)
    assert.match(h.chat.alerts[h.chat.alerts.length - 1].message, /未完成|失败/)
    assert.notEqual(h.storage.getTicket(failedStart.ticketId).inspectorCleanedAt, null)
    assert.ok(h.driver.archivedCalls.includes(failedExecutor))

    const cancelledStart = await controller.startAudit({ forDate: '2026-02-02' })
    const cancelledExecutor = executorOfTicket(h, cancelledStart.ticketId)
    const cancelled = await h.runtime.stopTickets({
      mode: 'cancel',
      scope: 'ticket',
      ticketIds: [cancelledStart.ticketId],
      reason: 'user_cancelled',
    })
    assert.ok(cancelled.stoppedTicketIds.includes(cancelledStart.ticketId))
    await h.runtime.drain()
    const cancelledRun = h.storage.getReflectionRun(cancelledStart.runId)
    assert.equal(cancelledRun.status, 'failed')
    assert.notEqual(cancelledRun.finishedAt, null)
    assert.ok(cancelledRun.error !== null && cancelledRun.error.length > 0)
    assert.notEqual(h.storage.getTicket(cancelledStart.ticketId).inspectorCleanedAt, null)
    assert.ok(h.driver.archivedCalls.includes(cancelledExecutor))

    const pausedStart = await controller.startAudit({ forDate: '2026-02-03' })
    const alertsBeforePause = h.chat.alerts.length
    const paused = await h.runtime.stopTickets({
      mode: 'pause',
      scope: 'ticket',
      ticketIds: [pausedStart.ticketId],
      includeQueued: false,
      reason: '紧急全停',
    })
    assert.ok(paused.stoppedTicketIds.includes(pausedStart.ticketId))
    await h.runtime.drain()
    const pausedRun = h.storage.getReflectionRun(pausedStart.runId)
    assert.equal(pausedRun.status, 'running')
    assert.equal(pausedRun.finishedAt, null)
    assert.equal(h.chat.alerts.length, alertsBeforePause)
    assert.equal(h.storage.getTicket(pausedStart.ticketId).inspectorCleanedAt, null)
    applier.dispose()
  }

  // ---------------------------------------------------------------------------
  // 7b. Audit ticket creation failure finalizes the reservation and can be retried.
  // ---------------------------------------------------------------------------
  {
    const h = fresh()
    setAuditClock(h)
    setReflectionSettings(h, { audit: { notifyChat: 'always' } })
    const { applier, controller } = buildReflector(h)
    const originalSubmit = h.runtime.submitTicketBatch.bind(h.runtime)
    h.runtime.submitTicketBatch = async () => { throw new Error('audit ticket commit failed') }
    let failedStart
    try {
      failedStart = await controller.startAudit({ forDate: '2026-02-05' })
    } finally {
      h.runtime.submitTicketBatch = originalSubmit
    }
    assert.equal(failedStart.started, false)
    assert.equal(failedStart.reason, 'creation_failed')
    assert.match(failedStart.error, /audit ticket commit failed/)
    const failedRun = h.storage.getReflectionRun(failedStart.runId)
    assert.equal(failedRun.status, 'failed')
    assert.equal(failedRun.ticketId, null)
    assert.notEqual(failedRun.finishedAt, null)
    assert.equal(h.storage.listTickets().some(ticket => ticket.ticketId === failedStart.ticketId), false)
    const retried = await controller.startAudit({ forDate: '2026-02-05', force: true })
    assert.equal(retried.started, true, JSON.stringify(retried))
    const retriedRun = h.storage.getReflectionRun(retried.runId)
    assert.equal(retriedRun.status, 'running')
    assert.equal(retriedRun.ticketId, retried.ticketId)
    assert.ok(h.storage.getTicket(retried.ticketId))
    assert.equal(h.storage.getReflectionRun(failedStart.runId).status, 'failed')
    applier.dispose()
  }

  // ---------------------------------------------------------------------------
  // 8. experiences auto dedupe + cognitionMaintenance suggest + on_findings.
  // ---------------------------------------------------------------------------
  {
    const h = fresh()
    setAuditClock(h)
    setReflectionSettings(h, {
      audit: {
        experiences: 'auto',
        cognitionMaintenance: 'suggest',
        checkSystemHealth: true,
        includeDevSuggestions: true,
        notifyChat: 'on_findings',
        archiveReport: false,
      },
    })
    seedCognition(h, { id: 'C-existing-exp', scope: 'global', title: '经验一', body: 'existing body' })
    seedCognition(h, { id: 'C-suggest-target', scope: 'global', title: '待清理认知', body: 'stale' })
    const { applier, controller } = buildReflector(h)
    const first = await controller.startAudit({ forDate: '2026-03-01' })
    const firstExec = executorOfTicket(h, first.ticketId)
    const report = {
      summary: '有发现',
      healthFindings: [],
      experiences: [
        { scope: 'global', kind: 'experience', title: '经验一', body: 'duplicate body' },
        { scope: 'global', kind: 'experience', title: '新经验', body: '新内容', reason: '新缘由' },
      ],
      cognitionActions: [{ action: 'retire', cognitionId: 'C-suggest-target', reason: '过时' }],
      devSuggestions: ['建议保留'],
    }
    await claimAndEnd(h, firstExec, JSON.stringify(report))
    assert.equal(h.storage.getReflectionRun(first.runId).status, 'completed')
    const sameTitle = h.storage.listCognitions().filter(cognition => cognition.title === '经验一')
    assert.equal(sameTitle.length, 1)
    assert.equal(sameTitle[0].cognitionId, 'C-existing-exp')
    assert.equal(sameTitle[0].body, 'existing body')
    const newExperience = h.storage.listCognitions().find(cognition => cognition.title === '新经验')
    assert.ok(newExperience)
    assert.equal(newExperience.status, 'active')
    assert.equal(newExperience.source, 'inspector_audit')
    assert.equal(newExperience.important, false)
    assert.equal(h.storage.getCognition('C-suggest-target').status, 'active')
    assert.equal(h.storage.listCognitionEvents('C-suggest-target').length, 1)
    assert.equal(h.chat.alerts.length, 1)
    assert.match(h.chat.alerts[0].message, /记忆维护建议/)
    assert.equal(existsSync(join(h.root, 'reflections', '2026-03-01.md')), false)

    const second = await controller.startAudit({ forDate: '2026-03-02' })
    const secondExec = executorOfTicket(h, second.ticketId)
    await claimAndEnd(h, secondExec, JSON.stringify({
      summary: '一切平静',
      healthFindings: [],
      experiences: [],
      cognitionActions: [],
      devSuggestions: [],
    }))
    assert.equal(h.storage.getReflectionRun(second.runId).status, 'completed')
    assert.equal(h.chat.alerts.length, 1, 'on_findings must stay silent when there are no findings')
    applier.dispose()
  }

  // ---------------------------------------------------------------------------
  // 9. experiences off + maintenance off + notifyChat never.
  // ---------------------------------------------------------------------------
  {
    const h = fresh()
    setAuditClock(h)
    setReflectionSettings(h, {
      audit: {
        experiences: 'off',
        cognitionMaintenance: 'off',
        checkSystemHealth: false,
        includeDevSuggestions: false,
        notifyChat: 'never',
        archiveReport: false,
      },
    })
    seedCognition(h, { id: 'C-off-target', scope: 'global', title: '保持不变', body: 'body' })
    const { applier, controller } = buildReflector(h)
    const cognitionCountBefore = h.storage.listCognitions().length
    const started = await controller.startAudit({ forDate: '2026-03-10' })
    const ide = executorOfTicket(h, started.ticketId)
    await claimAndEnd(h, ide, JSON.stringify({
      summary: '全部关闭',
      healthFindings: [{ title: '不应推送的发现' }],
      experiences: [{ scope: 'global', kind: 'experience', title: '不应写入', body: 'body' }],
      cognitionActions: [{ action: 'retire', cognitionId: 'C-off-target', reason: '不应执行' }],
      devSuggestions: ['不应展示'],
    }))
    assert.equal(h.storage.getReflectionRun(started.runId).status, 'completed')
    assert.equal(h.storage.listCognitions().length, cognitionCountBefore)
    assert.equal(h.storage.getCognition('C-off-target').status, 'active')
    assert.equal(h.chat.alerts.length, 0)
    assert.equal(existsSync(join(h.root, 'reflections', '2026-03-10.md')), false)
    applier.dispose()
  }

  // ---------------------------------------------------------------------------
  // 10. Invalid report JSON / shape fails closed while inspector still cleans up.
  // ---------------------------------------------------------------------------
  {
    const h = fresh()
    setAuditClock(h)
    setReflectionSettings(h, { audit: { notifyChat: 'always' } })
    const { applier, controller } = buildReflector(h)
    const badJson = await controller.startAudit({ forDate: '2026-04-01' })
    const badJsonExec = executorOfTicket(h, badJson.ticketId)
    await claimAndEnd(h, badJsonExec, 'this is definitely not json')
    const badJsonRun = h.storage.getReflectionRun(badJson.runId)
    assert.equal(badJsonRun.status, 'failed')
    assert.match(badJsonRun.error, /JSON/)
    assert.notEqual(badJsonRun.finishedAt, null)
    assert.ok(h.chat.alerts.length >= 1)
    assert.notEqual(h.storage.getTicket(badJson.ticketId).inspectorCleanedAt, null)
    assert.ok(h.driver.archivedCalls.includes(badJsonExec))

    const badShape = await controller.startAudit({ forDate: '2026-04-02' })
    const badShapeExec = executorOfTicket(h, badShape.ticketId)
    await claimAndEnd(h, badShapeExec, JSON.stringify({ summary: '', experiences: 'not-array' }))
    const badShapeRun = h.storage.getReflectionRun(badShape.runId)
    assert.equal(badShapeRun.status, 'failed')
    assert.match(badShapeRun.error, /summary|experiences/)
    assert.notEqual(h.storage.getTicket(badShape.ticketId).inspectorCleanedAt, null)
    assert.ok(h.driver.archivedCalls.includes(badShapeExec))
    applier.dispose()
  }

  // ---------------------------------------------------------------------------
  // 11. ReflectionScheduler idempotent host schedule sync.
  // ---------------------------------------------------------------------------
  {
    const h = fresh()
    setReflectionSettings(h, {
      enabled: true,
      cadence: 'daily',
      time: '09:30',
      weekday: 1,
    })
    const deps = {
      hostSchedule: h.schedule,
      getSettings: () => getSettings(h),
      getChatSessionId: () => 'chat-1',
      timeZone: 'UTC',
    }
    const scheduler = new ReflectionScheduler(deps)
    const created = await scheduler.sync()
    assert.equal(created.action, 'created')
    assert.equal(h.schedule.creates.length, 1)
    assert.equal(h.schedule.creates[0].actorSessionId, 'chat-1')
    assert.equal(h.schedule.creates[0].req.target.sessionId, 'chat-1')
    assert.match(h.schedule.creates[0].req.prompt, new RegExp(REFLECTION_SCHEDULE_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.deepEqual(h.schedule.creates[0].req.timing, {
      kind: 'daily',
      daily: { time: '09:30:00', time_zone: 'UTC' },
    })
    assert.match(h.schedule.creates[0].req.title, /每日 09:30/)

    const second = await scheduler.sync()
    assert.equal(second.action, 'noop')
    assert.equal(h.schedule.creates.length, 1)
    assert.equal(h.schedule.edits.length, 0)
    // A fresh scheduler instance (restart) finds the existing task via list().
    const restarted = new ReflectionScheduler(deps)
    const third = await restarted.sync()
    assert.equal(third.action, 'noop')
    assert.equal(h.schedule.creates.length, 1)
    assert.equal(h.schedule.edits.length, 0)

    setReflectionSettings(h, { time: '10:15' })
    const updated = await scheduler.sync()
    assert.equal(updated.action, 'updated')
    assert.equal(h.schedule.creates.length, 1)
    assert.equal(h.schedule.edits.length, 1)
    const dailyEdit = h.schedule.edits[0]
    assert.equal(dailyEdit.actorSessionId, 'chat-1')
    assert.deepEqual(dailyEdit.req.patch.timing, {
      kind: 'daily',
      daily: { time: '10:15:00', time_zone: 'UTC' },
    })
    assert.match(dailyEdit.req.patch.title, /每日 10:15/)

    setReflectionSettings(h, { cadence: 'weekly', time: '08:00', weekday: 3 })
    const weekly = await scheduler.sync()
    assert.equal(weekly.action, 'updated')
    assert.equal(h.schedule.edits.length, 2)
    assert.deepEqual(h.schedule.edits[1].req.patch.timing, {
      kind: 'weekly',
      weekly: { time: '08:00:00', time_zone: 'UTC', weekdays: [3] },
    })
    assert.match(h.schedule.edits[1].req.patch.title, /星期 3/)

    setReflectionSettings(h, { enabled: false })
    const deleted = await scheduler.sync()
    assert.equal(deleted.action, 'deleted')
    assert.equal(h.schedule.deletes.length, 1)
    assert.equal(h.schedule.deletes[0].actorSessionId, 'chat-1')
    assert.equal(h.schedule.views.size, 0)
    const againDisabled = await scheduler.sync()
    assert.equal(againDisabled.action, 'noop')
    assert.equal(h.schedule.deletes.length, 1)

    const unsupported = new ReflectionScheduler({
      hostSchedule: { view: async () => null, edit: async () => {}, delete: async () => {} },
      getSettings: () => getSettings(h),
      getChatSessionId: () => 'chat-1',
    })
    const unsupportedResult = await unsupported.sync()
    assert.equal(unsupportedResult.action, 'unsupported')
  }

  // ---------------------------------------------------------------------------
  // 12. Inspector-exclusive read-only tools: read data, never write.
  // ---------------------------------------------------------------------------
  {
    const h = fresh()
    const cwd = '/tmp/step2-c-tools'
    const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-tool', title: '工具会话' })
    h.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-tool',
        goal: 'inspect me',
        driverId: 'dsh',
        workspaceCwd: cwd,
        at: 1,
      }],
    })
    seedCognition(h, { id: 'C-tool', scope: 'global', title: '工具认知', body: 'body' })
    h.storage.insertPlan({
      planId: 'plan-tool',
      status: 'pending',
      notes: 'tool plan',
      trigger: null,
      createdAt: 1,
      updatedAt: 2,
    })
    const session = h.driver.getSession(seeded.executorId)
    session.transcript = 'transcript-body'
    h.driver.emitInputCommitted(seeded.executorId, 'm-1', 'hello tool', { origin: 'human', at: 5 })
    appendDailyLog(h.root, 'audit', { event: 'tools-audit' }, h.clock.now(), 90)
    appendDailyLog(h.root, 'supervisor-events', { event: 'tools-supervisor' }, h.clock.now(), 90)
    appendDailyLog(h.root, 'judge-context', { event: 'tools-judge' }, h.clock.now(), 90)

    const toolset = createInspectorReadonlyTools({
      registry: h.registry,
      storage: h.storage,
      riaRoot: h.root,
      clock: h.clock,
    })
    assert.deepEqual([...toolset.names], ['ria_session_list', 'ria_session_events', 'ria_inspector_storage_read'])
    assert.equal(toolset.tools.length, 3)
    assert.ok(toolset.get('ria_session_list'))

    const before = {
      tickets: h.storage.allTicketEvents().length,
      cognitions: h.storage.allCognitionEvents().length,
      plans: h.storage.listPlans().length,
      runs: h.storage.listReflectionRuns().length,
    }

    const listResult = await toolset.get('ria_session_list').execute({ driverId: 'dsh', cwd })
    assert.equal(listResult.ok, true)
    const listed = listResult.data.sessions
    assert.ok(listed.some(item => item.executorId === seeded.executorId))
    assert.equal(listed.find(item => item.executorId === seeded.executorId).mode, 'dispatch')

    const transcriptResult = await toolset.get('ria_session_events').execute({
      executorId: seeded.executorId,
      mode: 'transcript',
    })
    assert.equal(transcriptResult.ok, true)
    assert.equal(transcriptResult.data.transcript.text, 'transcript-body')
    const eventsResult = await toolset.get('ria_session_events').execute({
      executorId: seeded.executorId,
      mode: 'events',
      afterSeq: 0,
    })
    assert.equal(eventsResult.ok, true)
    assert.ok(eventsResult.data.events.length >= 1)
    assert.equal(eventsResult.data.events[0].type, 'input_committed')

    const storageTool = toolset.get('ria_inspector_storage_read')
    const ticketEvents = await storageTool.execute({ kind: 'ticket_events', ticketId: 'T-tool' })
    assert.equal(ticketEvents.ok, true)
    assert.ok(ticketEvents.data.events.length >= 1)
    const cognitionEvents = await storageTool.execute({ kind: 'cognition_events', cognitionId: 'C-tool' })
    assert.equal(cognitionEvents.ok, true)
    assert.ok(cognitionEvents.data.events.length >= 1)
    const plans = await storageTool.execute({ kind: 'plans' })
    assert.equal(plans.ok, true)
    assert.ok(plans.data.plans.some(plan => plan.planId === 'plan-tool'))
    const verify = await storageTool.execute({ kind: 'verify_log_projections' })
    assert.equal(verify.ok, true)
    assert.equal(verify.data.consistent, true)
    const date = utcDate(h.clock.now())
    for (const channel of ['audit', 'supervisor-events', 'judge-context']) {
      const logs = await storageTool.execute({ kind: channel, date })
      assert.equal(logs.ok, true)
      assert.ok(logs.data.entries.length >= 1, `${channel} log should be readable`)
    }
    const unknown = await storageTool.execute({ kind: 'nope' })
    assert.equal(unknown.ok, false)
    const badDate = await storageTool.execute({ kind: 'audit', date: '../../etc/passwd' })
    assert.equal(badDate.ok, false)

    assert.equal(h.storage.allTicketEvents().length, before.tickets)
    assert.equal(h.storage.allCognitionEvents().length, before.cognitions)
    assert.equal(h.storage.listPlans().length, before.plans)
    assert.equal(h.storage.listReflectionRuns().length, before.runs)
  }

  // 9. Readable Inspector titles cover all modes and the unnamed-workspace fallback.
  {
    const ticket = goal => ({ ticketId: 'T-title', inspector: true, goal })
    assert.equal(
      inspectorSessionTitle(ticket('[RIA_ONBOARD] mode=full driver=dsh cwd=/remote/app\n\n- workspaceName: （未命名）')),
      '摸底 · app',
    )
    assert.equal(
      inspectorSessionTitle(ticket('[RIA_ONBOARD] mode=sessions_only driver=dsh cwd=/remote/app\n- workspaceName: Alpha Repo')),
      '会话画像 · Alpha Repo',
    )
    assert.equal(
      inspectorSessionTitle(ticket('[RIA_ONBOARD] mode=degraded_transcript driver=dsh cwd=/remote/app\n- workspaceName: Alpha Repo')),
      '降级摸底 · Alpha Repo',
    )
    assert.equal(
      inspectorSessionTitle(ticket('[RIA_REFLECTION_AUDIT] forDate=2026-01-02 runId=r1')),
      '定期反思 · 2026-01-02',
    )
    assert.equal(inspectorSessionTitle(ticket('short generic inspection note')), '只读巡检 · short generic inspection note')
    assert.equal(isLegacyInspectorSessionTitle('[RIA_ONBOARD] mode=full'), true)
    assert.equal(isLegacyInspectorSessionTitle('摸底 · app'), false)
  }

  // 10. Inspector creation uses preset='ptc' (local DSH) and follows Chat's current model route,
  //     across onboard (full / sessions_only / degraded_transcript) and reflection audit,
  //     while gracefully omitting model when Chat's route is unavailable or throws.
  {
    const chatModel = { provider: 'mccodex', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }
    let currentRoute = chatModel
    const h = fresh({ getChatModel: async () => currentRoute })
    const cwd = '/tmp/inspector-ptc-full'
    const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-ptc-1', title: 'Main' })
    const recon = makeRecon(h)

    // 10a) onboard full
    const full = await recon.ensureWorkspaceRecon({ locator: { driverId: 'dsh', cwd } })
    assert.equal(full.action, 'created')
    assert.equal(full.decision, 'full')
    const fullCall = h.driver.createCalls.at(-1)
    assert.equal(fullCall.spec.inspector, true)
    assert.equal(fullCall.spec.preset, 'ptc')
    assert.deepEqual(fullCall.spec.model, chatModel)
    const fullInspectorId = executorOfTicket(h, full.ticketId)
    await claimAndEnd(h, fullInspectorId, '```json\n{"overview":"PTC-FULL","onboardedHead":"sim-head-0","sessionTags":{"exec-ptc-1":["core"]},"cognitions":[]}\n```')

    // 10b) onboard sessions_only
    seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-ptc-2', title: 'Second' })
    const switchedRoute = { provider: 'anthropic', model: 'claude-sonnet-4', reasoningEffort: 'medium' }
    currentRoute = switchedRoute
    const sessionsOnly = await recon.ensureWorkspaceRecon({ locator: { driverId: 'dsh', cwd }, sessionIds: ['exec-ptc-2'] })
    assert.equal(sessionsOnly.action, 'created')
    assert.equal(sessionsOnly.decision, 'sessions_only')
    const sessionsCall = h.driver.createCalls.at(-1)
    assert.equal(sessionsCall.spec.preset, 'ptc')
    assert.deepEqual(sessionsCall.spec.model, switchedRoute)
    await claimAndEnd(h, executorOfTicket(h, sessionsOnly.ticketId), '```json\n{"overview":"PTC-FULL","sessionTags":{"exec-ptc-2":["extra"]},"cognitions":[]}\n```')

    // 10c) onboard degraded_transcript (runs on local 'dsh' with allowInheritedTools: [])
    const acpDriver = new SimExecutorDriver({
      driverId: 'acp:remote-ptc',
      kind: 'acp',
      capabilities: { supportsReadOnlyInspector: false },
    })
    h.registry.registerDriver(acpDriver)
    seedWorkspaceAndExecutor(h, { driver: acpDriver, cwd: '/remote/acp-ptc', executorId: 'acp:remote-ptc:s1' })
    const degraded = await recon.ensureWorkspaceRecon({ locator: { driverId: 'acp:remote-ptc', cwd: '/remote/acp-ptc' } })
    assert.equal(degraded.action, 'created')
    assert.equal(degraded.decision, 'degraded_transcript')
    const degradedCall = h.driver.createCalls.at(-1)
    assert.equal(degradedCall.spec.preset, 'ptc')
    assert.deepEqual(degradedCall.spec.allowInheritedTools, [])
    assert.deepEqual(degradedCall.spec.model, switchedRoute)
    await claimAndEnd(h, executorOfTicket(h, degraded.ticketId), '```json\n{"overview":"REMOTE","sessionTags":{},"cognitions":[]}\n```')

    // 10d) reflection audit
    const applier10 = new ReflectionResultApplier({
      core: h.runtime,
      storage: h.storage,
      clock: h.clock,
      getSettings: () => h.runtime.stateConfig.read().settings,
      chat: h.chat,
    })
    const audit = new InspectorAuditController({
      core: h.runtime,
      storage: h.storage,
      clock: h.clock,
      ids: h.ids,
      stateConfig: h.runtime.stateConfig,
      getSettings: () => h.runtime.stateConfig.read().settings,
    })
    const started = await audit.startAudit({ force: true })
    assert.equal(started.started, true)
    const auditCall = h.driver.createCalls.at(-1)
    assert.equal(auditCall.spec.inspector, true)
    assert.equal(auditCall.spec.preset, 'ptc')
    assert.deepEqual(auditCall.spec.model, switchedRoute)
    await claimAndEnd(h, executorOfTicket(h, started.ticketId), '```json\n{"summary":"ok","experiences":[],"cognitionSuggestions":[],"systemHealth":[],"devSuggestions":[]}\n```')
    applier10.dispose()

    // 10e) remote DSH driver does not get forced local 'ptc' preset
    const remoteDsh = new SimExecutorDriver({
      driverId: 'dsh:remote-ptc',
      kind: 'dsh',
      capabilities: { supportsReadOnlyInspector: true },
    })
    h.registry.registerDriver(remoteDsh)
    seedWorkspaceAndExecutor(h, { driver: remoteDsh, cwd: '/remote/dsh-ptc', executorId: 'dsh:remote-ptc:s1' })
    const remoteRecon = await recon.ensureWorkspaceRecon({ locator: { driverId: 'dsh:remote-ptc', cwd: '/remote/dsh-ptc' } })
    assert.equal(remoteRecon.action, 'created')
    const remoteCall = remoteDsh.createCalls.at(-1)
    assert.equal(remoteCall.spec.preset, undefined, 'remote driver must not be forced into local ptc preset')
    assert.deepEqual(remoteCall.spec.model, switchedRoute)

    // 10f) unavailable (null) and throwing getChatModel omit model without blocking Inspector creation
    currentRoute = null
    h.clock.advance(24 * 60 * 60 * 1000)
    const nullModelRun = await audit.startAudit({ force: true })
    assert.equal(nullModelRun.started, true)
    const nullModelCall = h.driver.createCalls.at(-1)
    assert.equal(nullModelCall.spec.preset, 'ptc')
    assert.equal('model' in nullModelCall.spec, false, 'unavailable Chat model must omit model field')
    assert.equal(nullModelCall.spec.model, undefined)
    await claimAndEnd(h, executorOfTicket(h, nullModelRun.ticketId), '```json\n{"summary":"ok","experiences":[],"cognitionSuggestions":[],"systemHealth":[],"devSuggestions":[]}\n```')

    // Placeholder Chat model routes are not valid Inspector models either.
    currentRoute = { provider: 'mccodex', model: 'MODEL_PLACEHOLDER_M532', reasoningEffort: 'high' }
    h.clock.advance(24 * 60 * 60 * 1000)
    const placeholderRun = await audit.startAudit({ force: true })
    assert.equal(placeholderRun.started, true)
    const placeholderCall = h.driver.createCalls.at(-1)
    assert.equal('model' in placeholderCall.spec, false, 'placeholder Chat model must be omitted')
    await claimAndEnd(h, executorOfTicket(h, placeholderRun.ticketId), '```json\n{"summary":"ok","experiences":[],"cognitionSuggestions":[],"systemHealth":[],"devSuggestions":[]}\n```')

    const hThrow = fresh({ getChatModel: async () => { throw new Error('chat route unavailable') } })
    const auditThrow = new InspectorAuditController({
      core: hThrow.runtime,
      storage: hThrow.storage,
      clock: hThrow.clock,
      ids: hThrow.ids,
      stateConfig: hThrow.runtime.stateConfig,
      getSettings: () => hThrow.runtime.stateConfig.read().settings,
    })
    const throwRun = await auditThrow.startAudit({ force: true })
    assert.equal(throwRun.started, true)
    const throwCall = hThrow.driver.createCalls.at(-1)
    assert.equal(throwCall.spec.preset, 'ptc')
    assert.equal('model' in throwCall.spec, false, 'throwing getChatModel must omit model without blocking creation')
    void seeded
  }
  // 11. ACP workspaces must never be used as Ria's Inspector: the ACP process
  //     has no ria_inspector_* tools and its cwd may be remote. Recon must
  //     downgrade to the local DSH degraded_transcript path, with no ACP
  //     session/new and no Master inspectorRoot passed to the ACP driver.
  {
    const chatModel = { provider: 'mccodex', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }
    const h = fresh({ getChatModel: async () => chatModel })
    const acpDriver = new SimExecutorDriver({
      driverId: 'acp:inspector-model',
      kind: 'acp',
      capabilities: { supportsReadOnlyInspector: true },
    })
    h.registry.registerDriver(acpDriver)
    const cwd = '/remote/acp-inspector-model'
    seedWorkspaceAndExecutor(h, { driver: acpDriver, cwd, executorId: 'acp:inspector-model:seed' })
    const recon = makeRecon(h)
    const result = await recon.ensureWorkspaceRecon({ locator: { driverId: 'acp:inspector-model', cwd } })
    assert.equal(result.action, 'created')
    assert.equal(result.decision, 'degraded_transcript')
    assert.equal(acpDriver.createCalls.length, 0, 'ACP must not create a Ria Inspector session')
    const ticket = h.storage.getTicket(result.ticketId)
    assert.ok(ticket)
    assert.equal(ticket.inspector, true)
    assert.equal(ticket.driverId, 'dsh')
    assert.match(ticket.goal, /mode=degraded_transcript/)
    const createCall = h.driver.createCalls.at(-1)
    assert.ok(createCall)
    assert.equal(createCall.spec.inspector, true)
    assert.deepEqual(createCall.spec.allowInheritedTools, [], 'degraded inspector must block local FS tools')
    const inspectorExecutorId = executorOfTicket(h, result.ticketId)
    await h.runtime.drain()
    h.clock.advance(10)
    h.driver.claimNext(inspectorExecutorId, h.clock.now())
    h.driver.emitTurnEnd(inspectorExecutorId, {
      finalText: '\`\`\`json\n{"overview":"ACP-INSPECTED","onboardedHead":"sim-head-0","sessionTags":{},"cognitions":[]}\n\`\`\`',
      at: h.clock.now(),
    })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket(result.ticketId).status, 'done')
  }

  console.log('inspector onboarding, audit controller and reflection applier tests passed')
} finally {
  for (const h of harnesses) h.cleanup()
}
