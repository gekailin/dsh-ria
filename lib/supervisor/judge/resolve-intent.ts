// Read-only Resolve pre-resolution and binary semantic Gate orchestration.
// Every resolve* function accepts ReadonlyRiaStorage and performs zero writes on
// SQLite and zero side effects on disk. Phase A and the binary semantic Gate enter
// only through injected pure ports.

import type { ReadonlyRiaStorage } from '../../storage/storage.ts'
import {
  canReopen,
  driverKindOf,
  firstLinePreview,
  hasAppliedFollower,
  isClaimed,
  needsReview,
  normalizeCwd,
} from '../../storage/rules.ts'
import type {
  AttachmentRef,
  Cognition,
  CognitionEventDraft,
  CognitionKind,
  CognitionScope,
  DispatchSpec,
  Executor,
  ExecutorMode,
  ExecutorTagUpdate,
  ModelRef,
  PlanItem,
  RiaSettings,
  SandboxMode,
  ScheduleTiming,
  Ticket,
  TicketUpdatePatch,
  Workspace,
  WorkspaceKind,
} from '../../storage/types.ts'
import type { ExecutorCapabilities, ProbeOptions, SessionSnapshot } from '../../executor/types.ts'
import type { ExecutorRegistry } from '../../executor/registry.ts'
import {
  activePendingConfirmation,
  activePendingWorkspaceDrafts,
  approve,
  clonePreconditions,
  emptyPreconditions,
  hasId,
  idList,
  mergePreconditions,
  normalizePhaseAResult,
  normalizeSemanticGateDecision,
  reject,
  resolveConfirmationReply,
  resolvePreviousOptionReply,
  scopeSessionChangeNeedsRecon,
  scopeWorkspaceNeedsRecon,
  semanticGateReject,
  type ChatToolIntent,
  type ChatToolName,
  type ExpectedExecutorSnapshot,
  type ExpectedWorkspaceLocator,
  type GateOutcome,
  type GateRejectCode,
  type GateRejectDetails,
  type HostWorkspaceCandidate,
  type PhaseACognitionEntry,
  type PhaseAExecutorProfile,
  type PhaseAHandler,
  type PhaseAInput,
  type PhaseAResult,
  type PhaseAWorkspaceProfile,
  type PendingInteractionSummary,
  type RecentUserSnapshot,
  type ResolveDriverPort,
  type ResolveEnvironment,
  type ResolveModelEntry,
  type ResolvePresetEntry,
  type ResolvedBatchPlan,
  type ResolvedCognitionOperation,
  type ResolvedCognitionPlan,
  type ResolvedForwardPlan,
  type ResolvedIntentBase,
  type ResolvedPlanBatch,
  type ResolvedPlanOp,
  type ResolvedPlanScheduleCreate,
  type ResolvedPlanScheduleEdit,
  type ResolvedPlanTrigger,
  type ResolvedPreconditions,
  type ResolvedQueryIntent,
  type ResolvedRespondPlan,
  type ResolvedRespondTarget,
  type ResolvedScopeCreateExecutor,
  type ResolvedScopeOp,
  type ResolvedScopePlan,
  type ResolvedScopeRule,
  type ResolvedScopeSessionChange,
  type ResolvedScopeWorkspace,
  type ResolvedSessionBatch,
  type ResolvedSessionOp,
  type ResolvedStopOtherWorkspace,
  type ResolvedStopPlan,
  type ResolvedStopResolutionKind,
  type ResolvedStopTicket,
  type ResolvedStopWorkspace,
  type ResolvedTicketAction,
  type ResolvedTicketCreate,
  type ResolvedToolPlan,
  type ResolvedWorkspaceChoice,
  type RiaChatForwardIntent,
  type RiaChatMemoryIntent,
  type RiaChatPlanIntent,
  type RiaChatQueryIntent,
  type RiaChatRespondIntent,
  type RiaChatScopeIntent,
  type RiaChatSessionIntent,
  type RiaChatStopIntent,
  type RiaChatTicketsIntent,
  type SemanticExecutorSummary,
  type SemanticGateEvidence,
  type SemanticGateInput,
  type SemanticGatePort,
  type SemanticRuleSummary,
  type SemanticTicketSummary,
  type ScopeOpIntent,
  type SessionOpIntent,
  type TicketActionIntent,
  type TicketCreateIntent,
} from './gate-types.ts'
import {
  collectNewWorkspaceConfirmationDrafts,
  contextAssistLevel1,
  currentTurnHumanMessages,
  detectHighRiskSessionSteps,
  evaluateHardGate,
  hasExplicitInterruptConfirmation,
  isEnrolledExecutor,
} from './hard-gates.ts'
import { executorCompatibilityIssue } from './compat.ts'
import { resolveExecutor } from './resolve-executor.ts'
import type { ResolveExecutorSnapshot, ResolveExecutorTicket } from './resolve-executor.ts'
import type { HostSchedulePort, P6Selection, P6SelectionInput } from '../ports.ts'
import { TrackedReadonlyStorage, untrackedStorage } from './tracked-storage.ts'
import type { EvidenceTargets } from './tracked-storage.ts'

export type ResolveIntentBase = ResolvedIntentBase
export type ResolveIntentInput = ResolvedIntentBase & { intent: ChatToolIntent }
export type ResolveScopeInput = ResolvedIntentBase & { intent: RiaChatScopeIntent }
export type ResolvePlanInput = ResolvedIntentBase & { intent: RiaChatPlanIntent }
export type ResolveTicketsInput = ResolvedIntentBase & { intent: RiaChatTicketsIntent }
export type ResolveStopInput = ResolvedIntentBase & { intent: RiaChatStopIntent }
export type ResolveForwardInput = ResolvedIntentBase & { intent: RiaChatForwardIntent }
export type ResolveRespondInput = ResolvedIntentBase & { intent: RiaChatRespondIntent }
export type ResolveQueryInput = ResolvedIntentBase & { intent: RiaChatQueryIntent }
export type ResolveMemoryInput = ResolvedIntentBase & { intent: RiaChatMemoryIntent }
export type ResolveSessionInput = ResolvedIntentBase & { intent: RiaChatSessionIntent }

export interface GateAndResolveInput extends ResolvedIntentBase {
  intent: ChatToolIntent
  semanticGate?: SemanticGatePort
}

export type { SemanticGateInput, SemanticGatePort }

// ---------------------------------------------------------------------------
// Small internal helpers
// ---------------------------------------------------------------------------

type Resolution<T> = { ok: true; value: T } | { ok: false; reject: GateRejectDetails }

function ok<T>(value: T): Resolution<T> {
  return { ok: true, value }
}

function fail<T>(
  code: GateRejectCode,
  reason: string,
  extra: Pick<GateRejectDetails, 'question' | 'options' | 'candidates' | 'runningTicketId' | 'winner' | 'outcome'> = {},
): Resolution<T> {
  return { ok: false, reject: reject({ code, reason, ...extra }) }
}

function nowMs(input: ResolvedIntentBase): number {
  return input.clock ? input.clock.now() : Date.now()
}

function normalizeLocator(driverId: string, cwd: string): string {
  try {
    return normalizeCwd(driverId, cwd)
  } catch {
    return cwd
  }
}

function sameLocator(driverId: string, left: string, right: string): boolean {
  return normalizeLocator(driverId, left) === normalizeLocator(driverId, right)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function workspaceNameFromCwd(cwd: string): string {
  const parts = cwd.split(/[\\/]/).filter(part => part.length > 0)
  return parts[parts.length - 1] ?? cwd
}

function sortIds(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b))
}

function allocateId(input: ResolvedIntentBase, prefix: string, exists: (id: string) => boolean): string {
  const provided = input.env.allocateId?.(prefix)
  if (typeof provided === 'string' && provided.trim().length > 0 && !exists(provided)) return provided
  let index = 1
  while (exists(`${prefix}-${index}`)) index += 1
  return `${prefix}-${index}`
}

function expectedExecutorSnapshot(executor: Executor): ExpectedExecutorSnapshot {
  return {
    executorId: executor.executorId,
    present: true,
    mode: executor.mode,
    archived: executor.archived,
    driverId: executor.driverId,
    cwd: executor.cwd,
    sandboxMode: executor.sandboxMode,
    title: executor.title,
    permissionPreset: executor.permissionPreset,
    createdBy: executor.createdBy,
    model: executor.model ?? null,
  }
}

function expectedAbsentExecutor(snapshot: SessionSnapshot): ExpectedExecutorSnapshot {
  return {
    executorId: snapshot.executorId,
    present: false,
    mode: 'unfollowed',
    archived: snapshot.archived,
    driverId: snapshot.driverId,
    cwd: snapshot.cwd,
    sandboxMode: snapshot.sandboxMode ?? null,
    title: snapshot.title,
    permissionPreset: snapshot.permissionPreset ?? null,
    createdBy: 'user',
  }
}

function existingWorkspaceLocator(workspace: Workspace): ExpectedWorkspaceLocator {
  return {
    workspaceId: workspace.workspaceId,
    driverId: workspace.driverId,
    cwd: workspace.cwd,
    exists: true,
    name: workspace.name,
  }
}

function draftWorkspaceLocator(workspace: Workspace): ExpectedWorkspaceLocator {
  return {
    workspaceId: null,
    driverId: workspace.driverId,
    cwd: workspace.cwd,
    exists: false,
    name: workspace.name,
  }
}

function makeWorkspaceDraft(
  workspaceId: string,
  name: string,
  driverId: string,
  cwd: string,
  kind: WorkspaceKind,
  now: number,
): Workspace {
  return {
    workspaceId,
    name: name.trim().length > 0 ? name.trim() : workspaceNameFromCwd(cwd),
    driverId,
    cwd: normalizeLocator(driverId, cwd),
    kind,
    activeProfileTicketId: null,
    onboardedAt: null,
    onboardedHead: null,
    overview: null,
    createdAt: now,
    updatedAt: now,
  }
}

function workspaceExists(storage: ReadonlyRiaStorage): (id: string) => boolean {
  const raw = untrackedStorage(storage)
  return id => raw.getWorkspace(id) !== null
}

function planExists(storage: ReadonlyRiaStorage): (id: string) => boolean {
  const raw = untrackedStorage(storage)
  return id => raw.getPlan(id) !== null
}

function cognitionExists(storage: ReadonlyRiaStorage): (id: string) => boolean {
  const raw = untrackedStorage(storage)
  return id => raw.getCognition(id) !== null
}

const SANDBOX_MODES = new Set<string>(['read-only', 'workspace-write', 'danger-full-access'])

function isSandboxMode(value: unknown): value is SandboxMode {
  return typeof value === 'string' && SANDBOX_MODES.has(value)
}

function asTrimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

// ---------------------------------------------------------------------------
// Registry -> ResolveEnvironment adapter (read-only projection)
// ---------------------------------------------------------------------------

export interface RegistryResolveEnvironmentOptions {
  hostSchedule?: HostSchedulePort
  currentBootId?: string
  riaRoot?: string
  resolveHostWorkspace?: (hint: string) => Promise<HostWorkspaceCandidate | null> | HostWorkspaceCandidate | null
  isDriverOnline?: (driverId: string) => boolean
  listPendingInteractions?: () => readonly PendingInteractionSummary[]
  listModels?: (driverId?: string) => Promise<readonly ResolveModelEntry[]> | readonly ResolveModelEntry[]
  allocateId?: (prefix: string) => string
  chatSessionId?: string | null
}

export function createRegistryResolveEnvironment(
  registry: Pick<ExecutorRegistry, 'getDriver' | 'listDrivers' | 'listModels'>,
  options: RegistryResolveEnvironmentOptions = {},
): ResolveEnvironment {
  return {
    getDriver(driverId) {
      const driver = registry.getDriver(driverId)
      if (!driver) return undefined
      const port: ResolveDriverPort = {
        driverId: driver.driverId,
        capabilities: driver.capabilities,
        listSessions: () => driver.listSessions(),
        supportsSessionOps: {
          updateSession: typeof driver.updateSession === 'function',
          compact: typeof driver.compact === 'function',
          archive: typeof driver.archive === 'function',
          answerContinuedQuestion: typeof driver.answerContinuedQuestion === 'function',
        },
      }
      if (driver.listModels) port.listModels = () => driver.listModels?.() ?? Promise.resolve([])
      if (driver.listPresets) port.listPresets = () => driver.listPresets?.() ?? Promise.resolve([])
      if (driver.probe) port.probe = (executorId: string, opts?: ProbeOptions) => driver.probe(executorId, opts)
      if (driver.probeWorkspaceHead) {
        port.probeWorkspaceHead = (cwd: string) => driver.probeWorkspaceHead?.(cwd) ?? Promise.resolve(null)
      }
      return port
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

// ---------------------------------------------------------------------------
// Shared workspace / driver / session resolution helpers
// ---------------------------------------------------------------------------

interface ResolvedWorkspaceTarget {
  workspaceId: string | null
  driverId: string
  cwd: string
  name: string
  kind: WorkspaceKind
  create: boolean
  draft?: Workspace
}

function toResolvedScopeWorkspace(target: ResolvedWorkspaceTarget): ResolvedScopeWorkspace {
  const base = {
    workspaceId: target.workspaceId,
    driverId: target.driverId,
    name: target.name,
    cwd: target.cwd,
    kind: target.kind,
    create: target.create,
  }
  return target.draft ? { ...base, draft: { ...target.draft } } : base
}

function managedWorkspaceTarget(workspace: Workspace): ResolvedWorkspaceTarget {
  return {
    workspaceId: workspace.workspaceId,
    driverId: workspace.driverId,
    cwd: workspace.cwd,
    name: workspace.name,
    kind: workspace.kind,
    create: false,
  }
}

function driversToSearch(input: ResolvedIntentBase): string[] {
  return sortIds(input.env.listDriverIds())
}

async function loadDriverSessions(
  input: ResolvedIntentBase,
  driverId: string,
  cache: Map<string, SessionSnapshot[]>,
): Promise<SessionSnapshot[]> {
  const cached = cache.get(driverId)
  if (cached) return cached
  const driver = input.env.getDriver(driverId)
  let sessions: SessionSnapshot[] = []
  if (driver) {
    try {
      sessions = [...await driver.listSessions()]
    } catch {
      sessions = []
    }
  }
  cache.set(driverId, sessions)
  return sessions
}

/**
 * Read the host session's current committed cursor for a Session that Ria is
 * about to adopt. Starting from 0 would replay old history into a fresh
 * executor; an unavailable probe stays 0 so reconciliation can still catch up.
 */
async function probeLastObservedSeq(
  input: ResolvedIntentBase,
  driverId: string,
  executorId: string,
): Promise<number> {
  const driver = input.env.getDriver(driverId)
  if (!driver?.probe) return 0
  try {
    const fast = await driver.probe(executorId, { mode: 'fast' })
    if (typeof fast.lastSeq === 'number' && Number.isFinite(fast.lastSeq)) return fast.lastSeq
    const full = await driver.probe(executorId, { mode: 'full' })
    return typeof full.lastSeq === 'number' && Number.isFinite(full.lastSeq) ? full.lastSeq : 0
  } catch {
    return 0
  }
}

async function resolveWorkspaceTarget(
  input: ResolvedIntentBase,
  hintArg: string,
  driverHint: string | undefined,
  now: number,
): Promise<Resolution<ResolvedWorkspaceTarget>> {
  const hint = asTrimmed(hintArg)
  const hintDriver = asTrimmed(driverHint)
  if (hint.length === 0) {
    return fail('need_user_confirm', '缺少目标工作区提示，无法确定要操作的工作区', { question: '请指明目标工作区（名称、工作区 ID 或路径）' })
  }
  const managedMatches = input.storage.listWorkspaces().filter(workspace => {
    if (hintDriver.length > 0 && workspace.driverId !== hintDriver) return false
    return workspace.workspaceId === hint
      || workspace.name === hint
      || sameLocator(workspace.driverId, workspace.cwd, hint)
  })
  if (managedMatches.length > 1) {
    return fail('need_user_confirm', `工作区提示「${hint}」命中多个已纳管工作区，请指明具体工作区`, {
      candidates: managedMatches.map(workspace => workspace.workspaceId),
    })
  }
  const managed = managedMatches[0]
  if (managed) return ok(managedWorkspaceTarget(managed))

  let candidate: HostWorkspaceCandidate | null = null
  if (input.env.resolveHostWorkspace) {
    try {
      candidate = await input.env.resolveHostWorkspace(hint)
    } catch {
      candidate = null
    }
  }
  if (candidate) {
    if (candidate.workspaceId !== undefined) {
      const byId = input.storage.getWorkspace(candidate.workspaceId)
      if (byId) return ok(managedWorkspaceTarget(byId))
    }
    const candidateDriver = asTrimmed(candidate.driverId)
    if (hintDriver.length > 0 && candidateDriver.length > 0 && hintDriver !== candidateDriver) {
      return fail('need_user_confirm', `工作区「${hint}」属于驱动 ${candidateDriver}，与指定的驱动 ${hintDriver} 不一致`, {
        candidates: [candidateDriver, hintDriver],
      })
    }
    let driverId = candidateDriver.length > 0 ? candidateDriver : hintDriver
    if (driverId.length === 0) {
      const ids = driversToSearch(input)
      if (ids.length !== 1 || ids[0] === undefined) {
        return fail('need_user_confirm', `工作区「${hint}」未指明驱动，存在多个候选驱动`, { candidates: ids })
      }
      driverId = ids[0]
    }
    if (!input.env.getDriver(driverId)) {
      return fail('need_user_confirm', `驱动 ${driverId} 未注册，无法登记工作区「${hint}」`, { candidates: [driverId] })
    }
    const cwd = normalizeLocator(driverId, asTrimmed(candidate.cwd).length > 0 ? asTrimmed(candidate.cwd) : hint)
    const name = asTrimmed(candidate.name).length > 0 ? asTrimmed(candidate.name) : workspaceNameFromCwd(cwd)
    const reusableDraft = activePendingWorkspaceDrafts(input.snapshot, { allowSameTurn: true }).find(item =>
      item.kind === 'project'
      && item.driverId === driverId
      && sameLocator(driverId, item.cwd, cwd)
      && !workspaceExists(input.storage)(item.workspaceId),
    )
    const draft = makeWorkspaceDraft(
      reusableDraft?.workspaceId ?? allocateId(input, 'workspace', workspaceExists(input.storage)),
      name,
      driverId,
      cwd,
      'project',
      now,
    )
    return ok({ workspaceId: draft.workspaceId, driverId, cwd: draft.cwd, name: draft.name, kind: 'project', create: true, draft })
  }

  if (hint.startsWith('/') || hint.startsWith('./') || hint.startsWith('../')) {
    let driverId = hintDriver
    if (driverId.length === 0) {
      const ids = driversToSearch(input)
      if (ids.length !== 1 || ids[0] === undefined) {
        return fail('need_user_confirm', `路径「${hint}」未指明驱动，存在多个候选驱动`, { candidates: ids })
      }
      driverId = ids[0]
    }
    if (!input.env.getDriver(driverId)) {
      return fail('need_user_confirm', `驱动 ${driverId} 未注册，无法登记工作区「${hint}」`, { candidates: [driverId] })
    }
    const cwd = normalizeLocator(driverId, hint)
    const reusableDraft = activePendingWorkspaceDrafts(input.snapshot, { allowSameTurn: true }).find(item =>
      item.kind === 'project'
      && item.driverId === driverId
      && sameLocator(driverId, item.cwd, cwd)
      && !workspaceExists(input.storage)(item.workspaceId),
    )
    const draft = makeWorkspaceDraft(
      reusableDraft?.workspaceId ?? allocateId(input, 'workspace', workspaceExists(input.storage)),
      workspaceNameFromCwd(cwd),
      driverId,
      cwd,
      'project',
      now,
    )
    return ok({ workspaceId: draft.workspaceId, driverId, cwd: draft.cwd, name: draft.name, kind: 'project', create: true, draft })
  }

  return fail('need_user_confirm', `未找到工作区「${hint}」`, {
    candidates: input.storage.listWorkspaces().map(workspace => workspace.workspaceId),
    question: '请确认要操作的工作区名称、ID 或路径',
  })
}

async function loadDriverModels(input: ResolvedIntentBase, driver: ResolveDriverPort): Promise<readonly ResolveModelEntry[] | null> {
  if (driver.listModels) {
    try {
      return await driver.listModels()
    } catch {
      return null
    }
  }
  if (input.env.listModels) {
    try {
      return await input.env.listModels(driver.driverId)
    } catch {
      return null
    }
  }
  return null
}

function modelOptions(models: readonly ResolveModelEntry[]): string[] {
  return models.slice(0, 12).map(entry => `${entry.provider}/${entry.model}`)
}

async function resolveModelChoice(
  input: ResolvedIntentBase,
  driver: ResolveDriverPort,
  explicit: ModelRef | undefined,
  hint: string | undefined,
): Promise<Resolution<ModelRef | null>> {
  const explicitModel = explicit === undefined ? null : explicit
  const hintText = asTrimmed(hint)
  if (explicitModel === null && hintText.length === 0) return ok(null)
  const models = await loadDriverModels(input, driver)
  if (models === null) {
    return fail('need_user_confirm', `无法获取驱动 ${driver.driverId} 的已授权模型目录，不能校验目标模型`)
  }
  if (explicitModel !== null) {
    const provider = asTrimmed(explicitModel.provider)
    const model = asTrimmed(explicitModel.model)
    if (model.length === 0) return fail('invalid_intent', '模型参数缺少 model 字段')
    const matches = models.filter(entry => entry.model === model && (provider.length === 0 || entry.provider === provider))
    if (matches.length === 0) {
      return fail('need_user_confirm', `模型 ${provider.length > 0 ? `${provider}/` : ''}${model} 不在驱动 ${driver.driverId} 的已授权模型目录中`, {
        candidates: modelOptions(models),
        question: '请从已授权模型目录中选择',
      })
    }
    if (matches.length > 1 && provider.length === 0) {
      return fail('need_user_confirm', `模型 ${model} 存在多个 provider，请明确指定`, {
        candidates: matches.map(entry => `${entry.provider}/${entry.model}`),
      })
    }
    const chosen = matches[0]
    if (!chosen) return fail('need_user_confirm', '模型解析失败')
    const effort = asTrimmed(explicitModel.reasoningEffort)
    if (effort.length > 0 && chosen.reasoningEfforts !== undefined && chosen.reasoningEfforts.length > 0 && !chosen.reasoningEfforts.includes(effort)) {
      return fail('need_user_confirm', `模型 ${chosen.provider}/${chosen.model} 不支持思考强度 ${effort}`, {
        candidates: [...chosen.reasoningEfforts],
      })
    }
    return ok({
      provider: chosen.provider,
      model: chosen.model,
      ...(effort.length > 0 ? { reasoningEffort: effort } : {}),
    })
  }
  const needle = hintText.toLowerCase()
  const exact = models.filter(entry => {
    const full = `${entry.provider}/${entry.model}`.toLowerCase()
    return full === needle || entry.model.toLowerCase() === needle || (entry.label?.toLowerCase() ?? '') === needle
  })
  let matches = exact
  if (matches.length === 0) {
    matches = models.filter(entry => {
      const label = entry.label?.toLowerCase() ?? ''
      return entry.model.toLowerCase().includes(needle) || label.includes(needle) || `${entry.provider}/${entry.model}`.toLowerCase().includes(needle)
    })
  }
  if (matches.length === 0) {
    return fail('need_user_confirm', `未找到匹配「${hintText}」的已授权模型`, {
      candidates: modelOptions(models),
      question: '请从已授权模型目录中选择目标模型',
    })
  }
  if (matches.length > 1) {
    return fail('need_user_confirm', `模型提示「${hintText}」命中多个候选，请指明具体模型`, {
      candidates: modelOptions(matches),
    })
  }
  const chosen = matches[0]
  if (!chosen) return fail('need_user_confirm', '模型解析失败')
  return ok({ provider: chosen.provider, model: chosen.model })
}

async function loadDriverPresets(input: ResolvedIntentBase, driver: ResolveDriverPort): Promise<readonly ResolvePresetEntry[] | null> {
  if (!driver.listPresets) return null
  try {
    return await driver.listPresets()
  } catch {
    return null
  }
}

async function resolvePresetChoice(
  input: ResolvedIntentBase,
  driver: ResolveDriverPort,
  explicit: string | undefined,
  hint: string | undefined,
): Promise<Resolution<string | null>> {
  const explicitId = asTrimmed(explicit)
  const hintText = asTrimmed(hint)
  if (explicitId.length === 0 && hintText.length === 0) return ok(null)
  const presets = await loadDriverPresets(input, driver)
  if (presets === null) {
    return fail('need_user_confirm', `驱动 ${driver.driverId} 不支持或无法列出 Agent preset 目录`)
  }
  if (explicitId.length > 0) {
    const matches = presets.filter(preset => preset.id === explicitId || preset.name === explicitId)
    if (matches.length === 0) {
      return fail('need_user_confirm', `Agent preset「${explicitId}」不存在于驱动 ${driver.driverId} 的可用目录`, {
        candidates: presets.map(preset => preset.id),
      })
    }
    if (matches.length > 1) {
      return fail('need_user_confirm', `Agent preset「${explicitId}」命中多个候选`, {
        candidates: matches.map(preset => preset.id),
      })
    }
    const chosen = matches[0]
    if (!chosen) return fail('need_user_confirm', 'preset 解析失败')
    return ok(chosen.id)
  }
  const needle = hintText.toLowerCase()
  const exact = presets.filter(preset =>
    preset.id.toLowerCase() === needle
    || (preset.name?.toLowerCase() ?? '') === needle
  )
  let matches = exact
  if (matches.length === 0) {
    matches = presets.filter(preset =>
      preset.id.toLowerCase().includes(needle)
      || (preset.name?.toLowerCase() ?? '').includes(needle)
      || (preset.description?.toLowerCase() ?? '').includes(needle)
    )
  }
  if (matches.length === 0) {
    return fail('need_user_confirm', `未找到匹配「${hintText}」的 Agent preset`, {
      candidates: presets.map(preset => preset.id),
    })
  }
  if (matches.length > 1) {
    return fail('need_user_confirm', `Agent preset 提示「${hintText}」命中多个候选，请指明`, {
      candidates: matches.map(preset => preset.id),
    })
  }
  const chosen = matches[0]
  if (!chosen) return fail('need_user_confirm', 'preset 解析失败')
  return ok(chosen.id)
}

function sandboxSupportIssue(driver: ResolveDriverPort, mode: SandboxMode): Resolution<null> {
  if (mode === 'read-only' && driverKindOf(driver.driverId) === 'acp' && driver.capabilities.supportsReadOnlyInspector !== true) {
    return fail('need_user_confirm', `驱动 ${driver.driverId} 不支持强只读沙箱模式（read-only），按 Fail-closed 拒绝`)
  }
  return ok(null)
}

// ---------------------------------------------------------------------------
// ria_chat_scope
// ---------------------------------------------------------------------------

function createExecutorRule(title: string, posTags: readonly string[], negTags: readonly string[]): { title: string; body: string } | null {
  if (posTags.length === 0 && negTags.length === 0) return null
  const body = [
    `执行者「${title}」的长期分工与禁区约定：`,
    `- 负责方向：${posTags.length > 0 ? posTags.join('、') : '（未显式指定，按工作区任务默认安排）'}`,
    `- 严禁派发（语义禁区）：${negTags.length > 0 ? negTags.join('、') : '（无）'}`,
    '派发时须遵守 posTags / negTags 的语义，不得只看字段子串。',
  ].join('\n')
  return { title: `执行者分工：${title}`, body }
}

async function resolveCreateExecutor(
  input: ResolveScopeInput,
  op: ScopeOpIntent,
  cache: Map<string, SessionSnapshot[]>,
  now: number,
): Promise<Resolution<{ create: ResolvedScopeCreateExecutor; workspaceTarget: ResolvedWorkspaceTarget; workspace: ResolvedScopeWorkspace }>> {
  const title = asTrimmed(op.title)
  if (title.length === 0) return fail('invalid_intent', 'create_executor 必须提供非空会话标题 title')
  const targetRes = await resolveWorkspaceTarget(input, asTrimmed(op.workspaceHint), op.driverHint, now)
  if (!targetRes.ok) return targetRes
  const target = targetRes.value
  const driver = input.env.getDriver(target.driverId)
  if (!driver) {
    return fail('need_user_confirm', `驱动 ${target.driverId} 未注册，无法创建执行者`, { candidates: [target.driverId] })
  }
  const targetCwd = target.cwd
  const collisions: string[] = []
  for (const executor of input.storage.listExecutors()) {
    if (executor.archived) continue
    if (executor.driverId !== target.driverId) continue
    if (!sameLocator(executor.driverId, executor.cwd, targetCwd)) continue
    if (executor.title === title) collisions.push(executor.executorId)
  }
  for (const session of await loadDriverSessions(input, target.driverId, cache)) {
    if (session.archived) continue
    if (!sameLocator(session.driverId, session.cwd, targetCwd)) continue
    if (session.title === title) collisions.push(session.executorId)
  }
  if (collisions.length > 0) {
    return fail('need_user_confirm', `工作区「${target.name}」已存在同名会话「${title}」，请更换标题或复用现有会话`, {
      candidates: sortIds(collisions),
    })
  }
  const presetRes = await resolvePresetChoice(input, driver, op.preset, op.presetHint)
  if (!presetRes.ok) return presetRes
  const modelRes = await resolveModelChoice(input, driver, op.model, op.modelHint)
  if (!modelRes.ok) return modelRes
  let sandboxMode: SandboxMode | null = null
  if (op.sandboxMode !== undefined) {
    if (!isSandboxMode(op.sandboxMode)) return fail('invalid_intent', `非法沙箱模式 ${String(op.sandboxMode)}`)
    sandboxMode = op.sandboxMode
    const support = sandboxSupportIssue(driver, sandboxMode)
    if (!support.ok) return support
  }
  const posTags = [...(op.posTags ?? [])]
  const negTags = [...(op.negTags ?? [])]
  const mode: 'dispatch' | 'observe' = op.mode === 'observe' ? 'observe' : 'dispatch'
  const preset = presetRes.value
  const model = modelRes.value
  const workspace = toResolvedScopeWorkspace(target)
  const rule = createExecutorRule(title, posTags, negTags)
  const createSpec: ResolvedScopeCreateExecutor['createSpec'] = {
    cwd: targetCwd,
    title,
    workspaceTitle: workspace.name,
    ...(preset !== null ? { preset } : {}),
    ...(model !== null ? { model } : {}),
    ...(sandboxMode !== null ? { sandboxMode } : {}),
  }
  const create: ResolvedScopeCreateExecutor = {
    title,
    driverId: target.driverId,
    cwd: targetCwd,
    workspace,
    preset,
    model,
    sandboxMode,
    mode,
    posTags,
    negTags,
    ruleTitle: rule?.title ?? null,
    ruleBody: rule?.body ?? null,
    createSpec,
  }
  return ok({ create, workspaceTarget: target, workspace })
}

function scopeTargetMode(action: 'takeover' | 'observe' | 'unfollow'): ExecutorMode {
  if (action === 'takeover') return 'dispatch'
  if (action === 'observe') return 'observe'
  return 'unfollowed'
}

interface ScopeSessionResolved {
  executorId: string
  driverId: string
  cwd: string
  title: string
  existing: Executor | null
  snapshot: SessionSnapshot | null
  workspaceId: string | null
}

async function findSessionByTitle(
  input: ResolvedIntentBase,
  target: string,
  driverHint: string | undefined,
  cache: Map<string, SessionSnapshot[]>,
  workspaceLocator?: { driverId: string; cwd: string },
): Promise<Resolution<ScopeSessionResolved>> {
  const existing = input.storage.getExecutor(target)
  if (existing) {
    const workspace = input.storage.getWorkspaceByLocator(existing.driverId, existing.cwd)
    return ok({
      executorId: existing.executorId,
      driverId: existing.driverId,
      cwd: existing.cwd,
      title: existing.title,
      existing,
      snapshot: null,
      workspaceId: workspace?.workspaceId ?? null,
    })
  }
  const driverIds = driversToSearch(input).filter(id => driverHint === undefined || driverHint.trim().length === 0 || id === driverHint.trim())
  const hostById: Array<{ snapshot: SessionSnapshot }> = []
  for (const driverId of driverIds) {
    for (const snapshot of await loadDriverSessions(input, driverId, cache)) {
      if (snapshot.executorId === target) hostById.push({ snapshot })
    }
  }
  if (hostById.length > 0) {
    const match = hostById[0]?.snapshot
    if (match) {
      const managed = input.storage.getExecutor(match.executorId)
      const workspace = input.storage.getWorkspaceByLocator(match.driverId, match.cwd)
      return ok({
        executorId: match.executorId,
        driverId: match.driverId,
        cwd: match.cwd,
        title: match.title || managed?.title || match.executorId,
        existing: managed,
        snapshot: match,
        workspaceId: workspace?.workspaceId ?? null,
      })
    }
  }
  const managedByTitle = input.storage.listExecutors().filter(executor =>
    executor.title === target
    && (driverHint === undefined || driverHint.trim().length === 0 || executor.driverId === driverHint.trim())
    && (workspaceLocator === undefined || (executor.driverId === workspaceLocator.driverId && sameLocator(executor.driverId, executor.cwd, workspaceLocator.cwd)))
  )
  if (managedByTitle.length > 1) {
    return fail('need_user_confirm', `会话标题「${target}」命中多个已纳管会话，请指明具体会话`, {
      candidates: managedByTitle.map(executor => executor.executorId),
    })
  }
  const managedMatch = managedByTitle[0]
  if (managedMatch) {
    const workspace = input.storage.getWorkspaceByLocator(managedMatch.driverId, managedMatch.cwd)
    return ok({
      executorId: managedMatch.executorId,
      driverId: managedMatch.driverId,
      cwd: managedMatch.cwd,
      title: managedMatch.title,
      existing: managedMatch,
      snapshot: null,
      workspaceId: workspace?.workspaceId ?? null,
    })
  }
  const hostMatches: SessionSnapshot[] = []
  for (const driverId of driverIds) {
    for (const snapshot of await loadDriverSessions(input, driverId, cache)) {
      if (snapshot.executorId === target) continue
      if (snapshot.title !== target) continue
      if (workspaceLocator !== undefined && (snapshot.driverId !== workspaceLocator.driverId || !sameLocator(snapshot.driverId, snapshot.cwd, workspaceLocator.cwd))) continue
      hostMatches.push(snapshot)
    }
  }
  if (hostMatches.length > 1) {
    return fail('need_user_confirm', `会话标题「${target}」命中多个宿主会话，请指明具体会话`, {
      candidates: hostMatches.map(snapshot => snapshot.executorId),
    })
  }
  const hostMatch = hostMatches[0]
  if (hostMatch) {
    const managed = input.storage.getExecutor(hostMatch.executorId)
    const workspace = input.storage.getWorkspaceByLocator(hostMatch.driverId, hostMatch.cwd)
    return ok({
      executorId: hostMatch.executorId,
      driverId: hostMatch.driverId,
      cwd: hostMatch.cwd,
      title: hostMatch.title || managed?.title || hostMatch.executorId,
      existing: managed,
      snapshot: hostMatch,
      workspaceId: workspace?.workspaceId ?? null,
    })
  }
  return fail('need_user_confirm', `未找到目标会话「${target}」`, {
    question: '请指明要操作的会话（ID 或标题）',
  })
}

function sessionWorkspaceLocatorOf(input: ResolveIntentBase, driverId: string, cwd: string): { workspaceId: string | null } {
  return { workspaceId: input.storage.getWorkspaceByLocator(driverId, cwd)?.workspaceId ?? null }
}

function managedExecutorChange(input: ResolveIntentBase, executor: Executor, toMode: ExecutorMode): ResolvedScopeSessionChange | null {
  if (executor.mode === toMode) return null
  const workspaceId = input.storage.getWorkspaceByLocator(executor.driverId, executor.cwd)?.workspaceId ?? null
  return {
    executorId: executor.executorId,
    driverId: executor.driverId,
    cwd: normalizeLocator(executor.driverId, executor.cwd),
    title: executor.title,
    fromMode: executor.mode,
    toMode,
    workspaceId,
  }
}

function hostSessionChange(input: ResolveIntentBase, snapshot: SessionSnapshot, toMode: ExecutorMode): ResolvedScopeSessionChange | null {
  const raw = untrackedStorage(input.storage)
  const existing = raw.getExecutor(snapshot.executorId)
  const fromMode = existing?.mode ?? null
  if (fromMode === toMode && toMode !== 'unfollowed') return null
  if (toMode === 'unfollowed' && fromMode === null) return null
  if (existing !== null && input.storage instanceof TrackedReadonlyStorage) input.storage.trackExecutor(existing)
  const workspaceId = input.storage.getWorkspaceByLocator(snapshot.driverId, snapshot.cwd)?.workspaceId ?? null
  return {
    executorId: snapshot.executorId,
    driverId: snapshot.driverId,
    cwd: normalizeLocator(snapshot.driverId, snapshot.cwd),
    title: snapshot.title || existing?.title || snapshot.executorId,
    fromMode,
    toMode,
    workspaceId,
  }
}

async function workspaceSessionChanges(
  input: ResolveIntentBase,
  workspace: ResolvedWorkspaceTarget,
  action: 'takeover' | 'observe' | 'unfollow',
  cache: Map<string, SessionSnapshot[]>,
): Promise<ResolvedScopeSessionChange[]> {
  const toMode = scopeTargetMode(action)
  const changes: ResolvedScopeSessionChange[] = []
  if (action === 'unfollow') {
    for (const executor of input.storage.listExecutors()) {
      if (executor.driverId !== workspace.driverId) continue
      if (!sameLocator(executor.driverId, executor.cwd, workspace.cwd)) continue
      const change = managedExecutorChange(input, executor, toMode)
      if (change) changes.push(change)
    }
    return changes
  }
  for (const snapshot of await loadDriverSessions(input, workspace.driverId, cache)) {
    if (snapshot.archived) continue
    if (!sameLocator(snapshot.driverId, snapshot.cwd, workspace.cwd)) continue
    const change = hostSessionChange(input, snapshot, toMode)
    if (change) changes.push(change)
  }
  return changes
}

export async function resolveScopeIntent(input: ResolveScopeInput): Promise<GateOutcome<ResolvedScopePlan>> {
  const ops = input.intent.ops
  if (!Array.isArray(ops) || ops.length === 0) {
    return reject({ code: 'invalid_intent', reason: '纳管操作不能为空' })
  }
  const now = nowMs(input)
  const cache = new Map<string, SessionSnapshot[]>()
  const resolvedOps: ResolvedScopeOp[] = []
  const allChanges = new Map<string, ResolvedScopeSessionChange>()
  const newWorkspaces = new Map<string, Workspace>()
  const createExecutors: ResolvedScopeCreateExecutor[] = []
  const userRules: ResolvedScopeRule[] = []
  const touchedWorkspaceIds = new Set<string>()
  const locatorMap = new Map<string, { driverId: string; cwd: string; force?: boolean }>()
  const workspaceTargets: ResolvedWorkspaceTarget[] = []
  const preconditions = emptyPreconditions()
  let observeAutoApprove: boolean | null = null
  let forceRecon = false

  const changeNeedsRecon = (change: ResolvedScopeSessionChange): boolean => {
    if (change.toMode === 'unfollowed') return false
    const executor = input.storage.getExecutor(change.executorId)
    return scopeSessionChangeNeedsRecon(change, executor?.profiledAt ?? null)
  }
  const addLocator = (driverId: string, cwd: string, force = false): void => {
    const normalized = normalizeLocator(driverId, cwd)
    const key = `${driverId}|${normalized}`
    const existing = locatorMap.get(key)
    if (existing !== undefined) {
      if (force) existing.force = true
      return
    }
    locatorMap.set(key, { driverId, cwd: normalized, ...(force ? { force: true } : {}) })
  }
  const addWorkspaceTarget = (target: ResolvedWorkspaceTarget, reconOnExisting = true): void => {
    workspaceTargets.push(target)
    const workspace = target.create || target.workspaceId === null
      ? null
      : input.storage.getWorkspace(target.workspaceId)
    if (target.create || (reconOnExisting && scopeWorkspaceNeedsRecon(workspace))) addLocator(target.driverId, target.cwd)
    if (target.workspaceId !== null) touchedWorkspaceIds.add(target.workspaceId)
    if (target.draft) {
      newWorkspaces.set(target.draft.workspaceId, target.draft)
      if (target.workspaceId === null) touchedWorkspaceIds.add(target.draft.workspaceId)
    }
    preconditions.expectedWorkspaceLocators.push(
      target.draft ? draftWorkspaceLocator(target.draft) : {
        workspaceId: target.workspaceId,
        driverId: target.driverId,
        cwd: target.cwd,
        exists: true,
        name: target.name,
      },
    )
  }
  const pushChange = (change: ResolvedScopeSessionChange): Resolution<null> => {
    const previous = allChanges.get(change.executorId)
    if (previous && previous.toMode !== change.toMode) {
      return fail('need_user_confirm', `会话 ${change.executorId} 在批内被要求切换为互相冲突的模式（${previous.toMode} / ${change.toMode}）`, {
        candidates: [change.executorId],
      })
    }
    if (!previous) allChanges.set(change.executorId, change)
    if (changeNeedsRecon(change)) addLocator(change.driverId, change.cwd)
    if (change.workspaceId !== null) touchedWorkspaceIds.add(change.workspaceId)
    return ok(null)
  }

  // A session-only takeover/observe has no explicit workspace hint. Bind it
  // to the workspace at (driverId, cwd), creating one draft when absent so the
  // adopted executor is not left without a workspace. The draft is shared by
  // every session in this batch that resolves to the same locator.
  const ensureSessionWorkspace = (
    driverId: string,
    cwd: string,
  ): { workspaceId: string | null; created: boolean; target: ResolvedWorkspaceTarget | null } => {
    const existing = input.storage.getWorkspaceByLocator(driverId, cwd)
    if (existing) return { workspaceId: existing.workspaceId, created: false, target: null }
    const pending = workspaceTargets.find(target =>
      target.driverId === driverId && sameLocator(target.driverId, target.cwd, cwd))
    if (pending) {
      return { workspaceId: pending.workspaceId ?? pending.draft?.workspaceId ?? null, created: false, target: null }
    }
    const normalized = normalizeLocator(driverId, cwd)
    const draft = makeWorkspaceDraft(
      allocateId(input, 'workspace', id => workspaceExists(input.storage)(id) || newWorkspaces.has(id)),
      workspaceNameFromCwd(normalized),
      driverId,
      normalized,
      'project',
      now,
    )
    const target: ResolvedWorkspaceTarget = {
      workspaceId: draft.workspaceId,
      driverId,
      cwd: draft.cwd,
      name: draft.name,
      kind: 'project',
      create: true,
      draft,
    }
    addWorkspaceTarget(target)
    return { workspaceId: draft.workspaceId, created: true, target }
  }

  for (const op of ops) {
    if (op.action === 'set_observe_auto_approve') {
      if (typeof op.enabled !== 'boolean') {
        return reject({ code: 'invalid_intent', reason: 'set_observe_auto_approve 必须提供布尔值 enabled' })
      }
      observeAutoApprove = op.enabled
      resolvedOps.push({
        action: op.action,
        forceRecon: false,
        sessionChanges: [],
        workspaceIds: [],
        observeAutoApprove: op.enabled,
        createExecutor: null,
        rule: null,
      })
      continue
    }
    if (op.action === 'create_executor') {
      const createRes = await resolveCreateExecutor(input, op, cache, now)
      if (!createRes.ok) return createRes.reject
      const { create, workspaceTarget, workspace } = createRes.value
      addWorkspaceTarget(workspaceTarget)
      // The new executor is written with profiledAt=now; only an explicit
      // forceRecon (or a workspace that still needs onboarding) triggers recon.
      if (op.forceRecon === true) addLocator(create.driverId, create.cwd, true)
      createExecutors.push(create)
      const opRule: ResolvedScopeRule | null = create.ruleTitle !== null && create.ruleBody !== null
        ? {
            title: create.ruleTitle,
            body: create.ruleBody,
            executorId: null,
            posTags: [...create.posTags],
            negTags: [...create.negTags],
          }
        : null
      resolvedOps.push({
        action: op.action,
        forceRecon: op.forceRecon === true,
        sessionChanges: [],
        workspaceIds: workspace.workspaceId !== null ? [workspace.workspaceId] : [],
        observeAutoApprove: null,
        createExecutor: create,
        rule: opRule,
      })
      if (op.forceRecon === true) forceRecon = true
      continue
    }
    if (op.action !== 'takeover' && op.action !== 'observe' && op.action !== 'unfollow') {
      return reject({ code: 'invalid_intent', reason: `未知纳管操作 ${String(op.action)}` })
    }
    const onForce = op.forceRecon === true && op.action !== 'unfollow'
    if (onForce) forceRecon = true
    const opChanges: ResolvedScopeSessionChange[] = []
    const opWorkspaceIds: string[] = []
    const opWorkspaceTargets: ResolvedWorkspaceTarget[] = []
    const opSessionLocators: Array<{ driverId: string; cwd: string }> = []
    const driverHint = asTrimmed(op.driverHint).length > 0 ? asTrimmed(op.driverHint) : undefined
    const rawTargetType = op.targetType ?? (op.workspaceHint !== undefined ? 'workspaces' : (op.targets !== undefined ? 'sessions' : 'auto'))
    const hasTargets = Array.isArray(op.targets) && op.targets.length > 0
    const targetType = rawTargetType === 'auto' && !hasTargets && op.workspaceHint !== undefined
      ? 'workspaces'
      : rawTargetType

    if (targetType === 'all_workspaces') {
      if (op.action === 'unfollow') {
        for (const executor of input.storage.listExecutors()) {
          if (driverHint !== undefined && executor.driverId !== driverHint) continue
          if (executor.archived) continue
          const change = managedExecutorChange(input, executor, 'unfollowed')
          if (!change) continue
          const res = pushChange(change)
          if (!res.ok) return res.reject
          opChanges.push(change)
          if (change.workspaceId !== null) opWorkspaceIds.push(change.workspaceId)
        }
      } else {
        for (const workspace of input.storage.listWorkspaces()) {
          if (driverHint !== undefined && workspace.driverId !== driverHint) continue
          const target = managedWorkspaceTarget(workspace)
          addWorkspaceTarget(target)
          opWorkspaceTargets.push(target)
          opWorkspaceIds.push(workspace.workspaceId)
          for (const change of await workspaceSessionChanges(input, target, op.action, cache)) {
            const res = pushChange(change)
            if (!res.ok) return res.reject
            opChanges.push(change)
          }
        }
      }
    } else if (targetType === 'workspaces') {
      const hints = [...(op.targets ?? [])]
      if (hints.length === 0 && op.workspaceHint !== undefined) hints.push(op.workspaceHint)
      if (hints.length === 0) {
        return reject({ code: 'invalid_intent', reason: 'scope=workspaces 必须提供 targets 或 workspaceHint' })
      }
      for (const hint of hints) {
        const targetRes = await resolveWorkspaceTarget(input, hint, op.driverHint, now)
        if (!targetRes.ok) return targetRes.reject
        const target = targetRes.value
        addWorkspaceTarget(target, op.action !== 'unfollow')
        opWorkspaceTargets.push(target)
        if (target.workspaceId !== null) opWorkspaceIds.push(target.workspaceId)
        for (const change of await workspaceSessionChanges(input, target, op.action, cache)) {
          const res = pushChange(change)
          if (!res.ok) return res.reject
          opChanges.push(change)
          if (change.workspaceId !== null) opWorkspaceIds.push(change.workspaceId)
        }
      }
    } else {
      const targets = [...(op.targets ?? [])]
      if (targets.length === 0) {
        return reject({ code: 'invalid_intent', reason: '会话纳管必须提供 targets' })
      }
      let workspaceLocator: { driverId: string; cwd: string } | undefined
      if (op.workspaceHint !== undefined) {
        const wsRes = await resolveWorkspaceTarget(input, op.workspaceHint, op.driverHint, now)
        if (!wsRes.ok) return wsRes.reject
        workspaceLocator = { driverId: wsRes.value.driverId, cwd: wsRes.value.cwd }
        addWorkspaceTarget(wsRes.value, op.action !== 'unfollow')
        opWorkspaceTargets.push(wsRes.value)
        if (wsRes.value.workspaceId !== null) opWorkspaceIds.push(wsRes.value.workspaceId)
      }
      for (const target of targets) {
        const sessionRes = await findSessionByTitle(input, target, op.driverHint, cache, workspaceLocator)
        if (!sessionRes.ok) {
          if (targetType === 'auto' && op.workspaceHint === undefined) {
            const wsFallback = await resolveWorkspaceTarget(input, target, op.driverHint, now)
            if (wsFallback.ok) {
              const wsTarget = wsFallback.value
              addWorkspaceTarget(wsTarget, op.action !== 'unfollow')
              opWorkspaceTargets.push(wsTarget)
              if (wsTarget.workspaceId !== null) opWorkspaceIds.push(wsTarget.workspaceId)
              for (const change of await workspaceSessionChanges(input, wsTarget, op.action, cache)) {
                const res = pushChange(change)
                if (!res.ok) return res.reject
                opChanges.push(change)
                if (change.workspaceId !== null) opWorkspaceIds.push(change.workspaceId)
              }
              continue
            }
          }
          if (op.action !== 'unfollow' && targetType === 'sessions') {
            const looksLikeWorkspace = input.storage.listWorkspaces().some(workspace =>
              workspace.workspaceId === target || workspace.name === target || sameLocator(workspace.driverId, workspace.cwd, target)
            )
            if (looksLikeWorkspace) {
              return reject({ code: 'invalid_intent', reason: `targets 应为会话标识，不能把工作区「${target}」误展开成 sessionIds；请改用 targetType=workspaces` })
            }
          }
          return sessionRes.reject
        }
        const session = sessionRes.value
        opSessionLocators.push({ driverId: session.driverId, cwd: session.cwd })
        const toMode = scopeTargetMode(op.action)
        if (op.action === 'unfollow') {
          if (!session.existing) {
            if (!session.snapshot) return reject({ code: 'invalid_intent', reason: `会话「${target}」未纳管，无需取关` })
            continue
          }
          const change = managedExecutorChange(input, session.existing, toMode)
          if (!change) continue
          const res = pushChange(change)
          if (!res.ok) return res.reject
          opChanges.push(change)
          if (change.workspaceId !== null) opWorkspaceIds.push(change.workspaceId)
          continue
        }
        let sessionWorkspaceId = session.workspaceId
        if (sessionWorkspaceId === null) {
          const ensured = ensureSessionWorkspace(session.driverId, session.cwd)
          sessionWorkspaceId = ensured.workspaceId
          if (ensured.created) {
            if (ensured.workspaceId !== null) opWorkspaceIds.push(ensured.workspaceId)
            if (ensured.target !== null && !opWorkspaceTargets.includes(ensured.target)) {
              opWorkspaceTargets.push(ensured.target)
            }
          }
        }
        const baseChange = session.snapshot
          ? hostSessionChange(input, session.snapshot, toMode)
          : (session.existing ? managedExecutorChange(input, session.existing, toMode) : null)
        const change = baseChange !== null && baseChange.workspaceId === null && sessionWorkspaceId !== null
          ? { ...baseChange, workspaceId: sessionWorkspaceId }
          : baseChange
        if (!change) continue
        const res = pushChange(change)
        if (!res.ok) return res.reject
        opChanges.push(change)
        if (change.workspaceId !== null) opWorkspaceIds.push(change.workspaceId)
        if (session.snapshot) {
          preconditions.expectedExecutorSnapshots.set(session.executorId, expectedAbsentExecutor(session.snapshot))
        }
      }
    }
    if (onForce) {
      for (const workspace of opWorkspaceTargets) addLocator(workspace.driverId, workspace.cwd, true)
      for (const session of opSessionLocators) addLocator(session.driverId, session.cwd, true)
    }
    resolvedOps.push({
      action: op.action,
      forceRecon: onForce,
      sessionChanges: opChanges,
      workspaceIds: [...new Set(opWorkspaceIds)],
      observeAutoApprove: null,
      createExecutor: null,
      rule: null,
    })
  }

  const sessionChanges = [...allChanges.values()]
  for (const change of sessionChanges) {
    if (change.fromMode === null) {
      if (!preconditions.expectedExecutorSnapshots.has(change.executorId)) {
        const snapshot = (await loadDriverSessions(input, change.driverId, cache)).find(item => item.executorId === change.executorId)
        if (snapshot) preconditions.expectedExecutorSnapshots.set(change.executorId, expectedAbsentExecutor(snapshot))
      }
    } else {
      const executor = input.storage.getExecutor(change.executorId)
      if (executor) preconditions.expectedExecutorSnapshots.set(change.executorId, expectedExecutorSnapshot(executor))
    }
  }
  for (const target of workspaceTargets) {
    if (target.workspaceId !== null) touchedWorkspaceIds.add(target.workspaceId)
  }
  const plan: ResolvedScopePlan = {
    ...clonePreconditions(preconditions),
    ops: resolvedOps,
    sessionChanges,
    newWorkspaces: [...newWorkspaces.values()],
    createExecutors,
    userRules,
    observeAutoApprove,
    touchedWorkspaceIds: [...touchedWorkspaceIds],
    reconWorkspaceLocators: [...locatorMap.values()],
    forceRecon,
  }
  return approve(plan)
}

// ---------------------------------------------------------------------------
// ria_chat_plan
// ---------------------------------------------------------------------------

function mapExistingPlanTrigger(plan: PlanItem | null): ResolvedPlanTrigger | null {
  if (!plan || !plan.trigger) return null
  const trigger = plan.trigger
  if (trigger.kind === 'schedule') {
    return {
      kind: 'schedule',
      timing: { ...trigger.timing },
      triggerVersion: trigger.triggerVersion,
      scheduleId: trigger.scheduleId,
      firedAt: trigger.firedAt,
      deliveryMessageId: trigger.deliveryMessageId,
      createSchedule: false,
    }
  }
  if (trigger.firedAt !== null) return null
  if (trigger.kind === 'on_boot') return { kind: 'on_boot', armedBootId: trigger.armedBootId, firedAt: null }
  if (trigger.kind === 'on_tickets') {
    return {
      kind: 'on_tickets',
      ticketIds: [...trigger.ticketIds],
      mode: trigger.mode,
      match: trigger.match,
      condition: trigger.condition,
      firedAt: null,
    }
  }
  return { kind: 'on_driver_ready', driverId: trigger.driverId, firedAt: null }
}

function schedulePrompt(planId: string, triggerVersion: number, displayTitle: string, notes: string): string {
  return [
    `[RIA_PLAN_SCHEDULE planId=${planId} triggerVersion=${triggerVersion}]`,
    `计划「${displayTitle}」的一次性定时触发器已到点。请立刻读取最新计划全文，核实触发条件后继续推进：`,
    notes,
  ].join('\n')
}

function isTimingExpired(timing: ScheduleTiming, now: number): boolean {
  return timing.kind === 'at' && timing.at <= now
}

function resolveWatchTicketHints(input: ResolvedIntentBase, hints: readonly string[]): Resolution<string[]> {
  const ticketIds: string[] = []
  const seen = new Set<string>()
  for (const rawHint of hints) {
    const hint = asTrimmed(rawHint)
    if (hint.length === 0) continue
    const exact = input.storage.getTicket(hint)
    if (exact) {
      if (!seen.has(exact.ticketId)) { seen.add(exact.ticketId); ticketIds.push(exact.ticketId) }
      continue
    }
    const matches = input.storage.listTickets().filter(ticket => {
      if (ticket.ticketId.toLowerCase() === hint.toLowerCase()) return true
      if (ticket.goal.includes(hint)) return true
      const topic = input.storage.getTopic(ticket.topicId)
      return topic !== null && topic.title.includes(hint)
    })
    if (matches.length === 0) {
      return fail('need_user_confirm', `监听工单提示「${hint}」未命中任何已存在工单`, {
        question: '请指明要监听的工单 ID',
      })
    }
    if (matches.length > 1) {
      return fail('need_user_confirm', `监听工单提示「${hint}」命中多个工单，请指明具体工单`, {
        candidates: matches.map(ticket => ticket.ticketId),
      })
    }
    const matched = matches[0]
    if (!matched) return fail('need_user_confirm', `监听工单提示「${hint}」解析失败`)
    if (!seen.has(matched.ticketId)) { seen.add(matched.ticketId); ticketIds.push(matched.ticketId) }
  }
  if (ticketIds.length === 0) return fail('invalid_intent', 'on_tickets 触发器必须提供至少一个 watchTicketHints')
  return ok(ticketIds)
}

interface TriggerBuildContext {
  planId: string
  status: 'pending' | 'active' | 'paused'
  notes: string
  displayTitle: string
  existingPlan: PlanItem | null
  now: number
  forCreate: boolean
}

async function buildPlanTrigger(
  input: ResolveIntentBase,
  triggerIntent: import('./gate-types.ts').PlanTriggerIntent,
  context: TriggerBuildContext,
): Promise<Resolution<{ trigger: ResolvedPlanTrigger; scheduleCreate: ResolvedPlanScheduleCreate | null; scheduleEdit: ResolvedPlanScheduleEdit | null }>> {
  const existingSchedule = context.existingPlan?.trigger?.kind === 'schedule' ? context.existingPlan.trigger : null
  const oldScheduleId = existingSchedule?.scheduleId ?? null
  const kind = triggerIntent.kind
  if (kind === 'schedule') {
    const host = input.env.hostSchedule
    if (!host || typeof host.create !== 'function') {
      return fail('need_user_confirm', '宿主一次性定时任务能力不可用，无法创建定时触发器（Fail-closed，绝不回退内部定时器）')
    }
    const timingRaw = triggerIntent.timing
    if (timingRaw === undefined || timingRaw === null || typeof timingRaw !== 'object') {
      return fail('invalid_intent', 'schedule 触发器必须提供 timing')
    }
    let timing: ScheduleTiming
    if (timingRaw.kind === 'at') {
      if (typeof timingRaw.at !== 'number' || !Number.isFinite(timingRaw.at) || timingRaw.at <= context.now) {
        return fail('need_user_confirm', '定时触发时间无效或已过期，请提供明确的未来时间', {
          options: ['改约未来时间', '改为立即执行'],
        })
      }
      timing = { kind: 'at', at: timingRaw.at }
    } else if (timingRaw.kind === 'after') {
      if (typeof timingRaw.afterSeconds !== 'number' || !Number.isFinite(timingRaw.afterSeconds) || timingRaw.afterSeconds <= 0) {
        return fail('need_user_confirm', '相对延时必须为正数秒', { options: ['改约正数延时', '改为立即执行'] })
      }
      timing = { kind: 'after', afterSeconds: timingRaw.afterSeconds }
    } else {
      return fail('invalid_intent', 'schedule timing 仅支持 at 或 after')
    }
    const triggerVersion = existingSchedule ? existingSchedule.triggerVersion + 1 : 1
    const trigger: ResolvedPlanTrigger = {
      kind: 'schedule',
      timing,
      triggerVersion,
      scheduleId: null,
      firedAt: null,
      deliveryMessageId: null,
      createSchedule: context.status === 'active',
    }
    const scheduleCreate: ResolvedPlanScheduleCreate | null = context.status === 'active'
      ? {
          title: context.displayTitle,
          prompt: schedulePrompt(context.planId, triggerVersion, context.displayTitle, context.notes),
          timing,
        }
      : null
    const scheduleEdit: ResolvedPlanScheduleEdit | null = oldScheduleId !== null
      ? { scheduleId: oldScheduleId, action: 'delete' }
      : null
    return ok({ trigger, scheduleCreate, scheduleEdit })
  }
  if (kind === 'on_boot') {
    const bootId = asTrimmed(input.env.currentBootId)
    if (bootId.length === 0) {
      return fail('need_user_confirm', '当前进程启动标识缺失，无法武装 on_boot 触发器')
    }
    const trigger: ResolvedPlanTrigger = { kind: 'on_boot', armedBootId: bootId, firedAt: null }
    return ok({ trigger, scheduleCreate: null, scheduleEdit: null })
  }
  if (kind === 'on_tickets') {
    const hints = triggerIntent.watchTicketHints ?? []
    if (hints.length === 0) return fail('invalid_intent', 'on_tickets 触发器必须提供 watchTicketHints')
    const ticketsRes = resolveWatchTicketHints(input, hints)
    if (!ticketsRes.ok) return ticketsRes
    const ticketIds = ticketsRes.value
    const mode: 'all' | 'any' = triggerIntent.mode === 'any' ? 'any' : 'all'
    const match: 'done' | 'terminal' = triggerIntent.match === 'terminal' ? 'terminal' : 'done'
    const condition = asTrimmed(triggerIntent.condition).length > 0 ? asTrimmed(triggerIntent.condition) : null
    if (context.forCreate) {
      const statuses = ticketIds.map(ticketId => input.storage.getTicket(ticketId)?.status ?? null)
      const satisfied = statuses.map(status => {
        if (status === null) return false
        return match === 'done' ? status === 'done' : status === 'done' || status === 'failed' || status === 'cancelled'
      })
      const alreadyMet = mode === 'all' ? satisfied.every(Boolean) : satisfied.some(Boolean)
      if (alreadyMet) {
        return fail('need_user_confirm', '监听的工单已满足触发条件，创建后不会等待，请确认是否改用其他触发器或立即执行', {
          candidates: ticketIds,
          options: ['立即可执行计划', '改约其他触发条件'],
        })
      }
    }
    const trigger: ResolvedPlanTrigger = { kind: 'on_tickets', ticketIds, mode, match, condition, firedAt: null }
    return ok({ trigger, scheduleCreate: null, scheduleEdit: null })
  }
  if (kind === 'on_driver_ready') {
    const driverId = asTrimmed(triggerIntent.driverHint)
    if (driverId.length === 0) return fail('invalid_intent', 'on_driver_ready 触发器必须提供 driverHint')
    const registered = input.env.getDriver(driverId) !== undefined || input.env.listDriverIds().includes(driverId)
    if (!registered) {
      return fail('need_user_confirm', `等待就绪的驱动 ${driverId} 未注册`, { candidates: [...input.env.listDriverIds()] })
    }
    if (input.env.isDriverOnline?.(driverId) === true) {
      return fail('need_user_confirm', `驱动 ${driverId} 当前已在线，可直接派发工单而无需等待就绪`)
    }
    const trigger: ResolvedPlanTrigger = { kind: 'on_driver_ready', driverId, firedAt: null }
    return ok({ trigger, scheduleCreate: null, scheduleEdit: null })
  }
  return fail('invalid_intent', `未知触发器类型 ${String(kind)}`)
}

export async function resolvePlanIntent(input: ResolvePlanInput): Promise<GateOutcome<ResolvedPlanBatch>> {
  const ops = input.intent.ops
  if (!Array.isArray(ops) || ops.length === 0) {
    return reject({ code: 'invalid_intent', reason: '计划操作不能为空' })
  }
  const now = nowMs(input)
  const resolvedOps: ResolvedPlanOp[] = []
  const allInFlight = new Set<string>()
  const preconditions = emptyPreconditions()
  const schedulePromptHeader = ''
  void schedulePromptHeader

  for (const op of ops) {
    if (op.action !== 'create' && op.action !== 'update' && op.action !== 'set_status' && op.action !== 'set_trigger' && op.action !== 'clear_trigger') {
      return reject({ code: 'invalid_intent', reason: `未知计划操作 ${String(op.action)}` })
    }
    let existing: PlanItem | null = null
    let planId: string
    if (op.action === 'create') {
      const requested = asTrimmed(op.planId)
      if (requested.length > 0) {
        if (input.storage.getPlan(requested) !== null) {
          return reject({ code: 'need_user_confirm', reason: `计划编号 ${requested} 已存在，请重新确认`, candidates: [requested] })
        }
        planId = requested
      } else {
        planId = allocateId(input, 'P', planExists(input.storage))
      }
    } else {
      planId = asTrimmed(op.planId)
      if (planId.length === 0) {
        return reject({ code: 'invalid_intent', reason: `${op.action} 操作必须提供 planId` })
      }
      existing = input.storage.getPlan(planId)
      if (existing === null) {
        return reject({ code: 'need_user_confirm', reason: `计划 ${planId} 不存在，请重新确认`, candidates: [planId] })
      }
    }
    if (op.action === 'update' && op.status !== undefined) {
      return reject({ code: 'invalid_intent', reason: 'update 仅修改 notes/topicTitle，修改状态请使用 set_status' })
    }

    let desired: 'pending' | 'active' | 'paused'
    let finalize: 'done' | 'cancelled' | null = null
    if (op.action === 'create') {
      const requestedStatus = op.status
      if (requestedStatus === 'done' || requestedStatus === 'cancelled') {
        return reject({ code: 'invalid_intent', reason: '新建计划不能直接进入 done/cancelled 终态' })
      }
      if (requestedStatus !== undefined && requestedStatus !== 'pending' && requestedStatus !== 'active' && requestedStatus !== 'paused') {
        return reject({ code: 'invalid_intent', reason: `非法计划状态 ${String(requestedStatus)}` })
      }
      desired = requestedStatus ?? (op.trigger !== undefined ? 'active' : 'pending')
      if (desired === 'pending' && op.trigger !== undefined) {
        return reject({ code: 'invalid_intent', reason: 'pending 待办严禁携带 trigger；预约一次性触发请直接以 status=active 创建' })
      }
      if (op.trigger !== undefined && desired !== 'active') {
        return reject({ code: 'invalid_intent', reason: '带 trigger 的新建计划必须是 active 状态' })
      }
    } else if (op.action === 'set_status') {
      if (op.status !== 'pending' && op.status !== 'active' && op.status !== 'paused' && op.status !== 'done' && op.status !== 'cancelled') {
        return reject({ code: 'invalid_intent', reason: `set_status 必须提供合法 status，收到 ${String(op.status)}` })
      }
      if (op.status === 'done' || op.status === 'cancelled') {
        finalize = op.status
        desired = existing?.status ?? 'pending'
      } else {
        desired = op.status
      }
    } else if (op.action === 'set_trigger') {
      if (existing?.status === 'pending') {
        return reject({ code: 'invalid_intent', reason: 'pending 待办不得携带 trigger，请先将计划设为 active 或改为新计划' })
      }
      if (op.trigger === undefined) {
        return reject({ code: 'invalid_intent', reason: 'set_trigger 必须提供 trigger' })
      }
      desired = existing?.status === 'active' ? 'active' : 'paused'
    } else if (op.action === 'clear_trigger') {
      desired = existing?.status ?? 'pending'
    } else {
      desired = existing?.status ?? 'pending'
    }

    const notes = (() => {
      if (op.action === 'create' || op.action === 'update') {
        if (op.notes === undefined) return existing?.notes ?? ''
        return op.notes
      }
      return existing?.notes ?? ''
    })()
    if ((op.action === 'create' || op.action === 'update') && op.notes !== undefined && notes.trim().length === 0) {
      return reject({ code: 'invalid_intent', reason: '计划内容 notes 不能为空' })
    }
    if (notes.trim().length === 0) {
      return reject({ code: 'invalid_intent', reason: '计划内容 notes 不能为空' })
    }

    if (finalize !== null) {
      const inFlight = input.storage.listTicketsByPlan(planId)
        .filter(ticket => ticket.status === 'open' || ticket.status === 'running')
        .map(ticket => ticket.ticketId)
      if (inFlight.length > 0) {
        if (finalize === 'done') {
          if (input.snapshot.isHumanTurn) {
            return reject({ code: 'need_user_confirm', reason: `计划 ${planId} 仍有在途工单 ${inFlight.join('、')}，请选择等待完结或先停止工单`, candidates: inFlight, options: ['等待工单完结', '先用 ria_chat_stop 停止工单'] })
          }
          return reject({ code: 'invalid_intent', reason: `计划 ${planId} 仍有在途工单 ${inFlight.join('、')}，系统回调回合不得结项`, candidates: inFlight })
        }
        return reject({
          code: input.snapshot.isHumanTurn ? 'need_user_confirm' : 'invalid_intent',
          reason: `计划 ${planId} 仍有在途工单 ${inFlight.join('、')}，请先用 ria_chat_stop(mode='cancel') 取消关联在途工单后再取消计划`,
          candidates: inFlight,
        })
      }
    }

    if (op.action === 'create' && desired === 'active' && !input.snapshot.isHumanTurn) {
      const scheduleTurn = input.snapshot.isScheduleTurn === true && input.snapshot.isScheduleChange !== true
      if (!scheduleTurn) {
        return reject({ code: 'invalid_intent', reason: '仅人类回合或 DSH 原生周期 scheduler 触发回合可新建 active 计划' })
      }
    }
    const systemCallbackActivation = !input.snapshot.isHumanTurn
      && existing !== null
      && existing.status === 'pending'
      && hasId(input.snapshot.activeTurnWakePlanIds, existing.planId)
    if (op.action === 'set_status' && desired === 'active' && existing !== null && existing.status !== 'active' && !input.snapshot.isHumanTurn && !systemCallbackActivation) {
      return reject({ code: 'invalid_intent', reason: '将 pending/paused 计划切换为 active 必须由人类回合发起（系统回调仅可激活本回合因果唤醒的 pending Plan）' })
    }

    const firstPlanTicket = existing !== null ? input.storage.listTicketsByPlan(planId)[0] : undefined
    const topicId = firstPlanTicket?.topicId ?? null
    const requestedTopicTitle = op.topicTitle !== undefined ? asTrimmed(op.topicTitle) : null
    if (requestedTopicTitle !== null && requestedTopicTitle.length === 0) {
      return reject({ code: 'invalid_intent', reason: 'topicTitle 不能为空字符串' })
    }
    if (requestedTopicTitle !== null && topicId === null) {
      return reject({ code: 'invalid_intent', reason: '目标计划尚未产单并派生 Topic，无法通过 topicTitle 改名' })
    }
    const displayTitle = firstLinePreview(notes) || '未命名计划'

    let triggerResult: { trigger: ResolvedPlanTrigger | null; scheduleCreate: ResolvedPlanScheduleCreate | null; scheduleEdit: ResolvedPlanScheduleEdit | null } = {
      trigger: null,
      scheduleCreate: null,
      scheduleEdit: null,
    }
    if (op.action === 'create' || op.action === 'set_trigger') {
      if (op.trigger !== undefined) {
        const built = await buildPlanTrigger(input, op.trigger, {
          planId,
          status: desired,
          notes,
          displayTitle,
          existingPlan: existing,
          now,
          forCreate: op.action === 'create',
        })
        if (!built.ok) return built.reject
        triggerResult = built.value
      } else if (op.action === 'create') {
        triggerResult = { trigger: null, scheduleCreate: null, scheduleEdit: null }
      }
    } else if (op.action === 'clear_trigger') {
      const old = mapExistingPlanTrigger(existing)
      const oldScheduleId = existing?.trigger?.kind === 'schedule' ? existing.trigger.scheduleId : null
      triggerResult = {
        trigger: null,
        scheduleCreate: null,
        scheduleEdit: oldScheduleId !== null ? { scheduleId: oldScheduleId, action: 'delete' } : null,
      }
      void old
    } else {
      const kept = mapExistingPlanTrigger(existing)
      triggerResult = { trigger: kept, scheduleCreate: null, scheduleEdit: null }
      if (op.action === 'update' && kept?.kind === 'schedule' && kept.scheduleId !== null && kept.firedAt === null) {
        triggerResult.scheduleEdit = {
          scheduleId: kept.scheduleId,
          action: 'update',
          patch: {
            title: displayTitle,
            prompt: schedulePrompt(planId, kept.triggerVersion, displayTitle, notes),
          },
        }
      }
    }

    if (op.action === 'set_status' && finalize === null) {
      const existingTrigger = mapExistingPlanTrigger(existing)
      if (desired === 'pending' && (existing?.trigger ?? null) !== null) {
        return reject({ code: 'invalid_intent', reason: '计划处于 pending 时不得携带 trigger，请先 clear_trigger' })
      }
      if (existingTrigger !== null) {
        triggerResult.trigger = existingTrigger
        if (existingTrigger.kind === 'schedule') {
          const scheduleId = existingTrigger.scheduleId
          if (desired === 'active' && existing !== null && existing.status !== 'active') {
            if (existingTrigger.firedAt !== null) {
              // already fired: nothing to reschedule
            } else if (isTimingExpired(existingTrigger.timing, now)) {
              return reject({
                code: 'need_user_confirm',
                reason: `计划 ${planId} 的一次性定时触发器已过期，请选择清除触发器立即执行或改约新时间`,
                options: ['清除触发器立即执行', '改约新时间'],
                candidates: [planId],
              })
            } else if (scheduleId !== null) {
              triggerResult.scheduleEdit = {
                scheduleId,
                action: 'update',
                patch: {
                  active: true,
                  title: displayTitle,
                  timing: existingTrigger.timing,
                  prompt: schedulePrompt(planId, existingTrigger.triggerVersion, displayTitle, notes),
                },
              }
            } else {
              triggerResult.scheduleCreate = {
                title: displayTitle,
                prompt: schedulePrompt(planId, existingTrigger.triggerVersion, displayTitle, notes),
                timing: existingTrigger.timing,
              }
              triggerResult.trigger = { ...existingTrigger, scheduleId: null, createSchedule: true }
            }
          } else if (desired === 'paused' && scheduleId !== null && existingTrigger.firedAt === null) {
            triggerResult.scheduleEdit = { scheduleId, action: 'update', patch: { active: false } }
          }
        }
      }
    }

    if (op.action === 'set_status' && finalize !== null) {
      const existingTrigger = mapExistingPlanTrigger(existing)
      triggerResult.trigger = existingTrigger
      const scheduleId = existing?.trigger?.kind === 'schedule' ? existing.trigger.scheduleId : null
      if (scheduleId !== null) triggerResult.scheduleEdit = { scheduleId, action: 'delete' }
    }

    if (op.action === 'clear_trigger') {
      triggerResult.trigger = null
    }

    const detected = detectHighRiskSessionSteps(notes, input.storage)
    const requiresHighRiskOps = detected.highRisk || op.highRiskSessionOps === true
    const highRiskReasons = [...detected.reasons]
    if (op.highRiskSessionOps === true && highRiskReasons.length === 0) {
      highRiskReasons.push('计划声明包含高风险会话运维步骤')
    }
    if (requiresHighRiskOps && desired === 'active' && input.settings.allowHighRiskSessionOps !== true) {
      return reject({
        code: 'need_user_confirm',
        reason: `${highRiskReasons.join('；')}。请先在设置页开启高风险会话运维授权（settings.allowHighRiskSessionOps）后再激活该计划`,
        options: ['先在设置页开启高风险会话运维授权', '改写计划移除高风险会话步骤'],
      })
    }

    let statusReason: string | null = null
    if (finalize !== null) {
      statusReason = asTrimmed(op.reason).length > 0 ? op.reason ?? null : (existing?.statusReason ?? null)
    } else if (desired === 'paused') {
      statusReason = asTrimmed(op.reason).length > 0 ? op.reason ?? null : (existing?.statusReason ?? '用户暂停')
    }

    const actor: 'user' | 'system' = input.snapshot.isHumanTurn ? 'user' : 'system'
    const requiresHumanTurn = (op.action === 'create' && desired === 'active')
      || (op.action === 'set_status' && desired === 'active' && existing !== null && existing.status !== 'active')
    const inFlightTicketIds = existing !== null
      ? input.storage.listTicketsByPlan(planId).filter(ticket => ticket.status === 'open' || ticket.status === 'running').map(ticket => ticket.ticketId)
      : []
    for (const ticketId of inFlightTicketIds) allInFlight.add(ticketId)
    if (existing !== null) preconditions.expectedPlanUpdatedAt[planId] = existing.updatedAt
    const resolvedOp: ResolvedPlanOp = {
      ...clonePreconditions(existing !== null ? { ...emptyPreconditions(), expectedPlanUpdatedAt: { [planId]: existing.updatedAt } } : emptyPreconditions()),
      action: op.action,
      planId,
      existingPlan: existing,
      status: desired,
      finalize,
      notes,
      statusReason,
      trigger: triggerResult.trigger,
      topicTitle: requestedTopicTitle,
      topicId,
      displayTitle,
      scheduleCreate: triggerResult.scheduleCreate,
      scheduleEdit: triggerResult.scheduleEdit,
      inFlightTicketIds,
      requiresHighRiskOps,
      highRiskReasons,
      requiresHumanTurn,
      actor,
    }
    resolvedOps.push(resolvedOp)
  }

  for (const op of resolvedOps) {
    mergePreconditions(preconditions, op)
  }
  const batch: ResolvedPlanBatch = {
    ...clonePreconditions(preconditions),
    ops: resolvedOps,
    inFlightTicketIds: [...allInFlight],
  }
  return approve(batch)
}

// ---------------------------------------------------------------------------
// ria_chat_tickets
// ---------------------------------------------------------------------------

function phaseACognitionEntry(cognition: Cognition): PhaseACognitionEntry {
  return {
    cognitionId: cognition.cognitionId,
    scope: cognition.scope,
    kind: cognition.kind,
    title: cognition.title,
    body: cognition.body,
    important: cognition.important,
  }
}

function activeCognitions(input: ResolvedIntentBase, predicate: (cognition: Cognition) => boolean): PhaseACognitionEntry[] {
  return input.storage.listCognitions()
    .filter(cognition => cognition.status === 'active' && predicate(cognition))
    .map(phaseACognitionEntry)
}

function phaseAExecutorProfile(executor: Executor): PhaseAExecutorProfile {
  return {
    executorId: executor.executorId,
    title: executor.title,
    mode: executor.mode,
    createdBy: executor.createdBy,
    sandboxMode: executor.sandboxMode,
    permissionPreset: executor.permissionPreset,
    posTags: [...executor.posTags],
    negTags: [...executor.negTags],
    tags: [...executor.tags],
    archived: executor.archived,
    model: executor.model ?? null,
  }
}

function buildPhaseAInput(
  input: ResolvedIntentBase,
  create: TicketCreateIntent,
  follows: string[],
  planId: string | null,
  chatContext: string | null,
): PhaseAInput {
  const workspaces: PhaseAWorkspaceProfile[] = input.storage.listWorkspaces().map(workspace => {
    const projectScope = `project:${workspace.workspaceId}`
    const executors = input.storage.listExecutors()
      .filter(executor => executor.driverId === workspace.driverId && sameLocator(executor.driverId, executor.cwd, workspace.cwd))
      .map(phaseAExecutorProfile)
    const rules = activeCognitions(input, cognition => cognition.scope === projectScope && (cognition.kind === 'rule' || cognition.kind === 'fact' || cognition.kind === 'experience'))
    return {
      workspaceId: workspace.workspaceId,
      name: workspace.name,
      driverId: workspace.driverId,
      cwd: workspace.cwd,
      kind: workspace.kind,
      overview: workspace.overview,
      executors,
      rules,
    }
  })
  return {
    create: {
      goal: create.goal,
      acceptance: create.acceptance ?? null,
      workspaceHint: create.workspaceHint ?? null,
      executorHint: create.executorHint ?? null,
      ...(create.newExecutor === undefined ? {} : { newExecutor: create.newExecutor }),
      follows,
      planId,
      attachments: [...(create.attachments ?? [])],
    },
    chatContext,
    recentUserMessages: input.snapshot.messages,
    recentAssistantMessages: input.snapshot.recentAssistantMessages ?? [],
    resolvedOptionReply: resolvePreviousOptionReply(input.snapshot),
    resolvedConfirmationReply: resolveConfirmationReply(input.snapshot),
    pendingConfirmation: activePendingConfirmation(input.snapshot),
    globalRules: activeCognitions(input, cognition => cognition.scope === 'global'),
    userRules: activeCognitions(input, cognition => cognition.scope === 'user'),
    workspaces,
    plans: input.storage.listActivePlans(),
    concurrentWrites: input.storage.listRunningTickets()
      .filter(ticket => ticket.status === 'running' && ticket.accessMode === 'write')
      .map(ticket => ({
        ticketId: ticket.ticketId,
        goal: ticket.goal,
        driverId: ticket.driverId,
        workspaceCwd: ticket.workspaceCwd,
        executorId: ticket.executorId ?? ticket.attempts[ticket.attempts.length - 1]?.executorId ?? null,
        status: ticket.status,
      }))
      .sort((left, right) => left.ticketId.localeCompare(right.ticketId)),
    drivers: [...input.env.listDriverIds()],
    scratchRoot: input.env.riaRoot ?? null,
    settings: {
      observeAutoApprove: input.settings.observeAutoApprove,
      contextAssist: input.settings.contextAssist,
      allowHighRiskSessionOps: input.settings.allowHighRiskSessionOps,
    },
  }
}

function capabilitiesByDriver(input: ResolvedIntentBase): Record<string, ExecutorCapabilities> {
  const out: Record<string, ExecutorCapabilities> = {}
  const ids = new Set<string>(input.env.listDriverIds())
  for (const executor of input.storage.listExecutors()) ids.add(executor.driverId)
  for (const driverId of ids) {
    const driver = input.env.getDriver(driverId)
    if (driver) out[driverId] = driver.capabilities
  }
  return out
}

type WorkspaceChoiceResolution = {
  choice: ResolvedWorkspaceChoice
  draft: Workspace | null
  locator: ExpectedWorkspaceLocator
}

function resolvePhaseAWorkspaceChoice(
  input: ResolvedIntentBase,
  decision: PhaseAResult['workspace'],
  now: number,
): Resolution<WorkspaceChoiceResolution> {
  if (decision.kind === 'need_user_confirm') {
    return fail('need_user_confirm', decision.reason, decision.options !== undefined ? { options: decision.options } : {})
  }
  if (decision.kind === 'existing') {
    const workspace = input.storage.getWorkspace(decision.workspaceId)
    if (!workspace) {
      return fail('need_user_confirm', `Phase A 指向的已纳管工作区 ${decision.workspaceId} 不存在`, { candidates: [decision.workspaceId] })
    }
    return ok({
      choice: { kind: 'existing', workspaceId: workspace.workspaceId, name: workspace.name, driverId: workspace.driverId, cwd: workspace.cwd },
      draft: null,
      locator: existingWorkspaceLocator(workspace),
    })
  }
  const explicitDriverId = decision.kind === 'create' ? asTrimmed(decision.driverId) : ''
  let driverId = explicitDriverId
  if (driverId.length === 0) {
    const ids = driversToSearch(input)
    if (input.env.getDriver('dsh')) driverId = 'dsh'
    else if (ids.length === 1 && ids[0] !== undefined) driverId = ids[0]
    else {
      return fail('need_user_confirm', '无法确定新工作区使用的驱动', { candidates: ids })
    }
  }
  if (!input.env.getDriver(driverId)) {
    return fail('need_user_confirm', `驱动 ${driverId} 未注册，无法建立工作区`, { candidates: [driverId] })
  }
  if (decision.kind === 'create') {
    const cwd = normalizeLocator(driverId, decision.path)
    const existing = input.storage.getWorkspaceByLocator(driverId, cwd)
    if (existing) {
      return ok({
        choice: { kind: 'existing', workspaceId: existing.workspaceId, name: existing.name, driverId: existing.driverId, cwd: existing.cwd },
        draft: null,
        locator: existingWorkspaceLocator(existing),
      })
    }
    const pendingDrafts = activePendingWorkspaceDrafts(input.snapshot, { allowSameTurn: true })
    const reusableTemp = pendingDrafts.find(item =>
      item.kind === 'temp'
      && item.driverId === driverId
      && sameLocator(driverId, item.cwd, cwd)
      && !workspaceExists(input.storage)(item.workspaceId),
    )
    if (reusableTemp !== undefined) {
      const draft = makeWorkspaceDraft(reusableTemp.workspaceId, decision.name || reusableTemp.name, driverId, reusableTemp.cwd, 'temp', now)
      return ok({
        choice: { kind: 'temp', workspaceId: draft.workspaceId, name: draft.name, driverId, cwd: draft.cwd, draft },
        draft,
        locator: draftWorkspaceLocator(draft),
      })
    }
    const reusableProject = pendingDrafts.find(item =>
      item.kind === 'project'
      && item.driverId === driverId
      && sameLocator(driverId, item.cwd, cwd)
      && !workspaceExists(input.storage)(item.workspaceId),
    )
    const workspaceId = reusableProject?.workspaceId ?? allocateId(input, 'workspace', workspaceExists(input.storage))
    const draft = makeWorkspaceDraft(workspaceId, decision.name, driverId, cwd, 'project', now)
    return ok({
      choice: { kind: 'create', workspaceId, name: draft.name, driverId, cwd: draft.cwd, draft },
      draft,
      locator: draftWorkspaceLocator(draft),
    })
  }
  const riaRoot = asTrimmed(input.env.riaRoot)
  if (riaRoot.length === 0) {
    return fail('need_user_confirm', '缺少 Ria 根目录，无法登记临时工作区')
  }
  const reusableTemp = activePendingWorkspaceDrafts(input.snapshot, { allowSameTurn: true }).find(item =>
    item.kind === 'temp'
    && item.driverId === driverId
    && !workspaceExists(input.storage)(item.workspaceId),
  )
  const workspaceId = reusableTemp?.workspaceId ?? allocateId(input, 'workspace', workspaceExists(input.storage))
  const cwd = reusableTemp !== undefined
    ? normalizeLocator(driverId, reusableTemp.cwd)
    : normalizeLocator(driverId, `${riaRoot}/scratch/${workspaceId}`)
  const draft = makeWorkspaceDraft(workspaceId, decision.name ?? reusableTemp?.name ?? '临时工作区', driverId, cwd, 'temp', now)
  return ok({
    choice: { kind: 'temp', workspaceId, name: draft.name, driverId, cwd: draft.cwd, draft },
    draft,
    locator: draftWorkspaceLocator(draft),
  })
}

function resolveTicketHint(input: ResolvedIntentBase, hint: string, reasonLabel: string): Resolution<Ticket> {
  const exact = input.storage.getTicket(hint)
  if (exact) return ok(exact)
  const matches = input.storage.listTickets().filter(ticket => {
    if (ticket.ticketId.toLowerCase() === hint.toLowerCase()) return true
    if (ticket.goal.includes(hint)) return true
    const topic = input.storage.getTopic(ticket.topicId)
    return topic !== null && topic.title.includes(hint)
  })
  if (matches.length === 1 && matches[0]) return ok(matches[0])
  if (matches.length > 1) {
    return fail('need_user_confirm', `${reasonLabel}「${hint}」命中多个工单，请指明具体工单`, {
      candidates: matches.map(ticket => ticket.ticketId),
    })
  }
  return fail('invalid_intent', `${reasonLabel}「${hint}」未命中任何已存在工单`)
}

function validateExecutorForTicket(
  input: ResolvedIntentBase,
  ticket: Pick<Ticket, 'driverId' | 'workspaceCwd' | 'accessMode' | 'attachments'>,
  executor: Executor,
  accessMode: 'read' | 'write',
  attachments: readonly AttachmentRef[],
): Resolution<Executor> {
  const driver = input.env.getDriver(executor.driverId)
  const issue = executorCompatibilityIssue({
    driverId: ticket.driverId,
    workspaceCwd: ticket.workspaceCwd,
    accessMode,
    attachments: [...attachments],
  }, executor, driver?.capabilities, { requireEnrolled: true })
  if (issue !== null) {
    return fail('need_user_confirm', `目标执行者 ${executor.executorId} 不兼容：${issue.message}`, { candidates: [executor.executorId] })
  }
  return ok(executor)
}

function resolveExecutorByHint(input: ResolvedIntentBase, hint: string, reasonLabel: string): Resolution<Executor> {
  const byId = input.storage.getExecutor(hint)
  if (byId) return ok(byId)
  const matches = input.storage.listExecutors().filter(executor => executor.title === hint)
  if (matches.length === 1 && matches[0]) return ok(matches[0])
  if (matches.length > 1) {
    return fail('need_user_confirm', `${reasonLabel}「${hint}」命中多个执行者，请指明具体执行者`, {
      candidates: matches.map(executor => executor.executorId),
    })
  }
  return fail('need_user_confirm', `${reasonLabel}「${hint}」未命中任何执行者`, {
    question: '请指明目标执行者（ID 或标题）',
  })
}

export async function resolveTicketsIntent(input: ResolveTicketsInput): Promise<GateOutcome<ResolvedBatchPlan>> {
  const creates = input.intent.create ?? []
  const actions = input.intent.actions ?? []
  if (creates.length === 0 && actions.length === 0) {
    return reject({ code: 'invalid_intent', reason: 'ria_chat_tickets 至少需要一个 create 或 actions 操作' })
  }
  const now = nowMs(input)
  const resolvedCreates: ResolvedTicketCreate[] = []
  const resolvedActions: ResolvedTicketAction[] = []
  const newWorkspaces = new Map<string, Workspace>()
  const observeExecutors = new Map<string, Executor>()
  const sessionCache = new Map<string, SessionSnapshot[]>()
  const preconditions = emptyPreconditions()
  const capabilities = capabilitiesByDriver(input)
  const allTickets = input.storage.listTickets()
  const topicTitles: string[] = []
  const ruleTargets: string[] = []
  const excludedIds = new Set<string>()
  let firstDispatchSpec: DispatchSpec | null = null
  let accessModeBatch: 'read' | 'write' | null = null
  let accessModeMixed = false
  const seenActionTickets = new Set<string>()
  const pendingNewExecutorTitles = new Map<string, string>()
  const bumpExecutorExpected = (executorId: string): void => {
    const executor = input.storage.getExecutor(executorId)
    if (executor) preconditions.expectedExecutorSnapshots.set(executorId, expectedExecutorSnapshot(executor))
  }

  for (const create of creates) {
    const goal = asTrimmed(create.goal)
    if (goal.length === 0) {
      return reject({ code: 'invalid_intent', reason: '建单目标 goal 不能为空' })
    }
    const planIdRaw = asTrimmed(create.planId)
    const planId = planIdRaw.length > 0 ? planIdRaw : null
    if (planId !== null) {
      const plan = input.storage.getPlan(planId)
      if (plan === null || plan.status !== 'active') {
        return reject({ code: 'invalid_intent', reason: `建单关联的 planId ${planId} 不存在或不是 active 计划；请先建立/激活计划或去掉 planId` })
      }
      const scheduleTurn = input.snapshot.isScheduleTurn === true && input.snapshot.isScheduleChange !== true
      if (scheduleTurn && plan.trigger != null && plan.trigger.firedAt === null) {
        return reject({
          code: 'invalid_intent',
          reason: `计划 ${planId} 的触发器尚未点火（armed），周期定时回合不得在其上建单；请等待点火或改为独立工单`,
        })
      }
    }
    let follows: string[] = []
    const followsHint = asTrimmed(create.followsHint)
    if (followsHint.length > 0) {
      const followRes = resolveTicketHint(input, followsHint, 'followsHint')
      if (!followRes.ok) return followRes.reject
      follows = [followRes.value.ticketId]
    }
    if (!input.phaseA) {
      return reject({ code: 'need_user_confirm', reason: 'Phase A 预解析端口不可用，无法完成建单前的工作区/执行者判定' })
    }
    let rawPhaseA: unknown
    try {
      const chatContextRaw = asTrimmed(input.intent.chatContext)
      rawPhaseA = await input.phaseA(buildPhaseAInput(input, create, follows, planId, chatContextRaw.length > 0 ? chatContextRaw : null))
    } catch (error) {
      return reject({ code: 'need_user_confirm', reason: `Phase A 预解析失败，未创建工单：${error instanceof Error ? error.message : String(error)}` })
    }
    const phaseA = normalizePhaseAResult(rawPhaseA)
    if (phaseA === null) {
      return reject({ code: 'need_user_confirm', reason: 'Phase A 返回了无效结构，按 Fail-closed 拒绝建单' })
    }
    const phaseAPlanId = typeof phaseA.planId === 'string' && phaseA.planId.trim().length > 0 ? phaseA.planId.trim() : null
    if (phaseAPlanId !== null && phaseAPlanId !== planId) {
      return reject({ code: 'invalid_intent', reason: `Phase A 返回了与请求不一致的 planId（${phaseAPlanId}），不得编造或改绑计划` })
    }
    if (Array.isArray(phaseA.follows)) {
      for (const followId of phaseA.follows) {
        const followTicket = input.storage.getTicket(followId)
        if (followTicket === null) {
          return reject({ code: 'invalid_intent', reason: `Phase A 返回的 follows 工单 ${followId} 不存在` })
        }
        if (!follows.includes(followId)) follows.push(followId)
      }
    }
    if (phaseA.requiresPlanForWrapUp === true && planId === null) {
      return reject({
        code: 'invalid_intent',
        reason: phaseA.requiresPlanReason ?? '项目长期规则要求工单完成后执行收尾会话操作；请先用 ria_chat_plan 建立轻量 Plan 并带 planId 建单',
      })
    }
    const workspaceRes = resolvePhaseAWorkspaceChoice(input, phaseA.workspace, now)
    if (!workspaceRes.ok) return workspaceRes.reject
    const { choice, draft, locator } = workspaceRes.value
    if (phaseA.concurrentWriteConflict === true) {
      const sameRepoWrites = input.storage.listRunningTicketsByLocator(locator.driverId, locator.cwd)
        .filter(ticket => ticket.accessMode === 'write')
      if (sameRepoWrites.length > 0) {
        return reject({
          code: 'need_user_confirm',
          reason: '检测到同仓库明显并发写冲突，请确认是排到同一执行者队列、记入 Plan 稍后再推，还是仍并行开跑',
          options: ['排到同一执行者队列', '记入 Plan 稍后再推', '仍并行开跑'],
        })
      }
    }
    const driver = input.env.getDriver(choice.driverId)
    if (!driver) {
      return reject({ code: 'need_user_confirm', reason: `驱动 ${choice.driverId} 未注册，无法派发工单`, candidates: [choice.driverId] })
    }
    if (draft) newWorkspaces.set(draft.workspaceId, draft)
    preconditions.expectedWorkspaceLocators.push(locator)
    const attachments = [...(create.attachments ?? [])]
    let dispatchSpec: DispatchSpec | null = phaseA.dispatchSpec ?? null
    if (dispatchSpec !== null) {
      const normalizedSpec: DispatchSpec = {}
      if (dispatchSpec.preset !== undefined) {
        const preset = asTrimmed(dispatchSpec.preset)
        if (preset.length === 0) return reject({ code: 'invalid_intent', reason: 'dispatchSpec.preset 不能为空字符串' })
        const presetRes = await resolvePresetChoice(input, driver, preset, undefined)
        if (!presetRes.ok) return presetRes.reject
        if (presetRes.value !== null) normalizedSpec.preset = presetRes.value
      }
      if (dispatchSpec.model !== undefined) {
        const modelRes = await resolveModelChoice(input, driver, dispatchSpec.model, undefined)
        if (!modelRes.ok) return modelRes.reject
        if (modelRes.value !== null) normalizedSpec.model = modelRes.value
      }
      if (dispatchSpec.title !== undefined) {
        const title = asTrimmed(dispatchSpec.title)
        if (title.length === 0) return reject({ code: 'invalid_intent', reason: 'dispatchSpec.title 不能为空字符串' })
        normalizedSpec.title = title
      }
      if (dispatchSpec.sandboxMode !== undefined) {
        if (!isSandboxMode(dispatchSpec.sandboxMode)) {
          return reject({ code: 'invalid_intent', reason: `非法沙箱模式 ${String(dispatchSpec.sandboxMode)}` })
        }
        const support = sandboxSupportIssue(driver, dispatchSpec.sandboxMode)
        if (!support.ok) return support.reject
        if (phaseA.accessMode === 'write' && dispatchSpec.sandboxMode === 'read-only') {
          return reject({ code: 'invalid_intent', reason: '写工单新建的执行者不能使用 read-only 沙箱模式' })
        }
        normalizedSpec.sandboxMode = dispatchSpec.sandboxMode
      }
      dispatchSpec = Object.keys(normalizedSpec).length > 0 ? normalizedSpec : null
    }
    if (create.newExecutor !== undefined) {
      const explicit = create.newExecutor
      if (explicit === null || typeof explicit !== 'object' || Array.isArray(explicit)) {
        return reject({ code: 'invalid_intent', reason: 'newExecutor 必须是对象' })
      }
      if (asTrimmed(create.executorHint).length > 0) {
        return reject({ code: 'invalid_intent', reason: 'newExecutor 与 executorHint 不能同时提供，请只选一种执行者来源' })
      }
      const newSpec: DispatchSpec = {}
      if (explicit.title !== undefined) {
        if (typeof explicit.title !== 'string') return reject({ code: 'invalid_intent', reason: 'newExecutor.title 必须是字符串' })
        const title = explicit.title.trim()
        if (title.length === 0) return reject({ code: 'invalid_intent', reason: 'newExecutor.title 不能为空字符串' })
        const collisionIds: string[] = []
        for (const executor of input.storage.listExecutors()) {
          if (executor.archived) continue
          if (executor.driverId !== choice.driverId) continue
          if (!sameLocator(executor.driverId, executor.cwd, choice.cwd)) continue
          if (executor.title === title) collisionIds.push(executor.executorId)
        }
        if (collisionIds.length === 0) {
          for (const session of await loadDriverSessions(input, choice.driverId, sessionCache)) {
            if (session.archived) continue
            if (!sameLocator(session.driverId, session.cwd, choice.cwd)) continue
            if (session.title === title) collisionIds.push(session.executorId)
          }
        }
        if (collisionIds.length > 0) {
          return reject({
            code: 'need_user_confirm',
            reason: `工作区「${choice.name}」已存在同名会话「${title}」，请更换标题或复用现有会话`,
            candidates: [...new Set(collisionIds)].sort(),
          })
        }
        const titleKey = choice.driverId + '|' + normalizeLocator(choice.driverId, choice.cwd) + '|' + title
        if (pendingNewExecutorTitles.has(titleKey)) {
          return reject({
            code: 'need_user_confirm',
            reason: `同一批建单重复使用新执行者标题「${title}」，请更换标题`,
          })
        }
        pendingNewExecutorTitles.set(titleKey, title)
        newSpec.title = title
      }
      if (explicit.sandboxMode !== undefined) {
        if (!isSandboxMode(explicit.sandboxMode)) {
          return reject({ code: 'invalid_intent', reason: `非法沙箱模式 ${String(explicit.sandboxMode)}` })
        }
        const support = sandboxSupportIssue(driver, explicit.sandboxMode)
        if (!support.ok) return support.reject
        if (phaseA.accessMode === 'write' && explicit.sandboxMode === 'read-only') {
          return reject({ code: 'invalid_intent', reason: '写工单新建的执行者不能使用 read-only 沙箱模式' })
        }
        newSpec.sandboxMode = explicit.sandboxMode
      }
      if (explicit.preset !== undefined) {
        if (typeof explicit.preset !== 'string') return reject({ code: 'invalid_intent', reason: 'newExecutor.preset 必须是字符串' })
        const preset = explicit.preset.trim()
        if (preset.length === 0) return reject({ code: 'invalid_intent', reason: 'newExecutor.preset 不能为空字符串' })
        const presetRes = await resolvePresetChoice(input, driver, preset, undefined)
        if (!presetRes.ok) return presetRes.reject
        if (presetRes.value !== null) newSpec.preset = presetRes.value
      }
      if (explicit.model !== undefined) {
        if (explicit.model === null || typeof explicit.model !== 'object' || Array.isArray(explicit.model)) {
          return reject({ code: 'invalid_intent', reason: 'newExecutor.model 必须是对象' })
        }
        const modelRes = await resolveModelChoice(input, driver, explicit.model, undefined)
        if (!modelRes.ok) return modelRes.reject
        if (modelRes.value !== null) newSpec.model = modelRes.value
      }
      dispatchSpec = { ...(dispatchSpec ?? {}), ...newSpec }
    }
    if (phaseA.ruleTargetExecutorId !== null && phaseA.ruleTargetExecutorId !== undefined) {
      if (input.storage.getExecutor(phaseA.ruleTargetExecutorId) === null) {
        return reject({ code: 'need_user_confirm', reason: `Phase A 引用了不存在的执行者 ${phaseA.ruleTargetExecutorId}`, candidates: [phaseA.ruleTargetExecutorId] })
      }
    }
    let executorCandidates = input.storage.listExecutors()
    const explicitExecutorHint = asTrimmed(create.executorHint)
    let preferredForResolve: string | null = create.newExecutor === undefined
      ? (phaseA.preferredExecutorId ?? null)
      : null
    if (create.newExecutor === undefined && explicitExecutorHint.length > 0) {
      const managed = resolveExecutorByHint(input, explicitExecutorHint, 'executorHint')
      if (managed.ok) {
        const checked = validateExecutorForTicket(
          input,
          { driverId: choice.driverId, workspaceCwd: choice.cwd, accessMode: phaseA.accessMode, attachments },
          managed.value,
          phaseA.accessMode,
          attachments,
        )
        if (!checked.ok) return checked.reject
        preferredForResolve = managed.value.executorId
      } else {
        const sessions = await loadDriverSessions(input, choice.driverId, sessionCache)
        const matches = [...new Map(
          sessions
            .filter(session => session.executorId === explicitExecutorHint || session.title === explicitExecutorHint)
            .map(session => [session.executorId, session]),
        ).values()]
        if (matches.length === 1) {
          preferredForResolve = matches[0]?.executorId ?? null
        } else if (matches.length > 1) {
          return reject({
            code: 'need_user_confirm',
            reason: `executorHint「${explicitExecutorHint}」命中多个宿主会话，请指明具体执行者`,
            candidates: matches.map(session => session.executorId).sort(),
          })
        } else {
          return managed.reject
        }
      }
    }
    let observeExecutor: Executor | null = null
    const hostPreferred = preferredForResolve !== null && input.storage.getExecutor(preferredForResolve) === null
      ? preferredForResolve
      : null
    if (hostPreferred !== null) {
      const sessions = await loadDriverSessions(input, choice.driverId, sessionCache)
      const host = sessions.find(session => session.executorId === hostPreferred)
      if (!host) {
        return reject({
          code: 'need_user_confirm',
          reason: `指定的执行者 ${hostPreferred} 既不在纳管池中也不是宿主现存会话`,
          candidates: [hostPreferred],
        })
      }
      if (host.archived) {
        return reject({ code: 'invalid_intent', reason: `宿主会话 ${hostPreferred} 已归档，不能作为建单目标` })
      }
      if (!sameLocator(host.driverId, choice.cwd, host.cwd)) {
        return reject({ code: 'need_user_confirm', reason: `宿主会话 ${hostPreferred} 与目标工作区不在同一 (driverId, cwd)` })
      }
      const hostCursor = await probeLastObservedSeq(input, host.driverId, host.executorId)
      observeExecutor = {
        executorId: host.executorId,
        driverId: host.driverId,
        title: host.title || host.executorId,
        cwd: normalizeLocator(host.driverId, host.cwd),
        mode: 'observe',
        sandboxMode: host.sandboxMode ?? null,
        permissionPreset: host.permissionPreset ?? null,
        createdBy: 'user',
        posTags: [],
        negTags: [],
        tags: [],
        profiledAt: null,
        lastObservedSeq: hostCursor,
        model: host.model ?? null,
        archived: false,
        createdAt: now,
        updatedAt: now,
      }
      executorCandidates = [...executorCandidates, observeExecutor]
      observeExecutors.set(observeExecutor.executorId, observeExecutor)
      preconditions.expectedExecutorSnapshots.set(host.executorId, expectedAbsentExecutor(host))
    }
    const activeElevationPlans = input.storage.listActivePlans()
      .filter(activePlan => activePlan.planId !== planId && detectHighRiskSessionSteps(activePlan.notes, input.storage).highRisk)
    const isTemporarilyElevatedByOtherPlan = (executor: Executor): boolean => {
      if (executor.sandboxMode !== 'danger-full-access') return false
      const trimmedTitle = executor.title.trim()
      for (const otherPlan of activeElevationPlans) {
        if (otherPlan.notes.includes(executor.executorId)) return true
        if (trimmedTitle.length > 0 && otherPlan.notes.includes(trimmedTitle)) return true
        const planTickets = input.storage.listTicketsByPlan(otherPlan.planId)
        if (planTickets.some(ticket =>
          ticket.executorId === executor.executorId
          || ticket.preferredExecutorId === executor.executorId
          || ticket.attempts.some(attempt => attempt.executorId === executor.executorId)
        )) {
          return true
        }
      }
      return false
    }
    const autoDangerExcluded = executorCandidates
      .filter(executor => executor.driverId === choice.driverId && isTemporarilyElevatedByOtherPlan(executor))
      .filter(executor => preferredForResolve !== executor.executorId)
      .filter(executor => !(explicitExecutorHint.length > 0
        && (executor.executorId === explicitExecutorHint || executor.title === explicitExecutorHint)))
      .map(executor => executor.executorId)
    const effectiveExcludedExecutorIds = [...new Set([
      ...(phaseA.excludedExecutorIds ?? []),
      ...autoDangerExcluded,
    ])]
    const probes: Record<string, 'idle' | 'busy' | 'unreachable' | 'archived'> = {}
    if (driver.probe && dispatchSpec === null) {
      const probeFast = async (executorId: string): Promise<'idle' | 'busy' | 'unreachable' | 'archived'> => {
        const existing = probes[executorId]
        if (existing !== undefined) return existing
        try {
          const status = (await driver.probe!(executorId, { mode: 'fast' })).status
          probes[executorId] = status
          return status
        } catch {
          probes[executorId] = 'unreachable'
          return 'unreachable'
        }
      }
      const probePool = async (): Promise<void> => {
        for (const executor of executorCandidates) {
          if (executor.driverId !== choice.driverId) continue
          if (executor.mode !== 'dispatch' || executor.archived) continue
          if (!sameLocator(choice.driverId, executor.cwd, choice.cwd)) continue
          await probeFast(executor.executorId)
        }
      }
      if (preferredForResolve !== null) {
        const chosen = executorCandidates.find(executor =>
          executor.executorId === preferredForResolve && executor.driverId === choice.driverId
        )
        if (chosen) await probeFast(chosen.executorId)
      } else if (phaseA.ruleTargetExecutorId) {
        const ruleTarget = executorCandidates.find(executor =>
          executor.executorId === phaseA.ruleTargetExecutorId && executor.driverId === choice.driverId
        )
        let resolvedByRule = false
        if (
          ruleTarget
          && !effectiveExcludedExecutorIds.includes(ruleTarget.executorId)
          && !ruleTarget.archived
          && ruleTarget.mode !== 'unfollowed'
          && sameLocator(choice.driverId, ruleTarget.cwd, choice.cwd)
        ) {
          const status = await probeFast(ruleTarget.executorId)
          resolvedByRule = status === 'idle' || status === 'busy'
        }
        if (!resolvedByRule) await probePool()
      } else {
        await probePool()
      }
    }
    const ticketProbe: ResolveExecutorTicket = {
      driverId: choice.driverId,
      workspaceCwd: choice.cwd,
      accessMode: phaseA.accessMode,
      attachments,
      dispatchSpec,
      preferredExecutorId: preferredForResolve,
      attempts: [],
    }
    const projectScope = choice.kind === 'existing' ? `project:${choice.workspaceId}` : null
    const hasProjectDispatchRules = projectScope !== null && input.storage.listCognitions().some(cognition =>
      cognition.status === 'active' && cognition.kind === 'rule' && cognition.scope === projectScope
    )
    const snapshot: ResolveExecutorSnapshot = {
      executors: executorCandidates,
      capabilitiesByDriver: capabilities,
      mode: 'create',
      ruleTargetExecutorId: phaseA.ruleTargetExecutorId ?? null,
      excludedExecutorIds: effectiveExcludedExecutorIds,
      hasProjectDispatchRules,
      ...(Object.keys(probes).length > 0 ? { probes } : {}),
    }
    const decision = await resolveExecutor(ticketProbe, snapshot, input.selectP6 ? { selectP6: input.selectP6 } : {})
    if (decision.kind === 'ask') {
      return reject({
        code: 'need_user_confirm',
        reason: decision.reason,
        ...(decision.candidates !== undefined ? { candidates: decision.candidates } : {}),
      })
    }
    const preferredExecutorId = decision.kind === 'dispatch' ? decision.executorId : null
    if (preferredExecutorId !== null) bumpExecutorExpected(preferredExecutorId)
    const resolvedCreate: ResolvedTicketCreate = {
      goal,
      acceptance: phaseA.acceptance !== undefined && phaseA.acceptance !== null ? phaseA.acceptance : (create.acceptance ?? null),
      attachments,
      driverId: choice.driverId,
      workspaceCwd: choice.cwd,
      accessMode: phaseA.accessMode,
      follows,
      planId,
      preferredExecutorId,
      dispatchSpec,
      topicTitle: asTrimmed(phaseA.topicTitle).length > 0 ? phaseA.topicTitle ?? null : null,
      workspace: choice,
      executorDecision: decision,
      observeExecutor,
      ruleTargetExecutorId: phaseA.ruleTargetExecutorId ?? null,
      excludedExecutorIds: effectiveExcludedExecutorIds,
      concurrentWriteConflict: false,
      requiresPlanForWrapUp: phaseA.requiresPlanForWrapUp === true,
    }
    resolvedCreates.push(resolvedCreate)
    if (resolvedCreate.topicTitle !== null) topicTitles.push(resolvedCreate.topicTitle)
    if (resolvedCreate.ruleTargetExecutorId !== null) ruleTargets.push(resolvedCreate.ruleTargetExecutorId)
    for (const excluded of resolvedCreate.excludedExecutorIds) excludedIds.add(excluded)
    if (firstDispatchSpec === null && dispatchSpec !== null) firstDispatchSpec = dispatchSpec
    if (accessModeBatch === null) accessModeBatch = phaseA.accessMode
    else if (accessModeBatch !== phaseA.accessMode) accessModeMixed = true
    for (const followId of follows) {
      const followTicket = input.storage.getTicket(followId)
      if (followTicket) preconditions.expectedTicketVersions[followId] = followTicket.version
    }
  }

  for (const action of actions) {
    const ticketId = asTrimmed(action.ticketId)
    if (ticketId.length === 0) {
      return reject({ code: 'invalid_intent', reason: 'actions 操作必须提供 ticketId' })
    }
    if (seenActionTickets.has(ticketId)) {
      return reject({ code: 'invalid_intent', reason: `同一工单 ${ticketId} 在同一批中只能有一个 action` })
    }
    seenActionTickets.add(ticketId)
    const ticket = input.storage.getTicket(ticketId)
    if (ticket === null) {
      return reject({ code: 'invalid_intent', reason: `工单 ${ticketId} 不存在` })
    }
    if (action.action === 'mark_reviewed') {
      if (!needsReview(ticket, allTickets)) {
        return reject({ code: 'invalid_intent', reason: `工单 ${ticketId} 当前状态（${ticket.status}）不可标记为已读，或已被标记已读` })
      }
      resolvedActions.push({ type: 'mark_reviewed', ticketId, reviewedBy: 'user', expectedVersion: ticket.version })
      preconditions.expectedTicketVersions[ticketId] = ticket.version
      continue
    }
    if (action.action === 'cancel') {
      if (ticket.status === 'done' || ticket.status === 'failed' || ticket.status === 'cancelled') {
        return reject({ code: 'invalid_intent', reason: `工单 ${ticketId} 已处于终态 ${ticket.status}，无需取消` })
      }
      resolvedActions.push({
        type: 'cancel',
        ticketId,
        reason: asTrimmed(action.reason).length > 0 ? action.reason ?? null : null,
        expectedVersion: ticket.version,
      })
      preconditions.expectedTicketVersions[ticketId] = ticket.version
      continue
    }
    if (action.action === 'reopen') {
      if (!canReopen(ticket, hasAppliedFollower(ticketId, allTickets))) {
        return reject({ code: 'invalid_intent', reason: `工单 ${ticketId} 当前状态（${ticket.status}）不可 reopen，或已有已生效的 Follow` })
      }
      let preferredExecutorId: string | null = action.preferredExecutorId ?? null
      if (preferredExecutorId !== null) {
        const executor = input.storage.getExecutor(preferredExecutorId)
        if (executor === null) {
          return reject({ code: 'need_user_confirm', reason: `reopen 指定的执行者 ${preferredExecutorId} 不存在`, candidates: [preferredExecutorId] })
        }
        const compatibility = validateExecutorForTicket(input, ticket, executor, ticket.accessMode, ticket.attachments)
        if (!compatibility.ok) return compatibility.reject
        bumpExecutorExpected(executor.executorId)
      }
      resolvedActions.push({
        type: 'reopen',
        ticketId,
        preferredExecutorId,
        retryNote: action.retryNote ?? null,
        expectedVersion: ticket.version,
      })
      preconditions.expectedTicketVersions[ticketId] = ticket.version
      continue
    }
    if (action.action === 'steer') {
      const kind: 'user' | 'context_assist' = action.kind === 'context_assist' ? 'context_assist' : 'user'
      const message = asTrimmed(action.message)
      if (message.length === 0) {
        return reject({ code: 'invalid_intent', reason: 'steer 必须提供非空 message' })
      }
      if (ticket.status !== 'running') {
        return reject({ code: 'invalid_intent', reason: `steer 仅支持 running 工单，工单 ${ticketId} 当前为 ${ticket.status}` })
      }
      if (kind === 'context_assist') {
        const blocked = contextAssistLevel1(ticketId, input.snapshot, input.settings, input.storage)
        if (blocked !== null) return blocked
      }
      const lastAttempt = ticket.attempts[ticket.attempts.length - 1]
      const targetExecutorId = ticket.executorId ?? lastAttempt?.executorId ?? null
      if (targetExecutorId === null) {
        return reject({ code: 'invalid_intent', reason: `工单 ${ticketId} 没有绑定执行者，无法 steer` })
      }
      const executor = input.storage.getExecutor(targetExecutorId)
      if (executor === null) {
        return reject({ code: 'invalid_intent', reason: `工单 ${ticketId} 的执行者 ${targetExecutorId} 不存在` })
      }
      const driverId = executor.driverId || ticket.driverId
      const driver = input.env.getDriver(driverId)
      if (!driver) {
        return reject({ code: 'need_user_confirm', reason: `执行者 ${targetExecutorId} 的驱动 ${driverId} 未注册`, candidates: [driverId] })
      }
      let interruptAndContinue = false
      if (kind === 'user' && driver.capabilities.supportsMidTurnSteer === false) {
        if (!input.snapshot.isHumanTurn) {
          return reject({ code: 'invalid_intent', reason: '系统回调回合不得向不支持回合中插话的执行者发送 user steer' })
        }
        if (!hasExplicitInterruptConfirmation(input.snapshot, ticket)) {
          const attemptNo = lastAttempt?.attemptNo ?? null
          return reject({
            code: 'need_user_confirm',
            reason: `目标执行者不支持回合中插话（supportsMidTurnSteer=false）；本回合用户原话尚未明确确认中断工单 ${ticketId} 第 ${attemptNo ?? '?'} 次尝试的当前步骤`,
            question: '目标执行者不支持回合中插话，是否中断当前正在执行的步骤并追加这条指令继续（可能打断在跑工具调用，工单保持 running 不按取消处理），还是等当前回合完成后追派 Follow？',
            options: ['中断当前步骤并继续追加指令', '等当前回合完成后追派 Follow'],
            candidates: [ticketId],
            runningTicketId: ticketId,
          })
        }
        interruptAndContinue = true
      }
      resolvedActions.push({
        type: 'steer',
        ticketId,
        kind,
        message,
        targetExecutorId,
        expectedVersion: ticket.version,
        interruptAndContinue,
      })
      if (kind === 'user') {
        preconditions.expectedRunningSteerTargets = {
          ...(preconditions.expectedRunningSteerTargets ?? {}),
          [ticketId]: targetExecutorId,
        }
        if (input.storage instanceof TrackedReadonlyStorage && !(ticketId in preconditions.expectedTicketVersions)) {
          input.storage.untrackTicketVersion(ticketId)
        }
      } else {
        preconditions.expectedTicketVersions[ticketId] = ticket.version
      }
      continue
    }
    if (action.action !== 'update') {
      return reject({ code: 'invalid_intent', reason: `未知工单操作 ${String(action.action)}` })
    }
    const rawPatch = action.patch ?? {}
    const planIdBindingOnly = rawPatch.planId !== undefined
      && rawPatch.planId !== null
      && Object.keys(rawPatch).every(key => key === 'planId')
      && action.accessMode === undefined
      && action.attachments === undefined
      && action.follows === undefined
      && action.retryNote === undefined
      && action.preferredExecutorId === undefined
    const rawExecutorHint = typeof rawPatch.executorHint === 'string' ? rawPatch.executorHint.trim() : ''
    const { executorHint: _ignoredExecutorHint, planNotes: _ignoredPlanNotes, ...restPatch } = rawPatch
    void _ignoredExecutorHint
    void _ignoredPlanNotes
    const patch: TicketUpdatePatch = { ...restPatch }
    if (rawPatch.planId !== undefined) {
      if (rawPatch.planId === null) {
        patch.planId = null
      } else if (typeof rawPatch.planId !== 'string' || rawPatch.planId.trim().length === 0) {
        return reject({ code: 'invalid_intent', reason: 'patch.planId 必须是非空字符串或 null' })
      } else {
        const targetPlan = input.storage.getPlan(rawPatch.planId.trim())
        if (targetPlan === null) {
          return reject({ code: 'need_user_confirm', reason: `目标计划 ${rawPatch.planId} 不存在，无法给既有工单补绑` })
        }
        if (targetPlan.status !== 'active') {
          return reject({ code: 'need_user_confirm', reason: `目标计划 ${targetPlan.planId} 当前为 ${targetPlan.status}，只有 active 计划可补绑既有工单` })
        }
        if (ticket.planId !== null && ticket.planId !== targetPlan.planId) {
          return reject({ code: 'invalid_intent', reason: `工单 ${ticketId} 已绑定计划 ${ticket.planId}，不得改绑到 ${targetPlan.planId}` })
        }
        patch.planId = targetPlan.planId
      }
    }
    if (action.accessMode !== undefined) patch.accessMode = action.accessMode
    if (action.attachments !== undefined) patch.attachments = [...action.attachments]
    if (action.follows !== undefined) patch.follows = [...action.follows]
    if (patch.follows !== undefined) {
      if (new Set(patch.follows).size !== patch.follows.length || patch.follows.includes(ticketId)) {
        return reject({ code: 'invalid_intent', reason: `工单 ${ticketId} 的 follows 不得包含自身或重复项` })
      }
      for (const followId of patch.follows) {
        if (input.storage.getTicket(followId) === null) {
          return reject({ code: 'invalid_intent', reason: `follows 引用的工单 ${followId} 不存在` })
        }
      }
    }
    const effectiveAccess: 'read' | 'write' = patch.accessMode ?? ticket.accessMode
    const effectiveAttachments: AttachmentRef[] = patch.attachments ?? ticket.attachments
    let hintExecutorId: string | null = null
    const executorHint = rawExecutorHint
    if (executorHint.length > 0) {
      const resolved = resolveExecutorByHint(input, executorHint, 'executorHint')
      if (!resolved.ok) return resolved.reject
      hintExecutorId = resolved.value.executorId
    }
    let preferred = patch.preferredExecutorId !== undefined ? patch.preferredExecutorId : undefined
    if (action.preferredExecutorId !== undefined) {
      if (hintExecutorId !== null && action.preferredExecutorId !== null && action.preferredExecutorId !== hintExecutorId) {
        return reject({ code: 'invalid_intent', reason: 'executorHint 与 preferredExecutorId 指向不同执行者' })
      }
      preferred = action.preferredExecutorId
    }
    if (hintExecutorId !== null) preferred = hintExecutorId
    if (preferred !== undefined) {
      if (preferred !== null) {
        const executor = input.storage.getExecutor(preferred)
        if (executor === null) {
          return reject({ code: 'need_user_confirm', reason: `指定的执行者 ${preferred} 不存在`, candidates: [preferred] })
        }
        const compatibility = validateExecutorForTicket(input, ticket, executor, effectiveAccess, effectiveAttachments)
        if (!compatibility.ok) return compatibility.reject
        bumpExecutorExpected(executor.executorId)
        patch.preferredExecutorId = executor.executorId
      } else {
        patch.preferredExecutorId = null
      }
    }
    if (preferred !== undefined) {
      if (patch.dispatchSpec !== undefined && patch.dispatchSpec !== null) {
        return reject({ code: 'invalid_intent', reason: '改派已有执行者时不能同时指定新的 dispatchSpec' })
      }
      patch.dispatchSpec = null
    }
    const changedRouting = hintExecutorId !== null || action.preferredExecutorId !== undefined || patch.preferredExecutorId !== undefined
      || action.accessMode !== undefined || action.attachments !== undefined || patch.accessMode !== undefined || patch.attachments !== undefined
    if (changedRouting) {
      const effectivePreferred = patch.preferredExecutorId !== undefined ? patch.preferredExecutorId : ticket.preferredExecutorId
      const targetForCheck = effectivePreferred ?? (ticket.executorId ?? null)
      if (targetForCheck !== null) {
        const executor = input.storage.getExecutor(targetForCheck)
        if (executor === null) {
          return reject({ code: 'need_user_confirm', reason: `当前绑定的执行者 ${targetForCheck} 不存在`, candidates: [targetForCheck] })
        }
        const compatibility = validateExecutorForTicket(input, ticket, executor, effectiveAccess, effectiveAttachments)
        if (!compatibility.ok) return compatibility.reject
      }
    }
    if (patch.dispatchSpec !== undefined && patch.dispatchSpec !== null) {
      const driver = input.env.getDriver(ticket.driverId)
      if (!driver) return reject({ code: 'need_user_confirm', reason: `驱动 ${ticket.driverId} 未注册，无法校验 dispatchSpec` })
      const spec = patch.dispatchSpec
      const normalized: DispatchSpec = {}
      if (spec.preset !== undefined) {
        const presetRes = await resolvePresetChoice(input, driver, spec.preset, undefined)
        if (!presetRes.ok) return presetRes.reject
        if (presetRes.value !== null) normalized.preset = presetRes.value
      }
      if (spec.model !== undefined) {
        const modelRes = await resolveModelChoice(input, driver, spec.model, undefined)
        if (!modelRes.ok) return modelRes.reject
        if (modelRes.value !== null) normalized.model = modelRes.value
      }
      if (spec.title !== undefined) {
        const title = asTrimmed(spec.title)
        if (title.length === 0) return reject({ code: 'invalid_intent', reason: 'dispatchSpec.title 不能为空字符串' })
        normalized.title = title
      }
      if (spec.sandboxMode !== undefined) {
        if (!isSandboxMode(spec.sandboxMode)) {
          return reject({ code: 'invalid_intent', reason: `非法沙箱模式 ${String(spec.sandboxMode)}` })
        }
        const support = sandboxSupportIssue(driver, spec.sandboxMode)
        if (!support.ok) return support.reject
        if (effectiveAccess === 'write' && spec.sandboxMode === 'read-only') {
          return reject({ code: 'invalid_intent', reason: '写工单新建的执行者不能使用 read-only 沙箱模式' })
        }
        normalized.sandboxMode = spec.sandboxMode
      }
      patch.dispatchSpec = Object.keys(normalized).length > 0 ? normalized : null
    }
    if (ticket.status !== 'open' && ticket.status !== 'blocked'
      && !(planIdBindingOnly && ticket.status === 'running')) {
      return reject({
        code: 'invalid_intent',
        reason: `工单 ${ticketId} 当前状态为 ${ticket.status}；update 仅支持 open/blocked，running 仅允许仅 planId 补绑`,
      })
    }
    const resolvedUpdate: Extract<ResolvedTicketAction, { type: 'update' }> = {
      type: 'update',
      ticketId,
      patch,
      restore: ticket.status === 'blocked' && !planIdBindingOnly,
      ...(action.retryNote !== undefined ? { retryNote: action.retryNote } : {}),
      reason: asTrimmed(action.reason).length > 0 ? action.reason ?? null : null,
      expectedVersion: ticket.version,
    }
    resolvedActions.push(resolvedUpdate)
    preconditions.expectedTicketVersions[ticketId] = ticket.version
  }

  const markReviewedOnly = creates.length === 0 && actions.length > 0 && actions.every(action => action.action === 'mark_reviewed')
  const batch: ResolvedBatchPlan = {
    ...clonePreconditions(preconditions),
    creates: resolvedCreates,
    actions: resolvedActions,
    newWorkspaces: [...newWorkspaces.values()],
    observeExecutors: [...observeExecutors.values()],
    topicTitle: topicTitles.length > 0 ? topicTitles[0] ?? null : null,
    concurrentWriteConflict: false,
    ruleTargetExecutorId: ruleTargets.length > 0 ? ruleTargets[0] ?? null : null,
    excludedExecutorIds: [...excludedIds],
    dispatchSpec: firstDispatchSpec,
    accessMode: accessModeMixed ? null : accessModeBatch,
    markReviewedOnly,
  }
  return approve(batch)
}

// ---------------------------------------------------------------------------
// ria_chat_stop
// ---------------------------------------------------------------------------

function stopResolutionScope(scope: string): scope is 'ticket' | 'executor' | 'workspace' | 'all' {
  return scope === 'ticket' || scope === 'executor' || scope === 'workspace' || scope === 'all'
}

async function resolveStopWorkspaceTarget(
  input: ResolveStopInput,
  hintArg: string,
  now: number,
): Promise<Resolution<ResolvedWorkspaceTarget>> {
  const hint = asTrimmed(hintArg)
  if (hint.length === 0) return fail('need_user_confirm', 'scope=workspace 需要 target 或可锁定的最近活跃工作区')
  const matches = input.storage.listWorkspaces().filter(workspace =>
    workspace.workspaceId === hint || workspace.name === hint || sameLocator(workspace.driverId, workspace.cwd, hint)
  )
  if (matches.length > 1) {
    return fail('need_user_confirm', `工作区 target「${hint}」命中多个工作区，请指明具体工作区`, {
      candidates: matches.map(workspace => workspace.workspaceId),
    })
  }
  const managed = matches[0]
  if (managed) return ok(managedWorkspaceTarget(managed))
  let candidate: HostWorkspaceCandidate | null = null
  if (input.env.resolveHostWorkspace) {
    try { candidate = await input.env.resolveHostWorkspace(hint) } catch { candidate = null }
  }
  if (candidate) {
    const workspaceId = candidate.workspaceId ?? null
    if (workspaceId !== null) {
      const byId = input.storage.getWorkspace(workspaceId)
      if (byId) return ok(managedWorkspaceTarget(byId))
    }
    const driverId = asTrimmed(candidate.driverId) || (driversToSearch(input)[0] ?? 'dsh')
    if (!input.env.getDriver(driverId)) {
      return fail('need_user_confirm', `驱动 ${driverId} 未注册，无法定位工作区`, { candidates: [driverId] })
    }
    const cwd = normalizeLocator(driverId, asTrimmed(candidate.cwd).length > 0 ? asTrimmed(candidate.cwd) : hint)
    return ok({ workspaceId, driverId, cwd, name: asTrimmed(candidate.name) || workspaceNameFromCwd(cwd), kind: 'project', create: false })
  }
  if (hint.startsWith('/') || hint.startsWith('./') || hint.startsWith('../')) {
    const ids = driversToSearch(input)
    const driverId = ids.length === 1 && ids[0] !== undefined ? ids[0] : 'dsh'
    if (!input.env.getDriver(driverId)) return fail('need_user_confirm', `未找到工作区「${hint}」`)
    const cwd = normalizeLocator(driverId, hint)
    return ok({ workspaceId: input.storage.getWorkspaceByLocator(driverId, cwd)?.workspaceId ?? null, driverId, cwd, name: workspaceNameFromCwd(cwd), kind: 'project', create: false })
  }
  return fail('need_user_confirm', `未找到工作区「${hint}」`, {
    candidates: input.storage.listWorkspaces().map(workspace => workspace.workspaceId),
  })
}

function stopWorkspaceInfo(input: ResolveStopInput, locator: { driverId: string; cwd: string }): ResolvedStopWorkspace {
  const workspace = input.storage.getWorkspaceByLocator(locator.driverId, locator.cwd)
  if (workspace) {
    return { workspaceId: workspace.workspaceId, name: workspace.name, driverId: workspace.driverId, cwd: workspace.cwd }
  }
  return { workspaceId: null, name: workspaceNameFromCwd(locator.cwd), driverId: locator.driverId, cwd: locator.cwd }
}

function stopTicketSummary(ticket: Ticket): ResolvedStopTicket {
  const lastAttempt = ticket.attempts[ticket.attempts.length - 1]
  return {
    ticketId: ticket.ticketId,
    status: ticket.status,
    executorId: ticket.executorId ?? lastAttempt?.executorId ?? null,
    planId: ticket.planId,
    goal: ticket.goal,
    version: ticket.version,
    workspaceCwd: ticket.workspaceCwd,
    driverId: ticket.driverId,
  }
}

export async function resolveStopIntent(input: ResolveStopInput): Promise<GateOutcome<ResolvedStopPlan>> {
  const intent = input.intent
  if (intent.mode !== 'pause' && intent.mode !== 'cancel') {
    return reject({ code: 'invalid_intent', reason: `未知停止模式 ${String(intent.mode)}` })
  }
  if (!stopResolutionScope(intent.scope)) {
    return reject({ code: 'invalid_intent', reason: `未知停止范围 ${String(intent.scope)}` })
  }
  const mode = intent.mode
  const scope = intent.scope
  const includeQueued = intent.includeQueued ?? (mode === 'pause')
  const reasonText = asTrimmed(intent.reason)
  const reason = reasonText.length > 0 ? reasonText : (mode === 'pause' ? '用户暂停' : '用户取消')
  const now = nowMs(input)
  const allTickets = input.storage.listTickets()
  const openOrRunning = allTickets.filter(ticket => ticket.status === 'open' || ticket.status === 'running')
  let resolution: ResolvedStopResolutionKind
  let targetWorkspace: ResolvedStopWorkspace | null = null
  let scopeLocator: { driverId: string; cwd: string } | null = null
  let targetTickets: Ticket[] = []
  let explicitExecutor: Executor | null = null

  if (scope === 'all') {
    resolution = 'all'
    targetTickets = openOrRunning.filter(ticket => ticket.status === 'running' || includeQueued)
  } else if (scope === 'ticket') {
    const hint = asTrimmed(intent.target)
    if (hint.length === 0) return reject({ code: 'invalid_intent', reason: 'scope=ticket 必须提供 target' })
    const exact = input.storage.getTicket(hint)
    let ticket: Ticket | null = exact
    if (ticket === null) {
      const matches = allTickets.filter(item => {
        if (item.ticketId.toLowerCase() === hint.toLowerCase()) return true
        if (item.goal.includes(hint)) return true
        const topic = input.storage.getTopic(item.topicId)
        return topic !== null && topic.title.includes(hint)
      })
      if (matches.length > 1) {
        return reject({ code: 'need_user_confirm', reason: `停止目标工单「${hint}」命中多个工单，请指明具体工单`, candidates: matches.map(item => item.ticketId) })
      }
      ticket = matches[0] ?? null
    }
    if (ticket === null) return reject({ code: 'need_user_confirm', reason: `未找到目标工单「${hint}」`, question: '请指明要停止的工单 ID' })
    if (ticket.status !== 'open' && ticket.status !== 'running') {
      return reject({ code: 'invalid_intent', reason: `工单 ${ticket.ticketId} 当前为 ${ticket.status}，无需停止` })
    }
    resolution = 'single_ticket'
    targetTickets = [ticket]
    scopeLocator = { driverId: ticket.driverId, cwd: ticket.workspaceCwd }
  } else if (scope === 'executor') {
    const hint = asTrimmed(intent.target)
    if (hint.length === 0) return reject({ code: 'invalid_intent', reason: 'scope=executor 必须提供 target' })
    const resolved = resolveExecutorByHint(input, hint, '停止目标执行者')
    if (!resolved.ok) return resolved.reject
    explicitExecutor = resolved.value
    resolution = 'single_executor'
    scopeLocator = { driverId: explicitExecutor.driverId, cwd: explicitExecutor.cwd }
    const running = input.storage.listRunningTicketsForExecutor(explicitExecutor.executorId)
    const open = includeQueued ? input.storage.listOpenTicketsForExecutor(explicitExecutor.executorId) : []
    targetTickets = [...running, ...open]
  } else {
    const hint = asTrimmed(intent.target)
    if (hint.length > 0) {
      const workspaceRes = await resolveStopWorkspaceTarget(input, hint, now)
      if (!workspaceRes.ok) return workspaceRes.reject
      const target = workspaceRes.value
      scopeLocator = { driverId: target.driverId, cwd: target.cwd }
      targetWorkspace = stopWorkspaceInfo(input, scopeLocator)
      resolution = 'explicit_workspace'
    } else {
      const sorted = openOrRunning.slice().sort((a, b) => b.updatedAt - a.updatedAt || a.ticketId.localeCompare(b.ticketId))
      const newest = sorted[0]
      if (!newest) {
        return reject({ code: 'need_user_confirm', reason: '当前没有正在运行或排队的工单可暂停，无法锁定最近活跃工作区', question: '请指明要停止的工作区或工单' })
      }
      scopeLocator = { driverId: newest.driverId, cwd: newest.workspaceCwd }
      targetWorkspace = stopWorkspaceInfo(input, scopeLocator)
      resolution = 'nearest_workspace'
    }
    const loc = scopeLocator
    targetTickets = openOrRunning.filter(ticket => {
      if (ticket.driverId !== loc.driverId) return false
      if (!sameLocator(ticket.driverId, ticket.workspaceCwd, loc.cwd)) return false
      if (ticket.status === 'running') return true
      return includeQueued
    })
  }

  const targetTicketIds = sortIds(targetTickets.map(ticket => ticket.ticketId))
  const runningTickets = targetTickets.filter(ticket => ticket.status === 'running')
  const openTickets = targetTickets.filter(ticket => ticket.status === 'open')
  const runningTicketIds = sortIds(runningTickets.map(ticket => ticket.ticketId))
  const openTicketIds = sortIds(openTickets.map(ticket => ticket.ticketId))

  if (scope === 'workspace') {
    const loc = scopeLocator
    if (loc !== null) {
      const workspaceIdsByLocator = new Map<string, string | null>()
      for (const workspace of input.storage.listWorkspaces()) {
        workspaceIdsByLocator.set(`${workspace.driverId}|${normalizeLocator(workspace.driverId, workspace.cwd)}`, workspace.workspaceId)
      }
      const otherRunningWorkspaces: ResolvedStopOtherWorkspace[] = []
      const groups = new Map<string, { driverId: string; cwd: string; running: Ticket[]; open: Ticket[] }>()
      const targetKey = `${loc.driverId}|${normalizeLocator(loc.driverId, loc.cwd)}`
      for (const ticket of openOrRunning) {
        const key = `${ticket.driverId}|${normalizeLocator(ticket.driverId, ticket.workspaceCwd)}`
        if (key === targetKey) continue
        let group = groups.get(key)
        if (!group) {
          group = { driverId: ticket.driverId, cwd: normalizeLocator(ticket.driverId, ticket.workspaceCwd), running: [], open: [] }
          groups.set(key, group)
        }
        if (ticket.status === 'running') group.running.push(ticket)
        else group.open.push(ticket)
      }
      for (const key of [...groups.keys()].sort()) {
        const group = groups.get(key)
        if (!group) continue
        const workspace = untrackedStorage(input.storage).getWorkspaceByLocator(group.driverId, group.cwd)
        otherRunningWorkspaces.push({
          workspaceId: workspace?.workspaceId ?? workspaceIdsByLocator.get(key) ?? null,
          driverId: group.driverId,
          cwd: group.cwd,
          label: workspace?.name ?? workspaceNameFromCwd(group.cwd),
          runningTicketIds: sortIds(group.running.map(ticket => ticket.ticketId)),
          openTicketIds: sortIds(group.open.map(ticket => ticket.ticketId)),
        })
      }
      const plan: ResolvedStopPlan = {
        ...emptyPreconditions(),
        mode,
        scope,
        includeQueued,
        reason,
        resolution,
        targetWorkspace,
        targetTicketIds,
        runningTicketIds,
        openTicketIds,
        abortSessionIds: [],
        pausePlanIds: [],
        schedulePauses: [],
        armedPlanIds: [],
        otherRunningWorkspaces,
        targetTickets: targetTickets.map(stopTicketSummary).sort((a, b) => a.ticketId.localeCompare(b.ticketId)),
      }
      return finishStopPlan(input, plan, explicitExecutor)
    }
  }

  const plan: ResolvedStopPlan = {
    ...emptyPreconditions(),
    mode,
    scope,
    includeQueued,
    reason,
    resolution,
    targetWorkspace,
    targetTicketIds,
    runningTicketIds,
    openTicketIds,
    abortSessionIds: [],
    pausePlanIds: [],
    schedulePauses: [],
    armedPlanIds: [],
    otherRunningWorkspaces: [],
    targetTickets: targetTickets.map(stopTicketSummary).sort((a, b) => a.ticketId.localeCompare(b.ticketId)),
  }
  return finishStopPlan(input, plan, explicitExecutor)
}

async function finishStopPlan(
  input: ResolveStopInput,
  plan: ResolvedStopPlan,
  explicitExecutor: Executor | null,
): Promise<GateOutcome<ResolvedStopPlan>> {
  const preconditions = emptyPreconditions()
  for (const ticket of plan.targetTickets) {
    preconditions.expectedTicketVersions[ticket.ticketId] = ticket.version
  }
  const abortSet = new Set<string>()
  for (const ticket of plan.targetTickets) {
    if (ticket.status !== 'running') continue
    if (ticket.executorId !== null) abortSet.add(ticket.executorId)
  }
  const probeExecutor = async (executor: Executor): Promise<void> => {
    if (abortSet.has(executor.executorId)) return
    const driver = input.env.getDriver(executor.driverId)
    if (!driver?.probe) return
    try {
      const probe = await driver.probe(executor.executorId, { mode: 'fast' })
      if (probe.status === 'busy') abortSet.add(executor.executorId)
    } catch { /* unreachable executor has no active turn to abort */ }
  }
  if (explicitExecutor !== null) await probeExecutor(explicitExecutor)
  if (plan.scope === 'all') {
    for (const executor of input.storage.listExecutors()) {
      if (executor.archived || executor.mode === 'unfollowed') continue
      await probeExecutor(executor)
    }
  } else if (plan.scope === 'workspace' && plan.targetWorkspace !== null) {
    for (const executor of input.storage.listExecutors()) {
      if (executor.archived || executor.mode === 'unfollowed') continue
      if (executor.driverId !== plan.targetWorkspace.driverId) continue
      if (!sameLocator(executor.driverId, executor.cwd, plan.targetWorkspace.cwd)) continue
      await probeExecutor(executor)
    }
  } else if (plan.scope === 'ticket' || plan.scope === 'executor') {
    for (const executorId of [...abortSet]) {
      const executor = input.storage.getExecutor(executorId)
      if (executor) await probeExecutor(executor)
    }
  }
  plan.abortSessionIds = sortIds(abortSet)

  const candidatePlanIds = new Set<string>()
  for (const ticket of plan.targetTickets) {
    if (ticket.planId !== null) candidatePlanIds.add(ticket.planId)
  }
  if (plan.scope === 'all') {
    for (const item of input.storage.listActivePlans()) candidatePlanIds.add(item.planId)
  }
  const pausePlanIds: string[] = []
  const armedPlanIds: string[] = []
  const schedulePauses: Array<{ planId: string; scheduleId: string }> = []
  for (const planId of sortIds(candidatePlanIds)) {
    const item = input.storage.getPlan(planId)
    if (!item || item.status !== 'active') continue
    const trigger = item.trigger ?? null
    const executable = trigger === null || trigger.firedAt !== null
    if (executable) {
      pausePlanIds.push(item.planId)
      preconditions.expectedPlanUpdatedAt[planId] = item.updatedAt
      if (trigger?.kind === 'schedule' && trigger.scheduleId !== null && trigger.firedAt === null) {
        schedulePauses.push({ planId, scheduleId: trigger.scheduleId })
      }
    } else {
      armedPlanIds.push(item.planId)
    }
  }
  plan.pausePlanIds = pausePlanIds
  plan.schedulePauses = schedulePauses
  plan.armedPlanIds = armedPlanIds
  for (const executorId of plan.abortSessionIds) {
    const executor = input.storage.getExecutor(executorId)
    if (executor) preconditions.expectedExecutorSnapshots.set(executorId, expectedExecutorSnapshot(executor))
  }
  if (explicitExecutor !== null && !preconditions.expectedExecutorSnapshots.has(explicitExecutor.executorId)) {
    preconditions.expectedExecutorSnapshots.set(explicitExecutor.executorId, expectedExecutorSnapshot(explicitExecutor))
  }
  const merged: ResolvedStopPlan = { ...clonePreconditions(preconditions), ...plan, ...clonePreconditions(preconditions) }
  return approve(merged)
}

// ---------------------------------------------------------------------------
// ria_chat_forward
// ---------------------------------------------------------------------------

export async function resolveForwardIntent(input: ResolveForwardInput): Promise<GateOutcome<ResolvedForwardPlan>> {
  const intent = input.intent
  const content = typeof intent.content === 'string' ? intent.content : ''
  if (content.trim().length === 0) {
    return reject({ code: 'invalid_intent', reason: '转发内容不能为空' })
  }
  const target = asTrimmed(intent.target)
  if (target.length === 0) {
    return reject({ code: 'invalid_intent', reason: 'ria_chat_forward 必须提供目标会话 target' })
  }
  const cache = new Map<string, SessionSnapshot[]>()
  const found = await findSessionByTitle(input, target, undefined, cache)
  if (!found.ok) return found.reject
  const resolved = found.value
  if (resolved.existing !== null && resolved.existing.archived) {
    return reject({ code: 'invalid_intent', reason: `目标会话已归档：${resolved.executorId}` })
  }
  if (resolved.snapshot?.archived === true) {
    return reject({ code: 'invalid_intent', reason: `目标会话已归档：${resolved.executorId}` })
  }
  if (input.env.chatSessionId != null && input.env.chatSessionId === resolved.executorId) {
    return reject({ code: 'invalid_intent', reason: '禁止向阿汐内部角色会话转发原文' })
  }
  if (input.env.getDriver(resolved.driverId) === undefined) {
    return reject({ code: 'need_user_confirm', reason: `目标会话驱动 ${resolved.driverId} 未注册`, candidates: [resolved.driverId] })
  }
  const now = nowMs(input)
  const cwd = normalizeLocator(resolved.driverId, resolved.cwd)
  const enrollObserve = resolved.existing === null || resolved.existing.mode === 'unfollowed'
  let observeExecutor: Executor | null = null
  if (enrollObserve) {
    if (resolved.existing !== null) {
      observeExecutor = { ...resolved.existing, cwd, mode: 'observe', updatedAt: now }
    } else if (resolved.snapshot !== null) {
      const forwardCursor = await probeLastObservedSeq(input, resolved.driverId, resolved.snapshot.executorId)
      observeExecutor = {
        executorId: resolved.snapshot.executorId,
        driverId: resolved.driverId,
        title: resolved.snapshot.title || resolved.executorId,
        cwd,
        mode: 'observe',
        sandboxMode: resolved.snapshot.sandboxMode ?? null,
        permissionPreset: resolved.snapshot.permissionPreset ?? null,
        createdBy: 'user',
        posTags: [],
        negTags: [],
        tags: [],
        profiledAt: null,
        lastObservedSeq: forwardCursor,
        model: resolved.snapshot.model ?? null,
        archived: false,
        createdAt: now,
        updatedAt: now,
      }
    }
  }
  const preconditions = emptyPreconditions()
  if (resolved.existing !== null) {
    preconditions.expectedExecutorSnapshots.set(resolved.existing.executorId, expectedExecutorSnapshot(resolved.existing))
  } else if (resolved.snapshot !== null) {
    preconditions.expectedExecutorSnapshots.set(resolved.snapshot.executorId, expectedAbsentExecutor(resolved.snapshot))
  }
  const plan: ResolvedForwardPlan = {
    ...clonePreconditions(preconditions),
    executorId: resolved.executorId,
    driverId: resolved.driverId,
    cwd,
    content,
    attachments: [...(intent.attachments ?? [])],
    enrollObserve,
    observeExecutor,
  }
  return approve(plan)
}

// ---------------------------------------------------------------------------
// ria_chat_respond
// ---------------------------------------------------------------------------

interface RespondCandidate {
  kind: 'approval' | 'question' | 'continued_question'
  requestId: string | null
  callId: string | null
  ticketId: string | null
  executorId: string
  executorTitle: string | null
  toolName: string | null
  label: string
}

function respondCandidates(input: ResolveRespondInput): RespondCandidate[] {
  const out: RespondCandidate[] = []
  const raw = untrackedStorage(input.storage)
  const pending = input.env.listPendingInteractions?.() ?? []
  for (const item of pending) {
    const executor = raw.getExecutor(item.executorId)
    const kind = item.kind === 'approval' ? 'approval' : 'question'
    out.push({
      kind,
      requestId: item.requestId,
      callId: item.callId ?? null,
      ticketId: item.ticketId ?? null,
      executorId: item.executorId,
      executorTitle: item.executorTitle ?? executor?.title ?? null,
      toolName: item.toolName ?? null,
      label: `${kind}:${item.requestId}`,
    })
  }
  for (const row of input.storage.listContinuedQuestions()) {
    const executor = raw.getExecutor(row.executorId)
    out.push({
      kind: 'continued_question',
      requestId: null,
      callId: row.callId,
      ticketId: row.ticketId,
      executorId: row.executorId,
      executorTitle: executor?.title ?? null,
      toolName: null,
      label: `continued_question:${row.callId}`,
    })
  }
  return out
}

function respondCandidateMatches(candidate: RespondCandidate, hint: string): boolean {
  return candidate.requestId === hint
    || candidate.callId === hint
    || candidate.ticketId === hint
    || candidate.executorId === hint
    || (candidate.executorTitle !== null && candidate.executorTitle === hint)
    || (candidate.toolName !== null && candidate.toolName === hint)
    || candidate.label === hint
}

export async function resolveRespondIntent(input: ResolveRespondInput): Promise<GateOutcome<ResolvedRespondPlan>> {
  const responses = input.intent.responses
  if (!Array.isArray(responses) || responses.length === 0) {
    return reject({ code: 'invalid_intent', reason: 'ria_chat_respond 至少需要一个 responses 项' })
  }
  const allCandidates = respondCandidates(input)
  const resolved: ResolvedRespondTarget[] = []
  const seenKeys = new Set<string>()
  const preconditions = emptyPreconditions()
  for (const item of responses) {
    const kindFilter = item.kind;
    let candidates = allCandidates.filter(candidate => {
      if (kindFilter === 'approval' && candidate.kind !== 'approval') return false
      if (kindFilter === 'question' && candidate.kind !== 'question') return false
      if (kindFilter === 'continued_question' && candidate.kind !== 'continued_question') return false
      return true
    })
    const hint = asTrimmed(item.targetHint)
    if (hint.length > 0) {
      candidates = candidates.filter(candidate => respondCandidateMatches(candidate, hint))
    }
    if (candidates.length === 0) {
      return reject({
        code: 'need_user_confirm',
        reason: hint.length > 0 ? `未找到匹配「${hint}」的挂起审批/提问` : '当前没有可作答的挂起审批、提问或续答项',
        candidates: allCandidates.map(candidate => candidate.label),
      })
    }
    if (candidates.length > 1) {
      return reject({
        code: 'need_user_confirm',
        reason: hint.length > 0 ? `目标提示「${hint}」命中多个挂起项，请指明具体目标` : '存在多个挂起项，请指明要作答的目标',
        candidates: candidates.map(candidate => candidate.label),
      })
    }
    const candidate = candidates[0]
    if (!candidate) return reject({ code: 'need_user_confirm', reason: '挂起项解析失败' })
    const key = `${candidate.kind}:${candidate.requestId ?? candidate.callId ?? ''}`
    if (seenKeys.has(key)) {
      return reject({ code: 'invalid_intent', reason: `同一挂起项 ${key} 在同一批中被重复作答` })
    }
    seenKeys.add(key)
    let decision: 'allow_once' | 'reject' | null = null
    let answers: unknown = null
    if (candidate.kind === 'approval') {
      if (item.decision !== 'allow_once' && item.decision !== 'reject') {
        return reject({ code: 'invalid_intent', reason: '审批响应必须提供 decision=allow_once 或 reject' })
      }
      decision = item.decision
    } else {
      if (item.answers === undefined || item.answers === null) {
        return reject({ code: 'invalid_intent', reason: '提问/续答响应必须提供 answers' })
      }
      answers = item.answers
    }
    const noteText = asTrimmed(item.note)
    const note = noteText.length > 0 ? noteText : null
    resolved.push({
      kind: candidate.kind,
      requestId: candidate.requestId,
      callId: candidate.callId,
      ticketId: candidate.ticketId,
      executorId: candidate.executorId,
      executorTitle: candidate.executorTitle,
      decision,
      answers,
      note,
    })
    if (candidate.ticketId !== null) {
      const ticket = input.storage.getTicket(candidate.ticketId)
      if (ticket) preconditions.expectedTicketVersions[ticket.ticketId] = ticket.version
    }
    const executor = input.storage.getExecutor(candidate.executorId)
    if (executor) preconditions.expectedExecutorSnapshots.set(executor.executorId, expectedExecutorSnapshot(executor))
  }
  const plan: ResolvedRespondPlan = { ...clonePreconditions(preconditions), responses: resolved }
  return approve(plan)
}

// ---------------------------------------------------------------------------
// ria_chat_memory
// ---------------------------------------------------------------------------

const COGNITION_KINDS = new Set<string>(['preference', 'rule', 'fact', 'experience'])

function isCognitionKind(value: unknown): value is CognitionKind {
  return typeof value === 'string' && COGNITION_KINDS.has(value)
}

function resolveScopeHint(input: ResolveIntentBase, scopeHint: string | undefined): Resolution<CognitionScope> {
  const hint = asTrimmed(scopeHint)
  if (hint.length === 0) return ok<CognitionScope>('global')
  if (hint === 'global') return ok<CognitionScope>('global')
  if (hint === 'user') return ok<CognitionScope>('user')
  if (hint.startsWith('project:')) {
    const workspaceId = hint.slice('project:'.length).trim()
    if (workspaceId.length === 0 || input.storage.getWorkspace(workspaceId) === null) {
      return fail('need_user_confirm', `记忆 scope ${hint} 指向的工作区不存在`, {
        candidates: input.storage.listWorkspaces().map(workspace => workspace.workspaceId),
      })
    }
    const projectScope: CognitionScope = `project:${workspaceId}`
    return ok(projectScope)
  }
  const exact = input.storage.listWorkspaces().filter(workspace => workspace.workspaceId === hint)
  const byName = input.storage.listWorkspaces().filter(workspace => workspace.name === hint)
  const byPath = input.storage.listWorkspaces().filter(workspace => sameLocator(workspace.driverId, workspace.cwd, hint))
  const matches = exact.length > 0 ? exact : (byName.length > 0 ? byName : byPath)
  if (matches.length === 1 && matches[0]) {
    const projectScope: CognitionScope = `project:${matches[0].workspaceId}`
    return ok(projectScope)
  }
  if (matches.length > 1) {
    return fail('need_user_confirm', `记忆 scopeHint「${hint}」命中多个工作区，请指明具体工作区`, {
      candidates: matches.map(workspace => workspace.workspaceId),
    })
  }
  return fail('need_user_confirm', `记忆 scopeHint「${hint}」无法解析为 global / user / project:<workspaceId>`, {
    candidates: input.storage.listWorkspaces().map(workspace => workspace.workspaceId),
  })
}

function resolveCognitionByHint(
  input: ResolveIntentBase,
  hintArg: string,
  options: { label: string; allowPending?: boolean },
): Resolution<Cognition> {
  const hint = asTrimmed(hintArg)
  if (hint.length === 0) return fail('invalid_intent', `${options.label} 不能为空`)
  const byId = input.storage.getCognition(hint)
  if (byId) return ok(byId)
  const all = input.storage.listCognitions().filter(cognition => cognition.status !== 'retired')
  const pool = options.allowPending === true ? all : all.filter(cognition => cognition.status === 'active')
  const exactTitle = pool.filter(cognition => cognition.title === hint)
  const matches = exactTitle.length > 0
    ? exactTitle
    : pool.filter(cognition => cognition.title.includes(hint) || cognition.body.includes(hint))
  if (matches.length === 1 && matches[0]) return ok(matches[0])
  if (matches.length > 1) {
    return fail('need_user_confirm', `${options.label}「${hint}」命中多个记忆条目，请指明具体条目`, {
      candidates: matches.map(cognition => cognition.cognitionId),
    })
  }
  return fail('need_user_confirm', `${options.label}「${hint}」未找到匹配的记忆条目`, {
    candidates: pool.map(cognition => cognition.cognitionId),
  })
}

function cognitionEventBase(input: ResolveIntentBase, cognitionId: string, reason: string, now: number): {
  cognitionId: string
  source: 'user'
  sourceRef: string | null
  reason: string
  at: number
} {
  return {
    cognitionId,
    source: 'user',
    sourceRef: input.sourceRef ?? null,
    reason,
    at: now,
  }
}

export async function resolveMemoryIntent(input: ResolveMemoryInput): Promise<GateOutcome<ResolvedCognitionPlan>> {
  const ops = input.intent.ops
  if (!Array.isArray(ops) || ops.length === 0) {
    return reject({ code: 'invalid_intent', reason: '记忆操作不能为空' })
  }
  const now = nowMs(input)
  const events: CognitionEventDraft[] = []
  const expectedVersions: Record<string, number> = {}
  const operations: ResolvedCognitionOperation[] = []
  const reasons: string[] = []

  for (const op of ops) {
    if (op.action === 'upsert') {
      const title = asTrimmed(op.title)
      const body = asTrimmed(op.body)
      if (title.length === 0) return reject({ code: 'invalid_intent', reason: '记忆标题 title 不能为空' })
      if (body.length === 0) return reject({ code: 'invalid_intent', reason: '记忆正文 body 不能为空' })
      if (op.important !== undefined && typeof op.important !== 'boolean') {
        return reject({ code: 'invalid_intent', reason: 'important 必须是布尔值' })
      }
      if (op.cognitionId !== undefined && asTrimmed(op.cognitionId).length > 0) {
        const cognitionId = asTrimmed(op.cognitionId)
        const existing = input.storage.getCognition(cognitionId)
        if (existing === null) {
          return reject({ code: 'need_user_confirm', reason: `要更新的记忆 ${cognitionId} 不存在`, candidates: [cognitionId] })
        }
        if (existing.status === 'retired') {
          return reject({ code: 'invalid_intent', reason: `记忆 ${cognitionId} 已退役，不能更新` })
        }
        const scopeRes = asTrimmed(op.scopeHint).length > 0 ? resolveScopeHint(input, op.scopeHint) : ok(existing.scope)
        if (!scopeRes.ok) return scopeRes.reject
        const scope = scopeRes.value
        let kind: CognitionKind = existing.kind
        if (op.kind !== undefined) {
          if (!isCognitionKind(op.kind)) return reject({ code: 'invalid_intent', reason: `非法记忆 kind ${String(op.kind)}` })
          kind = op.kind
        }
        const important = op.important !== undefined ? op.important : existing.important
        const reasonText = asTrimmed(op.reason)
        const reason = reasonText.length > 0 ? reasonText : '用户更新长期记忆'
        const patch: { title: string; body: string; scope: CognitionScope; kind: CognitionKind; important: boolean } = {
          title,
          body,
          scope,
          kind,
          important,
        }
        events.push({
          ...cognitionEventBase(input, cognitionId, reason, now),
          type: 'cognition.updated',
          payload: { patch },
        })
        expectedVersions[cognitionId] = existing.version
        operations.push({ action: 'upsert', cognitionIds: [cognitionId], scope })
        reasons.push(reason)
        continue
      }
      const scopeRes = resolveScopeHint(input, op.scopeHint)
      if (!scopeRes.ok) return scopeRes.reject
      const scope = scopeRes.value
      let kind: CognitionKind = 'fact'
      if (op.kind !== undefined) {
        if (!isCognitionKind(op.kind)) return reject({ code: 'invalid_intent', reason: `非法记忆 kind ${String(op.kind)}` })
        kind = op.kind
      }
      const important = op.important === true
      const duplicates = input.storage.listCognitions().filter(cognition =>
        cognition.status === 'active' && cognition.scope === scope && (cognition.title === title || cognition.body === body)
      )
      let replaceTarget: Cognition | null = null
      if (op.replacesHint !== undefined && asTrimmed(op.replacesHint).length > 0) {
        const targetRes = resolveCognitionByHint(input, op.replacesHint, { label: 'replacesHint', allowPending: true })
        if (!targetRes.ok) return targetRes.reject
        replaceTarget = targetRes.value
        if (replaceTarget.status === 'retired') {
          return reject({ code: 'invalid_intent', reason: `replacesHint 指向的记忆 ${replaceTarget.cognitionId} 已退役` })
        }
      }
      const blocking = duplicates.filter(cognition => replaceTarget === null || cognition.cognitionId !== replaceTarget.cognitionId)
      if (blocking.length > 0) {
        return reject({
          code: 'need_user_confirm',
          reason: `同 scope 已存在相同标题或内容的 active 记忆，请改用 cognitionId 更新、merge 合并或显式 replacesHint 替换`,
          candidates: blocking.map(cognition => cognition.cognitionId),
        })
      }
      const cognitionId = allocateId(input, 'C', cognitionExists(input.storage))
      const reasonText = asTrimmed(op.reason)
      const reason = reasonText.length > 0 ? reasonText : '用户写入长期记忆'
      events.push({
        ...cognitionEventBase(input, cognitionId, reason, now),
        type: 'cognition.created',
        payload: { scope, kind, status: 'active', important, title, body },
      })
      expectedVersions[cognitionId] = 0
      const ids = [cognitionId]
      if (replaceTarget !== null) {
        if (expectedVersions[replaceTarget.cognitionId] === undefined) {
          expectedVersions[replaceTarget.cognitionId] = replaceTarget.version
        }
        events.push({
          ...cognitionEventBase(input, replaceTarget.cognitionId, reason, now),
          type: 'cognition.retired',
          payload: { replacedBy: cognitionId },
        })
        ids.push(replaceTarget.cognitionId)
      }
      operations.push({ action: 'upsert', cognitionIds: ids, scope })
      reasons.push(reason)
      continue
    }
    if (op.action === 'merge') {
      const mergedFromIds = Array.isArray(op.mergedFromIds) ? [...op.mergedFromIds] : []
      if (mergedFromIds.length === 0) return reject({ code: 'invalid_intent', reason: 'merge 必须提供非空 mergedFromIds' })
      if (new Set(mergedFromIds).size !== mergedFromIds.length) return reject({ code: 'invalid_intent', reason: 'mergedFromIds 不能包含重复项' })
      const title = asTrimmed(op.title)
      const body = asTrimmed(op.body)
      if (title.length === 0) return reject({ code: 'invalid_intent', reason: '合并后的记忆标题不能为空' })
      if (body.length === 0) return reject({ code: 'invalid_intent', reason: '合并后的记忆正文不能为空' })
      if (op.important !== undefined && typeof op.important !== 'boolean') {
        return reject({ code: 'invalid_intent', reason: 'important 必须是布尔值' })
      }
      const sources: Cognition[] = []
      for (const sourceId of mergedFromIds) {
        const source = input.storage.getCognition(sourceId)
        if (source === null) {
          return reject({ code: 'need_user_confirm', reason: `merge 来源记忆 ${sourceId} 不存在`, candidates: [sourceId] })
        }
        if (source.status === 'retired') {
          return reject({ code: 'invalid_intent', reason: `merge 来源记忆 ${sourceId} 已退役` })
        }
        sources.push(source)
      }
      const reasonText = asTrimmed(op.reason)
      const reason = reasonText.length > 0 ? reasonText : '用户合并长期记忆'
      let targetId: string
      let targetExisting: Cognition | null = null
      const requestedTargetId = asTrimmed(op.cognitionId)
      if (requestedTargetId.length > 0) {
        const target = input.storage.getCognition(requestedTargetId)
        if (target === null) {
          return reject({ code: 'need_user_confirm', reason: `merge 目标记忆 ${requestedTargetId} 不存在`, candidates: [requestedTargetId] })
        }
        if (target.status === 'retired') return reject({ code: 'invalid_intent', reason: `merge 目标记忆 ${requestedTargetId} 已退役` })
        if (mergedFromIds.includes(requestedTargetId)) return reject({ code: 'invalid_intent', reason: 'merge 目标不能同时作为合并来源' })
        targetId = requestedTargetId
        targetExisting = target
      } else {
        targetId = allocateId(input, 'C', cognitionExists(input.storage))
      }
      const scopeRes = asTrimmed(op.scopeHint).length > 0
        ? resolveScopeHint(input, op.scopeHint)
        : ok(targetExisting?.scope ?? (sources.every(source => source.scope === sources[0]?.scope) && sources[0] ? sources[0].scope : 'global'))
      if (!scopeRes.ok) return scopeRes.reject
      const scope = scopeRes.value
      let kind: CognitionKind = targetExisting?.kind ?? (sources.every(source => source.kind === sources[0]?.kind) && sources[0] ? sources[0].kind : 'fact')
      if (op.kind !== undefined) {
        if (!isCognitionKind(op.kind)) return reject({ code: 'invalid_intent', reason: `非法记忆 kind ${String(op.kind)}` })
        kind = op.kind
      }
      const important = op.important !== undefined ? op.important : (targetExisting ? targetExisting.important : false)
      if (targetExisting !== null) {
        events.push({
          ...cognitionEventBase(input, targetId, reason, now),
          type: 'cognition.merged',
          payload: { mergedFromIds, title, body, scope, kind, important },
        })
        expectedVersions[targetId] = targetExisting.version
      } else {
        events.push({
          ...cognitionEventBase(input, targetId, reason, now),
          type: 'cognition.created',
          payload: { scope, kind, status: 'active', important, title, body },
        })
        events.push({
          ...cognitionEventBase(input, targetId, reason, now),
          type: 'cognition.merged',
          payload: { mergedFromIds, title, body, scope, kind, important },
        })
        expectedVersions[targetId] = 0
      }
      for (const source of sources) {
        expectedVersions[source.cognitionId] = source.version
        events.push({
          ...cognitionEventBase(input, source.cognitionId, reason, now),
          type: 'cognition.retired',
          payload: { replacedBy: targetId },
        })
      }
      operations.push({ action: 'merge', cognitionIds: [targetId, ...mergedFromIds], scope })
      reasons.push(reason)
      continue
    }
    if (op.action === 'approve_draft') {
      const targetRes = resolveCognitionByHint(input, op.targetHint, { label: 'targetHint', allowPending: true })
      if (!targetRes.ok) return targetRes.reject
      const target = targetRes.value
      if (target.status !== 'pending_review') {
        return reject({ code: 'invalid_intent', reason: `记忆 ${target.cognitionId} 当前状态为 ${target.status}，不是待审草稿` })
      }
      if (op.important !== undefined && typeof op.important !== 'boolean') {
        return reject({ code: 'invalid_intent', reason: 'important 必须是布尔值' })
      }
      const patch: { title?: string; body?: string; important?: boolean } = {}
      if (op.editedTitle !== undefined) {
        const editedTitle = asTrimmed(op.editedTitle)
        if (editedTitle.length === 0) return reject({ code: 'invalid_intent', reason: 'editedTitle 不能为空字符串' })
        patch.title = editedTitle
      }
      if (op.editedBody !== undefined) {
        const editedBody = asTrimmed(op.editedBody)
        if (editedBody.length === 0) return reject({ code: 'invalid_intent', reason: 'editedBody 不能为空字符串' })
        patch.body = editedBody
      }
      if (op.important !== undefined) patch.important = op.important
      const reasonText = asTrimmed(op.reason)
      const reason = reasonText.length > 0 ? reasonText : '用户审核通过反思草稿'
      events.push({
        ...cognitionEventBase(input, target.cognitionId, reason, now),
        type: 'cognition.approved',
        payload: { patch },
      })
      expectedVersions[target.cognitionId] = target.version
      operations.push({ action: 'approve_draft', cognitionIds: [target.cognitionId], scope: target.scope })
      reasons.push(reason)
      continue
    }
    if (op.action === 'retire') {
      const targetRes = resolveCognitionByHint(input, op.targetHint, { label: 'targetHint', allowPending: true })
      if (!targetRes.ok) return targetRes.reject
      const target = targetRes.value
      if (target.status === 'retired') return reject({ code: 'invalid_intent', reason: `记忆 ${target.cognitionId} 已退役` })
      const reasonText = asTrimmed(op.reason)
      const reason = reasonText.length > 0 ? reasonText : '用户废弃长期记忆'
      events.push({
        ...cognitionEventBase(input, target.cognitionId, reason, now),
        type: 'cognition.retired',
        payload: { replacedBy: null },
      })
      expectedVersions[target.cognitionId] = target.version
      operations.push({ action: 'retire', cognitionIds: [target.cognitionId], scope: target.scope })
      reasons.push(reason)
      continue
    }
    return reject({ code: 'invalid_intent', reason: '未知记忆操作' })
  }

  const uniqueReasons = [...new Set(reasons)]
  const plan: ResolvedCognitionPlan = {
    ...emptyPreconditions(),
    expectedCognitionVersions: { ...expectedVersions },
    cognitionEvents: events,
    executorTagUpdates: [],
    expectedVersions: { ...expectedVersions },
    source: 'user',
    reason: uniqueReasons.length > 0 ? uniqueReasons.join('；') : '用户长期记忆维护',
    summary: null,
    operations,
  }
  return approve(plan)
}

// ---------------------------------------------------------------------------
// ria_chat_session
// ---------------------------------------------------------------------------

function resolveSessionExecutor(input: ResolveSessionInput, targetArg: string): Resolution<Executor> {
  const target = asTrimmed(targetArg)
  if (target.length === 0) return fail('invalid_intent', 'ria_chat_session 必须提供目标会话 target')
  const byId = input.storage.getExecutor(target)
  if (byId) return ok(byId)
  const matches = input.storage.listExecutors().filter(executor => executor.title === target)
  if (matches.length === 1 && matches[0]) return ok(matches[0])
  if (matches.length > 1) {
    return fail('need_user_confirm', `会话 target「${target}」命中多个执行者，请指明具体会话`, {
      candidates: matches.map(executor => executor.executorId),
    })
  }
  return fail('need_user_confirm', `未找到目标会话「${target}」`, {
    candidates: input.storage.listExecutors().map(executor => executor.executorId),
    question: '请指明要配置的执行者会话（ID 或标题）',
  })
}

export async function resolveSessionIntent(input: ResolveSessionInput): Promise<GateOutcome<ResolvedSessionBatch>> {
  const ops = input.intent.ops
  if (!Array.isArray(ops) || ops.length === 0) {
    return reject({ code: 'invalid_intent', reason: '会话运维操作不能为空' })
  }
  const now = nowMs(input)
  const resolvedOps: ResolvedSessionOp[] = []
  const preconditions = emptyPreconditions()
  const seenExecutors = new Set<string>()
  void now

  for (const op of ops) {
    if (op.action !== 'update' && op.action !== 'compact' && op.action !== 'archive') {
      return reject({ code: 'invalid_intent', reason: `未知会话运维操作 ${String(op.action)}` })
    }
    if (asTrimmed(op.preset).length > 0 || asTrimmed(op.presetHint).length > 0) {
      return reject({
        code: 'need_user_confirm',
        reason: 'DSH 暂不支持更改已有会话的 Agent preset；请改用 ria_chat_scope(create_executor, preset=...) 在同工作区新建带目标 preset 的专用执行者',
        options: ['在同工作区新建带目标 preset 的执行者', '保持当前会话 preset 不变'],
      })
    }
    const targetRes = resolveSessionExecutor(input, op.target)
    if (!targetRes.ok) return targetRes.reject
    const executor = targetRes.value
    if (seenExecutors.has(executor.executorId)) {
      return reject({ code: 'invalid_intent', reason: `同一会话 ${executor.executorId} 在同一批中只能执行一项运维操作` })
    }
    seenExecutors.add(executor.executorId)
    const driver = input.env.getDriver(executor.driverId)
    if (!driver) {
      return reject({ code: 'need_user_confirm', reason: `会话 ${executor.executorId} 的驱动 ${executor.driverId} 未注册`, candidates: [executor.driverId] })
    }
    let title: string | null = null
    let model: ModelRef | null = null
    let sandboxMode: SandboxMode | null = null
    let permission: string | null = null
    if (op.action === 'update') {
      if (op.title !== undefined) {
        const trimmed = op.title.trim()
        if (trimmed.length === 0) return reject({ code: 'invalid_intent', reason: '会话 title 不能为空' })
        title = trimmed
      }
      if (op.modelHint !== undefined || op.model !== undefined) {
        const modelRes = await resolveModelChoice(input, driver, op.model, op.modelHint)
        if (!modelRes.ok) return modelRes.reject
        model = modelRes.value
      }
      if (op.sandboxMode !== undefined) {
        if (!isSandboxMode(op.sandboxMode)) return reject({ code: 'invalid_intent', reason: `非法沙箱模式 ${String(op.sandboxMode)}` })
        const support = sandboxSupportIssue(driver, op.sandboxMode)
        if (!support.ok) return support.reject
        sandboxMode = op.sandboxMode
      }
      if (op.permission !== undefined) {
        const trimmed = asTrimmed(op.permission)
        if (trimmed.length === 0) return reject({ code: 'invalid_intent', reason: 'permission 不能为空字符串' })
        permission = trimmed
      }
      if (title === null && model === null && sandboxMode === null && permission === null) {
        return reject({ code: 'invalid_intent', reason: 'update 操作未提供任何可修改字段（title/model/sandboxMode/permission）' })
      }
    } else {
      if (op.title !== undefined || op.model !== undefined || op.modelHint !== undefined || op.sandboxMode !== undefined || op.permission !== undefined) {
        return reject({ code: 'invalid_intent', reason: `${op.action} 操作不接受 title/model/sandboxMode/permission 字段` })
      }
    }
    const highRisk = (op.action === 'update' && (sandboxMode !== null || permission !== null))
      || (op.action === 'archive' && executor.createdBy === 'user')
    if (highRisk && input.settings.allowHighRiskSessionOps !== true) {
      return reject({
        code: 'need_user_confirm',
        reason: op.action === 'archive'
          ? '归档用户原生会话属于高风险会话运维，请先在设置页开启 settings.allowHighRiskSessionOps'
          : '变更既有会话 sandboxMode / permission 属于高风险会话运维，请先在页开启 settings.allowHighRiskSessionOps',
        options: ['先在设置页开启高风险会话运维授权', '取消高风险操作'],
      })
    }
    const supports = driver.supportsSessionOps
    if (op.action === 'update' && supports?.updateSession === false) {
      return reject({ code: 'need_user_confirm', reason: `驱动 ${executor.driverId} 不支持会话配置更新` })
    }
    if (op.action === 'compact' && supports?.compact === false) {
      return reject({ code: 'need_user_confirm', reason: `驱动 ${executor.driverId} 不支持会话压缩` })
    }
    if (op.action === 'archive' && supports?.archive === false) {
      return reject({ code: 'need_user_confirm', reason: `驱动 ${executor.driverId} 不支持会话归档` })
    }
    const planIdRaw = asTrimmed(op.planId)
    const planId = planIdRaw.length > 0 ? planIdRaw : null
    if (planId !== null) {
      const plan = input.storage.getPlan(planId)
      if (plan === null || plan.status !== 'active') {
        return reject({ code: 'invalid_intent', reason: `关联计划 ${planId} 不存在或不是 active 计划` })
      }
      if (!input.snapshot.isHumanTurn) {
        const executable = plan.trigger == null || plan.trigger.firedAt != null
        if (!executable) return reject({ code: 'invalid_intent', reason: `计划 ${planId} 触发器尚未点火，禁止系统回调执行会话运维` })
        if (!hasId(input.snapshot.activeTurnWakePlanIds, planId)) {
          return reject({ code: 'invalid_intent', reason: `计划 ${planId} 不是本回合因果唤醒源，禁止系统回调执行会话运维` })
        }
      }
    } else if (!input.snapshot.isHumanTurn) {
      return reject({ code: 'invalid_intent', reason: '系统回调回合执行会话运维必须关联命中的 active Plan（planId）' })
    }
    const openTicketIds = sortIds(input.storage.listOpenTicketsForExecutor(executor.executorId).map(ticket => ticket.ticketId))
    const runningTicketIds = sortIds(input.storage.listRunningTicketsForExecutor(executor.executorId).map(ticket => ticket.ticketId))
    const titleOnly = op.action === 'update' && title !== null && model === null && sandboxMode === null && permission === null
    const requiresIdle = !titleOnly
    const reasonText = asTrimmed(op.reason)
    const reason = reasonText.length > 0
      ? reasonText
      : (op.action === 'update' ? '用户调整会话配置' : (op.action === 'compact' ? '用户触发上下文压缩' : '用户归档会话'))
    resolvedOps.push({
      ...clonePreconditions({ ...emptyPreconditions(), expectedExecutorSnapshots: new Map([[executor.executorId, expectedExecutorSnapshot(executor)]]) }),
      action: op.action,
      executorId: executor.executorId,
      driverId: executor.driverId,
      cwd: normalizeLocator(executor.driverId, executor.cwd),
      title,
      model,
      sandboxMode,
      permission,
      planId,
      reason,
      highRisk,
      requiresIdle,
      openTicketIds,
      runningTicketIds,
    })
  }

  for (const op of resolvedOps) mergePreconditions(preconditions, op)
  const batch: ResolvedSessionBatch = { ...clonePreconditions(preconditions), ops: resolvedOps }
  return approve(batch)
}

// ---------------------------------------------------------------------------
// Unified dispatcher
// ---------------------------------------------------------------------------

const trackedEvidenceByPlan = new WeakMap<object, EvidenceTargets>()

function isPreconditionPlan(plan: ResolvedToolPlan): plan is ResolvedPreconditions & ResolvedToolPlan {
  return 'expectedTicketVersions' in plan
}

export async function resolveIntent(input: ResolveIntentInput): Promise<GateOutcome<ResolvedToolPlan>> {
  if (input.intent.tool === 'ria_chat_query') {
    return resolveQueryIntent({ ...input, intent: input.intent })
  }
  // Every resolver reads through the tracking wrapper: point lookups become
  // preconditions automatically and feed semantic-gate evidence targets.
  const tracked = new TrackedReadonlyStorage(input.storage)
  const base: ResolveIntentInput = { ...input, storage: tracked }
  let outcome: GateOutcome<ResolvedToolPlan>
  switch (base.intent.tool) {
    case 'ria_chat_scope':
      outcome = await resolveScopeIntent({ ...base, intent: base.intent })
      break
    case 'ria_chat_plan':
      outcome = await resolvePlanIntent({ ...base, intent: base.intent })
      break
    case 'ria_chat_tickets':
      outcome = await resolveTicketsIntent({ ...base, intent: base.intent })
      break
    case 'ria_chat_stop':
      outcome = await resolveStopIntent({ ...base, intent: base.intent })
      break
    case 'ria_chat_forward':
      outcome = await resolveForwardIntent({ ...base, intent: base.intent })
      break
    case 'ria_chat_respond':
      outcome = await resolveRespondIntent({ ...base, intent: base.intent })
      break
    case 'ria_chat_memory':
      outcome = await resolveMemoryIntent({ ...base, intent: base.intent })
      break
    case 'ria_chat_session':
      outcome = await resolveSessionIntent({ ...base, intent: base.intent })
      break
    case 'ria_chat_query':
      outcome = await resolveQueryIntent({ ...base, intent: base.intent })
      break
  }
  if (!outcome.ok) return outcome
  if (isPreconditionPlan(outcome.resolvedPlan)) {
    // Auto-tracked reads form the base; explicit resolver preconditions always win.
    const merged = tracked.toPreconditions()
    mergePreconditions(merged, outcome.resolvedPlan)
    Object.assign(outcome.resolvedPlan, merged)
  }
  trackedEvidenceByPlan.set(outcome.resolvedPlan, tracked.toEvidenceTargets())
  return outcome
}

// ---------------------------------------------------------------------------
// Semantic Gate evidence and gateIntent orchestration
// ---------------------------------------------------------------------------

function semanticTicket(ticket: Ticket): SemanticTicketSummary {
  return {
    ticketId: ticket.ticketId,
    topicId: ticket.topicId,
    status: ticket.status,
    goal: ticket.goal,
    acceptance: ticket.acceptance,
    latestReply: ticket.latestReply,
    resolution: ticket.resolution,
    blockerCode: ticket.blockerCode,
    blockerMessage: ticket.blockerMessage,
    planId: ticket.planId,
    planNotes: ticket.planNotes,
    workspaceCwd: ticket.workspaceCwd,
    driverId: ticket.driverId,
    accessMode: ticket.accessMode,
    origin: ticket.origin,
    version: ticket.version,
    updatedAt: ticket.updatedAt,
  }
}

function semanticExecutor(executor: Executor): SemanticExecutorSummary {
  return {
    executorId: executor.executorId,
    driverId: executor.driverId,
    title: executor.title,
    cwd: executor.cwd,
    mode: executor.mode,
    sandboxMode: executor.sandboxMode,
    permissionPreset: executor.permissionPreset,
    createdBy: executor.createdBy,
    posTags: [...executor.posTags],
    negTags: [...executor.negTags],
    tags: [...executor.tags],
    archived: executor.archived,
    model: executor.model ?? null,
  }
}

function semanticRule(cognition: Cognition): SemanticRuleSummary {
  return {
    cognitionId: cognition.cognitionId,
    scope: cognition.scope,
    kind: cognition.kind,
    status: cognition.status,
    important: cognition.important,
    title: cognition.title,
    body: cognition.body,
  }
}

function collectEvidenceTargets(input: ResolveIntentBase, intent: ChatToolIntent, plan: ResolvedToolPlan): EvidenceTargets {
  const tracked = trackedEvidenceByPlan.get(plan)
  const targets: EvidenceTargets = {
    ticketIds: new Set<string>(tracked?.ticketIds ?? []),
    executorIds: new Set<string>(tracked?.executorIds ?? []),
    planIds: new Set<string>(tracked?.planIds ?? []),
    workspaceIds: new Set<string>(tracked?.workspaceIds ?? []),
  }
  switch (intent.tool) {
    case 'ria_chat_scope': {
      const resolved = plan as ResolvedScopePlan
      for (const workspaceId of resolved.touchedWorkspaceIds) targets.workspaceIds.add(workspaceId)
      for (const workspace of resolved.newWorkspaces) targets.workspaceIds.add(workspace.workspaceId)
      for (const change of resolved.sessionChanges) targets.executorIds.add(change.executorId)
      break
    }
    case 'ria_chat_plan': {
      const resolved = plan as ResolvedPlanBatch
      for (const op of resolved.ops) {
        targets.planIds.add(op.planId)
        for (const ticketId of op.inFlightTicketIds) targets.ticketIds.add(ticketId)
      }
      for (const ticketId of resolved.inFlightTicketIds) targets.ticketIds.add(ticketId)
      break
    }
    case 'ria_chat_tickets': {
      const resolved = plan as ResolvedBatchPlan
      for (const action of resolved.actions) {
        targets.ticketIds.add(action.ticketId)
        if (action.type === 'steer') targets.executorIds.add(action.targetExecutorId)
        if (action.type === 'update') {
          if (action.patch.preferredExecutorId) targets.executorIds.add(action.patch.preferredExecutorId)
          if (action.patch.executorId) targets.executorIds.add(action.patch.executorId)
        }
        if (action.type === 'reopen' && action.preferredExecutorId) targets.executorIds.add(action.preferredExecutorId)
      }
      for (const create of resolved.creates) {
        if (create.planId !== null) targets.planIds.add(create.planId)
        if (create.preferredExecutorId !== null) targets.executorIds.add(create.preferredExecutorId)
        if (create.ruleTargetExecutorId !== null) targets.executorIds.add(create.ruleTargetExecutorId)
        for (const followId of create.follows) targets.ticketIds.add(followId)
        if (create.workspace.kind === 'existing') targets.workspaceIds.add(create.workspace.workspaceId)
        else targets.workspaceIds.add(create.workspace.workspaceId)
      }
      for (const workspace of resolved.newWorkspaces) targets.workspaceIds.add(workspace.workspaceId)
      break
    }
    case 'ria_chat_stop': {
      const resolved = plan as ResolvedStopPlan
      for (const ticketId of resolved.targetTicketIds) targets.ticketIds.add(ticketId)
      for (const executorId of resolved.abortSessionIds) targets.executorIds.add(executorId)
      for (const planId of resolved.pausePlanIds) targets.planIds.add(planId)
      for (const planId of resolved.armedPlanIds) targets.planIds.add(planId)
      if (resolved.targetWorkspace?.workspaceId) targets.workspaceIds.add(resolved.targetWorkspace.workspaceId)
      break
    }
    case 'ria_chat_forward': {
      const resolved = plan as ResolvedForwardPlan
      targets.executorIds.add(resolved.executorId)
      break
    }
    case 'ria_chat_respond': {
      const resolved = plan as ResolvedRespondPlan
      for (const response of resolved.responses) {
        if (response.ticketId !== null) targets.ticketIds.add(response.ticketId)
        targets.executorIds.add(response.executorId)
      }
      break
    }
    case 'ria_chat_session': {
      const resolved = plan as ResolvedSessionBatch
      for (const op of resolved.ops) {
        targets.executorIds.add(op.executorId)
        if (op.planId !== null) targets.planIds.add(op.planId)
      }
      break
    }
    case 'ria_chat_memory': {
      const resolved = plan as ResolvedCognitionPlan
      for (const operation of resolved.operations) {
        if (operation.scope?.startsWith('project:')) targets.workspaceIds.add(operation.scope.slice('project:'.length))
      }
      break
    }
    case 'ria_chat_query':
    default:
      break
  }
  for (const ticketId of targets.ticketIds) {
    const ticket = input.storage.getTicket(ticketId)
    if (!ticket) continue
    const workspace = input.storage.getWorkspaceByLocator(ticket.driverId, ticket.workspaceCwd)
    if (workspace) targets.workspaceIds.add(workspace.workspaceId)
    if (ticket.planId !== null) targets.planIds.add(ticket.planId)
  }
  for (const executorId of targets.executorIds) {
    const executor = input.storage.getExecutor(executorId)
    if (!executor) continue
    const workspace = input.storage.getWorkspaceByLocator(executor.driverId, executor.cwd)
    if (workspace) targets.workspaceIds.add(workspace.workspaceId)
  }
  return targets
}

function buildSemanticGateEvidence(input: ResolveIntentBase, intent: ChatToolIntent, plan: ResolvedToolPlan): SemanticGateEvidence {
  const targets = collectEvidenceTargets(input, intent, plan)
  const targetTickets = sortIds(targets.ticketIds)
    .map(ticketId => input.storage.getTicket(ticketId))
    .filter((ticket): ticket is Ticket => ticket !== null)
    .map(semanticTicket)
  const targetExecutors = sortIds(targets.executorIds)
    .map(executorId => input.storage.getExecutor(executorId))
    .filter((executor): executor is Executor => executor !== null)
    .map(semanticExecutor)
  const relevantPlans = sortIds(targets.planIds)
    .map(planId => input.storage.getPlan(planId))
    .filter((item): item is PlanItem => item !== null)
  const relevantScopes = new Set<CognitionScope>(['global', 'user'])
  for (const workspaceId of targets.workspaceIds) relevantScopes.add(`project:${workspaceId}`)
  const relevantRules = input.storage.listCognitions()
    .filter(cognition => cognition.status === 'active' && relevantScopes.has(cognition.scope))
    .sort((a, b) => a.cognitionId.localeCompare(b.cognitionId))
    .map(semanticRule)
  const activeTopics = input.storage.listTopics()
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt || a.topicId.localeCompare(b.topicId))
    .slice(0, 8)
    .map(topic => ({ topicId: topic.topicId, title: topic.title, updatedAt: topic.updatedAt }))
  const recentTickets = input.storage.listTickets()
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt || a.ticketId.localeCompare(b.ticketId))
    .slice(0, 12)
    .map(semanticTicket)
  return {
    recentUserMessages: [...input.snapshot.messages],
    recentAssistantMessages: [...(input.snapshot.recentAssistantMessages ?? [])],
    resolvedOptionReply: resolvePreviousOptionReply(input.snapshot),
    resolvedConfirmationReply: resolveConfirmationReply(input.snapshot),
    pendingConfirmation: activePendingConfirmation(input.snapshot),
    currentTurnHumanMessages: currentTurnHumanMessages(input.snapshot),
    activeTopics,
    recentTickets,
    targetTickets,
    targetExecutors,
    relevantPlans,
    relevantRules,
    activeTurnWakePlanIds: idList(input.snapshot.activeTurnWakePlanIds),
    activeTurnWakeTicketIds: idList(input.snapshot.activeTurnWakeTicketIds),
    usedContextAssistTicketIds: idList(input.snapshot.usedContextAssistTicketIds),
    isScheduleTurn: input.snapshot.isScheduleTurn === true,
    isScheduleChange: input.snapshot.isScheduleChange === true,
  }
}

export async function gateIntent(input: GateAndResolveInput): Promise<GateOutcome<ResolvedToolPlan>> {
  const pre = evaluateHardGate({
    intent: input.intent,
    snapshot: input.snapshot,
    settings: input.settings,
    storage: input.storage,
    env: input.env,
  })
  if (pre.kind === 'reject') return pre.reject
  const resolvedOutcome = await resolveIntent(input)
  if (!resolvedOutcome.ok) return resolvedOutcome
  const resolved = resolvedOutcome.resolvedPlan
  const post = evaluateHardGate({
    intent: input.intent,
    snapshot: input.snapshot,
    settings: input.settings,
    storage: input.storage,
    env: input.env,
    resolved,
  })
  if (post.kind === 'approve') return approve(resolved)
  if (post.kind === 'reject') return post.reject
  const semanticGate = input.semanticGate
  if (!semanticGate) {
    return reject({ code: 'need_user_confirm', reason: '语义 Gate 不可用，按 Fail-closed 拒绝该写操作' })
  }
  const evidence = buildSemanticGateEvidence(input, input.intent, resolved)
  let rawDecision: unknown
  try {
    rawDecision = await semanticGate.review({
      tool: input.intent.tool,
      intent: input.intent,
      resolvedPlan: resolved,
      snapshot: input.snapshot,
      settings: input.settings,
      evidence,
    })
  } catch (error) {
    return reject({
      code: 'need_user_confirm',
      reason: `语义 Gate 调用失败，未执行任何操作：${error instanceof Error ? error.message : String(error)}`,
    })
  }
  const decision = normalizeSemanticGateDecision(rawDecision)
  if (decision.decision === 'approve') return approve(resolved)
  const rejected = semanticGateReject(decision)
  if (rejected.code === 'need_user_confirm') {
    const drafts = collectNewWorkspaceConfirmationDrafts(input.intent, resolved, input.snapshot)
    if (drafts.length > 0) rejected.pendingWorkspaceDrafts = drafts
  }
  return rejected
}

export function toolNameOf(intent: ChatToolIntent): ChatToolName {
  return intent.tool
}
