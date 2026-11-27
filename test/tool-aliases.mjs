import assert from 'node:assert/strict'
import { createFixture } from './support/ria-fixture.mjs'
import { isDeprecatedToolAlias } from '../lib/tools/registry.mjs'

// Chat tool aliases (chat_*, chatbot_*) are gone: each Chat tool used to be
// registered three times, which cost prompt tokens and let the model pick a
// stale name. Other legacy families (ticket_, sage_, session_*) keep their
// compatibility aliases, so the alias machinery itself must still work.

const fixture = await createFixture({ stateDefault: true })
try {
  const chat = fixture.service.controller.state.chatSessionId

  // 1. Chat surface: canonical names only, no aliases.
  const tools = fixture.visibleTools(chat).sort()
  assert.ok(tools.includes('ria_chat_status'))
  assert.ok(tools.includes('ria_chat_request'))
  assert.equal(tools.some(name => name.startsWith('chat_') || name.startsWith('chatbot_')), false,
    'chat aliases must not be registered: ' + tools.join(','))

  // The raw registry (before the deprecated-alias filter) is the authoritative
  // count: the Chat surface must be exactly its ria_chat_* tools.
  const agent = fixture.agentFor(chat)
  const raw = [...agent.ctx.tools.view(agent).visible.keys()]
  assert.equal(raw.filter(name => name.startsWith('chat_') || name.startsWith('chatbot_')).length, 0,
    'no chat alias may exist in the registry')
  assert.equal(raw.length, raw.filter(name => name.startsWith('ria_chat_')).length,
    'the Chat surface must contain only ria_chat_* tools')

  // 2. A stale alias is a missing tool, not a silent redirect.
  await assert.rejects(fixture.callAs(chat, 'chat_status', {}), /tool not installed for .*: chat_status/)
  await assert.rejects(fixture.callAs(chat, 'chatbot_status', {}), /tool not installed for .*: chatbot_status/)

  // 3. The canonical tool still works.
  const current = await fixture.callAs(chat, 'ria_chat_status', {})
  assert.equal(current.ok, true, JSON.stringify(current))

  // 4. isDeprecatedToolAlias classified the removed family; surviving families
  //    are still recognised as aliases.
  assert.equal(isDeprecatedToolAlias('chat_status'), false)
  assert.equal(isDeprecatedToolAlias('chatbot_status'), false)
  assert.equal(isDeprecatedToolAlias('ticket_plan'), true)
  assert.equal(isDeprecatedToolAlias('sage_read'), true)
  assert.equal(isDeprecatedToolAlias('session_list'), true)

  // 5. The alias machinery still serves the remaining families: an advisor can
  //    call ticket_plan, it validates under the alias name, and the deprecation
  //    warning still names the replacement.
  const request = await fixture.callAs(chat, 'ria_chat_request', { goal: 'alias coverage', acceptance: 'none' })
  assert.equal(request.ok, true, JSON.stringify(request))
  const advisor = fixture.service.controller.state.ticketMeta(request.ticketId).advisorSessionId
  const aliasInvalid = await fixture.callAs(advisor, 'ticket_plan', { ticketId: request.ticketId, summary: 'plan', bogus: 1 })
  assert.equal(aliasInvalid.ok, false)
  assert.equal(aliasInvalid.code, 'unknown_parameter')
  assert.equal(aliasInvalid.tool, 'ticket_plan', 'validation reports the alias name the caller used')
  const planned = await fixture.callAs(advisor, 'ticket_plan', { ticketId: request.ticketId, summary: 'alias plan', steps: ['x'], artifacts: [] })
  assert.equal(planned.ok, true, JSON.stringify(planned))
  const warnings = fixture.service.routerEvents.query({ types: ['tool.alias_warn'], limit: 100 }).events
  assert.ok(warnings.some(item => item.payload && item.payload.alias === 'ticket_plan' && item.payload.replacement === 'ria_ticket_plan'),
    JSON.stringify(warnings))

  console.log('tool aliases ok')
} finally {
  fixture.cleanup()
}
