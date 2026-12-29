import type { ExecutorEvent, InputOrigin } from '../../executor/types.ts'
import { RiaInvariantError } from '../../storage/rules.ts'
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
  generation?: number
}

export interface TurnInput {
  seq: number
  text: string
  origin: InputOrigin
  messageId?: string
  contextAssist: boolean
}

type TurnEndEvent = Extract<ExecutorEvent, { type: 'turn_end' }>

export type ExecutorWindow =
  | { kind: 'idle'; generation: number }
  | { kind: 'verdict'; ticketId: string; entry: ActiveVerdictEntry; generation: number }
  | { kind: 'posthoc'; seq?: number; generation: number }
  | { kind: 'continued'; ticketId: string | null; seq?: number; generation: number }
  | { kind: 'observed'; seq?: number; generation: number }

/**
 * One serialized runtime state for a single executor. Windows are a strict
 * mutually exclusive union (idle / verdict / posthoc / continued / observed):
 * entering a new window requires idle, and every transition advances generation
 * so stale async completions can never commit or clear a newer window.
 */
export class ExecutorActor {
  private window: ExecutorWindow = { kind: 'idle', generation: 0 }
  deferredEvents: ExecutorEvent[] = []
  overflowNeedsReplay = false
  draining = false
  heldTurnEnd: TurnEndEvent | null = null
  expectStoppedAbort = false
  turnInputs: TurnInput[] = []
  readonly contextAssistMessageIds = new Set<string>()
  private mailbox: Promise<void> = Promise.resolve()

  get windowState(): ExecutorWindow {
    return this.window
  }

  get generation(): number {
    return this.window.generation
  }

  isCurrentGeneration(generation: number): boolean {
    return this.window.generation === generation
  }

  /** Highest sequence number owned by the currently active judgment window, if any. */
  activeWindowSeq(): number | null {
    if (this.window.kind === 'verdict') return this.window.entry.endSeq
    if (this.window.kind === 'posthoc' || this.window.kind === 'continued' || this.window.kind === 'observed') {
      return this.window.seq ?? null
    }
    return null
  }

  private advance(): number {
    return this.window.generation + 1
  }

  private assertIdleFor(nextKind: Exclude<ExecutorWindow['kind'], 'idle'>): void {
    if (this.window.kind !== 'idle') {
      throw new RiaInvariantError(
        `executor window transition violation: cannot enter ${nextKind} while ${this.window.kind} is active (gen=${this.window.generation})`,
      )
    }
  }

  private setIdle(): void {
    this.window = { kind: 'idle', generation: this.advance() }
  }

  clearAnyWindow(): ExecutorWindow['kind'] {
    const previous = this.window.kind
    if (previous !== 'idle') this.setIdle()
    return previous
  }

  setVerdict(entry: ActiveVerdictEntry): number {
    this.assertIdleFor('verdict')
    const generation = this.advance()
    entry.generation = generation
    this.window = { kind: 'verdict', ticketId: entry.ticketId, entry, generation }
    return generation
  }

  verdictEntry(): ActiveVerdictEntry | null {
    return this.window.kind === 'verdict' ? this.window.entry : null
  }

  clearVerdict(ticketId: string, expectedGeneration?: number): boolean {
    if (this.window.kind !== 'verdict' || this.window.ticketId !== ticketId) return false
    if (expectedGeneration !== undefined && this.window.generation !== expectedGeneration) return false
    this.setIdle()
    return true
  }

  setPostHoc(seq?: number): number {
    this.assertIdleFor('posthoc')
    const generation = this.advance()
    this.window = { kind: 'posthoc', ...(seq !== undefined ? { seq } : {}), generation }
    return generation
  }

  isPostHoc(): boolean {
    return this.window.kind === 'posthoc'
  }

  clearPostHoc(expectedGeneration?: number): boolean {
    if (this.window.kind !== 'posthoc') return false
    if (expectedGeneration !== undefined && this.window.generation !== expectedGeneration) return false
    this.setIdle()
    return true
  }

  setContinued(ticketId: string | null, seq?: number): number {
    this.assertIdleFor('continued')
    const generation = this.advance()
    this.window = { kind: 'continued', ticketId, ...(seq !== undefined ? { seq } : {}), generation }
    return generation
  }

  isContinued(): boolean {
    return this.window.kind === 'continued'
  }

  clearContinued(expectedGeneration?: number): boolean {
    if (this.window.kind !== 'continued') return false
    if (expectedGeneration !== undefined && this.window.generation !== expectedGeneration) return false
    this.setIdle()
    return true
  }

  tryEnterObserved(seq?: number): number | null {
    if (this.window.kind !== 'idle') return null
    const generation = this.advance()
    this.window = { kind: 'observed', ...(seq !== undefined ? { seq } : {}), generation }
    return generation
  }

  clearObserved(expectedGeneration?: number): boolean {
    if (this.window.kind !== 'observed') return false
    if (expectedGeneration !== undefined && this.window.generation !== expectedGeneration) return false
    this.setIdle()
    return true
  }

  setObserved(active: boolean): void {
    if (active) {
      this.assertIdleFor('observed')
      this.window = { kind: 'observed', generation: this.advance() }
    } else {
      this.clearObserved()
    }
  }

  /** Serialize executor-scoped ingress steps through this actor's FIFO mailbox. */
  enqueue<T>(task: () => Promise<T> | T): Promise<T> {
    const run = this.mailbox.then(task)
    this.mailbox = run.then(() => undefined, () => undefined)
    return run
  }
}
