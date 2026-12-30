// Pure helpers for the executor-visible on-demand reference catalog.
// Combines allowed active cognitions (global + target project) with a virtual
// project-scoped reference entry representing workspace.overview so executors
// can request the overview on demand through the exact same whitelist,
// same-version deduplication, and anti-loop machinery without schema changes.

import type { Cognition, Workspace } from '../../storage/types.ts'

export const WORKSPACE_OVERVIEW_REF_PREFIX = 'REF-overview-'

export function workspaceOverviewRefId(workspaceId: string): string {
  return `${WORKSPACE_OVERVIEW_REF_PREFIX}${workspaceId}`
}

export function isWorkspaceOverviewRefId(cognitionId: string): boolean {
  return cognitionId.startsWith(WORKSPACE_OVERVIEW_REF_PREFIX)
    && cognitionId.length > WORKSPACE_OVERVIEW_REF_PREFIX.length
}

export function workspaceIdFromOverviewRefId(cognitionId: string): string | null {
  if (!isWorkspaceOverviewRefId(cognitionId)) return null
  return cognitionId.slice(WORKSPACE_OVERVIEW_REF_PREFIX.length)
}

/**
 * Deterministic positive 31-bit FNV-1a version derived from the trimmed overview
 * text so unchanged overviews keep the exact same `<id>@<version>` dedup key
 * while updated overviews advance to a new deliverable version.
 */
function overviewContentVersion(overview: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < overview.length; i += 1) {
    hash ^= overview.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash & 0x7fffffff) || 1
}

/**
 * Build a virtual project-scoped active Cognition for `workspace.overview`.
 * Returns null when the workspace is missing or has no non-empty overview.
 * Never sets `important: true` (user-sovereign field) and never touches SQLite.
 */
export function workspaceOverviewReference(workspace: Workspace | null | undefined): Cognition | null {
  if (!workspace || typeof workspace.overview !== 'string') return null
  const body = workspace.overview.trim()
  if (body.length === 0) return null
  const updatedAt = workspace.onboardedAt ?? workspace.updatedAt
  const createdAt = workspace.onboardedAt ?? workspace.createdAt
  return {
    cognitionId: workspaceOverviewRefId(workspace.workspaceId),
    version: overviewContentVersion(body),
    scope: `project:${workspace.workspaceId}`,
    kind: 'fact',
    source: 'inspector_onboard',
    status: 'active',
    important: false,
    title: `项目概览（${workspace.name}）`,
    body,
    replacedBy: null,
    createdAt,
    updatedAt,
  }
}

/**
 * Deterministic catalog order shared by TaskBrief rendering and Judge prompts:
 * project overview reference first, then cognitions sorted by cognitionId.
 */
export function orderReferenceCatalog(references: readonly Cognition[]): Cognition[] {
  return references.slice().sort((left, right) => {
    const leftOverview = isWorkspaceOverviewRefId(left.cognitionId)
    const rightOverview = isWorkspaceOverviewRefId(right.cognitionId)
    if (leftOverview !== rightOverview) return leftOverview ? -1 : 1
    return left.cognitionId.localeCompare(right.cognitionId)
  })
}

/**
 * Filter active cognitions to the executor's allowed scopes (`global` + target
 * `project:<workspaceId>`, strictly excluding `user` and foreign projects) and
 * append the target workspace's virtual overview reference when present.
 */
export function collectAvailableReferences(
  cognitions: readonly Cognition[],
  workspace: Workspace | null | undefined,
): Cognition[] {
  const scopes = new Set<string>(['global'])
  if (workspace) scopes.add(`project:${workspace.workspaceId}`)
  const filtered = cognitions.filter(cognition =>
    cognition.status === 'active' && scopes.has(cognition.scope),
  )
  const overviewRef = workspaceOverviewReference(workspace)
  if (overviewRef !== null && !filtered.some(cognition => cognition.cognitionId === overviewRef.cognitionId)) {
    filtered.push(overviewRef)
  }
  return orderReferenceCatalog(filtered)
}
