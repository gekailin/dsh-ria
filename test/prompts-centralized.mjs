import assert from 'node:assert/strict'
import * as core from '../dist/core/prompts.js'
import { advisorPlanSystemPrompt as coreAdvisorSystem } from '../dist/core/advisor.js'
import { reflectionInstruction as reflectionInstructionFromModule } from '../dist/reflection.js'
import * as chat from '../dist/prompts/chat.js'
import * as advisor from '../dist/prompts/advisor.js'
import * as sage from '../dist/prompts/sage.js'
import * as executor from '../dist/prompts/executor.js'
import * as reflection from '../dist/prompts/reflection.js'
import { ROUTER_SYSTEM_PROMPT } from '../dist/prompts/router.js'
import { buildRoutingPrompt } from '../dist/router/prompt.js'

for (const mod of [chat, advisor, sage, executor, reflection]) assert.equal(typeof mod.PROMPT_VERSION, 'string')

assert.equal(chat.chatPrompt(), core.chatPrompt())
assert.equal(advisor.advisorPrompt(), core.advisorPrompt())
assert.equal(sage.sagePrompt({ principles: 'p' }), core.sagePrompt({ principles: 'p' }))
assert.equal(executor.executorPrompt({ executorSeq: 1 }), core.executorPrompt({ executorSeq: 1 }))
assert.equal(typeof chat.STYLE_PRESET_PROMPTS.concise, 'string')
// Chat must re-read the ticket before answering status questions: board actions
// do not push a notice, so dialogue memory can be stale.
assert.ok(chat.chatPrompt().includes('必须先调用 ria_chat_status'), 'chat prompt requires a fresh ria_chat_status read for status questions')
// ria_chat_debug is a debug tool, user-initiated only, announced before use.
assert.ok(chat.chatPrompt().includes('ria_chat_debug 是调试工具'))
assert.ok(chat.chatPrompt().includes('只有在用户明确要求时才能调用'))
assert.ok(chat.chatPrompt().includes('调用前必须告诉用户'))
assert.equal(advisor.advisorPlanSystemPrompt(), coreAdvisorSystem())

const run = { runId: 'refl-test', forDate: '2026-11-20', windowStart: 1, windowEnd: 2, deadlineAt: 3, executorSessionId: 's', attempt: 1, reportFinal: '/tmp/x' }
assert.equal(reflection.reflectionInstruction(run), reflectionInstructionFromModule(run))
assert.ok(reflection.reflectionInstruction(run).includes('ria_reflect_read_context'))
assert.equal(buildRoutingPrompt({ mode: 'session', candidates: [{ id: 'a' }], request: 'x' }).system, ROUTER_SYSTEM_PROMPT)
console.log('prompts centralized ok')
