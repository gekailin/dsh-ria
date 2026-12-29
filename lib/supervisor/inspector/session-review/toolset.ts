import type { ReadonlyRiaStorage } from '../../../storage/storage.ts'
import {
  buildSessionSummary,
  buildTurnDetails,
  buildTurnOutline,
  runDiagnostics,
  searchSessionEvents,
} from './analyzers.ts'
import {
  DIAGNOSE_OUTPUT,
  DIAGNOSE_PARAMS,
  LIST_SESSIONS_OUTPUT,
  LIST_SESSIONS_PARAMS,
  READ_TURNS_OUTPUT,
  READ_TURNS_PARAMS,
  SEARCH_EVENTS_OUTPUT,
  SEARCH_EVENTS_PARAMS,
  SESSION_SUMMARY_OUTPUT,
  SESSION_SUMMARY_PARAMS,
  TURN_OUTLINE_OUTPUT,
  TURN_OUTLINE_PARAMS,
  validateToolArgs,
} from './schemas.ts'
import type { FieldConstraint } from './schemas.ts'
import { SessionReviewStore } from './session-store.ts'
import type {
  DiagnosticCategory,
  LineageInfo,
  SessionReviewHost,
  SessionSnapshotItem,
  SearchScope,
  ToolExecutionContext,
  ToolOutputSpec,
  TurnDetailLevel,
  TurnOutlineFilter,
} from './types.ts'
import { parseTimeMs, redactText, toIso } from './utils.ts'

export const INSPECTOR_SESSION_REVIEW_TOOL_NAMES = [
  'ria_inspector_list_sessions',
  'ria_inspector_session_summary',
  'ria_inspector_turn_outline',
  'ria_inspector_read_turns',
  'ria_inspector_diagnose',
  'ria_inspector_search_events',
] as const

export type InspectorSessionReviewToolName = (typeof INSPECTOR_SESSION_REVIEW_TOOL_NAMES)[number]

/** Concurrency-safe read-only tool definition mounted only on Inspector sessions. */
export interface InspectorSessionReviewTool {
  readonly name: InspectorSessionReviewToolName
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: ToolOutputSpec
  readonly isConcurrencySafe: () => boolean
  execute(args: Record<string, unknown> | undefined, exec?: ToolExecutionContext): Promise<unknown>
}

export interface InspectorSessionReviewToolset {
  readonly names: readonly InspectorSessionReviewToolName[]
  readonly tools: readonly InspectorSessionReviewTool[]
  get(name: string): InspectorSessionReviewTool | undefined
  readonly store: SessionReviewStore
}

export interface SessionReviewToolsetDeps {
  host: SessionReviewHost
  /** Optional Ria state projection for list_sessions profile enrichment. */
  storage?: ReadonlyRiaStorage
  /** Secret redaction is enabled by default and cannot be turned off in Inspector tools. */
  redactSecrets?: boolean
  maxCacheEntries?: number
  includeArchivedByDefault?: boolean
}

type ToolHandler = (
  args: Record<string, unknown>,
  exec: ToolExecutionContext | undefined,
) => Promise<unknown>

function buildLineage(
  targetId: string,
  snapshots: SessionSnapshotItem[],
  redact: boolean,
): LineageInfo {
  const byId = new Map<string, SessionSnapshotItem>()
  const childrenMap = new Map<string, SessionSnapshotItem[]>()
  for (const snapshot of snapshots) {
    byId.set(snapshot.sessionId, snapshot)
    if (!snapshot.parentSession) continue
    const children = childrenMap.get(snapshot.parentSession) ?? []
    children.push(snapshot)
    childrenMap.set(snapshot.parentSession, children)
  }
  const current = byId.get(targetId)
  const parent = current?.parentSession ? byId.get(current.parentSession) : undefined
  const children = (childrenMap.get(targetId) ?? []).map(child => ({
    sessionId: child.sessionId,
    title: child.title ? redactText(child.title, redact) : null,
    origin: child.origin,
    turns: child.turns,
    steps: child.steps,
    createdAt: toIso(child.createdAt),
  }))
  return {
    parentSessionId: current?.parentSession ?? null,
    parentTitle: parent?.title ? redactText(parent.title, redact) : null,
    childrenCount: children.length,
    ...(children.length > 30 ? { childrenTruncated: true } : {}),
    children: children.slice(0, 30),
  }
}

export function createInspectorSessionReviewTools(
  deps: SessionReviewToolsetDeps,
): InspectorSessionReviewToolset {
  const redact = deps.redactSecrets !== false
  const includeArchivedDefault = deps.includeArchivedByDefault === true
  const store = new SessionReviewStore(deps.host, {
    getMaxCacheEntries: () => Math.max(1, Number(deps.maxCacheEntries ?? 8) || 8),
    ...(deps.storage === undefined ? {} : { storage: deps.storage }),
  })

  function makeTool(
    name: InspectorSessionReviewToolName,
    description: string,
    parameters: Record<string, unknown>,
    output: ToolOutputSpec,
    argSpec: Record<string, FieldConstraint>,
    handler: ToolHandler,
  ): InspectorSessionReviewTool {
    return {
      name,
      description,
      parameters,
      output,
      isConcurrencySafe: () => true,
      execute: async (args, exec) => {
        const validationError = validateToolArgs(args, argSpec)
        if (validationError) return { error: validationError }
        return await handler(args ?? {}, exec)
      },
    }
  }

  const tools: InspectorSessionReviewTool[] = [
    makeTool(
      'ria_inspector_list_sessions',
      'Read-only: list historical DSH sessions. Call with no filters to browse all sessions, or narrow by query, cwd_prefix, time range, subagents, and archived status.',
      LIST_SESSIONS_PARAMS as Record<string, unknown>,
      LIST_SESSIONS_OUTPUT,
      {
        query: { type: 'string' },
        cwd_prefix: { type: 'string' },
        since: { type: 'string' },
        until: { type: 'string' },
        include_subagents: { type: 'boolean' },
        include_archived: { type: 'boolean' },
        sort_by: { type: 'string', enum: ['updated', 'created', 'turns'] },
        limit: { type: 'integer', min: 1, max: 100 },
        offset: { type: 'integer', min: 0 },
      },
      async (args, exec) => {
        const all = await store.listSnapshots(exec?.signal)
        const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
        const cwdPrefix = typeof args.cwd_prefix === 'string' ? args.cwd_prefix.trim() : ''
        const sinceRaw = args.since
        const untilRaw = args.until
        const sinceMs = parseTimeMs(sinceRaw)
        const untilMs = parseTimeMs(untilRaw)
        if (sinceRaw !== undefined && String(sinceRaw).trim() !== '' && sinceMs === undefined) {
          return { error: 'Invalid "since" timestamp: ' + String(sinceRaw) + '. Expected ISO 8601 date/time.' }
        }
        if (untilRaw !== undefined && String(untilRaw).trim() !== '' && untilMs === undefined) {
          return { error: 'Invalid "until" timestamp: ' + String(untilRaw) + '. Expected ISO 8601 date/time.' }
        }
        if (sinceMs !== undefined && untilMs !== undefined && sinceMs > untilMs) {
          return { error: 'Invalid time range: "since" must be earlier than or equal to "until".' }
        }
        const includeSub = args.include_subagents === true
        const includeArchived =
          typeof args.include_archived === 'boolean' ? args.include_archived : includeArchivedDefault
        let archivedExcluded = 0
        let subagentsExcluded = 0
        const filtered = all.filter(item => {
          if (cwdPrefix && (!item.cwd || !item.cwd.startsWith(cwdPrefix))) return false
          if (sinceMs !== undefined && (item.lastActiveAt ?? 0) < sinceMs) return false
          if (untilMs !== undefined && (item.lastActiveAt ?? 0) > untilMs) return false
          if (query) {
            const haystack = [item.sessionId, item.title || '', item.cwd || ''].join(' ').toLowerCase()
            if (!haystack.includes(query)) return false
          }
          const excludedSub = !includeSub && item.origin === 'subagent'
          const excludedArch = !includeArchived && item.archived
          if (excludedSub) subagentsExcluded += 1
          if (excludedArch) archivedExcluded += 1
          return !excludedSub && !excludedArch
        })
        const sortBy = typeof args.sort_by === 'string' ? args.sort_by : 'updated'
        filtered.sort((a, b) => {
          if (sortBy === 'created') return (b.createdAt ?? 0) - (a.createdAt ?? 0)
          if (sortBy === 'turns') return (b.turns ?? 0) - (a.turns ?? 0)
          return (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0)
        })
        const limit = typeof args.limit === 'number' ? args.limit : 20
        const offset = typeof args.offset === 'number' ? args.offset : 0
        const page = filtered.slice(offset, offset + limit).map(item => ({
          sessionId: item.sessionId,
          title: item.title ? redactText(item.title, redact) : null,
          cwd: item.cwd ? redactText(item.cwd, redact) : null,
          createdAt: toIso(item.createdAt),
          lastActiveAt: toIso(item.lastActiveAt),
          turns: item.turns,
          steps: item.steps,
          model: item.model,
          parentSession: item.parentSession,
          archived: item.archived,
          lastTurnStatus: item.lastTurnStatus,
          isLive: item.isLive,
          ...(item.ria === undefined ? {} : { ria: item.ria }),
        }))
        return {
          total: filtered.length,
          shown: page.length,
          offset,
          limit,
          hasMore: offset + page.length < filtered.length,
          includeArchived,
          includeSubagents: includeSub,
          ...(archivedExcluded > 0 ? { archivedExcluded } : {}),
          ...(subagentsExcluded > 0 ? { subagentsExcluded } : {}),
          items: page,
        }
      },
    ),
    makeTool(
      'ria_inspector_session_summary',
      'Read-only: return a comprehensive summary of one session (metadata, scale, timing, tokens, tool profile, outcome, and optional lineage).',
      SESSION_SUMMARY_PARAMS as Record<string, unknown>,
      SESSION_SUMMARY_OUTPUT,
      {
        session_id: { type: 'string', required: true, nonEmptyString: true },
        include_lineage: { type: 'boolean' },
      },
      async (args, exec) => {
        const resolved = await store.resolveSessionId(args.session_id, exec?.signal)
        if ('error' in resolved) return resolved
        const session = await store.loadSession(resolved.id, exec?.signal)
        let lineage: LineageInfo | null = null
        if (args.include_lineage !== false) {
          const snapshots = await store.listSnapshots(exec?.signal)
          lineage = buildLineage(resolved.id, snapshots, redact)
        }
        return buildSessionSummary(session, lineage, { redact })
      },
    ),
    makeTool(
      'ria_inspector_turn_outline',
      'Read-only: return a paginated, annotated turn-by-turn outline of a session with event-grounded anomaly flags (abnormal turn ends, tool errors, compactions, retries, long job waits).',
      TURN_OUTLINE_PARAMS as Record<string, unknown>,
      TURN_OUTLINE_OUTPUT,
      {
        session_id: { type: 'string', required: true, nonEmptyString: true },
        from_turn: { type: 'integer', min: 1 },
        to_turn: { type: 'integer', min: 1 },
        limit: { type: 'integer', min: 1, max: 200 },
        compact: { type: 'boolean' },
        filter: {
          type: 'string',
          enum: ['all', 'errors', 'interruptions', 'long_running', 'compactions', 'retries'],
        },
        min_duration_ms: { type: 'integer', min: 0 },
        preview_chars: { type: 'integer', min: 40, max: 500 },
      },
      async (args, exec) => {
        const compact = args.compact === true
        const maxLimit = compact ? 200 : 100
        if (typeof args.limit === 'number' && args.limit > maxLimit) {
          return {
            error:
              `Invalid parameter "limit": ${args.limit} exceeds maximum ${maxLimit} (pass compact: true to allow up to 200 turns per page).`,
          }
        }
        if (
          typeof args.from_turn === 'number' &&
          typeof args.to_turn === 'number' &&
          args.to_turn < args.from_turn
        ) {
          return { error: 'Invalid turn range: "to_turn" must be greater than or equal to "from_turn".' }
        }
        const resolved = await store.resolveSessionId(args.session_id, exec?.signal)
        if ('error' in resolved) return resolved
        const session = await store.loadSession(resolved.id, exec?.signal)
        return buildTurnOutline(session, {
          fromTurn: args.from_turn as number | undefined,
          toTurn: args.to_turn as number | undefined,
          limit: args.limit as number | undefined,
          compact,
          filter: args.filter as TurnOutlineFilter | undefined,
          minDurationMs: args.min_duration_ms as number | undefined,
          previewChars: args.preview_chars as number | undefined,
          redact,
        })
      },
    ),
    makeTool(
      'ria_inspector_read_turns',
      'Read-only: inspect specific turns of a session at messages, tools, or full granularity (max 10 turns per call).',
      READ_TURNS_PARAMS as Record<string, unknown>,
      READ_TURNS_OUTPUT,
      {
        session_id: { type: 'string', required: true, nonEmptyString: true },
        turns: { type: 'array', required: true, itemType: 'integer', itemMin: 1, minItems: 1, maxItems: 10 },
        detail: { type: 'string', enum: ['messages', 'tools', 'full'] },
        max_chars_per_block: { type: 'integer', min: 200, max: 8000 },
        include_reasoning: { type: 'boolean' },
        include_user_noise: { type: 'boolean' },
      },
      async (args, exec) => {
        const resolved = await store.resolveSessionId(args.session_id, exec?.signal)
        if ('error' in resolved) return resolved
        const session = await store.loadSession(resolved.id, exec?.signal)
        return buildTurnDetails(session, {
          turns: args.turns as number[] | undefined,
          detail: args.detail as TurnDetailLevel | undefined,
          maxCharsPerBlock: args.max_chars_per_block as number | undefined,
          includeReasoning: args.include_reasoning as boolean | undefined,
          includeUserNoise: args.include_user_noise as boolean | undefined,
          redact,
        })
      },
    ),
    makeTool(
      'ria_inspector_diagnose',
      'Read-only: run deterministic diagnostics on a session (tool failure clusters, /tmp missing-file failures, abnormal interruptions, file hotspots, job waits, retries).',
      DIAGNOSE_PARAMS as Record<string, unknown>,
      DIAGNOSE_OUTPUT,
      {
        session_id: { type: 'string', required: true, nonEmptyString: true },
        categories: {
          type: 'array',
          itemType: 'string',
          itemEnum: ['tool_failures', 'tmp_sandbox', 'interruptions', 'file_hotspots', 'job_waits', 'retries'],
          minItems: 1,
        },
        top_n: { type: 'integer', min: 1, max: 30 },
        samples_per_group: { type: 'integer', min: 1, max: 10 },
      },
      async (args, exec) => {
        const resolved = await store.resolveSessionId(args.session_id, exec?.signal)
        if ('error' in resolved) return resolved
        const session = await store.loadSession(resolved.id, exec?.signal)
        return runDiagnostics(session, {
          categories: args.categories as DiagnosticCategory[] | undefined,
          topN: args.top_n as number | undefined,
          samplesPerGroup: args.samples_per_group as number | undefined,
          redact,
        })
      },
    ),
    makeTool(
      'ria_inspector_search_events',
      'Read-only: search events inside a session by regex/keyword across user, assistant, tool_args, tool_result, or error scopes (no FTS dependency).',
      SEARCH_EVENTS_PARAMS as Record<string, unknown>,
      SEARCH_EVENTS_OUTPUT,
      {
        session_id: { type: 'string', required: true, nonEmptyString: true },
        pattern: { type: 'string', required: true, nonEmptyString: true },
        scope: {
          type: 'array',
          itemType: 'string',
          itemEnum: ['user', 'assistant', 'tool_args', 'tool_result', 'error'],
          minItems: 1,
        },
        from_turn: { type: 'integer', min: 1 },
        to_turn: { type: 'integer', min: 1 },
        case_sensitive: { type: 'boolean' },
        include_user_noise: { type: 'boolean' },
        limit: { type: 'integer', min: 1, max: 100 },
      },
      async (args, exec) => {
        if (
          typeof args.from_turn === 'number' &&
          typeof args.to_turn === 'number' &&
          args.to_turn < args.from_turn
        ) {
          return { error: 'Invalid turn range: "to_turn" must be greater than or equal to "from_turn".' }
        }
        const resolved = await store.resolveSessionId(args.session_id, exec?.signal)
        if ('error' in resolved) return resolved
        const session = await store.loadSession(resolved.id, exec?.signal)
        return searchSessionEvents(session, {
          pattern: String(args.pattern ?? ''),
          scope: args.scope as SearchScope[] | undefined,
          fromTurn: args.from_turn as number | undefined,
          toTurn: args.to_turn as number | undefined,
          caseSensitive: args.case_sensitive as boolean | undefined,
          includeUserNoise: args.include_user_noise as boolean | undefined,
          limit: args.limit as number | undefined,
          redact,
        })
      },
    ),
  ]

  const byName = new Map<string, InspectorSessionReviewTool>(tools.map(tool => [tool.name, tool]))
  return {
    names: [...INSPECTOR_SESSION_REVIEW_TOOL_NAMES],
    tools,
    get: name => byName.get(name),
    store,
  }
}
