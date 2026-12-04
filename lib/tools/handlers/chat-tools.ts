// Chat and Sage role tool handlers installed onto Controller.prototype.
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, createReadStream, existsSync, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'
import { RIA_REQUEST_PREFIX } from '../../channels/request-ids.ts'
import { imageMediaType } from '../../wechat/image.ts'
import { clip } from '../../core/prompts.ts'
import { SANDBOX_MODES, APPROVAL_POLICIES } from '../../grants.ts'
import { CO_MANAGED_KIND, isCoManaged } from '../../roles/co-managed.ts'
import { projectKey } from '../../roles/cognition.ts'
import { CHAT_FILE_LIMIT, CHAT_IMAGE_LIMIT, EXECUTOR_PRESET_WHITELIST, clipText, now, text } from '../../core/shared.ts'
import { clawFileMime, safeClawFileName } from '../../channels/wechat-claw-file.ts'
import { makeNotice } from '../../core/notice.ts'
import { ESCALATION_POLICIES, normalizeEscalationPolicy } from '../../core/risk.ts'
import { DISPATCH_TAG_LIMIT, TAG_LIMIT, mergeTags, normalizeTags } from '../../store/tags.ts'
import { topicProgressCounts, topicSuggestions } from '../../topics.ts'
import { isReflectionDate, reflectionDate } from '../../reflection.ts'
import {
  ACTIVE,
  TERMINAL,
  CHAT_IMAGE_MAX_BYTES,
  CHAT_IMAGE_TOTAL_BYTES,
  CHAT_FILE_HARD_MAX_BYTES,
  STALE_TICKET_MINUTES,
  EXECUTOR_ROLE_NOTE_LIMIT,
  STANDARD_SESSION_PRESETS,
  SYSTEM_CWD_PREFIXES,
  RIA_ANSWER_PREFIX,
  chatFileSensitiveReason,
  chatFileErrorMessage,
  chatFileErrorCode,
  executorDisplayLabel,
  DEFAULT_EXECUTOR_PRESET,
  arrayOfText,
  newId,
  contentText,
  eventOf,
  messageOf,
  eventTimeOf,
  ticketKind,
} from '../../core/controller-helpers.ts'

class ChatToolHandlers {
  declare newSessionCreatedAt: any;
  declare chatCurrentImages: any;
  declare chatRecentImageMessages: any;
  declare chatCaller: any;
  declare service: any;
  declare cognition: any;
  declare routerEvent: any;
  declare state: any;
  declare promptSession: any;
  declare log: any;
  declare roleFor: any;
  declare ctx: any;
  declare coManagement: any;
  declare resolveIndependentTarget: any;
  declare independentSessionById: any;
  declare independentSessions: any;
  declare resolveSessionConfigTarget: any;
  declare sessionConfigView: any;
  declare resolveSessionModel: any;
  declare applySessionModel: any;
  declare sessionTitle: any;
  declare stateDir: any;
  declare createSession: any;
  declare selectSessionModel: any;
  declare executorModelOf: any;
  declare prepareChatImages: any;
  declare executorPresets: any;
  declare createAdvisorForTicket: any;
  declare notifyTicketStatus: any;
  declare settleApprovalByChat: any;
  declare liveQuestionSettlerFor: any;
  declare buildQuestionAnswerPayload: any;
  declare closeQuestionSettler: any;
  declare ticketBundle: any;
  declare ticketView: any;
  declare ticketHasActiveExecutor: any;
  declare executorConfigView: any;
  declare auditToolParamDeprecated: any;
  declare recreateExecutor: any;
  async chatReflect(args: Record<string, any> = {}, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may run or inspect reflections via ria_chat_reflect' }
    const action = text(args.action)
    if (action === 'status') {
      if (!this.service || typeof this.service.toolReflectStatus !== 'function') {
        return { ok: false, code: 'reflection_unavailable', message: 'reflection service is unavailable' }
      }
      return await this.service.toolReflectStatus(exec && exec.signal ? exec.signal : undefined)
    }
    if (action === 'run') {
      if (!this.service || typeof this.service.startReflectionRun !== 'function') {
        return { ok: false, code: 'reflection_unavailable', message: 'reflection service is unavailable' }
      }
      const forDate = text(args.forDate) || undefined
      const trigger = text(args.trigger) === 'schedule' ? 'schedule' : 'manual'
      const force = args.force === true
      return await this.service.startReflectionRun({ forDate, trigger, force, source: 'chat' })
    }
    return { ok: false, code: 'invalid_argument', field: 'action', message: 'action must be status or run' }
  }

  async chatPropose(args, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may propose user memory' }
    try {
      const proposal = this.cognition.propose({
        author: 'user',
        source: 'chat',
        kind: text(args.kind) || 'add',
        targetEntryId: text(args.targetEntryId),
        scope: text(args.scope) || 'global',
        body: text(args.body) || text(args.text),
        cause: text(args.cause),
        sources: Array.isArray(args.sources) ? args.sources : [],
        text: text(args.text),
        evidence: arrayOfText(args.evidence),
        priority: 'high',
      })
      this.routerEvent({ event: 'cognition.proposal', ticketId: null, sessionId: String(exec.agent.id), actor: 'user', reason: 'ria_chat_propose', payload: { proposalId: proposal.id, priority: proposal.priority } })
      const queued = this.notifySageProposal(proposal)
      return { ok: true, proposal, queuedForSage: queued }
    } catch (error) {
      return { ok: false, code: error && error.code ? error.code : 'proposal_failed', message: String(error && error.message ? error.message : error) }
    }
  }

  /** Every newly written proposal wakes Sage with queue delivery; no debounce. */
  notifySageProposal(proposal) {
    const sage = this.state.sageSessionId
    if (!sage || !proposal) return false
    let disputed = 0
    try {
      const db = this.cognition.openDb()
      if (db) disputed = Number(db.prepare("SELECT COUNT(*) n FROM cognition_entries WHERE status='disputed'").get().n)
    } catch { /* count is advisory */ }
    const pending = this.cognition.listProposals().length
    const message = '[新认知提案]\nid: ' + proposal.id + '\nauthor: ' + proposal.author + '\nscope: ' + proposal.scope + '\nkind: ' + (proposal.kind || 'add') + '\n正文: ' + clip(proposal.body || proposal.text || '', 500) + '\npending: ' + pending + '\ndisputed: ' + disputed
    void this.promptSession(sage, message, 'queue').catch(error => this.log('warn', 'could not notify Sage: ' + String(error && error.message ? error.message : error)))
    return true
  }

  sageCaller(exec) {
    return this.roleFor(exec && exec.agent ? exec.agent.id : '') === 'sage'
  }

  sageRead(args, exec) {
    if (!this.sageCaller(exec)) return { ok: false, code: 'forbidden', message: 'only Sage may read cognition' }
    const view = text(args.view)
    if (view === 'summary') {
      const summary = this.cognition.summary()
      return summary.ok === false ? summary : { ok: true, backend: 'sqlite', ...summary }
    }
    if (view === 'projects') return { ok: true, backend: 'sqlite', projects: this.cognition.listProjects({ status: 'active' }) }
    if (view === 'inbox' || args.inbox === true) return { ok: true, backend: 'sqlite', proposals: this.cognition.listProposals().slice(0, 50) }
    if (view === 'entry' || args.id) {
      const id = text(args.id)
      if (!id) return { ok: false, code: 'invalid_argument', message: 'id is required for view=entry' }
      const entry = this.cognition.getEntry(id)
      if (entry) return { ok: true, backend: 'sqlite', entry }
      if (!this.cognition.dbFailed) return { ok: false, code: 'cognition_missing', message: 'entry not found: ' + id }
      return { ok: false, code: 'cognition_db_unavailable', message: this.cognition.dbError?.message || 'cognition database unavailable' }
    }
    if (view === 'entries' || args.query || args.scope) {
      return { ok: true, backend: 'sqlite', entries: this.cognition.searchEntries({ scope: text(args.scope), text: text(args.query), limit: 30 }) }
    }
    if (view) return { ok: false, code: 'invalid_argument', message: 'unknown view: ' + view }
    const summary = this.cognition.summary()
    return summary.ok === false ? summary : { ok: true, backend: 'sqlite', ...summary }
  }

  sageWrite(args, exec) {
    if (!this.sageCaller(exec)) return { ok: false, code: 'forbidden', message: 'only Sage may write cognition' }
    const action = text(args.action) || (args.entry && typeof args.entry === 'object' ? 'upsert_entry' : '')
    if (action === 'set_status') {
      const result = this.cognition.setEntryStatus(text(args.id), { status: text(args.status), reason: text(args.reason), supersededBy: text(args.supersededBy) })
      if (result.ok) this.routerEvent({ event: 'cognition.entry.status', ticketId: null, sessionId: String(exec.agent.id), actor: 'sage', reason: text(args.reason), payload: { entryId: text(args.id), status: text(args.status), supersededBy: text(args.supersededBy) || null } })
      return result
    }
    if (action === 'upsert_project') {
      const result = this.cognition.upsertProject(args.project || {})
      if (result.ok) this.routerEvent({ event: 'cognition.project.upserted', ticketId: null, sessionId: String(exec.agent.id), actor: 'sage', reason: text(args.reason), payload: { projectId: result.project.projectId, status: result.project.status } })
      return result
    }
    if (action === 'upsert_entry' || (args.entry && typeof args.entry === 'object')) {
      if (!args.entry || typeof args.entry !== 'object') return { ok: false, code: 'invalid_argument', message: 'entry is required for upsert_entry' }
      const written = this.cognition.upsertEntry(args.entry)
      if (written.ok) {
        this.routerEvent({ event: 'cognition.entry.upserted', ticketId: null, sessionId: String(exec.agent.id), actor: 'sage', reason: text(args.reason), payload: { entryId: written.entry.id, scope: written.entry.scope } })
        return { ok: true, backend: 'sqlite', entry: written.entry, ...(written.idempotent ? { idempotent: true } : {}) }
      }
      return written
    }
    return { ok: false, code: 'invalid_argument', message: action ? 'unknown action: ' + action : 'action (upsert_entry, set_status, upsert_project) or entry is required' }
  }

  sageDecide(args, exec) {
    if (!this.sageCaller(exec)) return { ok: false, code: 'forbidden', message: 'only Sage may decide cognition proposals' }
    const proposalId = text(args.proposalId)
    const decision = text(args.decision)
    const rationale = text(args.rationale)
    const targetEntryId = text(args.targetEntryId)
    const proposal = this.cognition.getProposal(proposalId)
    const override = args.entry && typeof args.entry === 'object' ? args.entry : null
    const entry = decision === 'accepted' && proposal
      ? {
        ...(override && override.id ? { id: override.id } : {}),
        scope: override && override.scope !== undefined ? override.scope : proposal.scope,
        kind: override && override.kind !== undefined ? override.kind : undefined,
        status: override && override.status !== undefined ? override.status : undefined,
        tags: override && Array.isArray(override.tags) ? override.tags : [],
        body: override && override.body !== undefined ? override.body : proposal.body,
        cause: override && override.cause !== undefined ? override.cause : proposal.cause,
        sources: override && Array.isArray(override.sources) ? override.sources : proposal.sources,
      }
      : undefined
    return this.cognition.decideProposal(proposalId, {
      decision, decidedBy: 'sage', rationale, targetEntryId, entry,
    })
  }

  async sageRequest(args, exec) {
    if (!this.sageCaller(exec)) return { ok: false, code: 'forbidden', message: 'only Sage may create research requests' }
    const mode = text(args.mode) === 'work' ? 'work' : 'reflection'
    const workspace = text(args.workspace)
    const result = await this.requestTicket({ goal: text(args.goal), acceptance: text(args.acceptance), source: 'sage', ...(mode === 'work' && workspace ? { workspace } : {}) }, exec, { mode })
    if (result && result.ok) {
      const relatedEntryIds = Array.isArray(args.relatedEntryIds) ? args.relatedEntryIds.map(text).filter(Boolean).slice(0, 20) : []
      this.state.setTicketMeta(result.ticketId, { origin: 'sage', ...(relatedEntryIds.length ? { relatedEntryIds } : {}), ...(text(args.relatedProposalId) ? { relatedProposalId: text(args.relatedProposalId) } : {}), ...(workspace ? { sageWorkspace: workspace } : {}) })
    }
    return result
  }

  notifySageResearchResult(ticket, status, detail: Record<string, any> = {}) {
    const meta = this.state.ticketMeta(ticket && ticket.ticketId)
    if (!meta || meta.origin !== 'sage' || !this.state.sageSessionId) return false
    const summary = text(detail.summary) || text(detail.message) || ''
    const evidence = Array.isArray(detail.evidence) ? detail.evidence.slice(0, 10).map(String) : []
    const message = '[Sage 核查回执]\nticketId: ' + ticket.ticketId + '\nstatus: ' + status + '\nrelatedEntryIds: ' + (meta.relatedEntryIds || []).join(',') + '\nrelatedProposalId: ' + (meta.relatedProposalId || '') + '\nsummary: ' + clip(summary, 800) + (evidence.length ? '\nevidence: ' + evidence.join(' | ') : '')
    void this.promptSession(this.state.sageSessionId, message, 'queue').catch(error => this.log('warn', 'could not notify Sage research result: ' + String(error && error.message ? error.message : error)))
    this.routerEvent({ event: 'sage.research.notified', ticketId: ticket.ticketId, sessionId: '', actor: 'router', reason: 'sage research terminal', payload: { status, relatedEntryIds: meta.relatedEntryIds || [], relatedProposalId: meta.relatedProposalId || null, summary: clip(summary, 200) } })
    return true
  }

  /**
   * Topic gardener: structure only. It never changes ticket state, never
   * dispatches and never stops a Executor; an archive with unfinished tickets is
   * refused by the store (topic_unfinished).
   */
  sageTopic(args, exec) {
    if (!this.sageCaller(exec)) return { ok: false, code: 'forbidden', message: 'only Sage may groom topics' }
    const action = text(args.action)
    const store = this.service.store
    const sessionId = String(exec && exec.agent ? exec.agent.id : '')
    if (action === 'list') {
      const projectKey = text(args.projectKey)
      const includeArchived = args.includeArchived === true
      const stats = store.runtime ? store.runtime.topicTicketStatuses() : null
      const items = store.topics()
        .filter(topic => includeArchived || (!topic.archivedAt && !topic.mergedInto))
        .filter(topic => !projectKey || String(topic.projectKey || null) === projectKey)
        .map(topic => {
          const links = stats ? (stats.get(topic.topicId) || []) : store.topicLinks(topic.topicId)
          const tickets = stats ? links : links.map(link => this.service.tickets.knownTicket(link.ticketId)).filter(Boolean)
          return {
            topicId: topic.topicId,
            title: topic.title,
            brief: topic.brief || '',
            projectKey: topic.projectKey || null,
            archived: Boolean(topic.archivedAt),
            mergedInto: topic.mergedInto || null,
            ticketCount: links.length,
            progress: topicProgressCounts(tickets),
            updatedAt: topic.updatedAt,
          }
        })
        .sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
      return { ok: true, topics: items, total: items.length }
    }
    const topicId = text(args.topicId)
    const fail = error => ({ ok: false, code: error && error.code ? error.code : 'topic_failed', message: String(error && error.message ? error.message : error) })
    try {
      if (action === 'update') {
        if (!topicId) return { ok: false, code: 'topic_id_required', message: 'topicId is required for update' }
        const patch: Record<string, any> = {}
        if (args.title !== undefined) patch.title = text(args.title)
        if (args.brief !== undefined) patch.brief = text(args.brief)
        if (!Object.keys(patch).length) return { ok: false, code: 'patch_required', message: 'pass title and/or brief' }
        const topic = store.updateTopic(topicId, patch)
        this.routerEvent({ event: 'topic.updated', ticketId: null, sessionId, actor: 'sage', reason: 'ria_sage_topic update', payload: { topicId, fields: Object.keys(patch) } })
        return { ok: true, topic }
      }
      if (action === 'merge') {
        const sourceTopicId = text(args.sourceTopicId)
        const targetTopicId = text(args.targetTopicId)
        if (!sourceTopicId || !targetTopicId) return { ok: false, code: 'topic_id_required', message: 'sourceTopicId and targetTopicId are required for merge' }
        const merged = store.mergeTopic(sourceTopicId, targetTopicId)
        this.routerEvent({ event: 'topic.merged', ticketId: null, sessionId, actor: 'sage', reason: 'ria_sage_topic merge', payload: merged })
        return { ok: true, ...merged }
      }
      if (action === 'archive') {
        if (!topicId) return { ok: false, code: 'topic_id_required', message: 'topicId is required for archive' }
        const archived = store.archiveTopic(topicId)
        this.routerEvent({ event: 'topic.archived', ticketId: null, sessionId, actor: 'sage', reason: 'ria_sage_topic archive', payload: { topicId } })
        return { ok: true, topic: archived }
      }
      return { ok: false, code: 'invalid_action', message: "action must be 'list', 'update', 'merge' or 'archive'" }
    } catch (error) {
      return fail(error)
    }
  }

  /**
   * Append-only audit for user-driven co-management mutations. It reuses the
   * existing events.jsonl pipeline; it never deletes or renames events.
   */
  auditCoManage(kind, watch) {
    if (!watch || !watch.sessionId) return
    const payload = {
      sessionId: String(watch.sessionId),
      title: String(watch.titleSnapshot || watch.title || watch.sessionId),
      cwd: watch.cwd || null,
      allowDispatch: watch.allowDispatch !== false,
    }
    this.state.appendEvent(kind, null, payload)
    // SQLite mode runs without the legacy StateStore event log; keep the
    // user-facing co-management audit on the durable router event stream too.
    try {
      this.service.routerEvents.append({ event: kind, ticketId: null, sessionId: payload.sessionId, actor: 'user', reason: 'co-management audit', payload })
    } catch { /* audit must not break the mutation */ }
  }

  /**
   * Infer initial explicit tags for a co-managed session when allowDispatch is
   * enabled and no explicit tags are set yet. Sources:
   *  1) recent tickets executed by this session (routingTags + topic tags),
   *  2) known vocabulary matched against session title + recent session messages,
   *  3) compact keywords extracted from session title and cwd basename.
   */
  async deriveCoManagedTags(sessionId, { title = '', cwd = '' }: Record<string, any> = {}) {
    const id = String(sessionId || '')
    const candidates = []
    const pushTags = list => {
      for (const item of Array.isArray(list) ? list : []) {
        const value = text(item)
        if (value) candidates.push(value)
      }
    }
    // 1. Recent tickets handled by this session.
    const recentTickets = []
    try {
      for (const ticket of this.service.tickets.tickets()) {
        if (ticket && String(ticket.executor || '') === id) recentTickets.push(ticket)
      }
    } catch { /* best effort */ }
    recentTickets.sort((left, right) => (Number(right.updatedAt) || 0) - (Number(left.updatedAt) || 0))
    const recentTicketText = []
    for (const ticket of recentTickets.slice(0, 5)) {
      const meta = this.state.ticketMeta(ticket.ticketId)
      pushTags(meta && meta.routingTags)
      try {
        const primaryTopicId = this.service.store.primaryTopicFor(ticket.ticketId)
        const topic = primaryTopicId ? this.service.store.topic(primaryTopicId) : null
        if (topic) pushTags(topic.tags)
      } catch { /* best effort */ }
      if (ticket.goal) recentTicketText.push(String(ticket.goal))
    }

    // 2. Recent user/assistant messages from the session itself.
    const recentSessionText = []
    try {
      if (id && this.ctx && this.ctx.sessionController && typeof this.ctx.sessionController.events === 'function') {
        const page = await this.ctx.sessionController.events({
          address: { kind: 'session', sessionId: id },
          maxMessages: 20,
        }, new AbortController().signal)
        for (const record of (Array.isArray(page && page.records) ? page.records : []).slice(-10)) {
          const msg = messageOf(record)
          if (msg && msg.text) recentSessionText.push(String(msg.text).slice(0, 300))
        }
      }
    } catch { /* session events optional */ }

    // 3. Match known tag vocabulary against title + recent tasks/messages.
    const vocab = new Set()
    try {
      for (const topic of this.service.store.topics()) {
        for (const tag of Array.isArray(topic && topic.tags) ? topic.tags : []) vocab.add(String(tag))
      }
    } catch { /* best effort */ }
    for (const item of this.state.executors()) {
      for (const tag of Array.isArray(item.tags) ? item.tags : []) vocab.add(String(tag))
      for (const tag of Object.keys(item.autoTags || {})) vocab.add(String(tag))
    }
    const haystack = [title, ...recentTicketText, ...recentSessionText].filter(Boolean).join('\n').toLowerCase()
    if (haystack) {
      for (const tag of vocab) {
        const needle = String(tag || '').trim().toLowerCase()
        if (needle && needle !== 'general' && haystack.includes(needle)) candidates.push(tag)
      }
    }

    // 4. Extract concise tokens from the session title itself.
    const rawTitle = text(title)
    if (rawTitle && rawTitle !== id) {
      const stopWords = new Set(['session', 'chat', 'default', 'untitled', 'new', 'task', 'work', 'the', 'and', 'for', 'with', 'from', 'into', '会话', '新建', '默认', '任务'])
      const pieces = rawTitle
        .split(/[\s/\\,:;()[\]{}|·•—–]+/)
        .map(item => item.trim())
        .filter(item => item && [...item].length >= 2 && [...item].length <= 20)
      for (const piece of pieces) {
        if (!stopWords.has(piece.toLowerCase())) candidates.push(piece)
      }
    }

    // 5. Fallback to cwd project basename if still empty.
    const normalized = normalizeTags(candidates, DISPATCH_TAG_LIMIT)
    if (normalized.length) return normalized
    const dirName = cwd ? basename(cwd) : ''
    const fallback = normalizeTags([dirName || 'general'], DISPATCH_TAG_LIMIT)
    return fallback.length ? fallback : ['general']
  }

  /** The single co-management entry: observation/relay + dispatch. */
  async chatCoManage(args, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may manage co-managed sessions' }
    const action = text(args.action)
    if (args.all !== undefined && action !== 'remove') {
      return { ok: false, code: 'invalid_argument', field: 'all', message: 'all is only valid with action=remove' }
    }
    const view = watch => ({
      sessionId: watch.sessionId, title: watch.titleSnapshot,
      cwd: watch.cwd || null, tags: Array.isArray(watch.tags) ? watch.tags.slice() : [],
      roleNote: watch.roleNote || '', relay: watch.options || {}, allowDispatch: watch.allowDispatch !== false,
      addedAt: watch.addedAt, status: watch.status, titleSnapshot: watch.titleSnapshot, addedBy: watch.addedBy || 'chat',
    })
    const executorView = sessionId => {
      const executor = this.state.executor(sessionId) || {}
      const title = executorDisplayLabel(executor, executor.title || '')
      return { ...executor, allowAutoDispatch: executor.allowAutoDispatch !== false, title }
    }
    if (action === 'list') {
      const sessionId = text(args.sessionId)
      const all = this.coManagement.watches().map(view)
      return { ok: true, action: 'list', coManagement: all, watches: all, executors: all, ...(sessionId ? { session: all.find(item => item.sessionId === sessionId) || null } : {}) }
    }
    let sessionId = text(args.sessionId)
    if (action === 'add' && !sessionId && text(args.title)) {
      const target = await this.resolveIndependentTarget({ title: text(args.title) })
      if (target.error) return target.error
      sessionId = target.session.sessionId
      args = { ...args, title: target.session.title }
    }
    if (action === 'remove') {
      const before = this.coManagement.watches()
      const removed = this.coManagement.remove({ sessionId, all: args.all === true })
      if (!removed.ok) return removed
      const after = this.coManagement.watches()
      const changed = before.filter(item => {
        const next = after.find(entry => entry.sessionId === item.sessionId)
        return next && next.status === 'inactive' && item.status !== 'inactive'
      }).map(view)
      for (const item of changed) this.auditCoManage('co_manage.removed', item)
      this.state.syncCoManagedExecutors(); this.state.save()
      return { ok: true, action: 'remove', removed: Boolean(removed.removed), count: changed.length, entries: changed }
    }
    if (!sessionId) return { ok: false, code: 'session_required', message: 'sessionId is required' }
    const patch: Record<string, any> = {}
    if (args.title !== undefined) patch.title = text(args.title)
    if (args.cwd !== undefined) {
      if (!text(args.cwd) || !isAbsolute(text(args.cwd))) return { ok: false, code: 'invalid_cwd', message: 'cwd must be an absolute path' }
      patch.cwd = text(args.cwd)
    }
    if (args.tags !== undefined) { if (!Array.isArray(args.tags)) return { ok: false, code: 'invalid_tags', message: 'tags must be an array' }; patch.tags = normalizeTags(args.tags, TAG_LIMIT) }
    if (args.roleNote !== undefined) { if (typeof args.roleNote !== 'string' || [...args.roleNote].length > EXECUTOR_ROLE_NOTE_LIMIT) return { ok: false, code: 'invalid_role_note', message: 'invalid roleNote' }; patch.roleNote = args.roleNote }
    if (args.allowDispatch !== undefined) patch.allowDispatch = args.allowDispatch !== false
    const relay = args.relay && typeof args.relay === 'object' ? args.relay : null
    if (relay) patch.relay = relay
    if (action === 'set') {
      if (!Object.keys(patch).length) return { ok: false, code: 'config_required', message: 'set requires at least one field' }
      const currentWatch = this.coManagement.watch(sessionId)
      if (!currentWatch) return { ok: false, code: 'not_co_managed', message: sessionId + ' is not co-managed' }
      const effectiveAllowDispatch = patch.allowDispatch !== undefined ? patch.allowDispatch : (currentWatch.allowDispatch !== false)
      const hasExistingTags = Array.isArray(currentWatch.tags) && currentWatch.tags.length > 0
      if (effectiveAllowDispatch && patch.tags === undefined && !hasExistingTags) {
        patch.tags = await this.deriveCoManagedTags(sessionId, {
          title: patch.title || currentWatch.titleSnapshot || '',
          cwd: patch.cwd || currentWatch.cwd || '',
        })
      }
      const updated = this.coManagement.update(sessionId, patch)
      if (!updated.ok) return { ok: false, code: 'not_co_managed', message: sessionId + ' is not co-managed' }
      this.auditCoManage('co_manage.updated', updated.watch)
      this.state.syncCoManagedExecutors(); this.state.save()
      return { ok: true, action: 'set', coManagement: view(updated.watch), watch: view(updated.watch), executor: executorView(sessionId) }
    }
    if (action !== 'add') return { ok: false, code: 'invalid_action', message: 'action must be add, set, remove or list' }
    const existing = this.coManagement.watch(sessionId)
    if (existing) {
      // Idempotent add: merge only the supplied fields. autoTags live on the
      // derived executor and are preserved by syncCoManagedExecutors.
      const effectiveAllowDispatch = patch.allowDispatch !== undefined ? patch.allowDispatch : (existing.allowDispatch !== false)
      const hasExistingTags = Array.isArray(existing.tags) && existing.tags.length > 0
      if (effectiveAllowDispatch && patch.tags === undefined && !hasExistingTags) {
        patch.tags = await this.deriveCoManagedTags(sessionId, {
          title: patch.title || existing.titleSnapshot || '',
          cwd: patch.cwd || existing.cwd || '',
        })
      }
      const updated = this.coManagement.update(sessionId, patch)
      if (updated.ok) this.auditCoManage('co_manage.updated', updated.watch)
      this.state.syncCoManagedExecutors()
      this.state.save()
      return { ok: true, action: 'add', coManagement: view(updated.watch), watch: view(updated.watch), executor: executorView(sessionId), existing: true }
    }
    const session = await this.independentSessionById(sessionId)
    if (!session) return { ok: false, code: 'session_unavailable', message: 'ordinary session not found: ' + sessionId }
    const cwd = patch.cwd || text(session.cwd)
    if (!cwd || !isAbsolute(cwd)) return { ok: false, code: 'cwd_required', message: 'cwd is required and must be absolute' }
    const resolvedTitle = patch.title || text(session.title) || ''
    const allowDispatch = patch.allowDispatch !== false
    const initialTags = patch.tags !== undefined
      ? patch.tags
      : (allowDispatch ? await this.deriveCoManagedTags(sessionId, { title: resolvedTitle, cwd }) : [])
    const added = this.coManagement.add({
      sessionId, title: resolvedTitle, cwd, tags: initialTags,
      roleNote: patch.roleNote || '', allowDispatch,
      addedBy: String(exec.agent.id), manual: args.manual === true, relay: relay || { relayReplies: true, relayQuestions: true },
    })
    if (!added.ok) return added
    this.auditCoManage('co_manage.added', added.watch)
    this.state.syncCoManagedExecutors(); this.state.save()
    return { ok: true, action: 'add', coManagement: view(added.watch), watch: view(added.watch), executor: executorView(sessionId), existing: added.existing }
  }



  async chatSessions(args, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may list sessions' }
    const limit = Number.isSafeInteger(args.limit) ? Math.max(1, Math.min(20, args.limit)) : 10
    const query = text(args.query).toLowerCase()
    const sessions = await this.independentSessions()
    const filtered = query
      ? sessions.filter(item => String(item.title || '').toLowerCase().includes(query) || String(item.cwd || '').toLowerCase().includes(query))
      : sessions
    // A session can look idle in the list projection and still be parked on a
    // pending approval or question. Read the state per row and keep the listing
    // intact when one session's live state is gone.
    const signal = new AbortController().signal
    const rows = await Promise.all(filtered.slice(0, limit).map(async item => {
      let state
      try {
        state = await this.ctx.sessionController.state({ sessionId: item.sessionId }, signal)
      } catch {
        state = null
      }
      return {
        sessionId: item.sessionId,
        title: item.title || '(untitled)',
        cwd: item.cwd || null,
        running: Boolean((state && state.running) || item.running),
        pendingInput: Array.isArray(state && state.pendingInput) ? state.pendingInput.slice() : [],
        updatedAt: item.updatedAt || null,
      }
    }))
    return { ok: true, sessions: rows, total: filtered.length }
  }

  async chatSessionConfig(args, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may configure sessions' }
    const action = text(args.action)
    if (action === 'get') {
      const forbidden = ['model', 'provider', 'reasoningEffort', 'newTitle', 'sandboxMode', 'approvalPolicy', 'reason']
        .find(key => Object.hasOwn(args, key))
      if (forbidden) return { ok: false, code: 'invalid_argument', field: forbidden, message: 'get accepts only action/sessionId/title' }
      const target = await this.resolveSessionConfigTarget(args)
      if (target.error) return target.error
      const view = await this.sessionConfigView(target.session)
      return { ok: true, action: 'get', ...view }
    }
    if (action === 'set') {
      if (Object.hasOwn(args, 'newTitle')) {
        return { ok: false, code: 'invalid_argument', field: 'newTitle', message: 'newTitle is only valid for action=rename' }
      }
      if (args.sandboxMode !== undefined || args.approvalPolicy !== undefined) {
        return { ok: false, code: 'permission_change_forbidden', message: 'sandboxMode/approvalPolicy are permissions and must go through ria_chat_grant; this tool changes model settings only' }
      }
      const model = text(args.model)
      const effort = text(args.reasoningEffort)
      if (!model && !effort) {
        return { ok: false, code: 'config_required', message: 'pass model and/or reasoningEffort for action=set' }
      }
      const target = await this.resolveSessionConfigTarget(args)
      if (target.error) return target.error
      const view = await this.sessionConfigView(target.session)
      let selection
      if (model) {
        const resolved = await this.resolveSessionModel({ model, provider: text(args.provider), reasoningEffort: effort })
        if (!resolved.ok) return resolved
        selection = resolved.selection
      } else {
        if (!view.model || !view.provider) return { ok: false, code: 'model_required', message: 'reasoningEffort alone requires the session to have a current model' }
        selection = { provider: view.provider, model: view.model, reasoningEffort: effort }
      }
      const reason = text(args.reason) || 'ria_chat_session_config set'
      const applied = await this.applySessionModel(target.session.sessionId, selection, { reason, actor: 'chat' })
      if (!applied.ok) return applied
      return {
        ok: true,
        action: 'set',
        sessionId: target.session.sessionId,
        title: target.session.title,
        before: applied.before,
        after: applied.after,
        effective: 'next-turn',
        reason,
      }
    }
    if (action === 'rename') {
      const forbidden = ['model', 'provider', 'reasoningEffort', 'sandboxMode', 'approvalPolicy', 'reason']
        .find(key => Object.hasOwn(args, key))
      if (forbidden) return { ok: false, code: 'invalid_argument', field: forbidden, message: 'rename accepts only action/sessionId/title/newTitle' }
      const target = await this.resolveSessionConfigTarget(args)
      if (target.error) return target.error
      const newTitle = text(args.newTitle)
      if (!newTitle || [...newTitle].length > 80) {
        return { ok: false, code: 'invalid_argument', field: 'newTitle', message: 'newTitle must be 1-80 characters after trimming' }
      }
      const from = target.session.title
      const listed = await this.ctx.sessionController.list({})
      const items = Array.isArray(listed && listed.items) ? listed.items : []
      const duplicates = []
      for (const entry of items) {
        const id = String(entry && entry.sessionId || '')
        if (!id || id === target.session.sessionId) continue
        const title = await this.sessionTitle(entry)
        if (String(title || '').trim().toLowerCase() === newTitle.toLowerCase()) duplicates.push({ sessionId: id, title })
      }
      try {
        await this.ctx.sessionController.rename({ sessionId: target.session.sessionId, title: newTitle })
      } catch (error) {
        return { ok: false, code: 'rename_failed', message: 'could not rename session: ' + String(error && error.message ? error.message : error) }
      }
      const watch = this.coManagement && typeof this.coManagement.watch === 'function' ? this.coManagement.watch(target.session.sessionId) : null
      if (watch) {
        try {
          this.coManagement.update(target.session.sessionId, { title: newTitle })
          this.state.syncCoManagedExecutors()
          this.state.save()
        } catch (error) {
          this.log('warn', 'could not update co-management title for ' + target.session.sessionId + ': ' + String(error && error.message ? error.message : error))
        }
      }
      this.routerEvent({
        event: 'session.renamed',
        ticketId: null,
        sessionId: target.session.sessionId,
        actor: 'chat',
        reason: 'ria_chat_session_config rename',
        payload: { sessionId: target.session.sessionId, from, to: newTitle },
      })
      return {
        ok: true,
        action: 'rename',
        sessionId: target.session.sessionId,
        from,
        to: newTitle,
        renamed: true,
        ...(duplicates.length ? {
          duplicateTitle: true,
          duplicateSessions: duplicates,
          warning: 'another session already uses this title; rename succeeded',
        } : {}),
      }
    }
    return { ok: false, code: 'invalid_action', message: 'action must be get, set or rename' }
  }

  async chatNewSession(args, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may create sessions' }
    const title = text(args.title)
    if (!title) return { ok: false, code: 'title_required', message: 'title must not be empty' }
    if (title.length > 80) return { ok: false, code: 'title_too_long', message: 'title must be at most 80 characters' }
    const rawCwd = text(args.cwd)
    if (!rawCwd) return { ok: false, code: 'cwd_required', message: 'cwd must not be empty' }
    if (!isAbsolute(rawCwd)) return { ok: false, code: 'cwd_not_absolute', message: 'cwd must be an absolute path' }
    let cwd
    try { cwd = realpathSync(rawCwd) } catch (error) {
      return { ok: false, code: 'cwd_missing', message: 'cwd does not exist: ' + rawCwd }
    }
    let stat
    try { stat = statSync(cwd) } catch (error) {
      return { ok: false, code: 'cwd_unreadable', message: 'cwd is not readable: ' + cwd }
    }
    if (!stat.isDirectory()) return { ok: false, code: 'cwd_not_directory', message: 'cwd is not a directory: ' + cwd }
    let stateRoot = this.stateDir
    try { stateRoot = realpathSync(this.stateDir) } catch { /* keep resolved */ }
    const dshHome = join(process.env.HOME || '', '.dsh')
    const blocked = (root, label) => {
      const prefix = root.endsWith(sep) ? root : root + sep
      return cwd === root || cwd.startsWith(prefix) ? label : ''
    }
    const stateReason = blocked(stateRoot, 'cwd must not be inside Ria state directory')
    if (stateReason) return { ok: false, code: 'cwd_forbidden', message: stateReason + ': ' + cwd }
    const dshReason = dshHome ? blocked(dshHome, 'cwd must not be inside ~/.dsh') : ''
    if (dshReason) return { ok: false, code: 'cwd_forbidden', message: dshReason + ': ' + cwd }
    if (cwd === sep) return { ok: false, code: 'cwd_forbidden', message: 'cwd must not be the filesystem root' }
    for (const prefix of SYSTEM_CWD_PREFIXES) {
      if (cwd === prefix || cwd.startsWith(prefix + sep)) {
        return { ok: false, code: 'cwd_forbidden', message: 'cwd must not be a system directory: ' + cwd }
      }
    }
    const preset = text(args.preset) || 'standard'
    if (!STANDARD_SESSION_PRESETS.has(preset)) {
      return { ok: false, code: 'preset_invalid', message: 'preset must be one of ' + [...STANDARD_SESSION_PRESETS].join(', ') }
    }
    const modelArg = text(args.model)
    const providerArg = text(args.provider)
    const effortArg = text(args.reasoningEffort)
    const sandboxMode = text(args.sandboxMode) || undefined
    const approvalPolicy = text(args.approvalPolicy) || undefined
    if (sandboxMode && !SANDBOX_MODES.includes(sandboxMode)) {
      return { ok: false, code: 'invalid_argument', field: 'sandboxMode', message: 'sandboxMode must be one of ' + SANDBOX_MODES.join(', ') }
    }
    if (approvalPolicy && !APPROVAL_POLICIES.includes(approvalPolicy)) {
      return { ok: false, code: 'invalid_argument', field: 'approvalPolicy', message: 'approvalPolicy must be one of ' + APPROVAL_POLICIES.join(', ') }
    }
    let initialSelection = null
    if (modelArg) {
      const resolved = await this.resolveSessionModel({ model: modelArg, provider: providerArg, reasoningEffort: effortArg })
      if (!resolved.ok) return resolved
      initialSelection = resolved.selection
    } else if (providerArg) {
      return { ok: false, code: 'model_required', message: 'provider requires model for a new session' }
    }
    const nowAt = now()
    this.newSessionCreatedAt = (this.newSessionCreatedAt || []).filter(at => nowAt - at < 60_000)
    if (this.newSessionCreatedAt.length >= 5) {
      const waitMs = Math.max(0, 60_000 - (nowAt - this.newSessionCreatedAt[0]))
      return { ok: false, code: 'session_rate_limited', message: 'at most 5 sessions per minute; retry in ' + Math.ceil(waitMs / 1000) + 's' }
    }
    const sessionId = 'session-' + randomUUID()
    let created
    try {
      created = await this.createSession({ sessionId, cwd, agentPreset: preset, title })
    } catch (error) {
      return { ok: false, code: 'session_create_failed', message: 'could not create session: ' + String(error && error.message ? error.message : error) }
    }
    this.newSessionCreatedAt.push(nowAt)
    let initialModel = initialSelection
    let initialView = null
    try {
      if (initialSelection) {
        const selected = await this.selectSessionModel(sessionId, initialSelection)
        if (!selected.ok) return { ok: false, code: 'session_config_failed', sessionId, message: selected.message }
        initialModel = selected.after
      } else if (effortArg) {
        const current = await this.executorModelOf(sessionId)
        if (!current) return { ok: false, code: 'session_config_failed', sessionId, message: 'could not read the initial session model' }
        const selected = await this.selectSessionModel(sessionId, { ...current, reasoningEffort: effortArg })
        if (!selected.ok) return { ok: false, code: 'session_config_failed', sessionId, message: selected.message }
        initialModel = selected.after
      }
      if (sandboxMode) created.agent.session.append('sandbox/mode', { mode: sandboxMode })
      if (approvalPolicy) created.agent.session.append('approval/policy', { policy: approvalPolicy })
      initialView = await this.sessionConfigView({ sessionId, title, cwd })
    } catch (error) {
      return { ok: false, code: 'session_config_failed', sessionId, message: String(error && error.message ? error.message : error) }
    }
    const createdPayload = {
      title, cwd, preset,
      model: initialView && initialView.model ? initialView.model : (initialModel && initialModel.model ? initialModel.model : null),
      provider: initialView && initialView.provider ? initialView.provider : (initialModel && initialModel.provider ? initialModel.provider : null),
      reasoningEffort: initialView && initialView.reasoningEffort ? initialView.reasoningEffort : (initialModel && initialModel.reasoningEffort ? initialModel.reasoningEffort : null),
      sandboxMode: initialView && initialView.sandboxMode ? initialView.sandboxMode : (sandboxMode || null),
      approvalPolicy: initialView && initialView.approvalPolicy ? initialView.approvalPolicy : (approvalPolicy || null),
    }
    this.routerEvent({
      event: 'session.created.by_chat',
      ticketId: null,
      sessionId,
      actor: 'chat',
      reason: 'ria_chat_new_session',
      payload: createdPayload,
    })
    this.routerEvent({
      event: 'session.created',
      ticketId: null,
      sessionId,
      actor: 'chat',
      reason: 'ria_chat_new_session',
      payload: createdPayload,
    })
    let firstMessageSent = false
    let firstMessageError = ''
    const firstMessage = text(args.firstMessage)
    if (firstMessage) {
      try {
        await this.promptSession(sessionId, firstMessage)
        firstMessageSent = true
      } catch (error) {
        firstMessageError = String(error && error.message ? error.message : error)
        this.log('warn', 'could not send first message to ' + sessionId + ': ' + firstMessageError)
      }
    }
    return {
      ok: true,
      sessionId,
      title,
      cwd,
      model: createdPayload.model,
      provider: createdPayload.provider,
      reasoningEffort: createdPayload.reasoningEffort,
      sandboxMode: createdPayload.sandboxMode,
      approvalPolicy: createdPayload.approvalPolicy,
      ...(firstMessage ? { firstMessageSent, ...(firstMessageError ? { firstMessageError } : {}) } : {}),
    }
  }

  async chatSendImage(args, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may send images' }
    if (!Array.isArray(args.paths) || args.paths.length < 1 || args.paths.some(path => typeof path !== 'string')) {
      return { ok: false, code: 'image_paths_required', message: 'paths 必须包含 1–5 个本地图片绝对路径' }
    }
    if (args.paths.length > CHAT_IMAGE_LIMIT) return { ok: false, code: 'images_limit', message: '一次最多发送 5 张图片' }
    if (args.caption !== undefined && typeof args.caption !== 'string') return { ok: false, code: 'caption_invalid', message: 'caption 必须是文字' }
    const caption = text(args.caption)
    if (caption.length > 2000) return { ok: false, code: 'caption_too_long', message: 'caption 最多 2000 字符' }
    const unavailable = (code, message) => ({ ok: false, code, message,
      results: args.paths.map(path => ({ path, ok: false, code, error: message })) })
    const claw = this.service.wechatClaw
    if (!claw || !claw.session || claw.session.stopping || !claw.outbound || typeof claw.outbound.enqueueImage !== 'function') {
      return unavailable('claw_not_connected', '微信 Claw 尚未连接/登录，未发送图片')
    }
    if (!claw.peer || !claw.peer.userId || !claw.peer.contextToken) return unavailable('claw_no_peer', '微信 Claw 尚无可回复目标；请先发一条微信消息')
    if (claw.paused || claw.outbound.paused) return unavailable('claw_paused', '微信 Claw 推送已暂停，未发送图片')
    const prepared = await this.prepareChatImages({ images: args.paths }, { partial: true, hostValidation: false })
    if (!prepared.ok) return unavailable(prepared.code, prepared.message)
    const results = []
    let captionResult
    if (caption && prepared.files.length) {
      try {
        const sent = await claw.outbound.enqueue(caption)
        captionResult = { ok: true, messageId: typeof sent === 'string' ? sent : sent && (sent.msg_id || sent.message_id) || null }
      } catch (error) {
        // Caption is independent from image delivery; expose its failure and
        // still attempt the validated images in the same serial queue.
        captionResult = { ok: false, error: String(error && error.message || error) }
      }
    }
    for (const entry of prepared.results) {
      if (!entry.ok) {
        results.push({ path: entry.path, ok: false, code: entry.code, error: entry.message })
        continue
      }
      try {
        const file = entry.file
        // Outbound -> Claw.sendImage -> uploadClawImage -> sendItems. Never
        // substitute a file_item, base64 body, or URL for an image_item.
        const sent = await claw.outbound.enqueueImage({ name: file.name, buffer: file.buffer, mime: file.mediaType, ref: file.path })
        results.push({ path: entry.path, ok: true, messageId: typeof sent === 'string' ? sent : sent && (sent.msg_id || sent.message_id) || null })
      } catch (error) {
        results.push({ path: entry.path, ok: false, code: error && error.code || 'image_send_failed', error: String(error && error.message || error) })
      }
    }
    const sentCount = results.filter(item => item.ok).length
    const ok = sentCount === results.length && (!captionResult || captionResult.ok)
    return { ok, ...(ok ? {} : { code: sentCount ? 'images_partial' : 'images_failed' }),
      sent: sentCount, failed: results.length - sentCount, results,
      ...(captionResult ? { caption: captionResult } : {}),
      message: ok ? '图片已发送' : '部分或全部图片未发送，请查看逐张结果',
    }
  }

  async chatSendFile(args, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may send files' }
    if (!Array.isArray(args.paths) || args.paths.length < 1
      || args.paths.some(path => typeof path !== 'string' || !path.trim())) {
      return { ok: false, code: 'invalid_paths', message: 'paths 必须包含 1–3 个本地文件绝对路径' }
    }
    if (args.paths.length > CHAT_FILE_LIMIT) {
      return { ok: false, code: 'too_many_paths', message: '一次最多发送 ' + CHAT_FILE_LIMIT + ' 个文件' }
    }
    if (args.caption !== undefined && typeof args.caption !== 'string') {
      return { ok: false, code: 'caption_invalid', message: 'caption 必须是文字' }
    }
    const caption = text(args.caption)
    if (caption.length > 2000) return { ok: false, code: 'caption_too_long', message: 'caption 最多 2000 字符' }
    const paths = args.paths.map(path => path.trim())

    const inspect = path => {
      if (!isAbsolute(path)) return { ok: false, path, code: 'path_not_absolute', message: '路径必须是绝对路径：' + path }
      const sensitive = chatFileSensitiveReason(path)
      if (sensitive) return { ok: false, path, code: 'forbidden_path', message: '敏感路径已拒绝：' + sensitive }
      let stats
      try {
        stats = statSync(path)
      } catch (error) {
        return { ok: false, path, code: chatFileErrorCode(error), message: '无法读取文件：' + path + '（' + String(error && error.message ? error.message : error) + '）' }
      }
      if (!stats.isFile()) return { ok: false, path, code: 'invalid_path', message: '不是普通文件：' + path }
      if (stats.size > CHAT_FILE_HARD_MAX_BYTES) {
        return { ok: false, path, code: 'file_hard_limit', message: '文件大小 ' + stats.size + ' B 超过 1 GB 兜底上限（' + CHAT_FILE_HARD_MAX_BYTES + ' B）：因需整体读入内存；请确认是否接受该上限：' + path }
      }
      if (stats.size === 0) return { ok: false, path, code: 'file_empty', message: '文件为空：' + path }
      let realPath = path
      try {
        realPath = realpathSync(path)
      } catch (error) {
        return { ok: false, path, code: chatFileErrorCode(error), message: '无法解析文件路径：' + path + '（' + String(error && error.message ? error.message : error) + '）' }
      }
      const realSensitive = chatFileSensitiveReason(realPath)
      if (realSensitive) return { ok: false, path, code: 'forbidden_path', message: '敏感路径已拒绝：' + realSensitive }
      let buffer
      try {
        buffer = readFileSync(path)
      } catch (error) {
        return { ok: false, path, code: chatFileErrorCode(error), message: '无法读取文件：' + path + '（' + String(error && error.message ? error.message : error) + '）' }
      }
      if (buffer.length > CHAT_FILE_HARD_MAX_BYTES) {
        return { ok: false, path, code: 'file_hard_limit', message: '文件大小 ' + buffer.length + ' B 超过 1 GB 兜底上限（' + CHAT_FILE_HARD_MAX_BYTES + ' B）：因需整体读入内存；请确认是否接受该上限：' + path }
      }
      const name = safeClawFileName(basename(path))
      return { ok: true, path, realPath, name, mime: clawFileMime(name), size: buffer.length, buffer }
    }

    const prepared = paths.map(inspect)
    const claw = this.service.wechatClaw
    const unavailable = (code, message) => ({
      ok: false, code, message,
      results: prepared.map(item => item.ok
        ? { path: item.path, ok: false, code, message }
        : { path: item.path, ok: false, code: item.code, message: item.message }),
    })
    if (!claw || !claw.session || claw.session.stopping || !claw.outbound) {
      return unavailable('claw_not_connected', '微信 Claw 尚未连接/登录，未发送文件')
    }
    if (typeof claw.outbound.enqueueFile !== 'function') {
      return unavailable('channel_unsupported', '微信 Claw 通道不支持文件发送')
    }
    if (!claw.peer || !claw.peer.userId || !claw.peer.contextToken) {
      return unavailable('claw_no_peer', '微信 Claw 尚无可回复目标；请先发一条微信消息')
    }
    if (claw.paused || claw.outbound.paused) {
      return unavailable('claw_paused', '微信 Claw 推送已暂停，未发送文件')
    }

    const results = []
    let captionResult
    if (caption && prepared.some(item => item.ok)) {
      try {
        const sent = await claw.outbound.enqueue(caption)
        captionResult = { ok: true, messageId: typeof sent === 'string' ? sent : sent && (sent.msg_id || sent.message_id) || null }
      } catch (error) {
        captionResult = { ok: false, code: chatFileErrorCode(error), error: chatFileErrorMessage(error) }
      }
    }
    for (const item of prepared) {
      if (!item.ok) {
        results.push({ path: item.path, ok: false, code: item.code, message: item.message })
        continue
      }
      try {
        const sent = await claw.outbound.enqueueFile({ name: item.name, buffer: item.buffer, mime: item.mime, ref: item.path })
        const messageId = typeof sent === 'string' ? sent : sent && (sent.msg_id || sent.message_id) || null
        results.push({ path: item.path, ok: true, messageId })
        if (typeof claw.recordFileSend === 'function') {
          try { claw.recordFileSend({ delivered: true, name: item.name, bytes: item.size, path: item.path }) } catch { /* best effort */ }
        }
      } catch (error) {
        const code = chatFileErrorCode(error)
        const message = chatFileErrorMessage(error)
        results.push({ path: item.path, ok: false, code, message })
        if (typeof claw.recordFileSend === 'function') {
          try { claw.recordFileSend({ delivered: false, name: item.name, bytes: item.size, path: item.path, code, error: message }) } catch { /* best effort */ }
        }
      }
    }
    const sent = results.filter(item => item.ok).length
    const failed = results.length - sent
    const partial = sent > 0 && failed > 0
    const ok = sent > 0
    const code = sent === 0 ? 'files_failed' : partial ? 'files_partial' : undefined
    return {
      ok, ...(code ? { code } : {}), sent, failed, partial, results,
      ...(captionResult ? { caption: captionResult } : {}),
      message: sent === 0
        ? '文件未发送，请查看逐条结果'
        : partial ? '部分文件未发送，请查看逐条结果' : '文件已发送',
    }
  }

  async chatRead(args, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may read a session' }
    const target = await this.resolveIndependentTarget(args)
    if (target.error) return target.error
    const session = target.session
    // No fixed upper cap: the caller may request the whole readable tail.
    const limit = Number.isSafeInteger(args.limit) && args.limit > 0 ? args.limit : 20
    const afterSeq = Number.isSafeInteger(args.afterSeq) ? args.afterSeq : -1
    let state
    try {
      state = await this.ctx.sessionController.state({ sessionId: session.sessionId }, new AbortController().signal)
    } catch (error) {
      return { ok: false, code: 'session_unavailable', message: String(error && error.message ? error.message : error) }
    }
    let page
    try {
      page = await this.ctx.sessionController.events({
        address: { kind: 'session', sessionId: session.sessionId },
        throughSeq: Number.isSafeInteger(state.cursor) ? state.cursor : undefined,
        maxMessages: Math.min(10000, Math.max(limit * 2, 40)),
      }, new AbortController().signal)
    } catch (error) {
      return { ok: false, code: 'read_failed', sessionId: session.sessionId, message: String(error && error.message ? error.message : error) }
    }
    const messages = []
    for (const record of Array.isArray(page && page.records) ? page.records : []) {
      const message = messageOf(record)
      if (!message) continue
      if (message.seq !== undefined && message.seq <= afterSeq) continue
      messages.push({
        role: message.role,
        text: message.text,
        seq: message.seq,
        at: message.at,
      })
    }
    const selected = messages.slice(-limit)
    const cursor = selected.length && Number.isSafeInteger(selected[selected.length - 1].seq)
      ? selected[selected.length - 1].seq
      : afterSeq
    // queue stays null when the session has no live agent; flattening that into
    // "empty" would claim knowledge the state controller does not have.
    const queue = Array.isArray(state.queue)
      ? state.queue.map(item => ({ id: item.id, placement: item.placement }))
      : null
    return {
      ok: true,
      sessionId: session.sessionId,
      title: session.title || '(untitled)',
      running: Boolean(state.running),
      pendingInput: Array.isArray(state.pendingInput) ? state.pendingInput.slice() : [],
      queue,
      queueLength: queue ? queue.length : 0,
      messages: selected,
      cursor,
      truncated: Boolean(page && page.hasMore),
    }
  }

  captureChatImages(content) {
    const refs = []
    if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || part.type !== 'image') continue
        const ref = part.attachment || part.image || part
        if (ref && typeof ref === 'object') refs.push(ref)
      }
    }
    this.chatCurrentImages = refs
    this.chatRecentImageMessages.unshift({ refs, at: now() })
    this.chatRecentImageMessages = this.chatRecentImageMessages.slice(0, 20)
  }

  attachmentFallbackMessages() {
    const options = this.service.options && typeof this.service.options === 'object' ? this.service.options : {}
    const raw = options.attachmentFallbackMessages !== undefined ? options.attachmentFallbackMessages : process.env.RIA_ATTACHMENT_FALLBACK_MESSAGES
    const value = Number(raw)
    return Number.isInteger(value) && value >= 0 ? value : 1
  }

  async resolveImageRef(ref): Promise<Record<string, any> | null> {
    if (!ref || typeof ref !== 'object') return null
    const attachmentId = String(ref.attachmentId || '')
    const shaMatch = /^sha256:([a-f0-9]{64})$/i.exec(attachmentId)
    let sha256 = text(ref.sha256) || (shaMatch ? shaMatch[1] : '')
    let path = text(ref.path) || text(ref.file) || text(ref.localPath) || text(ref.objectPath)
    const dshHome = process.env.DSH_HOME || join(process.env.HOME || '', '.dsh')
    if (!path && sha256) path = join(dshHome, 'attachments', 'v1', 'objects', sha256.slice(0, 2), sha256)
    if (!path) return { error: 'attachment has no path or sha256' }
    let stat
    try { stat = statSync(path) } catch { return { error: 'attachment missing: ' + path } }
    if (!stat.isFile() || stat.size <= 0) return { error: 'attachment is not a file: ' + path }
    if (!sha256) {
      sha256 = await new Promise<string>((resolve, reject) => {
        const hash = createHash('sha256')
        const stream = createReadStream(path)
        stream.on('data', chunk => hash.update(chunk))
        stream.on('error', reject)
        stream.on('end', () => resolve(hash.digest('hex')))
      }).catch(() => '')
    }
    const ext = String(path).toLowerCase().split('.').pop()
    const mime = text(ref.mediaType) || text(ref.mime) || (ext === 'png' ? 'image/png' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : '')
    if (!mime.startsWith('image/')) return { error: 'attachment is not an image: ' + path }
    return {
      path,
      mime,
      ...(Number.isFinite(ref.width) ? { width: ref.width } : {}),
      ...(Number.isFinite(ref.height) ? { height: ref.height } : {}),
      ...(sha256 ? { sha256 } : {}),
      size: stat.size,
      oversized: stat.size > 10 * 1024 * 1024,
    }
  }

  async collectChatAttachments() {
    const fallback = this.attachmentFallbackMessages()
    let refs = this.chatCurrentImages || []
    if (!refs.length && fallback > 0) {
      refs = this.chatRecentImageMessages.slice(1, 1 + fallback).flatMap(item => item.refs || [])
    }
    const attachments = []
    const notes = []
    const seen = new Set()
    for (const ref of refs) {
      const item = await this.resolveImageRef(ref)
      if (!item || item.error) { if (item && item.error) notes.push(item.error); continue }
      if (item.sha256 && seen.has(item.sha256)) continue
      if (attachments.length >= 5) { notes.push('attachments truncated to 5'); break }
      if (item.sha256) seen.add(item.sha256)
      attachments.push(item)
    }
    return { attachments, notes }
  }

  /**
   * ria_chat_request has exactly one meaning: create a work ticket. A legacy
   * `mode` argument is ignored so older prompts/callers keep working.
   */
  async chatRequest(args, exec) {
    return await this.requestTicket(args || {}, exec, { mode: 'work' })
  }

  /**
   * Internal ticket creation shared by ria_chat_request (always work),
   * ria_sage_request (work|reflection) and internal reflection tickets.
   */
  async requestTicket(args, exec, options: Record<string, any> = {}) {
    const goal = text(args.goal)
    if (!goal) return { ok: false, code: 'goal_required', message: 'goal must not be empty' }
    const acceptance = text(args.acceptance)
    // The ticket kind is internal: there is no answer mode any more. A work
    // ticket is planned and dispatched; a reflection ticket is read-only.
    const mode = options.mode === 'reflection' ? 'reflection' : 'work'
    // Optional preset for a newly created work Executor. An idle Executor is reused
    // with its existing preset (see ensureExecutor), so this only affects creation.
    const requestedPreset = text(args.executorPreset)
    if (requestedPreset) {
      if (mode !== 'work') {
        return { ok: false, code: 'executor_preset_not_supported', message: 'executorPreset is only valid for mode=work' }
      }
      if (!this.executorPresets.includes(requestedPreset)) {
        return { ok: false, code: 'invalid_executor_preset', message: 'executorPreset must be one of ' + this.executorPresets.join(', ') }
      }
    }
    const executorPreset = requestedPreset || null
    const hasExecutorId = args.executorId !== undefined
    const hasExecutorSeq = args.executorSeq !== undefined
    if ((hasExecutorId || hasExecutorSeq) && mode !== 'work') {
      return { ok: false, code: 'executor_selector_not_supported', message: 'executorId/executorSeq are only valid for mode=work' }
    }
    if (hasExecutorId && hasExecutorSeq) {
      return { ok: false, code: 'invalid_executor_selector', message: 'pass only one of executorId or executorSeq' }
    }
    const executorSelection: Record<string, any> = {}
    if (hasExecutorId) {
      if (!text(args.executorId)) return { ok: false, code: 'invalid_executor_selector', message: 'executorId must be a non-empty string' }
      executorSelection.executorId = text(args.executorId)
    }
    if (hasExecutorSeq) {
      if (!Number.isSafeInteger(args.executorSeq) || args.executorSeq < 1) {
        return { ok: false, code: 'invalid_executor_selector', message: 'executorSeq must be a positive integer' }
      }
      // work/reflection have independent sequence counters. Resolve a work
      // sequence once and persist its id so it cannot point at a replacement.
      const target = this.findExecutor({ seq: args.executorSeq }, { executorType: 'work' })
      if (target.error) return target.error
      executorSelection.executorId = target.executor.sessionId
      executorSelection.executorSeq = args.executorSeq
    }
    if (args.preferredTags !== undefined && !Array.isArray(args.preferredTags)) {
      return { ok: false, code: 'invalid_preferred_tags', message: 'preferredTags must be an array of tag strings' }
    }
    const preferredTags = normalizeTags(args.preferredTags, TAG_LIMIT)
    const requestedTopicId = text(args.topicId)
    if (requestedTopicId) {
      const topic = this.service.store.topic(requestedTopicId)
      if (!topic) return { ok: false, code: 'topic_missing', message: 'topic not found: ' + requestedTopicId }
      if (topic.archivedAt || topic.mergedInto) return { ok: false, code: 'topic_archived', message: 'topic is archived or merged: ' + requestedTopicId }
    }
    const rawDepends = args.depends !== undefined ? args.depends : args.dependsOn
    let validatedDepends
    if (rawDepends !== undefined) {
      try {
        validatedDepends = this.service.tickets.validateDependencies('', rawDepends)
      } catch (error) {
        return { ok: false, code: error && error.code ? error.code : 'dependency_invalid', message: String(error && error.message ? error.message : error) }
      }
    }
    let validatedFollows
    if (args.follows !== undefined) {
      try {
        validatedFollows = this.service.tickets.validateFollows('', args.follows)
      } catch (error) {
        return { ok: false, code: error && error.code ? error.code : 'follows_invalid', message: String(error && error.message ? error.message : error) }
      }
    }
    const requestedPolicy = text(args.escalationPolicy)
    const escalationPolicy = normalizeEscalationPolicy(requestedPolicy)
    if (requestedPolicy && !escalationPolicy) {
      return { ok: false, code: 'invalid_escalation_policy', message: 'escalationPolicy must be one of ' + ESCALATION_POLICIES.join(', ') }
    }
    const attachmentResult = args.attachImages === false ? { attachments: [], notes: [] } : await this.collectChatAttachments()
    const workspaceArg = text(args.workspace)
    // Reflection tickets are read-only reviews of past sessions; a project
    // workspace would imply writing repository code, which they must not do.
    if (mode === 'reflection' && workspaceArg) {
      return { ok: false, code: 'reflection_with_workspace', message: 'reflection tickets are read-only and take no workspace' }
    }
    let projectCwd = null
    if (workspaceArg) {
      if (!isAbsolute(workspaceArg)) {
        return { ok: false, code: 'workspace_not_absolute', message: 'workspace must be an absolute directory path' }
      }
      projectCwd = resolve(workspaceArg)
      try {
        if (!statSync(projectCwd).isDirectory()) {
          return { ok: false, code: 'workspace_not_directory', message: 'workspace is not a directory: ' + projectCwd }
        }
      } catch (error) {
        return { ok: false, code: 'workspace_missing', message: 'workspace does not exist: ' + projectCwd }
      }
      // Canonicalize so a symlink cannot hide that the workspace wraps the Ria
      // control state. The Executor's sandbox is rooted at this cwd.
      try {
        projectCwd = realpathSync(projectCwd)
      } catch (error) {
        return { ok: false, code: 'workspace_missing', message: 'workspace is not readable: ' + projectCwd }
      }
      // If that root contains the Ria control state, the Executor could rewrite
      // ria.json or grants without any elevation. Refuse such a workspace.
      let stateRoot
      try {
        stateRoot = realpathSync(this.stateDir)
      } catch {
        stateRoot = resolve(this.stateDir)
      }
      const prefix = projectCwd.endsWith(sep) ? projectCwd : projectCwd + sep
      if (stateRoot === projectCwd || stateRoot.startsWith(prefix)) {
        return { ok: false, code: 'workspace_overlaps_state', message: 'workspace must not contain Ria state: ' + projectCwd }
      }
    }
    const requestedForDate = mode === 'reflection' ? text(args.reflectionForDate) : ''
    if (requestedForDate && !isReflectionDate(requestedForDate)) {
      return { ok: false, code: 'invalid_reflection_date', message: 'reflectionForDate must be YYYY-MM-DD' }
    }
    const reflectionTrigger = text(args.reflectionTrigger) === 'schedule' ? 'schedule' : 'manual'
    const reflectionMeta = mode === 'reflection'
      ? { reflectionTrigger, ...(requestedForDate ? { reflectionForDate: requestedForDate } : {}) }
      : {}
    const requestId = newId('req_')
    const source = text(args.source) || 'chat'
    const request = {
      requestId,
      goal,
      acceptance,
      workspace: projectCwd,
      mode,
      ...executorSelection,
      ...(preferredTags.length ? { preferredTags } : {}),
      ...(requestedTopicId ? { topicId: requestedTopicId } : {}),
      source,
      sessionId: String(exec && exec.agent ? exec.agent.id : ''),
      createdAt: now(),
    }
    this.state.addRequest(request)
    const policyForTicket = mode === 'work' && escalationPolicy ? { escalationPolicy } : {}
    const presetForTicket = mode === 'work' && executorPreset ? { executorPreset } : {}
    let ticket
    try {
      // Create the ticket row and its DB-owned meta in one writer transaction;
      // JSON is only a mirror. Splitting them can leave a ticket whose meta is
      // visible in JSON but NULL in SQLite.
      ticket = this.service.tickets.runSync('tickets.create', () => {
        const created = this.service.tickets.addTicket({
          status: 'intake',
          waitingOn: 'ria',
          executor: null,
          goal,
          acceptance,
          ...(validatedFollows ? { follows: validatedFollows } : {}),
          origin: { kind: source, text: goal, sessionId: request.sessionId, requestId },
        })
        this.state.setTicketMeta(created.ticketId, {
          scope: 'global', projectId: null, projectCwd, phase: 'advisor', requestId, mode,
          ...reflectionMeta,
          ...policyForTicket, ...presetForTicket, ...executorSelection,
          ...(preferredTags.length ? { routingTags: preferredTags } : {}),
          ...(requestedTopicId ? { topicId: requestedTopicId } : {}),
          attachments: attachmentResult.attachments,
          ...(attachmentResult.notes.length ? { attachmentNotes: attachmentResult.notes.slice(0, 20) } : {}),
        })
        return created
      })
    } catch (error) {
      return { ok: false, code: error && error.code ? error.code : 'ticket_create_failed', message: String(error && error.message ? error.message : error) }
    }
    this.routerEvent({
      event: 'ticket.created',
      ticketId: ticket.ticketId,
      sessionId: request.sessionId,
      actor: source,
      reason: source === 'sage' ? 'ria_sage_request' : 'ria_chat_request',
      payload: {
        mode, workspace: projectCwd, requestId, goal: clip(goal, 200),
        ...(policyForTicket.escalationPolicy ? { escalationPolicy: policyForTicket.escalationPolicy } : {}),
        ...(presetForTicket.executorPreset ? { executorPreset: presetForTicket.executorPreset } : {}),
        ...executorSelection,
        ...(preferredTags.length ? { preferredTags } : {}),
        ...(requestedTopicId ? { topicId: requestedTopicId } : {}),
        ...(validatedDepends && validatedDepends.length ? { depends: validatedDepends } : {}),
        ...(validatedFollows && validatedFollows.length ? { follows: validatedFollows } : {}),
        attachments: { count: attachmentResult.attachments.length, sha256: attachmentResult.attachments.map(item => item.sha256).filter(Boolean) },
      },
    })
    const opened = this.service.tickets.transitionTicket(ticket.ticketId, 'open', {
      actor: 'router',
      executor: 'advisor',
      waitingOn: 'ria',
      ...(validatedDepends && validatedDepends.length ? { dependsOn: validatedDepends } : {}),
      reason: 'intake routed to the Global Advisor',
    })
    if (!opened.ok) {
      return { ok: false, code: opened.code, message: opened.message, ticketId: ticket.ticketId }
    }
    // A user-supplied topic is a weak association: it never blocks the ticket.
    // A failure only degrades to the board's unclassified bucket.
    if (requestedTopicId) {
      try {
        this.service.store.linkTicket(requestedTopicId, ticket.ticketId, 'primary')
        this.routerEvent({ event: 'topic.assigned', ticketId: ticket.ticketId, sessionId: request.sessionId, actor: source, reason: 'ria_chat_request topicId', payload: { topicId: requestedTopicId } })
      } catch (error) {
        this.routerEvent({ event: 'topic.auto_assign.degraded', ticketId: ticket.ticketId, sessionId: request.sessionId, actor: 'router', reason: 'explicit topicId', payload: { topicId: requestedTopicId, message: String(error && error.message ? error.message : error) } })
      }
    }
    try {
      const advisorResult = await this.createAdvisorForTicket(opened.ticket, this.state.ticketMeta(ticket.ticketId), request)
      const current = this.service.tickets.ticket(ticket.ticketId) || opened.ticket
      const currentMeta = this.state.ticketMeta(ticket.ticketId)
      const outcome = current && current.status === 'blocked' ? 'blocked' : 'dispatched'
      // created is about the ticket row; outcome is the single mutually
      // exclusive result. dispatched only means the host accepted the request,
      // not that an Executor has started.
      return { ok: true, created: true, outcome, ticketId: ticket.ticketId, requestId, workspace: projectCwd, mode, status: current ? current.status : 'open', phase: currentMeta.phase, ...(advisorResult && advisorResult.stateless ? { stateless: true } : {}), advisorResult }
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      const blocked = this.service.tickets.transitionTicket(ticket.ticketId, 'blocked', {
        actor: 'router',
        executor: 'advisor',
        waitingOn: 'environment',
        blockedReason: 'Advisor 不可用：' + message,
        reason: 'could not start the Advisor',
      })
      this.state.setTicketMeta(ticket.ticketId, { phase: 'blocked' })
      if (blocked.ok) await this.notifyTicketStatus(ticket.ticketId, 'blocked', 'Advisor 启动失败', { waitingOn: 'environment', reason: message })
      return { ok: false, created: true, outcome: 'blocked', code: 'advisor_unavailable', message, ticketId: ticket.ticketId, status: blocked.ok ? 'blocked' : 'open' }
    }
  }

  /**
   * Chat-only, strictly read-only cognition search. Delegates to the store's
   * paged reader (SELECT only) and projects exactly the documented fields with
   * the body untouched: this is the escape hatch for the truncated prompt
   * digest, so no clipping may happen here.
   * @param {{query?: string, scope?: string, status?: string, limit?: number, offset?: number}} args
   */
  chatCognitionSearch(args: Record<string, any> = {}) {
    const result = this.cognition.searchEntriesForTool({
      query: args.query,
      scope: args.scope,
      status: args.status,
      limit: args.limit,
      offset: args.offset,
    })
    if (!result.ok) return result
    return {
      ok: true,
      total: result.total,
      truncated: result.truncated,
      limit: result.limit,
      offset: result.offset,
      items: result.items.map(item => ({
        id: item.id,
        scope: item.scope,
        body: item.body,
        cause: item.cause,
        status: item.status,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        supersededBy: item.supersededBy,
      })),
    }
  }

  /**
   * Chat-side single approval decision. Approve settles the live approval/request
   * deferred; the host's approval/decided event then moves the ticket through the
   * ordinary blocked -> open -> working path. Deny keeps it blocked and lets the
   * same event record the failure. Never touches sandboxMode/approvalPolicy and
   * never goes through the grant path.
   * @param {{approvalId?: string, decision?: string, reason?: string}} args
   */
  async chatApprovalDecide(args: Record<string, any> = {}, exec = null) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may decide an approval' }
    const approvalId = text(args.approvalId)
    const decision = text(args.decision)
    const reason = text(args.reason)
    if (!approvalId) return { ok: false, code: 'invalid_argument', field: 'approvalId', message: 'approvalId is required' }
    if (decision !== 'approve' && decision !== 'deny') {
      return { ok: false, code: 'invalid_argument', field: 'decision', message: 'decision must be approve or deny' }
    }
    if (decision === 'deny' && !reason) {
      return { ok: false, code: 'invalid_argument', field: 'reason', message: 'reason is required when decision is deny' }
    }
    const result = this.settleApprovalByChat({ approvalId, decision, reason })
    if (!result.ok) return result
    return {
      ok: true,
      approvalId: result.approvalId,
      ticketId: result.ticketId,
      decision: result.decision,
      outcome: result.outcome,
      actorSource: 'chat',
    }
  }

  /**
   * Chat-side answer to a session that is parked on a question. It uses the same
   * delivery path as ria_chat_forward (injectUserMessage) and only accepts a
   * session whose live state reports pendingInput=question; anything else returns
   * the current state instead of guessing.
   * @param {{sessionId?: string, title?: string, answer?: string, requestId?: string}} args
   */
  async chatAnswer(args: Record<string, any> = {}, exec = null) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may answer a waiting session' }
    const answer = typeof args.answer === 'string' ? args.answer : ''
    if (!answer.trim()) return { ok: false, code: 'invalid_argument', field: 'answer', message: 'answer must be a non-empty string' }
    const sessionId = text(args.sessionId)
    const title = text(args.title)
    if (sessionId && title) return { ok: false, code: 'answer_target_conflict', message: 'pass exactly one of sessionId or title' }
    if (!sessionId && !title) return { ok: false, code: 'answer_target_required', message: 'sessionId or title is required' }
    let target = null
    if (sessionId) {
      const independent = await this.independentSessionById(sessionId)
      if (independent) {
        target = independent
      } else {
        // Also allow managed Executors waiting on ask_user_question (not just
        // independent/co-managed sessions), since Chat may answer an Executor's
        // live question directly.
        const executor = this.state.executor(sessionId)
        if (executor) {
          let titleText = text(executor.title) || sessionId
          try {
            const listed = await this.ctx.sessionController.list({})
            const found = (Array.isArray(listed && listed.items) ? listed.items : [])
              .find(entry => String(entry && entry.sessionId) === sessionId)
            if (found) titleText = (await this.sessionTitle(found)) || titleText
          } catch { /* keep cached title */ }
          target = { sessionId, title: titleText }
        }
      }
      if (!target) return { ok: false, code: 'answer_target_not_found', message: 'session not found: ' + sessionId }
    } else {
      const resolved = await this.resolveIndependentTarget({ title })
      if (resolved.error) {
        const code = resolved.error.code === 'session_ambiguous' ? 'answer_target_ambiguous'
          : resolved.error.code === 'session_missing' ? 'answer_target_not_found' : resolved.error.code || 'answer_target_not_found'
        return { ...resolved.error, code }
      }
      target = resolved.session
    }
    const targetId = String(target.sessionId)
    let state = null
    try { state = await this.ctx.sessionController.state({ sessionId: targetId }, new AbortController().signal) } catch { state = null }
    const pendingInput = Array.isArray(state && state.pendingInput) ? state.pendingInput.slice() : []
    const liveSettler = typeof this.liveQuestionSettlerFor === 'function' ? this.liveQuestionSettlerFor(targetId) : null
    if (!liveSettler && !pendingInput.includes('question')) {
      return {
        ok: false,
        code: 'answer_not_pending',
        message: 'session is not waiting for an answer (running=' + Boolean(state && state.running)
          + ', pendingInput=[' + pendingInput.join(',') + '])',
        sessionId: targetId,
        running: Boolean(state && state.running),
        pendingInput,
      }
    }
    const requestId = text(args.requestId) || (RIA_ANSWER_PREFIX + randomUUID())
    let delivery = 'waterfall'
    if (liveSettler) {
      const payload = this.buildQuestionAnswerPayload(liveSettler.questions, answer)
      const ok = liveSettler.settle(payload)
      this.closeQuestionSettler(liveSettler)
      if (!ok) {
        return {
          ok: false,
          code: 'answer_expired',
          message: 'question is no longer waiting for an answer (already settled or expired)',
          sessionId: targetId,
        }
      }
    } else {
      // No live waterfall settler captured (e.g. timed ask_user_question that
      // already timed out to `continued`, or a question opened before Ria
      // attached). Try ctx.userQuestions.answer() for continued questions; if
      // pendingInput still reports an open remote question we never captured,
      // fail honestly instead of faking success with injectUserMessage.
      let answeredContinued = false
      const uq = this.ctx && this.ctx.userQuestions
      const agent = this.ctx && this.ctx.agents && typeof this.ctx.agents.get === 'function'
        ? this.ctx.agents.get(targetId) : null
      if (uq && typeof uq.answer === 'function' && agent) {
        const proj = agent.session && agent.session.projections && agent.session.projections.userQuestions
        const continued = proj && proj.questions && Array.isArray(proj.questions.active)
          ? proj.questions.active.filter(item => item && item.state === 'continued') : []
        const latest = continued[continued.length - 1]
        if (latest) {
          const payload = this.buildQuestionAnswerPayload(latest.questions, answer)
          try {
            answeredContinued = Boolean(uq.answer(agent, latest.callId, payload))
            if (answeredContinued) delivery = 'continued'
          } catch (error) {
            return { ok: false, code: 'answer_send_failed', message: String(error && error.message ? error.message : error) }
          }
        }
      }
      if (!answeredContinued) {
        return {
          ok: false,
          code: 'answer_no_live_request',
          message: 'session reports pendingInput=question, but Ria holds no live user-questions/request handle for it (e.g. opened before Ria attached); answer or skip it in the Web UI',
          sessionId: targetId,
          running: Boolean(state && state.running),
          pendingInput,
        }
      }
    }
    // If an Executor ticket was parked as blocked(waitingOn=user) because of
    // this ask_user_question, resume it to working just like approval recovery.
    const parkedTicket = this.service.tickets.tickets().find(item =>
      item.status === 'blocked' && item.waitingOn === 'user' && String(item.executor) === targetId
      && item.attention && item.attention.kind === 'question')
    if (parkedTicket) {
      const opened = this.service.tickets.transitionTicket(parkedTicket.ticketId, 'open', {
        actor: 'chat', executor: targetId, waitingOn: 'ria', failure: null, reason: 'question answered by chat',
      })
      if (opened.ok) {
        const working = this.service.tickets.transitionTicket(parkedTicket.ticketId, 'working', {
          actor: 'chat', executor: targetId, waitingOn: 'executor', reason: 'question answered by chat',
        })
        if (working.ok) {
          this.state.setTicketMeta(parkedTicket.ticketId, { phase: 'working', executorId: targetId })
          if (this.state.executor(targetId)) {
            this.state.addExecutor(targetId, { status: 'working', currentTicketId: parkedTicket.ticketId, lastUsedAt: now() }, { trigger: 'question.chat_answered' })
          }
        }
      }
    }
    const targetTitle = text(target.title) || targetId
    this.routerEvent({
      event: 'chat.answer.sent',
      ticketId: parkedTicket ? parkedTicket.ticketId : null,
      sessionId: targetId,
      actor: 'chat',
      reason: 'question answered by the Chat',
      payload: { sessionId: targetId, title: targetTitle, requestId, delivery, answerChars: answer.length, answerDigest: clipText(answer, 120), actorSource: 'chat', at: now() },
    })
    return { ok: true, sessionId: targetId, title: targetTitle, requestId, delivery, answered: true, answerChars: answer.length }
  }

  async chatStatus(args) {
    if (text(args.ticketId)) {
      const ticket = this.service.tickets.knownTicket(text(args.ticketId))
      if (!ticket) return { ok: true, found: false, ticketId: text(args.ticketId) }
      return { ok: true, found: true, ...this.ticketBundle(ticket) }
    }
    const at = now()
    const items = []
    // Iterate tickets, not ticketMetas: a ticket with no phase/executor metadata
    // (e.g. a half-started dispatch) must still be visible and actionable.
    for (const ticket of this.service.tickets.tickets()) {
      if (!ACTIVE.has(ticket.status)) continue
      const meta = this.state.ticketMeta(ticket.ticketId)
      const view = this.ticketView(ticket)
      const hasActiveExecutor = this.ticketHasActiveExecutor(ticket, meta)
      const ageMinutes = Math.max(0, Math.floor((at - Number(ticket.updatedAt || 0)) / 60000))
      const stale = ageMinutes > STALE_TICKET_MINUTES && !view.activeTurn
      items.push({
        ...view,
        hasActiveExecutor,
        ageMinutes,
        stale,
        zombieSuspect: !hasActiveExecutor && stale,
      })
    }
    items.sort((a, b) => (Number(b.zombieSuspect) - Number(a.zombieSuspect))
      || (b.ageMinutes - a.ageMinutes)
      || String(a.ticketId).localeCompare(String(b.ticketId)))
    return { ok: true, tickets: items }
  }

  async chatExecutorConfig(args, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may configure Executors' }
    const action = text(args.action)
    if (action === 'get') {
      const executors = []
      for (const item of this.state.executors().sort((left, right) => (left.seq || 0) - (right.seq || 0))) {
        executors.push(await this.executorConfigView(item))
      }
      return {
        ok: true,
        executors,
        total: executors.length,
        presets: this.executorPresets.slice(),
        note: 'Executor role/routing config: allowAutoDispatch changes apply immediately; false requires explicit ticket selection and does not stop current work. tags/roleNote apply immediately and feed deterministic routing. preset changes need recreate=true (DSH has no live preset switch). Model/provider/reasoningEffort are Session settings owned by ria_chat_session_config; passing them here is deprecated compatibility.',
      }
    }
    if (action !== 'set') return { ok: false, code: 'invalid_action', message: "action must be 'get' or 'set'" }
    const target = this.findExecutor(args)
    if (target.error) return target.error
    const executor = target.executor
    const preset = text(args.preset)
    const model = text(args.model)
    const providerArg = text(args.provider)
    const effortArg = text(args.reasoningEffort)
    const deprecatedParams = [
      ...(model ? ['model'] : []),
      ...(providerArg ? ['provider'] : []),
      ...(effortArg ? ['reasoningEffort'] : []),
    ]
    if (deprecatedParams.length) this.auditToolParamDeprecated('ria_chat_executor_config', deprecatedParams, 'ria_chat_session_config', exec.agent.id)
    const recreate = args.recreate === true
    const hasAutoDispatch = args.allowAutoDispatch !== undefined
    if (hasAutoDispatch && typeof args.allowAutoDispatch !== 'boolean') {
      return { ok: false, code: 'invalid_allow_auto_dispatch', message: 'allowAutoDispatch must be a boolean' }
    }
    const hasTags = args.tags !== undefined
    const hasRoleNote = args.roleNote !== undefined
    if (hasTags && !Array.isArray(args.tags)) {
      return { ok: false, code: 'invalid_tags', message: 'tags must be an array of tag strings' }
    }
    if (hasRoleNote && typeof args.roleNote !== 'string') {
      return { ok: false, code: 'invalid_role_note', message: 'roleNote must be a string' }
    }
    if (hasRoleNote && [...args.roleNote].length > EXECUTOR_ROLE_NOTE_LIMIT) {
      return { ok: false, code: 'invalid_role_note', message: 'roleNote must be at most ' + EXECUTOR_ROLE_NOTE_LIMIT + ' characters' }
    }
    const hasIdentity = hasTags || hasRoleNote
    const hasDeprecatedModel = Boolean(model || providerArg || effortArg)
    if (!preset && !hasDeprecatedModel && !hasAutoDispatch && !hasIdentity) {
      return { ok: false, code: 'config_required', message: 'pass preset, allowAutoDispatch, tags and/or roleNote (model/provider/reasoningEffort are deprecated here; use ria_chat_session_config)' }
    }
    if (preset && !this.executorPresets.includes(preset)) {
      return { ok: false, code: 'invalid_executor_preset', message: 'preset must be one of ' + this.executorPresets.join(', ') }
    }
    const before = await this.executorConfigView(executor)
    let resolvedModel = null
    if (model) {
      const resolved = await this.resolveSessionModel({ provider: providerArg, model, reasoningEffort: effortArg })
      if (!resolved.ok) return resolved
      resolvedModel = resolved.selection
    } else if (effortArg) {
      const current = await this.executorModelOf(executor.sessionId)
      if (!current) return { ok: false, code: 'model_required', message: 'reasoningEffort alone requires a current model' }
      resolvedModel = { ...current, reasoningEffort: effortArg }
    } else if (providerArg) {
      return { ok: false, code: 'model_required', message: 'provider requires model' }
    }
    if (preset) {
      const currentPreset = executor.preset || DEFAULT_EXECUTOR_PRESET
      if (!recreate) {
        return {
          ok: false,
          code: 'executor_preset_requires_recreate',
          message: 'DSH 不支持运行中切换 preset；需要重建 executor 才生效。传 recreate:true 将停用旧绑定、在同 cwd 新建同类型 executor，旧会话归档保留。',
          executor: before,
          presets: this.executorPresets.slice(),
        }
      }
      const recreated = await this.recreateExecutor(executor, { preset,
        ...(hasAutoDispatch ? { allowAutoDispatch: args.allowAutoDispatch } : {}),
      })
      if (!recreated.ok) return recreated
      let recreatedModel = null
      if (resolvedModel) {
        const applied = await this.applySessionModel(recreated.executor.sessionId, resolvedModel, {
          reason: 'ria_chat_executor_config deprecated parameter', actor: 'chat',
        })
        if (!applied.ok) return applied
        recreatedModel = applied.after
      }
      return {
        ok: true,
        recreated: true,
        executor: recreated.executor,
        previousExecutorId: executor.sessionId,
        archivedOld: recreated.archivedOld,
        presetFrom: currentPreset,
        presetTo: preset,
        ...(recreatedModel ? { model: recreatedModel } : {}),
        ...(deprecatedParams.length ? { deprecated: true, deprecatedParams } : {}),
      }
    }
    let applied = null
    if (resolvedModel) {
      applied = await this.applySessionModel(executor.sessionId, resolvedModel, { reason: 'ria_chat_executor_config deprecated parameter', actor: 'chat' })
      if (!applied.ok) return applied
    }
    const autoDispatch = hasAutoDispatch
      ? this.setExecutorAutoDispatch(executor.sessionId, args.allowAutoDispatch)
      : null
    if (autoDispatch && autoDispatch.ok === false) return autoDispatch
    let identity = null
    if (hasIdentity) {
      const patch: Record<string, any> = {}
      if (hasTags) patch.tags = normalizeTags(args.tags, TAG_LIMIT)
      if (hasRoleNote) patch.roleNote = [...args.roleNote].join('')
      this.state.addExecutor(executor.sessionId, patch, { trigger: 'executor.config' })
      const updated = this.state.executor(executor.sessionId)
      identity = {
        before: { tags: before.tags, roleNote: before.roleNote },
        after: { tags: updated.tags, roleNote: updated.roleNote },
      }
      if (hasTags) this.recordExecutorConfigChange(executor.sessionId, 'tags', identity.before.tags, identity.after.tags)
      if (hasRoleNote) this.recordExecutorConfigChange(executor.sessionId, 'roleNote', identity.before.roleNote, identity.after.roleNote)
    }
    return {
      ok: true,
      recreated: false,
      executor: await this.executorConfigView(this.state.executor(executor.sessionId) || executor),
      before: applied ? applied.before : autoDispatch ? autoDispatch.before : null,
      after: applied ? applied.after : autoDispatch ? autoDispatch.after : null,
      ...(applied && autoDispatch ? { autoDispatch } : {}),
      ...(deprecatedParams.length ? { deprecated: true, deprecatedParams } : {}),
      ...(identity ? { identity } : {}),
    }
  }

  setExecutorAutoDispatch(executorId, allowAutoDispatch) {
    const executor = this.state.executor(executorId)
    // A concurrent removal/recreation may finish while the config view/model
    // read is in flight; never revive the old binding just to set this flag.
    if (!executor) return { ok: false, code: 'executor_missing', message: 'executor not found: ' + executorId }
    const before = executor.allowAutoDispatch !== false
    if (before !== allowAutoDispatch) {
      this.state.addExecutor(executorId, { allowAutoDispatch }, { trigger: 'executor.config' })
      this.recordExecutorAutoDispatchChange(executorId, before, allowAutoDispatch)
    }
    return { before, after: allowAutoDispatch }
  }

  recordExecutorAutoDispatchChange(executorId, before, after) {
    this.recordExecutorConfigChange(executorId, 'allowAutoDispatch', before, after)
  }

  recordExecutorConfigChange(executorId, field, before, after) {
    this.routerEvent({
      event: 'executor.config.changed', ticketId: null, sessionId: executorId, actor: 'chat',
      reason: field, payload: { executorId, field, before, after },
    })
  }

  findExecutor(args: Record<string, any> = {}, { executorType }: Record<string, any> = {}) {
    const id = text(args.executorId)
    const seq = Number.isSafeInteger(args.seq) ? args.seq : null
    const executors = this.state.executors().filter(item => !executorType || item.executorType === executorType)
    const executor = id
      ? executors.find(item => String(item.sessionId) === id)
      : (seq !== null ? executors.find(item => Number(item.seq) === seq) : null)
    if (!executor) {
      return {
        error: {
          ok: false,
          code: id || seq !== null ? 'executor_missing' : 'executor_selector_required',
          message: id ? 'executor not found: ' + id : seq !== null ? (executorType || 'managed') + ' executor seq not found: ' + seq : 'pass executorId or seq',
        },
      }
    }
    return { executor }
  }

  /**
   * Read-only model catalog for the Chat. The registry is the source of
   * truth; a total registry failure returns the bundled fallback instead of an
   * error. Provider/query filters run after the snapshot; count is the returned
   * page size and total is the number of matches before limit.
   */
}

export function installChatToolHandlers(targetClass) {
  for (const name of Object.getOwnPropertyNames(ChatToolHandlers.prototype)) {
    if (name === 'constructor') continue
    Object.defineProperty(targetClass.prototype, name, Object.getOwnPropertyDescriptor(ChatToolHandlers.prototype, name))
  }
}
