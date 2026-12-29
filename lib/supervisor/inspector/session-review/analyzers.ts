/**
 * Pure, event-grounded diagnostic & summary analyzers over NormalizedSession.
 * Every metric is backed by deterministic DSH event fields — no fragile text-guessing heuristics.
 */

import type {
  DiagnosticCategory,
  EffectiveToolCall,
  LineageInfo,
  NormalizedSession,
  SearchScope,
  StrippedUserNoise,
  TurnDetailLevel,
  TurnOutlineFilter,
} from './types.ts'
import {
  normalizeErrorSignature,
  redactText,
  toIso,
  truncate,
  truncateDetailed,
} from './utils.ts'

const LONG_JOB_WAIT_MS = 60_000
const TMP_NON_SPILL_RE = /\/tmp\/(?!dsh-spill-)[\w./-]+/i
const MISSING_FILE_RE = /(?:no such file or directory|enoent|file not found|cannot access|does not exist)/i

/**
 * Flatten outer tool calls and PTC nested sub-calls into a uniform stream for analytics.
 * Marks parent run_code calls whose failure is already explained by a failing PTC sub-call
 * so failure clustering does not double-count the same root error.
 */
export function collectEffectiveToolCalls(session: NormalizedSession): EffectiveToolCall[] {
  const flat: EffectiveToolCall[] = []
  for (const tc of session.allToolCalls) {
    if (tc.name === 'run_code' && tc.subCalls.length > 0) {
      const hasSubError = tc.subCalls.some(s => s.isError)
      flat.push({
        kind: 'outer',
        name: tc.name,
        turn: tc.turn,
        step: tc.step,
        seq: tc.callSeq,
        args: tc.args,
        durationMs: tc.durationMs,
        isError: tc.isError,
        supersededBySubError: tc.isError && hasSubError,
        exitCode: tc.exitCode,
        sandboxDenied: tc.sandboxDenied,
        errorCode: tc.errorCode,
        errorReason: tc.errorReason,
        resultText: tc.resultText,
      })
      for (const sub of tc.subCalls) {
        flat.push({
          kind: 'ptc_sub',
          parentName: tc.name,
          name: sub.name,
          turn: tc.turn,
          step: tc.step,
          seq: sub.seq,
          args: sub.args,
          durationMs: sub.durationMs,
          isError: sub.isError,
          supersededBySubError: false,
          exitCode: sub.exitCode,
          sandboxDenied: sub.sandboxDenied,
          errorCode: sub.errorCode,
          errorReason: sub.errorReason,
          resultText: sub.resultText,
        })
      }
    } else {
      flat.push({
        kind: 'outer',
        name: tc.name,
        turn: tc.turn,
        step: tc.step,
        seq: tc.callSeq,
        args: tc.args,
        durationMs: tc.durationMs,
        isError: tc.isError,
        supersededBySubError: false,
        exitCode: tc.exitCode,
        sandboxDenied: tc.sandboxDenied,
        errorCode: tc.errorCode,
        errorReason: tc.errorReason,
        resultText: tc.resultText,
      })
    }
  }
  return flat
}

function summarizeArgs(name: string, args: unknown, redact: boolean): string {
  if (!args || typeof args !== 'object') return truncate(redactText(String(args ?? ''), redact), 160)
  const a = args as Record<string, unknown>
  if ((name === 'bash' || name === 'pwsh') && typeof a.command === 'string') {
    return truncate(redactText(a.command, redact), 180)
  }
  if (name === 'run_code' && typeof a.description === 'string') {
    return truncate(redactText(a.description, redact), 160)
  }
  if (typeof a.file_path === 'string') {
    return redactText(a.file_path, redact)
  }
  if (typeof a.path === 'string') {
    return redactText(a.path, redact)
  }
  if (typeof a.pattern === 'string') {
    return 'pattern=' + truncate(redactText(a.pattern, redact), 100)
  }
  try {
    return truncate(redactText(JSON.stringify(args), redact), 180)
  } catch {
    return ''
  }
}

export interface SummaryOptions {
  redact?: boolean
}

export interface SessionSummaryResult {
  meta: {
    sessionId: string
    title: string | null
    cwd: string | null
    createdAt: string | null
    endedAt: string | null
    wallClockMs: number
    agentPreset: string | null
    sandboxMode: string | null
    approvalPolicy: string | null
    permissionPreset: string | null
    modelsUsed: Array<{
      provider: string
      model: string
      reasoningEffort: string | null
      firstSeq: number
    }>
  }
  scale: {
    turns: number
    steps: number
    avgStepsPerTurn: number
    llmMs: number
    toolMs: number
    jobWaitMs: number
    compactions: number
    prunes: number
  }
  tokens: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    totalTokens: number
    cacheHitRate: number
  }
  toolProfile: {
    totalEffectiveCalls: number
    ptcWrapperCalls?: number
    uniqueToolsCount: number
    topToolsTruncated?: boolean
    topTools: Array<{
      name: string
      calls: number
      errors: number
      errorRate: number
      totalMs: number
    }>
    ratios: {
      readGrepGlob: number
      bash: number
      edit: number
      write: number
    }
  }
  outcome: {
    lastTurn: number
    lastTurnStatus: string
    lastTurnError: string | null
    abnormalTurnsCount: number
    abnormalEndsByKind: Record<string, number>
    interruptedStepsCount: number
    failedAttemptsCount: number
    toolErrorCount: number
    retryCount: number
    hasGoal: boolean
    goalSummary: string | null
    todosCount: number
  }
  lineage?: LineageInfo
}

interface ToolStat {
  name: string
  calls: number
  errors: number
  totalMs: number
  kind: 'outer' | 'ptc_sub'
}

export function buildSessionSummary(
  session: NormalizedSession,
  lineage: LineageInfo | null,
  opts: SummaryOptions = {},
): SessionSummaryResult {
  const redact = opts.redact !== false
  const flat = collectEffectiveToolCalls(session)

  const toolStats = new Map<string, ToolStat>()
  let effectiveCallsCount = 0
  let ptcWrapperCalls = 0
  let readGrepGlob = 0
  let bashCalls = 0
  let editCalls = 0
  let writeCalls = 0
  let toolErrorCount = 0

  for (const tc of session.allToolCalls) {
    if (tc.name === 'run_code' && tc.subCalls.length > 0) ptcWrapperCalls += 1
  }

  for (const call of flat) {
    // Skip outer run_code wrappers that expanded into ptc_sub calls unless the wrapper itself failed without a subcall error
    if (call.kind === 'outer' && call.name === 'run_code') {
      const parentTc = session.allToolCalls.find(tc => tc.callSeq === call.seq && tc.subCalls.length > 0)
      if (parentTc && (!call.isError || call.supersededBySubError)) continue
    }
    effectiveCallsCount += 1
    let s = toolStats.get(call.name)
    if (!s) {
      s = { name: call.name, calls: 0, errors: 0, totalMs: 0, kind: call.kind }
      toolStats.set(call.name, s)
    }
    s.calls += 1
    if (call.isError) {
      s.errors += 1
      if (!call.supersededBySubError) toolErrorCount += 1
    }
    if (typeof call.durationMs === 'number') s.totalMs += call.durationMs

    if (call.name === 'read' || call.name === 'grep' || call.name === 'glob') readGrepGlob += 1
    else if (call.name === 'bash' || call.name === 'pwsh') bashCalls += 1
    else if (call.name === 'edit') editCalls += 1
    else if (call.name === 'write') writeCalls += 1
  }

  const topTools = [...toolStats.values()]
    .sort((a, b) => b.calls - a.calls)
    .slice(0, 15)
    .map(s => ({
      name: s.name,
      calls: s.calls,
      errors: s.errors,
      errorRate: s.calls > 0 ? Number((s.errors / s.calls).toFixed(3)) : 0,
      totalMs: s.totalMs,
    }))

  const lastTurn = session.turns.length > 0 ? session.turns[session.turns.length - 1] : null
  const abnormalEndsByKind: Record<string, number> = {}
  let abnormalTurnsCount = 0
  let interruptedStepsCount = 0
  let failedAttemptsCount = 0
  let retryCount = 0

  for (const t of session.turns) {
    if (t.hasAbnormalEnd) {
      const k = t.endKind || 'unknown'
      abnormalEndsByKind[k] = (abnormalEndsByKind[k] || 0) + 1
      abnormalTurnsCount += 1
    } else if (t.endSeq === null) {
      abnormalEndsByKind.unclosed = (abnormalEndsByKind.unclosed || 0) + 1
      abnormalTurnsCount += 1
    }
    if (t.hasInterruptedStep) interruptedStepsCount += 1
    failedAttemptsCount += t.failedAttempts
    retryCount += t.retries.length
  }

  const modelsUsed: Array<{
    provider: string
    model: string
    reasoningEffort: string | null
    firstSeq: number
  }> = []
  const seenModels = new Set<string>()
  for (const m of session.models) {
    const key = [m.provider, m.model, m.reasoningEffort || ''].join('|')
    if (!seenModels.has(key)) {
      seenModels.add(key)
      modelsUsed.push({
        provider: m.provider,
        model: m.model,
        reasoningEffort: m.reasoningEffort ?? null,
        firstSeq: m.seq,
      })
    }
  }

  const result: SessionSummaryResult = {
    meta: {
      sessionId: session.id,
      title: session.title ? redactText(session.title, redact) : null,
      cwd: session.cwd ? redactText(session.cwd, redact) : null,
      createdAt: toIso(session.createdAt),
      endedAt: toIso(session.lastEventAt),
      wallClockMs: session.metrics.wallClockMs,
      agentPreset: session.agentPreset,
      sandboxMode: session.sandboxMode,
      approvalPolicy: session.approvalPolicy,
      permissionPreset: session.permissionPreset,
      modelsUsed,
    },
    scale: {
      turns: session.metrics.turns,
      steps: session.metrics.steps,
      avgStepsPerTurn:
        session.metrics.turns > 0
          ? Number((session.metrics.steps / session.metrics.turns).toFixed(2))
          : 0,
      llmMs: session.metrics.llmMs,
      toolMs: session.metrics.toolMs,
      jobWaitMs: session.metrics.jobWaitMs,
      compactions: session.metrics.compactions,
      prunes: session.metrics.prunes,
    },
    tokens: {
      inputTokens: session.metrics.inputTokens,
      outputTokens: session.metrics.outputTokens,
      cacheReadTokens: session.metrics.cacheReadTokens,
      totalTokens: session.metrics.totalTokens,
      cacheHitRate: session.metrics.cacheHitRate,
    },
    toolProfile: {
      totalEffectiveCalls: effectiveCallsCount,
      ...(ptcWrapperCalls > 0 ? { ptcWrapperCalls } : {}),
      uniqueToolsCount: toolStats.size,
      ...(toolStats.size > topTools.length ? { topToolsTruncated: true } : {}),
      topTools,
      ratios: {
        readGrepGlob,
        bash: bashCalls,
        edit: editCalls,
        write: writeCalls,
      },
    },
    outcome: {
      lastTurn: lastTurn ? lastTurn.turn : 0,
      lastTurnStatus: lastTurn ? (lastTurn.endKind ?? 'unclosed') : 'empty',
      lastTurnError: lastTurn?.endError ? truncate(redactText(lastTurn.endError, redact), 240) : null,
      abnormalTurnsCount,
      abnormalEndsByKind,
      interruptedStepsCount,
      failedAttemptsCount,
      toolErrorCount,
      retryCount,
      hasGoal: Boolean(session.latestGoal),
      goalSummary: session.latestGoal
        ? truncate(redactText(JSON.stringify(session.latestGoal), redact), 240)
        : null,
      todosCount: Array.isArray(session.latestTodos) ? session.latestTodos.length : 0,
    },
  }

  if (lineage) {
    result.lineage = lineage
  }
  return result
}

export interface TurnOutlineOptions {
  fromTurn?: number
  toTurn?: number
  limit?: number
  compact?: boolean
  filter?: TurnOutlineFilter
  minDurationMs?: number
  previewChars?: number
  redact?: boolean
}

export interface TurnOutlineEntry {
  turn: number
  startSeq?: number
  endSeq?: number | null
  startedAt?: string | null
  durationMs: number | null
  steps: number
  endKind: string
  endError: string | null
  userPreview: string
  assistantPreview?: string
  flags: string[]
  toolSummary: Record<string, number>
  userPreviewTruncated?: { originalChars: number }
  assistantPreviewTruncated?: { originalChars: number }
  assistantMessageCount?: number
  strippedUserNoise?: StrippedUserNoise
  filteredUserSources?: Record<string, number>
}

export interface TurnOutlineResult {
  sessionId: string
  totalTurns: number
  matchedTurns: number
  compact?: boolean
  limit: number
  range: { fromTurn: number; toTurn: number }
  hasMore: boolean
  turns: TurnOutlineEntry[]
}

export function buildTurnOutline(session: NormalizedSession, opts: TurnOutlineOptions = {}): TurnOutlineResult {
  const redact = opts.redact !== false
  const compact = opts.compact === true
  const filter: TurnOutlineFilter = opts.filter || 'all'
  const minDurationMs = typeof opts.minDurationMs === 'number' ? opts.minDurationMs : 0
  const maxPageLimit = compact ? 200 : 100
  const defaultPageLimit = compact ? 150 : 50
  const pageLimit =
    typeof opts.limit === 'number' && Number.isFinite(opts.limit)
      ? Math.min(maxPageLimit, Math.max(1, Math.trunc(opts.limit)))
      : defaultPageLimit
  const defaultPreview = compact ? 80 : 160
  const previewChars = Math.min(500, Math.max(40, Number(opts.previewChars) || defaultPreview))

  const matched: TurnOutlineEntry[] = []
  for (const t of session.turns) {
    const flags: string[] = []
    if (t.hasAbnormalEnd) flags.push('turn_' + (t.endKind || 'abnormal'))
    else if (t.endSeq === null) flags.push('turn_unclosed')
    if (t.hasInterruptedStep) flags.push('step_interrupted')
    if (t.hasToolError) flags.push('tool_error')
    if (t.hasRetry) flags.push('llm_retry')
    if (t.hasCompaction) flags.push('compaction')
    if (t.hasModelSwitch) flags.push('model_switch')
    if (t.jobWaitMs >= LONG_JOB_WAIT_MS) flags.push('long_job_wait')

    const isAbnormal = t.hasAbnormalEnd || t.endSeq === null || t.hasInterruptedStep
    if (filter === 'errors' && !t.hasTurnError && !t.hasToolError) continue
    if (filter === 'interruptions' && !isAbnormal) continue
    if (filter === 'compactions' && !t.hasCompaction) continue
    if (filter === 'long_running' && (t.durationMs ?? 0) < Math.max(minDurationMs, LONG_JOB_WAIT_MS)) continue
    if (filter === 'retries' && !t.hasRetry) continue
    if (minDurationMs > 0 && (t.durationMs ?? 0) < minDurationMs) continue

    const toolSummary: Record<string, number> = {}
    for (const tc of t.toolCalls) {
      if (tc.name === 'run_code' && tc.subCalls.length > 0) {
        for (const sub of tc.subCalls) {
          toolSummary[sub.name] = (toolSummary[sub.name] || 0) + 1
        }
      } else {
        toolSummary[tc.name] = (toolSummary[tc.name] || 0) + 1
      }
    }

    const userText = t.userMessages.join(' | ')
    const userPrev = truncateDetailed(redactText(userText, redact), previewChars)

    if (compact) {
      const compactEntry: TurnOutlineEntry = {
        turn: t.turn,
        durationMs: t.durationMs,
        steps: t.steps,
        endKind: t.endKind ?? 'unclosed',
        endError: t.endError ? truncate(redactText(t.endError, redact), 120) : null,
        userPreview: userPrev.text,
        flags,
        toolSummary,
      }
      if (userPrev.truncated) compactEntry.userPreviewTruncated = { originalChars: userPrev.originalChars }
      matched.push(compactEntry)
      continue
    }

    const assistantText = t.assistantTexts[t.assistantTexts.length - 1] ?? ''
    const assistantPrev = truncateDetailed(redactText(assistantText, redact), previewChars)

    const outlineEntry: TurnOutlineEntry = {
      turn: t.turn,
      startSeq: t.startSeq,
      endSeq: t.endSeq,
      startedAt: toIso(t.startedAt),
      durationMs: t.durationMs,
      steps: t.steps,
      endKind: t.endKind ?? 'unclosed',
      endError: t.endError ? truncate(redactText(t.endError, redact), 180) : null,
      userPreview: userPrev.text,
      assistantPreview: assistantPrev.text,
      flags,
      toolSummary,
    }
    if (userPrev.truncated) outlineEntry.userPreviewTruncated = { originalChars: userPrev.originalChars }
    if (assistantPrev.truncated) outlineEntry.assistantPreviewTruncated = { originalChars: assistantPrev.originalChars }
    if (t.assistantTexts.length > 1) outlineEntry.assistantMessageCount = t.assistantTexts.length
    if (t.strippedUserNoise) outlineEntry.strippedUserNoise = t.strippedUserNoise
    if (t.filteredUserSources) outlineEntry.filteredUserSources = t.filteredUserSources

    matched.push(outlineEntry)
  }

  const hasExplicitFrom = typeof opts.fromTurn === 'number' && Number.isFinite(opts.fromTurn)
  const hasExplicitTo = typeof opts.toTurn === 'number' && Number.isFinite(opts.toTurn)
  const hasExplicitLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit)
  const lastTurnNum = session.turns[session.turns.length - 1]?.turn ?? pageLimit
  const fromTurn = hasExplicitFrom ? Math.max(1, Math.trunc(opts.fromTurn as number)) : 1
  const toTurn = hasExplicitTo
    ? Math.max(fromTurn, Math.trunc(opts.toTurn as number))
    : filter !== 'all'
      ? Math.max(fromTurn, lastTurnNum)
      : fromTurn + pageLimit - 1

  const inRange = matched.filter(item => item.turn >= fromTurn && item.turn <= toTurn)
  const cap = hasExplicitTo && !hasExplicitLimit ? maxPageLimit : pageLimit
  const truncatedByCap = inRange.length > cap
  const ranged = truncatedByCap ? inRange.slice(0, cap) : inRange
  const actualToTurn = ranged[ranged.length - 1]?.turn ?? toTurn
  const hasMore =
    truncatedByCap ||
    matched.some(item => item.turn > (hasExplicitTo && !truncatedByCap ? toTurn : actualToTurn))

  return {
    sessionId: session.id,
    totalTurns: session.turns.length,
    matchedTurns: matched.length,
    ...(compact ? { compact: true } : {}),
    limit: cap,
    range: { fromTurn, toTurn: hasExplicitTo && !truncatedByCap ? toTurn : actualToTurn },
    hasMore,
    turns: ranged,
  }
}

export interface TurnDetailsOptions {
  turns?: number[]
  detail?: TurnDetailLevel
  maxCharsPerBlock?: number
  includeReasoning?: boolean
  includeUserNoise?: boolean
  redact?: boolean
}

export interface TurnDetailAssistantStep {
  step: number
  seq: number
  text: string
  interrupted?: boolean
  textTruncated?: { originalChars: number }
  reasoning?: string
  reasoningTruncated?: { originalChars: number }
}

export interface TurnDetailSubCall {
  seq: number
  name: string
  durationMs: number | null
  isError: boolean
  exitCode: number | null
  sandboxDenied?: boolean
  args: string
  argsSummarized?: true
  result: string
  argsTruncated?: { originalChars: number }
  resultTruncated?: { originalChars: number }
}

export interface TurnDetailToolCall {
  step: number
  seq: number
  name: string
  durationMs: number | null
  isError: boolean
  exitCode: number | null
  sandboxDenied?: boolean
  args: string
  argsSummarized?: true
  result: string
  argsTruncated?: { originalChars: number }
  resultTruncated?: { originalChars: number }
  subCalls?: TurnDetailSubCall[]
}

export interface TurnDetailFilteredUserMessage {
  seq: number
  time: string | null
  sourceKind: string
  text: string
  textTruncated?: { originalChars: number }
}

export interface TurnDetailEntry {
  turn: number
  startedAt: string | null
  endedAt: string | null
  durationMs: number | null
  steps: number
  endKind: string
  endError: string | null
  userMessages: string[]
  strippedUserNoise?: StrippedUserNoise
  filteredUserSources?: Record<string, number>
  filteredUserMessages?: TurnDetailFilteredUserMessage[]
  userMessagesTruncated?: Array<{ index: number; originalChars: number }>
  assistantMessages?: string[]
  assistantMessagesTruncated?: Array<{ index: number; originalChars: number }>
  assistantSteps?: TurnDetailAssistantStep[]
  toolCalls?: TurnDetailToolCall[]
  retries?: Array<{ seq: number; time: string | null; reason: string }>
  compactions?: Array<{ seq: number; type: string; error?: string }>
}

export interface TurnDetailsResult {
  sessionId: string
  requestedTurns: number[]
  droppedRequestedTurns?: number[]
  missingTurns?: number[]
  turns: TurnDetailEntry[]
}

export function buildTurnDetails(session: NormalizedSession, opts: TurnDetailsOptions = {}): TurnDetailsResult {
  const redact = opts.redact !== false
  const detail: TurnDetailLevel = opts.detail || 'tools'
  const maxChars = Math.min(8000, Math.max(200, Number(opts.maxCharsPerBlock) || 1500))
  const includeReasoning = opts.includeReasoning === true
  const includeUserNoise = opts.includeUserNoise === true
  const allRequested = Array.isArray(opts.turns)
    ? [...new Set(opts.turns.map(Number).filter(Number.isFinite))]
    : []
  const requested = allRequested.slice(0, 10)
  const droppedRequestedTurns = allRequested.slice(10)
  const wantedSet = new Set(requested)

  const out: TurnDetailEntry[] = []
  for (const t of session.turns) {
    if (!wantedSet.has(t.turn)) continue

    const userSource =
      includeUserNoise && Array.isArray(t.rawUserMessages) ? t.rawUserMessages : t.userMessages
    const userTrunc: Array<{ index: number; originalChars: number }> = []
    const userMessages = userSource.map((m, idx) => {
      const r = truncateDetailed(redactText(m, redact), maxChars)
      if (r.truncated) userTrunc.push({ index: idx, originalChars: r.originalChars })
      return r.text
    })

    const item: TurnDetailEntry = {
      turn: t.turn,
      startedAt: toIso(t.startedAt),
      endedAt: toIso(t.endedAt),
      durationMs: t.durationMs,
      steps: t.steps,
      endKind: t.endKind ?? 'unclosed',
      endError: t.endError ? truncate(redactText(t.endError, redact), maxChars) : null,
      userMessages,
    }
    if (!includeUserNoise) {
      if (t.strippedUserNoise) item.strippedUserNoise = t.strippedUserNoise
      if (t.filteredUserSources) item.filteredUserSources = t.filteredUserSources
    } else if (t.filteredUserMessages.length > 0) {
      item.filteredUserMessages = t.filteredUserMessages.map(fm => {
        const r = truncateDetailed(redactText(fm.text, redact), maxChars)
        const rec: TurnDetailFilteredUserMessage = {
          seq: fm.seq,
          time: toIso(fm.time),
          sourceKind: fm.sourceKind,
          text: r.text,
        }
        if (r.truncated) rec.textTruncated = { originalChars: r.originalChars }
        return rec
      })
    }
    if (userTrunc.length > 0) {
      item.userMessagesTruncated = userTrunc
    }

    if (detail === 'messages') {
      const asstTrunc: Array<{ index: number; originalChars: number }> = []
      item.assistantMessages = t.assistantTexts.map((m, idx) => {
        const r = truncateDetailed(redactText(m, redact), maxChars)
        if (r.truncated) asstTrunc.push({ index: idx, originalChars: r.originalChars })
        return r.text
      })
      if (asstTrunc.length > 0) item.assistantMessagesTruncated = asstTrunc
    } else {
      item.assistantSteps = t.assistantSteps.map(s => {
        const textRes = truncateDetailed(redactText(s.text, redact), maxChars)
        const entry: TurnDetailAssistantStep = {
          step: s.step,
          seq: s.seq,
          text: textRes.text,
          ...(s.interrupted ? { interrupted: true } : {}),
        }
        if (textRes.truncated) {
          entry.textTruncated = { originalChars: textRes.originalChars }
        }
        if (includeReasoning && s.reasoning) {
          const reasonRes = truncateDetailed(redactText(s.reasoning, redact), maxChars)
          entry.reasoning = reasonRes.text
          if (reasonRes.truncated) {
            entry.reasoningTruncated = { originalChars: reasonRes.originalChars }
          }
        }
        return entry
      })

      item.toolCalls = t.toolCalls.map(tc => {
        const argsRaw = detail === 'full' ? redactText(JSON.stringify(tc.args), redact) : null
        const argsRes = detail === 'full' ? truncateDetailed(argsRaw, maxChars) : null
        const resLimit = detail === 'full' ? maxChars : Math.min(maxChars, 500)
        const resRes = truncateDetailed(redactText(tc.resultText, redact), resLimit)

        const base: TurnDetailToolCall = {
          step: tc.step,
          seq: tc.callSeq,
          name: tc.name,
          durationMs: tc.durationMs,
          isError: tc.isError,
          exitCode: tc.exitCode,
          ...(tc.sandboxDenied ? { sandboxDenied: true } : {}),
          args: detail === 'full' && argsRes ? argsRes.text : summarizeArgs(tc.name, tc.args, redact),
          ...(detail !== 'full' ? { argsSummarized: true as const } : {}),
          result: resRes.text,
        }
        if (detail === 'full' && argsRes?.truncated) {
          base.argsTruncated = { originalChars: argsRes.originalChars }
        }
        if (resRes.truncated) {
          base.resultTruncated = { originalChars: resRes.originalChars }
        }
        if (tc.subCalls.length > 0) {
          base.subCalls = tc.subCalls.map(sub => {
            const subArgsRes =
              detail === 'full'
                ? truncateDetailed(redactText(JSON.stringify(sub.args), redact), maxChars)
                : null
            const subResLimit = detail === 'full' ? maxChars : Math.min(maxChars, 400)
            const subResRes = truncateDetailed(redactText(sub.resultText, redact), subResLimit)
            const subOut: TurnDetailSubCall = {
              seq: sub.seq,
              name: sub.name,
              durationMs: sub.durationMs,
              isError: sub.isError,
              exitCode: sub.exitCode,
              ...(sub.sandboxDenied ? { sandboxDenied: true } : {}),
              args: detail === 'full' && subArgsRes ? subArgsRes.text : summarizeArgs(sub.name, sub.args, redact),
              ...(detail !== 'full' ? { argsSummarized: true as const } : {}),
              result: subResRes.text,
            }
            if (detail === 'full' && subArgsRes?.truncated) {
              subOut.argsTruncated = { originalChars: subArgsRes.originalChars }
            }
            if (subResRes.truncated) {
              subOut.resultTruncated = { originalChars: subResRes.originalChars }
            }
            return subOut
          })
        }
        return base
      })

      if (t.retries.length > 0) {
        item.retries = t.retries.map(r => ({
          seq: r.seq,
          time: toIso(r.time),
          reason: truncate(redactText(r.reason, redact), 240),
        }))
      }
      if (t.compactions.length > 0) {
        item.compactions = t.compactions.map(c => ({
          seq: c.seq,
          type: c.type,
          ...(c.error ? { error: truncate(redactText(c.error, redact), 200) } : {}),
        }))
      }
    }

    out.push(item)
  }

  const foundSet = new Set(out.map(item => item.turn))
  const missingTurns = requested.filter(tn => !foundSet.has(tn))

  return {
    sessionId: session.id,
    requestedTurns: requested,
    ...(droppedRequestedTurns.length > 0 ? { droppedRequestedTurns } : {}),
    ...(missingTurns.length > 0 ? { missingTurns } : {}),
    turns: out,
  }
}

export interface DiagnosticsOptions {
  categories?: DiagnosticCategory[]
  topN?: number
  samplesPerGroup?: number
  redact?: boolean
}

const ALL_CATEGORIES: DiagnosticCategory[] = [
  'tool_failures',
  'tmp_sandbox',
  'interruptions',
  'file_hotspots',
  'job_waits',
  'retries',
]

export interface ToolFailureCluster {
  tool: string
  signature: string
  sandboxDenied: boolean
  count: number
  firstTurn: number
  lastTurn: number
  samples: Array<{
    turn: number
    seq: number
    exitCode: number | null
    args: string
    errorPreview: string
  }>
}

export interface DiagnosticsMap {
  tool_failures?: {
    totalToolFailures: number
    totalTurnErrors: number
    totalClusters: number
    clustersTruncated?: boolean
    clusters: ToolFailureCluster[]
    turnErrorsTruncated?: boolean
    turnErrors: Array<{ turn: number; seq: number | null; error: string }>
  }
  tmp_sandbox?: {
    tmpMissingFileFailureCount: number
    samplesTruncated?: boolean
    samples: Array<{
      turn: number
      seq: number
      tool: string
      args: string
      errorPreview: string
    }>
  }
  interruptions?: {
    abnormalTurnsCount: number
    byKind: Record<string, number>
    interruptedStepsCount: number
    failedAttemptsCount: number
    samplesTruncated?: boolean
    samples: Array<{
      turn: number
      seq: number
      kind: string
      error: string | null
      interruptedStep?: boolean
      failedAttempts?: number
    }>
    compactionCount: number
    pruneCount: number
    totalCompactionEvents: number
    compactionEventsTruncated?: boolean
    compactionEvents: Array<{
      turn: number
      seq: number
      type: string
      error?: string
    }>
  }
  file_hotspots?: {
    uniqueFilesTouched: number
    totalWriteHotspots: number
    writeHotspotsTruncated?: boolean
    writeHotspots: Array<{
      path: string
      reads: number
      edits: number
      writes: number
      totalOps: number
      lastTurn: number
    }>
    totalReadHotspots: number
    readHotspotsTruncated?: boolean
    readHotspots: Array<{
      path: string
      reads: number
      edits: number
      writes: number
      totalOps: number
      lastTurn: number
    }>
  }
  job_waits?: {
    jobOutputCalls: number
    totalJobWaitMs: number
    longJobWaitThresholdMs: number
    longJobWaitCount: number
    longJobWaitSamplesTruncated?: boolean
    longJobWaitSamples: Array<{ turn: number; seq: number; durationMs: number }>
  }
  retries?: {
    totalRetries: number
    samplesTruncated?: boolean
    samples: Array<{ turn: number; seq: number; time: string | null; reason: string }>
  }
}

export interface DiagnosticsResult {
  sessionId: string
  turns: number
  diagnostics: DiagnosticsMap
}

export function runDiagnostics(session: NormalizedSession, opts: DiagnosticsOptions = {}): DiagnosticsResult {
  const redact = opts.redact !== false
  const cats = new Set<DiagnosticCategory>(
    Array.isArray(opts.categories) && opts.categories.length > 0 ? opts.categories : ALL_CATEGORIES,
  )
  const topN = Math.min(30, Math.max(1, Number(opts.topN) || 10))
  const samplesPerGroup = Math.min(10, Math.max(1, Number(opts.samplesPerGroup) || 3))

  const flat = collectEffectiveToolCalls(session)
  const diagnostics: DiagnosticsMap = {}
  const report: DiagnosticsResult = {
    sessionId: session.id,
    turns: session.turns.length,
    diagnostics,
  }

  // 1. Tool failures clustering (no double-counting parent run_code when a subcall already failed)
  if (cats.has('tool_failures')) {
    const groups = new Map<string, ToolFailureCluster>()
    let totalFailures = 0

    for (const call of flat) {
      if (!call.isError || call.supersededBySubError) continue
      totalFailures += 1
      const rawErr =
        call.errorReason || call.resultText || call.errorCode || ('exitCode=' + call.exitCode)
      const sig = normalizeErrorSignature(redactText(rawErr, redact), call.exitCode)
      const key = call.name + ' :: ' + (call.sandboxDenied ? '[sandbox_denied] ' : '') + sig
      let g = groups.get(key)
      if (!g) {
        g = {
          tool: call.name,
          signature: sig,
          sandboxDenied: call.sandboxDenied,
          count: 0,
          firstTurn: call.turn,
          lastTurn: call.turn,
          samples: [],
        }
        groups.set(key, g)
      }
      g.count += 1
      g.lastTurn = call.turn
      if (g.samples.length < samplesPerGroup) {
        g.samples.push({
          turn: call.turn,
          seq: call.seq,
          exitCode: call.exitCode,
          args: summarizeArgs(call.name, call.args, redact),
          errorPreview: truncate(redactText(rawErr, redact), 240),
        })
      }
    }

    const turnErrors = session.turns
      .filter(t => t.hasTurnError)
      .map(t => ({
        turn: t.turn,
        seq: t.endSeq,
        error: truncate(redactText(t.endError || 'turn error', redact), 240),
      }))

    const sortedClusters = [...groups.values()].sort((a, b) => b.count - a.count)
    diagnostics.tool_failures = {
      totalToolFailures: totalFailures,
      totalTurnErrors: turnErrors.length,
      totalClusters: sortedClusters.length,
      ...(sortedClusters.length > topN ? { clustersTruncated: true } : {}),
      clusters: sortedClusters.slice(0, topN),
      ...(turnErrors.length > topN ? { turnErrorsTruncated: true } : {}),
      turnErrors: turnErrors.slice(0, topN),
    }
  }

  // 2. /tmp sandbox isolation trap (strict: excludes /tmp/dsh-spill-* and requires missing-file error)
  if (cats.has('tmp_sandbox')) {
    const tmpFailures: NonNullable<DiagnosticsMap['tmp_sandbox']>['samples'] = []

    for (const call of flat) {
      if (!call.isError || call.supersededBySubError) continue
      const argStr = typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {})
      const errText = call.errorReason || call.resultText || ''
      const hasTmpNonSpill = TMP_NON_SPILL_RE.test(argStr) || TMP_NON_SPILL_RE.test(errText)
      if (hasTmpNonSpill && MISSING_FILE_RE.test(errText)) {
        tmpFailures.push({
          turn: call.turn,
          seq: call.seq,
          tool: call.name,
          args: summarizeArgs(call.name, call.args, redact),
          errorPreview: truncate(redactText(errText, redact), 220),
        })
      }
    }

    diagnostics.tmp_sandbox = {
      tmpMissingFileFailureCount: tmpFailures.length,
      ...(tmpFailures.length > topN ? { samplesTruncated: true } : {}),
      samples: tmpFailures.slice(0, topN),
    }
  }

  // 3. Abnormal interruptions & context compactions (100% event-grounded)
  if (cats.has('interruptions')) {
    const byKind: Record<string, number> = {}
    const abnormalTurns: NonNullable<DiagnosticsMap['interruptions']>['samples'] = []
    const compactionEvents: NonNullable<DiagnosticsMap['interruptions']>['compactionEvents'] = []
    let interruptedStepsCount = 0
    let failedAttemptsCount = 0

    for (const t of session.turns) {
      failedAttemptsCount += t.failedAttempts
      if (t.hasInterruptedStep) interruptedStepsCount += 1

      if (t.hasAbnormalEnd || t.endSeq === null) {
        const kind = t.hasAbnormalEnd ? (t.endKind || 'unknown') : 'unclosed'
        byKind[kind] = (byKind[kind] || 0) + 1
        abnormalTurns.push({
          turn: t.turn,
          seq: t.endSeq ?? t.startSeq,
          kind,
          error: t.endError ? truncate(redactText(t.endError, redact), 200) : null,
          ...(t.hasInterruptedStep ? { interruptedStep: true } : {}),
          ...(t.failedAttempts > 0 ? { failedAttempts: t.failedAttempts } : {}),
        })
      }
      if (t.hasCompaction) {
        for (const c of t.compactions) {
          compactionEvents.push({
            turn: t.turn,
            seq: c.seq,
            type: c.type,
            ...(c.error ? { error: truncate(redactText(c.error, redact), 180) } : {}),
          })
        }
      }
    }

    diagnostics.interruptions = {
      abnormalTurnsCount: abnormalTurns.length,
      byKind,
      interruptedStepsCount,
      failedAttemptsCount,
      ...(abnormalTurns.length > topN ? { samplesTruncated: true } : {}),
      samples: abnormalTurns.slice(0, topN),
      compactionCount: session.metrics.compactions,
      pruneCount: session.metrics.prunes,
      totalCompactionEvents: compactionEvents.length,
      ...(compactionEvents.length > topN ? { compactionEventsTruncated: true } : {}),
      compactionEvents: compactionEvents.slice(0, topN),
    }
  }

  // 4. File hotspots (strictly from structured read/edit/write tool file_path arguments)
  if (cats.has('file_hotspots')) {
    const fileMap = new Map<string, {
      path: string
      reads: number
      edits: number
      writes: number
      totalOps: number
      lastTurn: number
    }>()

    for (const call of flat) {
      const a = call.args && typeof call.args === 'object' ? (call.args as Record<string, unknown>) : {}
      const fp = typeof a.file_path === 'string' ? a.file_path : null
      if (fp && (call.name === 'read' || call.name === 'edit' || call.name === 'write')) {
        let f = fileMap.get(fp)
        if (!f) {
          f = { path: redactText(fp, redact), reads: 0, edits: 0, writes: 0, totalOps: 0, lastTurn: call.turn }
          fileMap.set(fp, f)
        }
        if (call.name === 'read') f.reads += 1
        else if (call.name === 'edit') f.edits += 1
        else if (call.name === 'write') f.writes += 1
        f.totalOps += 1
        f.lastTurn = call.turn
      }
    }

    const allWriteHotspots = [...fileMap.values()]
      .filter(f => f.edits + f.writes > 0)
      .sort((a, b) => (b.edits + b.writes) - (a.edits + a.writes) || b.totalOps - a.totalOps)

    const allReadHotspots = [...fileMap.values()]
      .filter(f => f.reads > 0)
      .sort((a, b) => b.reads - a.reads)

    diagnostics.file_hotspots = {
      uniqueFilesTouched: fileMap.size,
      totalWriteHotspots: allWriteHotspots.length,
      ...(allWriteHotspots.length > topN ? { writeHotspotsTruncated: true } : {}),
      writeHotspots: allWriteHotspots.slice(0, topN),
      totalReadHotspots: allReadHotspots.length,
      ...(allReadHotspots.length > topN ? { readHotspotsTruncated: true } : {}),
      readHotspots: allReadHotspots.slice(0, topN),
    }
  }

  // 5. Background job waits (unified 60s threshold with turn_outline)
  if (cats.has('job_waits')) {
    const longJobWaits: Array<{ turn: number; seq: number; durationMs: number }> = []
    let jobOutputCalls = 0

    for (const call of flat) {
      if (call.name === 'job_output') {
        jobOutputCalls += 1
        if (typeof call.durationMs === 'number' && call.durationMs >= LONG_JOB_WAIT_MS) {
          longJobWaits.push({
            turn: call.turn,
            seq: call.seq,
            durationMs: call.durationMs,
          })
        }
      }
    }

    const sortedLongWaits = longJobWaits.sort((a, b) => b.durationMs - a.durationMs)
    diagnostics.job_waits = {
      jobOutputCalls,
      totalJobWaitMs: session.metrics.jobWaitMs,
      longJobWaitThresholdMs: LONG_JOB_WAIT_MS,
      longJobWaitCount: sortedLongWaits.length,
      ...(sortedLongWaits.length > topN ? { longJobWaitSamplesTruncated: true } : {}),
      longJobWaitSamples: sortedLongWaits.slice(0, topN),
    }
  }

  // 6. Retries & model stability
  if (cats.has('retries')) {
    const allRetries: NonNullable<DiagnosticsMap['retries']>['samples'] = []
    for (const t of session.turns) {
      for (const r of t.retries) {
        allRetries.push({
          turn: t.turn,
          seq: r.seq,
          time: toIso(r.time),
          reason: truncate(redactText(r.reason, redact), 200),
        })
      }
    }
    diagnostics.retries = {
      totalRetries: allRetries.length,
      ...(allRetries.length > topN ? { samplesTruncated: true } : {}),
      samples: allRetries.slice(0, topN),
    }
  }

  return report
}

export interface SearchOptions {
  pattern: string
  scope?: SearchScope[]
  fromTurn?: number
  toTurn?: number
  caseSensitive?: boolean
  limit?: number
  includeUserNoise?: boolean
  redact?: boolean
}

export interface SearchHit {
  turn: number
  seq: number
  scope: SearchScope
  tool?: string
  sourceKind?: string
  snippet: string
}

export type SearchEventsResult =
  | { error: string }
  | {
      sessionId: string
      pattern: string
      totalMatches: number
      shown: number
      truncated: boolean
      skippedFilteredUserEvents?: number
      hits: SearchHit[]
    }

export function searchSessionEvents(session: NormalizedSession, opts: SearchOptions): SearchEventsResult {
  const redact = opts.redact !== false
  const rawPattern = String(opts.pattern ?? '').trim()
  if (!rawPattern) return { error: 'pattern is required' }

  let regex: RegExp
  try {
    regex = new RegExp(rawPattern, opts.caseSensitive ? '' : 'i')
  } catch (e) {
    return { error: 'Invalid regex pattern: ' + String((e as Error).message || e) }
  }

  const scopes = new Set<SearchScope>(
    Array.isArray(opts.scope) && opts.scope.length > 0
      ? opts.scope
      : ['user', 'assistant', 'tool_args', 'tool_result', 'error'],
  )
  const fromTurn = typeof opts.fromTurn === 'number' ? opts.fromTurn : 1
  const toTurn = typeof opts.toTurn === 'number' ? opts.toTurn : Number.MAX_SAFE_INTEGER
  const limit = Math.min(100, Math.max(1, Number(opts.limit) || 30))

  const includeUserNoise = opts.includeUserNoise === true
  const hits: SearchHit[] = []
  let totalMatches = 0
  let skippedFilteredUserEvents = 0

  function checkText(text: string | undefined, meta: Omit<SearchHit, 'snippet'>): void {
    if (!text) return
    const target = redactText(text, redact)
    const m = regex.exec(target)
    if (!m) return
    totalMatches += 1
    if (hits.length >= limit) return
    const idx = m.index
    const start = Math.max(0, idx - 100)
    const end = Math.min(target.length, idx + m[0].length + 140)
    const snippet = (start > 0 ? '...' : '') + target.slice(start, end) + (end < target.length ? '...' : '')
    hits.push({
      ...meta,
      snippet,
    })
  }

  for (const ev of session.rawEventsLite) {
    if (ev.turn < fromTurn || ev.turn > toTurn) continue
    if (ev.type === 'user/message' && scopes.has('user')) {
      if (ev.data.filteredUser && !includeUserNoise) {
        skippedFilteredUserEvents += 1
        continue
      }
      const userText = includeUserNoise && ev.data.rawText ? ev.data.rawText : ev.data.text
      checkText(userText, {
        turn: ev.turn,
        seq: ev.seq,
        scope: 'user',
        ...(ev.data.sourceKind ? { sourceKind: ev.data.sourceKind } : {}),
      })
    } else if (ev.type === 'assistant/message' && scopes.has('assistant')) {
      checkText(ev.data.text, { turn: ev.turn, seq: ev.seq, scope: 'assistant' })
    } else if (ev.type === 'tool/call' && scopes.has('tool_args')) {
      const s = typeof ev.data.args === 'string' ? ev.data.args : JSON.stringify(ev.data.args ?? {})
      checkText(s, { turn: ev.turn, seq: ev.seq, scope: 'tool_args', tool: ev.data.name })
    } else if (ev.type === 'tool/result' || ev.type === 'tool/ptc-dispatch') {
      if (ev.type === 'tool/ptc-dispatch' && scopes.has('tool_args')) {
        const s = typeof ev.data.args === 'string' ? ev.data.args : JSON.stringify(ev.data.args ?? {})
        checkText(s, { turn: ev.turn, seq: ev.seq, scope: 'tool_args', tool: ev.data.name })
      }
      const wantResult = scopes.has('tool_result')
      const wantError = Boolean(ev.data.isError) && scopes.has('error')
      if (wantResult || wantError) {
        const combined =
          wantError && ev.data.errorText
            ? [ev.data.errorText, ev.data.resultText].filter(Boolean).join('\n')
            : ev.data.resultText
        const hitScope: SearchScope = wantError && !wantResult ? 'error' : ev.data.isError && wantError ? 'error' : 'tool_result'
        checkText(combined, {
          turn: ev.turn,
          seq: ev.seq,
          scope: hitScope,
          tool: ev.data.name,
        })
      }
    } else if ((ev.type === 'llm/retry' || ev.type === 'llm/retry-started') && scopes.has('error')) {
      checkText(ev.data.reason, { turn: ev.turn, seq: ev.seq, scope: 'error', tool: 'llm/retry' })
    } else if (ev.type === 'turn/end' && scopes.has('error')) {
      checkText(ev.data.reason, { turn: ev.turn, seq: ev.seq, scope: 'error', tool: 'turn/end' })
    } else if (ev.type === 'compaction/error' && scopes.has('error')) {
      checkText(ev.data.reason, { turn: ev.turn, seq: ev.seq, scope: 'error', tool: 'compaction/error' })
    }
  }

  return {
    sessionId: session.id,
    pattern: rawPattern,
    totalMatches,
    shown: hits.length,
    truncated: totalMatches > hits.length,
    ...(skippedFilteredUserEvents > 0 ? { skippedFilteredUserEvents } : {}),
    hits,
  }
}
