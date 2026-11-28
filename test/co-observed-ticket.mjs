import assert from 'node:assert/strict'
import { createFixture } from './support/ria-fixture.mjs'
import { parseTaskClassification } from '../lib/router/task-classifier.mjs'

const settle = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms))

// Unit tests for task classification JSON parsing.
{
  assert.deepEqual(parseTaskClassification('{"isTask":true,"goal":"修复登录超时 bug","reason":"明确排查修复任务"}'), {
    isTask: true, goal: '修复登录超时 bug', reason: '明确排查修复任务',
  })
  assert.deepEqual(parseTaskClassification('```json\n{"isTask":false,"goal":"","reason":"闲聊"}\n```'), {
    isTask: false, goal: '', reason: '闲聊',
  })
  assert.equal(parseTaskClassification('{"action":"block"}'), null)
  assert.equal(parseTaskClassification('not json'), null)
}

// Integration tests for Router auto-creating noWorkOrder tickets on observed
// co-managed user messages (direct + ria_chat_forward) and resuming blocked(user).
{
  let classifyReply = null
  let verdictReply = null
  const fixture = await createFixture({
    stateDefault: true,
    extraSessions: [
      { sessionId: 'session-co-obs', running: false, blank: false, updatedAt: 1, cwd: '/work/demo', projections: { values: { title: 'Demo Project' } } },
    ],
    llmReply: request => {
      const system = String(request && request.system || '')
      if (system.includes('任务识别器')) return classifyReply
      if (system.includes('结单裁决器')) return verdictReply
      return JSON.stringify({ action: 'block', block: { reason: 'unused' } })
    },
  })
  const controller = fixture.service.controller
  const store = fixture.service.store
  const chat = controller.state.chatSessionId
  const sid = 'session-co-obs'

  const origEvents = fixture.ctx.sessionController.events.bind(fixture.ctx.sessionController)
  let currentReply = null
  fixture.ctx.sessionController.events = async request => {
    const id = request && request.address ? String(request.address.sessionId) : ''
    if (id === sid && currentReply) {
      return {
        records: [{
          type: 'event',
          event: { type: 'assistant/message', seq: 20, at: Date.now(), data: { turn: currentReply.turn, message: { content: [{ type: 'text', text: currentReply.text }] } } },
        }],
        hasMore: false,
        cursor: 20,
      }
    }
    return await origEvents(request)
  }

  try {
    await fixture.service.ensure()
    // Register co-managed session.
    const added = await fixture.callAs(chat, 'ria_chat_co_manage', {
      action: 'add', sessionId: sid, cwd: '/work/demo', allowDispatch: false,
    })
    assert.equal(added.ok, true, JSON.stringify(added))
    // The observed message arrives while that session is running its turn; a
    // noWorkOrder ticket is created against the running turn (not a dispatch),
    // so the busy state must look like production here.
    fixture.setRunning(sid, true)

    // 1. Casual chatter -> isTask=false -> no ticket created.
    classifyReply = JSON.stringify({ isTask: false, goal: '', reason: '打招呼' })
    fixture.service.onSessionEvent({ header: { id: sid } }, {
      type: 'user/message', seq: 1, time: Date.now(),
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '早上好' }] },
    })
    await settle()
    assert.equal(store.tickets().length, 0, 'chatter does not create a ticket')

    // 2. Direct user task message -> Router creates a noWorkOrder=true ticket,
    // does NOT send a dispatch prompt to the session, and notifies Chat.
    const promptsBefore = fixture.prompts.filter(p => p.sessionId === sid).length
    classifyReply = JSON.stringify({ isTask: true, goal: '排查并修复 auth 中间件 401 错误', reason: '明确的 bug 排查与修复任务' })
    fixture.service.onSessionEvent({ header: { id: sid } }, {
      type: 'user/message', seq: 2, time: Date.now(),
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我查一下 auth 中间件为什么一直报 401，顺便修掉' }] },
    })
    await settle()
    const tickets1 = store.tickets()
    assert.equal(tickets1.length, 1, 'task message auto-creates one ticket')
    const t1 = tickets1[0]
    assert.equal(t1.status, 'working')
    assert.equal(t1.noWorkOrder, true)
    assert.equal(t1.executor, sid)
    assert.equal(t1.goal, '排查并修复 auth 中间件 401 错误')
    assert.equal(controller.state.ticketMeta(t1.ticketId).noWorkOrder, true)
    assert.equal(fixture.prompts.filter(p => p.sessionId === sid).length, promptsBefore, 'no dispatch prompt injected into co-managed session')
    const createdEvents = fixture.service.routerEvents.query({ limit: 200 }).events
      .filter(e => e.event === 'ticket.observed_created' && e.ticketId === t1.ticketId)
    assert.equal(createdEvents.length, 1)
    assert.equal(createdEvents[0].payload.noWorkOrder, true)
    assert.equal(createdEvents[0].payload.isForward, false)

    // 3. Turn ends with plain-text question -> Router verdict parks ticket as blocked(user).
    currentReply = { turn: 1, text: '发现两个可能原因，你想先保留旧 token 兼容还是直接强制重新登录？' }
    verdictReply = JSON.stringify({
      verdict: 'blocked_user', consistent: false,
      question: '先保留旧 token 兼容还是直接强制重新登录？', reason: '等待用户选方案',
    })
    const settled1 = await controller.settleTicketFromExecutorEvent(sid, {
      type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } },
    })
    assert.equal(settled1.status, 'blocked')
    assert.equal(store.ticket(t1.ticketId).status, 'blocked')
    assert.equal(store.ticket(t1.ticketId).waitingOn, 'user')

    // 4. User replies directly in the co-managed session -> Router resumes the
    // blocked(user) ticket to working instead of opening a duplicate ticket.
    fixture.service.onSessionEvent({ header: { id: sid } }, {
      type: 'user/message', seq: 3, time: Date.now(),
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '先保留旧 token 兼容' }] },
    })
    await settle()
    assert.equal(store.tickets().length, 1, 'no duplicate ticket created on blocked resume')
    assert.equal(store.ticket(t1.ticketId).status, 'working', 'blocked ticket resumed to working')

    // 5. Turn completes with actual result -> Router verdict marks done.
    currentReply = { turn: 2, text: '已修复 auth 中间件并保留旧 token 兼容，单测全过。' }
    verdictReply = JSON.stringify({ verdict: 'done', consistent: true, question: '', reason: '已完成修复' })
    const settled2 = await controller.settleTicketFromExecutorEvent(sid, {
      type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } },
    })
    assert.equal(settled2.status, 'done')
    assert.equal(store.ticket(t1.ticketId).status, 'done')

    // 6. ria_chat_forward (ria_forward_ prefix) task message -> also triggers
    // Router task classification and creates a noWorkOrder=true ticket.
    classifyReply = JSON.stringify({ isTask: true, goal: '补充压测脚本并输出报告', reason: '直转明确任务' })
    fixture.service.onSessionEvent({ header: { id: sid } }, {
      type: 'user/message', seq: 4, time: Date.now(),
      data: { source: { kind: 'user', rpcId: 'ria_forward_test_123' }, content: [{ type: 'text', text: '写个压测脚本跑一下接口吞吐并输出报告' }] },
    })
    await settle()
    assert.equal(store.tickets().length, 2, 'ria_forward_ task creates a second noWorkOrder ticket')
    const t2 = store.tickets().find(item => item.ticketId !== t1.ticketId)
    assert.equal(t2.noWorkOrder, true)
    assert.equal(t2.status, 'working')
    assert.equal(t2.attempt.lastRequestId, 'ria_forward_test_123')
    const fwdEvents = fixture.service.routerEvents.query({ limit: 200 }).events
      .filter(e => e.event === 'ticket.observed_created' && e.ticketId === t2.ticketId)
    assert.equal(fwdEvents.length, 1)
    assert.equal(fwdEvents[0].payload.isForward, true)

    console.log('co-observed-ticket ok')
  } finally {
    fixture.cleanup()
  }
}
