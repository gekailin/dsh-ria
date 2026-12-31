import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import type {
  ArchiveOptions,
  BackgroundWorkRef,
  CancelOptions,
  DispatchPayload,
  ExecutorCapabilities,
  ExecutorDriver,
  ExecutorDriverKind,
  ExecutorEvent,
  ExecutorInteractionRequest,
  InputOrigin,
  InteractionAbortReason,
  InteractionDecision,
  InteractionQuestion,
  InteractionTimeout,
  ModelRef,
  NativeInteractionOutcome,
  ProbeOptions,
  ProbeResult,
  SandboxMode,
  SessionSnapshot,
  SteerOptions,
  TurnStopReason,
} from '../types.ts'
import type {
  DshAgent,
  DshAgentPresetRow,
  DshApprovalOutcome,
  DshApprovalRequestEvent,
  DshAskUserQuestionAnswer,
  DshAskUserQuestionRequestEvent,
  DshCommandExecution,
  DshContentBlock,
  DshHostContext,
  DshImageMediaType,
  DshModelSelection,
  DshSession,
  DshSessionEvent,
  DshSessionHeader,
  DshSessionPersistenceSnapshot,
  DshSessionSummary,
  DshUserMessage,
  DshUserQuestionProjectionView,
  DshWorkspace,
} from './host-types.ts'

type CreateSpec = Parameters<ExecutorDriver['create']>[0]
type InteractionBridge = {
  isManaged: (executorId: string) => boolean
  onInteraction: (req: ExecutorInteractionRequest) => Promise<InteractionDecision>
}

// DSH's cold persistence read decompresses the whole log and materializes every
// event before slicing it. Automatic reconciliation must not load a very large
// session log into the web heap; oversized cold sessions stay on cached
// projections and skip boot replay/pending confirmation instead.
const COLD_LOG_FULL_READ_BYTE_LIMIT = 4 * 1024 * 1024
const COLD_LOG_FULL_READ_EVENT_LIMIT = 10_000

export interface DshInspectorCreatedResult {
  readonly allowInheritedTools?: readonly string[]
}

export interface DshSessionDriverOptions {
  readonly driverId?: string
  readonly now?: () => number
  /** Dedicated cwd for one-shot Inspector sessions; also registered as their workspace. */
  readonly inspectorRoot?: string
  readonly onInspectorCreated?: (agent: DshAgent, spec: CreateSpec) => DshInspectorCreatedResult | void | Promise<DshInspectorCreatedResult | void>
  readonly onAudit?: (entry: Record<string, unknown>) => void
}

interface InboxMirrorEntry {
  id: string
  rpcId?: string
}

interface InboxMirror {
  nextTurn: InboxMirrorEntry[]
  nextStep: InboxMirrorEntry[]
}

interface TurnCache {
  lastAssistantText: string
  deliverables: string[]
  /** The current turn was started solely to refresh a stale routed request header. */
  internalRefresh?: boolean
}

interface NormalizeState {
  inboxMirrors: Map<string, InboxMirror>
  turnCaches: Map<string, TurnCache>
  jobSettledSeq: Map<string, number> | null
}

const IMAGE_MEDIA_TYPES: readonly DshImageMediaType[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
const TERMINAL_TURN_REASONS = new Set(['aborted', 'error', 'blocked', 'interrupted', 'forked'])
const INHERITED_INSPECTOR_TOOLS: readonly string[] = ['read', 'glob', 'grep']
const MAX_JOB_SETTLED_SEQ = 1000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (isRecord(error) && typeof error.message === 'string') return error.message
  return String(error)
}

function errorCode(error: unknown): string | undefined {
  if (isRecord(error) && typeof error.code === 'string') return error.code
  return undefined
}

function isImageMediaType(value: string): value is DshImageMediaType {
  return (IMAGE_MEDIA_TYPES as readonly string[]).includes(value)
}

type RpcKind = 'dispatch' | 'steer' | 'assist' | 'inject' | 'forward'

function encodeRpcId(kind: RpcKind, messageId: string): string {
  return `ria:${kind}:${messageId}`
}

function decodeRpcId(rpcId: unknown): { origin: InputOrigin; messageId: string; contextAssist: boolean; injected: boolean } | null {
  if (typeof rpcId !== 'string') return null
  if (rpcId.startsWith('ria:dispatch:')) return { origin: 'ria_dispatch', messageId: rpcId.slice('ria:dispatch:'.length), contextAssist: false, injected: false }
  if (rpcId.startsWith('ria:steer:')) return { origin: 'ria_steer', messageId: rpcId.slice('ria:steer:'.length), contextAssist: false, injected: false }
  // ria:assist: is a context_assist; ria:inject: is an ifBusyOnly steer without context semantics
  // (e.g. an approval-rejection note). Both are injected next-step inputs cleaned on turn end.
  if (rpcId.startsWith('ria:assist:')) return { origin: 'ria_steer', messageId: rpcId.slice('ria:assist:'.length), contextAssist: true, injected: true }
  if (rpcId.startsWith('ria:inject:')) return { origin: 'ria_steer', messageId: rpcId.slice('ria:inject:'.length), contextAssist: false, injected: true }
  if (rpcId.startsWith('ria:forward:')) return { origin: 'ria_forward', messageId: rpcId.slice('ria:forward:'.length), contextAssist: false, injected: false }
  return null
}

/**
 * DSH SessionSeq is zero-based (the next event seq is always the log length),
 * while the Supervisor's committed cursor starts at 0 for "nothing observed"
 * and treats every event seq <= lastObservedSeq as already consumed. Emitting
 * DSH events as seq + 1 keeps the first event (raw 0) observable and makes
 * probe().lastSeq (session.seq, the log length) the last emitted seq.
 */
function publicEventSeq(rawSeq: number): number {
  return rawSeq + 1
}

function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('')
}

function makeProgrammaticError(name: string, code: string, message: string): Error {
  const error = new Error(message)
  error.name = name
  Object.assign(error, { code })
  return error
}

function makeUserQuestionError(message: string, code: string): Error {
  return makeProgrammaticError('UserQuestionError', code, message)
}

function isInteractionAbortReason(reason: unknown): reason is InteractionAbortReason {
  if (!isRecord(reason) || typeof reason.kind !== 'string') return false
  if (reason.kind === 'ask_timed_out') return typeof reason.callId === 'string'
  return reason.kind === 'timeout' || reason.kind === 'turn_aborted' || reason.kind === 'peer_cancelled'
}

function interactionQuestionsFromDsh(raw: readonly { readonly id: string; readonly question: string; readonly options?: readonly { readonly label: string }[]; readonly multiSelect?: boolean }[]): InteractionQuestion[] {
  return raw.map(item => ({
    id: item.id,
    question: item.question,
    ...(item.options === undefined ? {} : { options: item.options.map(option => ({ id: option.label, label: option.label })) }),
    ...(item.multiSelect === undefined ? {} : { multiSelect: item.multiSelect }),
  }))
}

function normalizedAnswersFromUnknown(answers: unknown): DshAskUserQuestionAnswer | null {
  if (Array.isArray(answers)) {
    const items = answers.flatMap(item => {
      const record = asRecord(item)
      if (!record) return []
      const id = asString(record.id)
      if (id === undefined) return []
      const selected = Array.isArray(record.selected) ? record.selected.filter((value): value is string => typeof value === 'string') : []
      const custom = asString(record.custom)
      return [{ id, selected, ...(custom === undefined ? {} : { custom }) }]
    })
    return { answers: items }
  }
  const record = asRecord(answers)
  if (!record) return null
  if ('answers' in record) {
    const nested = asRecord({ answers: record.answers })
    if (nested) return normalizedAnswersFromUnknown(record.answers)
  }
  return null
}

function withIsolatedSignal<T>(target: { signal?: AbortSignal }, signal: AbortSignal, call: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(target, 'signal')
  Object.defineProperty(target, 'signal', { value: signal, configurable: true, writable: true })
  const restore = (): void => {
    try {
      if (descriptor === undefined) Reflect.deleteProperty(target, 'signal')
      else Object.defineProperty(target, 'signal', descriptor)
    } catch { /* target became non-configurable; nothing else we can do */ }
  }
  let promise: Promise<T> | undefined
  try {
    promise = call()
  } catch (error) {
    restore()
    throw error
  }
  if (promise === undefined) {
    restore()
    throw new Error('waterfall next() did not return a promise')
  }
  // Keep the isolated signal on the shared waterfall request until the
  // downstream chain actually settles. DSH's api-remotes queues that same
  // request object and api-gateway reads request.signal asynchronously after
  // next() has returned; restoring immediately would bind the native gateway
  // to the upstream signal, so a Chat-side win could never cancel the native
  // approval/question dialog.
  return Promise.resolve(promise).finally(restore)
}

function gitHead(cwd: string): Promise<string | null> {
  return new Promise(resolve => {
    try {
      execFile('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }, (error, stdout) => {
        if (error) {
          resolve(null)
          return
        }
        const head = stdout.trim()
        resolve(head.length > 0 ? head : null)
      })
    } catch {
      resolve(null)
    }
  })
}

export class DshSessionDriver implements ExecutorDriver {
  readonly kind: ExecutorDriverKind = 'dsh'
  readonly driverId: string
  readonly capabilities: ExecutorCapabilities = {
    supportsMidTurnSteer: true,
    supportsImages: true,
    supportsReadOnlyInspector: true,
  }
  private readonly ctx: DshHostContext
  private readonly options: DshSessionDriverOptions
  private readonly listeners = new Set<(event: ExecutorEvent) => void>()
  private bridge: InteractionBridge | null = null
  private readonly inspectorSessionIds = new Set<string>()
  private readonly inboxMirrors = new Map<string, InboxMirror>()
  private readonly turnCaches = new Map<string, TurnCache>()
  private readonly jobSettledSeq = new Map<string, number>()
  private readonly toolArgsCache = new Map<string, { name: string; arguments: unknown }>()
  private readonly subagentRuns = new Map<string, Map<string, BackgroundWorkRef>>()
  private interactionCounter = 0
  private forwardCounter = 0
  private headerRefreshCounter = 0
  private readonly unsubscribe: Array<() => void> = []

  constructor(ctx: DshHostContext, options: DshSessionDriverOptions = {}) {
    this.ctx = ctx
    this.options = options
    this.driverId = options.driverId ?? 'dsh'
    this.unsubscribe.push(ctx.on('session/event', (session, event) => this.handleLiveSessionEvent(session, event)))
    this.unsubscribe.push(ctx.on('workspace/session-archived', payload => {
      this.cleanupSession(payload.sessionId)
      this.emit({ type: 'meta_changed', executorId: payload.sessionId, patch: { archived: true }, at: this.now() })
    }))
    this.unsubscribe.push(ctx.on('agent/status', payload => {
      if (payload.status !== 'idle') return
      this.cleanupInjectedSteers(payload.agent)
      const boundary = ctx.agents.turnBoundaryOf(payload.agent.session)
      if (boundary.openTurnStartSeq !== null) {
        this.emit({ type: 'anomaly', executorId: payload.agent.id, kind: 'idle_without_turn_end', at: this.now() })
      }
    }))
    this.unsubscribe.push(ctx.on('agent/error', payload => {
      this.emit({ type: 'anomaly', executorId: payload.agent.id, kind: 'error', at: this.now() })
    }))
    if (ctx.jobs) {
      this.unsubscribe.push(ctx.jobs.events.subscribe({ owners: 'all' }, event => this.handleJobEvent(event)))
    }
    this.unsubscribe.push(ctx.on('subagent/start', info => {
      const runs = this.subagentRuns.get(info.parentSessionId) ?? new Map<string, BackgroundWorkRef>()
      runs.set(info.id, { id: info.id, kind: 'subagent', label: `${info.provider}:${info.id}` })
      this.subagentRuns.set(info.parentSessionId, runs)
    }))
    this.unsubscribe.push(ctx.on('subagent/end', info => {
      const runs = this.subagentRuns.get(info.parentSessionId)
      runs?.delete(info.id)
      if (runs && runs.size === 0) this.subagentRuns.delete(info.parentSessionId)
      queueMicrotask(() => {
        const agent = ctx.agents.get(info.parentSessionId)
        if (!agent) return
        const wokeNextTurn = agent.status === 'running' || agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0
        this.emit({
          type: 'background_settled',
          executorId: info.parentSessionId,
          settledIds: [info.id],
          summary: `subagent ${info.provider} ${info.stopReason}`,
          wokeNextTurn,
          at: this.now(),
        })
      })
    }))
    this.unsubscribe.push(ctx.on('tools/pre-execute', (exec, next) => {
      if (exec.agent && exec.callId.length > 0 && this.bridge?.isManaged(exec.agent.id)) {
        const key = `${exec.agent.id}:${exec.callId}`
        this.toolArgsCache.delete(key)
        this.toolArgsCache.set(key, { name: exec.name, arguments: exec.arguments })
        while (this.toolArgsCache.size > 500) {
          const first = this.toolArgsCache.keys().next()
          if (first.done) break
          this.toolArgsCache.delete(first.value)
        }
      }
      return next()
    }, { prepend: true }))
    this.unsubscribe.push(ctx.on('tools/result', exec => {
      if (exec.agent) this.toolArgsCache.delete(`${exec.agent.id}:${exec.callId}`)
      return undefined
    }))
    this.unsubscribe.push(ctx.on('approval/request', (req, next) => this.handleApprovalRequest(req, next), { prepend: true }))
    this.unsubscribe.push(ctx.on('user-questions/request', (req, next) => this.handleQuestionRequest(req, next), { prepend: true }))
    for (const agent of ctx.agents.list()) this.syncInboxMirrorFromAgent(agent)
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private emit(event: ExecutorEvent): void {
    for (const listener of [...this.listeners]) listener(event)
  }

  private audit(entry: Record<string, unknown>): void {
    try { this.options.onAudit?.(entry) } catch { /* audit failure must not break delivery */ }
  }

  private mirrorEntries(messages: readonly DshUserMessage[]): InboxMirrorEntry[] {
    return messages.map(message => ({
      id: message.id,
      ...(typeof message.source.rpcId === 'string' ? { rpcId: message.source.rpcId } : {}),
    }))
  }

  private syncInboxMirrorFromAgent(agent: DshAgent): void {
    this.inboxMirrors.set(agent.id, {
      nextTurn: this.mirrorEntries(agent.inbox.nextTurn),
      nextStep: this.mirrorEntries(agent.inbox.nextStep),
    })
  }

  private async requireAgent(executorId: string): Promise<DshAgent> {
    const resolved = await this.ctx.sessionController.resolveAgent(executorId)
    if ('agent' in resolved) return resolved.agent
    throw new Error(`DSH agent unavailable for ${executorId}: ${errorMessage(resolved.error)}`)
  }

  private handleLiveSessionEvent(session: DshSession, event: DshSessionEvent): void {
    const state: NormalizeState = {
      inboxMirrors: this.inboxMirrors,
      turnCaches: this.turnCaches,
      jobSettledSeq: this.jobSettledSeq,
    }
    this.normalizeSessionEvent(session.id, event, state, true, normalized => this.emit(normalized))
  }

  private normalizeSessionEvent(
    executorId: string,
    event: DshSessionEvent,
    state: NormalizeState,
    live: boolean,
    sink: (event: ExecutorEvent) => void,
  ): void {
    const data = asRecord(event.data)
    const seq = publicEventSeq(event.seq)
    switch (event.type) {
      case 'user/message': {
        if (!data) return
        const source = asRecord(data.source) ?? {}
        const sourceKind = asString(source.kind) ?? ''
        const replacement = event.surfaceOp !== undefined && event.surfaceOp !== 'append'
        const compactCheckpoint = sourceKind === 'compact-checkpoint'
        const text = textOfContent(data.content)
        const eventMessageId = asString(data.id)
        if (sourceKind === 'ria-compact-refresh') {
          const cache = state.turnCaches.get(executorId) ?? { lastAssistantText: '', deliverables: [] }
          cache.internalRefresh = true
          state.turnCaches.set(executorId, cache)
        }
        let origin: InputOrigin = 'internal'
        let messageId: string | undefined = eventMessageId
        let callId: string | undefined
        let contextAssist = false
        if (!replacement && !compactCheckpoint) {
          if (sourceKind === 'user-question-reply') {
            origin = 'continued_reply'
            callId = asString(source.callId)
          } else if (sourceKind === 'user' || sourceKind === 'retry') {
            const decoded = decodeRpcId(source.rpcId)
            if (decoded) {
              origin = decoded.origin
              messageId = decoded.messageId
              contextAssist = decoded.contextAssist
            } else {
              origin = 'human'
            }
          } else {
            origin = 'internal'
          }
        }
        sink({
          seq,
          type: 'input_committed',
          executorId,
          origin,
          ...(messageId === undefined ? {} : { messageId }),
          text,
          ...(callId === undefined ? {} : { callId }),
          ...(contextAssist ? { contextAssist: true } : {}),
          at: event.time,
        })
        return
      }
      case 'agent/inbox/spliced': {
        if (!data) return
        const target = asString(data.target)
        if (target !== 'next-turn' && target !== 'next-step') return
        const mirror = state.inboxMirrors.get(executorId) ?? { nextTurn: [], nextStep: [] }
        if (!state.inboxMirrors.has(executorId)) state.inboxMirrors.set(executorId, mirror)
        const list = target === 'next-turn' ? mirror.nextTurn : mirror.nextStep
        const start = typeof data.start === 'number' ? Math.trunc(data.start) : 0
        const removedCount = typeof data.removedCount === 'number' ? Math.trunc(data.removedCount) : 0
        const insertedRaw = Array.isArray(data.inserted) ? data.inserted : []
        const inserted: InboxMirrorEntry[] = insertedRaw.flatMap(item => {
          const record = asRecord(item)
          if (!record) return []
          const id = asString(record.id)
          if (id === undefined) return []
          const source = asRecord(record.source)
          const rpcId = asString(source?.rpcId)
          return [{ id, ...(rpcId === undefined ? {} : { rpcId }) }]
        })
        const actualStart = start < 0 ? Math.max(list.length + start, 0) : Math.min(start, list.length)
        const actualRemoved = Math.max(Math.min(removedCount, list.length - actualStart), 0)
        const removed = list.splice(actualStart, actualRemoved, ...inserted)
        if (data.outcome === 'canceled' && removed.length > 0) {
          const insertedIds = new Set(inserted.map(entry => entry.id))
          for (const entry of removed) {
            if (insertedIds.has(entry.id)) continue
            const decoded = decodeRpcId(entry.rpcId)
            // Injected next-step inputs (assist/inject) are cleaned without fabricating discards.
            if (!decoded || decoded.injected) continue
            const messageId = decoded.messageId
            if (decoded.origin !== 'ria_dispatch' && decoded.origin !== 'ria_steer' && decoded.origin !== 'ria_forward') continue
            sink({
              seq,
              type: 'input_discarded',
              executorId,
              messageId,
              reason: 'inbox_canceled',
              at: event.time,
            })
          }
        }
        return
      }
      case 'assistant/message': {
        if (!data) return
        const message = asRecord(data.message)
        const text = textOfContent(message?.content)
        if (text.length > 0) state.turnCaches.get(executorId) ? (state.turnCaches.get(executorId)!.lastAssistantText = text) : state.turnCaches.set(executorId, { lastAssistantText: text, deliverables: [] })
        return
      }
      case 'deliverables/presented': {
        if (!data || !Array.isArray(data.files)) return
        const cache = state.turnCaches.get(executorId) ?? { lastAssistantText: '', deliverables: [] }
        if (!state.turnCaches.has(executorId)) state.turnCaches.set(executorId, cache)
        for (const item of data.files) {
          const record = asRecord(item)
          const path = asString(record?.path)
          if (path !== undefined && !cache.deliverables.includes(path)) cache.deliverables.push(path)
        }
        return
      }
      case 'turn/end': {
        if (!data) return
        const reasonRecord = asRecord(data.reason) ?? {}
        const reasonKind = asString(reasonRecord.kind) ?? 'completed'
        const stopReason = mapTurnEndReason(reasonKind)
        const cache = state.turnCaches.get(executorId)
        const error = stopReason === 'error' ? turnEndErrorMessage(reasonRecord.error) : undefined
        const activeBackground = live ? this.probeActiveBackground(executorId) : []
        if (cache?.internalRefresh !== true) {
          sink({
            seq,
            type: 'turn_end',
            executorId,
            stopReason,
            finalText: cache?.lastAssistantText ?? '',
            ...(cache && cache.deliverables.length > 0 ? { deliverables: [...cache.deliverables] } : {}),
            ...(error === undefined ? {} : { error }),
            activeBackground,
            at: event.time,
          })
        }
        state.turnCaches.delete(executorId)
        if (live && TERMINAL_TURN_REASONS.has(reasonKind)) {
          const liveAgent = this.ctx.agents.get(executorId)
          if (liveAgent) this.cleanupInjectedSteers(liveAgent)
        }
        return
      }
      case 'sandbox/mode': {
        const mode = asString(data?.mode)
        if (mode !== 'read-only' && mode !== 'workspace-write' && mode !== 'danger-full-access') return
        sink({ seq, type: 'meta_changed', executorId, patch: { sandboxMode: mode }, at: event.time })
        return
      }
      case 'permission/preset': {
        const preset = asString(data?.preset)
        if (preset === undefined) return
        sink({ seq, type: 'meta_changed', executorId, patch: { permissionPreset: preset }, at: event.time })
        return
      }
      case 'session/title': {
        const title = asString(data?.title)
        if (title === undefined) return
        sink({ seq, type: 'meta_changed', executorId, patch: { title }, at: event.time })
        return
      }
      case 'model/selection': {
        const provider = asString(data?.provider)
        const model = asString(data?.model)
        if (provider === undefined || model === undefined) return
        const reasoningEffort = asString(data?.reasoningEffort)
        sink({
          seq,
          type: 'meta_changed',
          executorId,
          patch: { model: { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) } },
          at: event.time,
        })
        return
      }
      case 'workspace-root/change': {
        const cwd = asString(data?.cwd)
        if (cwd === undefined) return
        sink({ seq, type: 'meta_changed', executorId, patch: { cwd }, at: event.time })
        return
      }
      case 'job/settled': {
        if (asString(data?.cause) === 'teardown') return
        const jobId = asString(data?.jobId)
        if (state.jobSettledSeq) {
          if (jobId !== undefined) {
            state.jobSettledSeq.set(jobId, seq)
            while (state.jobSettledSeq.size > MAX_JOB_SETTLED_SEQ) {
              const oldest = state.jobSettledSeq.keys().next()
              if (oldest.done) break
              state.jobSettledSeq.delete(oldest.value)
            }
          }
          return
        }
        if (jobId === undefined) return
        const owner = asString(data?.owner) ?? executorId
        const label = asString(data?.label) ?? jobId
        const detail = asString(data?.detail)
        sink({
          seq,
          type: 'background_settled',
          executorId: owner,
          settledIds: [jobId],
          summary: detail !== undefined && detail.length > 0 ? `${label} (${detail})` : label,
          wokeNextTurn: false,
          at: event.time,
        })
        return
      }
      default:
        return
    }
  }

  private cleanupInjectedSteers(agent: DshAgent): void {
    for (const message of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) {
      const decoded = decodeRpcId(message.source.rpcId)
      if (!decoded || !decoded.injected) continue
      agent.inbox.remove(message.id)
      this.audit({
        event: decoded.contextAssist ? 'context_assist.discarded_on_turn_end' : 'steer.discarded_on_turn_end',
        executorId: agent.id,
        messageId: decoded.messageId,
      })
    }
  }

  /** Drop every per-session cache entry once the Session is archived or disposed. */
  private cleanupSession(sessionId: string): void {
    this.inspectorSessionIds.delete(sessionId)
    this.inboxMirrors.delete(sessionId)
    this.turnCaches.delete(sessionId)
    this.subagentRuns.delete(sessionId)
    const prefix = `${sessionId}:`
    for (const key of [...this.toolArgsCache.keys()]) {
      if (key.startsWith(prefix)) this.toolArgsCache.delete(key)
    }
  }

  private handleJobEvent(event: { readonly type: string; readonly job?: { readonly id: string; readonly owner?: string; readonly label: string; readonly description?: string; readonly detail?: string; readonly finishedAt?: number }; readonly cause?: string }): void {
    if (event.type !== 'settled' || !event.job) return
    if (event.cause === 'teardown') return
    const job = event.job
    const owner = job.owner
    if (owner === undefined) return
    const seq = this.jobSettledSeq.get(job.id)
    this.jobSettledSeq.delete(job.id)
    queueMicrotask(() => {
      const agent = this.ctx.agents.get(owner)
      if (!agent) return
      const wokeNextTurn = agent.status === 'running' || agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0
      const base = job.label.length > 0 ? job.label : (job.description ?? job.id)
      const summary = job.detail !== undefined && job.detail.length > 0 ? `${base} (${job.detail})` : base
      this.emit({
        ...(seq === undefined ? {} : { seq }),
        type: 'background_settled',
        executorId: owner,
        settledIds: [job.id],
        summary,
        wokeNextTurn,
        at: job.finishedAt ?? this.now(),
      })
    })
  }

  private probeActiveBackground(executorId: string): BackgroundWorkRef[] {
    const result: BackgroundWorkRef[] = []
    const jobs = this.ctx.jobs?.list(executorId) ?? []
    for (const job of jobs) {
      // jobs.list(caller) also returns every unowned job; only work owned by
      // this session belongs to its background set.
      if (job.owner !== executorId) continue
      if (job.status !== 'running' && job.status !== 'stopping') continue
      result.push({ id: job.id, kind: 'job', label: job.label })
    }
    const runs = this.subagentRuns.get(executorId)
    if (runs) for (const ref of runs.values()) result.push({ ...ref })
    return result
  }

  private extractContinuedQuestions(values: Readonly<Record<string, unknown>> | undefined): Array<{ callId: string; questions: InteractionQuestion[] }> {
    const value = asRecord(values?.userQuestions) as unknown as DshUserQuestionProjectionView | undefined
    if (!value || !Array.isArray(value.active)) return []
    const result: Array<{ callId: string; questions: InteractionQuestion[] }> = []
    for (const item of value.active) {
      if (!isRecord(item) || item.state !== 'continued' || typeof item.callId !== 'string' || !Array.isArray(item.questions)) continue
      result.push({ callId: item.callId, questions: interactionQuestionsFromDsh(item.questions as never) })
    }
    return result
  }

  private extractPendingInputIdsFromInbox(inboxValue: unknown): string[] {
    const inbox = asRecord(inboxValue)
    if (!inbox) return []
    const pendingInputIds: string[] = []
    for (const key of ['next-turn', 'next-step'] as const) {
      const list = inbox[key]
      if (!Array.isArray(list)) continue
      for (const item of list) {
        const record = asRecord(item)
        if (!record) continue
        const id = asString(record.id)
        const source = asRecord(record.source)
        const decoded = decodeRpcId(source?.rpcId)
        if (decoded !== null) pendingInputIds.push(decoded.messageId)
        else if (id !== undefined) pendingInputIds.push(id)
      }
    }
    return pendingInputIds
  }

  private readContinuedQuestionsFromCache(header: DshSessionHeader): Array<{ callId: string; questions: InteractionQuestion[] }> {
    const projections = this.ctx.sessionProjections
    if (!projections) return []
    try {
      const snapshot = projections.getProjectionsFromCache(header, ['userQuestions'])
      return this.extractContinuedQuestions(snapshot?.values)
    } catch {
      return []
    }
  }

  private readContinuedQuestionsLive(session: DshSession | undefined): Array<{ callId: string; questions: InteractionQuestion[] }> {
    const projections = this.ctx.sessionProjections
    if (!projections || !session) return []
    try {
      const snapshot = projections.getProjections(session, ['userQuestions'])
      return this.extractContinuedQuestions(snapshot?.values)
    } catch {
      return []
    }
  }

  async listSessions(): Promise<SessionSnapshot[]> {
    const seen = new Map<string, SessionSnapshot>()
    const signal = new AbortController().signal
    const add = async (header: DshSessionHeader, summary?: DshSessionSummary, liveSession?: DshSession): Promise<void> => {
      if (header.origin === 'subagent') return
      if (seen.has(header.id)) return
      const snapshot = await this.snapshotForSession(header, signal, summary, liveSession)
      if (snapshot) seen.set(snapshot.executorId, snapshot)
    }
    try {
      if (this.ctx.sessionQuery) {
        const records = await this.ctx.sessionQuery.listSessions(signal)
        for (const record of records) {
          const liveSession = this.ctx.sessions.get(record.header.id)
          await add(record.header, undefined, liveSession)
        }
      } else if (this.ctx.sessionController) {
        const listed = await this.ctx.sessionController.list({}, signal)
        for (const item of listed.items) {
          if (item.origin === 'subagent') continue
          const liveSession = this.ctx.sessions.get(item.sessionId)
          const header: DshSessionHeader = liveSession?.header ?? {
            id: item.sessionId,
            createdAt: item.updatedAt,
            ...(item.cwd === undefined ? {} : { cwd: item.cwd }),
            ...(item.origin === undefined ? {} : { origin: item.origin }),
            ...(item.parentSessionId === undefined ? {} : { parentSession: item.parentSessionId }),
          }
          await add(header, item, liveSession)
        }
      }
      for (const session of this.ctx.sessions.list()) {
        await add(session.header, undefined, session)
      }
    } catch (error) {
      throw new Error(`failed to list DSH sessions: ${errorMessage(error)}`)
    }
    return [...seen.values()]
  }

  private async snapshotForSession(header: DshSessionHeader, signal: AbortSignal, summary?: DshSessionSummary, liveSession?: DshSession): Promise<SessionSnapshot | null> {
    const executorId = header.id
    const session = liveSession ?? this.ctx.sessions.get(executorId)
    const agent = this.ctx.agents.get(executorId)
    const projectionKeys = ['title', 'agentPreset', 'permissions', 'modelSelection', 'sandboxMode', 'workingDirectory']
    let projectionValues: Readonly<Record<string, unknown>> | undefined
    try {
      const snapshot = session && this.ctx.sessionProjections
        ? this.ctx.sessionProjections.getProjections(session, projectionKeys)
        : this.ctx.sessionProjections?.getProjectionsFromCache(header, projectionKeys)
      projectionValues = snapshot?.values
    } catch {
      projectionValues = undefined
    }
    const summaryValues = summary?.projections?.values
    const values = projectionValues ?? summaryValues ?? {}
    let title = asString(values.title) ?? asString(summaryValues?.title)
    // Never open cold session logs during listSessions when sessionProjections is mounted;
    // DSH's own SessionList relies solely on the zero-I/O projection cache for cold rows.
    if (title === undefined && this.ctx.sessionProjections === undefined && summaryValues === undefined && this.ctx.sessionQuery) {
      try {
        title = (await this.ctx.sessionQuery.readTitle(executorId, signal))?.title
      } catch {
        title = undefined
      }
    }
    const archived = this.ctx.workspaceRegistry?.archivedSessionIds.includes(executorId) ?? false
    const preset = session?.header.agentPreset ?? asString(values.agentPreset) ?? asString(summaryValues?.agentPreset) ?? null
    const onlineModel = agent?.model.current()
    const model = onlineModel !== undefined
      ? modelRefFromSelection(onlineModel)
      : parseModelRef(values.modelSelection) ?? parseModelRef(summaryValues?.modelSelection)
    const sandboxMode: SandboxMode | undefined = session
      ? (this.ctx.sandboxPolicy?.overrideOf(session) ?? this.ctx.sandboxPolicy?.defaultMode)
      : parseSandboxMode(values.sandboxMode) ?? parseSandboxMode(summaryValues?.sandboxMode)
    const permissionPreset = session && this.ctx.permissionPresets
      ? this.ctx.permissionPresets.current(session)
      : parsePermissionPreset(values.permissions) ?? parsePermissionPreset(summaryValues?.permissions) ?? null
    return {
      executorId,
      driverId: this.driverId,
      title: title !== undefined && title.length > 0 ? title : executorId,
      cwd: (() => {
        if (session) {
          try {
            const current = this.ctx.workingDirectory?.get(session)
            if (typeof current === 'string' && current.length > 0) return current
          } catch { /* fall back to header */ }
        }
        // Cold Sessions expose no live service; their projection is the current directory
        // while header.cwd only records the original project directory.
        const projected = asString(values.workingDirectory) ?? asString(summaryValues?.workingDirectory)
        if (projected !== undefined && projected.length > 0) return projected
        return session?.header.cwd ?? header.cwd ?? summary?.cwd ?? ''
      })(),
      archived,
      preset,
      ...(model === undefined ? {} : { model }),
      ...(sandboxMode === undefined ? {} : { sandboxMode }),
      permissionPreset,
    }
  }

  /**
   * Ensure one DSH session is accounted by a Workspace. Existing Workspaces win;
   * a missing path workspace is created with the Ria workspace title, or the
   * directory basename when no title is supplied. Membership failures are
   * diagnostic-only so they never block session creation.
   */
  async ensureWorkspaceMembership(
    sessionId: string,
    cwd: string,
    options: { inspector?: boolean; workspaceTitle?: string } = {},
  ): Promise<boolean> {
    const registry = this.ctx.workspaceRegistry
    if (registry === undefined) {
      this.audit({
        event: 'workspace.attach_failed',
        driverId: this.driverId,
        sessionId,
        cwd,
        workspaceId: null,
        reason: 'workspace_registry_unavailable',
      })
      return false
    }
    let workspace: DshWorkspace | undefined
    try {
      if (options.inspector === true) {
        workspace = typeof registry.create === 'function'
          ? await registry.create(cwd, 'Ria Inspectors')
          : await registry.resolveByPath?.(cwd)
      } else {
        workspace = await registry.resolveByPath?.(cwd)
        if (workspace === undefined && typeof registry.create === 'function') {
          const requested = typeof options.workspaceTitle === 'string' ? options.workspaceTitle.trim() : ''
          workspace = await registry.create(cwd, requested.length > 0 ? requested : (basename(cwd) || cwd))
        }
      }
      if (workspace === undefined) {
        this.audit({
          event: 'workspace.attach_failed',
          driverId: this.driverId,
          sessionId,
          cwd,
          workspaceId: null,
          reason: 'workspace_not_found',
        })
        return false
      }
      await workspace.attachSession(sessionId)
      return true
    } catch (error) {
      this.audit({
        event: 'workspace.attach_failed',
        driverId: this.driverId,
        sessionId,
        cwd,
        workspaceId: workspace?.id ?? null,
        reason: 'attach_failed',
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }

  async listModels(): Promise<Array<{ provider: string; model: string; label?: string; reasoningEfforts?: string[] }>> {
    if (this.ctx.modelController) {
      try {
        const catalog = await this.ctx.modelController.catalog()
        const models: Array<{ provider: string; model: string; label?: string; reasoningEfforts?: string[] }> = []
        for (const group of catalog.groups) {
          for (const item of group.models) {
            const efforts = item.reasoning?.efforts?.map(effort => effort.id)
            models.push({
              provider: group.id,
              model: item.id,
              label: item.name,
              ...(efforts !== undefined && efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
            })
          }
        }
        if (models.length > 0) return models
      } catch { /* fall through to llm registry */ }
    }
    const providers = await this.ctx.llm.listProviders()
    const models: Array<{ provider: string; model: string; label?: string; reasoningEfforts?: string[] }> = []
    for (const provider of providers) {
      const listed = await this.ctx.llm.listModels(provider.id)
      for (const item of listed) {
        models.push({ provider: item.provider.length > 0 ? item.provider : provider.id, model: item.id, label: item.name })
      }
    }
    return models
  }

  async listPresets(): Promise<Array<{ id: string; name?: string; description?: string; isDefault?: boolean }>> {
    const service = this.ctx.agentPresets
    if (!service) return []
    let rows: readonly DshAgentPresetRow[]
    if (service.remoteExportList) rows = (await service.remoteExportList()).presets
    else if (service.list) rows = await service.list()
    else return []
    return rows
      .filter(row => row.broken === undefined)
      .map(row => ({
        id: row.id,
        ...(row.name === undefined ? {} : { name: row.name }),
        ...(row.description === undefined ? {} : { description: row.description }),
        ...(row.isDefault === undefined ? {} : { isDefault: row.isDefault }),
      }))
  }

  async create(spec: CreateSpec): Promise<SessionSnapshot> {
    const inspectorCwd = spec.inspector === true && this.options.inspectorRoot !== undefined
      ? this.options.inspectorRoot
      : undefined
    const cwd = inspectorCwd ?? spec.cwd
    if (inspectorCwd !== undefined) {
      try { mkdirSync(inspectorCwd, { recursive: true }) } catch { /* session creation below reports path failures */ }
    }
    const created = await this.ctx.sessionController.create({
      cwd,
      ...(spec.preset !== undefined && spec.preset.length > 0 ? { agentPreset: spec.preset } : {}),
    })
    const sessionId = created.sessionId
    if (spec.inspector !== true || inspectorCwd !== undefined) {
      await this.ensureWorkspaceMembership(sessionId, cwd, {
        inspector: inspectorCwd !== undefined,
        ...(spec.workspaceTitle !== undefined ? { workspaceTitle: spec.workspaceTitle } : {}),
      })
    }
    const agent = await this.requireAgent(sessionId)
    this.syncInboxMirrorFromAgent(agent)
    if (spec.title !== undefined && spec.title.length > 0) {
      await this.ctx.sessionController.rename({ sessionId, title: spec.title })
    }
    let selectedModel: DshModelSelection | undefined
    if (spec.model?.provider !== undefined && spec.model?.provider.length > 0 && spec.model?.model !== undefined && spec.model?.model.length > 0) {
      const resolved = await this.ctx.llm.resolveCallConfig({
        provider: spec.model.provider,
        model: spec.model.model,
        ...(spec.model.reasoningEffort === undefined ? {} : { reasoningEffort: spec.model.reasoningEffort }),
      })
      agent.model.select(resolved)
      await this.ctx.sessions.flush(agent.session)
      selectedModel = resolved
    }
    const targetMode: SandboxMode | undefined = spec.inspector === true ? 'read-only' : spec.sandboxMode
    if (targetMode !== undefined && this.ctx.sandboxPolicy?.overrideOf(agent.session) !== targetMode) {
      agent.session.append('sandbox/mode', { mode: targetMode })
      await this.ctx.sessions.flush(agent.session)
    }
    if (spec.inspector === true) {
      this.inspectorSessionIds.add(sessionId)
      let allow: readonly string[] = spec.allowInheritedTools ?? INHERITED_INSPECTOR_TOOLS
      if (this.options.onInspectorCreated) {
        const hook = await this.options.onInspectorCreated(agent, spec)
        if (hook?.allowInheritedTools !== undefined) {
          allow = spec.allowInheritedTools === undefined
            ? hook.allowInheritedTools
            : hook.allowInheritedTools.filter(tool => allow.includes(tool))
        }
      }
      agent.ctx.tools.restrict({ allow })
      this.ctx.approval?.setPolicy(agent, 'never')
    }
    const session = agent.session
    const model = spec.model !== undefined ? (selectedModel ?? spec.model) : undefined
    const snapshotSandbox = this.ctx.sandboxPolicy?.overrideOf(session) ?? targetMode ?? this.ctx.sandboxPolicy?.defaultMode
    const title = spec.title !== undefined && spec.title.length > 0 ? spec.title : sessionId
    const snapshot: SessionSnapshot = {
      executorId: sessionId,
      driverId: this.driverId,
      title,
      cwd: session.header.cwd ?? spec.cwd,
      archived: false,
      preset: session.header.agentPreset ?? spec.preset ?? null,
      ...(model === undefined ? {} : { model }),
      ...(snapshotSandbox === undefined ? {} : { sandboxMode: snapshotSandbox }),
      permissionPreset: this.ctx.permissionPresets?.current(session) ?? null,
    }
    return snapshot
  }

  async probe(executorId: string, opts?: ProbeOptions): Promise<ProbeResult> {
    const liveSession = this.ctx.sessions.get(executorId)
    const agent = this.ctx.agents.get(executorId)
    const archived = this.ctx.workspaceRegistry?.archivedSessionIds.includes(executorId) ?? false
    if (!liveSession && !agent) {
      if (archived) return { status: 'archived' }
      const mode = opts?.mode ?? 'full'
      const persisted = await this.probeColdSession(executorId, mode)
      if (persisted === null) return { status: 'unreachable' }
      const activeBackground = this.probeActiveBackground(executorId)
      return {
        status: persisted.pendingInputIds.length > 0 || activeBackground.length > 0 ? 'busy' : 'idle',
        ...(persisted.lastSeq === undefined ? {} : { lastSeq: persisted.lastSeq }),
        pendingInputIds: persisted.pendingInputIds,
        activeBackground,
        continuedQuestions: persisted.continuedQuestions,
        cold: true,
        projectionFresh: persisted.projectionFresh,
        coldReadDeferred: persisted.coldReadDeferred,
      }
    }
    const session = liveSession ?? agent?.session
    const lastSeq = session ? Number(session.seq) : undefined
    if (archived) return { status: 'archived', ...(lastSeq === undefined ? {} : { lastSeq }) }
    const pendingInputIds: string[] = []
    if (agent) {
      for (const message of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) {
        const decoded = decodeRpcId(message.source.rpcId)
        pendingInputIds.push(decoded?.messageId ?? message.id)
      }
    }
    const activeBackground = this.probeActiveBackground(executorId)
    const boundary = agent ? this.ctx.agents.turnBoundaryOf(agent.session) : null
    const busy = (agent !== undefined && agent.status === 'running')
      || (boundary?.openTurnStartSeq ?? null) !== null
      || pendingInputIds.length > 0
      || activeBackground.length > 0
    const continuedQuestions = this.readContinuedQuestionsLive(session)
    return {
      status: busy ? 'busy' : 'idle',
      ...(lastSeq === undefined ? {} : { lastSeq }),
      pendingInputIds,
      activeBackground,
      continuedQuestions,
    }
  }

  private scanColdEvents(
    executorId: string,
    events: readonly DshSessionEvent[],
  ): { lastSeq: number; pendingInputIds: string[] } {
    const state: NormalizeState = {
      inboxMirrors: new Map<string, InboxMirror>(),
      turnCaches: new Map<string, TurnCache>(),
      jobSettledSeq: null,
    }
    let lastSeq = 0
    for (const event of events) {
      lastSeq = Math.max(lastSeq, publicEventSeq(event.seq))
      this.normalizeSessionEvent(executorId, event, state, false, () => {})
    }
    const mirror = state.inboxMirrors.get(executorId)
    const pendingInputIds: string[] = []
    for (const entry of [...(mirror?.nextTurn ?? []), ...(mirror?.nextStep ?? [])]) {
      const decoded = decodeRpcId(entry.rpcId)
      pendingInputIds.push(decoded?.messageId ?? entry.id)
    }
    return { lastSeq, pendingInputIds }
  }

  private async probeColdSession(
    executorId: string,
    mode: 'full' | 'fast',
  ): Promise<{
    lastSeq?: number
    pendingInputIds: string[]
    continuedQuestions: Array<{ callId: string; questions: InteractionQuestion[] }>
    projectionFresh: boolean
    coldReadDeferred: boolean
  } | null> {
    const signal = new AbortController().signal
    const persistence = this.ctx.sessionPersistence
    const projections = this.ctx.sessionProjections

    // Fast zero-log-load path: stat() reads only the header and getProjectionsFromCache()
    // decodes inbox + userQuestions + asOfSeq from the persisted cache without decompressing logs.
    if (persistence?.stat !== undefined) {
      let statSnapshot: DshSessionPersistenceSnapshot | null | undefined
      let statChecked = false
      try {
        statSnapshot = await persistence.stat(executorId, { signal })
        statChecked = true
      } catch {
        statSnapshot = undefined
      }
      if (statChecked && (statSnapshot === undefined || statSnapshot === null)) return null
      if (statSnapshot !== undefined && statSnapshot !== null) {
        const rawHeader = statSnapshot.header
        const header: DshSessionHeader | undefined = rawHeader !== undefined && typeof rawHeader.id === 'string' && rawHeader.id.length > 0
          ? {
              id: rawHeader.id,
              createdAt: typeof rawHeader.createdAt === 'number' ? rawHeader.createdAt : 0,
              ...(typeof rawHeader.cwd === 'string' ? { cwd: rawHeader.cwd } : {}),
              ...(typeof rawHeader.origin === 'string' ? { origin: rawHeader.origin } : {}),
              ...(typeof rawHeader.parentSession === 'string' ? { parentSession: rawHeader.parentSession } : {}),
              ...(typeof rawHeader.agentPreset === 'string' ? { agentPreset: rawHeader.agentPreset } : {}),
            }
          : undefined
        let cached = undefined
        let anyCached = undefined
        if (projections !== undefined && header !== undefined) {
          try { cached = projections.getProjectionsFromCache(header, ['inbox', 'userQuestions']) } catch { cached = undefined }
          if (cached?.asOfSeq === undefined) {
            try { anyCached = projections.getProjectionsFromCache(header) } catch { anyCached = undefined }
          }
        }
        const rawAsOfSeq = cached?.asOfSeq ?? anyCached?.asOfSeq
        const cachedAsOfSeq = typeof rawAsOfSeq === 'number' && Number.isFinite(rawAsOfSeq) ? rawAsOfSeq : undefined
        const statEventCount = typeof statSnapshot.eventCount === 'number' && Number.isFinite(statSnapshot.eventCount)
          ? Math.max(0, statSnapshot.eventCount)
          : undefined
        const oversizedColdLog = (
          typeof statSnapshot.sizeBytes === 'number'
          && Number.isFinite(statSnapshot.sizeBytes)
          && statSnapshot.sizeBytes > COLD_LOG_FULL_READ_BYTE_LIMIT
        ) || (statEventCount !== undefined && statEventCount > COLD_LOG_FULL_READ_EVENT_LIMIT)
        const cachedLastSeq = statEventCount
          ?? (cachedAsOfSeq !== undefined ? Math.max(0, cachedAsOfSeq + 1) : undefined)
        const cacheFreshForFull = cachedAsOfSeq !== undefined
          && statEventCount !== undefined
          && cachedAsOfSeq + 1 >= statEventCount
        const mayUseCached = mode !== 'full' || cacheFreshForFull
        const continuedQuestions = this.extractContinuedQuestions(cached?.values)
        if (cached !== undefined && cached.values.inbox !== undefined && mayUseCached) {
          return {
            ...(cachedLastSeq === undefined ? {} : { lastSeq: cachedLastSeq }),
            pendingInputIds: this.extractPendingInputIdsFromInbox(cached.values.inbox),
            continuedQuestions,
            projectionFresh: cacheFreshForFull,
            coldReadDeferred: oversizedColdLog,
          }
        }
        if (mode === 'fast' || oversizedColdLog) {
          return {
            ...(cachedLastSeq === undefined ? {} : { lastSeq: cachedLastSeq }),
            pendingInputIds: cached !== undefined && cached.values.inbox !== undefined
              ? this.extractPendingInputIdsFromInbox(cached.values.inbox)
              : [],
            continuedQuestions,
            projectionFresh: false,
            coldReadDeferred: oversizedColdLog,
          }
        }
        // Full cold probe on projection cache miss: read the persisted log at most ONCE via a
        // direct read handle without populating SessionObservationReader's retained LRU cache.
        if (persistence.open !== undefined) {
          try {
            const handle = await persistence.open(executorId, 'read', { signal })
            try {
              const { events } = await handle.read(0, undefined, { signal })
              const normalizedEvents: DshSessionEvent[] = events.map((event, index) => ({
                type: event.type,
                seq: typeof event.seq === 'number' ? event.seq : index,
                time: typeof event.time === 'number' ? event.time : 0,
                data: event.data ?? {},
                ...(event.surfaceOp === undefined ? {} : { surfaceOp: event.surfaceOp as DshSessionEvent['surfaceOp'] }),
              }))
              const scanned = this.scanColdEvents(executorId, normalizedEvents)
              return {
                lastSeq: cachedLastSeq ?? scanned.lastSeq,
                pendingInputIds: scanned.pendingInputIds,
                continuedQuestions,
                projectionFresh: true,
                coldReadDeferred: false,
              }
            } finally {
              await handle.close()
            }
          } catch { /* fall through to single-read fallback */ }
        }
      }
    }

    const controller = this.ctx.sessionController
    let stateLastSeq: number | null = null
    if (typeof controller.state === 'function') {
      try {
        const state = await controller.state({ sessionId: executorId }, signal)
        stateLastSeq = Number.isFinite(state.cursor) ? Math.max(0, state.cursor + 1) : 0
        // A live Agent reports its durable queue; a cold Session reports null because
        // the Host has no readable queue until the Session is activated again.
        if (Array.isArray(state.queue)) {
          const pendingInputIds: string[] = []
          for (const item of state.queue) {
            const decoded = decodeRpcId(item.rpcId)
            pendingInputIds.push(decoded?.messageId ?? item.id)
          }
          return {
            lastSeq: stateLastSeq,
            pendingInputIds,
            continuedQuestions: [],
            projectionFresh: true,
            coldReadDeferred: false,
          }
        }
        if (mode === 'fast') {
          return {
            lastSeq: stateLastSeq,
            pendingInputIds: [],
            continuedQuestions: [],
            projectionFresh: false,
            coldReadDeferred: false,
          }
        }
      } catch { /* fall through to persisted log */ }
    }
    if (this.ctx.sessionQuery) {
      try {
        const log = await this.ctx.sessionQuery.readSession(executorId)
        const scanned = this.scanColdEvents(executorId, log.events)
        return {
          lastSeq: stateLastSeq ?? scanned.lastSeq,
          pendingInputIds: scanned.pendingInputIds,
          continuedQuestions: this.readContinuedQuestionsFromCache(log.session),
          projectionFresh: true,
          coldReadDeferred: false,
        }
      } catch { /* fall through to controller list */ }
    }
    if (stateLastSeq !== null) {
      return {
        lastSeq: stateLastSeq,
        pendingInputIds: [],
        continuedQuestions: [],
        projectionFresh: false,
        coldReadDeferred: false,
      }
    }
    try {
      const listed = await controller.list({}, signal)
      if (listed.items.some(item => item.sessionId === executorId)) {
        return {
          lastSeq: 0,
          pendingInputIds: [],
          continuedQuestions: [],
          projectionFresh: false,
          coldReadDeferred: false,
        }
      }
    } catch { /* ignore */ }
    return null
  }

  async dispatch(executorId: string, payload: DispatchPayload): Promise<{ messageId: string; baseSeq: number }> {
    const agent = await this.requireAgent(executorId)
    const content = await this.buildMessageContent(payload.text, payload.attachments)
    const baseSeq = Number(agent.session.seq)
    const message: DshUserMessage = {
      id: payload.messageId,
      role: 'user',
      content,
      source: { kind: 'user', rpcId: encodeRpcId('dispatch', payload.messageId) },
    }
    agent.followup(message)
    return { messageId: payload.messageId, baseSeq }
  }

  async steer(executorId: string, message: string, meta: SteerOptions): Promise<{ delivered: boolean; reason?: string }> {
    const rpcKind: RpcKind = meta.contextAssist === true ? 'assist' : 'steer'
    if (meta.ifBusyOnly === true) {
      const agent = this.ctx.agents.get(executorId)
      if (!agent) return { delivered: false, reason: 'not_in_open_turn' }
      const boundary = this.ctx.agents.turnBoundaryOf(agent.session)
      if (agent.status !== 'running' || boundary.openTurnStartSeq === null) return { delivered: false, reason: 'not_in_open_turn' }
      const userMessage: DshUserMessage = {
        id: meta.messageId,
        role: 'user',
        content: [{ type: 'text', text: message }],
        source: { kind: 'user', rpcId: encodeRpcId(meta.contextAssist === true ? 'assist' : 'inject', meta.messageId) },
      }
      agent.inject(userMessage)
      return { delivered: true }
    }
    const agent = await this.requireAgent(executorId)
    const userMessage: DshUserMessage = {
      id: meta.messageId,
      role: 'user',
      content: [{ type: 'text', text: message }],
      source: { kind: 'user', rpcId: encodeRpcId(rpcKind, meta.messageId) },
    }
    const afterMessageId = meta.afterMessageId
    const queuedAfter = afterMessageId !== undefined && agent.inbox.nextTurn.some(pending => pending.id === afterMessageId || decodeRpcId(pending.source.rpcId)?.messageId === afterMessageId)
    if (queuedAfter) agent.followup(userMessage)
    else agent.steer(userMessage)
    return { delivered: true }
  }

  async forward(executorId: string, rawContent: string, opts?: { requestId: string; attachments?: Array<{ path: string; mime: string; name?: string }> }): Promise<{ messageId: string }> {
    const agent = await this.requireAgent(executorId)
    const messageId = opts?.requestId ?? `F-${++this.forwardCounter}`
    const content = await this.buildMessageContent(rawContent, opts?.attachments)
    const message: DshUserMessage = {
      id: messageId,
      role: 'user',
      content,
      source: { kind: 'user', rpcId: encodeRpcId('forward', messageId) },
    }
    agent.steer(message)
    return { messageId }
  }

  private async buildMessageContent(text: string, attachments?: Array<{ path: string; mime: string; name?: string }>): Promise<DshContentBlock[]> {
    const blocks: DshContentBlock[] = [{ type: 'text', text }]
    if (!attachments || attachments.length === 0) return blocks
    const fallbackLines: string[] = []
    for (const attachment of attachments) {
      let data: Uint8Array
      try {
        data = readFileSync(attachment.path)
      } catch (error) {
        throw new Error(`failed to read attachment ${attachment.name ?? attachment.path}: ${errorMessage(error)}`)
      }
      if (attachment.mime.startsWith('image/')) {
        if (!isImageMediaType(attachment.mime)) throw new Error(`unsupported image media type: ${attachment.mime}`)
        if (!this.ctx.attachments?.saveImage) throw new Error('DSH attachments.saveImage is unavailable')
        const ref = await this.ctx.attachments.saveImage({
          data,
          mediaType: attachment.mime,
          ...(attachment.name === undefined ? {} : { name: attachment.name }),
        })
        blocks.push({ type: 'image', attachment: ref })
      } else if (this.ctx.attachments?.saveFile) {
        const ref = await this.ctx.attachments.saveFile({
          data,
          ...(attachment.name === undefined ? {} : { name: attachment.name }),
        })
        blocks.push({ type: 'file', attachment: ref })
      } else {
        fallbackLines.push(`[附件文件: ${attachment.name ?? attachment.path} (${attachment.mime}, ${data.length} 字节) 路径: ${attachment.path}]`)
      }
    }
    if (fallbackLines.length > 0) blocks.push({ type: 'text', text: fallbackLines.join('\n') })
    return blocks
  }

  async cancel(executorId: string, opts?: CancelOptions): Promise<{ signalSent: boolean; removedMessageIds: string[] }> {
    const agent = this.ctx.agents.get(executorId)
    const removedMessageIds: string[] = []
    if (agent) {
      for (const wanted of opts?.removeMessageIds ?? []) {
        const nextTurn = agent.inbox.nextTurn
        const nextStep = agent.inbox.nextStep
        const target = nextTurn.find(message => message.id === wanted || decodeRpcId(message.source.rpcId)?.messageId === wanted)
          ?? nextStep.find(message => message.id === wanted || decodeRpcId(message.source.rpcId)?.messageId === wanted)
        if (!target) continue
        if (agent.inbox.remove(target.id)) removedMessageIds.push(target.id)
      }
    }
    for (const backgroundId of opts?.stopBackgroundIds ?? []) {
      try { this.ctx.jobs?.kill(backgroundId, executorId, 'ria cancel') } catch { /* absent or foreign background */ }
      try { this.ctx.subagents?.interrupt(backgroundId, { kind: 'user' }) } catch { /* absent or unauthorized */ }
    }
    let signalSent = false
    if (opts?.abortTurn !== false && agent?.status === 'running') {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      signalSent = true
    }
    return { signalSent, removedMessageIds }
  }

  async archive(executorId: string, opts?: ArchiveOptions): Promise<void> {
    void opts
    await this.ctx.workspaceRegistry?.archiveSession(executorId)
    this.cleanupSession(executorId)
  }

  async updateSession(executorId: string, patch: { title?: string; model?: ModelRef; sandboxMode?: SandboxMode; permission?: string }): Promise<void> {
    let cachedAgent: DshAgent | undefined
    const getAgent = async (): Promise<DshAgent> => {
      if (!cachedAgent) cachedAgent = await this.requireAgent(executorId)
      return cachedAgent
    }
    if (patch.title !== undefined) {
      await this.ctx.sessionController.rename({ sessionId: executorId, title: patch.title })
    }
    if (patch.model !== undefined) {
      const provider = patch.model.provider
      const model = patch.model.model
      if (provider === undefined || provider.length === 0 || model === undefined || model.length === 0) {
        throw new Error('model selection requires provider and model')
      }
      const agent = await getAgent()
      const resolved = await this.ctx.llm.resolveCallConfig({
        provider,
        model,
        ...(patch.model.reasoningEffort === undefined ? {} : { reasoningEffort: patch.model.reasoningEffort }),
      })
      agent.model.select(resolved)
      await this.ctx.sessions.flush(agent.session)
    }
    if (patch.permission !== undefined) {
      const presets = this.ctx.permissionPresets
      if (!presets) throw new Error('DSH permissionPresets service is unavailable')
      const agent = await getAgent()
      presets.set(agent.session, patch.permission)
      await this.ctx.sessions.flush(agent.session)
    }
    if (patch.sandboxMode !== undefined) {
      const agent = await getAgent()
      agent.session.append('sandbox/mode', { mode: patch.sandboxMode })
      await this.ctx.sessions.flush(agent.session)
    }
  }

  async compact(executorId: string): Promise<void> {
    const commands = this.ctx.commands
    if (!commands) throw new Error('DSH commands service is unavailable')
    const agent = await this.requireAgent(executorId)
    await this.refreshStaleRoutedHeader(agent)
    const ac = new AbortController()
    let execution: DshCommandExecution | undefined
    try {
      execution = await commands.execute(agent, '/compact', [], ac.signal)
    } catch (error) {
      throw new Error(`DSH /compact failed: ${errorMessage(error)}`)
    }
    if (execution === undefined) throw new Error('DSH /compact command is not registered for this session')
    if (execution.result.kind === 'error') throw new Error(`DSH /compact failed: ${execution.result.text}`)
  }

  /**
   * The compaction summarizer prefers the last routed request header over the
   * live selection. After a model switch that header can be stale; run one
   * tiny internal follow-up turn to let the official loop refresh it. This
   * uses the host's whenIdle quiescence and never busies a running agent.
   */
  private async refreshStaleRoutedHeader(agent: DshAgent): Promise<void> {
    const session = agent.session
    const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
    const current = agent.model.current() ?? agent.options
    const targetProvider = current?.provider ?? ''
    const targetModel = current?.model ?? ''
    if (targetModel.length === 0 || header?.config === undefined) return
    const stale = header.config.model !== targetModel
      || (targetProvider.length > 0 && header.config.provider !== targetProvider)
    if (!stale) return
    if (agent.status !== 'idle') {
      throw new Error('DSH agent is busy; cannot refresh stale routed header before compaction')
    }
    if (typeof agent.whenIdle !== 'function') {
      throw new Error('DSH host cannot wait for the routed-header refresh turn')
    }
    const refreshId = `ria-compact-refresh-${++this.headerRefreshCounter}`
    agent.followup({
      id: refreshId,
      role: 'user',
      content: [{ type: 'text', text: 'Reply with exactly OK. Do not use tools.' }],
      source: { kind: 'ria-compact-refresh' },
    })
    await agent.whenIdle()
    const refreshed = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
    if (
      refreshed?.config === undefined
      || refreshed.config.model !== targetModel
      || (targetProvider.length > 0 && refreshed.config.provider !== targetProvider)
    ) {
      throw new Error('DSH session routed header did not refresh to the selected model')
    }
  }

  async answerContinuedQuestion(executorId: string, callId: string, answers: unknown): Promise<void> {
    const userQuestions = this.ctx.userQuestions
    if (!userQuestions) throw new Error('DSH userQuestions service is unavailable')
    const agent = await this.requireAgent(executorId)
    let questions: InteractionQuestion[] | undefined
    if (typeof answers === 'string') {
      const continued = this.readContinuedQuestionsLive(agent.session)
      questions = continued.find(item => item.callId === callId)?.questions
    }
    const normalized = this.toDshAnswer(answers, questions)
    const accepted = userQuestions.answer(agent, callId, normalized)
    if (!accepted) throw new Error(`continued question ${callId} is no longer active`)
  }

  async readTranscript(executorId: string, opts?: { fromSeq?: number; toSeq?: number; maxChars?: number }): Promise<{ text: string; at?: number } | null> {
    let events: readonly DshSessionEvent[]
    const live = this.ctx.sessions.get(executorId)
    if (live) {
      events = live.snapshotEvents(0)
    } else if (this.ctx.sessionQuery) {
      try { events = (await this.ctx.sessionQuery.readSession(executorId)).events } catch { return null }
    } else {
      return null
    }
    const fromSeq = opts?.fromSeq ?? 0
    const toSeq = opts?.toSeq ?? Number.POSITIVE_INFINITY
    const lines: string[] = []
    let at: number | undefined
    for (const event of events) {
      const seq = publicEventSeq(event.seq)
      if (seq < fromSeq || seq > toSeq) continue
      const data = asRecord(event.data)
      if (event.type === 'user/message') {
        lines.push(`[user] ${textOfContent(data?.content)}`)
        at = event.time
      } else if (event.type === 'assistant/message') {
        const message = asRecord(data?.message)
        lines.push(`[assistant] ${textOfContent(message?.content)}`)
        at = event.time
      } else if (event.type === 'tool/result') {
        const message = asRecord(data?.message)
        const callId = asString(message?.toolCallId) ?? asString(data?.callId)
        const content = textOfContent(message?.content)
        const errorRecord = asRecord(data?.error)
        const errorText = errorRecord ? `${asString(errorRecord.name) ?? 'error'}${asString(errorRecord.code) === undefined ? '' : `:${String(errorRecord.code)}`}${asString(errorRecord.reason) === undefined ? '' : ` ${String(errorRecord.reason)}`}` : ''
        lines.push(`[tool${callId === undefined ? '' : ` ${callId}`}] ${content}${errorText.length > 0 ? ` (${errorText})` : ''}`)
        at = event.time
      }
    }
    let text = lines.join('\n')
    const maxChars = opts?.maxChars
    if (maxChars !== undefined) {
      if (maxChars <= 0) text = ''
      else if (text.length > maxChars) text = text.slice(text.length - maxChars)
    }
    return at === undefined ? { text } : { text, at }
  }

  async replaySince(executorId: string, afterSeq: number): Promise<ExecutorEvent[]> {
    let events: readonly DshSessionEvent[]
    const live = this.ctx.sessions.get(executorId)
    if (live) {
      events = live.snapshotEvents(0)
    } else if (this.ctx.sessionQuery) {
      try { events = (await this.ctx.sessionQuery.readSession(executorId)).events } catch { return [] }
    } else {
      return []
    }
    const state: NormalizeState = {
      inboxMirrors: new Map<string, InboxMirror>(),
      turnCaches: new Map<string, TurnCache>(),
      jobSettledSeq: null,
    }
    const results: ExecutorEvent[] = []
    for (const event of events) {
      this.normalizeSessionEvent(executorId, event, state, false, normalized => {
        if ('seq' in normalized && typeof normalized.seq === 'number' && normalized.seq > afterSeq) results.push(normalized)
      })
    }
    return results
  }

  subscribe(listener: (event: ExecutorEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Release every host listener registered by this driver. Safe to call more than once. */
  dispose(): void {
    while (this.unsubscribe.length > 0) {
      const dispose = this.unsubscribe.pop()
      if (!dispose) continue
      try { dispose() } catch { /* best-effort cleanup */ }
    }
    this.listeners.clear()
    this.bridge = null
    this.inboxMirrors.clear()
    this.turnCaches.clear()
    this.jobSettledSeq.clear()
    this.toolArgsCache.clear()
    this.subagentRuns.clear()
    this.inspectorSessionIds.clear()
  }

  setInteractionBridge(bridge: InteractionBridge): () => void {
    this.bridge = bridge
    return () => { if (this.bridge === bridge) this.bridge = null }
  }

  async probeWorkspaceHead(cwd: string): Promise<string | null> {
    return gitHead(cwd)
  }

  private approvalDetail(req: DshApprovalRequestEvent): unknown {
    const reason = typeof req.reason === 'string' && req.reason.trim().length > 0 ? { reason: req.reason } : {}
    if (req.callId === undefined) return { argsUnknown: true, ...reason }
    const entry = this.toolArgsCache.get(`${req.agent.id}:${req.callId}`)
    if (!entry) return { argsUnknown: true, ...reason }
    return {
      toolName: entry.name,
      arguments: entry.arguments,
      ...reason,
    }
  }

  private async handleApprovalRequest(req: DshApprovalRequestEvent, next: () => Promise<DshApprovalOutcome>): Promise<DshApprovalOutcome> {
    const bridge = this.bridge
    if (!bridge || !bridge.isManaged(req.agent.id)) return next()
    const signal = this.buildSignal(req.signal, { waitCallId: undefined, waitTimed: false, blockingTimeout: false })
    const requestId = `approval-${++this.interactionCounter}`
    const request: ExecutorInteractionRequest = {
      requestId,
      executorId: req.agent.id,
      kind: 'approval',
      toolName: req.toolName,
      detail: this.approvalDetail(req),
      signal: signal.signal,
      fallbackToNativeUi: async ({ signal: downstream }) => {
        try {
          const outcome = await withIsolatedSignal(req, downstream, () => next())
          return nativeApprovalOutcome(outcome)
        } catch {
          return { kind: 'unavailable' }
        }
      },
    }
    try {
      const decision = await bridge.onInteraction(request)
      if (decision.kind === 'passthrough_to_native') return await next()
      if (decision.kind === 'allow_once') return 'allowed-once'
      if (decision.kind === 'reject') return 'rejected'
      if (decision.kind === 'cancelled' || decision.kind === 'timed_out') return 'cancelled'
      return 'unavailable'
    } finally {
      signal.dispose()
    }
  }

  private async handleQuestionRequest(req: DshAskUserQuestionRequestEvent, next: () => Promise<DshAskUserQuestionAnswer>): Promise<DshAskUserQuestionAnswer> {
    const bridge = this.bridge
    const agent = req.agent
    if (!bridge || !agent || !bridge.isManaged(agent.id)) return next()
    const waitCallId = req.wait?.callId
    const waitTimed = req.wait?.timed === true
    const blockingTimeoutId = req.timeout?.id
    let timeout: InteractionTimeout | undefined
    if (waitTimed) {
      timeout = { mode: 'continue_in_background', ...(waitCallId === undefined ? {} : { callId: waitCallId }) }
    } else if (blockingTimeoutId !== undefined) {
      const userQuestions = this.ctx.userQuestions
      let remainingMs: number | undefined
      if (userQuestions?.watchTimeout) {
        const watcher = new AbortController()
        try {
          const stream = userQuestions.watchTimeout(agent, blockingTimeoutId, watcher.signal)
          const iterator = stream[Symbol.asyncIterator]()
          const first = await iterator.next()
          if (!first.done && typeof first.value.remainingMs === 'number') remainingMs = first.value.remainingMs
          watcher.abort()
          try { await iterator.return?.() } catch { /* stream already closed */ }
        } catch {
          watcher.abort()
        }
      }
      const hold = userQuestions?.holdTimeout ? () => userQuestions.holdTimeout(agent, blockingTimeoutId) : undefined
      timeout = {
        mode: 'fail_closed',
        ...(remainingMs === undefined ? {} : { remainingMs }),
        ...(hold === undefined ? {} : { hold }),
      }
    }
    const signal = this.buildSignal(req.signal, { waitCallId, waitTimed, blockingTimeout: blockingTimeoutId !== undefined })
    const questions = interactionQuestionsFromDsh(req.questions)
    const intent: 'question' | 'approval' | 'plan_review' = req.questions.some(item => item.intent?.kind === 'plan-review')
      ? 'plan_review'
      : req.questions.some(item => item.intent?.kind === 'approval') ? 'approval' : 'question'
    const request: ExecutorInteractionRequest = {
      requestId: `question-${++this.interactionCounter}`,
      executorId: agent.id,
      kind: 'question',
      intent,
      questions,
      ...(timeout === undefined ? {} : { timeout }),
      signal: signal.signal,
      fallbackToNativeUi: async ({ signal: downstream }) => {
        try {
          const answer = await withIsolatedSignal(req, downstream, () => next())
          return { kind: 'answer', answers: answer }
        } catch (error) {
          const code = errorCode(error)
          if (code === 'ASK_TIMED_OUT') {
            if (waitCallId !== undefined) return { kind: 'continued', callId: waitCallId }
            return { kind: 'timed_out' }
          }
          if (code === 'ASK_ABORTED' || code === 'ASK_CANCELLED') return { kind: 'cancelled' }
          if (code === 'NO_PROVIDER') return { kind: 'unavailable' }
          throw error
        }
      },
    }
    try {
      const decision = await bridge.onInteraction(request)
      if (decision.kind === 'passthrough_to_native') return await next()
      if (decision.kind === 'answer') return this.toDshAnswer(decision.answers, questions)
      if (decision.kind === 'continued') {
        throw makeUserQuestionError(`ask_user_question continued in background (${decision.callId})`, 'ASK_TIMED_OUT')
      }
      if (decision.kind === 'timed_out') {
        throw makeUserQuestionError('user question timed out before the user answered', 'ASK_TIMED_OUT')
      }
      if (decision.kind === 'cancelled') {
        throw makeUserQuestionError('the user question was cancelled', 'ASK_ABORTED')
      }
      throw makeUserQuestionError('the user question was cancelled', 'ASK_ABORTED')
    } finally {
      signal.dispose()
    }
  }

  private buildSignal(upstream: AbortSignal | undefined, options: { waitCallId: string | undefined; waitTimed: boolean; blockingTimeout: boolean }): { signal: AbortSignal; dispose: () => void } {
    const controller = new AbortController()
    const normalize = (reason: unknown): InteractionAbortReason => {
      if (isInteractionAbortReason(reason)) return reason
      const code = errorCode(reason)
      if (code === 'ASK_TIMED_OUT') {
        if (options.waitTimed && options.waitCallId !== undefined) return { kind: 'ask_timed_out', callId: options.waitCallId }
        if (options.blockingTimeout) return { kind: 'timeout' }
      }
      return { kind: 'turn_aborted' }
    }
    if (!upstream) return { signal: controller.signal, dispose: () => {} }
    if (upstream.aborted) {
      controller.abort(normalize(upstream.reason))
      return { signal: controller.signal, dispose: () => {} }
    }
    const onAbort = (): void => { controller.abort(normalize(upstream.reason)) }
    upstream.addEventListener('abort', onAbort, { once: true })
    return { signal: controller.signal, dispose: () => { upstream.removeEventListener('abort', onAbort) } }
  }

  private toDshAnswer(answers: unknown, questions?: readonly InteractionQuestion[]): DshAskUserQuestionAnswer {
    if (typeof answers === 'string') {
      if (!questions || questions.length === 0) throw new Error('cannot answer user questions without question ids')
      return {
        answers: questions.map((question, index) => ({
          id: question.id ?? `question-${index}`,
          selected: [],
          custom: answers,
        })),
      }
    }
    const normalized = normalizedAnswersFromUnknown(answers)
    if (normalized) return normalized
    throw new Error('invalid user question answer')
  }
}

function nativeApprovalOutcome(outcome: DshApprovalOutcome): NativeInteractionOutcome {
  if (outcome === 'allowed-once') return { kind: 'allow_once' }
  if (outcome === 'rejected') return { kind: 'reject' }
  if (outcome === 'cancelled') return { kind: 'cancelled' }
  return { kind: 'unavailable' }
}

function mapTurnEndReason(kind: string): TurnStopReason {
  switch (kind) {
    case 'completed': return 'completed'
    case 'aborted': return 'aborted'
    case 'forked': return 'aborted'
    case 'error': return 'error'
    case 'max-tokens': return 'limit'
    case 'blocked': return 'blocked'
    case 'interrupted': return 'interrupted'
    default: return 'error'
  }
}

function turnEndErrorMessage(error: unknown): string {
  if (isRecord(error)) {
    const message = asString(error.message)
    const code = asString(error.code)
    if (message !== undefined && code !== undefined) return `${code}: ${message}`
    if (message !== undefined) return message
  }
  return errorMessage(error)
}

function modelRefFromSelection(selection: DshModelSelection): ModelRef {
  return {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
  }
}

function parseModelSelectionRecord(value: unknown): ModelRef | undefined {
  const record = asRecord(value)
  if (!record) return undefined
  const provider = asString(record.provider)
  const model = asString(record.model)
  if (provider === undefined || model === undefined) return undefined
  const reasoningEffort = asString(record.reasoningEffort)
  return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
}

function parseModelRef(value: unknown): ModelRef | undefined {
  const direct = parseModelSelectionRecord(value)
  if (direct) return direct
  const record = asRecord(value)
  if (!record) return undefined
  const next = record.next !== undefined ? parseModelSelectionRecord(record.next) : undefined
  if (next) return next
  const lastUsed = record.lastUsed !== undefined ? parseModelSelectionRecord(record.lastUsed) : undefined
  if (lastUsed) return lastUsed
  const pending = record.pending !== undefined ? parseModelSelectionRecord(record.pending) : undefined
  return pending
}

function parsePermissionPreset(value: unknown): string | null | undefined {
  if (typeof value === 'string') return value
  const record = asRecord(value)
  if (!record) return undefined
  const currentValue = asString(record.currentValue)
  return currentValue
}

function parseSandboxMode(value: unknown): SandboxMode | undefined {
  if (value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access') return value
  return undefined
}
