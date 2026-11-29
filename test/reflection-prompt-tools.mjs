import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { REFLECTION_TOOLS, reflectionInstruction, ticketView } from '../lib/reflection.mjs'
import { isNoWorkOrderTicket } from '../lib/tickets.mjs'
import { advisorPrompt, chatPrompt, executorPrompt, sagePrompt } from '../lib/prompts/shared.mjs'
import { createFixture } from './support/ria-fixture.mjs'

assert.equal(REFLECTION_TOOLS.length, 8)
assert.ok(REFLECTION_TOOLS.includes('ria_reflect_read_sage_context'))
assert.ok(REFLECTION_TOOLS.includes('ria_reflect_read_role_context'))
assert.equal(typeof isNoWorkOrderTicket, 'function')

const prompt = reflectionInstruction({ runId: 'r', forDate: '2026-11-23', windowStart: 1, windowEnd: 2, deadlineAt: 3, trigger: 'manual', attempt: 1 })
assert.ok(prompt.includes('这 8 个'))
assert.ok(prompt.includes('Sage 质量检查'))
assert.ok(prompt.includes('ria_reflect_read_sage_context'))
assert.ok(prompt.includes('ria_reflect_read_role_context'))
// ③ role_context pagination guidance must be explicit in the reflection instruction.
assert.ok(prompt.includes('分页遍历') && prompt.includes('nextBefore') && prompt.includes('before'))
assert.ok(prompt.includes('不要指望增大 maxChars 一次拿全'))

// ② Reflection executor system prompt must NOT claim read/grep/glob capability,
//    while non-reflection roles keep their existing contracts intact.
const reflExecPrompt = executorPrompt({ executorType: 'reflection', cwd: '/tmp/refl', artifactDir: '/tmp/refl/runs' })
assert.match(reflExecPrompt, /Reflection Executor/)
assert.match(reflExecPrompt, /复盘边界/)
assert.doesNotMatch(reflExecPrompt, /read\/grep\/glob/, 'reflection prompt must not claim read/grep/glob')
assert.doesNotMatch(reflExecPrompt, /ria_session_list\/ria_session_events/, 'reflection prompt must not hardcode legacy session tools')
assert.match(reflExecPrompt, /工具面以本次派发绑定的只读复盘\/反思工具为准/)

const workExecPrompt = executorPrompt({ executorType: 'work', cwd: '/tmp/work', artifactDir: '/tmp/work/runs' })
assert.match(workExecPrompt, /你是直管 Executor/)
assert.doesNotMatch(workExecPrompt, /复盘边界/)
assert.match(workExecPrompt, /提权按风险逐条审批/)

const chatText = chatPrompt()
assert.match(chatText, /你是 Chat（Ria 的快脑）/)
assert.match(chatText, /没有 shell、文件写入、代码执行工具/)

const advisorText = advisorPrompt()
assert.match(advisorText, /你是 Advisor（参谋）/)
assert.match(advisorText, /严禁调用任何工具/)

const sageText = sagePrompt()
assert.match(sageText, /你是 Sage（Ria 的慢脑）/)
assert.match(sageText, /工具面只有五个/)

// ① read_tickets detail=full includes boolean noWorkOrder via isNoWorkOrderTicket,
//    and detail=summary keeps its compact shape without noWorkOrder.
{
  const obsTicket = { ticketId: 't_obs', goal: 'observed task', status: 'working', noWorkOrder: true, createdAt: 100, updatedAt: 200 }
  const normalTicket = { ticketId: 't_norm', goal: 'planned task', status: 'working', noWorkOrder: false, createdAt: 100, updatedAt: 200 }
  const legacyTicket = { ticketId: 't_legacy', goal: 'legacy task', status: 'done', createdAt: 100, updatedAt: 200 }

  assert.equal(isNoWorkOrderTicket(obsTicket), true)
  assert.equal(isNoWorkOrderTicket(normalTicket), false)
  assert.equal(isNoWorkOrderTicket(legacyTicket), false)

  const fullObs = ticketView(obsTicket, { detail: 'full' })
  const fullNorm = ticketView(normalTicket, { detail: 'full' })
  const fullLegacy = ticketView(legacyTicket, { detail: 'full' })
  assert.equal(fullObs.noWorkOrder, true)
  assert.equal(fullNorm.noWorkOrder, false)
  assert.equal(fullLegacy.noWorkOrder, false)

  const summaryObs = ticketView(obsTicket, { detail: 'summary' })
  assert.equal('noWorkOrder' in summaryObs, false, 'summary detail must stay compact without noWorkOrder')

  // Real read path through RiaService.toolReflectReadTickets
  const fixture = await createFixture({ stateDefault: true })
  try {
    const t1 = fixture.service.store.addTicket({ goal: 'observed co-managed', status: 'working', executor: 'session-co', noWorkOrder: true })
    const t2 = fixture.service.store.addTicket({ goal: 'normal planned', status: 'working', executor: 'session-work' })
    const run = { runId: 'refl-test-1', status: 'running', windowStart: Date.now() - 60_000, windowEnd: Date.now() + 60_000 }
    fixture.service.reflections.set(run.runId, run)
    fixture.service.reflectionBindings.set('session-refl', run.runId)

    const fullRes = await fixture.service.toolReflectReadTickets('session-refl', run.runId, { scope: 'window', detail: 'full' })
    const byId = new Map(fullRes.tickets.map(item => [item.ticketId, item]))
    assert.equal(byId.get(t1.ticketId).noWorkOrder, true)
    assert.equal(byId.get(t2.ticketId).noWorkOrder, false)

    const summaryRes = await fixture.service.toolReflectReadTickets('session-refl', run.runId, { scope: 'window', detail: 'summary' })
    for (const row of summaryRes.tickets) {
      assert.equal('noWorkOrder' in row, false)
    }
  } finally {
    fixture.cleanup()
  }
}

const registry = readFileSync(new URL('../lib/tools/registry.mjs', import.meta.url), 'utf8')
const catalog = readFileSync(new URL('../lib/tools/tool-catalog.mjs', import.meta.url), 'utf8')
assert.equal(/lesson_|lesson_search|lesson_review/.test(registry + catalog), false)
console.log('reflection prompt tools ok')
