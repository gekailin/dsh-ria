import assert from 'node:assert/strict'
import { createInspectorSessionReviewTools } from '../../lib/supervisor/inspector/session-review/index.ts'
import { SessionReviewStore } from '../../lib/supervisor/inspector/session-review/session-store.ts'
import { createInspectorReadonlyTools } from '../../lib/supervisor/inspector/readonly-tools.ts'

const liveHeader = {
  id: 'session-11111111-1111-1111-1111-111111111111',
  createdAt: 1000,
  cwd: '/tmp/proj',
  agentPreset: 'standard',
}
const archivedHeader = {
  id: 'session-22222222-2222-2222-2222-222222222222',
  createdAt: 900,
  cwd: '/tmp/other',
}

function makeEvents(secret = 'sk-proj-1234567890abcdefghij') {
  return [
    { type: 'session/title', seq: 0, time: 1000, data: { title: 'Demo Session' } },
    { type: 'model/selection', seq: 1, time: 1001, data: { provider: 'deepseek', model: 'deepseek-chat' } },
    { type: 'turn/start', seq: 2, time: 1010, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 3,
      time: 1011,
      data: {
        source: { kind: 'user' },
        content: `Fix bug with ${secret}<system-reminder>cwd=/tmp</system-reminder>\nTime sampled while preparing turn 1, step 1: 2026-12-04`,
      },
    },
    { type: 'step/start', seq: 4, time: 1012, data: { turn: 1, step: 1 } },
    {
      type: 'tool/call',
      seq: 5,
      time: 1020,
      data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'cat /tmp/missing.txt' }) },
    },
    {
      type: 'tool/result',
      seq: 6,
      time: 1050,
      data: {
        turn: 1,
        step: 1,
        message: {
          toolCallId: 'c1',
          isError: true,
          content: [{ type: 'text', text: 'cat: /tmp/missing.txt: No such file or directory [exit code: 1]' }],
        },
      },
    },
    {
      type: 'assistant/message',
      seq: 7,
      time: 1100,
      data: {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: 'Fixed it.' }] },
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 80, totalTokens: 200 },
      },
    },
    { type: 'step/end', seq: 8, time: 1101, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 9, time: 1102, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

function makeHost(options = {}) {
  const calls = { snapshotEvents: 0, stat: 0, open: 0, read: 0, list: 0 }
  const events = options.events ?? makeEvents()
  const live = options.live === true
    ? {
        id: liveHeader.id,
        header: liveHeader,
        snapshotEvents() {
          calls.snapshotEvents += 1
          return events
        },
      }
    : undefined
  let revision = options.revision ?? 'rev-1'
  const host = {
    sessions: { get: id => (live && id === liveHeader.id ? live : undefined) },
    sessionProjectionCache: {
      cachedSnapshot(header) {
        if (header.id === archivedHeader.id) return { values: { title: 'Archived', sessionStats: { turns: 2, steps: 4 } } }
        return {
          values: {
            title: header.id === liveHeader.id ? 'Cached Title' : null,
            sessionStats: { turns: 1, steps: 1 },
            modelSelection: { provider: 'deepseek', model: 'deepseek-chat' },
            turnBoundary: { lastTurn: 1, openTurnStartSeq: null },
          },
        }
      },
    },
    workspaceRegistry: { archivedSessionIds: [archivedHeader.id] },
    sessionPersistence: {
      async list() {
        calls.list += 1
        return [
          { id: liveHeader.id, header: liveHeader, mtimeMs: 1102 },
          { id: archivedHeader.id, header: archivedHeader, mtimeMs: 950 },
        ]
      },
      async stat(id) {
        calls.stat += 1
        if (id === liveHeader.id) return { id, header: liveHeader, mtimeMs: 1102, revision }
        if (id === archivedHeader.id) return { id, header: archivedHeader, mtimeMs: 950, revision: 'arch' }
        return undefined
      },
      async open(id) {
        calls.open += 1
        const header = id === liveHeader.id ? liveHeader : archivedHeader
        return {
          id,
          header,
          async read() {
            calls.read += 1
            return { events }
          },
          async close() {},
        }
      },
    },
  }
  return {
    host,
    calls,
    setRevision(next) { revision = next },
    events,
  }
}

const riaStorage = {
  getExecutor(id) {
    if (id !== liveHeader.id) return null
    return {
      executorId: id,
      driverId: 'dsh',
      title: 'Demo',
      cwd: '/tmp/proj',
      mode: 'dispatch',
      sandboxMode: null,
      permissionPreset: null,
      createdBy: 'ria',
      posTags: ['coding'],
      negTags: [],
      tags: ['t1'],
      profiledAt: 1234,
      lastObservedSeq: 10,
      model: null,
      archived: false,
      createdAt: 1000,
      updatedAt: 1100,
    }
  },
}

async function call(toolset, name, args) {
  const tool = toolset.get(name)
  assert.ok(tool, `tool ${name} should exist`)
  assert.equal(tool.isConcurrencySafe(), true)
  return await tool.execute(args, { signal: new AbortController().signal })
}

// 1. Six renamed tools, strict argument validation, and no conflict with Step 2 readonly tools.
{
  const env = makeHost({ live: true })
  const toolset = createInspectorSessionReviewTools({ host: env.host, storage: riaStorage })
  assert.deepEqual([...toolset.names], [
    'ria_inspector_list_sessions',
    'ria_inspector_session_summary',
    'ria_inspector_turn_outline',
    'ria_inspector_read_turns',
    'ria_inspector_diagnose',
    'ria_inspector_search_events',
  ])
  for (const tool of toolset.tools) {
    assert.equal(tool.isConcurrencySafe(), true)
    assert.ok(tool.output.schema && typeof tool.output.render === 'function')
  }
  const bad = await call(toolset, 'ria_inspector_session_summary', { session_id: 'x', unknown: 1 })
  assert.match(bad.error, /Unknown parameter/)
  const missing = await call(toolset, 'ria_inspector_read_turns', { session_id: 'x' })
  assert.match(missing.error, /Missing required parameter "turns"/)
  const readonly = createInspectorReadonlyTools({
    registry: { listSessions: async () => [], readTranscript: async () => '', replaySince: async () => [] },
    storage: riaStorage,
    riaRoot: '/tmp',
  })
  const overlap = readonly.names.filter(name => toolset.names.includes(name))
  assert.deepEqual(overlap, [])
  assert.equal(readonly.names.some(name => name.startsWith('ria_session_review_')), false)
}

// 2. Live sessions use snapshotEvents() with zero persistence reads; cold sessions use revision-cached stat + open.
{
  const liveEnv = makeHost({ live: true })
  const liveStore = new SessionReviewStore(liveEnv.host)
  const live = await liveStore.loadSession(liveHeader.id)
  assert.equal(liveEnv.calls.snapshotEvents, 1)
  assert.equal(liveEnv.calls.stat, 0)
  assert.equal(liveEnv.calls.open, 0)
  assert.equal(live.turns.length, 1)

  const coldEnv = makeHost({ live: false })
  const coldStore = new SessionReviewStore(coldEnv.host, { getMaxCacheEntries: () => 8 })
  await coldStore.loadSession(liveHeader.id)
  const opensAfterFirst = coldEnv.calls.open
  await coldStore.loadSession(liveHeader.id)
  assert.equal(coldEnv.calls.open, opensAfterFirst, 'same revision must reuse LRU cache')
  coldEnv.setRevision('rev-2')
  await coldStore.loadSession(liveHeader.id)
  assert.equal(coldEnv.calls.open, opensAfterFirst + 1, 'changed revision must reopen')
}

// 3. Ria profile enrichment, filtering, sort and pagination.
{
  const env = makeHost({ live: true })
  const toolset = createInspectorSessionReviewTools({ host: env.host, storage: riaStorage })
  const all = await call(toolset, 'ria_inspector_list_sessions', { offset: 0, limit: 10 })
  assert.equal(all.total, 1)
  assert.equal(all.items[0].sessionId, liveHeader.id)
  assert.equal(all.items[0].ria.mode, 'dispatch')
  assert.equal(all.items[0].ria.createdBy, 'ria')
  assert.deepEqual(all.items[0].ria.posTags, ['coding'])
  const withArchived = await call(toolset, 'ria_inspector_list_sessions', { include_archived: true, limit: 10 })
  assert.equal(withArchived.total, 2)
  const query = await call(toolset, 'ria_inspector_list_sessions', { query: 'cached' })
  assert.equal(query.total, 1)
  const badTime = await call(toolset, 'ria_inspector_list_sessions', { since: 'not-a-date' })
  assert.match(badTime.error, /Invalid "since" timestamp/)
}

// 4. Secret redaction, reminder stripping / recovery, summary and diagnostics.
{
  const env = makeHost({ live: true })
  const toolset = createInspectorSessionReviewTools({ host: env.host, storage: riaStorage })
  const summary = await call(toolset, 'ria_inspector_session_summary', { session_id: liveHeader.id })
  assert.equal(summary.meta.sessionId, liveHeader.id)
  assert.equal(summary.outcome.lastTurnStatus, 'completed')
  const details = await call(toolset, 'ria_inspector_read_turns', {
    session_id: liveHeader.id,
    turns: [1],
    detail: 'messages',
    max_chars_per_block: 400,
  })
  assert.equal(details.turns[0].userMessages[0], 'Fix bug with [REDACTED_KEY]')
  assert.deepEqual(details.turns[0].strippedUserNoise, { systemReminders: 1, timeHeaders: 1 })
  const noisy = await call(toolset, 'ria_inspector_read_turns', {
    session_id: liveHeader.id,
    turns: [1],
    detail: 'messages',
    include_user_noise: true,
  })
  assert.ok(noisy.turns[0].userMessages[0].includes('<system-reminder>cwd=/tmp</system-reminder>'))
  const diagnosis = await call(toolset, 'ria_inspector_diagnose', {
    session_id: liveHeader.id,
    categories: ['tool_failures', 'tmp_sandbox'],
  })
  assert.ok(diagnosis.diagnostics.tool_failures.totalToolFailures >= 1)
  const search = await call(toolset, 'ria_inspector_search_events', {
    session_id: liveHeader.id,
    pattern: 'missing',
    scope: ['tool_result'],
  })
  assert.ok(search.totalMatches >= 1)
  assert.equal(search.hits[0].scope, 'tool_result')
}

// 5. Turn outline pagination, compact mode and filters.
{
  const events = []
  let seq = 0
  for (let turn = 1; turn <= 60; turn += 1) {
    events.push({ type: 'turn/start', seq: seq++, time: turn * 1000, data: { turn } })
    events.push({ type: 'user/message', seq: seq++, time: turn * 1000 + 1, data: { source: { kind: 'user' }, content: 'u' + turn } })
    events.push({ type: 'step/start', seq: seq++, time: turn * 1000 + 2, data: { turn, step: 1 } })
    events.push({
      type: 'assistant/message',
      seq: seq++,
      time: turn * 1000 + 3,
      data: { turn, step: 1, message: { content: [{ type: 'text', text: 'a' + turn }] } },
    })
    events.push({ type: 'step/end', seq: seq++, time: turn * 1000 + 4, data: { turn, step: 1 } })
    events.push({
      type: 'turn/end',
      seq: seq++,
      time: turn * 1000 + 5,
      data: { turn, reason: { kind: turn % 10 === 0 ? 'error' : 'completed', ...(turn % 10 === 0 ? { error: { code: 'E', message: 'boom' } } : {}) } },
    })
  }
  const env = makeHost({ live: true, events })
  const toolset = createInspectorSessionReviewTools({ host: env.host })
  const oversized = await call(toolset, 'ria_inspector_turn_outline', {
    session_id: liveHeader.id,
    limit: 150,
    compact: false,
  })
  assert.match(oversized.error, /exceeds maximum 100/)
  const compact = await call(toolset, 'ria_inspector_turn_outline', {
    session_id: liveHeader.id,
    limit: 150,
    compact: true,
  })
  assert.equal(compact.turns.length, 150 > 60 ? 60 : 150)
  assert.equal('assistantPreview' in compact.turns[0], false)
  const errorsOnly = await call(toolset, 'ria_inspector_turn_outline', {
    session_id: liveHeader.id,
    filter: 'errors',
    limit: 20,
  })
  assert.ok(errorsOnly.turns.length > 0)
  assert.ok(errorsOnly.turns.every(item => item.flags.includes('turn_error')))
}

console.log('28-inspector-session-review ok')
