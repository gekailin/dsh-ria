// Model catalog caching, session/executor model resolution, and executor recreation.
import { basename, join } from 'node:path'
import { MODEL_CATALOG_TTL_MS, bundledModelCatalog, filterModelCatalog, normalizeModelEntry } from './model-catalog.ts'
import { EXECUTOR_PRESET_WHITELIST, now, text } from './shared.ts'
import { isCoManaged } from '../roles/co-managed.ts'
import { ROLE_CHAT } from '../roles/roles.ts'
import { TAG_LIMIT, normalizeTags } from '../store/tags.ts'
import { DEFAULT_EXECUTOR_PRESET, executorDisplayLabel } from './controller-helpers.ts'

class Mixin {
  declare modelCatalogCache: Record<string, any>;
  declare chatCaller: any;
  declare ctx: any;
  declare log: any;
  declare syncExecutorLabel: any;
  declare service: any;
  declare state: any;
  declare executorTicketId: any;
  declare ticketHealth: any;
  declare turnStartedAt: any;
  declare isExecutorSelectable: any;
  declare routerEvent: any;
  declare archivedSessionIds: any;
  declare sessionTitle: any;
  declare roleFor: any;
  declare reserveExecutor: any;
  declare stateDir: any;
  declare createIdleExecutor: any;
  declare recordExecutorAutoDispatchChange: any;
  declare releaseExecutorReservations: any;
  async chatModels(args, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may list models' }
    const provider = text(args.provider)
    const query = text(args.query)
    const rawLimit = args.limit === undefined ? 50 : Number(args.limit)
    if (!Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > 200) {
      return { ok: false, code: 'invalid_limit', message: 'limit must be an integer between 1 and 200' }
    }
    const snapshot = await this.modelCatalogSnapshot()
    const matched = filterModelCatalog(snapshot.models, { provider, query })
    const models = matched.slice(0, rawLimit)
    const result: Record<string, any> = {
      ok: true,
      models,
      count: models.length,
      total: matched.length,
      source: snapshot.source,
      cached: snapshot.cached,
      ...(snapshot.reason ? { reason: snapshot.reason } : {}),
      ...(snapshot.failures && snapshot.failures.length ? { failures: snapshot.failures } : {}),
    }
    if (!models.length) {
      const scope = [provider ? 'provider=' + provider : '', query ? 'query=' + query : ''].filter(Boolean).join(', ')
      result.message = scope
        ? '没有匹配 ' + scope + ' 的模型'
        : (snapshot.source === 'bundled-fallback'
          ? '模型目录不可用，且内置清单为空'
          : '模型目录为空：当前没有已注册的模型')
    }
    return result
  }

  /**
   * Process-local snapshot with a short TTL. There is deliberately no timer and
   * no background refresh: callers hit the registry only on a miss or expiry.
   */
  async modelCatalogSnapshot() {
    const at = Date.now()
    if (this.modelCatalogCache && at - this.modelCatalogCache.at < MODEL_CATALOG_TTL_MS) {
      return { ...this.modelCatalogCache.snapshot, cached: true }
    }
    const llm = typeof this.ctx.get === 'function' ? this.ctx.get('llm') : undefined
    const failures = []
    const models = []
    let source = 'catalog'
    if (llm && typeof llm.listModels === 'function') {
      let providers = []
      try {
        providers = typeof llm.listProviders === 'function' ? await llm.listProviders() : []
      } catch (error) {
        failures.push('llm.listProviders: ' + String(error && error.message ? error.message : error))
      }
      for (const entry of Array.isArray(providers) ? providers : []) {
        const providerId = text(entry && (entry.id || entry.provider))
        if (!providerId) continue
        try {
          const list = await llm.listModels(providerId)
          for (const item of Array.isArray(list) ? list : []) {
            const normalized = normalizeModelEntry(providerId, item, 'catalog')
            if (normalized) models.push(normalized)
          }
        } catch (error) {
          failures.push(providerId + ': ' + String(error && error.message ? error.message : error))
        }
      }
    } else {
      failures.push('DSH llm registry is unavailable (no listModels)')
    }
    // Mark the host's current default route. This is a projection, not a
    // registry field, and a missing projection never fails the listing.
    try {
      const defaults = this.ctx.get('agentDefaultModel')
      const selected = defaults && typeof defaults.currentSelection === 'function' ? defaults.currentSelection() : undefined
      if (selected && selected.provider && selected.model) {
        for (const item of models) if (item.provider === selected.provider && item.model === selected.model) item.default = true
      }
    } catch { /* optional marker */ }
    const unique = [...new Map(models.map(item => [item.provider + '/' + item.model, item])).values()]
    let reason
    if (!unique.length) {
      if (failures.length) {
        source = 'bundled-fallback'
        reason = '模型目录读取失败，已回退内置清单：' + failures.join('；')
        for (const item of bundledModelCatalog()) unique.push(item)
      } else {
        reason = '模型目录为空：注册表没有返回任何模型'
      }
    }
    const snapshot = {
      models: unique,
      source,
      ...(failures.length ? { failures } : {}),
      ...(reason ? { reason } : {}),
    }
    this.modelCatalogCache = { at, snapshot }
    return { ...snapshot, cached: false }
  }

  async executorConfigView(item) {
    const executorType = item && item.executorType === 'reflection' ? 'reflection' : 'work'
    let currentTitle = ''
    try {
      // The host projections() API requires an AbortSignal; omitting it throws
      // inside signal.throwIfAborted() and was silently turned into a null model.
      const projection = await this.ctx.sessionController.projections({ sessionId: item.sessionId }, new AbortController().signal)
      const values = projection && projection.values ? projection.values : {}
      if (values.title) currentTitle = values.title
    } catch (error) {
      this.log('warn', 'could not read config for executor ' + String(item && item.sessionId) + ': ' + String(error && error.message ? error.message : error))
    }
    const model = await this.sessionCurrentModel(item.sessionId)
    // The live Session title is authoritative. Persist it lazily so the next
    // state read is aligned even before the next startup sync.
    if (currentTitle) this.syncExecutorLabel(item.sessionId, currentTitle)
    const title = executorDisplayLabel(item, currentTitle)
    const busy = await this.service.executorBusy(item.sessionId)
    const current = this.state.executor(item.sessionId) || item
    const currentTicketId = this.executorTicketId(current)
    const status = currentTicketId ? 'working' : 'idle'
    // The same ticket must report the same health here and in ria_chat_status.
    // Unbound Executors have no ticket to judge, so they fall back to their own
    // session turn (lifecycle ownership is distinct from the physical turn: a
    // cancelled Executor can be idle while its soft-stop still drains a tool).
    const boundTicket = currentTicketId ? this.service.tickets.ticket(currentTicketId) : null
    const health = boundTicket ? this.ticketHealth(boundTicket) : null
    return {
      sessionId: current.sessionId,
      seq: current.seq || 0,
      title,
      cwd: current.cwd || null,
      executorType,
      preset: current.preset || DEFAULT_EXECUTOR_PRESET,
      allowAutoDispatch: current.allowAutoDispatch !== false,
      tags: Array.isArray(current.tags) ? current.tags.slice() : [],
      autoTags: current.autoTags && typeof current.autoTags === 'object' && !Array.isArray(current.autoTags) ? { ...current.autoTags } : {},
      recentTopics: Array.isArray(current.recentTopics) ? current.recentTopics.slice() : [],
      roleNote: current.roleNote || '',
      model,
      status,
      currentTicketId,
      activeTurn: health ? health.activeTurn : (busy.running || this.turnStartedAt.has(String(current.sessionId))),
      lastEventAgeMinutes: health ? health.lastEventAgeMinutes : null,
      stuckSuspect: health ? health.stuckSuspect : false,
      stuckReason: health ? health.stuckReason : null,
      selectable: !busy.busy && !busy.unknown && this.isExecutorSelectable(current, {
        scope: current.scope, projectId: current.projectId, projectCwd: current.projectCwd || null, executorType,
      }),
      stateConsistent: current.status === status && (current.currentTicketId || null) === currentTicketId,
      ...(current.status !== status ? { storedStatus: current.status } : {}),
    }
  }

  /**
   * The model a session actually uses next. The projection view's
   * modelSelection.next is the same pending ?? lastUsed state AgentModel.current()
   * reads; only when nothing is recorded yet does current() fall back to the
   * agent's constructor options. Read the projection first so listing executors
   * never resumes cold sessions. DSH's projections() API requires an
   * AbortSignal; omitting it throws inside signal.throwIfAborted(), which
   * previously turned every read into null.
   */
  async sessionCurrentModel(sessionId) {
    const normalize = selected => selected && selected.provider && selected.model
      ? { provider: selected.provider, model: selected.model, ...(selected.reasoningEffort ? { reasoningEffort: selected.reasoningEffort } : {}) }
      : null
    try {
      const projection = await this.ctx.sessionController.projections({ sessionId }, new AbortController().signal)
      const values = projection && projection.values ? projection.values : {}
      const selection = values.modelSelection || null
      const current = normalize(selection && (selection.next ?? selection.lastUsed))
      if (current) return current
    } catch { /* fall through to the live agent */ }
    try {
      const resolved = await this.ctx.sessionController.resolveAgent(sessionId)
      const agent = resolved && resolved.agent ? resolved.agent : resolved
      const current = agent && agent.model && typeof agent.model.current === 'function' ? agent.model.current() : null
      return normalize(current)
    } catch {
      return null
    }
  }

  async executorModelOf(sessionId) {
    return await this.sessionCurrentModel(sessionId)
  }

  async resolveExecutorModel(options: Record<string, any> = {}) {
    return this.resolveSessionModel(options)
  }

  /**
   * Resolve one model id against the DSH llm registry. Provider is optional and
   * only disambiguates the same id under several providers. Invalid/ambiguous
   * input is a tool argument error with the available candidates.
   */
  async resolveSessionModel({ provider = '', model = '', reasoningEffort = '' }: Record<string, any> = {}) {
    const wanted = text(model)
    if (!wanted) return { ok: false, code: 'model_required', message: 'model must not be empty' }
    const llm = typeof this.ctx.get === 'function' ? this.ctx.get('llm') : undefined
    if (!llm || typeof llm.listModels !== 'function') {
      return { ok: false, code: 'model_catalog_unavailable', message: '模型列表不可用，无法校验 model' }
    }
    const requestedProvider = text(provider)
    const failures = []
    const found = []
    if (requestedProvider) {
      try {
        for (const item of await llm.listModels(requestedProvider)) {
          if (item && text(item.id || item.model) === wanted) found.push({ provider: requestedProvider, model: wanted, displayName: text(item.name) || wanted })
        }
      } catch (error) {
        failures.push(requestedProvider + '（' + String(error && error.message ? error.message : error) + '）')
      }
    } else {
      let providers = []
      try { providers = typeof llm.listProviders === 'function' ? await llm.listProviders() : [] } catch (error) {
        failures.push('listProviders（' + String(error && error.message ? error.message : error) + '）')
      }
      for (const entry of Array.isArray(providers) ? providers : []) {
        const pid = text(entry && (entry.id || entry.provider))
        if (!pid) continue
        try {
          for (const item of await llm.listModels(pid)) {
            if (item && text(item.id || item.model) === wanted) found.push({ provider: pid, model: wanted, displayName: text(item.name) || wanted })
          }
        } catch (error) {
          failures.push(pid + '（' + String(error && error.message ? error.message : error) + '）')
        }
      }
    }
    const unique = [...new Map(found.map(item => [item.provider + '/' + item.model, item])).values()]
    const candidates = await this.modelCandidates()
    if (!unique.length) {
      const sample = failures.length ? '；部分 provider 读取失败：' + failures.join('；') : ''
      return {
        ok: false,
        code: 'invalid_argument',
        field: 'model',
        message: 'model not found: ' + (requestedProvider ? requestedProvider + '/' : '') + wanted
          + '；available: ' + candidates.map(item => item.provider + '/' + item.model).join(', ') + sample,
        candidates,
      }
    }
    if (unique.length > 1) {
      return {
        ok: false,
        code: 'invalid_argument',
        field: 'provider',
        message: 'model ' + wanted + ' exists under multiple providers; pass provider. candidates: '
          + unique.map(item => item.provider + '/' + item.model).join(', '),
        candidates: unique,
      }
    }
    const selection: { provider: string; model: string; reasoningEffort?: string } = { provider: unique[0].provider, model: wanted }
    if (text(reasoningEffort)) selection.reasoningEffort = text(reasoningEffort)
    return { ok: true, selection }
  }

  async modelCandidates() {
    try {
      const snapshot = await this.modelCatalogSnapshot()
      return (Array.isArray(snapshot.models) ? snapshot.models : []).slice(0, 50).map(item => ({ provider: item.provider, model: item.model }))
    } catch {
      return []
    }
  }

  /** Read a session's current model/sandbox/approval settings through projections. */
  async sessionConfigView(session) {
    let values: Record<string, any> = {}
    try {
      const projection = await this.ctx.sessionController.projections({ sessionId: String(session.sessionId) }, new AbortController().signal)
      values = projection && projection.values ? projection.values : {}
    } catch {
      values = {}
    }
    const current = await this.sessionCurrentModel(session.sessionId)
    const sandboxPolicy = this.ctx.sandboxPolicy
    const approval = this.ctx.approval
    return {
      sessionId: String(session.sessionId),
      title: text(session.title),
      cwd: text(session.cwd) || null,
      model: current && text(current.model) ? text(current.model) : null,
      provider: current && text(current.provider) ? text(current.provider) : null,
      reasoningEffort: current && text(current.reasoningEffort) ? text(current.reasoningEffort) : null,
      sandboxMode: values.sandboxMode ?? (sandboxPolicy && sandboxPolicy.defaultMode) ?? null,
      approvalPolicy: (values.approvalState && values.approvalState.policy) ?? (approval && approval.config && approval.config.policy) ?? null,
    }
  }

  /** Apply a model selection without auditing; used by initial creation and the audited wrapper. */
  async selectSessionModel(sessionId, selection) {
    if (!selection) return { ok: false, code: 'model_required', message: 'model must not be empty' }
    const before = await this.executorModelOf(sessionId) || null
    try {
      const result = await this.ctx.sessionController.selectModel({
        sessionId,
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      })
      const selected = result && result.selected ? result.selected : selection
      const after = {
        provider: selected.provider || selection.provider,
        model: selected.model || selection.model,
        ...(selected.reasoningEffort || selection.reasoningEffort ? { reasoningEffort: selected.reasoningEffort || selection.reasoningEffort } : {}),
      }
      return { ok: true, before, after }
    } catch (error) {
      return { ok: false, code: 'session_model_switch_failed', message: '无法切换会话模型：' + String(error && error.message ? error.message : error) }
    }
  }

  /** Audited model selection for ria_chat_session_config set (and deprecated executor_config forwarding). */
  async applySessionModel(sessionId, selection, { reason = 'ria_chat_session_config set', actor = 'chat' }: Record<string, any> = {}) {
    const result = await this.selectSessionModel(sessionId, selection)
    if (!result.ok) return result
    this.routerEvent({
      event: 'session.model.changed',
      ticketId: null,
      sessionId,
      actor,
      reason,
      payload: { sessionId, from: result.before, to: result.after, reason },
    })
    return result
  }

  /**
   * Record one release of deprecated parameter forwarding without copying values.
   * The operation log is the durable audit; the router event makes it visible.
   */
  auditToolParamDeprecated(tool, params, replacement, sessionId) {
    const payload = { tool, params: params.slice(), replacement, caller: sessionId, at: now() }
    this.routerEvent({
      event: 'tool.param_deprecated',
      ticketId: null,
      sessionId,
      actor: 'chat',
      reason: 'deprecated parameter',
      payload,
    })
  }

  /**
   * Resolve an exact sessionId or an exact (case-insensitive) title. Roles are
   * intentionally included in the lookup so Chat/Advisor/Sage can be rejected
   * with a precise error instead of a generic "not found".
   */
  async resolveSessionConfigTarget(args) {
    const sessionIdArg = text(args.sessionId)
    const titleArg = text(args.title)
    if (!sessionIdArg && !titleArg) {
      return { error: { ok: false, code: 'session_required', message: 'sessionId or title is required' } }
    }
    const listed = await this.ctx.sessionController.list({})
    const items = Array.isArray(listed && listed.items) ? listed.items : []
    const archived = this.archivedSessionIds()
    let item = null
    if (sessionIdArg) {
      item = items.find(entry => String(entry && entry.sessionId) === sessionIdArg) || null
    } else {
      const query = titleArg.toLowerCase()
      const matches = []
      for (const entry of items) {
        const id = String(entry && entry.sessionId || '')
        if (!id || archived.has(id) || entry.origin === 'subagent' || entry.parentSessionId) continue
        const title = await this.sessionTitle(entry)
        if (String(title || '').trim().toLowerCase() === query) matches.push({ ...entry, sessionId: id, title })
      }
      if (matches.length > 1) {
        return {
          error: {
            ok: false,
            code: 'session_ambiguous',
            message: 'more than one session matches title: ' + titleArg,
            candidates: matches.slice(0, 10).map(entry => ({ sessionId: entry.sessionId, title: entry.title, cwd: entry.cwd || null })),
          },
        }
      }
      item = matches[0] || null
    }
    if (!item) {
      return { error: { ok: false, code: 'session_missing', message: 'session not found: ' + (sessionIdArg || titleArg) } }
    }
    const sessionId = String(item.sessionId)
    const title = await this.sessionTitle(item)
    if (sessionId === String(this.state.chatSessionId || '') || this.roleFor(sessionId) === ROLE_CHAT) {
      return { error: { ok: false, code: 'chat_session_not_editable', message: 'the Chat session is not editable; use ria_chat_executor_config for Executors or ria_chat_grant for permissions' } }
    }
    const executor = this.state.executor(sessionId)
    if (executor && executor.kind === 'managed') {
      return { error: { ok: false, code: 'managed_executor_not_editable', message: 'managed Executors are configured by ria_chat_executor_config (role/routing); model changes here are for ordinary sessions' } }
    }
    if (!executor && this.roleFor(sessionId) === 'advisor') {
      return { error: { ok: false, code: 'role_session_not_editable', message: 'Advisor sessions are not configurable through this tool' } }
    }
    if (!executor && this.roleFor(sessionId) === 'sage') {
      return { error: { ok: false, code: 'role_session_not_editable', message: 'Sage sessions are not configurable through this tool' } }
    }
    if (archived.has(sessionId) || item.origin === 'subagent' || item.parentSessionId) {
      return { error: { ok: false, code: 'session_not_independent', message: 'session is not an ordinary top-level session: ' + sessionId } }
    }
    return { session: { ...item, sessionId, title } }
  }

  async applyExecutorModel(sessionId, selection) {
    if (!selection) return { ok: false, code: 'model_required', message: 'model must not be empty' }
    const before = await this.executorModelOf(sessionId)
    try {
      const result = await this.ctx.sessionController.selectModel({
        sessionId,
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      })
      const selected = result && result.selected ? result.selected : selection
      const after = {
        provider: selected.provider || selection.provider,
        model: selected.model || selection.model,
        ...(selected.reasoningEffort || selection.reasoningEffort ? { reasoningEffort: selected.reasoningEffort || selection.reasoningEffort } : {}),
      }
      this.routerEvent({
        event: 'executor.config.changed',
        ticketId: null,
        sessionId,
        actor: 'chat',
        reason: 'model',
        payload: { executorId: sessionId, field: 'model', before, after },
      })
      return { ok: true, before, after }
    } catch (error) {
      return { ok: false, code: 'executor_model_switch_failed', message: '无法切换 executor 模型：' + String(error && error.message ? error.message : error) }
    }
  }

  /**
   * DSH has no live preset switch, so a preset change means a new Session. The
   * old binding stops being selectable immediately; its session is archived
   * read-only (kept on disk) rather than deleted.
   */
  async recreateExecutor(old, { preset, model, allowAutoDispatch }: Record<string, any> = {}) {
    const executorType = old.executorType === 'reflection' ? 'reflection' : 'work'
    const reservation = Symbol('recreateExecutor')
    if (this.executorTicketId(old) || !this.reserveExecutor(old.sessionId, reservation)) {
      return { ok: false, code: 'executor_busy', message: '先停止或完成 Executor 当前工单，再重建 preset。', previousExecutorId: old.sessionId }
    }
    try {
      const busy = await this.service.executorBusy(old.sessionId)
      const latest = this.state.executor(old.sessionId)
      if (!latest || this.executorTicketId(latest) || busy.busy || busy.unknown || this.turnStartedAt.has(String(old.sessionId))) {
        return { ok: false, code: 'executor_busy', message: 'Executor 仍有活跃回合/队列，或无法确认空闲；稍后再重建。', previousExecutorId: old.sessionId }
      }
      const cwd = text(old.cwd) || join(this.stateDir, executorType === 'reflection' ? 'reflection-executors' : 'executors')
      const inheritedTags = Array.isArray(latest.tags) && latest.tags.length ? latest.tags : []
      const recreateFallback = executorType === 'work'
        ? [normalizeTags([old.projectId, (old.projectCwd || cwd) ? basename(old.projectCwd || cwd) : '', 'general'], TAG_LIMIT)[0] || 'general']
        : []
      const replacementTags = inheritedTags.length ? inheritedTags : recreateFallback
      let replacement
      try {
        replacement = await this.createIdleExecutor({
          scope: old.scope || 'global', projectId: old.projectId || null,
          projectCwd: old.projectCwd || null, executorType, preset, cwd,
          tags: replacementTags,
          // Rebuilding a preset must not silently opt an explicit-only Executor in.
          allowAutoDispatch: allowAutoDispatch === undefined ? latest.allowAutoDispatch !== false : allowAutoDispatch,
        }, 'executor.recreate', reservation)
      } catch (error) {
        return {
          ok: false, code: 'executor_recreate_failed',
          message: '无法用 preset ' + preset + ' 重建 executor：' + String(error && error.message ? error.message : error),
          previousExecutorId: old.sessionId,
        }
      }
      const { sessionId, meta } = replacement
      // A preset rebuild is a new session context: inherit the user-set identity
      // (roleNote; tags were already passed to createIdleExecutor) but never the
      // learned autoTags/recentTopics.
      if (latest.roleNote) this.state.addExecutor(sessionId, { roleNote: latest.roleNote }, { trigger: 'executor.recreate.inherit' })
      if ((latest.allowAutoDispatch !== false) !== meta.allowAutoDispatch) {
        this.recordExecutorAutoDispatchChange(sessionId, latest.allowAutoDispatch !== false, meta.allowAutoDispatch)
      }
      this.state.removeExecutor(old.sessionId)
      let archivedOld = false
      try {
        const registry = this.ctx.workspaceRegistry
        if (registry && typeof registry.archiveSession === 'function') {
          await registry.archiveSession(old.sessionId, { stopActivity: true })
          archivedOld = true
        }
      } catch (error) {
        this.log('warn', 'could not archive old executor session ' + old.sessionId + ': ' + String(error && error.message ? error.message : error))
      }
      let modelResult = null
      if (model) {
        const applied = await this.applyExecutorModel(sessionId, model)
        if (!applied.ok) {
          return {
            ok: false,
            code: applied.code,
            message: applied.message + '（新 executor 已创建：' + sessionId + '，旧绑定已停用）',
            executorSessionId: sessionId,
            previousExecutorId: old.sessionId,
          }
        }
        modelResult = applied.after
      }
      this.routerEvent({
        event: 'executor.config.changed',
        ticketId: null,
        sessionId,
        actor: 'chat',
        reason: 'recreate',
        payload: {
          executorId: old.sessionId,
          newExecutorId: sessionId,
          field: 'preset',
          before: old.preset || DEFAULT_EXECUTOR_PRESET,
          after: preset,
          recreated: true,
          archivedOld,
          ...(modelResult ? { model: modelResult } : {}),
        },
      })
      return {
        ok: true,
        executor: await this.executorConfigView(meta),
        archivedOld,
        model: modelResult,
      }
    } finally {
      this.releaseExecutorReservations(reservation)
    }
  }

}

export function installModelResolver(targetClass) {
  for (const name of Object.getOwnPropertyNames(Mixin.prototype)) {
    if (name === 'constructor') continue
    Object.defineProperty(targetClass.prototype, name, Object.getOwnPropertyDescriptor(Mixin.prototype, name))
  }
}
