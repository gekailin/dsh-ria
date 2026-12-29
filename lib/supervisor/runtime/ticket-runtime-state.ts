import type { ExecutorEvent, InputOrigin } from '../../executor/types.ts'
import type { TurnEndSnapshot } from '../ports.ts'

export interface ActiveVerdictEntry {
  ticketId: string
  executorId: string
  attemptNo: number
  claimedSeq: number
  endSeq: number
  commitSeq: number | null
  baseVersion: number
  snapshot: TurnEndSnapshot
  transientRetry: boolean
  transientError: string | null
  allowWaitingBackground: boolean
}

export interface TurnInput {
  seq: number
  text: string
  origin: InputOrigin
  messageId?: string
  contextAssist: boolean
}

/**
 * In-memory coordination state owned by the ticket engine. Keeping it explicit
 * makes the lifecycle of turn windows, deferred executor events and cancellation
 * cleanup reviewable without reading the whole engine implementation.
 */
export class TicketRuntimeState {
  readonly activeVerdicts = new Map<string, ActiveVerdictEntry>()
  readonly postHocBusy = new Set<string>()
  readonly continuedResumeBusy = new Set<string>()
  readonly deferredEvents = new Map<string, ExecutorEvent[]>()
  readonly overflowNeedsReplay = new Set<string>()
  readonly drainingExecutors = new Set<string>()
  readonly deferredSteeringTurnEnd = new Map<string, Extract<ExecutorEvent, { type: 'turn_end' }>>()
  readonly expectStoppedAbort = new Set<string>()
  readonly turnInputs = new Map<string, TurnInput[]>()
  readonly usedContextAssistTicketIds = new Set<string>()
  readonly contextAssistMessageIds = new Set<string>()

  deferredEventCount(executorId: string): number {
    return this.deferredEvents.get(executorId)?.length ?? 0
  }

  clearDeferred(executorId: string): void {
    this.deferredEvents.delete(executorId)
    this.overflowNeedsReplay.delete(executorId)
  }

  clearTurnScopedSets(): void {
    this.usedContextAssistTicketIds.clear()
  }
}
