import type { CommittedDomainEvent } from './domain-events.ts'
import type { RiaStorage } from './storage.ts'

/**
 * The storage surface actually used by the supervisor layer. Keeping this port
 * explicit stops new supervisor code from silently depending on unrelated SQLite
 * internals while leaving RiaStorage as the only transaction owner.
 */
export type SupervisorStorage = Pick<
  RiaStorage,
  | 'appendTicketEvent'
  | 'applyExecutorMetaPatch'
  | 'backfillContinuedTicketId'
  | 'close'
  | 'commitTicketBatch'
  | 'completeDispatch'
  | 'deleteContinuedQuestion'
  | 'deletePendingDispatch'
  | 'findLastTopicIdForPlan'
  | 'getCognition'
  | 'getContinuedQuestion'
  | 'getExecutor'
  | 'getPendingDispatch'
  | 'getPlan'
  | 'getTicket'
  | 'getTopic'
  | 'getWorkspaceByLocator'
  | 'hasActiveTicketsForExecutor'
  | 'listActivePlans'
  | 'listCognitions'
  | 'listContinuedQuestionsByExecutor'
  | 'listExecutors'
  | 'listExecutorsByDriver'
  | 'listInspectorUncleanTickets'
  | 'listOpenTicketsForExecutor'
  | 'listOpenTicketsWithoutExecutor'
  | 'listOpenTicketsWithoutExecutorByDriver'
  | 'listPendingDispatchesByExecutor'
  | 'listPlans'
  | 'listRunningTicketsByLocator'
  | 'listRunningTicketsForExecutor'
  | 'listTickets'
  | 'listTicketsByPlan'
  | 'listTicketsByStatuses'
  | 'listWorkspaces'
  | 'markPlanTriggerFired'
  | 'maxTicketUpdatedAt'
  | 'pauseActivePlansForTickets'
  | 'pauseExecutingActivePlans'
  | 'putContinuedQuestion'
  | 'putPendingDispatch'
  | 'removeExecutorSessionMetadata'
  | 'riaRoot'
  | 'setExecutorMode'
  | 'setPlanTrigger'
  | 'settleTicket'
  | 'transaction'
  | 'updateExecutorObservedSeq'
  | 'updateTopicTitle'
  | 'updateWorkspace'
  | 'upsertExecutor'
>

/**
 * Runtime-facing SupervisorStorage adapter over a pure RiaStorage instance.
 * Every domain-event-producing write (or outer transaction) forwards its
 * committed events once SQLite COMMIT completes; direct writes on the raw
 * RiaStorage instance remain pure and side-effect free.
 */
export function createSupervisorStorage(
  inner: RiaStorage,
  onCommitted: (events: readonly CommittedDomainEvent[]) => void,
): SupervisorStorage {
  const runWrite = <T>(fn: () => T): T => {
    const { result, events } = inner.transactionWithEvents(fn)
    if (events.length > 0) {
      try { onCommitted(events) } catch { /* effects never break a committed transaction */ }
    }
    return result
  }

  return {
    get riaRoot() { return inner.riaRoot },
    close: () => inner.close(),
    transaction: <T>(fn: () => T): T => runWrite(fn),
    appendTicketEvent: (draft, expectedVersion, advanceCursor, notificationReason) =>
      runWrite(() => inner.appendTicketEvent(draft, expectedVersion, advanceCursor, notificationReason)),
    settleTicket: (ticketId, status, payload, actor, at, expectedVersion, advanceCursor, notificationReason) =>
      runWrite(() => inner.settleTicket(ticketId, status, payload, actor, at, expectedVersion, advanceCursor, notificationReason)),
    completeDispatch: input => runWrite(() => inner.completeDispatch(input)),
    commitTicketBatch: input => runWrite(() => inner.commitTicketBatch(input)),
    applyExecutorMetaPatch: (executorId, patch, at) => inner.applyExecutorMetaPatch(executorId, patch, at),
    backfillContinuedTicketId: (executorId, ticketId) => inner.backfillContinuedTicketId(executorId, ticketId),
    deleteContinuedQuestion: callId => inner.deleteContinuedQuestion(callId),
    deletePendingDispatch: ticketId => inner.deletePendingDispatch(ticketId),
    findLastTopicIdForPlan: planId => inner.findLastTopicIdForPlan(planId),
    getCognition: cognitionId => inner.getCognition(cognitionId),
    getContinuedQuestion: callId => inner.getContinuedQuestion(callId),
    getExecutor: executorId => inner.getExecutor(executorId),
    getPendingDispatch: ticketId => inner.getPendingDispatch(ticketId),
    getPlan: planId => inner.getPlan(planId),
    getTicket: ticketId => inner.getTicket(ticketId),
    getTopic: topicId => inner.getTopic(topicId),
    getWorkspaceByLocator: (driverId, cwd) => inner.getWorkspaceByLocator(driverId, cwd),
    hasActiveTicketsForExecutor: executorId => inner.hasActiveTicketsForExecutor(executorId),
    listActivePlans: () => inner.listActivePlans(),
    listCognitions: () => inner.listCognitions(),
    listContinuedQuestionsByExecutor: executorId => inner.listContinuedQuestionsByExecutor(executorId),
    listExecutors: () => inner.listExecutors(),
    listExecutorsByDriver: driverId => inner.listExecutorsByDriver(driverId),
    listInspectorUncleanTickets: () => inner.listInspectorUncleanTickets(),
    listOpenTicketsForExecutor: executorId => inner.listOpenTicketsForExecutor(executorId),
    listOpenTicketsWithoutExecutor: () => inner.listOpenTicketsWithoutExecutor(),
    listOpenTicketsWithoutExecutorByDriver: driverId => inner.listOpenTicketsWithoutExecutorByDriver(driverId),
    listPendingDispatchesByExecutor: executorId => inner.listPendingDispatchesByExecutor(executorId),
    listPlans: () => inner.listPlans(),
    listRunningTicketsByLocator: (driverId, cwd, excludeTicketId) =>
      inner.listRunningTicketsByLocator(driverId, cwd, excludeTicketId),
    listRunningTicketsForExecutor: executorId => inner.listRunningTicketsForExecutor(executorId),
    listTickets: () => inner.listTickets(),
    listTicketsByPlan: planId => inner.listTicketsByPlan(planId),
    listTicketsByStatuses: statuses => inner.listTicketsByStatuses(statuses),
    listWorkspaces: () => inner.listWorkspaces(),
    markPlanTriggerFired: (planId, firedAt, scheduleId, at) => inner.markPlanTriggerFired(planId, firedAt, scheduleId, at),
    maxTicketUpdatedAt: () => inner.maxTicketUpdatedAt(),
    pauseActivePlansForTickets: (ticketIds, at, reason) => inner.pauseActivePlansForTickets(ticketIds, at, reason),
    pauseExecutingActivePlans: (at, reason) => inner.pauseExecutingActivePlans(at, reason),
    putContinuedQuestion: row => inner.putContinuedQuestion(row),
    putPendingDispatch: row => inner.putPendingDispatch(row),
    removeExecutorSessionMetadata: (executorId, at) => inner.removeExecutorSessionMetadata(executorId, at),
    setExecutorMode: (executorId, mode, at) => inner.setExecutorMode(executorId, mode, at),
    setPlanTrigger: (planId, trigger, at) => inner.setPlanTrigger(planId, trigger, at),
    updateExecutorObservedSeq: (executorId, seq, at) => inner.updateExecutorObservedSeq(executorId, seq, at),
    updateTopicTitle: (topicId, title, at) => inner.updateTopicTitle(topicId, title, at),
    updateWorkspace: workspace => inner.updateWorkspace(workspace),
    upsertExecutor: executor => inner.upsertExecutor(executor),
  }
}
