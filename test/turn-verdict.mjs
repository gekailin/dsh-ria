import assert from 'node:assert/strict'
import { createFixture } from './support/ria-fixture.mjs'
import { parseTurnVerdict } from '../dist/router/turn-verdict.js'

// Unit tests for JSON verdict parsing.
{
  assert.deepEqual(parseTurnVerdict('{"verdict":"done","consistent":true,"question":"","reason":"completed"}'), {
    verdict: 'done', consistent: true, question: '', reason: 'completed',
  })
  assert.deepEqual(parseTurnVerdict('```json\n{"verdict":"blocked_user","consistent":false,"question":"选方案A还是B？","reason":"asking user"}\n```'), {
    verdict: 'blocked_user', consistent: false, question: '选方案A还是B？', reason: 'asking user',
  })
  assert.equal(parseTurnVerdict('{"action":"block"}'), null, 'unrelated JSON is rejected')
  assert.equal(parseTurnVerdict('not json'), null)
}

// Integration tests: Router LLM verdict on turn/end for both no-report turns
// (co-managed / missing report) and managed done-report consistency checks.
{
  let nextVerdict = null
  const fixture = await createFixture({
    stateDefault: true,
    llmReply: () => nextVerdict,
  })
  const controller = fixture.service.controller
  const store = fixture.service.store
  const ex = (await controller.ensureExecutor('global')).sessionId
  const workingTicket = goal => {
    const ticket = store.addTicket({ status: 'working', executor: ex, goal })
    controller.state.setTicketMeta(ticket.ticketId, { phase: 'working', executorId: ex })
    controller.state.addExecutor(ex, { status: 'working', currentTicketId: ticket.ticketId })
    return ticket
  }
  const origEvents = fixture.ctx.sessionController.events.bind(fixture.ctx.sessionController)
  let currentReply = null
  fixture.ctx.sessionController.events = async request => {
    const id = request && request.address ? String(request.address.sessionId) : ''
    if (id === ex && currentReply) {
      return {
        records: [{
          type: 'event',
          event: { type: 'assistant/message', seq: 1, at: 1, data: { turn: currentReply.turn, message: { content: [{ type: 'text', text: currentReply.text }] } } },
        }],
        hasMore: false,
        cursor: 1,
      }
    }
    return await origEvents(request)
  }
  const setReply = (turn, text) => {
    currentReply = { turn, text }
  }

  try {
    // 1. No terminal report + plain-text question -> Router verdict parks as blocked(user).
    {
      const ticket = workingTicket('choose migration plan')
      setReply(1, '有两个方案：方案 A 保留兼容，方案 B 直接删旧表。请问你倾向哪种？')
      nextVerdict = JSON.stringify({
        verdict: 'blocked_user',
        consistent: false,
        question: '请选择方案 A（保留兼容）还是方案 B（直接删旧表）？',
        reason: '执行者在等用户选方案',
      })
      const result = await controller.settleTicketFromExecutorEvent(ex, {
        type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } },
      })
      assert.equal(result.status, 'blocked')
      assert.equal(result.waitingOn, 'user')
      const after = store.ticket(ticket.ticketId)
      assert.equal(after.status, 'blocked')
      assert.equal(after.waitingOn, 'user')
      assert.equal(after.attention.kind, 'question')
      assert.match(after.attention.question, /方案 A/)
    }

    // 2. No terminal report + failure reply -> Router verdict marks failed.
    {
      const ticket = workingTicket('deploy service')
      setReply(2, '部署失败：目标服务器 SSH 连接超时，无法继续。')
      nextVerdict = JSON.stringify({
        verdict: 'failed',
        consistent: false,
        question: '',
        reason: 'SSH 连接超时导致部署失败',
      })
      const result = await controller.settleTicketFromExecutorEvent(ex, {
        type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } },
      })
      assert.equal(result.status, 'failed')
      assert.equal(store.ticket(ticket.ticketId).status, 'failed')
    }

    // 3. Managed Executor reports done, but final reply asks user to choose ->
    // Router detects inconsistency and overrides to blocked(user).
    {
      const ticket = workingTicket('refactor auth')
      setReply(3, '我已经列出了两种改造方案，请确认要走 OAuth2 还是保留 API Key 再继续改代码。')
      controller.state.addReport({
        reportId: 'r_false_done',
        ticketId: ticket.ticketId,
        executorId: ex,
        status: 'done',
        summary: '已完成方案调研',
        evidence: ['doc updated'],
        question: '',
        at: Date.now(),
      })
      nextVerdict = JSON.stringify({
        verdict: 'blocked_user',
        consistent: false,
        question: '请确认要走 OAuth2 还是保留 API Key？',
        reason: 'report 声称 done，但最终回复在等用户确认方案再改代码',
      })
      const result = await controller.settleTicketFromExecutorEvent(ex, {
        type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } },
      })
      assert.equal(result.status, 'blocked')
      assert.equal(result.waitingOn, 'user')
      const after = store.ticket(ticket.ticketId)
      assert.equal(after.status, 'blocked')
      assert.equal(after.waitingOn, 'user')
      assert.match(after.attention.question, /OAuth2/)
      const overrides = fixture.service.routerEvents.query({ limit: 200 }).events
        .filter(item => item.event === 'ticket.settlement_overridden' && item.ticketId === ticket.ticketId)
      assert.equal(overrides.length, 1)
      assert.equal(overrides[0].payload.originalStatus, 'done')
      assert.equal(overrides[0].payload.consistent, false)
    }

    // 4. Managed Executor reports done AND final reply is consistent -> done.
    {
      const ticket = workingTicket('add unit test')
      setReply(4, '已完成单元测试并全部通过（npm test 186/186 PASS）。如有其他需要请告诉我。')
      controller.state.addReport({
        reportId: 'r_real_done',
        ticketId: ticket.ticketId,
        executorId: ex,
        status: 'done',
        summary: '单测已补充并通过',
        evidence: ['npm test PASS'],
        question: '',
        at: Date.now(),
      })
      nextVerdict = JSON.stringify({
        verdict: 'done',
        consistent: true,
        question: '',
        reason: '报告与最终回复一致，任务已完成',
      })
      const result = await controller.settleTicketFromExecutorEvent(ex, {
        type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } },
      })
      assert.equal(result.status, 'done')
      assert.equal(store.ticket(ticket.ticketId).status, 'done')
    }

    // 5. Fail-safe degradation: invalid/unparseable LLM output falls back to done.
    {
      const ticket = workingTicket('fallback degrade')
      setReply(5, '已完成日志清理。')
      nextVerdict = 'not valid json at all'
      const result = await controller.settleTicketFromExecutorEvent(ex, {
        type: 'turn/end', data: { turn: 5, reason: { kind: 'completed' } },
      })
      assert.equal(result.status, 'done')
      assert.equal(store.ticket(ticket.ticketId).status, 'done')
    }

    console.log('turn-verdict ok')
  } finally {
    fixture.cleanup()
  }
}
