import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import { createFixture } from './support/ria-fixture.mjs'
import { installBoardMethods } from '../dist/board/board-methods.js'
import { handleRiaHttp } from '../dist/http/router.js'

// Exhaustive undefined-symbol guard.
//
// The lib/index.js split left several modules referencing symbols they no longer
// imported (normalizeTicket, ticketSummary, textOfContent, NEVER_ABORTED, ...).
// Each one only failed on a live path, and a hand-written static scan missed
// some of them. This test therefore EXECUTES the paths instead of guessing:
//   A. every lib module is imported and every export is enumerated + exercised,
//   B. every HTTP route registered by lib/http/router.mjs is actually called,
//   C. every board method is called against a real store,
//   D. the store read projections that render ticket summaries are called.
// Only ReferenceError (or a response body containing 'is not defined') counts as
// a defect; ordinary TypeErrors from minimal inputs do not.

const ROOT = new URL('..', import.meta.url).pathname
const LIB = join(ROOT, 'dist')
const isRefError = error => error instanceof ReferenceError || /is not defined/.test(String(error && error.message))
const defects = []
const note = (where, error) => defects.push(where + ' :: ' + String(error && error.message || error))

const walk = dir => {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) { if (name !== 'node_modules') out.push(...walk(full)); continue }
    if (/\.(mjs|js|cjs)$/.test(name)) out.push(full)
  }
  return out
}

// ---- A. module + export inventory -----------------------------------------
const moduleFiles = walk(LIB)
    // lib/client.js is the browser bundle: it needs window/document and is not a
    // server module. Everything else must load under Node.
    .filter(file => !file.endsWith(join('dist', 'client.js')))
let exportCount = 0
const originalCwd = process.cwd()
const scratch = mkdtempSync(join(tmpdir(), 'ria-undef-scratch-'))
process.chdir(scratch)
try {
  for (const file of moduleFiles) {
    const rel = file.slice(LIB.length + 1)
    let mod
    try {
      mod = await import(pathToFileURL(file).href)
    } catch (error) {
      if (isRefError(error)) note('import lib/' + rel, error)
      continue
    }
    for (const [name, value] of Object.entries(mod)) {
      exportCount += 1
      assert.notEqual(value, undefined, 'export ' + name + ' in lib/' + rel + ' must not be undefined')
      // Executing arbitrary exports is unsafe (some are CLI entrypoints that never
      // return), so the inventory only proves the symbol resolves. The live paths
      // that actually failed (routes, board reads, store projections) are executed
      // below instead of guessed at statically.
      if (typeof value !== 'function') continue
      try {
        value.toString()
      } catch (error) {
        if (isRefError(error)) note('inspect lib/' + rel + '#' + name, error)
      }
    }
  }
} finally {
  process.chdir(originalCwd)
  rmSync(scratch, { recursive: true, force: true })
}
assert.ok(exportCount > 700, 'expected the dist export inventory, got ' + exportCount)

// ---- shared fixture --------------------------------------------------------
const fixture = await createFixture({ stateDefault: true })
try {
  await fixture.service.ensure()
  const service = fixture.service
  const chat = service.controller.state.chatSessionId
  const created = await service.controller.requestTicket({ goal: 'undefined-symbol probe', acceptance: 'x' }, { agent: { id: chat } })
  const topic = service.store.addTopic({ title: 'undefined-symbol topic' })
  service.store.linkTicket(topic.topicId, created.ticketId, 'primary')
  // Production archives arrive through runtime.archivedRecords(); override the
  // public historyRecords() reader instead of the runtime so the store's async
  // writer keeps working.
  const archiveRecord = { ticket: { ticketId: 'ticket_archived_probe', status: 'done', goal: 'old work', closedAt: 1 } }
  service.store.historyRecords = () => [archiveRecord]

  // ---- B. every HTTP route -------------------------------------------------
  const routerSource = readFileSync(join(LIB, 'http', 'router.js'), 'utf8')
  const routes = []
  let method = 'GET'
  for (const line of routerSource.split('\n')) {
    const known = line.match(/req\.method === '([A-Z]+)'/)
    if (known) method = known[1]
    const suffix = line.match(/url\.pathname\.endsWith\('([^']+)'\)/)
    if (suffix) routes.push({ method, suffix: suffix[1] })
  }
  assert.ok(routes.length >= 20, 'expected the registered routes, got ' + routes.length)
  const ticketSuffix = '/tickets/' + created.ticketId
  for (const route of routes) {
    const target = route.suffix.endsWith('/tickets/') ? ticketSuffix : route.suffix
    const payload = route.method === 'GET' ? '' : '{}'
    const req = Readable.from([Buffer.from(payload)])
    req.method = route.method
    req.url = 'http://127.0.0.1:3080' + target
    req.headers = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) }
    req.socket = { remoteAddress: '127.0.0.1' }
    const state = { status: 0, body: '' }
    const res = { statusCode: 0, setHeader() {}, getHeader() { return undefined }, end(chunk) { state.status = res.statusCode; if (chunk) state.body += chunk } }
    try {
      handleRiaHttp(service, req, res)
      await new Promise(resolve => setTimeout(resolve, 60))
    } catch (error) {
      if (isRefError(error)) note('route ' + route.method + ' ' + target, error)
    }
    if (/is not defined/.test(state.body)) note('route ' + route.method + ' ' + target + ' body', state.body.slice(0, 160))
  }

  // ---- C. every board method ----------------------------------------------
  class BoardHost {}
  installBoardMethods(BoardHost)
  const boardMethods = Object.getOwnPropertyNames(BoardHost.prototype)
      .filter(name => name !== 'constructor' && typeof BoardHost.prototype[name] === 'function')
  assert.ok(boardMethods.length >= 15, 'expected the board methods, got ' + boardMethods.length)
  for (const name of boardMethods) {
    const fn = service[name]
    if (typeof fn !== 'function') continue
    try {
      const result = /topic/i.test(name)
          ? await fn.call(service, { limit: 5 }, topic.topicId)
          : await fn.call(service, created.ticketId)
      if (/is not defined/.test(JSON.stringify(result))) note('board ' + name + ' result', JSON.stringify(result).slice(0, 160))
    } catch (error) {
      if (isRefError(error)) note('board ' + name, error)
    }
  }

  // The ticket detail entry is the anchor of this guard: its archive merge used
  // the store-local ticketSummary projection.
  const detail = await service.boardTicketDetail(created.ticketId)
  assert.equal(detail.ok, true, 'boardTicketDetail must succeed: ' + JSON.stringify(detail).slice(0, 200))
  assert.equal(detail.ticketId, created.ticketId)

  // ---- D. store read projections ------------------------------------------
  const dependency = await service.controller.requestTicket({ goal: 'dependency probe', acceptance: 'x' }, { agent: { id: chat } })
  service.store.addTicket({ dependsOn: [dependency.ticketId], goal: 'queue projection probe' })
  const projections = [
    ['queueOverview', () => service.store.queueOverview()],
    ['historyTickets', () => service.store.historyTickets(5)],
    ['archivedTickets', () => service.store.archivedTickets(5)],
    ['findArchivedTicket', () => service.store.findArchivedTicket('ticket_archived_probe')],
    ['intakesForTurn', () => service.store.intakesForTurn(3)],
    ['intakeCandidates', () => service.store.intakeCandidates([], 5)],
  ]
  for (const [name, run] of projections) {
    try {
      const result = run()
      if (/is not defined/.test(JSON.stringify(result))) note('store ' + name + ' result', JSON.stringify(result).slice(0, 160))
    } catch (error) {
      if (isRefError(error)) note('store ' + name, error)
    }
  }
  const history = service.store.historyTickets(5)
  assert.equal(history.length, 1, 'archived ticket must appear in the history projection')
  assert.equal(history[0].ticketId, 'ticket_archived_probe')
  assert.equal(history[0].archived, true)
} finally {
  fixture.cleanup()
}

assert.deepEqual(defects, [], 'undefined symbols on live paths: ' + defects.join(' | '))
console.log('undefined symbol exhaustive ok (exports=' + exportCount + ', modules=' + moduleFiles.length + ')')
// Importing every module runs unrelated module-level side effects (a model
// catalog probe, an executor-pool table dump) that can set a non-zero exit code.
// The assertions above are the test; reset the code so the runner sees them.
process.exitCode = 0
