import type { CommittedDomainEvent } from './domain-events.ts'
import type { RiaStorage } from './storage.ts'

/**
 * The storage surface actually used by the supervisor layer. Keeping this port
 * explicit stops new supervisor code from silently depending on unrelated SQLite
 * internals while leaving RiaStorage as the only transaction owner.
 */
export type SupervisorStorage = Pick<
  RiaStorage,
  | 'allCognitionEvents'
  | 'allTicketEvents'
  | 'appendTicketEvent'
  | 'applyExecutorMetaPatch'
  | 'backfillContinuedTicketId'
  | 'close'
  | 'commitCognitionBatch'
  | 'commitTicketBatch'
  | 'completeDispatch'
  | 'deleteContinuedQuestion'
  | 'deletePendingDispatch'
  | 'deletePlan'
  | 'findLastTopicIdForPlan'
  | 'getCognition'
  | 'getContinuedQuestion'
  | 'getExecutor'
  | 'getPendingDispatch'
  | 'getPlan'
  | 'getReflectionRun'
  | 'getTicket'
  | 'getTopic'
  | 'getWorkspace'
  | 'getWorkspaceByLocator'
  | 'hasActiveTicketsForExecutor'
  | 'insertPlan'
  | 'insertWorkspace'
  | 'listActivePlans'
  | 'listCognitionEvents'
  | 'listCognitions'
  | 'listContinuedQuestions'
  | 'listContinuedQuestionsByExecutor'
  | 'listExecutors'
  | 'listExecutorsByDriver'
  | 'listInspectorUncleanTickets'
  | 'listOpenTickets'
  | 'listOpenTicketsForExecutor'
  | 'listOpenTicketsWithoutExecutor'
  | 'listOpenTicketsWithoutExecutorByDriver'
  | 'listPendingDispatches'
  | 'listPendingDispatchesByExecutor'
  | 'listPlans'
  | 'listReflectionRuns'
  | 'listRunningTickets'
  | 'listRunningTicketsByLocator'
  | 'listRunningTicketsForExecutor'
  | 'listTicketEvents'
  | 'listTickets'
  | 'listTicketsByPlan'
  | 'listTicketsByStatuses'
  | 'listTopics'
  | 'listWorkspaces'
  | 'markPlanTriggerFired'
  | 'maxTicketUpdatedAt'
  | 'pauseActivePlansForTickets'
  | 'pauseExecutingActivePlans'
  | 'putContinuedQuestion'
  | 'putPendingDispatch'
  | 'putReflectionRun'
  | 'removeExecutorSessionMetadata'
  | 'riaRoot'
  | 'setExecutorMode'
  | 'setPlanStatus'
  | 'setPlanTrigger'
  | 'settleTicket'
  | 'transaction'
  | 'updateExecutorObservedSeq'
  | 'updateExecutorTags'
  | 'updatePlan'
  | 'updateTopicTitle'
  | 'updateWorkspace'
  | 'upsertExecutor'
  | 'verifyLogProjections'
> & {
  /** Subscribe to committed cognition writes; listeners run synchronously after COMMIT and isolated from failures. */
  onCognitionsChanged(listener: () => void): () => void
}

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
  const cognitionListeners = new Set<() => void>()
  const notifyCognitionsChanged = (): void => {
    for (const listener of [...cognitionListeners]) {
      try { listener() } catch { /* projection observers never break a committed write */ }
    }
  }
  const runWrite = <T>(fn: () => T): T => {
    const { result, events } = inner.transactionWithEvents(fn)
    if (events.length > 0) {
      try { onCommitted(events) } catch { /* effects never break a committed transaction */ }
    }
    return result
  }

  return {
    get riaRoot() { return inner.riaRoot },
    allCognitionEvents: () => inner.allCognitionEvents(),
    allTicketEvents: () => inner.allTicketEvents(),
    close: () => inner.close(),
    transaction: <T>(fn: () => T): T => runWrite(fn),
    appendTicketEvent: (draft, expectedVersion, advanceCursor, notificationReason) =>
      runWrite(() => inner.appendTicketEvent(draft, expectedVersion, advanceCursor, notificationReason)),
    settleTicket: (ticketId, status, payload, actor, at, expectedVersion, advanceCursor, notificationReason) =>
      runWrite(() => inner.settleTicket(ticketId, status, payload, actor, at, expectedVersion, advanceCursor, notificationReason)),
    completeDispatch: input => runWrite(() => inner.completeDispatch(input)),
    commitCognitionBatch: input => {
      const result = inner.commitCognitionBatch(input)
      notifyCognitionsChanged()
      return result
    },
    commitTicketBatch: input => runWrite(() => inner.commitTicketBatch(input)),
    applyExecutorMetaPatch: (executorId, patch, at) => inner.applyExecutorMetaPatch(executorId, patch, at),
    backfillContinuedTicketId: (executorId, ticketId) => inner.backfillContinuedTicketId(executorId, ticketId),
    deleteContinuedQuestion: callId => inner.deleteContinuedQuestion(callId),
    deletePendingDispatch: ticketId => inner.deletePendingDispatch(ticketId),
    deletePlan: planId => inner.deletePlan(planId),
    findLastTopicIdForPlan: planId => inner.findLastTopicIdForPlan(planId),
    getCognition: cognitionId => inner.getCognition(cognitionId),
    getContinuedQuestion: callId => inner.getContinuedQuestion(callId),
    getExecutor: executorId => inner.getExecutor(executorId),
    getPendingDispatch: ticketId => inner.getPendingDispatch(ticketId),
    getPlan: planId => inner.getPlan(planId),
    getReflectionRun: runId => inner.getReflectionRun(runId),
    getTicket: ticketId => inner.getTicket(ticketId),
    getTopic: topicId => inner.getTopic(topicId),
    getWorkspace: workspaceId => inner.getWorkspace(workspaceId),
    getWorkspaceByLocator: (driverId, cwd) => inner.getWorkspaceByLocator(driverId, cwd),
    hasActiveTicketsForExecutor: executorId => inner.hasActiveTicketsForExecutor(executorId),
    insertPlan: plan => inner.insertPlan(plan),
    insertWorkspace: workspace => inner.insertWorkspace(workspace),
    listActivePlans: () => inner.listActivePlans(),
    listCognitionEvents: cognitionId => inner.listCognitionEvents(cognitionId),
    listCognitions: () => inner.listCognitions(),
    listContinuedQuestions: () => inner.listContinuedQuestions(),
    listContinuedQuestionsByExecutor: executorId => inner.listContinuedQuestionsByExecutor(executorId),
    listExecutors: () => inner.listExecutors(),
    listExecutorsByDriver: driverId => inner.listExecutorsByDriver(driverId),
    listInspectorUncleanTickets: () => inner.listInspectorUncleanTickets(),
    listOpenTickets: () => inner.listOpenTickets(),
    listOpenTicketsForExecutor: executorId => inner.listOpenTicketsForExecutor(executorId),
    listOpenTicketsWithoutExecutor: () => inner.listOpenTicketsWithoutExecutor(),
    listOpenTicketsWithoutExecutorByDriver: driverId => inner.listOpenTicketsWithoutExecutorByDriver(driverId),
    listPendingDispatches: () => inner.listPendingDispatches(),
    listPendingDispatchesByExecutor: executorId => inner.listPendingDispatchesByExecutor(executorId),
    listPlans: () => inner.listPlans(),
    listReflectionRuns: () => inner.listReflectionRuns(),
    listRunningTickets: () => inner.listRunningTickets(),
    listRunningTicketsByLocator: (driverId, cwd, excludeTicketId) =>
      inner.listRunningTicketsByLocator(driverId, cwd, excludeTicketId),
    listRunningTicketsForExecutor: executorId => inner.listRunningTicketsForExecutor(executorId),
    listTicketEvents: ticketId => inner.listTicketEvents(ticketId),
    listTickets: () => inner.listTickets(),
    listTicketsByPlan: planId => inner.listTicketsByPlan(planId),
    listTicketsByStatuses: statuses => inner.listTicketsByStatuses(statuses),
    listTopics: () => inner.listTopics(),
    listWorkspaces: () => inner.listWorkspaces(),
    markPlanTriggerFired: (planId, firedAt, scheduleId, at) => inner.markPlanTriggerFired(planId, firedAt, scheduleId, at),
    maxTicketUpdatedAt: () => inner.maxTicketUpdatedAt(),
    pauseActivePlansForTickets: (ticketIds, at, reason) => inner.pauseActivePlansForTickets(ticketIds, at, reason),
    pauseExecutingActivePlans: (at, reason) => inner.pauseExecutingActivePlans(at, reason),
    putContinuedQuestion: row => inner.putContinuedQuestion(row),
    putPendingDispatch: row => inner.putPendingDispatch(row),
    putReflectionRun: run => inner.putReflectionRun(run),
    removeExecutorSessionMetadata: (executorId, at) => inner.removeExecutorSessionMetadata(executorId, at),
    setExecutorMode: (executorId, mode, at) => inner.setExecutorMode(executorId, mode, at),
    setPlanStatus: (planId, status, statusReason, at) => inner.setPlanStatus(planId, status, statusReason, at),
    setPlanTrigger: (planId, trigger, at) => inner.setPlanTrigger(planId, trigger, at),
    updateExecutorObservedSeq: (executorId, seq, at) => inner.updateExecutorObservedSeq(executorId, seq, at),
    updateExecutorTags: (update, at) => inner.updateExecutorTags(update, at),
    updatePlan: plan => inner.updatePlan(plan),
    updateTopicTitle: (topicId, title, at) => inner.updateTopicTitle(topicId, title, at),
    updateWorkspace: workspace => inner.updateWorkspace(workspace),
    upsertExecutor: executor => inner.upsertExecutor(executor),
    verifyLogProjections: () => inner.verifyLogProjections(),
    onCognitionsChanged: listener => {
      cognitionListeners.add(listener)
      return () => { cognitionListeners.delete(listener) }
    },
  }
}
