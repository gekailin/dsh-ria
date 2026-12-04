import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createFixture } from './support/ria-fixture.mjs'

const fixture = await createFixture({ stateDefault: true })
try {
  const controller = fixture.service.controller
  const chat = controller.state.chatSessionId
  const request = await controller.requestTicket({ goal: 'reflect canonical', acceptance: 'report' }, { agent: { id: chat } }, { mode: 'reflection' })
  assert.equal(request.ok, true, JSON.stringify(request))
  const forDate = '2026-11-20'
  controller.state.setTicketMeta(request.ticketId, { reflectionForDate: forDate })
  const advisor = controller.advisor('global').sessionId
  const plan = await fixture.callAs(advisor, 'ria_ticket_plan', { ticketId: request.ticketId, summary: 'reflect', steps: ['read'] })
  assert.equal(plan.ok, true, JSON.stringify(plan))
  const dispatched = await fixture.callAs(advisor, 'ria_ticket_dispatch', { ticketId: request.ticketId })
  assert.equal(dispatched.ok, true, JSON.stringify(dispatched))
  const summary = '# 反思报告\n\ncanonical body'
  const report = await fixture.callAs(dispatched.executorSessionId, 'ria_executor_report', {
    ticketId: request.ticketId, status: 'done', summary, evidence: ['artifacts/report.md'],
  })
  assert.equal(report.ok, true, JSON.stringify(report))
  const target = join(fixture.stateDir, 'reflections', forDate + '.md')
  assert.ok(existsSync(target))
  const written = readFileSync(target, 'utf8')
  assert.match(written, /canonical body/)
  assert.match(written, /artifacts\/report\.md/)

  const service = fixture.service
  const status = service.reflectionRunSummary({ forDate, reportFinal: join(fixture.stateDir, 'reflections', 'runs', 'missing', 'report.final.md'), status: 'completed' })
  assert.equal(status.reportPath, target, 'status falls back to the canonical report when report.final.md is absent')
  assert.ok(existsSync(status.reportPath))
  const same = service.writeReflectionCanonicalFromTicket(request.ticketId, { summary, evidence: ['artifacts/report.md'] })
  assert.equal(same.skipped, true)
  assert.equal(same.reason, 'same_content')
  const before = readFileSync(target, 'utf8')
  const different = service.writeReflectionCanonicalFromTicket(request.ticketId, { summary: 'different report', evidence: ['other.md'] })
  assert.equal(different.skipped, false)
  assert.equal(different.reason, 'different_content')
  assert.ok(existsSync(different.executorPath))
  assert.equal(readFileSync(target, 'utf8'), before)

  // A retry with a disk draft must never overwrite today's formal report.
  const retrySource = join(fixture.stateDir, 'retry-draft.md')
  const { writeFileSync: writeRetry } = await import('node:fs')
  writeRetry(retrySource, '# retry report\n\nsecond attempt\n')
  service.reflections.set(request.ticketId, { reportFinal: retrySource })
  const refused = service.writeReflectionCanonicalFromTicket(request.ticketId, {})
  assert.equal(refused.reason, 'already_completed')
  assert.equal(readFileSync(target, 'utf8'), before, 'unforced retry must not touch canonical')
  const forced = service.writeReflectionCanonicalFromTicket(request.ticketId, {}, { force: true })
  assert.equal(forced.reason, 'written')
  assert.match(forced.path, /2026-11-20\.r2\.md$/)
  assert.equal(readFileSync(target, 'utf8'), before, 'forced retry publishes r2, never overwrites')

  // Settlement path calls writeReflectionCanonicalFromTicket(ticketId, report)
  // without passing { force }; it must inherit meta.reflectionForce.
  writeRetry(retrySource, '# retry report\n\nthird attempt via meta\n')
  controller.state.setTicketMeta(request.ticketId, { reflectionForce: true })
  const forcedViaMeta = service.writeReflectionCanonicalFromTicket(request.ticketId, {})
  assert.equal(forcedViaMeta.reason, 'written')
  assert.match(forcedViaMeta.path, /2026-11-20\.r3\.md$/)
  assert.equal(readFileSync(target, 'utf8'), before, 'meta.reflectionForce publishes r3 without overwriting')

  // Verify run stats (compressedBytesRead / decompressedBytesRead / durationMs) are applied to front matter when writing canonical from a draft.
  const runDate = '2026-11-21'
  const runReq = await controller.requestTicket({ goal: 'reflect stats', acceptance: 'report' }, { agent: { id: chat } }, { mode: 'reflection' })
  controller.state.setTicketMeta(runReq.ticketId, { reflectionForDate: runDate })
  const draftPath = join(fixture.stateDir, 'reflections', 'runs', runReq.ticketId, 'report.partial.md')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  mkdirSync(join(fixture.stateDir, 'reflections', 'runs', runReq.ticketId), { recursive: true })
  writeFileSync(draftPath, [
    '---',
    'schema: 2',
    'date: ' + runDate,
    'compressedBytesRead: 0',
    'decompressedBytesRead: 0',
    'durationMs: 0',
    '---',
    '## 一句话',
    'stats check',
    '',
  ].join('\n'))
  service.reflections.set(runReq.ticketId, {
    runId: runReq.ticketId,
    forDate: runDate,
    createdAt: 1000,
    closedAt: 4500,
    reportPartial: draftPath,
    stats: { compressedBytesRead: 1234, decompressedBytesRead: 56789 },
  })
  const statsWritten = service.writeReflectionCanonicalFromTicket(runReq.ticketId, {})
  assert.equal(statsWritten.skipped, false)
  const statsContent = readFileSync(join(fixture.stateDir, 'reflections', runDate + '.md'), 'utf8')
  assert.match(statsContent, /compressedBytesRead: 1234/)
  assert.match(statsContent, /decompressedBytesRead: 56789/)
  assert.match(statsContent, /durationMs: 3500/)

  console.log('reflection canonical ok')
} finally {
  fixture.cleanup()
}