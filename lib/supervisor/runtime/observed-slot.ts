import { randomBytes } from 'node:crypto'
import type { ExecutorCapabilities, ExecutorEvent } from '../../executor/types.ts'
import { blockerOwner, ticketExecutorId } from '../../storage/rules.ts'
import { executorCompatibilityIssue } from './executor-compat.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { Executor, RiaSettings, Ticket } from '../../storage/types.ts'
import type { LockManager, TaskTracker } from './locks.ts'
import type {
  ChatOutboundPort,
  ClockPort,
  IdGeneratorPort,
  JudgePort,
  ObservedTurnClassification,
  ObservedTurnMessage,
  TurnEndSnapshot,
} from '../ports.ts'

export interface ObservedSlot {
  epoch: number
  windowGeneration: number
  abort: AbortController
  message: ObservedTurnMessage
}

export interface ObservedSlotDeps {
  storage: SupervisorStorage
  locks: LockManager
  tasks: TaskTracker
  judge: JudgePort
  clock: ClockPort
  ids: IdGeneratorPort
  chat: ChatOutboundPort
  getSettings: () => RiaSettings
  capabilitiesFor?: (driverId: string) => ExecutorCapabilities | undefined
  onSlotReleased: (executorId: string, opts: { landed: boolean }) => Promise<void>
  onTicketLanded?: (executorId: string, ticketId: string) => void
  onWindowChange?: (executorId: string, active: boolean) => void
  enterWindow?: (executorId: string, seq?: number) => number | null
  exitWindow?: (executorId: string, generation: number) => void
  isCurrentWindow?: (executorId: string, generation: number) => boolean
  flushEffects?: () => Promise<void>
}

export interface AcceptObservedResult {
  started: boolean
  notifyUserMessage?: {
    executorId: string
    executorTitle: string
    text: string
  }
}

type InputCommittedEvent = Extract<ExecutorEvent, { type: 'input_committed' }>

function shortConfirmation(text: string): boolean {
  const trimmed = text.trim().toLowerCase()
  if (trimmed.length === 0) return true
  if (/^[\p{P}\p{S}\s]+$/u.test(trimmed)) return true
  return ['好', '好的', '可以', '行', '嗯', 'ok', 'okay', '谢谢', 'thanks', '继续', 'go'].includes(trimmed)
}

/**
 * Real-time observed-turn classifier.
 *
 * Subsequent domain events arriving while classification is in flight (same-turn steers,
 * turn_end, fast follow-up turns) are buffered in the executor's single deferred-event
 * queue owned by TicketEngine and drained through standard onExecutorEvent after this
 * slot settles — eliminating dual buffering and observedSlot -> activeVerdicts handoff races.
 */
export class ObservedSlotManager {
  private readonly deps: ObservedSlotDeps
  private readonly slots = new Map<string, ObservedSlot>()
  private readonly ignoringCurrentTurn = new Set<string>()
  private epochCounter = 0

  constructor(deps: ObservedSlotDeps) {
    this.deps = deps
  }

  hasSlot(executorId: string): boolean {
    return this.slots.has(executorId)
  }

  isIgnoringCurrentTurn(executorId: string): boolean {
    return this.ignoringCurrentTurn.has(executorId)
  }

  clearIgnoringCurrentTurn(executorId: string): void {
    this.ignoringCurrentTurn.delete(executorId)
  }

  isEnrolled(executorId: string): boolean {
    const executor = this.deps.storage.getExecutor(executorId)
    return executor !== null && executor.mode !== 'unfollowed'
  }

  private executorCanResume(ticket: Ticket, executor: Executor): boolean {
    if (ticket.follows.length > 0 && ticket.followAppliedAt === null) {
      const hasActiveUpstream = ticket.follows.some(upstreamId => {
        const upstream = this.deps.storage.getTicket(upstreamId)
        return upstream !== null && (upstream.status === 'open' || upstream.status === 'running')
      })
      if (hasActiveUpstream) return false
    }
    return executorCompatibilityIssue(
      ticket,
      executor,
      this.deps.capabilitiesFor?.(executor.driverId),
      { requireEnrolled: true },
    ) === null
  }

  private blockedUserTickets(executorId: string): Ticket[] {
    const executor = this.deps.storage.getExecutor(executorId)
    if (!executor) return []
    return this.deps.storage.listTicketsByStatuses(['blocked']).filter(ticket => {
      if (blockerOwner(ticket.blockerCode) !== 'user') return false
      const owner = ticketExecutorId(ticket)
      if (!(owner === executorId || (owner === null && ticket.preferredExecutorId === executorId))) return false
      return this.executorCanResume(ticket, executor)
    })
  }

  private nextUniqueTicketId(): string {
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const candidate = this.deps.ids.next('T')
      if (this.deps.storage.getTicket(candidate) === null) return candidate
    }
    return `T-${randomBytes(4).toString('hex')}`
  }

  /**
   * Synchronously inspect an incoming human / ria_forward input when no ticket is running.
   * Caller must hold withExecutorLock(executorId). Performs zero awaits and zero outbound IO.
   */
  acceptInput(
    event: InputCommittedEvent,
    executor: Executor,
    peekEndedSnapshot: TurnEndSnapshot | null = null,
  ): AcceptObservedResult {
    if (event.origin !== 'human' && event.origin !== 'ria_forward') return { started: false }
    if (executor.mode === 'unfollowed') return { started: false }

    const userNotice = event.origin === 'human'
      ? { executorId: executor.executorId, executorTitle: executor.title, text: event.text }
      : undefined

    if (this.ignoringCurrentTurn.has(executor.executorId)) {
      return { started: false, notifyUserMessage: userNotice }
    }
    if (shortConfirmation(event.text) && this.blockedUserTickets(executor.executorId).length === 0) {
      return { started: false, notifyUserMessage: userNotice }
    }

    const message: ObservedTurnMessage = {
      seq: event.seq,
      text: event.text,
      origin: event.origin,
      msgId: event.messageId,
    }
    let windowGeneration = 0
    if (this.deps.enterWindow) {
      const entered = this.deps.enterWindow(executor.executorId, event.seq)
      if (entered === null) return { started: false, notifyUserMessage: userNotice }
      windowGeneration = entered
    } else {
      this.deps.onWindowChange?.(executor.executorId, true)
    }
    const slot: ObservedSlot = {
      epoch: ++this.epochCounter,
      windowGeneration,
      abort: new AbortController(),
      message,
    }
    this.slots.set(executor.executorId, slot)
    this.deps.tasks.track(
      this.deps.locks.outside(() => this.classify(executor.executorId, slot, slot.epoch, peekEndedSnapshot)),
    )
    return { started: true }
  }

  /** Invalidate and remove any in-flight slot (unfollow / stop / closed / archived). */
  clearSlot(executorId: string): boolean {
    this.ignoringCurrentTurn.delete(executorId)
    const slot = this.slots.get(executorId)
    if (!slot) return false
    slot.epoch += 1
    try { slot.abort.abort() } catch { /* ignore */ }
    this.dropSlot(executorId)
    return true
  }

  private dropSlot(executorId: string): boolean {
    const existing = this.slots.get(executorId)
    const deleted = this.slots.delete(executorId)
    if (deleted && existing) {
      if (this.deps.exitWindow) this.deps.exitWindow(executorId, existing.windowGeneration)
      else this.deps.onWindowChange?.(executorId, false)
    }
    return deleted
  }

  private isCurrent(executorId: string, slot: ObservedSlot, epoch: number): boolean {
    if (this.slots.get(executorId) !== slot || slot.epoch !== epoch || slot.abort.signal.aborted) return false
    if (this.deps.isCurrentWindow && !this.deps.isCurrentWindow(executorId, slot.windowGeneration)) return false
    return true
  }

  private async classify(
    executorId: string,
    slot: ObservedSlot,
    epoch: number,
    peekEndedSnapshot: TurnEndSnapshot | null,
  ): Promise<void> {
    let released = false
    try {
      const executor = this.deps.storage.getExecutor(executorId)
      if (!executor) {
        await this.deps.locks.withExecutorLock(executorId, () => {
          if (this.isCurrent(executorId, slot, epoch)) this.dropSlot(executorId)
        })
        released = true
        await this.deps.onSlotReleased(executorId, { landed: false })
        return
      }
      const blockedTickets = this.blockedUserTickets(executorId)
      const blockedVersions = new Map(blockedTickets.map(ticket => [ticket.ticketId, ticket.version]))
      let classification: ObservedTurnClassification
      try {
        classification = await this.deps.judge.classifyObservedTurn({
          executorId,
          executor,
          messages: [slot.message],
          endedSnapshot: peekEndedSnapshot,
          blockedTickets,
          settings: this.deps.getSettings(),
        })
      } catch {
        classification = { kind: 'ignore' }
      }
      if (!this.isCurrent(executorId, slot, epoch)) {
        released = true
        return
      }

      if (classification.kind === 'new_task') {
        const created = await this.landNewTask(executorId, slot, epoch, executor, classification)
        if (created) {
          released = true
          await this.deps.chat.notifyTicketEvent({
            event: 'ticket.created',
            ticket: created,
            at: this.deps.clock.now(),
            reason: 'observed',
          }).catch(() => {})
          await this.deps.onSlotReleased(executorId, { landed: true })
          return
        }
      } else if (classification.kind === 'resume_existing') {
        const expectedVersion = blockedVersions.get(classification.ticketId)
        if (expectedVersion !== undefined) {
          const resumed = await this.landResumeExisting(executorId, slot, epoch, classification.ticketId, expectedVersion)
          if (resumed) {
            released = true
            await this.deps.chat.notifyTicketEvent({
              event: 'ticket.dispatched',
              ticket: resumed,
              at: this.deps.clock.now(),
              reason: 'observed_resume',
            }).catch(() => {})
            await this.deps.onSlotReleased(executorId, { landed: true })
            return
          }
        }
      }

      released = true
      await this.landIgnore(executorId, slot, epoch, executor)
    } finally {
      if (!released) {
        const executor = this.deps.storage.getExecutor(executorId)
        if (executor) {
          await this.landIgnore(executorId, slot, epoch, executor).catch(() => {})
        } else {
          await this.deps.locks.withExecutorLock(executorId, () => {
            if (this.isCurrent(executorId, slot, epoch)) this.dropSlot(executorId)
          }).catch(() => {})
        }
      }
    }
  }

  private async landNewTask(
    executorId: string,
    slot: ObservedSlot,
    epoch: number,
    _executor: Executor,
    classification: Extract<ObservedTurnClassification, { kind: 'new_task' }>,
  ): Promise<Ticket | null> {
    return this.deps.locks.withExecutorLock(executorId, () => {
      if (!this.isCurrent(executorId, slot, epoch)) return null
      if (!this.isEnrolled(executorId)) return null
      const currentExecutor = this.deps.storage.getExecutor(executorId)
      if (!currentExecutor || currentExecutor.archived) return null
      if (this.deps.storage.listRunningTicketsForExecutor(executorId).length > 0) return null
      if (typeof classification.goal !== 'string' || classification.goal.trim().length === 0) return null
      const accessMode: 'read' | 'write' = currentExecutor.sandboxMode === 'read-only'
        ? 'read'
        : classification.accessMode === 'write'
          ? 'write'
          : 'read'
      const now = this.deps.clock.now()
      const ticketId = this.nextUniqueTicketId()
      const created = this.deps.storage.transaction(() => {
        const committed = this.deps.storage.commitTicketBatch({
          tickets: [{
            ticketId,
            goal: classification.goal,
            acceptance: classification.acceptance ?? null,
            topicTitle: classification.topicTitle ?? null,
            origin: 'observed',
            driverId: currentExecutor.driverId,
            workspaceCwd: currentExecutor.cwd,
            accessMode,
            status: 'running',
            executorId: currentExecutor.executorId,
            preferredExecutorId: currentExecutor.executorId,
            attempts: [{
              attemptNo: 1,
              executorId: currentExecutor.executorId,
              dispatchMessageId: slot.message.msgId ?? null,
              trigger: 'human_direct',
              startedAt: now,
              claimedAt: now,
              claimedSeq: slot.message.seq,
              endSeq: null,
              finishedAt: null,
              outcome: 'running',
              error: null,
              summary: null,
            }],
            pendingMessageIds: [],
            actor: 'system:observed',
            at: now,
          }],
        })
        this.deps.storage.updateExecutorObservedSeq(executorId, slot.message.seq, now)
        this.deps.storage.backfillContinuedTicketId(executorId, ticketId)
        return committed.tickets[0] ?? null
      })
      if (created) {
        slot.epoch += 1
        this.dropSlot(executorId)
        this.deps.onTicketLanded?.(executorId, created.ticketId)
      }
      return created
    })
  }

  private async landResumeExisting(
    executorId: string,
    slot: ObservedSlot,
    epoch: number,
    ticketId: string,
    expectedVersion: number,
  ): Promise<Ticket | null> {
    const resumed = await this.deps.locks.withTicketLock(ticketId, () => this.deps.locks.withExecutorLock(executorId, () => {
      if (!this.isCurrent(executorId, slot, epoch)) return null
      if (!this.isEnrolled(executorId)) return null
      if (this.deps.storage.listRunningTicketsForExecutor(executorId).length > 0) return null
      const ticket = this.deps.storage.getTicket(ticketId)
      if (!ticket || ticket.status !== 'blocked' || blockerOwner(ticket.blockerCode) !== 'user' || ticket.version !== expectedVersion) {
        return null
      }
      const currentExecutor = this.deps.storage.getExecutor(executorId)
      if (!currentExecutor || !this.executorCanResume(ticket, currentExecutor)) return null
      const now = Math.max(this.deps.clock.now(), ticket.updatedAt)
      const nextTicket = this.deps.storage.transaction(() => {
        const next = this.deps.storage.appendTicketEvent(
          {
            ticketId,
            type: 'ticket.dispatched',
            payload: {
              executorId,
              dispatchMessageId: slot.message.msgId ?? null,
              trigger: 'human_direct',
              claimedAt: now,
              claimedSeq: slot.message.seq,
              pendingMessageIds: [],
            },
            actor: 'system:observed',
            at: now,
          },
          expectedVersion,
          { executorId, seq: slot.message.seq, at: now },
        )
        this.deps.storage.backfillContinuedTicketId(executorId, ticketId)
        return next
      })
      slot.epoch += 1
      this.dropSlot(executorId)
      this.deps.onTicketLanded?.(executorId, nextTicket.ticketId)
      return nextTicket
    }))
    if (resumed) await this.deps.flushEffects?.()
    return resumed
  }

  private async landIgnore(
    executorId: string,
    slot: ObservedSlot,
    epoch: number,
    executor: Executor,
  ): Promise<void> {
    const committed = await this.deps.locks.withExecutorLock(executorId, () => {
      if (!this.isCurrent(executorId, slot, epoch)) return null
      const enrolled = this.isEnrolled(executorId)
      const now = this.deps.clock.now()
      this.deps.storage.updateExecutorObservedSeq(executorId, slot.message.seq, now)
      if (enrolled) this.ignoringCurrentTurn.add(executorId)
      slot.epoch += 1
      this.dropSlot(executorId)
      return { enrolled }
    })
    if (!committed) return
    if (committed.enrolled && slot.message.origin === 'human') {
      await this.deps.chat.notifySessionUserMessage({
        executorId,
        executorTitle: executor.title,
        text: slot.message.text,
      }).catch(() => {})
    }
    await this.deps.onSlotReleased(executorId, { landed: false })
  }

  async drain(): Promise<void> {
    await this.deps.tasks.drain()
  }
}
