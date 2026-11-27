// dsh-ria host half.
//
// state (the default): a Chat session faces the user, a Global Advisor turns a
// ticket into a WorkOrder, a deterministic Router writes ticket state, and
// managed Executor sessions execute one ticket at a time. Tickets are the durable
// bridge. State lives in DSH_HOME/state/ria: ria.json for tickets and
// deliveries, state.json for Chat/Advisor/executor bindings and reports.
//
// The legacy one-PTC-Ria manager (the fifteen ria_* tools and { state: false })
// is gone: every role, tool surface and state path below is state only.

import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { lastTurnEnd } from './turn-end.mjs'
import { ACTIVE_STATUSES, FEEDBACK_BODY_LIMIT, FEEDBACK_DEDUPE_MS, MAX_CHILDREN, MAX_RECOVERY_ATTEMPTS as TICKET_MAX_RECOVERY_ATTEMPTS, TICKET_STATUSES, TERMINAL_STATUSES, WAITING_ON_BY_STATUS, applyDependencyState, assessDependencies, assertTicketInvariants, canTransition, checklistCloseCheck, checklistPendingSummary, checklistProgress, isTerminal, normalizeAttention, normalizeChecklist, normalizeTicket, transitionError, validateDependencyInput, validateFollowsInput } from './tickets.mjs'
import { TOPIC_BRIEF_LIMIT, TOPIC_TITLE_LIMIT, linkTopic as linkTopicIn, linksForTicket, mergeTopicLinks, newTopicId, normalizeLinks, normalizeProjectKey, normalizeTopic, normalizeTopicTags, normalizeTopics, primaryTopicForTicket, topicProgressCounts, topicSummaryInfo, unlinkTopic as unlinkTopicIn } from './topics.mjs'
import { GrantService } from './grants.mjs'
import { BOARD_TOPIC_GROUP_LIMIT, selectRecentCompleted } from './board-completed.mjs'
import { RIA_REQUEST_PREFIX, isRiaRequestId } from './channels/request-ids.mjs'
import { handleRiaHttp } from './http/router.mjs'
import { BoardSseHub } from './board/sse-hub.mjs'
import { installBoardMethods } from './board/board-methods.mjs'
import { installReflectionMethods } from './reflection/service-methods.mjs'
import {
  STYLE_SETTINGS_DEFAULTS,
  STYLE_PRESETS,
  WECHAT_CLAW_IMAGE_FIXED,
  REFLECTION_SETTINGS_DEFAULTS,
  REFLECTION_TIME_PATTERN,
  REFLECTION_WEEKDAYS,
  REFLECTION_DAY_MS,
  normalizeRelaySettings,
  normalizeStyleSettings,
  voicePrompt,
  normalizeReflectionSettings,
  normalizeApprovalAutoAllow,
  nextReflectionOccurrence,
  previousReflectionOccurrence,
  reflectionRrule,
  reflectionDueAt,
} from './settings/normalize.mjs'
import { RiaStore } from './store/ria-store.mjs'

export { RiaStore, STYLE_SETTINGS_DEFAULTS, STYLE_PRESETS, normalizeStyleSettings, voicePrompt, normalizeApprovalAutoAllow }

import { WechatService } from './wechat/service.mjs'
import { WechatClawService } from './channels/wechat-claw.mjs'
import { formatFileSize, normalizeWechatClawFileOptions, safeClawFileName } from './channels/wechat-claw-file.mjs'
import { QqBotService } from './channels/qq-bot.mjs'
import { OUTBOX_TICK_MS, Outbox, WECHAT_ASSISTANT_NOTE_KIND } from './outbox.mjs'

export const OUTBOX_STALL_TICKS = 3
export const OUTBOX_BACKLOG_COUNT = 10
export const OUTBOX_BACKLOG_AGE_MS = 2 * 60 * 1000
export const OUTBOX_DEFERRED_ALERT_COUNT = 5
export const OUTBOX_DEFERRED_ALERT_AGE_MS = 2 * 60 * 1000
import { measureText } from './shared/text.mjs'
import { cleanupStaleStateTemps, ensureDir, writeAtomic } from './shared/fs.mjs'
import { captureBoot, installBootExitHooks } from './state/boot-marker.mjs'
import { channelPauseNoticeText, makeNotice, renderNotice } from './core/notice.mjs'
import { routeWithLlm } from './router/index.mjs'
import { Controller } from './core/controller.mjs'
import { isExecutorEligible, rankCandidateExecutors } from './core/executor-pool.mjs'
import { EXECUTOR_RESELECT_LIMIT } from './core/shared.mjs'
import { mergeTags } from './store/tags.mjs'
import { isValidScope, normalizeCognitionSettings, projectKey } from './roles/cognition.mjs'
import { StateWriter } from './state/writer.mjs'
import { TicketRepository } from './state/tickets-repository.mjs'
import { SqliteTicketRuntime } from './state/sqlite/runtime.mjs'
import { migrateRiaControl, RIA_CONTROL_KEYS } from './state/control-migration.mjs'
import { archiveLegacyTicketsLog } from './state/legacy-tickets-log.mjs'
import { transaction as sqliteTransaction } from './state/sqlite/db.mjs'
import { readRoleContext } from './role-context.mjs'
import { readSageContext } from './reflection-sage-context.mjs'
import { DEFAULT_ESCALATION_POLICY, normalizeEscalationPolicy } from './core/risk.mjs'
import { RouterEventLog } from './router-events.mjs'
import { pruneDailyLogs } from './shared/daily-log.mjs'
import { recordInvalidToolInput, validateToolInput } from './tools/input-validation.mjs'
import { REFLECTION_SCHEDULE_PROMPT, REFLECTION_CATCHUP_PROMPT } from './prompts/reflection.mjs'
import { STYLE_BOUNDARIES, STYLE_PRESET_PROMPTS } from './prompts/chat.mjs'
import { REFLECTION_LOCK_TTL_MS, REFLECTION_WATCH_TOPIC_ID, acquireReflectionLock, applyReflectionReportStats, eventTime, insideWindow, isReflectionDate, makeReflectionRun, normalizeEvents, readArchiveSession, sessionArchiveInfo, readMemoryContext, readOutboxContext, readReflectionLock, readReflectionRun, readReflectionState, ensureReflectionMemorySource, reflectionDate, reflectionInstruction, reflectionManualPath, reflectionReportPath, reflectionRunOrdinal, reflectionStatusView, reflectionTitle, reflectionWindow, removeReflectionLock, ticketView, querySession, validateReflectionReport, writeReflectionFinalReport, writeReflectionLock, writeReflectionReport, writeReflectionRun, writeReflectionState, deriveReflectionPhase } from './reflection.mjs'

export const name = 'dsh-ria'
export const inject = ['webServer', 'sessionController', 'workspaceRegistry', 'sandboxPolicy', 'approval', 'agents']

const RIA_PRESET = 'ptc'
const API_PREFIX = '/plugins/dsh-ria/api'
const MAX_RECOVERY_ATTEMPTS = TICKET_MAX_RECOVERY_ATTEMPTS
const DISPATCH_NOTE_HISTORY = 100
const DISPATCH_CONFIRM_TIMEOUT_MS = 60_000
const RECENT_EXECUTOR_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const RECENT_EXECUTOR_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const isPausedError = error => Boolean(error && (error.code === 'WECHAT_PAUSED' || error.name === 'PauseError'))
const errorText = error => String(error && error.message ? error.message : error)
const TICKET_ARCHIVE_WINDOW_MS = 24 * 60 * 60 * 1000
const TICKET_ARCHIVE_KEEP = 50
const TICKET_ARCHIVE_BATCH = 200
const TICKET_HISTORY_LIMIT = 50
// sessionController.state() calls signal.throwIfAborted() unconditionally, so a
// missing signal crashes rather than meaning "no cancellation".
const NEVER_ABORTED = new AbortController().signal
// One durable outbox key per readiness. Boot wakes add a boot id so a restart
// can re-announce an undispatched ticket without colliding with its old wake.
const queueWakeDedupeKey = (ticketId, readyAt, bootId) => {
  const base = 'queue_wake:' + String(ticketId) + ':' + readyAt
  return bootId ? base + ':boot:' + String(bootId) : base
}
// Two one-shot checks after a risky commit: enough to catch a turn that was
// still running, short enough that a lost wake is not silent for minutes.
const READY_VERIFY_DELAYS_MS = [2000, 10000]
// A board prompt is a chat message, not a ticket: keep it short enough that Ria
// can read the whole note in one turn and the board input stays a single line.
const BOARD_ASK_TEXT_LIMIT = 1000
const BOARD_UPLOAD_MAX_BYTES = 10 * 1024 * 1024
const BOARD_UPLOAD_MAX_FILES = 3
const BOARD_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000
const BOARD_UPLOAD_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
  'text/plain', 'text/markdown', 'application/json', 'application/pdf',
])
// WeChat Claw image transfer is always on. The field stays in persisted state so
// older ria.json files still load, but stored false values and PATCHes are ignored.
const REFLECTION_SCHEDULE_TITLE = 'Ria: 定期反思'
const REFLECTION_CATCHUP_TITLE_PREFIX = 'Ria: 反思补跑 '

function recoveryLimitReason() {
  return '自动恢复已达上限（' + MAX_RECOVERY_ATTEMPTS + '/' + MAX_RECOVERY_ATTEMPTS + '），需要用户手动处理'
}
const dshHome = () => process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
const now = () => Date.now()
const newId = prefix => prefix + now().toString(36) + '_' + randomUUID().replace(/-/g, '').slice(0, 10)
const asString = value => typeof value === 'string' ? value.trim() : ''

// The auto-pause copy and its renderer live in core/notice.mjs (kind
// "channel.pause"); this module only queues the structured notice.
function wechatPauseNoticeText(reason) {
  return channelPauseNoticeText('wechat', reason)
}
const WECHAT_AUTO_PAUSE_NOTICE = wechatPauseNoticeText('非微信通道消息')

function clipText(text, limit) {
  const chars = [...String(text)]
  return chars.length > limit ? chars.slice(0, limit).join('') : String(text)
}

/**
 * Tool outputs cross the host's lossless-JSON boundary. Reflection views build
 * optional fields as undefined, which makes the host reject the whole result.
 * Strip those keys and array holes once at the tool boundary so every reflect
 * tool stays safe as new fields are added.
 */
function losslessToolValue(value) {
  if (Array.isArray(value)) {
    const list = []
    for (const item of value) {
      const cleaned = losslessToolValue(item)
      if (cleaned !== undefined) list.push(cleaned)
    }
    return list
  }
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return null
    const record = {}
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      const cleaned = losslessToolValue(item)
      if (cleaned !== undefined) record[key] = cleaned
    }
    return record
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    return Object.is(value, -0) ? 0 : value
  }
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') return undefined
  return value
}


function formatStartedAt(value) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  try {
    return date.toLocaleString('zh-CN', { hour12: false })
  } catch {
    return date.toISOString()
  }
}

function readText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return ''
    throw error
  }
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => {
    if (!part || typeof part !== 'object') return ''
    if (part.type === 'text') return typeof part.text === 'string' ? part.text : ''
    if (part.type === 'image') return '[image]'
    if (part.type === 'file') return '[file' + (part.name ? ' ' + part.name : '') + ']'
    if (part.type === 'tool-call') return '[tool ' + (part.name || 'call') + ']'
    return ''
  }).filter(Boolean).join('\n')
}


/**
 * The last assistant reply of a executor's final turn. The detail panel reads
 * this lazily; it never changes the board payload or the ticket schema.
 */
function lastAssistantResult(records, options = {}) {
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 0 ? options.maxChars : Infinity;
  const list = Array.isArray(records) ? records : []
  const lastTurn = lastTurnEnd(list)
  const turn = lastTurn && Number.isSafeInteger(lastTurn.turn) ? lastTurn.turn : undefined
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
  if (!found) return null
  const chars = [...found.text]
  const result = { text: chars.length > maxChars ? clipText(found.text, maxChars) + '…' : found.text }
  if (found.turn !== undefined) result.turn = found.turn
  else if (turn !== undefined) result.turn = turn
  if (found.at !== undefined) result.at = found.at
  if (lastTurn && lastTurn.outcome) result.outcome = lastTurn.outcome
  return result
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

function sessionTitle(summary) {
  const title = summary && summary.projections && summary.projections.values
    ? summary.projections.values.title
    : undefined
  return typeof title === 'string' ? title.trim() : ''
}

/**
 * Board list title: a bounded one-line summary of the ticket goal.
 *
 * The list endpoint must not ship the whole goal (goals are markdown and often
 * several KB); the card only needs the first sentence. The detail endpoint
 * still returns the untruncated goal when the dialog opens. Keep this helper in
 * one place so the card, the search index and the topic page cannot derive
 * different titles for the same ticket.
 */
function ticketListTitle(goal) {
  const raw = String(goal || '').replace(/\r/g, '').trim()
  if (!raw) return '未命名任务'
  const lines = raw.split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => line.replace(/^#{1,6}\s*/, '').replace(/^[-*+]\s+/, '').trim())
    .filter(Boolean)
  // A goal that opens with a markdown heading ("# 目标") should not title every
  // card "目标": pick the first content line that is not just a section label.
  const generic = /^(目标|任务|需求|背景|goal|task|summary)$/i
  const text = (lines.find(line => !generic.test(line)) || lines[0] || raw).replace(/\s+/g, ' ')
  const first = text.split(/[。！？!?；;]/)[0].trim() || text
  return [...first].length > 80 ? [...first].slice(0, 80).join('') + '…' : first
}

/**
 * The turn that is still open in this session, or null after its turn/end.
 * Used by the outbox: a dispatch card may only be attached to an open turn, so
 * a queued note waits for the next one instead of being recorded against a
 * finished turn where no client would show it.
 */
/** Stable identity of one dispatch confirmation: ticket, text and turn. */
function sideEffectKey(ticketId, note, turn) {
  return {
    ticketId: ticketId ? String(ticketId) : '',
    note: typeof note === 'string' ? note : String(note == null ? '' : note),
    turn: Number.isSafeInteger(turn) ? turn : null,
  }
}

function activeTurnNumber(session) {
  if (!session || typeof session.snapshotEvents !== 'function') return null
  let events
  try { events = session.snapshotEvents() } catch { return null }
  if (!Array.isArray(events)) return null
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (!event) continue
    if (event.type === 'turn/end') return null
    if (event.type === 'turn/start') {
      return Number.isSafeInteger(event.data && event.data.turn) ? event.data.turn : null
    }
  }
  return null
}

export class RiaService {
  constructor(ctx, stateDir, options = {}) {
    this.ctx = ctx
    this.stateDir = stateDir
    this.options = options
    // Read the previous boot marker before anything else touches the directory,
    // then publish this process's marker (cleanExit:false) in its place. The
    // result is the only evidence that separates a restart from a first boot.
    this.boot = captureBoot(stateDir)
    // Retire the write-only ticket archive before the SQLite mirror is created,
    // so a startup mirror cannot recreate it. One-shot and idempotent.
    try { archiveLegacyTicketsLog(this.stateDir, { log: (level, message) => this.log(level, message) }) } catch (error) { this.log && this.log('warn', 'legacy tickets log archive failed: ' + String(error && error.message ? error.message : error)) }
    // Crashed writers can leave state.json.tmp-* siblings; remove only stale
    // ones (10 min) before the store reads/writes state. Never fatal.
    try { this.stateTmpCleanup = cleanupStaleStateTemps(this.stateDir, { log: (level, message) => this.log(level, message) }) } catch (error) { this.stateTmpCleanup = { removed: [], errors: [] }; this.log && this.log('warn', 'state temp cleanup failed: ' + String(error && error.message ? error.message : error)) }
    try { migrateRiaControl({ stateDir }) } catch (error) { this.log && this.log('warn', 'ria control migration failed: ' + String(error && error.message ? error.message : error)) }
    // SQLite is the only runtime store. Open it unconditionally; a missing DB
    // is a hard startup failure rather than an implicit JSON fallback.
    this.runtime = new SqliteTicketRuntime({ stateDir, log: (level, message) => this.log(level, message) })
    this.store = new RiaStore(stateDir, { runtime: this.runtime })
    this.writer = new StateWriter({
      transaction: task => this.tickets ? this.tickets.transaction(task) : task(),
      onError: error => this.log('warn', 'post-commit notification failed: ' + String(error && error.message ? error.message : error)),
    })
    this.tickets = new TicketRepository(this.store, this.writer, {
      transaction: task => this.runtime ? sqliteTransaction(this.runtime.db, task) : task(),
    })
    // Process-level event stream for the dispatch chain; ticket.state is fed by
    // RiaStore.transitionTicket through onRouterEvent below.
    this.routerEvents = new RouterEventLog({
      stateDir,
      log: (level, message) => this.log(level, 'router-events: ' + message),
    })
    if (this.stateTmpCleanup && this.stateTmpCleanup.removed.length) {
      try {
        this.routerEvents.append({
          event: 'state.tmp_cleanup', ticketId: null, sessionId: '', actor: 'system',
          reason: 'stale state.json temporary files removed', payload: {
            count: this.stateTmpCleanup.removed.length,
            files: this.stateTmpCleanup.removed.map(item => item.name),
          },
        })
      } catch (error) { this.log && this.log('warn', 'could not record state.tmp_cleanup: ' + String(error && error.message ? error.message : error)) }
    }
    this.store.onRouterEvent = event => this.routerEvents.append(event)
    try {
      const voiceMigration = this.store.migrateCognitionVoice()
      if (voiceMigration.moved) this.routerEvent({ event: 'settings.voice.migrated', ticketId: null, sessionId: '', actor: 'system', reason: 'legacy cognition.voice moved to style', payload: { from: 'cognition.voice', to: 'settings.style' } })
    } catch (error) { this.log('warn', 'voice settings migration failed: ' + String(error && error.message ? error.message : error)) }
    this.outbox = new Outbox(join(stateDir, 'outbox.json'), {
      now: typeof options.now === 'function' ? options.now : undefined,
      log: (level, message) => this.log(level, 'outbox: ' + message),
    })
    this.store.onQueueEvent = event => this.handleQueueEvent(event)
    this.store.onTicketsCommitted = () => this.onTicketsCommitted()
    this.store.onTicketTransition = (ticket, transition) => {
      try {
        if (ticket && ['done', 'failed', 'cancelled'].includes(ticket.status)) this.updateReflectionStateFromTicket(ticket.ticketId, ticket.status)
      } catch (error) { this.log('warn', 'reflection state update failed: ' + String(error && error.message ? error.message : error)) }
      try { if (this.controller) this.controller.onTicketTransition(ticket, transition) } catch (error) {
        this.log('warn', 'executor lifecycle update failed for ' + ticket.ticketId + ': ' + String(error && error.message ? error.message : error))
      }
    }
    // Browsers cannot see the host event bus, so the board overlay subscribes
    // to a same-origin SSE stream. Every committed store write bumps the
    // revision; the client coalesces the resulting events before refetching.
    this.boardSse = new BoardSseHub()
    this.boardStreams = this.boardSse.streams
    // 5s single-flight-ish cache: both board and executors enumerate the same
    // host Session list. Title changes explicitly invalidate it below.
    this.sessionListCache = null
    this.sessionListCacheAt = 0
    this.sessionListCacheTtlMs = 5000
    this.readyChecks = new Map()
    this.publishingReady = false
    this.dependencyReconciling = false
    this.queuePumpSuspended = true
    this.currentRiaTurn = undefined
    this.pumping = undefined
    this.pumpAgain = false
    this.outboxTimer = undefined
    this.outboxTickRunning = undefined
    this.outboxNoProgressTicks = 0
    this.outboxProgressKey = ''
    this.outboxBacklogKey = ''
    this.outboxDeferredAlertKey = ''
    this.dispatchPending = new Map()
    this.dispatchConfirmBlocked = new Set()
    this.installed = new WeakSet()
    this.disposers = []
    this.reflections = new Map()
    this.reflectionBindings = new Map()
    this.reflectionInstalled = new WeakSet()
    this.reflectionDisposers = new Map()
    this.reflectionSeenRefs = new Map()
    this.reflectionActivity = new Map()
    this.reflectionScheduleError = null
    this.schedule = undefined
    if (typeof ctx.inject === 'function') {
      this.scheduleFiber = ctx.inject(['schedule'], scheduleCtx => {
        const schedule = typeof scheduleCtx.get === 'function' ? scheduleCtx.get('schedule') : scheduleCtx.schedule
        this.schedule = schedule
        if (this.started && schedule) {
          void this.reflectionDueCheck('schedule-ready').catch(error => {
            this.log('warn', 'reflection due check after schedule injection failed: ' + String(error && error.message ? error.message : error))
          })
          void this.reflectionStartupCheck().catch(error => {
            this.log('warn', 'reflection schedule sync failed: ' + String(error && error.message ? error.message : error))
          })
        }
        if (typeof scheduleCtx.effect === 'function') {
          scheduleCtx.effect(() => () => {
            if (this.schedule === schedule) this.schedule = undefined
          }, 'dsh-ria: reflection schedule')
        }
      })
    }
    // Router preview is optional. Capture the host llm service when present
    // without making it a hard dependency of the existing Ria plugin.
    this.routerLlm = undefined
    this.routerLlmFiber = undefined
    if (typeof ctx.inject === 'function') {
      this.routerLlmFiber = ctx.inject(['llm'], llmCtx => {
        const llm = typeof llmCtx.get === 'function' ? llmCtx.get('llm') : llmCtx.llm
        this.routerLlm = llm
        if (typeof llmCtx.effect === 'function') {
          llmCtx.effect(() => () => {
            if (this.routerLlm === llm) this.routerLlm = undefined
          }, 'dsh-ria: router llm')
        }
      })
    }
    this.creatingId = undefined
    this.ensuring = undefined
    this.started = false
    this.grants = new GrantService({
      ctx,
      store: this.store,
      stateDir,
      isExecutor: sessionId => this.isExecutor(sessionId),
      log: (level, message) => this.log(level, 'grant: ' + message),
    })
    // currentRiaTurn is set by turn/start and cleared by turn/end for Ria's
    // own session only. It is the same signal the outbox uses to decide
    // whether a note can join the active turn.
    const isRiaBusy = () => Number.isSafeInteger(this.currentRiaTurn)
    this.wechat = new WechatService({
      ctx,
      stateDir,
      ensureRia: () => this.ensure().then(result => result.sessionId),
      getRiaId: () => this.store.riaSessionId,
      log: (level, message) => this.log(level, 'wechat: ' + message),
      isRiaBusy,
      markdownFile: options.markdownFile,
      wechatImage: options.wechatImage,
      imageBufferOptions: () => this.options.channels?.wechat?.imageBuffer,
      onChannelEvent: event => this.routerEvent(event),
      autoPauseEnabled: () => this.store.settings().wechatAutoPause,
      onAutoPause: status => this.notifyWechatAutoPause(status),
      onAutoPauseEvent: info => this.recordAutoPauseEvent('wechat', info),
      onResume: (status, info) => this.handleWechatResume(status, info),
      onHumanMessage: at => this.store.noteHumanMessage(at),
      getOutboxStats: () => this.outbox.outboxStats(),
    })
    this.wechatClaw = new WechatClawService({
      ctx,
      stateDir,
      ensureRia: () => this.ensure().then(result => result.sessionId),
      getRiaId: () => this.store.riaSessionId,
      log: (level, message) => this.log(level, 'wechat-claw: ' + message),
      isRiaBusy,
      imageOptions: () => this.store.settings().wechatClawImage,
      fileOptions: () => this.channelFileOptions('wechat-claw'),
      imageBufferOptions: () => this.options.channels?.['wechat-claw']?.imageBuffer,
      onChannelEvent: event => this.routerEvent(event),
      onAutoPause: status => this.notifyChannelAutoPause('wechat-claw', status),
      onAutoPauseEvent: info => this.recordAutoPauseEvent('wechat-claw', info),
      onResume: (status, info) => this.handleWechatResume(status, info),
      autoPauseEnabled: () => this.store.settings().wechatAutoPause,
      onHumanMessage: at => this.store.noteHumanMessage(at),
      getOutboxStats: () => this.outbox.outboxStats(),
      onAssistantUndelivered: info => this.notifyWechatAssistantFallback(info),
      onInbound: () => this.handleWechatClawInbound(),
      onDegraded: status => this.notifyClawDegraded(status),
      typingOptions: () => {
        const channels = options.channels && typeof options.channels === 'object' ? options.channels : {}
        const claw = channels['wechat-claw']
        return claw && typeof claw === 'object' ? claw.typing : undefined
      },
    })
    this.qqBot = new QqBotService({
      ctx,
      stateDir,
      ensureRia: () => this.ensure().then(result => result.sessionId),
      getRiaId: () => this.store.riaSessionId,
      log: (level, message) => this.log(level, 'qq-bot: ' + message),
      isRiaBusy,
      onAutoPause: status => this.notifyChannelAutoPause('qq-bot', status),
      onAutoPauseEvent: info => this.recordAutoPauseEvent('qq-bot', info),
      autoPauseEnabled: () => this.store.settings().wechatAutoPause,
      onHumanMessage: at => this.store.noteHumanMessage(at),
      typingOptions: () => {
        const channels = options.channels && typeof options.channels === 'object' ? options.channels : {}
        const qq = channels['qq-bot']
        return qq && typeof qq === 'object' ? qq.typing : undefined
      },
    })
    // state is opt-in at construction so direct RiaService users keep the legacy
    // manager unless apply() enables it. Tickets stay in RiaStore either way.
    this.controller = options.state === true ? new Controller(this) : null
    if (this.controller) this.store.onControlSaved = () => {
      this.controller.state.syncRiaControl(this.store)
      this.controller.state.writeControlState(this.controller.state.controlOutput())
    }
  }

  closeStorage() {
    if (this.controller && this.controller.cognition && typeof this.controller.cognition.close === 'function') {
      this.controller.cognition.close()
    }
    if (!this.runtime) return
    this.runtime.close()
  }

  log(level, message) {
    const logger = this.ctx.logger
    if (!logger || typeof logger[level] !== 'function') return
    logger[level]('dsh-ria: %s', message)
  }

  /** Fire-and-forget router event; observability never breaks control flow. */
  routerEvent(event) {
    try {
      if (this.routerEvents) this.routerEvents.append(event)
    } catch (error) {
      this.log('warn', 'could not append router event: ' + String(error && error.message ? error.message : error))
    }
  }

  subscribe() {
    return this.ctx.on('session/event', (session, event) => this.onSessionEvent(session, event))
  }

  /**
   * A real user message is the only safe anchor for a phone-channel resume.
   * Host-injected notices ([Executor idle], [Task intake], queue wakes, scheduled
   * reminders) carry ria_ request ids (legacy host_) and must never move it.
   */
  noteHumanMessageFromEvent(event) {
    const messages = []
    if (event.type === 'user/message') {
      messages.push(event.data && event.data.message ? event.data.message : event.data)
    } else if (event.type === 'agent/inbox/spliced') {
      const inserted = event.data && Array.isArray(event.data.inserted) ? event.data.inserted : []
      messages.push(...inserted)
    }
    let noted = 0
    for (const message of messages) {
      const source = message && message.source
      if (!source || source.kind !== 'user') continue
      const rpcId = typeof message.rpcId === 'string'
        ? message.rpcId
        : (typeof source.rpcId === 'string' ? source.rpcId : '')
      if (!rpcId || isRiaRequestId(rpcId)) continue
      const at = Number.isFinite(message.time) ? message.time : (eventTime(event) || now())
      this.store.noteHumanMessage(at)
      noted += 1
    }
    return noted
  }

  onSessionEvent(session, event) {
    if (event && event.type === 'session/title') this.invalidateSessionList()
    if (this.controller && this.controller.onSessionEvent(session, event)) return
    const riaId = this.store.riaSessionId
    if (!riaId || !session || !event) return
    const header = session.header
    const id = header && header.id !== undefined
      ? String(header.id)
      : (session.id !== undefined ? String(session.id) : '')
    if (event.type === 'turn/start' && id !== String(riaId)) {
      this.confirmExecutorTurnStart(id)
      return
    }
    if (id !== String(riaId)) return
    if (event.type === 'user/message' || event.type === 'agent/inbox/spliced') {
      this.noteHumanMessageFromEvent(event)
    }
    if (event.type === 'turn/start') {
      const turn = event.data && event.data.turn
      if (Number.isSafeInteger(turn)) this.currentRiaTurn = turn
      // A note queued while no turn was active can now be attached to this one.
      void this.pumpOutbox('turn-start')
      return
    }
    // Only abnormal turn ends need host-side cleanup. Completed turns have
    // already been resolved by ria_resolve; intakes survive a crash and are
    // picked up by the next startup instead.
    if (event.type === 'turn/end') {
      const turn = event.data && event.data.turn
      if (!Number.isSafeInteger(turn) || this.currentRiaTurn === turn) this.currentRiaTurn = undefined
      this.closeIntakesForTurn(event.data)
      // Queue signals are prompts, not cards: they must not interleave with the
      // turn that just ended, so they wait for this boundary. Publish first so
      // a wake lost while the turn was running is rebuilt from state.
      this.publishReadyNotices()
      void this.pumpOutbox('turn-end')
    }
  }

  /**
   * Register a dispatch before prompt() is awaited. The executor can open its
   * turn before prompt() resolves, so the turn/start would otherwise be lost.
   */
  registerDispatch(delivery) {
    if (!delivery || !delivery.requestId) return undefined
    const pending = {
      requestId: String(delivery.requestId),
      deliveryId: delivery.deliveryId,
      ticketId: delivery.ticketId || delivery.taskId || '',
      targetSessionId: String(delivery.targetSessionId),
      mode: delivery.mode || 'queue',
      registeredAt: now(),
      confirmedAt: undefined,
    }
    this.dispatchPending.set(pending.requestId, pending)
    return pending
  }

  /** Build the attempt record for a dispatch, preserving an early turn/start. */
  dispatchAttempt(pending) {
    const attempt = { lastRequestId: pending.requestId, startedAt: pending.registeredAt, legacy: false }
    if (pending.mode === 'steer') {
      // Steer injects into the running turn and never emits a new turn/start.
      attempt.confirmedAt = pending.registeredAt
      attempt.immediate = true
    } else if (pending.confirmedAt) {
      attempt.confirmedAt = pending.confirmedAt
    }
    return attempt
  }

  forgetDispatch(requestId) {
    if (requestId) this.dispatchPending.delete(String(requestId))
  }

  /** A executor turn/start confirms every dispatch waiting on that session. */
  confirmExecutorTurnStart(sessionId) {
    const id = String(sessionId || '')
    if (!id || id === String(this.store.riaSessionId || '')) return
    const at = now()
    for (const pending of this.dispatchPending.values()) {
      if (pending.targetSessionId === id && !pending.confirmedAt) pending.confirmedAt = at
    }
    for (const ticket of this.tickets.tickets()) {
      if (ticket.status !== 'working' || String(ticket.executor || '') !== id) continue
      const attempt = ticket.attempt
      if (!attempt || !attempt.lastRequestId || attempt.confirmedAt) continue
      try {
        const confirmed = this.tickets.confirmDispatchAttempt(ticket.ticketId, attempt.lastRequestId, at)
        if (confirmed) {
          this.routerEvent({
            event: 'dispatch.confirmed',
            ticketId: ticket.ticketId,
            sessionId: id,
            actor: 'router',
            reason: 'executor turn/start',
            payload: { executorId: id, requestId: String(attempt.lastRequestId) },
          })
        }
      } catch (error) {
        this.log('warn', 'could not confirm dispatch for ' + ticket.ticketId + ': ' + String(error && error.message ? error.message : error))
      }
    }
  }

  /**
   * Park a working ticket whose dispatch was accepted but whose executor never
   * opened a turn. This is deliberately driven by durable timestamps, not by a
   * single setTimeout, so a restart still catches an expired dispatch.
   */
  reconcileDispatchConfirmations(reason = 'tick') {
    const riaId = String(this.store.riaSessionId || '')
    const at = now()
    let blocked = 0
    for (const ticket of this.tickets.tickets()) {
      if (ticket.status !== 'working') continue
      if (riaId && String(ticket.executor || '') === riaId) continue
      const attempt = ticket.attempt
      if (!attempt || !attempt.lastRequestId || attempt.confirmedAt) continue
      const startedAt = Number.isFinite(attempt.startedAt) ? attempt.startedAt : ticket.updatedAt
      if (!Number.isFinite(startedAt) || at - startedAt < DISPATCH_CONFIRM_TIMEOUT_MS) continue
      // One-time evidence check, not a watcher: a durable progress record that
      // is at least as new as the dispatch proves the executor did start. This
      // covers lost turn/start events and older builds that never confirmed
      // from state events. Genuinely silent dispatches still fall through to the
      // timeout below.
      if (ticket.progress && Number.isFinite(ticket.progress.lastEventAt) && ticket.progress.lastEventAt >= startedAt) {
        try {
          if (this.tickets.confirmDispatchAttempt(ticket.ticketId, attempt.lastRequestId, at)) continue
        } catch (error) {
          this.log('warn', 'could not confirm dispatch for ' + ticket.ticketId + ' from progress: ' + String(error && error.message ? error.message : error))
        }
      }
      const requestId = String(attempt.lastRequestId)
      const key = ticket.ticketId + ':' + requestId
      if (this.dispatchConfirmBlocked.has(key)) continue
      const message = '派发被接受但 60 秒内未开始执行（requestId ' + requestId + '）'
      const moved = this.tickets.transitionTicket(ticket.ticketId, 'blocked', {
        actor: 'host',
        reason: 'dispatch was not confirmed by a executor turn',
        waitingOn: 'environment',
        executor: ticket.executor || 'self',
        blockedReason: message,
        failure: { code: 'dispatch_unconfirmed', message, at },
      })
      if (!moved.ok) {
        this.log('warn', 'could not block unconfirmed dispatch ' + ticket.ticketId + ': ' + moved.code + ' ' + moved.message)
        continue
      }
      this.dispatchConfirmBlocked.add(key)
      blocked += 1
      this.routerEvent({
        event: 'dispatch.blocked',
        ticketId: ticket.ticketId,
        sessionId: ticket.executor || 'self',
        actor: 'router',
        reason: 'dispatch was not confirmed by a executor turn',
        payload: { executorId: ticket.executor || 'self', requestId, message, source: reason },
      })
      this.log('warn', 'dispatch for ' + ticket.ticketId + ' was not confirmed by ' + (ticket.executor || 'executor') + ' within ' + DISPATCH_CONFIRM_TIMEOUT_MS + 'ms (' + reason + ', requestId ' + requestId + ')')
      const note = '⚠️ 工单 ' + ticket.ticketId + ' 已派发给 executor ' + (ticket.executor || '未知') + '，但 60 秒内没有开始执行。可能已归档、队列卡住或会话异常。requestId=' + requestId + '，executor=' + (ticket.executor || '未知') + '。已把工单标为 blocked（waitingOn=environment），请检查后重新派发或把它改回 open。'
      try {
        const noteId = newId('note_')
        const queued = this.outbox.enqueue({
          kind: 'dispatch_unconfirmed',
          dedupeKey: 'dispatch_unconfirmed:' + ticket.ticketId + ':' + requestId,
          payload: { noteId, sessionId: riaId, note, isTicket: true, ticketId: ticket.ticketId },
        })
        const effective = queued && queued.entry && queued.entry.payload && queued.entry.payload.noteId ? queued.entry.payload.noteId : noteId
        this.notifyDispatchNote(note, true, ticket.ticketId, effective)
      } catch (error) {
        this.log('warn', 'could not queue dispatch-unconfirmed alert for ' + ticket.ticketId + ': ' + String(error && error.message ? error.message : error))
      }
    }
    return blocked
  }

  /** The store calls this at the end of every committed state write. */
  onTicketsCommitted() {
    // Broadcast before the ready-notice guard: dependency reconciliation may
    // skip intermediate wakes, but an open board still needs the new counts.
    this.publishBoardChange()
    // reconcileDependencies emits a boot-scoped wake for each ticket it makes
    // ready. Publishing from the intermediate saves would enqueue a second,
    // no-boot wake for the same readiness; startup publishes once afterwards.
    if (this.dependencyReconciling) return
    try {
      this.publishReadyNotices()
    } catch (error) {
      this.log('warn', 'ready notice publish failed: ' + String(error && error.message ? error.message : error))
    }
  }

  get boardRevision() { return this.boardSse.revision }
  set boardRevision(value) { this.boardSse.revision = value }
  get boardChangedAt() { return this.boardSse.changedAt }
  set boardChangedAt(value) { this.boardSse.changedAt = value }

  publishBoardChange() { this.boardSse.bump() }
  openBoardStream(req, res) { this.boardSse.open(req, res) }
  closeBoardStream(stream) { this.boardSse.close(stream) }
  shutdownBoardStreams() { this.boardSse.shutdown() }

  /**
   * State is the source of truth for readiness. A ready ticket whose
   * readyNotifiedAt is still null has never reached Ria: the callback may not
   * have been wired, its enqueue may have been lost, or delivery may have
   * failed. Rebuild the wake from committed state and pump. Returns how many
   * wakes were newly enqueued. This is idempotent and is called from the store
   * commit hook, startup, and Ria turn end.
   */
  publishReadyNotices(options = {}) {
    if (this.publishingReady) return 0
    const onlyTicketId = typeof options.ticketId === 'string' ? options.ticketId : ''
    this.publishingReady = true
    try {
      let enqueued = 0
      let candidates = 0
      for (const ticket of this.tickets.tickets()) {
        if (onlyTicketId && ticket.ticketId !== onlyTicketId) continue
        if (ticket.status !== 'open' || ticket.waitingOn !== 'ria') continue
        if (!Number.isFinite(ticket.readyAt) || Number.isFinite(ticket.readyNotifiedAt)) continue
        if (!Array.isArray(ticket.dependsOn) || ticket.dependsOn.length === 0) continue
        candidates += 1
        const existing = this.outbox.all().find(entry => entry.kind === 'queue_wake' &&
          entry.payload && entry.payload.ticketId === ticket.ticketId && entry.payload.readyAt === ticket.readyAt)
        if (existing) {
          // The wake was accepted but the notified stamp did not persist. Mark it
          // rather than delivering the same readiness twice.
          if (existing.status === 'delivered') {
            this.tickets.markReadyNotified(ticket.ticketId, ticket.readyAt)
            this.log('warn', 'queue wake for ' + ticket.ticketId + ' was delivered but not stamped; marked readyNotifiedAt (readyAt=' + ticket.readyAt + ')')
          } else {
            this.scheduleReadyCheck(ticket.ticketId, ticket.readyAt)
          }
          continue
        }
        this.outbox.enqueue({
          kind: 'queue_wake',
          dedupeKey: queueWakeDedupeKey(ticket.ticketId, ticket.readyAt, null),
          payload: { ticketId: ticket.ticketId, readyAt: ticket.readyAt, bootId: null },
        })
        enqueued += 1
        const age = Math.max(0, now() - ticket.readyAt)
        this.log('warn', 'queue wake for ' + ticket.ticketId + ' was missing; published from state (readyAt=' + ticket.readyAt + ', age=' + age + 'ms)')
        this.scheduleReadyCheck(ticket.ticketId, ticket.readyAt)
      }
      if (candidates && !this.queuePumpSuspended) void this.pumpOutbox('ready-publish')
      return enqueued
    } finally {
      this.publishingReady = false
    }
  }

  /**
   * Short-lived verification for one readiness. Two one-shot timers only; each
   * pass looks at one ticket and its wake, never the whole table.
   */
  scheduleReadyCheck(ticketId, readyAt) {
    const id = String(ticketId || '')
    if (!id || !Number.isFinite(readyAt)) return
    const current = this.readyChecks.get(id)
    if (current && current.readyAt === readyAt) return
    if (current) this.clearReadyCheck(id, current.readyAt)
    const record = { readyAt, timers: new Set() }
    this.readyChecks.set(id, record)
    for (const delay of READY_VERIFY_DELAYS_MS) {
      const timer = setTimeout(() => {
        record.timers.delete(timer)
        try {
          this.verifyReadyNotice(id, readyAt)
        } catch (error) {
          this.log('warn', 'ready notice verification failed for ' + id + ': ' + String(error && error.message ? error.message : error))
        } finally {
          if (record.timers.size === 0 && this.readyChecks.get(id) === record) this.readyChecks.delete(id)
        }
      }, delay)
      if (typeof timer.unref === 'function') timer.unref()
      record.timers.add(timer)
    }
  }

  clearReadyCheck(ticketId, readyAt) {
    const id = String(ticketId || '')
    const record = this.readyChecks.get(id)
    if (!record || record.readyAt !== readyAt) return
    for (const timer of record.timers) clearTimeout(timer)
    this.readyChecks.delete(id)
  }

  verifyReadyNotice(ticketId, readyAt) {
    const ticket = this.tickets.ticket(ticketId)
    if (!ticket || ticket.readyAt !== readyAt || ticket.status !== 'open' || ticket.waitingOn !== 'ria' || Number.isFinite(ticket.readyNotifiedAt)) {
      this.clearReadyCheck(ticketId, readyAt)
      return
    }
    const existing = this.outbox.all().find(entry => entry.kind === 'queue_wake' &&
      entry.payload && entry.payload.ticketId === ticketId && entry.payload.readyAt === readyAt)
    if (existing && existing.status === 'delivered') {
      this.tickets.markReadyNotified(ticketId, readyAt)
      this.log('warn', 'queue wake for ' + ticketId + ' was delivered but not stamped; marked readyNotifiedAt (readyAt=' + readyAt + ')')
      this.clearReadyCheck(ticketId, readyAt)
      return
    }
    this.publishReadyNotices({ ticketId })
  }

  /** Turn store dependency transitions into durable queue signals. */
  handleQueueEvent(event) {
    if (!event || typeof event !== 'object' || typeof event.ticketId !== 'string' || !event.ticketId) return
    const ticketId = event.ticketId
    if (event.kind === 'ready') {
      const readyAt = Number.isFinite(event.readyAt) ? event.readyAt : null
      if (readyAt === null) return
      const dedupeKey = queueWakeDedupeKey(ticketId, readyAt, event.bootId)
      this.outbox.enqueue({
        kind: 'queue_wake',
        dedupeKey,
        payload: { ticketId, readyAt, bootId: event.bootId || null },
      })
      if (!this.queuePumpSuspended) void this.pumpOutbox('queue-ready')
      return
    }
    if (event.kind === 'blocked') {
      const alerts = Array.isArray(event.alerts) ? event.alerts : []
      const signature = alerts.map(alert => alert.ticketId + ':' + alert.status).join(',')
      if (!signature) return
      this.outbox.enqueue({
        kind: 'queue_blocked',
        dedupeKey: 'queue_blocked:' + ticketId + ':' + signature,
        payload: { ticketId, alerts },
      })
      if (!this.queuePumpSuspended) void this.pumpOutbox('queue-blocked')
      return
    }
    if (event.kind === 'invalidate') {
      // Drop only the wake for the readiness being invalidated. A newer wake
      // (different readyAt) is still valid and must survive a stale event.
      // With no readyAt the invalidation is unqualified and clears every wake
      // for this ticket. The next publish point restores anything still due.
      const readyAt = Number.isFinite(event.readyAt) ? event.readyAt : null
      this.outbox.removeWhere(entry => entry.kind === 'queue_wake' && entry.payload && entry.payload.ticketId === ticketId &&
        (readyAt === null || entry.payload.readyAt === readyAt))
      this.outbox.removeWhere(entry => entry.kind === 'queue_blocked' && entry.payload && entry.payload.ticketId === ticketId)
    }
  }

  /**
   * Host-side intake enforcement. Two hooks, both scoped to Ria's own agent:
   *
   * 1. agent/pre-step captures every real user message as an intake ticket and
   *    appends a [Task intake] notice to the same step. Capturing before the
   *    model sees the message is what makes "every user message has a home" a
   *    fact rather than a prompt request.
   * 2. agent/turn-stopping reminds once via agent.steer(); a second stop with
   *    an unresolved intake parks it as blocked and shows a card.
   */
  subscribeIntake() {
    const disposePreStep = this.ctx.on('agent/pre-step', (payload, next) => this.onPreStep(payload, next))
    const disposeTurnStopping = this.ctx.on('agent/turn-stopping', payload => this.onTurnStopping(payload))
    return () => {
      try { disposePreStep() } catch { /* already removed */ }
      try { disposeTurnStopping() } catch { /* already removed */ }
    }
  }

  isRiaAgent(agent) {
    const riaId = this.store.riaSessionId
    return Boolean(riaId && agent && String(agent.id) === String(riaId))
  }

  hostMessage(text, form) {
    return {
      id: 'msg_' + randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: String(text) }],
      source: { kind: 'ria-task-host', form, rpcId: RIA_REQUEST_PREFIX + randomUUID() },
    }
  }

  subscribeState() {
    const disposePreStep = this.ctx.on('agent/pre-step', (payload, next) => this.controller.onPreStep(payload, next))
    // Read-only notices for ordinary sessions parked on an approval/question.
    // The controller prepends these waterfalls and always delegates with next().
    const disposeBlockedNotices = this.controller.subscribeBlockedNotices()
    return () => {
      try { disposePreStep() } catch { /* already removed */ }
      try { disposeBlockedNotices() } catch { /* already removed */ }
    }
  }

  async onPreStep(payload, next) {
    if (this.controller) return await this.controller.onPreStep(payload, next)
    const decision = await next()
    if (!decision || decision.kind !== 'enter') return decision
    if (!this.isRiaAgent(payload && payload.agent)) return decision
    const messages = Array.isArray(decision.messages) ? decision.messages : []
    const fresh = []
    for (const message of messages) {
      const source = message && message.source
      if (!source || source.kind !== 'user') continue
      if (isRiaRequestId(source.rpcId)) continue
      let captured
      try {
        captured = this.tickets.captureIntake({
          sessionId: this.store.riaSessionId,
          turn: payload.turn,
          message,
        })
      } catch (error) {
        // A silent capture failure would break the only guarantee the task
        // model makes. Surface it instead of letting the turn continue.
        this.log('error', 'could not capture intake: ' + String(error && error.message ? error.message : error))
        throw error
      }
      if (captured && !captured.deduped) fresh.push(captured.ticket)
    }
    if (fresh.length === 0) return decision
    const notice = this.intakeNotice(fresh)
    return { ...decision, messages: [...messages, this.hostMessage(notice, 'notice')] }
  }

  intakeNotice(tickets) {
    const ids = tickets.map(ticket => ticket.ticketId)
    const candidates = this.tickets.intakeCandidates(ids)
    const lines = ['[Task intake] 本 turn 登记了 ' + tickets.length + ' 条用户消息，请用 ria_resolve 逐条给出归宿：']
    for (const ticket of tickets) {
      const label = clipText(ticket.origin && ticket.origin.text ? ticket.origin.text : ticket.goal, 120).replace(/\s+/g, ' ')
      const options = candidates.length
        ? candidates.map(item => item.ticketId + '（' + clipText(item.goal, 30).replace(/\s+/g, ' ') + (item.status === 'blocked' && item.waitingOn === 'user' ? '，等你回答' : '') + '）').join(' / ')
        : ''
      lines.push('- ' + ticket.ticketId + ' | "' + label + '" | 候选: 新建' + (options ? ' / ' + options : ''))
    }
    lines.push('规则：answered/work/merge/split/control/blocked 六选一；不要用 ria_ticket 直接改 intake。')
    return lines.join('\n')
  }

  async onTurnStopping(payload) {
    if (this.controller) return
    if (!this.isRiaAgent(payload && payload.agent)) return
    const signal = payload.signal
    if (signal && signal.aborted) return
    const turn = payload.turn
    const intakes = this.tickets.intakesForTurn(turn)
    if (intakes.length === 0) return
    const fresh = intakes.filter(ticket => ticket.nudgeCount === 0)
    if (fresh.length > 0) {
      for (const ticket of fresh) {
        try { this.tickets.bumpNudge(ticket.ticketId) } catch (error) {
          this.log('warn', 'could not record intake nudge: ' + String(error && error.message ? error.message : error))
        }
      }
      const text = [
        '[Task intake reminder] 本轮还有 ' + fresh.length + ' 条用户消息没有归宿：' + fresh.map(ticket => ticket.ticketId).join('、') + '。',
        '请立即调用 ria_resolve 逐条给出 answered/work/merge/control/blocked。',
        '如果确实需要用户补充信息，用 kind=blocked 写明 blockedReason；不要直接结束 turn。',
      ].join('\n')
      try {
        if (payload.agent && typeof payload.agent.steer === 'function') payload.agent.steer(this.hostMessage(text, 'nudge'))
      } catch (error) {
        this.log('warn', 'could not steer the intake reminder: ' + String(error && error.message ? error.message : error))
      }
      return
    }
    for (const ticket of intakes) {
      const body = '这条用户消息没有在本轮得到归宿（已提醒一次），已标记 blocked：' + clipText(ticket.goal, 120)
      this.store.addFeedback({ ticketId: ticket.ticketId, kind: 'blocked', code: 'intake_unresolved', body, card: true, mirror: true, turn, at: now() })
      const moved = this.tickets.transitionTicket(ticket.ticketId, 'blocked', {
        actor: 'host',
        blockedReason: 'Ria 未在 turn 内给出归宿（已提醒一次）',
        waitingOn: 'user',
        executor: ticket.executor || 'self',
      })
      if (!moved.ok) {
        this.log('warn', 'could not block unresolved intake ' + ticket.ticketId + ': ' + moved.code)
        continue
      }
      const noteId = this.appendDispatchNote(payload.agent, body, ticket.ticketId, turn)
      if (noteId) this.notifyDispatchNote(body, true, ticket.ticketId, noteId)
    }
    void this.pumpOutbox('turn-stopping')
  }

  /**
   * Turn-end safety net for intakes the model never resolved. A user-cancelled
   * turn cancels them (there is no work to resume); a turn that errored parks
   * them as blocked with a reason. Other abnormal endings (shutdown/disposal)
   * leave the intake for startup recovery.
   */
  closeIntakesForTurn(data) {
    const turn = data && Number.isSafeInteger(data.turn) ? data.turn : undefined
    if (turn === undefined) return
    const reason = data && data.reason
    const kind = reason && typeof reason === 'object' && typeof reason.kind === 'string' ? reason.kind : ''
    const cancelKind = reason && typeof reason === 'object' && reason.reason && typeof reason.reason === 'object' ? reason.reason.kind : ''
    const intakes = this.tickets.intakesForTurn(turn)
    if (intakes.length === 0) return
    for (const ticket of intakes) {
      if (kind === 'aborted' && cancelKind === 'user') {
        this.tickets.transitionTicket(ticket.ticketId, 'cancelled', {
          actor: 'user',
          executor: ticket.executor || 'self',
          resolution: { kind: 'aborted', reason: '用户中止了这一轮' },
        })
      } else if (kind === 'error') {
        const body = '这一轮异常结束，用户消息没有归宿，已标记 blocked：' + clipText(ticket.goal, 120)
        this.store.addFeedback({ ticketId: ticket.ticketId, kind: 'blocked', code: 'turn_failed', body, card: true, mirror: true, turn, at: now() })
        this.tickets.transitionTicket(ticket.ticketId, 'blocked', {
          actor: 'host',
          executor: ticket.executor || 'self',
          blockedReason: '本轮异常结束（' + (reason && reason.error && reason.error.message ? String(reason.error.message) : 'error') + '），尚未给出归宿',
          waitingOn: 'user',
        })
      }
    }
  }

  onAgentCreated(agent) {
    const id = String(agent.id)
    if (this.controller) {
      if (this.controller.onAgentCreated(agent)) {
        // A bound reflection Executor can be resolved again (cold session); its
        // scoped ria_reflect_* tools must be reinstalled on the new agent.
        if (this.reflectionBindings.has(id)) {
          try {
            this.installReflectionTools(agent, this.reflectionBindings.get(id), { restrict: false })
          } catch (error) {
            this.log('error', 'could not install reflection tools on ' + id + ': ' + String(error && error.message ? error.message : error))
          }
        }
        return
      }
      // In state the legacy ria_* manager tools must never be installed, including
      // on a stale Ria session id left in ria.json from a previous install.
      if (this.reflectionBindings.has(id)) {
        try {
          this.installReflectionTools(agent, this.reflectionBindings.get(id))
        } catch (error) {
          this.log('error', 'could not install reflection tools on ' + id + ': ' + String(error && error.message ? error.message : error))
        }
      }
      return
    }
    // A reflection executor is created through ria_spawn with its binding already
    // in place. It gets the six read-only reflect tools and never the ria_*
    // manager tools, even while a normal Ria spawn is in flight.
    if (this.reflectionBindings.has(id)) {
      try {
        this.installReflectionTools(agent, this.reflectionBindings.get(id))
      } catch (error) {
        this.log('error', 'could not install reflection tools on ' + id + ': ' + String(error && error.message ? error.message : error))
      }
      return
    }
    if (id !== this.store.riaSessionId && id !== this.creatingId) return
    // v1 manager tools were removed; state installs its own role tools.
  }


  async modelForTarget(sessionId, signal) {
    try {
      const resolved = await this.ctx.sessionController.resolveAgent(sessionId)
      const current = resolved && resolved.agent && resolved.agent.model && typeof resolved.agent.model.current === 'function'
        ? resolved.agent.model.current()
        : undefined
      if (current && current.provider && current.model) return current
    } catch {
      // A cold or writer-held session may not resolve to a live Agent; try projections.
    }
    try {
      const page = await this.ctx.sessionController.projections({ sessionId }, signal)
      const selection = page && page.values && page.values.modelSelection
      const current = selection && (selection.next || selection.lastUsed)
      if (current && current.provider && current.model) return current
    } catch {
      // No projection value is not a reason to reject; fall back to the default model.
    }
    try {
      const defaults = typeof this.ctx.get === 'function' ? this.ctx.get('agentDefaultModel') : undefined
      const current = defaults && typeof defaults.currentSelection === 'function' ? defaults.currentSelection() : undefined
      if (current && current.provider && current.model) return current
    } catch {
      // Ignore a missing default model service.
    }
    return undefined
  }


  async modelImageProblem(sessionId, signal) {
    const llm = typeof this.ctx.get === 'function' ? this.ctx.get('llm') : undefined
    if (!llm || typeof llm.resolveModelInfo !== 'function') return undefined
    const current = await this.modelForTarget(sessionId, signal)
    if (!current) return undefined
    let info
    try {
      info = await llm.resolveModelInfo(current.provider, current.model, signal)
    } catch (error) {
      this.log('warn', 'could not resolve model for ' + sessionId + ': ' + String(error && error.message ? error.message : error))
      return undefined
    }
    const modalities = info && Array.isArray(info.inputModalities) ? info.inputModalities : undefined
    if (modalities && !modalities.includes('image')) {
      return '目标会话 ' + sessionId + ' 的模型 ' + current.provider + '/' + current.model + ' 不支持图片输入（inputModalities 不含 image）。未投递。'
    }
    return undefined
  }

  /**
   * A board prompt is an ordinary user message from the board, not a ticket.
   * It names the topic the person was looking at, then goes through Ria's normal
   * queue: if she is mid-turn it waits instead of interrupting her. No executor is
   * selected, no ticket is written, and no dispatch record is created.
   */
  boardUploadRoot() {
    return join(this.stateDir, 'board-uploads')
  }

  cleanupBoardUploads(now = Date.now()) {
    const root = this.boardUploadRoot()
    let names = []
    try { names = readdirSync(root) } catch { return 0 }
    let removed = 0
    for (const name of names) {
      const target = join(root, name)
      try {
        const info = statSync(target)
        if (now - info.mtimeMs < BOARD_UPLOAD_TTL_MS) continue
        rmSync(target, { recursive: true, force: true })
        removed += 1
      } catch { /* another upload/cleanup may have moved it */ }
    }
    return removed
  }

  attentionOverview(nowMs = Date.now()) {
    const ATTENTION_STALE_MS = 4 * 60 * 60 * 1000
    const nowValue = Number.isFinite(nowMs) ? nowMs : Date.now()
    const tickets = this.tickets.tickets()
      .filter(ticket => ticket.status === 'blocked' && (ticket.waitingOn === 'user' || ticket.waitingOn === 'approval'))
    const items = tickets.map(ticket => {
      const attention = ticket.attention
      const askedAt = attention && Number.isFinite(attention.askedAt)
        ? attention.askedAt
        : (Number.isFinite(ticket.updatedAt) ? ticket.updatedAt : null)
      const waitedMs = askedAt !== null ? Math.max(0, nowValue - askedAt) : 0
      const item = {
        ticketId: ticket.ticketId,
        goal: ticket.goal,
        question: attention ? attention.question : ticket.blockedReason,
        kind: attention ? attention.kind : (ticket.waitingOn === 'approval' ? 'approval' : 'question'),
        waitingOn: ticket.waitingOn,
        askedAt,
        waitedMs,
        stale: waitedMs >= ATTENTION_STALE_MS,
        legacy: !attention,
      }
      if (attention && Array.isArray(attention.options) && attention.options.length) item.options = [...attention.options]
      if (attention) {
        item.askedBy = attention.askedBy
        if (attention.ref) item.ref = attention.ref
      }
      return item
    }).sort((left, right) => (right.waitedMs || 0) - (left.waitedMs || 0))
    return {
      waitingOnUser: tickets.filter(ticket => ticket.waitingOn === 'user').length,
      waitingOnApproval: tickets.filter(ticket => ticket.waitingOn === 'approval').length,
      staleCount: items.filter(item => item.stale).length,
      total: items.length,
      items,
    }
  }

  /**
   * Pending and failed side effects. ticketId narrows the view to one task so a
   * blocked dispatch can be diagnosed without scanning the whole queue.
   */
  outboxSummary(ticketId) {
    return this.outbox.summary({ ticketId: ticketId ? String(ticketId) : undefined })
  }

  /**
   * Open one reflection run in memory and persist its run.json. The orchestration
   * layer (not built in this phase) owns deadlines and finalisation; the six
   * read-only tools only need a running run and a bound executor session.
   */
  async executorBusy(sessionId, signal = NEVER_ABORTED) {
    let state
    try {
      state = await this.ctx.sessionController.state({ sessionId }, signal)
    } catch (error) {
      this.log('warn', 'could not read executor state for ' + sessionId + ': ' + String(error && error.message ? error.message : error))
      return { busy: false, unknown: true, running: false, queued: 0 }
    }
    const running = Boolean(state && state.running === true)
    const queued = state && Array.isArray(state.queue) ? state.queue.length : 0
    return { busy: running || queued > 0, running, queued }
  }

  /**
   * Guard the manual working edge for a executor executor. A executor only emits
   * [Executor idle] after a turn it actually ran has ended; if Ria sets a ticket
   * to working while the executor is idle, no such event can ever arrive and the
   * ticket would stick until restart reconciliation. Internal dispatch paths
   * (ria_request, delivery replay) write working only after prompt() accepts,
   * so they do not call this guard. self is exempt because Ria writes working
   * from inside its own turn.
   */

  /**
   * Queue the turn-tail dispatch card. Nothing is written to the transcript
   * here: the outbox pump attaches it when a turn is open, and keeps it queued
   * until one is. The returned noteId deduplicates the local card and links the
   * WeChat mirror. Remote delivery is at-least-once: a crash after sending but
   * before marking delivered can duplicate the mirror.
   */
  appendDispatchNote(agent, note, ticketId, turnOverride) {
    const riaId = this.store.riaSessionId
    if (!agent || String(agent.id) !== String(riaId)) {
      this.log('warn', 'could not queue dispatch note: not on Ria')
      return undefined
    }
    const turn = Number.isSafeInteger(turnOverride) ? turnOverride : this.currentRiaTurn
    if (Number.isSafeInteger(turn)) this.currentRiaTurn = turn
    const noteId = newId('note_')
    const payload = { noteId, sessionId: riaId, note, isTicket: true }
    if (Number.isSafeInteger(turn)) payload.turn = turn
    if (ticketId) payload.ticketId = String(ticketId)
    try {
      // The key is the logical confirmation, not this attempt's random id: a
      // repeated call with the same ticket, text and turn reuses the queued
      // entry instead of showing the card twice.
      const queued = this.outbox.enqueue({ kind: 'dispatch_note', dedupeKey: sideEffectKey(ticketId, note, turn), payload })
      return queued.entry.payload.noteId || noteId
    } catch (error) {
      this.log('warn', 'could not queue dispatch note: ' + String(error && error.message ? error.message : error))
      return undefined
    }
  }

  /**
   * A WeChat-side channel just resumed. Reconcile the queued phone notifications
   * against lastHumanMessageAt, the newest real human message on any channel:
   * older entries are silently retired, newer ones are replayed in event-time
   * order. The resume time itself is not an anchor; it says nothing about what
   * the user has already read. No fold summary is generated.
   */
  handleWechatResume(status, info = {}) {
    const at = now()
    const anchor = this.store.lastHumanMessageAt
    // Live direct chatter is never replayed after a reconnect, and a long pause
    // may have queued many assistant fallbacks; fold the backlog first.
    this.collapseAssistantBacklog(5)
    let result
    try {
      result = this.outbox.resumeChannelBacklog(anchor, at)
    } catch (error) {
      this.log('warn', 'could not reconcile queued WeChat notifications: ' + String(error && error.message ? error.message : error))
      return { suppressed: 0, replay: 0 }
    }
    this.log('info', 'WeChat resumed via ' + String((status && status.id) || 'wechat')
      + '; anchor=' + (anchor || 0) + ' suppressed=' + result.suppressed + ' replay=' + result.replay)
    if (result.replay > 0) void this.pumpOutbox('wechat-resume')
    return result
  }

  /**
   * WeChat-side destinations for dispatch/approval notes: the legacy
   * "file transfer helper" connection and the WeChat Claw bot. QQ is not a
   * WeChat target. The most recently active channel goes first; equal times
   * keep the legacy channel ahead (stable sort).
   */
  wechatNoteChannels() {
    const channels = []
    if (this.wechat) channels.push({ name: 'wechat', service: this.wechat })
    if (this.wechatClaw) channels.push({ name: 'wechat-claw', service: this.wechatClaw })
    channels.sort((a, b) => (Number(b.service.lastInboundAt) || 0) - (Number(a.service.lastInboundAt) || 0))
    return channels
  }

  /**
   * Deliver one WeChat note to the first channel that can send it. A paused,
   * disconnected or targetless channel returns {deferred:true}, which keeps the
   * outbox entry pending without spending an attempt. A real send error is
   * remembered and thrown only if no channel accepted the note.
   */
  async deliverWechatNote(kind, payload) {
    let failure
    for (const channel of this.wechatNoteChannels()) {
      let sent
      try {
        if (kind === 'dispatch') {
          sent = await channel.service.sendDispatchNote(payload.note, { isTask: payload.isTicket !== false, durable: true })
        } else if (kind === 'approval') {
          sent = await channel.service.sendApprovalNote(payload.note, { durable: true })
        } else if (kind === 'pause') {
          sent = await channel.service.sendPauseNotice(payload.text, { durable: true })
        } else if (kind === 'fold') {
          sent = await channel.service.sendRecoveryNotice(payload.text, { durable: true })
        } else {
          throw new Error('unknown WeChat note kind: ' + String(kind))
        }
      } catch (error) {
        this.log('warn', 'WeChat ' + kind + ' note failed on ' + channel.name + ': ' + String(error && error.message ? error.message : error))
        if (!failure) failure = error
        continue
      }
      if (sent && sent.deferred) continue
      if (sent === true) {
        this.log('info', 'WeChat ' + kind + ' note sent via ' + channel.name)
        return true
      }
      if (!failure) failure = new Error('WeChat ' + channel.name + ' did not accept the ' + kind + ' note')
    }
    if (failure) throw failure
    return { deferred: true }
  }

  /**
   * Queue the WeChat mirror. A failure is retried by the outbox instead of being
   * dropped; the dispatch itself never depends on WeChat being connected.
   */
  notifyDispatchNote(note, isTicket, ticketId, noteId) {
    const id = noteId || newId('note_')
    const linked = this.outbox.all().find(entry => entry.kind === 'dispatch_note' && entry.payload && entry.payload.noteId === id)
    const turn = linked && Number.isSafeInteger(linked.payload.turn) ? linked.payload.turn : undefined
    const payload = { note, isTicket: Boolean(isTicket), noteId: id }
    if (ticketId) payload.ticketId = String(ticketId)
    try {
      this.outbox.enqueue({ kind: 'wechat_dispatch_note', dedupeKey: sideEffectKey(ticketId, note, turn), payload })
    } catch (error) {
      this.log('warn', 'could not queue WeChat dispatch note: ' + String(error && error.message ? error.message : error))
    }
  }

  /**
   * The service that must receive the pause notice for this channel, but only
   * when that channel can actually reply. A disconnected channel (or a Claw/QQ
   * channel that has never seen a peer) must not accumulate notices.
   */
  /** Effective file-transfer options for one channel. */
  channelFileOptions(channel) {
    const channels = this.options && this.options.channels && typeof this.options.channels === 'object' ? this.options.channels : {}
    const config = channels[channel]
    return normalizeWechatClawFileOptions(config && config.files)
  }

  /** A connected service that can send a file, or undefined. */
  channelFileService(channel) {
    if (channel === 'wechat') return this.wechat && this.wechat.outbound ? this.wechat : undefined
    if (channel === 'wechat-claw') return this.wechatClaw && this.wechatClaw.session ? this.wechatClaw : undefined
    if (channel === 'qq-bot') return this.qqBot && this.qqBot.session ? this.qqBot : undefined
    return undefined
  }

  /** Whether the channel has a reply target right now. */
  channelFileHasTarget(channel) {
    if (channel === 'wechat') return Boolean(this.wechat && this.wechat.outbound)
    if (channel === 'wechat-claw') return Boolean(this.wechatClaw && this.wechatClaw.noteTarget())
    if (channel === 'qq-bot') return Boolean(this.qqBot && this.qqBot.noteTarget())
    return false
  }

  /** Most recently active channel that can receive a file. */

  channelFileIsPaused(channel) {
    return Boolean(this.channelPauseState(channel).paused)
  }


  async deliverChannelFile(payload, entry) {
    const channel = asString(payload.channel)
    const service = this.channelFileService(channel)
    if (!service) {
      if (entry && Number.isFinite(entry.createdAt) && now() - entry.createdAt > 24 * 60 * 60 * 1000) {
        throw new Error(channel + ' 超过 24 小时未连接，文件不再重试')
      }
      return { deferred: true }
    }
    if (!this.channelFileHasTarget(channel)) return { deferred: true }
    if (this.channelFileIsPaused(channel)) return { deferred: true }
    const options = this.channelFileOptions(channel)
    if (!options.enabled) throw new Error('当前通道的文件发送已关闭')
    const path = asString(payload.path)
    const name = safeClawFileName(asString(payload.name) || basename(path))
    let stats
    try {
      stats = statSync(path)
    } catch (error) {
      throw new Error('文件已不存在：' + path)
    }
    if (!stats.isFile() || !stats.size) throw new Error('文件不可用：' + path)
    if (stats.size > options.maxBytes) throw new Error('文件超过 ' + formatFileSize(options.maxBytes) + ' 上限')
    const buffer = readFileSync(path)
    try {
      await service.sendFile(name, buffer)
    } catch (error) {
      if (isPausedError(error)) return { deferred: true }
      service.recordFileSend({
        delivered: false,
        name,
        bytes: stats.size,
        path,
        code: (error && error.code) || 'file_send_failed',
        error: errorText(error),
        ret: error && error.ret,
        errmsg: error && error.errmsg,
      })
      throw error
    }
    service.recordFileSend({ delivered: true, name, bytes: stats.size, path })
    const note = asString(payload.note)
    if (note) {
      try {
        await service.sendNote('📎 ' + note, { kind: 'raw' })
      } catch (error) {
        this.log('warn', 'file note failed after delivering ' + name + ': ' + errorText(error))
      }
    }
    return true
  }

  channelPauseService(channel) {
    if (channel === 'wechat') return this.wechat && this.wechat.outbound ? this.wechat : undefined
    if (channel === 'wechat-claw') return this.wechatClaw && this.wechatClaw.noteTarget() ? this.wechatClaw : undefined
    if (channel === 'qq-bot') return this.qqBot && this.qqBot.noteTarget() ? this.qqBot : undefined
    return undefined
  }

  channelPauseState(channel) {
    if (channel === 'wechat') {
      const state = this.wechat ? this.wechat.state : undefined
      return {
        paused: Boolean(state && state.paused),
        pausedAt: state && state.data && typeof state.data.pausedAt === 'string' ? state.data.pausedAt : '',
      }
    }
    const service = channel === 'wechat-claw' ? this.wechatClaw : (channel === 'qq-bot' ? this.qqBot : undefined)
    return {
      paused: Boolean(service && service.paused),
      pausedAt: service && typeof service.pausedAt === 'string' ? service.pausedAt : '',
    }
  }

  /**
   * Queue exactly one notice on the channel that was just paused. The dedupe
   * key includes the channel and the pause timestamp, so replaying the same
   * transition after a restart reuses the delivered record. Manual pauses and
   * repeated automatic pauses are ignored here; the services only call this on
   * the first transition, and the timestamp stays stable for repeats.
   */
  recordAutoPauseEvent(channel, info) {
    const value = info && typeof info === 'object' ? info : {}
    const payload = {
      ...value,
      channel: value.channel || channel,
      wechatAutoPause: value.wechatAutoPause === true,
      suppressed: value.suppressed === true,
      autoPauseDisabled: value.wechatAutoPause !== true,
      at: Date.now(),
    }
    this.routerEvent({
      event: payload.suppressed ? 'channel.auto_pause.suppressed' : 'channel.auto_pause',
      ticketId: null,
      sessionId: '',
      actor: 'router',
      reason: String(payload.reason || 'auto-pause'),
      payload,
    })
  }

  reconcileAutoPauseSettings() {
    for (const channel of [this.wechat, this.wechatClaw, this.qqBot]) {
      try { channel?.reconcileAutoPauseSetting?.() } catch (error) { this.log('warn', 'auto-pause reconcile failed: ' + String(error && error.message ? error.message : error)) }
    }
  }

  notifyChannelAutoPause(channel, status) {
    if (!status || status.paused !== true || status.pausedBy !== 'channel') return false
    if (!this.channelPauseService(channel)) {
      this.log('info', 'no connected target for the ' + channel + ' auto-pause notice; skipped')
      return false
    }
    const pausedAt = typeof status.pausedAt === 'string' ? status.pausedAt : ''
    if (!pausedAt) {
      this.log('warn', 'could not queue ' + channel + ' auto-pause notice: pausedAt is missing')
      return false
    }
    const pausedMs = Date.parse(pausedAt)
    // The structured notice is the durable payload; text is derived for the
    // channel that eventually delivers it.
    const notice = makeNotice({ kind: 'channel.pause', channel, reason: status.pauseReason == null ? '' : String(status.pauseReason) })
    try {
      this.outbox.enqueue({
        kind: 'channel_pause_notice',
        dedupeKey: channel + ':' + pausedAt,
        ...(Number.isFinite(pausedMs) ? { eventAt: pausedMs } : {}),
        payload: {
          channel,
          notice,
          text: renderNotice(notice),
          pausedAt,
          pauseReason: status.pauseReason || '',
        },
      })
    } catch (error) {
      this.log('warn', 'could not queue ' + channel + ' auto-pause notice: ' + String(error && error.message ? error.message : error))
      return false
    }
    void this.pumpOutbox('auto-pause')
    return true
  }

  notifyWechatAutoPause(status) {
    return this.notifyChannelAutoPause('wechat', status)
  }

  /**
   * Deliver a pause notice only to its own channel. If the channel has resumed
   * (or re-paused with a different timestamp) while the entry sat in the
   * outbox, drop it instead of delivering a stale notice. A deferred reply
   * target is also dropped: keeping it would make it appear after the user has
   * already resumed the channel.
   */
  async deliverChannelPauseNotice(payload) {
    const channel = asString(payload.channel)
    const service = this.channelPauseService(channel)
    if (!service) {
      this.log('info', 'dropped ' + channel + ' auto-pause notice: channel is not connected')
      return true
    }
    const pausedAt = asString(payload.pausedAt)
    const current = this.channelPauseState(channel)
    if (!current.paused || current.pausedAt !== pausedAt) {
      this.log('info', 'dropped stale ' + channel + ' auto-pause notice')
      return true
    }
    const text = asString(payload.text) || channelPauseNoticeText(channel, payload.pauseReason)
    const sent = await service.sendPauseNotice(text, { durable: true })
    if (sent && sent.deferred) {
      this.log('info', 'dropped ' + channel + ' auto-pause notice: no reply target')
      return true
    }
    if (sent !== true) throw new Error(channel + ' did not accept the auto-pause notice')
    this.log('info', channel + ' auto-pause notice sent')
    return true
  }

  /**
   * An assistant reply could not be delivered on WeChat Claw (paused, no
   * connection, or a send failure). Keep a durable copy so the user is not left
   * with only the dispatch card. Only channels that have actually received a
   * message are eligible; otherwise every pre-connection reply would pile up.
   */
  notifyClawDegraded(status) {
    const degraded = status && status.degraded ? status.degraded : null
    try {
      this.routerEvent({
        event: 'channel.degraded',
        ticketId: null,
        sessionId: '',
        actor: 'router',
        reason: 'wechat-claw-peer-rejected',
        payload: {
          channel: 'wechat-claw',
          code: degraded && degraded.code ? degraded.code : 'WECHAT_CLAW_DEGRADED',
          ret: degraded && Number.isFinite(degraded.ret) ? degraded.ret : null,
          at: degraded && degraded.at ? degraded.at : new Date().toISOString(),
        },
      })
    } catch (error) {
      this.log('warn', 'could not record Claw degraded event: ' + String(error && error.message ? error.message : error))
    }
    return true
  }

  notifyWechatAssistantFallback(info) {
    const claw = this.wechatClaw
    const text = info && typeof info.text === 'string' ? info.text : ''
    if (!claw || !text.trim()) return false
    if (!claw.lastInboundAt && !claw.pausedAt && !claw.peer) {
      this.log('info', 'WeChat Claw has never received a message; skipped assistant fallback')
      return false
    }
    const chars = [...text]
    const clipped = chars.length > 24000
      ? chars.slice(0, 24000).join('') + '\n…（补发内容已截断，完整内容见 Ria 会话）'
      : text
    // A relayed co-managed reply carries its source session. Key on the origin so
    // the same event seq in two sessions cannot collapse into one entry, and one
    // buffered relay keeps exactly one stable key (no duplicate resend).
    const sourceSession = asString(info.sessionId)
    const sessionId = sourceSession || this.store.riaSessionId || 'ria'
    // The assistant event's causal time, not the time the send was attempted.
    // Without it a resume replay would order the text after cards it preceded.
    const fallbackAt = asString(info.at)
    const parsedAt = fallbackAt ? Date.parse(fallbackAt) : NaN
    const eventAt = Number.isFinite(info.eventAt) && info.eventAt > 0
      ? info.eventAt
      : (Number.isFinite(parsedAt) ? parsedAt : now())
    const key = Number.isFinite(info.eventSeq)
      ? sessionId + ':' + info.eventSeq
      : sessionId + ':' + eventAt + ':' + chars.length
    const payload = {
      text: clipped,
      reason: asString(info.reason),
      chars: chars.length,
      at: fallbackAt || new Date(eventAt).toISOString(),
      eventAt,
      truncated: clipped !== text,
      ...(sourceSession ? { sourceSessionId: sourceSession } : {}),
      ...(Number.isSafeInteger(info.turn) ? { turn: info.turn } : {}),
    }
    if (Number.isFinite(info.eventSeq)) payload.eventSeq = info.eventSeq
    try {
      const queued = this.outbox.enqueue({
        kind: WECHAT_ASSISTANT_NOTE_KIND,
        dedupeKey: 'assistant:' + key,
        payload,
        eventAt,
      })
      this.log('info', 'queued WeChat Claw assistant fallback (' + payload.reason + ', ' + chars.length + ' chars)')
      void this.pumpOutbox('wechat-assistant-fallback')
      return Boolean(queued.entry)
    } catch (error) {
      this.log('warn', 'could not queue WeChat Claw assistant fallback: ' + String(error && error.message ? error.message : error))
      return false
    }
  }

  /**
   * Keep at most `max` recent assistant fallbacks pending and fold the older
   * ones into one summary line. This is the "安静很久突然刷屏" guard: the user
   * still learns something is missing, without a burst of stale replies.
   */
  collapseAssistantBacklog(max = 5) {
    let pending
    try {
      pending = this.outbox.all().filter(entry => entry.kind === WECHAT_ASSISTANT_NOTE_KIND && entry.status === 'pending')
    } catch (error) {
      this.log('warn', 'could not inspect assistant fallback backlog: ' + String(error && error.message ? error.message : error))
      return 0
    }
    if (pending.length <= max) return 0
    const sorted = pending.slice().sort((left, right) =>
      (Number(left.eventAt) || 0) - (Number(right.eventAt) || 0) || (left.createdAt || 0) - (right.createdAt || 0))
    const drop = sorted.slice(0, sorted.length - max)
    const ids = new Set(drop.map(item => item.id))
    let removed = 0
    try {
      removed = this.outbox.removeWhere(entry => ids.has(entry.id))
    } catch (error) {
      this.log('warn', 'could not fold assistant fallback backlog: ' + String(error && error.message ? error.message : error))
      return 0
    }
    if (!removed) return 0
    const summary = '另有 ' + removed + ' 条较早的补发消息未送达，完整内容见 Ria 会话。'
    try {
      this.outbox.enqueue({
        kind: WECHAT_ASSISTANT_NOTE_KIND,
        dedupeKey: 'assistant-backlog-summary:' + now(),
        payload: { text: summary, reason: 'summary', chars: [...summary].length, at: new Date().toISOString(), truncated: false },
        eventAt: now(),
      })
    } catch (error) {
      this.log('warn', 'could not enqueue the assistant backlog summary: ' + String(error && error.message ? error.message : error))
    }
    this.log('info', 'folded ' + removed + ' older assistant fallback(s) into one summary')
    return removed
  }

  /**
   * A fresh Claw inbound message can carry a fresh context_token. Re-arm the
   * fallback replies that failed on the old token without spending attempts.
   */
  async handleWechatClawInbound() {
    // A fresh inbound token is a recovery window: fold any backlog before the
    // re-arm so the user never gets a silent-then-flood replay.
    this.collapseAssistantBacklog(5)
    let changed = 0
    try {
      changed = this.outbox.retryWhere(entry => entry.kind === WECHAT_ASSISTANT_NOTE_KIND)
    } catch (error) {
      this.log('warn', 'could not re-arm WeChat Claw assistant fallbacks: ' + String(error && error.message ? error.message : error))
      return 0
    }
    if (!changed) return 0
    this.log('info', 're-armed ' + changed + ' WeChat Claw assistant fallback(s) after inbound; next outbox tick delivers')
    // Inbound only re-arms durable entries. Delivery stays on the outbox tick,
    // so an inbound message cannot be the hidden trigger that flushes a backlog.
    return changed
  }

  /**
   * Serialize pumps so two triggers cannot deliver the same entry twice. A
   * trigger that arrives during a pump (for example turn/start while the
   * startup pump is waiting on WeChat) makes the current pump run one more
   * pass, so a newly opened turn gets its queued card immediately.
   */
  pumpOutbox(reason) {
    if (this.pumping) {
      this.pumpAgain = true
      return this.pumping
    }
    const run = (async () => {
      try {
        do {
          this.pumpAgain = false
          await this.doPumpOutbox(reason)
        } while (this.pumpAgain)
      } catch (error) {
        this.log('warn', 'outbox pump failed: ' + String(error && error.message ? error.message : error))
      }
    })()
    this.pumping = run.finally(() => {
      this.pumping = undefined
      // A trigger can land after the loop checked pumpAgain but before this
      // callback runs; hand it a fresh pump instead of losing it until tick.
      if (this.pumpAgain) {
        this.pumpAgain = false
        void this.pumpOutbox('follow-up')
      }
    })
    return this.pumping
  }

  async doPumpOutbox(reason) {
    // Reuse the existing 30s outbox tick for confirmation deadlines only; blocked(user)
    // has no timed reminder.
    try {
      this.reconcileDispatchConfirmations(reason)
    } catch (error) {
      this.log('warn', 'dispatch confirmation scan failed: ' + String(error && error.message ? error.message : error))
    }
    const at = now()
    const due = this.outbox.due(at)
    if (!due.length) {
      this.outbox.prune(at)
      return
    }
    const handled = new Set()
    for (const entry of due) {
      if (handled.has(entry.id)) continue
      // A dispatch/approval card is only meaningful inside an open turn. Leave
      // the entry pending; turn/start pumps again. Queue signals start their own
      // turn, so they wait for the current turn to end instead.
      if ((entry.kind === 'dispatch_note' || entry.kind === 'approval_note' || entry.kind === 'dispatch_unconfirmed') && !Number.isSafeInteger(this.currentRiaTurn)) continue
      if ((entry.kind === 'queue_wake' || entry.kind === 'queue_blocked') && Number.isSafeInteger(this.currentRiaTurn)) {
        // The wake is queued but cannot be delivered until this turn ends. The
        // one-shot checks catch the case where the turn-end hook is also lost.
        if (entry.kind === 'queue_wake' && entry.payload) this.scheduleReadyCheck(entry.payload.ticketId, entry.payload.readyAt)
        continue
      }
      if (entry.kind === 'queue_wake' || entry.kind === 'queue_blocked') {
        // One prompt carries every ready (or blocked) ticket due in this pump.
        const batch = due.filter(item => item.kind === entry.kind && !handled.has(item.id))
        for (const item of batch) handled.add(item.id)
        const live = batch.filter(item => this.queueEntryIsCurrent(item))
        for (const stale of batch) {
          if (!live.includes(stale)) this.outbox.markDelivered(stale.id, now())
        }
        if (!live.length) continue
        try {
          await this.deliverQueueEntries(entry.kind, live)
          for (const item of live) {
            this.outbox.markDelivered(item.id, now())
            if (item.kind === 'queue_wake') this.tickets.markReadyNotified(item.payload.ticketId, item.payload.readyAt)
          }
        } catch (error) {
          const message = String(error && error.message ? error.message : error)
          for (const item of live) {
            this.outbox.markFailed(item.id, error, now())
            if (item.kind === 'queue_wake' && item.payload) this.scheduleReadyCheck(item.payload.ticketId, item.payload.readyAt)
          }
          this.log('warn', 'outbox ' + entry.kind + ' batch failed (' + reason + '): ' + message)
        }
        continue
      }
      try {
        const outcome = await this.deliverOutboxEntry(entry)
        if (outcome && outcome.deferred) {
          try {
            this.routerEvent({
              event: 'outbox.send.deferred', ticketId: null, sessionId: '', actor: 'router', reason: 'no_channel_target',
              payload: { entryId: entry.id, kind: entry.kind, attempts: entry.attempts || 0, at: now() },
            })
          } catch { /* observability must not block the pump */ }
          continue
        }
        this.outbox.markDelivered(entry.id, now())
      } catch (error) {
        const message = String(error && error.message ? error.message : error)
        this.outbox.markFailed(entry.id, error, now())
        try {
          this.routerEvent({
            event: 'outbox.send.failed', ticketId: null, sessionId: '', actor: 'router', reason: entry.kind,
            payload: { entryId: entry.id, kind: entry.kind, error: message, code: error && error.code ? error.code : null, attempts: entry.attempts || 0, at: now() },
          })
        } catch { /* observability must not block the pump */ }
        this.log('warn', 'outbox ' + entry.kind + ' ' + entry.id + ' failed (' + reason + '): ' + message)
      }
    }
    this.outbox.prune(now())
  }

  queueEntryIsCurrent(entry) {
    const payload = entry.payload || {}
    const ticket = this.tickets.ticket(asString(payload.ticketId))
    if (!ticket || ticket.status !== 'open') return false
    if (entry.kind === 'queue_wake') {
      return ticket.waitingOn === 'ria' && Number.isFinite(ticket.readyAt) && ticket.readyAt === payload.readyAt
    }
    if (entry.kind === 'queue_blocked') {
      return ticket.waitingOn === 'dependency' && Array.isArray(ticket.dependencyAlerts) && ticket.dependencyAlerts.length > 0
    }
    return false
  }

  /**
   * Deliver one merged queue notice. The token shown to Ria is computed from the
   * ticket's current revision, not the revision captured when the wake was
   * enqueued, so an unrelated check-in cannot leave Ria holding a stale token.
   */
  async deliverQueueEntries(kind, entries, signal = NEVER_ABORTED) {
    const items = []
    for (const entry of entries) {
      const ticket = this.tickets.ticket(asString(entry.payload && entry.payload.ticketId))
      if (!ticket) continue
      items.push({ ticket, info: this.tickets.queueInfo(ticket) })
    }
    if (!items.length) return
    let sessionId = this.store.riaSessionId
    if (!sessionId) {
      const info = await this.ensure()
      sessionId = info.sessionId
    }
    if (!sessionId) throw new Error('Ria is not registered yet')
    const lines = []
    if (kind === 'queue_wake') {
      lines.push('[Queue ready] 以下工单的依赖都已完成，可以派发：')
      for (const item of items) {
        lines.push('- ticketId=' + item.ticket.ticketId +
          ' | goal=' + item.ticket.goal +
          ' | executor=' + (item.ticket.executor || 'self') +
          ' | queueToken=' + item.info.queueToken)
      }
      lines.push('')
      lines.push('用 ria_request 派发并带上 queueToken。若目标 executor 正在跑 turn，不要用 queue 模式排队：改用 dependsOn 表达先后，或只用 steer 同步信息。')
    } else {
      lines.push('[Queue blocked] 以下工单的上游失败或取消了，先向用户报告并询问怎么处理：')
      for (const item of items) {
        const parts = item.info.dependencyAlerts.map(alert => alert.ticketId + '（' + alert.status + '）')
        lines.push('- ticketId=' + item.ticket.ticketId +
          ' | goal=' + item.ticket.goal +
          ' | blockedBy=' + (parts.join('、') || '上游'))
      }
      lines.push('')
      lines.push('不要自行跳过或改写需求；向用户说明上游状态，让用户决定重试、跳过、取消还是改需求。')
    }
    const content = [{ type: 'text', text: lines.join('\n') }]
    // The outbox pump is not tied to any one caller's cancellation scope, but
    // sessionController.prompt() dereferences its signal unconditionally.
    await this.ctx.sessionController.prompt({ requestId: newId(RIA_REQUEST_PREFIX), sessionId, mode: 'queue', content }, signal)
  }

  async deliverOutboxEntry(entry) {
    const payload = entry.payload || {}
    if (entry.kind === 'dispatch_note' || entry.kind === 'approval_note' || entry.kind === 'dispatch_unconfirmed') {
      const approval = entry.kind === 'approval_note'
      const riaId = this.store.riaSessionId
      if (!riaId) throw new Error('Ria is not registered yet')
      const record = this.store.recordDispatchNote({
        noteId: payload.noteId || entry.id,
        sessionId: riaId,
        turn: this.currentRiaTurn,
        note: payload.note,
        kind: approval ? 'approval' : 'dispatch',
        isTicket: approval ? false : payload.isTicket !== false,
        ticketId: payload.ticketId,
      })
      if (!record) throw new Error('dispatch note was rejected by the store')
      return
    }
    if (entry.kind === 'wechat_dispatch_note') {
      return this.deliverWechatNote('dispatch', payload)
    }
    if (entry.kind === 'wechat_approval_note') {
      return this.deliverWechatNote('approval', payload)
    }
    if (entry.kind === 'channel_pause_notice') {
      return this.deliverChannelPauseNotice(payload)
    }
    if (entry.kind === 'channel_file_send') {
      return this.deliverChannelFile(payload, entry)
    }
    // Older builds queued a WeChat-only pause notice. Keep delivering those
    // entries, but new pauses use channel_pause_notice so they never route to a
    // different channel than the one that was paused.
    if (entry.kind === 'wechat_pause_notice') {
      const text = typeof payload.text === 'string' && payload.text.trim() ? payload.text : WECHAT_AUTO_PAUSE_NOTICE
      return this.deliverWechatNote('pause', { text })
    }
    if (entry.kind === 'wechat_fold_notice') {
      const count = Number.isSafeInteger(payload.count) && payload.count > 0 ? payload.count : 0
      const text = typeof payload.text === 'string' && payload.text.trim()
        ? payload.text
        : '恢复推送：刚才 ' + count + ' 条任务通知已折叠'
      return this.deliverWechatNote('fold', { text, count })
    }
    if (entry.kind === WECHAT_ASSISTANT_NOTE_KIND) {
      const text = typeof payload.text === 'string' ? payload.text : ''
      if (!text.trim()) return
      if (!this.wechatClaw) throw new Error('WeChat Claw is not available')
      const sent = await this.wechatClaw.sendAssistantNote(text, { durable: true })
      if (sent && sent.deferred) return { deferred: true }
      if (sent !== true) throw new Error('WeChat Claw did not accept the assistant fallback')
      return
    }
    throw new Error('unknown outbox entry kind: ' + String(entry.kind))
  }

  startOutbox() {
    if (this.outboxTimer) return
    this.outboxTimer = setInterval(() => { void this.tickOutbox() }, OUTBOX_TICK_MS)
    if (this.outboxTimer.unref) this.outboxTimer.unref()
    this.log('info', 'outbox.pump.started interval=' + Math.round(OUTBOX_TICK_MS / 1000) + 's')
  }

  /** One timer tick: deliver, then inspect progress/backlog and self-heal. */
  tickOutbox() {
    if (this.outboxTickRunning) return this.outboxTickRunning
    this.outboxTickRunning = this.pumpOutbox('tick').finally(() => {
      this.outboxTickRunning = undefined
      try { this.afterOutboxTick() } catch (error) {
        this.log('warn', 'outbox tick inspection failed: ' + String(error && error.message ? error.message : error))
      }
    })
    return this.outboxTickRunning
  }

  restartOutboxTimer(reason, pending) {
    if (this.outboxTimer) {
      clearInterval(this.outboxTimer)
      this.outboxTimer = undefined
    }
    this.outboxNoProgressTicks = 0
    this.outboxProgressKey = ''
    this.startOutbox()
    this.log('warn', 'outbox pump rebuilt after no progress (' + reason + ', pending=' + pending + ')')
    try {
      this.routerEvent({
        event: 'outbox.pump.recovered',
        ticketId: null,
        sessionId: '',
        actor: 'router',
        reason: String(reason || 'stalled'),
        payload: { reason: String(reason || 'stalled'), pending, at: Date.now() },
      })
    } catch (error) {
      this.log('warn', 'could not record outbox recovery event: ' + String(error && error.message ? error.message : error))
    }
  }

  afterOutboxTick() {
    let pending
    try {
      // Failed entries are terminal retry records, not a stalled pump: counting
      // them would rebuild the timer forever without any possible progress.
      pending = this.outbox.all().filter(entry => entry && entry.status === 'pending')
    } catch (error) {
      this.log('warn', 'could not inspect outbox progress: ' + String(error && error.message ? error.message : error))
      return
    }
    if (pending.length === 0) {
      this.outboxNoProgressTicks = 0
      this.outboxProgressKey = ''
      this.outboxBacklogKey = ''
      this.outboxDeferredAlertKey = ''
      return
    }
    const key = pending.map(entry => String(entry.id || '')).sort().join('|')
    if (key === this.outboxProgressKey) this.outboxNoProgressTicks += 1
    else {
      this.outboxProgressKey = key
      this.outboxNoProgressTicks = 0
    }
    if (this.outboxNoProgressTicks >= OUTBOX_STALL_TICKS) {
      this.restartOutboxTimer('stalled', pending.length)
      this.outboxProgressKey = key
      this.outboxNoProgressTicks = 0
    }
    this.checkOutboxBacklog(pending)
    this.checkOutboxDeferredBacklog(pending)
  }

  checkOutboxDeferredBacklog(pending) {
    const deferred = (pending || []).filter(entry => entry && entry.kind === WECHAT_ASSISTANT_NOTE_KIND)
    if (!deferred.length) {
      this.outboxDeferredAlertKey = ''
      return 0
    }
    const events = deferred.map(entry => Number.isFinite(entry.eventAt) ? entry.eventAt : entry.createdAt).filter(Number.isFinite)
    const oldest = events.length ? Math.min(...events) : Date.now()
    const ageMs = Math.max(0, Date.now() - oldest)
    if (deferred.length < OUTBOX_DEFERRED_ALERT_COUNT && ageMs < OUTBOX_DEFERRED_ALERT_AGE_MS) return 0
    const key = deferred.length + ':' + String(deferred[0].id || oldest)
    if (key === this.outboxDeferredAlertKey) return 0
    this.outboxDeferredAlertKey = key
    try {
      this.routerEvent({
        event: 'outbox.deferred.backlog', ticketId: null, sessionId: '', actor: 'router', reason: 'deferred backlog',
        payload: { pending: deferred.length, oldestAgeMs: ageMs, thresholdCount: OUTBOX_DEFERRED_ALERT_COUNT, thresholdAgeMs: OUTBOX_DEFERRED_ALERT_AGE_MS, at: Date.now() },
      })
    } catch (error) {
      this.log('warn', 'could not record deferred backlog event: ' + String(error && error.message ? error.message : error))
    }
    return 1
  }

  /** A visible warning when the durable queue is growing or ageing. */
  checkOutboxBacklog(pendingInput) {
    let pending = pendingInput
    if (!Array.isArray(pending)) {
      try { pending = this.outbox.all().filter(entry => entry && entry.status !== 'delivered') } catch { return }
    }
    if (!pending.length) {
      this.outboxBacklogKey = ''
      return
    }
    const nowMs = Date.now()
    let oldest = nowMs
    for (const entry of pending) {
      const at = Number.isFinite(Number(entry.eventAt)) ? Number(entry.eventAt) : Number(entry.createdAt)
      if (Number.isFinite(at) && at < oldest) oldest = at
    }
    const ageMs = Math.max(0, nowMs - oldest)
    const tooMany = pending.length > OUTBOX_BACKLOG_COUNT
    const tooOld = ageMs > OUTBOX_BACKLOG_AGE_MS
    const key = tooMany || tooOld ? pending.length + ':' + Math.floor(ageMs / 1000) : ''
    if (!key || key === this.outboxBacklogKey) return
    this.outboxBacklogKey = key
    this.log('warn', 'outbox backlog: pending=' + pending.length + ', oldestAgeMs=' + ageMs)
    try {
      this.routerEvent({
        event: 'outbox.backlog',
        ticketId: null,
        sessionId: '',
        actor: 'router',
        reason: 'pending backlog',
        payload: { pending: pending.length, oldestAgeMs: ageMs, thresholdCount: OUTBOX_BACKLOG_COUNT, thresholdAgeMs: OUTBOX_BACKLOG_AGE_MS, at: nowMs },
      })
    } catch (error) {
      this.log('warn', 'could not record outbox backlog event: ' + String(error && error.message ? error.message : error))
    }
  }

  shutdownOutbox() {
    if (this.outboxTimer) {
      clearInterval(this.outboxTimer)
      this.outboxTimer = undefined
    }
    this.outboxTickRunning = undefined
    this.outboxNoProgressTicks = 0
    this.outboxProgressKey = ''
    this.outboxBacklogKey = ''
    for (const [ticketId, record] of this.readyChecks) this.clearReadyCheck(ticketId, record.readyAt)
    this.readyChecks.clear()
  }


  async resolve(id) {
    return this.ctx.sessionController.resolveAgent(id)
  }

  async ensure() {
    if (this.controller) return await this.controller.ensureChat()
    if (this.ensuring) return this.ensuring
    this.ensuring = this.doEnsure().finally(() => { this.ensuring = undefined })
    return this.ensuring
  }

  async workspaceForPath(path, title) {
    const registry = this.ctx.workspaceRegistry
    if (!registry || typeof registry.create !== 'function') {
      throw new Error('the Workspace registry is unavailable')
    }
    return await registry.create(path, title || basename(path) || path)
  }

  async ensureWorkspace() {
    try {
      return await this.workspaceForPath(this.stateDir, 'Ria')
    } catch (error) {
      throw new Error('the Workspace registry is unavailable, so Ria cannot be opened as a normal session: ' + String(error && error.message ? error.message : error))
    }
  }

  /**
   * Attach a new executor to the Workspace that owns its cwd. Workspace
   * membership is a display/organization concern, not a precondition for the
   * session to run, so a failure here must never fail the spawn: report it in
   * the tool result and keep the session usable.
   */
  async attachWorkspaceSession(sessionId, cwd) {
    let workspace
    try {
      workspace = await this.workspaceForPath(cwd)
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      this.log('warn', 'could not resolve workspace for ' + cwd + ': ' + message)
      return { workspaceError: message }
    }
    const workspaceId = String(workspace.id)
    try {
      await workspace.attachSession(sessionId)
      return { workspaceId }
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      this.log('warn', 'session ' + sessionId + ' was not attached to workspace ' + workspaceId + ': ' + message)
      return { workspaceId, workspaceError: message }
    }
  }

  /**
   * Startup reconciliation for executors Ria knows about but which the Workspace
   * registry never adopted. The host only bootstraps cwd ownership when its
   * durable state is first initialized, so sessions created during a later run
   * (before dsh-ria attached them itself) can stay orphaned forever. Reattach
   * only candidates Ria has actually used, and never let one bad cwd stop the
   * rest of startup.
   */
  async reconcileWorkspaceSessions() {
    const registry = this.ctx.workspaceRegistry
    if (!registry || typeof registry.create !== 'function' || typeof registry.list !== 'function') return 0
    const candidates = new Set(Object.keys(this.store.recentExecutors()))
    for (const delivery of this.store.deliveries()) {
      if (delivery && delivery.targetSessionId) candidates.add(String(delivery.targetSessionId))
    }
    for (const ticket of this.tickets.tickets()) {
      if (ticket.executor && ticket.executor !== 'self') candidates.add(String(ticket.executor))
    }
    if (!candidates.size) return 0
    const archived = this.archivedSessions()
    let items
    try {
      items = await this.listSessions()
    } catch (error) {
      this.log('warn', 'workspace reconciliation could not list sessions: ' + String(error && error.message ? error.message : error))
      return 0
    }
    const accounted = new Set()
    for (const workspace of registry.list()) {
      for (const sessionId of workspace.sessionIds || []) accounted.add(String(sessionId))
    }
    let attached = 0
    for (const item of items) {
      const sessionId = String(item.sessionId)
      if (!candidates.has(sessionId) || accounted.has(sessionId)) continue
      if (sessionId === String(this.store.riaSessionId)) continue
      if (item.origin === 'subagent' || archived.has(sessionId)) continue
      const cwd = asString(item.cwd)
      if (!cwd || !isAbsolute(cwd)) continue
      if (this.workspaceProblem(cwd)) continue
      try {
        const workspace = await this.workspaceForPath(cwd)
        await workspace.attachSession(sessionId)
        accounted.add(sessionId)
        attached += 1
      } catch (error) {
        this.log('warn', 'workspace reconciliation could not attach ' + sessionId + ': ' + String(error && error.message ? error.message : error))
      }
    }
    if (attached) this.log('info', 'attached ' + attached + ' session(s) to their workspaces')
    return attached
  }

  async doEnsure() {
    const stored = this.store.riaSessionId
    if (stored) {
      const resolved = await this.resolve(stored)
      if (!('error' in resolved)) {
        const workspace = await this.ensureWorkspace()
        await workspace.attachSession(stored)
        this.install(resolved.agent)
        return { sessionId: stored, created: false, preset: this.store.riaPreset || null }
      }
      if (resolved.error.code !== 'session/not-found') {
        throw new Error('cannot open Ria ' + stored + ': ' + resolved.error.message)
      }
    }
    const workspace = await this.ensureWorkspace()
    const wanted = stored || ('session-' + randomUUID())
    this.creatingId = wanted
    try {
      const created = await this.ctx.sessionController.create({ sessionId: wanted, workspaceId: workspace.id, agentPreset: RIA_PRESET })
      if (created.agentPreset !== RIA_PRESET) {
        throw new Error('Ria requires the PTC preset, but DSH created it with ' + String(created.agentPreset) + '. Enable the ptc preset/runtime and retry.')
      }
      const sessionId = String(created.sessionId)
      this.store.setRia(sessionId, created.agentPreset)
      const resolved = await this.resolve(sessionId)
      if ('error' in resolved) throw new Error('Ria was created but its agent is unavailable: ' + resolved.error.message)
      this.install(resolved.agent)
      try {
        await this.ctx.sessionController.rename({ sessionId, title: 'Ria' })
      } catch (error) {
        this.log('warn', 'could not rename Ria: ' + String(error && error.message ? error.message : error))
      }
      return { sessionId, created: true, preset: created.agentPreset }
    } finally {
      this.creatingId = undefined
    }
  }

  async retryDeliveries(signal) {
    const pending = this.store.deliveries().slice()
    for (const delivery of pending) {
      const pendingDispatch = this.registerDispatch(delivery)
      try {
        await this.ctx.sessionController.prompt({
          requestId: delivery.requestId,
          sessionId: delivery.targetSessionId,
          mode: delivery.mode || 'queue',
          content: delivery.content,
        }, signal)
        this.store.removeDelivery(delivery.deliveryId)
        const ticketId = delivery.ticketId || delivery.taskId
        if (ticketId) {
          const ticket = this.tickets.ticket(ticketId)
          if (ticket && (ticket.status === 'open' || ticket.status === 'working')) {
            this.tickets.transitionTicket(ticket.ticketId, 'working', {
              attempt: this.dispatchAttempt(pendingDispatch), recovery: { count: 0 },
            })
          }
        }
        this.forgetDispatch(delivery.requestId)
      } catch (error) {
        this.forgetDispatch(delivery.requestId)
        this.log('warn', 'pending delivery ' + delivery.deliveryId + ' still failing: ' + String(error && error.message ? error.message : error))
      }
    }
  }

  /**
   * Tickets a restart should report: intake (no disposition yet), open (not
   * dispatched), and working (a executor may still be running). A forked parent
   * is only a container; recurse into its children instead of recovering the
   * parent itself. Blocked, failed, done, and cancelled tickets are not
   * auto-recovered.
   */
  recoveryUnits() {
    const units = []
    const seen = new Set()
    const visit = ticketId => {
      if (!ticketId || seen.has(ticketId)) return
      seen.add(ticketId)
      const ticket = this.tickets.ticket(ticketId)
      if (!ticket) return
      // A reflection watch ticket is a passive host record; restarting must not
      // mistake it for work that needs a executor resumed.
      if (ticket.origin && ticket.origin.kind === 'reflection-watch') return
      if (ticket.status === 'forked') {
        for (const childId of ticket.childTicketIds) visit(childId)
        return
      }
      if (ticket.status === 'open' && ticket.waitingOn === 'dependency') return
      if (['intake', 'open', 'working'].includes(ticket.status)) units.push(ticket)
    }
    for (const ticket of this.tickets.tickets()) {
      if (!ticket.parentTicketId) visit(ticket.ticketId)
    }
    return units
  }

  /**
   * Stop recovering one ticket: park it as blocked, write the failure code, and
   * emit the one-shot recovery_exhausted feedback. A blocked ticket is no
   * longer a recovery unit, so this happens exactly once.
   */
  async blockForRecovery(ticket, agent) {
    const body = '工单 ' + ticket.ticketId + ' 自动恢复已达上限（' + MAX_RECOVERY_ATTEMPTS + '/' + MAX_RECOVERY_ATTEMPTS + '），已停止自动推进；需要用户手动处理。'
    const moved = this.tickets.transitionTicket(ticket.ticketId, 'blocked', {
      actor: 'system',
      reason: 'automatic recovery limit reached',
      blockedReason: recoveryLimitReason(),
      waitingOn: 'user',
      executor: ticket.executor || 'self',
      failure: { code: 'recovery_exhausted', message: recoveryLimitReason(), at: now() },
    })
    if (!moved.ok) {
      this.log('warn', 'could not block ' + ticket.ticketId + ' after recovery limit: ' + moved.message)
      return
    }
    try {
      this.store.addFeedback({
        ticketId: ticket.ticketId,
        kind: 'recovery_exhausted',
        code: 'recovery_exhausted',
        body,
        card: true,
        mirror: true,
      })
    } catch (error) {
      this.log('warn', 'could not record recovery feedback: ' + String(error && error.message ? error.message : error))
    }
    const noteId = this.appendDispatchNote(agent, body, ticket.ticketId)
    if (noteId) this.notifyDispatchNote(body, true, ticket.ticketId, noteId)
    void this.pumpOutbox('recovery')
  }

  async startup() {
    // Register the durable outbox tick before any mode-specific early return.
    // Delivery must not depend on a later turn or inbound message.
    this.startOutbox()
    // Recover a persisted channel-pause left over from the previous process;
    // manual pauses are preserved by each channel's reconcile method.
    try { this.reconcileAutoPauseSettings() } catch (error) {
      this.log('warn', 'auto-pause startup reconcile failed: ' + String(error && error.message ? error.message : error))
    }
    // One-shot daily log retention at boot (router-events, role-context, audit).
    try {
      const pruned = pruneDailyLogs(this.stateDir, { log: (level, message) => this.log(level, message) })
      if (pruned) this.log('info', 'pruned ' + pruned + ' expired daily log file(s)')
    } catch (error) {
      this.log('warn', 'daily log prune failed: ' + String(error && error.message ? error.message : error))
    }
    if (this.controller) {
      await this.controller.startup()
      if (!this.started) {
        this.started = true
        // The schedule injection callback only bootstraps when started is
        // already true. Set it before the explicit check, and run the check
        // here because this branch returns before the normal startup tail.
        try {
          await this.reflectionDueCheck('startup')
        } catch (error) {
          this.log('warn', 'reflection due check failed at startup: ' + String(error && error.message ? error.message : error))
        }
        if (this.schedule) {
          try {
            await this.reflectionStartupCheck()
          } catch (error) {
            this.log('warn', 'reflection startup check failed: ' + String(error && error.message ? error.message : error))
          }
        }
      }
      return
    }
    if (this.started) return
    this.started = true
    try {
      const archived = this.tickets.archiveClosedTickets()
      if (archived.archived) this.log('info', 'archived ' + archived.archived + ' closed ticket(s)')
      if (archived.error) this.log('warn', 'could not archive closed tickets: ' + archived.error)
      await this.grants.reconcile()
      try {
        await this.reconcileWorkspaceSessions()
      } catch (error) {
        this.log('warn', 'workspace reconciliation failed: ' + String(error && error.message ? error.message : error))
      }
      let dependencies = { ready: [], waiting: [], alerts: [], invalid: [] }
      this.dependencyReconciling = true
      try {
        dependencies = this.tickets.reconcileDependencies({ bootId: newId('boot_') })
      } catch (error) {
        this.log('warn', 'dependency reconciliation failed: ' + String(error && error.message ? error.message : error))
      } finally {
        this.dependencyReconciling = false
      }
      try {
        const blocked = this.reconcileDispatchConfirmations('startup')
        if (blocked) this.log('warn', 'blocked ' + blocked + ' dispatch(es) that never opened a executor turn before this restart')
      } catch (error) {
        this.log('warn', 'dispatch confirmation recovery failed: ' + String(error && error.message ? error.message : error))
      }
      try {
        this.publishReadyNotices()
      } catch (error) {
        this.log('warn', 'ready notice publish failed at startup: ' + String(error && error.message ? error.message : error))
      }
      // Ready tickets are woken by the queue outbox, not listed as recovery
      // units; otherwise Ria would hear about the same ticket twice.
      const collectUnits = () => this.recoveryUnits().filter(ticket => !(ticket.status === 'open' && ticket.readyAt))
      const initialUnits = collectUnits()
      const hasPending = this.store.deliveries().length > 0
      if (!initialUnits.length && !hasPending) return
      if (!initialUnits.length) {
        const onlyRetry = new AbortController()
        const retryTimer = setTimeout(() => onlyRetry.abort(), 30000)
        try {
          await this.retryDeliveries(onlyRetry.signal)
        } finally {
          clearTimeout(retryTimer)
        }
        return
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 30000)
      try {
        if (hasPending) await this.retryDeliveries(controller.signal)
        // Retrying pending deliveries can move tickets, so collect units again.
        const units = collectUnits()
        const exhausted = units.filter(ticket => (ticket.recovery && ticket.recovery.count || 0) >= MAX_RECOVERY_ATTEMPTS)
        const candidates = units.filter(ticket => (ticket.recovery && ticket.recovery.count || 0) < MAX_RECOVERY_ATTEMPTS)
        if (!candidates.length && !exhausted.length) return
        const riaInfo = await this.ensure()
        const resolved = await this.resolve(riaInfo.sessionId)
        const riaAgent = 'agent' in resolved ? resolved.agent : undefined
        for (const ticket of exhausted) await this.blockForRecovery(ticket, riaAgent)
        if (!candidates.length) return
        const lines = ['DSH 刚刚重启。以下工单还没有收敛，请逐条处理；不要重复已完成的部分。']
        const detailed = candidates.slice(0, 10)
        for (const ticket of detailed) {
          const next = this.tickets.bumpRecovery(ticket.ticketId)
          const count = next ? next.recovery.count : (ticket.recovery.count || 0) + 1
          const origin = ticket.origin || {}
          const parts = [
            'ticketId=' + ticket.ticketId,
            'status=' + ticket.status,
            'executor=' + (ticket.executor || 'null'),
            'goal=' + ticket.goal,
            'acceptance=' + (ticket.acceptance || '(未填写)'),
          ]
          if (origin.text) parts.push('原消息=' + origin.text)
          if (origin.at) parts.push('开始于=' + formatStartedAt(origin.at))
          if (ticket.progress && ticket.progress.lastPhase) parts.push('最近动作=' + ticket.progress.lastPhase)
          parts.push('recovery=' + count + '/' + MAX_RECOVERY_ATTEMPTS)
          lines.push('- ' + parts.join(' | '))
          if (ticket.status === 'intake') {
            lines.push('  这条用户消息还没有归宿：先 ria_read 自己的会话（sessionId=' + riaInfo.sessionId + '）确认做到哪一步，再用 ria_resolve 定性。')
          } else if (ticket.status === 'working') {
            lines.push('  先 ria_read executor 会话（sessionId=' + (ticket.executor || '未知') + '）和工作区，检查已改文件与测试；判断继续、done、failed 或 blocked，不能假设 executor 还在跑。')
          } else {
            lines.push('  检查 executor 是否可用；可用就用 ria_request 派发，否则标 blocked 并说明缺什么。')
          }
        }
        if (candidates.length > detailed.length) {
          lines.push('')
          lines.push('其余 ' + (candidates.length - detailed.length) + ' 个候选只列摘要：')
          for (const ticket of candidates.slice(detailed.length)) {
            this.tickets.bumpRecovery(ticket.ticketId)
            lines.push('- ticketId=' + ticket.ticketId + ' | goal=' + ticket.goal)
          }
        }
        const queueParts = []
        if (dependencies.waiting.length) queueParts.push('排队中 ' + dependencies.waiting.length + ' 个（等上游完成）')
        if (dependencies.ready.length) queueParts.push('已就绪 ' + dependencies.ready.length + ' 个')
        if (dependencies.alerts.length) queueParts.push('依赖告警 ' + dependencies.alerts.length + ' 个')
        if (dependencies.invalid.length) queueParts.push('依赖数据无效 ' + dependencies.invalid.length + ' 个')
        if (queueParts.length) {
          lines.push('')
          lines.push('排队：' + queueParts.join('，') + '。不逐条列出；用 ria_status scope=tickets 查看 queueToken、blockedBy 与 queueText。')
        }
        lines.push('')
        lines.push('处理后用 ria_ticket/ria_status 更新状态；无法推进就标 blocked 并写清楚卡在谁那里。')
        const content = [{ type: 'text', text: lines.join('\n') }]
        await this.ctx.sessionController.prompt({ requestId: newId(RIA_REQUEST_PREFIX), sessionId: riaInfo.sessionId, mode: 'queue', content }, controller.signal)
      } finally {
        clearTimeout(timer)
      }
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      this.log('error', 'startup recovery failed: ' + message)
      await this.notifyStartupFailure(message)
    } finally {
      // Queue wakes enqueued during reconciliation are delivered here, after
      // the recovery prompt has been queued, so Ria sees one coherent story.
      this.queuePumpSuspended = false
      await this.pumpOutbox('startup')
      try {
        await this.reflectionDueCheck('startup')
      } catch (error) {
        this.log('warn', 'reflection due check failed at startup: ' + String(error && error.message ? error.message : error))
      }
      try {
        await this.reflectionStartupCheck()
      } catch (error) {
        this.log('warn', 'reflection startup check failed: ' + String(error && error.message ? error.message : error))
      }
    }
  }

  async notifyStartupFailure(message) {
    const text = [
      'DSH 启动恢复失败，需要用户处理。',
      '错误：' + message,
      '未完成的工单可能仍停留在原状态，自动恢复没有完成。请检查 Ria 的工单列表并手动处理。',
    ].join('\n')
    try {
      let sessionId = this.store.riaSessionId
      if (!sessionId) {
        const info = await this.ensure()
        sessionId = info.sessionId
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 30000)
      try {
        await this.ctx.sessionController.prompt({ requestId: newId(RIA_REQUEST_PREFIX), sessionId, mode: 'queue', content: [{ type: 'text', text }] }, controller.signal)
      } finally {
        clearTimeout(timer)
      }
    } catch (error) {
      this.log('error', 'could not notify Ria about startup failure: ' + String(error && error.message ? error.message : error))
    }
  }

  async routerScore(body) {
    const llm = this.routerLlm || (this.ctx && this.ctx.llm)
    if (!llm) {
      throw Object.assign(new Error('llm service unavailable'), { code: 'llm_unavailable' })
    }
    const mode = body && body.mode
    if (mode !== 'project' && mode !== 'session') {
      throw Object.assign(new Error('mode must be project or session'), { code: 'invalid_mode' })
    }
    const request = asString(body.request)
    if (!request) {
      throw Object.assign(new Error('request is required'), { code: 'request_required' })
    }
    // Router scoring has no model setting of its own: it scores with the chat's
    // model, so whoever talks to Ria selects the model for routing too. An
    // explicit body provider/model stays available for previews and tests.
    let provider = asString(body.provider)
    let model = asString(body.model)
    let reasoningEffort = asString(body.reasoningEffort)
    if (!provider || !model || !reasoningEffort) {
      const sessionId = asString(body.sessionId) || asString(this.store.riaSessionId)
      const current = sessionId ? await this.modelForTarget(sessionId) : undefined
      if (current) {
        provider = provider || current.provider
        model = model || current.model
        reasoningEffort = reasoningEffort || current.reasoningEffort
      }
    }
    if (!provider || !model) {
      throw Object.assign(new Error('provider and model are required'), { code: 'model_required' })
    }
    const numberOption = (value, fallback) => {
      if (value === undefined || value === null) return fallback
      const number = Number(value)
      return Number.isFinite(number) ? number : fallback
    }
    const options = {
      maxTokens: numberOption(body.maxTokens, 1000),
      temperature: numberOption(body.temperature, 0),
      timeoutMs: numberOption(body.timeoutMs, 120000),
      threshold: numberOption(body.threshold, 5),
      strong: numberOption(body.strong, 7),
      margin: numberOption(body.margin, 1),
      newSessionPenalty: numberOption(body.newSessionPenalty, 0.5),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    }
    const candidates = body.candidates === undefined ? undefined : body.candidates
    return routeWithLlm({ llm, provider, model, mode, request, candidates, options })
  }

  /**
   * Parse and validate the board cognition list query. Invalid input returns
   * { error } so the route answers 400 before the store is touched.
   */
  cognitionListQuery(searchParams, kind) {
    const statusSets = {
      entries: ['active', 'disputed', 'retired'],
      proposals: ['pending', 'accepted', 'rejected', 'deferred', 'merged'],
    }
    const rawLimit = searchParams.get('limit')
    const rawOffset = searchParams.get('offset')
    const limit = rawLimit === null ? 30 : Number(rawLimit)
    const offset = rawOffset === null ? 0 : Number(rawOffset)
    const scope = asString(searchParams.get('scope'))
    const status = asString(searchParams.get('status')).toLowerCase()
    const q = asString(searchParams.get('q'))
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return { error: 'limit must be an integer between 1 and 100' }
    if (!Number.isSafeInteger(offset) || offset < 0) return { error: 'offset must be a non-negative integer' }
    if ([...q].length > 200) return { error: 'q must be at most 200 characters' }
    if (status && !statusSets[kind].includes(status)) return { error: 'status must be one of ' + statusSets[kind].join(', ') }
    if (scope) {
      if ([...scope].length > 120 || /[\r\n]/.test(scope)) return { error: 'scope is invalid' }
      if (kind === 'entries' && !isValidScope(scope)) return { error: 'scope must be global, principle, user:preference, user:agreement, project:<slug>, or domain:<slug>' }
    }
    return { limit, offset, scope, status, q }
  }

  httpHandler(req, res) {
    return handleRiaHttp(this, req, res)
  }
}

installBoardMethods(RiaService)
installReflectionMethods(RiaService)

export function apply(ctx, config) {
  const raw = config && typeof config === 'object' ? config : {}
  const configuredStateDir = typeof raw.stateDir === 'string' && raw.stateDir.trim()
  const stateDir = configuredStateDir ? resolve(raw.stateDir.trim()) : join(dshHome(), 'state', 'ria')
  // state is the only supported plugin mode. RiaService still accepts the flag
  // for direct unit fixtures, but the plugin entry point never starts v1.
  const service = new RiaService(ctx, stateDir, { ...raw, state: true })
  // The exit hooks are process-wide and idempotent: they flip boot.json to
  // cleanExit:true on a normal stop, and do nothing on SIGKILL/crash.
  ctx.effect(() => installBootExitHooks(stateDir, { logger: (level, message) => service.log(level, message) }), 'dsh-ria: boot marker')
  // Register the pump immediately; startup() may return early in state mode.
  service.startOutbox()
  ctx.effect(() => () => service.shutdownOutbox(), 'dsh-ria: outbox pump')
  ctx.on('agent/created', ({ agent }) => { service.onAgentCreated(agent) })
  const disposeSessionEvents = service.subscribe()
  ctx.effect(() => () => {
    try { disposeSessionEvents() } catch { /* already removed */ }
  }, 'dsh-ria: ticket recovery tracking')
  const disposeState = service.subscribeState()
  ctx.effect(() => () => {
    try { disposeState() } catch { /* already removed */ }
  }, 'dsh-ria: state role restrictions')
  const disposeWechatEvents = service.wechat.subscribe()
  ctx.effect(() => () => {
    try { disposeWechatEvents() } catch { /* already removed */ }
    void service.wechat.shutdown()
  }, 'dsh-ria: wechat')
  const disposeWechatClawEvents = service.wechatClaw.subscribe()
  ctx.effect(() => () => {
    try { disposeWechatClawEvents() } catch { /* already removed */ }
    void service.wechatClaw.shutdown()
  }, 'dsh-ria: wechat claw')
  const disposeQqBotEvents = service.qqBot.subscribe()
  ctx.effect(() => () => {
    try { disposeQqBotEvents() } catch { /* already removed */ }
    void service.qqBot.shutdown()
  }, 'dsh-ria: qq bot')
  ctx.effect(() => () => service.grants.shutdown(), 'dsh-ria: grants')
  service.wechat.start(1200)
  service.wechatClaw.start(1600)
  service.qqBot.start(2000)
  ctx.effect(() => () => {
    for (const dispose of service.disposers.splice(0)) {
      try { dispose() } catch { /* agent disposal already removed it */ }
    }
  }, 'dsh-ria: tools')
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, handler: (req, res) => service.httpHandler(req, res) }), 'dsh-ria: http api')
  ctx.effect(() => () => service.shutdownBoardStreams(), 'dsh-ria: board events')
  const timer = setTimeout(() => { void service.startup() }, 1500)
  if (timer.unref) timer.unref()
  ctx.effect(() => () => clearTimeout(timer), 'dsh-ria: startup recovery')
  ctx.logger.info('dsh-ria ready: stateDir=%s', stateDir)
  return service
}
