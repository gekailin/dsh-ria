import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createFixture } from './support/ria-fixture.mjs'

// Verify contextAssist global setting (default false), HTTP POST /settings
// persistence, ria_chat_steer(kind='assist') gating + prefix wrapping, and UI toggle.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    const store = fixture.service.store
    const chat = controller.state.chatSessionId
    const ex = (await controller.ensureExecutor('global')).sessionId
    const ticket = store.addTicket({ status: 'working', executor: ex, goal: 'debug timeout' })
    controller.state.setTicketMeta(ticket.ticketId, { phase: 'working', executorId: ex })
    controller.state.addExecutor(ex, { status: 'working', currentTicketId: ticket.ticketId })
    fixture.setRunning(ex, true)

    // 1. Default setting is false, and Chat system prompt explicitly marks it disabled.
    assert.equal(store.settings().contextAssist, false, 'contextAssist defaults to false')
    const chatAgent = fixture.agentFor(chat)
    const disabledPrompt = fixture.assembleSystemPrompt(chat, { scope: chatAgent })
    assert.match(disabledPrompt, /^\[主动上下文补全\] 已关闭/m)
    assert.doesNotMatch(disabledPrompt, /^\[主动上下文补全\] 已开启/m)

    // 2. kind='assist' is rejected while disabled (with explicit anti-workaround message); normal steer still works.
    const blocked = await fixture.callAs(chat, 'ria_chat_steer', {
      ticketId: ticket.ticketId,
      kind: 'assist',
      message: '另一个会话刚发现是 DNS 超时',
    })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'context_assist_disabled')
    assert.match(blocked.message, /ria_chat_forward/)
    assert.equal(controller.state.pendingInbox(ticket.ticketId, ex).length, 0)

    const normal = await fixture.callAs(chat, 'ria_chat_steer', {
      ticketId: ticket.ticketId,
      message: '优先排查超时日志',
    })
    assert.equal(normal.ok, true, JSON.stringify(normal))

    // 3. Enable via settings API and persist; Chat system prompt flips to enabled dynamically.
    store.setSettings({ contextAssist: true })
    assert.equal(store.settings().contextAssist, true)
    const enabledPrompt = fixture.assembleSystemPrompt(chat, { scope: chatAgent })
    assert.match(enabledPrompt, /^\[主动上下文补全\] 已开启/m)
    assert.doesNotMatch(enabledPrompt, /^\[主动上下文补全\] 已关闭/m)

    // 4. Tool description for ria_chat_forward explicitly forbids bypassing context_assist_disabled.
    const forwardTool = fixture.agentTools.get(chat).get('ria_chat_forward')
    assert.ok(forwardTool, 'ria_chat_forward registered')
    assert.match(forwardTool.description, /context_assist_disabled/)

    // 4. kind='assist' succeeds, wraps optional-reference prefix, and logs steer.assist_sent.
    const assisted = await fixture.callAs(chat, 'ria_chat_steer', {
      ticketId: ticket.ticketId,
      kind: 'assist',
      message: '另一个会话刚复现：18:32 时 DNS 解析超时 30s',
    })
    assert.equal(assisted.ok, true, JSON.stringify(assisted))
    const inbox = controller.state.pendingInbox(ticket.ticketId, ex)
    const assistEntry = inbox.find(item => item.id === assisted.inboxId)
    assert.ok(assistEntry, 'assist entry queued in manager inbox')
    assert.match(assistEntry.message, /^\[Ria 辅助参考\] 以下是补充的背景信息，你可以参考，也可以忽略：\n/)
    assert.match(assistEntry.message, /DNS 解析超时/)
    const events = fixture.service.routerEvents.query({ limit: 200 }).events
      .filter(item => item.event === 'steer.assist_sent' && item.ticketId === ticket.ticketId)
    assert.equal(events.length, 1)

    // 5. Client UI exposes the contextAssist setting toggle.
    const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
    assert.match(client, /data-ria-context-assist/)
    assert.match(client, /contextAssist/)

    console.log('context-assist ok')
  } finally {
    fixture.cleanup()
  }
}
