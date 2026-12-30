import type {
  DshAgent,
  DshAttachments,
  DshContentBlock,
  DshSession,
  DshSessionEvent,
} from '../executor/dsh/host-types.ts'

export type ChatChannel = 'web' | 'wechat' | 'qq' | 'board'
export type ExternalChatChannel = Exclude<ChatChannel, 'web'>

export const CHAT_RPC_PREFIX = {
  board: 'ria:board:',
  wechat: 'ria:wechat:',
  qq: 'ria:qq:',
  sys: 'ria:sys:',
} as const

export function encodeChannelRpcId(channel: ExternalChatChannel, messageId: string): string {
  return CHAT_RPC_PREFIX[channel] + messageId
}

export function encodeSysRpcId(kind: string, messageId: string): string {
  return CHAT_RPC_PREFIX.sys + kind + ':' + messageId
}

export function decodeSysRpcId(rpcId: string | undefined): { kind: string; messageId: string } | undefined {
  if (rpcId === undefined || !rpcId.startsWith(CHAT_RPC_PREFIX.sys)) return undefined
  const rest = rpcId.slice(CHAT_RPC_PREFIX.sys.length)
  const separator = rest.indexOf(':')
  if (separator <= 0) return undefined
  return { kind: rest.slice(0, separator), messageId: rest.slice(separator + 1) }
}

export interface ChatHostSessionSummary {
  sessionId: string
  archived: boolean
  blank?: boolean
  title?: string
  lastPromptAt?: number | null
}

/**
 * Narrow structural port over the DSH host boundary used by the Chat controller.
 * It keeps the Chat layer testable without binding it to the concrete Cordis ctx.
 */
export interface ChatHostPort {
  createSession(request: { cwd: string; agentPreset: string }): Promise<{ sessionId: string }>
  /** Best-effort workspace membership for the resident Chat session. */
  attachWorkspaceSession?(sessionId: string, cwd: string): Promise<void>
  resolveAgent(sessionId: string): Promise<DshAgent | undefined>
  getAgent(sessionId: string): DshAgent | undefined
  listSessions(signal: AbortSignal): Promise<readonly ChatHostSessionSummary[]>
  renameSession(sessionId: string, title: string): Promise<void>
  flushSession(session: DshSession): Promise<void>
  readSessionEvents(
    sessionId: string,
    options: { maxMessages: number },
    signal: AbortSignal,
  ): Promise<readonly DshSessionEvent[]>
  attachments?: DshAttachments
}

export interface HostQueryPort {
  readTranscript(target: string, options?: { maxChars?: number }): Promise<{ text: string; at?: number } | null>
  listModels(driverId?: string): Promise<ReadonlyArray<{
    provider: string
    model: string
    label?: string
    reasoningEfforts?: readonly string[]
  }>>
  listPresets(driverId?: string): Promise<ReadonlyArray<{
    id: string
    name?: string
    description?: string
    isDefault?: boolean
  }>>
  /** Registered executor drivers (including external ACP drivers). */
  listDrivers?(): Promise<ReadonlyArray<HostDriverSummary>>
  /** Host sessions from all drivers, annotated with Ria management state and list errors. */
  listHostSessions?(options?: { driverId?: string }): Promise<HostSessionList>
}

export interface HostDriverSummary {
  driverId: string
  kind: 'dsh' | 'acp'
  capabilities: {
    supportsMidTurnSteer: boolean
    supportsImages: boolean
    supportsReadOnlyInspector: boolean
  }
}

export interface HostSessionSummary {
  executorId: string
  driverId: string
  title: string
  cwd: string
  archived: boolean
  preset?: string | null
  model?: { provider?: string; model?: string; reasoningEffort?: string }
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'
  permissionPreset?: string | null
  /** Whether an executors row currently manages this session. */
  managed: boolean
  mode: 'dispatch' | 'observe' | 'unfollowed' | null
  enrolled: boolean
}

export interface HostSessionList {
  sessions: HostSessionSummary[]
  errors: Array<{ driverId: string; error: string }>
}

export interface ChatToolOutputSpec {
  readonly schema: Record<string, unknown>
  readonly render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }>
}

export interface ChatToolRuntimeContext {
  readonly signal?: AbortSignal
  readonly agent?: unknown
}

export interface ChatToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: ChatToolOutputSpec
  readonly isConcurrencySafe: (args: unknown) => boolean
  execute(args: unknown, exec?: ChatToolRuntimeContext): Promise<unknown>
}

export interface ChatInboundAttachment {
  path: string
  mime: string
  name?: string
}

export interface SubmitHumanMessageInput {
  channel: ChatChannel
  text: string
  attachments?: ChatInboundAttachment[]
  messageId?: string
}

export interface SubmitHumanMessageResult {
  messageId: string
  requestId: string
  delivery: 'steer' | 'queue'
}

/** A user-role chat message shape accepted by the DSH host. */
export interface ChatUserMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: ReadonlyArray<DshContentBlock>
  readonly source: {
    readonly kind: string
    readonly rpcId?: string
    readonly form?: 'notice'
    readonly summary?: string
  }
}

export interface ChatSessionDrivePort {
  followup(message: ChatUserMessage): void
  steer(message: ChatUserMessage): void
  wake(): void
}

export type { DshAgent, DshAttachments, DshSession, DshSessionEvent }
