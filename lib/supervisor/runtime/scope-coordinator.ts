import type { ExecutorRegistry } from '../../executor/registry.ts'
import type { ProbeResult, SessionSnapshot } from '../../executor/types.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { CognitionEventDraft, CognitionScope, Executor, Workspace } from '../../storage/types.ts'
import { normalizeCwd } from '../../storage/rules.ts'
import type { ClockPort, IdGeneratorPort } from '../ports.ts'
import {
  scopeSessionChangeNeedsRecon,
  scopeWorkspaceNeedsRecon,
  verifyResolvedPreconditions,
} from '../judge/gate-types.ts'
import type { GateRejectDetails, ResolvedScopeCreateExecutor, ResolvedScopePlan, ResolvedScopeRule, ResolvedScopeSessionChange } from '../judge/gate-types.ts'
import { reject } from '../judge/gate-types.ts'
import { CoordinatorReject } from './coordinator-reject.ts'

export interface ScopeReconRequest {
  locator: { driverId: string; cwd: string }
  sessionIds?: string[]
  force?: boolean
}

export interface ScopeReconPort {
  ensureWorkspaceRecon(input: ScopeReconRequest): Promise<unknown>
}

export interface ScopeCoordinatorDeps {
  storage: SupervisorStorage
  registry: ExecutorRegistry
  clock: ClockPort
  ids: IdGeneratorPort
  recon?: ScopeReconPort
  /** When provided, post-commit workspace recon runs asynchronously without blocking Chat. */
  backgroundTasks?: { track(promise: Promise<unknown>): void }
  unfollowExecutor: (executorId: string) => Promise<boolean>
  syncManagedForDriver: (driverId: string) => Promise<void>
  setObserveAutoApprove: (enabled: boolean) => void
}

export interface ScopeApplySuccess {
  ok: true
  workspaceIds: string[]
  createdExecutorIds: string[]
  updatedExecutorIds: string[]
  unfollowedExecutorIds: string[]
  reconResults: unknown[]
  reconScheduled?: boolean
}

export type ScopeApplyResult = ScopeApplySuccess | GateRejectDetails

function snapshotExecutor(
  snapshot: SessionSnapshot,
  change: ResolvedScopeSessionChange,
  now: number,
  lastObservedSeq: number,
): Executor {
  return {
    executorId: snapshot.executorId,
    driverId: snapshot.driverId,
    title: snapshot.title || change.title,
    cwd: normalizeCwd(snapshot.driverId, snapshot.cwd),
    mode: change.toMode,
    sandboxMode: snapshot.sandboxMode ?? null,
    permissionPreset: snapshot.permissionPreset ?? null,
    createdBy: 'user',
    posTags: [],
    negTags: [],
    tags: [],
    profiledAt: null,
    lastObservedSeq,
    model: snapshot.model ?? null,
    archived: snapshot.archived,
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * Applies an approved ResolvedScopePlan: creates sessions before the SQLite
 * transaction, compensates all created sessions if any step fails, writes
 * workspaces/executors/user rules in one synchronous transaction, then runs
 * unfollow, managed-sync, recon and settings side effects.
 */
export class ScopeCoordinator {
  private readonly deps: ScopeCoordinatorDeps

  constructor(deps: ScopeCoordinatorDeps) {
    this.deps = deps
  }

  async apply(plan: ResolvedScopePlan): Promise<ScopeApplyResult> {
    const pre = verifyResolvedPreconditions(this.deps.storage, plan)
    if (pre) return pre

    // Host sessions are not fully covered by SQLite preconditions: reject archived
    // targets and fetch fresh snapshots for new (previously unmanaged) sessions.
    const unmanagedSnapshots = new Map<string, SessionSnapshot>()
    const snapshotsByDriver = new Map<string, SessionSnapshot[]>()
    const adoptedCursorByExecutor = new Map<string, number>()
    for (const change of plan.sessionChanges) {
      let probe: ProbeResult | null = null
      try { probe = await this.deps.registry.probe(change.executorId, { mode: 'fast' }) } catch { /* unreachable */ }
      if (change.fromMode === null && probe?.status !== 'archived' && typeof probe?.lastSeq !== 'number') {
        try { probe = await this.deps.registry.probe(change.executorId, { mode: 'full' }) } catch { /* unreachable */ }
      }
      if (change.toMode !== 'unfollowed' && probe?.status === 'archived') {
        return reject({ code: 'need_user_confirm', reason: `会话 ${change.executorId} 已归档，无法纳管，请重新确认`, candidates: [change.executorId] })
      }
      // A newly managed Session starts after its existing host history; replaying
      // that history would mis-attribute old turns to Ria's first ticket.
      if (probe && typeof probe.lastSeq === 'number' && Number.isFinite(probe.lastSeq)) {
        adoptedCursorByExecutor.set(change.executorId, probe.lastSeq)
      }
    }

    // Probe can refresh driver-side metadata (an ACP session learns its model
    // and mode only after session/resume or session/load). Read snapshots only
    // after every probe in the batch has finished, otherwise the second ACP
    // session in the same batch would be adopted from a pre-attach cache.
    for (const change of plan.sessionChanges) {
      if (change.fromMode !== null) continue
      const driver = this.deps.registry.getDriver(change.driverId)
      if (!driver) {
        return reject({ code: 'need_user_confirm', reason: `驱动 ${change.driverId} 未注册，无法纳管会话 ${change.executorId}` })
      }
      let sessions = snapshotsByDriver.get(change.driverId)
      if (!sessions) {
        try { sessions = await driver.listSessions() } catch { sessions = [] }
        snapshotsByDriver.set(change.driverId, sessions)
      }
      const snapshot = sessions.find(item => item.executorId === change.executorId)
      if (!snapshot) {
        return reject({ code: 'need_user_confirm', reason: `宿主会话 ${change.executorId} 已不存在，请重新确认`, candidates: [change.executorId] })
      }
      if (snapshot.archived) {
        return reject({ code: 'need_user_confirm', reason: `宿主会话 ${change.executorId} 已归档，无法纳管，请重新确认`, candidates: [change.executorId] })
      }
      unmanagedSnapshots.set(change.executorId, snapshot)
    }

    const createdSnapshots: Array<{ create: ResolvedScopeCreateExecutor; snapshot: SessionSnapshot }> = []
    const createdCursorByExecutor = new Map<string, number>()
    for (const create of plan.createExecutors) {
      const driver = this.deps.registry.getDriver(create.driverId)
      if (!driver) {
        await this.archiveCompensation(createdSnapshots.map(item => item.snapshot.executorId))
        return reject({ code: 'need_user_confirm', reason: `驱动 ${create.driverId} 未注册，无法创建执行者 ${create.title}` })
      }
      try {
        const snapshot = await this.deps.registry.create(create.driverId, create.createSpec)
        try {
          const probe = await this.deps.registry.probe(snapshot.executorId)
          if (typeof probe.lastSeq === 'number' && Number.isFinite(probe.lastSeq)) {
            createdCursorByExecutor.set(snapshot.executorId, probe.lastSeq)
          }
        } catch { /* cursor stays 0; reconcile aligns idle Sessions later */ }
        createdSnapshots.push({ create, snapshot })
      } catch (error) {
        await this.archiveCompensation(createdSnapshots.map(item => item.snapshot.executorId))
        return reject({
          code: 'need_user_confirm',
          reason: `创建执行者 ${create.title} 失败：${error instanceof Error ? error.message : String(error)}，本批已建会话已回滚`,
        })
      }
    }

    const now = this.deps.clock.now()
    let outcome: {
      workspaceIds: string[]
      createdExecutorIds: string[]
      updatedExecutorIds: string[]
      unfollowedExecutorIds: string[]
      rulesCreated: number
      driverIds: Set<string>
      reconLocators: Array<{ driverId: string; cwd: string; force?: boolean }>
    }
    try {
      outcome = this.deps.storage.transaction(() => {
        const preInside = verifyResolvedPreconditions(this.deps.storage, plan)
        if (preInside) throw new CoordinatorReject(preInside)
        const workspaceIds: string[] = []
        const insertedWorkspaceIds = new Set<string>()
        const ensureWorkspace = (workspace: Workspace): Workspace => {
          if (insertedWorkspaceIds.has(workspace.workspaceId)) return workspace
          const existing = this.deps.storage.getWorkspace(workspace.workspaceId)
          if (existing) {
            insertedWorkspaceIds.add(workspace.workspaceId)
            return existing
          }
          const normalized: Workspace = { ...workspace, cwd: normalizeCwd(workspace.driverId, workspace.cwd) }
          this.deps.storage.insertWorkspace(normalized)
          insertedWorkspaceIds.add(normalized.workspaceId)
          workspaceIds.push(normalized.workspaceId)
          return normalized
        }
        for (const workspace of plan.newWorkspaces) ensureWorkspace(workspace)
        for (const item of createdSnapshots) {
          if (item.create.workspace.create) {
            const draft = item.create.workspace.draft
            if (draft) ensureWorkspace(draft)
          } else if (item.create.workspace.workspaceId !== null && !insertedWorkspaceIds.has(item.create.workspace.workspaceId)) {
            const existing = this.deps.storage.getWorkspace(item.create.workspace.workspaceId)
            if (existing) {
              insertedWorkspaceIds.add(existing.workspaceId)
              workspaceIds.push(existing.workspaceId)
            }
          }
        }

        const createdExecutorIds: string[] = []
        const workspaceIdByExecutor = new Map<string, string>()
        for (const item of createdSnapshots) {
          const { create, snapshot } = item
          const workspaceId = create.workspace.workspaceId ?? create.workspace.draft?.workspaceId ?? null
          if (workspaceId !== null) workspaceIdByExecutor.set(snapshot.executorId, workspaceId)
          this.deps.storage.upsertExecutor({
            executorId: snapshot.executorId,
            driverId: snapshot.driverId,
            title: snapshot.title || create.title,
            cwd: normalizeCwd(snapshot.driverId, snapshot.cwd),
            mode: create.mode,
            sandboxMode: snapshot.sandboxMode ?? create.sandboxMode,
            permissionPreset: snapshot.permissionPreset ?? null,
            createdBy: 'ria',
            posTags: [...create.posTags],
            negTags: [...create.negTags],
            tags: [],
            profiledAt: now,
            lastObservedSeq: createdCursorByExecutor.get(snapshot.executorId) ?? 0,
            model: snapshot.model ?? create.model,
            archived: snapshot.archived,
            createdAt: now,
            updatedAt: now,
          })
          createdExecutorIds.push(snapshot.executorId)
        }

        const updatedExecutorIds: string[] = []
        const unfollowedExecutorIds: string[] = []
        for (const change of plan.sessionChanges) {
          if (workspaceIdByExecutor.has(change.executorId) === false && change.workspaceId !== null) {
            workspaceIdByExecutor.set(change.executorId, change.workspaceId)
          }
          if (change.fromMode === null) {
            const snapshot = unmanagedSnapshots.get(change.executorId)
            if (!snapshot) throw new CoordinatorReject(reject({ code: 'need_user_confirm', reason: `宿主会话 ${change.executorId} 的快照缺失，请重新确认` }))
            this.deps.storage.upsertExecutor(snapshotExecutor(snapshot, change, now, adoptedCursorByExecutor.get(change.executorId) ?? 0))
            if (change.toMode === 'unfollowed') unfollowedExecutorIds.push(change.executorId)
            else updatedExecutorIds.push(change.executorId)
            if (workspaceIdByExecutor.has(change.executorId) === false) {
              const workspace = this.deps.storage.getWorkspaceByLocator(snapshot.driverId, snapshot.cwd)
              if (workspace) workspaceIdByExecutor.set(change.executorId, workspace.workspaceId)
            }
            continue
          }
          const current = this.deps.storage.getExecutor(change.executorId)
          if (!current) throw new CoordinatorReject(reject({ code: 'need_user_confirm', reason: `执行者 ${change.executorId} 已不存在，请重新确认`, candidates: [change.executorId] }))
          if (change.toMode === 'unfollowed') {
            unfollowedExecutorIds.push(change.executorId)
            continue
          }
          if (current.mode !== change.toMode) {
            this.deps.storage.setExecutorMode(change.executorId, change.toMode, now)
            updatedExecutorIds.push(change.executorId)
          }
          if (workspaceIdByExecutor.has(change.executorId) === false) {
            const workspace = this.deps.storage.getWorkspaceByLocator(current.driverId, current.cwd)
            if (workspace) workspaceIdByExecutor.set(change.executorId, workspace.workspaceId)
          }
        }

        // User rules are projected into project-scoped cognition events. Rules
        // whose executor was created in this batch use the created executor id.
        const ruleWork: Array<{ executorId: string; scope: CognitionScope; rule: ResolvedScopeRule }> = []
        const ruleKeys = new Set<string>()
        const pushRule = (executorId: string, rule: ResolvedScopeRule): void => {
          const workspaceId = workspaceIdByExecutor.get(executorId)
            ?? this.workspaceIdForExecutor(executorId)
          if (workspaceId === null) return
          const scope: CognitionScope = `project:${workspaceId}`
          const key = `${scope}|${executorId}|${rule.title}`
          if (ruleKeys.has(key)) return
          ruleKeys.add(key)
          ruleWork.push({ executorId, scope, rule })
        }
        for (const rule of plan.userRules) {
          if (rule.executorId !== null) pushRule(rule.executorId, rule)
        }
        for (const item of createdSnapshots) {
          if (item.create.ruleTitle && item.create.ruleBody) {
            pushRule(item.snapshot.executorId, {
              title: item.create.ruleTitle,
              body: item.create.ruleBody,
              executorId: item.snapshot.executorId,
              posTags: [...item.create.posTags],
              negTags: [...item.create.negTags],
            })
          }
        }
        const cognitionEvents: CognitionEventDraft[] = []
        for (const work of ruleWork) {
          const existing = this.deps.storage.listCognitions().some(cognition =>
            cognition.status === 'active'
            && cognition.scope === work.scope
            && cognition.title === work.rule.title
          )
          if (existing) continue
          cognitionEvents.push({
            cognitionId: this.deps.ids.next('C'),
            type: 'cognition.created',
            source: 'user',
            reason: '用户分工/禁区规则',
            at: now,
            payload: {
              scope: work.scope,
              kind: 'rule',
              status: 'active',
              important: false,
              title: work.rule.title,
              body: work.rule.body,
            },
          })
        }
        if (cognitionEvents.length > 0) this.deps.storage.commitCognitionBatch({ cognitionEvents })

        const driverIds = new Set<string>()
        for (const item of createdSnapshots) driverIds.add(item.snapshot.driverId)
        for (const change of plan.sessionChanges) driverIds.add(change.driverId)
        for (const rule of ruleWork) {
          const exec = this.deps.storage.getExecutor(rule.executorId)
          if (exec) driverIds.add(exec.driverId)
        }
        const reconLocators = plan.reconWorkspaceLocators.length > 0
          ? plan.reconWorkspaceLocators.map(locator => ({ ...locator }))
          : this.deriveReconLocators(plan, insertedWorkspaceIds)
        for (const locator of reconLocators) driverIds.add(locator.driverId)
        return {
          workspaceIds,
          createdExecutorIds,
          updatedExecutorIds,
          unfollowedExecutorIds,
          rulesCreated: cognitionEvents.length,
          driverIds,
          reconLocators,
        }
      })
    } catch (error) {
      await this.archiveCompensation(createdSnapshots.map(item => item.snapshot.executorId))
      if (error instanceof CoordinatorReject) return error.details
      return reject({
        code: 'need_user_confirm',
        reason: `纳管落地失败，整批未写入：${error instanceof Error ? error.message : String(error)}`,
      })
    }

    const unfollowed: string[] = []
    for (const executorId of outcome.unfollowedExecutorIds) {
      try {
        if (await this.deps.unfollowExecutor(executorId)) unfollowed.push(executorId)
      } catch { /* best effort; the change is still reported below */ }
    }
    if (plan.observeAutoApprove !== null) this.deps.setObserveAutoApprove(plan.observeAutoApprove)

    for (const driverId of outcome.driverIds) {
      try { await this.deps.syncManagedForDriver(driverId) } catch { /* optional driver capability */ }
    }
    const reconResults: unknown[] = []
    let reconScheduled = false
    if (this.deps.recon && outcome.reconLocators.length > 0) {
      const reconPort = this.deps.recon
      const locators = outcome.reconLocators
      const anyExplicitForce = locators.some(locator => locator.force === true)
      const fallbackForce = plan.forceRecon && !anyExplicitForce
      if (this.deps.backgroundTasks !== undefined) {
        reconScheduled = true
        this.deps.backgroundTasks.track((async () => {
          for (const locator of locators) {
            const target = { driverId: locator.driverId, cwd: locator.cwd }
            const force = locator.force === true || fallbackForce
            try {
              await reconPort.ensureWorkspaceRecon({ locator: target, force })
            } catch { /* recon failures are audited/reported inside ReconManager */ }
          }
        })())
      } else {
        for (const locator of locators) {
          const target = { driverId: locator.driverId, cwd: locator.cwd }
          const force = locator.force === true || fallbackForce
          try {
            reconResults.push(await reconPort.ensureWorkspaceRecon({ locator: target, force }))
          } catch (error) {
            reconResults.push({ ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        }
      }
    }
    return {
      ok: true,
      workspaceIds: outcome.workspaceIds,
      createdExecutorIds: outcome.createdExecutorIds,
      updatedExecutorIds: outcome.updatedExecutorIds,
      unfollowedExecutorIds: unfollowed,
      reconResults,
      ...(reconScheduled ? { reconScheduled: true } : {}),
    }
  }

  private workspaceIdForExecutor(executorId: string): string | null {
    const executor = this.deps.storage.getExecutor(executorId)
    if (!executor) return null
    return this.deps.storage.getWorkspaceByLocator(executor.driverId, executor.cwd)?.workspaceId ?? null
  }

  private deriveReconLocators(plan: ResolvedScopePlan, insertedWorkspaceIds: ReadonlySet<string>): Array<{ driverId: string; cwd: string; force?: boolean }> {
    const seen = new Set<string>()
    const locators: Array<{ driverId: string; cwd: string }> = []
    const push = (driverId: string, cwd: string): void => {
      const key = `${driverId}|${normalizeCwd(driverId, cwd)}`
      if (seen.has(key)) return
      seen.add(key)
      locators.push({ driverId, cwd })
    }
    for (const workspace of plan.newWorkspaces) {
      if (insertedWorkspaceIds.has(workspace.workspaceId)) push(workspace.driverId, workspace.cwd)
    }
    const nonUnfollowWorkspaceIds = new Set<string>()
    for (const op of plan.ops) {
      if (op.action === 'unfollow') continue
      for (const workspaceId of op.workspaceIds) nonUnfollowWorkspaceIds.add(workspaceId)
    }
    for (const workspaceId of plan.touchedWorkspaceIds) {
      const workspace = this.deps.storage.getWorkspace(workspaceId)
      if (workspace === null || !scopeWorkspaceNeedsRecon(workspace)) continue
      if (plan.ops.length > 0 && !nonUnfollowWorkspaceIds.has(workspaceId)) continue
      push(workspace.driverId, workspace.cwd)
    }
    for (const change of plan.sessionChanges) {
      if (change.toMode === 'unfollowed') continue
      const executor = this.deps.storage.getExecutor(change.executorId)
      if (!scopeSessionChangeNeedsRecon(change, executor?.profiledAt ?? null)) continue
      const cwd = executor?.cwd ?? change.cwd
      push(change.driverId, cwd)
    }
    return locators
  }

  private async archiveCompensation(executorIds: readonly string[]): Promise<void> {
    for (const executorId of executorIds) {
      try { await this.deps.registry.archive(executorId, { permanent: true }) } catch { /* best effort */ }
    }
  }
}
