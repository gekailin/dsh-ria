import type { ExecutorRegistry } from '../../executor/registry.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import { isClaimed } from '../../storage/rules.ts'
import type { CommitTicketBatchInput, CommitTicketBatchResult, Ticket, TicketBatchAction } from '../../storage/types.ts'
import type { ClockPort } from '../ports.ts'
import type { LockManager } from './locks.ts'
import type { TicketEngine } from './ticket-engine.ts'
import { executorImageIssue } from './executor-compat.ts'

interface BatchCancelPrep {
  ticket: Ticket
  executorId: string | null
  wasClaimed: boolean
  wasInActiveVerdict: boolean
  pendingMessageIds: string[]
  backgroundWorkIds: string[]
  reason: string
}

interface PreparedBatch {
  adjustedActions: TicketBatchAction[]
  cancelPreps: Map<string, BatchCancelPrep>
  cursorUpdates: Array<{ executorId: string; seq: number; at: number }>
}

export interface TicketBatchCoordinatorDeps {
  storage: SupervisorStorage
  engine: TicketEngine
  registry: ExecutorRegistry
  clock: ClockPort
  locks?: LockManager
  tasks?: { track(promise: Promise<unknown>): void }
}

export interface TicketBatchSubmitOptions {
  /** Runs inside the synchronous commit transaction before any write; throw to abort. */
  beforeCommit?: () => void
  /**
   * 'background' schedules tryAutoDispatch on the tracked task runner and returns immediately
   * after the synchronous SQLite commit so Chat write tools never block on cold session resume
   * or executor creation. Defaults to 'sync' for deterministic internal/test callers.
   */
  dispatchMode?: 'sync' | 'background'
}

/**
 * Owns the ticket-batch use case: pre-reading cancellation state, adjusting
 * actions, committing the single storage transaction and running post-commit
 * driver/queue effects. TicketEngine stays responsible for state transitions.
 */
export class TicketBatchCoordinator {
  private readonly deps: TicketBatchCoordinatorDeps

  constructor(deps: TicketBatchCoordinatorDeps) {
    this.deps = deps
  }

  async submit(input: CommitTicketBatchInput, options?: TicketBatchSubmitOptions): Promise<CommitTicketBatchResult> {
    if (this.deps.locks && input.ticketActions && input.ticketActions.length > 0) {
      // Wait for any in-flight WAL dispatch on target tickets to finish before mutating them.
      const seen = new Set<string>()
      for (const action of input.ticketActions) {
        if (seen.has(action.ticketId)) continue
        seen.add(action.ticketId)
        if (this.deps.storage.getPendingDispatch(action.ticketId) !== null) {
          await this.deps.locks.withTicketLock(action.ticketId, () => {})
        }
      }
    }
    const at = this.deps.clock.now()
    const prepared = this.prepare(input, at)
    const result = this.commit(input, at, prepared, options)
    await this.applyEffects(result, prepared, options?.dispatchMode ?? 'sync')
    return {
      ...result,
      tickets: result.tickets.map(ticket => this.deps.storage.getTicket(ticket.ticketId) ?? ticket),
    }
  }

  private prepare(input: CommitTicketBatchInput, at: number): PreparedBatch {
    const cancelPreps = new Map<string, BatchCancelPrep>()
    const cursorUpdates: PreparedBatch['cursorUpdates'] = []
    const adjustedActions = (input.ticketActions ?? []).map(action => {
      const current = this.deps.storage.getTicket(action.ticketId)
      const actionAt = Math.max(action.at ?? at, current?.updatedAt ?? 0)
      if (action.type === 'cancel') {
        if (current) {
          const reason = action.reason?.trim() || 'user_cancelled'
          const activeInfo = this.deps.engine.activeVerdictCancelInfo(action.ticketId)
          if (current.status === 'running' && activeInfo?.commitSeq != null && current.executorId !== null) {
            cursorUpdates.push({ executorId: current.executorId, seq: activeInfo.commitSeq, at: actionAt })
          }
          if (current.status !== 'cancelled' && !cancelPreps.has(action.ticketId)) {
            cancelPreps.set(action.ticketId, {
              ticket: current,
              executorId: current.executorId,
              wasClaimed: current.status === 'running' ? isClaimed(current) : false,
              wasInActiveVerdict: activeInfo !== null,
              pendingMessageIds: [...current.pendingMessageIds],
              backgroundWorkIds: [...current.backgroundWorkIds],
              reason,
            })
          }
          return {
            ...action,
            reason,
            at: actionAt,
            ...(activeInfo !== null ? { endSeq: activeInfo.endSeq, latestReply: activeInfo.latestReply } : {}),
          }
        }
        return { ...action, at: actionAt }
      }

      // Detach queued open tickets if an update adds image attachments on an executor whose driver lacks supportsImages.
      if (action.type === 'update' && action.patch.executorId === undefined) {
        if (current && current.status === 'open' && current.executorId !== null && action.patch.attachments !== undefined) {
          const hasImage = action.patch.attachments.some(item => item.mime.startsWith('image/'))
          const executor = this.deps.storage.getExecutor(current.executorId)
          const driver = executor ? this.deps.registry.getDriver(executor.driverId) : undefined
          if (hasImage && executorImageIssue({ attachments: action.patch.attachments }, driver?.capabilities) !== null) {
            return { ...action, patch: { ...action.patch, executorId: null }, at: actionAt }
          }
        }
      }
      return { ...action, at: actionAt }
    })
    return { adjustedActions, cancelPreps, cursorUpdates }
  }

  private commit(
    input: CommitTicketBatchInput,
    at: number,
    prepared: PreparedBatch,
    options?: TicketBatchSubmitOptions,
  ): CommitTicketBatchResult {
    const hasRemainingWork = (input.newTopics?.length ?? 0) > 0
      || (input.topicTitleUpdates?.length ?? 0) > 0
      || (input.newWorkspaces?.length ?? 0) > 0
      || (input.observeExecutors?.length ?? 0) > 0
      || (input.tickets?.length ?? 0) > 0
      || prepared.adjustedActions.length > 0
    if (!hasRemainingWork) return { tickets: [], topics: [] }
    const normalized: CommitTicketBatchInput = {
      ...input,
      tickets: input.tickets?.map(ticket => ({ ...ticket, at: ticket.at ?? at })),
      ticketActions: prepared.adjustedActions,
      topicTitleUpdates: input.topicTitleUpdates?.map(update => ({ ...update, at: update.at ?? at })),
    }
    return this.deps.storage.transaction(() => {
      options?.beforeCommit?.()
      const committed = this.deps.storage.commitTicketBatch(normalized)
      for (const cursor of prepared.cursorUpdates) {
        this.deps.storage.updateExecutorObservedSeq(cursor.executorId, cursor.seq, cursor.at)
      }
      return committed
    })
  }

  private async applyEffects(
    result: CommitTicketBatchResult,
    prepared: PreparedBatch,
    dispatchMode: 'sync' | 'background',
  ): Promise<void> {
    const effects = [...prepared.cancelPreps.values()].flatMap(prep => {
      const ticket = result.tickets.find(candidate => candidate.ticketId === prep.ticket.ticketId)
      if (!ticket || ticket.status !== 'cancelled') return []
      return [{
        ticket,
        previousStatus: prep.ticket.status,
        executorId: prep.executorId,
        wasClaimed: prep.wasClaimed,
        wasInActiveVerdict: prep.wasInActiveVerdict,
        pendingMessageIds: prep.pendingMessageIds,
        backgroundWorkIds: prep.backgroundWorkIds,
        reason: prep.reason,
      }]
    })
    const sameBatchOpenIds = new Set(
      result.tickets.filter(ticket => ticket.status === 'open').map(ticket => ticket.ticketId),
    )
    await this.deps.engine.completeBatchCancellations(effects, sameBatchOpenIds)
    const openTicketIds = result.tickets
      .filter(ticket => ticket.status === 'open')
      .map(ticket => ticket.ticketId)
    if (openTicketIds.length === 0) return
    if (dispatchMode === 'background' && this.deps.tasks !== undefined) {
      this.deps.tasks.track((async () => {
        for (const ticketId of openTicketIds) {
          try {
            await this.deps.engine.tryAutoDispatch(ticketId)
          } catch { /* individual dispatch errors settle the ticket or audit inside dispatcher */ }
        }
      })())
      return
    }
    for (const ticketId of openTicketIds) {
      await this.deps.engine.tryAutoDispatch(ticketId)
    }
  }
}
