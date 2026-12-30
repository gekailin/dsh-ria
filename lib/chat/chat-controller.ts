import { readFileSync } from 'node:fs'
import type {
  DshAgent,
  DshContentBlock,
  DshImageAttachmentRef,
  DshImageMediaType,
  DshUserMessage,
} from '../executor/dsh/host-types.ts'
import type { RiaSettings } from '../storage/types.ts'
import type { HostSchedulePort } from '../supervisor/ports.ts'
import type { SupervisorService } from '../supervisor/runtime/supervisor-service.ts'
import { PlanSchedulePreStepHandler } from '../supervisor/runtime/plan-coordinator.ts'
import type {
  PlanPreStepAgent,
  PlanPreStepDecision,
  PlanPreStepMessage,
  PlanPreStepPayload,
} from '../supervisor/runtime/plan-coordinator.ts'
import type {
  ChatHostPort,
  ChatHostSessionSummary,
  ChatInboundAttachment,
  HostQueryPort,
  SubmitHumanMessageInput,
  SubmitHumanMessageResult,
} from './types.ts'
import { encodeChannelRpcId } from './types.ts'
import type { RecentUserBuffer } from './recent-user-buffer.ts'
import { createChatTools } from './tools.ts'
import type { ChatToolDefinition } from './types.ts'
import {
  buildChatSystemPrompt,
  CHAT_PROMPT_SECTION_NAME,
  CHAT_PROMPT_SECTION_ORDER,
} from './prompt.ts'
import type { ChannelSendPort } from '../channels/types.ts'

const IMAGE_TYPES: readonly DshImageMediaType[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
const CHAT_LOCK_MESSAGE_PREFIX = 'ria:chat-lock:'
const CHAT_LOCK_SOURCE_KIND = 'ria-chat-lock'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Internal one-shot wake used to mark a blank Chat session as started without adding a visible message. */
function isChatLockMessage(message: PlanPreStepMessage): boolean {
  if (!message.id.startsWith(CHAT_LOCK_MESSAGE_PREFIX)) return false
  return isRecord(message.source) && message.source.kind === CHAT_LOCK_SOURCE_KIND
}

function messageText(message: PlanPreStepMessage): string {
  if (typeof message.content === 'string') return message.content
  const parts: string[] = []
  for (const block of message.content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function messageSourceKind(message: PlanPreStepMessage): string | undefined {
  if (!isRecord(message.source)) return undefined
  return typeof message.source.kind === 'string' ? message.source.kind : undefined
}

function isRuntimeContextMessage(message: PlanPreStepMessage): boolean {
  return messageSourceKind(message) === 'runtime-context'
}

function isReflectionMessage(message: PlanPreStepMessage): boolean {
  return messageSourceKind(message) === 'schedule' && messageText(message).includes('[RIA_REFLECTION]')
}

export interface ChatSessionControllerDeps {
  host: ChatHostPort
  supervisor: SupervisorService
  buffer: RecentUserBuffer
  hostQuery: HostQueryPort
  riaRoot: string
  chatPreset?: string
  hostSchedule?: HostSchedulePort
  channelSend?: ChannelSendPort
  channelPathGuard?: (filePath: string) => { ok: boolean; reason?: string }
  writeAudit?: (entry: Record<string, unknown>) => void
}

export class ChatSessionController {
  private readonly deps: ChatSessionControllerDeps
  private readonly planHandler: PlanSchedulePreStepHandler
  private readonly agentDisposers = new Map<string, () => void>()
  private readonly tools: ChatToolDefinition[]
  private ensurePromise: Promise<string> | null = null
  private disposed = false

  constructor(deps: ChatSessionControllerDeps) {
    this.deps = deps
    const getSettings = (): RiaSettings =>
      this.deps.supervisor.core.currentSettings()
    this.planHandler = new PlanSchedulePreStepHandler({
      storage: deps.supervisor.core.runtimeStorage,
      locks: deps.supervisor.core.locks,
      clock: deps.supervisor.core.clock,
      ...(deps.hostSchedule === undefined ? {} : { hostSchedule: deps.hostSchedule }),
      getChatSessionId: () => this.deps.supervisor.core.stateConfig.read().chatSessionId,
      getSettings,
    })
    this.tools = createChatTools({
      supervisor: deps.supervisor,
      buffer: deps.buffer,
      hostQuery: deps.hostQuery,
      getSettings,
      ...(deps.channelSend === undefined ? {} : { channelSend: deps.channelSend }),
      ...(deps.channelPathGuard === undefined ? {} : { channelPathGuard: deps.channelPathGuard }),
      ...(deps.writeAudit === undefined ? {} : { writeAudit: deps.writeAudit }),
    })
  }

  getChatSessionId(): string | null {
    return this.deps.supervisor.core.stateConfig.read().chatSessionId
  }

  /** Whether this pre-step was claimed only by the internal blank-session lock wake. */
  isLockOnlyPreStep(payload: PlanPreStepPayload): boolean {
    const chatSessionId = this.getChatSessionId()
    if (chatSessionId === null || payload.agent.id !== chatSessionId) return false
    const claimed = payload.messages ?? []
    return claimed.length > 0 && claimed.every(isChatLockMessage)
  }

  private async findSession(sessionId: string): Promise<ChatHostSessionSummary | undefined> {
    const signal = new AbortController().signal
    const sessions = await this.deps.host.listSessions(signal)
    const found = sessions.find(session => session.sessionId === sessionId)
    return found !== undefined && !found.archived ? found : undefined
  }

  private async attachWorkspace(sessionId: string): Promise<void> {
    const attach = this.deps.host.attachWorkspaceSession
    if (typeof attach !== 'function') return
    try {
      await attach.call(this.deps.host, sessionId, this.deps.riaRoot)
    } catch { /* workspace membership is best-effort; keeping the session usable comes first */ }
  }

  /**
   * Make a brand-new or still-blank Chat session non-blank so the UI cannot
   * re-target its preset or workspace. The synthetic message is removed by a
   * prepended agent/pre-step short-circuit, so it never becomes visible input
   * or reaches the model; only the real turn boundary remains. An empty first
   * turn ends without draining later queued input, so resume any concurrent
   * human message once the lock wake settles.
   */
  private async lockBlankChat(sessionId: string, agent: DshAgent | undefined): Promise<void> {
    if (agent === undefined || agent.status === 'running') return
    if (agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0) return
    const message: DshUserMessage = {
      id: CHAT_LOCK_MESSAGE_PREFIX + sessionId,
      role: 'user',
      content: [{ type: 'text', text: '[RIA_CHAT_LOCK]' }],
      source: { kind: CHAT_LOCK_SOURCE_KIND },
    }
    let queued = false
    try {
      agent.followup(message)
      queued = true
    } catch { /* the lock wake is best-effort; ensure must still return the session */ }
    let whenIdle: (() => Promise<void>) | undefined
    try {
      const candidate = agent.whenIdle
      whenIdle = typeof candidate === 'function' ? candidate.bind(agent) : undefined
    } catch { /* optional host capability */ }
    if (whenIdle === undefined || !queued) return
    try {
      await whenIdle()
    } catch { /* the agent may be disposed before it becomes idle */ return }
    const lockId = CHAT_LOCK_MESSAGE_PREFIX + sessionId
    try { agent.inbox.remove(lockId) } catch { /* stale-lock cleanup is best-effort */ }
    if (agent.status !== 'idle') return
    if (agent.inbox.nextTurn.length === 0 && agent.inbox.nextStep.length === 0) return
    try { agent.wake() } catch { /* host wake failure must not break ensure */ }
  }

  async ensureChatSession(): Promise<string> {
    if (this.ensurePromise !== null) return this.ensurePromise
    let tracked: Promise<string>
    tracked = this.ensureChatSessionInternal().finally(() => {
      if (this.ensurePromise === tracked) this.ensurePromise = null
    })
    this.ensurePromise = tracked
    return tracked
  }

  private async ensureChatSessionInternal(): Promise<string> {
    const config = this.deps.supervisor.core.stateConfig.read()
    const existing = config.chatSessionId
    const existingSummary = existing === null ? undefined : await this.findSession(existing)
    if (existing !== null && existingSummary !== undefined) {
      let agent = this.deps.host.getAgent(existing)
      if (agent === undefined && existingSummary.blank === true) {
        agent = await this.deps.host.resolveAgent(existing)
      }
      if (agent !== undefined) this.onAgentCreated(agent)
      await this.attachWorkspace(existing)
      if (existingSummary.blank === true) await this.lockBlankChat(existing, agent)
      return existing
    }
    const created = await this.deps.host.createSession({
      cwd: this.deps.riaRoot,
      agentPreset: this.deps.chatPreset ?? 'standard',
    })
    const sessionId = created.sessionId
    const agent = await this.deps.host.resolveAgent(sessionId)
    if (agent === undefined) throw new Error(`Chat agent ${sessionId} is unavailable after creation`)
    await this.deps.host.renameSession(sessionId, '阿汐 (Ria)')
    agent.session.append('sandbox/mode', { mode: 'read-only' })
    await this.deps.host.flushSession(agent.session)
    await this.attachWorkspace(sessionId)
    this.deps.supervisor.core.stateConfig.updateStateConfig(state => {
      state.chatSessionId = sessionId
    })
    this.deps.buffer.reset()
    this.onAgentCreated(agent)
    await this.lockBlankChat(sessionId, agent)
    return sessionId
  }

  /** Mount the static prompt and the converged tool surface on the Chat agent only. */
  onAgentCreated(agent: DshAgent): void {
    if (this.disposed) return
    if (agent.id !== this.getChatSessionId()) return
    if (this.agentDisposers.has(agent.id)) return
    const disposers: Array<() => void> = []
    let registered: (() => void) | undefined
    const apply = (): (() => void) => {
      const toolsService = agent.ctx.tools
      if (typeof toolsService.register === 'function') {
        for (const tool of this.tools) {
          const register = toolsService.register
          const disposer = register.call(toolsService, tool)
          if (typeof disposer === 'function') disposers.push(disposer)
        }
      }
      const systemPrompt = agent.ctx.systemPrompt
      if (systemPrompt !== undefined && typeof systemPrompt.section === 'function') {
        const disposer = systemPrompt.section({
          name: CHAT_PROMPT_SECTION_NAME,
          order: CHAT_PROMPT_SECTION_ORDER,
          interpolate: false,
          text: () => buildChatSystemPrompt(),
        })
        if (typeof disposer === 'function') disposers.push(disposer)
      }
      return () => {
        if (registered !== undefined && this.agentDisposers.get(agent.id) === registered) {
          this.agentDisposers.delete(agent.id)
        }
        for (const disposer of disposers.splice(0).reverse()) {
          try { disposer() } catch { /* ignore */ }
        }
      }
    }
    const disposeAll = typeof agent.ctx.effect === 'function'
      ? agent.ctx.effect(() => apply(), 'dsh-ria chat agent')
      : apply()
    registered = disposeAll
    this.agentDisposers.set(agent.id, disposeAll)
  }

  /** The host reclaimed the agent; drop its stale registration so a later resume can remount. */
  onAgentDisposed(agentId: string): void {
    const dispose = this.agentDisposers.get(agentId)
    this.agentDisposers.delete(agentId)
    if (dispose !== undefined) {
      try { dispose() } catch { /* host disposal already ran the effect */ }
    }
  }

  async handlePreStep(
    payload: PlanPreStepPayload,
    next: () => Promise<PlanPreStepDecision>,
  ): Promise<PlanPreStepDecision> {
    const chatSessionId = this.getChatSessionId()
    if (chatSessionId === null || payload.agent.id !== chatSessionId) return next()
    const turn = payload.turn ?? 0
    const planPayload: PlanPreStepPayload = {
      ...payload,
      activeTurnWakePlanIds: this.deps.buffer.beginTurn(turn),
    }
    if (this.isLockOnlyPreStep(payload)) {
      this.deps.buffer.onPreStepClaimed(turn, [])
      return { kind: 'enter', messages: [] }
    }
    const decision = await this.planHandler.handle(planPayload, async () => {
      const downstream = await next()
      if (downstream.kind !== 'enter' || downstream.messages === undefined) return downstream
      let filtered = [...downstream.messages]
      let removedReflection = false
      let removedLock = false
      const kept: PlanPreStepMessage[] = []
      for (const message of filtered) {
        if (isChatLockMessage(message)) {
          removedLock = true
          continue
        }
        if (isReflectionMessage(message)) {
          removedReflection = true
          try {
            await this.deps.supervisor.runReflection()
          } catch (error) {
            this.deps.writeAudit?.({
              event: 'chat.reflection_trigger_failed',
              error: error instanceof Error ? error.message : String(error),
            })
          }
          continue
        }
        kept.push(message)
      }
      if (!removedReflection && !removedLock) return downstream
      filtered = kept
      const onlyRuntime = filtered.length === 0 || filtered.every(isRuntimeContextMessage)
      if (onlyRuntime) {
        if (removedReflection) this.wakeQueueIfNeeded(payload.agent)
        return { ...downstream, messages: [] }
      }
      return { ...downstream, messages: filtered }
    })
    if (decision.kind === 'enter') {
      const claimed = decision.messages ?? payload.messages ?? []
      this.deps.buffer.onPreStepClaimed(turn, claimed)
    }
    return decision
  }

  private wakeQueueIfNeeded(agent: PlanPreStepAgent): void {
    if (agent.inbox.nextTurn.length === 0 && agent.inbox.nextStep.length === 0) return
    const wakeNow = (): void => {
      try { agent.wake?.() } catch { /* host wake failure must not break pre-step */ }
    }
    if (agent.status === 'idle') {
      wakeNow()
      return
    }
    const ctx = agent.ctx
    if (ctx?.on === undefined) return
    let disposed = false
    let off: (() => void) | void
    const listener = (event: { agent?: { id?: string }; status?: string }): void => {
      if (disposed || event.status !== 'idle') return
      if (event.agent?.id !== undefined && agent.id !== undefined && event.agent.id !== agent.id) return
      disposed = true
      if (typeof off === 'function') {
        try { off() } catch { /* ignore */ }
      }
      wakeNow()
    }
    const maybeOff = ctx.on('agent/status', listener)
    off = typeof maybeOff === 'function' ? maybeOff : undefined
  }

  async submitHumanMessage(input: SubmitHumanMessageInput): Promise<SubmitHumanMessageResult> {
    const sessionId = this.getChatSessionId()
    if (sessionId === null) throw new Error('Chat session is not ready')
    const messageId = input.messageId ?? this.deps.supervisor.core.ids.next('chat')
    const content = await this.buildMessageContent(input.text, input.attachments)
    const rpcId = input.channel === 'web' ? undefined : encodeChannelRpcId(input.channel, messageId)
    const message: DshUserMessage = {
      id: messageId,
      role: 'user',
      content,
      source: { kind: 'user', ...(rpcId === undefined ? {} : { rpcId }) },
    }
    const agent = this.deps.host.getAgent(sessionId) ?? await this.deps.host.resolveAgent(sessionId)
    if (agent === undefined) throw new Error(`Chat agent ${sessionId} is unavailable`)
    if (agent.status === 'running') {
      try {
        agent.steer(message)
        return { messageId, requestId: messageId, delivery: 'steer' }
      } catch {
        agent.followup(message)
        return { messageId, requestId: messageId, delivery: 'queue' }
      }
    }
    agent.followup(message)
    return { messageId, requestId: messageId, delivery: 'queue' }
  }

  private async buildMessageContent(
    text: string,
    attachments: ChatInboundAttachment[] | undefined,
  ): Promise<DshContentBlock[]> {
    const blocks: DshContentBlock[] = [{ type: 'text', text }]
    if (attachments === undefined || attachments.length === 0) return blocks
    const hostAttachments = this.deps.host.attachments
    const fallback: string[] = []
    for (const attachment of attachments) {
      let data: Uint8Array
      try {
        data = readFileSync(attachment.path)
      } catch {
        fallback.push(`[附件文件: ${attachment.name ?? attachment.path} (${attachment.mime}) 路径: ${attachment.path}]`)
        continue
      }
      if (attachment.mime.startsWith('image/') && hostAttachments?.saveImage) {
        if (!(IMAGE_TYPES as readonly string[]).includes(attachment.mime)) {
          fallback.push(`[附件图片不支持的类型: ${attachment.name ?? attachment.path} (${attachment.mime}) 路径: ${attachment.path}]`)
          continue
        }
        try {
          const ref: DshImageAttachmentRef = await hostAttachments.saveImage({
            data,
            mediaType: attachment.mime as DshImageMediaType,
            ...(attachment.name === undefined ? {} : { name: attachment.name }),
          })
          blocks.push({ type: 'image', attachment: ref })
          continue
        } catch {
          fallback.push(`[附件图片保存失败: ${attachment.name ?? attachment.path} 路径: ${attachment.path}]`)
          continue
        }
      }
      if (hostAttachments?.saveFile) {
        try {
          const ref = await hostAttachments.saveFile({
            data,
            ...(attachment.name === undefined ? {} : { name: attachment.name }),
          })
          blocks.push({ type: 'file', attachment: ref })
          continue
        } catch { /* fall through to text pointer */ }
      }
      fallback.push(`[附件文件: ${attachment.name ?? attachment.path} (${attachment.mime}) 路径: ${attachment.path}]`)
    }
    if (fallback.length > 0) blocks.push({ type: 'text', text: fallback.join('\n') })
    return blocks
  }

  dispose(): void {
    this.disposed = true
    for (const disposer of [...this.agentDisposers.values()].reverse()) {
      try { disposer() } catch { /* ignore */ }
    }
    this.agentDisposers.clear()
  }
}
