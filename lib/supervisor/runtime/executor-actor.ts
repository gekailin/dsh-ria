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

type TurnEndEvent = Extract<ExecutorEvent, { type: 'turn_end' }>

export type ExecutorWindow =
  | { kind: 'idle'; generation: number }
  | { kind: 'verdict'; ticketId: string; entry: ActiveVerdictEntry; generation: number }
  | { kind: 'posthoc'; generation: number }
  | { kind: 'continued'; ticketId: string | null; generation: number }
  | { kind: 'observed'; generation: number }

/**
 * One serialized runtime state for a single executor. Windows are a discriminated
 * union (idle / verdict / posthoc / continued / observed); the deferred-event
 * queue is the executor mailbox. Generation increments on every window change.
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

  private advance(): number {
    const generation = this.window.generation + 1
    return generation
  }

  private setIdle(): void {
    this.window = { kind: 'idle', generation: this.advance() }
  }

  setVerdict(entry: ActiveVerdictEntry): void {
    this.window = { kind: 'verdict', ticketId: entry.ticketId, entry, generation: this.advance() }
  }

  verdictEntry(): ActiveVerdictEntry | null {
    return this.window.kind === 'verdict' ? this.window.entry : null
  }

  clearVerdict(ticketId: string): boolean {
    if (this.window.kind !== 'verdict' || this.window.ticketId !== ticketId) return false
    this.setIdle()
    return true
  }

  setPostHoc(): void {
    this.window = { kind: 'posthoc', generation: this.advance() }
  }

  isPostHoc(): boolean {
    return this.window.kind === 'posthoc'
  }

  clearPostHoc(): boolean {
    if (this.window.kind !== 'posthoc') return false
    this.setIdle()
    return true
  }

  setContinued(ticketId: string | null): void {
    this.window = { kind: 'continued', ticketId, generation: this.advance() }
  }

  isContinued(): boolean {
    return this.window.kind === 'continued'
  }

  clearContinued(): boolean {
    if (this.window.kind !== 'continued') return false
    this.setIdle()
    return true
  }

  setObserved(active: boolean): void {
    if (active) {
      if (this.window.kind === 'idle') this.window = { kind: 'observed', generation: this.advance() }
    } else if (this.window.kind === 'observed') {
      this.setIdle()
    }
  }

  /** Serialize executor-scoped work through this actor's FIFO mailbox. */
  enqueue<T>(task: () => Promise<T> | T): Promise<T> {
    const run = this.mailbox.then(task)
    this.mailbox = run.then(() => undefined, () => undefined)
    return run
  }
}
