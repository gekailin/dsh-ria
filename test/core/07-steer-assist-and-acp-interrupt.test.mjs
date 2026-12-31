import assert from 'node:assert/strict'
import { readDailyLogs, utcDate } from '../../dist/index.js'
import { SupervisorService } from '../../dist/supervisor/runtime/supervisor-service.js'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'

const harnesses = []
function fresh(options = {}) {
  const h = makeHarness(options)
  harnesses.push(h)
  const seeded = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-steer' })
  return { h, executorId: seeded.executorId, workspaceId: seeded.workspaceId, driverId: h.driver.driverId }
}

function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

async function waitUntil(check, message = 'condition not reached') {
  for (let index = 0; index < 200; index += 1) {
    if (check()) return
    await Promise.resolve()
  }
  assert.fail(message)
}

async function dispatchAndClaim(h, executorId, ticketId, overrides = {}) {
  await h.runtime.createTicket({
    ticketId,
    goal: `goal ${ticketId}`,
    driverId: h.driver.driverId,
    workspaceCwd: '/tmp/ticket-steer',
    preferredExecutorId: executorId,
    ...overrides,
  })
  await h.runtime.drain()
  h.driver.claimNext(executorId, h.clock.now())
  await h.runtime.drain()
  return h.storage.getTicket(ticketId)
}

try {
  // Failed steer never pollutes pendingMessageIds; a normal turn_end then settles cleanly.
  {
    const { h, executorId, driverId } = fresh()
    await dispatchAndClaim(h, executorId, 'T-steer-fail')
    h.driver.failNextSteer(executorId, 'false')
    const failed = await h.runtime.steerTicket({ ticketId: 'T-steer-fail', message: 'do not deliver' })
    assert.equal(failed.ok, false)
    assert.equal(failed.code, 'delivery_failed')
    assert.deepEqual(h.storage.getTicket('T-steer-fail').pendingMessageIds, [])
    h.clock.advance(100)
    h.driver.emitTurnEnd(executorId, { finalText: 'completed without steer', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-steer-fail').status, 'done')
    void driverId
  }

  // Successful steer waits for the steer's own turn_end and enters the verdict snapshot.
  {
    const { h, executorId } = fresh()
    await dispatchAndClaim(h, executorId, 'T-steer-ok')
    const steered = await h.runtime.steerTicket({ ticketId: 'T-steer-ok', message: 'please also cover edge cases' })
    assert.equal(steered.ok, true)
    assert.deepEqual(h.storage.getTicket('T-steer-ok').pendingMessageIds, [steered.messageId])
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'partial before steer', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-steer-ok').status, 'running')
    assert.equal(h.judge.verdictInputs.length, 0)
    h.driver.claimNext(executorId, h.clock.now())
    await h.runtime.drain()
    assert.deepEqual(h.storage.getTicket('T-steer-ok').pendingMessageIds, [])
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'covered all cases', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-steer-ok').status, 'done')
    assert.equal(h.judge.verdictInputs.length, 1)
    assert.equal(h.judge.verdictInputs[0].humanSteers.some(item => item.origin === 'ria_steer'), true)
  }

  // A human steer inside the verdict window is paused and replayed after the verdict commits.
  {
    const { h, executorId } = fresh()
    const gate = deferred()
    const started = deferred()
    h.judge.verdictHandler = async () => {
      started.resolve()
      await gate.promise
      return { kind: 'done', summary: 'verdict finished' }
    }
    await dispatchAndClaim(h, executorId, 'T-verdict')
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'answer', at: h.clock.now() })
    await started.promise
    assert.equal(h.storage.getTicket('T-verdict').status, 'running')
    assert.equal(h.runtime.engine.activeVerdictViews().length, 1)
    const steerResult = await h.runtime.steerTicket({ ticketId: 'T-verdict', message: 'late steer' })
    assert.equal(steerResult.ok, false)
    assert.equal(steerResult.code, 'ticket_busy')
    assert.equal(h.runtime.engine.activeVerdictViews()[0].deferredCount, 0)
    h.driver.enqueueHuman(executorId, 'human-window', 'human interjection during verdict', h.clock.now())
    await waitUntil(() => h.runtime.engine.activeVerdictViews()[0]?.deferredCount === 1, 'human input was not paused into deferredEvents')
    gate.resolve()
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-verdict').status, 'done')
    assert.equal(h.storage.getTicket('T-verdict').attempts.length, 1)
    assert.ok(h.judge.observedInputs.length >= 1)
    const deferredNotice = h.chat.userMessages.find(message => message.text === 'human interjection during verdict')
    assert.ok(deferredNotice)
    assert.equal(deferredNotice.runningTicketId, undefined, 'post-turn_end human message must not be misattributed to settled ticket')
  }

  // Human input before turn_end is included as origin=human in the TurnVerdict snapshot.
  {
    const { h, executorId } = fresh()
    await dispatchAndClaim(h, executorId, 'T-human-input')
    h.driver.enqueueHuman(executorId, 'human-1', 'narrow the scope to the parser', h.clock.now())
    await h.runtime.drain()
    h.clock.advance(60)
    h.driver.emitTurnEnd(executorId, { finalText: 'narrowed', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-human-input').status, 'done')
    assert.equal(h.judge.verdictInputs.at(-1).humanSteers.some(item => item.origin === 'human'), true)
    const userNotice = h.chat.userMessages.find(message => message.text === 'narrow the scope to the parser')
    assert.equal(userNotice.runningTicketId, 'T-human-input')
  }

  // context_assist Level-1 gates and one-per-turn occupancy.
  {
    const base = fresh()
    await base.h.runtime.createTicket({
      ticketId: 'T-assist-disabled',
      goal: 'assist disabled',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-steer',
      preferredExecutorId: base.executorId,
    })
    await base.h.runtime.drain()
    base.h.driver.claimNext(base.executorId, base.h.clock.now())
    await base.h.runtime.drain()
    let result = await base.h.runtime.steerTicket({
      ticketId: 'T-assist-disabled',
      message: 'assist',
      kind: 'context_assist',
      activeTurnWakeTicketIds: new Set(['T-assist-disabled']),
    })
    assert.equal(result.code, 'context_assist_disabled')

    const { h, executorId } = fresh({ settings: { contextAssist: true } })
    await h.runtime.createTicket({
      ticketId: 'T-assist-unclaimed',
      goal: 'assist unclaimed',
      driverId: 'dsh',
      workspaceCwd: '/tmp/ticket-steer',
      preferredExecutorId: executorId,
    })
    await h.runtime.drain()
    result = await h.runtime.steerTicket({
      ticketId: 'T-assist-unclaimed',
      message: 'assist',
      kind: 'context_assist',
      activeTurnWakeTicketIds: new Set(['T-assist-unclaimed']),
    })
    assert.equal(result.code, 'not_claimed')
    h.driver.claimNext(executorId, h.clock.now())
    await h.runtime.drain()
    result = await h.runtime.steerTicket({
      ticketId: 'T-assist-unclaimed',
      message: 'assist',
      kind: 'context_assist',
      activeTurnWakeTicketIds: new Set(),
    })
    assert.equal(result.code, 'not_awake')
    result = await h.runtime.steerTicket({
      ticketId: 'T-assist-unclaimed',
      message: 'useful context',
      kind: 'context_assist',
      activeTurnWakeTicketIds: new Set(['T-assist-unclaimed']),
    })
    assert.equal(result.ok, true)
    assert.deepEqual(h.storage.getTicket('T-assist-unclaimed').pendingMessageIds, [])
    result = await h.runtime.steerTicket({
      ticketId: 'T-assist-unclaimed',
      message: 'a second assist',
      kind: 'context_assist',
      activeTurnWakeTicketIds: new Set(['T-assist-unclaimed']),
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'already_used')
    h.driver.claimNext(executorId, h.clock.now())
    await h.runtime.drain()
    h.clock.advance(100)
    h.driver.emitTurnEnd(executorId, { finalText: 'assist considered', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-assist-unclaimed').status, 'done')
    assert.equal(h.judge.verdictInputs.at(-1).contextAssistSeen, true)
    assert.equal(h.judge.verdictInputs.at(-1).humanSteers.some(item => item.origin === 'ria_steer'), false)
  }

  // Context assist on an ACP executor without native mid-turn steer is rejected without waking.
  {
    const { h, executorId } = fresh({
      driverId: 'acp:sim',
      capabilities: { supportsMidTurnSteer: false, supportsImages: false, supportsReadOnlyInspector: false },
      settings: { contextAssist: true },
    })
    await dispatchAndClaim(h, executorId, 'T-assist-acp')
    const result = await h.runtime.steerTicket({
      ticketId: 'T-assist-acp',
      message: 'no native steer here',
      kind: 'context_assist',
      activeTurnWakeTicketIds: new Set(['T-assist-acp']),
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'delivery_failed')
    assert.equal(h.driver.getSession(executorId).inbox.length, 0)
    assert.deepEqual(h.storage.getTicket('T-assist-acp').pendingMessageIds, [])
  }

  // Abnormal turn_end discards an injected context-assist residue without faking input_discarded.
  {
    const { h, executorId } = fresh({ settings: { contextAssist: true } })
    await dispatchAndClaim(h, executorId, 'T-assist-abort')
    const assisted = await h.runtime.steerTicket({
      ticketId: 'T-assist-abort',
      message: 'extra context',
      kind: 'context_assist',
      activeTurnWakeTicketIds: new Set(['T-assist-abort']),
    })
    assert.equal(assisted.ok, true)
    h.clock.advance(100)
    h.driver.emitTurnEnd(executorId, { stopReason: 'aborted', finalText: 'aborted', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-assist-abort').status, 'blocked')
    assert.equal(h.storage.getTicket('T-assist-abort').blockerCode, 'turn_aborted')
    assert.ok(h.driver.getSession(executorId).discardedOnTurnEnd.includes(assisted.messageId))
    assert.equal(h.driver.getSession(executorId).inbox.some(message => message.messageId === assisted.messageId), false)
    assert.equal(h.driver.getSession(executorId).events.some(event => event.type === 'input_discarded'), false)
  }

  // ACP interruptAndContinue: confirmation gate, slot settlement, concurrent steer rejection, success.
  {
    const { h, executorId, driverId } = fresh({
      driverId: 'acp:sim',
      capabilities: { supportsMidTurnSteer: false, supportsImages: false, supportsReadOnlyInspector: false },
    })
    await dispatchAndClaim(h, executorId, 'T-acp')
    const acpTicket = h.storage.getTicket('T-acp')
    assert.notEqual(acpTicket.attempts[0].claimedSeq, null)
    assert.deepEqual(acpTicket.pendingMessageIds, [])
    let result = await h.runtime.steerTicket({ ticketId: 'T-acp', message: 'interrupt me' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'need_user_confirm')
    assert.equal(h.driver.getSession(executorId).interruptInProgress, false)

    const interactionPromise = h.runtime.onInteraction({
      requestId: 'acp-req-1',
      executorId,
      kind: 'approval',
      toolName: 'bash',
      signal: new AbortController().signal,
    })
    result = await h.runtime.steerTicket({
      ticketId: 'T-acp',
      message: 'confirmed interrupt',
      interruptAndContinue: true,
    })
    assert.equal(result.ok, true)
    const decision = await interactionPromise
    assert.equal(decision.kind, 'cancelled')
    assert.ok(h.storage.getTicket('T-acp').pendingMessageIds.includes(result.messageId))
    result = await h.runtime.steerTicket({
      ticketId: 'T-acp',
      message: 'second concurrent interrupt',
      interruptAndContinue: true,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'delivery_failed')
    await h.driver.completeInterruptSteer(executorId, { finalText: 'continued after interrupt' })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-acp').status, 'done')
    assert.equal(h.storage.getTicket('T-acp').attempts.length, 1)
    assert.equal(driverId, 'acp:sim')
  }

  // ACP interrupt continuation failure emits input_discarded then turn_end(error) and never deadlocks.
  {
    const { h, executorId } = fresh({
      driverId: 'acp:sim',
      capabilities: { supportsMidTurnSteer: false, supportsImages: false, supportsReadOnlyInspector: false },
    })
    await dispatchAndClaim(h, executorId, 'T-acp-fail')
    const steered = await h.runtime.steerTicket({
      ticketId: 'T-acp-fail',
      message: 'continue after interrupt',
      interruptAndContinue: true,
    })
    assert.equal(steered.ok, true)
    h.judge.verdicts.push({ kind: 'failed', error: 'continuation failed' })
    h.clock.advance(200)
    await h.driver.completeInterruptSteer(executorId, { fail: true, finalText: 'failed', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-acp-fail').status, 'failed')
    assert.deepEqual(h.storage.getTicket('T-acp-fail').pendingMessageIds, [])
  }

  // External cancel during an ACP interrupt clears interrupt state and later completion is a no-op.
  {
    const { h, executorId } = fresh({
      driverId: 'acp:sim',
      capabilities: { supportsMidTurnSteer: false, supportsImages: false, supportsReadOnlyInspector: false },
    })
    await dispatchAndClaim(h, executorId, 'T-acp-cancel')
    const steered = await h.runtime.steerTicket({
      ticketId: 'T-acp-cancel',
      message: 'interrupt then cancel',
      interruptAndContinue: true,
    })
    assert.equal(steered.ok, true)
    assert.equal(h.driver.getSession(executorId).interruptInProgress, true)
    await h.runtime.stopTickets({ mode: 'cancel', scope: 'ticket', ticketIds: ['T-acp-cancel'] })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-acp-cancel').status, 'cancelled')
    assert.equal(h.driver.getSession(executorId).interruptInProgress, false)
    await h.driver.completeInterruptSteer(executorId, { finalText: 'late continuation' })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-acp-cancel').status, 'cancelled')
  }

  // clearTurnScopedSets resets Chat-turn context_assist guard without wiping executor turnDeliveredRefKeys.
  {
    const { h, executorId } = fresh({ settings: { contextAssist: true } })
    h.storage.commitCognitionBatch({
      cognitionEvents: [{
        cognitionId: 'C-01',
        type: 'cognition.created',
        source: 'user',
        reason: 'seed',
        at: 1,
        payload: { scope: 'global', kind: 'fact', status: 'active', important: false, title: 'Ref', body: 'Ref body' },
      }],
    })
    await dispatchAndClaim(h, executorId, 'T-scope-iso')
    h.judge.questions.push({ kind: 'reference_request', cognitionIds: ['C-01'] })
    const ans = await h.runtime.onInteraction({
      requestId: 'q-iso',
      executorId,
      kind: 'question',
      intent: 'question',
      questions: [{ question: 'give me C-01' }],
      signal: new AbortController().signal,
    })
    assert.equal(ans.kind, 'answer')
    assert.equal(h.runtime.liveDecision.getTurnDeliveredRefKeys(executorId).has('C-01@1'), true)
    const firstAssist = await h.runtime.steerTicket({
      ticketId: 'T-scope-iso',
      message: 'assist 1',
      kind: 'context_assist',
      activeTurnWakeTicketIds: new Set(['T-scope-iso']),
    })
    assert.equal(firstAssist.ok, true)
    h.runtime.clearTurnScopedSets()
    assert.equal(h.runtime.liveDecision.getTurnDeliveredRefKeys(executorId).has('C-01@1'), true, 'Chat turn end must not wipe executor turnDeliveredRefKeys')
    const secondAssist = await h.runtime.steerTicket({
      ticketId: 'T-scope-iso',
      message: 'assist 2',
      kind: 'context_assist',
      activeTurnWakeTicketIds: new Set(['T-scope-iso']),
    })
    assert.equal(secondAssist.ok, true)
    const auditLogs = await readDailyLogs(h.root, 'audit', utcDate(h.clock.now()))
    assert.ok(auditLogs.some(entry => entry.event === 'steer.context_assist' && entry.ticketId === 'T-scope-iso'))
  }

  // Steer discarded AFTER prior turn_end was held during steering recovers immediately into TurnVerdict (never deadlocks).
  {
    const { h, executorId } = fresh()
    await dispatchAndClaim(h, executorId, 'T-steer-discard-recover')
    const steered = await h.runtime.steerTicket({ ticketId: 'T-steer-discard-recover', message: 'will be discarded' })
    assert.equal(steered.ok, true)
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'completed before discarded steer', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-steer-discard-recover').status, 'running')
    assert.equal(h.judge.verdictInputs.length, 0)
    h.clock.advance(20)
    h.driver.emitInputDiscarded(executorId, steered.messageId, 'queue cleared', h.clock.now())
    await h.runtime.drain()
    const recovered = h.storage.getTicket('T-steer-discard-recover')
    assert.equal(recovered.status, 'done')
    assert.equal(recovered.latestReply, 'completed before discarded steer')
    assert.equal(h.judge.verdictInputs.length, 1)
  }

  // Pending steer while waiting_background still holds turn_end settlement until steer finishes.
  {
    const { h, executorId } = fresh()
    await dispatchAndClaim(h, executorId, 'T-bg-steer')
    h.judge.verdicts.push({ kind: 'waiting_background', backgroundWorkIds: ['bg-1'] })
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, {
      finalText: 'waiting bg',
      activeBackground: [{ id: 'bg-1', kind: 'job', label: 'bg-1' }],
      at: h.clock.now(),
    })
    await h.runtime.drain()
    assert.deepEqual(h.storage.getTicket('T-bg-steer').backgroundWorkIds, ['bg-1'])
    const steered = await h.runtime.steerTicket({ ticketId: 'T-bg-steer', message: 'extra requirement during bg wait' })
    assert.equal(steered.ok, true)
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'bg sub-turn ended before steer', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-bg-steer').status, 'running', 'turn_end must be held while pendingMessageIds is non-empty even if backgroundWorkIds is non-empty')
    assert.equal(h.judge.verdictInputs.length, 1)
    h.driver.claimNext(executorId, h.clock.now())
    await h.runtime.drain()
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'finished with steer', at: h.clock.now() })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket('T-bg-steer').status, 'done')
    assert.equal(h.judge.verdictInputs.length, 2)
  }

  // ACP interruptAndContinue writes an audit.jsonl record.
  {
    const { h, executorId } = fresh({
      driverId: 'acp:sim',
      capabilities: { supportsMidTurnSteer: false, supportsImages: false, supportsReadOnlyInspector: false },
    })
    await dispatchAndClaim(h, executorId, 'T-acp-audit')
    const steered = await h.runtime.steerTicket({
      ticketId: 'T-acp-audit',
      message: 'audited interrupt',
      interruptAndContinue: true,
    })
    assert.equal(steered.ok, true)
    const auditLogs = await readDailyLogs(h.root, 'audit', utcDate(h.clock.now()))
    assert.ok(auditLogs.some(entry => entry.event === 'steer.interrupt_and_continue' && entry.ticketId === 'T-acp-audit'))
  }

  // Concurrent context_assist submissions for one ticket: only the first reserves and succeeds.
  {
    const { h, executorId } = fresh({ settings: { contextAssist: true } })
    await dispatchAndClaim(h, executorId, 'T-super-assist')
    const service = new SupervisorService({
      core: h.runtime,
      chat: h.chat,
      semanticGate: { review: async () => ({ decision: 'approve' }) },
    })
    const message = { seq: 1, turn: 1, at: 1000, channel: 'web', text: '补充背景' }
    const snapshot = {
      messages: [message],
      activeTurn: 1,
      isHumanTurn: true,
      activeTurnWakePlanIds: [],
      activeTurnWakeTicketIds: ['T-super-assist'],
      usedContextAssistTicketIds: [],
      currentTurnHumanMessages: [message],
    }
    const intent = {
      tool: 'ria_chat_tickets',
      actions: [{ action: 'steer', kind: 'context_assist', ticketId: 'T-super-assist', message: 'first assist' }],
    }
    const outcomes = await Promise.all([
      service.submit(intent, snapshot),
      service.submit(intent, snapshot),
    ])
    assert.equal(outcomes.filter(outcome => outcome.ok).length, 1, 'exactly one concurrent assist must succeed')
    const rejected = outcomes.find(outcome => !outcome.ok)
    assert.ok(rejected)
    assert.equal(rejected.code, 'invalid_intent')
    assert.match(rejected.reason, /context_assist/)
    await h.runtime.drain()
  }

  // A failed context_assist releases its reservation so the same Chat turn can retry.
  {
    const { h, executorId } = fresh({ settings: { contextAssist: true } })
    await dispatchAndClaim(h, executorId, 'T-super-retry')
    const service = new SupervisorService({
      core: h.runtime,
      chat: h.chat,
      semanticGate: { review: async () => ({ decision: 'approve' }) },
    })
    const message = { seq: 1, turn: 1, at: 1000, channel: 'web', text: '补充背景' }
    const snapshot = {
      messages: [message],
      activeTurn: 1,
      isHumanTurn: true,
      activeTurnWakePlanIds: [],
      activeTurnWakeTicketIds: ['T-super-retry'],
      usedContextAssistTicketIds: [],
      currentTurnHumanMessages: [message],
    }
    const intent = {
      tool: 'ria_chat_tickets',
      actions: [{ action: 'steer', kind: 'context_assist', ticketId: 'T-super-retry', message: 'retry assist' }],
    }
    h.driver.failNextSteer(executorId, 'false')
    const failed = await service.submit(intent, snapshot)
    assert.equal(failed.ok, false)
    const retried = await service.submit(intent, snapshot)
    assert.equal(retried.ok, true, JSON.stringify(retried))
    await h.runtime.drain()
    assert.ok(h.runtime.contextAssistUsedTickets().includes('T-super-retry'))
  }

  // A committed ticket batch is not swallowed when a later steer returns ticket_busy.
  {
    const { h, executorId, workspaceId } = fresh()
    await dispatchAndClaim(h, executorId, 'T-busy-steer')
    const gate = deferred()
    const started = deferred()
    h.judge.verdictHandler = async () => {
      started.resolve()
      await gate.promise
      return { kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'busy' }
    }
    h.clock.advance(50)
    h.driver.emitTurnEnd(executorId, { finalText: 'in verdict', at: h.clock.now() })
    await started.promise
    const service = new SupervisorService({
      core: h.runtime,
      chat: h.chat,
      semanticGate: { review: async () => ({ decision: 'approve' }) },
      phaseA: async () => ({
        workspace: { kind: 'existing', workspaceId },
        accessMode: 'write',
        preferredExecutorId: executorId,
        concurrentWriteConflict: false,
      }),
    })
    const message = { seq: 1, turn: 1, at: 1000, channel: 'web', text: 'create and steer' }
    const snapshot = {
      messages: [message],
      activeTurn: 1,
      isHumanTurn: true,
      activeTurnWakePlanIds: [],
      activeTurnWakeTicketIds: ['T-busy-steer'],
      usedContextAssistTicketIds: [],
      currentTurnHumanMessages: [message],
    }
    const outcome = await service.submit({
      tool: 'ria_chat_tickets',
      create: [{ goal: 'new ticket created with a partial steer failure' }],
      actions: [{ action: 'steer', kind: 'user', ticketId: 'T-busy-steer', message: 'late steer' }],
    }, snapshot)
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    assert.equal(outcome.result.partialFailure, true)
    assert.equal(outcome.result.ticketIds.length, 1)
    assert.ok(h.storage.getTicket(outcome.result.ticketIds[0]), 'the committed batch ticket must survive')
    assert.equal(outcome.result.failedSteers.length, 1)
    assert.equal(outcome.result.failedSteers[0].ticketId, 'T-busy-steer')
    assert.equal(outcome.result.failedSteers[0].code, 'ticket_busy')
    gate.resolve()
    await h.runtime.drain()
  }

  // A multi-steer call preserves an earlier successful steer if a later steer fails.
  {
    const { h, executorId: exec1 } = fresh()
    const { executorId: exec2 } = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-steer', executorId: 'exec-steer-2' })
    await dispatchAndClaim(h, exec1, 'T-multi-steer-ok')
    await dispatchAndClaim(h, exec2, 'T-multi-steer-busy')
    const gate = deferred()
    const started = deferred()
    h.judge.verdictHandler = async () => {
      started.resolve()
      await gate.promise
      return { kind: 'done' }
    }
    h.clock.advance(50)
    h.driver.emitTurnEnd(exec2, { finalText: 'in verdict', at: h.clock.now() })
    await started.promise
    const service = new SupervisorService({
      core: h.runtime,
      chat: h.chat,
      semanticGate: { review: async () => ({ decision: 'approve' }) },
    })
    const message = { seq: 1, turn: 1, at: 1000, channel: 'web', text: 'steer both' }
    const snapshot = {
      messages: [message],
      activeTurn: 1,
      isHumanTurn: true,
      activeTurnWakePlanIds: [],
      activeTurnWakeTicketIds: [],
      usedContextAssistTicketIds: [],
      currentTurnHumanMessages: [message],
    }
    const outcome = await service.submit({
      tool: 'ria_chat_tickets',
      actions: [
        { action: 'steer', kind: 'user', ticketId: 'T-multi-steer-ok', message: 'first steer' },
        { action: 'steer', kind: 'user', ticketId: 'T-multi-steer-busy', message: 'second steer' },
      ],
    }, snapshot)
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    assert.equal(outcome.result.partialFailure, true)
    assert.equal(outcome.result.steers.length, 1)
    assert.equal(outcome.result.steers[0].ticketId, 'T-multi-steer-ok')
    assert.equal(outcome.result.failedSteers.length, 1)
    assert.equal(outcome.result.failedSteers[0].ticketId, 'T-multi-steer-busy')
    assert.equal(outcome.result.failedSteers[0].code, 'ticket_busy')
    gate.resolve()
    await h.runtime.drain()
  }

  // Running user steer succeeds even when the ticket version advances during Semantic Gate latency.
  {
    const { h, executorId } = fresh()
    await dispatchAndClaim(h, executorId, 'T-steer-version-drift')
    const service = new SupervisorService({
      core: h.runtime,
      chat: h.chat,
      semanticGate: {
        review: async () => {
          // Simulate an intermediate running event incrementing ticket.version while Gate is deciding.
          h.storage.appendTicketEvent({
            ticketId: 'T-steer-version-drift',
            type: 'ticket.background_updated',
            payload: { backgroundWorkIds: ['job-mid'] },
            actor: 'system:executor',
            at: h.clock.now() + 5,
          }, h.storage.getTicket('T-steer-version-drift').version)
          return { decision: 'approve' }
        },
      },
    })
    const message = { seq: 1, turn: 1, at: 1000, channel: 'web', text: 'read也能直接读工区外' }
    const outcome = await service.submit({
      tool: 'ria_chat_tickets',
      actions: [{ action: 'steer', kind: 'user', ticketId: 'T-steer-version-drift', message: '改用 read 读取外部路径' }],
    }, {
      messages: [message],
      activeTurn: 1,
      isHumanTurn: true,
      activeTurnWakePlanIds: [],
      activeTurnWakeTicketIds: [],
      usedContextAssistTicketIds: [],
      currentTurnHumanMessages: [message],
    })
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    assert.equal(outcome.result.steers.length, 1)
    assert.equal(outcome.result.steers[0].ticketId, 'T-steer-version-drift')
  }

  console.log('steer, context assist and ACP interrupt tests passed')
} finally {
  for (const h of harnesses) h.cleanup()
}
