/**
 * DSH-compliant JSON Schemas (input & output) and strict argument validator for all 6 tools.
 *
 * IMPORTANT: DSH @deepseek-ai/dsh-tools enforces a strict JSON Schema subset for PTC TypeScript
 * SDK generation: only `type`, `oneOf`, `properties`, `required`, `additionalProperties`,
 * `items`, `enum`, `const`, `description`, `title`, `default`, `examples` are allowed.
 * Keywords like `minimum`, `maximum`, `minItems`, `maxItems` cause PTC codegen to fall back
 * to `unknown`, so all range/length constraints are enforced explicitly in `validateToolArgs`.
 */

import type { ToolOutputSpec } from './types.ts'

export interface JsonSchemaNode {
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null'
  oneOf?: JsonSchemaNode[]
  properties?: Record<string, JsonSchemaNode>
  required?: string[]
  additionalProperties?: boolean
  items?: JsonSchemaNode
  enum?: Array<string | number | boolean | null>
  const?: string | number | boolean | null
  description?: string
  title?: string
}

const STRING_OR_NULL: JsonSchemaNode = {
  oneOf: [{ type: 'string' }, { type: 'null' }],
}

const NUMBER_OR_NULL: JsonSchemaNode = {
  oneOf: [{ type: 'number' }, { type: 'null' }],
}

const INTEGER_OR_NULL: JsonSchemaNode = {
  oneOf: [{ type: 'integer' }, { type: 'null' }],
}

const RECORD_OPEN: JsonSchemaNode = {
  type: 'object',
  additionalProperties: true,
}

const ERROR_SCHEMA: JsonSchemaNode = {
  type: 'object',
  properties: {
    error: { type: 'string', description: 'Validation or lookup error message.' },
    candidates: {
      type: 'array',
      items: { type: 'string' },
      description: 'Matching session IDs when a prefix is ambiguous.',
    },
  },
  required: ['error'],
  additionalProperties: false,
}

const TRUNCATED_MARKER_SCHEMA: JsonSchemaNode = {
  type: 'object',
  properties: {
    originalChars: { type: 'integer' },
  },
  required: ['originalChars'],
  additionalProperties: false,
}

const STRIPPED_USER_NOISE_SCHEMA: JsonSchemaNode = {
  type: 'object',
  properties: {
    systemReminders: { type: 'integer' },
    timeHeaders: { type: 'integer' },
  },
  additionalProperties: false,
}

function makeOutputSpec(successSchema: JsonSchemaNode): ToolOutputSpec {
  return {
    schema: {
      oneOf: [successSchema, ERROR_SCHEMA],
    } as Record<string, unknown>,
    render: (_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> => [
      { type: 'text', text: JSON.stringify(value) },
    ],
  }
}

// ============================================================================
// Input Schemas (strictly within DSH enforced JSON Schema subset)
// ============================================================================

export const LIST_SESSIONS_PARAMS: JsonSchemaNode = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description: 'Optional case-insensitive substring matching sessionId, title, or cwd. Omit to list all sessions.',
    },
    cwd_prefix: {
      type: 'string',
      description: 'Filter sessions whose cwd starts with this prefix.',
    },
    since: {
      type: 'string',
      description: 'Inclusive lower bound on lastActiveAt (ISO 8601 string).',
    },
    until: {
      type: 'string',
      description: 'Inclusive upper bound on lastActiveAt (ISO 8601 string).',
    },
    include_subagents: {
      type: 'boolean',
      description: 'Include subagent child sessions. Defaults to false.',
    },
    include_archived: {
      type: 'boolean',
      description: 'Include archived sessions. Omit to use plugin Settings default (includeArchivedByDefault).',
    },
    sort_by: {
      type: 'string',
      enum: ['updated', 'created', 'turns'],
      description: 'Sort order descending. Defaults to updated.',
    },
    limit: {
      type: 'integer',
      description: 'Max items to return (integer, 1-100). Defaults to 20.',
    },
    offset: {
      type: 'integer',
      description: 'Pagination offset (integer >= 0). Defaults to 0.',
    },
  },
  additionalProperties: false,
}

export const SESSION_SUMMARY_PARAMS: JsonSchemaNode = {
  type: 'object',
  properties: {
    session_id: {
      type: 'string',
      description: 'Exact session ID or unique prefix (>= 6 chars after optional "session-" prefix).',
    },
    include_lineage: {
      type: 'boolean',
      description: 'Include parent/subagent lineage. Defaults to true.',
    },
  },
  required: ['session_id'],
  additionalProperties: false,
}

export const TURN_OUTLINE_PARAMS: JsonSchemaNode = {
  type: 'object',
  properties: {
    session_id: {
      type: 'string',
      description: 'Exact session ID or unique prefix (>= 6 chars).',
    },
    from_turn: {
      type: 'integer',
      description: 'Inclusive start turn number (integer >= 1). Defaults to 1.',
    },
    to_turn: {
      type: 'integer',
      description: 'Inclusive end turn number (integer >= from_turn). Defaults to from_turn + limit - 1.',
    },
    limit: {
      type: 'integer',
      description: 'Max turns per page (1-100 normally, 1-200 when compact=true). Defaults to 50 (or 150 when compact=true).',
    },
    compact: {
      type: 'boolean',
      description: 'Compact skeleton mode for long sessions: omits assistantPreview/seq/startedAt/noise metadata and allows up to 200 turns per page. Defaults to false.',
    },
    filter: {
      type: 'string',
      enum: ['all', 'errors', 'interruptions', 'long_running', 'compactions', 'retries'],
      description: 'Filter turns by condition. Defaults to all.',
    },
    min_duration_ms: {
      type: 'integer',
      description: 'Minimum turn duration in milliseconds (integer >= 0).',
    },
    preview_chars: {
      type: 'integer',
      description: 'Max preview chars per prompt/reply (integer, 40-500). Defaults to 160 (or 80 when compact=true).',
    },
  },
  required: ['session_id'],
  additionalProperties: false,
}

export const READ_TURNS_PARAMS: JsonSchemaNode = {
  type: 'object',
  properties: {
    session_id: {
      type: 'string',
      description: 'Exact session ID or unique prefix (>= 6 chars).',
    },
    turns: {
      type: 'array',
      items: { type: 'integer' },
      description: 'Turn numbers to inspect (1-10 positive integers).',
    },
    detail: {
      type: 'string',
      enum: ['messages', 'tools', 'full'],
      description: 'Level of detail: messages (user+assistant text), tools (+tool summaries), full (+raw args/results). Defaults to tools.',
    },
    max_chars_per_block: {
      type: 'integer',
      description: 'Character truncation limit per text block (integer, 200-8000). Defaults to 1500.',
    },
    include_reasoning: {
      type: 'boolean',
      description: 'Include assistant reasoning blocks when detail is tools/full. Defaults to false.',
    },
    include_user_noise: {
      type: 'boolean',
      description: 'Include raw <system-reminder>/time header blocks in userMessages AND non-human user/message events (filteredUserMessages). Defaults to false.',
    },
  },
  required: ['session_id', 'turns'],
  additionalProperties: false,
}

export const DIAGNOSE_PARAMS: JsonSchemaNode = {
  type: 'object',
  properties: {
    session_id: {
      type: 'string',
      description: 'Exact session ID or unique prefix (>= 6 chars).',
    },
    categories: {
      type: 'array',
      items: {
        type: 'string',
        enum: ['tool_failures', 'tmp_sandbox', 'interruptions', 'file_hotspots', 'job_waits', 'retries'],
      },
      description: 'Diagnostic categories to run. Omit to run all 6.',
    },
    top_n: {
      type: 'integer',
      description: 'Max clusters/hotspots per category (integer, 1-30). Defaults to 10.',
    },
    samples_per_group: {
      type: 'integer',
      description: 'Max representative samples per cluster (integer, 1-10). Defaults to 3.',
    },
  },
  required: ['session_id'],
  additionalProperties: false,
}

export const SEARCH_EVENTS_PARAMS: JsonSchemaNode = {
  type: 'object',
  properties: {
    session_id: {
      type: 'string',
      description: 'Exact session ID or unique prefix (>= 6 chars).',
    },
    pattern: {
      type: 'string',
      description: 'Regular expression or keyword to search for (non-empty string).',
    },
    scope: {
      type: 'array',
      items: {
        type: 'string',
        enum: ['user', 'assistant', 'tool_args', 'tool_result', 'error'],
      },
      description: 'Scopes to search (array of enum values). Omit to search all 5 scopes.',
    },
    from_turn: {
      type: 'integer',
      description: 'Optional inclusive lower turn bound (integer >= 1).',
    },
    to_turn: {
      type: 'integer',
      description: 'Optional inclusive upper turn bound (integer >= from_turn).',
    },
    case_sensitive: {
      type: 'boolean',
      description: 'Case-sensitive matching. Defaults to false.',
    },
    include_user_noise: {
      type: 'boolean',
      description: 'Also search filtered non-human user/message events (runtime-context, skill-catalog, time-context, etc.). Defaults to false.',
    },
    limit: {
      type: 'integer',
      description: 'Max hits to return (integer, 1-100). Defaults to 30.',
    },
  },
  required: ['session_id', 'pattern'],
  additionalProperties: false,
}

// ============================================================================
// Output Schemas (for PTC ToolOutputMap TypeScript codegen)
// ============================================================================

export const LIST_SESSIONS_OUTPUT = makeOutputSpec({
  type: 'object',
  properties: {
    total: { type: 'integer' },
    shown: { type: 'integer' },
    offset: { type: 'integer' },
    limit: { type: 'integer' },
    hasMore: { type: 'boolean' },
    includeArchived: { type: 'boolean' },
    includeSubagents: { type: 'boolean' },
    archivedExcluded: { type: 'integer' },
    subagentsExcluded: { type: 'integer' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          title: STRING_OR_NULL,
          cwd: STRING_OR_NULL,
          createdAt: STRING_OR_NULL,
          lastActiveAt: STRING_OR_NULL,
          turns: INTEGER_OR_NULL,
          steps: INTEGER_OR_NULL,
          model: STRING_OR_NULL,
          parentSession: STRING_OR_NULL,
          archived: { type: 'boolean' },
          lastTurnStatus: STRING_OR_NULL,
          isLive: { type: 'boolean' },
          ria: {
            type: 'object',
            properties: {
              mode: { type: 'string' },
              createdBy: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } },
              posTags: { type: 'array', items: { type: 'string' } },
              negTags: { type: 'array', items: { type: 'string' } },
              profiledAt: INTEGER_OR_NULL,
            },
            required: ['mode', 'createdBy', 'tags', 'posTags', 'negTags', 'profiledAt'],
            additionalProperties: false,
          },
        },
        required: [
          'sessionId',
          'title',
          'cwd',
          'createdAt',
          'lastActiveAt',
          'turns',
          'steps',
          'model',
          'parentSession',
          'archived',
          'lastTurnStatus',
          'isLive',
        ],
        additionalProperties: false,
      },
    },
  },
  required: ['total', 'shown', 'offset', 'limit', 'hasMore', 'includeArchived', 'includeSubagents', 'items'],
  additionalProperties: false,
})

export const SESSION_SUMMARY_OUTPUT = makeOutputSpec({
  type: 'object',
  properties: {
    meta: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        title: STRING_OR_NULL,
        cwd: STRING_OR_NULL,
        createdAt: STRING_OR_NULL,
        endedAt: STRING_OR_NULL,
        wallClockMs: { type: 'number' },
        agentPreset: STRING_OR_NULL,
        sandboxMode: STRING_OR_NULL,
        approvalPolicy: STRING_OR_NULL,
        permissionPreset: STRING_OR_NULL,
        modelsUsed: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              provider: { type: 'string' },
              model: { type: 'string' },
              reasoningEffort: STRING_OR_NULL,
              firstSeq: { type: 'integer' },
            },
            required: ['provider', 'model', 'reasoningEffort', 'firstSeq'],
            additionalProperties: false,
          },
        },
      },
      required: [
        'sessionId',
        'title',
        'cwd',
        'createdAt',
        'endedAt',
        'wallClockMs',
        'agentPreset',
        'sandboxMode',
        'approvalPolicy',
        'permissionPreset',
        'modelsUsed',
      ],
      additionalProperties: false,
    },
    scale: {
      type: 'object',
      properties: {
        turns: { type: 'integer' },
        steps: { type: 'integer' },
        avgStepsPerTurn: { type: 'number' },
        llmMs: { type: 'number' },
        toolMs: { type: 'number' },
        jobWaitMs: { type: 'number' },
        compactions: { type: 'integer' },
        prunes: { type: 'integer' },
      },
      required: ['turns', 'steps', 'avgStepsPerTurn', 'llmMs', 'toolMs', 'jobWaitMs', 'compactions', 'prunes'],
      additionalProperties: false,
    },
    tokens: {
      type: 'object',
      properties: {
        inputTokens: { type: 'number' },
        outputTokens: { type: 'number' },
        cacheReadTokens: { type: 'number' },
        totalTokens: { type: 'number' },
        cacheHitRate: { type: 'number' },
      },
      required: ['inputTokens', 'outputTokens', 'cacheReadTokens', 'totalTokens', 'cacheHitRate'],
      additionalProperties: false,
    },
    toolProfile: {
      type: 'object',
      properties: {
        totalEffectiveCalls: { type: 'integer' },
        ptcWrapperCalls: { type: 'integer' },
        uniqueToolsCount: { type: 'integer' },
        topToolsTruncated: { type: 'boolean' },
        topTools: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              calls: { type: 'integer' },
              errors: { type: 'integer' },
              errorRate: { type: 'number' },
              totalMs: { type: 'number' },
            },
            required: ['name', 'calls', 'errors', 'errorRate', 'totalMs'],
            additionalProperties: false,
          },
        },
        ratios: {
          type: 'object',
          properties: {
            readGrepGlob: { type: 'integer' },
            bash: { type: 'integer' },
            edit: { type: 'integer' },
            write: { type: 'integer' },
          },
          required: ['readGrepGlob', 'bash', 'edit', 'write'],
          additionalProperties: false,
        },
      },
      required: ['totalEffectiveCalls', 'uniqueToolsCount', 'topTools', 'ratios'],
      additionalProperties: false,
    },
    outcome: {
      type: 'object',
      properties: {
        lastTurn: { type: 'integer' },
        lastTurnStatus: { type: 'string' },
        lastTurnError: STRING_OR_NULL,
        abnormalTurnsCount: { type: 'integer' },
        abnormalEndsByKind: RECORD_OPEN,
        interruptedStepsCount: { type: 'integer' },
        failedAttemptsCount: { type: 'integer' },
        toolErrorCount: { type: 'integer' },
        retryCount: { type: 'integer' },
        hasGoal: { type: 'boolean' },
        goalSummary: STRING_OR_NULL,
        todosCount: { type: 'integer' },
      },
      required: [
        'lastTurn',
        'lastTurnStatus',
        'lastTurnError',
        'abnormalTurnsCount',
        'abnormalEndsByKind',
        'interruptedStepsCount',
        'failedAttemptsCount',
        'toolErrorCount',
        'retryCount',
        'hasGoal',
        'goalSummary',
        'todosCount',
      ],
      additionalProperties: false,
    },
    lineage: {
      type: 'object',
      properties: {
        parentSessionId: STRING_OR_NULL,
        parentTitle: STRING_OR_NULL,
        childrenCount: { type: 'integer' },
        childrenTruncated: { type: 'boolean' },
        children: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              sessionId: { type: 'string' },
              title: STRING_OR_NULL,
              origin: STRING_OR_NULL,
              turns: INTEGER_OR_NULL,
              steps: INTEGER_OR_NULL,
              createdAt: STRING_OR_NULL,
            },
            required: ['sessionId', 'title', 'origin', 'turns', 'steps', 'createdAt'],
            additionalProperties: false,
          },
        },
      },
      required: ['parentSessionId', 'parentTitle', 'childrenCount', 'children'],
      additionalProperties: false,
    },
  },
  required: ['meta', 'scale', 'tokens', 'toolProfile', 'outcome'],
  additionalProperties: false,
})

export const TURN_OUTLINE_OUTPUT = makeOutputSpec({
  type: 'object',
  properties: {
    sessionId: { type: 'string' },
    totalTurns: { type: 'integer' },
    matchedTurns: { type: 'integer' },
    compact: { type: 'boolean' },
    limit: { type: 'integer' },
    range: {
      type: 'object',
      properties: {
        fromTurn: { type: 'integer' },
        toTurn: { type: 'integer' },
      },
      required: ['fromTurn', 'toTurn'],
      additionalProperties: false,
    },
    hasMore: { type: 'boolean' },
    turns: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          turn: { type: 'integer' },
          startSeq: { type: 'integer' },
          endSeq: INTEGER_OR_NULL,
          startedAt: STRING_OR_NULL,
          durationMs: NUMBER_OR_NULL,
          steps: { type: 'integer' },
          endKind: { type: 'string' },
          endError: STRING_OR_NULL,
          userPreview: { type: 'string' },
          assistantPreview: { type: 'string' },
          flags: { type: 'array', items: { type: 'string' } },
          toolSummary: RECORD_OPEN,
          userPreviewTruncated: TRUNCATED_MARKER_SCHEMA,
          assistantPreviewTruncated: TRUNCATED_MARKER_SCHEMA,
          assistantMessageCount: { type: 'integer' },
          strippedUserNoise: STRIPPED_USER_NOISE_SCHEMA,
          filteredUserSources: RECORD_OPEN,
        },
        required: ['turn', 'durationMs', 'steps', 'endKind', 'endError', 'userPreview', 'flags', 'toolSummary'],
        additionalProperties: false,
      },
    },
  },
  required: ['sessionId', 'totalTurns', 'matchedTurns', 'limit', 'range', 'hasMore', 'turns'],
  additionalProperties: false,
})

export const READ_TURNS_OUTPUT = makeOutputSpec({
  type: 'object',
  properties: {
    sessionId: { type: 'string' },
    requestedTurns: { type: 'array', items: { type: 'integer' } },
    droppedRequestedTurns: { type: 'array', items: { type: 'integer' } },
    missingTurns: { type: 'array', items: { type: 'integer' } },
    turns: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          turn: { type: 'integer' },
          startedAt: STRING_OR_NULL,
          endedAt: STRING_OR_NULL,
          durationMs: NUMBER_OR_NULL,
          steps: { type: 'integer' },
          endKind: { type: 'string' },
          endError: STRING_OR_NULL,
          userMessages: { type: 'array', items: { type: 'string' } },
          strippedUserNoise: STRIPPED_USER_NOISE_SCHEMA,
          filteredUserSources: RECORD_OPEN,
          filteredUserMessages: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                seq: { type: 'integer' },
                time: STRING_OR_NULL,
                sourceKind: { type: 'string' },
                text: { type: 'string' },
                textTruncated: TRUNCATED_MARKER_SCHEMA,
              },
              required: ['seq', 'time', 'sourceKind', 'text'],
              additionalProperties: false,
            },
          },
          userMessagesTruncated: {
            type: 'array',
            items: {
              type: 'object',
              properties: { index: { type: 'integer' }, originalChars: { type: 'integer' } },
              required: ['index', 'originalChars'],
              additionalProperties: false,
            },
          },
          assistantMessages: { type: 'array', items: { type: 'string' } },
          assistantMessagesTruncated: {
            type: 'array',
            items: {
              type: 'object',
              properties: { index: { type: 'integer' }, originalChars: { type: 'integer' } },
              required: ['index', 'originalChars'],
              additionalProperties: false,
            },
          },
          assistantSteps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                step: { type: 'integer' },
                seq: { type: 'integer' },
                text: { type: 'string' },
                interrupted: { type: 'boolean' },
                textTruncated: TRUNCATED_MARKER_SCHEMA,
                reasoning: { type: 'string' },
                reasoningTruncated: TRUNCATED_MARKER_SCHEMA,
              },
              required: ['step', 'seq', 'text'],
              additionalProperties: false,
            },
          },
          toolCalls: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                step: { type: 'integer' },
                seq: { type: 'integer' },
                name: { type: 'string' },
                durationMs: NUMBER_OR_NULL,
                isError: { type: 'boolean' },
                exitCode: INTEGER_OR_NULL,
                sandboxDenied: { type: 'boolean' },
                args: { type: 'string' },
                argsSummarized: { type: 'boolean' },
                result: { type: 'string' },
                argsTruncated: TRUNCATED_MARKER_SCHEMA,
                resultTruncated: TRUNCATED_MARKER_SCHEMA,
                subCalls: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      seq: { type: 'integer' },
                      name: { type: 'string' },
                      durationMs: NUMBER_OR_NULL,
                      isError: { type: 'boolean' },
                      exitCode: INTEGER_OR_NULL,
                      sandboxDenied: { type: 'boolean' },
                      args: { type: 'string' },
                      argsSummarized: { type: 'boolean' },
                      result: { type: 'string' },
                      argsTruncated: TRUNCATED_MARKER_SCHEMA,
                      resultTruncated: TRUNCATED_MARKER_SCHEMA,
                    },
                    required: ['seq', 'name', 'durationMs', 'isError', 'exitCode', 'args', 'result'],
                    additionalProperties: false,
                  },
                },
              },
              required: ['step', 'seq', 'name', 'durationMs', 'isError', 'exitCode', 'args', 'result'],
              additionalProperties: false,
            },
          },
          retries: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                seq: { type: 'integer' },
                time: STRING_OR_NULL,
                reason: { type: 'string' },
              },
              required: ['seq', 'time', 'reason'],
              additionalProperties: false,
            },
          },
          compactions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                seq: { type: 'integer' },
                type: { type: 'string' },
                error: { type: 'string' },
              },
              required: ['seq', 'type'],
              additionalProperties: false,
            },
          },
        },
        required: ['turn', 'startedAt', 'endedAt', 'durationMs', 'steps', 'endKind', 'endError', 'userMessages'],
        additionalProperties: false,
      },
    },
  },
  required: ['sessionId', 'requestedTurns', 'turns'],
  additionalProperties: false,
})

const FILE_HOTSPOT_ITEM_SCHEMA: JsonSchemaNode = {
  type: 'object',
  properties: {
    path: { type: 'string' },
    reads: { type: 'integer' },
    edits: { type: 'integer' },
    writes: { type: 'integer' },
    totalOps: { type: 'integer' },
    lastTurn: { type: 'integer' },
  },
  required: ['path', 'reads', 'edits', 'writes', 'totalOps', 'lastTurn'],
  additionalProperties: false,
}

export const DIAGNOSE_OUTPUT = makeOutputSpec({
  type: 'object',
  properties: {
    sessionId: { type: 'string' },
    turns: { type: 'integer' },
    diagnostics: {
      type: 'object',
      properties: {
        tool_failures: {
          type: 'object',
          properties: {
            totalToolFailures: { type: 'integer' },
            totalTurnErrors: { type: 'integer' },
            totalClusters: { type: 'integer' },
            clustersTruncated: { type: 'boolean' },
            clusters: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  tool: { type: 'string' },
                  signature: { type: 'string' },
                  sandboxDenied: { type: 'boolean' },
                  count: { type: 'integer' },
                  firstTurn: { type: 'integer' },
                  lastTurn: { type: 'integer' },
                  samples: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        turn: { type: 'integer' },
                        seq: { type: 'integer' },
                        exitCode: INTEGER_OR_NULL,
                        args: { type: 'string' },
                        errorPreview: { type: 'string' },
                      },
                      required: ['turn', 'seq', 'exitCode', 'args', 'errorPreview'],
                      additionalProperties: false,
                    },
                  },
                },
                required: ['tool', 'signature', 'sandboxDenied', 'count', 'firstTurn', 'lastTurn', 'samples'],
                additionalProperties: false,
              },
            },
            turnErrorsTruncated: { type: 'boolean' },
            turnErrors: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  turn: { type: 'integer' },
                  seq: INTEGER_OR_NULL,
                  error: { type: 'string' },
                },
                required: ['turn', 'seq', 'error'],
                additionalProperties: false,
              },
            },
          },
          required: ['totalToolFailures', 'totalTurnErrors', 'totalClusters', 'clusters', 'turnErrors'],
          additionalProperties: false,
        },
        tmp_sandbox: {
          type: 'object',
          properties: {
            tmpMissingFileFailureCount: { type: 'integer' },
            samplesTruncated: { type: 'boolean' },
            samples: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  turn: { type: 'integer' },
                  seq: { type: 'integer' },
                  tool: { type: 'string' },
                  args: { type: 'string' },
                  errorPreview: { type: 'string' },
                },
                required: ['turn', 'seq', 'tool', 'args', 'errorPreview'],
                additionalProperties: false,
              },
            },
          },
          required: ['tmpMissingFileFailureCount', 'samples'],
          additionalProperties: false,
        },
        interruptions: {
          type: 'object',
          properties: {
            abnormalTurnsCount: { type: 'integer' },
            byKind: RECORD_OPEN,
            interruptedStepsCount: { type: 'integer' },
            failedAttemptsCount: { type: 'integer' },
            samplesTruncated: { type: 'boolean' },
            samples: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  turn: { type: 'integer' },
                  seq: { type: 'integer' },
                  kind: { type: 'string' },
                  error: STRING_OR_NULL,
                  interruptedStep: { type: 'boolean' },
                  failedAttempts: { type: 'integer' },
                },
                required: ['turn', 'seq', 'kind', 'error'],
                additionalProperties: false,
              },
            },
            compactionCount: { type: 'integer' },
            pruneCount: { type: 'integer' },
            totalCompactionEvents: { type: 'integer' },
            compactionEventsTruncated: { type: 'boolean' },
            compactionEvents: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  turn: { type: 'integer' },
                  seq: { type: 'integer' },
                  type: { type: 'string' },
                  error: { type: 'string' },
                },
                required: ['turn', 'seq', 'type'],
                additionalProperties: false,
              },
            },
          },
          required: [
            'abnormalTurnsCount',
            'byKind',
            'interruptedStepsCount',
            'failedAttemptsCount',
            'samples',
            'compactionCount',
            'pruneCount',
            'totalCompactionEvents',
            'compactionEvents',
          ],
          additionalProperties: false,
        },
        file_hotspots: {
          type: 'object',
          properties: {
            uniqueFilesTouched: { type: 'integer' },
            totalWriteHotspots: { type: 'integer' },
            writeHotspotsTruncated: { type: 'boolean' },
            writeHotspots: { type: 'array', items: FILE_HOTSPOT_ITEM_SCHEMA },
            totalReadHotspots: { type: 'integer' },
            readHotspotsTruncated: { type: 'boolean' },
            readHotspots: { type: 'array', items: FILE_HOTSPOT_ITEM_SCHEMA },
          },
          required: ['uniqueFilesTouched', 'totalWriteHotspots', 'writeHotspots', 'totalReadHotspots', 'readHotspots'],
          additionalProperties: false,
        },
        job_waits: {
          type: 'object',
          properties: {
            jobOutputCalls: { type: 'integer' },
            totalJobWaitMs: { type: 'number' },
            longJobWaitThresholdMs: { type: 'integer' },
            longJobWaitCount: { type: 'integer' },
            longJobWaitSamplesTruncated: { type: 'boolean' },
            longJobWaitSamples: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  turn: { type: 'integer' },
                  seq: { type: 'integer' },
                  durationMs: { type: 'number' },
                },
                required: ['turn', 'seq', 'durationMs'],
                additionalProperties: false,
              },
            },
          },
          required: ['jobOutputCalls', 'totalJobWaitMs', 'longJobWaitThresholdMs', 'longJobWaitCount', 'longJobWaitSamples'],
          additionalProperties: false,
        },
        retries: {
          type: 'object',
          properties: {
            totalRetries: { type: 'integer' },
            samplesTruncated: { type: 'boolean' },
            samples: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  turn: { type: 'integer' },
                  seq: { type: 'integer' },
                  time: STRING_OR_NULL,
                  reason: { type: 'string' },
                },
                required: ['turn', 'seq', 'time', 'reason'],
                additionalProperties: false,
              },
            },
          },
          required: ['totalRetries', 'samples'],
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  required: ['sessionId', 'turns', 'diagnostics'],
  additionalProperties: false,
})

export const SEARCH_EVENTS_OUTPUT = makeOutputSpec({
  type: 'object',
  properties: {
    sessionId: { type: 'string' },
    pattern: { type: 'string' },
    totalMatches: { type: 'integer' },
    shown: { type: 'integer' },
    truncated: { type: 'boolean' },
    skippedFilteredUserEvents: { type: 'integer' },
    hits: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          turn: { type: 'integer' },
          seq: { type: 'integer' },
          scope: {
            type: 'string',
            enum: ['user', 'assistant', 'tool_args', 'tool_result', 'error'],
          },
          tool: { type: 'string' },
          sourceKind: { type: 'string' },
          snippet: { type: 'string' },
        },
        required: ['turn', 'seq', 'scope', 'snippet'],
        additionalProperties: false,
      },
    },
  },
  required: ['sessionId', 'pattern', 'totalMatches', 'shown', 'truncated', 'hits'],
  additionalProperties: false,
})

// ============================================================================
// Strict Argument Validation (fail-loudly, no silent drops or coercions)
// ============================================================================

export interface FieldConstraint {
  type: 'string' | 'boolean' | 'integer' | 'array'
  required?: boolean
  nonEmptyString?: boolean
  min?: number
  max?: number
  enum?: readonly string[]
  itemType?: 'integer' | 'string'
  itemMin?: number
  itemEnum?: readonly string[]
  minItems?: number
  maxItems?: number
}

export function validateToolArgs(
  args: Record<string, unknown> | undefined,
  spec: Record<string, FieldConstraint>,
): string | null {
  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
    return 'Arguments must be a JSON object.'
  }
  const obj = args ?? {}
  const allowedKeys = Object.keys(spec)
  const allowedSet = new Set(allowedKeys)

  const unknownKeys = Object.keys(obj).filter(k => !allowedSet.has(k) && obj[k] !== undefined)
  if (unknownKeys.length > 0) {
    return (
      'Unknown parameter(s): ' +
      unknownKeys.join(', ') +
      '. Allowed parameters: ' +
      allowedKeys.join(', ') +
      '.'
    )
  }

  for (const [key, rule] of Object.entries(spec)) {
    const val = obj[key]
    if (val === undefined) {
      if (rule.required) return `Missing required parameter "${key}".`
      continue
    }

    if (rule.type === 'string') {
      if (typeof val !== 'string') {
        return `Invalid parameter "${key}": expected string, got ${Array.isArray(val) ? 'array' : typeof val}.`
      }
      if (rule.nonEmptyString && val.trim().length === 0) {
        return `Invalid parameter "${key}": must be a non-empty string.`
      }
      if (rule.enum && !rule.enum.includes(val)) {
        return `Invalid parameter "${key}": got "${val}", expected one of [${rule.enum.join(', ')}].`
      }
    } else if (rule.type === 'boolean') {
      if (typeof val !== 'boolean') {
        return `Invalid parameter "${key}": expected boolean, got ${Array.isArray(val) ? 'array' : typeof val}.`
      }
    } else if (rule.type === 'integer') {
      if (typeof val !== 'number' || !Number.isInteger(val)) {
        return `Invalid parameter "${key}": expected integer, got ${JSON.stringify(val)}.`
      }
      if (rule.min !== undefined && val < rule.min) {
        return `Invalid parameter "${key}": ${val} is below minimum ${rule.min}.`
      }
      if (rule.max !== undefined && val > rule.max) {
        return `Invalid parameter "${key}": ${val} exceeds maximum ${rule.max}.`
      }
    } else if (rule.type === 'array') {
      if (!Array.isArray(val)) {
        return `Invalid parameter "${key}": expected array, got ${typeof val}.`
      }
      if (rule.minItems !== undefined && val.length < rule.minItems) {
        return `Invalid parameter "${key}": expected at least ${rule.minItems} item(s), got ${val.length}.`
      }
      if (rule.maxItems !== undefined && val.length > rule.maxItems) {
        return `Invalid parameter "${key}": expected at most ${rule.maxItems} item(s), got ${val.length}.`
      }
      for (let i = 0; i < val.length; i++) {
        const item = val[i]
        if (rule.itemType === 'integer') {
          if (typeof item !== 'number' || !Number.isInteger(item)) {
            return `Invalid parameter "${key}[${i}]": expected integer, got ${JSON.stringify(item)}.`
          }
          if (rule.itemMin !== undefined && item < rule.itemMin) {
            return `Invalid parameter "${key}[${i}]": ${item} is below minimum ${rule.itemMin}.`
          }
        } else if (rule.itemType === 'string') {
          if (typeof item !== 'string') {
            return `Invalid parameter "${key}[${i}]": expected string, got ${typeof item}.`
          }
          if (rule.itemEnum && !rule.itemEnum.includes(item)) {
            return `Invalid parameter "${key}[${i}]": got "${item}", expected one of [${rule.itemEnum.join(', ')}].`
          }
        }
      }
    }
  }

  return null
}
