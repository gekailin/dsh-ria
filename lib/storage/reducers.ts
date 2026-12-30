import { Buffer } from 'node:buffer'
import {
  assertInvariant,
  truncateUtf8,
  validateCognitionInvariants,
  validateTicketInvariants,
} from './rules.ts'
import type {
  AttemptOutcome,
  AttemptRecord,
  AttemptTrigger,
  Cognition,
  CognitionEvent,
  CognitionEventDraft,
  Ticket,
  TicketDispatchedPayload,
  TicketEvent,
  TicketSettledPayload,
  TicketUpdatePatch,
} from './types.ts'

export const MAX_LATEST_REPLY_BYTES = 64 * 1024

export interface LatestReplyPointer {
  executorId?: string | null
  claimedSeq?: number | null
  endSeq?: number | null
}

export function truncateLatestReply(
  text: string,
  maxBytes = MAX_LATEST_REPLY_BYTES,
  pointer?: LatestReplyPointer | null,
): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const parts: string[] = []
  if (pointer?.executorId) parts.push(`executorId=${pointer.executorId}`)
  if (pointer?.claimedSeq != null) parts.push(`claimedSeq=${pointer.claimedSeq}`)
  if (pointer?.endSeq != null) parts.push(`endSeq=${pointer.endSeq}`)
  const suffix = parts.length > 0
    ? `\n...[truncated; readTranscript(${parts.join(', ')})]`
    : '\n...[truncated]'
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  if (suffixBytes >= maxBytes) return truncateUtf8(text, maxBytes)
  return truncateUtf8(text, maxBytes - suffixBytes) + suffix
}

function copyAttempt(attempt: AttemptRecord): AttemptRecord {
  const copy: AttemptRecord = { ...attempt }
  if (attempt.deliveredRefKeys) copy.deliveredRefKeys = [...attempt.deliveredRefKeys]
  else delete copy.deliveredRefKeys
  return copy
}

function cloneDispatchSpec(spec: Ticket['dispatchSpec']): Ticket['dispatchSpec'] {
  if (spec === null) return null
  return {
    ...(spec.model ? { model: { ...spec.model } } : {}),
    ...(spec.preset !== undefined ? { preset: spec.preset } : {}),
    ...(spec.title !== undefined ? { title: spec.title } : {}),
    ...(spec.sandboxMode !== undefined ? { sandboxMode: spec.sandboxMode } : {}),
  }
}

function cloneTicket(ticket: Ticket): Ticket {
  const clone: Ticket = {
    ...ticket,
    attachments: ticket.attachments.map(item => ({ ...item })),
    dispatchSpec: cloneDispatchSpec(ticket.dispatchSpec),
    follows: [...ticket.follows],
    pendingMessageIds: [...ticket.pendingMessageIds],
    backgroundWorkIds: [...ticket.backgroundWorkIds],
    resolution: ticket.resolution ? { ...ticket.resolution } : null,
    attempts: ticket.attempts.map(copyAttempt),
  }
  if (clone.resolution && ticket.resolution?.deliverables) clone.resolution.deliverables = [...ticket.resolution.deliverables]
  return clone
}

function outcomeForStatus(status: 'blocked' | 'done' | 'failed' | 'cancelled'): AttemptOutcome {
  return status
}

function applyPatch(ticket: Ticket, patch: TicketUpdatePatch): void {
  if (patch.goal !== undefined) ticket.goal = patch.goal
  if (patch.acceptance !== undefined) ticket.acceptance = patch.acceptance
  if (patch.attachments !== undefined) ticket.attachments = patch.attachments.map(item => ({ ...item }))
  if (patch.follows !== undefined) ticket.follows = [...patch.follows]
  if (patch.topicId !== undefined) ticket.topicId = patch.topicId
  if (patch.preferredExecutorId !== undefined) ticket.preferredExecutorId = patch.preferredExecutorId
  if (patch.executorId !== undefined) ticket.executorId = patch.executorId
  if (patch.accessMode !== undefined) ticket.accessMode = patch.accessMode
  if (patch.dispatchSpec !== undefined) {
    ticket.dispatchSpec = cloneDispatchSpec(patch.dispatchSpec)
  }
  if (patch.retryNote !== undefined) ticket.retryNote = patch.retryNote
  if (patch.planId !== undefined) ticket.planId = patch.planId
  if (patch.planNotes !== undefined) ticket.planNotes = patch.planNotes
}

function normalizeAddedAttempts(ticket: Ticket, attempts: AttemptRecord[]): void {
  for (const attempt of attempts) {
    const next: AttemptRecord = {
      ...copyAttempt(attempt),
      attemptNo: ticket.attempts.length + 1,
    }
    ticket.attempts.push(next)
  }
}

function applyCreated(payload: Extract<TicketEvent, { type: 'ticket.created' }>['payload'], event: TicketEvent): Ticket {
  const status = payload.status ?? 'open'
  const origin = payload.origin ?? 'ria'
  const ticket: Ticket = {
    ticketId: event.ticketId,
    topicId: payload.topicId,
    goal: payload.goal,
    acceptance: payload.acceptance ?? null,
    attachments: (payload.attachments ?? []).map(item => ({ ...item })),
    status,
    version: event.version,
    origin,
    driverId: payload.driverId,
    workspaceCwd: payload.workspaceCwd,
    accessMode: payload.accessMode ?? 'read',
    inspector: payload.inspector ?? false,
    inspectorCleanedAt: null,
    dispatchSpec: cloneDispatchSpec(payload.dispatchSpec ?? null),
    planId: payload.planId ?? null,
    planNotes: payload.planNotes ?? null,
    follows: [...(payload.follows ?? [])],
    followAppliedAt: null,
    preferredExecutorId: payload.preferredExecutorId ?? null,
    executorId: payload.executorId ?? null,
    pendingMessageIds: [...(payload.pendingMessageIds ?? [])],
    backgroundWorkIds: [...(payload.backgroundWorkIds ?? [])],
    retryNote: payload.retryNote ?? null,
    latestReply: null,
    resolution: null,
    blockerCode: null,
    blockerMessage: null,
    reviewedAt: null,
    reviewedBy: null,
    finishedAt: null,
    createdAt: event.at,
    updatedAt: event.at,
    attempts: [],
  }
  normalizeAddedAttempts(ticket, payload.attempts ?? [])
  if (status === 'running') {
    assertInvariant(ticket.executorId !== null, 'observed ticket requires executorId at creation')
    assertInvariant(ticket.attempts.length > 0, 'observed ticket requires an initial attempt')
  }
  return ticket
}

function isPlanIdOnlyPatch(patch: TicketUpdatePatch): boolean {
  const keys = Object.keys(patch)
  return patch.planId !== undefined && keys.every(key => key === 'planId' || key === 'planNotes')
}

function applyUpdated(ticket: Ticket, payload: Extract<TicketEvent, { type: 'ticket.updated' }>['payload'], event: TicketEvent): Ticket {
  const planIdOnly = isPlanIdOnlyPatch(payload.patch)
  assertInvariant(
    ticket.status === 'open' || ticket.status === 'blocked' || (ticket.status === 'running' && planIdOnly),
    `ticket ${ticket.ticketId}: update is only allowed while open or blocked (running requires planId-only binding)`,
  )
  if (ticket.status === 'blocked' && payload.restore !== true && !planIdOnly) {
    assertInvariant(false, `ticket ${ticket.ticketId}: blocked ticket update requires restore or planId-only binding`)
  }
  if (ticket.status === 'blocked' && payload.restore === true) {
    ticket.status = 'open'
    ticket.blockerCode = null
    ticket.blockerMessage = null
    ticket.resolution = null
    ticket.finishedAt = null
    ticket.reviewedAt = null
    ticket.reviewedBy = null
  }
  if (payload.patch.follows !== undefined) {
    assertInvariant(ticket.followAppliedAt === null, `ticket ${ticket.ticketId}: cannot change follows after they are applied`)
  }
  applyPatch(ticket, payload.patch)
  if (payload.retryNote !== undefined) ticket.retryNote = payload.retryNote
  return ticket
}

function applyDispatched(ticket: Ticket, payload: TicketDispatchedPayload, event: TicketEvent): Ticket {
  const wasRunning = ticket.status === 'running'
  assertInvariant(
    ticket.status === 'open' || wasRunning || ticket.status === 'blocked',
    `ticket ${ticket.ticketId}: dispatch requires open/running/blocked`
  )
  if (wasRunning) {
    assertInvariant(
      payload.prevOutcome !== undefined && payload.prevOutcome !== 'running',
      `ticket ${ticket.ticketId}: in-slot dispatch while running requires a non-running prevOutcome`
    )
  }
  if (payload.prevOutcome) {
    assertInvariant(payload.prevOutcome !== 'running', `ticket ${ticket.ticketId}: prevOutcome must not be running`)
    const previous = ticket.attempts[ticket.attempts.length - 1]
    assertInvariant(previous !== undefined, `ticket ${ticket.ticketId}: prevOutcome requires a previous attempt`)
    previous.outcome = payload.prevOutcome
    previous.endSeq = payload.prevEndSeq ?? previous.endSeq ?? null
    previous.finishedAt = event.at
    if (payload.prevSummary !== undefined) previous.summary = payload.prevSummary
    if (payload.prevError !== undefined) previous.error = payload.prevError
  }
  if (payload.preAttempts) {
    for (const attempt of payload.preAttempts) {
      assertInvariant(attempt.outcome !== 'running', `ticket ${ticket.ticketId}: preAttempts must be completed`)
    }
    normalizeAddedAttempts(ticket, payload.preAttempts)
  }
  ticket.status = 'running'
  ticket.executorId = payload.executorId
  ticket.retryNote = null
  ticket.blockerCode = null
  ticket.blockerMessage = null
  ticket.reviewedAt = null
  ticket.reviewedBy = null
  ticket.resolution = null
  ticket.finishedAt = null
  ticket.backgroundWorkIds = []
  const trigger: AttemptTrigger = payload.trigger ?? 'ria'
  const newAttempt: AttemptRecord = {
    attemptNo: ticket.attempts.length + 1,
    executorId: payload.executorId,
    dispatchMessageId: payload.dispatchMessageId ?? null,
    trigger,
    startedAt: event.at,
    claimedAt: payload.claimedAt ?? null,
    claimedSeq: payload.claimedSeq ?? null,
    endSeq: null,
    finishedAt: null,
    outcome: 'running',
    error: null,
    summary: null,
  }
  if (payload.deliveredRefKeys) newAttempt.deliveredRefKeys = [...payload.deliveredRefKeys]
  ticket.attempts.push(newAttempt)
  ticket.pendingMessageIds = payload.pendingMessageIds
    ? [...payload.pendingMessageIds]
    : payload.claimedSeq != null
      ? []
      : payload.dispatchMessageId
        ? [payload.dispatchMessageId]
        : []
  if (payload.latestReply !== undefined && payload.latestReply !== null) {
    const prev = ticket.attempts[ticket.attempts.length - 2]
    ticket.latestReply = truncateLatestReply(payload.latestReply, MAX_LATEST_REPLY_BYTES, prev ? {
      executorId: prev.executorId,
      claimedSeq: prev.claimedSeq ?? null,
      endSeq: prev.endSeq ?? null,
    } : null)
  }
  if (ticket.followAppliedAt === null && ticket.follows.length > 0) ticket.followAppliedAt = event.at
  return ticket
}

function applySettled(ticket: Ticket, payload: TicketSettledPayload, event: TicketEvent): Ticket {
  const target = payload.status
  assertInvariant(
    target === 'blocked' || target === 'done' || target === 'failed' || target === 'cancelled',
    `ticket ${ticket.ticketId}: invalid settlement status`
  )
  assertInvariant(ticket.status !== 'done', `ticket ${ticket.ticketId}: done is immutable`)
  const postHocFromFailed = ticket.status === 'failed'
    && payload.attemptMode === 'append_completed'
    && (target === 'done' || target === 'failed' || target === 'blocked')
  assertInvariant(
    ticket.status === 'open' || ticket.status === 'running' || ticket.status === 'blocked' || postHocFromFailed,
    `ticket ${ticket.ticketId}: cannot settle a ${ticket.status} ticket`
  )

  if (ticket.status === 'running') {
    assertInvariant(payload.attemptMode === 'finalize_current', `ticket ${ticket.ticketId}: settling a running ticket requires attemptMode=finalize_current`)
  }

  if (payload.attemptMode === 'finalize_current') {
    assertInvariant(ticket.status === 'running', `ticket ${ticket.ticketId}: finalize_current requires a running ticket`)
    const current = ticket.attempts[ticket.attempts.length - 1]
    assertInvariant(current !== undefined, `ticket ${ticket.ticketId}: finalize_current requires an attempt`)
    current.outcome = payload.attemptOutcome ?? outcomeForStatus(target)
    current.endSeq = payload.endSeq ?? current.endSeq ?? null
    current.finishedAt = event.at
    if (payload.summary !== undefined) current.summary = payload.summary
    if (payload.error !== undefined) current.error = payload.error
  }

  if (payload.preAttempts) {
    for (const attempt of payload.preAttempts) {
      assertInvariant(attempt.outcome !== 'running', `ticket ${ticket.ticketId}: preAttempts must be completed`)
    }
    normalizeAddedAttempts(ticket, payload.preAttempts)
  }

  if (payload.attemptMode === 'append_completed') {
    const defaultTrigger: AttemptTrigger = ticket.status === 'open' ? 'ria' : 'human_direct'
    const attempt: AttemptRecord = payload.attempt
      ? copyAttempt(payload.attempt)
      : {
          attemptNo: ticket.attempts.length + 1,
          executorId: ticket.attempts[ticket.attempts.length - 1]?.executorId ?? ticket.preferredExecutorId ?? '',
          dispatchMessageId: null,
          trigger: defaultTrigger,
          startedAt: event.at,
          claimedAt: null,
          claimedSeq: null,
          endSeq: payload.endSeq ?? null,
          finishedAt: event.at,
          outcome: payload.attemptOutcome ?? outcomeForStatus(target),
          error: payload.error ?? null,
          summary: payload.summary ?? null,
        }
    attempt.attemptNo = ticket.attempts.length + 1
    attempt.outcome = payload.attemptOutcome ?? attempt.outcome ?? outcomeForStatus(target)
    if (attempt.outcome === 'running') attempt.outcome = outcomeForStatus(target)
    attempt.finishedAt = attempt.finishedAt ?? event.at
    if (payload.endSeq !== undefined) attempt.endSeq = payload.endSeq
    if (payload.summary !== undefined) attempt.summary = payload.summary
    if (payload.error !== undefined) attempt.error = payload.error
    ticket.attempts.push(attempt)
  } else if (payload.attemptMode !== 'finalize_current') {
    assertInvariant(payload.attemptMode === 'none', `ticket ${ticket.ticketId}: invalid attemptMode`)
  }

  ticket.status = target
  ticket.executorId = null
  ticket.pendingMessageIds = []
  ticket.backgroundWorkIds = []
  if (payload.latestReply !== undefined) {
    const latest = ticket.attempts[ticket.attempts.length - 1]
    ticket.latestReply = truncateLatestReply(payload.latestReply, MAX_LATEST_REPLY_BYTES, latest ? {
      executorId: latest.executorId,
      claimedSeq: latest.claimedSeq ?? null,
      endSeq: payload.endSeq ?? latest.endSeq ?? null,
    } : null)
  }
  if (payload.reviewedBy !== undefined && payload.reviewedBy !== null) {
    ticket.reviewedBy = payload.reviewedBy
    ticket.reviewedAt = payload.reviewedAt ?? event.at
  } else {
    ticket.reviewedAt = null
    ticket.reviewedBy = null
  }

  if (target === 'blocked') {
    assertInvariant(payload.blockerCode != null, `ticket ${ticket.ticketId}: blocked settlement requires blockerCode`)
    ticket.blockerCode = payload.blockerCode ?? null
    ticket.blockerMessage = payload.blockerMessage ?? null
    ticket.resolution = null
    ticket.finishedAt = null
  } else {
    ticket.blockerCode = null
    ticket.blockerMessage = null
    ticket.finishedAt = payload.finishedAt ?? event.at
    if (payload.resolution) {
      assertInvariant(
        payload.resolution.outcome === target,
        `ticket ${ticket.ticketId}: resolution.outcome (${payload.resolution.outcome}) must match status (${target})`
      )
      ticket.resolution = { ...payload.resolution }
      if (payload.resolution.deliverables) ticket.resolution.deliverables = [...payload.resolution.deliverables]
    } else {
      ticket.resolution = {
        outcome: target,
        summary: payload.summary ?? null,
        reason: payload.error ?? null,
      }
    }
  }
  return ticket
}

export function applyTicketEvent(prev: Ticket | null, event: TicketEvent): Ticket {
  assertInvariant(event.type === 'ticket.created' || prev !== null, `ticket ${event.ticketId}: event ${event.type} requires an existing ticket`)
  if (event.type === 'ticket.created') {
    assertInvariant(prev === null, `ticket ${event.ticketId}: ticket already exists`)
    assertInvariant(event.version === 1, `ticket ${event.ticketId}: created event must be version 1`)
    const created = applyCreated(event.payload, event)
    validateTicketInvariants(created)
    return created
  }
  assertInvariant(prev !== null, `ticket ${event.ticketId}: missing previous ticket`)
  assertInvariant(event.ticketId === prev.ticketId, `ticket ${event.ticketId}: event ticketId mismatch`)
  assertInvariant(event.version === prev.version + 1, `ticket ${event.ticketId}: event version must increment by one`)
  const ticket = cloneTicket(prev)
  let next: Ticket
  switch (event.type) {
    case 'ticket.updated':
      next = applyUpdated(ticket, event.payload, event)
      break
    case 'ticket.queued':
      assertInvariant(ticket.status === 'open', `ticket ${ticket.ticketId}: only open tickets can queue`)
      ticket.executorId = event.payload.executorId
      next = ticket
      break
    case 'ticket.dispatched':
      next = applyDispatched(ticket, event.payload, event)
      break
    case 'ticket.claimed': {
      assertInvariant(ticket.status === 'running', `ticket ${ticket.ticketId}: claim requires running`)
      const current = ticket.attempts[ticket.attempts.length - 1]
      assertInvariant(current !== undefined, `ticket ${ticket.ticketId}: claim requires an attempt`)
      assertInvariant(current.claimedSeq == null, `ticket ${ticket.ticketId}: attempt already claimed`)
      if (event.payload.messageId && current.dispatchMessageId && event.payload.messageId !== current.dispatchMessageId) {
        assertInvariant(false, `ticket ${ticket.ticketId}: claim messageId does not match current attempt`)
      }
      if (event.payload.messageId) {
        ticket.pendingMessageIds = ticket.pendingMessageIds.filter(id => id !== event.payload.messageId)
      } else if (current.dispatchMessageId) {
        ticket.pendingMessageIds = ticket.pendingMessageIds.filter(id => id !== current.dispatchMessageId)
      }
      assertInvariant(
        typeof event.payload.claimedSeq === 'number' && Number.isFinite(event.payload.claimedSeq),
        `ticket ${ticket.ticketId}: ticket.claimed requires a numeric claimedSeq`,
      )
      current.claimedAt = event.payload.claimedAt ?? event.at
      current.claimedSeq = event.payload.claimedSeq
      next = ticket
      break
    }
    case 'ticket.steered':
      assertInvariant(ticket.status === 'running', `ticket ${ticket.ticketId}: steer requires running`)
      if (!ticket.pendingMessageIds.includes(event.payload.messageId)) {
        ticket.pendingMessageIds.push(event.payload.messageId)
      }
      next = ticket
      break
    case 'ticket.message_settled':
      assertInvariant(ticket.status === 'running', `ticket ${ticket.ticketId}: message settlement requires running`)
      ticket.pendingMessageIds = ticket.pendingMessageIds.filter(id => id !== event.payload.messageId)
      next = ticket
      break
    case 'ticket.background_updated':
      assertInvariant(ticket.status === 'running', `ticket ${ticket.ticketId}: background update requires running`)
      ticket.backgroundWorkIds = [...new Set(event.payload.backgroundWorkIds)]
      next = ticket
      break
    case 'ticket.settled':
      next = applySettled(ticket, event.payload, event)
      break
    case 'ticket.reopened':
      assertInvariant(ticket.status === 'failed' || ticket.status === 'cancelled', `ticket ${ticket.ticketId}: reopen requires failed or cancelled`)
      ticket.status = 'open'
      ticket.executorId = null
      ticket.pendingMessageIds = []
      ticket.backgroundWorkIds = []
      ticket.resolution = null
      ticket.finishedAt = null
      ticket.reviewedAt = null
      ticket.reviewedBy = null
      ticket.blockerCode = null
      ticket.blockerMessage = null
      ticket.inspectorCleanedAt = null
      if (event.payload.preferredExecutorId !== undefined) ticket.preferredExecutorId = event.payload.preferredExecutorId
      if (event.payload.retryNote !== undefined) ticket.retryNote = event.payload.retryNote
      next = ticket
      break
    case 'ticket.reviewed':
      assertInvariant(
        ticket.status === 'done' || ticket.status === 'failed' || ticket.status === 'blocked' || ticket.status === 'cancelled',
        `ticket ${ticket.ticketId}: only settled tickets can be reviewed`
      )
      ticket.reviewedAt = event.at
      ticket.reviewedBy = event.payload.reviewedBy
      next = ticket
      break
    case 'ticket.inspector_cleaned':
      assertInvariant(ticket.inspector, `ticket ${ticket.ticketId}: only inspector tickets can be inspector-cleaned`)
      assertInvariant(
        ticket.status === 'done' || ticket.status === 'failed' || ticket.status === 'cancelled',
        `ticket ${ticket.ticketId}: inspector cleanup requires a terminal ticket`
      )
      ticket.inspectorCleanedAt = event.payload.cleanedAt ?? event.at
      next = ticket
      break
  }
  next.version = event.version
  next.updatedAt = event.at
  validateTicketInvariants(next)
  return next
}

export function replayTicket(events: readonly TicketEvent[]): Ticket | null {
  let ticket: Ticket | null = null
  for (const event of events) {
    ticket = applyTicketEvent(ticket, event)
  }
  return ticket
}

function applyCognitionEventInternal(
  prev: Cognition | null,
  event: CognitionEvent,
): Cognition {
  assertInvariant(event.type === 'cognition.created' || prev !== null, `cognition ${event.cognitionId}: event ${event.type} requires an existing cognition`)
  if (event.type === 'cognition.created') {
    assertInvariant(prev === null, `cognition ${event.cognitionId}: cognition already exists`)
    assertInvariant(event.version === 1, `cognition ${event.cognitionId}: created event must be version 1`)
    assertInvariant(
      event.payload.status === 'pending_review' || event.payload.status === 'active',
      `cognition ${event.cognitionId}: initial status must be pending_review or active`,
    )
    assertInvariant(event.source === 'user' || event.payload.important !== true, `cognition ${event.cognitionId}: only user can set important`)
    const created: Cognition = {
      cognitionId: event.cognitionId,
      version: event.version,
      scope: event.payload.scope,
      kind: event.payload.kind,
      source: event.source,
      status: event.payload.status,
      important: event.payload.important ?? false,
      title: event.payload.title,
      body: event.payload.body,
      replacedBy: null,
      createdAt: event.at,
      updatedAt: event.at,
    }
    validateCognitionInvariants(created, event)
    return created
  }
  assertInvariant(prev !== null, `cognition ${event.cognitionId}: missing previous cognition`)
  assertInvariant(event.cognitionId === prev.cognitionId, `cognition ${event.cognitionId}: event id mismatch`)
  assertInvariant(event.version === prev.version + 1, `cognition ${event.cognitionId}: event version must increment by one`)
  const next: Cognition = { ...prev }
  switch (event.type) {
    case 'cognition.updated': {
      assertInvariant(next.status !== 'retired', `cognition ${next.cognitionId}: retired cognition cannot be updated`)
      assertInvariant(event.source === 'user' || next.source !== 'user', `cognition ${next.cognitionId}: non-user cannot mutate a user cognition`)
      const patch = event.payload.patch
      assertInvariant(event.source === 'user' || patch.important !== true, `cognition ${next.cognitionId}: only user can set important`)
      if (event.source !== 'user' && patch.important !== undefined && patch.important !== next.important) {
        assertInvariant(false, `cognition ${next.cognitionId}: non-user cannot change important`)
      }
      if (patch.title !== undefined) next.title = patch.title
      if (patch.body !== undefined) next.body = patch.body
      if (patch.scope !== undefined) next.scope = patch.scope
      if (patch.kind !== undefined) next.kind = patch.kind
      if (patch.important !== undefined) next.important = patch.important
      if (event.source === 'user') next.source = 'user'
      break
    }
    case 'cognition.merged': {
      assertInvariant(next.status !== 'retired', `cognition ${next.cognitionId}: retired cognition cannot be merged`)
      assertInvariant(event.source === 'user' || next.source !== 'user', `cognition ${next.cognitionId}: non-user cannot mutate a user cognition`)
      assertInvariant(event.payload.mergedFromIds.length > 0, `cognition ${next.cognitionId}: mergedFromIds must not be empty`)
      assertInvariant(!event.payload.mergedFromIds.includes(next.cognitionId), `cognition ${next.cognitionId}: cannot merge into itself`)
      assertInvariant(event.source === 'user' || event.payload.important !== true, `cognition ${next.cognitionId}: only user can set important`)
      if (event.source !== 'user' && event.payload.important !== undefined && event.payload.important !== next.important) {
        assertInvariant(false, `cognition ${next.cognitionId}: non-user cannot change important`)
      }
      next.title = event.payload.title
      next.body = event.payload.body
      if (event.payload.scope !== undefined) next.scope = event.payload.scope
      if (event.payload.kind !== undefined) next.kind = event.payload.kind
      if (event.payload.important !== undefined) next.important = event.payload.important
      if (event.source === 'user') next.source = 'user'
      break
    }
    case 'cognition.approved': {
      assertInvariant(event.source === 'user', `cognition ${next.cognitionId}: only user can approve`)
      assertInvariant(next.status === 'pending_review', `cognition ${next.cognitionId}: only pending_review can be approved`)
      const patch = event.payload.patch ?? {}
      if (patch.title !== undefined) next.title = patch.title
      if (patch.body !== undefined) next.body = patch.body
      if (patch.scope !== undefined) next.scope = patch.scope
      if (patch.kind !== undefined) next.kind = patch.kind
      if (patch.important !== undefined) next.important = patch.important
      next.status = 'active'
      next.source = 'user'
      break
    }
    case 'cognition.retired': {
      assertInvariant(next.status !== 'retired', `cognition ${next.cognitionId}: already retired`)
      assertInvariant(event.source === 'user' || next.source !== 'user', `cognition ${next.cognitionId}: non-user cannot retire a user cognition`)
      next.status = 'retired'
      next.replacedBy = event.payload.replacedBy ?? null
      break
    }
  }
  next.version = event.version
  next.updatedAt = event.at
  validateCognitionInvariants(next, event)
  return next
}

export function applyCognitionEvent(prev: Cognition | null, event: CognitionEvent): Cognition {
  return applyCognitionEventInternal(prev, event)
}

export function replayCognition(events: readonly CognitionEvent[]): Cognition | null {
  let cognition: Cognition | null = null
  for (const event of events) {
    cognition = applyCognitionEvent(cognition, event)
  }
  return cognition
}

export type CognitionEventDraftOrEvent = CognitionEventDraft | CognitionEvent
