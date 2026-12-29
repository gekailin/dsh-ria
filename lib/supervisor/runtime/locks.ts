import { AsyncLocalStorage } from 'node:async_hooks'

export type LockLayer = 'plan' | 'ticket' | 'executor'

const LAYER_ORDER: Record<LockLayer, number> = { plan: 0, ticket: 1, executor: 2 }

interface HeldLock {
  layer: LockLayer
  key: string
}

interface LockContext {
  held: HeldLock[]
}

export class LockOrderError extends Error {
  override readonly name = 'LockOrderError'
}

function lockKey(layer: LockLayer, key: string): string {
  return layer + ':' + key
}

/**
 * Millisecond lock manager with a strict one-way order:
 * withPlanLock -> withTicketLock -> withExecutorLock.
 * At most one lock per layer may be held by an async call chain.
 */
export class LockManager {
  private readonly als = new AsyncLocalStorage<LockContext>()
  private readonly tails = new Map<string, Promise<void>>()

  heldLocks(): HeldLock[] {
    return this.als.getStore()?.held.map(lock => ({ ...lock })) ?? []
  }

  private async withLock<T>(layer: LockLayer, key: string, fn: () => T | Promise<T>): Promise<T> {
    const context = this.als.getStore()
    const held = context?.held ?? []
    const nextLayer = LAYER_ORDER[layer]
    for (const current of held) {
      if (LAYER_ORDER[current.layer] >= nextLayer) {
        throw new LockOrderError(
          `lock order violation: cannot acquire ${layer} lock(${key}) while holding ${current.layer} lock(${current.key}); required order is plan -> ticket -> executor and at most one lock per layer`,
        )
      }
    }
    const resource = lockKey(layer, key)
    const previous = this.tails.get(resource) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const tail = previous.then(() => gate)
    this.tails.set(resource, tail)
    await previous
    const nextContext: LockContext = { held: [...held, { layer, key }] }
    try {
      return await this.als.run(nextContext, () => fn())
    } finally {
      release()
      if (this.tails.get(resource) === tail) this.tails.delete(resource)
    }
  }

  withPlanLock<T>(planId: string, fn: () => T | Promise<T>): Promise<T> {
    return this.withLock('plan', planId, fn)
  }

  withTicketLock<T>(ticketId: string, fn: () => T | Promise<T>): Promise<T> {
    return this.withLock('ticket', ticketId, fn)
  }

  withExecutorLock<T>(executorId: string, fn: () => T | Promise<T>): Promise<T> {
    return this.withLock('executor', executorId, fn)
  }

  /** Run background work outside any inherited lock context. */
  async outside<T>(fn: () => T | Promise<T>): Promise<T> {
    return await this.als.run({ held: [] }, fn)
  }
}

export interface TaskTrackerOptions {
  /** Observer invoked once for each rejected tracked task (must not throw). */
  onError?: (error: unknown) => void
  /** Maximum number of recent failures kept for diagnostics; oldest are evicted first. */
  maxRecentErrors?: number
}

/** Shared deterministic tracker for fire-and-forget async tasks (zero timers). */
export class TaskTracker {
  private readonly pending = new Set<Promise<unknown>>()
  private readonly failures: unknown[] = []
  private readonly onError?: (error: unknown) => void
  private readonly maxRecentErrors: number

  constructor(options: TaskTrackerOptions = {}) {
    this.onError = options.onError
    const max = options.maxRecentErrors
    this.maxRecentErrors = typeof max === 'number' && Number.isFinite(max) ? Math.max(1, Math.floor(max)) : 20
  }

  get size(): number {
    return this.pending.size
  }

  /** Bounded snapshot of the most recent background task rejections. */
  recentErrors(): readonly unknown[] {
    return [...this.failures]
  }

  track<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise)
    promise.then(
      () => { this.pending.delete(promise) },
      (error: unknown) => {
        this.pending.delete(promise)
        this.failures.push(error)
        if (this.failures.length > this.maxRecentErrors) {
          this.failures.splice(0, this.failures.length - this.maxRecentErrors)
        }
        try {
          this.onError?.(error)
        } catch { /* an observer failure must not break task tracking */ }
      },
    )
    return promise
  }

  async drain(maxRounds = 200): Promise<void> {
    for (let round = 0; round < maxRounds && this.pending.size > 0; round += 1) {
      const snapshot = [...this.pending]
      await Promise.allSettled(snapshot)
    }
  }
}
