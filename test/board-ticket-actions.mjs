import assert from 'node:assert/strict'
import { createFixture } from './support/ria-fixture.mjs'

// Board dialog actions. Every action must delegate to the Chat tool path
// (chatResume / chatSteer / chatStopTicket / chatRequest) instead of carrying its
// own state machine, and every action must leave one audit event.

const ticketWith = (fixture, patch) => fixture.service.store.addTicket({
  goal: patch.goal || 'board action ticket',
  acceptance: 'done',
  executor: 'session-board',
  ...patch,
})

const spies = controller => {
  const calls = { resume: [], steer: [], stop: [], request: [] }
  const wrap = (name, bucket) => {
    const original = controller[name].bind(controller)
    controller[name] = async (args, exec) => {
      calls[bucket].push({ args, exec })
      return { ok: true, status: 'working', delegated: name }
    }
    return () => { controller[name] = original }
  }
  const restores = [wrap('chatResume', 'resume'), wrap('chatSteer', 'steer'), wrap('chatStopTicket', 'stop'), wrap('chatRequest', 'request')]
  return { calls, restore: () => restores.forEach(fn => fn()) }
}

// 1. "say" dispatches by status to the existing paths.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    const spy = spies(controller)
    try {
      const blocked = ticketWith(fixture, { status: 'blocked', waitingOn: 'user', blockedReason: '需要你确认' })
      const working = ticketWith(fixture, { status: 'working' })
      const failed = ticketWith(fixture, { status: 'failed' })
      const done = ticketWith(fixture, { status: 'done' })
      const cancelled = ticketWith(fixture, { status: 'cancelled' })

      const r1 = await controller.boardTicketAction({ ticketId: blocked.ticketId, action: 'say', message: '按方案 A 继续' })
      assert.equal(r1.ok, true, JSON.stringify(r1))
      assert.equal(spy.calls.resume.length, 1, 'blocked(user) say resumes with the message')
      assert.equal(spy.calls.resume[0].args.ticketId, blocked.ticketId)
      assert.equal(spy.calls.resume[0].args.message, '按方案 A 继续')

      const r2 = await controller.boardTicketAction({ ticketId: working.ticketId, action: 'say', message: '换个方向' })
      assert.equal(r2.ok, true)
      assert.equal(spy.calls.steer.length, 1, 'working say steers')
      assert.equal(spy.calls.steer[0].args.message, '换个方向')

      const r3 = await controller.boardTicketAction({ ticketId: failed.ticketId, action: 'say', message: '重试并带上这条' })
      assert.equal(r3.ok, true)
      assert.equal(spy.calls.resume.length, 2, 'failed say goes through the retry path (chatResume)')

      const r4 = await controller.boardTicketAction({ ticketId: done.ticketId, action: 'say', message: '做后续' })
      assert.equal(r4.ok, true)
      assert.equal(spy.calls.request.length, 1, 'done say creates a follow-up ticket')
      assert.deepEqual(spy.calls.request[0].args.follows, [done.ticketId])

      const r5 = await controller.boardTicketAction({ ticketId: cancelled.ticketId, action: 'say', message: '继续' })
      assert.equal(r5.ok, false)
      assert.equal(r5.code, 'cancelled_requires_reopen')
      assert.equal(spy.calls.resume.length, 2, 'cancelled say does not silently resume')
    } finally { spy.restore() }
  } finally { fixture.cleanup() }
}

// 2. Illegal transitions are rejected with an explicit code, never a silent 200.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    const spy = spies(controller)
    try {
      const done = ticketWith(fixture, { status: 'done' })
      const blocked = ticketWith(fixture, { status: 'blocked', waitingOn: 'user' })
      const doneToWorking = await controller.boardTicketAction({ ticketId: done.ticketId, action: 'transition', target: 'working' })
      assert.equal(doneToWorking.ok, false)
      assert.equal(doneToWorking.code, 'done_requires_followup')
      assert.ok(doneToWorking.message)

      const badTarget = await controller.boardTicketAction({ ticketId: blocked.ticketId, action: 'transition', target: 'open' })
      assert.equal(badTarget.ok, false)
      assert.equal(badTarget.code, 'invalid_transition')

      const cancelledNoReopen = ticketWith(fixture, { status: 'cancelled' })
      const reopenBlocked = await controller.boardTicketAction({ ticketId: cancelledNoReopen.ticketId, action: 'transition', target: 'working' })
      assert.equal(reopenBlocked.ok, false)
      assert.equal(reopenBlocked.code, 'cancelled_requires_reopen')

      const badAction = await controller.boardTicketAction({ ticketId: blocked.ticketId, action: 'explode' })
      assert.equal(badAction.ok, false)
      assert.equal(badAction.code, 'invalid_action')
    } finally { spy.restore() }
  } finally { fixture.cleanup() }
}

// 3. done -> say really creates a ticket whose follows point at the original.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    const chat = controller.state.chatSessionId
    const original = await controller.requestTicket({ goal: '原始工单', acceptance: 'done' }, { agent: { id: chat } })
    assert.equal(original.ok, true, JSON.stringify(original))
    fixture.service.store.transitionTicket(original.ticketId, 'working', { actor: 'executor', executor: 'session-board' })
    fixture.service.store.transitionTicket(original.ticketId, 'done', { actor: 'executor', executor: 'session-board', resolution: { kind: 'done', summary: 'done', evidence: [] } })

    const result = await controller.boardTicketAction({ ticketId: original.ticketId, action: 'say', message: '基于上一张做后续' })
    assert.equal(result.ok, true, JSON.stringify(result))
    const created = fixture.service.store.ticket(result.ticketId)
    assert.ok(created, 'a follow-up ticket exists: ' + JSON.stringify(result))
    assert.notEqual(created.ticketId, original.ticketId)
    assert.deepEqual(created.follows, [original.ticketId], 'follows points back at the original ticket')
    assert.equal(created.goal, '基于上一张做后续')
  } finally {
    fixture.cleanup()
  }
}

// 4. Every action leaves one audit event with actor, from and to.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    const ticket = ticketWith(fixture, { status: 'blocked', waitingOn: 'user' })
    const spy = spies(controller)
    try {
      await controller.boardTicketAction({ ticketId: ticket.ticketId, action: 'transition', target: 'cancelled', message: '用户在看板取消' })
      const events = fixture.service.routerEvents.query({ limit: 200 }).events
        .filter(item => item.event === 'ticket.board_action' && item.ticketId === ticket.ticketId)
      assert.equal(events.length, 1, 'one audit event per action')
      const payload = events[0].payload
      assert.equal(events[0].actor, 'user')
      assert.equal(payload.from, 'blocked')
      assert.equal(payload.action, 'transition')
      assert.equal(typeof payload.ok, 'boolean')
      assert.ok(payload.to !== undefined)
    } finally { spy.restore() }
  } finally { fixture.cleanup() }
}

// 5. Archived done ticket -> say creates a follow-up ticket without throwing
//    ReferenceError on exec; archived cancelled ticket is still rejected.
{
  const fixture = await createFixture({ stateDefault: true })
  try {
    const controller = fixture.service.controller
    const done = ticketWith(fixture, { status: 'done', resolution: { kind: 'done', summary: 'done', evidence: [] } })
    const cancelled = ticketWith(fixture, { status: 'cancelled' })
    const store = fixture.service.store
    const archivedRows = [store.ticket(done.ticketId), store.ticket(cancelled.ticketId)]
    store.runtime.archive(archivedRows, Date.now())
    store.data.tickets = store.data.tickets.filter(t => t.ticketId !== done.ticketId && t.ticketId !== cancelled.ticketId)
    store.save()
    assert.equal(fixture.service.store.ticket(done.ticketId), undefined, 'done ticket moved out of active store')

    const spy = spies(controller)
    try {
      const rDone = await controller.boardTicketAction({ ticketId: done.ticketId, action: 'say', message: '归档后继续' })
      assert.equal(rDone.ok, true, JSON.stringify(rDone))
      assert.equal(rDone.archived, true)
      assert.equal(rDone.followedTicketId, done.ticketId)
      assert.equal(spy.calls.request.length, 1)
      assert.deepEqual(spy.calls.request[0].args.follows, [done.ticketId])
      assert.equal(spy.calls.request[0].exec.source, 'board')

      const rCancelled = await controller.boardTicketAction({ ticketId: cancelled.ticketId, action: 'say', message: '不该跟随已取消归档单' })
      assert.equal(rCancelled.ok, false)
      assert.equal(rCancelled.code, 'cancelled_requires_reopen')
      assert.equal(spy.calls.request.length, 1)
    } finally { spy.restore() }
  } finally { fixture.cleanup() }
}

console.log('board ticket actions ok')
