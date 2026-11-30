// Chat/Sage debug tool: change the Chat's own or Sage's model/permissions.
// Every call sits behind four hard guardrails, because prompts are not a
// security boundary: the settings switch, the explicit confirm token, the audit
// trail, and TTLs on permission relaxations.
import { appendDailyLog } from '../../shared/daily-log.mjs'
import { now, text } from '../../core/shared.mjs'

export const DEBUG_FIELDS = Object.freeze(['model', 'provider', 'reasoningEffort', 'sandboxMode', 'approvalPolicy', 'archived', 'compaction'])
export const DEBUG_RELAXATION_FIELDS = Object.freeze(['sandboxMode', 'approvalPolicy'])
export const SANDBOX_LADDER = Object.freeze(['read-only', 'workspace-write', 'danger-full-access'])
// 'never' (never ask) is looser than 'ask'.
export const APPROVAL_LADDER = Object.freeze(['ask', 'never'])
export const MIN_TTL_SECONDS = 60
export const MAX_TTL_SECONDS = 86400
export const DEBUG_CONFIRM = 'user-requested'

export function isRelaxation(field, oldValue, newValue) {
  if (!DEBUG_RELAXATION_FIELDS.includes(field)) return false
  const ladder = field === 'sandboxMode' ? SANDBOX_LADDER : APPROVAL_LADDER
  const before = ladder.indexOf(String(oldValue))
  const after = ladder.indexOf(String(newValue))
  if (after < 0) return false
  // An unknown current value is treated conservatively as the strictest rung.
  return after > (before < 0 ? 0 : before)
}

class ChatDebugHandlers {
  /** Declared in settings; false means the tool exists but refuses to run. */
  chatDebugEnabled() {
    try {
      const store = this.service && this.service.store ? this.service.store : this.store
      const settings = store && typeof store.settings === 'function' ? store.settings() : null
      return Boolean(settings && settings.chatDebugTools && settings.chatDebugTools.enabled === true)
    } catch { return false }
  }

  chatDebugTargetSession(target) {
    if (target === 'chat') return text(this.state && this.state.chatSessionId)
    if (target === 'sage') return text(this.state && this.state.sageSessionId)
    // Any other value is treated as an explicit session id.
    return /^session-/.test(target) ? target : ''
  }

  /** Audit is mandatory for every call, including rejected ones. */
  chatDebugAudit(record) {
    const entry = Object.assign({ ts: now(), event: 'chat.debug' }, record)
    appendDailyLog(this.stateDir, 'audit.jsonl', entry)
    return entry
  }

  _chatDebugReject(args, code, message, extra = {}) {
    try {
      this.chatDebugAudit({ action: text(args.action) || 'get', target: text(args.target) || null, field: text(args.field) || null, oldValue: null, newValue: args.value === undefined ? null : args.value, reason: text(args.reason), source: { role: 'chat', tool: 'ria_chat_debug' }, confirmProvided: text(args.confirm) === DEBUG_CONFIRM, ttlSeconds: args.ttlSeconds === undefined ? null : args.ttlSeconds, outcome: 'rejected', error: code })
    } catch { /* a rejected call must keep its original rejection reason */ }
    return Object.assign({ ok: false, code, message }, extra)
  }

  async _chatDebugAgent(sessionId) {
    try {
      const resolved = await this.ctx.sessionController.resolveAgent(sessionId)
      return resolved && resolved.agent ? resolved.agent : resolved
    } catch { return null }
  }

  async chatDebugRead(target) {
    const sessionId = this.chatDebugTargetSession(target)
    if (!sessionId) return { ok: false, code: 'invalid_target', message: 'target session is not available: ' + target }
    const model = typeof this.executorModelOf === 'function' ? await this.executorModelOf(sessionId) : null
    const agent = await this._chatDebugAgent(sessionId)
    let sandboxMode = null
    let approvalPolicy = null
    try {
      const sandbox = this.ctx.sandboxPolicy
      const approval = this.ctx.approval
      if (agent && sandbox && typeof sandbox.resolve === 'function') sandboxMode = sandbox.resolve({ session: agent.session }).mode
      if (agent && approval && typeof approval.effectivePolicy === 'function') approvalPolicy = approval.effectivePolicy(agent.session)
    } catch { /* a missing policy service leaves the field unknown (null) */ }
    let archived = null
    try {
      const archivedIds = typeof this.archivedSessionIds === 'function' ? this.archivedSessionIds() : null
      if (archivedIds && typeof archivedIds.has === 'function') archived = archivedIds.has(sessionId)
    } catch { archived = null }
    return {
      ok: true,
      target,
      sessionId,
      config: {
        provider: model && model.provider ? model.provider : null,
        model: model && model.model ? model.model : null,
        reasoningEffort: model && model.reasoningEffort ? model.reasoningEffort : null,
        sandboxMode,
        approvalPolicy,
        archived,
        compaction: null,
      },
      effective: { model: 'next-turn', provider: 'next-turn', reasoningEffort: 'next-turn', sandboxMode: 'immediate', approvalPolicy: 'immediate', archived: 'immediate', compaction: 'one-shot' },
    }
  }

  async _chatDebugWriteModel(sessionId, field, args) {
    const current = (typeof this.executorModelOf === 'function' ? await this.executorModelOf(sessionId) : null) || {}
    const selection = {
      provider: field === 'provider' ? text(args.value) : text(current.provider),
      model: field === 'model' ? text(args.value) : text(current.model),
      reasoningEffort: field === 'reasoningEffort' ? text(args.value) : text(current.reasoningEffort),
    }
    if (!selection.model) return { ok: false, code: 'invalid_value', message: 'a model id is required to change provider or reasoningEffort' }
    const result = await this.selectSessionModel(sessionId, selection)
    if (!result || result.ok === false) return { ok: false, code: (result && result.code) || 'live_change_unsupported', message: (result && result.message) || 'could not change the session model' }
    return { ok: true, before: result.before, after: result.after }
  }

  async _chatDebugWritePermission(sessionId, field, value) {
    const agent = await this._chatDebugAgent(sessionId)
    if (!agent || !agent.session) return { ok: false, code: 'live_change_unsupported', message: 'the target session has no live agent' }
    if (field === 'sandboxMode') {
      if (!this.ctx.sandboxPolicy || typeof this.ctx.sandboxPolicy.overrideOf !== 'function') return { ok: false, code: 'live_change_unsupported', message: 'the sandbox policy service is unavailable' }
      agent.session.append('sandbox/mode', { mode: value })
      return { ok: true, after: value }
    }
    if (!this.ctx.approval || typeof this.ctx.approval.setPolicy !== 'function') return { ok: false, code: 'live_change_unsupported', message: 'the approval service is unavailable' }
    this.ctx.approval.setPolicy(agent, value)
    return { ok: true, after: value }
  }

  /** Archive/unarchive through the workspace registry (the official session API). */
  async _chatDebugWriteArchive(sessionId, archived) {
    const registry = this.ctx && this.ctx.workspaceRegistry
    if (!registry) return { ok: false, code: 'live_change_unsupported', message: 'the workspace registry service is unavailable' }
    if (archived === true) {
      if (typeof registry.archiveSession !== 'function') return { ok: false, code: 'live_change_unsupported', message: 'archiveSession is unavailable' }
      await registry.archiveSession(sessionId, { stopActivity: true })
      return { ok: true, after: true }
    }
    if (typeof registry.unarchiveSession !== 'function') return { ok: false, code: 'live_change_unsupported', message: 'unarchiveSession is unavailable' }
    await registry.unarchiveSession(sessionId)
    return { ok: true, after: false }
  }

  /** Force one compaction through the official compaction service. */
  async _chatDebugCompact(sessionId) {
    if (!this.ctx || !this.ctx.compaction || typeof this.ctx.compaction.compactNow !== 'function') {
      return { ok: false, code: 'live_change_unsupported', message: 'the compaction service is unavailable' }
    }
    const agent = await this._chatDebugAgent(sessionId)
    if (!agent) return { ok: false, code: 'live_change_unsupported', message: 'the target session has no live agent' }
    const controller = new AbortController()
    const result = await this.ctx.compaction.compactNow(agent, controller.signal)
    if (result === null) return { ok: true, after: null, note: 'nothing to compact (no safe useful range)' }
    return { ok: true, after: result, note: 'the current context has been replaced by the compaction summary（当前上下文已被压缩摘要替换，不可恢复）' }
  }

  _chatDebugScheduleRevert(key, record) {
    const timer = setTimeout(() => { void this.chatDebugSweep(now()) }, Math.max(0, record.expiresAt - now()))
    if (timer && typeof timer.unref === 'function') timer.unref()
    this.chatDebugPending.set(key, Object.assign({}, record, { timer }))
  }

  /** Restore expired permission relaxations through the same official write path. */
  async chatDebugSweep(at = now()) {
    let restored = 0
    for (const [key, pending] of [...this.chatDebugPending.entries()]) {
      if (pending.expiresAt > at) continue
      this.chatDebugPending.delete(key)
      try { if (pending.timer) clearTimeout(pending.timer) } catch {}
      const target = pending.target
      const sessionId = this.chatDebugTargetSession(target)
      let result
      try { result = sessionId ? await this._chatDebugWritePermission(sessionId, pending.field, pending.oldValue) : { ok: false, code: 'invalid_target', message: 'target session unavailable' } } catch (error) { result = { ok: false, code: 'live_change_unsupported', message: String(error && error.message ? error.message : error) } }
      try {
        this.chatDebugAudit({
          action: 'ttl_expired', target, field: pending.field, oldValue: pending.newValue, newValue: pending.oldValue,
          reason: 'ttl_expired', source: { role: 'chat', tool: 'ria_chat_debug', automatic: true },
          confirmProvided: true, ttlSeconds: null, expiresAt: pending.expiresAt,
          outcome: result.ok ? 'ok' : 'rejected', error: result.ok ? null : result.code,
        })
      } catch { /* restoration already happened; auditing failure must not hide it */ }
      if (!result.ok) {
        // Keep a retryable record: a later sweep/close can try again.
        this.chatDebugPending.set(key, Object.assign({}, pending, { retries: (pending.retries || 0) + 1 }))
      } else {
        restored += 1
      }
    }
    return { ok: true, restored, pending: this.chatDebugPending.size }
  }

  async chatDebug(args = {}, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may call ria_chat_debug' }
    if (!this.chatDebugEnabled()) return this._chatDebugReject(args, 'debug_disabled', 'chat debug tools are disabled; set settings.chatDebugTools.enabled=true first')
    const action = text(args.action) || 'get'
    const target = text(args.target) || 'chat'
    const field = text(args.field)
    if (!['chat', 'sage'].includes(target) && !/^session-/.test(target)) return this._chatDebugReject(args, 'invalid_target', 'target must be chat, sage, or a session id')
    if (action === 'get') {
      const view = await this.chatDebugRead(target)
      if (!view.ok) return this._chatDebugReject(args, view.code, view.message)
      try { this.chatDebugAudit({ action: 'get', target, field: null, oldValue: null, newValue: null, reason: '', source: { role: 'chat', tool: 'ria_chat_debug' }, confirmProvided: false, ttlSeconds: null, outcome: 'ok', error: null }) } catch { return { ok: false, code: 'audit_write_failed', message: 'could not write the debug audit record' } }
      return view
    }
    if (action !== 'set') return this._chatDebugReject(args, 'invalid_action', 'action must be get or set')
    if (!DEBUG_FIELDS.includes(field)) return this._chatDebugReject(args, 'invalid_field', 'field must be one of ' + DEBUG_FIELDS.join(', '))
    if (text(args.confirm) !== DEBUG_CONFIRM) return this._chatDebugReject(args, 'confirm_required', 'set requires confirm="' + DEBUG_CONFIRM + '"')
    const reason = text(args.reason)
    if (!reason) return this._chatDebugReject(args, 'reason_required', 'set requires a non-empty reason')
    const value = args.value === undefined || args.value === null ? '' : String(args.value).trim()
    if (field !== 'compaction' && !value) return this._chatDebugReject(args, 'invalid_value', 'value must not be empty')
    if (field === 'sandboxMode' && !SANDBOX_LADDER.includes(value)) return this._chatDebugReject(args, 'invalid_value', 'sandboxMode must be one of ' + SANDBOX_LADDER.join(', '))
    if (field === 'approvalPolicy' && !APPROVAL_LADDER.includes(value)) return this._chatDebugReject(args, 'invalid_value', 'approvalPolicy must be one of ' + APPROVAL_LADDER.join(', '))
    let archivedValue = null
    if (field === 'archived') {
      if (!['true', 'false'].includes(value.toLowerCase())) return this._chatDebugReject(args, 'invalid_value', 'archived must be true or false')
      archivedValue = value.toLowerCase() === 'true'
      // Archiving the Chat itself would take away the only caller that can
      // unarchive it: hard refusal, not a prompt rule.
      if (target === 'chat' && archivedValue === true) return this._chatDebugReject(args, 'cannot_archive_self', 'the Chat must not archive its own session')
    }
    const before = await this.chatDebugRead(target)
    if (!before.ok) return this._chatDebugReject(args, before.code, before.message)
    const oldValue = before.config[field] === undefined ? null : before.config[field]
    const relax = isRelaxation(field, oldValue, value)
    let ttlSeconds = null
    if (relax) {
      if (args.ttlSeconds === undefined || args.ttlSeconds === null) return this._chatDebugReject(args, 'ttl_required', 'relaxing ' + field + ' requires ttlSeconds (60..86400)')
      const ttl = Number(args.ttlSeconds)
      if (!Number.isFinite(ttl) || Math.floor(ttl) !== ttl || ttl < MIN_TTL_SECONDS || ttl > MAX_TTL_SECONDS) return this._chatDebugReject(args, 'invalid_ttl', 'ttlSeconds must be an integer between ' + MIN_TTL_SECONDS + ' and ' + MAX_TTL_SECONDS)
      ttlSeconds = ttl
    } else if (args.ttlSeconds !== undefined && args.ttlSeconds !== null) {
      return this._chatDebugReject(args, 'invalid_ttl', 'ttlSeconds is only accepted when relaxing sandboxMode or approvalPolicy')
    }
    const base = { action: 'set', target, field, oldValue, newValue: value, reason, source: { role: 'chat', tool: 'ria_chat_debug', sessionId: text(exec && exec.agent && exec.agent.id) }, confirmProvided: true, ttlSeconds, expiresAt: ttlSeconds ? now() + ttlSeconds * 1000 : null }
    // Audit before the change: if it cannot be recorded, the change never happens.
    try { this.chatDebugAudit(Object.assign({}, base, { outcome: 'accepted', error: null })) } catch { return { ok: false, code: 'audit_write_failed', message: 'could not write the debug audit record; the change was not applied' } }
    let write
    try {
      if (field === 'model' || field === 'provider' || field === 'reasoningEffort') write = await this._chatDebugWriteModel(before.sessionId, field, args)
      else if (field === 'archived') write = await this._chatDebugWriteArchive(before.sessionId, archivedValue)
      else if (field === 'compaction') write = await this._chatDebugCompact(before.sessionId)
      else write = await this._chatDebugWritePermission(before.sessionId, field, value)
    } catch (error) { write = { ok: false, code: 'live_change_unsupported', message: String(error && error.message ? error.message : error) } }
    try { this.chatDebugAudit(Object.assign({}, base, { outcome: write.ok ? 'ok' : 'rejected', error: write.ok ? null : write.code })) } catch { /* the write already happened; a failed post-audit must not mask it */ }
    if (!write.ok) return { ok: false, code: write.code || 'live_change_unsupported', message: write.message || 'the change was not applied' }
    if (ttlSeconds) this._chatDebugScheduleRevert(target + ':' + field, { target, field, oldValue, newValue: value, expiresAt: base.expiresAt })
    const effective = ['sandboxMode', 'approvalPolicy', 'archived', 'compaction'].includes(field) ? 'immediate' : 'next-turn'
    return { ok: true, target, field, oldValue, newValue: field === 'compaction' ? null : value, effective, requiresSessionRebuild: false, expiresAt: base.expiresAt, ...(write.note ? { note: write.note } : {}) }
  }
}

export function installChatDebugHandlers(targetClass) {
  for (const name of Object.getOwnPropertyNames(ChatDebugHandlers.prototype)) {
    if (name === 'constructor') continue
    Object.defineProperty(targetClass.prototype, name, Object.getOwnPropertyDescriptor(ChatDebugHandlers.prototype, name))
  }
}
