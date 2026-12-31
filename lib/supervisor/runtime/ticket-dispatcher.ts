import type { ExecutorCapabilities, ModelRef, SessionSnapshot, TurnStopReason } from '../../executor/types.ts'
import type { ExecutorRegistry } from '../../executor/registry.ts'
import { autoRetryCount, firstLinePreview, normalizeCwd } from '../../storage/rules.ts'
import { executorCompatibilityIssue } from './executor-compat.ts'
import type { CursorAdvance } from '../../storage/storage.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type {
  AttachmentRef,
  AttemptOutcome,
  AttemptRecord,
  AttemptTrigger,
  BlockerCode,
  DispatchSpec,
  Executor,
  PendingDispatch,
  Ticket,
  TicketDispatchedPayload,
} from '../../storage/types.ts'
import { resolveExecutor } from '../judge/resolve-executor.ts'
import { buildDispatchBrief } from './brief-builder.ts'
import { inspectorSessionTitle, isLegacyInspectorSessionTitle } from '../inspector/session-title.ts'
import type { LockManager, TaskTracker } from './locks.ts'
import type { ChatOutboundPort, ClockPort, IdGeneratorPort, JudgePort } from '../ports.ts'

export interface DispatchOutcome {
  kind: 'dispatched' | 'queued' | 'blocked' | 'failed' | 'skipped' | 'waiting_upstream'
  ticket: Ticket | null
}

export interface WalDispatchInput {
  ticket: Ticket
  executor: Executor
  messageId: string
  text: string
  attachments?: AttachmentRef[]
  payload: Omit<TicketDispatchedPayload, 'executorId' | 'dispatchMessageId'>
  actor: string
  at: number
  commitSeq?: number | null
}

export type WalDispatchResult =
  | { ok: true; ticket: Ticket; messageId: string }
  | { ok: false; stage: 'dispatch' | 'commit'; error: string }

export interface ContinueInSlotInput {
  ticket: Ticket
  executor: Executor
  text: string
  trigger: Extract<AttemptTrigger, 'auto_retry' | 'reference_delivery'>
  prevOutcome: Extract<AttemptOutcome, 'transient_error' | 'reference_requested'>
  prevEndSeq?: number | null
  prevSummary?: string | null
  prevError?: string | null
  deliveredRefKeys?: string[]
  actor: string
  at: number
  commitSeq?: number | null
  attachments?: AttachmentRef[]
}

export const INSPECTOR_DSH_PRESET = 'ptc'

export interface TicketDispatcherDeps {
  storage: SupervisorStorage
  registry: ExecutorRegistry
  locks: LockManager
  tasks: TaskTracker
  judge: JudgePort
  clock: ClockPort
  ids: IdGeneratorPort
  chat: ChatOutboundPort
  /**
   * Returns Chat's current model route so newly created Inspector sessions follow Chat by default.
   * Future Settings can resolve `inspectorConfig.model ?? getChatModel()` before falling back here.
   */
  getChatModel?: () => Promise<ModelRef | null> | ModelRef | null
  hasOccupancy: (executorId: string) => boolean
  syncManagedForDriver: (driverId: string) => Promise<void>
  notifyTicket: (event: string, ticket: Ticket, reason?: string) => Promise<void>
  flushEffects?: () => Promise<void>
}

export function isTransientError(message: string | null | undefined): boolean {
  if (!message) return false
  return /(429|\b5\d\d\b|network|timeout|timed out|econn|etimedout|fetch failed|temporar|rate limit|service unavailable|max[_ -]?tokens?|token[_ -]?limit|output[_ -]?limit|context[_ -]?length)/i.test(message)
}

export function isRetryableTurnEnd(stopReason: TurnStopReason, error?: string | null, finalText?: string | null): boolean {
  if (stopReason === 'limit') return true
  if (stopReason === 'error') return isTransientError(error ?? finalText)
  return false
}

export class TicketDispatcher {
  private readonly deps: TicketDispatcherDeps

  constructor(deps: TicketDispatcherDeps) {
    this.deps = deps
  }

  private timeFor(ticket: Ticket): number {
    return Math.max(this.deps.clock.now(), ticket.updatedAt)
  }

  /**
   * Single WAL-protected dispatch primitive shared by initial dispatch, delivery retry,
   * 0ms in-slot transient/limit retry, reference delivery, and idle_without_turn_end recovery.
   *
   * Caller must hold withTicketLock(ticket.ticketId) -> withExecutorLock(executor.executorId).
   */
  async dispatchWithWal(input: WalDispatchInput): Promise<WalDispatchResult> {
    const { ticket, executor, messageId, text, attachments, actor, at } = input
    const commitSeq = input.commitSeq ?? null
    const freshBeforeWal = this.deps.storage.getTicket(ticket.ticketId)
    if (!freshBeforeWal || freshBeforeWal.version !== ticket.version || (freshBeforeWal.status !== 'open' && freshBeforeWal.status !== 'running')) {
      return { ok: false, stage: 'commit', error: 'ticket changed before dispatch WAL write' }
    }
    const basePayload: TicketDispatchedPayload = {
      ...input.payload,
      executorId: executor.executorId,
      dispatchMessageId: messageId,
      pendingMessageIds: input.payload.pendingMessageIds ?? [messageId],
    }
    const pending: PendingDispatch = {
      ticketId: ticket.ticketId,
      executorId: executor.executorId,
      dispatchMessageId: messageId,
      payloadJson: JSON.stringify(basePayload),
      commitSeq,
      dispatchedAt: at,
    }
    this.deps.storage.putPendingDispatch(pending)

    let delivery: { messageId: string; baseSeq: number }
    try {
      delivery = await this.deps.registry.dispatch(executor.executorId, {
        messageId,
        text,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      })
    } catch (error) {
      this.deps.storage.deletePendingDispatch(ticket.ticketId)
      return { ok: false, stage: 'dispatch', error: error instanceof Error ? error.message : String(error) }
    }

    const driver = this.deps.registry.getDriver(executor.driverId)
    const acpImmediate = driver?.kind === 'acp'
    const finalPayload: TicketDispatchedPayload = acpImmediate
      ? { ...basePayload, pendingMessageIds: [], claimedAt: at, claimedSeq: delivery.baseSeq }
      : basePayload

    const targetSeq = acpImmediate
      ? (commitSeq != null ? Math.max(commitSeq, delivery.baseSeq) : delivery.baseSeq)
      : commitSeq
    const advanceCursor: CursorAdvance | null = targetSeq != null
      ? { executorId: executor.executorId, seq: targetSeq, at }
      : null
    try {
      const updated = this.deps.storage.completeDispatch({
        ticketId: ticket.ticketId,
        expectedVersion: ticket.version,
        payload: finalPayload,
        actor,
        at,
        advanceCursor,
      })
      return { ok: true, ticket: updated, messageId }
    } catch (error) {
      this.deps.storage.deletePendingDispatch(ticket.ticketId)
      try {
        await this.deps.registry.cancel(executor.executorId, { removeMessageIds: [messageId], abortTurn: acpImmediate })
      } catch { /* best-effort inbox compensation */ }
      return { ok: false, stage: 'commit', error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Shared in-slot continuation primitive for 0ms auto_retry (limit / transient error / idle inbox)
   * and TurnVerdict.request_references. Caller holds withTicketLock(T) -> withExecutorLock(E).
   */
  async continueInSlot(input: ContinueInSlotInput): Promise<WalDispatchResult> {
    const messageId = this.deps.ids.next('D')
    return this.dispatchWithWal({
      ticket: input.ticket,
      executor: input.executor,
      messageId,
      text: input.text,
      attachments: input.attachments,
      payload: {
        trigger: input.trigger,
        prevOutcome: input.prevOutcome,
        prevEndSeq: input.prevEndSeq,
        prevSummary: input.prevSummary,
        prevError: input.prevError,
        deliveredRefKeys: input.deliveredRefKeys,
      },
      actor: input.actor,
      at: input.at,
      commitSeq: input.commitSeq,
    })
  }

  buildFullBrief(ticket: Ticket, executor: Executor, retryMode?: 'full' | 'in_slot_transient' | 'blocked_resume'): string {
    const allTickets = this.deps.storage.listTickets()
    const workspace = this.deps.storage.getWorkspaceByLocator(executor.driverId, executor.cwd)
    const normalizedTicketCwd = normalizeCwd(ticket.driverId, ticket.workspaceCwd)
    const peers = this.deps.storage.listRunningTicketsByLocator(ticket.driverId, ticket.workspaceCwd, ticket.ticketId)
    const managedInWorkspace = this.deps.storage.listExecutorsByDriver(ticket.driverId).filter(candidate =>
      candidate.mode !== 'unfollowed'
      && !candidate.archived
      && normalizeCwd(candidate.driverId, candidate.cwd) === normalizedTicketCwd
    )
    return buildDispatchBrief({
      ticket,
      workspace,
      executorId: executor.executorId,
      cognitions: this.deps.storage.listCognitions(),
      followers: allTickets.filter(candidate => candidate.follows.includes(ticket.ticketId)),
      allTickets,
      concurrentPeers: peers,
      sharedWorkspace: managedInWorkspace.length >= 2,
      retryMode,
    })
  }

  async tryAutoDispatch(ticketId: string): Promise<void> {
    let ticket = this.deps.storage.getTicket(ticketId)
    if (!ticket || ticket.status !== 'open') return
    if (ticket.executorId !== null) {
      await this.wakeExecutorQueue(ticket.executorId)
      return
    }
    if (ticket.inspector && ticket.preferredExecutorId === null) {
      await this.createExecutorAndDispatch(ticketId, ticket, { driverId: ticket.driverId })
      return
    }
    const executors = this.deps.storage.listExecutors()
    const capabilitiesByDriver: Record<string, ExecutorCapabilities> = {}
    for (const driverId of this.deps.registry.listDrivers()) {
      const driver = this.deps.registry.getDriver(driverId)
      if (driver) capabilitiesByDriver[driverId] = driver.capabilities
    }
    const probes: Record<string, 'idle' | 'busy' | 'unreachable' | 'archived'> = {}
    const lastAttempt = ticket.attempts[ticket.attempts.length - 1]
    const mode = lastAttempt
      ? (lastAttempt.outcome === 'failed' || lastAttempt.outcome === 'cancelled' ? 'reopen' : 'update')
      : 'create'
    const lastExecutorId = lastAttempt?.executorId ?? null
    const preferred = ticket.preferredExecutorId ?? null
    const userRequestedChange = preferred !== null && preferred !== lastExecutorId
    const probeFast = async (executorId: string): Promise<'idle' | 'busy' | 'unreachable' | 'archived'> => {
      const existing = probes[executorId]
      if (existing !== undefined) return existing
      try {
        const status = (await this.deps.registry.probe(executorId, { mode: 'fast' })).status
        probes[executorId] = status
        return status
      } catch {
        probes[executorId] = 'unreachable'
        return 'unreachable'
      }
    }
    if (ticket.dispatchSpec === null) {
      const targetCwd = normalizeCwd(ticket.driverId, ticket.workspaceCwd)
      let resolvedSingle = false
      if ((mode === 'update' || mode === 'reopen') && !userRequestedChange && lastExecutorId !== null) {
        const prev = executors.find(executor => executor.executorId === lastExecutorId && executor.driverId === ticket.driverId)
        if (prev && prev.mode !== 'unfollowed' && !prev.archived && normalizeCwd(prev.driverId, prev.cwd) === targetCwd) {
          const status = await probeFast(prev.executorId)
          resolvedSingle = status === 'idle' || status === 'busy'
        }
      }
      if (!resolvedSingle) {
        const allowPreferred = !(mode === 'update' || mode === 'reopen') || userRequestedChange
        if (preferred !== null && allowPreferred) {
          const chosen = executors.find(executor => executor.executorId === preferred && executor.driverId === ticket.driverId)
          if (chosen) await probeFast(chosen.executorId)
        } else {
          for (const executor of executors) {
            if (executor.driverId !== ticket.driverId) continue
            if (executor.mode !== 'dispatch' || executor.archived) continue
            if (normalizeCwd(executor.driverId, executor.cwd) !== targetCwd) continue
            await probeFast(executor.executorId)
          }
        }
      }
    }
    const workspace = this.deps.storage.getWorkspaceByLocator(ticket.driverId, ticket.workspaceCwd)
    const projectScope = workspace ? `project:${workspace.workspaceId}` : null
    const hasProjectDispatchRules = projectScope !== null && this.deps.storage.listCognitions().some(cognition =>
      cognition.status === 'active' && cognition.kind === 'rule' && cognition.scope === projectScope
    )
    const decision = await resolveExecutor(ticket, {
      executors,
      capabilitiesByDriver,
      mode,
      probes,
      hasProjectDispatchRules,
    }, { selectP6: input => this.deps.judge.selectExecutorP6(input) })

    if (decision.kind === 'dispatch') {
      await this.dispatchOpenTicketToExecutor(ticketId, decision.executorId)
      return
    }
    if (decision.kind === 'create') {
      await this.createExecutorAndDispatch(ticketId, ticket, {
        driverId: decision.driverId,
        ...(decision.spec ? { spec: decision.spec } : {}),
      })
      return
    }
    await this.blockOpenUnassigned(ticketId, 'choose_executor', decision.reason)
  }

  /** Wake open Follow tickets whose upstream has just settled/cancelled. */
  async wakeFollowersOf(ticketId: string): Promise<void> {
    const followers = this.deps.storage.listTickets().filter(ticket =>
      ticket.status === 'open'
      && ticket.follows.includes(ticketId)
      && ticket.followAppliedAt === null)
    for (const follower of followers) {
      try {
        await this.tryAutoDispatch(follower.ticketId)
      } catch {
        // Individual dispatch failures are audited/settled inside the dispatcher.
      }
    }
  }

  /** True when an open Follow ticket recorded that it was queued while an upstream was still active. */
  private wasWaitingOnUpstream(ticketId: string): boolean {
    const events = this.deps.storage.listTicketEvents(ticketId)
    let waitingSeq = -1
    let restoredSeq = -1
    for (const event of events) {
      if (event.type === 'ticket.created' && event.payload.waitingUpstream === true) waitingSeq = event.seq
      if (event.type === 'ticket.queued' && event.payload.waitingUpstream === true) waitingSeq = event.seq
      if (event.type === 'ticket.updated' && event.payload.restore === true) restoredSeq = event.seq
    }
    return waitingSeq > restoredSeq
  }

  /** True when this ticket's follows still include an open/running upstream. */
  private hasActiveUpstream(ticket: Ticket): boolean {
    if (ticket.followAppliedAt !== null) return false
    return ticket.follows.some(upstreamId => {
      const upstream = this.deps.storage.getTicket(upstreamId)
      return upstream !== null && (upstream.status === 'open' || upstream.status === 'running')
    })
  }

  /**
   * Park every still-open Follow waiting on a non-done settled upstream.
   * This is an explicit event-driven transition: it never compares mutable
   * timestamps, so a human restore (or Case 04 replacement) cannot be
   * re-parked merely because the upstream's updatedAt moved.
   */
  async blockWaitingFollowersOf(ticketId: string): Promise<void> {
    const upfront = this.deps.storage.getTicket(ticketId)
    if (!upfront) return
    if (upfront.status === 'open' || upfront.status === 'running' || upfront.status === 'done') return
    const followers = this.deps.storage.listTickets().filter(ticket =>
      ticket.status === 'open'
      && ticket.follows.includes(ticketId)
      && ticket.followAppliedAt === null
      && this.wasWaitingOnUpstream(ticket.ticketId))
    for (const follower of followers) {
      try {
        await this.deps.locks.withTicketLock(follower.ticketId, async () => {
          const current = this.deps.storage.getTicket(follower.ticketId)
          if (!current || current.status !== 'open' || current.followAppliedAt !== null) return
          if (!current.follows.includes(ticketId)) return
          if (!this.wasWaitingOnUpstream(current.ticketId)) return
          const upstream = this.deps.storage.getTicket(ticketId)
          if (!upstream || upstream.status === 'open' || upstream.status === 'running' || upstream.status === 'done') return
          const message = `前置工单 ${ticketId} 已处于 ${upstream.status}，不自动派发或取消，等待人工决策`
          this.deps.storage.settleTicket(
            current.ticketId,
            'blocked',
            { blockerCode: 'need_clarification', blockerMessage: message, attemptMode: 'none', summary: message },
            'system:dispatch',
            Math.max(this.deps.clock.now(), current.updatedAt),
            current.version,
          )
        })
      } catch {
        // Individual settlement failures must not stop the remaining followers.
      }
    }
  }

  /**
   * Resolve the model for a newly created Inspector session.
   * Future Settings page can layer `inspectorConfig.model ?? getChatModel()`;
   * when Chat's model is temporarily unavailable, omit model without blocking creation.
   * ACP agents own their model selection: never inject Chat's model into an ACP
   * Inspector (local_oc offers a different catalog and some ACP agents expose no
   * model config option at all).
   */
  private async resolveInspectorModel(driverId: string): Promise<ModelRef | undefined> {
    const driver = this.deps.registry.getDriver(driverId)
    if (driver?.kind === 'acp') return undefined
    const getter = this.deps.getChatModel
    if (getter === undefined) return undefined
    try {
      const route = await getter()
      if (
        route === null
        || route === undefined
        || typeof route.provider !== 'string'
        || route.provider.length === 0
        || typeof route.model !== 'string'
        || route.model.length === 0
        || route.model.includes('MODEL_PLACEHOLDER_')
      ) {
        return undefined
      }
      return {
        provider: route.provider,
        model: route.model,
        ...(typeof route.reasoningEffort === 'string' && route.reasoningEffort.length > 0
          ? { reasoningEffort: route.reasoningEffort }
          : {}),
      }
    } catch {
      return undefined
    }
  }

  private async createExecutorAndDispatch(
    ticketId: string,
    ticket: Ticket,
    decision: { driverId: string; spec?: DispatchSpec },
  ): Promise<void> {
    let created: SessionSnapshot | null = null
    try {
      // Future Settings can inject Inspector preset/model through decision.spec or a dedicated
      // resolver (`inspectorConfig ?? chatConfig`); today local DSH Inspectors default to 'ptc'
      // and fall back to Chat's current model route.
      const preset = decision.spec?.preset ?? (ticket.inspector && decision.driverId === 'dsh' ? INSPECTOR_DSH_PRESET : undefined)
      const model = decision.spec?.model ?? (ticket.inspector ? await this.resolveInspectorModel(decision.driverId) : undefined)
      const sandboxMode = ticket.inspector
        ? 'read-only' as const
        : decision.spec?.sandboxMode
      const workspaceTitle = ticket.inspector
        ? undefined
        : this.deps.storage.getWorkspaceByLocator(ticket.driverId, ticket.workspaceCwd)?.name
      const snapshot = await this.deps.registry.create(decision.driverId, {
        cwd: ticket.workspaceCwd,
        title: ticket.inspector
          ? inspectorSessionTitle(ticket)
          : (decision.spec?.title ?? firstLinePreview(ticket.goal)),
        ...(workspaceTitle === undefined ? {} : { workspaceTitle }),
        ...(preset !== undefined ? { preset } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(sandboxMode !== undefined ? { sandboxMode } : {}),
        ...(ticket.inspector ? { inspector: true } : {}),
        ...(ticket.inspector && ticket.goal.includes('mode=degraded_transcript')
          ? { allowInheritedTools: [] as const }
          : {}),
      })
      created = snapshot
      const now = this.deps.clock.now()
      this.deps.storage.upsertExecutor({
        executorId: snapshot.executorId,
        driverId: snapshot.driverId,
        title: snapshot.title,
        cwd: normalizeCwd(snapshot.driverId, snapshot.cwd),
        mode: ticket.inspector ? 'observe' : 'dispatch',
        sandboxMode: snapshot.sandboxMode ?? sandboxMode ?? null,
        permissionPreset: snapshot.permissionPreset ?? null,
        createdBy: 'ria',
        posTags: [],
        negTags: [],
        tags: [],
        profiledAt: now,
        lastObservedSeq: 0,
        model: snapshot.model ?? null,
        archived: snapshot.archived,
        createdAt: now,
        updatedAt: now,
      })
      await this.deps.syncManagedForDriver(snapshot.driverId)
      const outcome = await this.dispatchOpenTicketToExecutor(ticketId, snapshot.executorId)
      if (outcome.kind === 'blocked' || outcome.kind === 'failed' || outcome.kind === 'skipped') {
        await this.archiveCreatedExecutor(snapshot.executorId)
      }
    } catch (error) {
      if (created !== null) await this.archiveCreatedExecutor(created.executorId)
      const message = `新建执行者失败：${error instanceof Error ? error.message : String(error)}`
      await this.blockOpenUnassigned(ticketId, 'choose_executor', message)
    }
  }

  /** A newly created executor that immediately failed/skipped dispatch must not remain an orphan. */
  private async archiveCreatedExecutor(executorId: string): Promise<void> {
    try { await this.deps.registry.archive(executorId, { permanent: true }) } catch { /* best effort */ }
    try { this.deps.storage.applyExecutorMetaPatch(executorId, { archived: true }, this.deps.clock.now()) } catch { /* best effort */ }
  }

  private async blockOpenUnassigned(ticketId: string, blockerCode: BlockerCode, blockerMessage: string): Promise<void> {
    await this.deps.locks.withTicketLock(ticketId, () => {
      const current = this.deps.storage.getTicket(ticketId)
      if (!current || current.status !== 'open') return null
      const at = this.timeFor(current)
      return this.deps.storage.settleTicket(
        ticketId,
        'blocked',
        { blockerCode, blockerMessage, attemptMode: 'none', summary: blockerMessage },
        'system:dispatch',
        at,
        current.version,
      )
    })
    await this.deps.flushEffects?.()
  }

  async dispatchOpenTicketToExecutor(ticketId: string, executorId: string): Promise<DispatchOutcome> {
    let outcome: DispatchOutcome = { kind: 'skipped', ticket: null }
    const effects: Array<() => Promise<void>> = []

    await this.deps.locks.withTicketLock(ticketId, () => this.deps.locks.withExecutorLock(executorId, async () => {
      const ticket = this.deps.storage.getTicket(ticketId)
      if (!ticket || ticket.status !== 'open') {
        outcome = { kind: 'skipped', ticket }
        return
      }
      const at = this.timeFor(ticket)
      const settleBlock = (code: BlockerCode, message: string): void => {
        const blocked = this.deps.storage.settleTicket(
          ticketId,
          'blocked',
          { blockerCode: code, blockerMessage: message, attemptMode: 'none', summary: message },
          'system:dispatch',
          at,
          ticket.version,
        )
        outcome = { kind: 'blocked', ticket: blocked }
        // settlement effects are emitted by the committed domain-event exit
      }

      const executor = this.deps.storage.getExecutor(executorId)
      if (!executor) {
        settleBlock('environment_lost', '目标执行者不存在')
        return
      }
      const driver = this.deps.registry.getDriver(executor.driverId)
      const compatIssue = executorCompatibilityIssue(ticket, executor, driver?.capabilities)
      if (compatIssue) {
        settleBlock(compatIssue.blockerCode, compatIssue.message)
        return
      }
      if (ticket.inspector) await this.refreshLegacyInspectorTitle(ticket, executor)

      const enqueue = (): void => {
        const waitingUpstream = this.hasActiveUpstream(ticket)
        const needsMarker = waitingUpstream && !this.wasWaitingOnUpstream(ticketId)
        if (ticket.executorId !== executorId || needsMarker) {
          const queued = this.deps.storage.appendTicketEvent({
            ticketId,
            type: 'ticket.queued',
            payload: { executorId, ...(waitingUpstream ? { waitingUpstream: true as const } : {}) },
            actor: 'system:dispatch',
            at,
          }, ticket.version)
          outcome = { kind: 'queued', ticket: queued }
          if (ticket.executorId !== executorId) {
            effects.push(() => this.deps.notifyTicket('ticket.queued', queued))
          }
        } else {
          outcome = { kind: 'queued', ticket }
        }
      }

      if (this.deps.hasOccupancy(executorId)) {
        enqueue()
        return
      }

      let probe: Awaited<ReturnType<ExecutorRegistry['probe']>>
      try { probe = await this.deps.registry.probe(executorId, { mode: 'fast' }) } catch { probe = { status: 'unreachable' } }

      const latestAfterProbe = this.deps.storage.getTicket(ticketId)
      if (!latestAfterProbe || latestAfterProbe.status !== 'open') {
        outcome = { kind: 'skipped', ticket: latestAfterProbe }
        return
      }
      const freshExecutor = this.deps.storage.getExecutor(executorId)
      if (!freshExecutor) {
        settleBlock('environment_lost', '目标执行者不存在')
        return
      }
      const postProbeIssue = executorCompatibilityIssue(latestAfterProbe, freshExecutor, driver?.capabilities)
      if (postProbeIssue) {
        const blocked = this.deps.storage.settleTicket(
          ticketId,
          'blocked',
          { blockerCode: postProbeIssue.blockerCode, blockerMessage: postProbeIssue.message, attemptMode: 'none', summary: postProbeIssue.message },
          'system:dispatch',
          Math.max(at, latestAfterProbe.updatedAt),
          latestAfterProbe.version,
        )
        outcome = { kind: 'blocked', ticket: blocked }
        return
      }

      if (probe.status === 'unreachable') {
        const waitingUpstream = this.hasActiveUpstream(latestAfterProbe)
        const needsMarker = waitingUpstream && !this.wasWaitingOnUpstream(ticketId)
        if (latestAfterProbe.executorId !== executorId || needsMarker) {
          const queued = this.deps.storage.appendTicketEvent({
            ticketId,
            type: 'ticket.queued',
            payload: { executorId, ...(waitingUpstream ? { waitingUpstream: true as const } : {}) },
            actor: 'system:dispatch',
            at: Math.max(at, latestAfterProbe.updatedAt),
          }, latestAfterProbe.version)
          outcome = { kind: 'queued', ticket: queued }
          if (latestAfterProbe.executorId !== executorId) {
            effects.push(() => this.deps.notifyTicket('ticket.queued', queued))
          }
        } else {
          outcome = { kind: 'skipped', ticket: latestAfterProbe }
        }
        return
      }
      if (probe.status === 'archived' || freshExecutor.archived) {
        this.deps.storage.applyExecutorMetaPatch(executorId, { archived: true }, at)
        const blocked = this.deps.storage.settleTicket(
          ticketId,
          'blocked',
          { blockerCode: 'environment_lost', blockerMessage: '目标执行者已归档', attemptMode: 'none', summary: '目标执行者已归档' },
          'system:dispatch',
          Math.max(at, latestAfterProbe.updatedAt),
          latestAfterProbe.version,
        )
        outcome = { kind: 'blocked', ticket: blocked }
        return
      }

      const activeTicket = latestAfterProbe
      if (activeTicket.follows.length > 0 && activeTicket.followAppliedAt === null) {
        const upstreamTickets = activeTicket.follows
          .map(upstreamId => this.deps.storage.getTicket(upstreamId))
          .filter((upstream): upstream is Ticket => upstream !== null)
        const activeUpstream = upstreamTickets.find(upstream =>
          upstream.status === 'open' || upstream.status === 'running')
        if (activeUpstream) {
          // Keep the follow ticket waiting in the open queue instead of
          // blocking it. A non-done settlement parks waiting followers via
          // blockWaitingFollowersOf; a done upstream wakes them via
          // wakeFollowersOf. Never infer "settled after creation" from mutable
          // updatedAt: a human-restored Follow or a Case 04 replacement is
          // intentionally allowed to proceed and apply normal Follow effects.
          const needsMarker = !this.wasWaitingOnUpstream(ticketId)
          if (latestAfterProbe.executorId !== executorId || needsMarker) {
            const queued = this.deps.storage.appendTicketEvent({
              ticketId,
              type: 'ticket.queued',
              payload: { executorId, waitingUpstream: true },
              actor: 'system:dispatch',
              at: Math.max(at, latestAfterProbe.updatedAt),
            }, latestAfterProbe.version)
            outcome = { kind: 'waiting_upstream', ticket: queued }
            if (latestAfterProbe.executorId !== executorId) {
              effects.push(() => this.deps.notifyTicket('ticket.queued', queued))
            }
          } else {
            outcome = { kind: 'waiting_upstream', ticket: latestAfterProbe }
          }
          return
        }
        // A waiting Follow may reach dispatch before its asynchronous
        // blockWaitingFollowersOf effect runs (startup reconciliation, crash
        // recovery, or a cross-executor queue wake). Respect the persisted
        // waiting marker inside the dispatch locks so it parks instead of
        // dispatching and silently cancelling a blocked/failed/cancelled
        // upstream. Human restore clears the marker; Case 04 never had one;
        // a done upstream is not a non-done upstream and still wakes normally.
        if (this.wasWaitingOnUpstream(ticketId)) {
          const nonDoneUpstream = upstreamTickets.find(upstream =>
            upstream.status === 'blocked' || upstream.status === 'failed' || upstream.status === 'cancelled')
          if (nonDoneUpstream) {
            const message = `前置工单 ${nonDoneUpstream.ticketId} 已处于 ${nonDoneUpstream.status}，不自动派发或取消，等待人工决策`
            const blocked = this.deps.storage.settleTicket(
              ticketId,
              'blocked',
              { blockerCode: 'need_clarification', blockerMessage: message, attemptMode: 'none', summary: message },
              'system:dispatch',
              Math.max(at, latestAfterProbe.updatedAt),
              latestAfterProbe.version,
            )
            outcome = { kind: 'blocked', ticket: blocked }
            return
          }
        }
      }
      const effectiveAt = Math.max(at, activeTicket.updatedAt)
      const lastAttempt = activeTicket.attempts[activeTicket.attempts.length - 1]
      const initialTrigger: AttemptTrigger = lastAttempt && (lastAttempt.outcome === 'failed' || lastAttempt.outcome === 'cancelled')
        ? 'reopen'
        : 'ria'
      const blockedResume = lastAttempt !== undefined
        && lastAttempt.outcome === 'blocked'
        && lastAttempt.executorId === freshExecutor.executorId
      const text = this.buildFullBrief(activeTicket, freshExecutor, blockedResume ? 'blocked_resume' : undefined)
      const preAttempts: AttemptRecord[] = []
      const canRetryOnce = autoRetryCount(activeTicket) < 1

      for (let round = 0; round < 2; round += 1) {
        const trigger: AttemptTrigger = round === 0 ? initialTrigger : 'auto_retry'
        const messageId = this.deps.ids.next('D')
        const wal = await this.dispatchWithWal({
          ticket: activeTicket,
          executor: freshExecutor,
          messageId,
          text,
          attachments: activeTicket.attachments,
          payload: {
            trigger,
            ...(preAttempts.length > 0 ? { preAttempts } : {}),
          },
          actor: 'system:dispatch',
          at: effectiveAt,
        })
        if (wal.ok) {
          outcome = { kind: 'dispatched', ticket: wal.ticket }
          const reason = round === 0 ? trigger : 'delivery_retry'
          effects.push(() => this.deps.notifyTicket('ticket.dispatched', wal.ticket, reason))
          return
        }
        if (wal.stage === 'commit' && round === 0) {
          // Commit failed after compensation: keep ticket open so caller/reconcile can inspect cleanly.
          outcome = { kind: 'skipped', ticket: this.deps.storage.getTicket(ticketId) ?? activeTicket }
          return
        }
        if (wal.stage === 'dispatch' && round === 0 && canRetryOnce && isTransientError(wal.error)) {
          preAttempts.push({
            attemptNo: activeTicket.attempts.length + 1,
            executorId,
            dispatchMessageId: messageId,
            trigger,
            startedAt: effectiveAt,
            finishedAt: effectiveAt,
            outcome: 'transient_error',
            error: wal.error,
            summary: null,
          })
          continue
        }
        const latestBeforeFail = this.deps.storage.getTicket(ticketId)
        if (!latestBeforeFail || latestBeforeFail.status !== 'open') {
          outcome = { kind: 'skipped', ticket: latestBeforeFail }
          return
        }
        const failed = this.deps.storage.settleTicket(
          ticketId,
          'failed',
          {
            attemptMode: 'append_completed',
            attemptOutcome: 'failed',
            resolution: { outcome: 'failed', summary: null, reason: wal.error },
            error: wal.error,
            ...(preAttempts.length > 0 ? { preAttempts } : {}),
            attempt: {
              attemptNo: latestBeforeFail.attempts.length + preAttempts.length + 1,
              executorId,
              dispatchMessageId: messageId,
              trigger,
              startedAt: effectiveAt,
              finishedAt: effectiveAt,
              outcome: 'failed',
              error: wal.error,
              summary: null,
            },
          },
          'system:dispatch',
          Math.max(effectiveAt, latestBeforeFail.updatedAt),
          latestBeforeFail.version,
        )
        outcome = { kind: 'failed', ticket: failed }
        // settlement effects are emitted by the committed domain-event exit
        return
      }
    }))

    await this.deps.flushEffects?.()
    for (const run of effects) this.deps.tasks.track(this.deps.locks.outside(run))
    return outcome
  }

  /** Reused legacy Inspector sessions get the same readable title as newly created ones. */
  private async refreshLegacyInspectorTitle(ticket: Ticket, executor: Executor): Promise<void> {
    if (!ticket.inspector || executor.archived || !isLegacyInspectorSessionTitle(executor.title)) return
    const title = inspectorSessionTitle(ticket)
    if (title === executor.title) return
    try {
      await this.deps.registry.updateSession(executor.executorId, { title })
      this.deps.storage.applyExecutorMetaPatch(executor.executorId, { title }, this.deps.clock.now())
    } catch { /* best effort; startup migration or a later dispatch retries */ }
  }

  async wakeExecutorQueue(executorId: string): Promise<void> {
    const candidates = this.deps.storage.listOpenTicketsForExecutor(executorId)
    for (let index = 0; index < candidates.length && index < 100; index += 1) {
      if (this.deps.hasOccupancy(executorId)) return
      const candidate = candidates[index]
      if (!candidate) continue
      const result = await this.dispatchOpenTicketToExecutor(candidate.ticketId, executorId)
      if (result.kind === 'waiting_upstream') continue
      if (result.kind === 'dispatched' || result.kind === 'queued' || result.kind === 'skipped') return
    }
  }

  /**
   * Synchronously block all open queued tickets bound to executorId inside one SQLite tx,
   * then emit post-settlement notifications outside any lock.
   */
  blockQueuedTicketsSync(
    executorId: string,
    blockerCode: BlockerCode,
    blockerMessage: string,
    at = this.deps.clock.now(),
    excludeTicketIds?: ReadonlySet<string>,
  ): Ticket[] {
    return this.deps.storage.transaction(() => {
      const open = this.deps.storage.listOpenTicketsForExecutor(executorId)
      const blocked: Ticket[] = []
      for (const ticket of open) {
        if (excludeTicketIds?.has(ticket.ticketId)) continue
        try {
          blocked.push(this.deps.storage.settleTicket(
            ticket.ticketId,
            'blocked',
            { blockerCode, blockerMessage, attemptMode: 'none', summary: blockerMessage },
            'system:ticket-engine',
            Math.max(at, ticket.updatedAt),
            ticket.version,
          ))
        } catch { /* keep processing remaining queued tickets */ }
      }
      return blocked
    })
  }

  async blockQueuedTickets(
    executorId: string,
    blockerCode: BlockerCode,
    blockerMessage: string,
    at = this.deps.clock.now(),
    excludeTicketIds?: ReadonlySet<string>,
  ): Promise<Ticket[]> {
    const blocked = this.blockQueuedTicketsSync(executorId, blockerCode, blockerMessage, at, excludeTicketIds)
    if (blocked.length > 0) await this.deps.flushEffects?.()
    return blocked
  }
}
