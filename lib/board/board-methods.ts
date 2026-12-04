// Board projection, ticket review, topic detail, upload, and ask methods installed onto RiaService.prototype.
import { randomUUID } from 'node:crypto'
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { ACTIVE_STATUSES, TERMINAL_STATUSES, checklistProgress, isTerminal, normalizeChecklist, normalizeTicket, transitionError } from '../tickets.ts'
import { normalizeProjectKey, normalizeTopicTags, topicProgressCounts, topicSummaryInfo } from '../topics.ts'
import { BOARD_TOPIC_GROUP_LIMIT, selectRecentCompleted } from '../board-completed.ts'
import { RIA_REQUEST_PREFIX } from '../channels/request-ids.ts'
import { formatFileSize, safeClawFileName } from '../channels/wechat-claw-file.ts'
import { isExecutorEligible, rankCandidateExecutors } from '../core/executor-pool.ts'
import { EXECUTOR_RESELECT_LIMIT } from '../core/shared.ts'
import { mergeTags } from '../store/tags.ts'
import { projectKey } from '../roles/cognition.ts'
import { ensureDir } from '../shared/fs.ts'
import { clip } from '../shared/text.ts'
import { lastTurnEnd } from '../turn-end.ts'

const now = () => Date.now()
const newId = prefix => prefix + now().toString(36) + '_' + randomUUID().replace(/-/g, '').slice(0, 10)
const NEVER_ABORTED = new AbortController().signal
const asString = value => typeof value === 'string' ? value.trim() : ''
const clipText = (value, limit) => clip(String(value || '').trim(), limit)

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => {
    if (!part || typeof part !== 'object') return ''
    if (part.type === 'text' || part.type === 'reasoning') return typeof part.text === 'string' ? part.text : ''
    if (part.type === 'image') return '[image]'
    if (part.type === 'file') return '[file' + (part.name ? ' ' + part.name : '') + ']'
    if (part.type === 'tool-call') return '[tool ' + (part.name || 'call') + ']'
    return ''
  }).filter(Boolean).join('\n')
}

function lastAssistantResult(records, options: Record<string, any> = {}) {
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 0 ? options.maxChars : Infinity
  const list = Array.isArray(records) ? records : []
  const explicitTurn = Number.isSafeInteger(options.turn) ? options.turn : undefined
  const lastTurn: any = explicitTurn === undefined ? lastTurnEnd(list) : null
  const turn = explicitTurn !== undefined ? explicitTurn : (lastTurn && Number.isSafeInteger(lastTurn.turn) ? lastTurn.turn : undefined)
  let found
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const raw = list[index]
    const event = raw && raw.type === 'event' && raw.event && typeof raw.event === 'object' ? raw.event : raw
    if (!event || event.type !== 'assistant/message') continue
    const data = event.data && typeof event.data === 'object' ? event.data : {}
    const recordTurn = Number.isSafeInteger(data.turn) ? data.turn : undefined
    if (turn !== undefined && recordTurn !== undefined && recordTurn !== turn) continue
    const content = data.message && data.message.content ? data.message.content : data.content
    const text = textOfContent(content).trim()
    if (!text) continue
    found = {
      text,
      turn: recordTurn,
      at: typeof event.at === 'number' ? event.at : (typeof event.time === 'number' ? event.time : undefined),
    }
    break
  }
  if (!found && explicitTurn !== undefined) {
    return lastAssistantResult(list, { ...options, turn: undefined })
  }
  if (!found) return null
  const chars = [...found.text]
  const result: Record<string, any> = { text: chars.length > maxChars ? clipText(found.text, maxChars) : found.text }
  if (found.turn !== undefined) result.turn = found.turn
  else if (turn !== undefined) result.turn = turn
  if (found.at !== undefined) result.at = found.at
  if (lastTurn && lastTurn.outcome) result.outcome = lastTurn.outcome
  return result
}

function ticketExecutorTurn(ticket, reports) {
  if (ticket && ticket.lastExecutorTurn && Number.isSafeInteger(ticket.lastExecutorTurn.turn)) {
    return ticket.lastExecutorTurn.turn
  }
  if (ticket && ticket.attempt && Number.isSafeInteger(ticket.attempt.turn)) {
    return ticket.attempt.turn
  }
  if (Array.isArray(reports)) {
    for (let i = reports.length - 1; i >= 0; i -= 1) {
      if (reports[i] && Number.isSafeInteger(reports[i].turn)) return reports[i].turn
    }
  }
  if (ticket && Array.isArray(ticket.attempts)) {
    for (let i = ticket.attempts.length - 1; i >= 0; i -= 1) {
      if (ticket.attempts[i] && Number.isSafeInteger(ticket.attempts[i].turn)) return ticket.attempts[i].turn
    }
  }
  return undefined
}
const BOARD_ASK_TEXT_LIMIT = 1000
const BOARD_UPLOAD_MAX_BYTES = 10 * 1024 * 1024
const BOARD_UPLOAD_MAX_FILES = 3
const BOARD_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000
const BOARD_UPLOAD_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
  'text/plain', 'text/markdown', 'application/json', 'application/pdf',
])

function sessionTitle(summary) {
  const title = summary && summary.projections && summary.projections.values
    ? summary.projections.values.title
    : undefined
  return typeof title === 'string' ? title.trim() : ''
}

function ticketListTitle(goal) {
  const raw = String(goal || '').replace(/\r/g, '').trim()
  if (!raw) return '未命名任务'
  const lines = raw.split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => line.replace(/^#{1,6}\s*/, '').replace(/^[-*+]\s+/, '').trim())
    .filter(Boolean)
  const generic = /^(目标|任务|需求|背景|goal|task|summary)$/i
  const text = (lines.find(line => !generic.test(line)) || lines[0] || raw).replace(/\s+/g, ' ')
  const first = text.split(/[。！？!?；;]/)[0].trim() || text
  return [...first].length > 80 ? [...first].slice(0, 80).join('') + '…' : first
}

class BoardMethods {
  declare sessionListCache: any;
  declare sessionListCacheAt: any;
  declare cleanupBoardUploads: any;
  declare boardUploadRoot: any;
  declare store: any;
  declare ensure: any;
  declare ctx: any;
  declare sessionListCacheTtlMs: any;
  declare tickets: any;
  declare controller: any;
  declare publishBoardChange: any;
  declare ticketsRepo: any;
  declare log: any;
  async boardUpload(body: Record<string, any> = {}) {
    const name = basename(asString(body.name) || '').replace(/[^\w.\-() \u4e00-\u9fff]+/g, '_').slice(0, 120)
    const mime = asString(body.mime).toLowerCase()
    if (!name) throw transitionError('upload_name_required', '文件名不能为空')
    if (!BOARD_UPLOAD_TYPES.has(mime)) throw transitionError('upload_type_rejected', '不支持的文件类型：' + (mime || 'unknown'))
    const raw = asString(body.data)
    if (!raw) throw transitionError('upload_data_required', '文件内容不能为空')
    let buffer
    try { buffer = Buffer.from(raw, 'base64') } catch { throw transitionError('upload_data_invalid', '文件内容不是有效 base64') }
    if (!buffer.length) throw transitionError('upload_data_required', '文件内容不能为空')
    if (buffer.length > BOARD_UPLOAD_MAX_BYTES) throw transitionError('upload_too_large', '单个文件不能超过 10MB')
    this.cleanupBoardUploads()
    const id = 'upl_' + randomUUID().replace(/-/g, '')
    const dir = join(this.boardUploadRoot(), id)
    const path = join(dir, name)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(path, buffer, { mode: 0o600 })
    return { ok: true, id, name, size: buffer.length, mime, path }
  }

  async askBoardTopic(body: Record<string, any> = {}) {
    const text = asString(body.text)
    if ([...text].length > BOARD_ASK_TEXT_LIMIT) throw transitionError('text_too_long', '消息不能超过 ' + BOARD_ASK_TEXT_LIMIT + ' 字')
    const submitted = Array.isArray(body.attachments) ? body.attachments : []
    if (submitted.length > BOARD_UPLOAD_MAX_FILES) throw transitionError('attachments_limit', '一次最多添加 ' + BOARD_UPLOAD_MAX_FILES + ' 个附件')
    if (!text && !submitted.length) throw transitionError('text_empty', '消息不能为空')
    const source = asString(body.source) || (asString(body.ticketId) ? 'ticket' : (asString(body.projectId) ? 'workspace' : 'card'))
    if (source !== 'workspace' && source !== 'card' && source !== 'ticket') throw transitionError('source_invalid', 'source must be workspace, card or ticket')
    // The header is one line, so keep a pasted title from pushing the body to
    // a second line of its own. The body starts on the next line.
    const headerLabel = value => String(value || '').replace(/\s+/g, ' ').trim()
    let topicId = ''
    let projectId = ''
    let ticketId = ''
    let textWithSource = ''
    if (source === 'ticket') {
      ticketId = asString(body.ticketId)
      if (!ticketId) throw transitionError('ticket_required', 'ticketId is required')
      const found = this.findBoardTicket(ticketId)
      const ticketTitle = headerLabel(body.ticketTitle) || headerLabel(found && found.ticket && found.ticket.goal) || ticketId
      const projectTitle = headerLabel(body.projectTitle) || headerLabel(body.projectId)
      const topicTitle = headerLabel(body.topicTitle)
      const parts = ['来自看板']
      if (projectTitle) parts.push(projectTitle)
      if (topicTitle) parts.push(topicTitle)
      parts.push('工单 ' + ticketId + (ticketTitle && ticketTitle !== ticketId ? '（' + ticketTitle + '）' : ''))
      textWithSource = '[' + parts.join(' / ') + ']\n' + text
    } else if (source === 'workspace') {
      projectId = asString(body.projectId)
      if (!projectId) throw transitionError('project_required', 'projectId is required')
      const projectTitle = headerLabel(body.projectTitle) || projectId
      textWithSource = '[来自看板 / ' + projectTitle + ']\n' + text
    } else {
      topicId = asString(body.topicId)
      if (!topicId) throw transitionError('topic_required', 'topicId is required')
      if (topicId.startsWith('unclassified:')) throw transitionError('topic_unclassified', 'cannot ask from the unclassified bucket')
      const topic = this.store.topic(topicId)
      if (!topic) throw transitionError('topic_missing', 'topic not found: ' + topicId)
      if (topic.unclassified) throw transitionError('topic_unclassified', 'cannot ask from the unclassified bucket')
      if (topic.archivedAt || topic.mergedInto) throw transitionError('topic_archived', 'topic is archived or merged: ' + topicId)
      const topicTitle = headerLabel(topic.title) || topicId
      // The board already knows which project a topic card sits in; using the
      // title it sends avoids re-deriving the project from the ticket.
      const projectTitle = headerLabel(body.projectTitle) || headerLabel(body.projectId) || '未分配'
      textWithSource = '[来自看板 / ' + projectTitle + ' / ' + topicTitle + ']\n' + text
    }
    const root = this.boardUploadRoot()
    const attachments = []
    const imageParts = []
    let imageBytes = 0
    for (const raw of submitted) {
      const ref = raw && typeof raw === 'object' ? raw : {}
      const path = resolve(asString(ref.path))
      const prefix = root.endsWith(sep) ? root : root + sep
      if (!path.startsWith(prefix)) throw transitionError('attachment_invalid', '附件路径无效')
      let buffer
      try { buffer = readFileSync(path) } catch { throw transitionError('attachment_missing', '附件不存在：' + asString(ref.name)) }
      if (buffer.length > BOARD_UPLOAD_MAX_BYTES) throw transitionError('attachment_too_large', '附件不能超过 10MB')
      const name = asString(ref.name) || basename(path)
      const mime = asString(ref.mime).toLowerCase()
      attachments.push({ name, size: buffer.length, mime, path })
      if (mime.startsWith('image/')) {
        imageBytes += buffer.length
        if (imageBytes > 20 * 1024 * 1024) throw transitionError('attachments_too_large', '图片附件总量不能超过 20MB')
        imageParts.push({ type: 'image', mediaType: mime, data: buffer.toString('base64'), name })
      }
    }
    const attachmentLines = attachments.filter(item => !item.mime.startsWith('image/')).map(item => '[附件] ' + item.name + ' (' + item.path + ', ' + item.size + ' B)')
    const promptText = textWithSource + (attachmentLines.length ? '\n' + attachmentLines.join('\n') : '')
    const { sessionId } = await this.ensure()
    if (!sessionId) throw new Error('Ria is not registered yet')
    try {
      await this.ctx.sessionController.prompt({
        requestId: newId(RIA_REQUEST_PREFIX),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: promptText }, ...imageParts],
      }, NEVER_ABORTED)
    } catch (error) {
      throw transitionError('ask_failed', '没能把消息发给 Ria：' + String(error && error.message ? error.message : error))
    }
    return ticketId
      ? { ok: true, ticketId, source, sessionId, attachments: attachments.map(item => ({ name: item.name, size: item.size, mime: item.mime })) }
      : (projectId
        ? { ok: true, projectId, source, sessionId, attachments: attachments.map(item => ({ name: item.name, size: item.size, mime: item.mime })) }
        : { ok: true, topicId, source, sessionId, attachments: attachments.map(item => ({ name: item.name, size: item.size, mime: item.mime })) })
  }

  async listSessions(signal = undefined) {
    const page = await this.ctx.sessionController.list({}, signal)
    return Array.isArray(page && page.items) ? page.items : []
  }

  /**
   * Board/executor-only cache. Dispatch and recovery must use the uncached
   * listSessions() so a newly created Session is immediately selectable; this
   * cache is only for the read-only dashboards and is invalidated by rename.
   */
  async listSessionsCached(signal = undefined) {
    signal?.throwIfAborted?.()
    const now = Date.now()
    if (this.sessionListCache && now - this.sessionListCacheAt < this.sessionListCacheTtlMs) return this.sessionListCache
    const items = await this.listSessions(signal)
    this.sessionListCache = items
    this.sessionListCacheAt = now
    return items
  }

  invalidateSessionList() {
    this.sessionListCache = null
    this.sessionListCacheAt = 0
  }

  /**
   * The live ticket first, then the newest archived record with the same id.
   * The board merges both the same way; the detail endpoint must agree with
   * the card the user clicked, including after archival.
   */
  findBoardTicket(ticketId) {
    const id = asString(ticketId)
    if (!id) return undefined
    const hot = this.tickets.ticket(id)
    if (hot) return hot
    let found
    for (const record of this.tickets.historyRecords()) {
      const ticket = normalizeTicket(record.ticket)
      if (!ticket || ticket.ticketId !== id) continue
      if (!found || (ticket.closedAt || 0) > (found.closedAt || 0)) found = ticket
    }
    return found
  }

  /**
   * Executor identity tags and role note. The board list and the ticket detail
   * read this from the same helper so a ticket cannot show two identities.
   */
  executorIdentity(executorId) {
    const id = asString(executorId)
    if (!id || !this.controller || !this.controller.state) return { tags: [], roleNote: '' }
    const executor = this.controller.state.executor(id)
    return executor
      ? { tags: Array.isArray(executor.tags) ? executor.tags.slice() : [], roleNote: executor.roleNote || '' }
      : { tags: [], roleNote: '' }
  }

  ticketReviewInfo(ticket, meta = null) {
    if (!ticket) return { reviewedAt: null, reviewedRevision: null, reviewable: false, needsReview: false, reviewed: false }
    const m = meta !== undefined && meta !== null
      ? meta
      : (this.controller && this.controller.state && typeof this.controller.state.ticketMeta === 'function'
        ? this.controller.state.ticketMeta(ticket.ticketId)
        : null)
    const status = ticket.status
    const reviewedAt = Number.isFinite(m && m.reviewedAt) ? m.reviewedAt : null
    const reviewedRevision = Number.isSafeInteger(m && m.reviewedRevision) ? m.reviewedRevision : null
    const reviewable = status === 'done' || status === 'failed'
    const revision = Number.isSafeInteger(ticket.revision) && ticket.revision > 0 ? ticket.revision : 1
    const needsReview = reviewable && !(reviewedAt !== null && reviewedRevision !== null && reviewedRevision >= revision)
    const reviewed = isTerminal(status) && !needsReview
    return { reviewedAt, reviewedRevision, reviewable, needsReview, reviewed }
  }

  /**
   * Build the merged hot + archived ticket map once (without loading per-ticket
   * history rows) so bulk operations like reviewTickets() stay O(N) instead of
   * scanning historyRecords() per ticket.
   */
  boardTicketMap() {
    const byId = new Map()
    for (const record of this.tickets.historyRecords({ includeHistory: false })) {
      const ticket = normalizeTicket(record.ticket)
      if (!ticket || !ticket.ticketId) continue
      const known = byId.get(ticket.ticketId)
      if (!known || (ticket.closedAt || 0) > (known.closedAt || 0)) byId.set(ticket.ticketId, ticket)
    }
    for (const ticket of this.tickets.tickets()) byId.set(ticket.ticketId, ticket)
    return byId
  }

  /**
   * Check whether a ticket belongs to the unclassified bucket (no primary topic,
   * or its primary topic was deleted or merged away — matching boardData()).
   */
  isUnclassifiedTicket(ticketId, primaryByTicket, topicById) {
    const primaryId = primaryByTicket.get(ticketId) || null
    if (!primaryId) return true
    const topic = topicById.get(primaryId)
    return !topic || Boolean(topic.mergedInto)
  }

  async reviewTickets({ ticketId = '', topicId = '', projectId = '', reviewed = true }: Record<string, any> = {}) {
    const state = this.controller && this.controller.state ? this.controller.state : null
    if (!state || typeof state.setTicketMeta !== 'function') {
      return { ok: false, code: 'state_unavailable', error: 'state unavailable' }
    }
    const mark = reviewed !== false
    const singleId = asString(ticketId)
    const targetTopicId = asString(topicId)
    const targetProjectId = asString(projectId)
    if (!singleId && !targetTopicId && !targetProjectId) {
      return { ok: false, code: 'target_required', error: 'ticketId, topicId, or projectId is required' }
    }
    const at = now()
    if (singleId) {
      const ticket = this.findBoardTicket(singleId)
      if (!ticket) return { ok: false, code: 'ticket_missing', error: 'ticket not found: ' + singleId }
      if (ticket.status !== 'done' && ticket.status !== 'failed') {
        return { ok: false, code: 'ticket_not_reviewable', error: 'only done or failed tickets can be marked reviewed' }
      }
      const revision = Number.isSafeInteger(ticket.revision) && ticket.revision > 0 ? ticket.revision : 1
      state.setTicketMeta(ticket.ticketId, mark
        ? { reviewedAt: at, reviewedRevision: revision }
        : { reviewedAt: null, reviewedRevision: null })
      this.publishBoardChange()
      return {
        ok: true,
        updated: [ticket.ticketId],
        count: 1,
        review: this.ticketReviewInfo(ticket, state.ticketMeta(ticket.ticketId)),
      }
    }
    const byId = this.boardTicketMap()
    const targets = []
    const seen = new Set()
    const consider = ticket => {
      if (!ticket || !ticket.ticketId || seen.has(ticket.ticketId)) return
      if (ticket.status !== 'done' && ticket.status !== 'failed') return
      const info = this.ticketReviewInfo(ticket, state.ticketMeta(ticket.ticketId))
      if (mark && !info.needsReview) return
      seen.add(ticket.ticketId)
      targets.push(ticket)
    }
    if (targetTopicId) {
      if (targetTopicId.startsWith('unclassified:')) {
        const targetGroupKey = targetTopicId.slice('unclassified:'.length)
        const board = await this.boardData({ limit: 1, search: false, includeAllTicketIds: true })
        const topicById = new Map(this.store.topics().map(item => [item.topicId, item]))
        const primaryByTicket = new Map()
        for (const link of this.store.links()) {
          if (link.role === 'primary' && !primaryByTicket.has(link.ticketId)) primaryByTicket.set(link.ticketId, link.topicId)
        }
        const matchedProject = (board.projects || []).find(project => (project.projectId || project.id) === targetGroupKey)
        const unclassifiedCard = matchedProject && Array.isArray(matchedProject.topics)
          ? matchedProject.topics.find(card => card.topicId === targetTopicId)
          : null
        if (unclassifiedCard && Array.isArray(unclassifiedCard.allTicketIds)) {
          for (const id of unclassifiedCard.allTicketIds) consider(byId.get(id))
        } else {
          // Fallback: scan all unclassified tickets (covers callers passing bare
          // 'unclassified:' or a bucket whose project already has 0 hot cards).
          for (const ticket of byId.values()) {
            if (this.isUnclassifiedTicket(ticket.ticketId, primaryByTicket, topicById)) consider(ticket)
          }
        }
      } else {
        const topic = this.store.topic(targetTopicId)
        if (!topic) {
          return { ok: false, code: 'topic_missing', error: 'topic not found: ' + targetTopicId }
        }
        for (const link of this.store.topicLinks(topic.topicId)) {
          consider(byId.get(link.ticketId))
        }
      }
    } else if (targetProjectId) {
      const board = await this.boardData({ limit: 1, search: false, includeAllTicketIds: true })
      const project = (board.projects || []).find(item => item.projectId === targetProjectId || item.id === targetProjectId)
      if (!project) return { ok: false, code: 'project_missing', error: 'project not found: ' + targetProjectId }
      for (const topic of project.topics || []) {
        if (Array.isArray(topic.allTicketIds)) {
          for (const id of topic.allTicketIds) consider(byId.get(id))
        } else if (topic.topicId && !String(topic.topicId).startsWith('unclassified:')) {
          for (const link of this.store.topicLinks(topic.topicId)) consider(byId.get(link.ticketId))
        }
      }
    }
    const updated = []
    if (targets.length) {
      const applyBatch = () => {
        for (const ticket of targets) {
          const revision = Number.isSafeInteger(ticket.revision) && ticket.revision > 0 ? ticket.revision : 1
          state.setTicketMeta(ticket.ticketId, mark
            ? { reviewedAt: at, reviewedRevision: revision }
            : { reviewedAt: null, reviewedRevision: null })
          updated.push(ticket.ticketId)
        }
      }
      if (this.ticketsRepo && typeof this.ticketsRepo.runSync === 'function') {
        this.ticketsRepo.runSync('tickets.reviewBatch', applyBatch)
      } else {
        applyBatch()
      }
      if (updated.length) this.publishBoardChange()
    }
    return { ok: true, updated, count: updated.length, reviewed: mark }
  }

  /**
   * Full ticket payload for the detail dialog, fetched only when the dialog
   * opens. The board list deliberately ships a lean projection (title instead
   * of the full markdown goal), so this endpoint is the only place that carries
   * goal/acceptance/checklist/history/workOrder/reports/meta. The last executor
   * result degrades to null (never throws) so a missing session cannot block
   * the dialog.
   */
  async boardTicketDetail(ticketId) {
    const ticket = this.findBoardTicket(ticketId)
    if (!ticket) {
      const message = 'ticket not found: ' + asString(ticketId)
      return { ok: false, code: 'ticket_missing', message, error: message }
    }
    const state = this.controller && this.controller.state ? this.controller.state : null
    const meta = state && typeof state.ticketMeta === 'function' ? state.ticketMeta(ticket.ticketId) : null
    const workOrder = state && typeof state.workOrder === 'function' ? state.workOrder(ticket.ticketId) : null
    const reports = state && typeof state.reportsFor === 'function' ? state.reportsFor(ticket.ticketId, 20) : []
    const identity = this.executorIdentity(ticket.executor)
    const queue = this.tickets.queueInfo(ticket)
    const dependentCount = this.tickets.tickets()
      .reduce((count, candidate) => count + (Array.isArray(candidate.dependsOn) && candidate.dependsOn.includes(ticket.ticketId) ? 1 : 0), 0)
    const evidence = []
    const seenEvidence = new Set()
    for (const report of reports) {
      for (const item of Array.isArray(report && report.evidence) ? report.evidence : []) {
        const text = String(item)
        if (!text || seenEvidence.has(text)) continue
        seenEvidence.add(text)
        evidence.push(text)
        if (evidence.length >= 50) break
      }
      if (evidence.length >= 50) break
    }
    const ticketStatus = ticket.status
    const reviewedAt = Number.isFinite(meta && meta.reviewedAt) ? meta.reviewedAt : null
    const reviewedRevision = Number.isSafeInteger(meta && meta.reviewedRevision) ? meta.reviewedRevision : null
    const reviewable = ticketStatus === 'done' || ticketStatus === 'failed'
    const needsReview = reviewable && !(reviewedAt !== null && reviewedRevision !== null && reviewedRevision >= (ticket.revision || 1))
    const reviewed = isTerminal(ticketStatus) && !needsReview
    const follows = Array.isArray(ticket.follows) ? [...ticket.follows] : []
    const allKnown = [
      ...this.tickets.tickets(),
      ...(typeof this.tickets.archivedTickets === 'function' ? this.tickets.archivedTickets() : []),
    ]
    const knownById = new Map()
    for (const candidate of allKnown) {
      if (candidate && candidate.ticketId && !knownById.has(candidate.ticketId)) knownById.set(candidate.ticketId, candidate)
    }
    const followSummary = id => {
      const target = knownById.get(String(id))
      return target
        ? { ticketId: target.ticketId, title: ticketListTitle(target.goal), status: target.status }
        : { ticketId: String(id), title: '', status: 'missing' }
    }
    const followedBy = []
    for (const candidate of knownById.values()) {
      if (Array.isArray(candidate.follows) && candidate.follows.includes(ticket.ticketId)) {
        followedBy.push({ ticketId: candidate.ticketId, title: ticketListTitle(candidate.goal), status: candidate.status })
      }
    }
    const depends = Array.isArray(ticket.dependsOn) ? [...ticket.dependsOn] : []
    const result: Record<string, any> = {
      ok: true,
      ticketId: ticket.ticketId,
      ticket,
      resolution: ticket.resolution || null,
      lastResult: null,
      meta: meta || null,
      workOrder: workOrder || null,
      reports,
      evidence,
      // Presentation fields trimmed from the lean list; the dialog merges this
      // context after the ticket so its basic section is unchanged.
      context: {
        queueState: queue.queueState,
        queueText: queue.queueText,
        dependentCount,
        executorTags: identity.tags,
        executorRoleNote: identity.roleNote,
        reviewedAt,
        reviewedRevision,
        reviewed,
        needsReview,
        depends,
        dependsSummaries: depends.map(followSummary),
        follows,
        followsSummaries: follows.map(followSummary),
        followedBy: followedBy.map(item => item.ticketId),
        followedBySummaries: followedBy,
      },
    }
    const executor = asString(ticket.executor)
    if (!executor || executor === 'self' || executor === this.store.riaSessionId) return result
    let records = []
    try {
      const resolved = await this.ctx.sessionController.resolveAgent(executor)
      if (!('error' in resolved)) {
        const events = resolved.agent.session.snapshotEvents()
        records = Array.isArray(events) ? events : []
      } else if (resolved.error.code === 'session/not-found') {
        if (typeof this.ctx.sessionController.events !== 'function') return result
        const page = await this.ctx.sessionController.events({ address: { kind: 'session', sessionId: executor }, maxMessages: 200 }, NEVER_ABORTED)
        records = Array.isArray(page && page.records) ? page.records : []
      } else {
        return result
      }
    } catch (error) {
      result.error = String(error && error.message ? error.message : error)
      return result
    }
    const preferredTurn = ticketExecutorTurn(ticket, reports)
    result.lastResult = lastAssistantResult(records, preferredTurn !== undefined ? { turn: preferredTurn } : {})
    return result
  }

  /**
   * Live Session titles for a set of executor ids, resolved in one listing.
   *
   * Session titles are owned by the host Session controller and can change at
   * any time (user rename, restart migration). They must not be snapshotted
   * into the executors registry: the board asks for them when it renders.
   * One sessionController.list() call returns projections for every session,
   * so this is a single batch read, never a per-row N+1.
   *
   * @param {string[]} sessionIds
   * @returns {Promise<Map<string,string>>} id -> non-empty title
   */
  async executorTitles(sessionIds) {
    const ids = new Set((Array.isArray(sessionIds) ? sessionIds : []).map(item => String(item || '')).filter(Boolean))
    const titles = new Map()
    if (!ids.size) return titles
    let items = []
    try {
      items = await this.listSessionsCached()
    } catch (error) {
      this.log('warn', 'could not read session titles for executors: ' + String(error && error.message ? error.message : error))
      return titles
    }
    for (const item of Array.isArray(items) ? items : []) {
      const id = String(item && item.sessionId ? item.sessionId : '')
      if (!id || !ids.has(id) || titles.has(id)) continue
      const values = item && item.projections && item.projections.values ? item.projections.values : null
      const title = values && typeof values.title === 'string' ? values.title.trim() : ''
      if (title) titles.set(id, title)
    }
    return titles
  }

  /**
   * Read-only executor diagnostics for the board's Executors tab. The
   * selectable flag and rejection reason come from the exact same helpers the
   * dispatch path uses; this method never writes state or dispatches work.
   *
   * archived comes from the Workspace registry's durable archived session set,
   * which is the only authority that knows a session was archived: executor
   * status stays idle/working and sessionController.list does not filter
   * archived sessions.
   */
  async executorDiagnostics(options: Record<string, any> = {}) {
    const state = this.controller && this.controller.state
    if (!state) return { ok: false, code: 'executor_state_unavailable', message: 'executor state is unavailable' }
    const boolOption = value => {
      if (value === undefined || value === null || value === '') return undefined
      if (value === true || value === 'true' || value === '1') return true
      if (value === false || value === 'false' || value === '0') return false
      return undefined
    }
    const listOption = value => Array.isArray(value)
      ? value.map(item => String(item).trim()).filter(Boolean)
      : String(value || '').split(',').map(item => item.trim()).filter(Boolean)
    const active = this.tickets.tickets()
      .filter(ticket => ticket && (ticket.status === 'open' || ticket.status === 'working' || ticket.status === 'blocked'))
      .sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
    const requestedTicketId = options.ticketId ? String(options.ticketId) : ''
    const ticket = requestedTicketId
      ? this.tickets.ticket(requestedTicketId)
      : (active[0] || null)
    if (requestedTicketId && !ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + requestedTicketId }
    const meta = ticket ? state.ticketMeta(ticket.ticketId) : {}
    const workOrder = ticket ? state.workOrder(ticket.ticketId) : null
    const scope = options.scope !== undefined ? String(options.scope) : (meta.scope || 'global')
    const projectId = options.projectId !== undefined ? (options.projectId || null) : (meta.projectId ?? null)
    const projectCwd = options.projectCwd !== undefined ? (options.projectCwd || null) : (meta.projectCwd || null)
    const ticketTags = options.tags !== undefined
      ? listOption(options.tags)
      : mergeTags(meta.routingTags, workOrder && workOrder.routing ? workOrder.routing.tags : [])
    const executorType = options.executorType ? String(options.executorType) : 'work'
    const primaryTopicId = ticket ? this.store.primaryTopicFor(ticket.ticketId) : null
    const limit = EXECUTOR_RESELECT_LIMIT
    const executors = state.executors()
    const coWatches = this.controller && this.controller.coManagement && typeof this.controller.coManagement.watches === 'function'
      ? this.controller.coManagement.watches()
      : []
    const coBySession = new Map<string, any>(coWatches.map(item => [String(item && item.sessionId || ''), item]))
    // One registry read for the whole set, and one batched Session listing for
    // every live title. Both are shared across all rows.
    const archived = this.archivedSessions()
    const titles = await this.executorTitles(executors.map(item => item.sessionId))
    const currentTurnBySession = Object.fromEntries(executors.map(item => {
      const turn = Number(item.lastTurn)
      return [String(item.sessionId), Number.isSafeInteger(turn) && turn >= 0 ? turn : 0]
    }))
    const context = {
      scope, projectId, projectCwd, executorType, ticketTags,
      currentTurnBySession, autoTagTurnThreshold: this.controller && this.controller.autoTagTurnThreshold,
    }
    const ranked = rankCandidateExecutors(executors, { ...context, primaryTopicId, now: Date.now() })
    const rankById = new Map(ranked.map((entry, index) => [String(entry.executor.sessionId), { rank: index + 1, total: ranked.length, score: entry.score }]))
    const rows = executors.map(item => {
      let selectionReason = null
      const selectable = this.controller.isExecutorSelectable(item, {
        ...context,
        onReject: reason => { selectionReason = reason },
      })
      let eligibilityReason = null
      const eligible = isExecutorEligible(item, {
        ...context,
        onReject: reason => { eligibilityReason = reason },
      })
      const rankInfo = rankById.get(String(item.sessionId)) || null
      let excludedReason = null
      if (!selectable) excludedReason = selectionReason || 'not selectable'
      else if (!rankInfo) excludedReason = eligibilityReason || 'not in ranked candidate set'
      else if (rankInfo.rank > limit) excludedReason = 'rank ' + rankInfo.rank + '/' + rankInfo.total + ' (limit ' + limit + ')'
      const id = String(item.sessionId)
      const liveTitle = titles.get(id) || ''
      // Compatibility: legacy records may still carry a cached title. Prefer
      // the live host title, then the cached value, then a short session code.
      const cachedTitle = String(item.title || item.executorLabel || '').trim()
      const sessionCode = id.length > 10 ? id.slice(0, 10) + '…' : id
      const title = liveTitle || cachedTitle || sessionCode
      const titleSource = liveTitle ? 'session' : (cachedTitle ? 'cache' : 'sessionId')
      const lastActiveAt = [item.lastUsedAt, item.lastTurnAt]
        .filter(value => Number.isFinite(value))
        .reduce((latest, value) => Math.max(latest, value), 0) || null
      return {
        title,
        titleSource,
        titleLive: Boolean(liveTitle),
        sessionId: id,
        kind: item.kind || '',
        status: item.status || '',
        archived: archived.has(id),
        currentTicketId: item.currentTicketId || null,
        allowAutoDispatch: item.allowAutoDispatch !== false,
        coManagement: (() => {
          const co = coBySession.get(id)
          return co ? {
            status: co.status || 'inactive',
            allowDispatch: co.allowDispatch !== false,
            addedAt: Number.isFinite(co.addedAt) ? co.addedAt : null,
            retiredReason: co.retiredReason || '',
          } : null
        })(),
        tags: Array.isArray(item.tags) ? item.tags.slice() : [],
        autoTags: item.autoTags && typeof item.autoTags === 'object' && !Array.isArray(item.autoTags) ? { ...item.autoTags } : {},
        cwd: item.cwd || '',
        lastUsedAt: Number.isFinite(item.lastUsedAt) ? item.lastUsedAt : null,
        lastTurnAt: Number.isFinite(item.lastTurnAt) ? item.lastTurnAt : null,
        lastActiveAt,
        executorLabel: item.executorLabel || '',
        selectable,
        eligible,
        excludedReason,
        rank: rankInfo ? rankInfo.rank : null,
        score: rankInfo ? rankInfo.score : null,
      }
    })
    return {
      ok: true,
      generatedAt: Date.now(),
      context: {
        ticketId: ticket ? ticket.ticketId : null,
        ...context,
        primaryTopicId,
        limit,
        rankedCount: ranked.length,
      },
      rows,
    }
  }

  /**
   * Read-only projection for the board UI. Session metadata turns a ticket's
   * executor into a lane label, while the ticket keeps its own timestamps so
   * the client can derive a quantile pseudo-time axis without a second call.
   * A missing or archived session only downgrades its lane; it never throws.
   */
  async boardData(options: Record<string, any> = {}) {
    const includeSearch = options.search !== false
    const searchOnly = options.searchOnly === true
    const limit = Math.max(1, Math.min(200, Number.isSafeInteger(options.limit) ? options.limit : 60))
    const before = Number.isFinite(options.before) ? options.before : null
    const items = await this.listSessionsCached()
    const sessions = new Map<string, any>(items.map(item => [String(item.sessionId), item]))
    const archived = this.archivedSessions()
    let workspaces = []
    try {
      workspaces = typeof this.ctx.workspaceRegistry.list === 'function' ? this.ctx.workspaceRegistry.list() : []
    } catch (error) {
      this.log('warn', 'could not read workspaces for the board: ' + String(error && error.message ? error.message : error))
    }
    const workspaceBySession = new Map()
    for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
      for (const sessionId of Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []) {
        workspaceBySession.set(String(sessionId), workspace)
      }
    }
    const projectKeyOf = cwd => {
      try { return cwd ? projectKey(cwd) : null } catch { return null }
    }
    const metaFor = ticketId => {
      try { return this.controller && this.controller.state ? this.controller.state.ticketMeta(ticketId) : null } catch { return null }
    }
    const identityCache = new Map()
    const executorIdentity = executorId => {
      const key = String(executorId || '')
      if (!identityCache.has(key)) identityCache.set(key, this.executorIdentity(executorId))
      return identityCache.get(key)
    }
    const lanes = new Map()
    const laneCache = new Map()
    const laneFor = executor => {
      const id = String(executor || '')
      if (laneCache.has(id)) return laneCache.get(id)
      const riaId = this.store.riaSessionId || ''
      let lane
      if (!id) lane = { id: 'unassigned', label: '未分配', kind: 'unassigned', projectKey: null }
      else if (id === riaId || id === 'self') lane = { id: 'ria', label: 'Ria · 管家', kind: 'ria', projectKey: null }
      else {
        const summary = sessions.get(id)
        const workspace = workspaceBySession.get(id)
        if (workspace) {
          lane = {
            id: 'workspace:' + workspace.id,
            label: workspace.title || basename(workspace.path || '') || id,
            kind: 'workspace',
            cwd: workspace.path || '',
            sessionId: id,
            projectKey: projectKeyOf(workspace.path),
          }
        } else {
          const cwd = summary && typeof summary.cwd === 'string' ? summary.cwd : ''
          if (cwd) lane = { id: 'path:' + cwd, label: basename(cwd) || cwd, kind: 'path', cwd, sessionId: id, projectKey: projectKeyOf(cwd) }
          else if (summary) lane = { id: 'session:' + id, label: sessionTitle(summary) || id, kind: 'session', sessionId: id, projectKey: null }
          else lane = { id: 'unassigned', label: '未分配', kind: 'unassigned', projectKey: null }
        }
      }
      laneCache.set(id, lane)
      return lane
    }

    // The board spans the hot store and the archive. A ticket in the hot store
    // wins over an older archive record; an archived ticket is normalised with
    // the same shape so the client needs no second code path.
    const byId = new Map()
    for (const record of this.tickets.historyRecords({ includeHistory: false })) {
      const ticket = normalizeTicket(record.ticket)
      if (!ticket.ticketId) continue
      const known = byId.get(ticket.ticketId)
      if (!known || (ticket.closedAt || 0) > (known.closedAt || 0)) byId.set(ticket.ticketId, ticket)
    }
    for (const ticket of this.tickets.tickets()) byId.set(ticket.ticketId, ticket)
    const all = [...byId.values()]
    if (searchOnly) {
      const hotTicketIds = new Set(this.tickets.tickets().map(ticket => ticket.ticketId))
      const boardLinks = this.store.links()
      const primaryByTicket = new Map()
      for (const link of boardLinks) {
        if (link.role === 'primary' && !primaryByTicket.has(link.ticketId)) primaryByTicket.set(link.ticketId, link.topicId)
      }
      const topicById = new Map<string, any>(this.store.topics().map(topic => [topic.topicId, topic]))
      const searchIndex = all.map(ticket => {
        const lane = laneFor(ticket.executor)
        const summary = sessions.get(String(ticket.executor || ''))
        const meta = metaFor(ticket.ticketId)
        const ticketCwd = meta && typeof meta.projectCwd === 'string' ? meta.projectCwd : ''
        const identity = executorIdentity(ticket.executor)
        const riaExecutor = lane.kind === 'ria'
        const isArchived = !hotTicketIds.has(ticket.ticketId)
        const pKey = normalizeProjectKey(projectKeyOf(ticketCwd)) || normalizeProjectKey(lane.projectKey)
        const pTitle = ticketCwd ? (basename(ticketCwd) || ticketCwd) : (lane.label || '')
        const groupKey = pKey ? 'project:' + pKey : lane.id
        const rawPrimaryId = primaryByTicket.get(ticket.ticketId) || null
        const primary = rawPrimaryId ? topicById.get(rawPrimaryId) : null
        const primaryId = primary && !primary.mergedInto ? primary.topicId : ''
        const topic = primaryId ? primary : null
        return {
          ticketId: ticket.ticketId,
          title: ticketListTitle(ticket.goal),
          status: ticket.status,
          createdAt: ticket.createdAt,
          updatedAt: ticket.updatedAt,
          closedAt: ticket.closedAt || null,
          executor: ticket.executor || 'self',
          executorId: ticket.executor || 'self',
          executorTitle: riaExecutor ? 'Ria' : (sessionTitle(summary) || ''),
          executorCwd: (summary && typeof summary.cwd === 'string' ? summary.cwd : lane.cwd) || '',
          executorArchived: archived.has(String(ticket.executor || '')),
          executorMissing: !summary && !riaExecutor,
          executorTags: identity.tags,
          routingTags: mergeTags(meta && meta.routingTags),
          projectKey: pKey,
          archived: isArchived,
          archivedAt: isArchived
            ? (Number.isFinite(ticket.archivedAt) ? ticket.archivedAt : (ticket.closedAt || null))
            : null,
          laneId: lane.id,
          laneLabel: lane.label,
          primaryTopicId: primaryId,
          projectId: groupKey,
          projectTitle: pTitle,
          topicId: topic ? topic.topicId : ('unclassified:' + groupKey),
          topicTitle: topic ? topic.title : '未分类',
          topicBrief: topic ? (topic.brief || '') : '',
          unclassified: !topic,
        }
      }).sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
      return { ok: true, generatedAt: Date.now(), searchIndex }
    }
    const ordered = all.sort((left, right) => (left.createdAt || 0) - (right.createdAt || 0))
    const filtered = before === null ? ordered : ordered.filter(ticket => (ticket.createdAt || 0) < before)
    const startIndex = Math.max(0, filtered.length - limit)
    const page = filtered.slice(startIndex)
    const hasMore = startIndex > 0
    const nextBefore = hasMore && page.length ? (page[0].createdAt || 0) : null

    for (const ticket of page) {
      const lane = laneFor(ticket.executor)
      if (!lanes.has(lane.id)) lanes.set(lane.id, { ...lane, active: 0, total: 0, lastActivityAt: 0 })
      const laneEntry = lanes.get(lane.id)
      laneEntry.total += 1
      if (ACTIVE_STATUSES.includes(ticket.status)) laneEntry.active += 1
      laneEntry.lastActivityAt = Math.max(laneEntry.lastActivityAt, ticket.updatedAt || ticket.createdAt || 0)
    }
    // Snapshot the hot ids once: asking the store per ticket turned this
    // projection into O(n^2) on a large board.
    const hotTicketIds = new Set(this.tickets.tickets().map(ticket => ticket.ticketId))
    // One links snapshot for the whole board. Calling primaryTopicFor() per
    // ticket rebuilt the link array every time (O(tickets * links)).
    const boardLinks = this.store.links()
    const primaryByTicket = new Map()
    for (const link of boardLinks) {
      if (link.role === 'primary' && !primaryByTicket.has(link.ticketId)) primaryByTicket.set(link.ticketId, link.topicId)
    }
    const ticketView = ticket => {
      const lane = laneFor(ticket.executor)
      const summary = sessions.get(String(ticket.executor || ''))
      const meta = metaFor(ticket.ticketId)
      const ticketCwd = meta && typeof meta.projectCwd === 'string' ? meta.projectCwd : ''
      const identity = executorIdentity(ticket.executor)
      // self and Ria share a lane; the card needs Ria's display name even
      // when the summary is unavailable.
      const riaExecutor = lane.kind === 'ria'
      const isArchived = !hotTicketIds.has(ticket.ticketId)
      const reviewInfo = this.ticketReviewInfo(ticket, meta)
      return {
        ticketId: ticket.ticketId,
        // The list ships a one-line title instead of the markdown goal, the
        // acceptance table and the checklist: GET /tickets/:id returns the full
        // ticket when the dialog opens.
        title: ticketListTitle(ticket.goal),
        noWorkOrder: ticket.noWorkOrder === true,
        status: ticket.status,
        waitingOn: ticket.waitingOn,
        // blocked(background) is not a human blocker: the board shows it as work
        // in progress instead of the usual "waiting" wording.
        waitingOnLabel: ticket.waitingOn === 'background' ? '运行中' : null,
        dependsOn: Array.isArray(ticket.dependsOn) ? [...ticket.dependsOn] : [],
        follows: Array.isArray(ticket.follows) ? [...ticket.follows] : [],
        // One short badge ("3/8"), never the checklist/progress detail.
        progressText: checklistProgress(ticket.checklist).text,
        executor: ticket.executor || 'self',
        executorId: ticket.executor || 'self',
        executorTitle: riaExecutor ? 'Ria' : (sessionTitle(summary) || ''),
        executorCwd: (summary && typeof summary.cwd === 'string' ? summary.cwd : lane.cwd) || '',
        executorArchived: archived.has(String(ticket.executor || '')),
        executorMissing: !summary && !riaExecutor,
        executorTags: identity.tags,
        executorRoleNote: identity.roleNote,
        routingTags: mergeTags(meta && meta.routingTags),
        projectKey: normalizeProjectKey(projectKeyOf(ticketCwd)) || normalizeProjectKey(lane.projectKey),
        projectCwd: ticketCwd,
        projectTitle: ticketCwd ? (basename(ticketCwd) || ticketCwd) : (lane.label || ''),
        archived: isArchived,
        archivedAt: isArchived
          ? (Number.isFinite(ticket.archivedAt) ? ticket.archivedAt : (ticket.closedAt || null))
          : null,
        reviewedAt: reviewInfo.reviewedAt,
        reviewedRevision: reviewInfo.reviewedRevision,
        needsReview: reviewInfo.needsReview,
        reviewed: reviewInfo.reviewed,
        laneId: lane.id,
        laneLabel: lane.label,
        primaryTopicId: primaryByTicket.get(ticket.ticketId) || null,
        createdAt: ticket.createdAt,
        updatedAt: ticket.updatedAt,
        closedAt: ticket.closedAt || null,
      }
    }
    const allViews = all.map(ticketView)
    const tickets = page.map(ticketView)
    // Topics are the board's primary grouping. A ticket belongs to exactly one
    // topic card: its primary link. Related links stay visible on the topic
    // page but do not duplicate the ticket across cards. Tickets without a
    // primary link form one synthetic unclassified topic per project.
    const allViewByTicket = new Map(allViews.map(view => [view.ticketId, view]))
    const topicById = new Map<string, any>(this.store.topics().map(topic => [topic.topicId, topic]))
    const linkedPrimary = new Map()
    for (const link of boardLinks) {
      if (link.role !== 'primary') continue
      const topic = topicById.get(link.topicId)
      if (!topic || topic.mergedInto) continue
      const view = allViewByTicket.get(link.ticketId)
      if (!view) continue
      if (!linkedPrimary.has(topic.topicId)) linkedPrimary.set(topic.topicId, [])
      linkedPrimary.get(topic.topicId).push(view)
    }
    const projectMap = new Map()
    // Group key priority: the ticket/topic projectKey; the executor lane's
    // cwd-derived projectKey is only a fallback for legacy tickets without one.
    const projectForGroup = (projectKeyValue, lane, extra: Record<string, any> = {}) => {
      const key = projectKeyValue ? 'project:' + projectKeyValue : lane.id
      if (!projectMap.has(key)) {
        projectMap.set(key, {
          projectId: key,
          id: key,
          projectKey: projectKeyValue || null,
          title: extra.title || lane.label,
          label: extra.label || extra.title || lane.label,
          kind: projectKeyValue ? 'project' : lane.kind,
          cwd: extra.cwd !== undefined ? extra.cwd : (lane.cwd || ''),
          sessionId: lane.sessionId || null,
          counts: { total: 0, active: 0, terminal: 0, blocked: 0, working: 0, topics: 0, topicsActive: 0, topicsBlocked: 0 },
          lastUpdatedAt: 0,
          topics: [],
        })
      }
      return projectMap.get(key)
    }
    const projectForLane = lane => projectForGroup(normalizeProjectKey(lane.projectKey), lane)
    const projectForView = view => {
      const lane = laneFor(view.executor)
      return projectForGroup(normalizeProjectKey(view.projectKey), lane, {
        title: view.projectTitle || lane.label,
        cwd: view.projectCwd || lane.cwd || '',
      })
    }
    const groupKeyForView = view => view.projectKey ? 'project:' + view.projectKey : laneFor(view.executor).id
    for (const view of allViews) {
      const project = projectForView(view)
      project.counts.total += 1
      if (ACTIVE_STATUSES.includes(view.status)) project.counts.active += 1
      if (TERMINAL_STATUSES.includes(view.status)) project.counts.terminal += 1
      if (view.status === 'blocked') project.counts.blocked += 1
      if (view.status === 'working') project.counts.working += 1
      project.lastUpdatedAt = Math.max(project.lastUpdatedAt, view.updatedAt || view.createdAt || 0)
    }
    projectForLane({ id: 'unassigned', label: '未分配', kind: 'unassigned' })

    const topicCard = (topic, views) => {
      const pending = views
        .filter(view => !TERMINAL_STATUSES.includes(view.status) && view.status !== 'working')
        .sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
      const working = views
        .filter(view => view.status === 'working')
        .sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
      const counts: Record<string, any> = topicProgressCounts(views)
      const unreviewed = views
        .filter(view => view.needsReview)
        .sort((left, right) => (Number(right.closedAt || right.updatedAt || 0) - Number(left.closedAt || left.updatedAt || 0))
          || String(left.ticketId || '').localeCompare(String(right.ticketId || '')))
      const reviewedCount = views.filter(view => TERMINAL_STATUSES.includes(view.status) && !view.needsReview).length
      counts.unreviewed = unreviewed.length
      counts.reviewed = reviewedCount
      const completed = selectRecentCompleted(
        views.filter(view => TERMINAL_STATUSES.includes(view.status)),
        Number.isFinite(options.now) ? options.now : Date.now(),
      )
      const summary = topicSummaryInfo(topic, views)
      let lastUpdatedAt = topic.updatedAt || topic.createdAt || 0
      for (const view of views) {
        lastUpdatedAt = Math.max(lastUpdatedAt, view.updatedAt || view.createdAt || 0)
      }
      const laneCounts = new Map()
      for (const view of views) {
        const lane = laneFor(view.executor)
        const entry = laneCounts.get(lane.id) || { lane, count: 0, lastUpdatedAt: 0 }
        entry.count += 1
        entry.lastUpdatedAt = Math.max(entry.lastUpdatedAt, view.updatedAt || 0)
        laneCounts.set(lane.id, entry)
      }
      const projectLane = [...laneCounts.values()].sort((left, right) => {
        if (right.count !== left.count) return right.count - left.count
        if (right.lastUpdatedAt !== left.lastUpdatedAt) return right.lastUpdatedAt - left.lastUpdatedAt
        return String(left.lane.label).localeCompare(String(right.lane.label), 'zh-Hans-CN')
      })[0]
      const topicKeyFromViews = views.map(view => normalizeProjectKey(view.projectKey)).find(Boolean) || null
      const topicKey = normalizeProjectKey(topic.projectKey) || topicKeyFromViews
      let project
      if (topicKey) {
        const anchor = views.find(view => normalizeProjectKey(view.projectKey) === topicKey)
        const anchorLane = anchor ? laneFor(anchor.executor) : { id: 'unassigned', label: topicKey, kind: 'project', cwd: '' }
        project = projectForGroup(topicKey, anchorLane, {
          title: anchor ? (anchor.projectTitle || topicKey) : topicKey,
          cwd: anchor ? (anchor.projectCwd || '') : '',
        })
      } else {
        project = projectForLane(projectLane ? projectLane.lane : { id: 'unassigned', label: '未分配', kind: 'unassigned' })
      }
      return {
        topicId: topic.topicId,
        projectKey: normalizeProjectKey(topic.projectKey),
        title: topic.title,
        tags: normalizeTopicTags(topic.tags),
        brief: summary.text,
        summaryAuto: summary.auto,
        archived: Boolean(topic.archivedAt),
        unclassified: Boolean(topic.unclassified),
        projectId: project.projectId,
        projectTitle: project.title,
        counts,
        lastUpdatedAt,
        tickets: pending.slice(0, BOARD_TOPIC_GROUP_LIMIT),
        working: working.slice(0, BOARD_TOPIC_GROUP_LIMIT),
        unreviewed: unreviewed.slice(0, BOARD_TOPIC_GROUP_LIMIT),
        reviewedCount,
        done: counts.done,
        groupLimit: BOARD_TOPIC_GROUP_LIMIT,
        completed,
        ...(options.includeAllTicketIds ? { allTicketIds: views.map(view => view.ticketId) } : {}),
      }
    }

    for (const [topicId, views] of linkedPrimary) {
      const topic = topicById.get(topicId)
      if (!topic) continue
      const card = topicCard(topic, views)
      projectMap.get(card.projectId).topics.push(card)
    }
    const noPrimary = allViews.filter(view => {
      const topicId = view.primaryTopicId
      if (!topicId) return true
      const topic = topicById.get(topicId)
      return !topic || Boolean(topic.mergedInto)
    })
    const unclassifiedByProject = new Map()
    for (const view of noPrimary) {
      const key = groupKeyForView(view)
      if (!unclassifiedByProject.has(key)) unclassifiedByProject.set(key, [])
      unclassifiedByProject.get(key).push(view)
    }
    for (const [groupKey, views] of unclassifiedByProject) {
      const project = projectForView(views[0])
      const card = topicCard({ topicId: null, title: '未分类', brief: '', tags: [], unclassified: true, updatedAt: 0, createdAt: 0 }, views)
      card.topicId = 'unclassified:' + groupKey
      project.topics.push(card)
    }
    for (const project of projectMap.values()) {
      project.topics.sort((left, right) => (right.lastUpdatedAt || 0) - (left.lastUpdatedAt || 0))
      project.counts.topics = project.topics.length
      project.counts.total = project.topics.reduce((sum, topic) => sum + Number((topic.counts && topic.counts.total) || 0), 0)
      project.counts.topicsActive = project.topics.filter(topic => Number((topic.counts && topic.counts.working) || 0) > 0).length
      project.counts.topicsBlocked = project.topics.filter(topic => Number((topic.counts && topic.counts.blocked) || 0) > 0).length
      project.counts.unreviewed = project.topics.reduce((sum, topic) => sum + Number((topic.counts && topic.counts.unreviewed) || 0), 0)
      project.counts.reviewed = project.topics.reduce((sum, topic) => sum + Number((topic.counts && topic.counts.reviewed) || 0), 0)
    }
    const projects = [...projectMap.values()]
      .filter(project => project.topics.length > 0)
      .sort((left, right) => {
        if (right.counts.active !== left.counts.active) return right.counts.active - left.counts.active
        if (right.lastUpdatedAt !== left.lastUpdatedAt) return right.lastUpdatedAt - left.lastUpdatedAt
        return String(left.title).localeCompare(String(right.title), 'zh-Hans-CN')
      })
    const laneList = [...lanes.values()].sort((left, right) => {
      if (right.active !== left.active) return right.active - left.active
      if (right.lastActivityAt !== left.lastActivityAt) return right.lastActivityAt - left.lastActivityAt
      return String(left.label).localeCompare(String(right.label), 'zh-Hans-CN')
    })
    const counts = {
      total: ordered.length,
      active: ordered.filter(ticket => ACTIVE_STATUSES.includes(ticket.status)).length,
      terminal: ordered.filter(ticket => TERMINAL_STATUSES.includes(ticket.status)).length,
      blocked: ordered.filter(ticket => ticket.status === 'blocked').length,
      working: ordered.filter(ticket => ticket.status === 'working').length,
      projects: projects.length,
      topics: projects.reduce((sum, project) => sum + project.counts.topics, 0),
      topicsActive: projects.reduce((sum, project) => sum + project.counts.topicsActive, 0),
      topicsBlocked: projects.reduce((sum, project) => sum + project.counts.topicsBlocked, 0),
    }
    // The board cards only carry the first few tickets per section, so the
    // client cannot search completed tickets or the seventh pending ticket.
    // This compact index is a read-only projection of every ticket; it is not
    // rendered as a card and does not change page.tickets.
    const cardByTopicId = new Map()
    for (const project of projects) {
      for (const card of project.topics) cardByTopicId.set(card.topicId, card)
    }
    const searchIndex = includeSearch
      ? allViews.map(view => {
      const lane = laneFor(view.executor)
      const primary = view.primaryTopicId ? topicById.get(view.primaryTopicId) : null
      const primaryId = primary && !primary.mergedInto ? primary.topicId : ''
      const groupKey = groupKeyForView(view)
      const card = cardByTopicId.get(primaryId || ('unclassified:' + groupKey))
      // Search results need text and identity only. The old index duplicated
      // every full ticket (goal/acceptance/checklist) for the whole archive.
      return {
        ticketId: view.ticketId,
        title: view.title,
        status: view.status,
        createdAt: view.createdAt,
        updatedAt: view.updatedAt,
        closedAt: view.closedAt,
        executor: view.executor,
        executorId: view.executorId,
        executorTitle: view.executorTitle,
        executorCwd: view.executorCwd,
        executorArchived: view.executorArchived,
        executorMissing: view.executorMissing,
        executorTags: view.executorTags,
        routingTags: view.routingTags,
        projectKey: view.projectKey,
        archived: view.archived,
        archivedAt: view.archivedAt,
        laneId: lane.id,
        laneLabel: lane.label,
        primaryTopicId: primaryId,
        projectId: card ? card.projectId : groupKey,
        projectTitle: card ? card.projectTitle : projectForView(view).title,
        topicId: card ? card.topicId : '',
        topicTitle: card ? card.title : '未分类',
        topicBrief: card ? card.brief : '',
        unclassified: card ? Boolean(card.unclassified) : true,
      }
    }).sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
      : []
    return {
      ok: true,
      generatedAt: Date.now(),
      riaSessionId: this.store.riaSessionId || null,
      counts,
      page: {
        limit,
        before,
        returned: tickets.length,
        total: ordered.length,
        hasMore,
        nextBefore,
      },
      lanes: laneList,
      projects,
      tickets,
      searchIndex,
    }
  }
  /**
   * Everything a topic page needs: all linked tickets (including completed and
   * related links), newest first, plus dependency edges. Cross-topic
   * dependencies carry the other topic's title so the UI can point at it.
   */
  async boardTopic(topicId, options: Record<string, any> = {}) {
    const raw = String(topicId || '')
    if (!raw) return { ok: false, code: 'topic_missing', message: 'topicId is required' }
    const unclassified = raw.startsWith('unclassified:')
    const topic = unclassified
      ? { topicId: raw, title: '未分类', brief: '', tags: [], unclassified: true, archived: false }
      : this.store.topic(raw)
    if (!topic) return { ok: false, code: 'topic_missing', message: 'topic not found: ' + raw }
    const items = await this.listSessions()
    const sessions = new Map<string, any>(items.map(item => [String(item.sessionId), item]))
    const archived = this.archivedSessions()
    const byId = this.boardTicketMap()
    const hotTicketIds = new Set(this.tickets.tickets().map(ticket => ticket.ticketId))
    const topicById = new Map<string, any>(this.store.topics().map(item => [item.topicId, item]))
    const primaryByTicket = new Map()
    const roleByTicket = new Map()
    for (const link of this.store.links()) {
      if (link.role === 'primary' && !primaryByTicket.has(link.ticketId)) primaryByTicket.set(link.ticketId, link.topicId)
      if (!unclassified && link.topicId === topic.topicId) roleByTicket.set(link.ticketId, link.role)
    }
    const chosen = []
    if (unclassified) {
      const targetGroupKey = raw.slice('unclassified:'.length)
      const board = targetGroupKey ? await this.boardData({ limit: 1, search: false, includeAllTicketIds: true }) : null
      const matchedProject = board && Array.isArray(board.projects)
        ? board.projects.find(project => (project.projectId || project.id) === targetGroupKey)
        : null
      const unclassifiedCard = matchedProject && Array.isArray(matchedProject.topics)
        ? matchedProject.topics.find(card => card.topicId === raw)
        : null
      if (unclassifiedCard && Array.isArray(unclassifiedCard.allTicketIds)) {
        for (const id of unclassifiedCard.allTicketIds) {
          const ticket = byId.get(id)
          if (ticket) chosen.push(ticket)
        }
      } else {
        for (const ticket of byId.values()) {
          if (this.isUnclassifiedTicket(ticket.ticketId, primaryByTicket, topicById)) chosen.push(ticket)
        }
      }
    } else {
      for (const ticket of byId.values()) {
        if (roleByTicket.has(ticket.ticketId)) chosen.push(ticket)
      }
    }
    const ids = new Set(chosen.map(ticket => ticket.ticketId))
    const topicLabel = id => {
      const linked = primaryByTicket.get(id) || null
      const found = linked ? topicById.get(linked) : undefined
      return found && !found.mergedInto
        ? { topicId: found.topicId, topicTitle: found.title, topicUnclassified: false }
        : { topicId: null, topicTitle: '未分类', topicUnclassified: true }
    }
    const view = ticket => {
      const riaId = this.store.riaSessionId || ''
      const executor = ticket.executor || 'self'
      const riaExecutor = executor === 'self' || (riaId && executor === riaId)
      const summary = sessions.get(String(executor))
      const isArchived = !hotTicketIds.has(ticket.ticketId)
      const reviewInfo = this.ticketReviewInfo(ticket)
      return {
        ticketId: ticket.ticketId,
        title: ticketListTitle(ticket.goal),
        noWorkOrder: ticket.noWorkOrder === true,
        status: ticket.status,
        role: roleByTicket.get(ticket.ticketId) || 'primary',
        waitingOn: ticket.waitingOn,
        dependsOn: Array.isArray(ticket.dependsOn) ? [...ticket.dependsOn] : [],
        follows: Array.isArray(ticket.follows) ? [...ticket.follows] : [],
        progressText: checklistProgress(ticket.checklist).text,
        executor,
        executorId: executor,
        executorTitle: riaExecutor ? 'Ria' : (sessionTitle(summary) || ''),
        executorArchived: archived.has(String(executor)),
        executorMissing: !summary && !riaExecutor,
        archived: isArchived,
        archivedAt: isArchived
          ? (Number.isFinite(ticket.archivedAt) ? ticket.archivedAt : (ticket.closedAt || null))
          : null,
        reviewedAt: reviewInfo.reviewedAt,
        reviewedRevision: reviewInfo.reviewedRevision,
        needsReview: reviewInfo.needsReview,
        reviewed: reviewInfo.reviewed,
        primaryTopicId: primaryByTicket.get(ticket.ticketId) || null,
        createdAt: ticket.createdAt,
        updatedAt: ticket.updatedAt,
        closedAt: ticket.closedAt || null,
      }
    }
    const allTickets = chosen
      .sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
      .map(view)
    // The topic dialog keeps its original "all completed" behavior. The 24h/3
    // window is a board-card-only policy, applied in topicCard/boardData.
    const tickets = allTickets
    const inside = []
    const outside = []
    for (const ticket of allTickets) {
      for (const dependency of ticket.dependsOn) {
        if (ids.has(dependency)) {
          inside.push({ from: dependency, to: ticket.ticketId, kind: 'depends' })
          continue
        }
        const other = topicLabel(dependency)
        if (other.topicId === topic.topicId) continue
        outside.push({ ticketId: ticket.ticketId, dependsOn: dependency, kind: 'depends', ...other })
      }
      for (const followed of ticket.follows) {
        if (ids.has(followed)) {
          inside.push({ from: followed, to: ticket.ticketId, kind: 'follows' })
          continue
        }
        const other = topicLabel(followed)
        if (other.topicId === topic.topicId) continue
        outside.push({ ticketId: ticket.ticketId, follows: followed, kind: 'follows', ...other })
      }
    }
    const counts = { total: allTickets.length, open: 0, working: 0, blocked: 0, done: 0, unreviewed: 0, reviewed: 0 }
    for (const ticket of allTickets) {
      if (ticket.status === 'working') counts.working += 1
      else if (ticket.status === 'blocked') {
        counts.blocked += 1
        counts.open += 1
      } else if (TERMINAL_STATUSES.includes(ticket.status)) {
        counts.done += 1
        if (ticket.needsReview) counts.unreviewed += 1
        else counts.reviewed += 1
      } else counts.open += 1
    }
    return { ok: true, topic, counts, tickets, edges: { inside, outside } }
  }

  async isExecutor(sessionId) {
    const id = String(sessionId)
    if (id === this.store.riaSessionId) return false
    const items = await this.listSessions()
    const summary = items.find(item => String(item.sessionId) === id)
    if (!summary) return false
    if (summary.origin === 'subagent') return false
    return true
  }

  /**
   * The registry-global archive set, as the Workspace registry keeps it.
   *
   * DSH exposes the same set through `ctx.workspaceRegistry.archivedSessionIds`
   * (dsh-workspace/lib/index.js, the getter over the durable
   * `archivedSessionIds` state). That getter is authoritative for us because
   * the archived-session gate in the Session controller
   * (dsh-api-session-controller/lib/index.js: ArchivedSessionGate, registered
   * via ctx.plugin) reads exactly this list on every `agent/pre-step` and
   * rejects the step for an archived Session, which the loop ends as
   * `blocked` without a request. Session listing does not filter archived
   * sessions, so `sessionController.list` alone cannot tell us.
   *
   * @returns {Set<string>} archived session ids, or an empty set when the
   *   registry does not expose the getter (older host).
   */
  archivedSessions() {
    try {
      const ids = this.ctx.workspaceRegistry && this.ctx.workspaceRegistry.archivedSessionIds
      if (!Array.isArray(ids)) return new Set()
      return new Set(ids.map(String))
    } catch (error) {
      this.log('warn', 'could not read archived sessions: ' + String(error && error.message ? error.message : error))
      return new Set()
    }
  }

  /**
   * Why a executor cannot run in its recorded working directory, or null when
   * the directory exists and is enterable.
   *
   * Mirrors the host check that produces
   * `working-directory: directory does not exist: "<cwd>"` in
   * dsh-working-directory/lib/index.js (WorkingDirectoryService.directory:
   * resolve, then stat, then require type === 'directory'). A Session whose
   * cwd is gone starts its turn, fails on the first step, and dies before
   * reading the message, so this must be rejected before delivery.
   *
   * @param {unknown} cwd recorded working directory from the session summary.
   * @returns {string | null} a Chinese reason, or null when usable.
   */
  workspaceProblem(cwd) {
    if (typeof cwd !== 'string' || !cwd.trim()) return '会话摘要里没有工作目录（cwd），无法确认它还能运行'
    let info
    try {
      info = statSync(cwd)
    } catch (error) {
      const code = error && error.code ? ' (' + error.code + ')' : ''
      return '工作目录不存在：' + cwd + code
    }
    if (!info.isDirectory()) return '工作目录不是目录：' + cwd
    try {
      accessSync(cwd, fsConstants.R_OK | fsConstants.X_OK)
    } catch (error) {
      const code = error && error.code ? ' (' + error.code + ')' : ''
      return '工作目录不可进入（缺少读/执行权限）：' + cwd + code
    }
    return null
  }

  /**
   * One compact view of everything Ria needs the user to decide. Legacy
   * blocked tickets without structured attention are included; their
   * blockedReason is the question.
   */
}

export function installBoardMethods(targetClass) {
  for (const name of Object.getOwnPropertyNames(BoardMethods.prototype)) {
    if (name === 'constructor') continue
    Object.defineProperty(targetClass.prototype, name, Object.getOwnPropertyDescriptor(BoardMethods.prototype, name))
  }
}
