import type { ExecutorCapabilities } from '../../executor/types.ts'
import { normalizeCwd } from '../../storage/rules.ts'
import type { AttachmentRef, AttemptRecord, DispatchSpec, Executor } from '../../storage/types.ts'
import type { P6Selection, P6SelectionInput, P6ProbeState } from '../runtime/ports.ts'

export interface ResolveExecutorTicket {
  driverId: string
  workspaceCwd: string
  accessMode: 'read' | 'write'
  attachments?: readonly AttachmentRef[]
  dispatchSpec?: DispatchSpec | null
  preferredExecutorId?: string | null
  attempts?: readonly AttemptRecord[]
}

export interface ResolveExecutorSnapshot {
  executors: readonly Executor[]
  capabilitiesByDriver: Readonly<Record<string, ExecutorCapabilities>>
  mode?: 'create' | 'update' | 'reopen'
  forceReselect?: boolean
  ruleTargetExecutorId?: string | null
  excludedExecutorIds?: readonly string[]
  hasProjectDispatchRules?: boolean
  probes?: Readonly<Record<string, P6ProbeState>>
}

export interface ResolveExecutorDeps {
  selectP6?: (input: P6SelectionInput) => Promise<P6Selection>
}

export type ResolveExecutorDecision =
  | { kind: 'dispatch'; executorId: string; reason: 'reuse' | 'preferred' | 'rule' | 'only' | 'p6' }
  | { kind: 'create'; driverId: string; spec?: DispatchSpec | null; reason: 'dispatch_spec' | 'empty_pool' | 'p6' }
  | { kind: 'ask'; reason: string; code: 'need_user_confirm' | 'choose_executor'; candidates?: string[] }

function hasImageAttachment(ticket: ResolveExecutorTicket): boolean {
  return (ticket.attachments ?? []).some(item => item.mime.startsWith('image/'))
}

function capsFor(snapshot: ResolveExecutorSnapshot, driverId: string): ExecutorCapabilities | undefined {
  return snapshot.capabilitiesByDriver[driverId]
}

function imagesSupported(snapshot: ResolveExecutorSnapshot, executor: Executor): boolean {
  return capsFor(snapshot, executor.driverId)?.supportsImages ?? false
}

function exactLocator(ticket: ResolveExecutorTicket, executor: Executor): boolean {
  if (executor.driverId !== ticket.driverId) return false
  try {
    return normalizeCwd(executor.driverId, executor.cwd) === normalizeCwd(ticket.driverId, ticket.workspaceCwd)
  } catch {
    return false
  }
}

function explicitCompatible(
  ticket: ResolveExecutorTicket,
  executor: Executor,
  snapshot: ResolveExecutorSnapshot,
  excluded: ReadonlySet<string>,
): boolean {
  if (excluded.has(executor.executorId)) return false
  if (executor.mode === 'unfollowed' || executor.archived) return false
  if (!exactLocator(ticket, executor)) return false
  if (ticket.accessMode === 'write' && executor.sandboxMode === 'read-only') return false
  if (hasImageAttachment(ticket) && !imagesSupported(snapshot, executor)) return false
  return true
}

function autoPoolCompatible(
  ticket: ResolveExecutorTicket,
  executor: Executor,
  snapshot: ResolveExecutorSnapshot,
  excluded: ReadonlySet<string>,
): boolean {
  return executor.mode === 'dispatch' && explicitCompatible(ticket, executor, snapshot, excluded)
}

function probeIsAvailable(snapshot: ResolveExecutorSnapshot, executor: Executor): boolean {
  const probe = snapshot.probes?.[executor.executorId]
  return probe !== 'unreachable' && probe !== 'archived'
}

function asAsk(reason: string, candidates?: string[]): ResolveExecutorDecision {
  return { kind: 'ask', reason, code: 'need_user_confirm', candidates }
}

async function runP6(
  ticket: ResolveExecutorTicket,
  snapshot: ResolveExecutorSnapshot,
  deps: ResolveExecutorDeps,
  candidates: readonly Executor[],
  excluded: ReadonlySet<string>,
): Promise<ResolveExecutorDecision> {
  const input: P6SelectionInput = {
    ticket: {
      driverId: ticket.driverId,
      workspaceCwd: ticket.workspaceCwd,
      accessMode: ticket.accessMode,
      attachments: ticket.attachments,
    },
    driverId: ticket.driverId,
    candidates,
    excludedExecutorIds: [...excluded],
    probes: snapshot.probes ?? {},
    hasProjectDispatchRules: snapshot.hasProjectDispatchRules ?? false,
    accessMode: ticket.accessMode,
    hasImages: hasImageAttachment(ticket),
  }
  if (!deps.selectP6) {
    return { kind: 'ask', reason: 'multiple candidates require user confirmation', code: 'choose_executor', candidates: candidates.map(candidate => candidate.executorId) }
  }
  let selection: P6Selection
  try {
    selection = await deps.selectP6(input)
  } catch (error) {
    return { kind: 'ask', reason: `executor selection failed: ${error instanceof Error ? error.message : String(error)}`, code: 'choose_executor' }
  }
  if (selection.kind === 'dispatch') {
    const chosen = candidates.find(executor => executor.executorId === selection.executorId)
    if (!chosen || !autoPoolCompatible(ticket, chosen, snapshot, excluded) || !probeIsAvailable(snapshot, chosen)) {
      return { kind: 'ask', reason: 'selected executor is not compatible with this ticket', code: 'choose_executor' }
    }
    return { kind: 'dispatch', executorId: chosen.executorId, reason: 'p6' }
  }
  if (selection.kind === 'create') {
    if (selection.driverId !== ticket.driverId) {
      return {
        kind: 'ask',
        reason: `selected driver (${selection.driverId}) does not match the ticket driver (${ticket.driverId})`,
        code: 'choose_executor',
        candidates: candidates.map(candidate => candidate.executorId),
      }
    }
    if (hasImageAttachment(ticket) && capsFor(snapshot, selection.driverId)?.supportsImages === false) {
      return asAsk('target driver does not support image attachments')
    }
    return { kind: 'create', driverId: selection.driverId, spec: selection.model ? { model: selection.model } : null, reason: 'p6' }
  }
  return { kind: 'ask', reason: selection.reason ?? 'executor selection requires user confirmation', code: 'choose_executor', candidates: candidates.map(candidate => candidate.executorId) }
}

/**
 * Pure deterministic Phase B executor selection. P1..P6, with explicit reuse of a
 * surviving previous executor for update/reopen before the normal funnel.
 */
export async function resolveExecutor(
  ticket: ResolveExecutorTicket,
  snapshot: ResolveExecutorSnapshot,
  deps: ResolveExecutorDeps = {},
): Promise<ResolveExecutorDecision> {
  const excluded = new Set(snapshot.excludedExecutorIds ?? [])
  const mode = snapshot.mode ?? 'create'
  const lastAttempt = ticket.attempts?.[ticket.attempts.length - 1]
  const lastExecutorId = lastAttempt?.executorId ?? null
  const preferred = ticket.preferredExecutorId ?? null
  const userRequestedChange = preferred !== null && preferred !== lastExecutorId

  if ((mode === 'update' || mode === 'reopen') && !snapshot.forceReselect && !userRequestedChange && lastExecutorId) {
    const previous = snapshot.executors.find(executor => executor.executorId === lastExecutorId)
    if (previous && explicitCompatible(ticket, previous, snapshot, excluded) && probeIsAvailable(snapshot, previous)) {
      return { kind: 'dispatch', executorId: previous.executorId, reason: 'reuse' }
    }
  }

  if (ticket.dispatchSpec != null) {
    if (hasImageAttachment(ticket) && capsFor(snapshot, ticket.driverId)?.supportsImages === false) {
      return asAsk('target driver does not support image attachments')
    }
    return { kind: 'create', driverId: ticket.driverId, spec: ticket.dispatchSpec, reason: 'dispatch_spec' }
  }

  const allowPreferred = !(mode === 'update' || mode === 'reopen') || userRequestedChange
  if (preferred !== null && allowPreferred) {
    const chosen = snapshot.executors.find(executor => executor.executorId === preferred)
    if (!chosen) return asAsk(`preferred executor not found: ${preferred}`, [preferred])
    if (excluded.has(chosen.executorId)) return asAsk(`preferred executor is excluded: ${preferred}`, [preferred])
    if (!exactLocator(ticket, chosen)) return asAsk(`preferred executor is in a different (driverId, cwd): ${preferred}`, [preferred])
    if (chosen.mode === 'unfollowed' || chosen.archived) return asAsk(`preferred executor is not managed or is archived: ${preferred}`, [preferred])
    if (ticket.accessMode === 'write' && chosen.sandboxMode === 'read-only') return asAsk(`preferred executor is read-only; cannot dispatch a write ticket: ${preferred}`, [preferred])
    if (hasImageAttachment(ticket) && !imagesSupported(snapshot, chosen)) return asAsk(`preferred executor does not support image attachments: ${preferred}`, [preferred])
    if (!probeIsAvailable(snapshot, chosen)) return asAsk(`preferred executor is unreachable or archived: ${preferred}`, [preferred])
    return { kind: 'dispatch', executorId: chosen.executorId, reason: 'preferred' }
  }

  if (snapshot.ruleTargetExecutorId) {
    const chosen = snapshot.executors.find(executor => executor.executorId === snapshot.ruleTargetExecutorId)
    if (chosen && explicitCompatible(ticket, chosen, snapshot, excluded) && probeIsAvailable(snapshot, chosen)) {
      return { kind: 'dispatch', executorId: chosen.executorId, reason: 'rule' }
    }
  }

  const rawPool = snapshot.executors.filter(executor =>
    executor.mode === 'dispatch'
    && !executor.archived
    && executor.driverId === ticket.driverId
    && exactLocator(ticket, executor)
    && probeIsAvailable(snapshot, executor)
  )
  if (rawPool.length === 0) {
    if (hasImageAttachment(ticket) && capsFor(snapshot, ticket.driverId)?.supportsImages === false) {
      return asAsk('target driver does not support image attachments')
    }
    return { kind: 'create', driverId: ticket.driverId, spec: null, reason: 'empty_pool' }
  }

  const filtered = rawPool.filter(executor => autoPoolCompatible(ticket, executor, snapshot, excluded))
  if (filtered.length === 0) {
    return asAsk(
      'all dispatch executors in this workspace are excluded or incompatible; user confirmation is required',
      rawPool.map(executor => executor.executorId),
    )
  }

  const nonDanger = filtered.filter(executor => executor.sandboxMode !== 'danger-full-access')
  if (nonDanger.length === 0) {
    return {
      kind: 'ask',
      reason: 'only temporary danger-full-access executors are available; user confirmation is required',
      code: 'need_user_confirm',
      candidates: filtered.map(executor => executor.executorId),
    }
  }
  const candidates = nonDanger

  if (candidates.length === 1) {
    const only = candidates[0]
    if (!only) return asAsk('executor selection failed')
    if (mode === 'update' || mode === 'reopen') {
      if (only.negTags.length > 0 || (snapshot.hasProjectDispatchRules ?? false)) {
        return runP6(ticket, snapshot, deps, candidates, excluded)
      }
    }
    return { kind: 'dispatch', executorId: only.executorId, reason: 'only' }
  }

  return runP6(ticket, snapshot, deps, candidates, excluded)
}
