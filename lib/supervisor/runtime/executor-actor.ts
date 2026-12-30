import type { ExecutorEvent, InputOrigin } from '../../executor/types.ts'
import { RiaInvariantError } from '../../storage/rules.ts'
import type { ObservedTurnMessage, TurnEndSnapshot } from '../ports.ts'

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

/** All state whose lifetime is exactly the current executor turn. */
export interface ExecutorTurnContext {
  inputs: TurnInput[]
  heldTurnEnd: TurnEndEvent | null
  expectStoppedAbort: boolean
  deliveredRefKeys: Set<string>
  /** A plain forward started this turn with no running ticket; never post-hoc attribute it. */
  forwardTurn: boolean
}

/** Payload owned by the active observed window, including its cancellation handle. */
export interface ObservedWindowPayload {
  abort: AbortController
  message: ObservedTurnMessage
}

export type ExecutorWindow =
  | { kind: 'idle'; generation: number }
  | { kind: 'verdict'; ticketId: string; entry: ActiveVerdictEntry; generation: number }
  | { kind: 'posthoc'; seq?: number; generation: number }
  | { kind: 'continued'; ticketId: string | null; seq?: number; generation: number }
  | { kind: 'observed'; seq?: number; slot?: ObservedWindowPayload; generation: number }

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
  readonly turn: ExecutorTurnContext = {
    inputs: [],
    heldTurnEnd: null,
    expectStoppedAbort: false,
    deliveredRefKeys: new Set(),
    forwardTurn: false,
  }
  private ignoringCurrentTurn = false
  private mailbox: Promise<void> = Promise.resolve()

  // Compatibility accessors: older facades still read these names, but the
  // structured ExecutorTurnContext above is the single owner of the data.
  get heldTurnEnd(): TurnEndEvent | null {
    return this.turn.heldTurnEnd
  }

  set heldTurnEnd(event: TurnEndEvent | null) {
    this.turn.heldTurnEnd = event
  }

  get expectStoppedAbort(): boolean {
    return this.turn.expectStoppedAbort
  }

  set expectStoppedAbort(value: boolean) {
    this.turn.expectStoppedAbort = value
  }

  get turnInputs(): TurnInput[] {
    return this.turn.inputs
  }

  set turnInputs(inputs: TurnInput[]) {
    this.turn.inputs = inputs
  }

  /** Atomically clear every field scoped to the current executor turn. */
  resetTurnContext(options: { keepExpectStoppedAbort?: boolean } = {}): void {
    this.turn.inputs = []
    this.turn.heldTurnEnd = null
    this.turn.deliveredRefKeys.clear()
    this.turn.forwardTurn = false
    if (options.keepExpectStoppedAbort !== true) this.turn.expectStoppedAbort = false
  }

  get forwardTurn(): boolean {
    return this.turn.forwardTurn
  }

  set forwardTurn(value: boolean) {
    this.turn.forwardTurn = value
  }

  getDeliveredRefKeys(): Set<string> {
    return new Set(this.turn.deliveredRefKeys)
  }

  addDeliveredRefKey(key: string): void {
    this.turn.deliveredRefKeys.add(key)
  }

  addDeliveredRefKeys(keys: Iterable<string>): void {
    for (const key of keys) this.turn.deliveredRefKeys.add(key)
  }

  /** Return the delivered keys in sorted order and clear them in the same step. */
  consumeDeliveredRefKeys(): string[] {
    const keys = [...this.turn.deliveredRefKeys].sort()
    this.turn.deliveredRefKeys.clear()
    return keys
  }

  clearDeliveredRefKeys(): void {
    this.turn.deliveredRefKeys.clear()
  }

  isIgnoringCurrentTurn(): boolean {
    return this.ignoringCurrentTurn
  }

  setIgnoringCurrentTurn(value: boolean): void {
    this.ignoringCurrentTurn = value
  }

  clearIgnoringCurrentTurn(): void {
    this.ignoringCurrentTurn = false
  }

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
    if (previous === 'observed') this.abortObservedSlot()
    if (previous !== 'idle') this.setIdle()
    this.ignoringCurrentTurn = false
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

  tryEnterObserved(seq?: number, slot?: ObservedWindowPayload): number | null {
    if (this.window.kind !== 'idle') return null
    const generation = this.advance()
    this.window = {
      kind: 'observed',
      ...(seq !== undefined ? { seq } : {}),
      ...(slot !== undefined ? { slot } : {}),
      generation,
    }
    return generation
  }

  observedSlot(): ObservedWindowPayload | null {
    return this.window.kind === 'observed' ? this.window.slot ?? null : null
  }

  private abortObservedSlot(): void {
    if (this.window.kind !== 'observed') return
    const slot = this.window.slot
    if (!slot) return
    try { slot.abort.abort() } catch { /* abort observers must not break window cleanup */ }
  }

  clearObserved(expectedGeneration?: number): boolean {
    if (this.window.kind !== 'observed') return false
    if (expectedGeneration !== undefined && this.window.generation !== expectedGeneration) return false
    this.abortObservedSlot()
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
