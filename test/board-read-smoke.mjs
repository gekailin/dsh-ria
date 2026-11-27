import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createFixture } from './support/ria-fixture.mjs'
import { installBoardMethods } from '../lib/board/board-methods.mjs'
import { handleRiaHttp } from '../lib/http/router.mjs'

// Board read-path smoke test (P0 regression guard).
//
// The lib/index.js split moved board methods into lib/board/board-methods.mjs
// but dropped their normalizeTicket import, so the board only failed at runtime
// (ReferenceError inside boardTicketMap) while every unit test stayed green.
// The same split left other modules referencing symbols they no longer had, so
// this file also drives the other real entry points the split touched.

const fixture = await createFixture({ stateDefault: true })
try {
  await fixture.service.ensure()

  // 1. The real board read entry must load and return the documented shape.
  const board = await fixture.service.boardData({ limit: 5 })
  assert.equal(board.ok !== false, true, 'boardData must not fail')
  assert.ok(Array.isArray(board.tickets), 'board.tickets must be an array')

  // 2. Archive records are normalized through normalizeTicket; a missing import
  //    here is exactly the production ReferenceError. A minimal host instance is
  //    enough to execute that branch without seeding an archive file.
  class BoardHost {}
  installBoardMethods(BoardHost)
  const host = new BoardHost()
  host.tickets = {
    historyRecords: () => [{ ticket: { ticketId: 'ticket_board_smoke', status: 'done', goal: 'smoke', closedAt: 1 } }],
    tickets: () => [],
  }
  const byId = host.boardTicketMap()
  assert.ok(byId instanceof Map, 'boardTicketMap returns a Map')
  const normalized = byId.get('ticket_board_smoke')
  assert.ok(normalized, 'archived ticket is normalized into the map')
  assert.equal(normalized.ticketId, 'ticket_board_smoke')
  assert.equal(normalized.status, 'done')

  // 3. User-message intake (ria-store.captureIntake) used textOfContent, which
  //    the store lost in the same split.
  const intake = fixture.service.store.captureIntake({
    message: { id: 'msg_board_smoke', content: [{ type: 'text', text: 'smoke intake' }], source: {} },
    sessionId: 'session-board-smoke',
    turn: 3,
  })
  assert.ok(intake && intake.ticket, 'captureIntake creates an intake ticket')
  assert.equal(intake.deduped, false)
  assert.equal(intake.ticket.status, 'intake')

  // 4. Reflection status (reflection/service-methods) used module locals the
  //    extraction dropped (NEVER_ABORTED and friends).
  const reflection = await fixture.service.reflectionActive()
  assert.equal(reflection.live, false, 'no live reflection run in a fresh fixture')

  // 5. The reflection run route (http/router) used now()/reflectionDate(); it
  //    must answer instead of throwing.
  const body = JSON.stringify({ force: true })
  const req = Readable.from([Buffer.from(body)])
  req.method = 'POST'
  req.url = 'http://127.0.0.1:3080/api/reflection/run'
  req.headers = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }
  req.socket = { remoteAddress: '127.0.0.1' }
  const state = { status: 0, body: '' }
  const res = {
    statusCode: 0,
    setHeader() {},
    getHeader() { return undefined },
    end(chunk) { state.status = res.statusCode; if (chunk) state.body += chunk },
  }
  handleRiaHttp(fixture.service, req, res)
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.ok(state.status === 200 || state.status === 202, 'reflection run route answered: ' + state.status + ' ' + state.body.slice(0, 200))
  assert.equal(state.body.includes('is not defined'), false, 'route must not leak a ReferenceError')

  console.log('board read smoke ok')
} finally {
  fixture.cleanup()
}
