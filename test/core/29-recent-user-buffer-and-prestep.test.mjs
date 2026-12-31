import assert from 'node:assert/strict'
import {
  classifyChatMessage,
  RecentUserBuffer,
} from '../../lib/chat/recent-user-buffer.ts'
import { ChatSessionController } from '../../lib/chat/chat-controller.ts'
import { resolveConfirmationReply, resolvePreviousOptionReply } from '../../lib/supervisor/judge/gate-types.ts'
import { makeHarness } from '../support/harness.ts'

const harnesses = []
function fresh() {
  const h = makeHarness()
  harnesses.push(h)
  h.runtime.stateConfig.updateStateConfig(state => { state.chatSessionId = 'S-chat' })
  return h
}

try {
  // 1. rpcId / schedule classification.
  assert.deepEqual(
    classifyChatMessage({ source: { kind: 'user' }, content: 'hello' }),
    { kind: 'human', channel: 'web', text: 'hello' },
  )
  assert.deepEqual(
    classifyChatMessage({ source: { kind: 'user', rpcId: '3f1c0f7a-6c9a-4a5e-8af2-0a3d4c9c1e77' }, content: 'web uuid' }),
    { kind: 'human', channel: 'web', text: 'web uuid' },
  )
  assert.deepEqual(
    classifyChatMessage({ source: { kind: 'retry', rpcId: '5d6e7f80-1111-2222-3333-444455556666' }, content: 'web retry' }),
    { kind: 'human', channel: 'web', text: 'web retry' },
  )
  for (const [channel, rpcId] of [
    ['board', 'ria:board:b1'],
    ['wechat', 'ria:wechat:w1'],
    ['qq', 'ria:qq:q1'],
  ]) {
    const classified = classifyChatMessage({ source: { kind: 'user', rpcId }, content: [{ type: 'text', text: channel }] })
    assert.equal(classified.kind, 'human')
    assert.equal(classified.channel, channel)
  }
  assert.equal(classifyChatMessage({
    source: { kind: 'user', rpcId: 'ria:sys:ticket:m-1' },
    content: [{ type: 'text', text: 'notice' }],
  }).kind, 'system')
  assert.equal(classifyChatMessage({
    source: { kind: 'user', rpcId: 'ria:sys:user_msg:m-2' },
    content: 'notice',
  }).messageId, 'm-2')
  const noticeSystem = classifyChatMessage({
    source: { kind: 'notice', rpcId: 'ria:sys:ticket:m-3' },
    content: '[RIA_TICKET_NOTICE]',
  })
  assert.equal(noticeSystem.kind, 'system')
  assert.equal(noticeSystem.messageId, 'm-3')
  assert.equal(classifyChatMessage({ source: { kind: 'notice' }, content: 'notice' }).kind, 'ignore')
  assert.equal(classifyChatMessage({
    source: { kind: 'schedule' },
    content: '[RIA_REFLECTION] 定期反思已到',
  }).marker, 'reflection')
  assert.equal(classifyChatMessage({
    source: { kind: 'schedule' },
    content: '[RIA_PLAN_SCHEDULE planId=P1 triggerVersion=2] 定时触发',
  }).marker, 'plan_schedule')
  assert.equal(classifyChatMessage({
    source: { kind: 'schedule' },
    content: '[RIA_PLAN_CONTEXT planId=P9 status=active]',
  }).planId, 'P9')
  assert.equal(classifyChatMessage({
    source: { kind: 'schedule' },
    content: '[SCHEDULE CHANGE] changed',
  }).marker, 'schedule_change')
  assert.equal(classifyChatMessage({
    source: { kind: 'schedule' },
    content: '[SCHEDULE REMINDER] tick',
  }).marker, 'schedule')
  assert.equal(classifyChatMessage({
    source: { kind: 'agent-instructions' },
    content: 'AGENTS.md baseline',
  }).kind, 'ignore')
  assert.equal(classifyChatMessage({
    source: { kind: 'user' },
    content: 'replacement',
    surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
  }).kind, 'ignore')

  // 2. Ring buffer bounds and 1-based seq dedupe; hydration reads the log at most once.
  {
    const h = fresh()
    let reads = 0
    const hydrated = []
    for (let seq = 0; seq < 12; seq += 1) {
      hydrated.push({ type: 'turn/start', seq: seq * 2, time: 100 + seq, data: { turn: seq + 1 } })
      hydrated.push({
        type: 'user/message',
        seq: seq * 2 + 1,
        time: 101 + seq,
        data: { source: { kind: 'user' }, content: 'h' + seq },
        surfaceOp: 'append',
      })
    }
    const host = {
      async readSessionEvents(sessionId, options, signal) {
        assert.equal(sessionId, 'S-chat')
        assert.equal(options.maxMessages, 40)
        assert.ok(signal instanceof AbortSignal)
        reads += 1
        return hydrated
      },
    }
    const buffer = new RecentUserBuffer({
      getChatSessionId: () => h.runtime.stateConfig.read().chatSessionId,
      host,
      clock: h.clock,
    })
    await buffer.ensureHydrated()
    assert.equal(reads, 1)
    assert.equal(buffer.snapshot().messages.length, 10)
    assert.equal(buffer.snapshot().messages[0].seq, 6)
    assert.equal(buffer.snapshot().messages[0].text, 'h2')
    await buffer.ensureHydrated()
    assert.equal(reads, 1, 'already hydrated must not reread the log')

    // Live duplicate seq (raw seq 9 -> 1-based 10) must not be added twice.
    buffer.onSessionEvent('S-chat', {
      type: 'user/message',
      seq: 9,
      time: 999,
      data: { source: { kind: 'user' }, content: 'h4' },
      surfaceOp: 'append',
    })
    assert.equal(buffer.snapshot().messages.filter(item => item.seq === 10).length, 1)
    await buffer.ensureHydrated()
    assert.equal(reads, 1)

    // Chat rebuild resets the buffer and permits exactly one new hydration read.
    buffer.reset()
    await buffer.ensureHydrated()
    assert.equal(reads, 2)
    assert.equal(buffer.isHydrated(), true)

    // Character budget.
    const small = new RecentUserBuffer({
      getChatSessionId: () => 'S-chat',
      clock: h.clock,
      maxChars: 50,
      maxMessages: 10,
    })
    for (let index = 0; index < 5; index += 1) {
      small.onSessionEvent('S-chat', {
        type: 'user/message',
        seq: index,
        time: index,
        data: { source: { kind: 'user' }, content: 'x'.repeat(20) + index },
        surfaceOp: 'append',
      })
    }
    const total = small.snapshot().messages.reduce((sum, message) => sum + message.text.length, 0)
    assert.ok(total <= 50, 'total chars must stay within maxChars: ' + total)
  }

  // 3. Same-turn monotonic union across steps, turn/end reset, wake-map FIFO bound.
  {
    const h = fresh()
    let cleared = 0
    const buffer = new RecentUserBuffer({
      getChatSessionId: () => 'S-chat',
      clock: h.clock,
      clearTurnScopedSets: () => { cleared += 1 },
    })
    buffer.registerOutboundWake('m-plan', { planIds: ['P1'], ticketIds: ['T1'] })
    buffer.onSessionEvent('S-chat', {
      type: 'user/message',
      seq: 0,
      time: 100,
      data: { source: { kind: 'user' }, content: 'do it' },
      surfaceOp: 'append',
    })
    buffer.onPreStepClaimed(7, [
      { id: 'human-1', source: { kind: 'user' }, content: 'do it' },
      { id: 'sys-1', source: { kind: 'user', rpcId: 'ria:sys:ticket:m-plan' }, content: 'notice' },
    ])
    let snapshot = buffer.snapshot()
    assert.equal(snapshot.activeTurn, 7)
    assert.equal(snapshot.isHumanTurn, true)
    assert.deepEqual([...snapshot.currentTurnHumanMessages].map(item => item.text), ['do it'])
    assert.deepEqual([...snapshot.activeTurnWakePlanIds], ['P1'])
    assert.deepEqual([...snapshot.activeTurnWakeTicketIds], ['T1'])

    // A later tool step with no claimed messages must not wipe the turn state.
    buffer.onPreStepClaimed(7, [])
    snapshot = buffer.snapshot()
    assert.equal(snapshot.isHumanTurn, true)
    assert.deepEqual([...snapshot.activeTurnWakePlanIds], ['P1'])
    assert.deepEqual([...snapshot.activeTurnWakeTicketIds], ['T1'])

    // turn/end resets flags and calls core.clearTurnScopedSets(), leaving executor turn ref keys alone.
    const actor = h.runtime.engine.state.actor('E-guard')
    actor.addDeliveredRefKeys(['ref-key'])
    buffer.onSessionEvent('S-chat', { type: 'turn/end', seq: 9, time: 200, data: { turn: 7, reason: 'completed' } })
    snapshot = buffer.snapshot()
    assert.equal(snapshot.isHumanTurn, false)
    assert.equal(snapshot.currentTurnHumanMessages.length, 0)
    assert.deepEqual([...snapshot.activeTurnWakePlanIds], [])
    assert.deepEqual([...snapshot.activeTurnWakeTicketIds], [])
    assert.equal(cleared, 1)
    assert.deepEqual([...actor.getDeliveredRefKeys()], ['ref-key'])

    // Schedule flags.
    buffer.onPreStepClaimed(8, [
      { id: 's1', source: { kind: 'schedule' }, content: '[SCHEDULE REMINDER] tick' },
      { id: 's2', source: { kind: 'schedule' }, content: '[SCHEDULE CHANGE] changed' },
    ])
    snapshot = buffer.snapshot()
    assert.equal(snapshot.isScheduleTurn, true)
    assert.equal(snapshot.isScheduleChange, true)
    buffer.onPreStepClaimed(9, [
      { id: 's3', source: { kind: 'schedule' }, content: '[RIA_PLAN_CONTEXT planId=P9 status=active]' },
    ])
    assert.deepEqual([...buffer.snapshot().activeTurnWakePlanIds], ['P9'])

    // Bounded outbound wake maps: after >500 registrations only the newest survives.
    for (let index = 0; index < 505; index += 1) {
      buffer.registerOutboundWake('wake-' + index, { planIds: ['P-' + index] })
    }
    buffer.onPreStepClaimed(10, [
      { id: 'old', source: { kind: 'user', rpcId: 'ria:sys:ticket:wake-0' }, content: 'old' },
      { id: 'new', source: { kind: 'user', rpcId: 'ria:sys:ticket:wake-504' }, content: 'new' },
    ])
    assert.deepEqual([...buffer.snapshot().activeTurnWakePlanIds], ['P-504'])
  }

  // 3b. Snapshot extras, duplicate short messages, and turn/start isolation.
  {
    const h = fresh()
    const buffer = new RecentUserBuffer({
      getChatSessionId: () => 'S-chat',
      clock: h.clock,
      getUsedContextAssistTickets: () => ['T-assist'],
      getActiveVerdictTicketIds: () => ['T-verdict'],
    })
    let snapshot = buffer.snapshot()
    assert.deepEqual([...snapshot.usedContextAssistTicketIds], ['T-assist'])
    assert.deepEqual([...snapshot.activeVerdictTicketIds], ['T-verdict'])
    buffer.onPreStepClaimed(1, [
      { id: 'm-same-1', source: { kind: 'user' }, content: '好的' },
      { id: 'm-same-2', source: { kind: 'user' }, content: '好的' },
    ])
    snapshot = buffer.snapshot()
    assert.equal(snapshot.currentTurnHumanMessages.length, 2, 'same text with different message ids must both be kept')
    buffer.onPreStepClaimed(2, [
      {
        id: 'img-1',
        source: { kind: 'user' },
        content: [{ type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png' } }],
      },
      {
        id: 'img-2',
        source: { kind: 'user' },
        content: [{ type: 'image', attachment: { attachmentId: 'a2', mediaType: 'image/png' } }],
      },
    ])
    snapshot = buffer.snapshot()
    assert.equal(snapshot.currentTurnHumanMessages.length, 2, 'consecutive pure-image messages must both be kept')
    assert.ok(snapshot.currentTurnHumanMessages.every(message => message.text === ''))

    // turn/start must not overwrite activeTurn before the next pre-step decides the turn boundary.
    buffer.onPreStepClaimed(7, [
      { id: 'human-7', source: { kind: 'user' }, content: 'turn seven' },
    ])
    buffer.onSessionEvent('S-chat', { type: 'turn/start', seq: 99, time: 999, data: { turn: 8 } })
    snapshot = buffer.snapshot()
    assert.equal(snapshot.activeTurn, 7)
    assert.equal(snapshot.isHumanTurn, true)
    const freshWakeSet = buffer.beginTurn(8)
    assert.equal(freshWakeSet.size, 0)
    assert.equal(buffer.snapshot().activeTurn, 8)
    assert.equal(buffer.snapshot().isHumanTurn, false)

    // Controller hands a fresh turn wake set to the plan handler before switching.
    const originalBegin = buffer.beginTurn.bind(buffer)
    const seenPlanSets = []
    buffer.beginTurn = turn => {
      const set = originalBegin(turn)
      seenPlanSets.push({ turn, ids: [...set] })
      return set
    }
    const controller = new ChatSessionController({
      host: {},
      supervisor: {
        core: h.runtime,
        runReflection: async () => ({ ok: true }),
        submit: async () => ({ ok: true }),
      },
      buffer,
      hostQuery: { readTranscript: async () => null, listModels: async () => [], listPresets: async () => [] },
      riaRoot: h.root,
    })
    await controller.handlePreStep(
      {
        agent: { id: 'S-chat', status: 'running', inbox: { nextTurn: [], nextStep: [] } },
        messages: [],
        turn: 9,
        step: 1,
      },
      async () => ({ kind: 'enter', messages: [] }),
    )
    assert.ok(seenPlanSets.length > 0)
    assert.deepEqual(seenPlanSets[0], { turn: 9, ids: [] })
    // A missed turn/end must still reset CoreRuntime's TurnContextAssistQuota on the next turn.
    let coreClears = 0
    const quotaBuffer = new RecentUserBuffer({
      getChatSessionId: () => 'S-chat',
      clock: h.clock,
      clearTurnScopedSets: () => {
        coreClears += 1
        h.runtime.clearTurnScopedSets()
      },
      getUsedContextAssistTickets: () => h.runtime.contextAssistUsedTickets(),
    })
    quotaBuffer.beginTurn(1)
    assert.equal(coreClears, 0, 'first turn transition from 0 must not spuriously clear core')
    assert.equal(h.runtime.tryReserveContextAssist('T-missed'), true)
    h.runtime.engine.state.turnContextAssistQuota.commit('T-missed')
    assert.equal(quotaBuffer.snapshot().usedContextAssistTicketIds.has('T-missed'), true)
    quotaBuffer.beginTurn(2)
    assert.equal(coreClears, 1, 'turn switch after missed turn/end must clear core turn-scoped sets')
    assert.equal(quotaBuffer.snapshot().usedContextAssistTicketIds.has('T-missed'), false)
    assert.equal(h.runtime.tryReserveContextAssist('T-missed'), true)
    h.runtime.clearTurnScopedSets()
    controller.dispose()
  }

  // 4. [RIA_REFLECTION] interception in agent/pre-step and queue wake on an otherwise empty step.
  {
    const h = fresh()
    const buffer = new RecentUserBuffer({
      getChatSessionId: () => h.runtime.stateConfig.read().chatSessionId,
      clock: h.clock,
      clearTurnScopedSets: () => { h.runtime.clearTurnScopedSets() },
    })
    let reflectionCalls = 0
    const supervisor = {
      core: h.runtime,
      runReflection: async () => {
        reflectionCalls += 1
        return { ok: true }
      },
      submit: async () => ({ ok: true }),
    }
    const controller = new ChatSessionController({
      host: {},
      supervisor,
      buffer,
      hostQuery: {
        readTranscript: async () => null,
        listModels: async () => [],
        listPresets: async () => [],
      },
      riaRoot: h.root,
    })
    let wakes = 0
    let statusListener
    const agent = {
      id: 'S-chat',
      status: 'running',
      inbox: { nextTurn: [{ id: 'queued' }], nextStep: [] },
      wake() { wakes += 1 },
      ctx: {
        on(event, listener) {
          assert.equal(event, 'agent/status')
          statusListener = listener
          return () => {}
        },
      },
    }
    const reflection = {
      id: 'refl-1',
      source: { kind: 'schedule' },
      content: [{ type: 'text', text: '[RIA_REFLECTION] 定期反思已到' }],
    }
    const runtimeContext = {
      id: 'ctx-1',
      source: { kind: 'runtime-context' },
      content: [{ type: 'text', text: 'runtime context' }],
    }
    const decision = await controller.handlePreStep(
      { agent, messages: [], turn: 3, step: 1 },
      async () => ({ kind: 'enter', messages: [reflection, runtimeContext] }),
    )
    assert.equal(reflectionCalls, 1)
    assert.deepEqual(decision.messages, [])
    assert.equal(wakes, 0, 'wake during pre-step must wait for the agent to become idle')
    assert.equal(typeof statusListener, 'function')
    statusListener({ agent: { id: 'S-chat' }, status: 'running' })
    assert.equal(wakes, 0)
    statusListener({ agent: { id: 'S-chat' }, status: 'idle' })
    assert.equal(wakes, 1)
    assert.equal(buffer.snapshot().activeTurn, 3)

    // Non-Chat agents are passed through untouched.
    const passThrough = await controller.handlePreStep(
      { agent: { ...agent, id: 'other' }, messages: [], turn: 1, step: 1 },
      async () => ({ kind: 'enter', messages: [runtimeContext] }),
    )
    assert.equal(passThrough.messages.length, 1)
    controller.dispose()
  }

  // 5. The internal blank-session lock wake is dropped without dropping claimed human input.
  {
    const h = fresh()
    const buffer = new RecentUserBuffer({
      getChatSessionId: () => h.runtime.stateConfig.read().chatSessionId,
      clock: h.clock,
      clearTurnScopedSets: () => { h.runtime.clearTurnScopedSets() },
    })
    const controller = new ChatSessionController({
      host: {},
      supervisor: { core: h.runtime, runReflection: async () => ({ ok: true }), submit: async () => ({ ok: true }) },
      buffer,
      hostQuery: { readTranscript: async () => null, listModels: async () => [], listPresets: async () => [] },
      riaRoot: h.root,
    })
    const agent = { id: 'S-chat', status: 'running', inbox: { nextTurn: [], nextStep: [] } }
    const lock = {
      id: 'ria:chat-lock:S-chat',
      role: 'user',
      source: { kind: 'ria-chat-lock' },
      content: [{ type: 'text', text: '[RIA_CHAT_LOCK]' }],
    }
    const human = {
      id: 'human-1',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'hello' }],
    }
    const lockOnly = await controller.handlePreStep(
      { agent, messages: [lock], turn: 5, step: 0 },
      async () => ({ kind: 'enter', messages: [lock] }),
    )
    assert.deepEqual(lockOnly, { kind: 'enter', messages: [] })
    const mixed = await controller.handlePreStep(
      { agent, messages: [lock, human], turn: 6, step: 0 },
      async () => ({ kind: 'enter', messages: [lock, human] }),
    )
    assert.deepEqual(mixed.messages, [human])
    controller.dispose()
  }

  // 6. Host ask_user_question card selections become trusted human input for the Gate.
  {
    const h = fresh()
    const buffer = new RecentUserBuffer({
      getChatSessionId: () => 'S-chat',
      clock: h.clock,
    })
    buffer.onSessionEvent('S-chat', {
      type: 'user/message',
      seq: 100,
      time: 1000,
      data: { source: { kind: 'user' }, content: 'Inspector用ptc模式，模型跟随chat' },
      surfaceOp: 'append',
    })
    buffer.onPreStepClaimed(7, [
      { id: 'u-7', source: { kind: 'user' }, content: 'Inspector用ptc模式，模型跟随chat' },
    ])
    buffer.onSessionEvent('S-chat', {
      type: 'tool/call',
      seq: 110,
      time: 1100,
      data: {
        turn: 7,
        step: 2,
        callId: 'call-ask-1',
        name: 'ask_user_question',
        arguments: JSON.stringify({
          questions: [{
            id: 'dispatch_choice',
            header: '派发方式',
            question: 'Inspector ptc / 模型跟随 Chat 这笔改动，你希望怎么派？',
            options: [{ label: '新建独立执行者立即派' }],
          }],
        }),
      },
    })
    buffer.onSessionEvent('S-chat', {
      type: 'tool/result',
      seq: 111,
      time: 1120,
      data: {
        turn: 7,
        step: 2,
        message: {
          role: 'tool',
          source: { kind: 'tool', callId: 'call-ask-1' },
          toolCallId: 'call-ask-1',
          content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'dispatch_choice', selected: ['新建独立执行者立即派'] }] }) }],
          isError: false,
        },
      },
      surfaceOp: 'append',
    })
    let snapshot = buffer.snapshot()
    assert.equal(snapshot.isHumanTurn, true)
    assert.equal(snapshot.currentTurnHumanMessages.length, 2)
    const answer = snapshot.currentTurnHumanMessages[1]
    assert.equal(answer.origin, 'question_answer')
    assert.match(answer.text, /用户回答提问 id=dispatch_choice：/)
    assert.match(answer.text, /新建独立执行者立即派/)
    assert.ok(snapshot.messages.some(message => message.origin === 'question_answer'))

    // Hydration replays the same trusted tool call/result pair after a Chat resume.
    const hydrationEvents = [
      { type: 'turn/start', seq: 1, time: 900, data: { turn: 3 } },
      { type: 'user/message', seq: 2, time: 901, data: { source: { kind: 'user' }, content: '把 Inspector 改成 ptc' }, surfaceOp: 'append' },
      {
        type: 'tool/call',
        seq: 3,
        time: 902,
        data: {
          turn: 3,
          step: 1,
          callId: 'call-ask-2',
          name: 'ask_user_question',
          arguments: JSON.stringify({ questions: [{ id: 'q-collect', question: '怎么派？' }] }),
        },
      },
      {
        type: 'tool/result',
        seq: 4,
        time: 903,
        data: {
          turn: 3,
          step: 1,
          message: {
            role: 'tool',
            source: { kind: 'tool', callId: 'call-ask-2' },
            toolCallId: 'call-ask-2',
            content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'q-collect', selected: ['新建独立执行者立即派'] }] }) }],
            isError: false,
          },
        },
      },
    ]
    const hydrated = new RecentUserBuffer({
      getChatSessionId: () => 'S-chat',
      host: {
        async readSessionEvents() { return hydrationEvents },
        async createSession() { throw new Error('unused') },
        async resolveAgent() { return undefined },
        getAgent() { return undefined },
        async listSessions() { return [] },
        async renameSession() {},
        async flushSession() {},
      },
      clock: h.clock,
    })
    await hydrated.ensureHydrated()
    assert.ok(hydrated.snapshot().messages.some(message =>
      message.origin === 'question_answer' && message.text.includes('新建独立执行者立即派'),
    ))

    buffer.onSessionEvent('S-chat', { type: 'turn/end', seq: 112, time: 1200, data: { turn: 7, reason: 'completed' } })
    snapshot = buffer.snapshot()
    assert.equal(snapshot.currentTurnHumanMessages.length, 0)
    assert.ok(snapshot.messages.some(message => message.origin === 'question_answer'))
  }

  // 7. Timed card replies, hydration-pending call ids, and failed/surface-replaced tool results.
  {
    const h = fresh()
    const timedReply = {
      id: 'timed-answer-1',
      source: { kind: 'user-question-reply', callId: 'call-timed', outcome: 'answered' },
      content: [{
        type: 'text',
        text: JSON.stringify({
          kind: 'answer_to_pending_question',
          tool: 'ask_user_question',
          callId: 'call-timed',
          questions: [{ id: 'q-timed', question: '怎么派？' }],
          answers: [{ id: 'q-timed', selected: ['新建独立执行者立即派'] }],
        }),
      }],
    }
    const classified = classifyChatMessage({ source: timedReply.source, content: timedReply.content })
    assert.equal(classified.kind, 'human')
    assert.equal(classified.origin, 'question_answer')
    assert.match(classified.text, /新建独立执行者立即派/)
    const buffer = new RecentUserBuffer({
      getChatSessionId: () => 'S-chat',
      clock: h.clock,
    })
    buffer.onPreStepClaimed(5, [timedReply])
    let snapshot = buffer.snapshot()
    assert.equal(snapshot.currentTurnHumanMessages.length, 1)
    assert.equal(snapshot.currentTurnHumanMessages[0].origin, 'question_answer')
    assert.match(snapshot.currentTurnHumanMessages[0].text, /新建独立执行者立即派/)

    // A pending question call survives hydration and then accepts the live tool/result.
    const hydrated = new RecentUserBuffer({
      getChatSessionId: () => 'S-chat',
      host: {
        async readSessionEvents() {
          return [
            { type: 'turn/start', seq: 1, time: 100, data: { turn: 2 } },
            {
              type: 'tool/call',
              seq: 2,
              time: 101,
              data: {
                turn: 2,
                step: 1,
                callId: 'call-pending',
                name: 'ask_user_question',
                arguments: JSON.stringify({ questions: [{ id: 'q-pending', question: '怎么派？' }] }),
              },
            },
          ]
        },
        async createSession() { throw new Error('unused') },
        async resolveAgent() { return undefined },
        getAgent() { return undefined },
        async listSessions() { return [] },
        async renameSession() {},
        async flushSession() {},
      },
      clock: h.clock,
    })
    await hydrated.ensureHydrated()
    const resultMessage = {
      role: 'tool',
      source: { kind: 'tool', callId: 'call-pending' },
      toolCallId: 'call-pending',
      content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'q-pending', selected: ['新建独立执行者立即派'] }] }) }],
      isError: false,
    }
    hydrated.onSessionEvent('S-chat', {
      type: 'tool/result',
      seq: 3,
      time: 102,
      data: { turn: 2, step: 1, message: resultMessage },
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
    })
    assert.equal(hydrated.snapshot().messages.some(message => message.origin === 'question_answer'), false)
    hydrated.onSessionEvent('S-chat', {
      type: 'tool/result',
      seq: 4,
      time: 103,
      data: { turn: 2, step: 1, message: resultMessage, error: { message: 'failed' } },
      surfaceOp: 'append',
    })
    assert.equal(hydrated.snapshot().messages.some(message => message.origin === 'question_answer'), false)
    hydrated.onSessionEvent('S-chat', {
      type: 'tool/result',
      seq: 5,
      time: 104,
      data: { turn: 2, step: 1, message: resultMessage },
      surfaceOp: 'append',
    })
    snapshot = hydrated.snapshot()
    assert.ok(snapshot.messages.some(message =>
      message.origin === 'question_answer' && message.text.includes('新建独立执行者立即派'),
    ))
  }

  // Assistant option context survives turn/end, while forwardAttemptedThisTurn is turn-scoped.
  {
    const h = fresh()
    const buffer = new RecentUserBuffer({
      getChatSessionId: () => 'S-chat',
      clock: h.clock,
    })
    buffer.onSessionEvent('S-chat', { type: 'turn/start', seq: 100, time: 1000, data: { turn: 7 } })
    buffer.onSessionEvent('S-chat', {
      type: 'assistant/message',
      seq: 101,
      time: 1001,
      data: {
        turn: 7,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '请选择：A. 只转发原文，不建单；B. 建单派发并修复' }],
        },
      },
      surfaceOp: 'append',
    })
    buffer.onSessionEvent('S-chat', { type: 'turn/end', seq: 102, time: 1002, data: { turn: 7, reason: 'completed' } })
    assert.ok(buffer.snapshot().recentAssistantMessages.some(message => message.text.includes('A. 只转发原文')))
    buffer.onSessionEvent('S-chat', { type: 'turn/start', seq: 103, time: 1003, data: { turn: 8 } })
    buffer.onSessionEvent('S-chat', {
      type: 'user/message',
      seq: 104,
      time: 1004,
      data: { source: { kind: 'user' }, content: 'A' },
      surfaceOp: 'append',
    })
    buffer.onPreStepClaimed(8, [{ id: 'human-a', source: { kind: 'user' }, content: 'A' }])
    assert.equal(buffer.snapshot().forwardAttemptedThisTurn, false)
    buffer.noteForwardAttempt()
    assert.equal(buffer.snapshot().forwardAttemptedThisTurn, true)
    assert.ok(buffer.snapshot().recentAssistantMessages.some(message => message.text.includes('B. 建单派发并修复')))
    buffer.onSessionEvent('S-chat', { type: 'turn/end', seq: 105, time: 1005, data: { turn: 8, reason: 'completed' } })
    assert.equal(buffer.snapshot().forwardAttemptedThisTurn, false)
    buffer.reset()
    assert.deepEqual(buffer.snapshot().recentAssistantMessages, [])

    const hydrated = new RecentUserBuffer({
      getChatSessionId: () => 'S-chat',
      host: {
        async readSessionEvents() {
          return [
            { type: 'turn/start', seq: 1, time: 1100, data: { turn: 9 } },
            {
              type: 'assistant/message',
              seq: 2,
              time: 1101,
              data: {
                turn: 9,
                message: {
                  role: 'assistant',
                  content: [{ type: 'text', text: '恢复后的选项 A / B' }],
                },
              },
              surfaceOp: 'append',
            },
          ]
        },
      },
      clock: h.clock,
    })
    await hydrated.ensureHydrated()
    assert.ok(hydrated.snapshot().recentAssistantMessages.some(message => message.text.includes('恢复后的选项')))
  }

  // Real DSH order: agent/pre-step claims the human message before user/message lands.
  {
    const h = fresh()
    const buffer = new RecentUserBuffer({
      getChatSessionId: () => 'S-chat',
      clock: h.clock,
    })
    buffer.onSessionEvent('S-chat', { type: 'turn/start', seq: 2288, time: 1000, data: { turn: 87 } })
    buffer.onPreStepClaimed(87, [{ id: 'u87', source: { kind: 'user' }, content: '请处理这个问题' }])
    buffer.onSessionEvent('S-chat', {
      type: 'user/message',
      seq: 2289,
      time: 1001,
      data: { source: { kind: 'user' }, content: '请处理这个问题' },
      surfaceOp: 'append',
    })
    buffer.onSessionEvent('S-chat', {
      type: 'assistant/message',
      seq: 2304,
      time: 1002,
      data: {
        turn: 87,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '- **A**：先把 T-cec6bc2e-5 标记为中断/取消，再继续后续步骤\n- **B**：继续当前步骤' }],
        },
      },
      surfaceOp: 'append',
    })
    buffer.onSessionEvent('S-chat', { type: 'turn/end', seq: 2306, time: 1003, data: { turn: 87, reason: 'completed' } })
    buffer.onSessionEvent('S-chat', { type: 'turn/start', seq: 2307, time: 1004, data: { turn: 88 } })
    buffer.onPreStepClaimed(88, [{ id: 'u88', source: { kind: 'user' }, content: 'A' }])
    assert.equal(buffer.snapshot().currentTurnHumanMessages[0].seq, 2290,
      'before user/message lands, pre-step carries the previous turn watermark')
    buffer.onSessionEvent('S-chat', {
      type: 'user/message',
      seq: 2309,
      time: 1005,
      data: { source: { kind: 'user' }, content: 'A' },
      surfaceOp: 'append',
    })
    buffer.onSessionEvent('S-chat', {
      type: 'assistant/message',
      seq: 2312,
      time: 1006,
      data: {
        turn: 88,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '明白，按选项 A 执行：A. 建单派发并修复\nB. 忽略前序' }],
        },
      },
      surfaceOp: 'append',
    })
    const snapshot = buffer.snapshot()
    assert.equal(snapshot.currentTurnHumanMessages[0].seq, 2310, 'real user/message seq backfills the current turn entry')
    const resolved = resolvePreviousOptionReply(snapshot)
    assert.equal(resolved?.label, 'A')
    assert.match(resolved?.text ?? '', /T-cec6bc2e-5/)
    assert.equal(resolved?.sourceTurn, 87)
    const noLogSnapshot = {
      ...snapshot,
      messages: snapshot.messages.filter(message => message.turn !== 88),
      currentTurnHumanMessages: snapshot.currentTurnHumanMessages.map(message => ({ ...message, seq: 0 })),
    }
    assert.equal(resolvePreviousOptionReply(noLogSnapshot)?.label, 'A',
      'stale/zero seq falls back to turn ordering')
  }

  // S2: Per-turn assistant deduplication (drops Step 1 preamble), 8-turn / 12k budget,
  //     and turn-bounded pendingConfirmation + workspaceDrafts retention.
  {
    const h = fresh()
    const buffer = new RecentUserBuffer({
      getChatSessionId: () => 'S-chat',
      clock: h.clock,
    })
    for (let turn = 1; turn <= 8; turn += 1) {
      buffer.onSessionEvent('S-chat', { type: 'turn/start', seq: turn * 10, time: 1000 + turn * 10, data: { turn } })
      // Step 1 preamble and Step 2 final reply on the same turn: only the final reply should stay.
      buffer.onSessionEvent('S-chat', {
        type: 'assistant/message',
        seq: turn * 10 + 1,
        time: 1000 + turn * 10 + 1,
        data: { turn, message: { role: 'assistant', content: [{ type: 'text', text: `收到，第 ${turn} 轮我来处理…` }] } },
        surfaceOp: 'append',
      })
      buffer.onSessionEvent('S-chat', {
        type: 'assistant/message',
        seq: turn * 10 + 2,
        time: 1000 + turn * 10 + 2,
        data: { turn, message: { role: 'assistant', content: [{ type: 'text', text: `第 ${turn} 轮最终结论：是否继续？` }] } },
        surfaceOp: 'append',
      })
      buffer.onSessionEvent('S-chat', { type: 'turn/end', seq: turn * 10 + 3, time: 1000 + turn * 10 + 3, data: { turn, reason: 'completed' } })
    }
    const snap8 = buffer.snapshot()
    assert.equal(snap8.recentAssistantMessages.length, 8, 'assistant window retains 8 full turns')
    assert.equal(snap8.recentAssistantMessages.some(item => item.text.includes('收到，第')), false,
      'Step 1 progress preambles must be overwritten by the turn final reply')
    assert.ok(snap8.recentAssistantMessages[0].text.includes('第 1 轮最终结论'))
    assert.ok(snap8.recentAssistantMessages[7].text.includes('第 8 轮最终结论'))

    buffer.recordPendingConfirmation({
      sourceTurn: 8,
      tool: 'ria_chat_tickets',
      reason: '需确认临时工作区与沙箱权限',
      question: '请确认沙箱 read-only 或 workspace-write',
      options: ['read-only', 'workspace-write'],
      workspaceDrafts: [{
        sourceTurn: 8,
        tool: 'ria_chat_tickets',
        workspaceId: 'workspace-fixed-1',
        name: 'U2 连接测试',
        driverId: 'dsh',
        cwd: '/tmp/scratch/workspace-fixed-1',
        kind: 'temp',
        executorTitle: 'U2 连接测试',
        sandboxMode: 'workspace-write',
        accessMode: 'read',
      }],
    })
    buffer.onSessionEvent('S-chat', { type: 'turn/start', seq: 90, time: 2000, data: { turn: 9 } })
    buffer.onPreStepClaimed(9, [{ id: 'u9', source: { kind: 'user' }, content: 'read-only' }])
    buffer.onSessionEvent('S-chat', { type: 'user/message', seq: 91, time: 2001, data: { source: { kind: 'user' }, content: 'read-only' }, surfaceOp: 'append' })
    const snap9 = buffer.snapshot()
    assert.equal(snap9.pendingConfirmation?.sourceTurn, 8)
    assert.equal(snap9.pendingWorkspaceDrafts?.[0]?.workspaceId, 'workspace-fixed-1')
    const resolvedConfirm = resolveConfirmationReply(snap9)
    assert.equal(resolvedConfirm?.kind, 'sandbox_choice')
    assert.equal(resolvedConfirm?.sandboxMode, 'read-only')
    assert.equal(resolvedConfirm?.sourceTurn, 8)

    // Turn-bounded expiration (zero timers): after >4 turns, stale pendingConfirmation expires automatically.
    buffer.onSessionEvent('S-chat', { type: 'turn/start', seq: 140, time: 3000, data: { turn: 14 } })
    buffer.onPreStepClaimed(14, [{ id: 'u14', source: { kind: 'user' }, content: '确认' }])
    assert.equal(buffer.snapshot().pendingConfirmation, undefined)
    assert.equal(buffer.snapshot().pendingWorkspaceDrafts, undefined)
  }

  console.log('29-recent-user-buffer-and-prestep ok')
} finally {
  for (const h of harnesses) h.cleanup()
}
