import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { SupervisorService } from '../../dist/supervisor/runtime/supervisor-service.js'
import {
  buildChatSystemPrompt,
  CHAT_INHERITED_TOOL_ALLOWLIST,
  ChatAgentsMdSyncer,
  ChatOutboundAdapter,
  ChatSessionController,
  createChatTools,
  RecentUserBuffer,
  toLosslessJson,
} from '../../lib/chat/index.ts'
import { FakeChatHost } from '../support/fake-chat-host.mjs'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'

const harnesses = []
assert.deepEqual(Array.from(CHAT_INHERITED_TOOL_ALLOWLIST), ['read_image'])
function fresh() {
  const h = makeHarness()
  harnesses.push(h)
  return h
}

function commitCognition(h, event) {
  h.runtime.runtimeStorage.commitCognitionBatch({ cognitionEvents: [event] })
}

try {
  const h = fresh()
  const host = new FakeChatHost()
  const supervisor = new SupervisorService({ core: h.runtime, chat: h.chat, hostSchedule: h.schedule })
  const buffer = new RecentUserBuffer({
    getChatSessionId: () => h.runtime.stateConfig.read().chatSessionId,
    host,
    clock: h.clock,
    clearTurnScopedSets: () => { h.runtime.clearTurnScopedSets() },
  })
  const outbound = new ChatOutboundAdapter({
    buffer,
    host,
    storage: h.storage,
    getChatSessionId: () => h.runtime.stateConfig.read().chatSessionId,
    clock: h.clock,
    ids: h.ids,
  })
  const controller = new ChatSessionController({
    host,
    supervisor,
    buffer,
    hostQuery: {
      readTranscript: async () => ({ text: 'transcript', at: 1 }),
      listModels: async () => [{ provider: 'deepseek', model: 'deepseek-chat' }],
      listPresets: async () => [{ id: 'standard', name: 'Standard', isDefault: true }],
    },
    riaRoot: h.root,
    chatPreset: 'standard',
    hostSchedule: h.schedule,
  })

  // 1. ensureChatSession: standard preset, initial read-only sandbox, rename, persistence.
  const sessionId = await controller.ensureChatSession()
  assert.match(sessionId, /^session-chat-/)
  assert.deepEqual(host.createCalls[0], { cwd: h.root, agentPreset: 'standard' })
  assert.deepEqual(host.renameCalls[0], { sessionId, title: '阿汐・Ria' })
  const agent = host.getAgent(sessionId)
  assert.ok(agent)
  const lockMessage = agent.inbox.nextTurn[0]
  assert.ok(lockMessage, 'a blank Chat session must queue a lock wake')
  assert.equal(lockMessage.id, 'ria:chat-lock:' + sessionId)
  assert.equal(lockMessage.source.kind, 'ria-chat-lock')
  controller.appendLockGreeting(agent, 1, 1)
  controller.appendLockGreeting(agent, 1, 1)
  const greetingEvents = agent.session.events.filter(event =>
    event.type === 'assistant/message' && event.data.message.id === 'ria:chat-greeting:' + sessionId,
  )
  assert.equal(greetingEvents.length, 1, 'the initial greeting must be appended exactly once')
  const systemHeadIdx = agent.session.events.findIndex(event =>
    event.type === 'system/message' && event.data.message.id === 'ria:chat-system-head:' + sessionId,
  )
  const greetingIdx = agent.session.events.findIndex(event =>
    event.type === 'assistant/message' && event.data.message.id === 'ria:chat-greeting:' + sessionId,
  )
  assert.ok(systemHeadIdx >= 0 && systemHeadIdx < greetingIdx, 'empty system/message head must occupy surface[0] before the greeting')
  assert.equal(agent.session.events[systemHeadIdx].data.message.source.kind, 'system-prompt')
  assert.equal(agent.session.events[systemHeadIdx].data.message.source.sections, undefined)
  assert.equal(greetingEvents[0].data.message.role, 'assistant')
  assert.match(greetingEvents[0].data.message.content[0].text, /阿汐/)
  assert.equal(greetingEvents[0].data.message.source.kind, 'model')
  assert.ok(agent.session.events.some(event => event.type === 'step/start' && event.data.turn === 1 && event.data.step === 1))
  assert.ok(agent.session.events.some(event => event.type === 'step/end' && event.data.turn === 1 && event.data.step === 1))
  assert.equal(controller.needsInitialGreeting({ snapshotEvents: () => [{ type: 'turn/start' }, { type: 'turn/end' }] }), true)
  assert.equal(controller.needsInitialGreeting({ snapshotEvents: () => [{ type: 'turn/start' }, { type: 'assistant/message', data: {} }] }), false)
  assert.equal(controller.needsInitialGreeting({ snapshotEvents: () => [{ type: 'turn/start' }, { type: 'user/message', data: {} }] }), false)
  assert.ok(agent.session.events.some(event => event.type === 'sandbox/mode' && event.data.mode === 'read-only'))
  assert.ok(host.flushCalls >= 1)
  assert.equal(h.runtime.stateConfig.read().chatSessionId, sessionId)

  // The old default title migrates once; a user-chosen title is never overwritten.
  host.titles.set(sessionId, '阿汐 (Ria)')
  await controller.ensureChatSession()
  assert.equal(host.renameCalls[host.renameCalls.length - 1].title, '阿汐・Ria')
  host.titles.set(sessionId, '我的阿汐')
  const renamesBefore = host.renameCalls.length
  await controller.ensureChatSession()
  assert.equal(host.renameCalls.length, renamesBefore)

  // Converged 8 core + session ops + host query surface, static prompt section.
  const toolNames = agent.registeredTools.map(tool => tool.name).sort()
  assert.deepEqual(toolNames, [
    'ria_chat_forward',
    'ria_chat_memory',
    'ria_chat_plan',
    'ria_chat_query',
    'ria_chat_respond',
    'ria_chat_scope',
    'ria_chat_session',
    'ria_chat_stop',
    'ria_chat_tickets',
    'ria_host_query',
  ])
  assert.deepEqual(agent.restrictions, [{ allow: ['read_image'] }])
  assert.equal(agent.registeredTools.length, 10, 'restricting inherited tools must not hide ria_* tools')
  assert.equal(agent.registeredSections.length, 1)
  assert.equal(agent.registeredSections[0].name, 'ria-chat')
  assert.equal(agent.registeredSections[0].order, 40)
  assert.equal(agent.registeredSections[0].interpolate, false)
  assert.equal(typeof agent.registeredSections[0].text, 'function')

  // 2. Static system prompt never changes with settings or memory mutations.
  const promptBefore = buildChatSystemPrompt()
  assert.equal(agent.registeredSections[0].text(), promptBefore)
  assert.equal(promptBefore, buildChatSystemPrompt())
  assert.match(promptBefore, /Chat 不继承 read \/ glob \/ grep 等文件读取与搜索工具，仅保留 read_image 查看图片/)
  assert.match(promptBefore, /多步骤、步骤间有依赖.*先用 ria_chat_plan 建立并维护计划/)
  assert.match(promptBefore, /notes 是阶段记忆/)
  assert.match(promptBefore, /系统回调回合只允许记录无触发器的 pending TODO/)
  assert.match(promptBefore, /不要借无关人类回合夹带派单/)
  assert.match(promptBefore, /只要求转发原文.*严禁自行改用 ria_chat_tickets 建单或派单/)
  assert.match(promptBefore, /向处于仅关注（observe）模式的会话派单必须得到用户本轮明确指令/)
  assert.match(promptBefore, /必须传 executorHint/)
  assert.match(promptBefore, /UNKNOWN_TOOL/)
  assert.match(promptBefore, /严禁给宿主\/全局\/远端任务顺手填写无关业务工作区的 workspaceHint/)
  assert.match(promptBefore, /<riaRoot>\/scratch\/.*严禁自行编造 \/tmp/)
  assert.match(promptBefore, /严禁向用户承诺“后续审批我都自动允许”/)

  // 3. ChatAgentsMdSyncer projection, idempotency, escaping, sorting and budget.
  const syncer = new ChatAgentsMdSyncer({
    riaRoot: h.root,
    storage: h.storage,
    getSettings: () => h.runtime.stateConfig.read().settings,
  })
  const filePath = join(h.root, 'AGENTS.md')
  const initialSync = syncer.sync()
  assert.equal(initialSync.changed, true)
  assert.equal(existsSync(filePath), true)
  assert.equal(existsSync(join(h.root, 'agents.md')), false, 'projection must use uppercase AGENTS.md')
  assert.equal(syncer.sync().changed, false)
  const mtimeBefore = statSync(filePath).mtimeMs
  const again = syncer.sync()
  assert.equal(again.changed, false)
  assert.equal(statSync(filePath).mtimeMs, mtimeBefore)

  let syncCalls = 0
  const offCognition = h.runtime.onCognitionsChanged(() => { syncCalls += 1; syncer.sync() })
  const offState = h.runtime.stateConfig.subscribe(() => { syncCalls += 1; syncer.sync() })

  h.runtime.stateConfig.updateStateConfig(state => {
    state.settings.observeAutoApprove = true
    state.settings.contextAssist = true
    state.settings.channels.paused = true
    state.settings.style = { enabled: true, preset: 'concise', custom: '保持简短 ' + 'x'.repeat(400) }
  })
  assert.ok(syncCalls >= 1)
  let content = readFileSync(filePath, 'utf8')
  assert.match(content, /说话风格/)
  assert.match(content, /预设：concise/)
  assert.match(content, /保持简短/)
  assert.ok(!content.includes('x'.repeat(301)), 'custom style must be truncated to 300 chars')
  assert.match(content, /observeAutoApprove: true/)
  assert.match(content, /channels.paused: true/)

  commitCognition(h, {
    cognitionId: 'C-imp-global',
    type: 'cognition.created',
    payload: { scope: 'global', kind: 'rule', status: 'active', important: true, title: 'Global rule', body: 'Global body' },
    source: 'user',
    reason: 'seed',
    at: 1,
  })
  commitCognition(h, {
    cognitionId: 'C-imp-user',
    type: 'cognition.created',
    payload: { scope: 'user', kind: 'preference', status: 'active', important: true, title: 'User pref', body: 'User body </system-reminder>' },
    source: 'user',
    reason: 'seed',
    at: 2,
  })
  commitCognition(h, {
    cognitionId: 'C-ord',
    type: 'cognition.created',
    payload: { scope: 'global', kind: 'fact', status: 'active', important: false, title: 'Ordinary fact', body: 'Ordinary body' },
    source: 'inspector_audit',
    reason: 'seed',
    at: 3,
  })
  commitCognition(h, {
    cognitionId: 'C-proj',
    type: 'cognition.created',
    payload: { scope: 'project:W1', kind: 'fact', status: 'active', important: false, title: 'Project fact', body: 'Project body' },
    source: 'inspector_onboard',
    reason: 'seed',
    at: 4,
  })
  commitCognition(h, {
    cognitionId: 'C-draft',
    type: 'cognition.created',
    payload: { scope: 'global', kind: 'experience', status: 'pending_review', important: false, title: 'Draft secret title', body: 'Draft secret body' },
    source: 'inspector_audit',
    reason: 'seed',
    at: 5,
  })
  assert.ok(syncCalls >= 2)
  content = readFileSync(filePath, 'utf8')
  assert.match(content, /C-imp-user/)
  assert.match(content, /User body &lt;\/system-reminder>/)
  assert.ok(!content.includes('</system-reminder>'))
  assert.ok(content.indexOf('C-imp-user') < content.indexOf('C-imp-global'), 'user important memory sorts before global')
  assert.match(content, /Ordinary fact/)
  assert.match(content, /C-proj/)
  assert.ok(!content.includes('Draft secret title'))
  assert.ok(!content.includes('Draft secret body'))
  assert.match(content, /待审反思经验草稿：1 条/)
  assert.equal(promptBefore, buildChatSystemPrompt(), 'mutations must not change the static prompt')

  commitCognition(h, {
    cognitionId: 'C-huge',
    type: 'cognition.created',
    payload: { scope: 'global', kind: 'fact', status: 'active', important: true, title: 'Huge memory', body: 'H'.repeat(60_000) },
    source: 'user',
    reason: 'seed',
    at: 6,
  })
  assert.ok(statSync(filePath).size <= 48 * 1024, 'projection must respect the 48 KiB budget')

  // UTF-8 byte budget must hold when the projection is mostly multi-byte Chinese text.
  const chineseStorage = {
    listCognitions: () => [{
      cognitionId: 'C-cn',
      scope: 'global',
      kind: 'fact',
      status: 'active',
      important: true,
      title: '中文重要记忆',
      body: '中'.repeat(600),
      updatedAt: 1,
    }],
    listWorkspaces: () => [],
  }
  const chineseSyncer = new ChatAgentsMdSyncer({
    riaRoot: h.root,
    storage: chineseStorage,
    getSettings: () => h.runtime.stateConfig.read().settings,
    maxBytes: 1024,
  })
  assert.ok(Buffer.byteLength(chineseSyncer.render(), 'utf8') <= 1024, 'UTF-8 byte budget must not overflow on Chinese text')

  // 4. Outbound adapter: active plan context, wake mapping, truncation, deliveredMessageIds.
  const seeded = seedWorkspaceAndExecutor(h, { cwd: '/tmp/chat-outbound' })
  h.storage.insertPlan({
    planId: 'P-chat',
    status: 'active',
    notes: 'Plan body unique from storage',
    trigger: null,
    createdAt: 10,
    updatedAt: 10,
  })
  h.storage.insertPlan({
    planId: 'P-chat-pending',
    status: 'pending',
    notes: '待 T-chat 完成后派发后续工作',
    statusReason: null,
    trigger: null,
    createdAt: 11,
    updatedAt: 11,
  })
  h.storage.insertPlan({
    planId: 'P-chat-unrelated',
    status: 'pending',
    notes: '待 T-other 完成后派发',
    statusReason: null,
    trigger: null,
    createdAt: 12,
    updatedAt: 12,
  })
  await h.runtime.createTicket({
    ticketId: 'T-chat',
    goal: 'Goal for chat outbound',
    driverId: 'dsh',
    workspaceCwd: '/tmp/chat-outbound',
    planId: 'P-chat',
    accessMode: 'write',
    preferredExecutorId: seeded.executorId,
  })
  await h.runtime.drain()
  const storedTicket = h.storage.getTicket('T-chat')
  assert.ok(storedTicket)
  const noticeTicket = {
    ...storedTicket,
    latestReply: '执行者完整回复原文',
    resolution: { outcome: 'done', summary: '已完成核心修改' },
  }
  await outbound.notifyTicketEvent({
    event: 'ticket.settled',
    ticket: noticeTicket,
    at: h.clock.now(),
    reason: 'settled',
    plan: h.storage.getPlan('P-chat'),
  })
  let delivered = agent.followups[agent.followups.length - 1]
  let deliveredText = delivered.content.map(block => block.text ?? '').join('\n')
  assert.match(deliveredText, /T-chat/)
  assert.match(deliveredText, /已完成核心修改/)
  assert.match(deliveredText, /执行者完整回复原文/)
  assert.match(deliveredText, /Plan body unique from storage/)
  assert.match(deliveredText, /\[RIA_PLAN_CONTEXT planId=P-chat-pending status=pending\]/)
  assert.equal(deliveredText.includes('P-chat-unrelated'), false)
  assert.ok(delivered.source.rpcId.startsWith('ria:sys:ticket:'))
  assert.equal(delivered.source.kind, 'notice')
  assert.equal(delivered.source.form, 'notice')
  assert.equal(typeof delivered.source.summary, 'string')
  assert.ok(delivered.source.summary.length > 0 && delivered.source.summary.length <= 120)
  assert.equal(/[\r\n]/.test(delivered.source.summary), false)
  assert.equal(outbound.wasMessageDelivered(delivered.id), true)

  buffer.onPreStepClaimed(21, [{ id: delivered.id, source: delivered.source, content: delivered.content }])
  assert.deepEqual([...buffer.snapshot().activeTurnWakePlanIds], ['P-chat', 'P-chat-pending'])

  // Noisy intermediate ticket events and completed inspector onboard/reflection tickets must not wake Chat;
  // settled tickets with cleared executorId must display the last attempt's executorId.
  const followupsBeforeNoise = agent.followups.length
  await outbound.notifyTicketEvent({ event: 'ticket.claimed', ticket: noticeTicket, at: h.clock.now() })
  await outbound.notifyTicketEvent({ event: 'ticket.queued', ticket: noticeTicket, at: h.clock.now() })
  await outbound.notifyTicketEvent({ event: 'ticket.message_settled', ticket: noticeTicket, at: h.clock.now() })
  await outbound.notifyTicketEvent({ event: 'ticket.background_updated', ticket: noticeTicket, at: h.clock.now() })
  await outbound.notifyTicketEvent({ event: 'ticket.dispatched', ticket: noticeTicket, at: h.clock.now(), reason: 'ria' })
  await outbound.notifyTicketEvent({
    event: 'ticket.settled',
    ticket: { ...noticeTicket, inspector: true, status: 'done', goal: '[RIA_ONBOARD] mode=full' },
    at: h.clock.now(),
  })
  await outbound.notifyTicketEvent({
    event: 'ticket.settled',
    ticket: { ...noticeTicket, inspector: true, status: 'done', goal: '[RIA_REFLECTION_AUDIT] forDate=2026-12-30' },
    at: h.clock.now(),
  })
  assert.equal(agent.followups.length, followupsBeforeNoise, 'noisy intermediate and done onboard/reflection notices must not wake Chat')
  await outbound.notifyTicketEvent({
    event: 'ticket.dispatched',
    ticket: noticeTicket,
    at: h.clock.now(),
    reason: 'observed',
  })
  assert.equal(agent.followups.length, followupsBeforeNoise + 1, 'observed ticket.dispatched must still wake Chat')
  assert.equal(agent.followups[agent.followups.length - 1].source.kind, 'notice')
  await outbound.notifyTicketEvent({
    event: 'ticket.settled',
    ticket: {
      ...noticeTicket,
      status: 'done',
      executorId: null,
      attempts: [{ executorId: seeded.executorId, trigger: 'ria', messageId: 'm1', claimedSeq: 1, outcome: 'done' }],
    },
    at: h.clock.now(),
  })
  const settledMsg = agent.followups[agent.followups.length - 1].content.map(block => block.text ?? '').join('\n')
  assert.match(settledMsg, new RegExp(`executorId: ${seeded.executorId}`))
  assert.ok(!settledMsg.includes('executorId: 未派发'), 'settled ticket must fall back to last attempt executorId')

  const beforeSuppressed = agent.followups.length
  await outbound.notifyTicketEvent({
    event: 'ticket.settled',
    ticket: { ...noticeTicket, version: noticeTicket.version + 1 },
    at: h.clock.now(),
    actor: 'ria_chat',
  })
  assert.equal(agent.followups.length, beforeSuppressed, 'Chat-originated settlements must not echo back')
  const queryTool = agent.registeredTools.find(tool => tool.name === 'ria_chat_query')
  assert.ok(queryTool)
  await queryTool.execute({ queries: [{ view: 'tickets', filter: { ticketId: 'T-chat' } }] }, {})
  assert.equal(buffer.getObservedTicketVersion('T-chat')?.includeReply, false)
  await queryTool.execute({ queries: [{ view: 'tickets', filter: { ticketId: 'T-chat' }, includeReply: true }] }, {})
  assert.equal(buffer.getObservedTicketVersion('T-chat')?.includeReply, true)
  const noPlanTicket = {
    ...noticeTicket,
    ticketId: 'T-suppress',
    planId: null,
    version: 7,
    latestReply: '完整回复原文',
  }
  buffer.recordObservedTicketVersions([{ ticketId: 'T-suppress', version: 7 }], false)
  const beforeCompactNotice = agent.followups.length
  await outbound.notifyTicketEvent({ event: 'ticket.settled', ticket: noPlanTicket, at: h.clock.now() })
  assert.equal(agent.followups.length, beforeCompactNotice + 1, 'compact query without reply must not swallow reply notification')
  buffer.recordObservedTicketVersions([{ ticketId: 'T-suppress', version: 7 }], true)
  const beforeRepliedNotice = agent.followups.length
  await outbound.notifyTicketEvent({ event: 'ticket.settled', ticket: noPlanTicket, at: h.clock.now() })
  assert.equal(agent.followups.length, beforeRepliedNotice, 'observed settlement with reply and no plan wake may be suppressed')
  const beforePlanWake = agent.followups.length
  buffer.recordObservedTicketVersions([{ ticketId: 'T-chat', version: noticeTicket.version + 2 }], true)
  await outbound.notifyTicketEvent({
    event: 'ticket.settled',
    ticket: { ...noticeTicket, version: noticeTicket.version + 2, latestReply: 'plan wake reply' },
    at: h.clock.now(),
    plan: h.storage.getPlan('P-chat'),
  })
  assert.equal(agent.followups.length, beforePlanWake + 1, 'active/related plan wake must not be suppressed')

  // Active Plan notes referencing an existing (unbound) ticket gets causal wake too.
  {
    h.storage.insertPlan({
      planId: 'P-active-link',
      status: 'active',
      notes: '等待 T-active-link 完成后继续推进',
      trigger: null,
      createdAt: 20,
      updatedAt: 20,
    })
    h.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-active-link',
        goal: 'active plan link',
        driverId: 'dsh',
        workspaceCwd: '/tmp/chat-outbound',
        accessMode: 'write',
        at: 20,
      }],
    })
    const linkTicket = h.storage.getTicket('T-active-link')
    const linkBuffer = new RecentUserBuffer({ getChatSessionId: () => sessionId, host, clock: h.clock })
    const linkOutbound = new ChatOutboundAdapter({
      buffer: linkBuffer,
      host,
      storage: h.storage,
      getChatSessionId: () => sessionId,
      clock: h.clock,
      ids: h.ids,
    })
    const beforeLink = agent.followups.length
    await linkOutbound.notifyTicketEvent({
      event: 'ticket.settled',
      ticket: {
        ...linkTicket,
        status: 'done',
        resolution: { outcome: 'done', summary: 'link done' },
        latestReply: 'link reply',
      },
      at: h.clock.now(),
      reason: 'settled',
    })
    assert.equal(agent.followups.length, beforeLink + 1)
    const linkMessage = agent.followups.at(-1)
    const linkText = linkMessage.content.map(block => block.text ?? '').join('\n')
    assert.match(linkText, /\[RIA_PLAN_CONTEXT planId=P-active-link status=active\]/)
    linkBuffer.onPreStepClaimed(51, [{ id: linkMessage.id, source: linkMessage.source, content: linkMessage.content }])
    assert.deepEqual([...linkBuffer.snapshot().activeTurnWakePlanIds], ['P-active-link'])
  }

  // Lossless JSON tool output contract: domain tools strip internal resolvedPlan (which carries Map)
  // and normalize non-JSON values (undefined, Map, Set, -0, NaN, cycles).
  function assertLosslessJson(value, path = 'root') {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return
    if (typeof value === 'number') {
      assert.ok(Number.isFinite(value) && !Object.is(value, -0), `non-lossless number at ${path}`)
      return
    }
    assert.equal(typeof value, 'object', `non-JSON primitive (${typeof value}) at ${path}`)
    if (Array.isArray(value)) {
      assert.equal(Object.getPrototypeOf(value), Array.prototype, `non-plain array at ${path}`)
      for (let i = 0; i < value.length; i += 1) assertLosslessJson(value[i], `${path}[${i}]`)
      return
    }
    const proto = Object.getPrototypeOf(value)
    assert.ok(proto === Object.prototype || proto === null, `non-plain object at ${path}`)
    for (const [k, v] of Object.entries(value)) {
      assert.notEqual(v, undefined, `undefined property ${path}.${k} is not lossless JSON`)
      assertLosslessJson(v, `${path}.${k}`)
    }
  }
  const cyclic = { a: 1, u: undefined, m: new Map([['k', { nested: undefined, s: new Set([1, -0, Number.NaN]) }]]) }
  cyclic.self = cyclic
  const sanitized = toLosslessJson(cyclic)
  assertLosslessJson(sanitized)
  assert.equal(sanitized.self, '[Circular]')
  assert.deepEqual(sanitized.m, { k: { s: [1, 0, null] } })
  assert.equal('u' in sanitized, false)

  const memoryTool = agent.registeredTools.find(tool => tool.name === 'ria_chat_memory')
  assert.ok(memoryTool)
  const approvedSupervisor = new SupervisorService({
    core: h.runtime,
    chat: h.chat,
    hostSchedule: h.schedule,
    semanticGate: { review: async () => ({ decision: 'approve' }) },
  })
  const jsonHost = new FakeChatHost()
  const jsonBuffer = new RecentUserBuffer({
    getChatSessionId: () => h.runtime.stateConfig.read().chatSessionId,
    host: jsonHost,
    clock: h.clock,
  })
  jsonBuffer.onPreStepClaimed(1, [{ id: 'u-json', source: { kind: 'user', rpcId: 'uuid-1' }, content: [{ type: 'text', text: '记住这条规则' }] }])
  const jsonController = new ChatSessionController({
    host: jsonHost,
    supervisor: approvedSupervisor,
    buffer: jsonBuffer,
    hostQuery: { readTranscript: async () => null, listModels: async () => [], listPresets: async () => [] },
    riaRoot: h.root,
  })
  await jsonController.ensureChatSession()
  const jsonAgent = jsonHost.getAgent(h.runtime.stateConfig.read().chatSessionId)
  const memWrite = jsonAgent.registeredTools.find(tool => tool.name === 'ria_chat_memory')
  const memOut = await memWrite.execute({
    ops: [{ action: 'upsert', scopeHint: 'global', kind: 'rule', title: 'Lossless JSON rule', body: 'Always plain JSON', reason: 'test' }],
  }, {})
  assert.equal(memOut.ok, true)
  assert.equal('resolvedPlan' in memOut, false, 'internal resolvedPlan with Map must never leak into tool output')
  assertLosslessJson(memOut)
  jsonController.dispose()
  approvedSupervisor.dispose()

  const userMessageId = await outbound.notifySessionUserMessage({
    executorId: seeded.executorId,
    executorTitle: 'Outbound Executor',
    text: '用户直发消息',
    runningTicketId: 'T-chat',
  })
  delivered = agent.followups[agent.followups.length - 1]
  deliveredText = delivered.content.map(block => block.text ?? '').join('\n')
  assert.match(deliveredText, /用户直发消息/)
  assert.match(deliveredText, /T-chat/)
  assert.equal(delivered.id, userMessageId)
  assert.equal(outbound.wasMessageDelivered(userMessageId), true)
  assert.ok(delivered.source.rpcId.startsWith('ria:sys:user_msg:'))
  assert.equal(delivered.source.kind, 'notice')
  buffer.onPreStepClaimed(21, [{ id: delivered.id, source: delivered.source, content: delivered.content }])
  assert.deepEqual([...buffer.snapshot().activeTurnWakeTicketIds], ['T-chat'])

  await outbound.notifySessionUserMessage({
    executorId: seeded.executorId,
    executorTitle: 'Outbound Executor',
    text: 'U'.repeat(2000),
  })
  delivered = agent.followups[agent.followups.length - 1]
  deliveredText = delivered.content.map(block => block.text ?? '').join('\n')
  assert.match(deliveredText, /原文超长/)
  assert.match(deliveredText, /ria_host_query/)
  assert.equal(delivered.source.kind, 'notice')
  assert.ok(!deliveredText.includes('U'.repeat(1600)))

  await outbound.notifySessionReply({
    executorId: seeded.executorId,
    executorTitle: 'Outbound Executor',
    text: 'R'.repeat(4000),
    stopReason: 'completed',
  })
  delivered = agent.followups[agent.followups.length - 1]
  deliveredText = delivered.content.map(block => block.text ?? '').join('\n')
  assert.match(deliveredText, /原文超长/)
  assert.match(deliveredText, /ria_host_query/)
  assert.equal(delivered.source.kind, 'notice')

  await outbound.notifyInteractionCard({
    requestId: 'req-1',
    executorId: seeded.executorId,
    kind: 'question',
    ticketId: 'T-chat',
    questions: [{ id: 'q1', question: '继续吗？' }],
    timeoutMode: 'fail_closed',
    remainingMs: 1000,
  })
  delivered = agent.followups[agent.followups.length - 1]
  deliveredText = delivered.content.map(block => block.text ?? '').join('\n')
  assert.match(deliveredText, /req-1/)
  assert.match(deliveredText, /继续吗？/)
  assert.match(deliveredText, /ria_chat_respond/)
  assert.equal(delivered.source.kind, 'notice')

  const approvalDetail = {
    toolName: 'bash',
    arguments: { command: 'rm -rf /tmp/example', description: '清理临时目录' },
  }
  await outbound.notifyInteractionCard({
    requestId: 'req-2',
    executorId: seeded.executorId,
    kind: 'approval',
    ticketId: 'T-chat',
    toolName: 'bash',
    detail: approvalDetail,
  })
  delivered = agent.followups[agent.followups.length - 1]
  deliveredText = delivered.content.map(block => block.text ?? '').join('\n')
  assert.match(deliveredText, /RIA_INTERACTION_CARD/)
  assert.match(deliveredText, /toolName: bash/)
  assert.match(deliveredText, /rm -rf \/tmp\/example/)
  assert.match(deliveredText, /清理临时目录/)

  await outbound.notifyInteractionSettled({
    requestId: 'req-2',
    executorId: seeded.executorId,
    kind: 'approval',
    ticketId: 'T-chat',
    winner: 'native_ui',
    outcome: 'allow_once',
  })
  delivered = agent.followups[agent.followups.length - 1]
  deliveredText = delivered.content.map(block => block.text ?? '').join('\n')
  assert.match(deliveredText, /RIA_INTERACTION_SETTLED/)
  assert.match(deliveredText, /req-2/)
  assert.match(deliveredText, /winner: native_ui/)
  assert.match(deliveredText, /outcome: allow_once/)
  assert.match(deliveredText, /不要将其描述为 Chat 批准/)
  assert.equal(delivered.source.kind, 'notice')

  await outbound.notifyPlanTrigger({
    plan: h.storage.getPlan('P-chat'),
    trigger: null,
    reason: 'schedule',
  })
  delivered = agent.followups[agent.followups.length - 1]
  deliveredText = delivered.content.map(block => block.text ?? '').join('\n')
  assert.match(deliveredText, /RIA_PLAN_TRIGGER/)
  assert.match(deliveredText, /Plan body unique from storage/)
  assert.ok(delivered.source.rpcId.startsWith('ria:sys:plan_trigger:'))
  assert.equal(delivered.source.kind, 'notice')

  await outbound.notifyPlanWatchDegraded({
    plan: h.storage.getPlan('P-chat'),
    ticket: noticeTicket,
    reason: 'ticket_failed',
  })
  delivered = agent.followups[agent.followups.length - 1]
  assert.ok(delivered.source.rpcId.startsWith('ria:sys:plan_degraded:'))
  assert.equal(delivered.source.kind, 'notice')

  await outbound.notifySystemAlert({ kind: 'executor_unreachable', message: '执行者不可达', executorId: seeded.executorId })
  delivered = agent.followups[agent.followups.length - 1]
  assert.ok(delivered.source.rpcId.startsWith('ria:sys:alert:'))
  assert.equal(delivered.source.kind, 'notice')

  // 5. submitHumanMessage: steer while busy, same requestId fallback to queue.
  const queued = await controller.submitHumanMessage({ channel: 'wechat', text: 'hello from wechat' })
  assert.equal(queued.delivery, 'queue')
  assert.equal(agent.followups[agent.followups.length - 1].id, queued.messageId)
  assert.ok(agent.followups[agent.followups.length - 1].source.rpcId.startsWith('ria:wechat:'))
  assert.equal(agent.followups[agent.followups.length - 1].source.kind, 'user')

  agent.status = 'running'
  const steered = await controller.submitHumanMessage({ channel: 'qq', text: 'busy input' })
  assert.equal(steered.delivery, 'steer')
  assert.equal(agent.steers[agent.steers.length - 1].id, steered.messageId)
  assert.ok(agent.steers[agent.steers.length - 1].source.rpcId.startsWith('ria:qq:'))
  assert.equal(agent.steers[agent.steers.length - 1].source.kind, 'user')
  agent.steerError = 'steer unavailable'
  const followupsBefore = agent.followups.length
  const fallback = await controller.submitHumanMessage({ channel: 'wechat', text: 'fallback input' })
  assert.equal(fallback.delivery, 'queue')
  assert.equal(fallback.requestId, fallback.messageId)
  assert.equal(agent.followups.length, followupsBefore + 1)
  assert.equal(agent.followups[agent.followups.length - 1].id, fallback.messageId)
  assert.equal(agent.followups[agent.followups.length - 1].source.kind, 'user')
  agent.steerError = null

  // 6. Optional channel send tool is mounted only when its port + path guard exist.
  const anotherHost = new FakeChatHost()
  const anotherSupervisor = new SupervisorService({ core: h.runtime, chat: h.chat, hostSchedule: h.schedule })
  const anotherBuffer = new RecentUserBuffer({
    getChatSessionId: () => h.runtime.stateConfig.read().chatSessionId,
    host: anotherHost,
    clock: h.clock,
  })
  const sent = []
  const anotherController = new ChatSessionController({
    host: anotherHost,
    supervisor: anotherSupervisor,
    buffer: anotherBuffer,
    hostQuery: { readTranscript: async () => null, listModels: async () => [], listPresets: async () => [] },
    riaRoot: h.root,
    channelSend: { sendMedia: async request => { sent.push(request); return { ok: true, channelId: 'wechat-claw' } } },
    channelPathGuard: filePath => filePath.endsWith('.env') ? { ok: false, reason: '敏感文件' } : { ok: true },
  })
  await anotherController.ensureChatSession()
  const anotherAgent = anotherHost.getAgent('session-chat-1')
  assert.ok(anotherAgent.registeredTools.some(tool => tool.name === 'ria_channel_send'))
  const sendTool = anotherAgent.registeredTools.find(tool => tool.name === 'ria_channel_send')
  const denied = await sendTool.execute({ filePath: '/tmp/secret/.env' }, {})
  assert.equal(denied.ok, false)
  assert.match(denied.error, /敏感文件/)
  const allowed = await sendTool.execute({ filePath: '/tmp/report.pdf', caption: '报告' }, {})
  assert.equal(allowed.ok, true)
  assert.equal(sent.length, 1)
  anotherController.dispose()
  anotherSupervisor.dispose()

  // 7. A host-reclaimed agent can remount its 10 tools and prompt on resume.
  agent.disposeEffects()
  assert.equal(agent.registeredTools.length, 0)
  assert.equal(agent.registeredSections.length, 0)
  assert.deepEqual(agent.restrictions, [])
  controller.onAgentDisposed(agent.id)
  controller.onAgentCreated(agent)
  assert.equal(agent.registeredTools.length, 10)
  assert.equal(agent.registeredSections.length, 1)
  assert.deepEqual(agent.restrictions, [{ allow: ['read_image'] }])

  // 8. Dispose removes tools/prompt from the Chat agent.
  controller.dispose()
  assert.equal(agent.registeredTools.length, 0)
  assert.equal(agent.registeredSections.length, 0)
  assert.deepEqual(agent.restrictions, [])
  offCognition()
  offState()
  supervisor.dispose()

  // 9. Concurrent ensureChatSession calls share one in-flight creation.
  {
    const h2 = fresh()
    const host2 = new FakeChatHost()
    const supervisor2 = new SupervisorService({ core: h2.runtime, chat: h2.chat, hostSchedule: h2.schedule })
    const buffer2 = new RecentUserBuffer({
      getChatSessionId: () => h2.runtime.stateConfig.read().chatSessionId,
      host: host2,
      clock: h2.clock,
    })
    let releaseCreate
    const createGate = new Promise(resolve => { releaseCreate = resolve })
    const originalCreate = host2.createSession.bind(host2)
    let createCalls = 0
    host2.createSession = async request => {
      createCalls += 1
      await createGate
      return await originalCreate(request)
    }
    const controller2 = new ChatSessionController({
      host: host2,
      supervisor: supervisor2,
      buffer: buffer2,
      hostQuery: { readTranscript: async () => null, listModels: async () => [], listPresets: async () => [] },
      riaRoot: h2.root,
    })
    const first = controller2.ensureChatSession()
    const second = controller2.ensureChatSession()
    assert.equal(createCalls, 1, 'only one session creation may be in flight')
    releaseCreate()
    const [firstId, secondId] = await Promise.all([first, second])
    assert.equal(firstId, secondId)
    await controller2.ensureChatSession()
    assert.equal(createCalls, 1)
    assert.equal(
      host2.getAgent(firstId).followups.filter(message => message.source.kind === 'ria-chat-lock').length,
      1,
      'ensure must not queue a second lock wake while the first is pending',
    )
    controller2.dispose()
    supervisor2.dispose()
  }

  // 10. A legacy locked session (turn without messages) gets the greeting on restart; custom titles stay.
  {
    const h3 = fresh()
    const host3 = new FakeChatHost()
    const created = await host3.createSession({ cwd: h3.root, agentPreset: 'standard' })
    const legacyId = created.sessionId
    const legacyAgent = host3.getAgent(legacyId)
    legacyAgent.session.append('turn/start', { turn: 1 })
    legacyAgent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    host3.titles.set(legacyId, '阿汐 (Ria)')
    h3.runtime.stateConfig.updateStateConfig(state => { state.chatSessionId = legacyId })
    const supervisor3 = new SupervisorService({ core: h3.runtime, chat: h3.chat, hostSchedule: h3.schedule })
    const buffer3 = new RecentUserBuffer({
      getChatSessionId: () => h3.runtime.stateConfig.read().chatSessionId,
      host: host3,
      clock: h3.clock,
    })
    const controller3 = new ChatSessionController({
      host: host3,
      supervisor: supervisor3,
      buffer: buffer3,
      hostQuery: { readTranscript: async () => null, listModels: async () => [], listPresets: async () => [] },
      riaRoot: h3.root,
    })
    await controller3.ensureChatSession()
    assert.equal(host3.renameCalls[host3.renameCalls.length - 1].title, '阿汐・Ria')
    assert.equal(
      legacyAgent.inbox.nextTurn.filter(message => message.source.kind === 'ria-chat-lock').length,
      1,
      'a legacy locked Chat session must queue one greeting turn',
    )
    controller3.dispose()
    supervisor3.dispose()
  }

  // 11. A custom preset with missing allow names never aborts Chat creation; the failure is audited.
  {
    const h4 = fresh()
    const host4 = new FakeChatHost()
    const supervisor4 = new SupervisorService({ core: h4.runtime, chat: h4.chat, hostSchedule: h4.schedule })
    const buffer4 = new RecentUserBuffer({
      getChatSessionId: () => h4.runtime.stateConfig.read().chatSessionId,
      host: host4,
      clock: h4.clock,
    })
    const originalResolveAgent = host4.resolveAgent.bind(host4)
    host4.resolveAgent = async sessionId => {
      const resolved = await originalResolveAgent(sessionId)
      if (resolved !== undefined) resolved.restrictError = new Error('tools.restrict() names unknown inherited tool "read_image"')
      return resolved
    }
    const audits = []
    const controller4 = new ChatSessionController({
      host: host4,
      supervisor: supervisor4,
      buffer: buffer4,
      hostQuery: { readTranscript: async () => null, listModels: async () => [], listPresets: async () => [] },
      riaRoot: h4.root,
      chatPreset: 'custom-minimal',
      writeAudit: entry => audits.push(entry),
    })
    const customSessionId = await controller4.ensureChatSession()
    const customAgent = host4.getAgent(customSessionId)
    assert.ok(customAgent)
    assert.equal(customAgent.registeredTools.length, 10)
    assert.equal(customAgent.registeredSections.length, 1)
    assert.deepEqual(customAgent.restrictions, [{ allow: [] }], 'restriction failure must fail closed to zero inherited tools')
    assert.ok(
      audits.some(entry => entry.event === 'chat.tool_restrict_failed' && entry.agentId === customSessionId),
      'failed restriction must be recorded without failing Chat creation',
    )
    controller4.dispose()
    supervisor4.dispose()
  }

  // 12. A preset that lacks read_image narrows to the empty subset and fails closed.
  {
    const h5 = fresh()
    const host5 = new FakeChatHost()
    const supervisor5 = new SupervisorService({ core: h5.runtime, chat: h5.chat, hostSchedule: h5.schedule })
    const buffer5 = new RecentUserBuffer({
      getChatSessionId: () => h5.runtime.stateConfig.read().chatSessionId,
      host: host5,
      clock: h5.clock,
    })
    const originalResolveAgent = host5.resolveAgent.bind(host5)
    host5.resolveAgent = async sessionId => {
      const resolved = await originalResolveAgent(sessionId)
      resolved?.inheritedTools.delete('read_image')
      return resolved
    }
    const audits = []
    const controller5 = new ChatSessionController({
      host: host5,
      supervisor: supervisor5,
      buffer: buffer5,
      hostQuery: { readTranscript: async () => null, listModels: async () => [], listPresets: async () => [] },
      riaRoot: h5.root,
      chatPreset: 'custom-without-read-image',
      writeAudit: entry => audits.push(entry),
    })
    const narrowedSessionId = await controller5.ensureChatSession()
    const narrowedAgent = host5.getAgent(narrowedSessionId)
    assert.ok(narrowedAgent)
    assert.deepEqual(narrowedAgent.restrictions, [{ allow: [] }])
    assert.deepEqual(narrowedAgent.registeredTools.length, 10)
    assert.ok(
      audits.some(entry =>
        entry.event === 'chat.tool_restrict_filtered'
        && entry.agentId === narrowedSessionId
        && Array.isArray(entry.allow) && entry.allow.length === 0
        && entry.missing.includes('read_image')),
      'a missing read_image tool must narrow the allowlist to empty and be recorded',
    )
    controller5.dispose()
    supervisor5.dispose()
  }
  // 13. Host query exposes external drivers/unmanaged sessions and their errors;
  //     Chat ticket queries default to compact and remain opt-out via compact:false.
  {
    const hq = fresh()
    const buffer = new RecentUserBuffer({ getChatSessionId: () => null, clock: hq.clock })
    const hostSessions = [
      {
        executorId: 'acp:remote:s1',
        driverId: 'acp:remote',
        title: 'Remote Session',
        cwd: '/remote',
        archived: false,
        managed: false,
        mode: null,
        enrolled: false,
      },
      {
        executorId: 'dsh:managed',
        driverId: 'dsh',
        title: 'Managed Session',
        cwd: '/work',
        archived: false,
        managed: true,
        mode: 'dispatch',
        enrolled: true,
      },
    ]
    const tools = createChatTools({
      supervisor: { submit: async () => ({ ok: true, result: { results: [] } }) },
      buffer,
      getSettings: () => hq.runtime.stateConfig.read().settings,
      hostQuery: {
        readTranscript: async () => null,
        listModels: async () => [],
        listPresets: async () => [],
        listDrivers: async () => [{
          driverId: 'acp:remote',
          kind: 'acp',
          capabilities: { supportsMidTurnSteer: false, supportsImages: false, supportsReadOnlyInspector: false },
        }],
        listHostSessions: async options => ({
          sessions: hostSessions.filter(session => options?.driverId === undefined || session.driverId === options.driverId),
          errors: [{ driverId: 'acp:remote', error: 'upstream offline' }],
        }),
      },
    })
    const hostQueryTool = tools.find(tool => tool.name === 'ria_host_query')
    assert.ok(hostQueryTool)
    const driversResult = await hostQueryTool.execute({ kind: 'drivers' }, {})
    assert.equal(driversResult.ok, true)
    assert.equal(driversResult.result[0].driverId, 'acp:remote')
    assert.equal(driversResult.result[0].capabilities.supportsReadOnlyInspector, false)
    const sessionsResult = await hostQueryTool.execute({ kind: 'sessions', unmanagedOnly: true }, {})
    assert.equal(sessionsResult.ok, true)
    assert.equal(sessionsResult.result.total, 1)
    assert.equal(sessionsResult.result.sessions[0].executorId, 'acp:remote:s1')
    assert.equal(sessionsResult.result.errors[0].error, 'upstream offline')
    const filteredResult = await hostQueryTool.execute({ kind: 'sessions', driverId: 'dsh', limit: 1 }, {})
    assert.equal(filteredResult.result.total, 1)
    assert.equal(filteredResult.result.sessions[0].executorId, 'dsh:managed')
    const legacyTool = createChatTools({
      supervisor: { submit: async () => ({ ok: true, result: { results: [] } }) },
      buffer,
      getSettings: () => hq.runtime.stateConfig.read().settings,
      hostQuery: { readTranscript: async () => null, listModels: async () => [], listPresets: async () => [] },
    }).find(tool => tool.name === 'ria_host_query')
    const unsupported = await legacyTool.execute({ kind: 'sessions' }, {})
    assert.equal(unsupported.ok, false)
    assert.match(unsupported.error, /不支持 sessions/)

    const compactHarness = fresh()
    seedWorkspaceAndExecutor(compactHarness, { cwd: '/tmp/ticket-compact', executorId: 'exec-compact', title: 'Compact' })
    const compactSupervisor = new SupervisorService({
      core: compactHarness.runtime,
      chat: compactHarness.chat,
      hostSchedule: compactHarness.schedule,
    })
    compactHarness.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-compact',
        goal: 'G'.repeat(1000),
        driverId: compactHarness.driver.driverId,
        workspaceCwd: '/tmp/ticket-compact',
        accessMode: 'write',
        at: compactHarness.clock.now(),
      }],
    })
    const snapshot = {
      messages: [],
      activeTurn: 0,
      isHumanTurn: false,
      activeTurnWakePlanIds: [],
      activeTurnWakeTicketIds: [],
      usedContextAssistTicketIds: [],
    }
    const compactOutcome = await compactSupervisor.submit({
      tool: 'ria_chat_query',
      queries: [{ view: 'tickets', filter: { ticketId: 'T-compact' } }],
    }, snapshot)
    assert.equal(compactOutcome.ok, true)
    const compactItem = compactOutcome.result.results[0].items[0]
    assert.equal('goal' in compactItem, false)
    assert.equal(compactItem.goalLength, 1000)
    assert.ok(compactItem.goalPreview.length <= 160)
    const fullOutcome = await compactSupervisor.submit({
      tool: 'ria_chat_query',
      queries: [{ view: 'tickets', filter: { ticketId: 'T-compact' }, compact: false }],
    }, snapshot)
    assert.equal(fullOutcome.result.results[0].items[0].goal.length, 1000)
    compactHarness.storage.insertPlan({
      planId: 'P-compact',
      status: 'active',
      notes: 'compact plan notes',
      trigger: null,
      createdAt: compactHarness.clock.now(),
      updatedAt: compactHarness.clock.now(),
    })
    compactHarness.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-plan-compact',
        goal: 'P'.repeat(1000),
        planId: 'P-compact',
        driverId: compactHarness.driver.driverId,
        workspaceCwd: '/tmp/ticket-compact',
        accessMode: 'write',
        at: compactHarness.clock.now(),
      }],
    })
    const planOutcome = await compactSupervisor.submit({
      tool: 'ria_chat_query',
      queries: [{ view: 'plans', filter: { planId: 'P-compact' } }],
    }, snapshot)
    assert.equal(planOutcome.ok, true)
    const planItem = planOutcome.result.results[0].items[0]
    assert.ok(planItem.tickets[0].goal.length <= 160, 'plans view defaults to compact ticket goals')
    assert.equal(planItem.tickets[0].goalLength, 1000)
    const fullPlanOutcome = await compactSupervisor.submit({
      tool: 'ria_chat_query',
      queries: [{ view: 'plans', filter: { planId: 'P-compact' }, compact: false }],
    }, snapshot)
    assert.equal(fullPlanOutcome.result.results[0].items[0].tickets[0].goal.length, 1000)
    compactSupervisor.dispose()
  }

  // S2 tools.ts wiring: need_user_confirm records pendingConfirmation in RecentUserBuffer,
  // strips internal pendingWorkspaceDrafts from public tool JSON, and clears on human write success.
  {
    const th = fresh()
    const buffer = new RecentUserBuffer({
      getChatSessionId: () => 'S-chat',
      clock: th.clock,
    })
    buffer.onSessionEvent('S-chat', { type: 'turn/start', seq: 1, time: 1000, data: { turn: 264 } })
    buffer.onPreStepClaimed(264, [{ id: 'u-264', source: { kind: 'user' }, content: '用临时工作区' }])
    let callIndex = 0
    const seenSnapshots = []
    const tools = createChatTools({
      supervisor: {
        submit: async (_intent, snapshot) => {
          seenSnapshots.push(snapshot)
          callIndex += 1
          if (callIndex === 1) {
            return {
              ok: false,
              code: 'need_user_confirm',
              reason: '新建工作区须经用户明确审批',
              question: '是否确认新建临时工作区？',
              options: ['read-only', 'workspace-write'],
              pendingWorkspaceDrafts: [{
                sourceTurn: 264,
                tool: 'ria_chat_tickets',
                workspaceId: 'workspace-tool-1',
                name: 'U2 连接测试',
                driverId: 'dsh',
                cwd: '/tmp/scratch/workspace-tool-1',
                kind: 'temp',
                executorTitle: 'U2 连接测试',
                sandboxMode: 'workspace-write',
                accessMode: 'read',
              }],
            }
          }
          return { ok: true, tool: 'ria_chat_tickets', result: { ticketIds: ['T-tool-ok'] } }
        },
      },
      buffer,
      getSettings: () => th.runtime.stateConfig.read().settings,
      hostQuery: { readTranscript: async () => null, listModels: async () => [], listPresets: async () => [] },
    })
    const ticketsTool = tools.find(tool => tool.name === 'ria_chat_tickets')
    assert.ok(ticketsTool)
    const firstResult = await ticketsTool.execute({ create: [{ goal: '测试连接' }] }, {})
    assert.equal(firstResult.ok, false)
    assert.equal(firstResult.code, 'need_user_confirm')
    assert.equal('pendingWorkspaceDrafts' in firstResult, false,
      'internal pendingWorkspaceDrafts must be stripped from public Chat tool JSON')

    buffer.onSessionEvent('S-chat', { type: 'turn/end', seq: 2, time: 1001, data: { turn: 264, reason: 'completed' } })
    buffer.onSessionEvent('S-chat', { type: 'turn/start', seq: 3, time: 1002, data: { turn: 265 } })
    buffer.onPreStepClaimed(265, [{ id: 'u-265', source: { kind: 'user' }, content: 'read-only' }])
    const secondResult = await ticketsTool.execute({ create: [{ goal: '测试连接' }] }, {})
    assert.equal(secondResult.ok, true)
    assert.equal(seenSnapshots[1]?.pendingConfirmation?.sourceTurn, 264)
    assert.equal(seenSnapshots[1]?.pendingWorkspaceDrafts?.[0]?.workspaceId, 'workspace-tool-1')
    assert.equal(buffer.snapshot().pendingConfirmation, undefined, 'human write success clears pendingConfirmation')
    assert.equal(buffer.snapshot().pendingWorkspaceDrafts, undefined, 'human tickets success clears pendingWorkspaceDrafts')
  }
  console.log('30-chat-tools-and-outbound ok')
} finally {
  for (const h of harnesses) h.cleanup()
}
