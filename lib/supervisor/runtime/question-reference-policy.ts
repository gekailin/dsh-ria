import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { Cognition, Executor } from '../../storage/types.ts'
import {
  WORKSPACE_OVERVIEW_REF_PREFIX,
  collectAvailableReferences,
  isWorkspaceOverviewRefId,
  orderReferenceCatalog,
  workspaceIdFromOverviewRefId,
  workspaceOverviewRefId,
  workspaceOverviewReference,
} from '../judge/reference-catalog.ts'

export {
  WORKSPACE_OVERVIEW_REF_PREFIX,
  collectAvailableReferences,
  isWorkspaceOverviewRefId,
  orderReferenceCatalog,
  workspaceIdFromOverviewRefId,
  workspaceOverviewRefId,
  workspaceOverviewReference,
}

export function allowedCognitionsFor(
  storage: SupervisorStorage,
  executor: Executor,
): { allowed: Cognition[]; scopes: Set<string> } {
  const workspace = storage.getWorkspaceByLocator(executor.driverId, executor.cwd)
  const scopes = new Set<string>(['global'])
  if (workspace) scopes.add(`project:${workspace.workspaceId}`)
  const allowed = collectAvailableReferences(storage.listCognitions(), workspace)
  return { allowed, scopes }
}

export type ReferenceSelection =
  | { kind: 'ok'; chosen: Cognition[] }
  | { kind: 'retired'; cognitionId: string; replacedBy: string }
  | { kind: 'rejected' }

export function selectReferenceDeliveries(input: {
  cognitionIds: readonly string[]
  allowedById: ReadonlyMap<string, Cognition>
  delivered: Set<string>
  retiredReplacement: (cognitionId: string) => string | null
}): ReferenceSelection {
  const chosen: Cognition[] = []
  for (const cognitionId of input.cognitionIds) {
    const cognition = input.allowedById.get(cognitionId)
    if (!cognition) {
      const replacedBy = input.retiredReplacement(cognitionId)
      if (replacedBy) return { kind: 'retired', cognitionId, replacedBy }
      return { kind: 'rejected' }
    }
    const key = `${cognition.cognitionId}@${cognition.version}`
    if (input.delivered.has(key)) return { kind: 'rejected' }
    input.delivered.add(key)
    chosen.push(cognition)
  }
  return { kind: 'ok', chosen }
}

export function formatReferenceAnswer(cognitions: readonly Cognition[]): string {
  return cognitions
    .map(cognition => `[${cognition.cognitionId}] ${cognition.title}\n${cognition.body}`)
    .join('\n\n')
}
