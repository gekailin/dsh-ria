import type { ExecutorEvent } from '../../executor/types.ts'
import type { Ticket } from '../../storage/types.ts'
import type { TurnEndSnapshot } from '../ports.ts'
import type { ObservedSlotManager } from './observed-slot.ts'
import type { TicketDispatcher } from './ticket-dispatcher.ts'
import type { TicketReconciler } from './ticket-reconciler.ts'
import type { TicketEngineDeps } from './ticket-engine.ts'
import type { ActiveVerdictEntry, TicketRuntimeState } from './ticket-runtime-state.ts'
import type { TicketNotifier } from './ticket-notifier.ts'
import type { TicketEffectExit } from './ticket-effect-exit.ts'
import type { TicketIngress } from './ticket-ingress.ts'
import type { TicketVerdictWindow } from './ticket-verdict-window.ts'
import type { TicketStopController } from './ticket-stop-controller.ts'
import type { TicketSteerController } from './ticket-steer-controller.ts'
import type { TicketPostHocController } from './ticket-posthoc.ts'
import type { ReleaseMode } from './ticket-transitions.ts'
import type { ExecutorResetOptions, ExecutorResetReason, ExecutorResetResult } from './executor-reset.ts'

/** Narrow host surface shared by the split ticket-runtime controllers. */
export interface TicketEngineHost {
  readonly deps: TicketEngineDeps
  readonly state: TicketRuntimeState
  readonly notifier: TicketNotifier
  readonly effects: TicketEffectExit
  readonly dispatcher: TicketDispatcher
  readonly reconciler: TicketReconciler
  observed: ObservedSlotManager | null
  readonly ingress: TicketIngress
  readonly verdict: TicketVerdictWindow
  readonly stop: TicketStopController
  readonly steer: TicketSteerController
  readonly postHoc: TicketPostHocController
  runningTicket(executorId: string): Ticket | null
  hasRunningTicket(executorId: string): boolean
  hasOccupancy(executorId: string): boolean
  activeVerdictForExecutor(executorId: string): ActiveVerdictEntry | undefined
  isExecutorPaused(executorId: string): boolean
  hasDeferredTurnEnd(executorId: string): boolean
  hasDeferredHumanInput(executorId: string): boolean
  hasDeferredBacklog(executorId: string): boolean
  peekDeferredTurnEnd(executorId: string): TurnEndSnapshot | null
  enqueueDeferred(executorId: string, event: ExecutorEvent, front?: boolean): void
  clearDeferredState(executorId: string): void
  drainDeferred(executorId: string): Promise<void>
  syncManagedForDriver(driverId?: string): Promise<void>
  recordTurnInput(event: Extract<ExecutorEvent, { type: 'input_committed' }>, contextAssist: boolean): void
  postSettlement(
    ticket: Ticket,
    opts: { claimed: boolean; executorId: string | null; release: ReleaseMode; reason?: string },
  ): void
  resetExecutorRuntime(executorId: string, reason: ExecutorResetReason, options?: ExecutorResetOptions): ExecutorResetResult
  applyRelease(executorId: string, release: ReleaseMode, excludeTicketIds?: ReadonlySet<string>): Promise<void>
  queueOrphanMessageCleanup(executorId: string, messageIds: readonly string[], effects: Array<() => Promise<void>>): void
  applyOptionalTopicTitleSync(topicId: string, topicTitle: string | null | undefined, now: number): void
  replayExecutorSince(executorId: string, afterSeq: number): Promise<void>
}
