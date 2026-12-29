import assert from 'node:assert/strict'
import { isClaimed, runningPhase, validateTicketInvariants } from '../../dist/index.js'

function isTerminalStatus(status) {
  return status === 'done' || status === 'failed' || status === 'cancelled'
}

function planTriggerSatisfied(trigger, watchedTickets) {
  if (watchedTickets.length === 0) return false
  const matches = ticket => trigger.match === 'terminal' ? isTerminalStatus(ticket.status) : ticket.status === 'done'
  return trigger.mode === 'all' ? watchedTickets.every(matches) : watchedTickets.some(matches)
}

function assertFollowsAcyclic(ticketsById) {
  const state = new Map() // 0/undefined = unvisited, 1 = visiting, 2 = visited
  function visit(ticketId, trail) {
    const mark = state.get(ticketId) ?? 0
    if (mark === 2) return
    if (mark === 1) {
      assert.fail(`follows cycle detected: ${[...trail, ticketId].join(' -> ')}`)
    }
    state.set(ticketId, 1)
    const ticket = ticketsById.get(ticketId)
    for (const upstreamId of ticket.follows) {
      assert.ok(ticketsById.has(upstreamId), `ticket ${ticketId} follows missing ticket ${upstreamId}`)
      visit(upstreamId, [...trail, ticketId])
    }
    state.set(ticketId, 2)
  }
  for (const ticketId of ticketsById.keys()) visit(ticketId, [])
}

export function attachNotificationTimeline(chat) {
  const timeline = []
  const original = chat.notifyTicketEvent.bind(chat)
  chat.notifyTicketEvent = async notice => {
    const entry = {
      event: notice.event,
      ticketId: notice.ticket.ticketId,
      executorId: notice.ticket.executorId ?? notice.ticket.attempts?.at(-1)?.executorId ?? null,
      status: notice.ticket.status,
    }
    timeline.push({ phase: 'start', ...entry })
    try {
      await original(notice)
    } finally {
      timeline.push({ phase: 'end', ...entry })
    }
  }
  return timeline
}

/**
 * Verify strict per-executor causal notification order:
 * whenever a ticket is dispatched on executor E while an earlier ticket T_prev
 * settled on E, T_prev's settlement notification must have finished BEFORE
 * T_next's dispatched notification began (no overlapping/reordered settlement).
 */
export function assertCausalTimeline(timeline) {
  const openSettledByExecutor = new Map()
  for (let i = 0; i < timeline.length; i += 1) {
    const item = timeline[i]
    if (!item.executorId) continue
    if (item.event === 'ticket.settled') {
      const set = openSettledByExecutor.get(item.executorId) ?? new Set()
      if (item.phase === 'start') {
        set.add(item.ticketId)
        openSettledByExecutor.set(item.executorId, set)
      } else {
        set.delete(item.ticketId)
      }
    } else if (item.event === 'ticket.dispatched' && item.phase === 'start') {
      const inFlight = openSettledByExecutor.get(item.executorId)
      if (inFlight && inFlight.size > 0) {
        const others = [...inFlight].filter(id => id !== item.ticketId)
        assert.equal(
          others.length,
          0,
          `causal violation at timeline[${i}]: ticket.dispatched(${item.ticketId}) on ${item.executorId} started while ticket.settled(${others.join(',')}) was still in flight`,
        )
      }
    }
  }
}

export function assertSystemInvariants(runtime, storage, options = {}) {
  const {
    quiescent = false,
    unreachableExecutorIds = null,
    cursorTracker = null,
    seenDoneIds = null,
    chat = null,
    timeline = null,
    checkSettlementCount = false,
    ignoreRawSettledCount = 0,
    ignoreUnfiredPlanIds = null,
  } = options

  assert.equal(storage.verifyLogProjections(), true, 'ticket/cognition log projections must match replay')
  const tickets = storage.listTickets()
  const ticketsById = new Map(tickets.map(ticket => [ticket.ticketId, ticket]))

  assertFollowsAcyclic(ticketsById)

  for (const ticket of tickets) {
    validateTicketInvariants(ticket)
    if (seenDoneIds) {
      if (seenDoneIds.has(ticket.ticketId)) {
        assert.equal(ticket.status, 'done', `hard-terminal ticket ${ticket.ticketId} mutated away from done to ${ticket.status}`)
      }
      if (ticket.status === 'done') seenDoneIds.add(ticket.ticketId)
    }
    if (ticket.executorId !== null) {
      const exec = storage.getExecutor(ticket.executorId)
      assert.ok(exec, `ticket ${ticket.ticketId} references a missing executor ${ticket.executorId}`)
      assert.equal(
        exec.driverId,
        ticket.driverId,
        `ticket ${ticket.ticketId} (${ticket.driverId}) bound to mismatched driver executor ${exec.executorId} (${exec.driverId})`,
      )
    }
    if (ticket.status !== 'running') {
      assert.equal(ticket.pendingMessageIds.length, 0, `non-running ticket ${ticket.ticketId} has pendingMessageIds`)
      assert.equal(ticket.backgroundWorkIds.length, 0, `non-running ticket ${ticket.ticketId} has backgroundWorkIds`)
      assert.equal(runningPhase(ticket, false), null, `non-running ticket ${ticket.ticketId} must have null runningPhase`)
    } else {
      assert.notEqual(runningPhase(ticket, runtime.engine.hasActiveVerdict(ticket.ticketId)), null)
    }
    if (ticket.status === 'done') assert.ok(ticket.finishedAt !== null, `done ticket ${ticket.ticketId} lacks finishedAt`)

    if (ticket.followAppliedAt !== null) {
      for (const upstreamId of ticket.follows) {
        const upstream = ticketsById.get(upstreamId)
        assert.ok(upstream, `applied follow on ${ticket.ticketId} references missing upstream ${upstreamId}`)
        assert.ok(
          isTerminalStatus(upstream.status),
          `ticket ${ticket.ticketId} has followAppliedAt set, so upstream ${upstreamId} must be terminal (got ${upstream.status})`,
        )
      }
    }
  }

  const executors = storage.listExecutors()
  for (const executor of executors) {
    assert.ok(executor.lastObservedSeq >= 0, `executor ${executor.executorId} lastObservedSeq must be non-negative`)
    if (executor.archived) {
      assert.equal(
        executor.mode,
        'unfollowed',
        `archived executor ${executor.executorId} must have mode=unfollowed (got ${executor.mode})`,
      )
    }
    if (cursorTracker) {
      const prev = cursorTracker.get(executor.executorId) ?? 0
      assert.ok(
        executor.lastObservedSeq >= prev,
        `executor ${executor.executorId} cursor regressed from ${prev} to ${executor.lastObservedSeq}`,
      )
      cursorTracker.set(executor.executorId, executor.lastObservedSeq)
    }

    const running = tickets.filter(ticket => ticket.status === 'running' && ticket.executorId === executor.executorId)
    assert.ok(running.length <= 1, `executor ${executor.executorId} must have at most one running ticket, got ${running.length}`)

    const actor = runtime.engine.state.actor(executor.executorId)
    const window = actor.windowState
    const hasObserved = runtime.observed.hasSlot(executor.executorId)
    assert.equal(
      hasObserved,
      window.kind === 'observed',
      `executor ${executor.executorId} ObservedSlot (${hasObserved}) and ExecutorActor.window (${window.kind}) diverged`,
    )
    if (window.kind === 'observed') {
      // The actor window is the single truth; an active observed window must own its
      // abort/message payload and a stale classifier must never share that generation.
      assert.ok(window.slot, `observed window for ${executor.executorId} must carry its payload`)
      assert.equal(window.slot.abort.signal.aborted, false, `active observed window for ${executor.executorId} must not be aborted`)
    }
    if (running.length > 0) {
      assert.equal(hasObserved, false, `executor ${executor.executorId} cannot hold both a running ticket and an active observedSlot`)
      if (isClaimed(running[0])) {
        assert.notEqual(window.kind, 'posthoc', `executor ${executor.executorId} cannot hold both a claimed running ticket and a posthoc window`)
      }
    }
    if (window.kind === 'verdict') {
      assert.equal(runtime.engine.hasActiveVerdict(window.ticketId), true, `verdict window ${window.ticketId} must match activeVerdicts`)
      const target = ticketsById.get(window.ticketId)
      assert.ok(target && target.status === 'running' && target.executorId === executor.executorId, `verdict window ticket ${window.ticketId} must be running on ${executor.executorId}`)
    }

    // Cursor must never advance past an unconsumed sequenced deferred event.
    for (const buffered of actor.deferredEvents) {
      if ('seq' in buffered && buffered.seq != null) {
        assert.ok(
          executor.lastObservedSeq < buffered.seq,
          `executor ${executor.executorId} cursor (${executor.lastObservedSeq}) advanced past deferred ${buffered.type}(seq=${buffered.seq})`,
        )
      }
    }

    // Check actual SQLite FIFO order directly without pre-sorting.
    const openQueue = storage.listOpenTicketsForExecutor(executor.executorId)
    for (let index = 1; index < openQueue.length; index += 1) {
      assert.ok(openQueue[index - 1].createdAt <= openQueue[index].createdAt, 'SQLite open queue must be ordered by createdAt ASC')
    }

    if (quiescent) {
      assert.equal(window.kind, 'idle', `quiescent executor ${executor.executorId} must be in idle window (got ${window.kind})`)
      assert.equal(actor.draining, false, `quiescent executor ${executor.executorId} must not remain draining`)
      assert.equal(actor.overflowNeedsReplay, false, `quiescent executor ${executor.executorId} must not retain overflowNeedsReplay`)
      assert.equal(
        runtime.engine.deferredEventCount(executor.executorId),
        0,
        `quiescent executor ${executor.executorId} must not retain undrained deferredEvents`,
      )
      if (executor.archived) {
        assert.equal(running.length, 0, `quiescent archived executor ${executor.executorId} must not have running tickets`)
        assert.equal(openQueue.length, 0, `quiescent archived executor ${executor.executorId} must not have queued open tickets`)
      } else if (running.length === 0 && !unreachableExecutorIds?.has(executor.executorId)) {
        assert.equal(
          openQueue.length,
          0,
          `quiescent idle executor ${executor.executorId} must not leave queued open tickets stranded: ${openQueue.map(t => t.ticketId).join(',')}`,
        )
      }
    }
  }

  if (quiescent) {
    assert.equal(runtime.engine.activeVerdictViews().length, 0, 'quiescent runtime must not retain activeVerdicts')
    assert.equal(storage.listPendingDispatches().length, 0, 'quiescent runtime must not retain pending_dispatches')

    // Plan trigger liveness: no active unfired on_tickets plan may already be satisfied at quiescence.
    for (const plan of storage.listActivePlans()) {
      if (ignoreUnfiredPlanIds?.has(plan.planId)) continue
      if (plan.trigger?.kind === 'on_tickets' && plan.trigger.firedAt === null) {
        const watched = plan.trigger.ticketIds
          .map(id => ticketsById.get(id))
          .filter(Boolean)
        assert.equal(
          planTriggerSatisfied(plan.trigger, watched),
          false,
          `plan ${plan.planId} trigger condition is satisfied at quiescence but firedAt is still null`,
        )
      }
    }

    if (chat && checkSettlementCount) {
      let persistedSettled = 0
      for (const ticket of tickets) {
        for (const ev of storage.listTicketEvents(ticket.ticketId)) {
          if (ev.type === 'ticket.settled') persistedSettled += 1
        }
      }
      const emittedSettled = chat.ticketEvents.filter(n => n.event === 'ticket.settled').length
      assert.equal(
        emittedSettled,
        persistedSettled - ignoreRawSettledCount,
        `settlement notification count mismatch: emitted=${emittedSettled}, persisted=${persistedSettled} (ignoredRaw=${ignoreRawSettledCount})`,
      )
    }
  }

  if (timeline) {
    assertCausalTimeline(timeline)
  }

  for (const view of runtime.engine.activeVerdictViews()) {
    const ticket = ticketsById.get(view.ticketId)
    assert.ok(ticket, `activeVerdict references missing ticket ${view.ticketId}`)
    assert.equal(ticket.status, 'running', `activeVerdict ticket ${view.ticketId} must be running`)
    assert.equal(ticket.executorId, view.executorId, `activeVerdict executor mismatch on ${view.ticketId}`)
    assert.equal(isClaimed(ticket), true, `activeVerdict ticket ${view.ticketId} must be claimed`)
  }

  for (const row of storage.listContinuedQuestions()) {
    if (row.ticketId !== null) {
      const ticket = ticketsById.get(row.ticketId)
      assert.ok(ticket, `continued question ${row.callId} references a missing ticket ${row.ticketId}`)
      assert.equal(
        isTerminalStatus(ticket.status),
        false,
        `terminal ticket ${row.ticketId} must not retain continued question ${row.callId}`,
      )
    }
  }

  for (const pending of storage.listPendingDispatches()) {
    const ticket = ticketsById.get(pending.ticketId)
    assert.ok(ticket, `pending dispatch ${pending.ticketId} references a missing ticket`)
    assert.ok(ticket.status === 'open' || ticket.status === 'running', `pending dispatch ${pending.ticketId} must be open or running`)
    assert.ok(storage.getExecutor(pending.executorId), `pending dispatch ${pending.ticketId} references a missing executor ${pending.executorId}`)
    assert.doesNotThrow(() => JSON.parse(pending.payloadJson), `pending dispatch ${pending.ticketId} must contain valid payloadJson`)
  }
}
