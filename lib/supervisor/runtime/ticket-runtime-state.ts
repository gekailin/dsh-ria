import type { ExecutorEvent } from '../../executor/types.ts'
import { ExecutorActor } from './executor-actor.ts'
import type { ActiveVerdictEntry, TurnInput } from './executor-actor.ts'

export type { ActiveVerdictEntry, TurnInput } from './executor-actor.ts'

type TurnEndEvent = Extract<ExecutorEvent, { type: 'turn_end' }>

/**
 * The ticket runtime's per-executor state. Every actor owns its window union
 * (verdict/posthoc/continued/observed), deferred-event mailbox and turn data;
 * the old Map/Set fields below are compatibility facades over those actors.
 */
export class TicketRuntimeState {
  private readonly actors = new Map<string, ExecutorActor>()
  private readonly verdictExecutors = new Map<string, string>()

  readonly usedContextAssistTicketIds = new Set<string>()

  readonly activeVerdicts = {
    has: (ticketId: string): boolean => {
      const executorId = this.verdictExecutors.get(ticketId)
      if (executorId === undefined) return false
      return this.actors.get(executorId)?.verdictEntry()?.ticketId === ticketId
    },
    get: (ticketId: string): ActiveVerdictEntry | undefined => {
      const executorId = this.verdictExecutors.get(ticketId)
      if (executorId === undefined) return undefined
      const entry = this.actors.get(executorId)?.verdictEntry()
      return entry?.ticketId === ticketId ? entry : undefined
    },
    set: (ticketId: string, entry: ActiveVerdictEntry): void => {
      const actor = this.actor(entry.executorId)
      const previous = actor.verdictEntry()
      if (previous && previous.ticketId !== ticketId) this.verdictExecutors.delete(previous.ticketId)
      actor.setVerdict(entry)
      this.verdictExecutors.set(ticketId, entry.executorId)
    },
    delete: (ticketId: string): boolean => {
      const executorId = this.verdictExecutors.get(ticketId)
      if (executorId === undefined) return false
      const cleared = this.actors.get(executorId)?.clearVerdict(ticketId) ?? false
      if (cleared) this.verdictExecutors.delete(ticketId)
      return cleared
    },
    values: (): IterableIterator<ActiveVerdictEntry> => {
      const entries: ActiveVerdictEntry[] = []
      for (const [ticketId, executorId] of this.verdictExecutors) {
        const entry = this.actors.get(executorId)?.verdictEntry()
        if (entry?.ticketId === ticketId) entries.push(entry)
      }
      return entries[Symbol.iterator]()
    },
  }

  readonly postHocBusy = {
    has: (executorId: string): boolean => this.actor(executorId).isPostHoc(),
    add: (executorId: string): void => { this.actor(executorId).setPostHoc() },
    delete: (executorId: string): boolean => this.actor(executorId).clearPostHoc(),
  }

  readonly continuedResumeBusy = {
    has: (executorId: string): boolean => this.actor(executorId).isContinued(),
    add: (executorId: string): void => { this.actor(executorId).setContinued(null) },
    delete: (executorId: string): boolean => this.actor(executorId).clearContinued(),
  }

  readonly deferredEvents = {
    get: (executorId: string): ExecutorEvent[] | undefined => {
      const actor = this.actors.get(executorId)
      return actor && actor.deferredEvents.length > 0 ? actor.deferredEvents : undefined
    },
    set: (executorId: string, events: ExecutorEvent[]): void => {
      this.actor(executorId).deferredEvents = events
    },
    delete: (executorId: string): void => {
      const actor = this.actors.get(executorId)
      if (actor) actor.deferredEvents = []
    },
  }

  readonly overflowNeedsReplay = {
    has: (executorId: string): boolean => this.actors.get(executorId)?.overflowNeedsReplay ?? false,
    add: (executorId: string): void => { this.actor(executorId).overflowNeedsReplay = true },
    delete: (executorId: string): void => {
      const actor = this.actors.get(executorId)
      if (actor) actor.overflowNeedsReplay = false
    },
  }

  readonly drainingExecutors = {
    has: (executorId: string): boolean => this.actors.get(executorId)?.draining ?? false,
    add: (executorId: string): void => { this.actor(executorId).draining = true },
    delete: (executorId: string): void => {
      const actor = this.actors.get(executorId)
      if (actor) actor.draining = false
    },
  }

  readonly deferredSteeringTurnEnd = {
    get: (executorId: string): TurnEndEvent | undefined => this.actors.get(executorId)?.heldTurnEnd ?? undefined,
    set: (executorId: string, event: TurnEndEvent): void => { this.actor(executorId).heldTurnEnd = event },
    delete: (executorId: string): void => {
      const actor = this.actors.get(executorId)
      if (actor) actor.heldTurnEnd = null
    },
  }

  readonly expectStoppedAbort = {
    has: (executorId: string): boolean => this.actors.get(executorId)?.expectStoppedAbort ?? false,
    add: (executorId: string): void => { this.actor(executorId).expectStoppedAbort = true },
    delete: (executorId: string): boolean => {
      const actor = this.actors.get(executorId)
      if (!actor || !actor.expectStoppedAbort) return false
      actor.expectStoppedAbort = false
      return true
    },
  }

  readonly turnInputs = {
    get: (executorId: string): TurnInput[] | undefined => {
      const actor = this.actors.get(executorId)
      return actor && actor.turnInputs.length > 0 ? actor.turnInputs : undefined
    },
    set: (executorId: string, inputs: TurnInput[]): void => {
      this.actor(executorId).turnInputs = inputs
    },
  }

  readonly contextAssistMessageIds = {
    has: (messageId: string): boolean => {
      for (const actor of this.actors.values()) {
        if (actor.contextAssistMessageIds.has(messageId)) return true
      }
      return false
    },
    add: (messageId: string, executorId = 'unknown'): void => {
      this.actor(executorId).contextAssistMessageIds.add(messageId)
    },
    delete: (messageId: string): boolean => {
      let deleted = false
      for (const actor of this.actors.values()) deleted = actor.contextAssistMessageIds.delete(messageId) || deleted
      return deleted
    },
  }

  actor(executorId: string): ExecutorActor {
    let actor = this.actors.get(executorId)
    if (!actor) {
      actor = new ExecutorActor()
      this.actors.set(executorId, actor)
    }
    return actor
  }

  enqueue<T>(executorId: string, task: () => Promise<T> | T): Promise<T> {
    return this.actor(executorId).enqueue(task)
  }

  setObservedWindow(executorId: string, active: boolean): void {
    this.actor(executorId).setObserved(active)
  }

  tryEnterObservedWindow(executorId: string, seq?: number): number | null {
    return this.actor(executorId).tryEnterObserved(seq)
  }

  exitObservedWindow(executorId: string, expectedGeneration?: number): boolean {
    const actor = this.actors.get(executorId)
    return actor ? actor.clearObserved(expectedGeneration) : false
  }

  enterPostHocWindow(executorId: string, seq?: number): number {
    return this.actor(executorId).setPostHoc(seq)
  }

  exitPostHocWindow(executorId: string, expectedGeneration?: number): boolean {
    const actor = this.actors.get(executorId)
    return actor ? actor.clearPostHoc(expectedGeneration) : false
  }

  enterContinuedWindow(executorId: string, ticketId: string | null, seq?: number): number {
    return this.actor(executorId).setContinued(ticketId, seq)
  }

  exitContinuedWindow(executorId: string, expectedGeneration?: number): boolean {
    const actor = this.actors.get(executorId)
    return actor ? actor.clearContinued(expectedGeneration) : false
  }

  isCurrentGeneration(executorId: string, generation: number): boolean {
    return this.actors.get(executorId)?.isCurrentGeneration(generation) ?? false
  }

  clearAnyWindow(executorId: string): void {
    const actor = this.actors.get(executorId)
    if (!actor) return
    const verdict = actor.verdictEntry()
    if (verdict) this.verdictExecutors.delete(verdict.ticketId)
    actor.clearAnyWindow()
  }

  deferredEventCount(executorId: string): number {
    return this.actors.get(executorId)?.deferredEvents.length ?? 0
  }

  clearDeferred(executorId: string): void {
    const actor = this.actors.get(executorId)
    if (!actor) return
    actor.deferredEvents = []
    actor.overflowNeedsReplay = false
  }

  clearTurnScopedSets(): void {
    this.usedContextAssistTicketIds.clear()
  }
}
