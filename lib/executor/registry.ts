import type {
  ArchiveOptions,
  CancelOptions,
  DispatchPayload,
  ExecutorDriver,
  ExecutorDriverKind,
  ExecutorEvent,
  ExecutorInteractionRequest,
  InteractionDecision,
  ModelRef,
  ProbeOptions,
  ProbeResult,
  SessionSnapshot,
  SteerOptions,
} from './types.ts'

export interface DriverSessionList {
  driverId: string
  kind: ExecutorDriverKind
  sessions: SessionSnapshot[]
  error?: string
}

export class ExecutorRegistryError extends Error {
  override readonly name = 'ExecutorRegistryError'
}

type InteractionBridge = {
  isManaged: (executorId: string) => boolean
  onInteraction: (req: ExecutorInteractionRequest) => Promise<InteractionDecision>
}

function validateDriverIdentity(driver: ExecutorDriver): void {
  const { driverId, kind } = driver
  if (driverId === 'dsh') {
    if (kind !== 'dsh') throw new ExecutorRegistryError(`driver ${driverId} must have kind 'dsh'`)
    return
  }
  if (/^dsh:[^:\s]+$/.test(driverId)) {
    if (kind !== 'dsh') throw new ExecutorRegistryError(`driver ${driverId} must have kind 'dsh'`)
    return
  }
  if (/^acp:[^:\s]+$/.test(driverId)) {
    if (kind !== 'acp') throw new ExecutorRegistryError(`driver ${driverId} must have kind 'acp'`)
    return
  }
  throw new ExecutorRegistryError(`invalid driverId format: ${driverId}`)
}

export class ExecutorRegistry {
  private readonly drivers = new Map<string, ExecutorDriver>()
  private readonly eventListeners = new Set<(event: ExecutorEvent) => void>()
  private readonly readyListeners = new Set<(driverId: string) => void>()
  private readonly eventUnsubs = new Map<string, () => void>()
  private readonly bridgeUnsubs = new Map<string, () => void>()
  private bridge: InteractionBridge | null = null

  registerDriver(driver: ExecutorDriver): void {
    validateDriverIdentity(driver)
    if (this.drivers.has(driver.driverId)) {
      throw new ExecutorRegistryError(`executor driver already registered: ${driver.driverId}`)
    }
    let eventUnsub: (() => void) | null = null
    let bridgeUnsub: (() => void) | null = null
    try {
      eventUnsub = driver.subscribe(event => {
        for (const listener of [...this.eventListeners]) {
          try { listener(event) } catch { /* isolate listener failure */ }
        }
      })
      if (this.bridge) {
        bridgeUnsub = driver.setInteractionBridge(this.bridge)
      }
    } catch (error) {
      try { bridgeUnsub?.() } catch { /* ignore */ }
      try { eventUnsub?.() } catch { /* ignore */ }
      throw error
    }
    this.drivers.set(driver.driverId, driver)
    this.eventUnsubs.set(driver.driverId, eventUnsub)
    if (bridgeUnsub) this.bridgeUnsubs.set(driver.driverId, bridgeUnsub)
    this.notifyDriverReady(driver.driverId)
  }

  unregisterDriver(driverId: string): boolean {
    const driver = this.drivers.get(driverId)
    if (!driver) return false
    this.eventUnsubs.get(driverId)?.()
    this.eventUnsubs.delete(driverId)
    this.bridgeUnsubs.get(driverId)?.()
    this.bridgeUnsubs.delete(driverId)
    this.drivers.delete(driverId)
    try { driver.dispose?.() } catch { /* driver cleanup must not block unregistration */ }
    return true
  }

  getDriver(driverId: string): ExecutorDriver | undefined {
    return this.drivers.get(driverId)
  }

  listDrivers(): string[] {
    return [...this.drivers.keys()]
  }

  hasDriver(driverId: string): boolean {
    return this.drivers.has(driverId)
  }

  private resolveForExecutor(executorId: string): ExecutorDriver | undefined {
    if (executorId.length === 0) return undefined
    let best: { id: string; driver: ExecutorDriver } | null = null
    for (const [driverId, driver] of this.drivers) {
      if (driverId === 'dsh') continue
      if (!executorId.startsWith(driverId + ':')) continue
      if (best === null || driverId.length > best.id.length) best = { id: driverId, driver }
    }
    if (best) return best.driver
    if (executorId.startsWith('dsh:') || executorId.startsWith('acp:')) return undefined
    return this.drivers.get('dsh')
  }

  private requireExecutor(executorId: string): ExecutorDriver {
    const driver = this.resolveForExecutor(executorId)
    if (!driver) throw new ExecutorRegistryError(`no executor driver for ${executorId}`)
    return driver
  }

  private requireDriver(driverId: string): ExecutorDriver {
    const driver = this.drivers.get(driverId)
    if (!driver) throw new ExecutorRegistryError(`executor driver not registered: ${driverId}`)
    return driver
  }

  async listSessions(): Promise<SessionSnapshot[]> {
    const groups = await this.listSessionsByDriver()
    return groups.flatMap(group => group.sessions)
  }

  /** Per-driver listing with unavailability/connection errors preserved for read-only diagnostics. */
  async listSessionsByDriver(): Promise<DriverSessionList[]> {
    return Promise.all([...this.drivers.values()].map(async (driver): Promise<DriverSessionList> => {
      try {
        const report = driver.listSessionsReport !== undefined
          ? await driver.listSessionsReport()
          : { sessions: await driver.listSessions() }
        return {
          driverId: driver.driverId,
          kind: driver.kind,
          sessions: report.sessions,
          ...(report.error === undefined ? {} : { error: report.error }),
        }
      } catch (caught) {
        return {
          driverId: driver.driverId,
          kind: driver.kind,
          sessions: [],
          error: caught instanceof Error ? caught.message : String(caught),
        }
      }
    }))
  }

  async probe(executorId: string, opts?: ProbeOptions): Promise<ProbeResult> {
    const driver = this.resolveForExecutor(executorId)
    if (!driver) return { status: 'unreachable' }
    try {
      return await driver.probe(executorId, opts)
    } catch {
      return { status: 'unreachable' }
    }
  }

  async create(driverId: string, spec: {
    cwd: string
    title?: string
    workspaceTitle?: string
    preset?: string
    inspector?: boolean
    model?: ModelRef
    sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'
  }): Promise<SessionSnapshot> {
    return this.requireDriver(driverId).create(spec)
  }

  async dispatch(executorId: string, payload: DispatchPayload): Promise<{ messageId: string; baseSeq: number }> {
    return this.requireExecutor(executorId).dispatch(executorId, payload)
  }

  async steer(executorId: string, message: string, meta: SteerOptions): Promise<{ delivered: boolean; reason?: string }> {
    return this.requireExecutor(executorId).steer(executorId, message, meta)
  }

  async forward(executorId: string, rawContent: string, opts?: { requestId: string; attachments?: Array<{ path: string; mime: string; name?: string }> }): Promise<{ messageId: string }> {
    return this.requireExecutor(executorId).forward(executorId, rawContent, opts)
  }

  async cancel(executorId: string, opts?: CancelOptions): Promise<{ signalSent: boolean; removedMessageIds: string[] }> {
    return this.requireExecutor(executorId).cancel(executorId, opts)
  }

  async archive(executorId: string, opts?: ArchiveOptions): Promise<void> {
    return this.requireExecutor(executorId).archive(executorId, opts)
  }

  async answerContinuedQuestion(executorId: string, callId: string, answers: unknown): Promise<void> {
    const driver = this.requireExecutor(executorId)
    if (!driver.answerContinuedQuestion) throw new ExecutorRegistryError(`driver ${driver.driverId} does not support answerContinuedQuestion`)
    await driver.answerContinuedQuestion(executorId, callId, answers)
  }

  async readTranscript(executorId: string, opts?: { fromSeq?: number; toSeq?: number; maxChars?: number }): Promise<{ text: string; at?: number } | null> {
    return this.requireExecutor(executorId).readTranscript(executorId, opts)
  }

  async replaySince(executorId: string, afterSeq: number): Promise<ExecutorEvent[]> {
    return this.requireExecutor(executorId).replaySince(executorId, afterSeq)
  }

  subscribe(listener: (event: ExecutorEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  setInteractionBridge(bridge: InteractionBridge): () => void {
    const installed = new Map<string, () => void>()
    try {
      for (const [driverId, driver] of this.drivers) {
        installed.set(driverId, driver.setInteractionBridge(bridge))
      }
    } catch (error) {
      for (const unsub of installed.values()) {
        try { unsub() } catch { /* ignore */ }
      }
      throw error
    }
    for (const unsub of this.bridgeUnsubs.values()) {
      try { unsub() } catch { /* ignore */ }
    }
    this.bridgeUnsubs.clear()
    this.bridge = bridge
    for (const [driverId, unsub] of installed) {
      this.bridgeUnsubs.set(driverId, unsub)
    }
    return () => {
      if (this.bridge !== bridge) return
      for (const unsub of this.bridgeUnsubs.values()) {
        try { unsub() } catch { /* ignore */ }
      }
      this.bridgeUnsubs.clear()
      this.bridge = null
    }
  }

  onDriverReady(listener: (driverId: string) => void): () => void {
    this.readyListeners.add(listener)
    return () => this.readyListeners.delete(listener)
  }

  notifyDriverReady(driverId: string): void {
    if (!this.drivers.has(driverId)) return
    for (const listener of [...this.readyListeners]) {
      try { listener(driverId) } catch { /* isolate listener failure */ }
    }
  }

  async syncManagedExecutors(executorIds: readonly string[], targetDriverId?: string): Promise<void> {
    const byDriver = new Map<ExecutorDriver, string[]>()
    for (const [driverId, driver] of this.drivers) {
      if (targetDriverId !== undefined && driverId !== targetDriverId) continue
      if (driver.syncManagedExecutors) byDriver.set(driver, [])
    }
    for (const executorId of executorIds) {
      const driver = this.resolveForExecutor(executorId)
      if (!driver || !driver.syncManagedExecutors) continue
      if (targetDriverId !== undefined && driver.driverId !== targetDriverId) continue
      byDriver.get(driver)?.push(executorId)
    }
    await Promise.allSettled(
      [...byDriver.entries()].map(([driver, ids]) =>
        Promise.resolve().then(() => driver.syncManagedExecutors?.(ids)),
      ),
    )
  }

  async listModels(driverId: string): Promise<Array<{ provider: string; model: string; label?: string; reasoningEfforts?: string[] }>> {
    const driver = this.drivers.get(driverId)
    if (!driver?.listModels) return []
    return driver.listModels()
  }

  async listPresets(driverId: string): Promise<Array<{ id: string; name?: string; description?: string; isDefault?: boolean }>> {
    const driver = this.drivers.get(driverId)
    if (!driver?.listPresets) return []
    return driver.listPresets()
  }

  async updateSession(executorId: string, patch: { title?: string; model?: ModelRef; sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'; permission?: string }): Promise<void> {
    const driver = this.requireExecutor(executorId)
    if (!driver.updateSession) throw new ExecutorRegistryError(`driver ${driver.driverId} does not support updateSession`)
    await driver.updateSession(executorId, patch)
  }

  async compact(executorId: string): Promise<void> {
    const driver = this.requireExecutor(executorId)
    if (!driver.compact) throw new ExecutorRegistryError(`driver ${driver.driverId} does not support compact`)
    await driver.compact(executorId)
  }

  async probeWorkspaceHead(driverId: string, cwd: string): Promise<string | null> {
    const driver = this.drivers.get(driverId)
    if (!driver?.probeWorkspaceHead) return null
    return driver.probeWorkspaceHead(cwd)
  }
}
