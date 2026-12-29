import type { RunningPhase, TicketResolution, TicketSettledPayload } from '../../storage/types.ts'
import type { ExecutorEvent, TurnStopReason } from '../../executor/types.ts'
import type { TurnEndSnapshot, TurnVerdict } from '../ports.ts'
import { isBlockerCode } from '../../storage/rules.ts'
import type { ActiveVerdictEntry } from './ticket-runtime-state.ts'

export type ReleaseMode = 'wake' | 'block_queued' | 'block_environment' | 'none'
type SettledPayload = Omit<TicketSettledPayload, 'status'>

const TURN_VERDICT_KINDS = new Set(['done', 'failed', 'blocked', 'waiting_background', 'request_references', 'unrelated'])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

export function invalidTurnVerdictReason(value: unknown): string | null {
  if (!isPlainRecord(value)) return '裁决必须是对象'
  const kind = value.kind
  if (typeof kind !== 'string' || !TURN_VERDICT_KINDS.has(kind)) return `未知裁决类型 ${String(kind)}`
  if (value.summary !== undefined && typeof value.summary !== 'string') return 'summary 必须是字符串'
  if (value.topicTitle !== undefined && value.topicTitle !== null && typeof value.topicTitle !== 'string') {
    return 'topicTitle 必须是字符串或 null'
  }
  if (kind === 'blocked') {
    if (!isBlockerCode(value.blockerCode)) return `非法 blockerCode ${String(value.blockerCode)}`
    if (typeof value.blockerMessage !== 'string' || value.blockerMessage.trim().length === 0) return 'blockerMessage 不能为空'
  }
  if (kind === 'failed') {
    if (typeof value.error !== 'string' || value.error.trim().length === 0) return 'failed 裁决缺少 error'
  }
  if (kind === 'done') {
    if (value.deliverables !== undefined && !stringArray(value.deliverables)) return 'deliverables 必须是字符串数组'
    if (value.resolution !== undefined && value.resolution !== null) {
      if (!isPlainRecord(value.resolution)) return 'resolution 必须是对象'
      if (value.resolution.outcome !== 'done') return 'done 裁决的 resolution.outcome 必须是 done'
      if (value.resolution.deliverables !== undefined && !stringArray(value.resolution.deliverables)) {
        return 'resolution.deliverables 必须是字符串数组'
      }
      for (const key of ['summary', 'reason'] as const) {
        const field = value.resolution[key]
        if (field !== undefined && field !== null && typeof field !== 'string') return `resolution.${key} 必须是字符串`
      }
    }
  }
  if (kind === 'waiting_background' && !stringArray(value.backgroundWorkIds)) {
    return 'backgroundWorkIds 必须是字符串数组'
  }
  if (
    kind === 'request_references'
    && (!stringArray(value.cognitionIds) || value.cognitionIds.some(id => id.length === 0))
  ) {
    return 'cognitionIds 必须是非空字符串数组'
  }
  return null
}

export function snapshotFromTurnEnd(
  event: Extract<ExecutorEvent, { type: 'turn_end' }>,
  ticketId = '',
  attemptNo = 0,
  claimedSeq = 0,
): TurnEndSnapshot {
  return {
    ticketId,
    executorId: event.executorId,
    attemptNo,
    claimedSeq,
    endSeq: event.seq,
    stopReason: event.stopReason,
    finalText: event.finalText,
    deliverables: event.deliverables ? [...event.deliverables] : [],
    activeBackground: event.activeBackground.map(item => ({ ...item })),
    at: event.at,
  }
}

export type RunningTurnEndDecision =
  | { kind: 'settle_blocked'; blockerCode: 'environment_lost' | 'turn_aborted'; message: string; summary: string }
  | { kind: 'hold_for_steer' }
  | { kind: 'enter_verdict' }

/**
 * Pure transition decision for a running ticket whose executor reported turn_end.
 * I/O, locking and notification order remain in TicketEngine.
 */
export function decideRunningTurnEnd(input: {
  phase: Exclude<RunningPhase, 'unclaimed'>
  stopReason: TurnStopReason
  pendingMessageIds: readonly string[]
}): RunningTurnEndDecision {
  if (input.stopReason === 'interrupted') {
    return { kind: 'settle_blocked', blockerCode: 'environment_lost', message: '执行者回合中断', summary: '执行者回合中断' }
  }
  if (input.stopReason === 'aborted') {
    return { kind: 'settle_blocked', blockerCode: 'turn_aborted', message: '执行者回合被中止', summary: '执行者回合被中止' }
  }
  if (input.phase === 'steering' || input.pendingMessageIds.length > 0) {
    return { kind: 'hold_for_steer' }
  }
  return { kind: 'enter_verdict' }
}

export type VerdictPlan =
  | { kind: 'background'; backgroundWorkIds: string[] }
  | {
      kind: 'settle'
      status: 'blocked' | 'failed' | 'done'
      payload: SettledPayload
      release: ReleaseMode
      reason?: string
      topicTitle?: string | null
    }

export type SettlingVerdict = Exclude<TurnVerdict, { kind: 'unrelated' } | { kind: 'request_references' }>

/**
 * Translate an already-assessed verdict into the ticket event payload and release
 * policy. The engine remains responsible for committing it atomically with the
 * active verdict cleanup and cursor advance.
 */
export function planVerdict(entry: ActiveVerdictEntry, verdict: SettlingVerdict): VerdictPlan {
  if (verdict.kind === 'waiting_background') {
    return { kind: 'background', backgroundWorkIds: [...new Set(verdict.backgroundWorkIds)] }
  }
  if (verdict.kind === 'blocked') {
    return {
      kind: 'settle',
      status: 'blocked',
      release: 'block_queued',
      reason: verdict.blockerMessage,
      topicTitle: verdict.topicTitle,
      payload: {
        blockerCode: verdict.blockerCode,
        blockerMessage: verdict.blockerMessage,
        attemptMode: 'finalize_current',
        attemptOutcome: 'blocked',
        endSeq: entry.endSeq,
        latestReply: entry.snapshot.finalText,
        summary: verdict.blockerMessage,
      },
    }
  }
  if (verdict.kind === 'failed') {
    return {
      kind: 'settle',
      status: 'failed',
      release: 'block_queued',
      reason: verdict.error,
      topicTitle: verdict.topicTitle,
      payload: {
        attemptMode: 'finalize_current',
        attemptOutcome: 'failed',
        resolution: { outcome: 'failed', summary: verdict.summary ?? null, reason: verdict.error },
        summary: verdict.summary,
        error: verdict.error,
        latestReply: entry.snapshot.finalText,
        endSeq: entry.endSeq,
      },
    }
  }
  const resolution: TicketResolution = verdict.resolution ?? {
    outcome: 'done',
    summary: verdict.summary ?? null,
    deliverables: verdict.deliverables,
  }
  return {
    kind: 'settle',
    status: 'done',
    release: 'wake',
    topicTitle: verdict.topicTitle,
    payload: {
      attemptMode: 'finalize_current',
      attemptOutcome: 'done',
      resolution,
      summary: verdict.summary,
      latestReply: entry.snapshot.finalText,
      endSeq: entry.endSeq,
    },
  }
}
