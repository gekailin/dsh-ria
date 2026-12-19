import assert from 'node:assert/strict'
import { installModelResolver } from '../dist/core/model-resolver.js'

// Regression for ria_chat_session_config reading null models. DSH 0.3.0-rc.3's
// sessionController.projections() requires an AbortSignal; omitting it throws
// inside signal.throwIfAborted(), and executorModelOf caught that as null. The
// model a session actually uses is AgentModel.current(): pending ?? lastUsed,
// falling back to the agent's constructor options when nothing is recorded.

class Host {}
installModelResolver(Host)

const hostileProjections = (values) => async (request, signal) => {
  if (!signal) throw new TypeError('signal.throwIfAborted is not a function')
  return { values }
}

function host({ current, resolvedAgent, projection, project } = {}) {
  const ctx = {
    sessionController: {
      async resolveAgent() {
        if (resolvedAgent === false) throw new Error('cold session')
        return { agent: { model: { current: () => current } } }
      },
      projections: project || hostileProjections(projection),
    },
  }
  const target = new Host()
  target.ctx = ctx
  return target
}

// Before the set: last request/header was mccodex/gemini-4-neon xhigh and no
// pending selection existed (next === lastUsed). A cold advisor must still
// report that model.
{
  const lastUsed = { provider: 'mccodex', model: 'gemini-4-neon', reasoningEffort: 'xhigh' }
  const projection = {
    title: 'Ria 顾问',
    modelSelection: { lastUsed, next: lastUsed },
    sandboxMode: 'workspace-write',
    approvalState: { policy: 'ask' },
  }
  const h = host({ resolvedAgent: false, projection })
  assert.deepEqual(await h.executorModelOf('session-e5eb92dd-3c0d-4eda-b69f-4f201d72e413'), lastUsed)
  const view = await h.sessionConfigView({ sessionId: 'session-e5eb92dd-3c0d-4eda-b69f-4f201d72e413', title: 'Ria 顾问' })
  assert.equal(view.model, 'gemini-4-neon')
  assert.equal(view.provider, 'mccodex')
  assert.equal(view.reasoningEffort, 'xhigh')
}

// A live agent is authoritative: the read follows agent.model.current().
{
  const current = { provider: 'mccodex', model: 'gemini-4-neon', reasoningEffort: 'xhigh' }
  const h = host({ current, project: hostileProjections({}) })
  assert.deepEqual(await h.executorModelOf('session-live'), current)
}

// No recorded selection anywhere and no live agent: only then is it null.
{
  const projection = { modelSelection: { lastUsed: null, next: null } }
  const h = host({ resolvedAgent: false, projection })
  assert.equal(await h.executorModelOf('session-new'), null)
}

// A brand-new live session has no selection record yet; current() falls back
// to the agent options, and the config view must expose that route.
{
  const h = host({ current: { provider: 'deepseek', model: 'deepseek-v4.1-flash' }, projection: { modelSelection: { lastUsed: null, next: null } } })
  const view = await h.sessionConfigView({ sessionId: 'session-new', title: 'New' })
  assert.equal(view.model, 'deepseek-v4.1-flash')
  assert.equal(view.provider, 'deepseek')
  assert.equal(view.reasoningEffort, null)
}

// After the reported set: lastUsed is neon/xhigh, pending (next) is hydrogen
// with no reasoningEffort. The effective route is the pending one, and DSH
// deliberately omits adapter-defaulted effort from the selection record, so a
// null reasoningEffort here is not a read failure.
{
  const projection = {
    modelSelection: {
      lastUsed: { provider: 'mccodex', model: 'gemini-4-neon', reasoningEffort: 'xhigh' },
      next: { provider: 'mccodex', model: 'gemini-4-hydrogen' },
    },
  }
  const h = host({ resolvedAgent: false, projection })
  assert.deepEqual(await h.executorModelOf('session-e5eb92dd-3c0d-4eda-b69f-4f201d72e413'), { provider: 'mccodex', model: 'gemini-4-hydrogen' })
  const view = await h.sessionConfigView({ sessionId: 'session-e5eb92dd-3c0d-4eda-b69f-4f201d72e413', title: 'Ria 顾问' })
  assert.equal(view.model, 'gemini-4-hydrogen')
  assert.equal(view.reasoningEffort, null)
}

console.log('session config model ok')
