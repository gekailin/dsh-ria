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
const lastEvent = host => host.events[host.events.length - 1]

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
    const event = lastEvent(host)
    assert.equal(event.event, 'reflection.auto_check')
    assert.equal(event.payload.result, 'started')
    assert.equal(event.payload.forDate, today)
    assert.equal(event.payload.lastAttemptForDate, yesterday)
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
    const event = lastEvent(host)
    assert.equal(event.payload.result, 'skipped:attempted_for_date', 'a skip must still be recorded')
    assert.equal(event.payload.forDate, today)
  } finally { cleanup(host) }
}

// 3. Other early skips are recorded too (no more silent returns).
{
  const host = makeHost({ state: { lastCompletedDate: today, forDate: today, attempts: 1 } })
  try {
    const result = await host.reflectionDueCheck('turn', at)
    assert.equal(result.skipped, 'completed')
    const event = lastEvent(host)
    assert.equal(event.payload.result, 'skipped:completed')
    assert.equal(event.payload.forDate, today)
  } finally { cleanup(host) }
}

// 4. A failed start is recorded as failed, with the code.
{
  const host = makeHost({
    state: { forDate: before, lastAttemptForDate: before, attempts: 1 },
    start: async () => ({ ok: false, code: 'advisor_unavailable', message: 'no advisor' }),
  })
  try {
    const result = await host.reflectionDueCheck('turn', at)
    assert.equal(result.ok, false)
    const event = lastEvent(host)
    assert.equal(event.payload.result, 'failed')
    assert.equal(event.payload.code, 'advisor_unavailable')
  } finally { cleanup(host) }
}

// 5. The auto check fires for every reason, not only turns.
{
  const host = makeHost({ state: { lastCompletedDate: today, forDate: today, attempts: 1 } })
  try {
    await host.reflectionDueCheck('startup', at)
    assert.equal(lastEvent(host).reason, 'startup')
  } finally { cleanup(host) }
}

// 6. Concurrent startReflectionRun calls (e.g. turn/start + user/message firing
//    on the same tick) must single-flight and create only ONE ticket.
{
  const host = makeHost({ state: { lastCompletedDate: before, forDate: before, attempts: 1 } })
  try {
    delete host.startReflectionRun
    let requestCalls = 0
    host.tickets = { tickets: () => [], ticket: () => null }
    host.controller = {
      state: { setTicketMeta() {}, ticketMeta: () => null },
      async requestTicket() {
        requestCalls += 1
        await new Promise(resolve => setTimeout(resolve, 20))
        return { ok: true, ticketId: 'ticket_single_flight', status: 'open' }
      },
    }
    const [a, b] = await Promise.all([
      host.startReflectionRun({ forDate: today, trigger: 'schedule', source: 'reflection-due-turn' }),
      host.startReflectionRun({ forDate: today, trigger: 'schedule', source: 'reflection-schedule' }),
    ])
    assert.equal(requestCalls, 1, 'concurrent startReflectionRun must single-flight')
    assert.equal(a.runId, 'ticket_single_flight')
    assert.equal(b.runId, 'ticket_single_flight')
  } finally { cleanup(host) }
}

// 7. A failed scheduled startReflectionRun records lastAttemptForDate so
//    subsequent turns do not spam retries on every Chat message.
{
  const host = makeHost({ state: { lastCompletedDate: before, forDate: before, attempts: 1 } })
  try {
    delete host.startReflectionRun
    let requestCalls = 0
    host.tickets = { tickets: () => [], ticket: () => null }
    host.controller = {
      state: { setTicketMeta() {}, ticketMeta: () => null },
      async requestTicket() {
        requestCalls += 1
        return { ok: false, code: 'advisor_unavailable', message: 'advisor down' }
      },
    }
    const first = await host.reflectionDueCheck('turn', at)
    assert.equal(first.ok, false)
    assert.equal(requestCalls, 1)
    const second = await host.reflectionDueCheck('turn', at)
    assert.equal(second.ok, true)
    assert.equal(second.skipped, 'attempted_for_date')
    assert.equal(requestCalls, 1, 'failed scheduled attempt must not re-fire on every turn')
  } finally { cleanup(host) }
}

console.log('reflection due gate ok')
