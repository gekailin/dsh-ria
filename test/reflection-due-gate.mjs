import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installReflectionMethods } from '../dist/reflection/service-methods.js'
import { writeReflectionState } from '../dist/reflection/state.js'
import { reflectionDate } from '../dist/reflection.js'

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

// 1. A run for yesterday whose timestamp landed today must not block today's run.
//    The gate checks (state.forDate === forDate && attempts > 0), not lastAttemptAt's day.
{
  const host = makeHost({
    state: { forDate: yesterday, attempts: 1, lastAttemptAt: at },
  })
  try {
    const seeded = { forDate: yesterday, attempts: 1, lastAttemptAt: at }
    const legacyAttemptedForDate = (state, forDate) => (state.forDate === forDate && Number(state.attempts) > 0)
      || (state.lastAttemptAt && reflectionDate(state.lastAttemptAt) === forDate)
    assert.equal(legacyAttemptedForDate(seeded, today), true, 'pre-fix gate skipped this case (the 06:40 bug)')

    const result = await host.reflectionDueCheck('turn', at)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.skipped, undefined, 'yesterday attempt must not skip today: ' + JSON.stringify(result))
    assert.deepEqual(host.calls, [today], 'startReflectionRun must be called for today')
    const event = lastEvent(host)
    assert.equal(event.event, 'reflection.auto_check')
    assert.equal(event.payload.result, 'started')
    assert.equal(event.payload.forDate, today)
    assert.equal(event.payload.stateForDate, yesterday)
  } finally { cleanup(host) }
}

// 2. When lastCompletedDate is earlier than today, attempts alone does not block
//    (attempts gate is removed; only DSH schedule + manual triggers run reflection).
{
  const host = makeHost({
    state: { lastCompletedDate: before, forDate: today, attempts: 1, lastAttemptAt: at },
  })
  try {
    const result = await host.reflectionDueCheck('schedule', at)
    assert.equal(result.ok, true)
    assert.equal(result.skipped, undefined)
    assert.deepEqual(host.calls, [today])
    const event = lastEvent(host)
    assert.equal(event.payload.result, 'started')
    assert.equal(event.payload.forDate, today)
  } finally { cleanup(host) }
}

// 3. Completed today skips with completed.
{
  const host = makeHost({ state: { lastCompletedDate: today, forDate: today, attempts: 1 } })
  try {
    const result = await host.reflectionDueCheck('schedule', at)
    assert.equal(result.skipped, 'completed')
    const event = lastEvent(host)
    assert.equal(event.payload.result, 'skipped:completed')
    assert.equal(event.payload.forDate, today)
  } finally { cleanup(host) }
}

// 4. A failed start is recorded as failed, with the code.
{
  const host = makeHost({
    state: { forDate: before, attempts: 1 },
    start: async () => ({ ok: false, code: 'advisor_unavailable', message: 'no advisor' }),
  })
  try {
    const result = await host.reflectionDueCheck('schedule', at)
    assert.equal(result.ok, false)
    const event = lastEvent(host)
    assert.equal(event.payload.result, 'failed')
    assert.equal(event.payload.code, 'advisor_unavailable')
  } finally { cleanup(host) }
}

// 5. Concurrent startReflectionRun calls must single-flight and create only ONE ticket.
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
      host.startReflectionRun({ forDate: today, trigger: 'schedule', source: 'reflection-schedule' }),
      host.startReflectionRun({ forDate: today, trigger: 'schedule', source: 'reflection-schedule' }),
    ])
    assert.equal(requestCalls, 1, 'concurrent startReflectionRun must single-flight')
    assert.equal(a.runId, 'ticket_single_flight')
    assert.equal(b.runId, 'ticket_single_flight')
  } finally { cleanup(host) }
}

// 6. Active run still skips duplicate start.
{
  const host = makeHost({ state: { lastCompletedDate: before, forDate: today, activeRunId: 'ticket_active' } })
  try {
    const result = await host.reflectionDueCheck('schedule', at)
    assert.equal(result.ok, true)
    assert.equal(result.skipped, 'active')
    assert.deepEqual(host.calls, [])
  } finally { cleanup(host) }
}

console.log('reflection due gate ok')
