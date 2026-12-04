// Stateless LLM classifier for observed co-managed user messages.
//
// When a user speaks directly to a co-managed session (or via ria_chat_forward),
// Router runs this fast one-shot classifier to decide whether the message is an
// actionable task that should automatically open a `noWorkOrder: true` ticket
// (or resume a blocked ticket), versus casual chatter / simple Q&A.
import { createLlmModel } from './llm-model.ts'
import { clip } from '../shared/text.ts'

export const TASK_CLASSIFY_TIMEOUT_MS = 20_000
export const TASK_CLASSIFY_MAX_TOKENS = 300

export const TASK_CLASSIFY_SYSTEM_PROMPT = [
  '你是 Ria 的协管消息任务识别器。用户在协管会话里发了一条消息，判断它是否是一个值得在看板建工单跟踪的具体任务。',
  '只输出一个 JSON 对象，不要输出任何额外文字或 markdown 围栏：',
  '{"isTask":true|false,"goal":"若 isTask=true，提炼一句清晰简短的工单目标（<=120字），否则为空字符串","reason":"简短理由"}',
  '',
  '判定规则：',
  '1. isTask=true：用户明确要求动手改代码/配置/文档、排查 bug/根因、做架构分析/review、跑测试/部署/脚本、写方案或产出交付物等有明确目标的工作。',
  '2. isTask=false：纯闲聊、打招呼、简单概念问答、单纯催促（如"继续"、"好的"、"收到"、"谢谢"）、或只是确认一句简短信息。',
  '3. 宁缺毋滥：拿不准是否是独立任务时返回 isTask=false，避免在看板制造噪音。',
].join('\n')

function extractJsonObject(raw) {
  const text = String(raw == null ? '' : raw).trim()
  if (!text) return null
  const unfenced = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  const tryParse = value => {
    try {
      const parsed = JSON.parse(value)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  const direct = tryParse(unfenced)
  if (direct) return direct
  const start = unfenced.indexOf('{')
  const end = unfenced.lastIndexOf('}')
  if (start >= 0 && end > start) return tryParse(unfenced.slice(start, end + 1))
  return null
}

export function parseTaskClassification(raw) {
  const obj = extractJsonObject(raw)
  if (!obj || typeof obj.isTask !== 'boolean') return null
  const goal = typeof obj.goal === 'string' ? clip(obj.goal.trim(), 200) : ''
  const reason = typeof obj.reason === 'string' ? clip(obj.reason.trim(), 300) : ''
  return { isTask: obj.isTask, goal, reason }
}

export function buildTaskClassifyPrompt({ message = '', sessionTitle = '', sessionCwd = '' }: Record<string, any> = {}) {
  const lines = []
  if (sessionTitle) lines.push('【协管会话】' + clip(String(sessionTitle), 120))
  if (sessionCwd) lines.push('【工作目录】' + clip(String(sessionCwd), 240))
  lines.push('【用户消息】')
  lines.push(clip(String(message || ''), 2000))
  return lines.join('\n')
}

export async function classifyObservedUserMessage({
  llm,
  provider,
  model,
  reasoningEffort,
  message = '',
  sessionTitle = '',
  sessionCwd = '',
  timeoutMs = TASK_CLASSIFY_TIMEOUT_MS,
}: Record<string, any> = {}) {
  const user = buildTaskClassifyPrompt({ message, sessionTitle, sessionCwd })
  const client = createLlmModel({
    llm,
    provider,
    model,
    maxTokens: TASK_CLASSIFY_MAX_TOKENS,
    temperature: 0,
    timeoutMs,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  })
  const result = await client.generate({
    system: TASK_CLASSIFY_SYSTEM_PROMPT,
    user,
    maxTokens: TASK_CLASSIFY_MAX_TOKENS,
    temperature: 0,
    timeoutMs,
  })
  const parsed = parseTaskClassification(result.text)
  if (!parsed) return { ok: false, code: 'invalid_classification_json', raw: String(result.text || ''), latencyMs: result.latencyMs }
  return { ok: true, ...parsed, latencyMs: result.latencyMs }
}
