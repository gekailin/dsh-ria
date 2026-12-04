// Chat/Sage debug tool: change the Chat's own or Sage's model/permissions.
// Every call sits behind four hard guardrails, because prompts are not a
// security boundary: the settings switch, the explicit confirm token, and the
// audit trail. Permission changes are permanent until an explicit reset.
import { appendDailyLog } from '../../shared/daily-log.ts'
import { now, text } from '../../core/shared.ts'

export const DEBUG_FIELDS = Object.freeze(['model', 'provider', 'reasoningEffort', 'sandboxMode', 'approvalPolicy', 'archived', 'compaction'])
export const SANDBOX_LADDER = Object.freeze(['read-only', 'workspace-write', 'danger-full-access'])
export const APPROVAL_LADDER = Object.freeze(['ask', 'never'])
export const DEBUG_CONFIRM = 'user-requested'

class ChatDebugHandlers {
  declare service: any;
  declare store: any;
  declare state: any;
  declare stateDir: any;
  declare ctx: any;
  declare executorModelOf: any;
  declare archivedSessionIds: any;
  declare selectSessionModel: any;
  declare chatCaller: any;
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

  _chatDebugReject(args, code, message, extra: Record<string, any> = {}) {
    try {
      this.chatDebugAudit({ action: text(args.action) || 'get', target: text(args.target) || null, field: text(args.field) || null, oldValue: null, newValue: args.value === undefined ? null : args.value, reason: text(args.reason), source: { role: 'chat', tool: 'ria_chat_debug' }, confirmProvided: text(args.confirm) === DEBUG_CONFIRM, outcome: 'rejected', error: code })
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
    // Multi-field set (A): model/provider/reasoningEffort may arrive together;
    // a single field still keeps the old semantics and fills the rest from current.
    const pick = (name) => Object.hasOwn(args, name) ? text(args[name]) : (field === name ? text(args.value) : '')
    const selection = {
      provider: pick('provider') || text(current.provider),
      model: pick('model') || text(current.model),
      reasoningEffort: pick('reasoningEffort') || text(current.reasoningEffort),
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

  /**
   * Trigger the official /compact command rather than reaching into the
   * isolated compaction service. The summarizer prefers the last routed
   * request header over the live selection, so a model switch can leave that
   * header stale. Before compacting, if it differs from the current model
   * selection (falling back to agent.options), run one tiny official follow-up
   * turn to refresh the header; no Ria ticket is created.
   */
  async _chatDebugCompact(sessionId) {
    const agent = await this._chatDebugAgent(sessionId)
    if (!agent) return { ok: false, code: 'live_change_unsupported', message: 'the target session has no live agent' }
    const current = (typeof agent.model?.current === 'function' ? agent.model.current() : null)
      || agent.options
      || {}
    const header = typeof agent.session?.requestHeader === 'function' ? agent.session.requestHeader() : undefined
    const targetModel = String(current.model || '')
    const targetProvider = String(current.provider || '')
    const stale = Boolean(targetModel) && Boolean(header && header.config)
      && (String(header.config.model || '') !== targetModel || String(header.config.provider || '') !== targetProvider)
    if (stale) {
      if (typeof agent.followup !== 'function' || typeof agent.whenIdle !== 'function') {
        return { ok: false, code: 'stale_header', message: 'the last routed header uses a different model and this host cannot refresh it through agent.followup' }
      }
      if (agent.status !== 'idle') return { ok: false, code: 'agent_busy', message: 'refusing to refresh a running agent; retry when it is idle' }
      try {
        agent.followup({
          id: 'msg_refresh_' + Date.now().toString(36),
          role: 'user',
          content: [{ type: 'text', text: 'Reply with exactly OK. Do not use tools.' }],
          source: { kind: 'user', rpcId: 'ria_compact_refresh_' + Date.now().toString(36) },
        })
        const deadline = Date.now() + 30000
        while (Date.now() < deadline) {
          const h = typeof agent.session?.requestHeader === 'function' ? agent.session.requestHeader() : undefined
          if (h && h.config && String(h.config.model || '') === targetModel) break
          await new Promise(resolve => setTimeout(resolve, 250))
        }
        await Promise.race([
          agent.whenIdle(),
          new Promise(resolve => setTimeout(resolve, 30000)),
        ])
      } catch (error) {
        return { ok: false, code: 'header_refresh_failed', message: String(error && error.message ? error.message : error) }
      }
      const refreshed = typeof agent.session?.requestHeader === 'function' ? agent.session.requestHeader() : undefined
      if (!refreshed || !refreshed.config || String(refreshed.config.model || '') !== targetModel) {
        return { ok: false, code: 'header_refresh_failed', message: 'the follow-up turn did not refresh the routed header to the selected model' }
      }
    }
    let commands = this.ctx && typeof this.ctx.get === 'function' ? this.ctx.get('commands') : undefined
    if (!commands && this.ctx) commands = this.ctx.commands
    if (!commands || typeof commands.execute !== 'function') {
      return { ok: false, code: 'live_change_unsupported', message: 'the command registry is unavailable' }
    }
    const signal = new AbortController().signal
    const execution = await commands.execute(agent, '/compact', [], signal)
    if (!execution) return { ok: false, code: 'not_supported', message: 'the /compact command is not registered for this agent' }
    const result = execution.result || {}
    if (result.kind === 'error') return { ok: false, code: 'compaction_failed', message: String(result.text || 'compaction failed') }
    return {
      ok: true,
      after: { commandId: execution.commandId, text: result.text || '' },
      note: 'the official /compact command ran; the current history may now be replaced by a compaction summary（不可恢复）',
    }
  }

  // Permission TTL/auto-restore was removed. Only the explicit set value
  // persists; reset remains an explicit operation.

  async chatDebug(args: Record<string, any> = {}, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may call ria_chat_debug' }
    if (!this.chatDebugEnabled()) return this._chatDebugReject(args, 'debug_disabled', 'chat debug tools are disabled; set settings.chatDebugTools.enabled=true first')
    const action = text(args.action) || 'get'
    const target = text(args.target) || 'chat'
    const multiFields = ['model', 'provider', 'reasoningEffort'].filter(name => args[name] !== undefined)
    let field = text(args.field)
    if (!['chat', 'sage'].includes(target) && !/^session-/.test(target)) return this._chatDebugReject(args, 'invalid_target', 'target must be chat, sage, or a session id')
    if (action === 'get') {
      const view = await this.chatDebugRead(target)
      if (!view.ok) return this._chatDebugReject(args, view.code, view.message)
      try { this.chatDebugAudit({ action: 'get', target, field: null, oldValue: null, newValue: null, reason: '', source: { role: 'chat', tool: 'ria_chat_debug' }, confirmProvided: false, outcome: 'ok', error: null }) } catch { return { ok: false, code: 'audit_write_failed', message: 'could not write the debug audit record' } }
      return view
    }
    if (action !== 'set') return this._chatDebugReject(args, 'invalid_action', 'action must be get or set')
    if (multiFields.length) {
      if (field && !multiFields.includes(field)) return this._chatDebugReject(args, 'invalid_field', 'cannot combine ' + field + ' with model/provider/reasoningEffort')
      field = multiFields[0]
    } else if (!field) {
      return this._chatDebugReject(args, 'invalid_field', 'field is required unless model/provider/reasoningEffort is provided')
    } else if (!DEBUG_FIELDS.includes(field)) {
      return this._chatDebugReject(args, 'invalid_field', 'field must be one of ' + DEBUG_FIELDS.join(', '))
    }
    if (text(args.confirm) !== DEBUG_CONFIRM) return this._chatDebugReject(args, 'confirm_required', 'set requires confirm="' + DEBUG_CONFIRM + '"')
    const reason = text(args.reason)
    if (!reason) return this._chatDebugReject(args, 'reason_required', 'set requires a non-empty reason')
    const rawValue = args.value === undefined || args.value === null ? args[field] : args.value
    const value = rawValue === undefined || rawValue === null ? '' : String(rawValue).trim()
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
    // Permissions are no longer time-boxed; an escalation stays until an explicit
    // reset. The audit record still carries old/new/reason/actor.
    const base = { action: 'set', target, field, oldValue, newValue: value, reason, source: { role: 'chat', tool: 'ria_chat_debug', sessionId: text(exec && exec.agent && exec.agent.id) }, confirmProvided: true }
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
    const effective = ['sandboxMode', 'approvalPolicy', 'archived', 'compaction'].includes(field) ? 'immediate' : 'next-turn'
    return { ok: true, target, field, oldValue, newValue: field === 'compaction' ? null : value, effective, requiresSessionRebuild: false, ...(write.note ? { note: write.note } : {}) }
  }
}

export function installChatDebugHandlers(targetClass) {
  for (const name of Object.getOwnPropertyNames(ChatDebugHandlers.prototype)) {
    if (name === 'constructor') continue
    Object.defineProperty(targetClass.prototype, name, Object.getOwnPropertyDescriptor(ChatDebugHandlers.prototype, name))
  }
}