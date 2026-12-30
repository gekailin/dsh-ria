import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRiaBootstrap } from '../../dist/index.js'
import { formatRestartNotice } from '../../dist/supervisor/runtime/restart-notice.js'
import { FakeDshHost } from '../support/fake-dsh-host.ts'

function makeHostContext() {
  const fake = new FakeDshHost({ autoRun: false })
  const routes = []
  const effects = []
  const webServer = {
    register(route) {
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index >= 0) routes.splice(index, 1)
      }
    },
  }
  const sessionPersistence = {
    async list() { return [] },
    async stat() { return undefined },
    async open() { throw new Error('no persisted session in fake host') },
  }
  const sessionProjectionCache = { cachedSnapshot() { return undefined } }
  const logger = { info() {}, warn() {}, error() {} }
  Object.assign(fake, {
    webServer,
    sessionPersistence,
    sessionProjectionCache,
    logger,
    effect: callback => {
      const result = callback()
      if (typeof result === 'function') effects.push(result)
      return result
    },
    get: name => fake[name],
  })
  return { fake, routes, effects }
}

function messageText(message) {
  if (typeof message?.content === 'string') return message.content
  if (Array.isArray(message?.content)) {
    return message.content.map(block => block && block.type === 'text' && typeof block.text === 'string' ? block.text : '').join('')
  }
  return ''
}

function restartNotices(agent) {
  return [...agent.inbox.nextTurn, ...agent.inbox.nextStep]
    .filter(message => message?.source?.kind === 'notice' && messageText(message).includes('Ria 已重启'))
}

async function waitUntil(predicate, label, attempts = 10000) {
  for (let i = 0; i < attempts; i += 1) {
    const value = predicate()
    if (value) return value
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function seedRestartTickets(boot, cwd) {
  const storage = boot.storage
  assert.ok(storage, 'master bootstrap must expose storage')
  const now = 1000
  const executor = (executorId, title) => ({
    executorId,
    driverId: 'dsh',
    title,
    cwd,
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
  })
  const ticket = (ticketId, executorId, dispatchMessageId) => ({
    ticketId,
    goal: `restart ${ticketId}`,
    driverId: 'dsh',
    workspaceCwd: cwd,
    accessMode: 'write',
    status: 'running',
    executorId,
    attempts: [{
      attemptNo: 1,
      executorId,
      dispatchMessageId,
      trigger: 'ria',
      startedAt: now,
      claimedAt: now,
      claimedSeq: 1,
      endSeq: null,
      finishedAt: null,
      outcome: 'running',
      error: null,
      summary: null,
    }],
    pendingMessageIds: [],
    at: now,
  })
  storage.commitTicketBatch({
    newWorkspaces: [{
      workspaceId: 'ws-restart-notice',
      name: 'Restart notice workspace',
      driverId: 'dsh',
      cwd,
      kind: 'project',
      activeProfileTicketId: null,
      onboardedAt: null,
      onboardedHead: null,
      overview: null,
      createdAt: now,
      updatedAt: now,
    }],
    observeExecutors: [
      executor('exec-restart-normal', 'Restart worker'),
      executor('exec-restart-cold', 'Restart cold worker'),
    ],
    tickets: [
      ticket('T-restart-normal', 'exec-restart-normal', 'M-restart-normal'),
      ticket('T-restart-cold', 'exec-restart-cold', 'M-restart-cold'),
    ],
  })
}

function patchReconcileProbes(boot) {
  boot.driver.probe = async id => {
    if (id === 'exec-restart-cold') {
      return {
        status: 'idle',
        lastSeq: 7,
        pendingInputIds: [],
        activeBackground: [],
        continuedQuestions: [],
        cold: true,
        projectionFresh: false,
        coldReadDeferred: true,
      }
    }
    return {
      status: 'idle',
      lastSeq: 1,
      pendingInputIds: [],
      activeBackground: [],
      continuedQuestions: [],
    }
  }
  boot.driver.replaySince = async () => []
}

const roots = []
let host = null
let boot = null
function freshRoot(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

try {
  // Formatter: deterministic labels, dedupe, recovered count, and PID/bootId.
  {
    const text = formatRestartNotice({
      pid: 1234,
      bootId: 'boot-test',
      startupMs: 1200,
      recoveredCount: 3,
      blocked: [
        { ticketId: 'T-blocked', status: 'blocked' },
        { ticketId: 'T-deferred', status: 'blocked' },
      ],
      existingBlocked: [{ ticketId: 'T-existing', status: 'blocked' }],
      deferred: [{ ticketId: 'T-deferred', status: 'blocked' }],
      running: [
        { ticketId: 'T-running', status: 'running' },
        { ticketId: 'T-blocked', status: 'blocked' },
      ],
    })
    assert.match(text, /Ria 已重启/)
    assert.match(text, /PID 1234/)
    assert.match(text, /bootId boot-test/)
    assert.match(text, /启动耗时 1\.2 s/)
    assert.match(text, /恢复工单 3 张/)
    assert.match(text, /需关注（4）/)
    assert.equal(text.includes('T-deferred [blocked] 待确认（冷日志）'), true)
    assert.equal(text.includes('T-blocked [blocked] 重启中断'), true)
    assert.equal(text.includes('T-existing [blocked] 既有阻塞（待确认）'), true)
    assert.equal(text.includes('T-running [running] 需关注'), true)
    assert.equal(text.split('T-deferred').length - 1, 1, 'deferred ticket must be rendered once')
    assert.equal(text.includes('需关注：无'), false)
    const empty = formatRestartNotice({
      pid: 1,
      bootId: 'boot-empty',
      startupMs: 0,
      recoveredCount: 0,
      blocked: [],
      deferred: [],
      running: [],
    })
    assert.match(empty, /恢复工单 0 张/)
    assert.match(empty, /需关注：无。/)
  }

  // Real bootstrap start: reconcile marks normal interrupted + cold-deferred
  // running tickets blocked, sends one Chat alert with both summaries, and
  // repeated start/ensure does not duplicate it.
  {
    const root = freshRoot('dsh-ria-restart-notice-')
    const cwd = join(root, 'project')
    mkdirSync(cwd, { recursive: true })
    host = makeHostContext()
    boot = createRiaBootstrap(host.fake, { stateDir: root })
    seedRestartTickets(boot, cwd)
    boot.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-restart-existing-blocked',
        goal: 'existing blocked before boot',
        driverId: 'dsh',
        workspaceCwd: cwd,
        accessMode: 'write',
        at: 900,
      }],
    })
    const existingBlocked = boot.storage.getTicket('T-restart-existing-blocked')
    boot.storage.appendTicketEvent({
      ticketId: 'T-restart-existing-blocked',
      type: 'ticket.settled',
      payload: {
        status: 'blocked',
        blockerCode: 'need_clarification',
        blockerMessage: 'await human',
        attemptMode: 'none',
      },
      actor: 'test',
      at: 950,
    }, existingBlocked.version)
    patchReconcileProbes(boot)
    let capturedAlert = null
    const originalNotifySystemAlert = boot.chatOutbound.notifySystemAlert.bind(boot.chatOutbound)
    boot.chatOutbound.notifySystemAlert = async alert => {
      capturedAlert = alert
      return originalNotifySystemAlert(alert)
    }
    await boot.start()
    const chatSessionId = boot.stateConfig.read().chatSessionId
    assert.ok(chatSessionId)
    const chatAgent = host.fake.getAgent(chatSessionId)
    assert.ok(chatAgent)
    const notices = await waitUntil(() => {
      const found = restartNotices(chatAgent)
      return found.length > 0 ? found : null
    }, 'restart notice in Chat')
    assert.equal(notices.length, 1)
    const notice = notices[0]
    assert.equal(notice.source.kind, 'notice')
    const text = messageText(notice)
    assert.match(text, /Ria 已重启/)
    assert.match(text, new RegExp(`PID ${process.pid}`))
    assert.match(text, new RegExp(`bootId ${boot.bootId}`))
    assert.match(text, /启动耗时 \d+\.\d s/)
    assert.match(text, /恢复工单 0 张/)
    assert.match(text, /需关注（3）/)
    assert.equal(text.includes('T-restart-normal [blocked] 重启中断'), true)
    assert.equal(text.includes('T-restart-cold [blocked] 待确认（冷日志）'), true)
    assert.equal(text.includes('T-restart-existing-blocked [blocked] 既有阻塞（待确认）'), true)
    assert.ok(capturedAlert && capturedAlert.ticketIds.includes('T-restart-normal'))
    assert.ok(capturedAlert.ticketIds.includes('T-restart-cold'))
    assert.ok(capturedAlert.ticketIds.includes('T-restart-existing-blocked'))
    const allNotices = [...chatAgent.inbox.nextTurn, ...chatAgent.inbox.nextStep]
      .map(message => messageText(message))
      .filter(text => text.startsWith('[RIA_TICKET_NOTICE]') || text.includes('[RIA_TICKET_NOTICE]'))
    assert.equal(allNotices.length, 0, 'blocked settlement notices must be merged into the restart alert')

    const normal = boot.storage.getTicket('T-restart-normal')
    assert.equal(normal.status, 'blocked')
    assert.equal(normal.blockerCode, 'environment_lost')
    const cold = boot.storage.getTicket('T-restart-cold')
    assert.equal(cold.status, 'blocked', 'cold-deferred running ticket must not stay running')
    assert.equal(cold.blockerCode, 'environment_lost')
    assert.match(cold.blockerMessage, /冷日志/)

    // A second start and an explicit ensure (normal Chat readiness path) must
    // not produce another restart notice.
    await boot.start()
    await boot.chatController.ensureChatSession()
    for (let i = 0; i < 30; i += 1) await new Promise(resolve => setImmediate(resolve))
    assert.equal(restartNotices(chatAgent).length, 1, 'restart notice must be sent at most once per boot')

    await boot.dispose()
    boot = null
    host = null
  }

  // Chat readiness: no notice before ensureChatSession resolves; startup does
  // not wait for a slow Chat delivery promise.
  {
    const root = freshRoot('dsh-ria-restart-defer-')
    host = makeHostContext()
    boot = createRiaBootstrap(host.fake, { stateDir: root })
    const originalEnsure = boot.chatController.ensureChatSession.bind(boot.chatController)
    let releaseEnsure
    const ensureGate = new Promise(resolve => { releaseEnsure = resolve })
    boot.chatController.ensureChatSession = async () => {
      await ensureGate
      return await originalEnsure()
    }
    let noticeCalls = 0
    let capturedAlert = null
    let releaseNotice
    const noticeGate = new Promise(resolve => { releaseNotice = resolve })
    boot.chatOutbound.notifySystemAlert = async alert => {
      noticeCalls += 1
      capturedAlert = alert
      await noticeGate
    }
    let startSettled = false
    let startError = null
    const startPromise = boot.start()
    startPromise.then(() => { startSettled = true }, error => { startError = error; startSettled = true })
    try {
      for (let i = 0; i < 30; i += 1) await new Promise(resolve => setImmediate(resolve))
      assert.equal(noticeCalls, 0, 'notice must wait until ensureChatSession resolves')
      releaseEnsure()
      await waitUntil(() => noticeCalls === 1, 'notice after ensureChatSession')
      // The notice promise is still unresolved at this point; start() must still settle.
      await waitUntil(() => startSettled, 'start settles while notice delivery is pending')
      assert.equal(startError, null)
      assert.equal(capturedAlert.kind, 'reconcile')
      assert.match(capturedAlert.message, /Ria 已重启/)
      releaseNotice()
      await waitUntil(() => startSettled, 'start completion')
      assert.equal(startError, null)
    } finally {
      releaseEnsure()
      releaseNotice()
      await startPromise.catch(() => undefined)
    }
    await boot.dispose()
    boot = null
    host = null
  }

  // Relay never creates Chat/Supervisor and therefore cannot send the notice.
  {
    const root = freshRoot('dsh-ria-restart-relay-')
    const relayHost = makeHostContext()
    const relay = createRiaBootstrap(relayHost.fake, { stateDir: root, role: 'relay' })
    await relay.start()
    assert.equal(relay.supervisor, undefined)
    assert.equal(relay.chatOutbound, undefined)
    await relay.dispose()
  }

  // A reconcileOnBoot failure must reset bootCapture so later blocked notices are not swallowed.
  {
    const root = freshRoot('dsh-ria-restart-reconcile-error-')
    host = makeHostContext()
    boot = createRiaBootstrap(host.fake, { stateDir: root })
    boot.supervisor.reconcileOnBoot = async () => {
      throw new Error('reconcile boom')
    }
    await assert.rejects(() => boot.start(), /reconcile boom/)
    assert.equal(boot.chatOutbound.bootCapture, null)
    await boot.dispose()
    boot = null
    host = null
  }

  console.log('39-restart-notice ok')
} finally {
  if (boot !== null) { try { await boot.dispose() } catch { /* ignore */ } }
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}
