// HTTP API router for RiaService.
// Extracted from lib/index.js so route dispatch stays isolated from orchestration.
import { jsonSend, readBody, sameOrigin } from './helpers.ts'
import { now } from '../core/shared.ts'
import { checklistProgress, normalizeChecklist } from '../tickets.ts'
import { isReflectionDate, reflectionDate } from '../reflection.ts'
import { normalizeEscalationPolicy } from '../core/risk.ts'
import { REFLECTION_TIME_PATTERN, STYLE_PRESETS } from '../settings/normalize.ts'

// Pre-split lib/index.js locals used by the style and reflection routes.
const NEVER_ABORTED = new AbortController().signal
const STYLE_CUSTOM_LIMIT = 300
function styleCustomLength(value) {
  return Array.from(String(value === null || value === undefined ? '' : value)).length
}

function ticketSummary(ticket) {
  return {
    ticketId: ticket.ticketId,
    goal: ticket.goal,
    acceptance: ticket.acceptance,
    executor: ticket.executor,
    status: ticket.status,
    waitingOn: ticket.waitingOn,
    blockedReason: ticket.blockedReason || '',
    attention: ticket.attention || null,
    parentTicketId: ticket.parentTicketId || null,
    childTicketIds: Array.isArray(ticket.childTicketIds) ? [...ticket.childTicketIds] : [],
    resolution: ticket.resolution || null,
    failure: ticket.failure || null,
    attempts: Array.isArray(ticket.attempts) ? ticket.attempts.length : 0,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    closedAt: ticket.closedAt || null,
    recoveryCount: ticket.recovery ? ticket.recovery.count : 0,
    dependsOn: Array.isArray(ticket.dependsOn) ? [...ticket.dependsOn] : [],
    checklist: normalizeChecklist(ticket.checklist),
    progress: checklistProgress(ticket.checklist).text,
    readyAt: Number.isFinite(ticket.readyAt) ? ticket.readyAt : null,
    readyNotifiedAt: Number.isFinite(ticket.readyNotifiedAt) ? ticket.readyNotifiedAt : null,
    dependencyAlerts: Array.isArray(ticket.dependencyAlerts) ? ticket.dependencyAlerts.map(alert => ({ ...alert })) : [],
    revision: ticket.revision,
  }
}

const API_PREFIX = '/plugins/dsh-ria/api'
const BOARD_UPLOAD_MAX_BYTES = 20 * 1024 * 1024
const asString = value => typeof value === 'string' ? value.trim() : ''

export function handleRiaHttp(service, req, res) {
    const url = new URL(req.url || '/', 'http://localhost')
    if (!sameOrigin(req)) {
      jsonSend(res, 403, { error: 'cross-origin request rejected' })
      return
    }
    if (req.method === 'GET' && url.pathname.endsWith('/health')) {
      jsonSend(res, 200, { ok: true, riaSessionId: service.store.riaSessionId || null })
      return
    }
    if (req.method === 'GET' && url.pathname === API_PREFIX + '/events') {
      const numberParam = name => {
        const raw = url.searchParams.get(name)
        if (raw === null || raw === '') return undefined
        const value = Number(raw)
        return Number.isFinite(value) ? value : undefined
      }
      const result = service.queryRouterEvents({
        ticketId: url.searchParams.get('ticketId') || undefined,
        type: url.searchParams.get('type') || undefined,
        from: url.searchParams.get('from') || undefined,
        to: url.searchParams.get('to') || undefined,
        limit: numberParam('limit'),
        offset: numberParam('offset'),
      })
      jsonSend(res, result.ok === false ? 400 : 200, result)
      return
    }
    if (req.method === 'GET' && url.pathname.endsWith('/state')) {
      jsonSend(res, 200, {
        riaSessionId: service.store.riaSessionId || null,
        tickets: service.tickets.tickets().map(ticketSummary),
        attentionOverview: service.attentionOverview(),
        outbox: service.outboxSummary(),
        pendingDeliveries: service.store.deliveries().length,
        grants: service.grants.list(),
        wechatClawAssistant: service.wechatClaw ? service.wechatClaw.lastAssistantForward || null : null,
        settings: service.store.settings(),
        state: service.controller ? service.controller.status() : null,
      })
      return
    }
    if (req.method === 'POST' && url.pathname.endsWith('/board-upload')) {
      // Uploads arrive as base64 JSON: a 10MB file is ~13.4MB on the wire, so the
      // default 64KB read limit rejected every real screenshot ("fetch failed").
      // Keep this above 4/3 x the 10MB board limit.
      readBody(req, 16 * 1024 * 1024).then(async raw => {
        let body
        try { body = JSON.parse(String(raw || '{}')) } catch { jsonSend(res, 400, { error: 'body must be JSON' }); return }
        try {
          jsonSend(res, 200, await service.boardUpload(body))
        } catch (error) {
          const code = String(error && error.code ? error.code : 'upload_failed')
          jsonSend(res, code === 'upload_too_large' ? 413 : 400, { error: String(error && error.message ? error.message : error), code })
        }
      }).catch(error => jsonSend(res, 400, { error: String(error && error.message ? error.message : error) }))
      return
    }
    if (req.method === 'POST' && url.pathname.endsWith('/ask')) {
      readBody(req).then(async raw => {
        let body
        try {
          body = JSON.parse(String(raw || '{}'))
        } catch {
          jsonSend(res, 400, { error: 'body must be JSON' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          jsonSend(res, 400, { error: 'body must be a JSON object' })
          return
        }
        try {
          const result = await service.askBoardTopic(body)
          jsonSend(res, 200, result)
        } catch (error) {
          const code = String(error && error.code ? error.code : '')
          const status = code === 'topic_missing' ? 404 : (code === 'ask_failed' ? 502 : (code ? 400 : 500))
          jsonSend(res, status, {
            error: String(error && error.message ? error.message : error),
            code: code || 'ask_failed',
          })
        }
      }).catch(error => jsonSend(res, 400, { error: String(error && error.message ? error.message : error) }))
      return
    }
    // Read-only Router preview. It scores candidates and returns the decision;
    // it never creates a ticket/session or changes existing Ria state.
    if (req.method === 'POST' && url.pathname.endsWith('/router/score')) {
      readBody(req).then(async raw => {
        let body
        try {
          body = JSON.parse(String(raw || '{}'))
        } catch {
          jsonSend(res, 400, { error: 'body must be JSON' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          jsonSend(res, 400, { error: 'body must be a JSON object' })
          return
        }
        try {
          const result = await service.routerScore(body)
          jsonSend(res, 200, result)
        } catch (error) {
          const code = String(error && error.code ? error.code : '')
          const status = code === 'llm_unavailable'
            ? 503
            : (code === 'model_required' || code === 'invalid_mode' || code === 'request_required' || code === 'invalid_candidates' || code === 'invalid_model_output')
              ? 400
              : 502
          jsonSend(res, status, {
            error: String(error && error.message ? error.message : error),
            code: code || 'router_score_failed',
          })
        }
      }).catch(error => jsonSend(res, 400, { error: String(error && error.message ? error.message : error) }))
      return
    }
    if (req.method === 'POST' && url.pathname.endsWith('/tickets/review')) {
      readBody(req).then(async raw => {
        let body
        try {
          body = JSON.parse(String(raw || '{}'))
        } catch {
          jsonSend(res, 400, { error: 'body must be JSON' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          jsonSend(res, 400, { error: 'body must be a JSON object' })
          return
        }
        const reviewed = body.reviewed === undefined ? true : body.reviewed
        if (typeof reviewed !== 'boolean') {
          jsonSend(res, 400, { error: 'body.reviewed must be a boolean' })
          return
        }
        const result = await service.reviewTickets({
          ticketId: body.ticketId,
          topicId: body.topicId,
          projectId: body.projectId,
          reviewed,
        })
        const status = result.ok ? 200 : (result.code && result.code.endsWith('_missing') ? 404 : 400)
        jsonSend(res, status, result)
      }).catch(error => jsonSend(res, 400, { error: String(error && error.message ? error.message : error) }))
      return
    }
    if (req.method === 'GET' && url.pathname.endsWith('/board/events')) {
      service.openBoardStream(req, res)
      return
    }
    if (req.method === 'GET' && url.pathname.endsWith('/board/topic')) {
      const topicId = asString(url.searchParams.get('topicId'))
      if (!topicId) {
        jsonSend(res, 400, { error: 'topicId is required' })
        return
      }
      service.boardTopic(topicId)
        .then(data => jsonSend(res, data.ok === false ? 404 : 200, data))
        .catch(error => jsonSend(res, 500, { error: String(error && error.message ? error.message : error) }))
      return
    }
    // REST detail endpoint used by the board dialog. The legacy query-string
    // route below stays as an alias so an already-open browser keeps working.
    const ticketPathPrefix = API_PREFIX + '/tickets/'
    if (req.method === 'GET' && url.pathname.startsWith(ticketPathPrefix)) {
      let ticketId = url.pathname.slice(ticketPathPrefix.length)
      try { ticketId = decodeURIComponent(ticketId) } catch { /* keep the raw segment */ }
      ticketId = ticketId.trim()
      if (!ticketId || ticketId.includes('/')) {
        jsonSend(res, 404, { ok: false, code: 'ticket_missing', error: 'ticket not found' })
        return
      }
      service.boardTicketDetail(ticketId)
        .then(data => jsonSend(res, data.ok === false ? 404 : 200, data))
        .catch(error => jsonSend(res, 500, { ok: false, code: 'ticket_detail_failed', error: String(error && error.message ? error.message : error) }))
      return
    }
    if (req.method === 'GET' && url.pathname.endsWith('/board/ticket')) {
      const ticketId = asString(url.searchParams.get('ticketId'))
      if (!ticketId) {
        jsonSend(res, 400, { error: 'ticketId is required' })
        return
      }
      service.boardTicketDetail(ticketId)
        .then(data => jsonSend(res, data.ok === false ? 404 : 200, data))
        .catch(error => jsonSend(res, 500, { ok: false, code: 'ticket_detail_failed', error: String(error && error.message ? error.message : error) }))
      return
    }
    if (req.method === 'POST' && url.pathname.endsWith('/board/ticket')) {
      // Board dialog actions (status change / "say"). The controller method
      // delegates to the same Chat-tool paths, so permissions and the state
      // machine stay single-sourced; the HTTP gate is the same same-origin
      // check every other board endpoint uses.
      readBody(req).then(async raw => {
        let body
        try {
          body = JSON.parse(String(raw || '{}'))
        } catch {
          jsonSend(res, 400, { ok: false, code: 'invalid_body', message: 'body must be JSON' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          jsonSend(res, 400, { ok: false, code: 'invalid_body', message: 'body must be a JSON object' })
          return
        }
        const result = await service.controller.boardTicketAction({
          ticketId: body.ticketId,
          action: body.action,
          message: body.message,
          target: body.target,
          reopen: body.reopen === true,
        })
        jsonSend(res, result && result.ok ? 200 : 400, result)
      }).catch(error => jsonSend(res, 500, { ok: false, code: 'board_action_failed', message: String(error && error.message ? error.message : error) }))
      return
    }
    if (req.method === 'GET' && url.pathname.endsWith('/executors')) {
      return service.executorDiagnostics({
        ticketId: url.searchParams.get('ticketId') || undefined,
        scope: url.searchParams.get('scope') || undefined,
        projectId: url.searchParams.get('projectId') || undefined,
        projectCwd: url.searchParams.get('projectCwd') || undefined,
        tags: url.searchParams.get('tags') || undefined,
        executorType: url.searchParams.get('executorType') || undefined,
      }).then(result => {
        jsonSend(res, result.ok === false ? 400 : 200, result)
      }).catch(error => {
        jsonSend(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
      })
      return
    }
    if (req.method === 'GET' && url.pathname.endsWith('/cognition/entries')) {
      const query = service.cognitionListQuery(url.searchParams, 'entries')
      if (query.error) {
        jsonSend(res, 400, { error: query.error })
        return
      }
      const store = service.controller && service.controller.cognition
      if (!store || typeof store.listEntriesPage !== 'function') {
        jsonSend(res, 503, { error: 'cognition store unavailable' })
        return
      }
      const result = store.listEntriesPage(query)
      jsonSend(res, result.ok === false ? 503 : 200, result)
      return
    }
    if (req.method === 'GET' && url.pathname.endsWith('/cognition/proposals')) {
      const query = service.cognitionListQuery(url.searchParams, 'proposals')
      if (query.error) {
        jsonSend(res, 400, { error: query.error })
        return
      }
      const store = service.controller && service.controller.cognition
      if (!store || typeof store.listProposalsPage !== 'function') {
        jsonSend(res, 503, { error: 'cognition store unavailable' })
        return
      }
      const result = store.listProposalsPage(query)
      jsonSend(res, result.ok === false ? 503 : 200, result)
      return
    }
    if (req.method === 'GET' && url.pathname.endsWith('/board/search')) {
      service.boardData({ search: true, searchOnly: true })
        .then(data => jsonSend(res, 200, { ok: true, generatedAt: data.generatedAt, searchIndex: data.searchIndex || [] }))
        .catch(error => jsonSend(res, 500, { error: String(error && error.message ? error.message : error) }))
      return
    }
    if (req.method === 'GET' && url.pathname.endsWith('/board')) {
      const rawLimit = url.searchParams.get('limit')
      const rawBefore = url.searchParams.get('before')
      const limit = rawLimit === null ? 60 : Number(rawLimit)
      const before = rawBefore === null ? undefined : Number(rawBefore)
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || (before !== undefined && !Number.isFinite(before))) {
        jsonSend(res, 400, { error: 'limit must be 1-200 and before must be a timestamp' })
        return
      }
      service.boardData({ limit, before, search: false })
        .then(data => jsonSend(res, 200, data))
        .catch(error => jsonSend(res, 500, { error: String(error && error.message ? error.message : error) }))
      return
    }
    if (req.method === 'GET' && url.pathname.endsWith('/session-guards')) {
      const snapshot = service.controller && typeof service.controller.directUserGuardsSnapshot === 'function'
        ? service.controller.directUserGuardsSnapshot()
        : { riaSessionId: service.store.riaSessionId || null, sessions: {} }
      jsonSend(res, 200, { ok: true, ...snapshot })
      return
    }
    if (req.method === 'GET' && url.pathname.endsWith('/dispatch-notes')) {
      const sessionId = asString(url.searchParams.get('sessionId'))
      if (!service.store.riaSessionId || sessionId !== service.store.riaSessionId) {
        jsonSend(res, 200, { notes: [] })
        return
      }
      const rawTurn = url.searchParams.get('turn')
      const turn = rawTurn === null ? undefined : Number(rawTurn)
      if (turn !== undefined && (!Number.isSafeInteger(turn) || turn < 0)) {
        jsonSend(res, 400, { error: 'turn must be a non-negative integer' })
        return
      }
      let notes = service.store.dispatchNotes(sessionId)
      if (turn !== undefined) notes = notes.filter(note => note.turn === turn)
      jsonSend(res, 200, { notes })
      return
    }
    if (req.method === 'GET' && url.pathname.endsWith('/settings')) {
      jsonSend(res, 200, service.settingsPayload())
      return
    }
    if (req.method === 'POST' && url.pathname.endsWith('/settings')) {
      readBody(req).then(async raw => {
        let body
        try {
          body = JSON.parse(String(raw || '{}'))
        } catch {
          jsonSend(res, 400, { error: 'body must be JSON' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          jsonSend(res, 400, { error: 'body must be a JSON object' })
          return
        }
        const patch: Record<string, any> = {}
        if ('wechatAutoPause' in body) {
          if (typeof body.wechatAutoPause !== 'boolean') {
            jsonSend(res, 400, { error: 'body.wechatAutoPause must be a boolean' })
            return
          }
          patch.wechatAutoPause = body.wechatAutoPause
        }
        if ('contextAssist' in body) {
          if (typeof body.contextAssist !== 'boolean') {
            jsonSend(res, 400, { error: 'body.contextAssist must be a boolean' })
            return
          }
          patch.contextAssist = body.contextAssist
        }
        if ('approvalAutomation' in body) {
          if (typeof body.approvalAutomation !== 'boolean') {
            jsonSend(res, 400, { error: 'body.approvalAutomation must be a boolean' })
            return
          }
          patch.approvalAutomation = body.approvalAutomation
        }
        if ('approvalAutoAllow' in body) {
          const allow = body.approvalAutoAllow
          if (!allow || typeof allow !== 'object' || Array.isArray(allow)) {
            jsonSend(res, 400, { error: 'body.approvalAutoAllow must be a JSON object' })
            return
          }
          const nextAllow: Record<string, any> = {}
          if ('enabled' in allow) {
            if (typeof allow.enabled !== 'boolean') {
              jsonSend(res, 400, { error: 'body.approvalAutoAllow.enabled must be a boolean' })
              return
            }
            nextAllow.enabled = allow.enabled
          }
          if ('tools' in allow) {
            if (!Array.isArray(allow.tools) || allow.tools.some(item => typeof item !== 'string')) {
              jsonSend(res, 400, { error: 'body.approvalAutoAllow.tools must be an array of tool names' })
              return
            }
            nextAllow.tools = allow.tools
          }
          patch.approvalAutoAllow = nextAllow
        }
        if ('blockDirectUserMessages' in body) {
          if (typeof body.blockDirectUserMessages !== 'boolean') {
            jsonSend(res, 400, { error: 'body.blockDirectUserMessages must be a boolean' })
            return
          }
          patch.blockDirectUserMessages = body.blockDirectUserMessages
        }
        if ('escalationPolicy' in body) {
          const policy = normalizeEscalationPolicy(body.escalationPolicy)
          if (!policy) {
            jsonSend(res, 400, { error: 'body.escalationPolicy must be strict, auto-low or auto-low-medium' })
            return
          }
          patch.escalationPolicy = policy
        }
        if ('reflection' in body) {
          const reflection = body.reflection
          if (!reflection || typeof reflection !== 'object' || Array.isArray(reflection)) {
            jsonSend(res, 400, { error: 'body.reflection must be a JSON object' })
            return
          }
          if ('enabled' in reflection && typeof reflection.enabled !== 'boolean') {
            jsonSend(res, 400, { error: 'body.reflection.enabled must be a boolean' })
            return
          }
          if ('cadence' in reflection && !['daily', 'weekly'].includes(reflection.cadence)) {
            jsonSend(res, 400, { error: 'body.reflection.cadence must be daily or weekly' })
            return
          }
          if ('time' in reflection && (typeof reflection.time !== 'string' || !REFLECTION_TIME_PATTERN.test(reflection.time))) {
            jsonSend(res, 400, { error: 'body.reflection.time must be HH:MM in 24-hour time' })
            return
          }
          if ('weekday' in reflection && (!Number.isInteger(reflection.weekday) || reflection.weekday < 1 || reflection.weekday > 7)) {
            jsonSend(res, 400, { error: 'body.reflection.weekday must be an integer from 1 to 7' })
            return
          }
          patch.reflection = reflection
        }
        if ('chatDebugTools' in body) {
          const debug = body.chatDebugTools
          if (!debug || typeof debug !== 'object' || Array.isArray(debug)) {
            jsonSend(res, 400, { error: 'body.chatDebugTools must be a JSON object' })
            return
          }
          if (typeof debug.enabled !== 'boolean') {
            jsonSend(res, 400, { error: 'body.chatDebugTools.enabled must be a boolean' })
            return
          }
          patch.chatDebugTools = { enabled: debug.enabled }
        }
        if ('style' in body) {
          const style = body.style
          if (!style || typeof style !== 'object' || Array.isArray(style)) {
            jsonSend(res, 400, { error: 'body.style must be a JSON object' })
            return
          }
          const nextStyle: Record<string, any> = {}
          if ('enabled' in style) {
            if (typeof style.enabled !== 'boolean') {
              jsonSend(res, 400, { error: 'body.style.enabled must be a boolean' })
              return
            }
            nextStyle.enabled = style.enabled
          }
          if ('preset' in style) {
            if (!STYLE_PRESETS.includes(style.preset)) {
              jsonSend(res, 400, { error: 'body.style.preset must be one of ' + STYLE_PRESETS.join(', ') })
              return
            }
            nextStyle.preset = style.preset
          }
          if ('custom' in style) {
            if (typeof style.custom !== 'string') {
              jsonSend(res, 400, { error: 'body.style.custom must be a string' })
              return
            }
            if (styleCustomLength(style.custom) > STYLE_CUSTOM_LIMIT) {
              jsonSend(res, 400, { error: 'body.style.custom must be at most 300 characters' })
              return
            }
            nextStyle.custom = style.custom
          }
          if (Object.keys(nextStyle).length) patch.style = nextStyle
        }
        // Advisor call budget: runtime-tunable without a restart. Values are
        // clamped in the store normalizer, so a bad number never blocks the save.
        for (const key of ['advisorTimeoutMs', 'advisorMaxTokens']) {
          if (key in body) patch[key] = body[key]
        }
        // wechatClawImage is fixed on. Older clients may still PATCH it; accept
        // and ignore the field instead of failing their save.
        const ignoredClawImage = 'wechatClawImage' in body
        if (!Object.keys(patch).length) {
          if (ignoredClawImage) {
            jsonSend(res, 200, service.settingsPayload())
            return
          }
          jsonSend(res, 400, { code: 'invalid_argument', error: 'body.wechatAutoPause, body.approvalAutomation, body.escalationPolicy, body.reflection or body.style must be provided' })
          return
        }
        if (patch.reflection) {
          const result = await service.applyReflectionSettings(patch.reflection)
          if (!result.ok) {
            jsonSend(res, 500, { error: result.error, settings: result.settings })
            return
          }
          const other: Record<string, any> = {}
          if ('wechatAutoPause' in patch) other.wechatAutoPause = patch.wechatAutoPause
          if ('contextAssist' in patch) other.contextAssist = patch.contextAssist
          if ('approvalAutomation' in patch) other.approvalAutomation = patch.approvalAutomation
          if ('style' in patch) other.style = patch.style
          if ('chatDebugTools' in patch) other.chatDebugTools = patch.chatDebugTools
          if ('cognition' in patch) other.cognition = patch.cognition
          if (Object.keys(other).length) service.store.setSettings(other)
          service.reconcileAutoPauseSettings()
          const payload = service.settingsPayload()
          if (result.warning) payload.warning = result.warning
          jsonSend(res, 200, payload)
          return
        }
        service.store.setSettings(patch)
        service.reconcileAutoPauseSettings()
        jsonSend(res, 200, service.settingsPayload())
      }).catch(error => jsonSend(res, 400, { error: String(error && error.message ? error.message : error) }))
      return
    }
    if (req.method === 'GET' && url.pathname.endsWith('/reflection/status')) {
      const status = service.reflectionStatusSummary()
      jsonSend(res, 200, {
        lastCompletedDate: status.lastCompletedDate,
        lastStatus: status.lastStatus,
        lastError: status.lastError,
        activeRunId: status.activeRunId,
        phase: status.phase,
        forDate: status.forDate,
        dueAt: status.dueAt,
        attempts: status.attempts,
        skipReason: status.skipReason,
        statusText: status.statusText,
        executorSessionId: status.executorSessionId,
        scheduleId: status.scheduleId,
      })
      return
    }
    if (req.method === 'POST' && url.pathname.endsWith('/reflection/run')) {
      readBody(req).then(async raw => {
        let body: Record<string, any> = {}
        try {
          body = JSON.parse(String(raw || '{}'))
        } catch {
          jsonSend(res, 400, { error: 'body must be JSON' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          jsonSend(res, 400, { error: 'body must be a JSON object' })
          return
        }
        if ('force' in body && typeof body.force !== 'boolean') {
          jsonSend(res, 400, { error: 'body.force must be a boolean' })
          return
        }
        const forDate = 'forDate' in body ? asString(body.forDate) : reflectionDate(now())
        if (!isReflectionDate(forDate)) {
          jsonSend(res, 400, { error: 'body.forDate must be YYYY-MM-DD' })
          return
        }
        const force = body.force === true
        const active = await service.reflectionActive(NEVER_ABORTED)
        // A live run returns 202 with its existing handle (startReflectionRun
        // records reflection.run.already_active). A bare lock without a run is
        // still a conflict because there is no existing runId to return.
        if (active.live && !active.run) {
          jsonSend(res, 409, { error: 'a reflection run is already active', runId: (active.lock && active.lock.runId) || null })
          return
        }
        try {
          const started = await service.startReflectionRun({ forDate, force })
          if (!started.ok) {
            jsonSend(res, 503, { error: started.message, code: started.code })
            return
          }
          jsonSend(res, 202, started)
        } catch (error) {
          jsonSend(res, 503, { error: String(error && error.message ? error.message : error) })
        }
      }).catch(error => jsonSend(res, 500, { error: String(error && error.message ? error.message : error) }))
      return
    }
    if (req.method === 'POST' && url.pathname.endsWith('/ensure')) {
      readBody(req).then(async () => {
        try {
          const result = await service.ensure()
          jsonSend(res, 200, result)
        } catch (error) {
          jsonSend(res, 500, { error: String(error && error.message ? error.message : error) })
        }
      }).catch(error => jsonSend(res, 400, { error: String(error && error.message ? error.message : error) }))
      return
    }
    if (req.method === 'GET' && url.pathname.endsWith('/channels/status')) {
      jsonSend(res, 200, {
        ok: true,
        channels: {
          wechat: service.wechat.statusView(),
          'wechat-claw': service.wechatClaw.statusView(),
          'qq-bot': service.qqBot.statusView(),
        },
      })
      return
    }
    const channelRoute = url.pathname.match(/\/channels\/(wechat|wechat-claw|qq-bot)\/(status|login|logout|start|pause)$/)
    if (channelRoute) {
      const channel = channelRoute[1] === 'wechat'
        ? service.wechat
        : channelRoute[1] === 'wechat-claw' ? service.wechatClaw : service.qqBot
      const action = channelRoute[2]
      if (req.method === 'GET' && action === 'status') {
        jsonSend(res, 200, channel.statusView())
        return
      }
      if (req.method === 'POST' && action === 'pause') {
        readBody(req).then(raw => {
          let body
          try {
            body = JSON.parse(String(raw || '{}'))
          } catch {
            jsonSend(res, 400, { error: 'body must be JSON' })
            return
          }
          if (!body || typeof body !== 'object' || typeof body.paused !== 'boolean') {
            jsonSend(res, 400, { error: 'body.paused must be a boolean' })
            return
          }
          const reason = typeof body.reason === 'string' ? body.reason : ''
          jsonSend(res, 200, channel.setPaused(body.paused, { by: 'manual', reason }))
        }).catch(error => jsonSend(res, 400, { error: String(error && error.message ? error.message : error) }))
        return
      }
      if (req.method === 'POST' && (action === 'login' || action === 'logout' || action === 'start')) {
        readBody(req).then(async () => {
          try {
            if (action === 'login') jsonSend(res, 200, await channel.startLogin())
            else if (action === 'logout') jsonSend(res, 200, await channel.logout())
            else jsonSend(res, 200, await channel.startFromCreds())
          } catch (error) {
            jsonSend(res, 500, { error: String(error && error.message ? error.message : error) })
          }
        }).catch(error => jsonSend(res, 400, { error: String(error && error.message ? error.message : error) }))
        return
      }
      jsonSend(res, 405, { error: 'method not allowed' })
      return
    }
    if (req.method === 'GET' && url.pathname.endsWith('/wechat/status')) {
      jsonSend(res, 200, service.wechat.statusView())
      return
    }
    if (req.method === 'POST' && url.pathname.endsWith('/wechat/pause')) {
      readBody(req).then(raw => {
        let body
        try {
          body = JSON.parse(String(raw || '{}'))
        } catch {
          jsonSend(res, 400, { error: 'body must be JSON' })
          return
        }
        if (!body || typeof body !== 'object' || typeof body.paused !== 'boolean') {
          jsonSend(res, 400, { error: 'body.paused must be a boolean' })
          return
        }
        const reason = typeof body.reason === 'string' ? body.reason : ''
        jsonSend(res, 200, service.wechat.setPaused(body.paused, { by: 'manual', reason }))
      }).catch(error => jsonSend(res, 400, { error: String(error && error.message ? error.message : error) }))
      return
    }
    if (req.method === 'POST' && (url.pathname.endsWith('/wechat/login') || url.pathname.endsWith('/wechat/logout') || url.pathname.endsWith('/wechat/start'))) {
      readBody(req).then(async () => {
        try {
          if (url.pathname.endsWith('/wechat/login')) {
            jsonSend(res, 200, await service.wechat.startLogin())
          } else if (url.pathname.endsWith('/wechat/logout')) {
            jsonSend(res, 200, await service.wechat.logout())
          } else {
            jsonSend(res, 200, await service.wechat.startFromCreds())
          }
        } catch (error) {
          jsonSend(res, 500, { error: String(error && error.message ? error.message : error) })
        }
      }).catch(error => jsonSend(res, 400, { error: String(error && error.message ? error.message : error) }))
      return
    }
    jsonSend(res, 404, { error: 'not found' })
}
