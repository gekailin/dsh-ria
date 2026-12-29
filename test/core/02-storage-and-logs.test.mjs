import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ExecutorRegistry,
  RiaStorage,
  appendDailyLog,
  createDefaultStateConfig,
  listLogDates,
  maintainDailyLogs,
  normalizeStateConfig,
  readDailyLogs,
  readStateConfig,
  redactSecrets,
  cleanupStateTmp,
  StateConfigStore,
  updateStateConfig,
} from '../../dist/index.js'
import { makeRoot } from '../support/harness.ts'
import { SimExecutorDriver } from '../support/sim-driver.ts'

const root = makeRoot('dsh-ria-02-')
const storage = new RiaStorage(root)
const now = 100

function workspace(workspaceId = 'workspace-1') {
  return {
    workspaceId,
    name: 'Workspace One',
    driverId: 'dsh',
    cwd: '/tmp/workspace-one',
    kind: 'project',
    activeProfileTicketId: null,
    onboardedAt: null,
    onboardedHead: null,
    overview: null,
    createdAt: now,
    updatedAt: now,
  }
}

function executor(executorId = 'exec-1') {
  return {
    executorId,
    driverId: 'dsh',
    title: 'Executor One',
    cwd: '/tmp/workspace-one',
    mode: 'dispatch',
    sandboxMode: 'workspace-write',
    permissionPreset: null,
    createdBy: 'user',
    posTags: [],
    negTags: [],
    tags: [],
    profiledAt: null,
    lastObservedSeq: 0,
    model: null,
    archived: false,
    createdAt: now,
    updatedAt: now,
  }
}

function cognitionCreated(cognitionId, overrides = {}) {
  return {
    cognitionId,
    type: 'cognition.created',
    source: 'user',
    reason: 'seed',
    at: now,
    payload: {
      scope: 'global',
      kind: 'fact',
      status: 'active',
      important: false,
      title: `Cognition ${cognitionId}`,
      body: `Body ${cognitionId}`,
      ...overrides,
    },
  }
}

try {
  // Strict synchronous transactions.
  assert.throws(() => storage.transaction(async () => 1), /AsyncFunction/)
  assert.throws(() => storage.transaction(() => Promise.resolve(1)), /asynchronous return/)
  assert.equal(storage.transaction(() => 7), 7)

  // Log tables are physically append-only.
  storage.commitTicketBatch({
    newTopics: [{ topicId: 'topic-1', title: 'Topic One', createdAt: now, updatedAt: now }],
    newWorkspaces: [workspace()],
    observeExecutors: [executor()],
    tickets: [{
      ticketId: 'T-1',
      topicId: 'topic-1',
      goal: 'inspect the append-only log',
      driverId: 'dsh',
      workspaceCwd: '/tmp/workspace-one',
      at: now,
    }],
  })
  assert.throws(() => storage.db.prepare("UPDATE ticket_events SET actor = 'hacked' WHERE ticket_id = 'T-1'").run(), /append-only/)
  assert.throws(() => storage.db.prepare("DELETE FROM ticket_events WHERE ticket_id = 'T-1'").run(), /append-only/)

  // State config: sync-only updates, atomic write, tolerant normalize.
  const statePath = join(root, 'state.json')
  assert.throws(() => updateStateConfig(root, async () => {}), /AsyncFunction/)
  assert.throws(() => updateStateConfig(root, () => Promise.resolve(createDefaultStateConfig())), /asynchronous return/)
  assert.equal(existsSync(statePath), false)
  const updated = updateStateConfig(root, current => {
    current.chatSessionId = 'session-chat'
    current.settings.logRetentionDays = 7
    current.settings.contextAssist = true
    current.settings.reflection.audit.experiences = 'auto'
  })
  assert.equal(updated.settings.logRetentionDays, 7)
  assert.equal(updated.settings.contextAssist, true)
  assert.equal(readStateConfig(root).chatSessionId, 'session-chat')
  writeFileSync(statePath, JSON.stringify({ role: 'invalid', chatSessionId: 42, settings: { logRetentionDays: -5, approvalPolicy: 'weird' }, drivers: { acp: { broken: { command: '' } } } }))
  const normalized = readStateConfig(root)
  assert.equal(normalized.role, 'master')
  assert.equal(normalized.chatSessionId, null)
  assert.equal(normalized.settings.logRetentionDays, 90)
  assert.equal(normalized.settings.approvalPolicy, 'default')
  assert.deepEqual(normalized.drivers.acp, {})
  assert.equal(normalizeStateConfig(null).settings.logRetentionDays, 90)
  writeFileSync(join(root, 'state.json.tmp-test'), 'partial')
  assert.deepEqual(cleanupStateTmp(root), ['state.json.tmp-test'])
  assert.equal(existsSync(join(root, 'state.json.tmp-test')), false)
  new StateConfigStore(root)

  // planId reads plan.notes in the same transaction and never writes plans again.
  storage.insertPlan({
    planId: 'plan-1',
    status: 'active',
    notes: 'PLAN-V1',
    statusReason: null,
    trigger: null,
    createdAt: now,
    updatedAt: now,
  })
  storage.commitTicketBatch({
    tickets: [{
      ticketId: 'T-2',
      goal: 'use an immutable plan snapshot',
      driverId: 'dsh',
      workspaceCwd: '/tmp/workspace-one',
      planId: 'plan-1',
      at: 110,
    }],
  })
  const planBefore = storage.getPlan('plan-1')
  const t2 = storage.getTicket('T-2')
  assert.equal(t2.planNotes, 'PLAN-V1')
  assert.equal(planBefore.updatedAt, now)
  storage.updatePlan({ ...planBefore, notes: 'PLAN-V2', updatedAt: 120 })
  assert.equal(storage.getTicket('T-2').planNotes, 'PLAN-V1')
  assert.equal(storage.getPlan('plan-1').notes, 'PLAN-V2')

  // Optimistic version collision rolls back the entire batch, including new topics.
  assert.throws(() => storage.commitTicketBatch({
    newTopics: [{ topicId: 'topic-rollback', title: 'Rollback', createdAt: 130, updatedAt: 130 }],
    ticketActions: [{ type: 'update', ticketId: 'T-2', patch: { goal: 'should not land' }, at: 130 }],
    expectedVersions: { 'T-2': 0 },
  }), /optimistic version conflict/)
  assert.equal(storage.getTopic('topic-rollback'), null)
  assert.equal(storage.getTicket('T-2').goal, 'use an immutable plan snapshot')

  // Cognition user sovereignty and important flag guards.
  storage.commitCognitionBatch({
    cognitionEvents: [{
      ...cognitionCreated('C-01', { important: true, title: 'User fact' }),
      source: 'user',
    }],
  })
  assert.equal(storage.getCognition('C-01').important, true)
  assert.throws(() => storage.commitCognitionBatch({
    cognitionEvents: [{
      ...cognitionCreated('C-02', { important: true }),
      source: 'inspector_audit',
    }],
  }))
  assert.equal(storage.getCognition('C-02'), null)
  assert.throws(() => storage.commitCognitionBatch({
    cognitionEvents: [{
      cognitionId: 'C-01',
      type: 'cognition.updated',
      source: 'inspector_audit',
      reason: 'tamper',
      at: 140,
      payload: { patch: { title: 'hacked' } },
    }],
  }), /non-user/)
  storage.commitCognitionBatch({
    cognitionEvents: [{ ...cognitionCreated('C-03', { status: 'active', title: 'Auto fact' }), source: 'inspector_onboard' }],
  })
  const c03 = storage.getCognition('C-03')
  assert.equal(c03.source, 'inspector_onboard')
  assert.throws(() => storage.commitCognitionBatch({
    cognitionEvents: [{
      cognitionId: 'C-03',
      type: 'cognition.updated',
      source: 'inspector_audit',
      reason: 'promote',
      at: 141,
      payload: { patch: { important: true } },
    }],
  }), /only user can set important/)
  storage.commitCognitionBatch({
    cognitionEvents: [{
      cognitionId: 'C-03',
      type: 'cognition.updated',
      source: 'user',
      reason: 'user marks important',
      at: 142,
      payload: { patch: { important: true } },
    }],
  })
  assert.equal(storage.getCognition('C-03').important, true)
  assert.throws(() => storage.commitCognitionBatch({
    cognitionEvents: [{
      cognitionId: 'C-03',
      type: 'cognition.retired',
      source: 'inspector_audit',
      reason: 'auto retire',
      at: 143,
      payload: { replacedBy: null },
    }],
  }), /cannot retire a user cognition/)

  // Merge requires paired retirement events.
  storage.commitCognitionBatch({
    cognitionEvents: [
      { ...cognitionCreated('C-04'), source: 'inspector_audit' },
      { ...cognitionCreated('C-05'), source: 'inspector_audit' },
    ],
  })
  assert.throws(() => storage.commitCognitionBatch({
    cognitionEvents: [{
      cognitionId: 'C-04',
      type: 'cognition.merged',
      source: 'inspector_audit',
      reason: 'merge',
      at: 150,
      payload: { mergedFromIds: ['C-05'], title: 'Merged', body: 'Merged body' },
    }],
  }), /paired retired/)
  storage.commitCognitionBatch({
    cognitionEvents: [
      {
        cognitionId: 'C-04',
        type: 'cognition.merged',
        source: 'inspector_audit',
        reason: 'merge',
        at: 151,
        payload: { mergedFromIds: ['C-05'], title: 'Merged', body: 'Merged body' },
      },
      {
        cognitionId: 'C-05',
        type: 'cognition.retired',
        source: 'inspector_audit',
        reason: 'merged into C-04',
        at: 151,
        payload: { replacedBy: 'C-04' },
      },
    ],
  })
  assert.equal(storage.getCognition('C-05').status, 'retired')
  assert.equal(storage.getCognition('C-05').replacedBy, 'C-04')

  // Deferred foreign keys survive a full projection rebuild with FKs ON.
  storage.putContinuedQuestion({ callId: 'cq-1', ticketId: 'T-1', executorId: 'exec-1', questionsJson: '[]', createdAt: now })
  storage.putReflectionRun({ runId: 'rr-1', forDate: '2026-01-01', ticketId: 'T-1', status: 'completed', startedAt: now, finishedAt: now, error: null })
  const ws = storage.getWorkspace('workspace-1')
  storage.updateWorkspace({ ...ws, activeProfileTicketId: 'T-1', updatedAt: 160 })
  storage.commitCognitionBatch({
    cognitionEvents: [
      cognitionCreated('C-06'),
      cognitionCreated('C-07'),
      { cognitionId: 'C-06', type: 'cognition.retired', source: 'user', reason: 'replaced', at: 161, payload: { replacedBy: 'C-07' } },
    ],
  })
  assert.equal(storage.verifyLogProjections(), true)
  const counts = storage.rebuildProjectionsFromLog()
  assert.deepEqual(counts, { tickets: 2, cognitions: 6 })
  assert.equal(storage.verifyLogProjections(), true)
  assert.equal(storage.getWorkspace('workspace-1').activeProfileTicketId, 'T-1')
  assert.equal(storage.getContinuedQuestion('cq-1').ticketId, 'T-1')
  assert.equal(storage.listReflectionRuns()[0].ticketId, 'T-1')
  assert.equal(storage.getCognition('C-06').replacedBy, 'C-07')
  assert.equal(storage.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)

  // Daily logs: redact, truncate+hash, zstd history, transparent read, retention cleanup.
  appendDailyLog(root, 'audit', {
    event: 'approval',
    token: 'SECRET-TOKEN-123',
    nested: { api_key: 'API-KEY-XYZ', headers: { authorization: 'Bearer ABC.DEF.123' } },
  }, Date.UTC(2026, 1, 1, 10), 30)
  const auditEntries = await readDailyLogs(root, 'audit', '2026-02-01')
  assert.equal(auditEntries.length, 1)
  const auditRaw = JSON.stringify(auditEntries[0])
  assert.equal(auditRaw.includes('SECRET-TOKEN-123'), false)
  assert.equal(auditRaw.includes('API-KEY-XYZ'), false)
  assert.equal(auditRaw.includes('Bearer ABC.DEF.123'), false)
  assert.equal(auditRaw.includes('[REDACTED]'), true)
  appendDailyLog(root, 'judge-context', { payload: 'x'.repeat(100_000) }, Date.UTC(2026, 1, 1, 11), 30)
  const judgeFile = join(root, 'logs', '2026-02-01', 'judge-context.jsonl')
  const lines = readFileSync(judgeFile, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1)
  assert.ok(Buffer.byteLength(lines[0], 'utf8') <= 32 * 1024)
  const judgeEntry = JSON.parse(lines[0])
  assert.equal(judgeEntry.truncated, true)
  assert.equal(typeof judgeEntry.sha256, 'string')
  assert.equal(judgeEntry.sha256.length, 16)
  const compressed = await maintainDailyLogs(root, Date.UTC(2026, 2, 1), 30)
  assert.ok(compressed.compressed.some(path => path.endsWith('judge-context.jsonl.zstd')))
  assert.equal(existsSync(judgeFile), false)
  assert.equal((await readDailyLogs(root, 'judge-context', '2026-02-01')).length, 1)
  await maintainDailyLogs(root, Date.UTC(2026, 2, 2), 1)
  assert.equal(listLogDates(root).includes('2026-02-01'), false)

  // Adversarial quote-heavy judge-context payload still truncates to strictly valid JSON <= 32 KiB.
  appendDailyLog(root, 'judge-context', { payload: '"\\n'.repeat(20_000) }, Date.UTC(2026, 3, 1, 12), 90)
  const quoteFile = join(root, 'logs', '2026-04-01', 'judge-context.jsonl')
  const quoteLine = readFileSync(quoteFile, 'utf8').trim()
  assert.ok(Buffer.byteLength(quoteLine, 'utf8') <= 32 * 1024)
  const parsedQuote = JSON.parse(quoteLine)
  assert.equal(parsedQuote.truncated, true)

  // Expired directory is deleted directly without being compressed first.
  appendDailyLog(root, 'audit', { event: 'old' }, Date.UTC(2025, 0, 1, 10), 30)
  const maint = await maintainDailyLogs(root, Date.UTC(2026, 3, 2), 30)
  assert.equal(maint.compressed.some(path => path.includes('2025-01-01')), false)
  assert.equal(listLogDates(root).includes('2025-01-01'), false)

  // listReflectionRuns returns clean camelCase objects without leaking snake_case SQL columns.
  const runs = storage.listReflectionRuns()
  assert.ok(runs.length >= 1)
  assert.equal('run_id' in runs[0], false)
  assert.equal('for_date' in runs[0], false)
  assert.equal('started_at' in runs[0], false)

  // rebuildProjectionsFromLog preserves creation rowid order for same-timestamp tickets (T-9 before T-10).
  storage.commitTicketBatch({
    tickets: [
      { ticketId: 'T-9', goal: 'ninth', driverId: 'dsh', workspaceCwd: '/tmp/workspace-one', executorId: 'exec-1', at: 500 },
      { ticketId: 'T-10', goal: 'tenth', driverId: 'dsh', workspaceCwd: '/tmp/workspace-one', executorId: 'exec-1', at: 500 },
    ],
  })
  assert.deepEqual(storage.listOpenTicketsForExecutor('exec-1').map(t => t.ticketId), ['T-9', 'T-10'])
  storage.rebuildProjectionsFromLog()
  assert.deepEqual(storage.listOpenTicketsForExecutor('exec-1').map(t => t.ticketId), ['T-9', 'T-10'])

  // Appending to an already-compressed UTC date merges into .zstd instead of deleting new logs.
  appendDailyLog(root, 'audit', { event: 'first-entry' }, Date.UTC(2026, 4, 1, 8), 90)
  await maintainDailyLogs(root, Date.UTC(2026, 4, 2, 1), 90)
  assert.equal((await readDailyLogs(root, 'audit', '2026-05-01')).length, 1)
  appendDailyLog(root, 'audit', { event: 'late-backfill' }, Date.UTC(2026, 4, 1, 23), 90)
  await maintainDailyLogs(root, Date.UTC(2026, 4, 2, 2), 90)
  const mergedLogs = await readDailyLogs(root, 'audit', '2026-05-01')
  assert.equal(mergedLogs.length, 2)
  assert.equal(mergedLogs.some(e => e.event === 'first-entry'), true)
  assert.equal(mergedLogs.some(e => e.event === 'late-backfill'), true)

  // Path traversal and invalid channel names are rejected by readDailyLogs.
  await assert.rejects(() => readDailyLogs(root, 'audit', '../2026-05-01'), /invalid daily log date/)
  await assert.rejects(() => readDailyLogs(root, 'bad-channel', '2026-05-01'), /invalid daily log channel/)

  // redactSecrets preserves LLM token counters & shared DAG objects while redacting secrets.
  const shared = { ok: true, promptTokens: 120, completionTokens: 45, totalTokens: 165, tokenUsage: { inputTokens: 10 } }
  const redactedDag = redactSecrets({ a: shared, b: shared, accessToken: 'xyz', text: 'api_key=abc123' })
  assert.equal(redactedDag.a.promptTokens, 120)
  assert.equal(redactedDag.b.totalTokens, 165)
  assert.notEqual(redactedDag.b, '[Circular]')
  assert.equal(redactedDag.accessToken, '[REDACTED]')
  assert.equal(redactedDag.text, 'api_key=[REDACTED]')

  // normalizeDrivers omits undefined env and rejects logical names containing ':'; corrupt state.json refuses overwrite.
  const normDrivers = normalizeStateConfig({
    drivers: {
      acp: { good: { command: 'node', args: ['a.js'] }, 'bad:name': { command: 'node' } },
      remoteDsh: { ok: { url: 'wss://x' }, 'bad:remote': { url: 'wss://y' } },
    },
  })
  assert.equal('env' in normDrivers.drivers.acp.good, false)
  assert.equal('bad:name' in normDrivers.drivers.acp, false)
  assert.equal('bad:remote' in normDrivers.drivers.remoteDsh, false)
  writeFileSync(statePath, '{ broken json,')
  assert.throws(() => updateStateConfig(root, cfg => { cfg.role = 'master' }), /state\.json is corrupt/)
  assert.ok(readdirSync(root).some(name => name.startsWith('state.json.corrupt-')))

  // commitTicketBatch: acyclic follows on update, multi-action batch with expectedVersions, non-destructive observeExecutors, topic rules.
  storage.commitTicketBatch({
    tickets: [
      { ticketId: 'T-cyc-1', goal: 'cycle 1', driverId: 'dsh', workspaceCwd: '/tmp/workspace-one', at: 600 },
      { ticketId: 'T-cyc-2', goal: 'cycle 2', driverId: 'dsh', workspaceCwd: '/tmp/workspace-one', follows: ['T-cyc-1'], at: 601 },
    ],
  })
  assert.throws(() => storage.commitTicketBatch({
    ticketActions: [{ type: 'update', ticketId: 'T-cyc-1', patch: { follows: ['T-cyc-2'] }, at: 602 }],
  }), /cycle/)
  assert.throws(() => storage.commitTicketBatch({
    ticketActions: [{ type: 'update', ticketId: 'T-cyc-1', patch: { follows: ['T-missing-999'] }, at: 602 }],
  }), /missing ticket/)
  storage.commitTicketBatch({
    ticketActions: [
      { type: 'update', ticketId: 'T-cyc-1', patch: { goal: 'step 1' }, at: 603 },
      { type: 'update', ticketId: 'T-cyc-1', patch: { goal: 'step 2' }, at: 604 },
    ],
    expectedVersions: { 'T-cyc-1': 1 },
  })
  assert.equal(storage.getTicket('T-cyc-1').goal, 'step 2')

  storage.updateExecutorTags({ executorId: 'exec-1', posTags: ['backend'], negTags: ['review'] }, 610)
  storage.updateExecutorObservedSeq('exec-1', 42, 611)
  storage.commitTicketBatch({
    observeExecutors: [{ ...executor('exec-1'), mode: 'observe', posTags: [], negTags: [], lastObservedSeq: 0, updatedAt: 612 }],
  })
  const execAfterObserve = storage.getExecutor('exec-1')
  assert.equal(execAfterObserve.mode, 'dispatch')
  assert.deepEqual(execAfterObserve.posTags, ['backend'])
  assert.deepEqual(execAfterObserve.negTags, ['review'])
  assert.equal(execAfterObserve.lastObservedSeq, 42)

  // Standalone ticket cannot hijack an unrelated existing topic with existing tickets.
  assert.throws(() => storage.commitTicketBatch({
    tickets: [{ ticketId: 'T-bad-topic', topicId: 'topic-1', goal: 'unrelated', driverId: 'dsh', workspaceCwd: '/tmp/workspace-one', at: 620 }],
  }), /must not attach to unrelated existing topic/)
  // Follow ticket reusing topic updates topicTitle when provided.
  storage.commitTicketBatch({
    tickets: [{
      ticketId: 'T-topic-upd',
      goal: 'follow with title',
      topicTitle: 'Updated Topic One',
      driverId: 'dsh',
      workspaceCwd: '/tmp/workspace-one',
      follows: ['T-1'],
      at: 621,
    }],
  })
  assert.equal(storage.getTopic('topic-1').title, 'Updated Topic One')

  // PlanTrigger monotonicity: once fired, cannot be re-armed or replaced with another trigger kind.
  storage.insertPlan({
    planId: 'plan-mono',
    status: 'active',
    notes: 'monotonic trigger',
    statusReason: null,
    trigger: { kind: 'schedule', timing: { kind: 'at', at: 9999 }, scheduleId: 'sc-1', triggerVersion: 1, firedAt: null, deliveryMessageId: null },
    createdAt: 700,
    updatedAt: 700,
  })
  storage.markPlanTriggerFired('plan-mono', 701, 'msg-1', 701)
  assert.throws(() => storage.setPlanTrigger('plan-mono', {
    kind: 'schedule', timing: { kind: 'at', at: 9999 }, scheduleId: 'sc-1', triggerVersion: 2, firedAt: null, deliveryMessageId: null,
  }, 702), /re-armed/)
  assert.throws(() => storage.setPlanTrigger('plan-mono', {
    kind: 'on_boot', armedBootId: 'boot-2', firedAt: 701,
  }, 702), /cannot replace a fired/)
  const clearedSched = storage.setPlanTrigger('plan-mono', {
    kind: 'schedule', timing: { kind: 'at', at: 9999 }, scheduleId: null, triggerVersion: 1, firedAt: 701, deliveryMessageId: 'msg-1',
  }, 703)
  assert.equal(clearedSched.trigger.scheduleId, null)

  // Seed the executors referenced by the direct running-ticket fixtures below.
  storage.commitTicketBatch({
    observeExecutors: [executor('exec-big'), executor('exec-uniq')],
  })

  // latestReply truncation over 64 KiB preserves pointer and verifyLogProjections remains true.
  storage.commitTicketBatch({
    tickets: [{
      ticketId: 'T-big-reply',
      goal: 'produce giant output',
      driverId: 'dsh',
      workspaceCwd: '/tmp/workspace-one',
      status: 'running',
      executorId: 'exec-big',
      attempts: [{
        attemptNo: 1,
        executorId: 'exec-big',
        dispatchMessageId: 'M-big',
        trigger: 'ria',
        startedAt: 800,
        claimedAt: 800,
        claimedSeq: 5,
        endSeq: null,
        finishedAt: null,
        outcome: 'running',
        error: null,
        summary: null,
      }],
      at: 800,
    }],
  })
  const giant = 'A'.repeat(80 * 1024)
  const settledBig = storage.settleTicket('T-big-reply', 'done', {
    attemptMode: 'finalize_current',
    attemptOutcome: 'done',
    resolution: { outcome: 'done', summary: 'ok' },
    latestReply: giant,
    endSeq: 9,
  }, 'test', 805)
  assert.ok(Buffer.byteLength(settledBig.latestReply, 'utf8') <= 64 * 1024)
  assert.match(settledBig.latestReply, /readTranscript\(executorId=exec-big, claimedSeq=5, endSeq=9\)/)

  // Partial unique index physically forbids two running tickets on the same executor.
  storage.commitTicketBatch({
    tickets: [{
      ticketId: 'T-uniq-1',
      goal: 'running 1',
      driverId: 'dsh',
      workspaceCwd: '/tmp/workspace-one',
      status: 'running',
      executorId: 'exec-uniq',
      attempts: [{ attemptNo: 1, executorId: 'exec-uniq', dispatchMessageId: 'M-u1', trigger: 'ria', startedAt: 810, claimedAt: 810, claimedSeq: 1, endSeq: null, finishedAt: null, outcome: 'running', error: null, summary: null }],
      at: 810,
    }],
  })
  assert.throws(() => storage.commitTicketBatch({
    tickets: [{
      ticketId: 'T-uniq-2',
      goal: 'running 2',
      driverId: 'dsh',
      workspaceCwd: '/tmp/workspace-one',
      status: 'running',
      executorId: 'exec-uniq',
      attempts: [{ attemptNo: 1, executorId: 'exec-uniq', dispatchMessageId: 'M-u2', trigger: 'ria', startedAt: 811, claimedAt: 811, claimedSeq: 2, endSeq: null, finishedAt: null, outcome: 'running', error: null, summary: null }],
      at: 811,
    }],
  }), /UNIQUE constraint failed/)

  // ExecutorRegistry: validates driverId, triggers onDriverReady on late register, isolates throwing listeners.
  const reg = new ExecutorRegistry()
  const readyDrivers = []
  reg.onDriverReady(id => { throw new Error('boom') })
  reg.onDriverReady(id => readyDrivers.push(id))
  const lateDriver = new SimExecutorDriver({ driverId: 'dsh:remote-box' })
  reg.registerDriver(lateDriver)
  assert.deepEqual(readyDrivers, ['dsh:remote-box'])
  assert.throws(() => reg.registerDriver(new SimExecutorDriver({ driverId: 'invalid-driver' })), /invalid driverId/)

  assert.equal(storage.verifyLogProjections(), true)
  console.log('storage, logs, FK rebuild, cognition and state config tests passed')
} finally {
  storage.close()
  // Keep the temporary directory cleanup deterministic.
  const { rmSync } = await import('node:fs')
  rmSync(root, { recursive: true, force: true })
}
