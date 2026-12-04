import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createFixture } from './support/ria-fixture.mjs'

const fixture = await createFixture({
  stateDefault: true,
  extraSessions: [
    { sessionId: 'session-unwatched', running: false, blank: false, updatedAt: 5, cwd: '/tmp', projections: { values: { title: 'Unwatched' } } },
    { sessionId: 'session-watched', running: false, blank: false, updatedAt: 6, cwd: '/tmp', projections: { values: { title: 'Watched' } } },
    { sessionId: 'session-inactive', running: false, blank: false, updatedAt: 7, cwd: '/tmp', projections: { values: { title: 'Inactive' } } },
  ],
})
const settle = () => new Promise(resolve => setTimeout(resolve, 20))
try {
  const controller = fixture.service.controller
  const chat = fixture.service.controller.state.chatSessionId
  const notices = () => fixture.prompts.filter(item => String(item.sessionId) === String(chat)).map(item => String(item.content[0].text))
  const events = () => fixture.service.routerEvents.query({ limit: 200 }).events
  const suppressed = kind => events().filter(item => item.event === 'notice.suppressed' && item.payload && item.payload.kind === kind)

  // Unwatched ordinary session: question and approval are silent but traced.
  let before = notices().length
  await fixture.emit(
    'user-questions/request',
    { agent: { id: 'session-unwatched' }, questions: [{ id: 'q-unwatched', question: 'which option?' }], signal: new AbortController().signal },
    async () => ({ answers: [] }),
  )
  await settle()
  assert.equal(notices().length, before)
  const qEvents = suppressed('question').filter(item => item.sessionId === 'session-unwatched')
  assert.equal(qEvents.length, 1, JSON.stringify(events()))
  assert.match(qEvents[0].payload.question, /which option/)

  await fixture.emit('tools/pre-execute', { agent: { id: 'session-unwatched' }, name: 'bash', callId: 'unwatched-approval', arguments: { command: 'git status' } }, async () => ({ kind: 'enter' }))
  before = notices().length
  await fixture.emit(
    'approval/request',
    { agent: { id: 'session-unwatched' }, toolName: 'bash', callId: 'unwatched-approval', reason: 'read', signal: new AbortController().signal },
    async () => 'rejected',
  )
  await settle()
  assert.equal(notices().length, before, 'unwatched approval adds no notice')
  const aEvents = suppressed('approval').filter(item => item.sessionId === 'session-unwatched')
  assert.equal(aEvents.length, 1, JSON.stringify(events()))
  assert.equal(aEvents[0].reason, 'unwatched')

  // An explicitly removed (inactive) registration: approval and ask are silent.
  controller.coManagement.add({ sessionId: 'session-inactive', title: 'Inactive' })
  controller.coManagement.remove({ sessionId: 'session-inactive' })
  before = notices().length
  await fixture.emit(
    'approval/request',
    { agent: { id: 'session-inactive' }, toolName: 'bash', callId: 'inactive-approval', reason: 'inactive', signal: new AbortController().signal },
    async () => 'rejected',
  )
  await fixture.emit(
    'user-questions/request',
    { agent: { id: 'session-inactive' }, questions: [{ id: 'q-inactive', question: 'inactive question?' }], signal: new AbortController().signal },
    async () => ({ answers: [] }),
  )
  await settle()
  assert.equal(notices().length, before, 'inactive co-managed session must not notify approval or ask')
  assert.equal(suppressed('approval').filter(item => item.sessionId === 'session-inactive').length, 1)
  assert.equal(suppressed('question').filter(item => item.sessionId === 'session-inactive').length, 1)

  // Watched session: only the co-management notice, never the generic one.
  controller.coManagement.add({ sessionId: 'session-watched', title: 'Watched' })
  before = notices().length
  await fixture.emit(
    'user-questions/request',
    { agent: { id: 'session-watched' }, questions: [{ id: 'q-watched', question: 'which watched option?' }], signal: new AbortController().signal },
    async () => ({ answers: [] }),
  )
  await settle()
  const questionNotices = notices().slice(before)
  assert.equal(questionNotices.filter(text => text.includes('【协管·Watched】在等你回答')).length, 1)
  assert.equal(questionNotices.filter(text => text.includes('需要你')).length, 0)
  assert.equal(suppressed('question').some(item => item.sessionId === 'session-watched'), false)

  await fixture.emit('tools/pre-execute', { agent: { id: 'session-watched' }, name: 'bash', callId: 'watched-approval', arguments: { command: 'git status' } }, async () => ({ kind: 'enter' }))
  before = notices().length
  const watchedApproval = await fixture.emit(
    'approval/request',
    { agent: { id: 'session-watched' }, toolName: 'bash', callId: 'watched-approval', reason: 'read', signal: new AbortController().signal },
    async () => 'rejected',
  )
  await settle()
  assert.equal(watchedApproval, 'allowed-once')
  const approvalNotices = notices().slice(before)
  assert.equal(approvalNotices.filter(text => text.includes('【协管·Watched】已自动放行低风险提权')).length, 1)
  assert.equal(approvalNotices.filter(text => text.includes('需要你决定的提权')).length, 0)
  assert.equal(suppressed('approval').some(item => item.sessionId === 'session-watched'), false)

  // Role sessions remain silent and are traced as suppressed.
  const advisor = await fixture.advisorSession()
  const executor = (await controller.ensureExecutor('global')).sessionId
  for (const id of [chat, advisor, executor]) {
    before = notices().length
    const beforeEvents = events().length
    await fixture.emit(
      'user-questions/request',
      { agent: { id }, questions: [{ id: 'q-role', question: 'role question?' }], signal: new AbortController().signal },
      async () => ({ answers: [] }),
    )
    await settle()
    assert.equal(notices().length, before)
    assert.equal(events().length, beforeEvents + 1, 'role sessions are suppressed with a diagnostic event')
  }

  console.log('state notice scope ok')
} finally {
  fixture.cleanup()
}