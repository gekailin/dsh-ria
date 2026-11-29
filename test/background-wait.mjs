import assert from 'node:assert/strict'
import { createFixture } from './support/ria-fixture.mjs'

// blocked(waitingOn=background): the executor ended its turn while a background
// job it started is still running. No human decision is needed, so it must not be
// reported as blocked(user), must not notify the Chat, resumes on the wake-up
// turn, and fails with job_timeout after 30 minutes.

const mk = (fixture, patch = {}) => fixture.service.store.addTicket({
  status: 'working', executor: 'session-bg', goal: 'background wait', acceptance: 'done', ...patch,
})

// 1. The state machine accepts blocked(background).
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const ticket = mk(fixture)
    const moved = fixture.service.store.transitionTicket(ticket.ticketId, 'blocked', {
      actor: 'router', executor: 'session-bg', waitingOn: 'background', blockedReason: '等待后台任务',
    })
    assert.equal(moved.ok, true, JSON.stringify(moved))
    assert.equal(fixture.service.store.ticket(ticket.ticketId).waitingOn, 'background')
  } finally { fixture.cleanup() }
}

// 2. A verdict-blocked turn with a running job parks as background, silently.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    const ticket = mk(fixture)
    fixture.service.runningBackgroundJobs = () => [{ id: 'bash-d4b60edd81be45c8', status: 'running' }]
    const settled = await controller.settleBlockedReport(
      fixture.service.store.ticket(ticket.ticketId),
      { summary: '后台运行中，完成后汇总', question: '', verdictOverride: true },
      'session-bg',
    )
    assert.equal(settled.ok, true, JSON.stringify(settled))
    assert.equal(settled.waitingOn, 'background')
    const after = fixture.service.store.ticket(ticket.ticketId)
    assert.equal(after.status, 'blocked')
    assert.equal(after.waitingOn, 'background')
    assert.equal(after.attention == null, true, 'no user question is attached')
    const events = fixture.service.routerEvents.query({ limit: 200 }).events.filter(item => item.ticketId === ticket.ticketId)
    assert.equal(events.some(item => item.event === 'ticket.blocked.background'), true, 'the background park is recorded')
    assert.equal(events.some(item => item.event === 'notice.delivered' || item.event === 'ticket.blocked.notified'), false, 'the user is not notified')
  } finally { fixture.cleanup() }
}

// 3. No running job keeps the old behaviour (blocked on the user).
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    const ticket = mk(fixture)
    fixture.service.runningBackgroundJobs = () => []
    const settled = await controller.settleBlockedReport(
      fixture.service.store.ticket(ticket.ticketId),
      { summary: '请选择方案 A 还是 B', question: '选哪个？', verdictOverride: true },
      'session-bg',
    )
    assert.equal(settled.waitingOn, 'user')
    assert.equal(fixture.service.store.ticket(ticket.ticketId).waitingOn, 'user')
  } finally { fixture.cleanup() }
}

// 4. The wake-up turn resumes the ticket (event driven, no polling).
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const ticket = mk(fixture)
    fixture.service.store.transitionTicket(ticket.ticketId, 'blocked', {
      actor: 'router', executor: 'session-bg', waitingOn: 'background', blockedReason: '等待后台任务',
    })
    const resumed = fixture.service.resumeBackgroundWait('session-bg')
    assert.equal(resumed, 1)
    const after = fixture.service.store.ticket(ticket.ticketId)
    assert.equal(after.status, 'working')
    assert.equal(after.waitingOn, 'executor')
    const events = fixture.service.routerEvents.query({ limit: 200 }).events.filter(item => item.ticketId === ticket.ticketId)
    assert.equal(events.some(item => item.event === 'ticket.background.resumed'), true)
    // A second turn/start is a no-op.
    assert.equal(fixture.service.resumeBackgroundWait('session-bg'), 0)
  } finally { fixture.cleanup() }
}

// 5. Past 30 minutes the wait becomes a real failure the Chat hears about.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const ticket = mk(fixture)
    fixture.service.store.transitionTicket(ticket.ticketId, 'blocked', {
      actor: 'router', executor: 'session-bg', waitingOn: 'background', blockedReason: '等待后台任务',
    })
    const stored = fixture.service.store.ticket(ticket.ticketId)
    stored.updatedAt = Date.now() - 31 * 60 * 1000
    fixture.service.store.save()
    const failed = fixture.service.reconcileBackgroundWaits('test')
    assert.equal(failed, 1)
    const after = fixture.service.store.ticket(ticket.ticketId)
    assert.equal(after.status, 'failed')
    assert.equal(after.failure && after.failure.code, 'job_timeout')
    const events = fixture.service.routerEvents.query({ limit: 200 }).events.filter(item => item.ticketId === ticket.ticketId)
    assert.equal(events.some(item => item.event === 'ticket.background.timeout'), true)
  } finally { fixture.cleanup() }
}

// 6. A fresh background wait is not timed out.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const ticket = mk(fixture)
    fixture.service.store.transitionTicket(ticket.ticketId, 'blocked', {
      actor: 'router', executor: 'session-bg', waitingOn: 'background', blockedReason: '等待后台任务',
    })
    assert.equal(fixture.service.reconcileBackgroundWaits('test'), 0)
    assert.equal(fixture.service.store.ticket(ticket.ticketId).status, 'blocked')
  } finally { fixture.cleanup() }
}

// 7. The board labels a background wait as running, not as a human blocker.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const ticket = mk(fixture)
    fixture.service.store.transitionTicket(ticket.ticketId, 'blocked', {
      actor: 'router', executor: 'session-bg', waitingOn: 'background', blockedReason: '等待后台任务',
    })
    const map = await fixture.service.boardData()
    const row = (map.tickets || []).find(item => item.ticketId === ticket.ticketId)
    assert.ok(row, 'the board lists the ticket')
    assert.equal(row.waitingOn, 'background')
    assert.equal(row.waitingOnLabel, '运行中')
  } finally { fixture.cleanup() }
}

console.log('background wait ok')
