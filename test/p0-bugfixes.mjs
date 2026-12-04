import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RiaStore } from '../dist/index.js'
import { StateStore } from '../dist/store/store.js'
import { SqliteTicketRuntime } from '../dist/state/sqlite/runtime.js'
import { applyMigrations } from '../dist/state/sqlite/schema.js'
import { openDatabase } from '../dist/state/sqlite/db.js'
import { TicketRepository } from '../dist/state/tickets-repository.js'
import { StateWriter } from '../dist/state/writer.js'
import { candidateWorkOrderTools, unknownWorkOrderTools } from '../dist/tools/tool-catalog.js'
import { QqBotService } from '../dist/channels/qq-bot.js'
import { WechatService } from '../dist/wechat/service.js'
import { normalizeRouterScores } from '../dist/router/decide.js'

// 1. StateStore.ticketMeta read-your-own-writes inside a SQLite transaction
{
  const dir = mkdtempSync(join(tmpdir(), 'ria-p0-ryow-'))
  try {
    const dbPath = join(dir, 'ria.sqlite')
    const initDb = openDatabase(dbPath, { create: true })
    applyMigrations(initDb)
    initDb.close()
    const store = new RiaStore(dir)
    const state = new StateStore(dir, { eventLog: false })
    const runtime = new SqliteTicketRuntime({ stateDir: dir })
    runtime.attachStore(store)
    runtime.attachState(state)
    const writer = new StateWriter()
    const repo = new TicketRepository(store, writer, { transaction: fn => runtime.transaction(fn) })
    repo.attachState(state)

    const ticket = store.addTicket({ title: 'ryow check', kind: 'work', summary: 'test' })
    let seenInsideTx = null
    repo.runSync('test.ryow', () => {
      state.setTicketMeta(ticket.ticketId, { scope: 'project', projectId: 'proj-ryow', reviewedRevision: 7 })
      seenInsideTx = state.ticketMeta(ticket.ticketId)
    })
    assert.equal(seenInsideTx?.projectId, 'proj-ryow')
    assert.equal(seenInsideTx?.reviewedRevision, 7)
    runtime.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 2. tool-catalog.mjs regex recognizes sage_topic and session_list separately
{
  const found = candidateWorkOrderTools('call sage_topic then session_list and ria_sage_topic')
  assert.ok(found.includes('sage_topic'), 'sage_topic should be detected')
  assert.ok(found.includes('session_list'), 'session_list should be detected')
  const unknown = unknownWorkOrderTools('use sage_topic and session_list')
  assert.deepEqual(unknown.sort(), ['sage_topic', 'session_list'])
}

// 3. QqBotService handles agent/inbox/spliced.inserted array and source.rpcId
{
  const dir = mkdtempSync(join(tmpdir(), 'ria-p0-qq-'))
  try {
    const pausedReasons = []
    const qq = new QqBotService({
      ctx: { on: () => () => {} },
      stateDir: dir,
      getRiaId: () => 'ria-1',
      autoPauseEnabled: () => true,
      onAutoPause: (reason) => pausedReasons.push(reason),
    })
    qq.onSessionEvent(
      { header: { id: 'ria-1' } },
      {
        type: 'agent/inbox/spliced',
        data: {
          inserted: [
            { source: { kind: 'user', rpcId: 'web_rpc_123' }, time: Date.now() },
          ],
        },
      },
    )
    assert.equal(qq.paused, true, 'non-QQ spliced message with source.rpcId should auto-pause QQ bot')
    assert.equal(pausedReasons.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 4. WechatService.log does not recurse when log option is omitted/null, and shutdown aborts deliveryAbort
{
  const dir = mkdtempSync(join(tmpdir(), 'ria-p0-wx-'))
  try {
    const wx = new WechatService({
      ctx: { on: () => () => {} },
      stateDir: dir,
      log: null,
      getRiaId: () => 'ria-1',
    })
    assert.doesNotThrow(() => wx.log('info', 'hello'))
    assert.equal(wx.deliveryAbort.signal.aborted, false)
    await wx.shutdown()
    assert.equal(wx.deliveryAbort.signal.aborted, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 5. normalizeRouterScores does not map bare kind prefixes ("project"/"session") to a candidate
{
  const candidates = [
    { id: 'project:alpha', label: 'alpha', kind: 'project' },
    { id: 'project:beta', label: 'beta', kind: 'project' },
  ]
  const scores = normalizeRouterScores(candidates, {
    scores: [
      { candidate_id: 'project', score: 10, confidence: 1, reason: 'prefix noise' },
      { candidate_id: 'alpha', score: 8, confidence: 0.9, reason: 'short suffix' },
    ],
  })
  const alpha = scores.find(s => s.id === 'project:alpha')
  const beta = scores.find(s => s.id === 'project:beta')
  assert.equal(alpha.rawScore, 8)
  assert.equal(beta.rawScore, 0, 'bare "project" token must not map to project:beta')
  assert.equal(beta.missing, true)
}

console.log('p0-bugfixes ok')
