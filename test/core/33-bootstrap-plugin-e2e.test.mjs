import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
  applyRiaPlugin,
  createRiaBootstrap,
  resolveChatModelRoute,
  resolveHostWorkspaceCandidate,
} from '../../lib/bootstrap.ts'
import { readDailyLogsSync, utcDate } from '../../lib/storage/daily-logs.ts'
import { FakeDshHost } from '../support/fake-dsh-host.ts'

const roots = []
function freshRoot(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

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

function makeRequest(method, url, body, headers = {}) {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  stream.method = method
  stream.url = url
  stream.headers = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))
  return stream
}

async function invoke(route, method, path, body, headers = {}) {
  const req = makeRequest(method, '/plugins/dsh-ria/api' + path, body, headers)
  let text = ''
  const res = {
    statusCode: 200,
    headersSent: false,
    writeHead(status) {
      this.statusCode = status
      this.headersSent = true
    },
    end(chunk) {
      if (chunk !== undefined) text += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    },
  }
  await route.handler(req, res)
  return { status: res.statusCode, body: text.length > 0 ? JSON.parse(text) : null }
}

try {
  const riaRoot = freshRoot('dsh-ria-bootstrap-')
  const { fake, routes, effects } = makeHostContext()
  const createOrder = []
  const originalCreate = fake.sessionController.create.bind(fake.sessionController)
  fake.sessionController.create = async request => {
    createOrder.push({ fileExists: existsSync(join(riaRoot, 'AGENTS.md')), request })
    return await originalCreate(request)
  }

  const boot = applyRiaPlugin(fake, { stateDir: riaRoot, chatPreset: 'standard' })
  assert.ok(boot.supervisor)
  let reconcileCalls = 0
  const originalReconcile = boot.supervisor.reconcileOnBoot.bind(boot.supervisor)
  boot.supervisor.reconcileOnBoot = async () => {
    reconcileCalls += 1
    return await originalReconcile()
  }
  await boot.start()
  assert.equal(reconcileCalls, 1)
  assert.equal(createOrder.length, 1)
  assert.equal(createOrder[0].fileExists, true, 'AGENTS.md must exist before the Chat session is created')
  assert.deepEqual(createOrder[0].request, { cwd: riaRoot, agentPreset: 'standard' })

  const chatSessionId = boot.stateConfig.read().chatSessionId
  assert.ok(chatSessionId)
  const chatSession = fake.sessions.get(chatSessionId)
  assert.ok(chatSession)
  assert.equal(chatSession.header.agentPreset, 'standard')
  assert.equal(chatSession.events.findLast(event => event.type === 'session/title')?.data?.title, '阿汐・Ria')
  assert.ok(chatSession.events.some(event => event.type === 'sandbox/mode' && event.data.mode === 'read-only'))
  const chatAgent = fake.getAgent(chatSessionId)
  assert.ok(chatAgent)
  assert.equal(
    chatAgent.inbox.nextTurn.filter(message => message.source.kind === 'ria-chat-lock').length,
    1,
    'a blank Chat session must queue one lock wake',
  )
  const riaWorkspace = fake.workspaceRegistry.getWorkspace(riaRoot)
  assert.ok(riaWorkspace, 'Chat session must be accounted by a Ria workspace')
  assert.deepEqual(riaWorkspace.sessionIds, [chatSessionId])
  assert.deepEqual(riaWorkspace.attachCalls, [chatSessionId])
  const chatToolNames = chatAgent.ctx.tools.registeredTools.map(tool => tool.name).sort()
  assert.ok(chatToolNames.includes('ria_chat_query'))
  assert.ok(chatToolNames.includes('ria_chat_session'))
  assert.ok(chatToolNames.includes('ria_host_query'))
  assert.ok(chatToolNames.includes('ria_channel_send'))
  assert.equal(chatToolNames.length, 11)
  assert.deepEqual(chatAgent.ctx.tools.restrictions, [{ allow: ['read_image'] }])
  assert.equal(chatAgent.promptSections.length, 1)

  // Bootstrap injects both turn-scoped runtime sets into RecentUserSnapshot.
  boot.core.engine.state.turnContextAssistQuota.reserve('T-assist-boot')
  assert.equal(boot.core.engine.state.turnContextAssistQuota.commit('T-assist-boot'), true)
  boot.core.engine.state.activeVerdicts.set('T-verdict-boot', {
    ticketId: 'T-verdict-boot',
    executorId: 'E-verdict-boot',
    attemptNo: 1,
    claimedSeq: 1,
    endSeq: 2,
    commitSeq: 2,
    baseVersion: 1,
    snapshot: {},
    transientRetry: false,
    transientError: null,
    allowWaitingBackground: true,
  })
  const injectedSnapshot = boot.recentUserBuffer.snapshot()
  assert.deepEqual([...injectedSnapshot.usedContextAssistTicketIds], ['T-assist-boot'])
  assert.deepEqual([...injectedSnapshot.activeVerdictTicketIds], ['T-verdict-boot'])
  boot.core.engine.state.activeVerdicts.delete('T-verdict-boot')
  boot.core.engine.state.turnContextAssistQuota.resetForNewTurn()
  assert.equal(chatAgent.promptSections[0].name, 'ria-chat')
  assert.equal(chatAgent.promptSections[0].order, 40)
  assert.equal(chatAgent.promptSections[0].interpolate, false)

  const agentsPath = join(riaRoot, 'AGENTS.md')
  assert.equal(existsSync(agentsPath), true)
  assert.match(readFileSync(agentsPath, 'utf8'), /当前运行时协作策略/)

  // A host-reclaimed Chat agent must get its tools and prompt back on resume.
  const chatToolCount = chatToolNames.length
  fake.disposeAgent(chatSessionId)
  assert.equal(chatAgent.ctx.tools.registeredTools.length, 0)
  assert.equal(chatAgent.promptSections.length, 0)
  assert.deepEqual(chatAgent.ctx.tools.restrictions, [])
  fake.markSessionLive(chatSessionId)
  fake.emitHostEvent('agent/created', { agent: chatAgent, source: 'resume' })
  assert.equal(chatAgent.ctx.tools.registeredTools.length, chatToolCount)
  assert.equal(chatAgent.promptSections.length, 1)
  assert.deepEqual(chatAgent.ctx.tools.restrictions, [{ allow: ['read_image'] }])

  // HTTP meta/chat/settings/reflection/channels routes.
  const apiRoute = routes.find(route => route.path === '/plugins/dsh-ria/api')
  assert.ok(apiRoute)
  const meta = await invoke(apiRoute, 'GET', '/meta')
  assert.equal(meta.status, 200)
  assert.equal(meta.body.chatSessionId, chatSessionId)
  assert.equal(meta.body.role, 'master')
  assert.equal(meta.body.chatModel.provider, 'deepseek')
  assert.equal(meta.body.chatModel.model, 'deepseek-chat')
  const chatSessionRoute = await invoke(apiRoute, 'GET', '/chat/session')
  assert.equal(chatSessionRoute.status, 200)
  assert.equal(chatSessionRoute.body.chatSessionId, chatSessionId)

  const unauth = await invoke(apiRoute, 'POST', '/chat/ensure', {})
  assert.equal(unauth.status, 403)
  const ensured = await invoke(apiRoute, 'POST', '/chat/ensure', {}, { 'x-dsh-ria': '1' })
  assert.equal(ensured.status, 200)
  assert.equal(ensured.body.chatSessionId, chatSessionId)
  assert.equal(
    chatAgent.inbox.nextTurn.filter(message => message.source.kind === 'ria-chat-lock').length,
    1,
    'ensure must not queue a second lock wake while the first is pending',
  )
  assert.equal(
    riaWorkspace.attachCalls.filter(sessionId => sessionId === chatSessionId).length,
    2,
    'ensure must attach an existing Chat session to its workspace again',
  )

  let reflectionSyncCalls = 0
  boot.supervisor.syncReflectionSchedule = async () => {
    reflectionSyncCalls += 1
    return { ok: true, scheduled: false, scheduleId: null }
  }
  let projectionSyncCalls = 0
  const originalSyncerSync = boot.agentsMdSyncer.sync.bind(boot.agentsMdSyncer)
  boot.agentsMdSyncer.sync = () => {
    projectionSyncCalls += 1
    return originalSyncerSync()
  }
  const patched = await invoke(apiRoute, 'PATCH', '/settings', {
    style: { enabled: true, preset: 'formal', custom: '稳重克制' },
    observeAutoApprove: true,
    reflection: { enabled: true },
  }, { 'x-dsh-ria': '1' })
  assert.equal(patched.status, 200)
  assert.equal(patched.body.style.preset, 'formal')
  assert.equal(patched.body.observeAutoApprove, true)
  assert.equal(reflectionSyncCalls, 1)
  assert.equal(projectionSyncCalls, 1, 'PATCH settings must not double-sync the AGENTS.md projection')
  const projection = readFileSync(agentsPath, 'utf8')
  assert.match(projection, /正式克制/)
  assert.match(projection, /稳重克制/)
  assert.match(projection, /observeAutoApprove: true/)
  const auditEntries = readDailyLogsSync(riaRoot, 'audit', utcDate(Date.now()))
  assert.ok(auditEntries.some(entry => entry.event === 'settings.security_changed'))

  // A memory commit synchronously refreshes the projection.
  boot.core.runtimeStorage.commitCognitionBatch({
    cognitionEvents: [{
      cognitionId: 'C-boot',
      type: 'cognition.created',
      payload: { scope: 'global', kind: 'rule', status: 'active', important: true, title: 'Boot rule', body: 'Remember this' },
      source: 'user',
      reason: 'seed',
      at: 1,
    }],
  })
  assert.match(readFileSync(agentsPath, 'utf8'), /Boot rule/)

  const settings = await invoke(apiRoute, 'GET', '/settings')
  assert.equal(settings.status, 200)
  assert.equal(settings.body.style.preset, 'formal')
  const invalidSettings = await invoke(apiRoute, 'PATCH', '/settings', { logRetentionDays: 0 }, { 'x-dsh-ria': '1' })
  assert.equal(invalidSettings.status, 400)
  assert.match(invalidSettings.body.error, /logRetentionDays/)
  assert.equal((await invoke(apiRoute, 'GET', '/settings')).body.logRetentionDays, settings.body.logRetentionDays)

  let reflectionRunCalls = 0
  let lastReflectionOptions = null
  boot.supervisor.runReflection = async options => {
    reflectionRunCalls += 1
    lastReflectionOptions = options
    return { ok: true, ticketId: 'T-reflection' }
  }
  const reflectionRun = await invoke(apiRoute, 'POST', '/reflection/run', { force: true }, { 'x-dsh-ria': '1' })
  assert.equal(reflectionRun.status, 200)
  assert.equal(reflectionRun.body.ticketId, 'T-reflection')
  assert.equal(reflectionRunCalls, 1)
  assert.deepEqual(lastReflectionOptions, { force: true })

  const channelCalls = []
  boot.channelManager.startLogin = async channelId => {
    channelCalls.push('login:' + channelId)
    return { channelId, phase: 'pending', qrDataUrl: 'data:image/png;base64,AA' }
  }
  boot.channelManager.pollLogin = async channelId => {
    channelCalls.push('poll:' + channelId)
    return { channelId, phase: 'confirmed' }
  }
  boot.channelManager.logout = async channelId => { channelCalls.push('logout:' + channelId) }
  boot.channelManager.reconnect = async channelId => { channelCalls.push('reconnect:' + channelId) }
  const channels = await invoke(apiRoute, 'GET', '/channels')
  assert.equal(channels.status, 200)
  assert.equal(channels.body.channels.length, 2)
  assert.ok(channels.body.channels.every(channel => channel.phase === 'stopped' && channel.lastError === undefined))
  const login = await invoke(apiRoute, 'POST', '/channels/wechat-claw/login', {}, { 'x-dsh-ria': '1' })
  assert.equal(login.status, 200)
  assert.equal(login.body.phase, 'pending')
  const poll = await invoke(apiRoute, 'POST', '/channels/wechat-claw/login/poll', {}, { 'x-dsh-ria': '1' })
  assert.equal(poll.body.phase, 'confirmed')
  const logout = await invoke(apiRoute, 'POST', '/channels/wechat-claw/logout', {}, { 'x-dsh-ria': '1' })
  assert.equal(logout.status, 200)
  const reconnect = await invoke(apiRoute, 'POST', '/channels/qq-bot/reconnect', {}, { 'x-dsh-ria': '1' })
  assert.equal(reconnect.status, 200)
  const pause = await invoke(apiRoute, 'POST', '/channels/qq-bot/pause', { paused: true }, { 'x-dsh-ria': '1' })
  assert.equal(pause.status, 200)
  assert.equal(pause.body.paused, true)
  assert.deepEqual(channelCalls, ['login:wechat-claw', 'poll:wechat-claw', 'logout:wechat-claw', 'reconnect:qq-bot'])

  // Live / cold / blank Chat model resolution used by both Judge client and Inspector creation.
  chatAgent.model.select({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })
  const liveRoute = await resolveChatModelRoute(fake, () => chatSessionId, new AbortController().signal)
  assert.deepEqual(liveRoute, { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })

  // Supervisor Judge (LlmJudgePort / DshJudgeLlmClient) follows Chat's current model route.
  const prepareCallsBefore = fake.llm.prepareCalls.length
  fake.llm.scriptResponse([
    { type: 'text-delta', text: JSON.stringify({ decision: 'ask_human', reason: 'route check' }) },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const judgeCheck = await boot.core.judge.assessApprovalRisk({
    request: {
      kind: 'approval',
      requestId: 'req-route-check',
      executorId: chatSessionId,
      toolName: 'bash',
      detail: { command: 'echo hi' },
      signal: new AbortController().signal,
    },
    ticket: null,
    executor: {
      executorId: chatSessionId,
      driverId: 'dsh',
      title: 'Check',
      cwd: riaRoot,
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
      createdAt: 1,
      updatedAt: 1,
    },
    settings: boot.stateConfig.read().settings,
  })
  assert.equal(judgeCheck.decision, 'ask_human')
  const lastPrepare = fake.llm.prepareCalls[fake.llm.prepareCalls.length - 1]
  assert.ok(fake.llm.prepareCalls.length > prepareCallsBefore)
  assert.equal(lastPrepare.provider, 'deepseek')
  assert.equal(lastPrepare.model, 'deepseek-reasoner')
  assert.equal(lastPrepare.reasoningEffort, 'high')

  // Inspector ticket created through bootstrap CoreRuntime receives preset='ptc' and Chat's model route.
  const inspectorWorkspaceCwd = join(riaRoot, 'inspectors')
  assert.equal(boot.storage.getWorkspaceByLocator('dsh', inspectorWorkspaceCwd), null)
  const inspectorWorkspaceNow = Date.now()
  boot.storage.insertWorkspace({
    workspaceId: 'W-boot-inspectors',
    name: 'Boot Inspectors',
    driverId: 'dsh',
    cwd: inspectorWorkspaceCwd,
    kind: 'project',
    activeProfileTicketId: null,
    onboardedAt: inspectorWorkspaceNow,
    onboardedHead: 'boot-inspectors-head',
    overview: 'BOOT-INSPECTORS-OVERVIEW',
    createdAt: inspectorWorkspaceNow,
    updatedAt: inspectorWorkspaceNow,
  })
  const inspectorTicket = await boot.core.createTicket({
    ticketId: 'T-boot-inspector-ptc',
    goal: '[RIA_ONBOARD] mode=full driver=dsh cwd=/tmp/boot-ptc\n- workspaceName: BootPTC',
    driverId: 'dsh',
    workspaceCwd: inspectorWorkspaceCwd,
    accessMode: 'read',
    inspector: true,
    origin: 'ria',
  })
  assert.ok(inspectorTicket)
  assert.ok(inspectorTicket.executorId)
  const bootInspectorSession = fake.getSession(inspectorTicket.executorId)
  assert.equal(bootInspectorSession.header.agentPreset, 'ptc')
  assert.deepEqual(fake.recordedModel(inspectorTicket.executorId), {
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    reasoningEffort: 'high',
  })
  const bootInspectorAgent = fake.getAgent(inspectorTicket.executorId)
  assert.ok(bootInspectorAgent)
  const inspectorBriefText = bootInspectorAgent.inbox.nextTurn
    .flatMap(message => message.content.map(block => block.type === 'text' ? block.text : ''))
    .join('\n')
  assert.ok(inspectorBriefText.includes('## 可用的参考资料'))
  assert.ok(inspectorBriefText.includes('[REF-overview-W-boot-inspectors] 项目概览（Boot Inspectors）'))
  assert.ok(inspectorBriefText.includes('[REF-col-global-rule] 全局规则合集'))
  assert.equal(inspectorBriefText.includes('项目概览合集'), false)
  assert.equal(inspectorBriefText.includes('REF-col-overview'), false)
  await boot.core.stopTickets({ mode: 'cancel', scope: 'ticket', ticketIds: ['T-boot-inspector-ptc'] })
  await boot.core.drain()

  // Read-only dashboard API: compact state.sqlite projection with no full reply/body payloads.
  const dashNow = Date.now()
  boot.storage.insertWorkspace({
    workspaceId: 'W-dashboard', name: 'Dashboard Workspace', driverId: 'dsh',
    cwd: '/tmp/dashboard-workspace', kind: 'project', activeProfileTicketId: null,
    onboardedAt: dashNow, onboardedHead: 'dashboard-head', overview: 'Dashboard overview line',
    createdAt: dashNow, updatedAt: dashNow,
  })
  boot.storage.insertPlan({
    planId: 'P-dashboard', status: 'active', notes: 'Dashboard plan line\nsecond line',
    statusReason: null, trigger: null, createdAt: dashNow, updatedAt: dashNow,
  })
  const dashboard = await invoke(apiRoute, 'GET', '/dashboard')
  assert.equal(dashboard.status, 200)
  assert.ok(dashboard.body.workspaces.total >= 1)
  const dashWorkspace = dashboard.body.workspaces.items.find(item => item.workspaceId === 'W-dashboard')
  assert.ok(dashWorkspace)
  assert.equal(dashWorkspace.name, 'Dashboard Workspace')
  assert.equal(dashWorkspace.profileStatus, 'ready')
  assert.equal(dashWorkspace.overviewPreview, 'Dashboard overview line')
  assert.ok(dashboard.body.sessions.items.some(item => item.executorId === inspectorTicket.executorId))
  assert.ok(dashboard.body.tickets.total >= 1)
  assert.ok(dashboard.body.tickets.counts.cancelled >= 1)
  const recentDashTicket = dashboard.body.tickets.recent.find(item => item.ticketId === 'T-boot-inspector-ptc')
  assert.ok(recentDashTicket)
  assert.equal('latestReply' in recentDashTicket, false)
  assert.equal('acceptance' in recentDashTicket, false)
  assert.equal('attachments' in recentDashTicket, false)
  assert.ok(dashboard.body.topics.total >= 1)
  assert.ok(dashboard.body.plans.items.some(item => item.planId === 'P-dashboard' && item.displayTitle === 'Dashboard plan line'))
  assert.ok(dashboard.body.cognitions.total >= 1)
  const dashCognition = dashboard.body.cognitions.items.find(item => item.title === 'Boot rule')
  assert.ok(dashCognition)
  assert.equal('body' in dashCognition, false)
  const ticketDetail = await invoke(apiRoute, 'GET', '/dashboard/tickets/' + encodeURIComponent(inspectorTicket.ticketId))
  assert.equal(ticketDetail.status, 200)
  assert.equal(ticketDetail.body.ticketId, inspectorTicket.ticketId)
  assert.equal(ticketDetail.body.status, 'cancelled')
  assert.equal(ticketDetail.body.executorId, inspectorTicket.executorId)
  assert.equal(ticketDetail.body.driverId, 'dsh')
  assert.equal(ticketDetail.body.accessMode, 'read')
  assert.equal(ticketDetail.body.workspaceCwd, inspectorWorkspaceCwd)
  assert.ok(Array.isArray(ticketDetail.body.attempts))
  assert.equal('attachments' in ticketDetail.body, false)
  assert.equal('dispatchSpec' in ticketDetail.body, false)
  const ticketLog = await invoke(apiRoute, 'GET', '/dashboard/tickets/' + encodeURIComponent(inspectorTicket.ticketId) + '/log')
  assert.equal(ticketLog.status, 200)
  assert.equal(ticketLog.body.ticketId, inspectorTicket.ticketId)
  assert.ok(ticketLog.body.events.some(event => event.type === 'ticket.created'))
  assert.ok(ticketLog.body.events.some(event => event.type === 'ticket.settled'))
  assert.equal(ticketLog.body.events.every(event => !('payload' in event)), true)
  const missingTicket = await invoke(apiRoute, 'GET', '/dashboard/tickets/T-does-not-exist')
  assert.equal(missingTicket.status, 404)
  const missingTicketLog = await invoke(apiRoute, 'GET', '/dashboard/tickets/T-does-not-exist/log')
  assert.equal(missingTicketLog.status, 404)

  const coldCtx = {
    agents: { get: () => undefined },
    sessions: { get: () => ({ requestHeader: () => ({ config: { provider: 'cold', model: 'cold-model' } }) }) },
    sessionController: {},
  }
  assert.deepEqual(
    await resolveChatModelRoute(coldCtx, () => 'S-cold', new AbortController().signal),
    { provider: 'cold', model: 'cold-model' },
  )
  const projectionCtx = {
    agents: { get: () => undefined },
    sessions: { get: () => undefined },
    sessionController: {
      projections: async () => ({
        values: { modelSelection: { pending: { provider: 'proj', model: 'proj-model' }, lastUsed: null } },
      }),
    },
  }
  assert.deepEqual(
    await resolveChatModelRoute(projectionCtx, () => 'S-proj', new AbortController().signal),
    { provider: 'proj', model: 'proj-model' },
  )
  assert.equal(await resolveChatModelRoute({ agents: { get: () => undefined }, sessions: { get: () => undefined }, sessionController: {} }, () => 'S-blank', new AbortController().signal), null)

  const workspaceCtx = {
    workspaceRegistry: {
      archivedSessionIds: [],
      environments: {
        mainDirectory(id) {
          if (id === 'env-1') return '/canonical/workspace'
          if (id === 'env-2') return '/canonical/by-title'
          throw new Error('missing env')
        },
      },
      list() {
        return [
          { id: 'W-ws', title: 'Workspace Title', defaultEnvironmentId: 'env-1', sessionIds: [], async attachSession() {} },
          { id: 'W-title', title: 'Alpha Repo', defaultEnvironmentId: 'env-2', sessionIds: [], async attachSession() {} },
          { id: 'W-dup-1', title: 'Shared Name', defaultEnvironmentId: 'env-1', sessionIds: [], async attachSession() {} },
          { id: 'W-dup-2', title: 'Shared Name', defaultEnvironmentId: 'env-2', sessionIds: [], async attachSession() {} },
        ]
      },
      async resolveByPath(path) {
        if (path === '/hint') {
          return {
            id: 'W-ws',
            title: 'Workspace Title',
            defaultEnvironmentId: 'env-1',
            sessionIds: [],
            async attachSession() {},
          }
        }
        if (!path.startsWith('/')) throw new Error('ENOENT: realpath failed for title hint')
        return undefined
      },
    },
  }
  assert.deepEqual(await resolveHostWorkspaceCandidate(workspaceCtx, '/hint'), {
    workspaceId: 'W-ws',
    name: 'Workspace Title',
    driverId: 'dsh',
    cwd: '/canonical/workspace',
  })
  assert.deepEqual(await resolveHostWorkspaceCandidate(workspaceCtx, 'alpha repo'), {
    workspaceId: 'W-title',
    name: 'Alpha Repo',
    driverId: 'dsh',
    cwd: '/canonical/by-title',
  })
  assert.deepEqual(await resolveHostWorkspaceCandidate(workspaceCtx, 'W-title'), {
    workspaceId: 'W-title',
    name: 'Alpha Repo',
    driverId: 'dsh',
    cwd: '/canonical/by-title',
  })
  assert.equal(await resolveHostWorkspaceCandidate(workspaceCtx, 'Shared Name'), null, 'ambiguous workspace titles must return null')
  assert.equal(await resolveHostWorkspaceCandidate(workspaceCtx, '/missing'), null)

  // Inspector normal and degraded tool mounting.
  const normalInspector = await boot.driver.create({ cwd: '/tmp/inspector-normal', title: 'Normal inspector', inspector: true })
  const normalAgent = fake.getAgent(normalInspector.executorId)
  const normalTools = normalAgent.ctx.tools.registeredTools.map(tool => tool.name).sort()
  assert.deepEqual(normalTools, [
    'ria_inspector_diagnose',
    'ria_inspector_list_sessions',
    'ria_inspector_read_turns',
    'ria_inspector_search_events',
    'ria_inspector_session_summary',
    'ria_inspector_storage_read',
    'ria_inspector_turn_outline',
  ])
  assert.deepEqual(normalAgent.ctx.tools.restrictions.at(-1), { allow: ['read', 'glob', 'grep'] })
  assert.equal(boot.inspectorDisposers.has(normalInspector.executorId), true)
  fake.disposeAgent(normalInspector.executorId)
  assert.equal(boot.inspectorDisposers.has(normalInspector.executorId), false)
  assert.equal(normalAgent.ctx.tools.registeredTools.length, 0)

  // Direct effect disposal (without agent/disposed) still clears both chat & inspector maps.
  const directDisposeInspector = await boot.driver.create({ cwd: '/tmp/inspector-direct', title: 'Direct dispose', inspector: true })
  assert.equal(boot.inspectorDisposers.has(directDisposeInspector.executorId), true)
  boot.inspectorDisposers.get(directDisposeInspector.executorId)?.()
  assert.equal(boot.inspectorDisposers.has(directDisposeInspector.executorId), false)

  const originalChatDispose = boot.chatController.agentDisposers.get(chatSessionId)
  assert.equal(typeof originalChatDispose, 'function')
  originalChatDispose()
  assert.equal(boot.chatController.agentDisposers.has(chatSessionId), false)
  assert.deepEqual(chatAgent.ctx.tools.restrictions, [])
  boot.chatController.onAgentCreated(chatAgent)
  assert.equal(boot.chatController.agentDisposers.has(chatSessionId), true)
  assert.equal(chatAgent.ctx.tools.registeredTools.length, 11)
  assert.deepEqual(chatAgent.ctx.tools.restrictions, [{ allow: ['read_image'] }])

  const degradedInspector = await boot.driver.create({
    cwd: '/tmp/inspector-degraded',
    title: 'Degraded inspector',
    inspector: true,
    allowInheritedTools: [],
  })
  const degradedAgent = fake.getAgent(degradedInspector.executorId)
  const degradedTools = degradedAgent.ctx.tools.registeredTools.map(tool => tool.name).sort()
  assert.deepEqual(degradedTools, [
    'ria_inspector_storage_read',
    'ria_session_events',
    'ria_session_list',
  ])
  assert.deepEqual(degradedAgent.ctx.tools.restrictions.at(-1), { allow: [] })

  // Reverse dispose order and zero leaked registrations.
  const disposeOrder = []
  const channelDispose = boot.channelManager.dispose.bind(boot.channelManager)
  boot.channelManager.dispose = () => { disposeOrder.push('channel'); channelDispose() }
  const chatDispose = boot.chatController.dispose.bind(boot.chatController)
  boot.chatController.dispose = () => { disposeOrder.push('chat'); chatDispose() }
  const driverDispose = boot.driver.dispose.bind(boot.driver)
  boot.driver.dispose = () => { disposeOrder.push('driver'); driverDispose() }
  const coreDispose = boot.core.dispose.bind(boot.core)
  boot.core.dispose = () => { disposeOrder.push('core'); coreDispose() }
  await boot.dispose()
  assert.deepEqual(disposeOrder, ['channel', 'chat', 'driver', 'core'])
  assert.equal(routes.length, 0)
  assert.equal(chatAgent.ctx.tools.registeredTools.length, 0)
  assert.equal(chatAgent.promptSections.length, 0)
  assert.deepEqual(chatAgent.ctx.tools.restrictions, [])
  assert.equal(normalAgent.ctx.tools.registeredTools.length, 0)
  assert.equal(degradedAgent.ctx.tools.registeredTools.length, 0)
  await boot.dispose()

  // A second apply on the same clean host must not conflict with the first.
  const second = applyRiaPlugin(fake, { stateDir: riaRoot, chatPreset: 'standard' })
  await second.start()
  assert.equal(second.stateConfig.read().chatSessionId, chatSessionId)
  await second.dispose()
  assert.equal(routes.length, 0)

  // start() stops between awaits as soon as dispose() wins the race.
  {
    const raceRoot = freshRoot('dsh-ria-start-race-')
    const raceHost = makeHostContext()
    const raceBoot = createRiaBootstrap(raceHost.fake, { stateDir: raceRoot })
    let releaseEnsure
    const ensureGate = new Promise(resolve => { releaseEnsure = resolve })
    raceBoot.chatController.ensureChatSession = () => ensureGate
    let reconcileCalls = 0
    const originalReconcile = raceBoot.supervisor.reconcileOnBoot.bind(raceBoot.supervisor)
    raceBoot.supervisor.reconcileOnBoot = async () => {
      reconcileCalls += 1
      return await originalReconcile()
    }
    const startPromise = raceBoot.start()
    const disposePromise = raceBoot.dispose()
    releaseEnsure('S-start-disposed')
    await Promise.all([startPromise, disposePromise])
    assert.equal(reconcileCalls, 0, 'start must not reconcile after dispose')
    assert.equal(raceHost.routes.length, 0)
  }

  // Startup workspace reconciliation adopts only Ria-managed, top-level DSH
  // sessions and is idempotent without touching user sessions or Inspectors.
  {
    const reconcileRoot = freshRoot('dsh-ria-workspace-reconcile-')
    const reconcileHost = makeHostContext()
    const scratchCwd = join(reconcileRoot, 'scratch', 'workspace-reconcile')
    const hostArchivedCwd = join(reconcileRoot, 'scratch', 'host-archived-only')
    const userCwd = '/tmp/user-native-workspace-reconcile'
    const inspectorCwd = join(reconcileRoot, 'inspectors')
    const hostArchivedSession = reconcileHost.fake.addSession({ cwd: hostArchivedCwd, agentPreset: 'ptc' })
    await reconcileHost.fake.workspaceRegistry.archiveSession(hostArchivedSession.id)
    const reconcileBoot = applyRiaPlugin(reconcileHost.fake, { stateDir: reconcileRoot, chatPreset: 'standard' })
    reconcileBoot.storage.insertWorkspace({
      workspaceId: 'W-reconcile',
      name: 'U2 连接测试',
      driverId: 'dsh',
      cwd: scratchCwd,
      kind: 'temp',
      activeProfileTicketId: null,
      onboardedAt: null,
      onboardedHead: null,
      overview: null,
      createdAt: 1000,
      updatedAt: 1000,
    })
    const seedExecutor = (executorId, cwd, overrides = {}) => {
      reconcileBoot.storage.upsertExecutor({
        executorId,
        driverId: 'dsh',
        title: executorId,
        cwd,
        mode: 'dispatch',
        sandboxMode: 'workspace-write',
        permissionPreset: 'workspace-write',
        createdBy: 'ria',
        posTags: [],
        negTags: [],
        tags: [],
        profiledAt: null,
        lastObservedSeq: 0,
        model: null,
        archived: false,
        createdAt: 1000,
        updatedAt: 1000,
        ...overrides,
      })
    }
    const targetSession = reconcileHost.fake.addSession({ cwd: scratchCwd, agentPreset: 'ptc' })
    const userSession = reconcileHost.fake.addSession({ cwd: userCwd, agentPreset: 'ptc' })
    const subagentSession = reconcileHost.fake.addSession({
      cwd: scratchCwd,
      agentPreset: 'ptc',
      origin: 'subagent',
      parentSession: targetSession.id,
    })
    const sideSession = reconcileHost.fake.addSession({
      cwd: scratchCwd,
      agentPreset: 'ptc',
      origin: 'side',
      parentSession: targetSession.id,
    })
    const archivedSession = reconcileHost.fake.addSession({ cwd: scratchCwd, agentPreset: 'ptc' })
    const unfollowedSession = reconcileHost.fake.addSession({ cwd: scratchCwd, agentPreset: 'ptc' })
    const inspectorSession = reconcileHost.fake.addSession({ cwd: inspectorCwd, agentPreset: 'ptc' })
    seedExecutor(targetSession.id, scratchCwd)
    seedExecutor(userSession.id, userCwd, { createdBy: 'user' })
    seedExecutor(subagentSession.id, scratchCwd)
    seedExecutor(sideSession.id, scratchCwd)
    seedExecutor(archivedSession.id, scratchCwd, { archived: true })
    seedExecutor(hostArchivedSession.id, hostArchivedCwd)
    seedExecutor(unfollowedSession.id, scratchCwd, { mode: 'unfollowed' })
    seedExecutor(inspectorSession.id, inspectorCwd, { mode: 'observe' })
    assert.equal(reconcileBoot.storage.getExecutor(hostArchivedSession.id)?.archived, false,
      'precondition: SQLite must still report archived=false before boot reconciliation')
    assert.equal(reconcileBoot.storage.getExecutor(hostArchivedSession.id)?.mode, 'dispatch',
      'precondition: SQLite must still keep mode=dispatch before boot reconciliation')
    assert.equal(reconcileHost.fake.workspaceRegistry.archivedSessionIds.includes(hostArchivedSession.id), true,
      'precondition: host workspaceRegistry must already mark the session archived')
    await reconcileBoot.start()
    const reconciledWorkspace = reconcileHost.fake.workspaceRegistry.getWorkspace(scratchCwd)
    assert.ok(reconciledWorkspace, 'startup reconciliation must create a workspace for the orphaned Ria session')
    assert.equal(reconciledWorkspace.title, 'U2 连接测试')
    assert.deepEqual(reconciledWorkspace.sessionIds, [targetSession.id])
    assert.equal(reconcileHost.fake.workspaceRegistry.getWorkspace(userCwd), undefined,
      'startup reconciliation must not adopt user-owned sessions')
    assert.equal(reconcileHost.fake.workspaceRegistry.getWorkspace(inspectorCwd), undefined,
      'Inspector sessions have their own workspace path and must be skipped')
    assert.equal(reconciledWorkspace.sessionIds.includes(subagentSession.id), false)
    assert.equal(reconciledWorkspace.sessionIds.includes(sideSession.id), false)
    assert.equal(reconciledWorkspace.sessionIds.includes(archivedSession.id), false)
    assert.equal(reconcileHost.fake.workspaceRegistry.getWorkspace(hostArchivedCwd), undefined,
      'host-archived sessions must not cause a new Workspace to be created even when SQLite still says archived=false')
    assert.equal(reconcileHost.fake.workspaceRegistry.resolveBySession(hostArchivedSession.id), undefined,
      'host-archived sessions must not be attached to any Workspace')
    assert.equal(reconciledWorkspace.sessionIds.includes(unfollowedSession.id), false,
      'unfollowed executors are outside the managed scope')
    const createsAfterStart = reconcileHost.fake.workspaceRegistry.createCalls.length
    await reconcileBoot.reconcileWorkspaceSessions()
    await reconcileBoot.reconcileWorkspaceSessions()
    assert.equal(reconcileHost.fake.workspaceRegistry.createCalls.length, createsAfterStart,
      'workspace reconciliation must be idempotent')
    assert.deepEqual(reconciledWorkspace.sessionIds, [targetSession.id])
    await reconcileBoot.dispose()
  }

  // A symlinked stateDir must still normalize the Inspector root so archived-
  // independent Inspector sessions never enter host workspace reconciliation.
  {
    const realRoot = freshRoot('dsh-ria-workspace-reconcile-real-')
    const linkParent = freshRoot('dsh-ria-workspace-reconcile-link-')
    const aliasRoot = join(linkParent, 'state-link')
    const realInspectorCwd = join(realRoot, 'inspectors')
    mkdirSync(realInspectorCwd, { recursive: true })
    symlinkSync(realRoot, aliasRoot, 'dir')
    const linkHost = makeHostContext()
    const linkBoot = applyRiaPlugin(linkHost.fake, { stateDir: aliasRoot, chatPreset: 'standard' })
    const inspectorSession = linkHost.fake.addSession({ cwd: realInspectorCwd, agentPreset: 'ptc' })
    linkBoot.storage.upsertExecutor({
      executorId: inspectorSession.id,
      driverId: 'dsh',
      title: 'Inspector via symlink',
      cwd: realInspectorCwd,
      mode: 'observe',
      sandboxMode: 'read-only',
      permissionPreset: 'read-only',
      createdBy: 'ria',
      posTags: [],
      negTags: [],
      tags: [],
      profiledAt: null,
      lastObservedSeq: 0,
      model: null,
      archived: false,
      createdAt: 1000,
      updatedAt: 1000,
    })
    await linkBoot.start()
    assert.equal(linkHost.fake.workspaceRegistry.getWorkspace(realInspectorCwd), undefined,
      'Inspector cwd must be normalized against a symlinked stateDir and skipped')
    assert.equal(linkHost.fake.workspaceRegistry.createCalls.some(call => call.path.includes('inspectors')), false)
    await linkBoot.dispose()
  }

  // Relay mode: no state.sqlite, no Chat/Supervisor/channel startup.
  const relayRoot = freshRoot('dsh-ria-relay-')
  const relayHost = makeHostContext()
  const relay = applyRiaPlugin(relayHost.fake, { stateDir: relayRoot, role: 'relay' })
  await relay.start()
  assert.equal(relay.role, 'relay')
  assert.equal(relay.storage, undefined)
  assert.equal(relay.chatController, undefined)
  assert.equal(relay.supervisor, undefined)
  assert.equal(relay.channelManager, undefined)
  assert.equal(existsSync(join(relayRoot, 'state.sqlite')), false)
  await relay.dispose()
  assert.equal(relayHost.routes.length, 0)
  void effects

  console.log('33-bootstrap-plugin-e2e ok')
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}
