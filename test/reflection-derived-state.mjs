import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createFixture } from './support/ria-fixture.mjs'
import { deriveReflectionPhase, readReflectionState, writeReflectionState } from '../lib/reflection/state.mjs'
import { reflectionDueAt } from '../lib/settings/normalize.mjs'
import { reflectionDate } from '../lib/reflection.mjs'

// Batch B item 5: phase/dueAt are derived at read time from the durable anchors
// (last result, active run, success date). They are no longer persisted, old
// state still reads, and the API keeps returning derived values.

// 1. Writing state no longer persists phase/dueAt, but keeps forDate/attempts.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const stateDir = fixture.stateDir
    writeReflectionState(stateDir, { phase: 'running', dueAt: 123, forDate: '2026-11-28', attempts: 2, lastStatus: 'done' })
    const raw = JSON.parse(readFileSync(join(stateDir, 'reflections', 'state.json'), 'utf8'))
    assert.equal('phase' in raw, false, 'phase is not persisted')
    assert.equal('dueAt' in raw, false, 'dueAt is not persisted')
    assert.equal(raw.forDate, '2026-11-28', 'forDate is kept')
    assert.equal(raw.attempts, 2, 'attempts is kept')
    assert.equal(raw.lastStatus, 'done', 'the last result anchor is kept')

    const read = readReflectionState(stateDir)
    assert.equal(read.forDate, '2026-11-28')
    assert.equal(read.attempts, 2)
  } finally { fixture.cleanup() }
}

// 2. Old state files that still carry phase/dueAt stay readable, and the status
//    view derives the phase from anchors instead of trusting the stale value.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    fixture.service.store.setSettings({ reflection: { enabled: true, cadence: 'daily', time: '06:40', weekday: 1 } })
    const stateDir = fixture.stateDir
    // A drifted record: activeRunId cleared but phase still "running".
    const today = reflectionDate(Date.now())
    writeReflectionState(stateDir, {
      phase: 'running', dueAt: Date.now() - 1000,
      lastStatus: 'done', lastCompletedDate: today, forDate: today,
      activeRunId: null, attempts: 1,
    })
    const raw = JSON.parse(readFileSync(join(stateDir, 'reflections', 'state.json'), 'utf8'))
    assert.equal('phase' in raw, false, 'the write strips the stale phase')

    const summary = fixture.service.reflectionStatusSummary()
    assert.equal(summary.phase, 'completed', 'a stale running phase does not survive (anchors say done today)')
    assert.ok('dueAt' in summary, 'the API still returns dueAt')
    assert.equal(typeof summary.dueAt, 'number')
    assert.ok('phase' in summary)
    assert.equal(summary.forDate !== undefined, true)
    assert.equal(summary.attempts, 1)
  } finally { fixture.cleanup() }
}

// 3. Legacy file with phase/dueAt (written by an older build) is still read.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const stateDir = fixture.stateDir
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(stateDir, 'reflections'), { recursive: true })
    writeFileSync(join(stateDir, 'reflections', 'state.json'), JSON.stringify({
      schema: 2, timezone: 'Asia/Shanghai', phase: 'failed', dueAt: 456, lastStatus: 'failed',
      lastCompletedDate: null, forDate: reflectionDate(Date.now()), attempts: 1,
    }, null, 2) + '\n')
    const read = readReflectionState(stateDir)
    assert.equal(read.lastStatus, 'failed', 'legacy anchors are read')
    assert.equal(read.forDate, reflectionDate(Date.now()))
    // The legacy phase/dueAt may still be present on read; readers derive instead.
    const controller = fixture.service.controller
    fixture.service.store.setSettings({ reflection: { enabled: true, cadence: 'daily', time: '06:40', weekday: 1 } })
    const summary = fixture.service.reflectionStatusSummary()
    assert.equal(summary.phase, 'failed', 'derived from lastStatus=failed')
    assert.equal(typeof summary.dueAt, 'number')
  } finally { fixture.cleanup() }
}

// 4. Drift: no active run, but a stale running phase/lastStatus must never be
//    reported as a live run. It maps to due/idle from today's slot.
{
  const today = reflectionDate(Date.now())
  const nowMs = Date.now()
  const stale = { phase: 'running', lastStatus: 'running', activeRunId: null, forDate: today, lastCompletedDate: null }
  const pastDue = deriveReflectionPhase(stale, { forDate: today, today, dueAt: nowMs - 60_000, nowMs, enabled: true, activeRunId: null })
  assert.equal(pastDue.phase, 'due', 'stale running after the slot maps to due')
  const beforeDue = deriveReflectionPhase(stale, { forDate: today, today, dueAt: nowMs + 3_600_000, nowMs, enabled: true, activeRunId: null })
  assert.equal(beforeDue.phase, 'idle', 'stale running before the slot maps to idle')
  const doneToday = deriveReflectionPhase({ ...stale, lastCompletedDate: today }, { forDate: today, today, dueAt: nowMs - 60_000, nowMs, enabled: true, activeRunId: null })
  assert.equal(doneToday.phase, 'completed', 'stale running with a completed anchor maps to completed')

  // A real active run still reports running.
  const live = deriveReflectionPhase({ phase: 'running', lastStatus: 'running', activeRunId: 'ticket_live' }, { forDate: today, today, dueAt: nowMs - 60_000, nowMs, enabled: true, activeRunId: 'ticket_live' })
  assert.equal(live.phase, 'running', 'an active run keeps running')
}

// 4b. The user-visible status summary uses the same mapping.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const today = reflectionDate(Date.now())
    fixture.service.store.setSettings({ reflection: { enabled: true, cadence: 'daily', time: '00:01', weekday: 1 } })
    writeReflectionState(fixture.stateDir, {
      phase: 'running', lastStatus: 'running', activeRunId: null, forDate: today, lastCompletedDate: null,
    })
    const summary = fixture.service.reflectionStatusSummary()
    assert.notEqual(summary.phase, 'running', 'a drifted state must not show as running in the API')
    assert.ok(['due', 'idle'].includes(summary.phase), 'drift maps to due/idle: ' + summary.phase)
  } finally { fixture.cleanup() }
}

// 5. An unparsable reflection time yields a JSON-safe null, never NaN.
{
  assert.equal(reflectionDueAt({ time: '' }, '2026-11-28'), null)
  assert.equal(Number.isNaN(reflectionDueAt({ time: '' }, '2026-11-28')), false)
  assert.equal(JSON.stringify({ dueAt: reflectionDueAt({ time: '' }, '2026-11-28') }).includes('NaN'), false)
  assert.ok(Number.isFinite(reflectionDueAt({ time: '23:40' }, '2026-11-28')))
}

console.log('reflection derived state ok')