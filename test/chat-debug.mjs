import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createFixture } from './support/ria-fixture.mjs'

// ria_chat_debug: four guardrails (settings switch, confirm token, audit, TTL).
const fixture = await createFixture({ stateDefault: true })
const chat = fixture.service.controller.state.chatSessionId
const controller = fixture.service.controller
const auditFile = () => {
  const dir = join(fixture.stateDir, 'logs', new Date().toISOString().slice(0, 10))
  return join(dir, 'audit.jsonl')
}
const auditRecords = () => (existsSync(auditFile()) ? readFileSync(auditFile(), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
const enable = () => fixture.service.store.setSettings({ chatDebugTools: { enabled: true } })

const writes = []
let modelState = { provider: 'p0', model: 'm0', reasoningEffort: 'low' }
controller.selectSessionModel = async (sessionId, selection) => { writes.push({ sessionId, selection }); modelState = { ...selection }; return { ok: true, before: { provider: 'p0', model: 'm0' }, after: selection } }
controller.executorModelOf = async () => modelState
const appends = []
fixture.ctx.sessionController.resolveAgent = async () => ({ session: { append: (type, data) => appends.push({ type, data }) } })
let effectiveApproval = 'ask'
fixture.ctx.sandboxPolicy = { resolve: () => ({ mode: (appends.filter(item => item.type === 'sandbox/mode').at(-1)?.data.mode) || 'workspace-write' }), overrideOf: () => null }
fixture.ctx.approval = { effectivePolicy: () => effectiveApproval, overrideOf: () => null, setPolicy: (agent, policy) => { effectiveApproval = policy; appends.push({ type: 'approval/policy', data: { policy } }) } }

try {
  // A. default disabled: the tool exists but refuses.
  const disabled = await fixture.callAs(chat, 'ria_chat_debug', { action: 'get' })
  assert.equal(disabled.ok, false)
  assert.equal(disabled.code, 'debug_disabled')
  assert.equal(auditRecords().length, 1)

  // Settings channel read/write: the UI writes this same field and the guard is hot-read.
  assert.notEqual(fixture.service.store.settings().chatDebugTools && fixture.service.store.settings().chatDebugTools.enabled, true)
  fixture.service.store.setSettings({ chatDebugTools: { enabled: true } })
  assert.equal(fixture.service.store.settings().chatDebugTools.enabled, true)
  fixture.service.store.setSettings({ chatDebugTools: { enabled: false } })
  assert.equal(fixture.service.store.settings().chatDebugTools.enabled, false)
  enable()
  // L. not visible to the Advisor's tool face.
  assert.equal(fixture.visibleTools(fixture.advisorSession).includes('ria_chat_debug'), false)

  // J. get returns values and effective metadata.
  const got = await fixture.callAs(chat, 'ria_chat_debug', { action: 'get', target: 'chat' })
  assert.equal(got.ok, true, JSON.stringify(got))
  assert.deepEqual(got.config, { provider: 'p0', model: 'm0', reasoningEffort: 'low', sandboxMode: 'workspace-write', approvalPolicy: 'ask', archived: false, compaction: null })
  assert.equal(got.effective.model, 'next-turn')

  // B/C. confirm token is mandatory and exact.
  const noConfirm = await fixture.callAs(chat, 'ria_chat_debug', { action: 'set', target: 'chat', field: 'model', value: 'm1', reason: 'test' })
  assert.equal(noConfirm.code, 'confirm_required')
  const wrongConfirm = await fixture.callAs(chat, 'ria_chat_debug', { action: 'set', target: 'chat', field: 'model', value: 'm1', confirm: 'yes', reason: 'test' })
  assert.equal(wrongConfirm.code, 'confirm_required')

  // F. model set succeeds and is persisted through selectSessionModel.
  const modelSet = await fixture.callAs(chat, 'ria_chat_debug', { action: 'set', target: 'chat', field: 'model', value: 'm1', confirm: 'user-requested', reason: 'user asked' })
  assert.equal(modelSet.ok, true, JSON.stringify(modelSet))
  assert.equal(modelSet.effective, 'next-turn')
  assert.equal(writes.length, 1)
  assert.equal(writes[0].selection.model, 'm1')

  // D/E. Permission changes are permanent; no TTL is required or recorded.
  const relax = await fixture.callAs(chat, 'ria_chat_debug', { action: 'set', target: 'chat', field: 'approvalPolicy', value: 'never', confirm: 'user-requested', reason: 'debug window' })
  assert.equal(relax.ok, true, JSON.stringify(relax))
  assert.equal(relax.effective, 'immediate')
  assert.equal(relax.expiresAt, undefined, 'no TTL is returned')
  assert.equal(effectiveApproval, 'never')
  const tighten = await fixture.callAs(chat, 'ria_chat_debug', { action: 'set', target: 'chat', field: 'approvalPolicy', value: 'ask', confirm: 'user-requested', reason: 'tighten' })
  assert.equal(tighten.ok, true, JSON.stringify(tighten))
  assert.equal(effectiveApproval, 'ask')

  // A multi-field model+provider switch is one atomic selection.
  const multiModel = await fixture.callAs(chat, 'ria_chat_debug', { action: 'set', target: 'chat', model: 'm9', provider: 'p9', reasoningEffort: 'high', confirm: 'user-requested', reason: 'multi field' })
  assert.equal(multiModel.ok, true, JSON.stringify(multiModel))
  assert.equal(writes.at(-1).selection.provider, 'p9')
  assert.equal(writes.at(-1).selection.model, 'm9')
  assert.equal(writes.at(-1).selection.reasoningEffort, 'high')
  modelState = { provider: 'p9', model: 'm9', reasoningEffort: 'high' }
  const afterMulti = await fixture.callAs(chat, 'ria_chat_debug', { action: 'get', target: 'chat' })
  assert.equal(afterMulti.config.provider, 'p9')
  assert.equal(afterMulti.config.model, 'm9')
  assert.equal(afterMulti.config.reasoningEffort, 'high')

  // Provider and reasoning effort can also be changed alone (current model kept).
  const providerSet = await fixture.callAs(chat, 'ria_chat_debug', { action: 'set', target: 'chat', field: 'provider', value: 'p10', confirm: 'user-requested', reason: 'provider only' })
  assert.equal(providerSet.ok, true, JSON.stringify(providerSet))
  assert.equal(writes.at(-1).selection.provider, 'p10')
  assert.equal(writes.at(-1).selection.model, 'm9')
  const reasoningSet = await fixture.callAs(chat, 'ria_chat_debug', { action: 'set', target: 'chat', field: 'reasoningEffort', value: 'low', confirm: 'user-requested', reason: 'effort only' })
  assert.equal(reasoningSet.ok, true, JSON.stringify(reasoningSet))
  assert.equal(writes.at(-1).selection.reasoningEffort, 'low')
  const afterFields = await fixture.callAs(chat, 'ria_chat_debug', { action: 'get', target: 'chat' })
  assert.equal(afterFields.config.provider, 'p10')
  assert.equal(afterFields.config.model, 'm9')
  assert.equal(afterFields.config.reasoningEffort, 'low')

  // Sandbox mode is permanent and readable after the write.
  const sandboxWrite = await fixture.callAs(chat, 'ria_chat_debug', { action: 'set', target: 'chat', field: 'sandboxMode', value: 'read-only', confirm: 'user-requested', reason: 'tighten sandbox' })
  assert.equal(sandboxWrite.ok, true, JSON.stringify(sandboxWrite))
  assert.ok(appends.some(item => item.type === 'sandbox/mode' && item.data.mode === 'read-only'))
  const afterSandbox = await fixture.callAs(chat, 'ria_chat_debug', { action: 'get', target: 'chat' })
  assert.equal(afterSandbox.config.sandboxMode, 'read-only')


  // G. every call is audited with old/new/reason/outcome.
  const records = auditRecords()
  assert.ok(records.some(r => r.field === 'model' && r.oldValue === 'm0' && r.newValue === 'm1' && r.reason === 'user asked' && r.outcome === 'ok'))
  assert.ok(records.some(r => r.outcome === 'rejected' && r.error === 'confirm_required'))

  // H. a failing audit blocks the write.
  const realAudit = controller.chatDebugAudit
  controller.chatDebugAudit = () => { throw new Error('disk full') }
  const before = writes.length
  const auditFail = await fixture.callAs(chat, 'ria_chat_debug', { action: 'set', target: 'chat', field: 'model', value: 'm2', confirm: 'user-requested', reason: 'should not apply' })
  controller.chatDebugAudit = realAudit
  assert.equal(auditFail.code, 'audit_write_failed')
  assert.equal(writes.length, before, 'the model write never ran')

  // K. the tool cannot touch its own switch or other settings.
  const selfEnable = await fixture.callAs(chat, 'ria_chat_debug', { action: 'set', target: 'chat', field: 'chatDebugTools', value: 'true', confirm: 'user-requested', reason: 'x' })
  assert.ok(['invalid_field', 'invalid_argument'].includes(selfEnable.code), JSON.stringify(selfEnable))

  // Archive: Chat cannot archive itself.
  const selfArchive = await fixture.callAs(chat, 'ria_chat_debug', { action: 'set', target: 'chat', field: 'archived', value: 'true', confirm: 'user-requested', reason: 'test self archive' })
  assert.equal(selfArchive.code, 'cannot_archive_self')

  // Archive/unarchive another session through the official workspace registry.
  const archived = []
  const unarchived = []
  fixture.ctx.workspaceRegistry = {
    archiveSession: async (id) => { archived.push(id) },
    unarchiveSession: async (id) => { unarchived.push(id) },
  }
  const other = 'session-other-target'
  const archiveOther = await fixture.callAs(chat, 'ria_chat_debug', { action: 'set', target: other, field: 'archived', value: 'true', confirm: 'user-requested', reason: 'stale session' })
  assert.equal(archiveOther.ok, true, JSON.stringify(archiveOther))
  assert.deepEqual(archived, [other])
  const unarchiveOther = await fixture.callAs(chat, 'ria_chat_debug', { action: 'set', target: other, field: 'archived', value: 'false', confirm: 'user-requested', reason: 'wrongly archived' })
  assert.equal(unarchiveOther.ok, true, JSON.stringify(unarchiveOther))
  assert.deepEqual(unarchived, [other])

  // Compaction goes through the official compaction service and is audited first.
  const compacted = []
  fixture.ctx.compaction = { compactNow: async () => { compacted.push(1); return { compactionId: 'cmp_1' } } }
  const compaction = await fixture.callAs(chat, 'ria_chat_debug', { action: 'set', target: other, field: 'compaction', confirm: 'user-requested', reason: 'long context' })
  assert.equal(compaction.ok, true, JSON.stringify(compaction))
  assert.equal(compaction.effective, 'immediate')
  assert.match(String(compaction.note), /替换/)
  assert.equal(compacted.length, 1)

  // Not exposed to other roles at all.
  assert.equal(fixture.visibleTools(fixture.advisorSession).includes('ria_chat_debug'), false)

  console.log('chat debug ok')
} finally {
  fixture.cleanup()
}