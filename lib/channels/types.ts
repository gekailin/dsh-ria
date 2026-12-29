import type { RiaSettings } from '../storage/types.ts'

export type ExternalChannelId = 'wechat-claw' | 'qq-bot'

export type ChannelPhase = 'stopped' | 'starting' | 'running' | 'awaiting_login' | 'error'

export interface ChannelStatusSnapshot {
  channelId: ExternalChannelId
  phase: ChannelPhase
  connected: boolean
  loggedIn: boolean
  paused: boolean
  lastError?: string
  updatedAt: number
}

export interface ChannelLoginView {
  channelId: ExternalChannelId
  phase: 'idle' | 'pending' | 'expired' | 'confirmed' | 'error'
  qrDataUrl?: string
  expiresAt?: number
  error?: string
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
  sendNotice(notice: OutboundChannelNotice): Promise<ChannelSendResult>
  dispose(): void
}

export interface ChannelManagerSettingsView {
  channels: RiaSettings['channels']
}
