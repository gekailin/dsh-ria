import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CoreRuntime,
  ExecutorRegistry,
  canReopen,
  createDefaultStateConfig,
  hasAppliedFollower,
  isClaimed,
} from '../../dist/index.js'
import {
  FakeHostSchedulePort,
  FakeJudgePort,
  ManualClock,
  RecordingChatOutboundPort,
} from '../support/fake-ports.ts'
import { SimExecutorDriver } from '../support/sim-driver.ts'
import {
  AdversarialChatPort,
  AdversarialDriverProxy,
  AdversarialJudgePort,
  AsyncFaultScheduler,
  SeededRng,
  yieldMicrotasks,
} from '../support/dst-scheduler.ts'
import { assertCausalTimeline, assertSystemInvariants, attachNotificationTimeline } from '../support/oracle.ts'

// Include pinned regression seeds that previously uncovered real concurrency/liveness bugs
// (14: waiting Follow queue stranded behind a settled upstream, 24582: replaySince window
// overlap, 10018: posthoc queue wakeup, 10037: WAL stop race, 20014: active follow upstream).
const DEFAULT_SEEDS = [0x1001, 0x2002, 0x3003, 0x4004, 0x5005, 14, 24582, 10018, 10037, 20014]

function parseSeeds() {
  if (process.env.DST_SEED) return [Number(process.env.DST_SEED) >>> 0]
  if (process.env.DST_SEEDS) {
    return process.env.DST_SEEDS.split(',').map(s => Number(s.trim()) >>> 0).filter(n => Number.isFinite(n))
  }
  return DEFAULT_SEEDS
}

async function runDstSeed(seed) {
  const rng = new SeededRng(seed)
  const root = mkdtempSync(join(tmpdir(), `dsh-ria-dst-${seed}-`))
  const clock = new ManualClock(10_000)
  const schedule = new FakeHostSchedulePort()
  const settings = { ...createDefaultStateConfig().settings, contextAssist: true }

  // Persistent simulated external drivers that survive CoreRuntime process crashes/reboots.
  const rawDsh = new SimExecutorDriver({ driverId: 'dsh' })
  const rawAcp = new SimExecutorDriver({
    driverId: 'acp:dst',
    capabilities: { supportsMidTurnSteer: false, supportsImages: false, supportsReadOnlyInspector: false },
  })

  const cwds = {
    w1: '/tmp/dst-w1',
    w2: '/tmp/dst-w2',
    wAcp: '/tmp/dst-acp',
  }

  rawDsh.addSession({ executorId: 'E-dsh-1', title: 'DSH Primary', cwd: cwds.w1, sandboxMode: 'workspace-write' })
  rawDsh.addSession({ executorId: 'E-dsh-2', title: 'DSH Secondary', cwd: cwds.w1, sandboxMode: 'workspace-write' })
  rawDsh.addSession({ executorId: 'E-dsh-ro', title: 'DSH ReadOnly', cwd: cwds.w2, sandboxMode: 'read-only' })
  rawDsh.addSession({ executorId: 'E-dsh-obs', title: 'DSH Observe', cwd: cwds.w2, sandboxMode: 'workspace-write' })
  rawAcp.addSession({ executorId: 'acp:dst:E-1', title: 'ACP Worker', cwd: cwds.wAcp, sandboxMode: 'workspace-write' })

  const cursorTracker = new Map()
  const seenDoneIds = new Set()
  const unreachable = new Set()
  const ignoreUnfiredPlanIds = new Set()
  let bootNo = 0
  let seqTicketId = 0
  let seqPlanId = 0

  let scheduler
  let rawJudge
  let advJudge
  let rawChat
  let advChat
  let timeline
  let registry
  let runtime
  let active = true

  function tick() {
    clock.advance(1 + rng.int(4))
    return clock.now()
  }

  function bootRuntime(initialSeed = false) {
    bootNo += 1
    active = true
    scheduler = new AsyncFaultScheduler(rng)
    rawJudge = new FakeJudgePort()
    rawJudge.verdictHandler = async input => {
      const queued = rawJudge.verdicts.shift()
      if (queued) return queued
      const roll = rng.int(100)
      if (roll < 42) return { kind: 'done', summary: `done:${input.ticket.ticketId}` }
      if (roll < 64) return { kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'need details' }
      if (roll < 78) return { kind: 'failed', error: 'dst test failure', summary: 'dst test failure' }
      if (roll < 88 && input.snapshot.activeBackground.length > 0 && input.allowWaitingBackground !== false) {
        return { kind: 'waiting_background', backgroundWorkIds: input.snapshot.activeBackground.map(b => b.id), summary: 'wait bg' }
      }
      if (roll < 95) return { kind: 'request_references', cognitionIds: ['C-dst-1'], summary: 'need ref' }
      return { kind: 'unrelated' }
    }
    rawJudge.observedHandler = async input => {
      const queued = rawJudge.observedResults.shift()
      if (queued) return queued
      const roll = rng.int(100)
      if (roll < 35 && input.blockedTickets.length > 0) {
        return { kind: 'resume_existing', ticketId: rng.pick(input.blockedTickets).ticketId }
      }
      if (roll < 70) {
        return { kind: 'new_task', goal: `obs-task-${++seqTicketId}`, accessMode: rng.chance(0.5) ? 'write' : 'read' }
      }
      return { kind: 'ignore' }
    }
    rawJudge.approvalHandler = async () => {
      const roll = rng.int(100)
      if (roll < 45) return { decision: 'allow_once', reason: 'safe' }
      if (roll < 80) return { decision: 'ask_human', reason: 'confirm' }
      return { decision: 'hard_deny', reason: 'forbidden' }
    }
    rawJudge.questionHandler = async input => {
      if (input.allowedCognitions.length > 0 && rng.chance(0.5)) {
        return { kind: 'reference_request', cognitionIds: [input.allowedCognitions[0].cognitionId], reason: 'ref' }
      }
      return { kind: 'ask_human', reason: 'human' }
    }
    rawJudge.p6Handler = async input => {
      if (input.candidates.length > 0 && rng.chance(0.7)) {
        return { kind: 'dispatch', executorId: rng.pick(input.candidates).executorId }
      }
      return { kind: 'ask', reason: 'ask user' }
    }

    advJudge = new AdversarialJudgePort(rawJudge, {
      scheduler,
      rng,
      corruptRate: 0.16,
      throwRate: 0.05,
    })
    rawChat = new RecordingChatOutboundPort()
    timeline = attachNotificationTimeline(rawChat)
    advChat = new AdversarialChatPort(rawChat, {
      scheduler,
      rng,
      errorRate: 0.04,
      onReentrantUserMessage: async msg => {
        if (!active || !runtime) return
        // Re-entrantly deliver a same-executor metadata event while Chat IO is running.
        await runtime.onExecutorEvent({
          type: 'meta_changed',
          executorId: msg.executorId,
          patch: { title: `Reentrant-${clock.now()}` },
          at: tick(),
        }).catch(() => {})
      },
    })

    registry = new ExecutorRegistry()
    registry.registerDriver(new AdversarialDriverProxy(rawDsh, scheduler))
    registry.registerDriver(new AdversarialDriverProxy(rawAcp, scheduler))

    runtime = new CoreRuntime({
      riaRoot: root,
      registry,
      judge: advJudge,
      chat: advChat,
      schedule,
      clock,
      bootId: `dst-boot-${bootNo}`,
      settings,
    })

    if (initialSeed) {
      const now = tick()
      runtime.storage.commitTicketBatch({
        newWorkspaces: [
          { workspaceId: 'ws-1', driverId: 'dsh', cwd: cwds.w1, name: 'W1', kind: 'project', profile: null, createdAt: now, updatedAt: now },
          { workspaceId: 'ws-2', driverId: 'dsh', cwd: cwds.w2, name: 'W2', kind: 'project', profile: null, createdAt: now, updatedAt: now },
          { workspaceId: 'ws-acp', driverId: 'acp:dst', cwd: cwds.wAcp, name: 'WACP', kind: 'project', profile: null, createdAt: now, updatedAt: now },
        ],
        observeExecutors: [
          { executorId: 'E-dsh-1', driverId: 'dsh', title: 'DSH Primary', cwd: cwds.w1, mode: 'dispatch', sandboxMode: 'workspace-write', permissionPreset: null, createdBy: 'user', posTags: [], negTags: [], tags: [], profiledAt: null, lastObservedSeq: 0, model: null, archived: false, createdAt: now, updatedAt: now },
          { executorId: 'E-dsh-2', driverId: 'dsh', title: 'DSH Secondary', cwd: cwds.w1, mode: 'dispatch', sandboxMode: 'workspace-write', permissionPreset: null, createdBy: 'user', posTags: [], negTags: [], tags: [], profiledAt: null, lastObservedSeq: 0, model: null, archived: false, createdAt: now, updatedAt: now },
          { executorId: 'E-dsh-ro', driverId: 'dsh', title: 'DSH ReadOnly', cwd: cwds.w2, mode: 'dispatch', sandboxMode: 'read-only', permissionPreset: null, createdBy: 'user', posTags: [], negTags: [], tags: [], profiledAt: null, lastObservedSeq: 0, model: null, archived: false, createdAt: now, updatedAt: now },
          { executorId: 'E-dsh-obs', driverId: 'dsh', title: 'DSH Observe', cwd: cwds.w2, mode: 'observe', sandboxMode: 'workspace-write', permissionPreset: null, createdBy: 'user', posTags: [], negTags: [], tags: [], profiledAt: null, lastObservedSeq: 0, model: null, archived: false, createdAt: now, updatedAt: now },
          { executorId: 'acp:dst:E-1', driverId: 'acp:dst', title: 'ACP Worker', cwd: cwds.wAcp, mode: 'dispatch', sandboxMode: 'workspace-write', permissionPreset: null, createdBy: 'user', posTags: [], negTags: [], tags: [], profiledAt: null, lastObservedSeq: 0, model: null, archived: false, createdAt: now, updatedAt: now },
        ],
      })
      runtime.storage.commitCognitionBatch({
        cognitionEvents: [{
          cognitionId: 'C-dst-1',
          type: 'cognition.created',
          payload: {
            scope: `project:${cwds.w1}`,
            kind: 'fact',
            title: 'DST Ref',
            body: 'Reference body for DST verification.',
            source: 'user',
            status: 'active',
          },
          source: 'user',
          reason: 'dst seed',
          at: now,
        }],
      })
    }
  }

  function simFor(executorId) {
    return executorId.startsWith('acp:dst:') ? rawAcp : rawDsh
  }

  async function settleToQuiescence() {
    for (let round = 0; round < 10; round += 1) {
      await scheduler.flushAll()
      await runtime.drain()
      if (scheduler.pendingCount === 0) break
    }
    assertCausalTimeline(timeline)
    assertSystemInvariants(runtime, runtime.storage, {
      quiescent: true,
      unreachableExecutorIds: unreachable,
      cursorTracker,
      seenDoneIds,
      timeline,
      ignoreUnfiredPlanIds,
    })
  }

  const metrics = {
    ops: 0,
    crashes: 0,
    walInjected: 0,
    corruptedJudge: 0,
    thrownJudge: 0,
    reentrantChat: 0,
    gatedAsync: 0,
    releasedAsync: 0,
  }

  async function crashAndReboot() {
    metrics.crashes += 1
    // Optionally inject a realistic mid-WAL crash artifact right before killing the runtime.
    const liveExecutors = runtime.storage.listExecutors().filter(e => !e.archived && e.driverId === 'dsh' && !unreachable.has(e.executorId))
    if (liveExecutors.length > 0 && rng.chance(0.7)) {
      const targetExec = rng.pick(liveExecutors)
      const hasRunning = runtime.storage.listRunningTicketsForExecutor(targetExec.executorId).length > 0
      const hasPending = runtime.storage.listPendingDispatchesByExecutor(targetExec.executorId).length > 0
      if (!hasRunning && !hasPending) {
        const walTicketId = `T-wal-${bootNo}-${++seqTicketId}`
        const accessMode = rng.chance(0.5) ? 'write' : 'read'
        const now = tick()
        runtime.storage.commitTicketBatch({
          tickets: [{
            ticketId: walTicketId,
            goal: 'wal crash test',
            driverId: 'dsh',
            workspaceCwd: targetExec.cwd,
            accessMode,
            at: now,
          }],
        })
        const msgId = `M-wal-${seqTicketId}`
        const variant = rng.int(3)
        if (variant === 0) {
          // Variant 0: message reached inbox before crash, DB commit lost.
          await rawDsh.dispatch(targetExec.executorId, { messageId: msgId, text: 'wal brief' })
        } else if (variant === 1) {
          // Variant 1: message reached inbox AND was committed in log before crash.
          await rawDsh.dispatch(targetExec.executorId, { messageId: msgId, text: 'wal brief' })
          rawDsh.claimNext(targetExec.executorId, tick())
        }
        // Variant 2: crash BEFORE inbox delivery (message lost from both inbox and log).
        runtime.storage.putPendingDispatch({
          ticketId: walTicketId,
          executorId: targetExec.executorId,
          dispatchMessageId: msgId,
          payloadJson: JSON.stringify({
            executorId: targetExec.executorId,
            dispatchMessageId: msgId,
            trigger: 'ria',
            pendingMessageIds: variant === 1 ? [] : [msgId],
            ...(variant === 1 ? { claimedAt: now, claimedSeq: rawDsh.getSession(targetExec.executorId)?.seq ?? 1 } : {}),
          }),
          commitSeq: null,
          dispatchedAt: now,
        })
        // Occasionally simulate post-crash sandbox drift on the target executor!
        if (variant === 0 && accessMode === 'write' && rng.chance(0.4)) {
          runtime.storage.applyExecutorMetaPatch(targetExec.executorId, { sandboxMode: 'read-only' }, tick())
          rawDsh.getSession(targetExec.executorId).sandboxMode = 'read-only'
        }
        metrics.walInjected += 1
      }
    }

    // Record counters from dying runtime before tearing down.
    metrics.corruptedJudge += advJudge.faults.corrupted
    metrics.thrownJudge += advJudge.faults.thrown
    metrics.reentrantChat += advChat.stats.reentrant
    metrics.gatedAsync += scheduler.stats.gated
    metrics.releasedAsync += scheduler.stats.released

    // Simulate abrupt process termination: detach listeners & close DB immediately while gates are still pending.
    active = false
    const oldScheduler = scheduler
    const oldRuntime = runtime
    oldRuntime.dispose()
    oldScheduler.releaseAllImmediately()
    await yieldMicrotasks(6)

    // Boot fresh runtime on the exact same riaRoot and SimExecutorDriver state.
    bootRuntime(false)
    // Mark any plans whose trigger was already satisfied while dead? No — reconcilePlansOnBoot must fire them!
    scheduler.setPaused(false)
    await runtime.reconcileOnBoot()
    await settleToQuiescence()
  }

  const inflight = []
  const openInteractions = []
  function fire(promise) {
    const tracked = Promise.resolve(promise).catch(() => {})
    inflight.push(tracked)
  }

  async function resolveOpenInteractions() {
    for (const item of openInteractions.splice(0, openInteractions.length)) {
      const res = await runtime.respondInteraction(
        item.reqId,
        item.kind === 'approval' ? { kind: 'approval', decision: 'allow_once' } : { kind: 'question', answers: { q1: 'yes' } },
        'chat',
      ).catch(() => ({ ok: false }))
      if (!res?.ok && !item.ac.signal.aborted) {
        item.ac.abort(item.kind === 'question' ? { kind: 'ask_timed_out', callId: item.callId } : 'timeout')
      }
    }
  }

  try {
    bootRuntime(true)
    const totalSteps = 90
    const crashSteps = new Set([30, 62])

    for (let step = 1; step <= totalSteps; step += 1) {
      if (crashSteps.has(step)) {
        // Let any in-flight tasks launch so crash hits mid-flight, then reboot!
        await yieldMicrotasks(3)
        openInteractions.length = 0
        await crashAndReboot()
        inflight.length = 0
        continue
      }

      scheduler.setPaused(true)
      metrics.ops += 1

      const allTickets = runtime.storage.listTickets()
      const executors = runtime.storage.listExecutors()
      const liveExecutors = executors.filter(e => !e.archived)
      const runningTickets = allTickets.filter(t => t.status === 'running')
      const openTickets = allTickets.filter(t => t.status === 'open')
      const blockedTickets = allTickets.filter(t => t.status === 'blocked')
      const reopenable = allTickets.filter(t => canReopen(t, hasAppliedFollower(t.ticketId, allTickets)))
      const op = rng.int(18)

      if (op <= 2) {
        // Create ticket (normal, follow, or adversarial incompatible target).
        const targetExec = rng.pick(liveExecutors)
        const id = `T-dst-${++seqTicketId}`
        const isAdversarial = rng.chance(0.15)
        const driverId = isAdversarial ? (targetExec.driverId === 'dsh' ? 'acp:dst' : 'dsh') : targetExec.driverId
        const accessMode = targetExec.sandboxMode === 'read-only' && !isAdversarial ? 'read' : (rng.chance(0.55) ? 'write' : 'read')
        const followCandidates = allTickets.filter(t => t.status === 'blocked' || t.status === 'failed' || t.status === 'done')
        const follows = followCandidates.length > 0 && rng.chance(0.25) ? [rng.pick(followCandidates).ticketId] : []
        const attachments = rng.chance(0.12) ? [{ path: '/tmp/dst.png', mime: 'image/png', name: 'dst.png' }] : []
        fire(runtime.createTicket({
          ticketId: id,
          goal: `dst task ${id}`,
          driverId,
          workspaceCwd: targetExec.cwd,
          accessMode,
          preferredExecutorId: rng.chance(0.8) ? targetExec.executorId : null,
          follows,
          attachments,
          at: tick(),
        }))
      } else if (op === 3) {
        // Multi-action atomic batch: update + cancel or cancel + create replacement on same executor.
        const cancellable = [...runningTickets, ...openTickets, ...blockedTickets]
        if (cancellable.length > 0) {
          const old = rng.pick(cancellable)
          const replacementId = `T-rep-${++seqTicketId}`
          const actions = old.status === 'open' || old.status === 'blocked'
            ? [
                { type: 'update', ticketId: old.ticketId, patch: { goal: `updated-${step}` } },
                { type: 'cancel', ticketId: old.ticketId, reason: 'batch_replaced' },
              ]
            : [{ type: 'cancel', ticketId: old.ticketId, reason: 'batch_replaced' }]
          fire(runtime.submitTicketBatch({
            tickets: [{
              ticketId: replacementId,
              goal: `replacement for ${old.ticketId}`,
              driverId: old.driverId,
              workspaceCwd: old.workspaceCwd,
              accessMode: old.accessMode,
              preferredExecutorId: old.executorId ?? old.preferredExecutorId,
              at: tick(),
            }],
            ticketActions: actions,
            expectedVersions: { [old.ticketId]: old.version },
          }))
        }
      } else if (op === 4 || op === 5) {
        // Claim next inbox message on a DSH session.
        const dshExecs = liveExecutors.filter(e => e.driverId === 'dsh')
        if (dshExecs.length > 0) {
          const exec = rng.pick(dshExecs)
          rawDsh.claimNext(exec.executorId, tick())
        }
      } else if (op === 6 || op === 7) {
        // Emit turn_end on a session.
        const target = runningTickets.length > 0 && rng.chance(0.75)
          ? rng.pick(runningTickets).executorId
          : rng.pick(liveExecutors).executorId
        if (target) {
          const sim = simFor(target)
          const reasons = ['completed', 'completed', 'completed', 'aborted', 'interrupted', 'error', 'limit']
          const stopReason = rng.pick(reasons)
          const activeBackground = stopReason === 'completed' && rng.chance(0.25)
            ? [{ id: `bg-${step}`, kind: 'job', label: 'bg task' }]
            : []
          sim.emitTurnEnd(target, {
            stopReason,
            finalText: `dst reply ${step}`,
            error: stopReason === 'error' ? '503 temporary rate limit' : undefined,
            activeBackground,
            at: tick(),
          })
        }
      } else if (op === 8) {
        // Emit background_settled if any session has activeBackground.
        for (const exec of liveExecutors) {
          const sim = simFor(exec.executorId)
          const sess = sim.getSession(exec.executorId)
          if (sess && sess.activeBackground.length > 0) {
            sim.emitBackgroundSettled(exec.executorId, {
              settledIds: [sess.activeBackground[0].id],
              summary: 'bg done',
              wokeNextTurn: rng.chance(0.4),
              at: tick(),
            })
            break
          }
        }
      } else if (op === 9) {
        // Steer running ticket (user, context_assist, or ACP interrupt_and_continue).
        if (runningTickets.length > 0) {
          const t = rng.pick(runningTickets)
          const isAcp = t.driverId.startsWith('acp:')
          if (isAcp) {
            fire(runtime.steerTicket({ ticketId: t.ticketId, message: `acp steer ${step}`, interruptAndContinue: rng.chance(0.6) }))
          } else if (rng.chance(0.35)) {
            fire(runtime.steerTicket({
              ticketId: t.ticketId,
              message: `assist ${step}`,
              kind: 'context_assist',
              activeTurnWakeTicketIds: new Set([t.ticketId]),
            }))
          } else {
            fire(runtime.steerTicket({ ticketId: t.ticketId, message: `user steer ${step}` }))
          }
        }
      } else if (op === 10) {
        // Human direct input on observe or dispatch session (exercises ObservedSlot & human steer).
        const dshExecs = liveExecutors.filter(e => e.driverId === 'dsh')
        if (dshExecs.length > 0) {
          const exec = rng.pick(dshExecs)
          const text = rng.chance(0.3) ? 'ok' : `please investigate module ${step} thoroughly`
          rawDsh.enqueueHuman(exec.executorId, `H-${step}`, text, tick())
        }
      } else if (op === 11) {
        // Concurrent interaction burst (approval / question + continued timeout).
        const target = runningTickets.length > 0 ? rng.pick(runningTickets).executorId : rng.pick(liveExecutors).executorId
        if (target) {
          const sim = simFor(target)
          const kind = rng.chance(0.5) ? 'approval' : 'question'
          const reqId = `req-${bootNo}-${step}`
          const callId = `call-${bootNo}-${step}`
          const ac = new AbortController()
          const p = sim.emitInteraction({
            executorId: target,
            kind,
            requestId: reqId,
            request: kind === 'approval'
              ? { toolName: 'bash', command: 'ls' }
              : { callId, questions: [{ id: 'q1', question: 'Which ref?' }] },
            signal: ac.signal,
            timeout: kind === 'question' ? { mode: 'continue_in_background', ms: 1000 } : { mode: 'fail_closed', ms: 1000 },
          })
          fire(p)
          openInteractions.push({ reqId, callId, ac, kind })
          await yieldMicrotasks(2)
          if (rng.chance(0.5)) {
            fire(runtime.respondInteraction(
              reqId,
              kind === 'approval' ? { kind: 'approval', decision: 'allow_once' } : { kind: 'question', answers: { q1: 'yes' } },
              'chat',
            ))
          } else {
            ac.abort(kind === 'question' ? { kind: 'ask_timed_out', callId } : 'timeout')
          }
        }
      } else if (op === 12) {
        // Answer pending continued question via Chat API or native continued_reply event.
        const continued = runtime.storage.listContinuedQuestions()
        if (continued.length > 0) {
          const row = rng.pick(continued)
          if (rng.chance(0.5)) {
            fire(runtime.answerContinuedQuestion(row.callId, { q1: 'answered via chat' }))
          } else if (row.executorId && !row.executorId.startsWith('acp:')) {
            fire(runtime.onExecutorEvent({
              type: 'input_committed',
              executorId: row.executorId,
              seq: (rawDsh.getSession(row.executorId)?.seq ?? 0) + 100 + step,
              origin: 'continued_reply',
              callId: row.callId,
              text: 'answered natively',
              at: tick(),
            }))
          }
        }
      } else if (op === 13) {
        // Stop (pause or cancel), occasionally calling runtime.engine.stopTickets directly!
        const mode = rng.chance(0.5) ? 'pause' : 'cancel'
        const target = allTickets.length > 0 ? rng.pick(allTickets) : null
        if (target) {
          const call = rng.chance(0.35)
            ? runtime.engine.stopTickets({ mode, scope: 'ticket', ticketIds: [target.ticketId], reason: `dst-${mode}` })
            : runtime.stopTickets({ mode, scope: 'ticket', ticketIds: [target.ticketId], reason: `dst-${mode}` })
          fire(call)
        }
      } else if (op === 14) {
        // Unfollow / re-enroll toggle.
        const exec = rng.pick(liveExecutors)
        if (exec.mode === 'unfollowed') {
          runtime.storage.setExecutorMode(exec.executorId, exec.executorId === 'E-dsh-obs' ? 'observe' : 'dispatch', tick())
        } else {
          fire(runtime.applyScopeUnfollow(exec.executorId))
        }
      } else if (op === 15) {
        // Meta drift (title / sandboxMode / unreachable toggle) or anomaly.
        const exec = rng.pick(liveExecutors)
        const sim = simFor(exec.executorId)
        const kind = rng.int(4)
        if (kind === 0) {
          sim.emitMetaChanged(exec.executorId, { title: `Title-${step}` }, { at: tick() })
        } else if (kind === 1 && exec.executorId === 'E-dsh-2') {
          const nextMode = exec.sandboxMode === 'read-only' ? 'workspace-write' : 'read-only'
          sim.emitMetaChanged(exec.executorId, { sandboxMode: nextMode }, { at: tick() })
        } else if (kind === 2 && exec.driverId === 'dsh') {
          if (unreachable.has(exec.executorId)) {
            unreachable.delete(exec.executorId)
            sim.setUnreachable(exec.executorId, false)
            fire(runtime.engine.wakeExecutorQueue(exec.executorId))
          } else {
            unreachable.add(exec.executorId)
            sim.setUnreachable(exec.executorId, true)
            sim.emitAnomaly(exec.executorId, 'unreachable', tick())
          }
        } else {
          sim.emitAnomaly(exec.executorId, 'error', tick())
        }
      } else if (op === 16) {
        // Discard a pending message from a DSH session inbox or reopen a terminal ticket.
        if (reopenable.length > 0 && rng.chance(0.55)) {
          const t = rng.pick(reopenable)
          fire(runtime.submitTicketBatch({
            ticketActions: [{ type: 'reopen', ticketId: t.ticketId, retryNote: `dst-reopen-${step}` }],
          }))
        } else {
          const dshRunning = runningTickets.filter(t => t.driverId === 'dsh' && t.executorId && t.pendingMessageIds.length > 0)
          if (dshRunning.length > 0) {
            const t = rng.pick(dshRunning)
            rawDsh.emitInputDiscarded(t.executorId, t.pendingMessageIds[0], 'dst_discard', tick())
          }
        }
      } else if (op === 17) {
        // Register an active on_tickets plan watch on currently active tickets (verifies plan liveness!).
        const activeTickets = allTickets.filter(t => t.status === 'open' || t.status === 'running' || t.status === 'blocked')
        if (activeTickets.length > 0) {
          const watched = [rng.pick(activeTickets).ticketId]
          const planId = `P-dst-${++seqPlanId}`
          const now = tick()
          runtime.storage.insertPlan({
            planId,
            title: `DST Plan ${planId}`,
            notes: 'verify liveness',
            status: 'active',
            statusReason: null,
            trigger: {
              kind: 'on_tickets',
              ticketIds: watched,
              mode: rng.chance(0.5) ? 'all' : 'any',
              match: rng.chance(0.5) ? 'done' : 'terminal',
              firedAt: null,
            },
            createdAt: now,
            updatedAt: now,
          })
        }
      }

      // Advance deterministic out-of-order scheduler by 1-4 random async gates!
      await yieldMicrotasks(3)
      await scheduler.stepMany(1 + rng.int(4))

      // Mid-flight safety invariants MUST hold at EVERY single interleaving point!
      assertSystemInvariants(runtime, runtime.storage, {
        quiescent: false,
        unreachableExecutorIds: unreachable,
        cursorTracker,
        seenDoneIds,
        timeline,
      })

      // Periodically flush all pending async gates and verify full quiescent safety + liveness!
      if (step % 15 === 0) {
        scheduler.setPaused(false)
        await scheduler.flushAll()
        await resolveOpenInteractions()
        await scheduler.flushAll()
        await Promise.allSettled(inflight.splice(0, inflight.length))
        await settleToQuiescence()
      }
    }

    // Final cleanup: reconnect unreachable executors, flush all gates, verify quiescent invariants + causal order.
    scheduler.setPaused(false)
    for (const execId of [...unreachable]) {
      unreachable.delete(execId)
      simFor(execId).setUnreachable(execId, false)
      await runtime.engine.wakeExecutorQueue(execId)
    }
    await scheduler.flushAll()
    await resolveOpenInteractions()
    await scheduler.flushAll()
    await Promise.allSettled(inflight.splice(0, inflight.length))
    await settleToQuiescence()

    // Also verify illegal reopen on any done ticket fails closed!
    for (const doneId of seenDoneIds) {
      await assert.rejects(
        () => runtime.submitTicketBatch({ ticketActions: [{ type: 'reopen', ticketId: doneId }] }),
        /reopen is not allowed/,
      )
      await assert.rejects(
        () => runtime.submitTicketBatch({ ticketActions: [{ type: 'cancel', ticketId: doneId }] }),
        /immutable/,
      )
      break
    }

    metrics.corruptedJudge += advJudge.faults.corrupted
    metrics.thrownJudge += advJudge.faults.thrown
    metrics.reentrantChat += advChat.stats.reentrant
    metrics.gatedAsync += scheduler.stats.gated
    metrics.releasedAsync += scheduler.stats.released
    assert.ok(metrics.gatedAsync > 0, 'DST must actually gate and reorder async operations')
    assert.ok(metrics.crashes >= 2, 'DST must execute multiple crash-reboot recovery cycles')
    return metrics
  } finally {
    active = false
    try { scheduler?.releaseAllImmediately() } catch { /* ignore */ }
    try { runtime?.dispose() } catch { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

const seeds = parseSeeds()
const totals = { ops: 0, crashes: 0, walInjected: 0, corruptedJudge: 0, thrownJudge: 0, reentrantChat: 0, gatedAsync: 0 }
for (const seed of seeds) {
  try {
    const m = await runDstSeed(seed)
    totals.ops += m.ops
    totals.crashes += m.crashes
    totals.walInjected += m.walInjected
    totals.corruptedJudge += m.corruptedJudge
    totals.thrownJudge += m.thrownJudge
    totals.reentrantChat += m.reentrantChat
    totals.gatedAsync += m.gatedAsync
  } catch (error) {
    console.error(`DST FAILED on seed=${seed} (reproduce with: DST_SEED=${seed} node test/core/19-deterministic-simulation-dst.test.mjs)`)
    throw error
  }
}
console.log(`L2 DST passed: ${seeds.length} seeds`, JSON.stringify(totals))
