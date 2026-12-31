import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AcpDriver } from '../../dist/executor/acp/index.js'
import { applyRiaPlugin } from '../../dist/index.js'
import { readDailyLogsSync, utcDate } from '../../lib/storage/daily-logs.ts'
import { FakeDshHost } from '../support/fake-dsh-host.ts'
import { makeHarness } from '../support/harness.ts'

const fakeAcp = fileURLToPath(new URL('../support/fake-acp-server.mjs', import.meta.url))
const drivers = []
const cleanups = []

function makeRoot(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function createDriver(name, env = {}, options = {}) {
  const driver = new AcpDriver({
    name,
    command: process.execPath,
    args: [fakeAcp],
    env,
    ...options,
  })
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

function readTrace(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line))
}

async function waitForCount(collector, type, previous, label, predicate = () => true) {
  for (let i = 0; i < 50000; i += 1) {
    const matches = collector.events.filter(event => event.type === type && predicate(event))
    if (matches.length > previous) return matches[matches.length - 1]
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error(`timed out waiting for ${label}; recent=${JSON.stringify(collector.events.slice(-8))}`)
}

async function cleanup() {
  for (const driver of drivers.splice(0).reverse()) {
    try { driver.dispose() } catch { /* ignore */ }
  }
  for (const cleanupFn of cleanups.splice(0).reverse()) {
    try { await cleanupFn() } catch { /* ignore */ }
  }
}

try {
  // 1. Handshake, capabilities, create/list/probe, dispatch stopReason mapping,
  //    image prompts, transcript/replay and session configuration updates.
  {
    const preloadCwd = makeRoot('acp-preload-')
    const cwd = makeRoot('acp-cwd-')
    const imagePath = join(cwd, 'tiny.png')
    writeFileSync(imagePath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    const driver = createDriver('main', { FAKE_ACP_PRELOAD: '1', FAKE_ACP_CWD: preloadCwd })
    const collector = collect(driver)

    assert.deepEqual(driver.capabilities, {
      supportsMidTurnSteer: false,
      supportsImages: false,
      supportsReadOnlyInspector: false,
    })
    const listed = await driver.listSessions()
    assert.ok(listed.some(item => item.executorId === 'acp:main:ses_preloaded'))
    assert.equal(driver.capabilities.supportsImages, true, 'initialize promptCapabilities.image maps to supportsImages')
    assert.equal(driver.capabilities.supportsMidTurnSteer, false, 'ACP v1 baseline keeps mid-turn steer off')
    const preloadedProbe = await driver.probe('acp:main:ses_preloaded')
    assert.equal(preloadedProbe.status, 'idle')
    assert.equal(driver.capabilities.supportsReadOnlyInspector, false, 'ACP never advertises Ria read-only inspector capability')

    const snapshot = await driver.create({ cwd, title: 'ACP main', sandboxMode: 'workspace-write' })
    assert.equal(snapshot.driverId, 'acp:main')
    assert.ok(snapshot.executorId.startsWith('acp:main:'))
    assert.equal(snapshot.title, 'ACP main')
    assert.equal(snapshot.cwd, cwd)
    assert.equal(snapshot.archived, false)
    assert.equal(snapshot.sandboxMode, 'workspace-write')
    assert.equal(snapshot.permissionPreset, 'build')
    assert.deepEqual(snapshot.model, { provider: 'opencode', model: 'model-a' })
    assert.deepEqual(await driver.probe(snapshot.executorId), { status: 'idle', lastSeq: 0 })
    assert.ok((await driver.listSessions()).some(item => item.executorId === snapshot.executorId))

    let previousTurns = count(collector, 'turn_end')
    const firstDispatch = await driver.dispatch(snapshot.executorId, { messageId: 'm1', text: 'hello' })
    assert.deepEqual(firstDispatch, { messageId: 'm1', baseSeq: 0 })
    const firstEnd = await waitForCount(collector, 'turn_end', previousTurns, 'first turn_end')
    assert.equal(firstEnd.seq, 1)
    assert.equal(firstEnd.stopReason, 'completed')
    assert.equal(firstEnd.finalText, 'echo:hello|images=0')
    assert.equal(count(collector, 'input_committed'), 0, 'ACP dispatch is immediately claimed and does not emit input_committed')
    assert.deepEqual(await driver.replaySince(snapshot.executorId, 0), [firstEnd])
    assert.equal((await driver.probe(snapshot.executorId)).lastSeq, 1)
    assert.equal((await driver.readTranscript(snapshot.executorId)).text, 'echo:hello|images=0')

    const dispatchAndWait = async (messageId, text, extra = {}) => {
      const previous = count(collector, 'turn_end')
      const dispatched = await driver.dispatch(snapshot.executorId, { messageId, text, ...extra })
      const ended = await waitForCount(collector, 'turn_end', previous, `${messageId} turn_end`)
      return { dispatched, ended }
    }
    const limited = await dispatchAndWait('m2', 'LIMIT test')
    assert.equal(limited.dispatched.baseSeq, 1, 'next dispatch baseSeq advances only by emitted sequenced events')
    assert.equal(limited.ended.seq, 2)
    assert.equal(limited.ended.stopReason, 'limit')
    const maxTokens = await dispatchAndWait('m3', 'MAXTOKENS test')
    assert.equal(maxTokens.ended.seq, 3)
    assert.equal(maxTokens.ended.stopReason, 'limit')
    const refused = await dispatchAndWait('m4', 'REFUSAL test')
    assert.equal(refused.ended.seq, 4)
    assert.equal(refused.ended.stopReason, 'refusal')
    const failed = await dispatchAndWait('m5', 'ERROR test')
    assert.equal(failed.ended.seq, 5)
    assert.equal(failed.ended.stopReason, 'error')
    assert.equal(failed.ended.error, 'fake prompt failure')
    assert.equal(failed.ended.finalText, '')

    const imageTurn = await dispatchAndWait('m6', 'hello image', {
      attachments: [{ path: imagePath, mime: 'image/png', name: 'tiny.png' }],
    })
    assert.equal(imageTurn.dispatched.baseSeq, 5)
    assert.equal(imageTurn.ended.stopReason, 'completed')
    assert.equal(imageTurn.ended.finalText, 'echo:hello image|images=1')

    const turnOne = await driver.readTranscript(snapshot.executorId, { toSeq: 0 })
    assert.equal(turnOne.text, 'echo:hello|images=0')
    const laterTurns = await driver.readTranscript(snapshot.executorId, { fromSeq: 1 })
    assert.equal(laterTurns.text.includes('echo:hello|images=0'), false, 'prior transcript segment is excluded when fromSeq advances')
    assert.ok(laterTurns.text.includes('echo:hello image|images=1'))
    const tail = await driver.readTranscript(snapshot.executorId, { maxChars: 5 })
    assert.equal(tail.text.length, 5)

    const metaBefore = count(collector, 'meta_changed')
    await driver.updateSession(snapshot.executorId, {
      title: 'Renamed ACP',
      model: { provider: 'opencode', model: 'model-b' },
    })
    const metaAfter = await waitForCount(collector, 'meta_changed', metaBefore, 'title/model meta_changed')
    assert.equal(metaAfter.patch.title, 'Renamed ACP')
    assert.deepEqual(metaAfter.patch.model, { provider: 'opencode', model: 'model-b' })
    let current = (await driver.listSessions()).find(item => item.executorId === snapshot.executorId)
    assert.equal(current.title, 'Renamed ACP')
    assert.deepEqual(current.model, { provider: 'opencode', model: 'model-b' })

    const models = await driver.listModels()
    assert.deepEqual(models.map(item => `${item.provider}/${item.model}`).sort(), [
      'opencode/model-a',
      'opencode/model-b',
      'other/model-c',
    ])

    const permBefore = count(collector, 'meta_changed')
    await driver.updateSession(snapshot.executorId, { permission: 'plan' })
    const permMeta = await waitForCount(collector, 'meta_changed', permBefore, 'plan mode meta_changed')
    assert.equal(permMeta.patch.permissionPreset, 'plan')
    assert.equal(permMeta.patch.sandboxMode, 'read-only')
    current = (await driver.listSessions()).find(item => item.executorId === snapshot.executorId)
    assert.equal(current.permissionPreset, 'plan')
    assert.equal(current.sandboxMode, 'read-only')

    const sandboxBefore = count(collector, 'meta_changed')
    await driver.updateSession(snapshot.executorId, { sandboxMode: 'workspace-write' })
    const sandboxMeta = await waitForCount(collector, 'meta_changed', sandboxBefore, 'sandbox meta_changed')
    assert.equal(sandboxMeta.patch.sandboxMode, 'workspace-write')
    current = (await driver.listSessions()).find(item => item.executorId === snapshot.executorId)
    assert.equal(current.permissionPreset, 'build')
    assert.equal(current.sandboxMode, 'workspace-write')

    const replayed = await driver.replaySince(snapshot.executorId, 0)
    assert.ok(replayed.every(event => typeof event.seq === 'number'))
    assert.equal(replayed.some(event => event.type === 'meta_changed'), false)

    const archiveBefore = count(collector, 'meta_changed')
    await driver.archive(snapshot.executorId)
    const archiveMeta = await waitForCount(collector, 'meta_changed', archiveBefore, 'archive meta_changed')
    assert.equal(archiveMeta.patch.archived, true)
    assert.equal((await driver.probe(snapshot.executorId)).status, 'archived')
  }

  // 1b. A user session discovered through session/list is never remotely
  //     closed or deleted on archive; only sessions created by this driver
  //     instance (session/new) keep the close/delete behavior.
  {
    const cwd = makeRoot('acp-archive-user-cwd-')
    const traceRoot = makeRoot('acp-archive-trace-')
    const traceFile = join(traceRoot, 'trace.jsonl')
    const driver = createDriver('archive', {
      FAKE_ACP_PRELOAD: '1',
      FAKE_ACP_CWD: cwd,
      FAKE_ACP_TRACE_FILE: traceFile,
    })
    const collector = collect(driver)
    const listed = await driver.listSessions()
    const preloaded = listed.find(item => item.executorId === 'acp:archive:ses_preloaded')
    assert.ok(preloaded, 'preloaded user session must be discoverable')
    await driver.probe(preloaded.executorId)
    const metaBefore = count(collector, 'meta_changed')
    await driver.archive(preloaded.executorId, { permanent: true })
    const meta = await waitForCount(collector, 'meta_changed', metaBefore, 'user archive meta_changed')
    assert.equal(meta.patch.archived, true)
    assert.equal((await driver.probe(preloaded.executorId)).status, 'archived')
    assert.deepEqual(readTrace(traceFile), [], 'discovered user ACP session must not be closed or deleted')

    const riaOwned = await driver.create({ cwd, title: 'Ria-owned ACP session' })
    const riaRaw = riaOwned.executorId.slice('acp:archive:'.length)
    await driver.archive(riaOwned.executorId)
    const afterClose = readTrace(traceFile)
    assert.ok(
      afterClose.some(entry => entry.method === 'session/close' && entry.sessionId === riaRaw),
      'Ria-created ACP session is closed on archive',
    )

    const riaPermanent = await driver.create({ cwd, title: 'Ria-owned ACP permanent' })
    const permanentRaw = riaPermanent.executorId.slice('acp:archive:'.length)
    await driver.archive(riaPermanent.executorId, { permanent: true })
    const afterDelete = readTrace(traceFile)
    assert.ok(
      afterDelete.some(entry => entry.method === 'session/delete' && entry.sessionId === permanentRaw),
      'Ria-created permanent ACP archive uses session/delete',
    )
  }

  // 1c. Raw forward sends plain content to the existing ACP session through
  //     session/prompt. It emits input_committed(origin='ria_forward') and a
  //     normal turn_end without recreating the session or changing its model or
  //     configuration. Busy sessions queue forwards; cancel can remove them.
  {
    const cwd = makeRoot('acp-forward-cwd-')
    const traceRoot = makeRoot('acp-forward-trace-')
    const traceFile = join(traceRoot, 'trace.jsonl')
    const driver = createDriver('forward', {
      FAKE_ACP_PRELOAD: '1',
      FAKE_ACP_CWD: cwd,
      FAKE_ACP_TRACE_FILE: traceFile,
    })
    const collector = collect(driver)
    const target = 'acp:forward:ses_preloaded'
    await driver.listSessions()
    await driver.probe(target)
    const before = (await driver.listSessions()).find(item => item.executorId === target)
    assert.ok(before)
    assert.deepEqual(before.model, { provider: 'opencode', model: 'model-a' })
    const beforeMode = before.permissionPreset
    const beforeSandbox = before.sandboxMode

    const forwarded = await driver.forward(target, 'raw-forward text', { requestId: 'fwd-1' })
    assert.deepEqual(forwarded, { messageId: 'fwd-1' })
    const input = collector.events.find(event => event.type === 'input_committed')
    assert.ok(input, 'forward must emit input_committed')
    assert.equal(input.origin, 'ria_forward')
    assert.equal(input.messageId, 'fwd-1')
    assert.equal(input.text, 'raw-forward text')
    const end = await waitForCount(collector, 'turn_end', 0, 'forward turn_end')
    assert.equal(end.stopReason, 'completed')
    assert.equal(end.finalText, 'echo:raw-forward text|images=0')
    assert.equal(end.seq, input.seq + 1)
    assert.equal((await driver.readTranscript(target)).text, 'echo:raw-forward text|images=0')

    const after = (await driver.listSessions()).find(item => item.executorId === target)
    assert.deepEqual(after.model, before.model)
    assert.equal(after.permissionPreset, beforeMode)
    assert.equal(after.sandboxMode, beforeSandbox)
    const traceAfterForward = readTrace(traceFile)
    assert.equal(traceAfterForward.filter(entry => entry.method === 'session/prompt').length, 1)
    assert.equal(traceAfterForward.some(entry => entry.method === 'session/new'), false)
    assert.equal(
      traceAfterForward.some(entry => entry.method === 'session/set_config_option' || entry.method === 'session/set_mode'),
      false,
      'forward must not rewrite the existing session configuration',
    )

    await assert.rejects(
      () => driver.forward('acp:forward:ses_missing', 'x', { requestId: 'fwd-missing' }),
      /unknown ACP session|unreachable/,
    )

    // A forward queued behind a running prompt is removed when cancel names it.
    const promptsBeforeBusy = readTrace(traceFile).filter(entry => entry.method === 'session/prompt').length
    const turnsBeforeQueuedRemoval = count(collector, 'turn_end')
    await driver.dispatch(target, { messageId: 'fwd-busy', text: 'HANG' })
    const removed = await driver.forward(target, 'forward queued behind hang', { requestId: 'fwd-queued' })
    assert.deepEqual(removed, { messageId: 'fwd-queued' })
    assert.equal(count(collector, 'input_committed', event => event.messageId === 'fwd-queued'), 0)
    const cancelled = await driver.cancel(target, { removeMessageIds: ['fwd-queued'], abortTurn: true })
    assert.equal(cancelled.signalSent, true)
    assert.ok(cancelled.removedMessageIds.includes('fwd-queued'))
    const aborted = await waitForCount(collector, 'turn_end', turnsBeforeQueuedRemoval, 'cancel queued forward turn_end')
    assert.equal(aborted.stopReason, 'aborted')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(count(collector, 'input_committed', event => event.messageId === 'fwd-queued'), 0)
    assert.equal(readTrace(traceFile).filter(entry => entry.method === 'session/prompt').length, promptsBeforeBusy + 1)

    // A queued forward that is not removed is delivered after the running turn.
    const turnsBeforeQueuedDelivery = count(collector, 'turn_end')
    await driver.dispatch(target, { messageId: 'fwd-busy-2', text: 'HANG' })
    const queued = await driver.forward(target, 'forward after hang', { requestId: 'fwd-after' })
    assert.deepEqual(queued, { messageId: 'fwd-after' })
    assert.equal(count(collector, 'input_committed', event => event.messageId === 'fwd-after'), 0)
    const cancelRunning = await driver.cancel(target, { abortTurn: true })
    assert.equal(cancelRunning.signalSent, true)
    const runningEnd = await waitForCount(collector, 'turn_end', turnsBeforeQueuedDelivery, 'busy cancel turn_end')
    assert.equal(runningEnd.stopReason, 'aborted')
    const queuedEnd = await waitForCount(collector, 'turn_end', turnsBeforeQueuedDelivery + 1, 'queued forward turn_end')
    assert.equal(queuedEnd.stopReason, 'completed')
    assert.equal(queuedEnd.finalText, 'echo:forward after hang|images=0')
    const queuedInput = collector.events.find(event => event.type === 'input_committed' && event.messageId === 'fwd-after')
    assert.ok(queuedInput)
    assert.equal(queuedInput.origin, 'ria_forward')
  }

  // 1d. ACP model selection is best-effort: a missing model option, an
  //     unsupported model, or a placeholder must never fail create/update or
  //     replace the session's current model. Forwarding still works on an ACP
  //     session that exposes no model config option.
  {
    const cwd = makeRoot('acp-model-skip-cwd-')
    const chatModel = { provider: 'mccodex', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }

    const noModelTraceFile = join(makeRoot('acp-no-model-trace-'), 'trace.jsonl')
    const noModel = createDriver('nomodel', {
      FAKE_ACP_NO_MODEL: '1',
      FAKE_ACP_CWD: cwd,
      FAKE_ACP_TRACE_FILE: noModelTraceFile,
    })
    const noModelCollector = collect(noModel)
    const noModelSession = await noModel.create({
      cwd,
      title: 'No model option',
      model: chatModel,
      sandboxMode: 'workspace-write',
    })
    assert.equal(noModelSession.model, undefined, 'agent without model option keeps its default model state')
    await noModel.updateSession(noModelSession.executorId, {
      model: { provider: 'mccodex', model: 'MODEL_PLACEHOLDER_M532' },
    })
    await noModel.forward(noModelSession.executorId, 'forward without model config', { requestId: 'nm-fwd' })
    const noModelEnd = await waitForCount(noModelCollector, 'turn_end', 0, 'no-model forward turn_end')
    assert.equal(noModelEnd.stopReason, 'completed')
    assert.equal(noModelEnd.finalText, 'echo:forward without model config|images=0')
    assert.equal((await noModel.listSessions()).find(item => item.executorId === noModelSession.executorId).model, undefined)
    assert.equal(
      readTrace(noModelTraceFile).some(entry => entry.method === 'session/set_config_option'),
      false,
      'missing model option must skip model selection without calling ACP',
    )

    const offeredTraceFile = join(makeRoot('acp-offered-model-trace-'), 'trace.jsonl')
    const offered = createDriver('offered', {
      FAKE_ACP_CWD: cwd,
      FAKE_ACP_TRACE_FILE: offeredTraceFile,
    })
    const offeredSession = await offered.create({ cwd, title: 'Offered model', model: chatModel })
    assert.deepEqual(offeredSession.model, { provider: 'opencode', model: 'model-a' }, 'unsupported Chat model must not replace the ACP default')
    const placeholderSession = await offered.create({
      cwd,
      title: 'Placeholder model',
      model: { provider: 'mccodex', model: 'MODEL_PLACEHOLDER_M532' },
    })
    assert.deepEqual(placeholderSession.model, { provider: 'opencode', model: 'model-a' })
    await offered.updateSession(placeholderSession.executorId, { model: chatModel })
    const current = (await offered.listSessions()).find(item => item.executorId === placeholderSession.executorId)
    assert.deepEqual(current.model, { provider: 'opencode', model: 'model-a' })
    assert.equal(
      readTrace(offeredTraceFile).some(entry => entry.method === 'session/set_config_option'),
      false,
      'unsupported and placeholder models must be skipped without touching session configuration',
    )
  }

  // 1e. ACP legacy models catalog: currentModelId drives the initial model,
  //     availableModels feeds listModels, and switching uses session/set_model.
  {
    const cwd = makeRoot('acp-models-cwd-')
    const traceFile = join(makeRoot('acp-models-trace-'), 'trace.jsonl')
    const driver = createDriver('models-fallback', {
      FAKE_ACP_NO_MODEL: '1',
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_CWD: cwd,
      FAKE_ACP_TRACE_FILE: traceFile,
    })
    const created = await driver.create({
      cwd,
      title: 'Legacy models session',
      model: { provider: 'legacy', model: 'model-y' },
    })
    assert.deepEqual(created.model, { provider: 'legacy', model: 'model-y' })
    assert.equal(
      readTrace(traceFile).some(entry => entry.method === 'session/set_config_option'),
      false,
      'models fallback must not call set_config_option without a model config option',
    )
    assert.ok(
      readTrace(traceFile).some(entry => entry.method === 'session/set_model'),
      'switching a legacy models session must call session/set_model',
    )
    assert.deepEqual(
      (await driver.listModels()).map(item => `${item.provider}/${item.model}`).sort(),
      ['legacy/model-x', 'legacy/model-y'],
    )
    await driver.updateSession(created.executorId, { model: { provider: 'legacy', model: 'model-x' } })
    const current = (await driver.listSessions()).find(item => item.executorId === created.executorId)
    assert.deepEqual(current.model, { provider: 'legacy', model: 'model-x' })
    assert.equal(
      readTrace(traceFile).filter(entry => entry.method === 'session/set_model').length,
      2,
      'each actual legacy model switch calls session/set_model once',
    )
  }

  // 1f. An empty model configOption must fall back to models/session/set_model.
  {
    const cwd = makeRoot('acp-empty-model-option-cwd-')
    const traceFile = join(makeRoot('acp-empty-model-option-trace-'), 'trace.jsonl')
    const driver = createDriver('empty-model-option', {
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_EMPTY_MODEL_OPTIONS: '1',
      FAKE_ACP_CWD: cwd,
      FAKE_ACP_TRACE_FILE: traceFile,
    })
    const created = await driver.create({
      cwd,
      title: 'Empty model option',
      model: { provider: 'legacy', model: 'model-y' },
    })
    assert.deepEqual(created.model, { provider: 'legacy', model: 'model-y' })
    assert.equal(
      readTrace(traceFile).some(entry => entry.method === 'session/set_config_option'),
      false,
      'an empty model configOption must not receive a models catalog value',
    )
    assert.ok(
      readTrace(traceFile).some(entry => entry.method === 'session/set_model'),
      'empty model configOption must fall back to session/set_model',
    )
    assert.deepEqual(
      (await driver.listModels()).map(item => `${item.provider}/${item.model}`).sort(),
      ['legacy/model-x', 'legacy/model-y'],
    )
  }

  // 1g. An explicit provider must not be bypassed by a bare model value or label.
  {
    const cwd = makeRoot('acp-model-provider-cwd-')
    const traceFile = join(makeRoot('acp-model-provider-trace-'), 'trace.jsonl')
    const driver = createDriver('model-provider', {
      FAKE_ACP_CWD: cwd,
      FAKE_ACP_TRACE_FILE: traceFile,
    })
    const created = await driver.create({ cwd, title: 'Provider match' })
    for (const model of [
      { provider: 'wrong', model: 'opencode/model-a' },
      { provider: 'wrong', model: 'OpenCode / Model A' },
    ]) {
      await driver.updateSession(created.executorId, { model })
    }
    assert.equal(
      readTrace(traceFile).some(entry => entry.method === 'session/set_config_option'),
      false,
      'explicit provider mismatch must not fall through to bare value or label matching',
    )
    const unchanged = (await driver.listSessions()).find(item => item.executorId === created.executorId)
    assert.deepEqual(unchanged.model, { provider: 'opencode', model: 'model-a' })
    await driver.updateSession(created.executorId, { model: { model: 'opencode/model-b' } })
    assert.equal(
      readTrace(traceFile).filter(entry => entry.method === 'session/set_config_option').length,
      1,
      'omitting provider still allows bare model matching',
    )
  }

  // 2. Permission requests go through the interaction bridge; allow-once is the
  //    only allow kind selected, and missing/unmanaged bridges default to cancel.
  {
    const cwd = makeRoot('acp-permission-')
    const driver = createDriver('perm')
    const collector = collect(driver)
    const snapshot = await driver.create({ cwd, title: 'ACP permission' })
    const interactions = []
    let decisionMode = 'allow'
    const bridge = {
      isManaged: id => id === snapshot.executorId,
      onInteraction: async request => {
        interactions.push(request)
        if (decisionMode === 'allow') return { kind: 'allow_once' }
        if (decisionMode === 'reject') return { kind: 'reject' }
        return await new Promise(resolve => {
          if (request.signal.aborted) { resolve({ kind: 'cancelled' }); return }
          request.signal.addEventListener('abort', () => resolve({ kind: 'cancelled' }), { once: true })
        })
      },
    }
    const unsetBridge = driver.setInteractionBridge(bridge)
    const runPermissionTurn = async (messageId, text) => {
      const previous = count(collector, 'turn_end')
      await driver.dispatch(snapshot.executorId, { messageId, text })
      return await waitForCount(collector, 'turn_end', previous, `${messageId} permission turn_end`)
    }

    const allowed = await runPermissionTurn('p1', 'PERMISSION allow')
    assert.equal(allowed.stopReason, 'completed')
    assert.equal(allowed.finalText, 'perm permission=allow-1')
    assert.equal(allowed.finalText.includes('always-1'), false)
    assert.equal(interactions.length, 1)
    assert.equal(interactions[0].kind, 'approval')
    assert.equal(interactions[0].toolName, 'Run risky tool')
    assert.ok(interactions[0].requestId.startsWith('acp-permission-'))
    assert.equal(interactions[0].signal.aborted, false)

    decisionMode = 'reject'
    const rejected = await runPermissionTurn('p2', 'PERMISSION reject')
    assert.equal(rejected.finalText, 'perm permission=reject-1')
    assert.equal(interactions.length, 2)

    decisionMode = 'hold'
    const peerCancelled = await runPermissionTurn('p3', 'PERMISSION_PEER_CANCEL')
    assert.equal(peerCancelled.finalText, 'perm permission=cancelled')
    assert.equal(interactions.length, 3)
    assert.equal(interactions[2].signal.aborted, true)
    assert.deepEqual(interactions[2].signal.reason, { kind: 'peer_cancelled' })

    unsetBridge()
    const noBridge = await runPermissionTurn('p4', 'PERMISSION no bridge')
    assert.equal(noBridge.finalText, 'perm permission=cancelled', 'unmanaged permission must fail closed')
    assert.equal(interactions.length, 3)

    const unsetUnmanaged = driver.setInteractionBridge({
      isManaged: () => false,
      onInteraction: async request => {
        interactions.push(request)
        return { kind: 'allow_once' }
      },
    })
    const unmanaged = await runPermissionTurn('p5', 'PERMISSION unmanaged')
    assert.equal(unmanaged.finalText, 'perm permission=cancelled')
    assert.equal(interactions.length, 3, 'unmanaged executor must not reach the bridge')
    unsetUnmanaged()
  }

  // 3. interruptAndContinue: inner cancelled is suppressed, continuation runs,
  //    input_committed + turn_end are emitted, and external cancel yields.
  {
    const cwd = makeRoot('acp-interrupt-')
    const driver = createDriver('interrupt')
    const collector = collect(driver)
    const snapshot = await driver.create({ cwd, title: 'ACP interrupt' })
    assert.deepEqual(await driver.steer(snapshot.executorId, 'busy only', { messageId: 'i0', ifBusyOnly: true }), {
      delivered: false,
      reason: 'mid_turn_steer_unsupported',
    })
    assert.deepEqual(await driver.steer(snapshot.executorId, 'idle', { messageId: 'i0b', interruptAndContinue: true }), {
      delivered: false,
      reason: 'not_running',
    })

    await driver.dispatch(snapshot.executorId, { messageId: 'i1', text: 'HANG' })
    assert.equal((await driver.probe(snapshot.executorId)).status, 'busy')
    await assert.rejects(
      () => driver.dispatch(snapshot.executorId, { messageId: 'i-busy', text: 'must not dispatch' }),
      /is busy/,
    )
    assert.deepEqual(await driver.steer(snapshot.executorId, 'needs confirmation', { messageId: 'i2' }), {
      delivered: false,
      reason: 'interrupt_required',
    })
    const previousTurns = count(collector, 'turn_end')
    assert.deepEqual(await driver.steer(snapshot.executorId, 'continue after cancel', { messageId: 'i3', interruptAndContinue: true }), {
      delivered: true,
    })
    assert.deepEqual(await driver.steer(snapshot.executorId, 'second interrupt', { messageId: 'i4', interruptAndContinue: true }), {
      delivered: false,
      reason: 'interrupt_in_progress',
    })
    const ended = await waitForCount(collector, 'turn_end', previousTurns, 'interrupt turn_end')
    assert.equal(ended.stopReason, 'completed')
    assert.equal(ended.finalText, 'echo:continue after cancel|images=0')
    assert.equal(ended.finalText.includes('working-before-hang'), false)
    const committed = collector.events.filter(event => event.type === 'input_committed')
    assert.equal(committed.length, 1)
    assert.equal(committed[0].origin, 'ria_steer')
    assert.equal(committed[0].messageId, 'i3')
    assert.equal(committed[0].text, 'continue after cancel')
    assert.ok(committed[0].seq < ended.seq)
    assert.equal(collector.events.some(event => event.type === 'turn_end' && event.stopReason === 'aborted'), false)
    const transcript = await driver.readTranscript(snapshot.executorId)
    assert.equal(transcript.text, 'working-before-hang \necho:continue after cancel|images=0')
    assert.equal((await driver.probe(snapshot.executorId)).status, 'idle')
    assert.deepEqual(await driver.steer(snapshot.executorId, 'idle again', { messageId: 'i5', interruptAndContinue: true }), {
      delivered: false,
      reason: 'not_running',
    })

    const externalTurns = count(collector, 'turn_end')
    await driver.dispatch(snapshot.executorId, { messageId: 'i6', text: 'HANG_DELAY' })
    assert.deepEqual(await driver.steer(snapshot.executorId, 'must not continue', { messageId: 'i7', interruptAndContinue: true }), {
      delivered: true,
    })
    const cancelled = await driver.cancel(snapshot.executorId)
    assert.deepEqual(cancelled, { signalSent: true, removedMessageIds: [] })
    const externallyEnded = await waitForCount(collector, 'turn_end', externalTurns, 'external cancel turn_end')
    assert.equal(externallyEnded.stopReason, 'aborted')
    assert.equal(collector.events.some(event => event.type === 'input_committed' && event.messageId === 'i7'), false)
    assert.equal(externallyEnded.finalText, 'working-before-hang ')
    assert.equal((await driver.probe(snapshot.executorId)).status, 'idle')
  }

  // 4. Child exit fans out closed and makes the session unreachable.
  {
    const cwd = makeRoot('acp-exit-')
    const audits = []
    const driver = createDriver('exit', {
      FAKE_ACP_STDERR: 'fatal Authorization: Bearer secret-token-123 --token tok_abc api_key=sk-abcdefgh1234',
    }, {
      onAudit: entry => audits.push(entry),
    })
    const collector = collect(driver)
    const snapshot = await driver.create({ cwd, title: 'ACP exit' })
    for (let index = 0; index < 1000 && !audits.some(entry => entry.event === 'acp.stderr'); index += 1) {
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.ok(
      audits.some(entry =>
        entry.event === 'acp.stderr'
        && entry.driverId === 'acp:exit'
        && String(entry.stderr).includes('fatal')
        && String(entry.stderr).includes('[REDACTED]')
        && !String(entry.stderr).includes('secret-token-123')
        && !String(entry.stderr).includes('tok_abc')
        && !String(entry.stderr).includes('sk-abcdefgh1234')),
      'ACP stderr must be recorded through the diagnostic audit sink',
    )
    const previousTurns = count(collector, 'turn_end')
    const previousClosed = count(collector, 'closed')
    await driver.dispatch(snapshot.executorId, { messageId: 'e1', text: 'EXIT' })
    const closed = await waitForCount(collector, 'closed', previousClosed, 'closed after agent exit')
    assert.ok(closed.reason.includes('[REDACTED]'), 'closed reason must carry the redacted stderr summary')
    assert.equal(closed.reason.includes('secret-token-123'), false)
    assert.equal(closed.reason.includes('tok_abc'), false)
    assert.equal(closed.reason.includes('sk-abcdefgh1234'), false)
    assert.equal(count(collector, 'turn_end'), previousTurns, 'exit must not synthesize a turn_end')
    const probe = await driver.probe(snapshot.executorId)
    assert.equal(probe.status, 'unreachable')
    assert.match(probe.diagnostic ?? '', /\[REDACTED\]/)
    assert.equal((probe.diagnostic ?? '').includes('secret-token-123'), false)
  }

  // 4b. Routine info-level stderr must not be written to audit on every chunk.
  {
    const cwd = makeRoot('acp-stderr-info-')
    const audits = []
    const driver = createDriver('stderr-info', { FAKE_ACP_STDERR: 'I1231 routine info line' }, {
      onAudit: entry => audits.push(entry),
    })
    const collector = collect(driver)
    const snapshot = await driver.create({ cwd, title: 'stderr info' })
    const previousClosed = count(collector, 'closed')
    await driver.dispatch(snapshot.executorId, { messageId: 'info-exit', text: 'EXIT' })
    await waitForCount(collector, 'closed', previousClosed, 'info stderr close')
    assert.equal(
      audits.some(entry => entry.event === 'acp.stderr'),
      false,
      'routine info lines must not flood the diagnostic audit log',
    )
  }

  // 4c. A fresh connection must clear the previous connection's stderr cache.
  {
    const cwd = makeRoot('acp-stderr-reset-')
    const marker = join(makeRoot('acp-stderr-reset-marker-'), 'written')
    const audits = []
    const driver = createDriver('stderr-reset', {
      FAKE_ACP_PRELOAD: '1',
      FAKE_ACP_CWD: cwd,
      FAKE_ACP_STDERR: 'fatal first connection only',
      FAKE_ACP_STDERR_ONCE_FILE: marker,
      FAKE_ACP_EXIT_WHEN_STDERR_ONCE: '1',
    }, {
      onAudit: entry => audits.push(entry),
    })
    const collector = collect(driver)
    const target = 'acp:stderr-reset:ses_preloaded'
    await driver.probe(target)
    for (let index = 0; index < 1000 && !audits.some(entry => entry.event === 'acp.stderr'); index += 1) {
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.ok(audits.some(entry => entry.event === 'acp.stderr'))
    const previousClosed = count(collector, 'closed')
    await driver.dispatch(target, { messageId: 'reset-exit', text: 'EXIT' })
    await waitForCount(collector, 'closed', previousClosed, 'stderr reset close')
    const probe = await driver.probe(target)
    assert.equal(probe.status, 'unreachable')
    assert.equal(probe.diagnostic, undefined, 'a fresh connection must not carry the old stderr')
  }

  // 5. Capability negotiation is fail-closed for read-only inspector and images.
  {
    const cwd = makeRoot('acp-caps-')
    const noModes = createDriver('no-modes', { FAKE_ACP_NO_MODES: '1' })
    await noModes.listSessions()
    assert.equal(noModes.capabilities.supportsImages, true)
    assert.equal(noModes.capabilities.supportsReadOnlyInspector, false)
    await assert.rejects(
      () => noModes.create({ cwd, title: 'bad inspector', inspector: true }),
      /read-only\/plan mode/,
    )
    assert.equal(noModes.capabilities.supportsReadOnlyInspector, false)
    const normal = await noModes.create({ cwd, title: 'normal without modes' })
    assert.equal(normal.permissionPreset, undefined)

    const noImages = createDriver('no-images', { FAKE_ACP_IMAGE: '0' })
    await noImages.listSessions()
    assert.equal(noImages.capabilities.supportsImages, false)
    const imageSession = await noImages.create({ cwd, title: 'no images' })
    await assert.rejects(
      () => noImages.dispatch(imageSession.executorId, {
        messageId: 'img',
        text: 'with image',
        attachments: [{ path: join(cwd, 'missing.png'), mime: 'image/png' }],
      }),
      /does not support image prompts/,
    )
    assert.equal((await noImages.probe(imageSession.executorId)).status, 'idle')

    const wrongVersion = createDriver('wrong-version', { FAKE_ACP_PROTOCOL_VERSION: '2' })
    await assert.rejects(
      () => wrongVersion.create({ cwd, title: 'unsupported protocol' }),
      /unsupported ACP protocol version: 2/,
    )
    assert.equal(wrongVersion.capabilities.supportsImages, false)

    const modesDriver = createDriver('modes', { FAKE_ACP_MODES: '1' })
    const modesCollector = collect(modesDriver)
    const modesSession = await modesDriver.create({ cwd, title: 'modes source' })
    assert.equal(modesDriver.capabilities.supportsReadOnlyInspector, false)
    const beforeMeta = count(modesCollector, 'meta_changed')
    await modesDriver.updateSession(modesSession.executorId, { permission: 'plan' })
    const planMeta = await waitForCount(modesCollector, 'meta_changed', beforeMeta, 'modes source plan meta')
    assert.equal(planMeta.patch.permissionPreset, 'plan')
    assert.equal(planMeta.patch.sandboxMode, 'read-only')
    await modesDriver.updateSession(modesSession.executorId, { sandboxMode: 'workspace-write' })
    const current = (await modesDriver.listSessions()).find(item => item.executorId === modesSession.executorId)
    assert.equal(current.permissionPreset, 'build')
    assert.equal(current.sandboxMode, 'workspace-write')
  }

  // 6. Real AcpDriver through Supervisor: ACP dispatch writes claimedSeq=baseSeq
  //    synchronously and the resulting turn_end settles the ticket.
  {
    const h = makeHarness({ withDriver: false })
    cleanups.push(() => h.cleanup())
    const cwd = makeRoot('acp-ticket-cwd-')
    const driver = createDriver('ticket')
    const collector = collect(driver)
    h.registry.registerDriver(driver)
    const snapshot = await driver.create({ cwd, title: 'ACP ticket worker', sandboxMode: 'workspace-write' })
    const now = h.clock.now()
    h.storage.commitTicketBatch({
      newWorkspaces: [{
        workspaceId: 'ws-acp',
        name: 'ACP workspace',
        driverId: 'acp:ticket',
        cwd,
        kind: 'project',
        activeProfileTicketId: null,
        onboardedAt: null,
        onboardedHead: null,
        overview: null,
        createdAt: now,
        updatedAt: now,
      }],
      observeExecutors: [{
        executorId: snapshot.executorId,
        driverId: 'acp:ticket',
        title: snapshot.title,
        cwd,
        mode: 'dispatch',
        sandboxMode: 'workspace-write',
        permissionPreset: snapshot.permissionPreset ?? null,
        createdBy: 'user',
        posTags: [],
        negTags: [],
        tags: [],
        profiledAt: null,
        lastObservedSeq: 0,
        model: snapshot.model ?? null,
        archived: false,
        createdAt: now,
        updatedAt: now,
      }],
    })
    h.judge.verdictHandler = input => ({ kind: 'done', summary: input.snapshot.finalText.slice(0, 120) })
    const previousTurns = count(collector, 'turn_end')
    const created = await h.runtime.createTicket({
      ticketId: 'T-acp',
      goal: 'reply with a short acknowledgement',
      driverId: 'acp:ticket',
      workspaceCwd: cwd,
      preferredExecutorId: snapshot.executorId,
    })
    assert.equal(created.status, 'running')
    const claimed = h.storage.getTicket('T-acp')
    assert.equal(claimed.attempts[0].claimedSeq, 0, 'ACP immediate claim writes baseSeq as claimedSeq')
    assert.equal(claimed.attempts[0].claimedAt, now)
    assert.deepEqual(claimed.pendingMessageIds, [])
    const turnEnd = await waitForCount(collector, 'turn_end', previousTurns, 'ticket turn_end')
    assert.equal(turnEnd.stopReason, 'completed')
    await h.runtime.drain()
    const settled = h.storage.getTicket('T-acp')
    assert.equal(settled.status, 'done')
    assert.equal(settled.attempts[0].claimedSeq, 0)
    assert.equal(settled.attempts[0].endSeq, turnEnd.seq)
    assert.equal(settled.attempts[0].outcome, 'done')
    assert.equal(h.storage.getExecutor(snapshot.executorId)?.lastObservedSeq, turnEnd.seq)
    assert.equal(h.judge.verdictInputs.length, 1)
    assert.equal(h.storage.verifyLogProjections(), true)
  }

  // 6b. ACP restart: the in-memory seq is seeded from SQLite lastObservedSeq so
  //     the first post-restart turn is not dropped by ticket-ingress.
  {
    const h = makeHarness({ withDriver: false })
    cleanups.push(() => h.cleanup())
    const cwd = makeRoot('acp-restart-cwd-')
    const executorId = 'acp:restart:ses_preloaded'
    const driver = createDriver('restart', {
      FAKE_ACP_PRELOAD: '1',
      FAKE_ACP_CWD: cwd,
    }, {
      seedSeq: id => h.storage.getExecutor(id)?.lastObservedSeq ?? 0,
    })
    const collector = collect(driver)
    h.registry.registerDriver(driver)
    const now = h.clock.now()
    h.storage.commitTicketBatch({
      newWorkspaces: [{
        workspaceId: 'ws-acp-restart',
        name: 'ACP restart workspace',
        driverId: 'acp:restart',
        cwd,
        kind: 'project',
        activeProfileTicketId: null,
        onboardedAt: null,
        onboardedHead: null,
        overview: null,
        createdAt: now,
        updatedAt: now,
      }],
      observeExecutors: [{
        executorId,
        driverId: 'acp:restart',
        title: 'Restarted ACP worker',
        cwd,
        mode: 'dispatch',
        sandboxMode: 'workspace-write',
        permissionPreset: null,
        createdBy: 'user',
        posTags: [],
        negTags: [],
        tags: [],
        profiledAt: null,
        lastObservedSeq: 2,
        model: null,
        archived: false,
        createdAt: now,
        updatedAt: now,
      }],
    })
    h.judge.verdictHandler = input => ({ kind: 'done', summary: input.snapshot.finalText.slice(0, 120) })
    const previousTurns = count(collector, 'turn_end')
    const created = await h.runtime.createTicket({
      ticketId: 'T-acp-restart',
      goal: 'reply after restart with a sequence above lastObservedSeq',
      driverId: 'acp:restart',
      workspaceCwd: cwd,
      preferredExecutorId: executorId,
    })
    assert.ok(created.status === 'running' || created.status === 'done')
    const claimed = h.storage.getTicket('T-acp-restart')
    assert.equal(claimed.attempts[0].claimedSeq, 2, 'restart must seed ACP seq from persisted lastObservedSeq')
    const turnEnd = await waitForCount(collector, 'turn_end', previousTurns, 'restart ACP turn_end')
    assert.equal(turnEnd.seq, 3, 'first event after restart must be strictly above lastObservedSeq')
    await h.runtime.drain()
    const settled = h.storage.getTicket('T-acp-restart')
    assert.equal(settled.status, 'done')
    assert.equal(settled.attempts[0].endSeq, 3)
    assert.equal(h.storage.getExecutor(executorId)?.lastObservedSeq, 3)
  }

  // 7. Bootstrap merges config.acpDrivers with state.json drivers.acp; config wins
  //    by name, and no ACP config makes no behavioral difference.
  {
    const root = makeRoot('acp-bootstrap-')
    writeFileSync(join(root, 'state.json'), JSON.stringify({
      role: 'master',
      chatSessionId: null,
      drivers: {
        acp: {
          stateOnly: { command: process.execPath, args: [fakeAcp] },
          shared: { command: 'state-shared-must-not-run' },
        },
        remoteDsh: {},
      },
    }))
    const fake = new FakeDshHost({ autoRun: false })
    Object.assign(fake, {
      webServer: { register() { return () => {} } },
      sessionPersistence: {
        async list() { return [] },
        async stat() { return undefined },
        async open() { throw new Error('no persisted session in fake host') },
      },
      sessionProjectionCache: { cachedSnapshot() { return undefined } },
      logger: { info() {}, warn() {}, error() {} },
      effect: callback => callback(),
      get: name => fake[name],
    })
    const boot = applyRiaPlugin(fake, {
      stateDir: root,
      acpDrivers: [
        {
          name: 'shared',
          command: process.execPath,
          args: [fakeAcp],
          env: { FAKE_ACP_PRELOAD: '1', FAKE_ACP_CWD: root, FAKE_ACP_STDERR: 'bootstrap stderr error: model catalog unavailable' },
        },
        { name: 'pluginOnly', command: process.execPath, args: [fakeAcp] },
      ],
    })
    cleanups.push(async () => { await boot.dispose() })
    assert.deepEqual(boot.acpDrivers.map(item => item.driverId).sort(), [
      'acp:pluginOnly',
      'acp:shared',
      'acp:stateOnly',
    ])
    const audit = readDailyLogsSync(root, 'audit', utcDate(Date.now()))
    for (const driverId of ['acp:pluginOnly', 'acp:shared', 'acp:stateOnly']) {
      assert.ok(
        audit.some(entry => entry.event === 'acp.driver.registered' && entry.driverId === driverId),
        `expected startup audit for ${driverId}`,
      )
    }
    const sessions = await boot.registry.listSessions()
    assert.ok(
      sessions.some(item => item.executorId === 'acp:shared:ses_preloaded'),
      'config.acpDrivers must override the same-name state.json entry',
    )
    let observedStderr = false
    for (let index = 0; index < 1000; index += 1) {
      const auditNow = readDailyLogsSync(root, 'audit', utcDate(Date.now()))
      if (auditNow.some(entry =>
        entry.event === 'acp.stderr'
        && entry.driverId === 'acp:shared'
        && String(entry.stderr).includes('bootstrap stderr error: model catalog unavailable'))) {
        observedStderr = true
        break
      }
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.equal(observedStderr, true, 'bootstrap ACP drivers must persist stderr diagnostics in audit')
  }

  // 11. ACP session/list failures are observable through listSessionsReport while
  //     the legacy listSessions contract still returns an array without throwing.
  {
    const cwd = makeRoot('acp-list-error-')
    const broken = new AcpDriver({
      name: 'broken',
      command: join(cwd, 'missing-acp-agent'),
      args: [],
    })
    drivers.push(broken)
    const report = await broken.listSessionsReport()
    assert.ok(report.error && report.error.length > 0, 'missing ACP command must expose the connection error')
    assert.deepEqual(report.sessions, [])
    assert.deepEqual(await broken.listSessions(), [])
  }

  console.log('38-acp-driver ok')
} finally {
  await cleanup()
}
