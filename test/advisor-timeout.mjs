import assert from 'node:assert/strict'
import { createFixture } from './support/ria-fixture.mjs'
import { ADVISOR_MAX_TOKENS, ADVISOR_TIMEOUT_MS } from '../lib/core/advisor.mjs'
import {
  ADVISOR_MAX_TOKENS_DEFAULT,
  ADVISOR_TIMEOUT_DEFAULT_MS,
  normalizeAdvisorMaxTokens,
  normalizeAdvisorTimeoutMs,
} from '../lib/settings/normalize.mjs'

// The Advisor budget is runtime-tunable through Ria settings. The code default
// is 90s, and BOTH timeout layers (the outer Promise.race and the AbortController
// inside createLlmModel) must be fed from one resolution.

// 1. Code defaults.
assert.equal(ADVISOR_TIMEOUT_MS, 90_000)
assert.equal(ADVISOR_MAX_TOKENS, 8192)
assert.equal(ADVISOR_TIMEOUT_DEFAULT_MS, 90_000)
assert.equal(ADVISOR_MAX_TOKENS_DEFAULT, 8192)

// 2. Normalizer: defaults, overrides and clamping.
assert.equal(normalizeAdvisorTimeoutMs(undefined), 90_000)
assert.equal(normalizeAdvisorTimeoutMs(120_000), 120_000)
assert.equal(normalizeAdvisorTimeoutMs(0), 90_000, 'zero falls back to the default')
assert.equal(normalizeAdvisorTimeoutMs(-1), 90_000, 'negative falls back to the default')
assert.equal(normalizeAdvisorTimeoutMs('abc'), 90_000, 'non-numeric falls back to the default')
assert.equal(normalizeAdvisorTimeoutMs(1e9), 600_000, 'above the maximum is clamped')
assert.equal(normalizeAdvisorTimeoutMs(1), 5_000, 'below the minimum is clamped')
assert.equal(normalizeAdvisorMaxTokens(undefined), 8192)
assert.equal(normalizeAdvisorMaxTokens(1234), 1234)
assert.equal(normalizeAdvisorMaxTokens(0), 8192)
assert.equal(normalizeAdvisorMaxTokens(1e9), 32_768)
assert.equal(normalizeAdvisorMaxTokens(1), 256)

// 3. Settings drive the resolution, and the store clamps what it persists.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    assert.deepEqual(controller.advisorLimits(), { timeoutMs: 90_000, maxTokens: 8192 }, 'defaults apply with no settings')

    fixture.service.store.setSettings({ advisorTimeoutMs: 120_000, advisorMaxTokens: 1234 })
    assert.deepEqual(controller.advisorLimits(), { timeoutMs: 120_000, maxTokens: 1234 })

    fixture.service.store.setSettings({ advisorTimeoutMs: 150 })
    assert.equal(controller.advisorLimits().timeoutMs, 5_000, 'values below the floor clamp to 5s')

    fixture.service.store.setSettings({ advisorTimeoutMs: 0, advisorMaxTokens: 'abc' })
    assert.deepEqual(controller.advisorLimits(), { timeoutMs: 90_000, maxTokens: 8192 }, 'invalid values fall back')

    fixture.service.store.setSettings({ advisorTimeoutMs: 1e9, advisorMaxTokens: 1e9 })
    assert.deepEqual(controller.advisorLimits(), { timeoutMs: 600_000, maxTokens: 32_768 }, 'out-of-range values are clamped')
  } finally {
    fixture.cleanup()
  }
}

// 4. Both timeout layers share the resolved value: the settings value reaches
//    createLlmModel (AbortController) as well as the outer race.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    // The settings floor is 5s; an explicit override keeps this case fast while
    // still proving both layers consume the SAME value.
    fixture.service.store.setSettings({ advisorMaxTokens: 1234 })
    const started = Date.now()
    const aborts = []
    const captured = []
    fixture.service.routerLlm = {
      async *stream(request) {
        captured.push({ maxTokens: request.maxTokens, hasSignal: Boolean(request.signal) })
        await new Promise((resolve, reject) => {
          request.signal.addEventListener('abort', () => {
            aborts.push(Date.now() - started)
            reject(new Error('router model timeout'))
          })
        })
        yield { type: 'text', text: '' }
      },
    }
    let failure = null
    try {
      await controller.callAdvisorModel({ system: 's', user: 'u', sessionId: controller.state.chatSessionId, timeoutMs: 150 })
    } catch (error) {
      failure = error
    }
    const elapsed = Date.now() - started
    assert.ok(failure, 'a hung model must fail')
    assert.equal(captured.length >= 1, true, 'the model was called')
    assert.equal(captured[0].maxTokens, 1234, 'the settings maxTokens reaches the request')
    assert.equal(captured[0].hasSignal, true, 'createLlmModel passes its AbortController signal')
    assert.equal(aborts.length >= 1, true, 'the inner AbortController fired (it used the same 150ms, not a hardcoded 60s)')
    assert.ok(aborts[0] < 2_000, 'the inner abort happened on the configured budget: ' + aborts[0] + 'ms')
    assert.ok(elapsed < 5_000, 'the call returned promptly')
    assert.equal(failure.timeoutMs, 150, 'the failure records the resolved timeout')
    assert.equal(failure.maxTokens, 1234, 'the failure records the resolved maxTokens')
    if (failure.code === 'advisor_timeout') assert.match(failure.message, /150ms/)
  } finally {
    fixture.cleanup()
  }
}

console.log('advisor timeout ok')
