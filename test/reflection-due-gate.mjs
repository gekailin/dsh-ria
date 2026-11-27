import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installReflectionMethods } from '../lib/reflection/service-methods.mjs'
import { writeReflectionState } from '../lib/reflection/state.mjs'
import { reflectionDate } from '../lib/reflection.mjs'

// Regression for the missed 06:40 run: a catch-up attempt for *yesterday* ran
// today, and the gate used the calendar day of lastAttemptAt, so today's
// occurrence looked attempted. The gate now compares the attempt's own forDate.
//
// These cases drive the real reflectionDueCheck() against a temp state dir and a
// stubbed startReflectionRun: no host, no ~/.dsh writes.

const DAY_MS = 24 * 60 * 60 * 1000
const at = Date.now()
const today = reflectionDate(at)
const yesterday = reflectionDate(at - DAY_MS)
const before = reflectionDate(at - 2 * DAY_MS)

const makeHost = ({ state = {}, start = null } = {}) => {
  class Host {}
  installReflectionMethods(Host)
  const host = new Host()
  host.stateDir = mkdtempSync(join(tmpdir(), 'ria-due-gate-'))
  host.store = { reflectionSettings: () => ({ enabled: true, cadence: 'daily', time: '00:00', weekday: 1 }) }
  host.events = []
  host.routerEvent = event => host.events.push(event)
  host.calls = []
  host.startReflectionRun = start || (async ({ forDate }) => {
    host.calls.push(forDate)
    return { ok: true, queued: true, forDate, runId: 'ticket_gate_test', trigger: 'schedule', status: 'open' }
  })
  writeReflectionState(host.stateDir, { lastCompletedDate: before, forDate: yesterday, attempts: 1, activeRunId: null, ...state })
  return host
}
const cleanup = host => rmSync(host.stateDir, { recursive: true, force: true })

// 1. A catch-up for yesterday, executed today, must not block today's run.
//    This is the exact 06:40 failure: lastAttemptAt fell on today's calendar day.
{
  const host = makeHost({
    state: { forDate: yesterday, lastAttemptForDate: yesterday, lastAttemptAt: at },
  })
  try {
    // Pre-fix predicate, verbatim: it reads the calendar day of lastAttemptAt,
    // so a catch-up for yesterday that ran today blocks today's run. The new
    // gate must disagree with it here.
    const seeded = { forDate: yesterday, attempts: 1, lastAttemptAt: at, lastAttemptForDate: yesterday }
    const legacyAttemptedForDate = (state, forDate) => (state.forDate === forDate && Number(state.attempts) > 0)
      || (state.lastAttemptAt && reflectionDate(state.lastAttemptAt) === forDate)
    assert.equal(legacyAttemptedForDate(seeded, today), true, 'pre-fix gate skipped this case (the 06:40 bug)')

    const result = await host.reflectionDueCheck('turn', at)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.skipped, undefined, 'yesterday catch-up must not skip today: ' + JSON.stringify(result))
    assert.deepEqual(host.calls, [today], 'startReflectionRun must be called for today')
  } finally { cleanup(host) }
}

// 2. Same-day retry stays blocked (the guard the fix must not weaken).
{
  const host = makeHost({
    state: { forDate: today, lastAttemptForDate: today, lastAttemptAt: at },
  })
  try {
    const result = await host.reflectionDueCheck('turn', at)
    assert.equal(result.ok, true)
    assert.equal(result.skipped, 'attempted_for_date')
    assert.deepEqual(host.calls, [], 'no second automatic run on the same day')
  } finally { cleanup(host) }
}

// 3. A completed day still skips.
{
  const host = makeHost({ state: { lastCompletedDate: today, forDate: today, attempts: 1 } })
  try {
    const result = await host.reflectionDueCheck('turn', at)
    assert.equal(result.skipped, 'completed')
  } finally { cleanup(host) }
}

console.log('reflection due gate ok')
