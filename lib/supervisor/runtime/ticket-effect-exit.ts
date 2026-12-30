import { AsyncLocalStorage } from 'node:async_hooks'
import type { CommittedDomainEvent } from '../../storage/domain-events.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { Ticket } from '../../storage/types.ts'
import type { ClockPort } from '../ports.ts'
import type { LiveDecisionSlotManager } from './live-decision-slot.ts'
import type { LockManager, TaskTracker } from './locks.ts'
import type { ReleaseMode } from './ticket-transitions.ts'
import type { TicketDispatcher } from './ticket-dispatcher.ts'
import type { TicketNotifier } from './ticket-notifier.ts'

export type ExecutorExitRelease = ReleaseMode | ((executorId: string) => ReleaseMode)

export interface FinishExecutorExitOptions {
  release: ExecutorExitRelease
  excludeTicketIds?: ReadonlySet<string>
  drain?: boolean
}

export interface TicketEffectExitDeps {
  notifier: TicketNotifier
  dispatcher: TicketDispatcher
  storage: SupervisorStorage
  clock: ClockPort
  tasks: TaskTracker
  locks: LockManager
  liveDecision: LiveDecisionSlotManager
  drainDeferred: (executorId: string) => Promise<void>
  syncManagedForDriver: (driverId?: string) => Promise<void>
}

/**
 * Single post-commit effect exit for the ticket runtime. Committed domain events
 * run through one FIFO pipeline so Chat/PlanTrigger/Inspector notifications stay
 * strictly ordered across transactions and finish before subsequent queue release
 * or replacement dispatches.
 */
export class TicketEffectExit {
  private readonly deps: TicketEffectExitDeps
  private readonly inEmit = new AsyncLocalStorage<boolean>()
  private queue: Promise<void> = Promise.resolve()

  constructor(deps: TicketEffectExitDeps) {
    this.deps = deps
  }

  enqueue(events: readonly CommittedDomainEvent[]): Promise<void> {
    if (events.length === 0) return Promise.resolve()
    const batch = [...events]
    const prev = this.queue
    const run = this.deps.tasks.track(this.deps.locks.outside(async () => {
      await prev
      await this.inEmit.run(true, () => this.emit(batch))
    }))
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Wait for all previously committed domain events to finish emitting.
   * Must be called outside any held lock; returns immediately on re-entrant calls
   * originating from inside an outbound notification listener.
   */
  async flush(): Promise<void> {
    if (this.inEmit.getStore() === true) return
    if (this.deps.locks.heldLocks().length > 0) return
    await this.queue
  }

  async emit(events: readonly CommittedDomainEvent[]): Promise<void> {
    for (const event of events) {
      if (event.type === 'ticket.settled') {
        await this.deps.notifier.emitSettled(event.ticket, event.reason, event.actor)
        // Only a completed upstream authorizes automatic follow progress.
        // blocked/failed/cancelled outcomes require an explicit human decision.
        if (event.ticket.status === 'done') {
          await this.deps.dispatcher.wakeFollowersOf(event.ticket.ticketId)
        } else {
          await this.deps.dispatcher.blockWaitingFollowersOf(event.ticket.ticketId, event.ticket.status)
        }
      } else if (event.type === 'follow.cancelled') {
        await this.deps.notifier.emitSettled(event.ticket, 'superseded_by_follow')
        await this.deps.dispatcher.blockWaitingFollowersOf(event.ticket.ticketId, 'cancelled')
      }
    }
  }

  postSettlement(
    _ticket: Ticket,
    opts: { claimed: boolean; executorId: string | null; release: ReleaseMode; reason?: string },
  ): void {
    if (opts.executorId === null) {
      this.deps.tasks.track(this.deps.locks.outside(() => this.flush()))
      return
    }
    const executorId = opts.executorId
    this.deps.tasks.track(this.deps.locks.outside(async () => {
      await this.finishExecutorExit(executorId, { release: opts.release })
    }))
  }

  async applyRelease(
    executorId: string,
    release: ReleaseMode,
    excludeTicketIds?: ReadonlySet<string>,
  ): Promise<void> {
    if (release === 'wake') {
      await this.deps.dispatcher.wakeExecutorQueue(executorId)
    } else if (release === 'block_queued') {
      await this.deps.dispatcher.blockQueuedTickets(
        executorId,
        'executor_interrupted',
        '执行者前续工单已领取后异常离场，请确认现场后恢复',
        this.deps.clock.now(),
        excludeTicketIds,
      )
      await this.flush()
    } else if (release === 'block_environment') {
      await this.deps.dispatcher.blockQueuedTickets(
        executorId,
        'environment_lost',
        '执行者已关闭或失联',
        this.deps.clock.now(),
        excludeTicketIds,
      )
      await this.flush()
    }
  }

  /**
   * Single awaitable exit tail for every path that releases an executor slot:
   * flush committed notices, drain paused events, apply the slot-release
   * invariant, then finish unfollow cleanup. Caller must not hold any lock.
   */
  async finishExecutorExit(executorId: string, opts: FinishExecutorExitOptions): Promise<void> {
    await this.flush()
    if (opts.drain !== false) await this.deps.drainDeferred(executorId)
    const release = typeof opts.release === 'function' ? opts.release(executorId) : opts.release
    await this.applyRelease(executorId, release, opts.excludeTicketIds)
    const exec = this.deps.storage.getExecutor(executorId)
    if (exec && exec.mode === 'unfollowed' && !this.deps.liveDecision.isBridgeActive(executorId)) {
      await this.deps.syncManagedForDriver(exec.driverId)
    }
  }
}
