import type { RunningPhase, TicketResolution, TicketSettledPayload } from '../../storage/types.ts'
import type { ExecutorEvent, TurnStopReason } from '../../executor/types.ts'
import type { TurnEndSnapshot, TurnVerdict } from '../ports.ts'
import type { ActiveVerdictEntry } from './ticket-runtime-state.ts'

export type ReleaseMode = 'wake' | 'block_queued' | 'block_environment' | 'none'
type SettledPayload = Omit<TicketSettledPayload, 'status'>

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
  pendingSteerMessageIds: readonly string[]
}): RunningTurnEndDecision {
  if (input.stopReason === 'interrupted') {
    return { kind: 'settle_blocked', blockerCode: 'environment_lost', message: '执行者回合中断', summary: '执行者回合中断' }
  }
  if (input.stopReason === 'aborted') {
    return { kind: 'settle_blocked', blockerCode: 'turn_aborted', message: '执行者回合被中止', summary: '执行者回合被中止' }
  }
  if (input.phase === 'steering' || input.pendingSteerMessageIds.length > 0) {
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
