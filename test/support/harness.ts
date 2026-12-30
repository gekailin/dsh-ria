import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CoreRuntime, ExecutorRegistry, RiaStorage, createDefaultStateConfig } from '../../dist/index.js'
import type { ExecutorCapabilities } from '../../lib/executor/types.ts'
import type { ModelRef, RiaSettings } from '../../lib/storage/types.ts'
import { FakeHostSchedulePort, FakeJudgePort, ManualClock, RecordingChatOutboundPort, SequentialIds } from './fake-ports.ts'
import { SimExecutorDriver } from './sim-driver.ts'

export interface HarnessOptions {
  driverId?: string
  capabilities?: Partial<ExecutorCapabilities>
  settings?: Partial<RiaSettings>
  bootId?: string
  withDriver?: boolean
  getChatModel?: () => Promise<ModelRef | null> | ModelRef | null
}

export interface Harness {
  root: string
  storage: RiaStorage
  registry: ExecutorRegistry
  driver: SimExecutorDriver
  runtime: CoreRuntime
  judge: FakeJudgePort
  chat: RecordingChatOutboundPort
  clock: ManualClock
  ids: SequentialIds
  schedule: FakeHostSchedulePort
  cleanup(): void
}

export function makeRoot(prefix = 'dsh-ria-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

export function makeHarness(options: HarnessOptions = {}): Harness {
  const root = makeRoot()
  const driverId = options.driverId ?? 'dsh'
  const driver = new SimExecutorDriver({
    driverId,
    capabilities: options.capabilities,
  })
  const registry = new ExecutorRegistry()
  if (options.withDriver !== false) registry.registerDriver(driver)
  const judge = new FakeJudgePort()
  const chat = new RecordingChatOutboundPort()
  const clock = new ManualClock(1000)
  const ids = new SequentialIds()
  const schedule = new FakeHostSchedulePort()
  const settings = { ...createDefaultStateConfig().settings, ...(options.settings ?? {}) }
  const runtime = new CoreRuntime({
    riaRoot: root,
    registry,
    judge,
    chat,
    schedule,
    clock,
    ids,
    bootId: options.bootId ?? 'boot-1',
    settings,
    ...(options.getChatModel !== undefined ? { getChatModel: options.getChatModel } : {}),
  })
  return {
    root,
    storage: runtime.storage,
    registry,
    driver,
    runtime,
    judge,
    chat,
    clock,
    ids,
    schedule,
    cleanup() {
      try { runtime.dispose() } catch { /* ignore */ }
      try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
    },
  }
}

export interface SeedExecutorOptions {
  driver?: SimExecutorDriver
  driverId?: string
  cwd: string
  workspaceId?: string
  workspaceName?: string
  workspaceKind?: 'project' | 'temp'
  executorId?: string
  title?: string
  mode?: 'dispatch' | 'observe' | 'unfollowed'
  createdBy?: 'user' | 'ria'
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'
  permissionPreset?: string | null
  posTags?: string[]
  negTags?: string[]
  tags?: string[]
  lastObservedSeq?: number
  archived?: boolean
}

export function seedWorkspaceAndExecutor(harness: Harness, options: SeedExecutorOptions): { executorId: string; workspaceId: string } {
  const driver = options.driver ?? harness.driver
  const driverId = options.driverId ?? driver.driverId
  const session = driver.addSession({
    executorId: options.executorId,
    title: options.title,
    cwd: options.cwd,
    sandboxMode: options.sandboxMode ?? 'workspace-write',
    permissionPreset: options.permissionPreset ?? null,
    archived: options.archived ?? false,
  })
  const now = harness.clock.now()
  const workspaceId = options.workspaceId ?? `workspace-${harness.storage.listWorkspaces().length + 1}`
  const existingWorkspace = harness.storage.getWorkspaceByLocator(driverId, options.cwd)
  const executor = {
    executorId: session.executorId,
    driverId,
    title: options.title ?? session.title,
    cwd: options.cwd,
    mode: options.mode ?? 'dispatch',
    sandboxMode: options.sandboxMode ?? 'workspace-write',
    permissionPreset: options.permissionPreset ?? null,
    createdBy: options.createdBy ?? 'user',
    posTags: options.posTags ?? [],
    negTags: options.negTags ?? [],
    tags: options.tags ?? [],
    profiledAt: null,
    lastObservedSeq: options.lastObservedSeq ?? 0,
    model: null,
    archived: options.archived ?? false,
    createdAt: now,
    updatedAt: now,
  }
  harness.storage.commitTicketBatch({
    newWorkspaces: existingWorkspace ? [] : [{
      workspaceId,
      name: options.workspaceName ?? workspaceId,
      driverId,
      cwd: options.cwd,
      kind: options.workspaceKind ?? 'project',
      activeProfileTicketId: null,
      onboardedAt: null,
      onboardedHead: null,
      overview: null,
      createdAt: now,
      updatedAt: now,
    }],
    observeExecutors: [executor],
  })
  return { executorId: session.executorId, workspaceId: existingWorkspace?.workspaceId ?? workspaceId }
}
