import type { SessionSnapshot } from '../../executor/types.ts'
import { normalizeCwd } from '../../storage/rules.ts'
import type { ReadonlyRiaStorage } from '../../storage/storage.ts'
import type { Cognition, Executor, PlanItem, Ticket, Workspace } from '../../storage/types.ts'
import type { ExpectedExecutorSnapshot, ExpectedWorkspaceLocator, ResolvedPreconditions } from './gate-types.ts'

export interface EvidenceTargets {
  ticketIds: Set<string>
  executorIds: Set<string>
  planIds: Set<string>
  workspaceIds: Set<string>
}

function expectedExecutorSnapshotOf(executor: Executor): ExpectedExecutorSnapshot {
  return {
    executorId: executor.executorId,
    present: true,
    mode: executor.mode,
    archived: executor.archived,
    driverId: executor.driverId,
    cwd: executor.cwd,
    sandboxMode: executor.sandboxMode,
    title: executor.title,
    permissionPreset: executor.permissionPreset,
    createdBy: executor.createdBy,
    model: executor.model ?? null,
  }
}

function expectedAbsentExecutorOf(snapshot: SessionSnapshot): ExpectedExecutorSnapshot {
  return {
    executorId: snapshot.executorId,
    present: false,
    mode: 'unfollowed',
    archived: snapshot.archived,
    driverId: snapshot.driverId,
    cwd: snapshot.cwd,
    sandboxMode: snapshot.sandboxMode ?? null,
    title: snapshot.title,
    permissionPreset: snapshot.permissionPreset ?? null,
    createdBy: 'user',
  }
}

function workspaceKey(driverId: string, cwd: string): string {
  return driverId + '\u0000' + normalizeCwd(driverId, cwd)
}

/** Return the raw underlying ReadonlyRiaStorage for non-binding probes/display scans. */
export function untrackedStorage(storage: ReadonlyRiaStorage): ReadonlyRiaStorage {
  return storage instanceof TrackedReadonlyStorage ? storage.peek : storage
}

/**
 * Read-only storage wrapper that records TOCTOU preconditions and semantic-gate
 * evidence while resolvers inspect entities. Precise point lookups record
 * existing entities automatically; missing point lookups, peek reads, and broad
 * list* scans never fabricate preconditions (callers explicitly track selected
 * or absent entries), so an unrelated row change cannot reject a plan.
 */
export class TrackedReadonlyStorage implements ReadonlyRiaStorage {
  private readonly inner: ReadonlyRiaStorage
  private readonly ticketVersions = new Map<string, number>()
  private readonly cognitionVersions = new Map<string, number>()
  private readonly planUpdatedAt = new Map<string, number>()
  private readonly executorSnapshots = new Map<string, ExpectedExecutorSnapshot>()
  private readonly workspaceLocators = new Map<string, ExpectedWorkspaceLocator>()
  private readonly evidence: EvidenceTargets = {
    ticketIds: new Set<string>(),
    executorIds: new Set<string>(),
    planIds: new Set<string>(),
    workspaceIds: new Set<string>(),
  }

  constructor(inner: ReadonlyRiaStorage) {
    this.inner = inner
  }

  /** Untracked view for existence probes, ID allocation, and candidate enumeration. */
  get peek(): ReadonlyRiaStorage {
    return this.inner
  }

  // ---------- auto-recorded point lookups ----------

  getTicket(ticketId: string) {
    const value = this.inner.getTicket(ticketId)
    if (value !== null) this.trackTicket(value)
    return value
  }

  getExecutor(executorId: string) {
    const value = this.inner.getExecutor(executorId)
    if (value !== null) this.trackExecutor(value)
    return value
  }

  getPlan(planId: string) {
    const value = this.inner.getPlan(planId)
    if (value !== null) this.trackPlan(value)
    return value
  }

  getWorkspace(workspaceId: string) {
    const value = this.inner.getWorkspace(workspaceId)
    if (value !== null) this.trackWorkspace(value)
    return value
  }

  getWorkspaceByLocator(driverId: string, cwd: string) {
    const value = this.inner.getWorkspaceByLocator(driverId, cwd)
    if (value !== null) this.trackWorkspace(value)
    return value
  }

  getCognition(cognitionId: string) {
    const value = this.inner.getCognition(cognitionId)
    if (value !== null) this.trackCognition(value)
    return value
  }

  // ---------- explicit recording for entries selected from list* scans ----------

  trackTicket(ticket: Ticket): void {
    this.ticketVersions.set(ticket.ticketId, ticket.version)
    this.evidence.ticketIds.add(ticket.ticketId)
  }

  /** Remove strict version tracking for a ticket (e.g. running user steer) while retaining gate evidence. */
  untrackTicketVersion(ticketId: string): void {
    this.ticketVersions.delete(ticketId)
  }

  trackExecutor(executor: Executor): void {
    this.executorSnapshots.set(executor.executorId, expectedExecutorSnapshotOf(executor))
    this.evidence.executorIds.add(executor.executorId)
  }

  trackAbsentExecutor(snapshot: SessionSnapshot): void {
    this.executorSnapshots.set(snapshot.executorId, expectedAbsentExecutorOf(snapshot))
    this.evidence.executorIds.add(snapshot.executorId)
  }

  trackPlan(plan: PlanItem): void {
    this.planUpdatedAt.set(plan.planId, plan.updatedAt)
    this.evidence.planIds.add(plan.planId)
  }

  trackCognition(cognition: Cognition): void {
    this.cognitionVersions.set(cognition.cognitionId, cognition.version)
  }

  trackAbsentCognition(cognitionId: string): void {
    this.cognitionVersions.set(cognitionId, 0)
  }

  trackWorkspace(workspace: Workspace): void {
    this.workspaceLocators.set(workspaceKey(workspace.driverId, workspace.cwd), {
      workspaceId: workspace.workspaceId,
      driverId: workspace.driverId,
      cwd: workspace.cwd,
      exists: true,
      name: workspace.name,
    })
    this.evidence.workspaceIds.add(workspace.workspaceId)
  }

  trackAbsentWorkspace(driverId: string, cwd: string): void {
    const normalized = normalizeCwd(driverId, cwd)
    this.workspaceLocators.set(workspaceKey(driverId, normalized), {
      workspaceId: null,
      driverId,
      cwd: normalized,
      exists: false,
    })
  }

  toPreconditions(): ResolvedPreconditions {
    return {
      expectedTicketVersions: Object.fromEntries(this.ticketVersions),
      expectedCognitionVersions: Object.fromEntries(this.cognitionVersions),
      expectedPlanUpdatedAt: Object.fromEntries(this.planUpdatedAt),
      expectedExecutorSnapshots: new Map(this.executorSnapshots),
      expectedWorkspaceLocators: [...this.workspaceLocators.values()].map(locator => ({ ...locator })),
    }
  }

  toEvidenceTargets(): EvidenceTargets {
    return {
      ticketIds: new Set(this.evidence.ticketIds),
      executorIds: new Set(this.evidence.executorIds),
      planIds: new Set(this.evidence.planIds),
      workspaceIds: new Set(this.evidence.workspaceIds),
    }
  }

  // ---------- pass-through list/aggregate reads (never auto-recorded) ----------

  listTickets() { return this.inner.listTickets() }
  listRunningTickets() { return this.inner.listRunningTickets() }
  listOpenTickets() { return this.inner.listOpenTickets() }
  listOpenTicketsForExecutor(executorId: string) { return this.inner.listOpenTicketsForExecutor(executorId) }
  listRunningTicketsForExecutor(executorId: string) { return this.inner.listRunningTicketsForExecutor(executorId) }
  listInspectorUncleanTickets() { return this.inner.listInspectorUncleanTickets() }
  listTicketsByPlan(planId: string) { return this.inner.listTicketsByPlan(planId) }
  findLastTopicIdForPlan(planId: string) { return this.inner.findLastTopicIdForPlan(planId) }
  hasActiveTicketsForExecutor(executorId: string) { return this.inner.hasActiveTicketsForExecutor(executorId) }
  listTicketsByStatuses(statuses: readonly Ticket['status'][]) { return this.inner.listTicketsByStatuses(statuses) }
  listRunningTicketsByLocator(driverId: string, workspaceCwd: string, excludeTicketId?: string) {
    return this.inner.listRunningTicketsByLocator(driverId, workspaceCwd, excludeTicketId)
  }
  getTopic(topicId: string) { return this.inner.getTopic(topicId) }
  listTopics() { return this.inner.listTopics() }
  listPlans() { return this.inner.listPlans() }
  listActivePlans() { return this.inner.listActivePlans() }
  listWorkspaces() { return this.inner.listWorkspaces() }
  listExecutors() { return this.inner.listExecutors() }
  listExecutorsByDriver(driverId: string) { return this.inner.listExecutorsByDriver(driverId) }
  listCognitions() { return this.inner.listCognitions() }
  getPendingDispatch(ticketId: string) { return this.inner.getPendingDispatch(ticketId) }
  listPendingDispatches() { return this.inner.listPendingDispatches() }
  listPendingDispatchesByExecutor(executorId: string) { return this.inner.listPendingDispatchesByExecutor(executorId) }
  getContinuedQuestion(callId: string) { return this.inner.getContinuedQuestion(callId) }
  listContinuedQuestions() { return this.inner.listContinuedQuestions() }
  listContinuedQuestionsByExecutor(executorId: string) { return this.inner.listContinuedQuestionsByExecutor(executorId) }
  listReflectionRuns() { return this.inner.listReflectionRuns() }
  getReflectionRun(runId: string) { return this.inner.getReflectionRun(runId) }
  listTicketEvents(ticketId: string) { return this.inner.listTicketEvents(ticketId) }
  allTicketEvents() { return this.inner.allTicketEvents() }
  listCognitionEvents(cognitionId: string) { return this.inner.listCognitionEvents(cognitionId) }
  allCognitionEvents() { return this.inner.allCognitionEvents() }
  verifyLogProjections() { return this.inner.verifyLogProjections() }
}
