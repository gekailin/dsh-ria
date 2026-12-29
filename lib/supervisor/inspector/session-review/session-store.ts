/**
 * Core session reader, event normalizer, and bounded LRU cache.
 * Depends only on dsh-base core services: sessionPersistence, sessions, optional sessionProjectionCache.
 */

import type { ReadonlyRiaStorage } from '../../../storage/storage.ts'
import type {
  LiteEvent,
  ModelSelectionEntry,
  NormalizedSession,
  NormalizedTurn,
  PtcSubCallRecord,
  RawSessionEvent,
  ResolveSessionResult,
  SessionHeader,
  SessionReviewHost,
  SessionSnapshotItem,
  TokenUsage,
  ToolCallRecord,
} from './types.ts'
import {
  extractReasoningContent,
  extractTextContent,
  safeParseJson,
  stripUserNoiseDetailed,
} from './utils.ts'

const SHELL_TOOLS = new Set(['bash', 'pwsh'])
const NORMAL_TURN_ENDS = new Set(['completed', 'forked'])

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' ? (val as Record<string, unknown>) : {}
}

function extractExitCodeAndSandbox(
  toolName: string,
  text: string,
  meta: unknown,
  errorObj: unknown,
): { exitCode: number | null; sandboxDenied: boolean } {
  let exitCode: number | null = null
  let sandboxDenied = false
  const isShell = SHELL_TOOLS.has(toolName)

  const mObj = asRecord(meta)
  if (isShell && typeof mObj.exitCode === 'number') exitCode = mObj.exitCode
  const sb = asRecord(mObj.sandbox)
  if (sb.denied === true) sandboxDenied = true

  if (typeof text === 'string') {
    if (isShell && exitCode === null) {
      const m = text.match(/\[exit code:\s*(-?\d+)\]/i)
      if (m) exitCode = Number(m[1])
    }
    if (/\[sandbox:[^\]]*denied/i.test(text)) {
      sandboxDenied = true
    }
  }
  const errRec = asRecord(errorObj)
  if (typeof errRec.code === 'string' && /sandbox/i.test(errRec.code)) {
    sandboxDenied = true
  }
  return { exitCode, sandboxDenied }
}

interface PtcStartInfo {
  startTime: number
  seq: number
  parentCallId: string
  name: string
  args: unknown
}

export function normalizeSessionEvents(
  id: string,
  header: SessionHeader | undefined,
  events: readonly RawSessionEvent[],
): NormalizedSession {
  let title: string | null = null
  let cwd: string | null = header?.cwd ?? null
  let agentPreset: string | null = header?.agentPreset ?? null
  let sandboxMode: string | null = null
  let approvalPolicy: string | null = null
  let permissionPreset: string | null = null
  let latestGoal: unknown = null
  let latestTodos: unknown = null
  let latestPlan: unknown = null
  const models: ModelSelectionEntry[] = []

  const turnMap = new Map<number, NormalizedTurn>()
  const turns: NormalizedTurn[] = []
  let currentTurnNum = 0

  const toolCallById = new Map<string, ToolCallRecord>()
  const allToolCalls: ToolCallRecord[] = []
  const ptcStartBySubId = new Map<string, PtcStartInfo>()

  let totalSteps = 0
  let llmMs = 0
  let toolMs = 0
  let jobWaitMs = 0
  let compactions = 0
  let prunes = 0
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let totalTokens = 0
  let llmWindowStart: number | null = null
  const rawEventsLite: LiteEvent[] = []

  function ensureTurn(turnNum: number, seq: number | undefined, time: number | null): NormalizedTurn {
    let t = turnMap.get(turnNum)
    if (!t) {
      t = {
        turn: turnNum,
        startSeq: seq ?? 0,
        endSeq: null,
        startedAt: time ?? null,
        endedAt: null,
        durationMs: null,
        endKind: null,
        endError: null,
        steps: 0,
        userMessages: [],
        rawUserMessages: [],
        strippedUserNoise: null,
        filteredUserMessages: [],
        filteredUserSources: null,
        assistantTexts: [],
        assistantSteps: [],
        toolCalls: [],
        retries: [],
        compactions: [],
        modelSwitches: [],
        hasToolError: false,
        hasTurnError: false,
        hasAbnormalEnd: false,
        hasInterruptedStep: false,
        failedAttempts: 0,
        hasRetry: false,
        hasCompaction: false,
        hasModelSwitch: false,
        jobWaitMs: 0,
      }
      turnMap.set(turnNum, t)
      turns.push(t)
    }
    return t
  }

  let lastSeq = -1
  let lastEventAt: number | null = typeof header?.createdAt === 'number' ? header.createdAt : null

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    const type = ev.type
    const seq = typeof ev.seq === 'number' ? ev.seq : lastSeq + 1
    const time = typeof ev.time === 'number' ? ev.time : null
    const data = asRecord(ev.data)
    if (seq > lastSeq) lastSeq = seq
    if (time !== null) lastEventAt = time

    if (type === 'turn/start') {
      currentTurnNum = typeof data.turn === 'number' ? data.turn : currentTurnNum + 1
      const t = ensureTurn(currentTurnNum, seq, time)
      t.startSeq = seq
      if (time !== null) t.startedAt = time
    } else if (type === 'turn/end') {
      const tn = typeof data.turn === 'number' ? data.turn : currentTurnNum
      const t = ensureTurn(tn, seq, time)
      t.endSeq = seq
      if (time !== null) {
        t.endedAt = time
        if (t.startedAt !== null) t.durationMs = Math.max(0, time - t.startedAt)
      }
      const reason = data.reason
      if (typeof reason === 'string') {
        t.endKind = reason
      } else if (reason && typeof reason === 'object') {
        const rObj = reason as Record<string, unknown>
        t.endKind = typeof rObj.kind === 'string' ? rObj.kind : 'unknown'
        if (rObj.kind === 'error') {
          t.hasTurnError = true
          const err = rObj.error
          if (err && typeof err === 'object') {
            const eObj = err as Record<string, unknown>
            t.endError =
              (typeof eObj.code === 'string' ? eObj.code + ': ' : '') +
              (typeof eObj.message === 'string' ? eObj.message : JSON.stringify(err))
          } else {
            t.endError = err ? String(err) : 'turn error'
          }
        } else if (rObj.kind === 'aborted' && rObj.reason) {
          const subReason = rObj.reason
          if (typeof subReason === 'string') {
            t.endError = subReason
          } else if (typeof subReason === 'object' && subReason !== null) {
            const srObj = subReason as Record<string, unknown>
            t.endError = typeof srObj.kind === 'string' ? srObj.kind : JSON.stringify(subReason)
          }
        }
      }
      if (t.endKind && !NORMAL_TURN_ENDS.has(t.endKind)) {
        t.hasAbnormalEnd = true
      }
      if (t.endError) {
        rawEventsLite.push({
          seq,
          time: time ?? 0,
          turn: tn,
          type: 'turn/end',
          data: { reason: t.endError, isError: t.hasTurnError },
        })
      }
      llmWindowStart = null
    } else if (type === 'step/start') {
      const tn = typeof data.turn === 'number' ? data.turn : (currentTurnNum > 0 ? currentTurnNum : 1)
      ensureTurn(tn, seq, time)
      llmWindowStart = time
    } else if (type === 'step/end') {
      const tn = typeof data.turn === 'number' ? data.turn : (currentTurnNum > 0 ? currentTurnNum : 1)
      const t = ensureTurn(tn, seq, time)
      t.steps += 1
      totalSteps += 1
      llmWindowStart = null
    } else if (type === 'session/title') {
      if (typeof data.title === 'string' && data.title.trim()) {
        title = data.title.trim()
      }
    } else if (type === 'working-directory/change') {
      if (typeof data.cwd === 'string') cwd = data.cwd
    } else if (type === 'agent-preset/selected') {
      if (typeof data.preset === 'string') agentPreset = data.preset
      else if (typeof data.id === 'string') agentPreset = data.id
    } else if (type === 'sandbox/mode') {
      if (typeof data.mode === 'string') sandboxMode = data.mode
    } else if (type === 'approval/policy') {
      if (typeof data.policy === 'string') approvalPolicy = data.policy
    } else if (type === 'permission/preset') {
      if (typeof data.preset === 'string') permissionPreset = data.preset
    } else if (type === 'model/selection') {
      const entry: ModelSelectionEntry = {
        seq,
        time: time ?? 0,
        provider: typeof data.provider === 'string' ? data.provider : '',
        model: typeof data.model === 'string' ? data.model : '',
        reasoningEffort: typeof data.reasoningEffort === 'string' ? data.reasoningEffort : undefined,
      }
      models.push(entry)
      if (currentTurnNum > 0) {
        const t = ensureTurn(currentTurnNum, seq, time)
        t.modelSwitches.push(entry)
        if (models.length > 1) t.hasModelSwitch = true
      }
    } else if (type === 'request/header') {
      const hdr = asRecord(data.header)
      const cfg = asRecord(hdr.config)
      const defaults = asRecord(hdr.adapterDefaults)
      const provider = typeof cfg.provider === 'string' ? cfg.provider.trim() : ''
      const model = typeof cfg.model === 'string' ? cfg.model.trim() : ''
      const effort =
        defaults.reasoningEffort === true
          ? undefined
          : typeof cfg.reasoningEffort === 'string' && cfg.reasoningEffort.trim()
            ? cfg.reasoningEffort.trim()
            : undefined
      if (model) {
        const last = models.length > 0 ? models[models.length - 1] : null
        if (
          !last ||
          last.provider !== provider ||
          last.model !== model ||
          (last.reasoningEffort ?? undefined) !== effort
        ) {
          const entry: ModelSelectionEntry = {
            seq,
            time: time ?? 0,
            provider,
            model,
            ...(effort ? { reasoningEffort: effort } : {}),
          }
          models.push(entry)
          if (currentTurnNum > 0 && models.length > 1) {
            const t = ensureTurn(currentTurnNum, seq, time)
            t.modelSwitches.push(entry)
            t.hasModelSwitch = true
          }
        }
      }
    } else if (type === 'request/context') {
      const provider = typeof data.provider === 'string' ? data.provider.trim() : ''
      const model = typeof data.model === 'string' ? data.model.trim() : ''
      if (model) {
        const last = models.length > 0 ? models[models.length - 1] : null
        // Fallback only when no matching (provider, model) has already been recorded by model/selection or request/header
        if (!last || last.provider !== provider || last.model !== model) {
          models.push({
            seq,
            time: time ?? 0,
            provider,
            model,
          })
        }
      }
    } else if (type === 'goal/change') {
      latestGoal = data
    } else if (type === 'todo/write') {
      latestTodos = data.todos ?? data
    } else if (type === 'plan/mode') {
      latestPlan = data
    } else if (type === 'user/message') {
      const src = asRecord(data.source)
      const sourceKind = typeof src.kind === 'string' ? src.kind : undefined
      const rawText = extractTextContent(data.content)
      const tn = currentTurnNum > 0 ? currentTurnNum : 1
      const t = ensureTurn(tn, seq, time)
      if (!sourceKind || sourceKind === 'user' || sourceKind === 'human') {
        const { text: clean, stripped } = stripUserNoiseDetailed(rawText)
        t.userMessages.push(clean)
        t.rawUserMessages.push(rawText)
        if (stripped) {
          if (!t.strippedUserNoise) t.strippedUserNoise = {}
          if (stripped.systemReminders) {
            t.strippedUserNoise.systemReminders =
              (t.strippedUserNoise.systemReminders || 0) + stripped.systemReminders
          }
          if (stripped.timeHeaders) {
            t.strippedUserNoise.timeHeaders =
              (t.strippedUserNoise.timeHeaders || 0) + stripped.timeHeaders
          }
        }
        rawEventsLite.push({
          seq,
          time: time ?? 0,
          turn: tn,
          type,
          data: { text: clean, ...(rawText !== clean ? { rawText } : {}) },
        })
      } else {
        t.filteredUserMessages.push({
          seq,
          time: time ?? 0,
          sourceKind,
          text: rawText,
        })
        if (!t.filteredUserSources) t.filteredUserSources = {}
        t.filteredUserSources[sourceKind] = (t.filteredUserSources[sourceKind] || 0) + 1
        rawEventsLite.push({
          seq,
          time: time ?? 0,
          turn: tn,
          type,
          data: { text: rawText, sourceKind, filteredUser: true },
        })
      }
    } else if (type === 'assistant/message') {
      const tn = typeof data.turn === 'number' ? data.turn : (currentTurnNum > 0 ? currentTurnNum : 1)
      const step = typeof data.step === 'number' ? data.step : 0
      const t = ensureTurn(tn, seq, time)
      const msg = asRecord(data.message ?? data)
      const text = extractTextContent(msg.content)
      const reasoning = extractReasoningContent(msg.content)
      const usage = (data.usage && typeof data.usage === 'object' ? data.usage : null) as TokenUsage | null
      if (usage) {
        if (typeof usage.inputTokens === 'number') inputTokens += usage.inputTokens
        if (typeof usage.outputTokens === 'number') outputTokens += usage.outputTokens
        if (typeof usage.cacheReadTokens === 'number') cacheReadTokens += usage.cacheReadTokens
        if (typeof usage.totalTokens === 'number') totalTokens += usage.totalTokens
      }
      if (llmWindowStart !== null && time !== null && time >= llmWindowStart) {
        llmMs += time - llmWindowStart
      }
      llmWindowStart = null
      if (text.trim()) {
        t.assistantTexts.push(text)
      }
      const interrupted = data.interrupted === true
      if (interrupted) t.hasInterruptedStep = true
      t.assistantSteps.push({
        step,
        seq,
        time: time ?? 0,
        text,
        reasoning,
        usage,
        interrupted,
      })
      if (text.trim()) {
        rawEventsLite.push({ seq, time: time ?? 0, turn: tn, type, data: { step, text } })
      }
    } else if (type === 'assistant/attempt') {
      const tn = typeof data.turn === 'number' ? data.turn : currentTurnNum
      if (tn > 0) {
        const t = ensureTurn(tn, seq, time)
        t.failedAttempts += 1
      }
    } else if (type === 'tool/call') {
      const tn = typeof data.turn === 'number' ? data.turn : (currentTurnNum > 0 ? currentTurnNum : 1)
      llmWindowStart = null
      const step = typeof data.step === 'number' ? data.step : 0
      const t = ensureTurn(tn, seq, time)
      const args = safeParseJson(data.arguments)
      const tc: ToolCallRecord = {
        callId: String(data.callId ?? ('seq-' + seq)),
        turn: tn,
        step,
        callSeq: seq,
        resultSeq: null,
        name: String(data.name ?? 'unknown'),
        args,
        startTime: time,
        endTime: null,
        durationMs: null,
        isError: false,
        resultText: '',
        errorCode: null,
        errorReason: null,
        exitCode: null,
        sandboxDenied: false,
        subCalls: [],
      }
      toolCallById.set(tc.callId, tc)
      t.toolCalls.push(tc)
      allToolCalls.push(tc)
      rawEventsLite.push({ seq, time: time ?? 0, turn: tn, type, data: { name: tc.name, args } })
    } else if (type === 'tool/ptc-dispatch-start') {
      const subId = String(data.subCallId ?? '')
      if (subId) {
        ptcStartBySubId.set(subId, {
          startTime: time ?? 0,
          seq,
          parentCallId: String(data.rootCallId ?? data.parentCallId ?? ''),
          name: String(data.name ?? 'unknown'),
          args: data.arguments ?? {},
        })
      }
    } else if (type === 'tool/ptc-dispatch') {
      const subId = String(data.subCallId ?? ('ptc-' + seq))
      const parentId = String(data.rootCallId ?? data.parentCallId ?? '')
      const started = ptcStartBySubId.get(subId)
      const startTime = started ? started.startTime : null
      const durationMs = startTime !== null && time !== null ? Math.max(0, time - startTime) : null
      const subName = String(data.name ?? started?.name ?? 'unknown')
      const resultText = extractTextContent(data.content)
      const { exitCode, sandboxDenied } = extractExitCodeAndSandbox(subName, resultText, data.meta, data.error)
      const isError = data.isError === true || (exitCode !== null && exitCode !== 0) || sandboxDenied
      const errRec = asRecord(data.error)
      const sub: PtcSubCallRecord = {
        subCallId: subId,
        parentCallId: parentId,
        name: subName,
        args: data.arguments ?? started?.args ?? {},
        startTime,
        endTime: time,
        durationMs,
        isError,
        resultText,
        errorCode: typeof errRec.code === 'string' ? errRec.code : null,
        errorReason: typeof errRec.reason === 'string' ? errRec.reason : null,
        exitCode,
        sandboxDenied,
        seq,
      }
      const parent = toolCallById.get(parentId)
      if (parent) {
        parent.subCalls.push(sub)
        if (isError) {
          const t = turnMap.get(parent.turn)
          if (t) t.hasToolError = true
        }
        if (sub.name === 'job_output' && durationMs !== null) {
          jobWaitMs += durationMs
          const t = turnMap.get(parent.turn)
          if (t) t.jobWaitMs += durationMs
        }
      }
      const subErrParts = [sub.errorCode, sub.errorReason].filter(Boolean).join(': ')
      rawEventsLite.push({
        seq,
        time: time ?? 0,
        turn: parent?.turn ?? (currentTurnNum > 0 ? currentTurnNum : 1),
        type,
        data: {
          name: sub.name,
          args: sub.args,
          isError,
          resultText,
          ...(subErrParts ? { errorText: subErrParts } : {}),
        },
      })
    } else if (type === 'tool/result') {
      const msg = asRecord(data.message)
      const msgSrc = asRecord(msg.source)
      const callId = String(msg.toolCallId ?? msgSrc.callId ?? '')
      const tc = toolCallById.get(callId)
      const resultText = extractTextContent(msg.content)
      const { exitCode, sandboxDenied } = extractExitCodeAndSandbox(tc?.name ?? '', resultText, data.meta, data.error)
      const isError =
        msg.isError === true ||
        data.isError === true ||
        Boolean(data.error) ||
        (exitCode !== null && exitCode !== 0) ||
        sandboxDenied
      const errRec = asRecord(data.error)
      if (tc) {
        tc.resultSeq = seq
        tc.endTime = time
        if (tc.startTime !== null && time !== null) {
          tc.durationMs = Math.max(0, time - tc.startTime)
          toolMs += tc.durationMs
          if (tc.name === 'job_output') {
            jobWaitMs += tc.durationMs
            const t = turnMap.get(tc.turn)
            if (t) t.jobWaitMs += tc.durationMs
          }
        }
        tc.isError = isError
        tc.resultText = resultText
        tc.errorCode = typeof errRec.code === 'string' ? errRec.code : null
        tc.errorReason = typeof errRec.reason === 'string' ? errRec.reason : null
        tc.exitCode = exitCode
        tc.sandboxDenied = sandboxDenied
        if (isError) {
          const t = turnMap.get(tc.turn)
          if (t) t.hasToolError = true
        }
      }
      const resErrParts = [
        typeof errRec.code === 'string' ? errRec.code : null,
        typeof errRec.reason === 'string' ? errRec.reason : (typeof errRec.message === 'string' ? errRec.message : null),
      ].filter(Boolean).join(': ')
      rawEventsLite.push({
        seq,
        time: time ?? 0,
        turn: tc?.turn ?? (typeof data.turn === 'number' ? data.turn : (currentTurnNum > 0 ? currentTurnNum : 1)),
        type,
        data: {
          name: tc?.name ?? 'unknown',
          isError,
          resultText,
          ...(resErrParts ? { errorText: resErrParts } : {}),
        },
      })
    } else if (type === 'llm/retry' || type === 'llm/retry-started') {
      const tn = typeof data.turn === 'number' ? data.turn : currentTurnNum
      const t = ensureTurn(tn, seq, time)
      const errRec = asRecord(data.error)
      const reason =
        (typeof errRec.message === 'string' && errRec.message) ||
        (typeof data.reason === 'string' && data.reason) ||
        (typeof data.message === 'string' && data.message) ||
        JSON.stringify(data).slice(0, 160)
      t.retries.push({ seq, time: time ?? 0, reason, attempt: data.attempt })
      t.hasRetry = true
      rawEventsLite.push({ seq, time: time ?? 0, turn: tn, type, data: { reason } })
    } else if (
      type === 'compaction/start' ||
      type === 'compaction/end' ||
      type === 'compaction/summary' ||
      type === 'compaction/prune'
    ) {
      const tn = currentTurnNum > 0 ? currentTurnNum : 1
      const t = ensureTurn(tn, seq, time)
      if (type === 'compaction/summary') {
        compactions += 1
        t.compactions.push({ seq, time: time ?? 0, type })
        t.hasCompaction = true
      } else if (type === 'compaction/end' && data.error) {
        const compErr = String(data.error)
        t.compactions.push({ seq, time: time ?? 0, type: 'compaction/error', error: compErr })
        t.hasCompaction = true
        rawEventsLite.push({
          seq,
          time: time ?? 0,
          turn: tn,
          type: 'compaction/error',
          data: { reason: compErr, isError: true },
        })
      } else if (type === 'compaction/prune') {
        prunes += 1
        t.compactions.push({ seq, time: time ?? 0, type })
        t.hasCompaction = true
      }
    }
  }

  if (totalTokens === 0 && (inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0)) {
    totalTokens = inputTokens + outputTokens + cacheReadTokens
  }

  const createdAt = typeof header?.createdAt === 'number' ? header.createdAt : (turns[0]?.startedAt ?? null)
  const wallClockMs = createdAt !== null && lastEventAt !== null ? Math.max(0, lastEventAt - createdAt) : 0

  return {
    id,
    header,
    lastSeq,
    title,
    createdAt,
    lastEventAt,
    cwd,
    agentPreset,
    sandboxMode,
    approvalPolicy,
    permissionPreset,
    models,
    latestGoal,
    latestTodos,
    latestPlan,
    turns,
    allToolCalls,
    rawEventsLite,
    metrics: {
      turns: turns.length,
      steps: totalSteps,
      wallClockMs,
      llmMs,
      toolMs,
      jobWaitMs,
      compactions,
      prunes,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      totalTokens,
      cacheHitRate:
        inputTokens + cacheReadTokens > 0
          ? Number((cacheReadTokens / (inputTokens + cacheReadTokens)).toFixed(4))
          : 0,
    },
  }
}

interface CacheEntry {
  cacheKey: string
  normalized: NormalizedSession
}

export interface SessionReviewStoreOptions {
  getMaxCacheEntries?: () => number
  /** Optional Ria state projection; only adds the `ria` profile field to listed sessions. */
  storage?: ReadonlyRiaStorage
}

export class SessionReviewStore {
  private readonly ctx: SessionReviewHost
  private readonly getMaxCacheEntries: () => number
  private readonly storage: ReadonlyRiaStorage | undefined
  private readonly cache: Map<string, CacheEntry>

  constructor(ctx: SessionReviewHost, options: SessionReviewStoreOptions = {}) {
    this.ctx = ctx
    this.getMaxCacheEntries = options.getMaxCacheEntries ?? (() => 8)
    this.storage = options.storage
    this.cache = new Map()
  }

  async listSnapshots(signal?: AbortSignal): Promise<SessionSnapshotItem[]> {
    const persistence = this.ctx.sessionPersistence
    const persisted = await persistence.list({ signal })
    const projCache = this.ctx.sessionProjectionCache
    const workspaceRegistry = this.ctx.workspaceRegistry
    const archivedIds = workspaceRegistry?.archivedSessionIds
    const archivedSet = new Set(Array.isArray(archivedIds) ? archivedIds.map(String) : [])

    const items: SessionSnapshotItem[] = []
    for (const snap of persisted) {
      const header = snap.header
      const id = String(snap.id ?? header?.id ?? '')
      if (!id) continue

      const live = this.ctx.sessions?.get?.(id)
      const cached = header ? projCache?.cachedSnapshot?.(header) : undefined
      const values = cached?.values ?? {}

      const title =
        (typeof values.title === 'string' && values.title) ||
        (values.title && typeof values.title === 'object' && typeof values.title.title === 'string'
          ? values.title.title
          : null) ||
        null

      const stats = values.sessionStats ?? null
      const modelSel = values.modelSelection ?? null
      const turnBoundary = values.turnBoundary ?? null
      const listMeta = values.sessionListMetadata ?? null
      const mobilePush = values.mobilePushLifecycle ?? null

      const resolvedModelEntry =
        modelSel?.lastUsed ?? modelSel?.next ?? modelSel?.pending ?? modelSel
      const modelStr =
        resolvedModelEntry && typeof resolvedModelEntry.model === 'string' && resolvedModelEntry.model
          ? (resolvedModelEntry.provider ? resolvedModelEntry.provider + '/' : '') +
            resolvedModelEntry.model
          : null

      const isOpenTurn =
        turnBoundary?.openTurnStartSeq != null ||
        mobilePush?.openTurn != null

      const executor = this.storage?.getExecutor(id) ?? null
      items.push({
        sessionId: id,
        title,
        cwd: header?.cwd ?? null,
        createdAt: header?.createdAt ?? null,
        lastActiveAt: listMeta?.lastPromptAt ?? snap.mtimeMs ?? header?.createdAt ?? null,
        turns: stats?.turns ?? turnBoundary?.lastTurn ?? null,
        steps: stats?.steps ?? null,
        model: modelStr,
        parentSession: header?.parentSession ?? null,
        origin: header?.origin ?? null,
        agentPreset: header?.agentPreset ?? null,
        archived: archivedSet.has(id),
        isLive: Boolean(live),
        lastTurnStatus: isOpenTurn
          ? 'open'
          : (mobilePush?.lastTurnEnd?.reason ?? null),
        header,
        ...(executor === null
          ? {}
          : {
              ria: {
                mode: executor.mode,
                createdBy: executor.createdBy,
                tags: [...executor.tags],
                posTags: [...executor.posTags],
                negTags: [...executor.negTags],
                profiledAt: executor.profiledAt,
              },
            }),
      })
    }

    return items
  }

  async resolveSessionId(input: unknown, signal?: AbortSignal): Promise<ResolveSessionResult> {
    const raw = String(input ?? '').trim()
    if (!raw) return { error: 'session_id is required' }

    const directCandidates = raw.startsWith('session-') ? [raw] : [raw, 'session-' + raw]
    for (const cand of directCandidates) {
      if (this.ctx.sessions?.get?.(cand)) return { id: cand }
      try {
        const st = await this.ctx.sessionPersistence.stat(cand, { signal })
        if (st) return { id: String(st.id ?? cand) }
      } catch {
        // continue
      }
    }

    const lower = raw.toLowerCase()
    const bareLower = lower.startsWith('session-') ? lower.slice('session-'.length) : lower
    if (bareLower.length < 6) {
      return { error: 'Session prefix "' + raw + '" is too short (minimum 6 characters excluding "session-").' }
    }

    const all = await this.ctx.sessionPersistence.list({ signal })
    const matches: string[] = []
    for (const snap of all) {
      const id = String(snap.id ?? snap.header?.id ?? '')
      const idLower = id.toLowerCase()
      const idBare = idLower.startsWith('session-') ? idLower.slice('session-'.length) : idLower
      if (idLower.startsWith(lower) || idBare.startsWith(bareLower)) {
        matches.push(id)
      }
    }

    if (matches.length === 1) {
      const only = matches[0]
      if (only !== undefined) return { id: only }
    }
    if (matches.length === 0) return { error: 'Session not found: "' + raw + '"' }
    return {
      error: 'Ambiguous session prefix "' + raw + '" matched ' + matches.length + ' sessions.',
      candidates: matches.slice(0, 10),
    }
  }

  async loadSession(sessionId: string, signal?: AbortSignal): Promise<NormalizedSession> {
    const live = this.ctx.sessions?.get?.(sessionId)
    if (live) {
      const liveEvents = typeof live.snapshotEvents === 'function'
        ? live.snapshotEvents()
        : typeof live.events === 'function'
          ? live.events()
          : undefined
      if (liveEvents !== undefined && Array.isArray(liveEvents)) {
        const liveLastSeq =
          liveEvents.length > 0 ? (liveEvents[liveEvents.length - 1].seq ?? liveEvents.length - 1) : -1
        const liveKey = 'live:' + liveLastSeq
        const hit = this._getCache(sessionId, liveKey)
        if (hit) return hit
        const norm = normalizeSessionEvents(sessionId, live.header, liveEvents)
        this._setCache(sessionId, liveKey, norm)
        return norm
      }
    }

    // Check stat() token (revision / mtimeMs / eventCount) before opening & reading the full log
    let statKey: string | null = null
    try {
      const st = await this.ctx.sessionPersistence.stat(sessionId, { signal })
      if (st) {
        if (typeof st.revision === 'string' && st.revision) {
          statKey = 'rev:' + st.revision
        } else if (typeof st.mtimeMs === 'number') {
          statKey = 'mtime:' + st.mtimeMs + ':' + (st.eventCount ?? '') + ':' + (st.sizeBytes ?? '')
        }
      }
    } catch {
      // fall through to open/read
    }
    if (statKey) {
      const hit = this._getCache(sessionId, statKey)
      if (hit) return hit
    }

    const handle = await this.ctx.sessionPersistence.open(sessionId, 'read', { signal })
    try {
      const { events } = await handle.read(0, undefined, { signal })
      const lastSeq = events[events.length - 1]?.seq ?? (events.length > 0 ? events.length - 1 : -1)
      const seqKey = statKey ?? ('seq:' + lastSeq)
      const hit = this._getCache(sessionId, seqKey)
      if (hit) return hit
      const norm = normalizeSessionEvents(sessionId, handle.header, events)
      this._setCache(sessionId, seqKey, norm)
      return norm
    } finally {
      await handle.close()
    }
  }

  private _getCache(id: string, cacheKey: string): NormalizedSession | null {
    const entry = this.cache.get(id)
    if (!entry || entry.cacheKey !== cacheKey) return null
    this.cache.delete(id)
    this.cache.set(id, entry)
    return entry.normalized
  }

  private _setCache(id: string, cacheKey: string, normalized: NormalizedSession): void {
    const max = Math.max(1, Number(this.getMaxCacheEntries()) || 8)
    if (this.cache.has(id)) this.cache.delete(id)
    this.cache.set(id, { cacheKey, normalized })
    while (this.cache.size > max) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey !== undefined) this.cache.delete(oldestKey)
    }
  }
}
