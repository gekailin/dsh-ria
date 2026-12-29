// Read-only Resolve pre-resolution and binary semantic Gate orchestration.
// Every resolve* function accepts ReadonlyRiaStorage and performs zero writes on
// SQLite and zero side effects on disk. Phase A and the binary semantic Gate enter
// only through injected pure ports.

import type { ReadonlyRiaStorage } from '../../storage/storage.ts'
import type { RiaSettings } from '../../storage/types.ts'
import type { ExecutorRegistry } from '../../executor/registry.ts'
import {
  approve,
  clonePreconditions,
  emptyPreconditions,
  mergePreconditions,
  reject,
  type ChatToolIntent,
  type ChatToolName,
} from './gate-types.ts'
import type {
  GateOutcome,
  ResolvedBatchPlan,
  ResolvedCognitionPlan,
  ResolvedForwardPlan,
  ResolvedIntentBase,
  ResolvedPlanBatch,
  ResolvedPreconditions,
  ResolvedQueryIntent,
  ResolvedRespondPlan,
  ResolvedScopePlan,
  ResolvedSessionBatch,
  ResolvedStopPlan,
  ResolvedToolPlan,
  RiaChatForwardIntent,
  RiaChatMemoryIntent,
  RiaChatPlanIntent,
  RiaChatQueryIntent,
  RiaChatRespondIntent,
  RiaChatScopeIntent,
  RiaChatSessionIntent,
  RiaChatStopIntent,
  RiaChatTicketsIntent,
  SemanticGateInput,
  SemanticGatePort,
} from './gate-types.ts'
import type { HostSchedulePort, P6Selection, P6SelectionInput } from '../ports.ts'

export type ResolveIntentBase = ResolvedIntentBase
export type ResolveIntentInput = ResolvedIntentBase & { intent: ChatToolIntent }
export type ResolveScopeInput = ResolvedIntentBase & { intent: RiaChatScopeIntent }
export type ResolvePlanInput = ResolvedIntentBase & { intent: RiaChatPlanIntent }
export type ResolveTicketsInput = ResolvedIntentBase & { intent: RiaChatTicketsIntent }
export type ResolveStopInput = ResolvedIntentBase & { intent: RiaChatStopIntent }
export type ResolveForwardInput = ResolvedIntentBase & { intent: RiaChatForwardIntent }
export type ResolveRespondInput = ResolvedIntentBase & { intent: RiaChatRespondIntent }
export type ResolveMemoryInput = ResolvedIntentBase & { intent: RiaChatMemoryIntent }
export type ResolveSessionInput = ResolvedIntentBase & { intent: RiaChatSessionIntent }
export type ResolveQueryInput = ResolvedIntentBase & { intent: RiaChatQueryIntent }

export interface GateAndResolveInput extends ResolvedIntentBase {
  intent: ChatToolIntent
  semanticGate?: SemanticGatePort
}

export type { SemanticGateInput, SemanticGatePort }

// ---------------------------------------------------------------------------
// Registry -> ResolveEnvironment adapter (read-only projection)
// ---------------------------------------------------------------------------

export interface RegistryResolveEnvironmentOptions {
  hostSchedule?: HostSchedulePort
  currentBootId?: string
  riaRoot?: string
  resolveHostWorkspace?: (hint: string) => Promise<{ workspaceId?: string; name?: string; driverId?: string; cwd: string } | null> | { workspaceId?: string; name?: string; driverId?: string; cwd: string } | null
  isDriverOnline?: (driverId: string) => boolean
  listPendingInteractions?: () => readonly import('./gate-types.ts').PendingInteractionSummary[]
  listModels?: (driverId?: string) => Promise<readonly import('./gate-types.ts').ResolveModelEntry[]> | readonly import('./gate-types.ts').ResolveModelEntry[]
  allocateId?: (prefix: string) => string
  chatSessionId?: string | null
}

export function createRegistryResolveEnvironment(
  registry: Pick<ExecutorRegistry, 'getDriver' | 'listDrivers' | 'listModels'>,
  options: RegistryResolveEnvironmentOptions = {},
): import('./gate-types.ts').ResolveEnvironment {
  return {
    getDriver(driverId) {
      const driver = registry.getDriver(driverId)
      if (!driver) return undefined
      return {
        driverId: driver.driverId,
        capabilities: driver.capabilities,
        listSessions: () => driver.listSessions(),
        ...(driver.listModels ? { listModels: () => driver.listModels?.() ?? Promise.resolve([]) } : {}),
        ...(driver.listPresets ? { listPresets: () => driver.listPresets?.() ?? Promise.resolve([]) } : {}),
        ...(driver.probe ? { probe: (executorId: string) => driver.probe(executorId) } : {}),
        ...(driver.probeWorkspaceHead ? { probeWorkspaceHead: (cwd: string) => driver.probeWorkspaceHead?.(cwd) ?? Promise.resolve(null) } : {}),
        supportsSessionOps: {
          updateSession: typeof driver.updateSession === 'function',
          compact: typeof driver.compact === 'function',
          archive: true,
          answerContinuedQuestion: typeof driver.answerContinuedQuestion === 'function',
        },
      }
    },
    listDriverIds: () => registry.listDrivers(),
    hostSchedule: options.hostSchedule,
    currentBootId: options.currentBootId,
    riaRoot: options.riaRoot,
    resolveHostWorkspace: options.resolveHostWorkspace,
    isDriverOnline: options.isDriverOnline,
    listPendingInteractions: options.listPendingInteractions,
    listModels: options.listModels,
    allocateId: options.allocateId,
    chatSessionId: options.chatSessionId,
  }
}

// ---------------------------------------------------------------------------
// Public resolve* entry points (implemented below)
// ---------------------------------------------------------------------------

export async function resolveQueryIntent(input: ResolveQueryInput): Promise<GateOutcome<ResolvedQueryIntent>> {
  const queries = input.intent.queries
  if (!Array.isArray(queries) || queries.length === 0) {
    return reject({ code: 'invalid_intent', reason: '查询请求不能为空' })
  }
  const views = new Set(['workspaces', 'sessions', 'tickets', 'topics', 'plans', 'cognitions'])
  for (const query of queries) {
    if (!views.has(query.view)) {
      return reject({ code: 'invalid_intent', reason: `未知查询视角 ${String(query.view)}` })
    }
  }
  return approve({ tool: 'ria_chat_query', queries: queries.map(query => ({ ...query })) })
}

/** Placeholder implementations replaced in the next commit. */
export async function resolveScopeIntent(_input: ResolveScopeInput): Promise<GateOutcome<ResolvedScopePlan>> {
  return reject({ code: 'need_user_confirm', reason: 'resolveScopeIntent 尚未实现' })
}

export async function resolvePlanIntent(_input: ResolvePlanInput): Promise<GateOutcome<ResolvedPlanBatch>> {
  return reject({ code: 'need_user_confirm', reason: 'resolvePlanIntent 尚未实现' })
}

export async function resolveTicketsIntent(_input: ResolveTicketsInput): Promise<GateOutcome<ResolvedBatchPlan>> {
  return reject({ code: 'need_user_confirm', reason: 'resolveTicketsIntent 尚未实现' })
}

export async function resolveStopIntent(_input: ResolveStopInput): Promise<GateOutcome<ResolvedStopPlan>> {
  return reject({ code: 'need_user_confirm', reason: 'resolveStopIntent 尚未实现' })
}

export async function resolveForwardIntent(_input: ResolveForwardInput): Promise<GateOutcome<ResolvedForwardPlan>> {
  return reject({ code: 'need_user_confirm', reason: 'resolveForwardIntent 尚未实现' })
}

export async function resolveRespondIntent(_input: ResolveRespondInput): Promise<GateOutcome<ResolvedRespondPlan>> {
  return reject({ code: 'need_user_confirm', reason: 'resolveRespondIntent 尚未实现' })
}

export async function resolveMemoryIntent(_input: ResolveMemoryInput): Promise<GateOutcome<ResolvedCognitionPlan>> {
  return reject({ code: 'need_user_confirm', reason: 'resolveMemoryIntent 尚未实现' })
}

export async function resolveSessionIntent(_input: ResolveSessionInput): Promise<GateOutcome<ResolvedSessionBatch>> {
  return reject({ code: 'need_user_confirm', reason: 'resolveSessionIntent 尚未实现' })
}

export async function resolveIntent(input: ResolveIntentInput): Promise<GateOutcome<ResolvedToolPlan>> {
  switch (input.intent.tool) {
    case 'ria_chat_query':
      return resolveQueryIntent({ ...input, intent: input.intent })
    case 'ria_chat_scope':
      return resolveScopeIntent({ ...input, intent: input.intent })
    case 'ria_chat_plan':
      return resolvePlanIntent({ ...input, intent: input.intent })
    case 'ria_chat_tickets':
      return resolveTicketsIntent({ ...input, intent: input.intent })
    case 'ria_chat_stop':
      return resolveStopIntent({ ...input, intent: input.intent })
    case 'ria_chat_forward':
      return resolveForwardIntent({ ...input, intent: input.intent })
    case 'ria_chat_respond':
      return resolveRespondIntent({ ...input, intent: input.intent })
    case 'ria_chat_memory':
      return resolveMemoryIntent({ ...input, intent: input.intent })
    case 'ria_chat_session':
      return resolveSessionIntent({ ...input, intent: input.intent })
  }
}

export async function gateIntent(input: GateAndResolveInput): Promise<GateOutcome<ResolvedToolPlan>> {
  return reject({ code: 'need_user_confirm', reason: 'gateIntent 尚未实现' })
}

export function toolNameOf(intent: ChatToolIntent): ChatToolName {
  return intent.tool
}

// Keep helper imports referenced until the full implementation lands.
export type { ReadonlyRiaStorage, RiaSettings, ResolvedPreconditions, P6Selection, P6SelectionInput }
export const _placeholderHelpers = { approve, reject, clonePreconditions, emptyPreconditions, mergePreconditions }
