import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createFixture } from './support/ria-fixture.mjs'
import { REFLECTION_WINDOW_MAX_MS, reflectionLookbackWindow, writeReflectionState } from '../dist/reflection/state.js'

// The reflection window used to be one fixed calendar day, so a missed day fell
// out of the next report. It now runs from the previous successful completion
// (capped at two weeks) up to now.

const NOW = Date.parse('2026-11-28T10:00:00+08:00')
const DAY = 24 * 60 * 60 * 1000
const iso = ms => new Date(ms).toISOString()

// 1. Daily cadence: the window starts at the previous completion.
{
  const last = NOW - DAY
  const w = reflectionLookbackWindow({ now: NOW, lastSuccessAt: last })
  assert.equal(w.start, last)
  assert.equal(w.end, NOW)
  assert.equal(w.truncatedByCap, false)
  assert.equal(w.source, 'run_closed_at')
  assert.equal(w.dataQuality, null)
}

// 2. Three missed days: the window stretches to cover the whole gap.
{
  const last = NOW - 3 * DAY
  const w = reflectionLookbackWindow({ now: NOW, lastSuccessAt: last })
  assert.equal(w.start, last)
  assert.equal(w.end - w.start, 3 * DAY)
  assert.equal(w.truncatedByCap, false)
}

// 3. Twenty missed days: capped at two weeks and marked.
{
  const last = NOW - 20 * DAY
  const w = reflectionLookbackWindow({ now: NOW, lastSuccessAt: last })
  assert.equal(w.start, NOW - REFLECTION_WINDOW_MAX_MS)
  assert.equal(w.truncatedByCap, true)
  assert.equal(w.capReason, 'max_window')
  assert.equal(w.source, 'run_closed_at')
}

// 4. Exactly two weeks is the boundary: it fits the cap, so it is not truncated.
{
  const last = NOW - REFLECTION_WINDOW_MAX_MS
  const w = reflectionLookbackWindow({ now: NOW, lastSuccessAt: last })
  assert.equal(w.start, last)
  assert.equal(w.truncatedByCap, false)
}

// 5. First run (no history at all): a full two-week window, flagged.
{
  const w = reflectionLookbackWindow({ now: NOW })
  assert.equal(w.start, NOW - REFLECTION_WINDOW_MAX_MS)
  assert.equal(w.truncatedByCap, false)
  assert.equal(w.source, 'fallback')
  assert.equal(w.dataQuality, 'no_history')
}

// 6. Date-only fallback: completion time is unknown, so the day starts at 00:00
//    in the reflection timezone (a conservative over-read, never a gap).
{
  const w = reflectionLookbackWindow({ now: NOW, lastCompletedDate: '2026-11-26' })
  assert.equal(w.start, Date.parse('2026-11-26T00:00:00+08:00'))
  assert.equal(w.source, 'last_completed_date')
  assert.equal(w.truncatedByCap, false)
}

// 7. Dirty data: a future completion time and an invalid date both fall back to
//    the cap instead of producing an empty or inverted window.
{
  const future = reflectionLookbackWindow({ now: NOW, lastSuccessAt: NOW + DAY })
  assert.equal(future.start, NOW - REFLECTION_WINDOW_MAX_MS)
  assert.equal(future.dataQuality, 'future_last_success')
  assert.equal(future.truncatedByCap, false, 'a future stamp is dirty data, not a cap truncation')

  const futureDate = reflectionLookbackWindow({ now: NOW, lastCompletedDate: '2026-12-31' })
  assert.equal(futureDate.dataQuality, 'future_last_success')
  assert.equal(futureDate.start, NOW - REFLECTION_WINDOW_MAX_MS)

  const invalid = reflectionLookbackWindow({ now: NOW, lastCompletedDate: 'not-a-date' })
  assert.equal(invalid.dataQuality, 'invalid_last_completed_date')
  assert.equal(invalid.start, NOW - REFLECTION_WINDOW_MAX_MS)
}

// 8. Integration: the service prefers the exact closedAt of the last successful
//    run over the date-only field.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const service = fixture.service
    const stateDir = fixture.stateDir
    const lastClosedAt = NOW - 2 * DAY
    const runDir = join(stateDir, 'reflections', 'runs', 'ticket_window_probe')
    mkdirSync(runDir, { recursive: true })
    writeFileSync(join(runDir, 'run.json'), JSON.stringify({
      runId: 'ticket_window_probe',
      forDate: '2026-11-26',
      status: 'completed',
      windowStart: NOW - 3 * DAY,
      windowEnd: NOW - 2 * DAY,
      createdAt: NOW - 3 * DAY,
      closedAt: lastClosedAt,
    }) + '\n')
    writeReflectionState(stateDir, {
      lastCompletedDate: '2026-11-26',
      lastRunId: 'ticket_window_probe',
      lastStatus: 'done',
    })
    const w = service.reflectionWindowFor(NOW)
    assert.equal(w.start, lastClosedAt, 'the exact completion time wins')
    assert.equal(w.source, 'run_closed_at')
    assert.equal(w.end, NOW)

    // A failed last run must not be treated as a success: fall back to the date.
    writeReflectionState(stateDir, {
      lastCompletedDate: '2026-11-26',
      lastRunId: 'ticket_window_probe',
      lastStatus: 'failed',
    })
    const failed = service.reflectionWindowFor(NOW)
    assert.equal(failed.start, Date.parse('2026-11-26T00:00:00+08:00'))
    assert.equal(failed.source, 'last_completed_date')
  } finally {
    fixture.cleanup()
  }
}

console.log('reflection window ok')
