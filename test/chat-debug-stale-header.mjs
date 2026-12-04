import assert from 'node:assert/strict'
import { createFixture } from './support/ria-fixture.mjs'

// Fake agent only: header=gpt + current selection=deepseek must refresh; aligned
// header/selection must not. No real session is opened.
const fixture = await createFixture({ stateDefault: true })
try {
  const controller = fixture.service.controller
  const executed = []
  fixture.ctx.commands = {
    execute: async (_agent, line) => {
      executed.push(line)
      return { commandId: 'cmd_test', result: { kind: 'success', text: 'Compacted test history' } }
    },
  }

  let headerConfig = { provider: 'mccodex', model: 'ide/gpt-6.2-sol' }
  const currentSelection = { provider: 'mccodex', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }
  const followups = []
  const fakeAgent = {
    status: 'idle',
    options: { provider: 'mccodex', model: 'ide/gpt-6.2-sol' },
    model: { current: () => currentSelection },
    session: { requestHeader: () => ({ config: headerConfig }) },
    followup: message => {
      followups.push(message)
      headerConfig = { ...currentSelection }
    },
    whenIdle: async () => {},
  }
  const realResolve = controller._chatDebugAgent
  controller._chatDebugAgent = async () => fakeAgent
  try {
    const stale = await controller._chatDebugCompact('session-fake')
    assert.equal(stale.ok, true, JSON.stringify(stale))
    assert.equal(followups.length, 1, 'stale header must follow up exactly once')
    assert.deepEqual(executed, ['/compact'])

    headerConfig = { provider: 'mccodex', model: 'deepseek-v4.1-flash' }
    followups.length = 0
    const aligned = await controller._chatDebugCompact('session-fake')
    assert.equal(aligned.ok, true, JSON.stringify(aligned))
    assert.equal(followups.length, 0, 'aligned header must not follow up')
    assert.deepEqual(executed, ['/compact', '/compact'])
  } finally {
    controller._chatDebugAgent = realResolve
  }

  console.log('chat-debug stale header ok')
} finally { fixture.cleanup() }
