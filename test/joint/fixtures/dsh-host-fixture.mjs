// Opt-in real-host fixture for `npm run test:joint`.
// Booted inside a temporary DSH 0.4.0-rc.1 `sdk` profile; drives the real
// Cordis services with the built dsh-ria driver/runtime and a deterministic
// fake LLM adapter so no model credentials are needed.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const REPO = process.env.RIA_JOINT_REPO
const MODE = process.env.RIA_JOINT_MODE ?? 'runtime'
const dist = (path) => pathToFileURL(join(REPO, 'dist', path)).href
const { CoreRuntime, ExecutorRegistry, RiaStorage, applyRiaPlugin, resolveChatModelRoute } = await import(dist('index.js'))
const { DshSessionDriver, DshHostSchedulePort } = await import(dist('executor/dsh/index.js'))
const { FakeJudgePort, RecordingChatOutboundPort, SequentialIds } = await import(pathToFileURL(join(REPO, 'test/support/fake-ports.ts')).href)
const { LlmAdapter } = await import(pathToFileURL(process.env.RIA_JOINT_DSH_LLM).href)

class FakeAdapter extends LlmAdapter {
  providerInfo(provider) { return { id: provider, name: 'Fake Provider' } }
  async listModels(provider) { return [{ provider, id: 'fake-model', name: 'Fake Model' }] }
  async *stream(request) {
    if (MODE === 'bootstrap') {
      const messages = Array.isArray(request?.messages) ? request.messages : []
      const promptText = JSON.stringify(messages)
      if (promptText.includes('semantic_gate')) {
        const text = JSON.stringify({ decision: 'approve' })
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const hasToolResult = messages.some(message => message && message.role === 'tool')
      if (!hasToolResult && promptText.includes('hello from joint chat')) {
        const callId = 'joint-mem-call-1'
        const args = JSON.stringify({
          ops: [{
            action: 'upsert',
            scopeHint: 'global',
            kind: 'rule',
            title: 'Joint Lossless Rule',
            body: 'Verify lossless JSON tool output on real DSH host',
            reason: 'joint test',
          }],
        })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: callId, name: 'ria_chat_memory', argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'ria_chat_memory', arguments: args } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
    }
    const text = 'fake model reply'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export const name = 'ria-joint-fixture'
export const inject = ['sessionController', 'sessionQuery', 'agents', 'sessions', 'workspaceRegistry', 'sessionProjections', 'workingDirectory', 'llm', 'agentDefaultModel', 'sandboxPolicy', 'permissionPresets', 'approval', 'userQuestions', 'jobs', 'subagents', 'attachments', 'schedule', 'sessionPersistence']

export function apply(ctx) {
  queueMicrotask(async () => {
    const out = {}
    try {
      if (MODE === 'seed-cold') {
        const created = await ctx.sessionController.create({ cwd: process.env.RIA_JOINT_CWD })
        const resolved = await ctx.sessionController.resolveAgent(created.sessionId)
        const agent = resolved.agent
        agent.inbox.append('next-turn', {
          id: 'cold-pending-msg',
          role: 'user',
          content: [{ type: 'text', text: 'queued before restart' }],
          source: { kind: 'user', rpcId: 'ria:dispatch:cold-pending-msg' },
        })
        await ctx.sessions.flush(agent.session)
        Object.assign(out, { sessionId: created.sessionId, seq: ctx.sessions.get(created.sessionId).seq })
      } else if (MODE === 'read-cold') {
        const seed = JSON.parse(readFileSync(process.env.RIA_JOINT_SEED, 'utf8'))
        const driver = new DshSessionDriver(ctx)
        let readSessionCalls = 0
        let controllerStateCalls = 0
        const origReadSession = ctx.sessionQuery.readSession.bind(ctx.sessionQuery)
        const origState = ctx.sessionController.state.bind(ctx.sessionController)
        ctx.sessionQuery.readSession = async (...args) => {
          readSessionCalls += 1
          return await origReadSession(...args)
        }
        ctx.sessionController.state = async (...args) => {
          controllerStateCalls += 1
          return await origState(...args)
        }
        const fastProbe = await driver.probe(seed.sessionId, { mode: 'fast' })
        const readSessionAfterFast = readSessionCalls
        const stateAfterFast = controllerStateCalls
        const probe = await driver.probe(seed.sessionId)
        const readSessionAfterFull = readSessionCalls
        const stateAfterFull = controllerStateCalls
        const listed = await driver.listSessions()
        const state = await origState({ sessionId: seed.sessionId }, new AbortController().signal)
        Object.assign(out, {
          fastProbe,
          probe,
          state,
          readSessionAfterFast,
          stateAfterFast,
          readSessionAfterFull,
          stateAfterFull,
          listedCwd: listed.find(item => item.executorId === seed.sessionId)?.cwd ?? null,
        })
      } else if (MODE === 'bootstrap') {
        ctx.llm.registerAdapter(['fake'], new FakeAdapter())
        // The startup restart notice now starts a Chat turn as soon as the Chat
        // agent is created, so select the scripted fake model at that point
        // (rather than only after boot.start()) to keep the fixture deterministic.
        ctx.on('agent/created', ({ agent }) => {
          try { agent.model.select({ provider: 'fake', model: 'fake-model' }) } catch { /* best effort */ }
        })
        const riaRoot = process.env.RIA_JOINT_BOOTSTRAP_ROOT
        mkdirSync(riaRoot, { recursive: true })
        const originalCreate = ctx.sessionController.create.bind(ctx.sessionController)
        let createResult = null
        ctx.sessionController.create = async request => {
          const result = await originalCreate(request)
          createResult = result
          return result
        }
        let agentPresetsAvailable = false
        try {
          agentPresetsAvailable = typeof ctx.get === 'function' && ctx.get('agentPresets') !== undefined
        } catch { /* optional service not injected */ }
        const boot = applyRiaPlugin(ctx, { stateDir: riaRoot, chatPreset: 'standard' })
        await boot.start()
        const chatSessionId = boot.stateConfig.read().chatSessionId
        const session = ctx.sessions.get(chatSessionId)
        const chatAgent = ctx.agents.get(chatSessionId)
        if (!session || !chatAgent) throw new Error('Chat session/agent missing after bootstrap')
        const summaryBeforeHello = (await ctx.sessionController.list({}, new AbortController().signal))
          .items.find(item => item.sessionId === chatSessionId)
        const chatTitleFromList = summaryBeforeHello?.projections?.values?.title ?? null
        const metadataBeforeHello = summaryBeforeHello?.projections?.values?.sessionListMetadata
        const chatLastPromptAtBeforeHello = metadataBeforeHello && Object.hasOwn(metadataBeforeHello, 'lastPromptAt')
          ? metadataBeforeHello.lastPromptAt
          : 'missing'
        const agentPreset = session.header.agentPreset ?? null
        const sandboxMode = ctx.sandboxPolicy?.overrideOf(session) ?? null
        chatAgent.model.select({ provider: 'fake', model: 'fake-model' })
        const modelRoute = await resolveChatModelRoute(ctx, () => boot.stateConfig.read().chatSessionId, new AbortController().signal)
        boot.core.runtimeStorage.commitCognitionBatch({
          cognitionEvents: [{
            cognitionId: 'C-joint-bootstrap',
            type: 'cognition.created',
            payload: {
              scope: 'global',
              kind: 'rule',
              status: 'active',
              important: true,
              title: 'Joint bootstrap marker',
              body: 'UNIQUE_JOINT_AGENTS_MARKER',
            },
            source: 'user',
            reason: 'joint bootstrap',
            at: Date.now(),
          }],
        })
        const agentsMdPath = join(riaRoot, 'AGENTS.md')
        const agentsMd = readFileSync(agentsMdPath, 'utf8')
        const agentsMdContainsMarker = agentsMd.includes('UNIQUE_JOINT_AGENTS_MARKER')
        chatAgent.followup({
          id: 'joint-chat-user-1',
          role: 'user',
          content: [{ type: 'text', text: 'hello from joint chat' }],
          source: { kind: 'user', rpcId: '9b2a6c4e-1f2d-4a8b-9c7e-3d5f6a7b8c90' },
        })
        if (typeof chatAgent.whenIdle === 'function') await chatAgent.whenIdle()
        await ctx.sessions.flush(ctx.sessions.get(chatSessionId))
        let readSessionValidated = false
        let readSessionError = null
        try {
          const validated = await ctx.sessionQuery.readSession(chatSessionId)
          readSessionValidated = Array.isArray(validated.events) && validated.events.length > 0
        } catch (error) {
          readSessionError = error instanceof Error ? error.message : String(error)
        }
        let projectionsOk = false
        let projectionsError = null
        try {
          const proj = await ctx.sessionController.projections({ sessionId: chatSessionId }, new AbortController().signal)
          projectionsOk = proj !== null && proj !== undefined
        } catch (error) {
          projectionsError = error instanceof Error ? error.message : String(error)
        }
        const events = ctx.sessions.get(chatSessionId).snapshotEvents()
        const memToolResult = events.find(event =>
          event.type === 'tool/result'
          && event.data
          && event.data.message
          && event.data.message.toolCallId === 'joint-mem-call-1',
        )
        const memResultText = memToolResult
          ? (memToolResult.data.message.content ?? []).filter(b => b && b.type === 'text').map(b => b.text).join('\n')
          : ''
        let memParsed = null
        try { memParsed = memResultText ? JSON.parse(memResultText) : null } catch { memParsed = null }
        const toolPipelineLosslessOk = memToolResult !== undefined
          && memToolResult.data.message.isError !== true
          && memToolResult.data.error === undefined
          && memParsed?.ok === true
          && memParsed?.tool === 'ria_chat_memory'
          && !Object.hasOwn(memParsed ?? {}, 'resolvedPlan')
        const toolPipelineError = toolPipelineLosslessOk
          ? null
          : (memResultText || JSON.stringify(memToolResult?.data?.error ?? 'missing tool/result'))
        const greeting = events.find(event =>
          event.type === 'assistant/message'
          && event.data
          && event.data.message
          && event.data.message.id === 'ria:chat-greeting:' + chatSessionId,
        )
        const greetingText = greeting
          ? (greeting.data.message.content ?? []).filter(block => block && block.type === 'text').map(block => block.text).join('\n')
          : ''
        const greetingStepStarted = greeting !== undefined && events.some(event =>
          event.type === 'step/start'
          && event.data
          && event.data.turn === greeting.data.turn
          && event.data.step === greeting.data.step,
        )
        const greetingTurnEnded = greeting !== undefined && events.some(event =>
          event.type === 'turn/end' && event.data && event.data.turn === greeting.data.turn,
        )
        const lockMessageVisible = events.some(event =>
          event.type === 'user/message' && JSON.stringify(event.data).includes('RIA_CHAT_LOCK'),
        )
        let sessionTitle = null
        for (const event of events) {
          if (event.type === 'session/title' && event.data && typeof event.data.title === 'string') sessionTitle = event.data.title
        }
        const baseline = events.find(event =>
          event.type === 'user/message'
          && event.data
          && event.data.source
          && event.data.source.kind === 'agent-instructions'
          && event.data.source.baseline === true,
        )
        const baselineText = baseline
          ? (baseline.data.content ?? []).filter(block => block && block.type === 'text').map(block => block.text).join('\n')
          : ''
        const webUuidMessageCaptured = boot.recentUserBuffer.snapshot().messages
          .some(message => message.text === 'hello from joint chat' && message.channel === 'web')
        const expectedTools = [
          'ria_chat_query', 'ria_chat_scope', 'ria_chat_plan', 'ria_chat_tickets',
          'ria_chat_stop', 'ria_chat_forward', 'ria_chat_respond', 'ria_chat_memory',
          'ria_chat_session', 'ria_host_query', 'ria_channel_send',
        ]
        let mountedToolNames = []
        try {
          mountedToolNames = chatAgent.ctx.tools.getAll(chatAgent).map(tool => tool.name)
        } catch { /* tool list unavailable */ }
        const mountedTools = expectedTools.filter(name => mountedToolNames.includes(name))
        const chatBlockedToolsVisible = [
          'bash', 'pwsh', 'write', 'edit', 'apply_patch', 'str_replace_editor',
          'subagent', 'schedule', 'jobs', 'goal', 'plan', 'web', 'document',
        ].filter(name => mountedToolNames.includes(name))
        const chatImageToolVisible = mountedToolNames.includes('read_image')
        const chatRemovedReadToolsVisible = ['read', 'glob', 'grep'].filter(name => mountedToolNames.includes(name))
        const server = createServer((req, res) => { void boot.controlHttp.handle(req, res) })
        await new Promise((resolveListen, rejectListen) => {
          server.once('error', rejectListen)
          server.listen(0, '127.0.0.1', resolveListen)
        })
        const address = server.address()
        const port = address && typeof address === 'object' ? address.port : 0
        const response = await fetch('http://127.0.0.1:' + port + '/plugins/dsh-ria/api/meta')
        const metaStatus = response.status
        const metaBody = await response.json()
        await new Promise(resolveClose => server.close(() => resolveClose()))
        const inspectorRoot = join(riaRoot, 'inspectors')
        const inspector = await boot.driver.create({ cwd: riaRoot, title: 'Joint Inspector', inspector: true })
        const inspectorHostSession = ctx.sessions.get(inspector.executorId)
        let inspectorWorkspace = null
        try { inspectorWorkspace = await ctx.workspaceRegistry.resolveByPath(inspectorRoot) } catch { inspectorWorkspace = null }
        const inspectorWorkspaceRegistered = inspectorWorkspace !== undefined
          && inspectorWorkspace !== null
          && inspectorWorkspace.sessionIds.includes(inspector.executorId)
        const inspectorWorkspaceTitle = inspectorWorkspace?.title ?? null
        const inspectorCwd = inspectorHostSession?.header?.cwd ?? null
        await boot.driver.archive(inspector.executorId, { permanent: true })
        await boot.dispose()
        let remainingTools = []
        try {
          remainingTools = chatAgent.ctx.tools.getAll(chatAgent).map(tool => tool.name)
        } catch { /* tool list unavailable */ }
        const toolsRemovedAfterDispose = !remainingTools.includes('ria_chat_query')
          && !remainingTools.includes('ria_host_query')
        Object.assign(out, {
          chatSessionId,
          createResult,
          sessionHeader: session.header,
          agentPresetsAvailable,
          agentPreset,
          sandboxMode,
          modelRoute,
          sessionTitle,
          chatTitleFromList,
          chatLastPromptAtBeforeHello,
          inspectorRoot,
          inspectorCwd,
          inspectorWorkspaceRegistered,
          inspectorWorkspaceTitle,
          greetingText,
          greetingStepStarted,
          greetingTurnEnded,
          lockMessageVisible,
          agentsMdPath,
          agentsMdContainsMarker,
          baselineInjected: baseline !== undefined,
          baselineContainsMarker: baselineText.includes('UNIQUE_JOINT_AGENTS_MARKER'),
          baselineSourceKind: baseline?.data?.source?.kind ?? null,
          webUuidMessageCaptured,
          readSessionValidated,
          readSessionError,
          projectionsOk,
          projectionsError,
          toolPipelineLosslessOk,
          toolPipelineError,
          mountedTools,
          chatBlockedToolsVisible,
          chatImageToolVisible,
          chatRemovedReadToolsVisible,
          metaStatus,
          metaBody,
          toolsRemovedAfterDispose,
        })
      } else {
        ctx.llm.registerAdapter(['fake'], new FakeAdapter())
        const root = process.env.RIA_JOINT_ROOT
        const wsCwd = process.env.RIA_JOINT_CWD
        mkdirSync(root, { recursive: true })
        const clock = { now: () => Date.now() }
        const storage = new RiaStorage(root)
        const driver = new DshSessionDriver(ctx)
        const registry = new ExecutorRegistry()
        registry.registerDriver(driver)
        const chat = new RecordingChatOutboundPort()
        const judge = new FakeJudgePort()
        const runtime = new CoreRuntime({
          riaRoot: root,
          storage,
          registry,
          judge,
          chat,
          schedule: new DshHostSchedulePort(ctx),
          clock,
          ids: new SequentialIds(),
          bootId: 'real-joint',
        })
        const driverEvents = []
        driver.subscribe(event => driverEvents.push({ seq: event.seq, type: event.type }))
        const snapshot = await driver.create({ cwd: wsCwd, title: 'Real Joint Executor', model: { provider: 'fake', model: 'fake-model' } })
        const id = snapshot.executorId
        const probe0 = await driver.probe(id)
        const now = clock.now()
        runtime.runtimeStorage.insertWorkspace({
          workspaceId: 'W-real-joint',
          name: 'Real Joint',
          driverId: 'dsh',
          cwd: wsCwd,
          kind: 'project',
          activeProfileTicketId: null,
          onboardedAt: now,
          onboardedHead: null,
          overview: 'real host joint',
          createdAt: now,
          updatedAt: now,
        })
        runtime.runtimeStorage.upsertExecutor({
          executorId: id,
          driverId: 'dsh',
          title: 'Real Joint Executor',
          cwd: wsCwd,
          mode: 'dispatch',
          sandboxMode: snapshot.sandboxMode ?? 'workspace-write',
          permissionPreset: snapshot.permissionPreset ?? null,
          createdBy: 'user',
          posTags: [],
          negTags: [],
          tags: [],
          profiledAt: now,
          lastObservedSeq: probe0.lastSeq ?? 0,
          model: snapshot.model ?? null,
          archived: false,
          createdAt: now,
          updatedAt: now,
        })
        const runTurn = async (ticketId, goal) => {
          await runtime.createTicket({ ticketId, goal, driverId: 'dsh', workspaceCwd: wsCwd, accessMode: 'write', preferredExecutorId: id, at: clock.now() })
          await runtime.drain()
          const agent = ctx.agents.get(id)
          if (!agent) throw new Error('agent missing after dispatch')
          await agent.whenIdle()
          await runtime.drain()
          return storage.getTicket(ticketId)
        }
        const t1 = await runTurn('T-real-1', 'real host joint first ticket')
        const probeAfterTurn = await driver.probe(id)
        await runtime.reconcileOnBoot()
        const observedAfterReconcile = storage.getExecutor(id)?.lastObservedSeq ?? null
        const t2 = await runTurn('T-real-2', 'real host joint second ticket')
        const probeFinal = await driver.probe(id)
        Object.assign(out, {
          ticket1: t1 ? { status: t1.status, latestReply: t1.latestReply } : null,
          ticket2: t2 ? { status: t2.status, latestReply: t2.latestReply } : null,
          probeAfterTurn,
          probeFinal,
          observedAfterReconcile,
          lastObservedSeqFinal: storage.getExecutor(id)?.lastObservedSeq ?? null,
          sessionSeq: ctx.sessions.get(id)?.seq ?? null,
          eventSeqs: driverEvents.filter(event => typeof event.seq === 'number').map(event => event.seq),
        })
        runtime.dispose()
      }
    } catch (error) {
      out.error = String(error)
      out.stack = error?.stack
    }
    writeFileSync(process.env.RIA_JOINT_OUT, JSON.stringify(out, null, 2))
    process.exit(0)
  })
}
