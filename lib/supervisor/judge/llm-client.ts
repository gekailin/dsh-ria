// Session-less single-turn JSON LLM client for Ria's Judge layer.
// Zero timers: cancellation is entirely delegated to the caller's AbortSignal.
// Every call is logged (redacted + 32 KiB bounded by daily-logs) to judge-context.jsonl.

import { appendDailyLog } from '../../storage/daily-logs.ts'
import { truncateUtf8 } from '../../storage/rules.ts'

export interface JudgeLlmRequest {
  /** Stable prompt stage label used in judge-context logging. */
  stage: string
  system?: string
  prompt: string
  ticketId?: string | null
  executorId?: string | null
  maxTokens?: number
  temperature?: number
  signal?: AbortSignal
}

export interface JudgeLlmClient {
  completeJson<T = unknown>(req: JudgeLlmRequest): Promise<T>
}

export interface JudgeLlmRoute {
  provider: string
  model: string
  reasoningEffort?: string
}

export class JudgeLlmError extends Error {
  override readonly name: string = 'JudgeLlmError'
  readonly code: string
  constructor(message: string, code = 'judge_llm_error', options?: ErrorOptions) {
    super(message, options)
    this.code = code
  }
}

export class JudgeLlmAbortError extends JudgeLlmError {
  override readonly name = 'JudgeLlmAbortError'
  constructor(message = 'judge LLM call aborted', options?: ErrorOptions) {
    super(message, 'judge_llm_aborted', options)
  }
}

export class JudgeLlmRouteError extends JudgeLlmError {
  override readonly name = 'JudgeLlmRouteError'
  constructor(message: string) {
    super(message, 'judge_llm_route_unavailable')
  }
}

export class JudgeLlmResponseError extends JudgeLlmError {
  override readonly name = 'JudgeLlmResponseError'
  constructor(message: string) {
    super(message, 'judge_llm_response_error')
  }
}

export class JudgeLlmJsonError extends JudgeLlmError {
  override readonly name = 'JudgeLlmJsonError'
  constructor(message: string) {
    super(message, 'judge_llm_invalid_json')
  }
}

function judgeAbortError(signal: AbortSignal): JudgeLlmAbortError {
  const reason: unknown = signal.reason
  if (reason instanceof Error) {
    return new JudgeLlmAbortError(reason.message.length > 0 ? reason.message : 'judge LLM call aborted', { cause: reason })
  }
  if (typeof reason === 'string' && reason.trim().length > 0) {
    return new JudgeLlmAbortError(reason)
  }
  return new JudgeLlmAbortError()
}

function ensureNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw judgeAbortError(signal)
}

function streamReasonMessage(reason: DshJudgeStreamReason | undefined): string | undefined {
  if (reason === undefined) return undefined
  const failure = reason.failure
  if (failure instanceof Error && failure.message.length > 0) return failure.message
  if (failure !== null && typeof failure === 'object' && 'message' in failure) {
    const message = (failure as { message?: unknown }).message
    if (typeof message === 'string' && message.length > 0) return message
  }
  if (typeof failure === 'string' && failure.length > 0) return failure
  if (typeof reason.message === 'string' && reason.message.length > 0) return reason.message
  return undefined
}

// ---------------------------------------------------------------------------
// Structural DSH 0.4.0-rc.1 host slice (zero coupling with lib/executor/dsh)
// ---------------------------------------------------------------------------

export interface DshJudgeLlmControls {
  maxTokens?: number
}

export interface DshJudgeLlmCallConfig {
  provider: string
  model: string
  reasoningEffort?: string
  temperature?: number
  maxTokens?: number
  stop?: string[]
}

export type DshJudgeConfigureCall = (controls: Readonly<DshJudgeLlmControls>, model: unknown) => DshJudgeLlmControls

export interface DshJudgeMessage {
  role: 'user'
  content: ReadonlyArray<{ type: 'text'; text: string }>
}

export interface DshJudgeGenerateOptions {
  provider: string
  model: string
  reasoningEffort?: string
  system?: string
  messages: DshJudgeMessage[]
  temperature?: number
  maxTokens?: number
  stop?: string[]
  signal?: AbortSignal
}

export interface DshJudgeStreamReason {
  kind?: string
  message?: string
  failure?: unknown
}

export interface DshJudgeStreamChunk {
  type: string
  text?: string
  reason?: DshJudgeStreamReason
}

export interface DshJudgePreparedCall {
  config: DshJudgeLlmCallConfig
  stream(options: DshJudgeGenerateOptions): AsyncIterable<DshJudgeStreamChunk>
}

export interface DshJudgeProviderInfo {
  id: string
  name?: string
}

export interface DshJudgeModelInfo {
  provider?: string
  id: string
  name?: string
}

export interface DshJudgeModelCatalogSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface DshJudgeModelCatalog {
  auxiliaryAutomatic?: DshJudgeModelCatalogSelection | 'primary' | null
  default?: DshJudgeModelCatalogSelection
  groups?: ReadonlyArray<{ id: string; models: ReadonlyArray<{ id: string }> }>
}

export interface DshJudgeLlmHost {
  llm: {
    prepareCall(
      config: DshJudgeLlmCallConfig,
      signal?: AbortSignal,
      configure?: DshJudgeConfigureCall,
    ): Promise<DshJudgePreparedCall>
    listProviders(): ReadonlyArray<DshJudgeProviderInfo>
    listModels(provider: string): Promise<ReadonlyArray<DshJudgeModelInfo>>
  }
  modelController?: {
    catalog(): Promise<DshJudgeModelCatalog>
  }
  agentDefaultModel?: {
    currentSelection(): DshJudgeModelCatalogSelection
  }
}

// ---------------------------------------------------------------------------
// JSON extraction (supports Markdown code fences and prose around one object)
// ---------------------------------------------------------------------------

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false }
  }
}

/** Scan for the first balanced top-level JSON object inside arbitrary text. */
function findBalancedObject(text: string): string | null {
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== '{') continue
    let depth = 0
    let inString = false
    let escaped = false
    for (let index = start; index < text.length; index += 1) {
      const ch = text[index]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') {
        inString = true
        continue
      }
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          const candidate = text.slice(start, index + 1)
          if (tryParseJson(candidate).ok) return candidate
          break
        }
      }
    }
  }
  return null
}

/**
 * Extract a JSON value from a model response. Accepts a pure JSON document,
 * JSON inside a Markdown ```json fence, or the first valid balanced object
 * embedded in surrounding prose. Throws JudgeLlmJsonError when nothing parses.
 */
export function extractJsonValue(raw: string): unknown {
  const text = raw.trim()
  if (text.length === 0) throw new JudgeLlmJsonError('judge LLM returned an empty response')
  const direct = tryParseJson(text)
  if (direct.ok) return direct.value
  for (const match of text.matchAll(/```(?:json|JSON)?\s*([\s\S]*?)```/g)) {
    const block = match[1]
    if (typeof block !== 'string') continue
    const parsed = tryParseJson(block.trim())
    if (parsed.ok) return parsed.value
  }
  const objectText = findBalancedObject(text)
  if (objectText !== null) {
    const parsed = tryParseJson(objectText)
    if (parsed.ok) return parsed.value
  }
  throw new JudgeLlmJsonError('judge LLM response did not contain valid JSON')
}

// ---------------------------------------------------------------------------
// DshJudgeLlmClient
// ---------------------------------------------------------------------------

export interface DshJudgeLlmClientOptions {
  riaRoot: string
  host: DshJudgeLlmHost
  /** Injected clock for deterministic judge-context timestamps; defaults to Date.now. */
  clock?: { now(): number }
  /** Fixed retention or a lazy reader (e.g. () => stateConfigStore.read().settings.logRetentionDays). */
  logRetentionDays?: number | (() => number)
  /** Optional Stage-3 auxiliary model-slot resolver (highest priority route source). */
  resolveRoute?: (signal?: AbortSignal) => Promise<JudgeLlmRoute | null | undefined> | JudgeLlmRoute | null | undefined
  maxTokens?: number
  temperature?: number
  onLogError?: (error: unknown) => void
}

function isRoute(value: unknown): value is JudgeLlmRoute {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.provider === 'string' && record.provider.trim().length > 0
    && typeof record.model === 'string' && record.model.trim().length > 0
    && (record.reasoningEffort === undefined || typeof record.reasoningEffort === 'string')
}

export class DshJudgeLlmClient implements JudgeLlmClient {
  private readonly options: DshJudgeLlmClientOptions
  private readonly clock: { now(): number }

  constructor(options: DshJudgeLlmClientOptions) {
    this.options = options
    this.clock = options.clock ?? { now: () => Date.now() }
  }

  private retentionDays(): number {
    const configured = this.options.logRetentionDays
    const value = typeof configured === 'function' ? configured() : configured
    return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : 90
  }

  private log(entry: Record<string, unknown>): void {
    try {
      appendDailyLog(
        this.options.riaRoot,
        'judge-context',
        entry,
        this.clock.now(),
        this.retentionDays(),
      )
    } catch (error) {
      try { this.options.onLogError?.(error) } catch { /* logging must not break control flow */ }
    }
  }

  private async resolveRoute(signal?: AbortSignal): Promise<JudgeLlmRoute> {
    ensureNotAborted(signal)
    if (this.options.resolveRoute) {
      const route = await this.options.resolveRoute(signal)
      ensureNotAborted(signal)
      if (isRoute(route)) {
        return {
          provider: route.provider,
          model: route.model,
          ...(route.reasoningEffort !== undefined ? { reasoningEffort: route.reasoningEffort } : {}),
        }
      }
    }
    const host = this.options.host
    if (host.modelController) {
      try {
        const catalog = await host.modelController.catalog()
        ensureNotAborted(signal)
        if (isRoute(catalog.auxiliaryAutomatic)) {
          return {
            provider: catalog.auxiliaryAutomatic.provider,
            model: catalog.auxiliaryAutomatic.model,
            ...(catalog.auxiliaryAutomatic.reasoningEffort !== undefined
              ? { reasoningEffort: catalog.auxiliaryAutomatic.reasoningEffort }
              : {}),
          }
        }
      } catch (error) {
        if (signal?.aborted) throw error
      }
    }
    if (host.agentDefaultModel) {
      try {
        const selection = host.agentDefaultModel.currentSelection()
        if (isRoute(selection)) {
          return {
            provider: selection.provider,
            model: selection.model,
            ...(selection.reasoningEffort !== undefined ? { reasoningEffort: selection.reasoningEffort } : {}),
          }
        }
      } catch (error) {
        if (signal?.aborted) throw error
      }
    }
    try {
      const providers = host.llm.listProviders()
      for (const provider of providers) {
        if (typeof provider.id !== 'string' || provider.id.trim().length === 0) continue
        try {
          const models = await host.llm.listModels(provider.id)
          ensureNotAborted(signal)
          for (const model of models) {
            if (typeof model.id !== 'string' || model.id.trim().length === 0) continue
            const modelProvider = typeof model.provider === 'string' && model.provider.trim().length > 0
              ? model.provider
              : provider.id
            return { provider: modelProvider, model: model.id }
          }
        } catch (error) {
          if (signal?.aborted) throw error
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error
    }
    throw new JudgeLlmRouteError('no usable judge LLM route is available')
  }

  async completeJson<T = unknown>(req: JudgeLlmRequest): Promise<T> {
    const stage = req.stage
    const ticketId = req.ticketId ?? null
    const executorId = req.executorId ?? null
    const promptPreview = truncateUtf8(req.prompt, 4000)
    let rawResponse = ''
    this.log({ stage, ticketId, executorId, promptPreview, phase: 'request' })
    try {
      ensureNotAborted(req.signal)
      const route = await this.resolveRoute(req.signal)
      ensureNotAborted(req.signal)
      const maxTokens = req.maxTokens ?? this.options.maxTokens
      const temperature = req.temperature ?? this.options.temperature
      const config: DshJudgeLlmCallConfig = {
        provider: route.provider,
        model: route.model,
        ...(route.reasoningEffort !== undefined ? { reasoningEffort: route.reasoningEffort } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
      }
      const configure: DshJudgeConfigureCall | undefined = maxTokens !== undefined
        ? (controls) => ({ ...controls, maxTokens })
        : undefined
      const prepared = await this.options.host.llm.prepareCall(config, req.signal, configure)
      ensureNotAborted(req.signal)
      const resolved = prepared.config
      const provider = typeof resolved.provider === 'string' && resolved.provider.length > 0 ? resolved.provider : route.provider
      const model = typeof resolved.model === 'string' && resolved.model.length > 0 ? resolved.model : route.model
      const reasoningEffort = resolved.reasoningEffort ?? route.reasoningEffort
      const options: DshJudgeGenerateOptions = {
        provider,
        model,
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        ...(req.system !== undefined ? { system: req.system } : {}),
        messages: [{ role: 'user', content: [{ type: 'text', text: req.prompt }] }],
        ...(resolved.temperature !== undefined ? { temperature: resolved.temperature } : {}),
        ...(resolved.maxTokens !== undefined ? { maxTokens: resolved.maxTokens } : {}),
        ...(resolved.stop !== undefined ? { stop: [...resolved.stop] } : {}),
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
      }
      const chunks: string[] = []
      for await (const chunk of prepared.stream(options)) {
        ensureNotAborted(req.signal)
        if (chunk.type === 'text-delta') {
          if (typeof chunk.text === 'string') chunks.push(chunk.text)
          continue
        }
        if (chunk.type === 'finish') {
          const kind = chunk.reason?.kind
          if (kind === 'error' || kind === 'aborted') {
            const message = streamReasonMessage(chunk.reason)
            const detail = message !== undefined ? `: ${message}` : ''
            if (kind === 'aborted') {
              throw new JudgeLlmAbortError(`judge LLM stream finished with aborted${detail}`)
            }
            throw new JudgeLlmResponseError(`judge LLM stream finished with error${detail}`)
          }
          break
        }
      }
      ensureNotAborted(req.signal)
      rawResponse = chunks.join('')
      const value = extractJsonValue(rawResponse)
      this.log({ stage, ticketId, executorId, promptPreview, rawResponse, error: null, phase: 'response' })
      return value as T
    } catch (error) {
      this.log({
        stage,
        ticketId,
        executorId,
        promptPreview,
        rawResponse,
        error: error instanceof Error ? error.message : String(error),
        phase: 'response',
      })
      throw error
    }
  }
}
