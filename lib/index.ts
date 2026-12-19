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
import { lastTurnEnd } from './turn-end.ts'
import { ACTIVE_STATUSES, FEEDBACK_BODY_LIMIT, FEEDBACK_DEDUPE_MS, MAX_CHILDREN, MAX_RECOVERY_ATTEMPTS as TICKET_MAX_RECOVERY_ATTEMPTS, TICKET_STATUSES, TERMINAL_STATUSES, WAITING_ON_BY_STATUS, applyDependencyState, assessDependencies, assertTicketInvariants, canTransition, checklistCloseCheck, checklistPendingSummary, checklistProgress, isNoWorkOrderTicket, isTerminal, normalizeAttention, normalizeChecklist, normalizeTicket, transitionError, validateDependencyInput, validateFollowsInput } from './tickets.ts'
import { TOPIC_BRIEF_LIMIT, TOPIC_TITLE_LIMIT, linkTopic as linkTopicIn, linksForTicket, mergeTopicLinks, newTopicId, normalizeLinks, normalizeProjectKey, normalizeTopic, normalizeTopicTags, normalizeTopics, primaryTopicForTicket, topicProgressCounts, topicSummaryInfo, unlinkTopic as unlinkTopicIn } from './topics.ts'
import { GrantService } from './grants.ts'
import { BOARD_TOPIC_GROUP_LIMIT, selectRecentCompleted } from './board-completed.ts'
import { RIA_REQUEST_PREFIX, isRiaRequestId } from './channels/request-ids.ts'
import { handleRiaHttp } from './http/router.ts'
import { BoardSseHub } from './board/sse-hub.ts'
import { installBoardMethods } from './board/board-methods.ts'
import { installReflectionMethods } from './reflection/service-methods.ts'
import { installChannelBridge } from './channels/channel-bridge.ts'
import {
  OUTBOX_BACKLOG_AGE_MS,
  OUTBOX_BACKLOG_COUNT,
  OUTBOX_DEFERRED_ALERT_AGE_MS,
  OUTBOX_DEFERRED_ALERT_COUNT,
  OUTBOX_STALL_TICKS,
  installOutboxPump,
} from './outbox/pump.ts'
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
} from './settings/normalize.ts'
import { RiaStore } from './store/ria-store.ts'

export { RiaStore, STYLE_SETTINGS_DEFAULTS, STYLE_PRESETS, normalizeStyleSettings, voicePrompt, normalizeApprovalAutoAllow }

import { WechatService } from './wechat/service.ts'
import { WechatClawService } from './channels/wechat-claw.ts'
import { formatFileSize, normalizeWechatClawFileOptions, safeClawFileName } from './channels/wechat-claw-file.ts'
import { QqBotService } from './channels/qq-bot.ts'
import { Outbox, WECHAT_ASSISTANT_NOTE_KIND } from './outbox.ts'

export {
  OUTBOX_STALL_TICKS,
  OUTBOX_BACKLOG_COUNT,
  OUTBOX_BACKLOG_AGE_MS,
  OUTBOX_DEFERRED_ALERT_COUNT,
  OUTBOX_DEFERRED_ALERT_AGE_MS,
}
import { measureText } from './shared/text.ts'
import { cleanupStaleStateTemps, ensureDir, writeAtomic } from './shared/fs.ts'
import { captureBoot, installBootExitHooks } from './state/boot-marker.ts'
import { channelPauseNoticeText, makeNotice, renderNotice } from './core/notice.ts'
import { routeWithLlm } from './router/index.ts'
import { Controller } from './core/controller.ts'
import { isExecutorEligible, rankCandidateExecutors } from './core/executor-pool.ts'
import { EXECUTOR_RESELECT_LIMIT } from './core/shared.ts'
import { mergeTags } from './store/tags.ts'
import { isValidScope, normalizeCognitionSettings, projectKey } from './roles/cognition.ts'
import { StateWriter } from './state/writer.ts'
import { TicketRepository } from './state/tickets-repository.ts'
import { SqliteTicketRuntime } from './state/sqlite/runtime.ts'
import { migrateRiaControl, RIA_CONTROL_KEYS } from './state/control-migration.ts'
import { archiveLegacyTicketsLog } from './state/legacy-tickets-log.ts'
import { transaction as sqliteTransaction } from './state/sqlite/db.ts'
import { readRoleContext } from './role-context.ts'
import { readSageContext } from './reflection-sage-context.ts'
import { DEFAULT_ESCALATION_POLICY, normalizeEscalationPolicy } from './core/risk.ts'
import { RouterEventLog } from './router-events.ts'
import { pruneDailyLogs } from './shared/daily-log.ts'
import { recordInvalidToolInput, validateToolInput } from './tools/input-validation.ts'
import { REFLECTION_SCHEDULE_PROMPT, REFLECTION_CATCHUP_PROMPT } from './prompts/reflection.ts'
import { STYLE_BOUNDARIES, STYLE_PRESET_PROMPTS } from './prompts/chat.ts'
import { REFLECTION_LOCK_TTL_MS, REFLECTION_WATCH_TOPIC_ID, acquireReflectionLock, applyReflectionReportStats, eventTime, insideWindow, isReflectionDate, makeReflectionRun, normalizeEvents, readArchiveSession, sessionArchiveInfo, readMemoryContext, readOutboxContext, readReflectionLock, readReflectionRun, readReflectionState, ensureReflectionMemorySource, reflectionDate, reflectionInstruction, reflectionManualPath, reflectionReportPath, reflectionRunOrdinal, reflectionStatusView, reflectionTitle, reflectionWindow, removeReflectionLock, ticketView, querySession, validateReflectionReport, writeReflectionFinalReport, writeReflectionLock, writeReflectionReport, writeReflectionRun, writeReflectionState, deriveReflectionPhase } from './reflection.ts'

export const name = 'dsh-ria'
export const inject = ['webServer', 'sessionController', 'workspaceRegistry', 'sandboxPolicy', 'approval', 'agents']

const RIA_PRESET = 'ptc'
const API_PREFIX = '/plugins/dsh-ria/api'
const MAX_RECOVERY_ATTEMPTS = TICKET_MAX_RECOVERY_ATTEMPTS
const DISPATCH_NOTE_HISTORY = 100
const DISPATCH_CONFIRM_TIMEOUT_MS = 60_000
// A ticket waiting on a background job must not stay silent forever; past this
// bound it becomes a real failure the Chat is told about.
const BACKGROUND_WAIT_TIMEOUT_MS = 30 * 60 * 1000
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
    const record: Record<string, any> = {}
    for (const [key, item] of Object.entries<any>(value)) {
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
function lastAssistantResult(records, options: Record<string, any> = {}) {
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
  const result: { text: string; turn?: number; at?: number; outcome?: string } = { text: chars.length > maxChars ? clipText(found.text, maxChars) + '…' : found.text }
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
  declare ctx: any;
  declare stateDir: any;
  declare options: any;
  declare boot: any;
  declare stateTmpCleanup: any;
  declare runtime: any;
  declare store: any;
  declare writer: any;
  declare tickets: any;
  declare routerEvents: any;
  declare outbox: any;
  declare boardSse: any;
  declare boardStreams: any;
  declare sessionListCache: any;
  declare sessionListCacheAt: number;
  declare sessionListCacheTtlMs: number;
  declare readyChecks: Map<any, any>;
  declare publishingReady: boolean;
  declare dependencyReconciling: boolean;
  declare queuePumpSuspended: boolean;
  declare currentRiaTurn: any;
  declare pumping: any;
  declare pumpAgain: boolean;
  declare outboxTimer: any;
  declare outboxTickRunning: any;
  declare outboxNoProgressTicks: number;
  declare outboxProgressKey: string;
  declare outboxBacklogKey: string;
  declare outboxDeferredAlertKey: string;
  declare dispatchPending: Map<any, any>;
  declare dispatchConfirmBlocked: Set<any>;
  declare installed: WeakSet<object>;
  declare disposers: any[];
  declare reflections: Map<any, any>;
  declare reflectionBindings: Map<any, any>;
  declare reflectionInstalled: WeakSet<object>;
  declare reflectionDisposers: Map<any, any>;
  declare reflectionSeenRefs: Map<any, any>;
  declare reflectionActivity: Map<any, any>;
  declare reflectionScheduleError: any;
  declare schedule: any;
  declare scheduleFiber: any;
  declare routerLlm: any;
  declare routerLlmFiber: any;
  declare creatingId: any;
  declare ensuring: any;
  declare started: boolean;
  declare grants: any;
  declare wechat: any;
  declare wechatClaw: any;
  declare qqBot: any;
  declare controller: any;
  declare updateReflectionStateFromTicket: any;
  declare reflectionStartupCheck: any;
  declare isExecutor: any;
  declare notifyWechatAutoPause: any;
  declare recordAutoPauseEvent: any;
  declare handleWechatResume: any;
  declare channelFileOptions: any;
  declare notifyChannelAutoPause: any;
  declare notifyWechatAssistantFallback: any;
  declare handleWechatClawInbound: any;
  declare notifyClawDegraded: any;
  declare invalidateSessionList: any;
  declare pumpOutbox: any;
  declare notifyDispatchNote: any;
  declare installReflectionTools: any;
  declare archivedSessions: any;
  declare listSessions: any;
  declare workspaceProblem: any;
  declare install: any;
  declare startOutbox: any;
  declare shutdownOutbox: any;
  declare reconcileAutoPauseSettings: any;
  constructor(ctx, stateDir, options: Record<string, any> = {}) {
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
    this.runtime = new SqliteTicketRuntime({ stateDir, log: ((level, message) => this.log(level, message)) as () => void })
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
      log: ((level, message) => this.log(level, 'grant: ' + message)) as () => void,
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
      imageBufferClock: undefined,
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
    const attempt: { lastRequestId: any; startedAt: any; legacy: boolean; confirmedAt?: any; immediate?: boolean } = { lastRequestId: pending.requestId, startedAt: pending.registeredAt, legacy: false }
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
  /** Background jobs this executor currently has running (host job registry). */
  runningBackgroundJobs(sessionId) {
    const id = String(sessionId || '')
    if (!id) return []
    try {
      const jobs = typeof this.ctx.get === 'function' ? this.ctx.get('jobs') : undefined
      if (!jobs || typeof jobs.list !== 'function') return []
      return (jobs.list(id) || []).filter(job => job && (job.status === 'running' || job.status === 'stopping'))
    } catch {
      return []
    }
  }

  /**
   * A waiting-on-background ticket resumes by itself: the host wakes an idle
   * agent when its job finishes, and that wake-up starts a new turn. This hook
   * (executor turn/start) is the event that proves the work is moving again.
   */
  resumeBackgroundWait(sessionId) {
    const id = String(sessionId || '')
    if (!id) return 0
    let resumed = 0
    for (const ticket of this.tickets.tickets()) {
      if (ticket.status !== 'blocked' || ticket.waitingOn !== 'background') continue
      if (String(ticket.executor || '') !== id) continue
      // blocked -> open -> working is the state-machine's only resume path (a
      // blocked ticket cannot jump straight to working).
      const opened = this.tickets.transitionTicket(ticket.ticketId, 'open', {
        actor: 'router', executor: 'advisor', waitingOn: 'ria', failure: null,
        reason: 'background job finished; executor resumed',
      })
      if (!opened.ok) continue
      const moved = this.tickets.transitionTicket(ticket.ticketId, 'working', {
        actor: 'router', executor: id, waitingOn: 'executor', failure: null,
        reason: 'background job finished; executor resumed',
      })
      if (!moved.ok) {
        this.log('warn', 'could not resume background wait ' + ticket.ticketId + ': ' + moved.code + ' ' + moved.message)
        continue
      }
      const meta = this.controller && this.controller.state ? this.controller.state.ticketMeta(ticket.ticketId) : null
      if (this.controller && this.controller.state) this.controller.state.setTicketMeta(ticket.ticketId, { ...(meta || {}), phase: 'working', waitingOnJob: false })
      this.routerEvent({
        event: 'ticket.background.resumed', ticketId: ticket.ticketId, sessionId: id, actor: 'router',
        reason: 'background job finished; executor resumed',
        payload: { ticketId: ticket.ticketId, executorId: id, at: new Date(now()).toISOString() },
      })
      resumed += 1
    }
    return resumed
  }

  /**
   * Timeout for blocked(background): derived from the durable blocked timestamp
   * on the existing pump tick (no new timer). Past 30 minutes the situation does
   * need a human, so it becomes failed(job_timeout) and the Chat is told.
   */
  reconcileBackgroundWaits(reason = 'tick') {
    const at = now()
    let failed = 0
    for (const ticket of this.tickets.tickets()) {
      if (ticket.status !== 'blocked' || ticket.waitingOn !== 'background') continue
      const since = Number.isFinite(ticket.updatedAt) ? ticket.updatedAt : 0
      if (!since || at - since < BACKGROUND_WAIT_TIMEOUT_MS) continue
      const message = '等待后台任务超过 30 分钟仍未完成'
      // The state machine has no blocked -> failed edge; reopen first, then fail.
      const opened = this.tickets.transitionTicket(ticket.ticketId, 'open', {
        actor: 'router', executor: 'advisor', waitingOn: 'ria', failure: null,
        reason: 'background job timeout (' + reason + ')',
      })
      if (!opened.ok) {
        this.log('warn', 'could not reopen timed-out background wait ' + ticket.ticketId + ': ' + opened.code + ' ' + opened.message)
        continue
      }
      // blocked -> open -> working -> failed: the table has no shorter edge to
      // failed, and cancelling would lose the job_timeout diagnosis.
      const working = this.tickets.transitionTicket(ticket.ticketId, 'working', {
        actor: 'router', executor: ticket.executor || 'self', waitingOn: 'executor', failure: null,
        reason: 'background job timeout (' + reason + ')',
      })
      if (!working.ok) {
        this.log('warn', 'could not re-arm timed-out background wait ' + ticket.ticketId + ': ' + working.code + ' ' + working.message)
        continue
      }
      const moved = this.tickets.transitionTicket(ticket.ticketId, 'failed', {
        actor: 'router', executor: ticket.executor || 'self', failure: { code: 'job_timeout', message, at },
        reason: 'background job timeout (' + reason + ')',
      })
      if (!moved.ok) {
        this.log('warn', 'could not fail background wait ' + ticket.ticketId + ': ' + moved.code + ' ' + moved.message)
        continue
      }
      try {
        if (this.controller && typeof this.controller.notifyTicketStatus === 'function') {
          void this.controller.notifyTicketStatus(ticket.ticketId, 'failed', message, { reason: 'job_timeout' })
        }
      } catch (error) {
        this.log('warn', 'could not notify job_timeout for ' + ticket.ticketId + ': ' + String(error && error.message ? error.message : error))
      }
      this.routerEvent({
        event: 'ticket.background.timeout', ticketId: ticket.ticketId, sessionId: String(ticket.executor || ''), actor: 'router',
        reason: 'job_timeout',
        payload: { ticketId: ticket.ticketId, code: 'job_timeout', waitedMs: at - since, at: new Date(at).toISOString() },
      })
      failed += 1
    }
    return failed
  }

  confirmExecutorTurnStart(sessionId) {
    const id = String(sessionId || '')
    if (!id || id === String(this.store.riaSessionId || '')) return
    // A blocked(background) ticket resumes on the wake-up turn itself.
    this.resumeBackgroundWait(id)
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
      // A noWorkOrder ticket observes a turn the user already started: no prompt
      // was dispatched, so the dispatch-confirmation timeout does not apply. Its
      // outcome belongs to turn/end or the creation-time settle fallback, and
      // this includes the startup sweep (same function).
      if (isNoWorkOrderTicket(ticket)) continue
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
  publishReadyNotices(options: Record<string, any> = {}) {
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


  async modelForTarget(sessionId, signal = new AbortController().signal) {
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
      const item: Record<string, any> = {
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
  appendDispatchNote(agent, note, ticketId, turnOverride = undefined) {
    const riaId = this.store.riaSessionId
    if (!agent || String(agent.id) !== String(riaId)) {
      this.log('warn', 'could not queue dispatch note: not on Ria')
      return undefined
    }
    const turn = Number.isSafeInteger(turnOverride) ? turnOverride : this.currentRiaTurn
    if (Number.isSafeInteger(turn)) this.currentRiaTurn = turn
    const noteId = newId('note_')
    const payload: Record<string, any> = { noteId, sessionId: riaId, note, isTicket: true }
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

  async resolve(id) {
    return this.ctx.sessionController.resolveAgent(id)
  }

  async ensure() {
    if (this.controller) return await this.controller.ensureChat()
    if (this.ensuring) return this.ensuring
    this.ensuring = this.doEnsure().finally(() => { this.ensuring = undefined })
    return this.ensuring
  }

  async workspaceForPath(path, title = undefined) {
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
installChannelBridge(RiaService)
installOutboxPump(RiaService)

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
