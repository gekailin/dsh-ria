import type { ActiveVerdictEntry, ExecutorActor, ExecutorWindow } from './executor-actor.ts'

export type ExecutorResetReason =
  | 'closed'
  | 'archived'
  | 'stop_running'
  | 'batch_cancel_running'
  | 'unfollow_empty'
  | 'unfollow_keep_tickets'
  | 'reconcile_fail_closed'

export type ExecutorResetWindowMode = 'any' | 'verdict' | 'observed'
export type ExecutorResetLiveDecision =
  | 'settle_cancelled'
  | 'settle_reject'
  | 'settle_all_unfollow'
  | 'settle_unowned_unfollow'
  | 'none'

export interface ExecutorResetOptions {
  /** Only for stop_running / batch_cancel_running: whether the driver turn itself is aborted. */
  abortTurn?: boolean
}

export interface ExecutorResetPolicy {
  /** Which window kinds may be cleared while leaving unrelated windows intact. */
  window: ExecutorResetWindowMode
  clearDeferred: boolean
  clearTurnContext: boolean
  expectStoppedAbort: 'clear' | 'abortTurn' | 'keep'
  liveDecision: ExecutorResetLiveDecision
}

export interface ExecutorResetResult {
  previousWindow: ExecutorWindow['kind']
  verdict: ActiveVerdictEntry | null
  hadObservedSlot: boolean
}

/**
 * The single reset table for an executor leaving its current runtime. Every
 * teardown/stop/unfollow/reconcile-fail-closed entry uses one row instead of
 * hand-copying a subset of resets.
 */
export function executorResetPolicy(reason: ExecutorResetReason): ExecutorResetPolicy {
  switch (reason) {
    case 'closed':
    case 'archived':
      return { window: 'any', clearDeferred: true, clearTurnContext: true, expectStoppedAbort: 'clear', liveDecision: 'settle_cancelled' }
    case 'stop_running':
      return { window: 'verdict', clearDeferred: false, clearTurnContext: true, expectStoppedAbort: 'abortTurn', liveDecision: 'settle_reject' }
    case 'batch_cancel_running':
      return { window: 'verdict', clearDeferred: false, clearTurnContext: true, expectStoppedAbort: 'abortTurn', liveDecision: 'settle_reject' }
    case 'unfollow_empty':
      return { window: 'any', clearDeferred: true, clearTurnContext: true, expectStoppedAbort: 'clear', liveDecision: 'settle_all_unfollow' }
    case 'unfollow_keep_tickets':
      return { window: 'observed', clearDeferred: false, clearTurnContext: false, expectStoppedAbort: 'keep', liveDecision: 'settle_unowned_unfollow' }
    case 'reconcile_fail_closed':
      return { window: 'any', clearDeferred: true, clearTurnContext: true, expectStoppedAbort: 'clear', liveDecision: 'settle_cancelled' }
  }
}

/** Apply the actor-owned part of one reset row; caller must hold the executor lock. */
export function applyExecutorReset(
  actor: ExecutorActor,
  reason: ExecutorResetReason,
  options: ExecutorResetOptions = {},
): { policy: ExecutorResetPolicy; result: ExecutorResetResult } {
  const policy = executorResetPolicy(reason)
  const previousWindow = actor.windowState.kind
  const hadObservedSlot = previousWindow === 'observed'
  const verdict = actor.verdictEntry()
  if (policy.window === 'any') {
    actor.clearAnyWindow()
  } else if (policy.window === 'verdict') {
    const window = actor.windowState
    if (window.kind === 'verdict') actor.clearVerdict(window.ticketId)
  } else {
    actor.clearObserved()
  }
  actor.clearIgnoringCurrentTurn()
  if (policy.clearDeferred) {
    actor.deferredEvents = []
    actor.overflowNeedsReplay = false
  }
  if (policy.clearTurnContext) {
    actor.resetTurnContext({ keepExpectStoppedAbort: policy.expectStoppedAbort === 'abortTurn' })
  }
  if (policy.expectStoppedAbort === 'abortTurn' && options.abortTurn === true) {
    actor.expectStoppedAbort = true
  }
  return { policy, result: { previousWindow, verdict, hadObservedSlot } }
}