import type { ExecutorRegistry } from '../../executor/registry.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { Executor, RiaSettings, Ticket, Workspace } from '../../storage/types.ts'
import { isLocalDriver, normalizeCwd } from '../../storage/rules.ts'
import type { ClockPort, IdGeneratorPort } from '../ports.ts'
import type { CoreRuntime } from './core-runtime.ts'
import type { WorkspaceLocatorInput, WorkspaceProfileSyncer } from './workspace-syncer.ts'
import { buildOnboardPrompt } from '../inspector/onboard-prompt.ts'
import type { OnboardMode } from '../inspector/onboard-prompt.ts'
import { inspectorRootFor } from '../../executor/dsh/inspector-root.ts'

export const RECON_FRESH_WINDOW_MS = 24 * 60 * 60 * 1000
export const RECON_STEER_MARKER = '[RIA_RECON_UPDATE]'

export type WorkspaceReconDecision = 'skip' | OnboardMode

export interface WorkspaceReconRequest {
  locator: WorkspaceLocatorInput
  /** Newly attached or explicitly requested session ids to profile. */
  sessionIds?: readonly string[]
  force?: boolean
}

export interface WorkspaceReconResult {
  action: 'created' | 'steered' | 'active' | 'paused' | 'skipped'
  decision: WorkspaceReconDecision
  workspace: Workspace | null
  ticketId: string | null
  reason?: string
  message?: string
}

export interface ReconManagerDeps {
  core: CoreRuntime
  registry?: ExecutorRegistry
  storage?: SupervisorStorage
  syncer?: WorkspaceProfileSyncer
  clock?: ClockPort
  ids?: IdGeneratorPort
  /** Reserved for SupervisorService wiring so settings stay injectable alongside the core. */
  getSettings?: () => RiaSettings
}

interface TargetSessionInfo {
  executorId: string
  eligible: boolean
  profiledAt: number | null
}

const PAUSED_MESSAGE = '该工作区摸底已暂停，可随时恢复或重新发起摸底。'

function sameWorkspace(workspace: Workspace, executor: Executor): boolean {
  if (executor.driverId !== workspace.driverId) return false
  return normalizeCwd(executor.driverId, executor.cwd) === normalizeCwd(workspace.driverId, workspace.cwd)
}

/**
 * Coordinates lazy workspace onboarding: syncs the profile first, then decides between
 * skip / sessions_only / full / degraded_transcript based on driver capability and
 * freshness. A driver without a strong read-only inspector is never given local-FS
 * instructions; it only receives session-transcript profiling.
 */
export class ReconManager {
  private readonly core: CoreRuntime
  private readonly storage: SupervisorStorage
  private readonly registry: ExecutorRegistry
  private readonly syncer: WorkspaceProfileSyncer
  private readonly clock: ClockPort
  private readonly ids: IdGeneratorPort
  private readonly inflight = new Map<string, Promise<WorkspaceReconResult>>()

  constructor(deps: ReconManagerDeps) {
    this.core = deps.core
    this.storage = deps.storage ?? deps.core.runtimeStorage
    this.registry = deps.registry ?? deps.core.registry
    this.syncer = deps.syncer ?? deps.core.workspaceSyncer
    this.clock = deps.clock ?? deps.core.clock
    this.ids = deps.ids ?? deps.core.ids
  }

  ensureWorkspaceRecon(request: WorkspaceReconRequest): Promise<WorkspaceReconResult> {
    const key = `${request.locator.driverId}::${normalizeCwd(request.locator.driverId, request.locator.cwd)}`
    const existing = this.inflight.get(key)
    if (existing !== undefined) return existing
    let run: Promise<WorkspaceReconResult>
    run = this.run(request).finally(() => {
      if (this.inflight.get(key) === run) this.inflight.delete(key)
    })
    this.inflight.set(key, run)
    return run
  }

  private isTemporaryInspectorExecutor(executorId: string): boolean {
    const executor = this.storage.getExecutor(executorId)
    if (!executor || executor.createdBy !== 'ria') return false
    return this.storage.listTickets().some(ticket =>
      ticket.inspector && (ticket.executorId === executorId || ticket.attempts.some(attempt => attempt.executorId === executorId)),
    )
  }

  private collectTargetSessions(workspace: Workspace, requested: readonly string[] | undefined): TargetSessionInfo[] {
    if (requested !== undefined && requested.length > 0) {
      const out: TargetSessionInfo[] = []
      const seen = new Set<string>()
      for (const executorId of requested) {
        if (seen.has(executorId)) continue
        seen.add(executorId)
        const executor = this.storage.getExecutor(executorId)
        const eligible = executor !== null
          && sameWorkspace(workspace, executor)
          && executor.mode !== 'unfollowed'
          && !executor.archived
        out.push({ executorId, eligible, profiledAt: eligible && executor ? executor.profiledAt : null })
      }
      return out
    }
    const out: TargetSessionInfo[] = []
    for (const executor of this.storage.listExecutorsByDriver(workspace.driverId)) {
      if (!sameWorkspace(workspace, executor)) continue
      if (executor.mode === 'unfollowed' || executor.archived) continue
      if (this.isTemporaryInspectorExecutor(executor.executorId)) continue
      out.push({ executorId: executor.executorId, eligible: true, profiledAt: executor.profiledAt })
    }
    return out
  }

  private async probeHead(driverId: string, cwd: string): Promise<string | null> {
    try {
      return await this.registry.probeWorkspaceHead(driverId, cwd)
    } catch {
      return null
    }
  }

  private nextUniqueTicketId(): string {
    let ticketId = this.ids.next('T')
    for (let attempt = 0; attempt < 100 && this.storage.getTicket(ticketId) !== null; attempt += 1) {
      ticketId = this.ids.next('T')
    }
    return ticketId
  }

  private buildSteerMessage(
    workspace: Workspace,
    sessionIds: readonly string[],
    decision: WorkspaceReconDecision,
  ): string {
    const list = sessionIds.length > 0 ? sessionIds.join(', ') : '（当前工作区全部纳管会话）'
    return [
      `${RECON_STEER_MARKER} 工作区 ${workspace.name}（${workspace.cwd}）有新的摸底范围。`,
      `需要补充画像的会话：${list}。`,
      `请沿用只读摸底约束（模式：${decision}），增量补充这些会话的画像，并重新输出更新后的结构化摸底 JSON（overview/onboardedHead/sessionTags/cognitions）。`,
      '严禁修改任何文件或状态库；非本机驱动严禁触碰本地文件系统。',
    ].join('\n')
  }

  private async run(request: WorkspaceReconRequest): Promise<WorkspaceReconResult> {
    const { locator, force } = request
    const workspace = this.syncer.syncWorkspaceProfile(locator)
    if (workspace === null) {
      return { action: 'skipped', decision: 'skip', workspace: null, ticketId: null, reason: 'workspace_missing' }
    }
    const activeId = workspace.activeProfileTicketId
    if (activeId !== null) {
      const activeTicket = this.storage.getTicket(activeId)
      if (activeTicket !== null && activeTicket.status === 'blocked' && activeTicket.blockerCode === 'user_paused') {
        return {
          action: 'paused',
          decision: 'skip',
          workspace,
          ticketId: activeId,
          reason: 'user_paused',
          message: PAUSED_MESSAGE,
        }
      }
    }
    const driver = this.registry.getDriver(locator.driverId)
    if (!driver) {
      return { action: 'skipped', decision: 'skip', workspace, ticketId: null, reason: 'driver_missing' }
    }
    // ACP v1 agents cannot mount Ria's inspector tools, and their workspace may
    // be on another host. Never pass the Master inspectorRoot to an ACP process;
    // use the local DSH degraded_transcript path instead.
    const supportsInspector = driver.capabilities.supportsReadOnlyInspector === true && driver.kind !== 'acp'
    const localDriver = isLocalDriver(locator.driverId)
    const targetSessions = this.collectTargetSessions(workspace, request.sessionIds)
    const newSessionIds = targetSessions.filter(session => session.eligible && session.profiledAt === null).map(session => session.executorId)
    const needsSessionProfile = newSessionIds.length > 0
    const requestedSessions = request.sessionIds !== undefined && request.sessionIds.length > 0
      ? [...new Set(request.sessionIds)]
      : newSessionIds
    // A driver without strong read-only inspector capability must never trigger local-FS probing.
    const workspaceHead = supportsInspector ? await this.probeHead(locator.driverId, workspace.cwd) : null
    const now = this.clock.now()
    const hasHeadEvidence = workspaceHead !== null && workspace.onboardedHead !== null
    const repoFresh = workspace.onboardedAt !== null && (
      hasHeadEvidence
        ? workspaceHead === workspace.onboardedHead
        : now - workspace.onboardedAt < RECON_FRESH_WINDOW_MS
    )
    let decision: WorkspaceReconDecision
    if (force === true) {
      decision = supportsInspector ? 'full' : 'degraded_transcript'
    } else if (!supportsInspector) {
      decision = workspace.onboardedAt === null || !repoFresh || needsSessionProfile
        ? 'degraded_transcript'
        : 'skip'
    } else if (workspace.onboardedAt === null || !repoFresh) {
      decision = 'full'
    } else if (needsSessionProfile) {
      decision = 'sessions_only'
    } else {
      decision = 'skip'
    }

    if (activeId !== null) {
      const activeTicket = this.storage.getTicket(activeId)
      if (activeTicket !== null && (activeTicket.status === 'open' || activeTicket.status === 'running')) {
        const shouldSteer = activeTicket.status === 'running' && (force === true || requestedSessions.length > 0)
        if (shouldSteer) {
          const steerIds = requestedSessions
          const steerDecision: WorkspaceReconDecision = neededDecisionForSteer(decision, steerIds.length)
          const result = await this.core.steerTicket({
            ticketId: activeId,
            message: this.buildSteerMessage(workspace, steerIds, steerDecision),
            kind: 'user',
          })
          if (result.ok) {
            return {
              action: 'steered',
              decision: steerDecision,
              workspace,
              ticketId: activeId,
              reason: force === true ? 'force' : 'new_sessions',
            }
          }
          return { action: 'active', decision, workspace, ticketId: activeId, reason: result.code }
        }
        return { action: 'active', decision, workspace, ticketId: activeId, reason: 'already_profiling' }
      }
    }

    if (decision === 'skip') {
      return {
        action: 'skipped',
        decision: 'skip',
        workspace,
        ticketId: null,
        reason: workspace.onboardedAt === null ? 'unprofiled_without_capability' : 'fresh',
      }
    }

    const ticketId = this.nextUniqueTicketId()
    // Every Inspector session runs in the dedicated inspectors workspace so the
    // target workspace is never opened or polluted by the temporary session.
    const ticketDriverId = decision === 'degraded_transcript' ? 'dsh' : locator.driverId
    const ticketWorkspaceCwd = inspectorRootFor(this.storage.riaRoot)
    if (ticketDriverId === 'dsh' && !this.registry.getDriver('dsh')) {
      return { action: 'skipped', decision, workspace, ticketId: null, reason: 'local_inspector_driver_missing' }
    }
    const goal = buildOnboardPrompt({
      mode: decision,
      locator: { driverId: locator.driverId, cwd: workspace.cwd },
      workspaceName: workspace.name,
      workspaceOverview: workspace.overview,
      onboardedHead: workspace.onboardedHead,
      workspaceHead,
      sessionIds: requestedSessions,
      localFsAllowed: supportsInspector && localDriver,
      ...(force === true ? { reason: 'force' } : {}),
    })
    // Bind workspaces.active_profile_ticket_id atomically inside the same
    // synchronous commit transaction (FK is DEFERRABLE INITIALLY DEFERRED) so
    // any synchronous settlement during dispatch resolves the target workspace.
    const committed = await this.core.submitTicketBatch({
      tickets: [{
        ticketId,
        goal,
        driverId: ticketDriverId,
        workspaceCwd: ticketWorkspaceCwd,
        accessMode: 'read',
        inspector: true,
        origin: 'ria',
        topicTitle: `工作区摸底 · ${workspace.name}`,
      }],
    }, {
      beforeCommit: () => {
        const latestWorkspace = this.storage.getWorkspace(workspace.workspaceId)
        if (latestWorkspace && latestWorkspace.activeProfileTicketId !== ticketId) {
          this.storage.updateWorkspace({
            ...latestWorkspace,
            activeProfileTicketId: ticketId,
            updatedAt: Math.max(latestWorkspace.updatedAt, now),
          })
        }
      },
    })
    const created = committed.tickets.find(candidate => candidate.ticketId === ticketId) ?? null
    if (created === null) {
      return { action: 'skipped', decision, workspace, ticketId: null, reason: 'creation_failed' }
    }
    const ticketAfter: Ticket = this.storage.getTicket(created.ticketId) ?? created
    const synced = this.syncer.syncWorkspaceProfile(ticketAfter) ?? this.storage.getWorkspace(workspace.workspaceId) ?? workspace
    if (ticketAfter.status !== 'open' && ticketAfter.status !== 'running') {
      return { action: 'skipped', decision, workspace: synced, ticketId: ticketAfter.ticketId, reason: `ticket_${ticketAfter.status}` }
    }
    return { action: 'created', decision, workspace: synced, ticketId: ticketAfter.ticketId }
  }
}

function neededDecisionForSteer(decision: WorkspaceReconDecision, requestedCount: number): WorkspaceReconDecision {
  if (decision === 'full' || decision === 'degraded_transcript') return decision
  return requestedCount > 0 ? 'sessions_only' : decision
}
