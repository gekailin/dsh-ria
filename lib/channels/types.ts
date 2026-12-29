import type { RiaSettings } from '../storage/types.ts'

export type ExternalChannelId = 'wechat-claw' | 'qq-bot'

export type ChannelPhase = 'stopped' | 'starting' | 'running' | 'awaiting_login' | 'error'

export interface ChannelStatusSnapshot {
  channelId: ExternalChannelId
  phase: ChannelPhase
  connected: boolean
  loggedIn: boolean
  paused: boolean
  accountId?: string
  lastError?: string
  updatedAt: number
}

export interface ChannelLoginView {
  channelId: ExternalChannelId
  phase: 'idle' | 'pending' | 'scanned' | 'expired' | 'confirmed' | 'error'
  qrDataUrl?: string
  expiresAt?: number
  error?: string
  message?: string
}

export interface ChannelInboundAttachment {
  path: string
  mime: string
  name?: string
}

export interface InboundChannelMessage {
  channelId: ExternalChannelId
  senderId: string
  text: string
  attachments?: ChannelInboundAttachment[]
  messageId?: string
  receivedAt: number
}

export interface OutboundChannelNotice {
  channelId?: ExternalChannelId
  kind: 'text' | 'ask_human' | 'file'
  text?: string
  filePath?: string
  caption?: string
  priority?: 'normal' | 'high'
  coalescable?: boolean
  requestId?: string
}

export interface ChannelSendResult {
  ok: boolean
  channelId?: ExternalChannelId
  error?: string
}

export interface ChannelSendRequest {
  channel?: ExternalChannelId | 'auto'
  filePath: string
  caption?: string
}

export interface ChannelSendPort {
  sendMedia(request: ChannelSendRequest): Promise<ChannelSendResult>
}

export interface ChannelInteractionCard {
  requestId: string
  kind: 'approval' | 'question'
  intent: string
  executorId: string
  executorTitle: string
  ticketId: string | null
  toolName?: string
  detail?: unknown
  questions?: ReadonlyArray<{
    id?: string
    question: string
    options?: ReadonlyArray<{ id: string; kind?: string; label: string }>
    multiSelect?: boolean
  }>
  timeoutMode?: 'continue_in_background' | 'fail_closed'
  remainingMs?: number
  callId?: string
  createdAt?: number
  hint?: string
}

export type ChannelSlotChange =
  | { kind: 'opened'; card: ChannelInteractionCard }
  | { kind: 'settled'; requestId: string; executorId: string; ticketId: string | null; winner: string }

export interface ExternalChannelAdapter {
  readonly channelId: ExternalChannelId
  status(): ChannelStatusSnapshot
  start?(): Promise<void>
  startFromSavedCredentials?(): Promise<void>
  startLogin?(): Promise<ChannelLoginView>
  pollLogin?(): Promise<ChannelLoginView>
  logout?(): Promise<void>
  reconnect?(): Promise<void>
  setPaused?(paused: boolean): void
  withdrawCard?(requestId: string): Promise<void>
  sendNotice(notice: OutboundChannelNotice): Promise<ChannelSendResult>
  dispose(): void
}

export interface ChannelManagerSettingsView {
  channels: RiaSettings['channels']
}
