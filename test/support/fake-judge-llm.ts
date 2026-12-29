// Programmable in-memory JudgeLlmClient for deterministic tests.
// Supports serialized script entries, stage-scoped scripts, dirty JSON / markdown
// raw responses (parsed with the real extractJsonValue), injected errors and
// AbortSignal cancellation, plus prompt capture for leak assertions.

import type { JudgeLlmClient, JudgeLlmRequest } from '../../lib/supervisor/judge/llm-client.ts'
import { extractJsonValue } from '../../dist/supervisor/judge/llm-client.js'

export interface FakeJudgeResponse {
  value?: unknown
  raw?: string
  error?: Error | string
  abort?: boolean
  /** Optional deterministic barrier awaited before returning (no timers). */
  barrier?: Promise<void>
}

export interface FakeJudgeCall {
  request: JudgeLlmRequest
  stage: string
  system: string
  prompt: string
  text: string
}

function abortErrorFrom(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason
  const error = new Error(reason instanceof Error && reason.message.length > 0 ? reason.message : 'judge call aborted')
  error.name = 'AbortError'
  return error
}

export class FakeJudgeLlmClient implements JudgeLlmClient {
  readonly calls: FakeJudgeCall[] = []
  readonly script: FakeJudgeResponse[] = []
  readonly stageScripts = new Map<string, FakeJudgeResponse[]>()
  handler?: (req: JudgeLlmRequest, call: FakeJudgeCall) => FakeJudgeResponse | Promise<FakeJudgeResponse>

  enqueue(value: unknown): this {
    this.script.push({ value })
    return this
  }

  enqueueRaw(raw: string): this {
    this.script.push({ raw })
    return this
  }

  enqueueError(error: Error | string): this {
    this.script.push({ error })
    return this
  }

  enqueueAbort(): this {
    this.script.push({ abort: true })
    return this
  }

  enqueueForStage(stage: string, response: FakeJudgeResponse | unknown): this {
    const list = this.stageScripts.get(stage) ?? []
    const entry = response !== null && typeof response === 'object' && !Array.isArray(response)
      && ('value' in response || 'raw' in response || 'error' in response || 'abort' in response || 'barrier' in response)
      ? (response as FakeJudgeResponse)
      : { value: response }
    list.push(entry)
    this.stageScripts.set(stage, list)
    return this
  }

  reset(): void {
    this.calls.length = 0
    this.script.length = 0
    this.stageScripts.clear()
    this.handler = undefined
  }

  promptsText(): string {
    return this.calls.map(call => call.text).join('\n')
  }

  lastPrompt(): string {
    return this.calls[this.calls.length - 1]?.text ?? ''
  }

  callsForStage(stage: string): FakeJudgeCall[] {
    return this.calls.filter(call => call.stage === stage)
  }

  assertNoLeak(secrets: readonly string[]): void {
    const text = this.promptsText()
    for (const secret of secrets) {
      if (secret.length === 0) continue
      if (text.includes(secret)) throw new Error(`prompt leaked forbidden text: ${secret}`)
    }
  }

  async completeJson<T = unknown>(req: JudgeLlmRequest): Promise<T> {
    const text = [req.system ?? '', req.prompt].join('\n')
    const call: FakeJudgeCall = { request: req, stage: req.stage, system: req.system ?? '', prompt: req.prompt, text }
    this.calls.push(call)
    if (req.signal?.aborted) throw abortErrorFrom(req.signal)
    let response: FakeJudgeResponse | undefined
    if (this.handler) {
      response = await this.handler(req, call)
    } else {
      const stageList = this.stageScripts.get(req.stage)
      response = stageList && stageList.length > 0 ? stageList.shift() : this.script.shift()
    }
    if (response === undefined) {
      throw new Error(`FakeJudgeLlmClient: no scripted response for stage ${req.stage}`)
    }
    if (response.barrier) await response.barrier
    if (response.abort === true || req.signal?.aborted) throw abortErrorFrom(req.signal)
    if (response.error !== undefined) {
      throw response.error instanceof Error ? response.error : new Error(response.error)
    }
    if (response.raw !== undefined) return extractJsonValue(response.raw) as T
    return response.value as T
  }
}

export function markdownJson(value: unknown): string {
  return ['```json', JSON.stringify(value, null, 2), '```'].join('\n')
}
