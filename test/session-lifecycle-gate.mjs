import assert from 'node:assert/strict'
import { createFixture } from './support/ria-fixture.mjs'
import { noticeText } from '../lib/core/notice.mjs'

const fixture = await createFixture({ stateDefault: true })
try {
  const controller = fixture.service.controller
  const id = 'session-53d5a84b-def1-4dc3-8df2-ef9e2463c63a'
  const notices = []
  const claw = []
  controller.notifyChat = async message => { notices.push(noticeText(message)); return true }
  controller.notifyClawStatus = async message => { claw.push(noticeText(message)); return true }
  const lifecycle = () => notices.filter(text => /^🔔 #会话 异常结束/.test(text))
  const tick = () => new Promise(resolve => setTimeout(resolve, 80))
  const suppressed = () => fixture.service.routerEvents.query({ sessionId: id, type: 'notice.suppressed', limit: 50 }).events
    .filter(event => event.payload && event.payload.kind === 'session-lifecycle')
  const ensureExecutor = () => controller.state.addExecutor(id, {
    kind: 'co-managed', executorType: 'work', status: 'idle', currentTicketId: null, cwd: '/tmp',
  })

  ensureExecutor()
  // No active watch, no ticket, no active turn: silent.
  assert.equal(controller.shouldNotifyLifecycle(id), false)
  assert.equal(controller.notifyTicketlessAbnormalEnd(id, 1, 'error', 'PI_AI_ERROR: Response incomplete'), false)
  assert.equal(lifecycle().length, 0)
  assert.ok(suppressed().some(event => event.reason === 'lifecycle_unmanaged'))

  // Active co-management: notify.
  controller.coManagement.add({ sessionId: id, title: 'Alpha' })
  assert.equal(controller.shouldNotifyLifecycle(id), true)
  assert.equal(controller.notifyTicketlessAbnormalEnd(id, 2, 'error', 'PI_AI_ERROR: Response incomplete'), true)
  assert.equal(lifecycle().length, 1, JSON.stringify(notices))

  // Same session + same normalized error kind within 30m: suppress.
  assert.equal(controller.notifyTicketlessAbnormalEnd(id, 3, 'error', 'PI_AI_ERROR: Response incomplete'), false)
  assert.equal(lifecycle().length, 1)
  assert.ok(suppressed().some(event => event.reason === 'lifecycle_duplicate'))

  // Different normalized kind is a separate bucket.
  assert.equal(controller.notifyTicketlessAbnormalEnd(id, 4, 'error', 'TIMEOUT: server_error'), true)
  assert.equal(lifecycle().length, 2)

  // After the 30m window the same kind may notify again.
  controller.lifecycleNoticeAt.set(id + '|pi_ai_error', Date.now() - 31 * 60 * 1000)
  assert.equal(controller.notifyTicketlessAbnormalEnd(id, 5, 'error', 'PI_AI_ERROR: Response incomplete'), true)
  assert.equal(lifecycle().length, 3)

  // An inactive watch is still silent, even when a working ticket exists:
  // shouldNotifyLifecycle is true for the ticket exception, but the ticket
  // settlement path owns that notification.
  controller.coManagement.remove({ sessionId: id })
  const ticket = fixture.service.store.addTicket({ status: 'working', executor: id, waitingOn: 'executor', goal: 'working' })
  controller.state.setTicketMeta(ticket.ticketId, { phase: 'working', executorId: id })
  controller.state.addExecutor(id, { status: 'working', currentTicketId: ticket.ticketId, cwd: '/tmp' })
  assert.equal(controller.shouldNotifyLifecycle(id), true)
  assert.equal(controller.notifyTicketlessAbnormalEnd(id, 6, 'error', 'TIMEOUT: server_error'), false)
  assert.equal(lifecycle().length, 3, 'ticket-bearing session must not emit a second lifecycle notice')
  const beforeTicketNotice = notices.length
  controller.onSessionEvent({ header: { id } }, { type: 'turn/end', time: 20, data: { turn: 7, reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'server_error' } } } })
  await tick()
  assert.ok(notices.length > beforeTicketNotice, 'working-ticket failure must still reach Chat via ticket settlement')
  assert.match(notices.at(-1), /failed|blocked|异常结束/)

  // Active turn is also a keep-alive exception.
  const id2 = 'session-active-turn'
  controller.state.addExecutor(id2, { kind: 'co-managed', executorType: 'work', status: 'working', currentTicketId: null, cwd: '/tmp' })
  controller.turnStartedAt.set(id2, Date.now())
  assert.equal(controller.shouldNotifyLifecycle(id2), true)
  assert.equal(controller.notifyTicketlessAbnormalEnd(id2, 1, 'aborted', 'aborted(user)'), true)
  controller.turnStartedAt.delete(id2)
  assert.equal(lifecycle().length, 4)

  console.log('session lifecycle gate ok')
} finally { fixture.cleanup() }
