// Opt-in real-host fixture for `npm run test:joint`.
// Booted inside a temporary DSH 0.4.0-rc.1 `sdk` profile; drives the real
// Cordis services with the built dsh-ria driver/runtime and a deterministic
// fake LLM adapter so no model credentials are needed.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const REPO = process.env.RIA_JOINT_REPO
const MODE = process.env.RIA_JOINT_MODE ?? 'runtime'
const dist = (path) => pathToFileURL(join(REPO, 'dist', path)).href
const { CoreRuntime, ExecutorRegistry, RiaStorage } = await import(dist('index.js'))
const { DshSessionDriver, DshHostSchedulePort } = await import(dist('executor/dsh/index.js'))
const { FakeJudgePort, RecordingChatOutboundPort, SequentialIds } = await import(pathToFileURL(join(REPO, 'test/support/fake-ports.ts')).href)
const { LlmAdapter } = await import(pathToFileURL(process.env.RIA_JOINT_DSH_LLM).href)

class FakeAdapter extends LlmAdapter {
  providerInfo(provider) { return { id: provider, name: 'Fake Provider' } }
  async listModels(provider) { return [{ provider, id: 'fake-model', name: 'Fake Model' }] }
  async *stream() {
    const text = 'fake model reply'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export const name = 'ria-joint-fixture'
export const inject = ['sessionController', 'sessionQuery', 'agents', 'sessions', 'workspaceRegistry', 'sessionProjections', 'workingDirectory', 'llm', 'agentDefaultModel', 'sandboxPolicy', 'permissionPresets', 'approval', 'userQuestions', 'jobs', 'subagents', 'compaction', 'attachments', 'schedule']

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
        const probe = await driver.probe(seed.sessionId)
        const listed = await driver.listSessions()
        const state = await ctx.sessionController.state({ sessionId: seed.sessionId }, new AbortController().signal)
        Object.assign(out, { probe, state, listedCwd: listed.find(item => item.executorId === seed.sessionId)?.cwd ?? null })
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
