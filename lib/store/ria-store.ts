// Durable store for Ria tickets, topics, links, grants, deliveries, and settings.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ACTIVE_STATUSES, FEEDBACK_BODY_LIMIT, FEEDBACK_DEDUPE_MS, MAX_CHILDREN, MAX_RECOVERY_ATTEMPTS as TICKET_MAX_RECOVERY_ATTEMPTS, TICKET_STATUSES, TERMINAL_STATUSES, WAITING_ON_BY_STATUS, applyDependencyState, assessDependencies, assertTicketInvariants, canTransition, checklistCloseCheck, checklistPendingSummary, checklistProgress, isTerminal, normalizeAttention, normalizeChecklist, normalizeTicket, normalizeTicketFailures, transitionError, validateDependencyInput, validateFollowsInput } from '../tickets.ts'
import { TOPIC_BRIEF_LIMIT, TOPIC_TITLE_LIMIT, linkTopic as linkTopicIn, linksForTicket, mergeTopicLinks, newTopicId, normalizeLinks, normalizeProjectKey, normalizeTopic, normalizeTopicTags, normalizeTopics, primaryTopicForTicket, topicProgressCounts, topicSummaryInfo, unlinkTopic as unlinkTopicIn } from '../topics.ts'
import { normalizeWechatClawFileOptions } from '../channels/wechat-claw-file.ts'
import { normalizeCognitionSettings } from '../roles/cognition.ts'
// Canonical text extraction for message content (previously a lib/index.js local).
import { textOfContent } from '../reflection.ts'
import { DEFAULT_ESCALATION_POLICY, normalizeEscalationPolicy } from '../core/risk.ts'
import { ensureDir, writeAtomic } from '../shared/fs.ts'
import { clip } from '../shared/text.ts'
import { archiveLegacyTicketsLog } from '../state/legacy-tickets-log.ts'
import { RIA_CONTROL_KEYS } from '../state/control-migration.ts'
import { WECHAT_CLAW_IMAGE_FIXED, normalizeAdvisorMaxTokens, normalizeAdvisorTimeoutMs, normalizeApprovalAutoAllow, normalizeReflectionSettings, normalizeRelaySettings, normalizeStyleSettings, voicePrompt } from '../settings/normalize.ts'

const DISPATCH_NOTE_HISTORY = 100
const RECENT_EXECUTOR_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const TICKET_ARCHIVE_WINDOW_MS = 24 * 60 * 60 * 1000
const TICKET_ARCHIVE_KEEP = 50
const TICKET_ARCHIVE_BATCH = 200
const TICKET_HISTORY_LIMIT = 50

const now = () => Date.now()
const newId = prefix => prefix + now().toString(36) + '_' + randomUUID().replace(/-/g, '').slice(0, 10)

// Projection used by the queue/history views. It was a module-level helper in
// lib/index.js before the store was extracted (743c819) and was never exported,
// so the store keeps its own copy rather than importing from a consumer.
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
const asString = value => typeof value === 'string' ? value.trim() : ''
const clipText = (value, limit) => clip(String(value || '').trim(), limit)

function readText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return ''
    throw error
  }
}

export class RiaStore {
  declare stateDir: any;
  declare file: any;
  declare runtime: any;
  declare storage: any;
  declare data: any;
  declare onControlSaved: any;
  declare onStateSaved: any;
  declare onTicketsCommitted: any;
  declare afterCommit: any;
  declare onQueueEvent: any;
  declare onRouterEvent: any;
  declare onTicketTransition: any;
  constructor(stateDir, options: Record<string, any> = {}) {
    this.stateDir = stateDir
    this.file = join(stateDir, 'ria.json')
    // storage=sqlite keeps the DB authoritative; the JSON file is only a mirror.
    this.runtime = options.runtime || null
    this.storage = this.runtime ? 'sqlite' : 'json'
    this.data = {
      schemaVersion: 5,
      version: 5,
      chatSessionId: undefined,
      riaSessionId: undefined,
      riaPreset: undefined,
      createdAt: undefined,
      tickets: [],
      topics: [],
      links: [],
      ticketFeedback: [],
      deliveries: [],
      grants: [],
      recentExecutors: {},
      // Epoch ms of the newest real human message on any channel (web, WeChat,
      // Claw or QQ). Channel resumes use it as the replay anchor.
      lastHumanMessageAt: 0,
      settings: {
        progressCards: false,
        wechatAutoPause: true,
        contextAssist: false,
        approvalAutomation: true,
        // state keeps its own whitelist; legacy approvalAutomation stays untouched.
        approvalAutoAllow: normalizeApprovalAutoAllow(undefined),
        // Block direct user messages to Advisor/Executor sessions; they only accept Ria prompts.
        blockDirectUserMessages: true,
        // Per-request escalation policy for state: strict | auto-low | auto-low-medium.
        escalationPolicy: DEFAULT_ESCALATION_POLICY,
        wechatClawImage: { inbound: true, outbound: true },
        // Advisor call budget; editable at runtime through POST /api/settings.
        advisorTimeoutMs: normalizeAdvisorTimeoutMs(undefined),
        advisorMaxTokens: normalizeAdvisorMaxTokens(undefined),
        reflection: normalizeReflectionSettings(undefined),
        style: normalizeStyleSettings(undefined),
        relay: normalizeRelaySettings(undefined),
        chatDebugTools: { enabled: false },
      },
    }
    this.load()
    if (this.runtime) {
      this.hydrateFromSqlite()
      this.runtime.attachStore(this)
    }
  }

  hydrateFromSqlite() {
    const raw = this.runtime.hotTickets()
    // Normalize known fields without discarding extension fields or rewriting
    // committed append-only history. Hydration changes are committed, not just
    // blessed by adopting the normalized in-memory signature.
    const tickets = raw.map(item => {
      const normalized = normalizeTicket(item)
      return normalized ? { ...item, ...normalized, history: item.history || [] } : null
    }).filter(Boolean)
    this.runtime.adopt(raw)
    this.runtime.persist(tickets)
    this.data.tickets = tickets
    const sqlFeedback = this.runtime.ticketFeedback()
    if (sqlFeedback.length) {
      this.data.ticketFeedback = sqlFeedback
    } else if (this.data.ticketFeedback.length) {
      this.runtime.seedTicketFeedback(this.data.ticketFeedback)
    }
  }

  load() {
    ensureDir(this.stateDir)
    const raw = readText(this.file)
    let data: Record<string, any> = {}
    if (raw.trim()) {
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = { ...parsed }
      } catch { /* keep the source file for inspection */ }
    }
    // state.json is the control-plane authority (and the only source for the
    // Chat session id). ria.json remains a one-version compatibility copy for
    // other fields, but it is optional.
    try {
      const stateData = JSON.parse(readText(join(this.stateDir, 'state.json')))
      if (stateData && typeof stateData === 'object' && !Array.isArray(stateData)) {
        for (const key of RIA_CONTROL_KEYS) if (Object.hasOwn(stateData, key)) data[key] = stateData[key]
        if (typeof stateData.chatSessionId === 'string') data.chatSessionId = stateData.chatSessionId
      }
    } catch { /* no state.json yet */ }
    try {
      this.data.schemaVersion = 5
      this.data.version = 5
      this.data.chatSessionId = typeof data.chatSessionId === 'string' ? data.chatSessionId : undefined
      // The legacy ria.json copy is not a second authority: derive the Ria
      // session id from chatSessionId exactly once.
      this.data.riaSessionId = this.data.chatSessionId
      this.data.riaPreset = typeof data.riaPreset === 'string' ? data.riaPreset : undefined
      this.data.createdAt = Number.isFinite(data.createdAt) ? data.createdAt : undefined
      this.data.tickets = Array.isArray(data.tickets)
        ? data.tickets.map(item => normalizeTicket(item)).filter(Boolean)
        : []
      this.data.topics = normalizeTopics(data.topics)
      this.data.links = normalizeLinks(data.links)
      this.data.ticketFeedback = Array.isArray(data.ticketFeedback)
        ? data.ticketFeedback.filter(item => item && typeof item === 'object' && typeof item.feedbackId === 'string' && typeof item.kind === 'string')
        : []
      this.data.deliveries = Array.isArray(data.deliveries) ? data.deliveries.filter(item => item && typeof item.deliveryId === 'string') : []
      this.data.grants = Array.isArray(data.grants) ? data.grants.filter(item => item && typeof item.grantId === 'string') : []
      this.data.lastHumanMessageAt = Number.isFinite(data.lastHumanMessageAt) && data.lastHumanMessageAt > 0
        ? data.lastHumanMessageAt
        : 0
      const recent = data.recentExecutors && typeof data.recentExecutors === 'object' ? data.recentExecutors : {}
      this.data.recentExecutors = {}
      for (const [id, value] of Object.entries<any>(recent)) {
        if (!id || !value || typeof value !== 'object') continue
        const lastUsedAt = typeof value.lastUsedAt === 'number' && Number.isFinite(value.lastUsedAt) ? value.lastUsedAt : 0
        if (lastUsedAt <= 0) continue
        const record: Record<string, any> = { lastUsedAt }
        const lastTicketId = typeof value.lastTicketId === 'string' ? value.lastTicketId : (typeof value.lastTaskId === 'string' ? value.lastTaskId : '')
        if (lastTicketId) record.lastTicketId = lastTicketId
        this.data.recentExecutors[id] = record
      }
      const settings = data.settings && typeof data.settings === 'object' ? data.settings : {}
      this.data.settings.progressCards = typeof settings.progressCards === 'boolean' ? settings.progressCards : false
      this.data.settings.wechatAutoPause = typeof settings.wechatAutoPause === 'boolean' ? settings.wechatAutoPause : true
      this.data.settings.contextAssist = typeof settings.contextAssist === 'boolean' ? settings.contextAssist : false
      this.data.settings.approvalAutomation = typeof settings.approvalAutomation === 'boolean' ? settings.approvalAutomation : true
      this.data.settings.approvalAutoAllow = normalizeApprovalAutoAllow(settings.approvalAutoAllow)
      this.data.settings.blockDirectUserMessages = typeof settings.blockDirectUserMessages === 'boolean' ? settings.blockDirectUserMessages : true
      this.data.settings.escalationPolicy = normalizeEscalationPolicy(settings.escalationPolicy) || DEFAULT_ESCALATION_POLICY
      this.data.settings.wechatClawImage = { ...WECHAT_CLAW_IMAGE_FIXED }
      this.data.settings.reflection = normalizeReflectionSettings(settings.reflection)
      this.data.settings.style = normalizeStyleSettings(settings.style)
      this.data.settings.cognition = settings.cognition && typeof settings.cognition === 'object' && !Array.isArray(settings.cognition) ? { ...settings.cognition } : {}
      this.data.settings.relay = normalizeRelaySettings(settings.relay)
      // These were persisted by setSettings but never projected on load, so a
      // restart silently fell back to the defaults. Keep the same shape as the
      // write path; absent keys genuinely use the default.
      this.data.settings.advisorTimeoutMs = normalizeAdvisorTimeoutMs(settings.advisorTimeoutMs)
      this.data.settings.advisorMaxTokens = normalizeAdvisorMaxTokens(settings.advisorMaxTokens)
      this.data.settings.chatDebugTools = { enabled: settings.chatDebugTools && settings.chatDebugTools.enabled === true }
    } catch {
      // A corrupt state file must not stop DSH from starting. Keep the file for inspection.
    }
  }

  save() {
    if (this.runtime) {
      // The DB row is written inside the caller's writer transaction; control
      // state is written synchronously after COMMIT, never by a timer.
      this.runtime.stageStoreSave()
      this.postCommit(() => {
        if (typeof this.onControlSaved === 'function') this.onControlSaved()
        if (typeof this.onStateSaved === 'function') this.onStateSaved()
        else this.notifyTicketsCommitted()
      }, 'sqlite.saved')
      return
    }
    // Legacy JSON mode only (offline migration/tests). A live storage=sqlite
    // runtime returns above and never writes ria.json.
    writeAtomic(this.file, JSON.stringify(this.data, null, 2) + '\n')
    if (typeof this.onStateSaved === 'function') this.onStateSaved()
    else this.notifyTicketsCommitted()
  }

  notifyTicketsCommitted() {
    try { if (typeof this.onTicketsCommitted === 'function') this.onTicketsCommitted() } catch { /* notification is best effort */ }
  }

  postCommit(callback, key?) {
    const notify = () => {
      if (typeof this.afterCommit === 'function') this.afterCommit(callback, key)
      else callback()
    }
    if (this.runtime) this.runtime.afterCommit(notify, key)
    else notify()
  }

  get riaSessionId() { return this.data.riaSessionId }
  get chatSessionId() { return this.data.chatSessionId }
  get riaPreset() { return this.data.riaPreset }
  get lastHumanMessageAt() { return this.data.lastHumanMessageAt || 0 }

  /**
   * Remember when a real user last spoke, whichever channel carried it.
   * Channels race with their own resume callbacks, so this is monotonic: an
   * older observation never moves the anchor backwards.
   */
  noteHumanMessage(at = Date.now()) {
    const value = Number.isFinite(at) && at > 0 ? at : Date.now()
    if (value <= (this.data.lastHumanMessageAt || 0)) return this.data.lastHumanMessageAt || 0
    this.data.lastHumanMessageAt = value
    this.save()
    return value
  }

  /**
   * One-time compatibility migration: legacy cognition.voice belongs to
   * settings.style. This is the only function allowed to reference the old key.
   * Idempotent: after the first run the key is gone.
   */
  migrateCognitionVoice() {
    const cognition = this.data.settings && this.data.settings.cognition
    if (!cognition || typeof cognition !== 'object' || !Object.hasOwn(cognition, 'voice')) return { changed: false, moved: false }
    const voice = typeof cognition.voice === 'string' ? cognition.voice.trim() : ''
    delete cognition.voice
    const style = this.data.settings.style || {}
    const styleHasValue = style.enabled === true && (String(style.custom || '').trim() || String(style.preset || '').trim())
    let moved = false
    if (!styleHasValue && voice) {
      this.data.settings.style = normalizeStyleSettings({ ...style, enabled: true, custom: voice })
      moved = true
    }
    if (!Object.keys(cognition).length) delete this.data.settings.cognition
    this.save()
    return { changed: true, moved }
  }

  settings() {
    const settings = {
      progressCards: this.data.settings.progressCards,
      wechatAutoPause: this.data.settings.wechatAutoPause,
      contextAssist: this.data.settings.contextAssist === true,
      approvalAutomation: this.data.settings.approvalAutomation,
      approvalAutoAllow: normalizeApprovalAutoAllow(this.data.settings.approvalAutoAllow),
      blockDirectUserMessages: this.data.settings.blockDirectUserMessages !== false,
      escalationPolicy: normalizeEscalationPolicy(this.data.settings.escalationPolicy) || DEFAULT_ESCALATION_POLICY,
      wechatClawImage: { ...WECHAT_CLAW_IMAGE_FIXED },
      advisorTimeoutMs: normalizeAdvisorTimeoutMs(this.data.settings.advisorTimeoutMs),
      advisorMaxTokens: normalizeAdvisorMaxTokens(this.data.settings.advisorMaxTokens),
      reflection: normalizeReflectionSettings(this.data.settings.reflection),
      style: normalizeStyleSettings(this.data.settings.style),
      relay: normalizeRelaySettings(this.data.settings.relay),
      // Debug tools for the Chat itself/Sage; off unless explicitly enabled.
      chatDebugTools: { enabled: this.data.settings.chatDebugTools && this.data.settings.chatDebugTools.enabled === true },
    }
    const cognition = normalizeCognitionSettings(this.data.settings.cognition)
    if (Object.keys(cognition).length) (settings as Record<string, any>).cognition = cognition
    return settings
  }

  reflectionSettings() {
    return this.settings().reflection
  }

  styleSettings() {
    return this.settings().style
  }

  /** Render the configured Voice section; controller prompt assembly uses it. */
  voicePrompt(value) {
    return voicePrompt(value)
  }

  setSettings(patch: Record<string, any> = {}) {
    if (typeof patch.wechatAutoPause === 'boolean') this.data.settings.wechatAutoPause = patch.wechatAutoPause
    if (typeof patch.contextAssist === 'boolean') this.data.settings.contextAssist = patch.contextAssist
    if (typeof patch.approvalAutomation === 'boolean') this.data.settings.approvalAutomation = patch.approvalAutomation
    if (patch.approvalAutoAllow && typeof patch.approvalAutoAllow === 'object' && !Array.isArray(patch.approvalAutoAllow)) {
      this.data.settings.approvalAutoAllow = normalizeApprovalAutoAllow({
        ...this.data.settings.approvalAutoAllow,
        ...patch.approvalAutoAllow,
      })
    }
    if (typeof patch.blockDirectUserMessages === 'boolean') this.data.settings.blockDirectUserMessages = patch.blockDirectUserMessages
    const escalationPolicy = normalizeEscalationPolicy(patch.escalationPolicy)
    if (escalationPolicy) this.data.settings.escalationPolicy = escalationPolicy
    // wechatClawImage is fixed on; the field is persisted for compatibility only.
    this.data.settings.wechatClawImage = { ...WECHAT_CLAW_IMAGE_FIXED }
    if (patch.reflection && typeof patch.reflection === 'object' && !Array.isArray(patch.reflection)) {
      this.data.settings.reflection = normalizeReflectionSettings({
        ...this.data.settings.reflection,
        ...patch.reflection,
      })
    }
    if (patch.chatDebugTools && typeof patch.chatDebugTools === 'object' && !Array.isArray(patch.chatDebugTools)) {
      this.data.settings.chatDebugTools = { enabled: patch.chatDebugTools.enabled === true }
    }
    if (patch.style && typeof patch.style === 'object' && !Array.isArray(patch.style)) {
      this.data.settings.style = normalizeStyleSettings({
        ...this.data.settings.style,
        ...patch.style,
      })
    }
    // Invalid numbers are not rejected here: the normalizer clamps them or keeps
    // the default, so a bad settings POST can never block the Advisor.
    if ('advisorTimeoutMs' in patch) this.data.settings.advisorTimeoutMs = normalizeAdvisorTimeoutMs(patch.advisorTimeoutMs)
    if ('advisorMaxTokens' in patch) this.data.settings.advisorMaxTokens = normalizeAdvisorMaxTokens(patch.advisorMaxTokens)
    if (patch.relay && typeof patch.relay === 'object' && !Array.isArray(patch.relay)) {
      this.data.settings.relay = normalizeRelaySettings({
        ...this.data.settings.relay,
        ...patch.relay,
      })
    }
    this.save()
    return this.settings()
  }

  topics() {
    if (this.runtime) return this.runtime.domainTopics()
    return this.data.topics.map(topic => ({ ...topic }))
  }

  links() {
    if (this.runtime) return this.runtime.domainLinks()
    return this.data.links.map(link => ({ ...link }))
  }

  topic(topicId) {
    const id = String(topicId || '')
    if (this.runtime) return this.topics().find(topic => topic.topicId === id)
    return this.data.topics.find(topic => topic.topicId === id)
  }

  topicLinks(topicId) {
    const id = String(topicId || '')
    return this.links().filter(link => link.topicId === id)
  }

  ticketLinks(ticketId) {
    const id = String(ticketId || '')
    return this.links().filter(link => link.ticketId === id)
  }

  primaryTopicFor(ticketId) {
    const link = this.links().find(item => item.ticketId === String(ticketId || '') && item.role === 'primary')
    return link ? link.topicId : null
  }

  knownTicket(ticketId) {
    const id = String(ticketId || '')
    if (!id) return undefined
    return this.ticket(id) || this.findArchivedTicket(id)
  }

  addTopic(input: Record<string, any> = {}) {
    if (this.runtime) return this.addTopicSql(input)
    const at = now()
    const title = [...asString(input.title)].slice(0, TOPIC_TITLE_LIMIT).join('')
    if (!title) throw transitionError('topic_invalid', 'topic title must not be empty')
    const requestedId = asString(input.topicId)
    if (requestedId && this.topic(requestedId)) throw transitionError('topic_exists', 'topic already exists: ' + requestedId)
    const topic = normalizeTopic({
      topicId: requestedId || newTopicId(at),
      projectKey: input.projectKey,
      title,
      brief: input.brief,
      tags: input.tags,
      createdAt: at,
      updatedAt: at,
    }, at)
    this.data.topics.push(topic)
    this.save()
    return { ...topic }
  }

  updateTopic(topicId, patch: Record<string, any> = {}) {
    if (this.runtime) return this.updateTopicSql(topicId, patch)
    const topic = this.topic(topicId)
    if (!topic) throw transitionError('topic_missing', 'topic not found: ' + String(topicId))
    if (topic.archivedAt) throw transitionError('topic_archived', 'topic is archived: ' + topic.topicId)
    if (topic.mergedInto) throw transitionError('topic_merged', 'topic was merged into ' + topic.mergedInto)
    const at = now()
    if (patch.title !== undefined) {
      const title = [...asString(patch.title)].slice(0, TOPIC_TITLE_LIMIT).join('')
      if (!title) throw transitionError('topic_invalid', 'topic title must not be empty')
      topic.title = title
    }
    if (patch.brief !== undefined) {
      topic.brief = [...(typeof patch.brief === 'string' ? patch.brief.trim() : '')].slice(0, TOPIC_BRIEF_LIMIT).join('')
    }
    if (patch.projectKey !== undefined) {
      topic.projectKey = normalizeProjectKey(patch.projectKey)
    }
    if (patch.tags !== undefined) topic.tags = normalizeTopicTags(patch.tags)
    topic.updatedAt = at
    this.save()
    return { ...topic }
  }

  linkTicket(topicId, ticketId, role = 'primary') {
    if (this.runtime) return this.linkTicketSql(topicId, ticketId, role)
    const topic = this.topic(topicId)
    if (!topic) throw transitionError('topic_missing', 'topic not found: ' + String(topicId))
    if (topic.archivedAt) throw transitionError('topic_archived', 'topic is archived: ' + topic.topicId)
    if (topic.mergedInto) throw transitionError('topic_merged', 'topic was merged into ' + topic.mergedInto)
    const ticket = this.knownTicket(ticketId)
    if (!ticket) throw transitionError('ticket_missing', 'ticket not found: ' + String(ticketId))
    const at = now()
    const result = linkTopicIn(this.data.links, topic.topicId, ticket.ticketId, role, at)
    this.data.links = result.links
    topic.updatedAt = Math.max(topic.updatedAt, at)
    this.save()
    return { topic: { ...topic }, ticketId: ticket.ticketId, role: role === 'primary' ? 'primary' : 'related', demotedTopicId: result.demoted || null }
  }

  unlinkTicket(topicId, ticketId) {
    if (this.runtime) return this.unlinkTicketSql(topicId, ticketId)
    const topic = this.topic(topicId)
    if (!topic) throw transitionError('topic_missing', 'topic not found: ' + String(topicId))
    if (topic.archivedAt) throw transitionError('topic_archived', 'topic is archived: ' + topic.topicId)
    const id = String(ticketId || '')
    const before = this.data.links.length
    this.data.links = unlinkTopicIn(this.data.links, topic.topicId, id)
    if (this.data.links.length === before) return { removed: false }
    topic.updatedAt = now()
    this.save()
    return { removed: true }
  }

  mergeTopic(sourceTopicId, targetTopicId) {
    if (this.runtime) return this.mergeTopicSql(sourceTopicId, targetTopicId)
    const source = this.topic(sourceTopicId)
    const target = this.topic(targetTopicId)
    if (!source) throw transitionError('topic_missing', 'topic not found: ' + String(sourceTopicId))
    if (!target) throw transitionError('topic_missing', 'topic not found: ' + String(targetTopicId))
    if (source.topicId === target.topicId) throw transitionError('topic_invalid', 'a topic cannot merge into itself')
    if (source.archivedAt || source.mergedInto) throw transitionError('topic_archived', 'source topic is already closed: ' + source.topicId)
    if (target.archivedAt || target.mergedInto) throw transitionError('topic_archived', 'target topic is closed: ' + target.topicId)
    const at = now()
    const result = mergeTopicLinks(this.data.links, source.topicId, target.topicId, at)
    this.data.links = result.links
    source.mergedInto = target.topicId
    source.archivedAt = at
    source.updatedAt = at
    target.updatedAt = at
    this.save()
    return { sourceTopicId: source.topicId, targetTopicId: target.topicId, moved: result.moved }
  }

  archiveTopic(topicId) {
    if (this.runtime) return this.archiveTopicSql(topicId)
    const topic = this.topic(topicId)
    if (!topic) throw transitionError('topic_missing', 'topic not found: ' + String(topicId))
    if (topic.archivedAt || topic.mergedInto) throw transitionError('topic_archived', 'topic is already archived: ' + topic.topicId)
    const unfinished = this.topicLinks(topic.topicId)
      .map(link => this.knownTicket(link.ticketId))
      .filter(ticket => ticket && !isTerminal(ticket.status))
    if (unfinished.length) {
      throw transitionError('topic_unfinished', 'topic still has ' + unfinished.length + ' unfinished ticket(s): ' + unfinished.slice(0, 5).map(ticket => ticket.ticketId).join(', '))
    }
    const at = now()
    topic.archivedAt = at
    topic.updatedAt = at
    this.save()
    return { ...topic }
  }


  addTopicSql(input: Record<string, any> = {}) {
    const at = now()
    const title = [...asString(input.title)].slice(0, TOPIC_TITLE_LIMIT).join('')
    if (!title) throw transitionError('topic_invalid', 'topic title must not be empty')
    const requestedId = asString(input.topicId)
    if (requestedId && this.topic(requestedId)) throw transitionError('topic_exists', 'topic already exists: ' + requestedId)
    const topic = normalizeTopic({ topicId: requestedId || newTopicId(at), projectKey: input.projectKey,
      title, brief: input.brief, tags: input.tags, createdAt: at, updatedAt: at }, at)
    this.runtime.writeStore(() => {
      this.runtime.insertTopic(topic)
      this.data.topics.push(topic)
    })
    return { ...topic }
  }

  updateTopicSql(topicId, patch: Record<string, any> = {}) {
    const topic = this.topic(topicId)
    if (!topic) throw transitionError('topic_missing', 'topic not found: ' + String(topicId))
    if (topic.archivedAt) throw transitionError('topic_archived', 'topic is archived: ' + topic.topicId)
    if (topic.mergedInto) throw transitionError('topic_merged', 'topic was merged into ' + topic.mergedInto)
    const at = now()
    if (patch.title !== undefined) {
      const title = [...asString(patch.title)].slice(0, TOPIC_TITLE_LIMIT).join('')
      if (!title) throw transitionError('topic_invalid', 'topic title must not be empty')
      topic.title = title
    }
    if (patch.brief !== undefined) topic.brief = [...(typeof patch.brief === 'string' ? patch.brief.trim() : '')].slice(0, TOPIC_BRIEF_LIMIT).join('')
    if (patch.projectKey !== undefined) topic.projectKey = normalizeProjectKey(patch.projectKey)
    if (patch.tags !== undefined) topic.tags = normalizeTopicTags(patch.tags)
    topic.updatedAt = at
    this.runtime.writeStore(() => this.runtime.updateTopicRow(topic, at))
    return { ...topic }
  }

  linkTicketSql(topicId, ticketId, role = 'primary') {
    const topic = this.topic(topicId)
    if (!topic) throw transitionError('topic_missing', 'topic not found: ' + String(topicId))
    if (topic.archivedAt) throw transitionError('topic_archived', 'topic is archived: ' + topic.topicId)
    if (topic.mergedInto) throw transitionError('topic_merged', 'topic was merged into ' + topic.mergedInto)
    const ticket = this.knownTicket(ticketId)
    if (!ticket) throw transitionError('ticket_missing', 'ticket not found: ' + String(ticketId))
    const at = now()
    const normalizedRole = role === 'primary' ? 'primary' : 'related'
    let demotedTopicId = null
    this.runtime.writeStore(() => {
      const res = this.runtime.upsertTopicLink({ topicId: topic.topicId, ticketId: ticket.ticketId, role: normalizedRole, at })
      demotedTopicId = res.demotedTopicId
      if (normalizedRole === 'primary') {
        for (const link of this.data.links) if (link.ticketId === ticket.ticketId && link.topicId !== topic.topicId && link.role === 'primary') link.role = 'related'
      }
      const existing = this.data.links.find(link => link.topicId === topic.topicId && link.ticketId === ticket.ticketId)
      if (existing) existing.role = normalizedRole
      else this.data.links.push({ topicId: topic.topicId, ticketId: ticket.ticketId, role: normalizedRole, at })
      topic.updatedAt = Math.max(topic.updatedAt, at)
    })
    return { topic: { ...topic }, ticketId: ticket.ticketId, role: normalizedRole, demotedTopicId }
  }

  unlinkTicketSql(topicId, ticketId) {
    const topic = this.topic(topicId)
    if (!topic) throw transitionError('topic_missing', 'topic not found: ' + String(topicId))
    if (topic.archivedAt) throw transitionError('topic_archived', 'topic is archived: ' + topic.topicId)
    const id = String(ticketId || '')
    let removed = false
    this.runtime.writeStore(() => {
      removed = this.runtime.deleteTopicLink(topic.topicId, id)
      if (!removed) return
      this.data.links = this.data.links.filter(link => !(link.topicId === topic.topicId && link.ticketId === id))
      topic.updatedAt = now()
    })
    return removed ? { removed: true } : { removed: false }
  }

  mergeTopicSql(sourceTopicId, targetTopicId) {
    const source = this.topic(sourceTopicId)
    const target = this.topic(targetTopicId)
    if (!source) throw transitionError('topic_missing', 'topic not found: ' + String(sourceTopicId))
    if (!target) throw transitionError('topic_missing', 'topic not found: ' + String(targetTopicId))
    if (source.topicId === target.topicId) throw transitionError('topic_invalid', 'a topic cannot merge into itself')
    if (source.archivedAt || source.mergedInto) throw transitionError('topic_archived', 'source topic is already closed: ' + source.topicId)
    if (target.archivedAt || target.mergedInto) throw transitionError('topic_archived', 'target topic is closed: ' + target.topicId)
    const at = now()
    let moved = 0
    this.runtime.writeStore(() => {
      const links = this.runtime.mergeTopicRows(source.topicId, target.topicId, at)
      moved = links.length
      this.data.links = this.data.links.filter(link => link.topicId !== source.topicId)
      for (const link of links) {
        const existing = this.data.links.find(item => item.topicId === target.topicId && item.ticketId === link.ticket_id)
        if (existing) existing.role = link.role
        else this.data.links.push({ topicId: target.topicId, ticketId: link.ticket_id, role: link.role, at: link.created_at })
      }
      source.mergedInto = target.topicId
      source.archivedAt = at
      source.updatedAt = at
      target.updatedAt = at
    })
    return { sourceTopicId: source.topicId, targetTopicId: target.topicId, moved }
  }

  archiveTopicSql(topicId) {
    const topic = this.topic(topicId)
    if (!topic) throw transitionError('topic_missing', 'topic not found: ' + String(topicId))
    if (topic.archivedAt || topic.mergedInto) throw transitionError('topic_archived', 'topic is already archived: ' + topic.topicId)
    const unfinished = this.topicLinks(topic.topicId)
      .map(link => this.knownTicket(link.ticketId)).filter(ticket => ticket && !isTerminal(ticket.status))
    if (unfinished.length) throw transitionError('topic_unfinished', 'topic still has ' + unfinished.length + ' unfinished ticket(s): ' + unfinished.slice(0, 5).map(ticket => ticket.ticketId).join(', '))
    const at = now()
    this.runtime.writeStore(() => this.runtime.archiveTopicRow(topic.topicId, at))
    topic.archivedAt = at
    topic.updatedAt = at
    return { ...topic }
  }

  setRia(sessionId, preset) {
    this.data.riaSessionId = sessionId
    this.data.riaPreset = preset
    this.data.createdAt = this.data.createdAt || now()
    this.save()
  }

  clearRia() {
    if (this.data.riaSessionId === undefined && this.data.riaPreset === undefined) return
    this.data.riaSessionId = undefined
    this.data.riaPreset = undefined
    this.save()
  }

  recentExecutors() { return this.data.recentExecutors }
  recentExecutor(sessionId) { return this.data.recentExecutors[String(sessionId)] }

  touchExecutor(sessionId, ticketId) {
    const id = String(sessionId)
    if (!id) return undefined
    const record = this.data.recentExecutors[id] || { lastUsedAt: 0 }
    record.lastUsedAt = now()
    if (ticketId) record.lastTicketId = String(ticketId)
    this.data.recentExecutors[id] = record
    const cutoff = record.lastUsedAt - RECENT_EXECUTOR_RETENTION_MS
    for (const [key, value] of Object.entries<any>(this.data.recentExecutors)) {
      if (!value || typeof value.lastUsedAt !== 'number' || value.lastUsedAt < cutoff) delete this.data.recentExecutors[key]
    }
    this.save()
    return record
  }

  recordDispatchNote(input) {
    const turn = input && input.turn
    if (!Number.isSafeInteger(turn) || turn < 0) return undefined
    const sessionId = asString(input.sessionId)
    const note = typeof input.note === 'string' ? input.note.trim() : ''
    if (!sessionId || !note) return undefined
    const noteId = asString(input.noteId) || newId('note_')
    if (!Array.isArray(this.data.dispatchNotes)) this.data.dispatchNotes = []
    // The outbox retries after a crash. Re-recording the same noteId must not
    // duplicate the card in the transcript.
    const existing = this.data.dispatchNotes.find(item => item && item.noteId === noteId)
    if (existing) return existing
    const record: Record<string, any> = {
      noteId,
      sessionId,
      turn,
      note,
      kind: input.kind === 'approval' ? 'approval' : 'dispatch',
      isTicket: Boolean(input.isTicket),
      at: now(),
    }
    if (typeof input.ticketId === 'string' && input.ticketId) record.ticketId = input.ticketId
    this.data.dispatchNotes.push(record)
    if (this.data.dispatchNotes.length > DISPATCH_NOTE_HISTORY) {
      this.data.dispatchNotes.splice(0, this.data.dispatchNotes.length - DISPATCH_NOTE_HISTORY)
    }
    this.save()
    return record
  }

  dispatchNotes(sessionId) {
    const id = String(sessionId)
    const notes = Array.isArray(this.data.dispatchNotes) ? this.data.dispatchNotes : []
    return notes
      .filter(item => item.sessionId === id && Number.isSafeInteger(item.turn))
      .map(item => {
        const result: Record<string, any> = {
          noteId: item.noteId,
          sessionId: item.sessionId,
          turn: item.turn,
          note: item.note,
          kind: item.kind === 'approval' ? 'approval' : 'dispatch',
          isTicket: Boolean(item.isTicket || item.isTask),
          at: item.at,
        }
        const ticketId = typeof item.ticketId === 'string' ? item.ticketId : (typeof item.taskId === 'string' ? item.taskId : undefined)
        if (ticketId) result.ticketId = ticketId
        return result
      })
  }

  tickets() { return this.data.tickets }
  activeTickets() { return this.data.tickets.filter(ticket => ACTIVE_STATUSES.includes(ticket.status)) }
  ticket(ticketId) { return this.data.tickets.find(ticket => ticket.ticketId === ticketId) }

  /**
   * Resolve a dependency target from the hot store first, then the archived
   * log. Archived tickets are terminal, so they can satisfy a dependency but
   * never wait on one.
   */
  dependencyTarget(ticketId) {
    const id = String(ticketId || '')
    if (!id) return undefined
    const hot = this.ticket(id)
    if (hot) return hot
    const archived = this.findArchivedTicket(id)
    return archived ? { ...archived, archived: true } : undefined
  }

  dependencyAssessment(ticket) {
    return assessDependencies(ticket, id => this.dependencyTarget(id))
  }

  validateDependencies(ticketId, raw) {
    return validateDependencyInput(ticketId, raw, id => this.dependencyTarget(id))
  }

  validateFollows(ticketId, raw) {
    return validateFollowsInput(ticketId, raw, id => this.dependencyTarget(id))
  }

  queueTokenFor(ticket) {
    if (!ticket || !Array.isArray(ticket.dependsOn) || ticket.dependsOn.length === 0) return null
    if (ticket.status !== 'open' || ticket.waitingOn !== 'ria' || !Number.isFinite(ticket.readyAt)) return null
    return ticket.ticketId + ':' + ticket.readyAt + ':' + ticket.revision
  }


  markReadyNotified(ticketId, readyAt) {
    const ticket = this.ticket(String(ticketId))
    if (!ticket) return undefined
    if (!Number.isFinite(readyAt) || ticket.readyAt !== readyAt) return ticket
    ticket.readyNotifiedAt = now()
    this.save()
    return ticket
  }

  queueInfo(ticket) {
    const assessment = this.dependencyAssessment(ticket)
    const blockedBy = assessment.items
      .filter(item => item.status !== 'done')
      .map(item => ({
        ticketId: item.ticketId,
        goal: item.goal,
        status: item.status,
        executor: item.executor,
        archived: Boolean(item.archived),
      }))
    let queueState
    if (ticket.status === 'working') queueState = 'dispatched'
    else if (ticket.status === 'blocked') queueState = 'blocked'
    else if (ticket.status !== 'open') queueState = 'none'
    else if (assessment.alerts.length > 0) queueState = 'dependency_alert'
    else if (ticket.waitingOn === 'dependency') queueState = 'waiting_dependency'
    else queueState = 'ready'
    let queueText
    if (queueState === 'waiting_dependency') {
      const unanswered = blockedBy.map(item => item.goal || item.ticketId).join('、')
      queueText = '排队中：等 ' + (unanswered || '上游工单')
    } else if (queueState === 'ready') {
      queueText = ticket.dependsOn.length ? '已就绪：依赖都已完成' : '已就绪：可以派发'
    } else if (queueState === 'dependency_alert') {
      const failed = assessment.alerts.map(alert => alert.ticketId + '（' + alert.status + '）').join('、')
      queueText = '依赖失败，等待处理：' + failed
    } else if (queueState === 'dispatched') {
      queueText = '已派发，等待 executor 完成'
    } else if (queueState === 'blocked') {
      queueText = '已阻塞：' + (ticket.blockedReason || '需要用户处理')
    } else {
      queueText = ''
    }
    return {
      queueState,
      queueText,
      queueToken: this.queueTokenFor(ticket),
      blockedBy,
      readyAt: Number.isFinite(ticket.readyAt) ? ticket.readyAt : null,
      readyNotifiedAt: Number.isFinite(ticket.readyNotifiedAt) ? ticket.readyNotifiedAt : null,
      dependencyAlerts: assessment.alerts.map(alert => ({ ...alert })),
    }
  }

  emitQueueEvent(event) {
    if (typeof this.onQueueEvent !== 'function') return
    this.postCommit(() => {
      try { this.onQueueEvent(event) } catch { /* queue signalling must never break a committed write */ }
    })
  }

  /**
   * Recompute one ticket's dependency gate (T29/T30/T32/T33/T34) and emit the
   * queue signal when it crosses a boundary. Ready is only reported once per
   * readyAt; forceWake is used by the boot reconciler with a boot-scoped
   * dedupe key.
   */
  syncTicketDependencies(ticketId, options: Record<string, any> = {}) {
    const ticket = this.ticket(String(ticketId))
    if (!ticket) return undefined
    const at = Number.isFinite(options.at) ? options.at : now()
    const beforeReadyAt = ticket.readyAt
    const beforeAlerts = (ticket.dependencyAlerts || []).map(alert => alert.ticketId + ':' + alert.status).join(',')
    const assessment = this.dependencyAssessment(ticket)
    const snapshot = JSON.parse(JSON.stringify(ticket))
    const changed = applyDependencyState(ticket, assessment, at)
    if (changed) {
      ticket.revision += 1
      ticket.updatedAt = at
      try {
        assertTicketInvariants(ticket, this.data.tickets, at)
      } catch {
        // Leave the ticket untouched rather than persisting an invalid gate.
        Object.assign(ticket, snapshot)
        return { ticket, changed: false, assessment }
      }
      this.save()
    }
    const afterAlerts = (ticket.dependencyAlerts || []).map(alert => alert.ticketId + ':' + alert.status).join(',')
    if (ticket.status !== 'open' || !ticket.dependsOn.length) {
      if (beforeReadyAt !== null) this.emitQueueEvent({ kind: 'invalidate', ticketId: ticket.ticketId, readyAt: beforeReadyAt, at })
      if (beforeAlerts) this.emitQueueEvent({ kind: 'invalidate', ticketId: ticket.ticketId, at })
      return { ticket, changed, assessment }
    }
    if (ticket.waitingOn === 'dependency') {
      if (beforeReadyAt !== null) this.emitQueueEvent({ kind: 'invalidate', ticketId: ticket.ticketId, readyAt: beforeReadyAt, at })
      if (afterAlerts && afterAlerts !== beforeAlerts) {
        this.emitQueueEvent({
          kind: 'blocked',
          ticketId: ticket.ticketId,
          readyAt: ticket.readyAt,
          revision: ticket.revision,
          at,
          alerts: ticket.dependencyAlerts.map(alert => ({ ...alert })),
        })
      }
    } else if (ticket.waitingOn === 'ria' && assessment.ready) {
      // A ready ticket that was never notified has to be announced again even
      // though readyAt was written earlier; the outbox dedupe key keeps that
      // retry idempotent.
      if (beforeReadyAt === null || options.forceWake === true || ticket.readyNotifiedAt === null) {
        this.emitQueueEvent({
          kind: 'ready',
          ticketId: ticket.ticketId,
          readyAt: ticket.readyAt,
          revision: ticket.revision,
          at,
          bootId: options.bootId,
          queueToken: this.queueTokenFor(ticket),
          dependsOn: [...ticket.dependsOn],
        })
      }
    }
    if (changed) this.syncDependents(ticket.ticketId, { at })
    return { ticket, changed, assessment }
  }

  /** Re-evaluate every hot ticket that directly depends on the changed one. */
  syncDependents(sourceTicketId, options: Record<string, any> = {}) {
    const id = String(sourceTicketId || '')
    if (!id) return []
    const affected = this.data.tickets.filter(ticket => ticket.status === 'open' && ticket.dependsOn.includes(id))
    const results = []
    for (const ticket of affected) {
      const result = this.syncTicketDependencies(ticket.ticketId, { at: options.at, bootId: options.bootId })
      if (result) results.push(result)
    }
    return results
  }

  /**
   * Boot-time dependency reconciliation. Missing or structurally invalid edges
   * park the ticket for the user; valid edges cross T29/T30/T33; every ready
   * ticket gets one boot-scoped wake so a wake lost to a crash is re-delivered.
   */
  reconcileDependencies(options: Record<string, any> = {}) {
    const at = Number.isFinite(options.at) ? options.at : now()
    const bootId = options.bootId ? String(options.bootId) : ('boot_' + at.toString(36))
    const invalid = []
    for (const ticket of [...this.data.tickets]) {
      if (!Array.isArray(ticket.dependsOn) || ticket.dependsOn.length === 0) continue
      if (isTerminal(ticket.status)) continue
      try {
        this.validateDependencies(ticket.ticketId, ticket.dependsOn)
      } catch (error) {
        if (ticket.status === 'open') {
          const moved = this.transitionTicket(ticket.ticketId, 'blocked', {
            actor: 'system',
            waitingOn: 'user',
            blockedReason: '依赖数据无效：' + (error.message || error.code),
            reason: 'dependency reconcile',
          })
          if (moved.ok) {
            invalid.push({ ticketId: ticket.ticketId, code: error.code || 'dependency_invalid', message: error.message })
            continue
          }
        }
        invalid.push({ ticketId: ticket.ticketId, code: error.code || 'dependency_invalid', message: error.message })
      }
    }
    const ready = []
    const waiting = []
    const alerts = []
    for (const ticket of this.data.tickets) {
      if (!Array.isArray(ticket.dependsOn) || ticket.dependsOn.length === 0) continue
      if (ticket.status !== 'open') continue
      const result = this.syncTicketDependencies(ticket.ticketId, { at, bootId, forceWake: true })
      if (!result) continue
      if (ticket.waitingOn === 'dependency') {
        if (ticket.dependencyAlerts.length) alerts.push(ticket.ticketId)
        else waiting.push(ticket.ticketId)
      } else if (ticket.waitingOn === 'ria') {
        ready.push(ticket.ticketId)
      }
    }
    return { at, bootId, invalid, ready, waiting, alerts }
  }

  queueOverview() {
    const items = this.data.tickets
      .filter(ticket => !isTerminal(ticket.status) && ticket.dependsOn.length > 0)
      .map(ticket => ({ ...ticketSummary(ticket), ...this.queueInfo(ticket) }))
      .sort((a, b) => {
        const rank = { ready: 0, dependency_alert: 1, waiting_dependency: 2, dispatched: 3, blocked: 4 }
        const delta = (rank[a.queueState] ?? 5) - (rank[b.queueState] ?? 5)
        if (delta) return delta
        return (b.readyAt || b.updatedAt || 0) - (a.readyAt || a.updatedAt || 0)
      })
    return {
      waiting: items.filter(item => item.queueState === 'waiting_dependency').length,
      ready: items.filter(item => item.queueState === 'ready').length,
      alerts: items.filter(item => item.queueState === 'dependency_alert').length,
      items,
    }
  }

  /**
   * Register one real user message as a root intake ticket. This is the host
   * side of the "every user message has a home" rule: it runs before the model
   * sees the message, so Ria cannot forget to create a task.
   *
   * Dedupe is intentional: a replayed pre-step or a retried step must not
   * create a second ticket. The durable message id is the primary key; the
   * (turn, rpcId, text) triple covers older messages without one.
   */
  captureIntake(input) {
    const message = input && input.message
    if (!message || typeof message !== 'object') return undefined
    const source = message.source && typeof message.source === 'object' ? message.source : {}
    const text = clipText(textOfContent(message.content).trim(), 500)
    if (!text) return undefined
    const sessionId = asString(input.sessionId)
    const messageId = asString(message.id)
    const rpcId = asString(source.rpcId)
    const turn = Number.isSafeInteger(input.turn) && input.turn > 0 ? input.turn : undefined
    for (const ticket of this.data.tickets) {
      const origin = ticket.origin || {}
      if (messageId && origin.messageId === messageId && origin.sessionId === sessionId) {
        return { ticket, deduped: true }
      }
      if (!messageId && turn && origin.turn === turn && (origin.rpcId || '') === rpcId && origin.text === text) {
        return { ticket, deduped: true }
      }
    }
    const ticket = this.addTicket({
      status: 'intake',
      goal: text,
      origin: {
        kind: 'user_message',
        text,
        at: now(),
        ...(sessionId ? { sessionId } : {}),
        ...(messageId ? { messageId } : {}),
        ...(rpcId ? { rpcId } : {}),
        ...(turn ? { turn } : {}),
      },
    })
    return { ticket, deduped: false }
  }

  /** Unresolved intakes captured during one turn, oldest first. */
  intakesForTurn(turn) {
    if (!Number.isSafeInteger(turn)) return []
    return this.data.tickets.filter(ticket => ticket.status === 'intake' && ticket.origin && ticket.origin.turn === turn)
  }

  /**
   * Candidates offered to Ria in the intake notice. A blocked ticket waiting
   * for the user has priority, then the most recently touched active tickets.
   */
  intakeCandidates(excludeIds = [], limit = 5) {
    const exclude = new Set(excludeIds)
    return this.data.tickets
      .filter(ticket => ['open', 'working', 'blocked'].includes(ticket.status) && !exclude.has(ticket.ticketId))
      .sort((a, b) => {
        const aBlocked = a.status === 'blocked' && a.waitingOn === 'user' ? 1 : 0
        const bBlocked = b.status === 'blocked' && b.waitingOn === 'user' ? 1 : 0
        if (aBlocked !== bBlocked) return bBlocked - aBlocked
        return (b.updatedAt || 0) - (a.updatedAt || 0)
      })
      .slice(0, limit)
  }

  noteTicket(ticketId, entry) {
    const ticket = this.ticket(ticketId)
    if (!ticket) return undefined
    ticket.history.push({ at: now(), ...entry })
    ticket.revision += 1
    ticket.updatedAt = now()
    this.save()
    return ticket
  }

  /**
   * Consume one intake with exactly one disposition (T2-T8, T10). Every path
   * writes through transitionTicket; a failed validation restores the state
   * snapshot so a multi-step disposition (merge/control) cannot leave half a
   * change behind.
   */
  resolveIntake(ticketId, disposition: Record<string, any> = {}) {
    const snapshot = JSON.parse(JSON.stringify(this.data))
    const restore = (code, message, extra?) => {
      this.data = snapshot
      try { this.save() } catch { /* keep the in-memory state authoritative */ }
      return { ok: false, code, message, ...(extra || {}) }
    }
    const source = this.ticket(ticketId)
    if (!source) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId }
    if (source.status !== 'intake') {
      return { ok: false, code: 'intake_already_resolved', message: 'ticket ' + ticketId + ' is already ' + source.status }
    }
    const kind = asString(disposition.kind)
    const at = now()
    const text = source.origin && source.origin.text ? source.origin.text : source.goal
    const waiver = asString(disposition.waiver)
    const fallbackSummary = '已回复：' + clipText(text, 80)
    const finish = (to, options) => {
      const moved = this.transitionTicket(ticketId, to, { actor: 'ria', ...options, executor: options && options.executor !== undefined ? options.executor : (source.executor || 'self') })
      if (!moved.ok) return restore(moved.code, moved.message, moved.checklistPending ? { checklistPending: moved.checklistPending } : undefined)
      return { ok: true, ticket: moved.ticket }
    }

    if (kind === 'answered') {
      const summary = asString(disposition.summary) || fallbackSummary
      return finish('done', { resolution: { kind: 'answered', summary, ...(waiver ? { waiver } : {}) } })
    }

    if (kind === 'work') {
      const goal = asString(disposition.goal) || source.goal
      const acceptance = disposition.acceptance !== undefined ? String(disposition.acceptance) : source.acceptance
      const executor = asString(disposition.executor) || 'self'
      let dependsOn
      try {
        dependsOn = disposition.dependsOn !== undefined ? this.validateDependencies(ticketId, disposition.dependsOn) : undefined
      } catch (error) {
        return restore(error.code || 'dependency_invalid', error.message)
      }
      if (executor === 'self' && disposition.start === true && !(dependsOn && dependsOn.length)) {
        return finish('working', {
          goal,
          acceptance,
          executor: 'self',
          waitingOn: 'ria',
          attempt: { count: 1, lastRequestId: null, startedAt: at, legacy: true },
        })
      }
      return finish('open', { goal, acceptance, executor, dependsOn, waitingOn: 'ria' })
    }

    if (kind === 'merge') {
      const targetId = asString(disposition.targetTicketId)
      if (!targetId) return { ok: false, code: 'target_required', message: 'merge needs targetTicketId' }
      if (targetId === ticketId) return { ok: false, code: 'merge_self', message: 'a ticket cannot merge into itself' }
      const target = this.ticket(targetId)
      if (!target) return { ok: false, code: 'target_missing', message: 'target ticket not found: ' + targetId }
      if (isTerminal(target.status) || target.status === 'blocked') {
        const reopened = this.transitionTicket(targetId, 'open', { actor: 'user', reason: 'user message merged into this ticket' })
        if (!reopened.ok) return restore(reopened.code, reopened.message)
      }
      const patch: Record<string, any> = {}
      if (disposition.goal !== undefined) patch.goal = String(disposition.goal)
      if (disposition.acceptance !== undefined) patch.acceptance = String(disposition.acceptance)
      if (Object.keys(patch).length > 0) {
        try { this.updateTicket(targetId, patch) } catch (error) { return restore(error.code || 'invalid_ticket', error.message) }
      }
      this.noteTicket(targetId, {
        from: 'merged',
        to: this.ticket(targetId).status,
        actor: 'ria',
        reason: 'user message merged: ' + clipText(text, 200),
        sourceTicketId: ticketId,
      })
      const merged = this.transitionTicket(ticketId, 'done', {
        actor: 'ria',
        executor: source.executor || 'self',
        resolution: { kind: 'merged', summary: '已并入 ' + targetId, mergedInto: targetId, ...(waiver ? { waiver } : {}) },
      })
      if (!merged.ok) return restore(merged.code, merged.message, merged.checklistPending ? { checklistPending: merged.checklistPending } : undefined)
      return { ok: true, ticket: merged.ticket, target: this.ticket(targetId) }
    }

    if (kind === 'control') {
      const targetId = asString(disposition.targetTicketId)
      if (!targetId) return { ok: false, code: 'target_required', message: 'control needs targetTicketId' }
      const target = this.ticket(targetId)
      if (!target) return { ok: false, code: 'target_missing', message: 'target ticket not found: ' + targetId }
      const action = asString(disposition.action)
      if (!['cancel', 'reopen', 'retry'].includes(action)) {
        return { ok: false, code: 'invalid_action', message: 'control action must be cancel, reopen, or retry' }
      }
      if (action === 'cancel') {
        if (target.status !== 'cancelled') {
          const reason = asString(disposition.reason) || '用户要求取消'
          const moved = this.transitionTicket(targetId, 'cancelled', {
            actor: 'user',
            resolution: { kind: 'control', reason, ...(waiver ? { waiver } : {}) },
          })
          if (!moved.ok) return restore(moved.code, moved.message, moved.checklistPending ? { checklistPending: moved.checklistPending } : undefined)
        }
      } else if (isTerminal(target.status) || target.status === 'blocked') {
        const moved = this.transitionTicket(targetId, 'open', { actor: 'user', reason: 'user asked to ' + action })
        if (!moved.ok) return restore(moved.code, moved.message)
      }
      const summary = '控制指令 ' + action + ' 已作用于 ' + targetId
      return finish('done', { resolution: { kind: 'control', action, targetTicketId: targetId, summary } })
    }

    if (kind === 'blocked') {
      const waitingOn = asString(disposition.waitingOn) || 'user'
      if (!['user', 'approval', 'environment', 'executor'].includes(waitingOn)) {
        return { ok: false, code: 'invalid_waiting_on', message: 'blocked waitingOn must be user, approval, environment, or executor' }
      }
      const attention = waitingOn === 'user' ? disposition.attention : undefined
      const question = attention && typeof attention === 'object' && !Array.isArray(attention) && typeof attention.question === 'string' ? attention.question.trim() : ''
      const blockedReason = asString(disposition.blockedReason) || asString(disposition.reason) || question
      if (!blockedReason) return { ok: false, code: 'blocked_reason_required', message: 'blocked needs blockedReason' }
      return finish('blocked', { blockedReason, waitingOn, attention })
    }

    if (kind === 'split') {
      return { ok: false, code: 'not_supported', message: 'split/fork is P1 and is not supported yet' }
    }
    return { ok: false, code: 'invalid_disposition', message: 'unknown disposition: ' + (kind || '(empty)') }
  }

  /**
   * Merge source into target (M2). The source converges to done with
   * resolution.kind='merged'; the target keeps its executor, goal, acceptance,
   * and status, and receives the source's children, pending deliveries, and a
   * history/attempt summary. Validation happens before any write; a later
   * failure restores the state snapshot.
   */
  mergeTicket(sourceId, targetId, options: Record<string, any> = {}) {
    const source = this.ticket(sourceId)
    const target = this.ticket(targetId)
    if (sourceId === targetId) return { ok: false, code: 'merge_self', message: '不能把工单合并到自己' }
    if (!source) return { ok: false, code: 'ticket_missing', message: 'source ticket not found: ' + sourceId }
    if (!target) return { ok: false, code: 'ticket_missing', message: 'target ticket not found: ' + targetId }
    if (source.resolution && source.resolution.kind === 'merged') {
      return { ok: false, code: 'merge_irreversible', message: '工单 ' + sourceId + ' 已经被合并，不能再合并' }
    }
    if (isTerminal(source.status)) return { ok: false, code: 'source_closed', message: '源工单 ' + sourceId + ' 已收敛（' + source.status + '）' }
    if (isTerminal(target.status)) return { ok: false, code: 'target_closed', message: '目标工单 ' + targetId + ' 已收敛（' + target.status + '）' }
    const isAncestor = (ancestorId, nodeId) => {
      let cursor = this.ticket(nodeId)
      const seen = new Set()
      while (cursor && cursor.parentTicketId) {
        if (seen.has(cursor.parentTicketId)) return false
        seen.add(cursor.parentTicketId)
        if (cursor.parentTicketId === ancestorId) return true
        cursor = this.ticket(cursor.parentTicketId)
      }
      return false
    }
    if (isAncestor(sourceId, targetId) || isAncestor(targetId, sourceId)) {
      return { ok: false, code: 'merge_cycle', message: '源工单与目标工单在同一父子链上，合并会形成环' }
    }
    if (source.parentTicketId && target.parentTicketId && source.rootTicketId !== target.rootTicketId) {
      return { ok: false, code: 'merge_root_mismatch', message: '两个工单属于不同任务树，不能直接合并' }
    }
    const children = source.childTicketIds.map(id => this.ticket(id)).filter(Boolean)
    const activeChildren = children.filter(child => !isTerminal(child.status))
    if (activeChildren.length > 0 && target.executor) {
      return { ok: false, code: 'target_busy', message: '源工单还有未收敛的子工单，目标工单有 executor；请先把目标工单变成容器' }
    }
    const combined = new Set([...target.childTicketIds, ...source.childTicketIds])
    if (combined.size > MAX_CHILDREN) {
      return { ok: false, code: 'target_busy', message: '目标工单的子工单会超过 ' + MAX_CHILDREN + ' 个' }
    }
    const snapshot = JSON.parse(JSON.stringify(this.data))
    const restore = (code, message, extra?) => {
      this.data = snapshot
      try { this.save() } catch { /* keep the in-memory state authoritative */ }
      return { ok: false, code, message, ...(extra || {}) }
    }
    const at = now()
    const sourceSnapshot = {
      goal: source.goal,
      acceptance: source.acceptance,
      executor: source.executor,
      status: source.status,
      attempts: JSON.parse(JSON.stringify(source.attempts || [])),
      childTicketIds: [...source.childTicketIds],
      resolution: source.resolution ? JSON.parse(JSON.stringify(source.resolution)) : null,
    }
    // Checklist items describe the source's own steps, not the target's. The
    // target keeps its checklist untouched; merging never appends source items.
    target.history.push({
      at,
      kind: 'merge',
      from: sourceId,
      to: targetId,
      actor: options.actor || 'user',
      reason: options.reason || options.note || 'merge',
      snapshot: sourceSnapshot,
    })
    target.attempts.push({
      at,
      executor: source.executor || 'none',
      outcome: source.status === 'blocked' ? 'blocked' : 'completed',
      reason: 'merged from ' + sourceId,
    })
    for (const child of children) {
      child.parentTicketId = targetId
      child.rootTicketId = target.rootTicketId
      child.forkDepth = target.forkDepth + 1
      child.revision += 1
      child.updatedAt = at
    }
    target.childTicketIds = [...combined].sort((a, b) => {
      const left = this.ticket(a)
      const right = this.ticket(b)
      return (left ? left.createdAt : 0) - (right ? right.createdAt : 0) || String(a).localeCompare(String(b))
    })
    target.revision += 1
    target.updatedAt = at
    let movedDeliveries = 0
    for (const delivery of this.data.deliveries) {
      if ((delivery.ticketId || delivery.taskId) === sourceId) {
        delivery.ticketId = targetId
        delete delivery.taskId
        movedDeliveries += 1
      }
    }
    source.childTicketIds = []

    // Dependency edges move before the source converges (P0-8). Downstream
    // tickets that waited on the source now wait on the target; the source's own
    // upstream edges only gate a target that has not started yet. A merged done
    // ticket never satisfies a dependency by itself, because these edges no
    // longer point at it.
    const targetStarted = Boolean(target.attempt && target.attempt.lastRequestId)
    const movedEdges = []
    if (!targetStarted && source.dependsOn.length > 0) {
      const mergedDeps = [...new Set([...target.dependsOn, ...source.dependsOn])].filter(id => id !== targetId)
      if (mergedDeps.length !== target.dependsOn.length || mergedDeps.some((id, index) => id !== target.dependsOn[index])) {
        target.dependsOn = mergedDeps
        target.revision += 1
        target.updatedAt = at
        movedEdges.push(targetId)
      }
    }
    for (const dependent of this.data.tickets) {
      if (dependent.ticketId === sourceId || !dependent.dependsOn.includes(sourceId)) continue
      const nextDeps = [...new Set(dependent.dependsOn.map(id => id === sourceId ? targetId : id))].filter(id => id !== dependent.ticketId)
      dependent.dependsOn = nextDeps
      dependent.revision += 1
      dependent.updatedAt = at
      movedEdges.push(dependent.ticketId)
    }
    for (const ticketId of movedEdges) {
      const ticket = this.ticket(ticketId)
      if (ticket && ticket.status === 'open') applyDependencyState(ticket, this.dependencyAssessment(ticket), at)
      try {
        assertTicketInvariants(ticket, this.data.tickets, at)
      } catch (error) {
        return restore(error.code || 'dependency_invalid', error.message)
      }
    }

    const targetBody = clipText('用户把「' + source.goal + '」并入本任务：' + (options.reason || ''), 500)
    const sourceBody = clipText('已并入 ' + targetId + '，后续进展以目标工单为准', 500)
    this.addFeedback({ ticketId: targetId, kind: 'merged', code: 'merge_target', body: targetBody, at })
    this.addFeedback({ ticketId: sourceId, kind: 'merged', code: 'merged_into', body: sourceBody, at })

    const merged = this.transitionTicket(sourceId, 'done', {
      actor: options.actor || 'user',
      merge: true,
      executor: source.executor || 'self',
      resolution: {
        kind: 'merged',
        summary: '已并入 ' + targetId,
        mergedInto: targetId,
        ...(options.note ? { note: clipText(options.note, 500) } : {}),
        ...(asString(options.waiver) ? { waiver: asString(options.waiver) } : {}),
      },
    })
    if (!merged.ok) {
      return restore(merged.code, merged.message, merged.checklistPending ? { checklistPending: merged.checklistPending } : undefined)
    }
    if (target.executor === null && target.childTicketIds.length > 0 && target.status !== 'forked') {
      const forked = this.transitionTicket(targetId, 'forked', { actor: options.actor || 'user', reason: 'merge moved children' })
      if (!forked.ok) return restore(forked.code, forked.message)
    }
    this.save()
    return {
      ok: true,
      source: this.ticket(sourceId),
      target: this.ticket(targetId),
      movedChildren: children.map(child => child.ticketId),
      movedDeliveries,
      movedDependencies: movedEdges,
    }
  }

  // The design document calls this mergeTask; keep the old name working while
  // the public tool surface is renamed.
  mergeTask(sourceId, targetId, options: Record<string, any> = {}) {
    return this.mergeTicket(sourceId, targetId, options)
  }

  /**
   * Cancel one ticket and everything downstream of it (T35). Waiting tickets
   * are cancelled with resolution.kind='cascade_cancel'; a working downstream
   * ticket is deferred because its executor already owns the work. Terminal
   * tickets are skipped.
   */
  cascadeCancel(ticketId, options: Record<string, any> = {}) {
    const root = this.ticket(String(ticketId))
    if (!root) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId }
    if (isTerminal(root.status)) return { ok: false, code: 'ticket_closed', message: 'ticket ' + ticketId + ' is already ' + root.status }
    const reason = asString(options.reason) || '上游工单被取消'
    const waiver = asString(options.waiver)
    const cancelled = []
    const deferred = []
    const seen = new Set()
    const rootMoved = this.transitionTicket(String(ticketId), 'cancelled', {
      actor: options.actor || 'user',
      reason,
      resolution: { kind: 'cancelled', reason, ...(waiver ? { waiver } : {}) },
    })
    if (!rootMoved.ok) {
      return {
        ok: false,
        code: rootMoved.code,
        message: rootMoved.message,
        ...(rootMoved.checklistPending ? { checklistPending: rootMoved.checklistPending } : {}),
      }
    }
    cancelled.push(String(ticketId))
    seen.add(String(ticketId))
    const visit = (id, upstreamId) => {
      if (seen.has(id)) return
      seen.add(id)
      const ticket = this.ticket(id)
      if (!ticket) return
      if (['open', 'blocked', 'intake'].includes(ticket.status)) {
        const moved = this.transitionTicket(id, 'cancelled', {
          actor: options.actor || 'user',
          reason: 'cascade from ' + upstreamId,
          resolution: { kind: 'cascade_cancel', upstreamTicketId: upstreamId, summary: '上游 ' + upstreamId + ' 已取消', ...(waiver ? { waiver } : {}) },
        })
        if (moved.ok) cancelled.push(id)
      } else if (!isTerminal(ticket.status)) {
        deferred.push({ ticketId: id, status: ticket.status, executor: ticket.executor || null })
      }
      const downstream = this.data.tickets
        .filter(item => item.ticketId !== id)
        .filter(item => item.dependsOn.includes(id) || item.childTicketIds.includes(id))
      for (const item of downstream) visit(item.ticketId, id)
    }
    const roots = this.data.tickets
      .filter(item => item.ticketId !== String(ticketId))
      .filter(item => item.dependsOn.includes(String(ticketId)) || item.childTicketIds.includes(String(ticketId)))
    for (const item of roots) visit(item.ticketId, String(ticketId))
    this.save()
    return { ok: true, cancelled, deferred, reason }
  }

  addTicket(input) {
    const at = now()
    const status = input.status || 'open'
    if (!TICKET_STATUSES.includes(status)) throw transitionError('invalid_status', 'invalid ticket status: ' + status)
    // Resolve the primary topic before any other write. A missing, archived or
    // merged topic rejects the whole create, so a ticket can never be written
    // first and left unlinked.
    const topicId = asString(input.topicId)
    let topic = null
    if (topicId) {
      topic = this.topic(topicId)
      if (!topic) throw transitionError('topic_missing', 'topic not found: ' + topicId)
      if (topic.archivedAt || topic.mergedInto) throw transitionError('topic_archived', 'topic is archived or merged: ' + topicId)
    }
    const ticket = normalizeTicket({
      ticketId: newId('ticket_'),
      status,
      goal: input.goal,
      acceptance: input.acceptance || '',
      noWorkOrder: input.noWorkOrder === true,
      executor: input.executor,
      waitingOn: input.waitingOn || WAITING_ON_BY_STATUS[status],
      origin: input.origin,
      ...(input.attempt && input.attempt.lastRequestId ? { attempt: input.attempt } : {}),
      parentTicketId: input.parentTicketId,
      rootTicketId: input.rootTicketId,
      forkDepth: input.forkDepth,
      childTicketIds: input.childTicketIds,
      dependsOn: input.depends !== undefined ? input.depends : input.dependsOn,
      follows: input.follows,
      checklist: input.checklist,
      fork: input.fork,
      blockedReason: input.blockedReason || '',
      attention: input.attention,
      resolution: input.resolution,
      failure: input.failure,
      createdAt: at,
      updatedAt: at,
      closedAt: isTerminal(status) ? at : null,
    }, at)
    if (!ticket) throw transitionError('invalid_ticket', 'could not create a ticket')
    const close = checklistCloseCheck(ticket, ticket.status, ticket.resolution)
    if (!close.ok) throw transitionError(close.code, close.message, { checklistPending: close.checklistPending })
    if (close.waiver) {
      ticket.resolution = {
        ...(ticket.resolution || {}),
        waiver: close.waiver,
        checklistPending: close.checklistPending,
        waivedAt: at,
        waivedBy: 'ria',
      }
    }
    const rawDepends = input.depends !== undefined ? input.depends : input.dependsOn
    if (rawDepends !== undefined) ticket.dependsOn = this.validateDependencies(ticket.ticketId, rawDepends)
    if (input.follows !== undefined) ticket.follows = this.validateFollows(ticket.ticketId, input.follows)
    if (ticket.status === 'open') applyDependencyState(ticket, this.dependencyAssessment(ticket), at)
    if (ticket.status === 'working' && !ticket.attempt.lastRequestId) {
      ticket.attempt = { count: 0, lastRequestId: null, startedAt: null, legacy: true }
    }
    if (ticket.parentTicketId) {
      const parent = this.ticket(ticket.parentTicketId)
      if (!parent) throw transitionError('parent_missing', 'parent ticket not found: ' + ticket.parentTicketId)
      ticket.forkDepth = parent.forkDepth + 1
      ticket.rootTicketId = parent.rootTicketId || parent.ticketId
      if (!parent.childTicketIds.includes(ticket.ticketId)) parent.childTicketIds.push(ticket.ticketId)
      parent.revision += 1
      parent.updatedAt = at
    }
    assertTicketInvariants(ticket, this.data.tickets, at)
    this.data.tickets.push(ticket)
    if (topic) {
      if (this.runtime) this.linkTicket(topic.topicId, ticket.ticketId, 'primary')
      else {
        const linked = linkTopicIn(this.data.links, topic.topicId, ticket.ticketId, 'primary', at)
        this.data.links = linked.links
        topic.updatedAt = at
      }
    }
    this.save()
    if (ticket.status === 'open' && ticket.dependsOn.length) {
      this.syncTicketDependencies(ticket.ticketId, { at, forceWake: true })
    }
    return ticket
  }

  updateTicket(ticketId, patch, options: Record<string, any> = {}) {
    const ticket = this.ticket(ticketId)
    if (!ticket) return undefined
    if (options.expectedRevision !== undefined && options.expectedRevision !== ticket.revision) {
      throw transitionError('stale_revision', 'ticket ' + ticketId + ' changed since revision ' + options.expectedRevision)
    }
    const next = JSON.parse(JSON.stringify(ticket))
    if (patch.goal !== undefined) {
      const goal = asString(patch.goal)
      if (!goal) throw transitionError('invalid_goal', 'goal must not be empty')
      next.goal = goal
    }
    if (patch.acceptance !== undefined) next.acceptance = String(patch.acceptance)
    if (patch.executor !== undefined) {
      const executor = asString(patch.executor)
      if (!executor) throw transitionError('invalid_executor', 'executor must not be empty')
      next.executor = executor
    }
    if (patch.blockedReason !== undefined) next.blockedReason = String(patch.blockedReason)
    if (patch.attention !== undefined) next.attention = normalizeAttention(patch.attention)
    // A blocked ticket keeps its status while the reason for stopping changes
    // (a denied approval is not a status transition). failed still requires it.
    if (patch.failure !== undefined) {
      if (patch.failure === null) next.failure = null
      else if (patch.failure && typeof patch.failure === 'object' && !Array.isArray(patch.failure)) next.failure = JSON.parse(JSON.stringify(patch.failure))
      else throw transitionError('invalid_failure', 'failure must be an object or null')
    }
    if (patch.progress !== undefined) {
      next.progress = { ...next.progress, ...patch.progress }
      for (const key of ['completedSteps', 'files', 'commits']) {
        if (Array.isArray(next.progress[key])) next.progress[key] = [...new Set(next.progress[key].map(asString).filter(Boolean))]
      }
    }
    // Append-only failure history: never replace the existing records.
    if (patch.failures !== undefined) next.failures = normalizeTicketFailures(patch.failures, now())
    if (patch.reopenedBy !== undefined) next.reopenedBy = asString(patch.reopenedBy) || null
    if (patch.recovery !== undefined) next.recovery = { ...next.recovery, ...patch.recovery }
    const rawPatchDepends = patch.depends !== undefined ? patch.depends : patch.dependsOn
    if (rawPatchDepends !== undefined) next.dependsOn = this.validateDependencies(ticketId, rawPatchDepends)
    if (patch.follows !== undefined) next.follows = this.validateFollows(ticketId, patch.follows)
    if (patch.checklist !== undefined) next.checklist = normalizeChecklist(patch.checklist)
    const at = now()
    if (next.status === 'open') applyDependencyState(next, this.dependencyAssessment(next), at)
    next.revision += 1
    next.updatedAt = at
    assertTicketInvariants(next, this.data.tickets, at)
    Object.assign(ticket, next)
    this.save()
    if (rawPatchDepends !== undefined) {
      this.syncTicketDependencies(ticketId, { at, forceWake: true })
      this.syncDependents(ticketId, { at })
    }
    return ticket
  }

  /**
   * Record that the executor opened a turn for a dispatch. This is deliberately
   * narrower than updateTicket: only the matching working attempt can be
   * confirmed, so a late event cannot touch a newer dispatch.
   */
  confirmDispatchAttempt(ticketId, requestId, at = now()) {
    const ticket = this.ticket(ticketId)
    if (!ticket || ticket.status !== 'working' || !ticket.attempt) return false
    if (String(ticket.attempt.lastRequestId || '') !== String(requestId || '')) return false
    if (ticket.attempt.confirmedAt) return true
    ticket.attempt = { ...ticket.attempt, confirmedAt: at }
    ticket.revision += 1
    ticket.updatedAt = at
    this.save()
    return true
  }

  emitRouterEvent(event) {
    this.postCommit(() => {
      try { if (typeof this.onRouterEvent === 'function') this.onRouterEvent(event) } catch { /* observability is best effort */ }
    })
  }

  transitionTicket(ticketId, to, options: Record<string, any> = {}) {
    const ticket = this.ticket(ticketId)
    if (!ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId }
    if (options.expectedRevision !== undefined && options.expectedRevision !== ticket.revision) {
      return { ok: false, code: 'stale_revision', message: 'ticket ' + ticketId + ' changed since revision ' + options.expectedRevision, ticket }
    }
    if (!TICKET_STATUSES.includes(to)) return { ok: false, code: 'invalid_status', message: 'invalid ticket status: ' + to, ticket }
    if (!canTransition(ticket.status, to) && !(options.merge === true && to === 'done' && !isTerminal(ticket.status))) {
      return { ok: false, code: 'invalid_transition', message: 'cannot move ticket ' + ticketId + ' from ' + ticket.status + ' to ' + to, ticket }
    }
    if (isTerminal(ticket.status) && to === 'open' && ticket.resolution && ticket.resolution.kind === 'merged') {
      return { ok: false, code: 'merge_irreversible', message: 'a merged ticket cannot be reopened', ticket }
    }
    // Callers that already recorded the same logical instant (e.g. failure.at
    // written from a turn event) pass it in so a transition and its failure
    // share one timestamp instead of racing the clock by a millisecond.
    const at = Number.isFinite(options.at) ? options.at : now()
    const next = JSON.parse(JSON.stringify(ticket))
    const from = next.status
    const previousReadyAt = next.readyAt
    next.status = to
    next.waitingOn = options.waitingOn || WAITING_ON_BY_STATUS[to]
    if (options.dependsOn !== undefined) next.dependsOn = this.validateDependencies(ticketId, options.dependsOn)
    if (options.executor !== undefined) next.executor = options.executor
    if (options.goal !== undefined) next.goal = String(options.goal)
    if (options.acceptance !== undefined) next.acceptance = String(options.acceptance)
    if (options.blockedReason !== undefined) next.blockedReason = String(options.blockedReason)
    if (options.attention !== undefined) next.attention = normalizeAttention(options.attention, at)
    if (options.checklist !== undefined) next.checklist = normalizeChecklist(options.checklist)
    if (options.resolution !== undefined) next.resolution = options.resolution
    if (options.failure !== undefined) next.failure = options.failure
    if (options.failures !== undefined) next.failures = normalizeTicketFailures(options.failures, at)
    if (options.reopenedBy !== undefined) next.reopenedBy = asString(options.reopenedBy) || null
    if (options.attempt !== undefined) {
      const requested = options.attempt && typeof options.attempt === 'object' ? options.attempt : {}
      const previous = next.attempt && typeof next.attempt === 'object' ? next.attempt : null
      // Updates without a request id (confirmedAt/rearmedAt) refer to the
      // current attempt; only an explicit different lastRequestId starts a new
      // round and replaces the object.
      const sameRequest = !requested.lastRequestId
        || (previous && requested.lastRequestId && previous.lastRequestId === requested.lastRequestId)
      if (sameRequest) {
        // Confirmation/turn updates refer to the same host request.
        next.attempt = { ...previous, ...requested }
      } else {
        // A new lastRequestId replaces this round's attempt. Never inherit
        // confirmedAt/turn/rearmedAt from the previous dispatch, otherwise a
        // fresh unconfirmed request looks already confirmed and the 60s
        // dispatch_unconfirmed sweep can never catch it.
        next.attempt = { ...requested }
        delete next.attempt.confirmedAt
        delete next.attempt.turn
        delete next.attempt.rearmedAt
      }
    }
    if (options.lastExecutorTurn !== undefined) next.lastExecutorTurn = options.lastExecutorTurn
    if (options.progress !== undefined) next.progress = { ...next.progress, ...options.progress }
    if (options.recovery !== undefined) next.recovery = { ...next.recovery, ...options.recovery }
    if (options.childTicketIds !== undefined) next.childTicketIds = [...new Set(options.childTicketIds)]
    if (options.parentTicketId !== undefined) next.parentTicketId = options.parentTicketId || null
    if (options.rootTicketId !== undefined) next.rootTicketId = options.rootTicketId
    if (options.forkDepth !== undefined) next.forkDepth = options.forkDepth
    if (options.reason !== undefined) next.lastTransitionReason = String(options.reason)
    if (next.parentTicketId) {
      const parent = this.ticket(next.parentTicketId)
      if (parent) {
        next.forkDepth = parent.forkDepth + 1
        next.rootTicketId = parent.rootTicketId
        if (!parent.childTicketIds.includes(next.ticketId)) parent.childTicketIds.push(next.ticketId)
        assertTicketInvariants(parent, this.data.tickets, at)
      }
    }
    if (isTerminal(to)) {
      next.closedAt = Number.isFinite(options.closedAt) ? options.closedAt : at
    }
    if (from === 'blocked' && to === 'open') next.blockedReason = ''
    if (next.status !== 'blocked' || !['user', 'approval'].includes(next.waitingOn)) next.attention = null
    if (isTerminal(from) && to === 'open') {
      next.closedAt = null
      next.failure = null
      next.resolution = null
      next.reopenCount += 1
      next.readyAt = null
      next.readyNotifiedAt = null
    }
    if (to !== 'open') {
      next.readyAt = null
      next.readyNotifiedAt = null
      next.dependencyAlerts = []
    } else {
      applyDependencyState(next, this.dependencyAssessment(next), at)
    }
    const close = checklistCloseCheck(next, to, next.resolution)
    if (!close.ok) {
      return { ok: false, code: close.code, message: close.message, checklistPending: close.checklistPending, ticket }
    }
    if (close.waiver) {
      const base = next.resolution && typeof next.resolution === 'object' && !Array.isArray(next.resolution) ? next.resolution : {}
      next.resolution = {
        ...base,
        waiver: close.waiver,
        checklistPending: close.checklistPending,
        waivedAt: at,
        waivedBy: options.actor || 'ria',
      }
    }
    next.history.push({ at, from, to, actor: options.actor || 'ria', ...(options.reason ? { reason: String(options.reason) } : {}) })
    next.revision += 1
    next.updatedAt = at
    try {
      assertTicketInvariants(next, this.data.tickets, at)
    } catch (error) {
      return { ok: false, code: error.code || 'invalid_ticket', message: error.message, ticket }
    }
    Object.assign(ticket, next)
    this.save()
    // ticket.state is emitted from this single write entry, after the commit,
    // so every transition (resume, block, done, archive-related) is covered.
    this.emitRouterEvent({
      event: 'ticket.state',
      ticketId,
      sessionId: String(ticket.executor || '').startsWith('session-') ? ticket.executor : null,
      actor: options.actor || 'ria',
      reason: options.reason || '',
      payload: { from, to, waitingOn: ticket.waitingOn },
    })
    // Managed Executor ownership follows every committed transition, including
    // cancellation/merge paths that do not go through ria_executor_report.
    this.postCommit(() => {
      try { if (typeof this.onTicketTransition === 'function') this.onTicketTransition(ticket, { from, to, reason: options.reason || '' }) } catch { /* lifecycle is post-commit */ }
    })
    if (to !== 'open' && ticket.dependsOn.length) {
      this.emitQueueEvent({ kind: 'invalidate', ticketId: ticket.ticketId, readyAt: previousReadyAt, at })
    }
    if (ticket.dependsOn.length) this.syncTicketDependencies(ticketId, { at, forceWake: to === 'open' })
    this.syncDependents(ticketId, { at })
    if (isTerminal(to) && ticket.parentTicketId) this.aggregateParent(ticket.parentTicketId)
    return { ok: true, ticket }
  }

  /**
   * Recompute a forked parent after one of its children changed. A parent only
   * converges once every child stopped; priority is blocked > failed >
   * cancelled > done (a blocked child means the user must act, which should not
   * be reported as a failure).
   */
  aggregateParent(parentId) {
    const parent = this.ticket(parentId)
    if (!parent || parent.status !== 'forked') return parent
    const children = parent.childTicketIds.map(id => this.ticket(id)).filter(Boolean)
    if (children.length === 0 || children.some(child => !isTerminal(child.status))) return parent
    const count = status => children.filter(child => child.status === status).length
    const total = children.length
    const at = now()
    const parentPending = checklistPendingSummary(parent.checklist)
    const autoWaiver = parentPending.pendingCount
      ? '所有子工单已收敛，自动关闭父工单；' + parentPending.pendingCount + '/' + parentPending.total + ' 项 checklist 未完成'
      : ''
    if (count('blocked') > 0) {
      const blocked = children.filter(child => child.status === 'blocked').map(child => child.ticketId)
      const moved = this.transitionTicket(parentId, 'blocked', {
        actor: 'system',
        reason: 'children blocked',
        waitingOn: 'user',
        executor: parent.executor || 'self',
        blockedReason: clipText('子任务阻塞：' + blocked.join(', '), 500),
      })
      return moved.ok ? moved.ticket : parent
    }
    if (count('failed') > 0) {
      const failed = count('failed')
      const moved = this.transitionTicket(parentId, 'failed', {
        actor: 'system',
        reason: 'children failed',
        executor: parent.executor || 'self',
        failure: { code: 'child_failed', message: failed + '/' + total + ' 个子任务失败', at },
      })
      return moved.ok ? moved.ticket : parent
    }
    if (count('cancelled') > 0) {
      const cancelled = count('cancelled')
      const moved = this.transitionTicket(parentId, 'cancelled', {
        actor: 'system',
        reason: 'children cancelled',
        executor: parent.executor || 'self',
        resolution: {
          kind: 'control',
          reason: cancelled + '/' + total + ' 个子任务被取消，' + count('done') + ' 个完成',
          ...(autoWaiver ? { waiver: autoWaiver } : {}),
        },
      })
      return moved.ok ? moved.ticket : parent
    }
    const moved = this.transitionTicket(parentId, 'done', {
      actor: 'system',
      reason: 'all children done',
      executor: parent.executor || 'self',
      resolution: { kind: 'done', summary: '所有子任务完成（' + total + ' 个）', ...(autoWaiver ? { waiver: autoWaiver } : {}) },
    })
    return moved.ok ? moved.ticket : parent
  }

  /**
   * Count one automatic startup recovery for a ticket. Only startup calls this;
   * a successful dispatch, a user answer, or a reopen resets the count.
   */
  bumpRecovery(ticketId, at = now()) {
    const ticket = this.ticket(ticketId)
    if (!ticket) return undefined
    ticket.recovery = { ...ticket.recovery, count: ticket.recovery.count + 1, lastAt: at }
    ticket.revision += 1
    ticket.updatedAt = at
    this.save()
    return ticket
  }

  bumpNudge(ticketId) {
    const ticket = this.ticket(ticketId)
    if (!ticket) return undefined
    ticket.nudgeCount += 1
    ticket.updatedAt = now()
    ticket.revision += 1
    this.save()
    return ticket
  }

  addFeedback(input) {
    const at = Number.isFinite(input.at) ? input.at : now()
    const body = [...String(input.body || '')].slice(0, FEEDBACK_BODY_LIMIT).join('')
    if (!body) return undefined
    const recent = this.data.ticketFeedback
      .filter(item => item.ticketId === input.ticketId && item.kind === input.kind && (item.code || '') === (input.code || '') && (item.executorTurn || 0) === (input.executorTurn || 0))
      .sort((a, b) => b.at - a.at)[0]
    if (recent && at - recent.at < FEEDBACK_DEDUPE_MS) return recent
    const record: Record<string, any> = {
      feedbackId: newId('fb_'),
      ticketId: input.ticketId,
      kind: input.kind,
      code: input.code || '',
      body,
      at,
      card: Boolean(input.card),
      mirror: Boolean(input.mirror),
    }
    if (Number.isSafeInteger(input.turn)) record.turn = input.turn
    if (Number.isSafeInteger(input.executorTurn)) record.executorTurn = input.executorTurn
    this.data.ticketFeedback.push(record)
    const ticket = this.ticket(input.ticketId)
    if (ticket) ticket.feedback = { lastAt: at, lastKind: input.kind }
    if (this.data.ticketFeedback.length > 1000) this.data.ticketFeedback.splice(0, this.data.ticketFeedback.length - 1000)
    this.save()
    return record
  }

  ticketFeedbacks(sessionId, since) {
    const cutoff = Number.isFinite(since) ? since : 0
    const ria = String(sessionId || '')
    return this.data.ticketFeedback.filter(item => item.at > cutoff).map(item => {
      const ticket = this.ticket(item.ticketId)
      return {
        ...item,
        ...(ticket ? { sessionId: ria, goal: ticket.goal, status: ticket.status } : {}),
      }
    })
  }

  // --- terminal ticket archive -------------------------------------------
  //
  // SQLite is the only archive authority: archived_at moves a row out of the
  // hot set. The JSON fallback has no archive side file; it keeps hot tickets.

  archiveRecord(ticket) {
    const feedback = this.data.ticketFeedback.filter(item => item.ticketId === ticket.ticketId)
    const attempts = Array.isArray(ticket.attempts) ? ticket.attempts : []
    const lastAttempt = attempts[attempts.length - 1]
    const checklist = normalizeChecklist(ticket.checklist)
    const pendingChecklist = checklist.filter(item => !item.done).map(item => item.text)
    return {
      schema: 1,
      ticketId: ticket.ticketId,
      goal: ticket.goal,
      executor: ticket.executor,
      status: ticket.status,
      resolution: ticket.resolution || null,
      failure: ticket.failure || null,
      attempts: {
        count: attempts.length,
        lastAt: lastAttempt ? lastAttempt.at : null,
        lastOutcome: lastAttempt ? lastAttempt.outcome : null,
        lastReason: lastAttempt ? lastAttempt.reason : null,
      },
      recoveryCount: ticket.recovery ? ticket.recovery.count : 0,
      parentTicketId: ticket.parentTicketId || null,
      rootTicketId: ticket.rootTicketId || null,
      forkDepth: ticket.forkDepth || 0,
      childTicketIds: Array.isArray(ticket.childTicketIds) ? [...ticket.childTicketIds] : [],
      checklist: {
        total: checklist.length,
        done: checklist.length - pendingChecklist.length,
        pending: pendingChecklist.slice(0, 5),
      },
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
      closedAt: ticket.closedAt,
      feedback: {
        count: feedback.length,
        lastAt: feedback.length ? feedback[feedback.length - 1].at : null,
        lastText: feedback.length ? feedback[feedback.length - 1].body : '',
      },
      ticket: JSON.parse(JSON.stringify(ticket)),
    }
  }

  archiveClosedTickets() {
    if (!this.runtime) return { archived: 0 }
    const at = now()
    const cutoff = at - TICKET_ARCHIVE_WINDOW_MS
    const terminal = this.data.tickets
      .filter(ticket => isTerminal(ticket.status))
      .sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0))
    const overflow = terminal.filter((ticket, index) => {
      const recent = Number.isFinite(ticket.closedAt) && ticket.closedAt >= cutoff
      return !recent && index >= TICKET_ARCHIVE_KEEP
    }).slice(0, TICKET_ARCHIVE_BATCH)
    if (overflow.length === 0) return { archived: 0 }
    this.runtime.archive(overflow, at)
    const movedIds = new Set(overflow.map(ticket => ticket.ticketId))
    this.data.tickets = this.data.tickets.filter(ticket => !movedIds.has(ticket.ticketId))
    this.save()
    return { archived: movedIds.size }
  }

  historyRecords(options: Record<string, any> = {}) {
    return this.runtime ? this.runtime.archivedRecords(options) : []
  }

  historyTickets(limit = TICKET_HISTORY_LIMIT) {
    const max = Math.max(1, Math.min(200, Number.isSafeInteger(limit) ? limit : TICKET_HISTORY_LIMIT))
    return this.historyRecords().slice(0, max).map(record => ({
      ...ticketSummary(record.ticket),
      archived: true,
    }))
  }

  findArchivedTicket(ticketId) {
    const id = String(ticketId)
    // historyRecords is newest-first, so a reopened-and-rearchived ticket
    // resolves to its latest closure rather than an older file.
    for (const record of this.historyRecords()) {
      if (record.ticket.ticketId === id) return normalizeTicket(record.ticket)
    }
    return undefined
  }

  /**
   * Bring an archived ticket back into ria.json. The caller reopens it through
   * transitionTicket (done/failed/cancelled -> open) so history is preserved
   * and revision increments.
   */
  restoreArchivedTicket(ticketId) {
    const existing = this.ticket(ticketId)
    if (existing) return existing
    const ticket = this.findArchivedTicket(ticketId)
    if (!ticket) return undefined
    this.data.tickets.push(ticket)
    if (this.runtime) this.runtime.restore(ticketId)
    this.save()
    return ticket
  }

  archivedTickets(limit = TICKET_HISTORY_LIMIT) { return this.historyTickets(limit) }

  deliveries() { return this.data.deliveries }
  delivery(deliveryId) { return this.data.deliveries.find(item => item.deliveryId === deliveryId) }

  addDelivery(input) {
    const delivery = {
      deliveryId: newId('del_'),
      targetSessionId: input.targetSessionId,
      requestId: input.requestId,
      ticketId: input.ticketId || undefined,
      content: input.content,
      mode: input.mode || 'queue',
      createdAt: now(),
    }
    this.data.deliveries.push(delivery)
    this.save()
    return delivery
  }

  removeDelivery(deliveryId) {
    this.data.deliveries = this.data.deliveries.filter(item => item.deliveryId !== deliveryId)
    this.save()
  }

  grants() { return this.data.grants }
  grant(grantId) { return this.data.grants.find(item => item.grantId === grantId) }

  addGrant(grant) {
    this.data.grants.push(grant)
    this.save()
    return grant
  }

  updateGrant(grantId, patch) {
    const grant = this.grant(grantId)
    if (!grant) return undefined
    Object.assign(grant, patch)
    this.save()
    return grant
  }

  removeGrant(grantId) {
    this.data.grants = this.data.grants.filter(item => item.grantId !== grantId)
    this.save()
  }

}

