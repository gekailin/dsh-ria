import assert from 'node:assert/strict'
import { resolveExecutor } from '../../dist/index.js'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'
import { SimExecutorDriver } from '../support/sim-driver.ts'
import { assertSystemInvariants } from '../support/oracle.ts'

function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

const TICKET_STATES = [
  'open_unassigned',
  'open_queued',
  'running_unclaimed',
  'running_executing',
  'running_steering',
  'running_waiting_bg',
  'running_verdict_window',
  'blocked',
  'failed',
  'cancelled',
  'done',
]

const TICKET_OPS = [
  'batch_update',
  'batch_cancel',
  'batch_reopen',
  'batch_mark_reviewed',
  'steer_user',
  'stop_pause',
  'stop_cancel',
  'ev_turn_end_completed',
  'ev_turn_end_aborted',
  'ev_closed',
]

/**
 * Construct a clean isolated harness whose target ticket T is in the exact
 * requested lifecycle state, plus a release() hook for held async windows.
 */
async function setupTicketState(state) {
  const h = makeHarness({ settings: { contextAssist: true } })
  const cwd = `/tmp/matrix-${state}`
  const { executorId } = seedWorkspaceAndExecutor(h, { cwd, executorId: `exec-${state}` })
  const ticketId = 'T-target'
  let releaseWindow = () => {}

  if (state === 'open_unassigned') {
    // Seed directly as unassigned open ticket (no auto-dispatch yet).
    h.storage.commitTicketBatch({
      tickets: [{ ticketId, goal: 'matrix open unassigned', driverId: 'dsh', workspaceCwd: cwd, at: 1000 }],
    })
  } else if (state === 'open_queued') {
    // Put a blocker running ticket first so T-target queues on executorId.
    await h.runtime.createTicket({
      ticketId: 'T-holder',
      goal: 'holder running ticket',
      driverId: 'dsh',
      workspaceCwd: cwd,
      preferredExecutorId: executorId,
      at: 1000,
    })
    h.driver.claimNext(executorId, 1001)
    await h.runtime.drain()
    await h.runtime.createTicket({
      ticketId,
      goal: 'matrix queued ticket',
      driverId: 'dsh',
      workspaceCwd: cwd,
      preferredExecutorId: executorId,
      at: 1002,
    })
    await h.runtime.drain()
    assert.equal(h.storage.getTicket(ticketId).status, 'open')
    assert.equal(h.storage.getTicket(ticketId).executorId, executorId)
  } else {
    await h.runtime.createTicket({
      ticketId,
      goal: `matrix ${state}`,
      driverId: 'dsh',
      workspaceCwd: cwd,
      preferredExecutorId: executorId,
      at: 1000,
    })
    await h.runtime.drain()
    if (state === 'running_unclaimed') {
      assert.equal(h.storage.getTicket(ticketId).status, 'running')
    } else {
      h.driver.claimNext(executorId, 1001)
      await h.runtime.drain()
      if (state === 'running_executing') {
        // ready
      } else if (state === 'running_steering') {
        const steered = await h.runtime.steerTicket({ ticketId, message: 'follow-up steer' })
        assert.equal(steered.ok, true)
      } else if (state === 'running_waiting_bg') {
        h.judge.verdicts.push({ kind: 'waiting_background', backgroundWorkIds: ['bg-matrix-1'], summary: 'wait bg' })
        h.driver.emitTurnEnd(executorId, {
          finalText: 'background running',
          activeBackground: [{ id: 'bg-matrix-1', kind: 'job', label: 'build' }],
          at: 1002,
        })
        await h.runtime.drain()
        assert.deepEqual(h.storage.getTicket(ticketId).backgroundWorkIds, ['bg-matrix-1'])
      } else if (state === 'running_verdict_window') {
        const entered = deferred()
        const gate = deferred()
        h.judge.verdictHandler = async () => {
          entered.resolve()
          await gate.promise
          return { kind: 'done', summary: 'verdict done' }
        }
        h.driver.emitTurnEnd(executorId, { finalText: 'finished turn', at: 1002 })
        await entered.promise
        assert.equal(h.runtime.engine.hasActiveVerdict(ticketId), true)
        releaseWindow = () => gate.resolve()
      } else if (state === 'blocked') {
        h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'need input' })
        h.driver.emitTurnEnd(executorId, { finalText: 'need input', at: 1002 })
        await h.runtime.drain()
        assert.equal(h.storage.getTicket(ticketId).status, 'blocked')
      } else if (state === 'failed') {
        h.judge.verdicts.push({ kind: 'failed', error: 'compile failed', summary: 'compile failed' })
        h.driver.emitTurnEnd(executorId, { finalText: 'compile failed', at: 1002 })
        await h.runtime.drain()
        assert.equal(h.storage.getTicket(ticketId).status, 'failed')
      } else if (state === 'cancelled') {
        await h.runtime.stopTickets({ mode: 'cancel', scope: 'ticket', ticketIds: [ticketId], reason: 'pre-cancel' })
        await h.runtime.drain()
        assert.equal(h.storage.getTicket(ticketId).status, 'cancelled')
      } else if (state === 'done') {
        h.judge.verdicts.push({ kind: 'done', summary: 'completed cleanly' })
        h.driver.emitTurnEnd(executorId, { finalText: 'all done', at: 1002 })
        await h.runtime.drain()
        assert.equal(h.storage.getTicket(ticketId).status, 'done')
      }
    }
  }

  return { h, cwd, executorId, ticketId, releaseWindow }
}

// ============================================================================
// MATRIX 1: Ticket Lifecycle State (11) x Operation (10) = 110 cells
// ============================================================================
{
  const covered = new Set()
  const runningStates = new Set([
    'running_unclaimed',
    'running_executing',
    'running_steering',
    'running_waiting_bg',
    'running_verdict_window',
  ])

  const baseStatusOf = s => (s.startsWith('open_') ? 'open' : s.startsWith('running_') ? 'running' : s)

  for (const state of TICKET_STATES) {
    for (const op of TICKET_OPS) {
      const { h, executorId, ticketId, releaseWindow } = await setupTicketState(state)
      try {
        h.clock.advance(10)
        if (op === 'batch_update') {
          if (state === 'open_unassigned' || state === 'open_queued' || state === 'blocked') {
            await h.runtime.submitTicketBatch({
              ticketActions: [{ type: 'update', ticketId, patch: { goal: 'updated goal' } }],
            })
            await h.runtime.drain()
            const after = h.storage.getTicket(ticketId)
            assert.equal(after.goal, 'updated goal')
            if (state === 'blocked') {
              assert.ok(after.status === 'running' || after.status === 'open', `blocked update should restore to open/running, got ${after.status}`)
            }
          } else {
            await assert.rejects(
              () => h.runtime.submitTicketBatch({
                ticketActions: [{ type: 'update', ticketId, patch: { goal: 'illegal update' } }],
              }),
              /update is only allowed while open or blocked/,
            )
          }
        } else if (op === 'batch_cancel') {
          if (state === 'done' || state === 'failed') {
            await assert.rejects(
              () => h.runtime.submitTicketBatch({
                ticketActions: [{ type: 'cancel', ticketId, reason: 'try cancel terminal' }],
              }),
              /immutable|cannot settle/,
            )
            assert.equal(h.storage.getTicket(ticketId).status, state)
          } else {
            await h.runtime.submitTicketBatch({
              ticketActions: [{ type: 'cancel', ticketId, reason: 'matrix cancel' }],
            })
            releaseWindow()
            await h.runtime.drain()
            assert.equal(h.storage.getTicket(ticketId).status, 'cancelled')
          }
        } else if (op === 'batch_reopen') {
          if (state === 'failed' || state === 'cancelled') {
            await h.runtime.submitTicketBatch({
              ticketActions: [{ type: 'reopen', ticketId, retryNote: 'retry in matrix' }],
            })
            await h.runtime.drain()
            const after = h.storage.getTicket(ticketId)
            assert.ok(after.status === 'running' || after.status === 'open')
          } else {
            await assert.rejects(
              () => h.runtime.submitTicketBatch({
                ticketActions: [{ type: 'reopen', ticketId, retryNote: 'illegal reopen' }],
              }),
              /reopen is not allowed/,
            )
          }
        } else if (op === 'batch_mark_reviewed') {
          if (state === 'blocked' || state === 'failed' || state === 'cancelled' || state === 'done') {
            await h.runtime.submitTicketBatch({
              ticketActions: [{ type: 'mark_reviewed', ticketId, reviewedBy: 'user' }],
            })
            assert.equal(h.storage.getTicket(ticketId).reviewedBy, 'user')
          } else {
            await assert.rejects(
              () => h.runtime.submitTicketBatch({
                ticketActions: [{ type: 'mark_reviewed', ticketId, reviewedBy: 'user' }],
              }),
              /only settled tickets can be reviewed/,
            )
          }
        } else if (op === 'steer_user') {
          const res = await h.runtime.steerTicket({ ticketId, message: 'matrix steer' })
          if (state === 'running_unclaimed' || state === 'running_executing' || state === 'running_steering' || state === 'running_waiting_bg') {
            assert.equal(res.ok, true, `${state} should allow user steer, got ${JSON.stringify(res)}`)
            if (state === 'running_unclaimed') {
              // Also verify context_assist rejects unclaimed tickets with not_claimed.
              const assistRes = await h.runtime.steerTicket({
                ticketId,
                message: 'assist',
                kind: 'context_assist',
                activeTurnWakeTicketIds: new Set([ticketId]),
              })
              assert.equal(assistRes.ok, false)
              assert.equal(assistRes.code, 'not_claimed')
            }
          } else if (state === 'running_verdict_window') {
            assert.equal(res.ok, false)
            assert.equal(res.code, 'ticket_busy')
          } else {
            assert.equal(res.ok, false)
            assert.equal(res.code, 'not_running')
          }
        } else if (op === 'stop_pause') {
          const res = await h.runtime.stopTickets({ mode: 'pause', scope: 'ticket', ticketIds: [ticketId], reason: 'matrix pause' })
          releaseWindow()
          await h.runtime.drain()
          const after = h.storage.getTicket(ticketId)
          if (state === 'open_unassigned' || state === 'open_queued' || runningStates.has(state)) {
            assert.equal(after.status, 'blocked')
            assert.equal(after.blockerCode, 'user_paused')
            assert.ok(res.stoppedTicketIds.includes(ticketId))
          } else {
            assert.equal(after.status, baseStatusOf(state))
            assert.equal(res.stoppedTicketIds.length, 0)
          }
        } else if (op === 'stop_cancel') {
          const res = await h.runtime.stopTickets({ mode: 'cancel', scope: 'ticket', ticketIds: [ticketId], reason: 'matrix stop cancel' })
          releaseWindow()
          await h.runtime.drain()
          const after = h.storage.getTicket(ticketId)
          if (state === 'done' || state === 'failed') {
            assert.equal(after.status, baseStatusOf(state))
            assert.equal(res.stoppedTicketIds.length, 0)
          } else if (state === 'cancelled') {
            assert.equal(after.status, 'cancelled')
            assert.equal(res.idempotent, true)
          } else {
            assert.equal(after.status, 'cancelled')
            assert.ok(res.stoppedTicketIds.includes(ticketId))
          }
        } else if (op === 'ev_turn_end_completed') {
          h.judge.verdicts.push({ kind: 'done', summary: 'matrix turn_end done' })
          h.driver.emitTurnEnd(executorId, { finalText: 'turn completed', at: h.clock.now() })
          releaseWindow()
          await h.runtime.drain()
          const after = h.storage.getTicket(ticketId)
          if (state === 'running_executing' || state === 'running_waiting_bg' || state === 'running_verdict_window') {
            assert.equal(after.status, 'done')
          } else if (state === 'running_steering') {
            // Held for pending steer!
            assert.equal(after.status, 'running')
          } else if (state === 'running_unclaimed') {
            assert.equal(after.status, 'running')
          } else if (state === 'open_queued') {
            // Holder finished -> queued T-target wakes and dispatches!
            assert.equal(after.status, 'running')
          } else if (state === 'blocked' || state === 'failed') {
            // Single post-hoc candidate attributed to done.
            assert.equal(after.status, 'done')
          } else {
            assert.equal(after.status, baseStatusOf(state))
          }
        } else if (op === 'ev_turn_end_aborted') {
          h.driver.emitTurnEnd(executorId, { stopReason: 'aborted', finalText: 'aborted', at: h.clock.now() })
          releaseWindow()
          await h.runtime.drain()
          const after = h.storage.getTicket(ticketId)
          if (state === 'running_executing' || state === 'running_steering' || state === 'running_waiting_bg') {
            assert.equal(after.status, 'blocked')
            assert.equal(after.blockerCode, 'turn_aborted')
          } else if (state === 'running_verdict_window') {
            // Deferred while verdict window was open; verdict settles done first.
            assert.equal(after.status, 'done')
          } else if (state === 'open_queued') {
            // Holder aborted -> queued ticket blocked with executor_interrupted.
            assert.equal(after.status, 'blocked')
            assert.equal(after.blockerCode, 'executor_interrupted')
          } else {
            assert.equal(after.status, baseStatusOf(state))
          }
        } else if (op === 'ev_closed') {
          h.driver.emitClosed(executorId, 'matrix close', h.clock.now())
          releaseWindow()
          await h.runtime.drain()
          const after = h.storage.getTicket(ticketId)
          if (runningStates.has(state) || state === 'open_queued') {
            assert.equal(after.status, 'blocked')
            assert.equal(after.blockerCode, 'environment_lost')
          } else {
            assert.equal(after.status, baseStatusOf(state))
          }
        }

        releaseWindow()
        await h.runtime.drain()
        assertSystemInvariants(h.runtime, h.storage, { quiescent: true })
        covered.add(`${state}:${op}`)
      } finally {
        releaseWindow()
        h.cleanup()
      }
    }
  }

  const expectedCells = TICKET_STATES.length * TICKET_OPS.length
  assert.equal(covered.size, expectedCells, `Matrix 1 expected ${expectedCells} covered cells, got ${covered.size}`)
}

// ============================================================================
// MATRIX 2: ExecutorActor Window (5) x Incoming Event (7) = 35 cells
// ============================================================================
{
  const WINDOWS = ['idle', 'verdict', 'posthoc', 'continued', 'observed']
  const EVENTS = [
    'input_committed_human',
    'input_discarded',
    'turn_end',
    'background_settled',
    'meta_changed_title',
    'meta_changed_archived',
    'closed',
  ]
  const covered = new Set()

  async function setupWindow(windowKind) {
    const h = makeHarness()
    const cwd = `/tmp/win-${windowKind}`
    const { executorId } = seedWorkspaceAndExecutor(h, { cwd, executorId: `exec-win-${windowKind}` })
    let release = () => {}

    if (windowKind === 'verdict') {
      await h.runtime.createTicket({
        ticketId: 'T-wv',
        goal: 'verdict window',
        driverId: 'dsh',
        workspaceCwd: cwd,
        preferredExecutorId: executorId,
        at: 1000,
      })
      h.driver.claimNext(executorId, 1001)
      await h.runtime.drain()
      const entered = deferred()
      const gate = deferred()
      h.judge.verdictHandler = async () => {
        entered.resolve()
        await gate.promise
        return { kind: 'done', summary: 'done' }
      }
      h.driver.emitTurnEnd(executorId, { finalText: 'end', at: 1002 })
      await entered.promise
      release = () => gate.resolve()
    } else if (windowKind === 'posthoc') {
      await h.runtime.createTicket({
        ticketId: 'T-wph',
        goal: 'posthoc candidate',
        driverId: 'dsh',
        workspaceCwd: cwd,
        preferredExecutorId: executorId,
        at: 1000,
      })
      h.driver.claimNext(executorId, 1001)
      await h.runtime.drain()
      h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'clarify' })
      h.driver.emitTurnEnd(executorId, { finalText: 'clarify', at: 1002 })
      await h.runtime.drain()
      const entered = deferred()
      const gate = deferred()
      h.judge.verdictHandler = async () => {
        entered.resolve()
        await gate.promise
        return { kind: 'unrelated' }
      }
      h.driver.emitTurnEnd(executorId, { finalText: 'human finished', at: 1003 })
      await entered.promise
      release = () => gate.resolve()
    } else if (windowKind === 'continued') {
      await h.runtime.createTicket({
        ticketId: 'T-wc',
        goal: 'continued candidate',
        driverId: 'dsh',
        workspaceCwd: cwd,
        preferredExecutorId: executorId,
        at: 1000,
      })
      h.driver.claimNext(executorId, 1001)
      await h.runtime.drain()
      h.judge.verdicts.push({ kind: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'wait answer' })
      h.driver.emitTurnEnd(executorId, { finalText: 'wait answer', at: 1002 })
      await h.runtime.drain()
      h.storage.putContinuedQuestion({
        callId: 'cq-win',
        ticketId: 'T-wc',
        executorId,
        questionsJson: '[]',
        createdAt: 1003,
      })
      // Hold ticket lock so continued window stays active while event arrives.
      const lockEntered = deferred()
      const lockGate = deferred()
      const lockTask = h.runtime.locks.withTicketLock('T-wc', async () => {
        lockEntered.resolve()
        await lockGate.promise
      })
      await lockEntered.promise
      const nextSeq = (h.storage.getExecutor(executorId).lastObservedSeq ?? 0) + 10
      await h.runtime.onExecutorEvent({
        type: 'input_committed',
        executorId,
        seq: nextSeq,
        origin: 'continued_reply',
        callId: 'cq-win',
        text: 'my answer',
        at: 1004,
      })
      assert.equal(h.runtime.engine.state.actor(executorId).windowState.kind, 'continued')
      release = () => { lockGate.resolve(); void lockTask }
    } else if (windowKind === 'observed') {
      const entered = deferred()
      const gate = deferred()
      h.judge.observedHandler = async () => {
        entered.resolve()
        await gate.promise
        return { kind: 'ignore' }
      }
      const nextSeq = (h.storage.getExecutor(executorId).lastObservedSeq ?? 0) + 10
      await h.runtime.onExecutorEvent({
        type: 'input_committed',
        executorId,
        seq: nextSeq,
        origin: 'human',
        text: 'please inspect this repository in detail',
        at: 1004,
      })
      await entered.promise
      release = () => gate.resolve()
    }

    assert.equal(h.runtime.engine.state.actor(executorId).windowState.kind, windowKind)
    return { h, executorId, release }
  }

  for (const windowKind of WINDOWS) {
    for (const evKind of EVENTS) {
      const { h, executorId, release } = await setupWindow(windowKind)
      try {
        const beforeSeq = h.storage.getExecutor(executorId).lastObservedSeq
        const nextSeq = beforeSeq + 50
        const beforeGen = h.runtime.engine.state.actor(executorId).generation

        if (evKind === 'input_committed_human') {
          await h.runtime.onExecutorEvent({
            type: 'input_committed',
            executorId,
            seq: nextSeq,
            origin: 'human',
            text: 'ok',
            at: 2000,
          })
          if (windowKind === 'idle') {
            assert.equal(h.storage.getExecutor(executorId).lastObservedSeq, nextSeq)
          } else {
            assert.equal(h.storage.getExecutor(executorId).lastObservedSeq, beforeSeq)
            assert.equal(h.runtime.engine.deferredEventCount(executorId), 1)
          }
        } else if (evKind === 'input_discarded') {
          await h.runtime.onExecutorEvent({
            type: 'input_discarded',
            executorId,
            seq: nextSeq,
            messageId: 'M-none',
            at: 2000,
          })
          if (windowKind === 'idle') {
            assert.equal(h.storage.getExecutor(executorId).lastObservedSeq, nextSeq)
          } else {
            assert.equal(h.storage.getExecutor(executorId).lastObservedSeq, beforeSeq)
            assert.equal(h.runtime.engine.deferredEventCount(executorId), 1)
          }
        } else if (evKind === 'turn_end') {
          await h.runtime.onExecutorEvent({
            type: 'turn_end',
            executorId,
            seq: nextSeq,
            stopReason: 'completed',
            finalText: 'matrix end',
            activeBackground: [],
            at: 2000,
          })
          if (windowKind === 'idle') {
            assert.equal(h.storage.getExecutor(executorId).lastObservedSeq, nextSeq)
          } else {
            assert.equal(h.storage.getExecutor(executorId).lastObservedSeq, beforeSeq)
            assert.equal(h.runtime.engine.deferredEventCount(executorId), 1)
          }
        } else if (evKind === 'background_settled') {
          await h.runtime.onExecutorEvent({
            type: 'background_settled',
            executorId,
            seq: nextSeq,
            workId: 'bg-none',
            kind: 'job',
            outcome: 'completed',
            summary: 'bg ok',
            at: 2000,
          })
          if (windowKind === 'idle') {
            assert.equal(h.storage.getExecutor(executorId).lastObservedSeq, nextSeq)
          } else {
            assert.equal(h.storage.getExecutor(executorId).lastObservedSeq, beforeSeq)
            assert.equal(h.runtime.engine.deferredEventCount(executorId), 1)
          }
        } else if (evKind === 'meta_changed_title') {
          await h.runtime.onExecutorEvent({
            type: 'meta_changed',
            executorId,
            seq: nextSeq,
            patch: { title: 'Matrix Renamed' },
            at: 2000,
          })
          assert.equal(h.storage.getExecutor(executorId).title, 'Matrix Renamed')
          if (windowKind === 'idle') {
            assert.equal(h.storage.getExecutor(executorId).lastObservedSeq, nextSeq)
          } else {
            assert.equal(
              h.storage.getExecutor(executorId).lastObservedSeq,
              beforeSeq,
              `meta_changed must not advance cursor during ${windowKind} window`,
            )
          }
        } else if (evKind === 'meta_changed_archived') {
          await h.runtime.onExecutorEvent({
            type: 'meta_changed',
            executorId,
            patch: { archived: true },
            at: 2000,
          })
          assert.equal(h.storage.getExecutor(executorId).archived, true)
          assert.equal(h.storage.getExecutor(executorId).mode, 'unfollowed')
          assert.equal(h.runtime.engine.state.actor(executorId).windowState.kind, 'idle')
          assert.equal(h.runtime.observed.hasSlot(executorId), false)
          if (windowKind !== 'idle') {
            assert.ok(h.runtime.engine.state.actor(executorId).generation > beforeGen)
          }
        } else if (evKind === 'closed') {
          await h.runtime.onExecutorEvent({
            type: 'closed',
            executorId,
            reason: 'matrix closed',
            at: 2000,
          })
          assert.equal(h.runtime.engine.state.actor(executorId).windowState.kind, 'idle')
          assert.equal(h.runtime.observed.hasSlot(executorId), false)
          if (windowKind !== 'idle') {
            assert.ok(h.runtime.engine.state.actor(executorId).generation > beforeGen)
          }
        }

        assertSystemInvariants(h.runtime, h.storage)
        release()
        await h.runtime.drain()
        assertSystemInvariants(h.runtime, h.storage, { quiescent: true })
        covered.add(`${windowKind}:${evKind}`)
      } finally {
        release()
        h.cleanup()
      }
    }
  }

  const expectedCells = WINDOWS.length * EVENTS.length
  assert.equal(covered.size, expectedCells, `Matrix 2 expected ${expectedCells} covered cells, got ${covered.size}`)
}

// ============================================================================
// MATRIX 3: Executor Binding Failure Mode (6) x Entry Path (5) = 30 cells
// ============================================================================
{
  const MODES = ['missing', 'wrong_driver', 'archived', 'wrong_cwd', 'read_only_write', 'no_image_support']
  const PATHS = ['storage_create_open', 'storage_create_running', 'storage_queued', 'storage_update_executor', 'runtime_dispatch']
  const covered = new Set()

  for (const mode of MODES) {
    for (const path of PATHS) {
      const h = makeHarness()
      try {
        const cwd = `/tmp/bind-${mode}-${path}`
        const acp = new SimExecutorDriver({
          driverId: 'acp:noimg',
          capabilities: { supportsImages: false, supportsMidTurnSteer: false, rawForward: false, supportsReadOnlyInspector: false },
        })
        h.registry.registerDriver(acp)

        let targetExecutorId = 'exec-missing'
        let ticketDriver = 'dsh'
        let ticketAccess = 'write'
        let ticketAttachments = []

        if (mode === 'missing') {
          targetExecutorId = 'exec-missing'
        } else if (mode === 'wrong_driver') {
          targetExecutorId = seedWorkspaceAndExecutor(h, { driver: acp, driverId: 'acp:noimg', cwd, executorId: 'exec-wrong-drv' }).executorId
        } else if (mode === 'archived') {
          targetExecutorId = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-arch', archived: true, mode: 'unfollowed' }).executorId
        } else if (mode === 'wrong_cwd') {
          targetExecutorId = seedWorkspaceAndExecutor(h, { cwd: `${cwd}-other`, executorId: 'exec-cwd' }).executorId
        } else if (mode === 'read_only_write') {
          targetExecutorId = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-ro', sandboxMode: 'read-only' }).executorId
          ticketAccess = 'write'
        } else if (mode === 'no_image_support') {
          ticketDriver = 'acp:noimg'
          ticketAccess = 'read'
          ticketAttachments = [{ path: '/tmp/a.png', mime: 'image/png', name: 'a.png' }]
          targetExecutorId = seedWorkspaceAndExecutor(h, { driver: acp, driverId: 'acp:noimg', cwd, executorId: 'exec-noimg' }).executorId
        }

        if (mode === 'no_image_support' && path !== 'runtime_dispatch') {
          // Driver capabilities live in ExecutorRegistry (outside SQLite storage); verify resolveExecutor rejects it here.
          const decision = await resolveExecutor(
            {
              driverId: ticketDriver,
              workspaceCwd: cwd,
              accessMode: ticketAccess,
              attachments: ticketAttachments,
              dispatchSpec: null,
              preferredExecutorId: targetExecutorId,
              attempts: [],
            },
            {
              executors: [h.storage.getExecutor(targetExecutorId)],
              capabilitiesByDriver: { 'acp:noimg': acp.capabilities },
              mode: 'create',
              hasProjectDispatchRules: false,
              probes: { [targetExecutorId]: 'idle' },
            },
            { selectP6: async () => ({ kind: 'ask' }) },
          )
          assert.equal(decision.kind, 'ask', `resolveExecutor must reject image attachment on supportsImages=false driver`)
          covered.add(`${mode}:${path}`)
          continue
        }

        if (path === 'storage_create_open') {
          assert.throws(() => h.storage.commitTicketBatch({
            tickets: [{
              ticketId: 'T-b1',
              goal: 'bind test',
              driverId: ticketDriver,
              workspaceCwd: cwd,
              accessMode: ticketAccess,
              executorId: targetExecutorId,
              at: 1000,
            }],
          }))
        } else if (path === 'storage_create_running') {
          assert.throws(() => h.storage.commitTicketBatch({
            tickets: [{
              ticketId: 'T-b2',
              goal: 'bind test',
              driverId: ticketDriver,
              workspaceCwd: cwd,
              accessMode: ticketAccess,
              status: 'running',
              executorId: targetExecutorId,
              attempts: [{
                attemptNo: 1, executorId: targetExecutorId, dispatchMessageId: 'M-1', trigger: 'ria',
                startedAt: 1000, claimedAt: 1000, claimedSeq: 1, endSeq: null, finishedAt: null, outcome: 'running', error: null, summary: null,
              }],
              at: 1000,
            }],
          }))
        } else if (path === 'storage_queued') {
          h.storage.commitTicketBatch({
            tickets: [{ ticketId: 'T-b3', goal: 'bind test', driverId: ticketDriver, workspaceCwd: cwd, accessMode: ticketAccess, at: 1000 }],
          })
          const t = h.storage.getTicket('T-b3')
          assert.throws(() => h.storage.appendTicketEvent({
            ticketId: t.ticketId,
            type: 'ticket.queued',
            payload: { executorId: targetExecutorId },
            actor: 'test',
            at: 1001,
          }, t.version))
        } else if (path === 'storage_update_executor') {
          h.storage.commitTicketBatch({
            tickets: [{ ticketId: 'T-b4', goal: 'bind test', driverId: ticketDriver, workspaceCwd: cwd, accessMode: ticketAccess, at: 1000 }],
          })
          assert.throws(() => h.storage.commitTicketBatch({
            ticketActions: [{ type: 'update', ticketId: 'T-b4', patch: { executorId: targetExecutorId } }],
          }))
        } else if (path === 'runtime_dispatch') {
          h.storage.commitTicketBatch({
            tickets: [{
              ticketId: 'T-b5',
              goal: 'bind runtime test',
              driverId: ticketDriver,
              workspaceCwd: cwd,
              accessMode: ticketAccess,
              attachments: ticketAttachments,
              at: 1000,
            }],
          })
          await h.runtime.dispatchTicket('T-b5', targetExecutorId)
          await h.runtime.drain()
          const after = h.storage.getTicket('T-b5')
          assert.equal(after.status, 'blocked', `${mode} must block on runtime_dispatch, got ${after.status}`)
          assertSystemInvariants(h.runtime, h.storage, { quiescent: true })
        }

        covered.add(`${mode}:${path}`)
      } finally {
        h.cleanup()
      }
    }
  }

  const expectedCells = MODES.length * PATHS.length
  assert.equal(covered.size, expectedCells, `Matrix 3 expected ${expectedCells} covered cells, got ${covered.size}`)
}

console.log('L1 state-event coverage matrix passed: 175/175 cells verified (110 lifecycle + 35 window + 30 binding)')
