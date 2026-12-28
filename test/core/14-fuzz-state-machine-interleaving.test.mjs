import assert from 'node:assert/strict'
import { canReopen, hasAppliedFollower, isClaimed } from '../../dist/index.js'
import { assertSystemInvariants } from '../support/oracle.ts'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'
import { SimExecutorDriver } from '../support/sim-driver.ts'

class Rng {
  constructor(seed) {
    this.state = seed >>> 0
  }
  next() {
    let x = this.state >>> 0
    x ^= (x << 13) >>> 0
    x >>>= 0
    x ^= x >>> 17
    x >>>= 0
    x ^= (x << 5) >>> 0
    x >>>= 0
    this.state = x
    return x / 0x1_0000_0000
  }
  int(max) {
    return Math.floor(this.next() * max)
  }
  pick(list) {
    return list[this.int(list.length)]
  }
  chance(probability) {
    return this.next() < probability
  }
}

const SEED = process.env.FUZZ_SEED ? (Number(process.env.FUZZ_SEED) >>> 0) : 0x51a7c0de
const rng = new Rng(SEED)
const h = makeHarness({ settings: { contextAssist: true } })
// Introduce deterministic async microtask yields in judge calls so concurrent actions genuinely interleave.
h.judge.verdictHandler = async input => {
  await Promise.resolve()
  return h.judge.verdicts.shift() ?? { kind: 'done', summary: input.snapshot.finalText }
}
h.judge.observedHandler = async () => {
  await Promise.resolve()
  return h.judge.observedResults.shift() ?? { kind: 'ignore' }
}
const primary = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-fuzz-w1' })
const secondary = seedWorkspaceAndExecutor(h, { cwd: '/tmp/ticket-fuzz-w2' })
const acp = new SimExecutorDriver({
  driverId: 'acp:sim',
  capabilities: { supportsMidTurnSteer: false, rawForward: false, supportsImages: false, supportsReadOnlyInspector: false },
})
h.registry.registerDriver(acp)
const third = seedWorkspaceAndExecutor(h, {
  driver: acp,
  driverId: 'acp:sim',
  cwd: '/tmp/ticket-fuzz-w3',
  workspaceId: 'workspace-fuzz-acp',
})
const acpExecutorId = third.executorId
void secondary

function simFor(executorId) {
  const executor = h.storage.getExecutor(executorId)
  return executor?.driverId === 'acp:sim' ? acp : h.driver
}
function now() {
  h.clock.advance(1 + rng.int(3))
  return h.clock.now()
}

let idCounter = 0
const nextId = prefix => `${prefix}-${++idCounter}`
const counters = {
  create: 0,
  claim: 0,
  turnEnd: 0,
  backgroundStart: 0,
  backgroundSettle: 0,
  steerUser: 0,
  steerAssist: 0,
  updateOpen: 0,
  reopen: 0,
  stopPause: 0,
  stopCancel: 0,
  unfollow: 0,
  reenroll: 0,
  humanSteer: 0,
  shortReply: 0,
  observedTask: 0,
  interaction: 0,
  askTimeout: 0,
  meta: 0,
  anomaly: 0,
  reconcile: 0,
}

try {
  await h.runtime.createTicket({
    ticketId: 'T-fuzz-init-0',
    goal: 'fuzz seed zero',
    driverId: 'dsh',
    workspaceCwd: '/tmp/ticket-fuzz-w1',
    preferredExecutorId: primary.executorId,
    accessMode: 'write',
    at: h.clock.now(),
  })
  await h.runtime.createTicket({
    ticketId: 'T-fuzz-init-1',
    goal: 'fuzz seed one',
    driverId: 'acp:sim',
    workspaceCwd: '/tmp/ticket-fuzz-w3',
    preferredExecutorId: acpExecutorId,
    accessMode: 'write',
    at: h.clock.now(),
  })
  await h.runtime.drain()
  assertSystemInvariants(h.runtime, h.storage)

  const ITERATIONS = 150
  for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
    now()
    const tickets = h.storage.listTickets()
    const running = tickets.filter(ticket => ticket.status === 'running')
    const open = tickets.filter(ticket => ticket.status === 'open')
    const nonTerminal = tickets.filter(ticket => ticket.status === 'open' || ticket.status === 'running')
    const reopenable = tickets.filter(ticket => canReopen(ticket, hasAppliedFollower(ticket.ticketId, tickets)))
    const followTargets = tickets.filter(ticket => ['done', 'failed', 'cancelled', 'blocked'].includes(ticket.status))
    const executors = h.storage.listExecutors().map(executor => ({ executor, sim: simFor(executor.executorId) }))
    const managed = executors.filter(item => !item.executor.archived && item.executor.mode !== 'unfollowed')
    const actions = []
    const add = (name, weight, run) => actions.push({ name, weight, run })

    if (tickets.length < 12 && managed.length > 0) {
      add('create', 10, async () => {
        const candidates = h.storage.listExecutors().filter(executor => !executor.archived && executor.mode !== 'unfollowed')
        const { executor } = { executor: rng.pick(candidates) }
        const follows = followTargets.length > 0 && rng.chance(0.3)
          ? [rng.pick(followTargets).ticketId]
          : []
        const ticketId = nextId('T-fuzz')
        const accessMode = rng.chance(0.3) ? 'read' : 'write'
        await h.runtime.createTicket({
          ticketId,
          goal: `fuzz goal ${ticketId}`,
          driverId: executor.driverId,
          workspaceCwd: executor.cwd,
          preferredExecutorId: executor.executorId,
          accessMode,
          follows,
          at: now(),
        })
        counters.create += 1
      })
    }

    const claimCandidates = running.filter(ticket => {
      const executor = ticket.executorId
      if (!executor) return false
      const sim = simFor(executor)
      const session = sim.getSession(executor)
      return session.inbox.length > 0
    })
    if (claimCandidates.length > 0) {
      add('claim', 14, async () => {
        const ticket = rng.pick(claimCandidates)
        const sim = simFor(ticket.executorId)
        sim.claimNext(ticket.executorId, now())
        counters.claim += 1
      })
    }

    const turnEndCandidates = running.filter(ticket => {
      if (ticket.pendingMessageIds.length > 0) return false
      const sim = simFor(ticket.executorId)
      const session = sim.getSession(ticket.executorId)
      return session.openTurn && !session.interruptInProgress && session.inbox.length === 0
    })
    if (turnEndCandidates.length > 0) {
      add('turn_end', 18, async () => {
        const ticket = rng.pick(turnEndCandidates)
        const sim = simFor(ticket.executorId)
        const executorId = ticket.executorId
        if (ticket.backgroundWorkIds.length === 0 && rng.chance(0.35)) {
          const backgroundIds = [nextId('fuzz-bg')]
          h.judge.verdicts.push({ kind: 'waiting_background', backgroundWorkIds: backgroundIds })
          sim.emitTurnEnd(executorId, {
            finalText: 'fuzz background work started',
            stopReason: 'completed',
            activeBackground: backgroundIds.map(id => ({ id, kind: 'job', label: id })),
            at: now(),
          })
          counters.backgroundStart += 1
        } else {
          const roll = rng.next()
          let stopReason = 'completed'
          let error
          if (roll >= 0.6 && roll < 0.7) stopReason = 'limit'
          else if (roll >= 0.7 && roll < 0.8) stopReason = 'aborted'
          else if (roll >= 0.8 && roll < 0.95) {
            stopReason = 'error'
            error = 'fuzz hard turn error'
          } else if (roll >= 0.95) stopReason = 'interrupted'
          if (stopReason === 'error') h.judge.verdicts.push({ kind: 'failed', error, summary: null })
          sim.emitTurnEnd(executorId, {
            stopReason,
            error,
            finalText: `fuzz final answer ${idCounter}`,
            at: now(),
          })
        }
        counters.turnEnd += 1
      })
    }

    const backgroundCandidates = running.filter(ticket => ticket.backgroundWorkIds.length > 0)
    if (backgroundCandidates.length > 0) {
      add('background_settle', 30, async () => {
        const ticket = rng.pick(backgroundCandidates)
        const sim = simFor(ticket.executorId)
        sim.emitBackgroundSettled(ticket.executorId, {
          settledIds: [...ticket.backgroundWorkIds],
          summary: 'fuzz background settled',
          wokeNextTurn: false,
          at: now(),
        })
        counters.backgroundSettle += 1
      })
    }

    const steerCandidates = running.filter(ticket => isClaimed(ticket) && ticket.executorId !== null)
    if (steerCandidates.length > 0) {
      add('steer_user', 30, async () => {
        const ticket = rng.pick(steerCandidates)
        const sim = simFor(ticket.executorId)
        const needsInterrupt = sim.capabilities.supportsMidTurnSteer === false
        const result = await h.runtime.steerTicket({
          ticketId: ticket.ticketId,
          message: 'fuzz user steer',
          interruptAndContinue: needsInterrupt ? true : undefined,
        })
        if (result.ok) {
          counters.steerUser += 1
          if (needsInterrupt) {
            await sim.completeInterruptSteer(ticket.executorId, {
              finalText: 'fuzz interrupt continuation',
              at: now(),
            })
          }
        }
      })
      add('steer_assist', 20, async () => {
        const ticket = rng.pick(steerCandidates)
        const result = await h.runtime.steerTicket({
          ticketId: ticket.ticketId,
          message: 'fuzz non-binding context',
          kind: 'context_assist',
          activeTurnWakeTicketIds: new Set([ticket.ticketId]),
        })
        if (result.ok) counters.steerAssist += 1
      })
    }

    if (open.length > 0) {
      add('update_open', 20, async () => {
        const ticket = rng.pick(open)
        await h.runtime.submitTicketBatch({
          ticketActions: [{ type: 'update', ticketId: ticket.ticketId, patch: { goal: `fuzz updated ${idCounter}` } }],
        })
        counters.updateOpen += 1
      })
    }
    if (reopenable.length > 0) {
      add('reopen', 4, async () => {
        const ticket = rng.pick(reopenable)
        await h.runtime.submitTicketBatch({
          ticketActions: [{ type: 'reopen', ticketId: ticket.ticketId, retryNote: 'fuzz reopen' }],
        })
        counters.reopen += 1
      })
    }
    if (nonTerminal.length > 0) {
      add('stop_pause', 3, async () => {
        const ticket = rng.pick(nonTerminal)
        await h.runtime.stopTickets({ mode: 'pause', scope: 'ticket', ticketIds: [ticket.ticketId] })
        counters.stopPause += 1
      })
      add('stop_cancel', 2, async () => {
        const ticket = rng.pick(nonTerminal)
        await h.runtime.stopTickets({ mode: 'cancel', scope: 'ticket', ticketIds: [ticket.ticketId] })
        counters.stopCancel += 1
      })
    }

    const enrolled = executors.filter(item => item.executor.mode !== 'unfollowed')
    if (enrolled.length > 0) {
      add('unfollow', 2, async () => {
        const executor = rng.pick(enrolled).executor
        await h.runtime.applyScopeUnfollow(executor.executorId)
        counters.unfollow += 1
      })
    }
    const unfollowed = executors.filter(item => item.executor.mode === 'unfollowed')
    if (unfollowed.length > 0) {
      add('reenroll', 2, async () => {
        const executor = rng.pick(unfollowed).executor
        h.storage.setExecutorMode(executor.executorId, 'dispatch', now())
        counters.reenroll += 1
      })
    }

    if (running.length > 0) {
      add('human_steer', 5, async () => {
        const ticket = rng.pick(running)
        const sim = simFor(ticket.executorId)
        sim.enqueueHuman(ticket.executorId, nextId('fuzz-human'), 'fuzz human steer', now())
        counters.humanSteer += 1
      })
    }

    const quietExecutors = executors.filter(item =>
      item.executor.mode !== 'unfollowed'
      && !running.some(ticket => ticket.executorId === item.executor.executorId)
    )
    if (quietExecutors.length > 0) {
      add('short_reply', 4, async () => {
        const target = rng.pick(quietExecutors)
        const sim = target.sim
        if (rng.chance(0.45)) {
          const goal = `fuzz observed ${nextId('obs')}`
          h.judge.observedResults.push({ kind: 'new_task', goal, accessMode: 'write' })
          sim.enqueueHuman(target.executor.executorId, nextId('fuzz-observed'), goal, now())
          counters.observedTask += 1
        } else {
          sim.enqueueHuman(target.executor.executorId, nextId('fuzz-short'), '好', now())
        }
        counters.shortReply += 1
      })
    }

    const interactionCandidates = executors.filter(item => h.runtime.liveDecision.isBridgeActive(item.executor.executorId))
    if (interactionCandidates.length > 0) {
      add('interaction', 4, async () => {
        const target = rng.pick(interactionCandidates)
        const requestId = nextId('fuzz-req')
        const kind = rng.chance(0.5) ? 'approval' : 'question'
        const request = kind === 'approval'
          ? { requestId, executorId: target.executor.executorId, kind: 'approval', toolName: 'bash', signal: new AbortController().signal }
          : { requestId, executorId: target.executor.executorId, kind: 'question', intent: 'question', questions: [{ question: 'fuzz?' }], signal: new AbortController().signal }
        const pending = h.runtime.onInteraction(request)
        const resolution = kind === 'approval'
          ? (rng.chance(0.5) ? { kind: 'allow_once' } : { kind: 'reject', note: 'fuzz note' })
          : (rng.chance(0.5) ? { kind: 'answer', answers: 'fuzz answer' } : { kind: 'cancelled' })
        await h.runtime.respondInteraction(requestId, resolution)
        await pending
        counters.interaction += 1
      })
    }

    if (enrolled.length > 0) {
      add('ask_timeout', 2, async () => {
        const target = rng.pick(enrolled)
        const controller = new AbortController()
        const callId = nextId('fuzz-cont')
        controller.abort({ kind: 'ask_timed_out', callId })
        await h.runtime.onInteraction({
          requestId: nextId('fuzz-ask'),
          executorId: target.executor.executorId,
          kind: 'question',
          intent: 'question',
          questions: [{ question: 'timed out?' }],
          timeout: { mode: 'continue_in_background', callId },
          signal: controller.signal,
        })
        counters.askTimeout += 1
      })
      add('meta_changed', 2, async () => {
        const target = rng.pick(enrolled)
        target.sim.emitMetaChanged(target.executor.executorId, { title: `fuzz title ${nextId('title')}` }, { at: now() })
        counters.meta += 1
      })
      add('anomaly', 3, async () => {
        const target = rng.pick(enrolled)
        target.sim.emitAnomaly(target.executor.executorId, 'idle_without_turn_end', now())
        counters.anomaly += 1
      })
    }

    add('reconcile', 3, async () => {
      await h.runtime.reconcileOnBoot()
      counters.reconcile += 1
    })

    const pickAction = () => {
      const totalWeight = actions.reduce((sum, action) => sum + action.weight, 0)
      assert.ok(totalWeight > 0)
      let roll = rng.next() * totalWeight
      for (const action of actions) {
        roll -= action.weight
        if (roll <= 0) return action
      }
      return actions[actions.length - 1]
    }

    const first = pickAction()
    const runFirst = first.run()
    // 35% of steps launch a second concurrent action BEFORE draining to exercise activeVerdicts/observedSlot/drainDeferred interleaving.
    if (rng.chance(0.35) && actions.length > 1) {
      const second = pickAction()
      if (second.name !== 'update_open' && second.name !== 'reopen') {
        await Promise.all([runFirst, second.run().catch(() => {})])
      } else {
        await runFirst
      }
    } else {
      await runFirst
    }

    // Check mid-flight invariants before draining, then quiescent invariants after draining.
    assertSystemInvariants(h.runtime, h.storage)
    if (rng.chance(0.75) || iteration === ITERATIONS - 1) {
      await h.runtime.drain()
      assertSystemInvariants(h.runtime, h.storage, { quiescent: true })
    }
    if (iteration % 20 === 0) h.runtime.clearTurnScopedSets()
  }

  // Drain all remaining work, then finish all non-blocked tickets deterministically (without masking stranded queues).
  await h.runtime.drain()
  assertSystemInvariants(h.runtime, h.storage, { quiescent: true })
  for (let round = 0; round < 300; round += 1) {
    let progressed = false
    for (const ticket of h.storage.listOpenTicketsWithoutExecutor()) {
      await h.runtime.engine.tryAutoDispatch(ticket.ticketId)
      progressed = true
    }
    for (const executor of h.storage.listExecutors()) {
      const sim = simFor(executor.executorId)
      const runningTicket = h.storage.listRunningTicketsForExecutor(executor.executorId)[0]
      if (runningTicket) {
        const session = sim.getSession(executor.executorId)
        if (session.inbox.length > 0) {
          sim.claimNext(executor.executorId, now())
          progressed = true
        } else if (runningTicket.backgroundWorkIds.length > 0) {
          sim.emitBackgroundSettled(executor.executorId, {
            settledIds: [...runningTicket.backgroundWorkIds],
            summary: 'fuzz final background settled',
            wokeNextTurn: false,
            at: now(),
          })
          progressed = true
        } else if (runningTicket.pendingMessageIds.length > 0) {
          const pendingId = runningTicket.pendingMessageIds[0]
          sim.emitInputDiscarded(executor.executorId, pendingId, 'fuzz final dedupe', now())
          progressed = true
        } else if (isClaimed(runningTicket) || session.openTurn) {
          sim.emitTurnEnd(executor.executorId, {
            stopReason: 'completed',
            finalText: 'fuzz final convergence',
            at: now(),
          })
          progressed = true
        } else {
          await h.runtime.reconcileDriver(executor.driverId)
          progressed = true
        }
      }
    }
    await h.runtime.drain()
    assertSystemInvariants(h.runtime, h.storage, { quiescent: true })
    if (!progressed) break
  }

  await h.runtime.drain()
  assertSystemInvariants(h.runtime, h.storage, { quiescent: true })
  const leftover = h.storage.listTickets().filter(ticket => ticket.status === 'open' || ticket.status === 'running')
  assert.deepEqual(leftover.map(ticket => ({ id: ticket.ticketId, status: ticket.status })), [], 'fuzz must converge every non-blocked ticket')
  assert.equal(h.judge.verdicts.length, 0, 'fuzz must not leave queued verdicts')
  assert.ok(counters.create > 0)
  assert.ok(counters.claim > 0)
  assert.ok(counters.turnEnd > 0)
  if (SEED === 0x51a7c0de) {
    assert.ok(counters.steerUser > 0)
    assert.ok(counters.stopPause > 0)
    assert.ok(counters.stopCancel > 0)
    assert.ok(counters.unfollow > 0)
    assert.ok(counters.reenroll > 0)
    assert.ok(counters.humanSteer > 0)
    assert.ok(counters.observedTask > 0)
    assert.ok(counters.interaction > 0)
    assert.ok(counters.askTimeout > 0)
    assert.ok(counters.backgroundStart > 0)
    assert.ok(counters.backgroundSettle > 0)
    assert.ok(counters.reconcile > 0)
  }
  console.log('fuzz passed with fixed seed:', SEED, JSON.stringify(counters))
} finally {
  h.cleanup()
}
