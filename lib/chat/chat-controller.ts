import { readFileSync } from 'node:fs'
import type {
  DshAgent,
  DshContentBlock,
  DshImageAttachmentRef,
  DshImageMediaType,
  DshSession,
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
const CHAT_TITLE = '阿汐・Ria'
const LEGACY_CHAT_TITLE = '阿汐 (Ria)'
export const CHAT_INHERITED_TOOL_ALLOWLIST = ['read', 'read_image', 'glob', 'grep'] as const
const CHAT_SYSTEM_HEAD_PREFIX = 'ria:chat-system-head:'
const CHAT_GREETING_PREFIX = 'ria:chat-greeting:'
const CHAT_GREETING = '你好，我是阿汐。有什么想聊的或需要我帮忙的，直接说就好。'
const CHAT_LOCK_MESSAGE_PREFIX = 'ria:chat-lock:'
const CHAT_LOCK_SOURCE_KIND = 'ria-chat-lock'
const SURFACE_EVENT_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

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

  /** Append the deterministic assistant greeting inside the internal lock turn. */
  appendLockGreeting(agent: DshAgent, turn: number, step: number): void {
    if (!Number.isInteger(turn) || turn <= 0 || !Number.isInteger(step) || step <= 0) return
    const session = agent.session
    const greetingId = CHAT_GREETING_PREFIX + agent.id
    let hasSurface = false
    try {
      const events = session.snapshotEvents()
      const exists = events.some(event => {
        if (event.type !== 'assistant/message' || !isRecord(event.data)) return false
        const message = event.data.message
        return isRecord(message) && message.id === greetingId
      })
      if (exists) return
      hasSurface = events.some(event => SURFACE_EVENT_TYPES.has(event.type))
    } catch { return }
    let provider = 'ria'
    let model = 'greeting'
    try {
      const selection = typeof agent.model?.current === 'function' ? agent.model.current() : undefined
      if (selection !== undefined && selection.provider.length > 0 && selection.model.length > 0) {
        provider = selection.provider
        model = selection.model
      }
    } catch { /* fall back to a synthetic model source */ }
    let opened = false
    try {
      session.append('step/start', { turn, step })
      opened = true
      if (!hasSurface) {
        // DSH v4 format requires system/message to own surface[0] (protectedHead) before any
        // assistant/message appears; omitting source.sections marks needsRebuild so the first
        // real model step replaces this empty placeholder in place with the full system prompt.
        session.append('system/message', {
          turn,
          step,
          message: {
            id: CHAT_SYSTEM_HEAD_PREFIX + agent.id,
            role: 'system',
            content: [],
            source: { kind: 'system-prompt' },
          },
        }, { surfaceOp: 'append' })
      }
      session.append('assistant/message', {
        turn,
        step,
        message: {
          id: greetingId,
          role: 'assistant',
          content: [{ type: 'text', text: CHAT_GREETING }],
          source: { kind: 'model', provider, model },
        },
        stream: [],
      }, { surfaceOp: 'append' })
    } catch { /* greeting injection is best-effort; the lock turn must still complete */ }
    if (opened) {
      try { session.append('step/end', { turn, step }) } catch { /* keep the turn closable */ }
    }
  }

  /** A legacy lock turn with no user/assistant message still deserves the initial greeting. */
  needsInitialGreeting(session: DshSession): boolean {
    try {
      const events = session.snapshotEvents()
      if (!events.some(event => event.type === 'turn/start')) return false
      return !events.some(event => event.type === 'assistant/message' || event.type === 'user/message')
    } catch {
      return false
    }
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

  /** Rename the old default title once; a user-chosen title is never overwritten. */
  private async migrateLegacyTitle(sessionId: string, summary: ChatHostSessionSummary): Promise<void> {
    if (summary.title !== LEGACY_CHAT_TITLE) return
    try {
      await this.deps.host.renameSession(sessionId, CHAT_TITLE)
    } catch { /* title migration is best-effort; the user can rename later */ }
  }

  /**
   * Add the one-time initial turn. A blank session gets a real turn/start so
   * the UI can no longer re-target its preset or workspace; a legacy session
   * that already has an empty lock turn gets the greeting backfilled. The
   * synthetic message is removed by the prepended agent/pre-step
   * short-circuit, so it never becomes visible input or reaches the model.
   * An empty first turn ends without draining later queued input, so resume
   * any concurrent human message once this turn settles.
   */
  private async injectInitialTurn(sessionId: string, agent: DshAgent | undefined): Promise<void> {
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
      if (agent === undefined && (existingSummary.blank === true || existingSummary.lastPromptAt === null)) {
        agent = await this.deps.host.resolveAgent(existing)
      }
      if (agent !== undefined) this.onAgentCreated(agent)
      await this.attachWorkspace(existing)
      await this.migrateLegacyTitle(existing, existingSummary)
      const needsGreeting = existingSummary.blank === true
        || (existingSummary.lastPromptAt === null && agent !== undefined && this.needsInitialGreeting(agent.session))
      if (needsGreeting) await this.injectInitialTurn(existing, agent)
      return existing
    }
    const created = await this.deps.host.createSession({
      cwd: this.deps.riaRoot,
      agentPreset: this.deps.chatPreset ?? 'standard',
    })
    const sessionId = created.sessionId
    const agent = await this.deps.host.resolveAgent(sessionId)
    if (agent === undefined) throw new Error(`Chat agent ${sessionId} is unavailable after creation`)
    await this.deps.host.renameSession(sessionId, CHAT_TITLE)
    agent.session.append('sandbox/mode', { mode: 'read-only' })
    await this.deps.host.flushSession(agent.session)
    await this.attachWorkspace(sessionId)
    this.deps.supervisor.core.stateConfig.updateStateConfig(state => {
      state.chatSessionId = sessionId
    })
    this.deps.buffer.reset()
    this.onAgentCreated(agent)
    await this.injectInitialTurn(sessionId, agent)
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
      // Chat may inspect work, but every write/execution/scheduling capability
      // stays with dispatched tickets. restrict() only masks inherited tools;
      // the ria_* registrations below remain visible.
      const allow = this.chatInheritedAllowlist(agent)
      if (allow.length !== CHAT_INHERITED_TOOL_ALLOWLIST.length) {
        this.deps.writeAudit?.({
          event: 'chat.tool_restrict_filtered',
          agentId: agent.id,
          allow,
          missing: CHAT_INHERITED_TOOL_ALLOWLIST.filter(name => !allow.includes(name)),
        })
      }
      try {
        const disposeRestriction = toolsService.restrict({ allow })
        if (typeof disposeRestriction === 'function') disposers.push(disposeRestriction)
      } catch (error) {
        this.deps.writeAudit?.({
          event: 'chat.tool_restrict_failed',
          agentId: agent.id,
          allow,
          message: error instanceof Error ? error.message : String(error),
        })
        // Fail closed: if the allow list itself was rejected, hide every
        // inherited tool rather than leaving write/exec tools exposed.
        try {
          const disposeRestriction = toolsService.restrict({ allow: [] })
          if (typeof disposeRestriction === 'function') disposers.push(disposeRestriction)
        } catch { /* Chat creation must remain independent of restriction failures */ }
      }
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

  /** A custom preset may omit one of the standard read-only tools; keep the available subset. */
  private chatInheritedAllowlist(agent: DshAgent): readonly string[] {
    const toolsService = agent.ctx.tools
    const getRegistration = toolsService.getRegistration
    if (typeof getRegistration !== 'function') return CHAT_INHERITED_TOOL_ALLOWLIST
    const available: string[] = []
    for (const name of CHAT_INHERITED_TOOL_ALLOWLIST) {
      try {
        if (getRegistration.call(toolsService, name, agent) !== undefined) available.push(name)
      } catch { /* omit names we cannot verify; a narrower allow list is safer */ }
    }
    return available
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
