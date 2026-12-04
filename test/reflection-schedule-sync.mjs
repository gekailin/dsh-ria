import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installReflectionMethods } from '../dist/reflection/service-methods.js'
import { readReflectionState, writeReflectionState } from '../dist/reflection/state.js'
import {
  REFLECTION_SCHEDULE_TITLE,
  buildReflectionScheduleSpec,
  decideReflectionScheduleSync,
  diffReflectionSchedule,
} from '../dist/reflection/schedule-sync.js'
import { REFLECTION_SCHEDULE_PROMPT } from '../dist/prompts/reflection.js'

// Regression: changing settings.reflection.time must rewrite the stored RRULE and
// DTSTART. ensureReflectionSchedule used to compare only the prompt and return
// "unchanged", so the DSH timer stayed on the old time (23:40 -> 06:40 never
// fired). These tests drive the real method against a fake schedule service in a
// temp state dir; nothing touches ~/.dsh.

const settings = (patch = {}) => ({ enabled: true, cadence: 'daily', time: '06:40', weekday: 1, ...patch })
const nowMs = Date.now()

const makeHost = ({ items = [], settings: initial = settings(), state = {} } = {}) => {
  class Host {}
  installReflectionMethods(Host)
  const host = new Host()
  host.stateDir = mkdtempSync(join(tmpdir(), 'ria-reflection-sync-'))
  let current = { ...initial }
  host.store = {
    reflectionSettings: () => ({ ...current }),
    setSettings: (patch) => { if (patch && patch.reflection) current = { ...patch.reflection } },
    settings: () => ({ reflection: { ...current } }),
  }
  host.log = () => {}
  host.ensure = async () => ({ sessionId: 'session-reflect-test' })
  host.reflectionScheduleError = null
  const calls = { edit: [], create: [], list: 0 }
  host.schedule = {
    async list() { calls.list += 1; return { items: items.map(item => ({ ...item })) } },
    async edit(request) {
      calls.edit.push(request)
      const item = items.find(entry => entry.id === request.id)
      if (!item) return { code: 'schedule_not_found' }
      if (request.patch && request.patch.prompt !== undefined) item.prompt = request.patch.prompt
      const timing = request.patch && request.patch.timing
      if (timing && timing.rrule) {
        item.rrule = timing.rrule
        // The host derives scheduledAt from the new rule; a fixed sentinel is
        // enough to prove the update rewrote the timing payload.
        item.scheduledAt = new Date(Date.parse('2026-11-28T22:40:00.000Z') + 7 * 3600 * 1000).toISOString()
      }
      if (request.patch && request.patch.active === true) item.status = 'active'
      item.updatedAt = new Date(nowMs).toISOString()
      return { id: item.id }
    },
    async create(request) {
      calls.create.push(request)
      const item = {
        id: 'schedule-created-test', title: request.title, prompt: request.prompt, kind: 'rrule',
        rrule: request.timing && request.timing.rrule, scheduledAt: '2026-11-28T22:40:00.000Z',
        status: 'active', updatedAt: new Date(nowMs).toISOString(),
      }
      items.push(item)
      return { id: item.id }
    },
  }
  writeReflectionState(host.stateDir, { scheduleId: items[0] ? items[0].id : null, ...state })
  return { host, calls, items, current: () => current }
}

const cleanup = host => rmSync(host.stateDir, { recursive: true, force: true })

// ---- 1. pure helpers ------------------------------------------------------
{
  const spec = buildReflectionScheduleSpec(settings(), REFLECTION_SCHEDULE_PROMPT, nowMs)
  assert.match(spec.rrule, /DTSTART;TZID=Asia\/Shanghai:\d{8}T064000/)
  assert.match(spec.rrule, /RRULE:FREQ=DAILY/)
  assert.equal(diffReflectionSchedule({ prompt: REFLECTION_SCHEDULE_PROMPT, kind: 'rrule', rrule: spec.rrule }, spec).changed, false)
  assert.deepEqual(diffReflectionSchedule({ prompt: REFLECTION_SCHEDULE_PROMPT, kind: 'rrule', rrule: 'old' }, spec).fields, ['timing'])
  assert.deepEqual(diffReflectionSchedule({ prompt: 'old prompt', kind: 'rrule', rrule: spec.rrule }, spec).fields, ['prompt'])
  // A paused entry with identical rule still needs active:true, without rewriting RRULE/prompt.
  const paused = { prompt: REFLECTION_SCHEDULE_PROMPT, kind: 'rrule', rrule: spec.rrule, active: false }
  assert.deepEqual(diffReflectionSchedule(paused, spec).fields, ['active'])
  assert.equal(decideReflectionScheduleSync({ item: paused, spec, state: { scheduleSyncedAt: nowMs - 1000 }, settingsChangedAt: nowMs }, nowMs).action, 'update')
  // The user edited the entry after both the settings and our last sync.
  assert.equal(decideReflectionScheduleSync({
    item: { prompt: REFLECTION_SCHEDULE_PROMPT, kind: 'rrule', rrule: 'old', updatedAt: new Date(nowMs - 30_000).toISOString() },
    spec,
    state: { scheduleSyncedAt: nowMs - 120_000 },
    settingsChangedAt: nowMs - 180_000,
    at: nowMs,
  }).action, 'skip-user-override')
  // Legacy state without any stamp: settings win so the stale timing heals.
  assert.equal(decideReflectionScheduleSync({ item: { prompt: 'x', kind: 'rrule', rrule: 'old', updatedAt: new Date(nowMs).toISOString() }, spec, state: {}, settingsChangedAt: 0, at: nowMs }).action, 'update')
}

// ---- 2. a settings timing change rewrites the stored entry ----------------
{
  const stale = buildReflectionScheduleSpec(settings({ time: '23:40' }), REFLECTION_SCHEDULE_PROMPT, nowMs)
  const item = { id: 'schedule-9a372701', title: REFLECTION_SCHEDULE_TITLE, prompt: REFLECTION_SCHEDULE_PROMPT, kind: 'rrule', rrule: stale.rrule, scheduledAt: '2026-11-28T15:40:00.000Z', status: 'paused', updatedAt: new Date(nowMs - 600_000).toISOString() }
  const { host, calls, items } = makeHost({ items: [item], settings: settings({ time: '23:40' }) })
  try {
    const result = await host.applyReflectionSettings({ time: '06:40' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(calls.edit.length, 1, 'timing change must update the entry')
    assert.equal(calls.create.length, 0)
    const patch = calls.edit[0].patch
    assert.equal(calls.edit[0].action, 'update')
    assert.equal(calls.edit[0].id, 'schedule-9a372701', 'the entry id is kept (no delete+create)')
    assert.match(patch.timing.rrule, /T064000/, 'DTSTART must move to 06:40')
    assert.notEqual(patch.timing.rrule, stale.rrule)
    assert.equal(items[0].rrule, patch.timing.rrule)
    assert.notEqual(items[0].scheduledAt, '2026-11-28T15:40:00.000Z', 'scheduledAt must be rewritten')
    const state = readReflectionState(host.stateDir)
    assert.ok(state.scheduleSyncedAt > 0, 'sync timestamp recorded')
    assert.ok(state.settingsUpdatedAt > 0, 'settings change timestamp recorded')
  } finally { cleanup(host) }
}

// ---- 3. unrelated work does not touch the entry ---------------------------
{
  const spec = buildReflectionScheduleSpec(settings(), REFLECTION_SCHEDULE_PROMPT, Date.now())
  const item = { id: 'schedule-9a372701', title: REFLECTION_SCHEDULE_TITLE, prompt: REFLECTION_SCHEDULE_PROMPT, kind: 'rrule', rrule: spec.rrule, scheduledAt: '2026-11-28T22:40:00.000Z', status: 'active', updatedAt: new Date(nowMs - 60_000).toISOString() }
  const { host, calls } = makeHost({ items: [item] })
  try {
    const result = await host.ensureReflectionSchedule('startup')
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.unchanged, true)
    assert.equal(calls.edit.length, 0, 'an in-sync entry must not be rewritten')
    assert.equal(calls.create.length, 0)
  } finally { cleanup(host) }
}

// ---- 4. a manual schedule edit is not overwritten -------------------------
{
  const spec = buildReflectionScheduleSpec(settings(), REFLECTION_SCHEDULE_PROMPT, Date.now())
  const staleSpec = buildReflectionScheduleSpec(settings({ time: '23:40' }), REFLECTION_SCHEDULE_PROMPT, nowMs)
  const item = {
    id: 'schedule-9a372701', title: REFLECTION_SCHEDULE_TITLE, prompt: REFLECTION_SCHEDULE_PROMPT,
    kind: 'rrule', rrule: staleSpec.rrule, scheduledAt: '2026-11-28T15:40:00.000Z', status: 'paused',
    // The human edited the entry after the settings were last changed.
    updatedAt: new Date(nowMs - 30_000).toISOString(),
  }
  const { host, calls } = makeHost({ items: [item], state: { settingsUpdatedAt: nowMs - 300_000, scheduleSyncedAt: nowMs - 600_000 } })
  try {
    const result = await host.ensureReflectionSchedule('startup')
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.skipped, 'user-override')
    assert.equal(calls.edit.length, 0, 'user override must win')
    assert.equal(calls.create.length, 0)
    assert.notEqual(spec.rrule, item.rrule)
  } finally { cleanup(host) }
}

// ---- 5. prompt-only drift still updates (no regression) -------------------
{
  const spec = buildReflectionScheduleSpec(settings(), REFLECTION_SCHEDULE_PROMPT, Date.now())
  const item = { id: 'schedule-9a372701', title: REFLECTION_SCHEDULE_TITLE, prompt: 'old prompt', kind: 'rrule', rrule: spec.rrule, scheduledAt: '2026-11-28T22:40:00.000Z', status: 'active', updatedAt: new Date(nowMs - 60_000).toISOString() }
  const { host, calls } = makeHost({ items: [item] })
  try {
    const result = await host.ensureReflectionSchedule('startup')
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(calls.edit.length, 1, 'a prompt change still updates')
    assert.equal(calls.edit[0].patch.prompt, REFLECTION_SCHEDULE_PROMPT)
  } finally { cleanup(host) }
}

// ---- 6. a cadence change also participates --------------------------------
{
  const spec = buildReflectionScheduleSpec(settings(), REFLECTION_SCHEDULE_PROMPT, Date.now())
  const item = { id: 'schedule-9a372701', title: REFLECTION_SCHEDULE_TITLE, prompt: REFLECTION_SCHEDULE_PROMPT, kind: 'rrule', rrule: spec.rrule, scheduledAt: '2026-11-28T22:40:00.000Z', status: 'active', updatedAt: new Date(nowMs - 60_000).toISOString() }
  const { host, calls } = makeHost({ items: [item] })
  try {
    await host.applyReflectionSettings({ cadence: 'weekly', weekday: 2 })
    assert.equal(calls.edit.length, 1)
    assert.match(calls.edit[0].patch.timing.rrule, /FREQ=WEEKLY;BYDAY=TU/)
  } finally { cleanup(host) }
}

console.log('reflection schedule sync ok')