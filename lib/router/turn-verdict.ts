// Stateless LLM verdict for executor turn/end settlement.
//
// Both managed and co-managed Executors finish turns with a final assistant
// message; managed Executors may additionally submit a ria_executor_report.
// Relying solely on the report or blindly marking no-report turns as done lets
// plain-text follow-up questions ("请选择方案 A/B") falsely close tickets.
// This module asks a fast one-shot LLM call to decide:
//   - done: work completed / answered without waiting on the user
//   - blocked_user: reply asks the user to choose, confirm, or supply info, or
//     contradicts a 'done' report
//   - failed: reply explicitly reports failure / inability to complete
import { createLlmModel } from './llm-model.ts'
import { clip, clipHeadTail } from '../shared/text.ts'

export const TURN_VERDICT_TIMEOUT_MS = 25_000
export const TURN_VERDICT_MAX_TOKENS = 400
const VALID_VERDICTS = new Set(['done', 'blocked_user', 'failed'])

export const TURN_VERDICT_SYSTEM_PROMPT = [
  '你是 Ria 的工单结单裁决器（Router Verdict）。根据工单目标、执行者最终回复（以及可选的 executor report），判断本轮结束后工单应该进入什么状态。',
  '只输出一个 JSON 对象，不要输出任何额外文字或 markdown 围栏：',
  '{"verdict":"done"|"blocked_user"|"failed","consistent":true|false,"question":"若为 blocked_user，提炼需要用户回答或确认的一句话问题，否则为空字符串","reason":"简短裁决理由"}',
  '',
  '判定规则：',
  '1. blocked_user：',
  '   - 最终回复在让用户选择方案、确认是否继续、拍板、补充缺失信息/参数/权限，或明确表示停下来等用户决定；',
  '   - 或者提供了 report(status=done)，但最终回复与 report 明显矛盾（例如回复中说明关键步骤未做、卡住或仍在反问用户），此时必须判 blocked_user 且 consistent=false。',
  '2. failed：最终回复明确说明任务失败、报错中断或无法完成（非等待用户决策）。',
  '3. done：最终回复已交付结果、回答了问题或完成了本轮任务目标，不需要用户再拍板或补充信息；若有 report(status=done)，二者一致。',
  '注意：结尾客套话（如"如有需要请告诉我"、"还有什么可以帮您"）不算 blocked_user，仍判 done。只有明确阻塞后续推进的提问/方案选择才判 blocked_user。',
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

export function parseTurnVerdict(raw) {
  const obj = extractJsonObject(raw)
  if (!obj) return null
  const verdict = typeof obj.verdict === 'string' ? obj.verdict.trim() : ''
  if (!VALID_VERDICTS.has(verdict)) return null
  const consistent = typeof obj.consistent === 'boolean' ? obj.consistent : (verdict === 'done')
  const question = typeof obj.question === 'string' ? clip(obj.question.trim(), 500) : ''
  const reason = typeof obj.reason === 'string' ? clip(obj.reason.trim(), 500) : ''
  return { verdict, consistent, question, reason }
}

export function buildTurnVerdictPrompt({ ticket, report = null, assistantText = '' }: Record<string, any> = {}) {
  const lines = []
  lines.push('【工单目标】')
  lines.push(clip(String(ticket && ticket.goal || ''), 1200) || '（无）')
  if (report) {
    lines.push('')
    lines.push('【Executor Report】')
    lines.push('status: ' + String(report.status || ''))
    if (report.summary) lines.push('summary: ' + clip(String(report.summary), 1000))
    if (Array.isArray(report.evidence) && report.evidence.length) {
      lines.push('evidence: ' + clip(report.evidence.join(' ; '), 600))
    }
  }
  lines.push('')
  lines.push('【执行者最终回复】')
  // Head+tail: a long reply keeps its closing conclusion visible; the omitted
  // middle is marked with an explicit count so truncation is never mistaken for
  // an unfinished delivery.
  lines.push(clipHeadTail(String(assistantText || ''), { head: 3000, tail: 1500 }) || '（空）')
  lines.push('')
  lines.push('【采样说明】')
  lines.push('输入中若出现 `…[中间省略 N 字符]…` 标记，说明内容被采样截断，不得因为看到省略标记就判定任务未完成；应以已展示的内容判断，拿不准时倾向判 done 或 blocked_user，不要判 failed。')
  return lines.join('\n')
}

export async function judgeTurnOutcome({
  llm,
  provider,
  model,
  reasoningEffort,
  ticket,
  report = null,
  assistantText = '',
  timeoutMs = TURN_VERDICT_TIMEOUT_MS,
}: Record<string, any> = {}) {
  const user = buildTurnVerdictPrompt({ ticket, report, assistantText })
  const client = createLlmModel({
    llm,
    provider,
    model,
    maxTokens: TURN_VERDICT_MAX_TOKENS,
    temperature: 0,
    timeoutMs,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  })
  const result = await client.generate({
    system: TURN_VERDICT_SYSTEM_PROMPT,
    user,
    maxTokens: TURN_VERDICT_MAX_TOKENS,
    temperature: 0,
    timeoutMs,
  })
  const parsed = parseTurnVerdict(result.text)
  if (!parsed) {
    return { ok: false, code: 'invalid_verdict_json', raw: String(result.text || ''), latencyMs: result.latencyMs }
  }
  return { ok: true, ...parsed, latencyMs: result.latencyMs, raw: String(result.text || '') }
}
