import assert from 'node:assert/strict'
import { createFixture } from './support/ria-fixture.mjs'
import { REFLECTION_SCHEDULE_PROMPT } from '../dist/prompts/reflection.js'

const TITLE = 'Ria: 定期反思'
const RRULE = 'DTSTART;TZID=Asia/Shanghai:20261125T234000\nRRULE:FREQ=DAILY'

const fixture = await createFixture({ state: true })
try {
  const service = fixture.service
  const controller = service.controller
  assert.ok(controller, 'state:true fixture has a controller')
  assert.ok(service.schedule, 'fixture injected the schedule service')
  service.store.setSettings({ reflection: { enabled: true, cadence: 'daily', time: '23:40' } })
  const chat = controller.state.chatSessionId
  const old = await service.schedule.create({
    title: TITLE,
    prompt: 'OLD REFLECTION PROMPT',
    timing: { kind: 'rrule', rrule: RRULE },
    target: { kind: 'session', sessionId: chat },
  })
  await new Promise(resolve => setTimeout(resolve, 15))

  // state:true startup must bootstrap the schedule, not return before it.
  await service.startup()
  const afterStartup = (await service.schedule.list({ limit: 50 })).items.find(item => item.title === TITLE)
  assert.ok(afterStartup, 'reflection schedule exists after startup')
  assert.equal(afterStartup.prompt, REFLECTION_SCHEDULE_PROMPT)
  assert.notEqual(afterStartup.updatedAt, old.updatedAt, 'stale prompt must be updated')

  // Same prompt: no edit and no updatedAt churn.
  const beforeIdle = afterStartup.updatedAt
  const idle = await service.ensureReflectionSchedule('test-idle')
  assert.equal(idle.ok, true)
  assert.equal(idle.unchanged, true)
  const afterIdle = (await service.schedule.list({ limit: 50 })).items.find(item => item.title === TITLE)
  assert.equal(afterIdle.prompt, REFLECTION_SCHEDULE_PROMPT)
  assert.equal(afterIdle.updatedAt, beforeIdle, 'unchanged prompt must not bump updatedAt')

  // A manual edit to the stored entry is a user override: as long as the
  // reflection settings did not change afterwards, the settings must not
  // overwrite it.
  await service.schedule.edit({ id: afterIdle.id, action: 'update', patch: { prompt: 'STALE AGAIN' } })
  await new Promise(resolve => setTimeout(resolve, 15))
  const stale = (await service.schedule.list({ limit: 50 })).items.find(item => item.title === TITLE)
  const kept = await service.ensureReflectionSchedule('test-user-override')
  assert.equal(kept.ok, true)
  assert.equal(kept.skipped, 'user-override')
  assert.equal((await service.schedule.list({ limit: 50 })).items.find(item => item.title === TITLE).prompt, 'STALE AGAIN')

  // A real settings change makes the settings authoritative again, so the stale
  // prompt and the timing are both refreshed.
  const updated = await service.applyReflectionSettings({ time: '23:50' })
  assert.equal(updated.ok, true, JSON.stringify(updated))
  const fresh = (await service.schedule.list({ limit: 50 })).items.find(item => item.title === TITLE)
  assert.equal(fresh.prompt, REFLECTION_SCHEDULE_PROMPT)
  assert.notEqual(fresh.updatedAt, stale.updatedAt, 'changed prompt must bump updatedAt')
  assert.match(String(fresh.rrule), /T235000/, 'settings change must rewrite the timing')

  console.log('startup schedule ok')
} finally { fixture.cleanup() }
