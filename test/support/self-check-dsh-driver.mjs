import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DshSessionDriver, DshHostSchedulePort } from '../../dist/executor/dsh/index.js'
import { FakeDshHost } from './fake-dsh-host.ts'

async function main() {
  const fake = new FakeDshHost()
  const driver = new DshSessionDriver(fake)
  const events = []
  driver.subscribe(event => events.push(event))
  const audits = []
  const fakeWithAudit = fake
  const root = mkdtempSync(join(tmpdir(), 'dsh-smoke-'))
  try {
    const models = await driver.listModels()
    assert.ok(models.some(model => model.provider === 'deepseek' && model.model === 'deepseek-chat'))
    const presets = await driver.listPresets()
    assert.equal(presets.some(preset => preset.id === 'broken'), false)
    assert.equal(presets.find(preset => preset.id === 'default')?.isDefault, true)

    const workspace = fake.workspaceRegistry.addWorkspace(root)
    const created = await driver.create({ cwd: root, title: 'Smoke', preset: 'default', model: { provider: 'deepseek', model: 'deepseek-chat' }, sandboxMode: 'workspace-write' })
    assert.equal(created.title, 'Smoke')
    assert.equal(created.cwd, root)
    assert.equal(created.preset, 'default')
    assert.equal(created.sandboxMode, 'workspace-write')
    assert.equal(created.model?.provider, 'deepseek')
    assert.deepEqual(workspace.attachCalls, [created.executorId])
    const defaultBefore = fake.agentDefaultModel.currentSelection()
    assert.equal(defaultBefore.model, 'deepseek-chat')

    const agent = fake.getAgent(created.executorId)
    assert.ok(agent)
    const sessions = await driver.listSessions()
    assert.ok(sessions.some(session => session.executorId === created.executorId && session.title === 'Smoke'))
    const sub = fake.addSession({ cwd: root, origin: 'subagent', parentSession: created.executorId })
    const listedAfterSub = await driver.listSessions()
    assert.equal(listedAfterSub.some(session => session.executorId === sub.id), false)

    const inspector = await driver.create({ cwd: root, inspector: true, title: 'Inspector' })
    assert.equal(inspector.sandboxMode, 'read-only')
    assert.equal(fake.approval.policyOf(fake.getAgent(inspector.executorId)), 'never')
    const tools = fake.getAgent(inspector.executorId).ctx.tools
    assert.deepEqual(tools.restrictions[0]?.allow, ['read', 'glob', 'grep'])
    assert.equal(workspace.attachCalls.includes(inspector.executorId), false)

    // dispatch opens a turn synchronously through followup wake
    const dispatchResult = await driver.dispatch(created.executorId, { messageId: 'm-dispatch', text: 'hello' })
    assert.equal(dispatchResult.messageId, 'm-dispatch')
    const committed = events.find(event => event.type === 'input_committed' && event.messageId === 'm-dispatch')
    assert.equal(committed?.origin, 'ria_dispatch')
    assert.equal(committed?.text, 'hello')
    assert.ok(committed && dispatchResult.baseSeq <= committed.seq)
    const busy = await driver.probe(created.executorId)
    assert.equal(busy.status, 'busy')

    const injectedAudit = []
    const driver2 = new DshSessionDriver(fake, { onAudit: entry => injectedAudit.push(entry) })
    const events2 = []
    driver2.subscribe(event => events2.push(event))
    const steerBusy = await driver2.steer(created.executorId, 'assist', { messageId: 'm-steer', ifBusyOnly: true })
    assert.equal(steerBusy.delivered, true)
    assert.ok(agent.inbox.nextStep.some(message => message.id === 'm-steer'))
    const probePending = await driver2.probe(created.executorId)
    assert.ok(probePending.pendingInputIds?.includes('m-steer'))
    fake.finishTurn(created.executorId, { stopReason: 'error', error: 'boom', finalText: 'partial' })
    assert.equal(agent.inbox.nextStep.some(message => message.id === 'm-steer'), false)
    assert.equal(events2.some(event => event.type === 'input_discarded' && event.messageId === 'm-steer'), false)
    assert.ok(injectedAudit.some(entry => entry.event === 'context_assist.discarded_on_turn_end' && entry.messageId === 'm-steer'))
    const turnEnd = events2.find(event => event.type === 'turn_end' && event.stopReason === 'error')
    assert.equal(turnEnd?.finalText, 'partial')
    assert.ok(turnEnd?.error?.includes('boom'))

    // forward and normal steer
    const forward = await driver.forward(created.executorId, 'raw', { requestId: 'f-1' })
    assert.equal(forward.messageId, 'f-1')
    const forwarded = events.find(event => event.type === 'input_committed' && event.messageId === 'f-1')
    assert.equal(forwarded?.origin, 'ria_forward')
    fake.finishTurn(created.executorId, { finalText: 'done-1' })
    const normalSteer = await driver.steer(created.executorId, 'more', { messageId: 'm-steer-2' })
    assert.equal(normalSteer.delivered, true)
    fake.finishTurn(created.executorId, { finalText: 'done-2', deliverables: ['out.txt'] })
    const ended = events.filter(event => event.type === 'turn_end')
    const lastEnd = ended[ended.length - 1]
    assert.equal(lastEnd.finalText, 'done-2')
    assert.deepEqual(lastEnd.deliverables, ['out.txt'])

    // cancel keeps non-target inbox messages and removes only targeted ids
    await driver.dispatch(created.executorId, { messageId: 'm-keep', text: 'keep' })
    await driver.dispatch(created.executorId, { messageId: 'm-wait', text: 'wait' })
    const cancelResult = await driver.cancel(created.executorId, { removeMessageIds: ['m-wait'], abortTurn: true })
    assert.equal(cancelResult.signalSent, true)
    assert.deepEqual(cancelResult.removedMessageIds, ['m-wait'])
    assert.ok(events.some(event => event.type === 'input_discarded' && event.messageId === 'm-wait'))

    // updateSession must not touch the global default model
    await driver.updateSession(created.executorId, {
      title: 'Renamed',
      model: { provider: 'deepseek', model: 'deepseek-reasoner' },
      permission: 'read-only',
      sandboxMode: 'workspace-write',
    })
    assert.deepEqual(fake.agentDefaultModel.currentSelection(), defaultBefore)
    assert.equal(fake.sessionController.selectModelCalls.length, 0)
    assert.equal(agent.model.current()?.model, 'deepseek-reasoner')
    assert.equal(fake.sandboxPolicy.overrideOf(agent.session), 'workspace-write')
    assert.equal(fake.permissionPresets.current(agent.session), 'workspace-write')
    const metaEvents = events.filter(event => event.type === 'meta_changed')
    assert.ok(metaEvents.some(event => event.patch.title === 'Renamed'))
    assert.ok(metaEvents.some(event => event.patch.model?.model === 'deepseek-reasoner'))

    // archive emits seq-less meta_changed
    const archivedSession = await driver.create({ cwd: root, title: 'Archive Me', sandboxMode: 'workspace-write' })
    await driver.archive(archivedSession.executorId)
    const archivedEvent = events.find(event => event.type === 'meta_changed' && event.patch.archived === true)
    assert.ok(archivedEvent)
    assert.equal('seq' in archivedEvent, false)
    assert.equal((await driver.probe(archivedSession.executorId)).status, 'archived')

    // replaySince returns only persistent seq > afterSeq
    const createdAtSeq = (await driver.replaySince(created.executorId, 0)).length
    assert.ok(createdAtSeq > 0)
    const replayed = await driver.replaySince(created.executorId, 2)
    assert.ok(replayed.every(event => 'seq' in event && typeof event.seq === 'number' && event.seq > 2))

    // attachments + dispatch
    const attachmentPath = join(root, 'note.txt')
    writeFileSync(attachmentPath, 'attachment-body')
    const beforeImages = fake.attachments.files.length
    await driver.dispatch(created.executorId, { messageId: 'm-attach', text: 'see file', attachments: [{ path: attachmentPath, mime: 'text/plain', name: 'note.txt' }] })
    assert.equal(fake.attachments.files.length, beforeImages + 1)
    assert.equal(agent.inbox.nextStep.length + agent.inbox.nextTurn.length >= 0, true)
    fake.finishTurn(created.executorId, { finalText: 'attached' })

    // interaction: approval bridge + tool arg cache
    const interactions = []
    driver.setInteractionBridge({ isManaged: id => id === created.executorId, onInteraction: async req => { interactions.push(req); return { kind: 'allow_once' } } })
    await fake.preExecuteTool(created.executorId, { callId: 'call-1', name: 'bash', arguments: { cmd: 'ls' } })
    await driver.dispatch(created.executorId, { messageId: 'm-approval', text: 'run' })
    const approvalOutcome = await fake.requestApproval(created.executorId, { toolName: 'bash', callId: 'call-1' })
    assert.equal(approvalOutcome, 'allowed-once')
    assert.equal(interactions[0]?.kind, 'approval')
    assert.deepEqual(interactions[0]?.detail, { toolName: 'bash', arguments: { cmd: 'ls' } })
    fake.finishTurn(created.executorId, { finalText: 'approved' })

    // interaction: user question continued path and answer
    driver.setInteractionBridge({ isManaged: id => id === created.executorId, onInteraction: async req => {
      if (req.kind === 'question') return { kind: 'continued', callId: 'call-q' }
      return { kind: 'passthrough_to_native' }
    } })
    await driver.dispatch(created.executorId, { messageId: 'm-question', text: 'ask' })
    const agentNow = fake.getAgent(created.executorId)
    const pendingResult = await fake.userQuestions.askTimed({ agent: agentNow, questions: [{ id: 'q1', question: 'Proceed?' }] }, 'call-q', 5000)
    assert.deepEqual(pendingResult, { pending: true, callId: 'call-q' })
    const continuedProbe = await driver.probe(created.executorId)
    assert.ok(continuedProbe.continuedQuestions?.some(item => item.callId === 'call-q'))
    await driver.answerContinuedQuestion(created.executorId, 'call-q', { answers: [{ id: 'q1', selected: ['yes'] }] })
    fake.claimNextStep(created.executorId)
    const continuedInput = events.find(event => event.type === 'input_committed' && event.origin === 'continued_reply')
    assert.equal(continuedInput?.callId, 'call-q')
    const afterAnswer = await driver.probe(created.executorId)
    assert.equal(afterAnswer.continuedQuestions?.some(item => item.callId === 'call-q'), false)
    fake.finishTurn(created.executorId, { finalText: 'answered' })

    // jobs settlement and background_settled
    await driver.dispatch(created.executorId, { messageId: 'm-job', text: 'background' })
    const job = fake.jobs.startJob({ owner: created.executorId, label: 'sleep' })
    const settledJob = fake.jobs.settle(job.id, { detail: 'exit 0' })
    assert.equal(settledJob.status, 'completed')
    await Promise.resolve()
    await Promise.resolve()
    const backgroundEvent = events.find(event => event.type === 'background_settled' && event.settledIds.includes(job.id))
    assert.ok(backgroundEvent)
    assert.equal(typeof backgroundEvent.seq, 'number')
    assert.equal(backgroundEvent.wokeNextTurn, true)
    fake.finishTurn(created.executorId, { finalText: 'job-done' })

    // subagent end is seq-less
    const subagentId = 'sub-1'
    fake.subagents.start({ runId: 'r1', provider: 'in-process', parentSessionId: created.executorId, id: subagentId, local: true })
    fake.subagents.end({ runId: 'r1', provider: 'in-process', parentSessionId: created.executorId, id: subagentId, local: true, stopReason: 'completed' })
    await Promise.resolve()
    await Promise.resolve()
    const subEvent = events.find(event => event.type === 'background_settled' && event.settledIds.includes(subagentId))
    assert.ok(subEvent)
    assert.equal('seq' in subEvent, false)

    // compaction produces internal compact-checkpoint replacement
    await driver.compact(created.executorId)
    const compactionInput = events.find(event => event.type === 'input_committed' && event.origin === 'internal' && event.text.includes('Compacted'))
    assert.ok(compactionInput)
    assert.equal(fake.compaction.calls.length, 1)

    // schedule port round-trip
    const schedulePort = new DshHostSchedulePort(fake)
    assert.equal(schedulePort.available, true)
    const oneShot = await schedulePort.create({ title: 'once', prompt: 'p', timing: { kind: 'at', at: '2030-01-01T00:00:00.000Z' }, target: { kind: 'session', sessionId: created.executorId }, actorSessionId: 'actor-ignore' }, 'actor-1')
    const daily = await schedulePort.create({ name: 'daily', prompt: 'p', timing: { kind: 'daily', daily: { time: '08:30', time_zone: 'Asia/Shanghai' } } }, 'actor-1')
    const weekly = await schedulePort.create({ title: 'weekly', prompt: 'p', timing: { kind: 'weekly', weekly: { time: '09:00:00', time_zone: 'UTC', weekdays: [1, 3, 5] } } }, '')
    assert.equal(fake.schedule.createCalls[0]?.actorSessionId, 'actor-1')
    assert.equal(fake.schedule.createCalls[2]?.actorSessionId, undefined)
    const view = await schedulePort.view({ id: oneShot.id })
    assert.ok(view)
    assert.equal(view.status, 'active')
    assert.equal(await schedulePort.view({ id: 'missing' }), null)
    fake.schedule.deliver(oneShot.id, { scheduledAt: '2030-01-01T00:00:00.000Z', deliveredAt: '2030-01-01T00:00:05.000Z', messageId: 'm1', targetSessionId: created.executorId })
    const deliveredView = await schedulePort.view({ id: oneShot.id })
    assert.equal(deliveredView.lastDelivery?.messageId, 'm1')
    assert.equal(typeof deliveredView.lastDelivery?.scheduledAt, 'number')
    assert.equal(deliveredView.lastDelivery?.scheduledAt, Date.parse('2030-01-01T00:00:00.000Z'))
    const list = await schedulePort.list()
    assert.equal(list.length, 3)
    await schedulePort.edit({ id: daily.id, action: 'update', patch: { active: false, title: 'paused' } }, 'actor-2')
    assert.equal(fake.schedule.editCalls[0]?.actorSessionId, 'actor-2')
    assert.equal((await schedulePort.view({ id: daily.id }))?.status, 'paused')
    await schedulePort.delete(oneShot.id, 'actor-3')
    assert.equal((await schedulePort.view({ id: oneShot.id })) === null, true)
    assert.ok(fake.schedule.editCalls.some(call => call.request.action === 'delete' && call.actorSessionId === 'actor-3'))
    assert.equal((await schedulePort.view({ id: weekly.id }))?.status, 'active')

    console.log('dsh driver smoke ok:', events.length, 'events,', audits.length, 'audits')
    void fakeWithAudit
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exit(1) })
