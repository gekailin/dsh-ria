import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { Cognition, Executor } from '../../storage/types.ts'
import {
  WORKSPACE_OVERVIEW_REF_PREFIX,
  buildReferenceCatalog,
  buildReferenceCollections,
  collectionCoveredMemberIds,
  collectAvailableReferences,
  isReferenceCollectionId,
  isWorkspaceOverviewRefId,
  orderReferenceCatalog,
  orderReferenceCollections,
  overviewCollectionId,
  overviewReferenceIdFromCollectionAlias,
  referenceCollectionDelivered,
  referenceCollectionId,
  referenceCollectionKey,
  referenceCollectionScopeOf,
  referenceKey,
  workspaceIdFromOverviewRefId,
  workspaceOverviewRefId,
  workspaceOverviewReference,
  type ReferenceCollection,
} from '../judge/reference-catalog.ts'

export {
  WORKSPACE_OVERVIEW_REF_PREFIX,
  buildReferenceCatalog,
  buildReferenceCollections,
  collectAvailableReferences,
  isReferenceCollectionId,
  isWorkspaceOverviewRefId,
  orderReferenceCatalog,
  orderReferenceCollections,
  overviewCollectionId,
  overviewReferenceIdFromCollectionAlias,
  referenceCollectionDelivered,
  referenceCollectionId,
  referenceCollectionKey,
  referenceCollectionScopeOf,
  referenceKey,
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

export type SelectedReference =
  | { readonly kind: 'cognition'; readonly cognition: Cognition; readonly keys: readonly string[] }
  | { readonly kind: 'collection'; readonly collection: ReferenceCollection; readonly keys: readonly string[] }

export type ReferenceSelection =
  | { kind: 'ok'; chosen: SelectedReference[]; keys: string[] }
  | { kind: 'retired'; cognitionId: string; replacedBy: string }
  | { kind: 'rejected'; referenceId: string; reason: 'unknown' | 'duplicate'; duplicateKey?: string }

export function selectReferenceDeliveries(input: {
  cognitionIds: readonly string[]
  allowedById: ReadonlyMap<string, Cognition>
  collectionsById?: ReadonlyMap<string, ReferenceCollection>
  delivered: Set<string>
  retiredReplacement: (cognitionId: string) => string | null
}): ReferenceSelection {
  const collectionsById = input.collectionsById ?? new Map(
    buildReferenceCollections([...input.allowedById.values()]).map(collection => [collection.collectionId, collection]),
  )
  const coveredByBatchCollection = collectionCoveredMemberIds(input.cognitionIds, collectionsById)
  const chosen: SelectedReference[] = []
  const keys: string[] = []
  for (const rawReferenceId of input.cognitionIds) {
    const referenceId = overviewReferenceIdFromCollectionAlias(rawReferenceId) ?? rawReferenceId
    if (isReferenceCollectionId(referenceId)) {
      const collection = collectionsById.get(referenceId)
      if (!collection) return { kind: 'rejected', referenceId, reason: 'unknown' }
      const key = referenceCollectionKey(collection)
      if (referenceCollectionDelivered(collection, input.delivered)) {
        return { kind: 'rejected', referenceId, reason: 'duplicate', duplicateKey: key }
      }
      const selectedKeys = [key, ...collection.members.map(member => referenceKey(member))]
      for (const selectedKey of selectedKeys) input.delivered.add(selectedKey)
      keys.push(...selectedKeys)
      chosen.push({ kind: 'collection', collection, keys: selectedKeys })
      continue
    }
    const cognition = input.allowedById.get(referenceId)
    if (!cognition) {
      const replacedBy = input.retiredReplacement(referenceId)
      if (replacedBy) return { kind: 'retired', cognitionId: referenceId, replacedBy }
      return { kind: 'rejected', referenceId, reason: 'unknown' }
    }
    if (coveredByBatchCollection.has(referenceId)) continue
    const key = referenceKey(cognition)
    if (input.delivered.has(key)) return { kind: 'rejected', referenceId, reason: 'duplicate', duplicateKey: key }
    input.delivered.add(key)
    keys.push(key)
    chosen.push({ kind: 'cognition', cognition, keys: [key] })
  }
  return { kind: 'ok', chosen, keys }
}

export function formatReferenceAnswer(cognitions: readonly Cognition[]): string {
  return cognitions
    .map(cognition => `[${cognition.cognitionId}] ${cognition.title}\n${cognition.body}`)
    .join('\n\n')
}

export function formatSelectedReferenceAnswer(chosen: readonly SelectedReference[]): string {
  return chosen
    .map(entry => entry.kind === 'collection'
      ? [
          `[${entry.collection.collectionId}] ${entry.collection.title}（成员 ${entry.collection.members.length}）`,
          ...entry.collection.members.map(member => `[${member.cognitionId}] ${member.title}\n${member.body}`),
        ].join('\n\n')
      : `[${entry.cognition.cognitionId}] ${entry.cognition.title}\n${entry.cognition.body}`)
    .join('\n\n')
}

export function selectedReferenceIds(chosen: readonly SelectedReference[]): string[] {
  return chosen.map(entry => entry.kind === 'collection'
    ? entry.collection.collectionId
    : entry.cognition.cognitionId)
}
