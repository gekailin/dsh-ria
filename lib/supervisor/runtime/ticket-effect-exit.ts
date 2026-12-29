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
        await this.deps.notifier.emitSettled(event.ticket, event.reason)
      } else if (event.type === 'follow.cancelled') {
        await this.deps.notifier.emitSettled(event.ticket, 'superseded_by_follow')
      }
    }
  }

  postSettlement(
    _ticket: Ticket,
    opts: { claimed: boolean; executorId: string | null; release: ReleaseMode; reason?: string },
  ): void {
    this.deps.tasks.track(this.deps.locks.outside(async () => {
      await this.flush()
      if (opts.executorId) {
        await this.deps.drainDeferred(opts.executorId)
        await this.applyRelease(opts.executorId, opts.release)
        const exec = this.deps.storage.getExecutor(opts.executorId)
        if (exec && exec.mode === 'unfollowed' && !this.deps.liveDecision.isBridgeActive(opts.executorId)) {
          await this.deps.syncManagedForDriver(exec.driverId)
        }
      }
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
}
