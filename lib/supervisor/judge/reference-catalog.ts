// Pure helpers for the executor-visible on-demand reference catalog.
// Combines allowed active cognitions (global + target project) with a virtual
// project-scoped reference entry representing workspace.overview so executors
// can request the overview on demand through the exact same whitelist,
// same-version deduplication, and anti-loop machinery without schema changes.

import type { Cognition, Workspace } from '../../storage/types.ts'

export const WORKSPACE_OVERVIEW_REF_PREFIX = 'REF-overview-'
export const REFERENCE_COLLECTION_PREFIX = 'REF-col-'
const REFERENCE_OVERVIEW_COLLECTION_PREFIX = `${REFERENCE_COLLECTION_PREFIX}overview-`
export const REFERENCE_KIND_ORDER = ['rule', 'fact', 'preference', 'experience'] as const
export type ReferenceKind = (typeof REFERENCE_KIND_ORDER)[number]

const REFERENCE_KIND_TITLES: Record<ReferenceKind, string> = {
  rule: '规则',
  fact: '事实',
  preference: '偏好',
  experience: '经验',
}

/** In-memory collection of allowed active references for one scope+kind pair. */
export interface ReferenceCollection {
  readonly collectionId: string
  readonly scope: string
  readonly kind: ReferenceKind
  readonly title: string
  readonly version: number
  readonly updatedAt: number
  readonly members: readonly Cognition[]
}

function isReferenceKind(value: string): value is ReferenceKind {
  return (REFERENCE_KIND_ORDER as readonly string[]).includes(value)
}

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

/** Deterministic positive 31-bit FNV-1a version over normalized content. */
function contentVersion(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash & 0x7fffffff) || 1
}

/** Stable per-reference dedup key used by both individual and collection delivery. */
export function referenceKey(reference: Pick<Cognition, 'cognitionId' | 'version'>): string {
  return `${reference.cognitionId}@${reference.version}`
}

export function referenceCollectionId(scope: string, kind: ReferenceKind): string {
  if (scope === 'global') return `${REFERENCE_COLLECTION_PREFIX}global-${kind}`
  if (scope.startsWith('project:')) {
    return `${REFERENCE_COLLECTION_PREFIX}project-${scope.slice('project:'.length)}-${kind}`
  }
  throw new Error(`unsupported reference collection scope: ${scope}`)
}

export function overviewCollectionId(workspaceId: string): string {
  return `${REFERENCE_OVERVIEW_COLLECTION_PREFIX}${workspaceId}`
}

/** Resolve the legacy overview-collection alias to the current single overview reference id. */
export function overviewReferenceIdFromCollectionAlias(collectionId: string): string | null {
  if (!isOverviewCollectionId(collectionId)) return null
  const workspaceId = collectionId.slice(REFERENCE_OVERVIEW_COLLECTION_PREFIX.length)
  return workspaceId.length > 0 ? workspaceOverviewRefId(workspaceId) : null
}

export function isReferenceCollectionId(collectionId: string): boolean {
  return collectionId.startsWith(REFERENCE_COLLECTION_PREFIX)
    && collectionId.length > REFERENCE_COLLECTION_PREFIX.length
}

export function isOverviewCollectionId(collectionId: string): boolean {
  return collectionId.startsWith(REFERENCE_OVERVIEW_COLLECTION_PREFIX)
    && collectionId.length > REFERENCE_OVERVIEW_COLLECTION_PREFIX.length
}

/** Resolve the whitelist scope encoded in a collection id, or null when malformed. */
export function referenceCollectionScopeOf(collectionId: string): string | null {
  if (!collectionId.startsWith(REFERENCE_COLLECTION_PREFIX) || collectionId.length === REFERENCE_COLLECTION_PREFIX.length) {
    return null
  }
  if (collectionId.startsWith(REFERENCE_OVERVIEW_COLLECTION_PREFIX)) {
    const workspaceId = collectionId.slice(REFERENCE_OVERVIEW_COLLECTION_PREFIX.length)
    return workspaceId.length > 0 ? `project:${workspaceId}` : null
  }
  const rest = collectionId.slice(REFERENCE_COLLECTION_PREFIX.length)
  if (rest.startsWith('global-')) {
    return isReferenceKind(rest.slice('global-'.length)) ? 'global' : null
  }
  if (rest.startsWith('project-')) {
    const tail = rest.slice('project-'.length)
    const separator = tail.lastIndexOf('-')
    if (separator <= 0) return null
    const kind = tail.slice(separator + 1)
    const workspaceId = tail.slice(0, separator)
    return isReferenceKind(kind) && workspaceId.length > 0 ? `project:${workspaceId}` : null
  }
  return null
}

export function referenceCollectionKey(collection: Pick<ReferenceCollection, 'collectionId' | 'version'>): string {
  return `${collection.collectionId}@${collection.version}`
}

function referenceCollectionVersion(members: readonly Cognition[]): number {
  const material = members
    .slice()
    .sort((left, right) => left.cognitionId.localeCompare(right.cognitionId))
    .map(member => referenceKey(member))
    .join('|')
  return contentVersion(material)
}

function referenceCollectionTitle(scope: string, kind: ReferenceKind): string {
  return `${scope === 'global' ? '全局' : '项目'}${REFERENCE_KIND_TITLES[kind]}合集`
}

/**
 * Group allowed active references by scope and kind for the compact catalog.
 * Project overview references are deliberately excluded: they are listed as
 * single entries by buildReferenceCatalog. Inputs are expected to already be
 * whitelisted (global + target project); user and pending entries are
 * defensively dropped.
 */
export function buildReferenceCollections(references: readonly Cognition[]): ReferenceCollection[] {
  const groups = new Map<string, { scope: string; kind: ReferenceKind; members: Cognition[] }>()
  for (const cognition of references) {
    if (cognition.status !== 'active' || cognition.scope === 'user') continue
    if (isWorkspaceOverviewRefId(cognition.cognitionId)) continue
    if (cognition.scope !== 'global' && !cognition.scope.startsWith('project:')) continue
    if (!isReferenceKind(cognition.kind)) continue
    const key = `${cognition.scope}|${cognition.kind}`
    const group = groups.get(key) ?? { scope: cognition.scope, kind: cognition.kind, members: [] }
    group.members.push(cognition)
    groups.set(key, group)
  }
  const collections: ReferenceCollection[] = []
  for (const group of groups.values()) {
    const members = group.members.slice().sort((left, right) => left.cognitionId.localeCompare(right.cognitionId))
    collections.push({
      collectionId: referenceCollectionId(group.scope, group.kind),
      scope: group.scope,
      kind: group.kind,
      title: referenceCollectionTitle(group.scope, group.kind),
      version: referenceCollectionVersion(members),
      updatedAt: Math.max(...members.map(member => member.updatedAt)),
      members,
    })
  }
  return orderReferenceCollections(collections)
}

export type ReferenceCatalogEntry =
  | { readonly kind: 'overview'; readonly reference: Cognition }
  | { readonly kind: 'collection'; readonly collection: ReferenceCollection }

/**
 * Build the executor-visible catalog: project overview as a single entry
 * first, followed by the remaining scope+kind collections. Optional delivered
 * keys filter out already-delivered versions.
 */
export function buildReferenceCatalog(
  references: readonly Cognition[],
  delivered?: ReadonlySet<string>,
): ReferenceCatalogEntry[] {
  const overviews: ReferenceCatalogEntry[] = references
    .filter(cognition =>
      cognition.status === 'active'
      && cognition.scope !== 'user'
      && isWorkspaceOverviewRefId(cognition.cognitionId)
      && (delivered === undefined || !delivered.has(referenceKey(cognition))),
    )
    .slice()
    .sort((left, right) => left.cognitionId.localeCompare(right.cognitionId))
    .map(reference => ({ kind: 'overview' as const, reference }))
  const collections: ReferenceCatalogEntry[] = buildReferenceCollections(references)
    .filter(collection => delivered === undefined || !referenceCollectionDelivered(collection, delivered))
    .map(collection => ({ kind: 'collection' as const, collection }))
  return [...overviews, ...collections]
}

const REFERENCE_KIND_ORDER_INDEX: Record<ReferenceKind, number> = {
  rule: 0,
  fact: 1,
  preference: 2,
  experience: 3,
}

/** Stable catalog order: project groups first, then global groups. */
export function orderReferenceCollections(collections: readonly ReferenceCollection[]): ReferenceCollection[] {
  return collections.slice().sort((left, right) => {
    const leftRank = left.scope === 'global' ? 1 : 0
    const rightRank = right.scope === 'global' ? 1 : 0
    if (leftRank !== rightRank) return leftRank - rightRank
    const kindDiff = REFERENCE_KIND_ORDER_INDEX[left.kind] - REFERENCE_KIND_ORDER_INDEX[right.kind]
    if (kindDiff !== 0) return kindDiff
    return left.collectionId.localeCompare(right.collectionId)
  })
}

/**
 * A collection is considered delivered when its own version was delivered or
 * every member version has already been delivered individually.
 */
export function referenceCollectionDelivered(
  collection: Pick<ReferenceCollection, 'collectionId' | 'version' | 'members'>,
  delivered: ReadonlySet<string>,
): boolean {
  if (delivered.has(referenceCollectionKey(collection))) return true
  return collection.members.length > 0
    && collection.members.every(member => delivered.has(referenceKey(member)))
}

/**
 * Member cognition ids covered by any collection in the same request batch.
 * Listing one of them alongside its collection is idempotently deduplicated.
 */
export function collectionCoveredMemberIds(
  referenceIds: readonly unknown[],
  collectionsById: ReadonlyMap<string, ReferenceCollection>,
): ReadonlySet<string> {
  const covered = new Set<string>()
  for (const referenceId of referenceIds) {
    if (typeof referenceId !== 'string' || !isReferenceCollectionId(referenceId)) continue
    const collection = collectionsById.get(referenceId)
    if (collection === undefined) continue
    for (const member of collection.members) covered.add(member.cognitionId)
  }
  return covered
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
    version: contentVersion(body),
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
