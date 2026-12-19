import { createHash, randomUUID } from 'node:crypto'
import { closeSync, createReadStream, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'
import { RIA_REQUEST_PREFIX, isRiaRequestId } from '../channels/request-ids.ts'
import { imageMediaType } from '../wechat/image.ts'
import {
  sagePrompt,
  SAGE_PRINCIPLES_MAX_CHARS,
  routerNotice,
  clip,
} from './prompts.ts'
import { StateStore } from '../store/store.ts'
import { ROLE_CHAT, isChatRole } from '../roles/roles.ts'
import { SANDBOX_MODES, APPROVAL_POLICIES } from '../grants.ts'
import { unknownWorkOrderTools } from '../tools/tool-catalog.ts'
import { CO_MANAGED_KIND, acceptsProjectCwd, dispatchBrief, isCoManaged, parseAssistantReport } from '../roles/co-managed.ts'
import {
  MODEL_CATALOG_TTL_MS,
  bundledModelCatalog,
  filterModelCatalog,
  normalizeModelEntry,
} from './model-catalog.ts'
import { CoManagement } from '../roles/co-management.ts'
import { CognitionStore, projectKey } from '../roles/cognition.ts'
import { selectAdvisorExperience } from '../roles/cognition-experience.ts'
import { advisorPlanSystemPrompt, buildAdvisorPlanInput, parseAdvisorOutput } from './advisor.ts'
import { STUCK_LAST_EVENT_MINUTES, STUCK_SESSION_EVENT_MINUTES, computeTicketHealth } from './ticket-health.ts'
import { createLlmModel } from '../router/llm-model.ts'
import { TASK_CLASSIFY_TIMEOUT_MS, classifyObservedUserMessage } from '../router/task-classifier.ts'
import { CHAT_FILE_LIMIT, CHAT_IMAGE_LIMIT, REVIEW_EVENT_TYPES, SENSITIVE_KEY, EXECUTOR_PRESET_WHITELIST, clipStructuredText, clipText, now, redactSecrets, stripLeadingVoiceHeading, text } from './shared.ts'
import { clawFileMime, safeClawFileName } from '../channels/wechat-claw-file.ts'
import { STATUS_NOTICE_MAX_CHARS, STATUS_NOTICE_PREFIX, boundChannelText, formatRelayBody, formatStatusNotice, normalizeRelayMaxChars } from './notifications.ts'
import { isNotice, makeNotice, renderNotice } from './notice.ts'
import { AUTO_TAG_LEDGER_LIMIT, AUTO_TAG_TURN_THRESHOLD, DISPATCH_TAG_LIMIT, TAG_LIMIT, mergeTags, normalizeAutoTagTurnThreshold, normalizeAutoTags, normalizeTags } from '../store/tags.ts'
import { normalizeExecutorStats } from '../store/executor-stats.ts'
import { topicMatchScore, topicProgressCounts, topicSuggestions } from '../topics.ts'
import { rankCandidateExecutors, scoreExecutor } from './executor-pool.ts'
import { KeyedLock } from './locks.ts'
import { appendRoleContextAsync } from '../role-context.ts'
import { ADVISOR_MAX_TOKENS, isAdvisorTruncatedFinish } from './advisor.ts'
import { ToolRegistry } from '../tools/registry.ts'
import * as controllerHelpers from './controller-helpers.ts'
export * from './controller-helpers.ts'
import { installModelResolver } from './model-resolver.ts'
import { installTicketControl } from './ticket-control.ts'
import { installDispatcher } from './dispatcher.ts'
import { installTurnSettlement } from './turn-settlement.ts'
import { installChatToolHandlers } from '../tools/handlers/chat-tools.ts'
import { installChatDebugHandlers } from '../tools/handlers/chat-debug.ts'

const LIFECYCLE_NOTICE_WINDOW_MS = 30 * 60 * 1000

const {
  ACTIVE, TERMINAL, TERMINAL_REPORT_STATUSES, DEFAULT_EXECUTOR_PRESET,
  CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_TOTAL_BYTES, CHAT_FILE_HARD_MAX_BYTES,
  chatFileSensitiveReason, chatFileErrorMessage, chatFileErrorCode,
  STEER_MAX_DELIVERY_ATTEMPTS, STALE_TICKET_MINUTES, INBOX_DELIVERY_MODES,
  RIA_STEER_PREFIX, RIA_FORWARD_PREFIX, RIA_ANSWER_PREFIX,
  EXECUTOR_ROLE_NOTE_LIMIT, CHAT_MEMORY_NOTICE, STEER_PRE_STEP_BATCH_SIZE,
  STANDARD_SESSION_PRESETS, SYSTEM_CWD_PREFIXES,
  roleSessionTitle, roleExecutorTitle, executorDisplayLabel,
  arrayOfText, newId, contentText, eventOf, messageOf, ticketKind,
  assistantProse, assistantText, scrubValue, parseTimeArg,
  eventTimeOf, eventDataOf, eventReasonText, eventOutcomeText, eventErrorCode,
  turnEndKind, turnEndDetail, turnEndRawError, turnEndDetailCompat,
  eventTypeMatches, eventSummary, normalizeTitle, titleBigrams, titleDice,
  titleScore, containsPath, reportStatus, nonEmptyText,
  selectLatestReport, deriveTicketSummary,
} = controllerHelpers
import { isReflectionDate, reflectionDate } from '../reflection.ts'
import { normalizeAdvisorMaxTokens, normalizeAdvisorTimeoutMs, previousReflectionOccurrence } from '../settings/normalize.ts'
import {
  ESCALATION_POLICIES,
  PTC_TRANSPORTS,
  classify as classifyRisk,
  decideEscalation,
  normalizeEscalationPolicy,
  parseTransportCall,
  resolveEscalationPolicy,
} from './risk.ts'

export class Controller extends ToolRegistry {
  declare service: any;
  declare ctx: any;
  declare stateDir: any;
  declare state: any;
  declare advisorSlots: Map<any, any>;
  declare executorReservations: Map<any, any>;
  declare reflectionArchiveTasks: Map<any, any>;
  declare pendingReflectionArchives: Set<any>;
  declare dispatchingTickets: Set<any>;
  declare stoppingExecutors: Set<any>;
  declare riaTaskTurnOrigins: Map<any, any>;
  declare executorLock: any;
  declare ticketLock: any;
  declare modelCatalogCache: any;
  declare installed: WeakSet<object>;
  declare installedRoles: Map<any, any>;
  declare pendingRestrictions: Map<any, any>;
  declare disposers: any[];
  declare ensuringChat: any;
  declare blockedNotices: Map<any, any>;
  declare pendingNotices: any;
  declare noticeDrain: any;
  declare lastBlockedNoticeAt: Map<any, any>;
  declare turnStartedAt: Map<any, any>;
  declare steerDeliveryLocks: Map<any, any>;
  declare deliveringInbox: Set<any>;
  declare blockedNoticeWindowMs: any;
  declare blockedNoticeMinIntervalMs: any;
  declare sessionApprovalNotices: Map<any, any>;
  declare stuckThresholdMinutes: any;
  declare stuckSessionThresholdMinutes: any;
  declare sessionLastEventAt: Map<any, any>;
  declare pendingApprovals: Map<any, any>;
  declare pendingSettlers: Map<any, any>;
  declare pendingQuestionSettlers: Map<any, any>;
  declare approvalTerminals: Map<any, any>;
  declare chatDecidedApprovals: Map<any, any>;
  declare chatCurrentImages: any[];
  declare chatRecentImageMessages: any[];
  declare approvalToolCalls: Map<any, any>;
  declare approvalRisks: Map<any, any>;
  declare approvalAskedRisks: Map<any, any>;
  declare watchRelayLog: any[];
  declare bootAnnounced: boolean;
  declare relaySkipNotices: Map<any, any>;
  declare turnOutputSeen: Map<any, any>;
  declare abnormalEndNotices: Map<any, any>;
  declare lifecycleNoticeAt: Map<any, any>;
  declare hijackedTurns: Map<any, any>;
  declare cognition: any;
  declare coManagement: any;
  declare executorPresets: any;
  declare autoTagTurnThreshold: any;
  declare noticeRerun: boolean;
  declare ensuringSage: any;
  declare executingTicketsFor: any;
  declare selectSessionModel: any;
  declare install: any;
  declare trackApprovalTicket: any;
  declare recordSuccessfulApprovalOperation: any;
  declare captureChatImages: any;
  declare settleTicketFromExecutorEvent: any;
  declare retryManagerInboxAtTurnEnd: any;
  declare workingTicketFor: any;
  declare retryRestriction: any;
  declare stripStaleSteers: any;
  declare managerInboxSource: any;
  declare managerInboxText: any;
  declare recordInboxDelivered: any;
  declare notifySageProposal: any;
  declare dispatchTicket: any;
  declare isExecutorSelectable: any;
  declare selectResolvableExecutor: any;
  declare executorModelOf: any;
  declare rememberApprovalToolCall: any;
  declare forgetApprovalToolCall: any;
  declare approvalBlockedTicketFor: any;
  declare approvalKey: any;
  declare evaluateApprovalRisk: any;
  declare auditApprovalRisk: any;
  declare approvalRiskLabel: any;
  declare riskArgv: any;
  declare riskPaths: any;
  declare approvalToolDisplay: any;
  declare pendingApprovalFor: any;
  declare createApprovalSettler: any;
  declare closeApprovalSettler: any;
  declare chatCaller: any;
  declare chatCoManage: any;
  declare ticketForApproval: any;
  declare settleApprovalsForGrant: any;
  declare finalizeSavedDone: any;
  declare classifyTransportRisk: any;
  declare observeCoManagedAutoTags: any;
  declare settleCompletedTurnFallback: any;
  declare redispatch: any;
  declare backfillCoManagedExecutorStats: any;
  constructor(service) {
    super()
    this.service = service
    this.ctx = service.ctx
    this.stateDir = service.stateDir
    this.state = new StateStore(service.stateDir, { sqlite: Boolean(service.runtime), eventLog: !service.runtime })
    this.advisorSlots = new Map()
    this.service.tickets.attachState(this.state)
    // Reservations bridge async resolve/create to the synchronous ticket claim.
    // They are not Executor status: an unassigned Executor remains idle, and failed
    // dispatches release their reservation in finally without a background job.
    this.executorReservations = new Map()
    // Reflection Executors are per-run now. Keep the archiving idempotent across
    // duplicate terminal hooks and expose pending work to tests/runtime callers.
    this.reflectionArchiveTasks = new Map()
    this.pendingReflectionArchives = new Set()
    this.dispatchingTickets = new Set()
    this.stoppingExecutors = new Set()
    // Explicit per-session task-turn marker: set when Ria injects a forward or
    // dispatch/resume prompt, consumed by the next turn/end (including aborted),
    // and used only to choose the Claw relay lane. Never inferred from rpcId.
    this.riaTaskTurnOrigins = new Map()
    // Serialize settlement vs steer on one Executor. Ticket locks are kept for
    // callers that need cross-async ticket state changes; see withTicketLock.
    this.executorLock = new KeyedLock()
    this.ticketLock = new KeyedLock()
    this.state.onExecutorStateChanged = ({ executorId, before, after, trigger }) => {
      this.routerEvent({
        event: 'executor.state.changed',
        ticketId: after.currentTicketId || (before && before.currentTicketId) || null,
        sessionId: executorId,
        actor: 'router',
        reason: trigger,
        payload: { executorId, from: before ? before.status : null, to: after.status, trigger, before, after },
      })
    }
    // Process-local model catalog cache for ria_chat_models: 5-minute TTL, no
    // timer and no background refresh; a miss or expiry re-reads the registry.
    this.modelCatalogCache = undefined
    this.installed = new WeakSet()
    // The host can hand back a fresh agent facade for the same session (the
    // agent/created event and sessionController.resolveAgent are two separate
    // resolutions). Scoped tools belong to the session, so key installation by
    // session id as well; otherwise a second install re-registers the same
    // names and the host rejects them as duplicates.
    this.installedRoles = new Map()
    // A preset's tools may not be mounted when agent/created fires. A role that
    // needs a tool restriction is retried at the next pre-step, after the
    // preset has finished mounting, instead of failing session creation.
    this.pendingRestrictions = new Map()
    this.disposers = []
    this.ensuringChat = undefined
    // Read-only blocked notices. Nothing here answers an approval or a
    // question: every result still comes from the downstream next(). Keyed by
    // sessionId|kind so one session cannot flood the Chat with every request
    // it hits.
    this.blockedNotices = new Map()
    // Lazy ticket-notice ticks: { ticketId, edge, approvalId? }. Text is
    // rendered only when delivered, after re-reading the ticket/approval.
    this.pendingNotices = []
    this.noticeDrain = null
    // Pending TTL reverts for ria_chat_debug permission relaxations (in-memory;
    // a restart drops them, matching the grant semantics of a short-lived debug
    // window and avoiding silent cross-restart permission changes).
    this.lastBlockedNoticeAt = new Map()
    this.turnStartedAt = new Map()
    // One shared resume/steer delivery owns entries until prompt acceptance;
    // pre-step skips in-flight entries to avoid double injection.
    this.steerDeliveryLocks = new Map()
    this.deliveringInbox = new Set()
    const noticeOptions = service.options && typeof service.options === 'object' ? service.options : {}
    this.blockedNoticeWindowMs = Number.isFinite(noticeOptions.blockedNoticeWindowMs)
      ? Math.max(0, noticeOptions.blockedNoticeWindowMs)
      : 10 * 60_000
    this.blockedNoticeMinIntervalMs = Number.isFinite(noticeOptions.blockedNoticeMinIntervalMs)
      ? Math.max(0, noticeOptions.blockedNoticeMinIntervalMs)
      : 60_000
    // Session-level approval notices are event-driven: one immediate notice per
    // (session, approval) pair; no timeout reminder timer.
    this.sessionApprovalNotices = new Map()
    // A working ticket whose last event is older than this is reported as a
    // stuck suspect by ria_chat_status / ria_chat_executor_config. One threshold,
    // shared by both views; deployments may override it via options.
    const stuckOption = Number(noticeOptions.v2StuckLastEventMinutes)
    this.stuckThresholdMinutes = Number.isFinite(stuckOption) && stuckOption > 0 ? stuckOption : STUCK_LAST_EVENT_MINUTES
    // Session silence is a wider net than the ticket record: a busy turn emits
    // step events long before it calls ria_executor_report(progress).
    const sessionStuckOption = Number(noticeOptions.v2StuckSessionMinutes)
    this.stuckSessionThresholdMinutes = Number.isFinite(sessionStuckOption) && sessionStuckOption > 0
      ? sessionStuckOption
      : STUCK_SESSION_EVENT_MINUTES
    // Last event time per session, fed by onSessionEvent. Bounded: this map is
    // observability only, never state that a restart must replay.
    this.sessionLastEventAt = new Map()
    // Executor approvals currently holding a ticket. Entries arrive with
    // approval/asked and leave with approval/decided or the turn ending; no
    // timer ever scans this map.
    this.pendingApprovals = new Map()
    // Live approval/request waterflows waiting on a human. Each entry owns a
    // deferred that a successful grant can settle to allowed-once. Keyed by
    // sessionId|callId and bounded; entries leave with approval/decided or the
    // turn ending (no timer).
    this.pendingSettlers = new Map()
    // Live user-questions/request waterflows waiting on a human. Each entry
    // holds a deferred so ria_chat_answer can settle the waterfall directly
    // (matching the approval settler pattern) instead of injecting an ordinary
    // user message that leaves ask_user_question blocked forever.
    this.pendingQuestionSettlers = new Map()
    // Terminal decisions prevent a late approval cancellation/denial from
    // undoing a grant settlement. Bounded and lazily pruned on write.
    this.approvalTerminals = new Map()
    // Approval ids the Chat decided through ria_chat_approval_decide. Kept apart
    // from approvalTerminals: a denial must still reach onApprovalDecided so the
    // blocked ticket records its failure.
    this.chatDecidedApprovals = new Map()
    for (const meta of this.state.ticketMetas()) {
      for (const record of Array.isArray(meta.supersededApprovals) ? meta.supersededApprovals : []) {
        for (const key of [record.approvalId, record.key]) if (key) this.approvalTerminals.set(key, record)
      }
    }
    // Chat user-message images are captured from session events; ticket
    // creation attaches only the current message by default, with a bounded
    // recent-message fallback.
    this.chatCurrentImages = []
    this.chatRecentImageMessages = []
    // Tool arguments cached from tools/pre-execute and keyed by
    // sessionId|callId. approval/request itself carries no argv, so this is how
    // the risk classifier sees the command/path. Entries leave with tools/result.
    this.approvalToolCalls = new Map()
    // One risk decision per approval request, keyed like approvalToolCalls. It
    // memoises classification across approval/asked + approval/request and makes
    // the audit line exactly-once. Bounded by age/count, never by a timer.
    this.approvalRisks = new Map()
    // Risk decision per approval id, kept even when the ticket is not parked
    // (auto-allow), so approval.decided can still state risk/decision.
    this.approvalAskedRisks = new Map()
    // Co-management transport state and in-memory relay pipeline. It owns only
    // watches/cursors/options; approvals and audit reuse the controller.
    this.watchRelayLog = []
    // At-most-once guard for the restart notice: one per Ria process, never
    // repeated by a second startup() call. In-memory on purpose — the notice
    // itself is about THIS process, so persistence would only suppress it.
    this.bootAnnounced = false
    // At-most-once guard for relay.skipped events, keyed sessionId|seq. A
    // co-managed turn may re-deliver the same assistant event; the skip is one
    // fact, so it is recorded once. Bounded and in-memory only.
    this.relaySkipNotices = new Map()
    // Per-ticket blocked(waitingOn=user) notice state: the stable event key, the
    // first delivery time, and how many notices (initial + one 30m reminder)
    // were sent. In-memory only; turn/end never clears it.
    // Assistant text observed per session|turn. A completed turn with no text is
    // an abnormal end for a ticket-free co-managed session; bounded, not persisted.
    this.turnOutputSeen = new Map()
    // At-most-once guard for ticket-free abnormal-end Chat notices, keyed by
    // sessionId|turn|kind. A process restart starts empty and may notify once
    // again; turn/end never clears it. Bounded, not persisted.
    this.abnormalEndNotices = new Map()
    // Time-windowed dedupe for ticket-free lifecycle notices, keyed by
    // sessionId|normalized error kind. Bounded and in-memory only; a later
    // restart may legitimately notify again.
    this.lifecycleNoticeAt = new Map()
    // Turns whose direct user input was intercepted with an empty pre-step
    // (zero LLM call, zero surface write). Settlement skips these turns so an
    // active working ticket is never parked as empty_turn or falsely closed.
    this.hijackedTurns = new Map()
    this.cognition = new CognitionStore({
      stateDir: service.stateDir,
      db: service.runtime ? service.runtime.db : null,
      log: (level, message) => this.log(level, 'cognition: ' + message),
      audit: event => {
        try {
          if (this.service && typeof this.service.routerEvent === 'function') {
            this.service.routerEvent({ ticketId: null, sessionId: 'sage', actor: 'sage', reason: '', payload: {}, ...event })
          }
        } catch { /* audit never blocks memory writes */ }
      },
    })
    try { this.cognition.migrateProposalStatuses() } catch (error) { this.log('warn', 'cognition status migration failed: ' + String(error && error.message ? error.message : error)) }
    this.coManagement = new CoManagement({
      stateDir: service.stateDir,
      state: this.state,
      now: () => now(),
      log: (level, message) => this.log(level, 'co-management: ' + message),
      send: (watch, body, event) => this.sendWatchRelay(watch, body, event),
      notify: message => this.queueChatNotice(message),
      retryDelaysMs: service.options && Array.isArray(service.options.coManagementRetryDelaysMs)
        ? service.options.coManagementRetryDelaysMs
        : undefined,
    })
    const serviceOptions = service.options && typeof service.options === 'object' ? service.options : {}
    // Preset allow-list for managed Executors (create/recreate only; DSH has no
    // live preset switch). Deployments may override via options.executorPresets.
    const configuredPresets = Array.isArray(serviceOptions.executorPresets)
      ? serviceOptions.executorPresets.map(value => text(value)).filter(Boolean)
      : []
    this.executorPresets = configuredPresets.length ? configuredPresets : EXECUTOR_PRESET_WHITELIST.slice()
    const configuredAutoTagThreshold = serviceOptions.autoTagTurnThreshold !== undefined
      ? serviceOptions.autoTagTurnThreshold
      : process.env.RIA_AUTO_TAG_TURN_THRESHOLD
    this.autoTagTurnThreshold = normalizeAutoTagTurnThreshold(configuredAutoTagThreshold, AUTO_TAG_TURN_THRESHOLD)
  }

  /** Mark the next turn of this session as Ria-task-triggered. */
  markRiaTaskTurn(sessionId, trigger, requestId) {
    const id = String(sessionId || '')
    if (!id) return
    this.riaTaskTurnOrigins.set(id, { trigger: String(trigger || 'task'), requestId: requestId || null, at: now() })
  }

  isRiaTaskTurn(sessionId) {
    return this.riaTaskTurnOrigins.has(String(sessionId || ''))
  }

  clearRiaTaskTurn(sessionId) {
    this.riaTaskTurnOrigins.delete(String(sessionId || ''))
  }

  /** Serialize work on one Executor (settlement, steer). */
  withExecutorLock(executorId, task) {
    return this.executorLock.run(executorId, task)
  }

  /** Serialize cross-async ticket operations (resume/stop/plan). */
  withTicketLock(ticketId, task) {
    return this.ticketLock.run(ticketId, task)
  }

  log(level, message) {
    if (typeof this.service.log === 'function') this.service.log(level, 'state: ' + message)
  }

  /** Fire-and-forget control-plane event; never affects the dispatch path. */
  routerEvent(event) {
    try {
      if (this.service && typeof this.service.routerEvent === 'function') this.service.routerEvent(event)
    } catch (error) {
      this.log('warn', 'could not append router event: ' + String(error && error.message ? error.message : error))
    }
  }

  /** Current turn per candidate session for autoTag recency scoring. */
  executorTurnMap(executors) {
    const map: Record<string, any> = {}
    for (const item of Array.isArray(executors) ? executors : []) {
      const id = String(item && item.sessionId || '')
      if (!id) continue
      const turn = Number(item.lastTurn)
      map[id] = Number.isSafeInteger(turn) && turn >= 0 ? turn : 0
    }
    return map
  }

  /** Executor status describes ticket ownership, not a Session's live turn. */
  executorTicketId(executor) {
    if (!executor) return null
    const id = String(executor.sessionId)
    // Execution ownership lives on the ticket meta. A ticket still marked
    // executing on this session owns it, independent of any watch record.
    const executing = this.executingTicketsFor(id)[0]
    if (executing) return String(executing.ticketId)
    const currentTicketId = text(executor.currentTicketId)
    const current = currentTicketId ? this.service.tickets.ticket(currentTicketId) : null
    // Keep an unknown binding occupied rather than risk assigning two tickets.
    const currentIsActive = current && (current.status === 'working' || (current.status === 'blocked' && current.waitingOn === 'approval'))
    if (currentTicketId && (!current || currentIsActive)) return currentTicketId
    const active = this.service.tickets.tickets().find(ticket => String(ticket.executor) === id
      && (ticket.status === 'working' || (ticket.status === 'blocked' && ticket.waitingOn === 'approval')))
    return active ? active.ticketId : null
  }

  /**
   * The only runtime-state cleanup for an Executor. Idempotent: a second call
   * finds nothing to change and emits no event. It clears the live-turn marker,
   * the soft-stop marker and the ticket binding; it never touches coManagement
   * registration (preserveStats:false) and never releases dispatch reservations
   * (the caller still owns its reservation token).
   */
  clearExecutorRuntimeState(sessionId, reason = 'executor.runtime.cleared', { ticketId = null, discardInbox = false, preserveStats = false, clearTurn = false }: Record<string, any> = {}) {
    const id = String(sessionId || '')
    if (!id) return { ok: false, cleared: false, reason: 'executor_required' }
    // Only a genuine turn/end (or a closed Session) may drop the live-turn
    // marker. A blocked/question settlement can run while the turn is still
    // waiting, and clearing it there would let a second turn start.
    if (clearTurn) this.turnStartedAt.delete(id)
    const stopCleared = this.state.clearExecutorStop(id)
    const ticketKey = text(ticketId)
    if (discardInbox && ticketKey) {
      this.state.discardInboxForTicket(ticketKey, { reason, by: 'router' })
    }
    const executor = this.state.executor(id)
    if (!executor) return { ok: false, cleared: false, reason: 'executor_missing' }
    const before = { status: executor.status || 'idle', currentTicketId: executor.currentTicketId || null }
    if (before.status === 'idle' && !before.currentTicketId) return { ok: true, cleared: false, stopCleared, before }
    // 'status' describes a live turn, not ticket ownership. Ticket ownership is
    // derived from the ticket (executorTicketId), so clearing this row cannot
    // hand a still-working ticket to another Executor.
    this.state.addExecutor(id, { status: 'idle', currentTicketId: null }, { trigger: reason, preserveStats })
    const after = { status: 'idle', currentTicketId: null }
    this.routerEvent({
      event: 'executor.runtime.cleared', ticketId: ticketKey || null, sessionId: id,
      actor: 'router', reason, payload: { executorId: id, before, after, reason },
    })
    return { ok: true, cleared: true, stopCleared, before }
  }

  releaseExecutorForTicket(ticketId, trigger) {
    const ticket = this.service.tickets.ticket(ticketId)
    const meta = this.state.ticketMeta(ticketId)
    const terminal = Boolean(ticket && TERMINAL.has(ticket.status))
    let released = 0
    for (const executor of this.state.executors()) {
      if (executor.currentTicketId && String(executor.currentTicketId) !== String(ticketId)) continue
      const assigned = this.executorTicketId(executor)
      if (assigned && assigned !== ticketId) continue
      if (String(executor.currentTicketId || '') !== String(ticketId)
        && String(executor.sessionId) !== String(ticket && ticket.executor)
        && String(executor.sessionId) !== String(meta.executorId || '')) continue
      if (executor.status === 'idle' && !executor.currentTicketId
        && !this.turnStartedAt.has(String(executor.sessionId))
        && !this.state.executorStop(executor.sessionId)) continue
      // Release only clears the binding. lastUsedAt is completion-only: terminal
      // paths such as cancelled/failed/blocked must not move the recency clock.
      const result = this.clearExecutorRuntimeState(executor.sessionId, trigger, { ticketId, discardInbox: terminal })
      if (result.cleared) released += 1
    }
    return released
  }

  /** Approval/ask notices are Chat-visible only for actively co-managed sessions. */
  chatNoticeAllowed(sessionId) {
    const id = String(sessionId || '')
    if (!id) return false
    return Boolean(this.coManagement && typeof this.coManagement.active === 'function' && this.coManagement.active(id))
  }

  suppressChatNotice(sessionId, kind, detail: Record<string, any> = {}) {
    this.routerEvent({
      event: 'notice.suppressed', ticketId: null, sessionId: String(sessionId || ''), actor: 'router',
      reason: 'unwatched', payload: { kind, ...detail, at: now() },
    })
  }

  /** A removed/inactive watch must not receive ticket approval/ask notices. */
  ticketNoticeAllowed(ticket) {
    const executor = String(ticket && ticket.executor || '')
    if (!executor) return true
    const watch = this.coManagement && typeof this.coManagement.watch === 'function' ? this.coManagement.watch(executor) : null
    return !(watch && watch.status !== 'active')
  }

  onTicketTransition(ticket, { from, to, reason }: Record<string, any> = {}) {
    // A ticket waiting on the user is a dead end unless the Chat is told; this
    // hook runs after every committed transition (including ria_executor_report).
    if (to === 'blocked' && from !== 'blocked') {
      if (!this.ticketNoticeAllowed(ticket)) {
        this.suppressChatNotice(String(ticket.executor || ''), ticket.waitingOn === 'approval' ? 'approval' : 'question', { ticketId: ticket.ticketId })
      } else if (ticket.waitingOn === 'user') this.emitTicketNotice(ticket, 'blocked.user')
      else if (ticket.waitingOn === 'approval') this.emitTicketNotice(ticket, 'approval.asked', {
        approvalId: ticket.attention && ticket.attention.ref,
      })
    } else if (to === 'blocked' && from === 'blocked' && ticket.waitingOn === 'user') {
      // Same-state re-report is not a transition edge: it cannot emit. Keep a
      // diagnostic event for operators, but never use a signature table for
      // dedupe; the state-machine edge is the authority.
      this.routerEvent({
        event: 'notice.suppressed',
        ticketId: ticket.ticketId,
        actor: 'router',
        reason: 'duplicate_blocked_user',
        payload: { kind: 'ticket-blocked-user', at: now() },
      })
    }
    // The execution binding is valid only while the ticket is working. Every
    // exit (blocked or terminal) clears it; a resume re-attaches it. This only
    // touches ticket meta — the user's co-management registration survives.
    if (to !== 'working') this.releaseTicketWatch(ticket.ticketId)
    if (!TERMINAL.has(to)) return
    this.releaseExecutorForTicket(ticket.ticketId, reason === 'ria_chat_stop_ticket' ? 'ria_chat_stop_ticket' : 'ticket.' + to)
    // Reflection Executors are per-run, so the ticket is their lifetime. Archive
    // asynchronously: archiveSession is a host call and this hook is post-commit.
    this.queueReflectionArchive(ticket, to)
  }

  /** One notification per (ticket revision + blockedReason); cleared on unblock. */
  /**
   * The only ticket-notice producer. It records a lazy tick; delivery re-reads
   * the ticket/approval and renders text at that moment. No dedupe key or
   * revision comparison exists: the state-machine edge is the sole trigger.
   */
  blockedUserNotice(ticket) {
    const question = text(ticket && ticket.attention && ticket.attention.question)
      || text(ticket && ticket.blockedReason)
      || '有工单等你决定'
    // One structured notice; the reference and clipping come from renderNotice.
    return makeNotice({ kind: 'decision.needed', ticketId: String(ticket && ticket.ticketId || ''), question })
  }

  blockedUserNoticeText(ticket) {
    return renderNotice(this.blockedUserNotice(ticket))
  }

  emitTicketNotice(ticket, edge, extra: Record<string, any> = {}) {
    if (!ticket || !ticket.ticketId) return null
    const tick = {
      ticketId: String(ticket.ticketId),
      edge: String(edge),
      approvalId: extra.approvalId ? String(extra.approvalId) : null,
      enqueuedAt: now(),
    }
    this.pendingNotices.push(tick)
    if (this.noticeDrain) this.noticeRerun = true
    this.routerEvent({
      event: 'ticket.notice.queued',
      ticketId: tick.ticketId,
      payload: {
        edge: tick.edge,
        waitingOn: ticket.waitingOn || null,
        ...(tick.approvalId ? { approvalId: tick.approvalId } : {}),
        at: tick.enqueuedAt,
      },
    })
    // Defer one microtask: onApprovalAsked records pendingApprovals just after
    // the transition; approval ticks must see that record before delivery.
    queueMicrotask(() => { void this.drainPendingNotices() })
    return tick
  }

  async drainPendingNotices() {
    if (this.noticeDrain) return this.noticeDrain
    this.noticeDrain = (async () => {
      do {
        this.noticeRerun = false
        for (const tick of [...this.pendingNotices]) {
        const ticket = this.service.tickets.ticket(tick.ticketId)
        const expected = tick.edge === 'approval.asked' ? 'approval' : 'user'
        const observedStatus = ticket ? ticket.status : null
        const observedWaitingOn = ticket ? ticket.waitingOn : null
        const observedRevision = ticket && Number.isInteger(ticket.revision) ? ticket.revision : null
        const drop = reason => {
          this.pendingNotices = this.pendingNotices.filter(item => item !== tick)
          this.routerEvent({
            event: 'notice.dropped',
            ticketId: tick.ticketId,
            payload: {
              edge: tick.edge,
              reason,
              observedStatus,
              observedWaitingOn,
              observedRevision,
              queuedAt: tick.enqueuedAt,
              droppedAt: now(),
              ...(tick.approvalId ? { approvalId: tick.approvalId } : {}),
            },
          })
        }
        if (!ticket) { drop('ticket_closed'); continue }
        if (['done', 'cancelled', 'failed'].includes(ticket.status)) { drop('ticket_closed'); continue }
        if (ticket.status !== 'blocked' || ticket.waitingOn !== expected) {
          drop(ticket.status === 'open' || ticket.status === 'working' ? 'already_resumed' : 'state_changed')
          continue
        }
        if (tick.edge === 'approval.asked' && (!tick.approvalId || !this.pendingApprovals.has(tick.approvalId))) {
          drop('approval_resolved')
          continue
        }
        const notice = this.renderTicketNotice(ticket, tick)
        const ok = await this.notifyChat(notice, { raw: true })
        if (ok) await this.notifyClawStatus(notice, undefined, 'notice')
        if (!ok) continue // keep the same tick for a later retry
        const deliveredAt = now()
        this.pendingNotices = this.pendingNotices.filter(item => item !== tick)
        this.routerEvent({
          event: 'notice.delivered',
          ticketId: tick.ticketId,
          payload: {
            edge: tick.edge,
            status: ticket.status,
            waitingOn: ticket.waitingOn,
            notice,
            ...(tick.approvalId ? { approvalId: tick.approvalId } : {}),
            queuedAt: tick.enqueuedAt,
            deliveredAt,
            latencyMs: Math.max(0, deliveredAt - tick.enqueuedAt),
          },
        })
        // Keep the old event for existing audit consumers.
        this.routerEvent({
          event: 'ticket.blocked.notified',
          ticketId: tick.ticketId,
          payload: {
            edge: tick.edge,
            status: ticket.status,
            waitingOn: ticket.waitingOn,
            notice,
            ...(tick.approvalId ? { approvalId: tick.approvalId } : {}),
            queuedAt: tick.enqueuedAt,
            deliveredAt,
            latencyMs: Math.max(0, deliveredAt - tick.enqueuedAt),
          },
        })
        }
      } while (this.noticeRerun)
    })().finally(() => { this.noticeDrain = null })
    return this.noticeDrain
  }

  renderTicketNotice(ticket, tick) {
    const question = text(ticket.attention && ticket.attention.question) || text(ticket.blockedReason) || '需要你回答'
    if (tick.edge === 'blocked.user') return this.blockedUserNotice(ticket)
    if (tick.edge === 'approval.asked') {
      const approval = tick.approvalId ? this.pendingApprovals.get(tick.approvalId) : null
      const tool = approval ? approval.toolName : 'unknown'
      const risk = approval && approval.riskLabel ? (approval.riskLabel.text || approval.riskLabel) : (approval && approval.risk && approval.risk.text ? approval.risk.text : 'risk:unknown')
      const policy = approval ? approval.policy : 'unknown'
      const askedAt = approval && Number.isFinite(approval.askedAt) ? approval.askedAt : ticket.updatedAt
      return makeNotice({
        kind: 'approval.requested',
        ticketId: String(ticket.ticketId),
        tool: String(tool),
        reason: String(approval && approval.reason ? approval.reason : question),
        risk: String(risk).replace(/^risk:/, ''),
        policy: String(policy),
        askedAt,
      })
    }
    // A ticket blocked outside the user-decision edge keeps the status form.
    return formatStatusNotice({
      ticketId: ticket.ticketId,
      status: 'blocked',
      summary: question,
      waitingOn: ticket.waitingOn || 'user',
      reason: question,
    }).notice
  }

  /** Active executor binding or an open turn for this ticket; status is not enough. */
  ticketHasActiveExecutor(ticket, meta = null) {
    const ids = new Set([ticket && ticket.executor, meta && meta.executorId].map(value => String(value || '')).filter(Boolean))
    for (const id of ids) {
      if (this.turnStartedAt.has(id)) return true
      const executor = this.state.executor(id)
      if (executor && (executor.status === 'working' || String(executor.currentTicketId || '') === String(ticket.ticketId))) return true
    }
    return false
  }

  /**
   * Bind execution to the ticket, not to co-management. This runs after the
   * ticket is claimed and writes only ticket metadata; coManagement entries are
   * user-owned, so no ticket lifecycle code may add, update or remove them.
   * The write is a merge so unrelated ticket meta (executorId/projectCwd, ...)
   * survives.
   */
  attachTicketWatch(ticket, executor) {
    if (!ticket || !ticket.ticketId || !executor || !executor.sessionId) return null
    const ticketId = String(ticket.ticketId)
    const sessionId = String(executor.sessionId)
    const existing = this.state.ticketMeta(ticketId)
    if (existing && existing.executing === true && String(existing.executorSessionId || '') === sessionId) {
      return { ok: true, ticketId, executorSessionId: sessionId, existing: true }
    }
    this.state.setTicketMeta(ticketId, { executorSessionId: sessionId, executing: true })
    return { ok: true, ticketId, executorSessionId: sessionId, existing: false }
  }

  /**
   * Clear only ticket.meta.executorSessionId and executing. coManagement is
   * never touched here: registration is a user decision. Idempotent, so a
   * duplicate terminal transition cannot error or delete anything.
   */
  releaseTicketWatch(ticketId) {
    const id = String(ticketId || '')
    if (!id || !this.state) return 0
    const meta = this.state.ticketMeta(id)
    if (!meta || (meta.executing !== true && meta.executorSessionId == null)) return 0
    this.state.setTicketMeta(id, { executorSessionId: null, executing: false })
    return 1
  }

  reserveExecutor(executorId, reservation) {
    const id = String(executorId)
    const held = this.executorReservations.get(id)
    if (held && held !== reservation) return false
    this.executorReservations.set(id, reservation)
    return true
  }

  releaseExecutorReservation(executorId, reservation) {
    if (this.executorReservations.get(String(executorId)) === reservation) this.executorReservations.delete(String(executorId))
  }

  releaseExecutorReservations(reservation) {
    for (const [executorId, held] of this.executorReservations) {
      if (held === reservation) this.executorReservations.delete(executorId)
    }
  }

  /** All new/recreated work and reflection Executors share idle initialization. */
  async createIdleExecutor({ scope = 'global', projectId = null, projectCwd = null, executorType = 'work', preset = DEFAULT_EXECUTOR_PRESET, allowAutoDispatch = true, cwd, model = null, tags = [] }, trigger, reservation) {
    const sessionId = 'session-' + randomUUID()
    const artifactDir = join(cwd, executorType === 'reflection' || !projectCwd ? 'runs' : 'ria-runs', sessionId)
    mkdirSync(artifactDir, { recursive: true })
    const seq = executorType === 'reflection' ? this.state.nextReflectionSeq() : this.state.nextExecutorSeq()
    const executorLabel = roleExecutorTitle(executorType, seq)
    this.reserveExecutor(sessionId, reservation)
    try {
      this.state.addExecutor(sessionId, {
        scope, projectId, projectCwd, executorType, preset, allowAutoDispatch, cwd, artifactDir, seq, executorLabel,
        tags: normalizeTags(tags, TAG_LIMIT),
        status: 'idle', currentTicketId: null, createdAt: now(), lastUsedAt: now(),
      }, { trigger })
      const created = await this.createSession({ sessionId, cwd, agentPreset: preset, title: executorLabel })
      // A reflection Executor copies Sage's current model through the same
      // Session-config path ria_chat_session_config uses. Work Executors pass no
      // model and keep the host default. A failed switch aborts creation so the
      // caller never hands a ticket to an Executor with the wrong model.
      if (model && text(model.model)) {
        const applied = await this.selectSessionModel(sessionId, {
          provider: text(model.provider),
          model: text(model.model),
          ...(text(model.reasoningEffort) ? { reasoningEffort: text(model.reasoningEffort) } : {}),
        })
        if (!applied.ok) {
          throw new Error('could not apply the Executor model ' + text(model.provider) + '/' + text(model.model) + ': ' + applied.message)
        }
      }
      this.install(created.agent, 'executor')
      return { sessionId, created: true, preset, meta: this.state.executor(sessionId) }
    } catch (error) {
      this.state.removeExecutor(sessionId)
      this.releaseExecutorReservation(sessionId, reservation)
      throw error
    }
  }

  advisor(scope = 'global') {
    return this.advisorSlots.get(scope) || null
  }

  setAdvisor(scope, sessionId, extra: Record<string, any> = {}) {
    this.advisorSlots.set(scope, { scope, sessionId: String(sessionId), createdAt: Date.now(), ...extra })
  }

  clearAdvisor(scope, sessionId) {
    const current = this.advisorSlots.get(scope)
    if (current && String(current.sessionId) === String(sessionId)) this.advisorSlots.delete(scope)
  }

  advisors() {
    return [...this.advisorSlots.values()]
  }

  roleFor(sessionId) {
    const id = String(sessionId || '')
    if (!id) return null
    if (String(this.state.chatSessionId || '') === id) return ROLE_CHAT
    if (String(this.state.sageSessionId || '') === id) return 'sage'
    for (const advisor of this.advisors()) {
      if (advisor && String(advisor.sessionId) === id) return 'advisor'
    }
    if (this.state.executor(id)) return 'executor'
    return null
  }

  onAgentCreated(agent) {
    const role = this.roleFor(agent && agent.id)
    if (!role) return false
    try {
      this.install(agent, role)
    } catch (error) {
      this.log('error', 'could not install ' + role + ' tools on ' + String(agent && agent.id) + ': ' + String(error && error.message ? error.message : error))
    }
    return true
  }

  onSessionEvent(session, event) {
    if (!session || !event) return false
    const header = session.header
    const id = String(header && header.id !== undefined ? header.id : (session.id !== undefined ? session.id : ''))
    if (!id) return false
    // Consume and clear the task marker on any turn/session end, including
    // error/aborted/disposed paths, so it can never leak into a later turn.
    if (event.type === 'turn/end' || event.type === 'session/ended'
      || event.type === 'session/disposed' || event.type === 'session/end-seed') {
      this.clearRiaTaskTurn(id)
    }
    const turnNumber = event && event.data && Number.isSafeInteger(event.data.turn) ? event.data.turn : null
    // Track whether this turn produced any assistant prose. A ticket-free
    // co-managed turn that ends completed with no prose is an abnormal end and
    // must not disappear silently.
    if (turnNumber !== null) {
      const outputKey = id + '|' + turnNumber
      if (event.type === 'turn/start') {
        this.turnOutputSeen.delete(outputKey)
      } else if (event.type === 'assistant/message' && assistantProse(event).trim()) {
        this.turnOutputSeen.set(outputKey, true)
        if (this.turnOutputSeen.size > 500) this.turnOutputSeen.delete(this.turnOutputSeen.keys().next().value)
      }
    }
    // Runs for every session, including ordinary ones that never return true
    // below: the notice bookkeeping needs their turn boundaries and settlements.
    this.recordSessionActivity(id, event)
    this.trackBlockedNotice(id, event)
    // Approval audit events are what move a Executor's ticket into and out of
    // blocked(waitingOn=approval); see trackApprovalTicket.
    this.trackApprovalTicket(id, event)
    if (event.type === 'tool/result' || event.type === 'command/result' || event.type === 'command/end') this.recordSuccessfulApprovalOperation(id, event.data)
    // Watched independent sessions: relay assistant output and observe direct
    // user messages. This is independent from direct mode's relay.
    if (this.coManagement && this.handleWatchEvent(id, event)) return true
    if (String(this.state.chatSessionId || '') === id) {
      if (event.type === 'user/message') {
        this.captureChatImages(event.data && event.data.content)
        this.maybeTriggerScheduledReflection(event)
      }
      if (event.type === 'turn/start') {
        const turn = event.data && event.data.turn
        if (Number.isSafeInteger(turn)) this.service.currentRiaTurn = turn
      } else if (event.type === 'turn/end') {
        const turn = event.data && event.data.turn
        if (!Number.isSafeInteger(turn) || this.service.currentRiaTurn === turn) this.service.currentRiaTurn = undefined
      }
      return true
    }
    const executor = this.state.executor(id)
    if (!executor) return false
    // A session ending is an executor event for both managed and co-managed
    // kinds; the settlement entry decides the ticket state.
    if (event.type === 'session/end-seed' || event.type === 'session/ended' || event.type === 'session/disposed') {
      // A closed Session cannot own a live turn: serialize cleanup and
      // settlement under the Executor lock so dispatch/steer cannot interleave.
      void this.withExecutorLock(id, async () => {
        const currentExecutor = this.state.executor(id) || executor
        const sessionTicketId = this.executorTicketId(currentExecutor)
        this.clearExecutorRuntimeState(id, 'session.closed', { ticketId: sessionTicketId, clearTurn: true })
        await this.settleTicketFromExecutorEvent(id, event)
      })
    }
    // Co-managed sessions have no ria_* tools: their own reply IS the report.
    if (isCoManaged(executor)) this.handleCoManagedEvent(id, executor, event)
    if (event.type === 'turn/start') {
      // Returning true below stops RiaService.onSessionEvent() before its
      // legacy executor turn/start confirmation, so state must confirm here: this
      // is the real signal that the dispatch actually started. Without it the
      // 60s reconcile sweep parks a perfectly healthy ticket.
      this.service.confirmExecutorTurnStart(id)
      const turn = Number.isSafeInteger(event.data && event.data.turn) ? event.data.turn : undefined
      const currentTicketId = this.executorTicketId(executor)
      this.state.addExecutor(id, { status: currentTicketId ? 'working' : 'idle', currentTicketId, lastTurnAt: now(), ...(turn !== undefined ? { lastTurn: turn } : {}) }, { trigger: 'turn/start' })
    } else if (event.type === 'turn/end') {
      const kind = turnEndKind(event.data && event.data.reason)
      // A completed turn is the only normal end; keep the old behaviour. An
      // error/aborted/max-tokens/unknown end used to be ignored here, leaving
      // the ticket working forever with nobody notified.
      if (kind !== 'completed') {
        // error/aborted turn ends take the same Executor lock as a normal
        // settlement so they cannot interleave with steer/dispatch.
        void this.withExecutorLock(id, () => this.onExecutorTurnFailed(id, event))
        return true
      }
      // Queue turn/end settlement, runtime state cleanup, and deferred inbox
      // flush synchronously on the Executor lock so settlement sees pending
      // inbox entries before retryManagerInboxAtTurnEnd can mark them delivered.
      const turn = Number.isSafeInteger(event.data && event.data.turn) ? event.data.turn : null
      const outputKey = turn === null ? null : id + '|' + turn
      const hadOutput = outputKey ? Boolean(this.turnOutputSeen.get(outputKey)) : true
      if (outputKey) this.turnOutputSeen.delete(outputKey)
      void this.withExecutorLock(id, async () => {
        const currentExecutor = this.state.executor(id) || executor
        const currentTicketId = this.executorTicketId(currentExecutor)
        await this.settleTicketFromExecutorEvent(id, event, { locked: true })
        // A turn that ended is no longer live even when its ticket stays working
        // for more rounds. Ticket ownership remains visible through the ticket
        // itself, so the executor row must not keep status=working here.
        this.clearExecutorRuntimeState(id, 'turn.end', { ticketId: currentTicketId, clearTurn: true })
        this.state.addExecutor(id, { lastTurnAt: now(), ...(turn !== null ? { lastTurn: turn } : {}) }, { trigger: 'turn/end' })
        if (!hadOutput) this.notifyTicketlessAbnormalEnd(id, turn, 'no_output', 'turn 结束但没有 assistant 文本')
        if (currentTicketId) {
          try {
            await this.retryManagerInboxAtTurnEnd(currentTicketId, id)
          } catch (error) {
            this.log('warn', 'could not flush manager inbox after completed turn: ' + String(error && error.message ? error.message : error))
          }
        }
      })
    }
    return true
  }

  /**
   * A Executor turn that did not complete normally must not leave its ticket
   * working forever. Park it as blocked(waitingOn=environment), release the
   * Executor so the next dispatch can reuse it, write `turn.failed` for the
   * timeline, and tell the Chat how to continue. A completed turn never
   * reaches this method.
   */
  /**
   * Notify the Chat about an abnormal end of a ticket-free co-managed session.
   * This is deliberately separate from no_report/ticket settlement: no ticket
   * is created, parked or transitioned, and a session that owns a running
   * ticket keeps using the ticket notice path. Deduplicated per turn and
   * time-windowed per session|normalized error kind (30 minutes) so repeated
   * same-session failures cannot spam the Chat.
   */
  lifecycleNoticeKind(kind, detail) {
    const raw = String(detail || '') + ' ' + String(kind || '')
    if (/PI_AI_ERROR|RESPONSE INCOMPLETE|INVALID_OUTPUT/i.test(raw)) return 'pi_ai_error'
    if (/TIMEOUT|SERVER_ERROR/i.test(raw)) return 'timeout'
    if (String(kind || '') === 'aborted') return 'aborted'
    if (String(kind || '') === 'no_output') return 'no_output'
    return String(kind || 'unknown')
  }

  /**
   * Lifecycle notifications are for sessions the user still cares about:
   * an active co-management watch, a ticket this session currently owns, or a
   * live turn. A ticket-bearing session keeps using the ticket notice path;
   * this predicate only decides whether the ticket-free lifecycle notice may
   * run, and is shared by the failure and completed-without-output entries.
   */
  shouldNotifyLifecycle(sessionId) {
    const id = String(sessionId || '')
    if (!id) return false
    if (this.coManagement && typeof this.coManagement.active === 'function' && this.coManagement.active(id)) return true
    if (this.executorWorkingTicket(id)) return true
    if (this.turnStartedAt.has(id)) return true
    return false
  }

  suppressLifecycleNotice(sessionId, kind, reason) {
    this.routerEvent({
      event: 'notice.suppressed',
      ticketId: null,
      sessionId,
      actor: 'router',
      reason,
      payload: { kind: 'session-lifecycle', errorKind: kind, at: now() },
    })
  }

  lifecycleNoticeAllowed(sessionId, kind, detail) {
    const errorKind = this.lifecycleNoticeKind(kind, detail)
    const key = String(sessionId) + '|' + errorKind
    const at = now()
    for (const [entry, stamp] of this.lifecycleNoticeAt) {
      if (at - Number(stamp) >= LIFECYCLE_NOTICE_WINDOW_MS) this.lifecycleNoticeAt.delete(entry)
    }
    const previous = Number(this.lifecycleNoticeAt.get(key)) || 0
    if (previous && at - previous < LIFECYCLE_NOTICE_WINDOW_MS) {
      this.suppressLifecycleNotice(sessionId, errorKind, 'lifecycle_duplicate')
      return null
    }
    this.lifecycleNoticeAt.set(key, at)
    if (this.lifecycleNoticeAt.size > 500) this.lifecycleNoticeAt.delete(this.lifecycleNoticeAt.keys().next().value)
    return { key, errorKind }
  }

  notifyTicketlessAbnormalEnd(sessionId, turnId, kind, detail) {
    const executor = this.state.executor(sessionId)
    if (!executor || !isCoManaged(executor)) return false
    if (!this.shouldNotifyLifecycle(sessionId)) {
      this.suppressLifecycleNotice(sessionId, this.lifecycleNoticeKind(kind, detail), 'lifecycle_unmanaged')
      return false
    }
    if (this.executorWorkingTicket(sessionId)) return false
    // Any live/bound ticket keeps the ticket settlement path authoritative;
    // this notice is only for a genuinely ticket-free ordinary session.
    if (this.executorTicketId(executor)) return false
    const activeTicket = this.service.tickets.tickets().some(ticket =>
      String(ticket.executor) === String(sessionId) && ['working', 'blocked', 'open', 'intake', 'forked'].includes(ticket.status))
    if (activeTicket) return false
    const key = String(sessionId) + '|' + (turnId == null ? 'unknown' : String(turnId)) + '|' + String(kind)
    if (this.abnormalEndNotices.has(key)) return false
    if (!this.lifecycleNoticeAllowed(sessionId, kind, detail)) return false
    this.abnormalEndNotices.set(key, { at: now() })
    if (this.abnormalEndNotices.size > 500) this.abnormalEndNotices.delete(this.abnormalEndNotices.keys().next().value)
    const reason = clipText(detail || kind || 'unknown', 300)
    this.routerEvent({
      event: 'session.abnormal_end',
      ticketId: null,
      sessionId,
      actor: 'router',
      reason: String(kind || 'unknown'),
      payload: { sessionId, turnId: turnId == null ? null : turnId, kind: String(kind || 'unknown'), detail: reason, at: now() },
    })
    // Unlike queueChatNotice, this must be a one-line 🔔 notice for a plain
    // session, not the "[Router notice]" wrapper. Send raw to Chat and use the
    // notice lane on Claw; a failure must not affect the executor cleanup.
    // One structured notice; renderNotice derives the short session id.
    const notice = makeNotice({ kind: 'session.abnormal_end', sessionId, reason })
    const requestId = RIA_REQUEST_PREFIX + randomUUID()
    void this.notifyChat(notice, { raw: true, requestId }).catch(error => {
      this.log('warn', 'could not notify Chat about abnormal session end: ' + String(error && error.message ? error.message : error))
    })
    void this.notifyClawStatus(notice, requestId, 'notice').catch(error => {
      this.log('warn', 'could not notify Claw about abnormal session end: ' + String(error && error.message ? error.message : error))
    })
    return true
  }

  onExecutorTurnFailed(sessionId, event) {
    const data = event && event.data && typeof event.data === 'object' ? event.data : {}
    const reason = data.reason && typeof data.reason === 'object' ? data.reason : {}
    const kind = turnEndKind(reason)
    const detail = turnEndRawError(reason)
    const turnId = Number.isSafeInteger(data.turn) ? data.turn : null
    const turnLabel = turnId === null ? 'turn' : 'turn ' + turnId
    const at = now()
    const ticket = this.executorWorkingTicket(sessionId)
    const failureCode = kind === 'aborted' ? 'turn_aborted' : 'turn_failed'
    // Emit the failure timeline synchronously; settlement itself is async
    // because terminal grants/notifications are awaited.
    this.routerEvent({
      event: 'turn.failed',
      ticketId: ticket ? ticket.ticketId : null,
      sessionId,
      actor: 'router',
      reason: 'executor ' + turnLabel + ' ended ' + kind,
      payload: {
        ticketId: ticket ? ticket.ticketId : null,
        executorId: sessionId,
        turnId,
        kind,
        detail,
        failureCode,
        blocked: true,
        status: kind === 'error' ? 'failed' : 'blocked',
        at,
      },
    })
    if (turnId !== null) this.turnOutputSeen.delete(sessionId + '|' + turnId)
    const noticeDetail = kind === 'aborted' ? turnEndDetail(reason, kind) : detail
    this.notifyTicketlessAbnormalEnd(sessionId, turnId, kind, noticeDetail)
    // Tool errors and aborts both land here through turn/end. Clear the live
    // runtime state even if the settlement below finds the ticket already
    // terminal, so a failed cleanup can never leave the Executor permanently busy.
    this.clearExecutorRuntimeState(sessionId, kind === 'aborted' ? 'turn.aborted' : 'turn.failed', {
      ticketId: ticket ? ticket.ticketId : null, clearTurn: true,
    })
    return this.settleTicketFromExecutorEvent(sessionId, event)
  }

  /** The working ticket this Executor owns, even if its binding lost the id. */
  /**
   * Co-managed sessions report through their own conversation: an assistant
   * reply becomes a ticket report (structured or unstructured), and a session
   * that disappears parks its ticket on the environment instead of leaving it
   * working forever.
   */
  handleCoManagedEvent(sessionId, executor, event) {
    const type = event && event.type
    const ticket = this.executorWorkingTicket(sessionId)
    if (type === 'assistant/message') {
      if (!ticket || (event.data && event.data.interrupted)) return
      const prose = assistantProse(event)
      if (prose) this.recordCoManagedReport(ticket, sessionId, prose)
    }
    // Session end is settled by settleTicketFromExecutorEvent for every kind.
  }

  /**
   * Co-managed assistant text is progress evidence only; it never settles.
   * The settlement authority is settleCompletedTurnFallback at turn/end.
   */
  recordCoManagedReport(ticket, sessionId, prose) {
    const parsed = parseAssistantReport(prose)
    const report = {
      reportId: newId('report_'),
      ticketId: ticket.ticketId,
      executorId: sessionId,
      status: 'progress',
      summary: parsed.summary,
      evidence: parsed.evidence,
      question: '',
      next: parsed.todo.join('；'),
      at: now(),
      structured: parsed.structured,
      unstructured: parsed.unstructured,
      artifacts: parsed.artifacts,
      raw: parsed.raw,
    }
    this.state.addReport(report)
    try {
      this.service.tickets.updateTicket(ticket.ticketId, { progress: { lastPhase: parsed.summary.slice(0, 200), lastEventAt: now() } })
    } catch (error) {
      this.log('warn', 'could not record progress for ' + ticket.ticketId + ': ' + String(error && error.message ? error.message : error))
    }
    this.routerEvent({
      event: 'co-managed.report',
      ticketId: ticket.ticketId,
      sessionId,
      actor: 'router',
      reason: parsed.structured ? 'structured reply' : 'unstructured reply',
      payload: { ticketId: ticket.ticketId, executorId: sessionId, structured: parsed.structured, reportId: report.reportId, at: report.at },
    })
    return report
  }

  executorWorkingTicket(sessionId) {
    const direct = this.workingTicketFor(sessionId)
    if (direct) return direct
    const executor = this.state.executor(sessionId)
    const bound = executor && executor.currentTicketId ? this.service.tickets.ticket(executor.currentTicketId) : null
    // A stale currentTicketId must not bind another session's working ticket to
    // this one: ownership is part of the predicate. Without this check a
    // ticket-free co-managed session can be parked on the ticket lane by a
    // residual field and its relays are silently dropped (916c7b3 branch).
    if (!bound || bound.status !== 'working') return null
    const owner = String(bound.executor == null ? '' : bound.executor)
    return owner && owner === String(sessionId) ? bound : null
  }

  /**
   * Notice bookkeeping for every session: remember when a turn started (so a
   * notice can say how long the session has been waiting) and drop a session's
   * key once the blocking request settles, so the next one can notify again.
   * Event timestamps only; nothing here schedules work.
   */
  trackBlockedNotice(sessionId, event) {
    if (event.type === 'turn/start') {
      this.rememberTurnStart(sessionId)
      return
    }
    if (event.type === 'turn/end') {
      this.turnStartedAt.delete(sessionId)
      this.clearSessionApprovalNotices(sessionId)
      return
    }
    if (event.type === 'approval/decided') {
      // The waterfall request carries no approval id (only the audit event
      // does), so settlement is tracked per session rather than per request.
      this.clearBlockedNotice(sessionId, 'approval')
      this.clearSessionApprovalNotices(sessionId)
      return
    }
    // A late reply to ask_user_question lands as a normal user message.
    if (event.type === 'user/message') {
      const data = event.data || {}
      const source = data.source || (data.message && data.message.source)
      if (source && source.kind === 'user-question-reply') this.clearBlockedNotice(sessionId, 'question')
    }
  }

  rememberTurnStart(sessionId) {
    this.turnStartedAt.set(sessionId, now())
    if (this.turnStartedAt.size <= 1000) return
    // A session can be abandoned mid-turn; keep the map bounded by dropping the
    // oldest entries rather than running a timer.
    const oldest = [...this.turnStartedAt.entries()].sort((left, right) => left[1] - right[1])
    for (const [key] of oldest.slice(0, oldest.length - 800)) this.turnStartedAt.delete(key)
  }


  /**
   * Fire-and-forget notice: an event callback must never await a prompt.
   * Accepts a structured notice (the normal form) or a plain string (legacy
   * freeform lines that are not notices; see the migration report).
   */
  queueChatNotice(message) {
    // Generic notices are also user-facing status chatter: keep them to one
    // line so no caller can dump a report body into the channel by accident.
    const rendered = isNotice(message) ? renderNotice(message) : message
    const oneLine = String(rendered == null ? '' : rendered).replace(/\s+/g, ' ').trim()
    if (!oneLine) return
    const requestId = RIA_REQUEST_PREFIX + randomUUID()
    void this.notifyChat(oneLine, { requestId }).catch(error => {
      this.log('warn', 'could not notify Chat: ' + String(error && error.message ? error.message : error))
    })
    void this.notifyClawStatus(oneLine, requestId, 'notice').catch(error => {
      this.log('warn', 'could not notify Claw: ' + String(error && error.message ? error.message : error))
    })
  }



  /**
   * Chat system prompt = static role prompt + a live long-term memory block.
   * DSH calls the registered section's text(context) on every assembly, so a
   * cognition write is visible on the very next model step. This is deliberately
   * the only memory delivery path: no host message, event, or version hash.
   */
  chatSystemPrompt(basePrompt, context) {
    const sections = [String(basePrompt)]
    const assist = this.chatContextAssistSummary()
    if (assist) sections.push(assist)
    const voice = this.chatVoiceSummary()
    if (voice) sections.push(voice)
    const projects = this.chatProjectSummary()
    if (projects) sections.push(projects)
    sections.push(this.chatMemorySummary())
    return sections.join('\n\n')
  }

  /** Dynamic Context Assist status so Chat never guesses or works around it. */
  chatContextAssistSummary() {
    try {
      const settings = this.service && this.service.store && typeof this.service.store.settings === 'function'
        ? this.service.store.settings() : {}
      if (settings.contextAssist === true) {
        return '[主动上下文补全] 已开启：仅当你对跨会话现场、长期认知（可先用 ria_chat_cognition_search 查证）或近期工单结论有高置信度能帮上忙的线索时，才对正在运行的工单调用 ria_chat_steer(kind="assist", ticketId, message)（后端会自动加上「这是辅助信息，你可以参考，也可以忽略」提示语）。拿不准就不要发，同一工单避免重复打扰。'
      }
      return '[主动上下文补全] 已关闭：不要主动向任何工单或协管会话发送背景补充、线索或提醒；也不要用 ria_chat_forward 或 ria_chat_steer(kind="steer") 绕道投递。'
    } catch {
      return ''
    }
  }

  /** Voice is bounded and has one source: settings.style. */
  chatVoiceSummary() {
    try {
      const settings = this.service.store.settings()
      const renderer = this.service && this.service.store && typeof this.service.store.voicePrompt === 'function' ? this.service.store.voicePrompt : null
      const rendered = stripLeadingVoiceHeading(renderer ? renderer.call(this.service.store, settings.style).trim() : '')
      if (!rendered) return ''
      // Voice is a structured prompt block: keep paragraphs and "- " list
      // boundaries instead of clipText's one-line collapse.
      return '[说话风格]\n' + clipStructuredText(rendered, 500)
    } catch (error) {
      this.log('warn', 'could not build Chat voice section: ' + String(error && error.message ? error.message : error))
      return ''
    }
  }

  /** All active SQLite projects (max 10, <=1000 chars), independent of Chat cwd. */
  chatProjectSummary() {
    try {
      const projects = this.cognition.listProjects({ status: 'active' })
      const lines = (Array.isArray(projects) ? projects : []).slice(0, 10).map(project => {
        const name = text(project.name) || text(project.projectId) || 'project'
        const workspaces = Array.isArray(project.workspaces) ? project.workspaces.join(', ') : ''
        const overview = clipText(String(project.overview || '').replace(/\s+/g, ' ').trim(), 180)
        return '- ' + name + ' (' + (text(project.projectId) || '?') + ')' + (workspaces ? ' | workspaces: ' + workspaces : '') + (overview ? ' | ' + overview : '')
      })
      const textValue = lines.length ? '[活跃项目概况]\n' + lines.join('\n') : ''
      return textValue.length > 1000 ? textValue.slice(0, 1000) : textValue
    } catch (error) {
      this.log('warn', 'could not build Chat project section: ' + String(error && error.message ? error.message : error))
      return ''
    }
  }

  /**
   * Render the full Chat long-term memory block for the system prompt without
   * truncation. A missing/unreadable cognition store degrades to a placeholder
   * and never throws into assembly.
   */
  chatMemorySummary() {
    const header = '[长期记忆摘要]'
    let view
    try {
      view = this.cognition.chatDigest()
    } catch (error) {
      this.log('warn', 'could not build Chat memory digest: ' + String(error && error.message ? error.message : error))
      view = { text: '', degraded: true, truncated: false }
    }
    const digest = String(view && view.text ? view.text : '').trim()
    if (!digest) {
      return header + '\n' + CHAT_MEMORY_NOTICE + '\n' + (view && view.degraded
        ? '长期记忆暂不可用（SQLite cognition_entries 读取失败），不影响本次会话。'
        : '长期记忆暂无内容（SQLite cognition_entries 为空），不影响本次会话。')
    }
    return header + '\n' + CHAT_MEMORY_NOTICE
      + (view && view.degraded ? '\n部分长期记忆读取失败，仅展示可读内容。' : '')
      + '\n' + digest
  }

  /**
   * Host bridge for agent/pre-step. Restrictions queued at install time are
   * applied here, before the model sees the step's tool list.
   */
  /**
   * Whether direct user input from DSH UI should be blocked for this session.
   * Shared by the backend pre-step guard and the UI composer takeover API so
   * both surfaces agree on every exception (co-managed, waitingOn=user, setting).
   */
  directUserGuardFor(sessionId) {
    const id = String(sessionId || '')
    const riaSessionId = String((this.state && this.state.chatSessionId) || (this.service && this.service.store && this.service.store.riaSessionId) || '') || null
    if (!id) return { blocked: false, role: null, reason: null, hint: '', riaSessionId }
    const role = this.roleFor(id)
    if (isChatRole(role) || (role !== 'advisor' && role !== 'executor' && role !== 'sage')) {
      return { blocked: false, role: role || null, reason: null, hint: '', riaSessionId }
    }
    if (role === 'executor') {
      const executor = this.state.executor(id)
      if (executor && isCoManaged(executor)) {
        return { blocked: false, role, reason: 'co-managed', hint: '', riaSessionId }
      }
    }
    let settings: Record<string, any> = {}
    try { settings = this.service.store.settings() } catch { settings = {} }
    if (settings.blockDirectUserMessages === false) {
      return { blocked: false, role, reason: 'disabled', hint: '', riaSessionId }
    }
    const tickets = this.service.tickets.tickets()
    const waitingForUser = role !== 'sage' && tickets.find(ticket => ticket.status === 'blocked' && ticket.waitingOn === 'user'
      && (String(ticket.executor) === id || (role === 'advisor' && String(ticket.executor) === 'advisor')))
    // A blocked(waitingOn=user) ticket must be answered through Ria, not by
    // typing directly into the managed Executor. Co-managed sessions were
    // already returned above; for a managed executor this exception would
    // disable both the composer takeover and the pre-step guard for the whole
    // session (executor 115 had five such tickets).
    if (waitingForUser && role !== 'executor') {
      return { blocked: false, role, reason: 'waiting_on_user', ticketId: waitingForUser.ticketId, hint: '', riaSessionId }
    }
    const hint = role === 'sage'
      ? '请通过 Ria 与 Sage 交互。Sage 只接受 Ria/Sage 内部提案，直接对话不会被处理。'
      : '请通过 Ria 下达任务。Advisor/Executor 只接受 Ria 派发的工单，直接对话不会被处理。'
    return { blocked: true, role, reason: 'ria_only_session', hint, riaSessionId }
  }

  /**
   * Snapshot of every currently direct-user-blocked session for the client
   * conversation.composer takeover slot. Kept compact and read-only.
   */
  directUserGuardsSnapshot() {
    const riaSessionId = String((this.state && this.state.chatSessionId) || (this.service && this.service.store && this.service.store.riaSessionId) || '') || null
    const candidates = new Set<string>()
    if (this.state && this.state.sageSessionId) candidates.add(String(this.state.sageSessionId))
    for (const advisor of this.advisors()) {
      if (advisor && advisor.sessionId) candidates.add(String(advisor.sessionId))
    }
    if (this.state && typeof this.state.executors === 'function') {
      for (const executor of this.state.executors()) {
        if (executor && executor.sessionId && !isCoManaged(executor)) candidates.add(String(executor.sessionId))
      }
    }
    const sessions: Record<string, any> = {}
    for (const id of candidates) {
      const guard = this.directUserGuardFor(id)
      if (guard.blocked) sessions[id] = { role: guard.role, hint: guard.hint }
    }
    return { riaSessionId, sessions }
  }

  async onPreStep(payload, next) {
    if (this.pendingNotices.length) void this.drainPendingNotices()
    const agent = payload && payload.agent
    if (agent && this.pendingRestrictions.size > 0) {
      const role = this.pendingRestrictions.get(String(agent.id))
      this.retryRestriction(agent, role)
      // A Advisor without its read-only mask can run arbitrary shell commands
      // through the PTC SDK. Never let that step start; a failed turn is safer
      // than an unrestricted manager.
      if (role === 'advisor' && this.pendingRestrictions.has(String(agent.id))) {
        throw new Error('Advisor read-only restriction is not active; refusing an unrestricted step')
      }
      if (role === 'executor' && this.pendingRestrictions.has(String(agent.id))) {
        const executor = this.state.executor(String(agent.id))
        if (executor && executor.executorType === 'reflection') {
          throw new Error('Reflection Executor read-only restriction is not active; refusing an unrestricted step')
        }
      }
    }
    const decision = await next()
    if (!decision || decision.kind !== 'enter') return decision
    const agentId = String(agent && agent.id !== undefined ? agent.id : '')
    const role = this.roleFor(agentId)
    // Chat memory lives in the system prompt section, not in the message
    // stream. Do not inject a host message here: that would be a second path.
    if (isChatRole(role)) return decision
    const guard = this.directUserGuardFor(agentId)
    if (!guard.blocked) return this.applyExecutorPreStep(agentId, role, decision, payload)
    const messages = Array.isArray(decision.messages) ? decision.messages : []
    const direct = messages.filter(message => {
      const source = message && message.source
      return source && source.kind === 'user' && !isRiaRequestId(source.rpcId)
    })
    if (!direct.length) return this.applyExecutorPreStep(agentId, role, decision, payload)
    // Zero-LLM, zero-context-pollution block: returning messages: [] at step 0
    // closes the turn immediately with no model call and no surface writes.
    // Record the hijacked turn so turn/end settlement skips it and cannot park
    // an active working ticket as empty_turn.
    const turn = Number.isSafeInteger(payload && payload.turn) ? payload.turn : null
    if (turn !== null) {
      this.hijackedTurns.set(agentId, turn)
      if (this.hijackedTurns.size > 500) this.hijackedTurns.delete(this.hijackedTurns.keys().next().value)
    }
    const rawText = direct.map(item => contentText(item && item.content)).filter(Boolean).join(' ')
    const normalized = String(rawText).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
    const chars = Array.from(normalized)
    const excerpt = chars.length > 80 ? chars.slice(0, 80).join('') + '…' : normalized
    this.routerEvent({
      event: 'direct_user.blocked',
      ticketId: null,
      sessionId: agentId,
      actor: 'router',
      reason: 'direct-user-message',
      payload: {
        role,
        code: 'executor_rejects_user_input',
        turn,
        excerpt,
        excerptTruncated: chars.length > 80,
        hint: guard.hint,
        at: now(),
      },
    })
    return { ...decision, messages: [] }
  }

  /**
   * Executor-only turn-boundary work. This runs from agent/pre-step, i.e. after
   * the previous tool call has returned and before the next model step starts;
   * it never reaches into a running tool and never calls agent.steer().
   *
   * Order matters: a forced stop wins over steering. A stopped executor must not
   * receive new direction and must not execute another step.
   */
  async applyExecutorPreStep(agentId, role, decision, payload) {
    if (role !== 'executor' || !agentId) return decision
    const stopped = this.applyExecutorSoftStop(agentId, decision, payload)
    if (stopped) return stopped
    return await this.injectSteerAtPreStep(agentId, decision)
  }

  /**
   * Soft stop for the one case DSH cannot interrupt: the ticket was cancelled
   * but the running tool ignored (or never had) the abort. The next pre-step
   * tells the executor to end with a short termination note; if it keeps calling
   * tools after that, the following pre-step rejects the step instead of
   * letting it keep working.
   */
  applyExecutorSoftStop(agentId, decision, payload) {
    const stop = this.state.executorStop(agentId)
    if (!stop) return null
    const ticket = this.service.tickets.ticket(stop.ticketId)
    // A resumed/reopened ticket cancels the pending soft stop.
    if (!ticket || ticket.status !== 'cancelled') {
      this.state.clearExecutorStop(agentId)
      return null
    }
    if (stop.noticedAt) {
      this.state.clearExecutorStop(agentId)
      this.routerEvent({
        event: 'executor.stop.enforced',
        ticketId: stop.ticketId,
        sessionId: agentId,
        actor: 'router',
        reason: 'cancelled-by-stop',
        payload: { ticketId: stop.ticketId, phase: 'reject-step', mode: 'soft', turn: payload && payload.turn, step: payload && payload.step },
      })
      return { kind: 'reject', reason: 'cancelled-by-stop' }
    }
    this.state.markExecutorStopNoticed(agentId)
    const instruction = [
      '[Manager stop · ticket 已取消]',
      'ticket ' + stop.ticketId + ' 已被用户强制停止' + (stop.reason ? '（原因：' + stop.reason + '）' : '') + '。',
      '不要再调用任何工具，不要继续执行后续步骤。只输出一段简短的终止说明：说明已停止、当前做到哪一步、还有哪些没有做。',
    ].join('\n')
    this.routerEvent({
      event: 'executor.stop.enforced',
      ticketId: stop.ticketId,
      sessionId: agentId,
      actor: 'router',
      reason: 'cancelled-by-stop',
      payload: { ticketId: stop.ticketId, phase: 'pre-step', mode: 'soft', turn: payload && payload.turn, step: payload && payload.step },
    })
    const notice = {
      id: 'msg_' + randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: instruction }],
      source: { kind: 'ria-task-host', form: 'executor-stop', ticketId: stop.ticketId, reason: stop.reason, rpcId: RIA_REQUEST_PREFIX + randomUUID() },
    }
    return { ...decision, messages: [...(Array.isArray(decision.messages) ? decision.messages : []), notice] }
  }

  /**
   * Deliver up to STEER_PRE_STEP_BATCH_SIZE pending steering items as ONE host
   * message at the step boundary. The message carries ticketId and every
   * inboxId, and each item is marked delivered only after the message is built.
   * A longer backlog is left for the following boundary, not dropped.
   */
  async injectSteerAtPreStep(agentId, decision) {
    const active = this.executorWorkingTicket(agentId)
    // Drop any steer that belonged to a former ticket before this step can
    // consume it into the current ticket's context.
    await this.stripStaleSteers(agentId, active ? active.ticketId : '', 'pre-step')
    const tickets = this.service.tickets.tickets().filter(ticket =>
      ticket && ticket.status === 'working' && String(ticket.executor) === agentId)
    if (!tickets.length) return decision
    const batch = []
    for (const ticket of tickets) {
      if (batch.length >= STEER_PRE_STEP_BATCH_SIZE) break
      for (const entry of this.state.pendingInbox(ticket.ticketId, agentId)) {
        if (batch.length >= STEER_PRE_STEP_BATCH_SIZE) break
        if (!this.deliveringInbox.has(entry.id)) batch.push({ ticket, entry })
      }
    }
    if (!batch.length) return decision
    const ticketIds = [...new Set(batch.map(item => String(item.ticket.ticketId)))]
    const inboxIds = batch.map(item => String(item.entry.id))
    const sources = [...new Set(batch.map(item => this.managerInboxSource(item.entry)))]
    const lines = [this.managerInboxText(batch.map(item => item.entry))]
    lines.push('以上是 Ria 转来的方向调整，按最新指令继续当前执行；不要把它当成新任务另起一轮。')
    const notice = {
      id: 'msg_' + randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: lines.join('\n') }],
      source: {
        kind: 'user',
        rpcId: RIA_STEER_PREFIX + randomUUID(),
        form: 'steer',
        source: sources.length === 1 ? sources[0] : 'mixed',
        sources,
        ticketId: batch[0].ticket.ticketId,
        ticketIds,
        inboxId: inboxIds[0],
        inboxIds,
      },
    }
    this.recordInboxDelivered(batch.map(item => item.entry), agentId, 'pre-step')
    return { ...decision, messages: [...(Array.isArray(decision.messages) ? decision.messages : []), notice] }
  }


  async promptSession(sessionId, message, mode = 'queue', requestId) {
    const signal = new AbortController().signal
    return await this.ctx.sessionController.prompt({
      requestId: requestId || (RIA_REQUEST_PREFIX + randomUUID()),
      sessionId: String(sessionId),
      mode,
      content: Array.isArray(message) ? message : [{ type: 'text', text: String(message) }],
    }, signal)
  }

  /**
   * Inject a Ria-authored message into a live session as a user-role message
   * with an explicit source kind. agent.steer preserves the custom source;
   * if the target has no live steering API, fall back to a normal prompt with
   * a ria_ request id, which the direct-user guard still recognizes as injected.
   */
  async injectUserMessage(sessionId, content, kind, requestId, sourceExtra: Record<string, any> = {}) {
    const id = String(sessionId)
    const rpcId = requestId || (RIA_REQUEST_PREFIX + randomUUID())
    const parts = Array.isArray(content) ? content : [{ type: 'text', text: String(content) }]
    const source = { kind, rpcId, ...(sourceExtra && typeof sourceExtra === 'object' ? sourceExtra : {}) }
    const resolved = await this.ctx.sessionController.resolveAgent(id)
    if (resolved && !resolved.error && resolved.agent && typeof resolved.agent.steer === 'function') {
      resolved.agent.steer({
        id: 'msg_' + randomUUID(),
        role: 'user',
        content: parts,
        source,
      })
      return { injected: true, kind, requestId: rpcId }
    }
    await this.promptSession(id, parts, 'steer', rpcId)
    return { injected: false, kind, requestId: rpcId }
  }

  imageRejection(error) {
    const code = String(error && error.code || '')
    const reason = String(error && (error.reason || (error.data && error.data.reason)) || '')
    const message = String(error && error.message || '')
    return code === 'session/attachment-invalid' || code === 'model_no_image'
      || reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES' || code === 'MODEL_DOES_NOT_SUPPORT_IMAGES'
      || /does not support image input|不支持图片输入/i.test(message)
  }

  /** Only explicit pre-admission image rejections may be retried as text. A
   * timeout/unknown send failure might have been accepted: never double-send it.
   */
  async promptWithImageFallback(sessionId, content, body, { mode = 'queue', requestId, labels = [], probe = false }: Record<string, any> = {}) {
    const id = requestId || RIA_REQUEST_PREFIX + randomUUID()
    let reason
    if (probe && content.some(part => part && part.type === 'image')) {
      reason = await this.service.modelImageProblem(sessionId, new AbortController().signal)
    }
    if (!reason) {
      try {
        await this.promptSession(sessionId, content, mode, id)
        return { imagesAttached: labels.length || content.filter(part => part && part.type === 'image').length, imagesDegraded: false }
      } catch (error) {
        if (!this.imageRejection(error)) throw error
        reason = String(error && error.message ? error.message : error)
      }
    }
    const warning = '图片未能附带，已降级为纯文字：' + reason
    this.log('warn', 'multimodal delivery degraded for ' + sessionId + ': ' + reason)
    await this.promptSession(sessionId, body + '\n\n[' + warning + ']', mode, id)
    return { imagesAttached: 0, imagesDegraded: true, warning,
      imageWarnings: (labels.length ? labels : ['image']).map(path => ({ path, reason })) }
  }

  /** Bounded reads via one file descriptor avoid a growing file bypassing the
   * 10MB stat check. Content type comes from bytes, never a trusted extension.
   */
  readChatImage(path) {
    if (typeof path !== 'string' || !path.trim() || !isAbsolute(path.trim()) || path.includes('\0')) {
      throw Object.assign(new Error('图片必须是非空本地绝对路径'), { code: 'image_path_invalid' })
    }
    let fd
    try {
      const canonical = realpathSync(path.trim())
      if (!statSync(canonical).isFile()) throw Object.assign(new Error('图片不是普通文件：' + path), { code: 'image_invalid' })
      fd = openSync(canonical, 'r')
      const info = fstatSync(fd)
      if (!info.isFile() || info.size <= 0) throw Object.assign(new Error('图片不是非空普通文件：' + path), { code: 'image_invalid' })
      if (info.size > CHAT_IMAGE_MAX_BYTES) throw Object.assign(new Error('单张图片上限 10MB：' + path), { code: 'image_too_large' })
      const buffer = Buffer.alloc(info.size)
      let offset = 0
      while (offset < buffer.length) {
        const read = readSync(fd, buffer, offset, buffer.length - offset, offset)
        if (!read) break
        offset += read
      }
      if (offset !== buffer.length || fstatSync(fd).size !== info.size) throw Object.assign(new Error('读取期间图片发生变化，请重试：' + path), { code: 'image_changed' })
      const mediaType = imageMediaType(buffer)
      if (!mediaType) throw Object.assign(new Error('不是支持的图片（PNG/JPEG/WebP/GIF）：' + path), { code: 'image_type_invalid' })
      return { path: canonical, name: basename(canonical), buffer, mediaType }
    } catch (error) {
      if (error && error.code && String(error.code).startsWith('image_')) throw error
      throw Object.assign(new Error('图片不存在或不可读：' + path + '（' + String(error && error.code || 'unknown') + '）'), { code: 'image_missing' })
    } finally { if (fd !== undefined) closeSync(fd) }
  }

  async prepareChatImages({ images, attachments }: Record<string, any> = {}, { partial = false, hostValidation = true }: Record<string, any> = {}) {
    for (const [label, input] of [['images', images], ['attachments', attachments]]) {
      if (input !== undefined && !Array.isArray(input)) return { ok: false, code: 'images_invalid', message: label + ' 必须是数组' }
    }
    if (images && images.some(path => typeof path !== 'string')) return { ok: false, code: 'images_invalid', message: 'images 必须是本地图片绝对路径数组；引用请用 attachments' }
    const inputs = [...(images || []), ...(attachments || [])]
    if (inputs.length > CHAT_IMAGE_LIMIT) return { ok: false, code: 'images_limit', message: '一次最多 5 张图片（images 与 attachments 合计）' }
    const files = [], results = []
    let total = 0
    for (const input of inputs) {
      let path = typeof input === 'string' ? input : ''
      let expectedSha = ''
      try {
        if (typeof input !== 'string') {
          const ref = input && typeof input === 'object' ? input.attachment || input : null
          if (!ref || typeof ref !== 'object') throw Object.assign(new Error('图片附件引用必须是对象或本地绝对路径'), { code: 'image_reference_invalid' })
          path = text(ref.path)
          if (ref.attachmentId !== undefined || !path) {
            const match = /^sha256:([a-f0-9]{64})$/i.exec(String(ref.attachmentId || ''))
            if (!match) throw Object.assign(new Error('图片引用缺少有效 attachmentId/path'), { code: 'image_reference_invalid' })
            expectedSha = match[1].toLowerCase()
          }
          if (!path) {
            const store = typeof this.ctx.get === 'function' ? this.ctx.get('attachments') : null
            if (store && typeof store.imageHostPath === 'function') path = await store.imageHostPath(ref)
            if (!path) {
              const home = process.env.DSH_HOME || join(process.env.HOME || '', '.dsh')
              path = join(home, 'attachments', 'v1', 'objects', expectedSha.slice(0, 2), expectedSha)
            }
          }
        }
        const file = this.readChatImage(path)
        if (expectedSha && createHash('sha256').update(file.buffer).digest('hex') !== expectedSha) {
          throw Object.assign(new Error('图片附件校验值与 attachmentId 不符'), { code: 'image_reference_invalid' })
        }
        total += file.buffer.length
        if (total > CHAT_IMAGE_TOTAL_BYTES) return { ok: false, code: 'images_total_too_large', message: '一次图片总量上限 20MB；未投递' }
        files.push(file)
        results.push({ path, ok: true, file })
      } catch (error) {
        const failure = { path: path || String(input && input.attachmentId || ''), ok: false,
          code: error && error.code || 'image_invalid', message: String(error && error.message || error) }
        results.push(failure)
        if (!partial) return { ...failure, results: results.map(({ file, ...result }) => result) }
      }
    }
    if (hostValidation && files.length) {
      try {
        const store = typeof this.ctx.get === 'function' ? this.ctx.get('attachments') : null
        const batch = files.map(file => ({ data: file.buffer, mediaType: file.mediaType, name: file.name }))
        if (store && typeof store.validateImageBatch === 'function') store.validateImageBatch(batch)
        if (store && typeof store.validateImage === 'function') for (const image of batch) await store.validateImage(image)
      } catch (error) {
        return { ok: false, code: 'images_attachment_rejected', message: '宿主拒绝图片附件：' + String(error && error.message || error) }
      }
    }
    return { ok: true, files, results, totalBytes: total,
      parts: files.map(file => ({ type: 'image', mediaType: file.mediaType, data: file.buffer.toString('base64'), name: file.name })) }
  }

  async attachWorkspace(sessionId, cwd) {
    try {
      return await this.service.attachWorkspaceSession(sessionId, cwd)
    } catch (error) {
      this.log('warn', 'could not attach ' + sessionId + ' to ' + cwd + ': ' + String(error && error.message ? error.message : error))
      return undefined
    }
  }

  async createSession({ sessionId, cwd, agentPreset, title }) {
    mkdirSync(cwd, { recursive: true })
    const created = await this.ctx.sessionController.create({ sessionId, cwd, agentPreset })
    if (created && created.agentPreset && String(created.agentPreset) !== agentPreset) {
      throw new Error('DSH created ' + sessionId + ' with preset ' + String(created.agentPreset) + ', expected ' + agentPreset)
    }
    const resolved = await this.service.resolve(sessionId)
    if ('error' in resolved) throw new Error('session ' + sessionId + ' was created but its agent is unavailable: ' + resolved.error.message)
    try {
      await this.ctx.sessionController.rename({ sessionId, title })
    } catch (error) {
      this.log('warn', 'could not rename ' + sessionId + ': ' + String(error && error.message ? error.message : error))
    }
    await this.attachWorkspace(sessionId, cwd)
    return { sessionId, agent: resolved.agent, created: true, preset: agentPreset }
  }

  async ensureChat() {
    if (this.ensuringChat) return this.ensuringChat
    this.ensuringChat = this.doEnsureChat().finally(() => { this.ensuringChat = undefined })
    return this.ensuringChat
  }

  async doEnsureChat() {
    const stored = this.state.chatSessionId
    if (stored) {
      try {
        const resolved = await this.service.resolve(stored)
        if (!('error' in resolved)) {
          this.install(resolved.agent, 'chat')
          this.service.store.setRia(stored, 'standard')
          await this.attachWorkspace(stored, this.stateDir)
          this.state.clearError('chat')
          return { sessionId: stored, created: false, preset: 'standard' }
        }
        if (resolved.error.code !== 'session/not-found') {
          throw new Error('cannot open Chat ' + stored + ': ' + resolved.error.message)
        }
        this.state.clearChat(stored)
      } catch (error) {
        this.state.recordError('chat', error, { sessionId: stored, phase: 'resume' })
        if (String(this.service.store.riaSessionId || '') === String(stored)) this.service.store.clearRia()
        throw error
      }
    }
    const sessionId = 'session-' + randomUUID()
    this.state.setChat(sessionId)
    try {
      const result = await this.createSession({ sessionId, cwd: this.stateDir, agentPreset: 'standard', title: roleSessionTitle('chat') })
      this.service.store.setRia(sessionId, 'standard')
      this.install(result.agent, 'chat')
      this.state.clearError('chat')
      return { sessionId, created: true, preset: 'standard' }
    } catch (error) {
      this.state.recordError('chat', error, { sessionId, phase: 'create' })
      this.state.clearChat(sessionId)
      if (String(this.service.store.riaSessionId || '') === String(sessionId)) this.service.store.clearRia()
      throw error
    }
  }

  sageSystemPrompt() {
    const principles = clip(this.cognition.principlesSummary(SAGE_PRINCIPLES_MAX_CHARS) || '（principles 为空）', SAGE_PRINCIPLES_MAX_CHARS)
    return sagePrompt({ principles })
  }

  async ensureSage() {
    if (this.ensuringSage) return await this.ensuringSage
    this.ensuringSage = this.doEnsureSage().finally(() => { this.ensuringSage = undefined })
    return await this.ensuringSage
  }

  async doEnsureSage() {
    const stored = this.state.sageSessionId
    if (stored) {
      try {
        const resolved = await this.service.resolve(stored)
        if (!('error' in resolved)) {
          this.install(resolved.agent, 'sage')
          await this.attachWorkspace(stored, this.stateDir)
          // Existing Sage keeps its original system prompt snapshot; INDEX is
          // re-read through ria_sage_read when freshness matters.
          return { sessionId: stored, created: false, preset: 'standard' }
        }
        if (resolved.error.code !== 'session/not-found') throw new Error('cannot open Sage ' + stored + ': ' + resolved.error.message)
        this.state.clearSage(stored)
      } catch (error) {
        this.state.recordError('sage', error, { sessionId: stored, phase: 'resume' })
        throw error
      }
    }
    return await this.createSageSession()
  }

  async createSageSession() {
    const sessionId = 'session-' + randomUUID()
    this.state.setSage(sessionId)
    this.sageSystemPrompt()
    try {
      const result = await this.createSession({ sessionId, cwd: this.stateDir, agentPreset: 'standard', title: roleSessionTitle('sage') })
      this.install(result.agent, 'sage')
      return { sessionId, created: true, preset: 'standard' }
    } catch (error) {
      this.state.clearSage(sessionId)
      throw error
    }
  }

  advisorSnapshot(ticket, meta: Record<string, any> = {}) {
    let snapshot
    let degraded = false
    let experience = []
    try {
      snapshot = this.cognition.retrieve({ workspace: meta.projectCwd, goal: ticket.goal })
      degraded = Boolean(snapshot.degraded)
    } catch (error) {
      degraded = true
      snapshot = { snapshot: '', degraded: true, files: [] }
      this.log('warn', 'cognition retrieval failed for ' + ticket.ticketId + ': ' + String(error && error.message ? error.message : error))
    }
    try {
      experience = selectAdvisorExperience({
        cognition: this.cognition,
        workspace: meta.projectCwd,
        tags: meta.routingTags,
        goal: ticket.goal,
        topic: this.primaryTopicTitle(ticket.ticketId),
      })
    } catch (error) {
      degraded = true
      this.log('warn', 'advisor experience retrieval failed for ' + ticket.ticketId + ': ' + String(error && error.message ? error.message : error))
    }
    return { snapshot, degraded, experience }
  }

  primaryTopicTitle(ticketId) {
    const topicId = this.service.store.primaryTopicFor(ticketId)
    const topic = topicId ? this.service.store.topic(topicId) : null
    return topic ? text(topic.title) : ''
  }

  /**
   * The model of one chat: whatever the person talks to Ria with also plans the
   * work. There is no separate Advisor/Router model setting, so switching the
   * chat model switches delegation too. An unresolvable chat (cold, archived,
   * deleted) falls back to the host default inside modelForTarget; only a host
   * with no model at all yields undefined.
   */
  async chatModelFor(sessionId) {
    const target = text(sessionId) || text(this.state.chatSessionId)
    if (target && this.service && typeof this.service.modelForTarget === 'function') {
      try {
        const current = await this.service.modelForTarget(target)
        if (current && current.provider && current.model) return current
      } catch { /* fall through to the host default */ }
    }
    try {
      const defaults = this.ctx.get('agentDefaultModel')
      const selection = defaults && typeof defaults.currentSelection === 'function' ? defaults.currentSelection() : undefined
      if (selection && selection.provider && selection.model) return { provider: selection.provider, model: selection.model, ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}) }
    } catch { /* fall through */ }
    return undefined
  }

  async resolveAdvisorModel(sessionId) {
    const selection = await this.chatModelFor(sessionId)
    if (selection) return selection
    const error = new Error('Advisor model is unavailable')
    error.code = 'advisor_model_unavailable'
    throw error
  }

  /**
   * Effective Advisor budget. Read from settings on every call so a settings POST
   * takes effect without a restart; code defaults only apply when the store has
   * nothing usable.
   */
  advisorLimits() {
    let settings: Record<string, any> = {}
    try {
      settings = this.service && this.service.store && typeof this.service.store.settings === 'function'
        ? this.service.store.settings()
        : {}
    } catch { settings = {} }
    return {
      timeoutMs: normalizeAdvisorTimeoutMs(settings.advisorTimeoutMs),
      maxTokens: normalizeAdvisorMaxTokens(settings.advisorMaxTokens),
    }
  }

  async callAdvisorModel({ system, user, sessionId, timeoutMs, maxTokens }: Record<string, any> = {}) {
    const llm = this.service.routerLlm || this.ctx.get('llm')
    if (!llm || typeof llm.stream !== 'function') {
      const error = new Error('Advisor llm service is unavailable')
      error.code = 'advisor_llm_unavailable'
      throw error
    }
    const limits = this.advisorLimits()
    // One resolution feeds BOTH layers: the outer Promise.race and the
    // AbortController inside createLlmModel. Never let them diverge.
    const resolvedTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : limits.timeoutMs
    const resolvedMaxTokens = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : limits.maxTokens
    const { provider, model, reasoningEffort } = await this.resolveAdvisorModel(sessionId)
    const client = createLlmModel({ llm, provider, model, maxTokens: resolvedMaxTokens, temperature: 0, timeoutMs: resolvedTimeout, ...(reasoningEffort ? { reasoningEffort } : {}) })
    let lastError
    let totalLatency = 0
    const deadline = Date.now() + resolvedTimeout
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const started = Date.now()
      const remaining = Math.max(1, deadline - Date.now())
      let timer
      try {
        const pending = client.generate({ system, user, maxTokens: resolvedMaxTokens })
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error('Advisor model call exceeded ' + resolvedTimeout + 'ms')
            error.code = 'advisor_timeout'
            reject(error)
          }, remaining)
        })
        const result: any = await Promise.race([pending, timeout])
        totalLatency += Number(result.latencyMs) || (Date.now() - started)
        const finishReason = typeof result.finish?.reason === 'string'
          ? result.finish.reason
          : (result.finish?.reason?.kind || '')
        return {
          text: result.text, usage: result.usage, latencyMs: totalLatency, attempts: attempt,
          provider, model, reasoningEffort, finishReason,
          maxTokens: resolvedMaxTokens,
          timeoutMs: resolvedTimeout,
          inputChars: Array.from(String(system || '') + String(user || '')).length,
          outputChars: Array.from(String(result.text || '')).length,
        }
      } catch (error) {
        totalLatency += Date.now() - started
        lastError = error
        if (error && error.code === 'advisor_timeout') break
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    const failure = new Error(String(lastError && lastError.message ? lastError.message : lastError))
    failure.code = lastError && lastError.code === 'advisor_timeout' ? 'advisor_timeout' : 'advisor_model_failed'
    failure.attempts = 2
    failure.latencyMs = totalLatency
    failure.provider = provider
    failure.model = model
    failure.reasoningEffort = reasoningEffort
    failure.timeoutMs = resolvedTimeout
    failure.maxTokens = resolvedMaxTokens
    failure.cause = lastError
    throw failure
  }

  async createAdvisorForTicket(ticket, meta: Record<string, any> = {}, request = null, extra = '') {
    return await this.planTicketStateless(ticket, meta, request, extra)
  }

  /** Non-blocking side-channel: WorkOrder text may cite a stale tool name. */
  warnUnknownWorkOrderTools(ticketId, workOrder, source) {
    const unknown = unknownWorkOrderTools([
      workOrder && workOrder.summary,
      workOrder && workOrder.steps,
      workOrder && workOrder.acceptance,
      workOrder && workOrder.artifacts,
      workOrder && workOrder.notes,
    ])
    for (const tool of unknown) {
      this.log('warn', 'workorder.unknown_tool: ' + tool + ' in ' + source + ' for ' + ticketId)
      this.routerEvent({
        event: 'workorder.unknown_tool',
        ticketId,
        sessionId: '',
        actor: 'router',
        reason: source,
        payload: { tool, source, ticketId },
      })
    }
    return unknown
  }

  persistWorkOrder(ticketId, plan, { by = 'advisor', sessionId = '', reason = 'stateless llm' }: Record<string, any> = {}) {
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId }
    const workOrder: Record<string, any> = {
      ticketId,
      summary: text(plan.summary),
      steps: arrayOfText(plan.steps),
      acceptance: text(plan.acceptance) || ticket.acceptance,
      artifacts: arrayOfText(plan.artifacts),
      notes: text(plan.notes),
      by,
      createdAt: now(),
    }
    const requestedRouting = plan.routing && typeof plan.routing === 'object' && !Array.isArray(plan.routing) ? plan.routing : null
    if (requestedRouting) {
      const tags = mergeTags(requestedRouting.tags)
      if (tags.length) {
        workOrder.routing = { tags }
      }
    }
    const requestedTopic = plan.topic && typeof plan.topic === 'object' && !Array.isArray(plan.topic) ? plan.topic : null
    if (Array.isArray(plan.experience) && plan.experience.length) workOrder.experience = plan.experience
    if (requestedTopic && (text(requestedTopic.action) === 'reuse' || text(requestedTopic.action) === 'create')) {
      workOrder.topic = {
        action: text(requestedTopic.action),
        ...(text(requestedTopic.topicId) ? { topicId: text(requestedTopic.topicId) } : {}),
        ...(text(requestedTopic.title) ? { title: text(requestedTopic.title) } : {}),
        ...(text(requestedTopic.brief) ? { brief: text(requestedTopic.brief) } : {}),
      }
    }
    if (!workOrder.summary) return { ok: false, code: 'summary_required', message: 'summary must not be empty' }
    if (!workOrder.steps.length) return { ok: false, code: 'steps_required', message: 'steps must contain at least one step' }
    const requestedPolicy = text(plan.escalationPolicy)
    const escalationPolicy = normalizeEscalationPolicy(requestedPolicy)
    if (requestedPolicy && !escalationPolicy) return { ok: false, code: 'invalid_escalation_policy', message: 'invalid escalationPolicy' }
    const meta = this.state.ticketMeta(ticketId)
    if (Array.isArray(meta.attachments) && meta.attachments.length) workOrder.attachments = meta.attachments
    if (Array.isArray(meta.attachmentNotes) && meta.attachmentNotes.length) workOrder.attachmentNotes = meta.attachmentNotes
    let proposal = null
    if (plan.cognitionProposal && typeof plan.cognitionProposal === 'object' && text(plan.cognitionProposal.text)) {
      proposal = this.cognition.propose({
        author: 'advisor', source: 'stateless_advisor', ticketId,
        kind: text(plan.cognitionProposal.kind) || 'add',
        targetEntryId: text(plan.cognitionProposal.targetEntryId),
        scope: text(plan.cognitionProposal.scope) || 'global',
        body: text(plan.cognitionProposal.body) || text(plan.cognitionProposal.text),
        cause: text(plan.cognitionProposal.cause),
        sources: Array.isArray(plan.cognitionProposal.sources) ? plan.cognitionProposal.sources : [],
        text: text(plan.cognitionProposal.text),
        evidence: arrayOfText(plan.cognitionProposal.evidence),
      })
    }
    if (proposal) this.notifySageProposal(proposal)
    this.warnUnknownWorkOrderTools(ticketId, workOrder, 'advisor.stateless.workorder')
    this.state.setWorkOrder(ticketId, workOrder)
    this.state.setTicketMeta(ticketId, {
      phase: 'planned',
      ...(escalationPolicy ? { escalationPolicy } : {}),
      ...(proposal ? { cognitionProposalId: proposal.id } : {}),
      ...(workOrder.routing && workOrder.routing.tags.length ? { routingTags: mergeTags(meta.routingTags, workOrder.routing.tags) } : {}),
    })
    this.routerEvent({ event: 'advisor.plan.persisted', ticketId, sessionId, actor: 'advisor', reason, payload: { summary: clip(workOrder.summary, 200), steps: workOrder.steps.length } })
    return { ok: true, workOrder, ...(escalationPolicy ? { escalationPolicy } : {}), ...(proposal ? { cognitionProposal: proposal } : {}) }
  }

  async blockTicketInternal(ticketId, { reason, question }: Record<string, any> = {}) {
    const ticket = this.service.tickets.ticket(ticketId)
    if (!ticket) return { ok: false, code: 'ticket_missing', message: 'ticket not found: ' + ticketId }
    const message = text(reason)
    if (!message) return { ok: false, code: 'reason_required', message: 'reason must not be empty' }
    const moved = this.service.tickets.transitionTicket(ticketId, 'blocked', {
      actor: 'advisor', executor: 'advisor', waitingOn: 'user',
      blockedReason: message, attention: { kind: 'question', question: text(question) || message }, reason: 'stateless advisor blocked',
    })
    if (!moved.ok) return { ok: false, code: moved.code, message: moved.message }
    this.state.setTicketMeta(ticketId, { phase: 'blocked' })
    await this.notifyTicketStatus(ticketId, 'blocked', message, { waitingOn: 'user', reason: text(question) || message })
    return { ok: true, ticketId, status: 'blocked', waitingOn: 'user' }
  }

  /** Project key for a ticket: workspace-derived, null for a global ticket. */
  ticketProjectKey(meta: Record<string, any> = {}) {
    const cwd = text(meta && meta.projectCwd)
    return cwd ? projectKey(cwd) : null
  }

  /**
   * Optional Advisor input: candidate Topics in the ticket's Project plus the
   * Executor tag vocabulary. Any failure degrades to an empty hint; planning
   * itself never depends on it.
   */
  advisorRoutingHints(ticket, meta: Record<string, any> = {}) {
    try {
      const projectKeyValue = this.ticketProjectKey(meta)
      const store = this.service.store
      const suggestions = topicSuggestions({
        goal: ticket.goal,
        projectKey: projectKeyValue,
        topics: store.topics(),
        links: store.links(),
        tickets: store.tickets(),
        limit: 15,
      })
      const topicLines = suggestions.topics.map(item => '- ' + item.topicId + ': ' + clip(item.title, 40)
        + ' (待' + item.counts.open + '/完' + item.counts.done + ')'
        + (item.tags && item.tags.length ? ' [' + item.tags.join(', ') + ']' : ''))
      const header = '[候选主题 (Project: ' + (projectKeyValue || 'global') + ')]'
      const body = topicLines.length
        ? clip(topicLines.join('\n'), 1300)
        : '（同项目暂无候选主题；不要复用其它项目或全局主题）'
      const footer = '（主题是项目内的长期模块/方向，单项目控制在 8~12 个以内；优先 reuse 已有 topicId，切勿为单次审计/重构/工单新建碎主题）'
      const topicBlock = [header, body, footer]
      const closed = this.archivedSessionIds()
      const executors = this.state.executors().filter(executor => executor.executorType !== 'reflection'
        && !closed.has(String(executor.sessionId))
        && (projectKeyValue
          ? executor.projectCwd === meta.projectCwd || executor.cwd === meta.projectCwd
          : !executor.projectCwd))
      const vocab = [...new Set(executors.flatMap(executor => [...(executor.tags || []), ...Object.keys(executor.autoTags || {})]))].slice(0, 24)
      const parts = [topicBlock.join('\n')]
      if (vocab.length) parts.push('[可用 Executor 标签词表] ' + vocab.join(', '))
      return parts.join('\n')
    } catch (error) {
      this.log('warn', 'advisor routing hints degraded: ' + String(error && error.message ? error.message : error))
      return ''
    }
  }

  /**
   * Deterministically attach the Advisor's optional topic to the ticket.
   * Explicit meta.topicId wins; otherwise reuse/create with same-project dedupe.
   * Every failure is a degraded router event, never a dispatch blocker.
   */
  async assignTicketTopic(ticket, meta: Record<string, any> = {}, workOrder = null) {
    const ticketId = String(ticket && ticket.ticketId ? ticket.ticketId : '')
    const store = this.service.store
    const degrade = (code, message, extra: Record<string, any> = {}) => {
      try {
        this.routerEvent({
          event: 'topic.auto_assign.degraded', ticketId, sessionId: '', actor: 'router', reason: 'advisor topic',
          payload: { code, message: String(message || code), ...extra },
        })
      } catch { /* observability can never block dispatch */ }
      return { ok: false, code }
    }
    try {
      if (!ticketId) return degrade('ticket_missing', 'ticket id missing')
      if (text(meta && meta.topicId)) return { ok: true, skipped: 'explicit' }
      const requested = workOrder && workOrder.topic && typeof workOrder.topic === 'object' && !Array.isArray(workOrder.topic)
        ? workOrder.topic
        : null
      if (!requested) {
        this.routerEvent({
          event: 'topic.auto_assign.degraded', ticketId, sessionId: '', actor: 'router', reason: 'advisor topic',
          payload: { code: 'topic_missing', ticketId },
        })
        return { ok: true, skipped: 'none' }
      }
      const projectKeyValue = this.ticketProjectKey(meta)
      const activeSameProject = topic => Boolean(topic && !topic.archivedAt && !topic.mergedInto
        && (topic.projectKey || null) === projectKeyValue)
      const attach = topicId => store.linkTicket(topicId, ticketId, 'primary')
      const reused = topicId => {
        this.routerEvent({ event: 'topic.auto_assigned', ticketId, sessionId: '', actor: 'router', reason: 'advisor topic', payload: { mode: 'reused', topicId, projectKey: projectKeyValue } })
        return { ok: true, mode: 'reused', topicId }
      }
      if (requested.action === 'reuse') {
        const targetId = text(requested.topicId)
        const target = targetId ? store.topic(targetId) : null
        if (target && activeSameProject(target)) {
          attach(target.topicId)
          return reused(target.topicId)
        }
        // A hallucinated or cross-project reuse falls through to create/dedupe.
      }
      let title = clip(text(requested.title), 60)
      if (!title) {
        const fallback = topicSuggestions({
          goal: ticket.goal, projectKey: projectKeyValue,
          topics: store.topics(), links: store.links(), tickets: store.tickets(), limit: 3,
        }).topics.find(item => item.score >= 0.45)
        if (fallback) {
          attach(fallback.topicId)
          return reused(fallback.topicId)
        }
        return degrade('topic_title_required', 'advisor topic.create has no title and no high-score suggestion')
      }
      const candidates = store.topics().filter(activeSameProject)
      const normalized = title.toLowerCase()
      const duplicate = candidates.find(topic => String(topic.title).trim().toLowerCase() === normalized)
        || candidates.find(topic => topicMatchScore(title, topic.title) >= 0.75)
      if (duplicate) {
        attach(duplicate.topicId)
        return reused(duplicate.topicId)
      }
      // Soft cap: when a project already has >= 12 active topics, fold creates
      // with moderate overlap back into the closest existing topic instead of
      // proliferating one-ticket topics.
      if (candidates.length >= 12) {
        const folded = topicSuggestions({
          goal: title + '\n' + (ticket.goal || ''),
          projectKey: projectKeyValue,
          topics: candidates,
          links: store.links(),
          tickets: store.tickets(),
          limit: 1,
        }).topics.find(item => item.score >= 0.3)
        if (folded) {
          attach(folded.topicId)
          this.routerEvent({ event: 'topic.auto_assigned', ticketId, sessionId: '', actor: 'router', reason: 'advisor topic (soft-cap fold)', payload: { mode: 'reused', folded: true, requestedTitle: title, topicId: folded.topicId, projectKey: projectKeyValue } })
          return { ok: true, mode: 'reused', folded: true, topicId: folded.topicId }
        }
      }
      const created = store.addTopic({ title, brief: text(requested.brief), projectKey: projectKeyValue })
      attach(created.topicId)
      this.routerEvent({ event: 'topic.auto_assigned', ticketId, sessionId: '', actor: 'router', reason: 'advisor topic', payload: { mode: 'created', topicId: created.topicId, projectKey: projectKeyValue } })
      return { ok: true, mode: 'created', topicId: created.topicId }
    } catch (error) {
      return degrade(error && error.code ? error.code : 'topic_assign_failed', error && error.message ? error.message : error)
    }
  }

  /** Render predecessor ticket context for `follows` so Advisor sees prior goal/resolution. */
  advisorFollowsContext(ticket) {
    const follows = Array.isArray(ticket && ticket.follows) ? ticket.follows.filter(Boolean) : []
    if (!follows.length) return ''
    const lines = ['[前置工单上下文（follows）]']
    for (const id of follows.slice(0, 5)) {
      const target = this.service && this.service.tickets && typeof this.service.tickets.dependencyTarget === 'function'
        ? this.service.tickets.dependencyTarget(id)
        : (this.service && this.service.tickets ? this.service.tickets.knownTicket(id) : null)
      if (!target) {
        lines.push('- ' + id + '（未找到）')
        continue
      }
      const goal = clip(String(target.goal || '').replace(/\s+/g, ' ').trim(), 160)
      const summary = target.resolution && (target.resolution.summary || target.resolution.reason)
        ? clip(String(target.resolution.summary || target.resolution.reason).replace(/\s+/g, ' ').trim(), 240)
        : (target.failure && target.failure.message ? '失败：' + clip(String(target.failure.message).replace(/\s+/g, ' ').trim(), 180) : '')
      lines.push('- ' + target.ticketId + ' [' + target.status + '] 目标：' + (goal || '—') + (summary ? ' ｜ 结论：' + summary : ''))
    }
    return lines.length > 1 ? lines.join('\n') : ''
  }

  async planTicketStateless(ticket, meta: Record<string, any> = {}, request = null, extra = '') {
    const ticketId = String(ticket.ticketId)
    const started = Date.now()
    if (this.state.workOrder(ticketId)) {
      const dispatched = await this.dispatchTicket(ticketId, '')
      return { ...dispatched, ticketId, stateless: true }
    }
    const { snapshot, degraded, experience } = this.advisorSnapshot(ticket, meta)
    // The chat that asked for this work owns the model. Resume and startup
    // recovery carry no request, so the ticket origin names the same chat.
    const requestSessionId = text(request && request.sessionId) || text(ticket && ticket.origin && ticket.origin.sessionId)
    let system = advisorPlanSystemPrompt()
    const hints = this.advisorRoutingHints(ticket, meta)
    const followsContext = this.advisorFollowsContext(ticket)
    const user = buildAdvisorPlanInput({ ticket, request, meta, extra: [extra, followsContext, hints].filter(Boolean).join('\n\n'), snapshot, degraded, experience })
    let parsed
    let lastError
    let lastRun
    let roleContextAttempts = 0
    let usage = { input: 0, output: 0, total: 0 }
    const advisorMetrics = () => ({
      model: lastRun && lastRun.model ? String(lastRun.model) : (lastError && lastError.model ? String(lastError.model) : ''),
      effort: lastRun && lastRun.reasoningEffort ? String(lastRun.reasoningEffort) : (lastError && lastError.reasoningEffort ? String(lastError.reasoningEffort) : ''),
      maxTokens: lastRun && lastRun.maxTokens ? lastRun.maxTokens : ADVISOR_MAX_TOKENS,
      inputChars: lastRun && Number.isFinite(lastRun.inputChars) ? lastRun.inputChars : Array.from(String(system || '') + String(user || '')).length,
      outputChars: lastRun && Number.isFinite(lastRun.outputChars) ? lastRun.outputChars : Array.from(String(lastRun && lastRun.text ? lastRun.text : '')).length,
      durationMs: lastRun && Number.isFinite(lastRun.latencyMs) ? lastRun.latencyMs : (lastError && Number.isFinite(lastError.latencyMs) ? lastError.latencyMs : Date.now() - started),
      finishReason: lastRun && lastRun.finishReason ? String(lastRun.finishReason) : '',
    })
    const logAdvisorContext = (parsedValue, failure) => {
      appendRoleContextAsync(this.stateDir, {
        at: now(),
        role: 'advisor',
        ticketId,
        phase: 'advisor.plan',
        model: lastRun && (lastRun.model || lastRun.provider) ? String(lastRun.model || lastRun.provider) : 'stateless-advisor',
        durationMs: Date.now() - started,
        // Which budget and effort this call ran with: the two inputs that explain
        // latency, so a slow plan can be attributed without guessing.
        effort: (lastRun && lastRun.reasoningEffort) || (lastError && lastError.reasoningEffort) || null,
        timeoutMs: (lastRun && Number.isFinite(lastRun.timeoutMs) ? lastRun.timeoutMs : null)
          ?? (lastError && Number.isFinite(lastError.timeoutMs) ? lastError.timeoutMs : null),
        attempt: roleContextAttempts || 1,
        degraded,
        error: failure ? String(failure && failure.message ? failure.message : failure) : null,
        input: {
          prompt: system + '\n\n' + user,
          cognition: snapshot.files || [],
          hints: clip(hints, 500),
          extra: clip(extra, 1000),
        },
        output: {
          raw: lastRun && lastRun.text ? lastRun.text : '',
          parsed: parsedValue && parsedValue.action === 'plan' ? parsedValue.workOrder : (parsedValue && parsedValue.block ? parsedValue.block : null),
          usage,
        },
      }, { retentionDays: this.service.options && Number.isFinite(this.service.options.roleContextRetentionDays) ? this.service.options.roleContextRetentionDays : 14 })
    }
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      roleContextAttempts = attempt
      try {
        lastRun = await this.callAdvisorModel({ system, user, sessionId: requestSessionId })
        usage = {
          input: Number(lastRun.usage && lastRun.usage.input ? lastRun.usage.input : 0),
          output: Number(lastRun.usage && lastRun.usage.output ? lastRun.usage.output : 0),
          total: Number(lastRun.usage && lastRun.usage.total ? lastRun.usage.total : 0),
        }
        if (isAdvisorTruncatedFinish(lastRun.finishReason)) {
          lastError = Object.assign(new Error('Advisor output truncated (finishReason=' + String(lastRun.finishReason) + ')'), { code: 'advisor_output_truncated', outputFragment: String(lastRun.text || '').slice(0, 200) })
          this.routerEvent({ event: 'advisor.plan.truncated', ticketId, sessionId: '', actor: 'advisor', reason: 'stateless llm', payload: { ...advisorMetrics(), message: lastError.message } })
          break
        }
        parsed = parseAdvisorOutput(lastRun.text)
        if (parsed.ok) break
        if (parsed.code === 'advisor_attempted_tool_call') {
          lastError = Object.assign(new Error(parsed.message), { code: 'advisor_attempted_tool_call', outputFragment: parsed.outputFragment || String(lastRun.text || '').slice(0, 200) })
          if (attempt === 1) {
            system = system + '\n\n你没有可调用的工具，禁止输出任何 tool_call / 函数调用标签，只返回 JSON plan'
            continue
          }
        } else if (parsed.code === 'invalid_output') {
          const fragment = String(lastRun.text || '').slice(0, 200)
          lastError = Object.assign(new Error(parsed.message + ' | output: ' + fragment), { code: 'advisor_output_unparsable', outputFragment: fragment })
        } else {
          lastError = Object.assign(new Error(parsed.message), { code: parsed.code })
        }
      } catch (error) {
        lastError = error
        if (error && error.code === 'advisor_timeout') {
          this.routerEvent({ event: 'advisor.plan.timeout', ticketId, sessionId: '', actor: 'advisor', reason: 'stateless llm', payload: { ...advisorMetrics(), message: String(error.message || error) } })
          break
        }
        if (error && error.attempts) lastRun = { ...lastRun, attempts: error.attempts, latencyMs: error.latencyMs }
        // callAdvisorModel already spent the two-attempt budget.
        break
      }
    }
    const latencyMs = lastRun && lastRun.latencyMs ? lastRun.latencyMs : Date.now() - started
    const attempts = lastRun && lastRun.attempts ? lastRun.attempts : 2
    // Record which model and thinking effort planned: the chat selection is the
    // only knob, so these are the fields that make drift visible in the log.
    const modelLabel = lastRun && lastRun.model ? String(lastRun.provider || '') + '/' + String(lastRun.model) : undefined
    const effortLabel = lastRun && typeof lastRun.reasoningEffort === 'string' && lastRun.reasoningEffort ? lastRun.reasoningEffort : undefined
    if (!parsed || !parsed.ok) {
      const code = lastError && lastError.code ? lastError.code : 'advisor_model_failed'
      this.routerEvent({
        event: 'advisor.plan.failed', ticketId, sessionId: '', actor: 'advisor', reason: 'stateless llm',
        payload: { briefSummary: clip(ticket.goal, 300), cognitionIds: snapshot.files || [], degraded, latencyMs, attempts, usage, code, ...(modelLabel ? { model: modelLabel } : {}), ...(effortLabel ? { effort: effortLabel } : {}), ...advisorMetrics(), message: String(lastError && lastError.message ? lastError.message : lastError) },
      })
      logAdvisorContext(null, lastError)
      const finalCode = code === 'invalid_output' ? 'advisor_output_unparsable' : code
      if (finalCode === 'advisor_attempted_tool_call') {
        this.routerEvent({
          event: 'advisor.plan.tool_call', ticketId, sessionId: '', actor: 'advisor', reason: 'stateless llm',
          payload: { ...advisorMetrics(), code: finalCode, outputFragment: lastError && lastError.outputFragment ? String(lastError.outputFragment) : '' },
        })
      }
      const failure = new Error(String(lastError && lastError.message ? lastError.message : lastError))
      failure.code = ['advisor_output_truncated', 'advisor_output_unparsable', 'advisor_attempted_tool_call', 'advisor_timeout', 'advisor_model_failed', 'summary_required', 'steps_required', 'reason_required'].includes(finalCode) ? finalCode : 'advisor_model_failed'
      failure.outputFragment = lastError && lastError.outputFragment ? String(lastError.outputFragment) : (lastRun && lastRun.text ? String(lastRun.text).slice(0, 200) : '')
      failure.attempts = attempts
      failure.latencyMs = latencyMs
      throw failure
    }
    if (parsed.action === 'plan') {
      // Attach the optional Advisor topic before the WorkOrder is persisted and
      // dispatched; failures only degrade and never block the ticket.
      await this.assignTicketTopic(ticket, meta, parsed.workOrder)
      const persisted = this.persistWorkOrder(ticketId, parsed.workOrder, { by: 'advisor', sessionId: '', reason: 'stateless llm' })
      if (!persisted.ok) {
        this.routerEvent({ event: 'advisor.plan.failed', ticketId, sessionId: '', actor: 'advisor', reason: 'stateless llm', payload: { briefSummary: clip(ticket.goal, 300), cognitionIds: snapshot.files || [], degraded, latencyMs, attempts, usage, code: persisted.code, message: persisted.message } })
        const failure = new Error(persisted.message)
        failure.code = persisted.code
        throw failure
      }
      logAdvisorContext(parsed, null)
      const dispatched = await this.dispatchTicket(ticketId, '')
      this.routerEvent({
        event: 'advisor.plan', ticketId, sessionId: '', actor: 'advisor', reason: 'stateless llm',
        payload: {
          briefSummary: clip(ticket.goal, 300), cognitionIds: snapshot.files || [], degraded, latencyMs, attempts, usage,
          ...advisorMetrics(),
          workOrderSummary: clip(/* persisted */ (persisted as any).workOrder.summary, 200), steps: /* persisted */ (persisted as any).workOrder.steps.length,
          ...((persisted as any).escalationPolicy ? { escalationPolicy: (persisted as any).escalationPolicy } : {}),
          dispatched: { ok: Boolean(dispatched && dispatched.ok), ...(dispatched && dispatched.executorSessionId ? { executorSessionId: dispatched.executorSessionId } : {}) },
        },
      })
      return { ...dispatched, ticketId, stateless: true, degraded, workOrder: /* persisted */ (persisted as any).workOrder }
    }
    logAdvisorContext(parsed, null)
    const blocked = await this.blockTicketInternal(ticketId, parsed.block)
    this.routerEvent({ event: 'dispatch.blocked', ticketId, sessionId: '', actor: 'advisor', reason: 'stateless blocked', payload: { briefSummary: clip(ticket.goal, 300), reason: parsed.block.reason, question: parsed.block.question || '', degraded } })
    return { ...blocked, stateless: true, degraded }
  }


  async ensureExecutor(scope = 'global', projectId = null, projectCwd = undefined, ticketId = null, preset = null, reservation = null, routing: Record<string, any> = {}) {
    const held = reservation || Symbol('ensureExecutor')
    try {
      const workspaceCwd = text(projectCwd)
      // A request configures only new Executors, never an idle reused Executor.
      const requestedPreset = text(preset)
      const executorPreset = this.executorPresets.includes(requestedPreset) ? requestedPreset : DEFAULT_EXECUTOR_PRESET
      const ticketTags = normalizeTags(routing.ticketTags, TAG_LIMIT)
      const primaryTopicId = routing.topicId || null
      const currentTurnBySession = this.executorTurnMap(this.state.executors())
      const selectable = { scope, projectId, projectCwd: workspaceCwd, executorType: 'work', ticketTags, currentTurnBySession, autoTagTurnThreshold: this.autoTagTurnThreshold }
      const avoid = routing.avoidExecutorIds instanceof Set ? routing.avoidExecutorIds : new Set()
      const eligible = this.state.executors().filter(item => !avoid.has(String(item.sessionId)) && this.isExecutorSelectable(item, selectable))
      // Deterministic affinity ranking replaces the old lastUsedAt-only sort;
      // liveness/occupancy checks stay in isExecutorSelectable above.
      const candidates = rankCandidateExecutors(eligible, {
        executorType: 'work', ticketTags, primaryTopicId,
        currentTurnBySession, autoTagTurnThreshold: this.autoTagTurnThreshold,
        ...(workspaceCwd ? { projectCwd: workspaceCwd } : {}),
      }).map(entry => entry.executor)
      const reusable = await this.selectResolvableExecutor(candidates, ticketId, held, workspaceCwd || null, { ticketTags, currentTurnBySession, autoTagTurnThreshold: this.autoTagTurnThreshold })
      if (reusable) return { sessionId: reusable.sessionId, created: false, preset: reusable.preset || DEFAULT_EXECUTOR_PRESET, meta: reusable }
      const primaryTopic = primaryTopicId ? this.service.store.topic(primaryTopicId) : null
      const seededTags = mergeTags(ticketTags, primaryTopic && primaryTopic.tags)
      const fallbackTag = normalizeTags([projectId, workspaceCwd ? basename(workspaceCwd) : '', 'general'], TAG_LIMIT)[0] || 'general'
      const initialTags = seededTags.length ? seededTags : [fallbackTag]
      const created = await this.createIdleExecutor({
        scope, projectId, projectCwd: workspaceCwd || null, executorType: 'work', preset: executorPreset,
        cwd: workspaceCwd || join(this.stateDir, 'executors'), tags: initialTags,
      }, 'executor.create', held)
      // New work Executors always start with non-empty tags (ticket/topic tags
      // or a project/workspace fallback) so they remain routable even if their
      // first ticket does not complete.
      if (created && created.meta && primaryTopicId) {
        this.state.addExecutor(created.sessionId, {
          recentTopics: [primaryTopicId, ...(created.meta.recentTopics || []).filter(id => id !== primaryTopicId)].slice(0, 5),
        }, { trigger: 'executor.topic' })
        return { ...created, meta: this.state.executor(created.sessionId) }
      }
      return created
    } finally {
      // Dispatch callers retain the same token until their ticket is claimed.
      if (!reservation) this.releaseExecutorReservations(held)
    }
  }


  /**
   * Drop Executor bindings whose Session no longer exists. Archived Sessions keep
   * their binding (unarchiving is a user action) and are simply not selectable.
   * Idempotent: a second run finds nothing to remove.
   */
  /**
   * One startup pass repairs Executor rows. Two independent repairs:
   *
   * 1. Historical dirty pointers: for ANY status, a currentTicketId that no
   *    longer exists or points at a terminal ticket is stale. It would make the
   *    row forever unselectable (isExecutorSelectable rejects any
   *    currentTicketId), so clear it and the same-ticket stop marker.
   * 2. Working without a live turn: only the host's positive idle evidence
   *    (running=false, no active/queued/pending input) may reset it.
   *
   * Both are idempotent and never touch coManagement registration.
   */
  async reconcileExecutorStates() {
    let repaired = 0
    for (const item of this.state.executors()) {
      const executorId = String(item.sessionId)
      const pointer = text(item.currentTicketId)
      if (!pointer) continue
      const bound = this.service.tickets.ticket(pointer)
      if (bound && !TERMINAL.has(bound.status)) continue
      const result = this.clearExecutorRuntimeState(executorId, 'startup.reconcile.dirty_ticket', {
        ticketId: pointer, discardInbox: true, preserveStats: false,
      })
      if (!result.cleared) continue
      const after = { status: 'idle', currentTicketId: null }
      const reason = bound ? 'currentTicketId points at terminal ticket ' + bound.status : 'currentTicketId points at a missing ticket'
      this.routerEvent({
        event: 'executor.state.reconciled', ticketId: pointer, sessionId: executorId,
        actor: 'router', reason,
        payload: { executorId, before: result.before, after, reason, missing: !bound, ticketStatus: bound ? bound.status : null },
      })
      repaired += 1
    }
    // A stop request for a ticket that is already terminal/missing is stale even
    // when the executor row itself is otherwise healthy. Clearing it must not
    // touch the live binding.
    for (const item of this.state.executors()) {
      const executorId = String(item.sessionId)
      const stop = this.state.executorStop(executorId)
      if (!stop) continue
      const stopTicket = stop.ticketId ? this.service.tickets.ticket(String(stop.ticketId)) : null
      if (stopTicket && !TERMINAL.has(stopTicket.status)) continue
      this.state.clearExecutorStop(executorId)
      this.routerEvent({
        event: 'executor.state.reconciled', ticketId: stop.ticketId || null, sessionId: executorId,
        actor: 'router', reason: 'stopRequest points at a terminal or missing ticket',
        payload: { executorId, stopRequest: { ticketId: stop.ticketId || null, reason: stop.reason || '' }, cleared: true },
      })
      repaired += 1
    }
    for (const item of this.state.executors()) {
      const executorId = String(item.sessionId)
      if (item.status !== 'working' || item.currentTicketId || this.executorTicketId(item)
        || this.executorReservations.has(executorId) || this.turnStartedAt.has(executorId)) continue
      let state
      try {
        state = await this.ctx.sessionController.state({ sessionId: executorId }, new AbortController().signal)
      } catch (error) {
        this.log('warn', 'could not reconcile executor state for ' + executorId + ': ' + String(error && error.message ? error.message : error))
        continue
      }
      // Unknown is not idle. Pending input/queued turns also count as live
      // activity even if the host reports running=false at this boundary.
      if (!state || state.running !== false || state.active === true
        || (Array.isArray(state.queue) && state.queue.length)
        || (Array.isArray(state.pendingInput) && state.pendingInput.length)) continue
      const current = this.state.executor(executorId)
      // The read may race a turn/start or dispatch; recheck synchronously before write.
      if (!current || current.status !== 'working' || current.currentTicketId || this.executorTicketId(current)
        || this.executorReservations.has(executorId) || this.turnStartedAt.has(executorId)) continue
      const before = { status: current.status, currentTicketId: null }
      const after = { status: 'idle', currentTicketId: null }
      const reason = 'working without a ticket; host confirms no active turn or queued input'
      const result = this.clearExecutorRuntimeState(executorId, 'startup.reconcile', { ticketId: null, preserveStats: false })
      if (!result.cleared) continue
      this.routerEvent({
        event: 'executor.state.reconciled', ticketId: null, sessionId: executorId,
        actor: 'router', reason, payload: { executorId, before, after, reason },
      })
      repaired += 1
    }
    return repaired
  }

  async reconcileExecutorBindings() {
    const archived = this.archivedSessionIds()
    let removed = 0
    for (const item of this.state.executors()) {
      if (item.status === 'working' && item.currentTicketId) continue
      const id = String(item.sessionId || '')
      if (!id || archived.has(id)) continue
      const started = Date.now()
      let message = ''
      let missing = false
      try {
        const resolved = await this.service.resolve(id)
        if (resolved && !('error' in resolved)) continue
        message = resolved && resolved.error ? String(resolved.error.message || resolved.error.code || '') : ''
        const code = resolved && resolved.error && resolved.error.code ? String(resolved.error.code) : ''
        missing = /not-found|not_found|missing/i.test(code + ' ' + message)
      } catch (error) {
        message = String(error && error.message ? error.message : error)
        missing = /not-found|not_found|missing/i.test(message)
      }
      // A transient resolve failure is not proof the session is gone; keep the
      // binding and let the next selection retry it.
      if (!missing) continue
      // The physical delete must not take co-managed completion stats with it.
      this.state.preserveCoManagedStats(id)
      this.state.removeExecutor(id)
      removed += 1
      this.routerEvent({
        event: 'executor.reconcile_removed',
        ticketId: null,
        sessionId: id,
        actor: 'router',
        reason: 'session_missing',
        payload: { executorId: id, error: message, latencyMs: Date.now() - started },
      })
    }
    if (removed) this.log('info', 'reconciled executor bindings: removed ' + removed + ' stale binding(s)')
    return removed
  }

  /**
   * Every reflection run gets its own Executor: a run must never inherit the
   * context of an earlier reflection. Its cwd is a state directory, never a
   * project: the reflection Executor reads repository files through read-only
   * tools only and cannot write code.
   *
   * If the host cannot create a Session, the run reuses an idle reflection
   * Executor instead of stalling; that degraded path is logged as
   * reflection.executor.reuse_fallback.
   */
  async ensureReflectionExecutor(scope = 'global', reservation = null, ticketId = null) {
    const held = reservation || Symbol('ensureReflectionExecutor')
    try {
      await this.retireLegacyReflectionExecutor(ticketId)
      // Reflection follows Sage's current model (never an independent
      // reflection.model/provider/reasoningEffort setting, and never the
      // Advisor's or the host default when Sage has an explicit selection).
      const sageModel = await this.sageModelForReflection()
      try {
        return await this.createIdleExecutor({
          scope, executorType: 'reflection', preset: 'ptc', cwd: join(this.stateDir, 'reflection-executors'),
          ...(sageModel ? { model: sageModel } : {}),
        }, 'executor.create.reflection', held)
      } catch (error) {
        const reusable = await this.findIdleReflectionExecutor(scope, ticketId, held)
        if (!reusable) throw error
        const message = String(error && error.message ? error.message : error)
        this.routerEvent({
          event: 'reflection.executor.reuse_fallback',
          ticketId: ticketId ? String(ticketId) : null,
          sessionId: reusable.sessionId,
          actor: 'router',
          reason: 'reflection.executor.create.failed',
          payload: { runId: ticketId ? String(ticketId) : null, executorId: reusable.sessionId, error: message },
        })
        this.log('warn', 'reflection executor creation failed, reusing idle ' + reusable.sessionId + ': ' + message)
        // The degraded reuse path still tries to follow Sage's current model;
        // a failure here keeps the reuse (and is logged) rather than losing the
        // reflection run entirely.
        if (sageModel) {
          try {
            const applied = await this.selectSessionModel(reusable.sessionId, sageModel)
            if (!applied.ok) this.log('warn', 'could not apply Sage model to reused reflection executor ' + reusable.sessionId + ': ' + applied.message)
          } catch (error) {
            this.log('warn', 'could not apply Sage model to reused reflection executor ' + reusable.sessionId + ': ' + String(error && error.message ? error.message : error))
          }
        }
        return { sessionId: reusable.sessionId, created: false, preset: 'ptc', meta: reusable, fallback: true }
      }
    } finally {
      if (!reservation) this.releaseExecutorReservations(held)
    }
  }

  /**
   * Sage's current model selection, read through the live Session projection.
   * Null (no explicit selection) means the reflection Executor keeps the host
   * default too, which is the same effective configuration Sage is running.
   */
  async sageModelForReflection() {
    const sageSessionId = String(this.state.sageSessionId || '')
    if (!sageSessionId) return null
    const model = await this.executorModelOf(sageSessionId)
    if (!model) this.log('warn', 'Sage has no explicit model selection; reflection Executor uses the host default')
    return model
  }

  async findIdleReflectionExecutor(scope, ticketId, reservation) {
    const candidates = this.state.executors()
      // A reflection Executor is always ptc; never fall back to a legacy row
      // created with another preset.
      .filter(item => !isCoManaged(item) && (item.preset || 'ptc') === 'ptc'
        && this.isExecutorSelectable(item, { scope, executorType: 'reflection' }))
      .sort((a, b) => (b.lastUsedAt || b.createdAt || 0) - (a.lastUsedAt || a.createdAt || 0))
    return await this.selectResolvableExecutor(candidates, ticketId, reservation, null)
  }

  /**
   * The pre-per-run design kept one resident reflection Executor (seq 2) and
   * reused it forever. Retire it exactly once on the first per-run reflection;
   * the marker keeps a restart from retrying an already-handled migration.
   */
  async retireLegacyReflectionExecutor(runId = null) {
    const meta = this.state.data.meta || {}
    if (meta.legacyReflectionExecutorRetiredAt) return { retired: false, reason: 'already-retired' }
    const legacy = this.state.executors().find(item => !isCoManaged(item)
      && item.executorType === 'reflection' && Number(item.seq) === 2)
    if (!legacy) return { retired: false, reason: 'missing' }
    const archived = await this.archiveReflectionExecutor(legacy.sessionId, {
      runId, ticketId: runId, reason: 'legacy resident reflection executor',
    })
    this.state.setMeta({ legacyReflectionExecutorRetiredAt: now() })
    this.routerEvent({
      event: 'reflection.executor.legacy.retired',
      ticketId: runId ? String(runId) : null,
      sessionId: legacy.sessionId,
      actor: 'router',
      reason: 'legacy resident reflection executor',
      payload: { runId: runId ? String(runId) : null, executorId: legacy.sessionId, archived: Boolean(archived && archived.archived) },
    })
    return { retired: true, executorId: legacy.sessionId, ...archived }
  }

  /**
   * Archive one reflection Executor. Idempotent: an already archived Session, a
   * concurrent duplicate call, or a missing registry never throws. Removes the
   * binding only after the host accepted the archive.
   */
  async archiveReflectionExecutor(sessionId, { runId = null, ticketId = null, reason = '' }: Record<string, any> = {}) {
    const id = text(sessionId)
    if (!id) return { archived: false, reason: 'executor_required' }
    if (this.reflectionArchiveTasks.has(id)) return await this.reflectionArchiveTasks.get(id)
    if (this.archivedSessionIds().has(id)) return { archived: false, reason: 'already-archived' }
    const task = (async () => {
      const registry = this.ctx.workspaceRegistry
      if (!registry || typeof registry.archiveSession !== 'function') {
        this.routerEvent({
          event: 'reflection.executor.archive.failed', ticketId: ticketId ? String(ticketId) : null, sessionId: id,
          actor: 'router', reason: 'archive-unavailable', payload: { runId: runId ? String(runId) : null, executorId: id },
        })
        return { archived: false, reason: 'archive_unavailable' }
      }
      try {
        await registry.archiveSession(id, { stopActivity: true })
      } catch (error) {
        if (this.archivedSessionIds().has(id)) return { archived: false, reason: 'already-archived' }
        const message = String(error && error.message ? error.message : error)
        this.routerEvent({
          event: 'reflection.executor.archive.failed', ticketId: ticketId ? String(ticketId) : null, sessionId: id,
          actor: 'router', reason: 'archive-failed',
          payload: { runId: runId ? String(runId) : null, executorId: id, error: message },
        })
        this.log('warn', 'could not archive reflection executor ' + id + ': ' + message)
        return { archived: false, reason: 'archive_failed', error: message }
      }
      this.state.removeExecutor(id)
      this.routerEvent({
        event: 'reflection.executor.archived', ticketId: ticketId ? String(ticketId) : null, sessionId: id,
        actor: 'router', reason: reason || 'reflection run terminal',
        payload: { runId: runId ? String(runId) : null, executorId: id, reason: reason || 'reflection run terminal' },
      })
      return { archived: true, executorId: id }
    })()
    this.reflectionArchiveTasks.set(id, task)
    try { return await task } finally { this.reflectionArchiveTasks.delete(id) }
  }

  /** Await every archive queued by a terminal ticket hook. */
  async flushReflectionArchives() {
    while (this.pendingReflectionArchives.size) await Promise.all([...this.pendingReflectionArchives])
  }

  /** Queue the archive for a reflection ticket that just reached a terminal state. */
  queueReflectionArchive(ticket, status = '') {
    if (!ticket || !ticket.ticketId) return undefined
    const meta = this.state.ticketMeta(ticket.ticketId)
    if (!meta || meta.mode !== 'reflection') return undefined
    const executorId = text(ticket.executor) || text(meta.executorId)
    if (!executorId) return undefined
    const executor = this.state.executor(executorId)
    // Only a reflection Executor is archived; an explicit substitute never is.
    if (executor && executor.executorType !== 'reflection') return undefined
    const task = this.archiveReflectionExecutor(executorId, {
      runId: ticket.ticketId, ticketId: ticket.ticketId, reason: 'reflection ticket ' + (status || 'terminal'),
    })
    this.pendingReflectionArchives.add(task)
    task.finally(() => this.pendingReflectionArchives.delete(task))
    return task
  }

  /**
   * Remember when a session last produced any event. Executor sessions emit
   * step/tool/turn events while they run, so this is the real progress signal;
   * it is only used for stuck detection, never for dispatch or state.
   */
  recordSessionActivity(sessionId, event) {
    const id = String(sessionId || '')
    if (!id) return
    const stamp = event && Number.isFinite(event.time) ? event.time
      : event && Number.isFinite(event.at) ? event.at
        : now()
    const previous = this.sessionLastEventAt.get(id) || 0
    if (stamp > previous) this.sessionLastEventAt.set(id, stamp)
    // Keep the map bounded: drop the oldest inserted entry when it grows.
    if (this.sessionLastEventAt.size > 500) {
      const oldest = this.sessionLastEventAt.keys().next()
      if (!oldest.done && oldest.value !== id) this.sessionLastEventAt.delete(oldest.value)
    }
  }

  /** Does this ticket's executor currently hold an unclosed turn? */
  ticketActiveTurn(ticket) {
    if (!ticket) return false
    const executor = String(ticket.executor || '')
    if (!executor) return false
    return this.turnStartedAt.has(executor)
  }

  /**
   * Shared health fields for every ticket projection. ria_chat_status (ticket
   * view) and ria_chat_executor_config get both call this, so one ticket cannot
   * report two different stuck states.
   */
  ticketHealth(ticket, at = now()) {
    const executor = String(ticket && ticket.executor ? ticket.executor : '')
    return computeTicketHealth(ticket, {
      activeTurn: this.ticketActiveTurn(ticket),
      now: at,
      thresholdMinutes: this.stuckThresholdMinutes,
      sessionThresholdMinutes: this.stuckSessionThresholdMinutes,
      sessionLastEventAt: executor ? this.sessionLastEventAt.get(executor) : undefined,
    })
  }

  ticketView(ticket) {
    if (!ticket) return null
    const meta = this.state.data.tickets[ticket.ticketId] || null
    const reports = this.state.reportsFor(ticket.ticketId, 20)
    const latestReport = selectLatestReport(ticket, reports)
    const health = this.ticketHealth(ticket)
    return {
      ticketId: ticket.ticketId,
      status: ticket.status,
      waitingOn: ticket.waitingOn,
      goal: ticket.goal,
      acceptance: ticket.acceptance,
      executor: ticket.executor,
      blockedReason: ticket.blockedReason,
      attention: ticket.attention,
      progress: ticket.progress,
      resolution: ticket.resolution,
      failure: ticket.failure,
      summary: deriveTicketSummary(ticket, latestReport),
      // Stuck detection: a working ticket with no open turn, or with no event
      // for longer than the threshold, is reported instead of looking healthy.
      activeTurn: health.activeTurn,
      lastEventAgeMinutes: health.lastEventAgeMinutes,
      stuckSuspect: health.stuckSuspect,
      stuckReason: health.stuckReason,
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
      phase: meta && meta.phase ? meta.phase : null,
      executorId: meta && meta.executorId ? meta.executorId : null,
      usedLessons: Array.isArray(meta && meta.usedLessons) ? meta.usedLessons : [],
      workspace: meta && meta.projectCwd ? meta.projectCwd : null,
      latestReport,
    }
  }

  ticketBundle(ticket) {
    const meta = this.state.data.tickets[ticket.ticketId] || null
    return {
      ticket: this.ticketView(ticket),
      meta,
      workOrder: this.state.workOrder(ticket.ticketId),
      reports: this.state.reportsFor(ticket.ticketId, 20),
      inbox: this.state.pendingInbox(ticket.ticketId, meta && meta.executorId ? meta.executorId : ''),
      history: Array.isArray(ticket.history) ? ticket.history.slice(-20) : [],
    }
  }

  async notifyChat(message, { raw = false, requestId }: Record<string, any> = {}) {
    const chat = this.state.chatSessionId
    if (!chat) return false
    // Structured notices render at this boundary; plain strings stay supported
    // for non-notice lines (steer/stop text, relay bodies) — see the report.
    const text = isNotice(message) ? renderNotice(message) : message
    try {
      await this.injectUserMessage(chat, raw ? String(text) : routerNotice(text), 'notice', requestId)
      return true
    } catch (error) {
      this.log('warn', 'could not notify Chat: ' + String(error && error.message ? error.message : error))
      return false
    }
  }

  /** Send the same compact status line to Claw's outbound note channel. */
  async notifyClawStatus(textValue, requestId, kind = 'notice') {
    const claw = this.service.wechatClaw
    if (!claw || typeof claw.sendNote !== 'function') return false
    try {
      const rendered = isNotice(textValue) ? renderNotice(textValue) : textValue
      const value = String(rendered == null ? '' : rendered).trim()
      if (!value) return false
      const alreadyPrefixed = value.startsWith(STATUS_NOTICE_PREFIX) || value.startsWith('🔔')
      // The producer chooses the lane: status notices are 'notice' (🔔), while
      // ordinary assistant replies stay 'assistant' (🌊). Never infer from rpcId.
      const resolvedKind = kind === 'assistant' ? 'assistant' : 'notice'
      const sent = await claw.sendNote(value, { durable: false, ref: requestId, kind: alreadyPrefixed ? 'raw' : resolvedKind })
      return sent !== false
    } catch (error) {
      this.log('warn', 'could not send status notice to Claw: ' + String(error && error.message ? error.message : error))
      return false
    }
  }

  /**
   * Single ticket-status notification path. The full report stays in the
   * ticket/report store; Chat and Claw only receive the formatted status line.
   *
   * No post-hoc deduplication map is kept here: ticket transitions and the
   * co-managed dual-track split guarantee at-most-once delivery by mechanism.
   */
  async notifyTicketStatus(ticketId, status, summary, options: Record<string, any> = {}) {
    let settings: Record<string, any> = {}
    try { settings = this.service.store.settings() } catch { settings = {} }
    const relayedSummary = formatRelayBody(summary, settings.relay && settings.relay.maxChars, { ticketId })
    const notice = formatStatusNotice({
      ticketId, status, summary: relayedSummary,
      waitingOn: options.waitingOn,
      reason: options.reason,
    }, options.compact ? { blockedMaxChars: STATUS_NOTICE_MAX_CHARS } : {})
    const requestId = RIA_REQUEST_PREFIX + randomUUID()
    // The object travels; each channel renders it at its own boundary.
    await this.notifyChat(notice.notice, { raw: true, requestId })
    await this.notifyClawStatus(notice.notice, requestId, options.kind || 'notice')
    return notice
  }

  /**
   * Idempotent startup migration for role-session titles. Only sessions that
   * are bound in state (chat, advisors, managed Executors, future Sage) are
   * touched; ordinary user sessions never appear here and are never renamed.
   * A failure is logged and skipped so one missing/archived session cannot stop
   * startup or block the rest of the migration.
   */
  async renameRoleSessions() {
    const archived = this.archivedSessionIds()
    const renamed = []
    const skipped = []
    const signal = new AbortController().signal
    const currentTitle = async (sessionId, kind = 'role') => {
      const id = String(sessionId)
      try {
        // The host projections() API requires an AbortSignal; omitting it made
        // every read throw inside signal.throwIfAborted() and silently skip all
        // sessions.
        const projection = await this.ctx.sessionController.projections({ sessionId: id }, signal)
        if (!projection || !projection.values) {
          const message = 'projection missing'
          this.log('warn', 'could not read title for ' + id + ' (' + message + ')')
          this.routerEvent({ event: 'role.rename.failed', ticketId: null, sessionId: id, actor: 'router', reason: 'read-title', payload: { kind, phase: 'read-title', error: message } })
          return null
        }
        return text(projection.values.title)
      } catch (error) {
        const message = String(error && error.message ? error.message : error)
        this.log('warn', 'could not read title for ' + id + ': ' + message)
        this.routerEvent({ event: 'role.rename.failed', ticketId: null, sessionId: id, actor: 'router', reason: 'read-title', payload: { kind, phase: 'read-title', error: message } })
        return null
      }
    }
    const move = async (sessionId, title, kind) => {
      const id = String(sessionId || '')
      if (!id) return
      if (archived.has(id)) {
        skipped.push({ sessionId: id, kind, reason: 'archived' })
        return
      }
      const before = await currentTitle(id, kind)
      if (before === null) {
        skipped.push({ sessionId: id, kind, reason: 'unavailable' })
        return
      }
      if (before === title) {
        skipped.push({ sessionId: id, kind, reason: 'already-named' })
        return
      }
      try {
        await this.ctx.sessionController.rename({ sessionId: id, title })
        renamed.push({ sessionId: id, kind, from: before, to: title })
      } catch (error) {
        const message = String(error && error.message ? error.message : error)
        this.log('warn', 'could not rename ' + kind + ' session ' + id + ': ' + message)
        this.routerEvent({ event: 'role.rename.failed', ticketId: null, sessionId: id, actor: 'router', reason: 'rename', payload: { kind, phase: 'rename', from: before, to: title, error: message } })
        skipped.push({ sessionId: id, kind, reason: 'rename-failed' })
      }
    }

    await move(this.state.chatSessionId, roleSessionTitle('chat'), 'chat')
    for (const advisor of this.advisors()) {
      if (advisor && advisor.sessionId) await move(advisor.sessionId, roleSessionTitle('advisor'), 'advisor')
    }
    for (const executor of this.state.executors()) {
      // A co-managed Session belongs to the user: its title is the user's, not
      // a Ria role title. It has no Executor seq, and assigning one here used to
      // rename it on every restart ("Ria Executor 31/32/33"). Skip it entirely.
      if (isCoManaged(executor)) continue
      const reflection = executor.executorType === 'reflection'
      let seq = Number.isSafeInteger(executor.seq) && executor.seq > 0 ? executor.seq : 0
      if (!seq) {
        seq = reflection ? this.state.nextReflectionSeq() : this.state.nextExecutorSeq()
        this.state.addExecutor(executor.sessionId, { seq, executorLabel: roleExecutorTitle(executor.executorType, seq) })
      }
      await move(executor.sessionId, roleExecutorTitle(executor.executorType, seq), reflection ? 'reflection' : 'executor')
    }
    const sageSessionId = this.state.sageSessionId || (this.state.data && this.state.data.sage && this.state.data.sage.sessionId)
    if (sageSessionId) await move(sageSessionId, roleSessionTitle('sage'), 'sage')
    const counts = skipped.reduce((acc, item) => {
      acc[item.reason] = (acc[item.reason] || 0) + 1
      return acc
    }, {})
    this.log('info', 'role-session rename: renamed ' + renamed.length + ', skipped ' + skipped.length + ' (' + Object.entries<any>(counts).map(([key, value]) => key + ' ' + value).join(', ') + ')')
    return { renamed, skipped }
  }

  /** Read one live Session title without renaming it. */
  async currentSessionTitle(sessionId) {
    try {
      const projection = await this.ctx.sessionController.projections({ sessionId: String(sessionId) }, new AbortController().signal)
      return projection && projection.values ? text(projection.values.title) : ''
    } catch {
      return ''
    }
  }

  /** Persist one executorLabel from the live Session title; no-op when equal. */
  syncExecutorLabel(sessionId, currentTitle) {
    const id = String(sessionId || '')
    const label = text(currentTitle)
    if (!id || !label) return 0
    const executor = this.state.executor(id)
    if (!executor || executor.executorLabel === label) return 0
    return this.state.setExecutorLabels({ [id]: label })
  }

  /**
   * Align every persisted executorLabel with its live Session title. Missing or
   * unavailable titles keep the existing label/generated fallback. This writes
   * only state.json; events.jsonl history is never touched.
   */
  async syncExecutorLabels({ persist = true }: Record<string, any> = {}) {
    const labels: Record<string, any> = {}
    let checked = 0
    let skipped = 0
    for (const executor of this.state.executors()) {
      checked += 1
      const title = await this.currentSessionTitle(executor.sessionId)
      if (!title) {
        skipped += 1
        continue
      }
      if (executor.executorLabel !== title) labels[executor.sessionId] = title
    }
    const planned = Object.keys(labels).length
    const updated = persist && planned ? this.state.setExecutorLabels(labels) : 0
    return { checked, planned, updated, skipped, labels }
  }

  async sessionTitle(summary) {
    const known = summary && summary.projections && summary.projections.values
      ? text(summary.projections.values.title)
      : ''
    if (known) return known
    try {
      const projection = await this.ctx.sessionController.projections({ sessionId: String(summary.sessionId) }, new AbortController().signal)
      return projection && projection.values ? text(projection.values.title) : ''
    } catch {
      return ''
    }
  }

  archivedSessionIds() {
    const archived = this.ctx.workspaceRegistry && this.ctx.workspaceRegistry.archivedSessionIds
    return new Set((archived || []).map(item => String(item)))
  }

  /**
   * Ordinary top-level sessions the user can also open directly. Shared by the
   * listing and the blocked-notice filter so both agree on eligibility.
   */
  isIndependentSummary(item, archived) {
    const sessionId = String(item && item.sessionId ? item.sessionId : '')
    // roleFor() reports every registered executor, including co-managed
    // sessions. Co-managed is a user-owned ordinary session, not a Ria role;
    // keep blocking managed executors and chat/sage/advisor roles.
    const role = this.roleFor(sessionId)
    const executor = this.state.executor(sessionId)
    if (!sessionId || (role && !(role === 'executor' && isCoManaged(executor)))) return false
    // A dormant session (agentAvailable:false) is still perfectly usable: the
    // next prompt attaches a fresh agent. A blank session is also a valid
    // target: ria_chat_new_session creates one before its first message, and
    // direct mode is how that first message can be delivered. Only
    // archived/subagent/role rows are excluded; filtering on agentAvailable or
    // blank made every newly created session vanish from direct mode.
    if (item.origin === 'subagent' || item.parentSessionId) return false
    if (archived.has(sessionId)) return false
    // Ria's own sessions (Chat, Advisors, Executors, reflection) live under
    // the state directory. They are reachable through their own roles, never
    // through this user-facing bridge.
    const cwd = text(item.cwd)
    if (cwd && containsPath(this.stateDir, cwd)) return false
    return true
  }

  /** Ordinary top-level sessions the user can also open directly. */
  async independentSessions() {
    const listed = await this.ctx.sessionController.list({})
    const archived = this.archivedSessionIds()
    const sessions = []
    for (const item of Array.isArray(listed && listed.items) ? listed.items : []) {
      if (!this.isIndependentSummary(item, archived)) continue
      sessions.push({ ...item, sessionId: String(item.sessionId) })
    }
    sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    const candidates = sessions.slice(0, 50)
    await Promise.all(candidates.map(async item => { item.title = await this.sessionTitle(item) }))
    return candidates
  }

  /**
   * One ordinary independent session by id, from the full listing. No top-50
   * slice: a session parked on an approval may be older than everything the
   * listing shows, and it is exactly the one worth reporting.
   */
  async independentSessionById(sessionId) {
    const id = String(sessionId || '')
    if (!id) return null
    const listed = await this.ctx.sessionController.list({})
    const items = Array.isArray(listed && listed.items) ? listed.items : []
    const item = items.find(entry => String(entry && entry.sessionId) === id)
    if (!item || !this.isIndependentSummary(item, this.archivedSessionIds())) return null
    return { ...item, sessionId: id, title: await this.sessionTitle(item) }
  }

  /**
   * Report a session that stopped to ask a human, in the Chat's channel
   * only. Read-only: no approval decision and no answer ever comes from here,
   * so both listeners delegate with next() immediately.
   *
   * prepend is required. The host web bundle loads before profile plugins and
   * dsh-api-remotes forwards these two waterfalls to the browser, holding the
   * request until the user acts; a normally registered listener would never
   * run (same ordering as the host approval waterfall and docs/architecture.md §4.4).
   */
  subscribeBlockedNotices() {
    const prepend = { prepend: true }
    // Tool arguments are cached before execute() asks for an escalation; the
    // approval request only carries toolName/callId/reason. No timer prunes the
    // cache: size/age bounds are applied on write and tools/result deletes.
    const disposeToolCall = this.ctx.on('tools/pre-execute', async (exec, next) => {
      this.rememberApprovalToolCall(exec)
      return await next()
    }, prepend)
    const disposeToolResult = this.ctx.on('tools/result', exec => {
      this.recordSuccessfulApprovalOperation(String(exec && exec.agent && exec.agent.id || ''), exec)
      this.forgetApprovalToolCall(exec)
    })
    const disposeApproval = this.ctx.on('approval/request', (request, next) => this.noticeApproval(request, next), prepend)
    const disposeQuestion = this.ctx.on('user-questions/request', (request, next) => this.noticeQuestion(request, next), prepend)
    const disposeWatch = this.subscribeWatch()
    return () => {
      try { disposeToolCall() } catch { /* already removed */ }
      try { disposeToolResult() } catch { /* already removed */ }
      try { disposeApproval() } catch { /* already removed */ }
      try { disposeQuestion() } catch { /* already removed */ }
      try { disposeWatch() } catch { /* already removed */ }
    }
  }

  async noticeApproval(request, next) {
    let raced = false
    try {
      const sessionId = String(request && request.agent && request.agent.id !== undefined ? request.agent.id : '')
      const toolName = text(request.toolName) || 'unknown'
      const role = sessionId ? this.roleFor(sessionId) : ''
      const workingTicket = sessionId ? (this.workingTicketFor(sessionId) || this.approvalBlockedTicketFor(sessionId)) : null
      const watched = this.chatNoticeAllowed(sessionId)
      // A Chat decision settles this host waterfall without answering the browser's
      // PendingApproval. Give downstream remote-event consumers a private signal we
      // can abort after approval/decided; the original tool execution signal stays
      // untouched, so an approval still cannot cancel the tool.
      const upstreamSignal = request && request.signal
      let approvalBridge = null
      if (upstreamSignal && !upstreamSignal.aborted) {
        const bridge = new AbortController()
        approvalBridge = bridge
        const forward = () => bridge.abort(upstreamSignal.reason)
        upstreamSignal.addEventListener('abort', forward, { once: true })
        try { request.signal = bridge.signal } catch { /* frozen request: leave original */ }
      }
      const approvalDetail = {
        toolName,
        reason: text(request.reason) || '未说明',
        approvalId: text(request.approvalId) || text(request.id) || '',
        callId: text(request.callId) || '',
      }
      // Managed Executors under a ticket are decided by risk. approval/asked has
      // already evaluated the same request, so the memo makes both listeners
      // agree and keeps the audit line exactly-once.
      if (sessionId && role === 'executor') {
        const terminal = this.approvalTerminals.get(this.approvalKey(sessionId, toolName, text(request.callId)))
        if (terminal && terminal.decision === 'superseded') return terminal.outcome || 'rejected'
        const decision = this.evaluateApprovalRisk(sessionId, toolName, text(request.callId))
        this.auditApprovalRisk(decision)
        if (decision.decision === 'auto-allow') {
          const risk = this.approvalRiskLabel(decision)
          const who = decision.ticketId ? 'ticket ' + decision.ticketId : 'executor ' + sessionId
          const what = this.riskArgv(decision) || this.riskPaths(decision).join(', ') || toolName
          const levelLabel = decision.risk.level === 'medium' ? '中风险' : '低风险'
          const toolLabel = this.approvalToolDisplay(decision)
          this.log('info', 'auto-allowed ' + toolName + ' for ' + sessionId + ' (' + risk.text + ', ' + decision.policy + ')')
          this.queueChatNotice(makeNotice({
            kind: 'grant.auto_allowed',
            scope: 'global',
            level: decision.risk.level,
            who,
            tool: toolName,
            toolLabel,
            what,
            risk: risk.text,
            policy: decision.policy,
            policySource: decision.policySource,
          }))
          return 'allowed-once'
        }
        // The ask path is blocked and notified by onApprovalAsked when a ticket
        // owns this executor. Without a ticket there is no ticket transition to
        // notify, so use the session-level approval notice here.
        if (!workingTicket) {
          if (watched) this.notifySessionApproval(sessionId, approvalDetail)
          else this.suppressChatNotice(sessionId, 'approval', { toolName, reason: approvalDetail.reason })
        }
        // Keep the live waterfall settleable: a grant resolves this deferred to
        // allowed-once; otherwise next() (human/tool budget) still decides.
        const pending = this.pendingApprovalFor(sessionId, toolName, text(request.callId))
        const settler = this.createApprovalSettler(
          sessionId,
          toolName,
          text(request.callId),
          pending ? pending.approvalId : '',
          pending ? pending.record : null,
        )
        if (request.signal) {
          settler.requestSignal = request.signal
          if (pending && pending.record) pending.record.signal = request.signal
        }
        if (approvalBridge) settler.remoteController = approvalBridge
        if (settler.settled) {
          this.closeApprovalSettler(settler)
          return 'allowed-once'
        }
        const forwarded = Promise.resolve().then(() => next())
        raced = true
        try {
          return await Promise.race([forwarded, settler.promise])
        } finally {
          this.closeApprovalSettler(settler)
        }
      }
      // A ticket owns its own blocked(waitingOn=approval) notice; do not send a
      // second session-level copy. Internal roles and actively co-managed
      // sessions get one session-level notice; an unregistered ordinary session
      // stays silent and is only recorded as notice.suppressed(unwatched).
      if (workingTicket) return await next()
      if (sessionId && !watched) {
        this.suppressChatNotice(sessionId, 'approval', { toolName, reason: approvalDetail.reason })
        return await next()
      }
      if (sessionId) this.notifySessionApproval(sessionId, approvalDetail)
    } catch (error) {
      this.log('warn', 'could not queue an approval notice: ' + String(error && error.message ? error.message : error))
      if (raced) throw error
    }
    // The decision belongs to the downstream answerer; never claim the request.
    return await next()
  }

  createQuestionSettler(sessionId, request, downstreamAbort = null) {
    const sid = String(sessionId || '')
    const questions = Array.isArray(request && request.questions) ? request.questions : []
    const callId = text(request && request.wait && request.wait.callId) || text(request && request.callId) || ''
    const key = sid + '|' + (callId || newId('q_'))
    let resolveFn
    const promise = new Promise(resolve => { resolveFn = resolve })
    const entry: any = {
      key,
      sessionId: sid,
      callId,
      questions,
      requestSignal: request && request.signal ? request.signal : null,
      downstreamAbort,
      at: now(),
      settled: false,
      closed: false,
      promise,
    }
    entry.settle = value => {
      if (entry.settled || entry.closed) return false
      entry.settled = true
      // Abort the downstream signal before resolving so typertGateway runs
      // finishRemoteEvent synchronously: clears pendingRemoteEvents (making
      // pendingInput drop 'question') and pushes a cancel frame to Web UI cards.
      if (entry.downstreamAbort && !entry.downstreamAbort.signal.aborted) {
        try {
          entry.downstreamAbort.abort(new Error('question answered by ria chat'))
        } catch { /* ignore abort listener errors */ }
      }
      resolveFn(value)
      return true
    }
    this.pendingQuestionSettlers.set(key, entry)
    if (this.pendingQuestionSettlers.size > 200) {
      const oldest = [...this.pendingQuestionSettlers.entries()].sort((left, right) => left[1].at - right[1].at)
      for (const [oldKey] of oldest.slice(0, this.pendingQuestionSettlers.size - 150)) this.pendingQuestionSettlers.delete(oldKey)
    }
    return entry
  }

  closeQuestionSettler(entry) {
    if (!entry) return
    entry.closed = true
    if (this.pendingQuestionSettlers.get(entry.key) === entry) this.pendingQuestionSettlers.delete(entry.key)
  }

  liveQuestionSettlerFor(sessionId) {
    const sid = String(sessionId || '')
    if (!sid) return null
    let latest = null
    for (const entry of this.pendingQuestionSettlers.values()) {
      if (!entry || entry.closed || entry.settled || entry.sessionId !== sid) continue
      if (entry.requestSignal && entry.requestSignal.aborted) {
        this.closeQuestionSettler(entry)
        continue
      }
      if (!latest || entry.at >= latest.at) latest = entry
    }
    return latest
  }

  buildQuestionAnswerPayload(questions, rawAnswer) {
    const answerText = String(rawAnswer == null ? '' : rawAnswer)
    const trimmed = answerText.trim()
    const items = Array.isArray(questions) ? questions : []
    return {
      answers: items.map(item => {
        const id = String(item && item.id != null ? item.id : '')
        const options = Array.isArray(item && item.options) ? item.options : []
        const exact = options.find(opt => opt && typeof opt.label === 'string' && opt.label.trim() === trimmed)
        if (exact) return { id, selected: [exact.label] }
        return { id, selected: [], custom: answerText }
      }),
    }
  }

  async noticeQuestion(request, next) {
    const sessionId = String(request && request.agent && request.agent.id !== undefined ? request.agent.id : '')
    let settler = null
    let downstreamAbort = null
    const upstreamSignal = request && request.signal instanceof AbortSignal ? request.signal : null
    let unlinkUpstream = null
    const hadOwnSignal = Boolean(request && typeof request === 'object' && Object.hasOwn(request, 'signal'))
    const originalSignal = request && typeof request === 'object' ? request.signal : undefined
    let swappedSignal = false
    try {
      if (sessionId && this.roleFor(sessionId) === 'executor') {
        const first = Array.isArray(request.questions) ? request.questions[0] : null
        void this.settleTicketFromExecutorEvent(sessionId, {
          type: 'user-question',
          data: { question: first && first.question ? first.question : '', questions: request.questions || [] },
        })
      }
      if (sessionId && !this.chatNoticeAllowed(sessionId)) {
        const first = Array.isArray(request.questions) ? request.questions[0] : null
        this.routerEvent({
          event: 'notice.suppressed',
          ticketId: null,
          sessionId,
          actor: 'router',
          reason: 'unwatched',
          payload: { kind: 'question', question: clip(first && typeof first.question === 'string' ? first.question : '', 120), at: now() },
        })
      }
      if (sessionId && Array.isArray(request && request.questions) && request.questions.length > 0) {
        downstreamAbort = new AbortController()
        if (upstreamSignal) {
          if (upstreamSignal.aborted) {
            downstreamAbort.abort(upstreamSignal.reason)
          } else {
            const onUpstreamAbort = () => {
              if (!downstreamAbort.signal.aborted) downstreamAbort.abort(upstreamSignal.reason)
            }
            upstreamSignal.addEventListener('abort', onUpstreamAbort, { once: true })
            unlinkUpstream = () => upstreamSignal.removeEventListener('abort', onUpstreamAbort)
          }
        }
        settler = this.createQuestionSettler(sessionId, request, downstreamAbort)
        // Cordis waterfall forwards the exact same `request` object reference
        // to downstream listeners (including dsh-api-remotes -> typertGateway).
        // Swap request.signal to downstreamAbort.signal while calling next()
        // synchronously so typertGateway binds its abort listener to our
        // controllable signal, then restore request.signal in finally.
        if (request && typeof request === 'object') {
          try {
            request.signal = downstreamAbort.signal
            swappedSignal = true
          } catch { /* frozen request object: fall back without swap */ }
        }
      }
    } catch (error) {
      this.log('warn', 'could not queue a question notice: ' + String(error && error.message ? error.message : error))
    }
    if (!settler) return await next()
    // Invoke next() synchronously before awaiting so downstream listeners
    // capture downstreamAbort.signal right away, then restore request.signal.
    let forwarded
    try {
      forwarded = Promise.resolve().then(() => next())
    } catch (error) {
      forwarded = Promise.reject(error)
    }
    // Prevent unhandled rejection when Chat settles the question first and the
    // downstream UI/gateway rejects or aborts later.
    forwarded.catch(() => {})
    try {
      return await Promise.race([forwarded, settler.promise])
    } finally {
      this.closeQuestionSettler(settler)
      if (unlinkUpstream) unlinkUpstream()
      if (swappedSignal) {
        try {
          if (hadOwnSignal) request.signal = originalSignal
          else delete request.signal
        } catch { /* best effort */ }
      }
    }
  }

  /**
   * Fire-and-forget: a notice must never delay the approval waterfall, so the
   * promise is detached and failures are logged instead of surfaced to the host.
   */
  queueBlockedNotice(sessionId, kind, detail) {
    void this.sendBlockedNotice(sessionId, kind, detail).catch(error => {
      this.log('warn', 'could not send a blocked notice: ' + String(error && error.message ? error.message : error))
    })
  }

  async sendBlockedNotice(sessionId, kind, detail) {
    const session = await this.independentSessionById(sessionId)
    if (!session) return false
    const at = now()
    const key = sessionId + '|' + kind
    const signature = kind === 'approval'
      ? kind + '|' + detail.toolName + '|' + detail.reason
      : kind + '|' + String(detail.question || '').slice(0, 80)
    // Flood guard across signatures: one notice per session per minute, no
    // matter how many different requests it hits.
    const last = this.lastBlockedNoticeAt.get(sessionId)
    if (last !== undefined && at - last < this.blockedNoticeMinIntervalMs) return false
    // The same request observed again (retry, re-render) must not notify twice.
    const seen = this.blockedNotices.get(key)
    if (seen && seen.signature === signature && at - seen.at < this.blockedNoticeWindowMs) return false
    this.blockedNotices.set(key, { at, signature })
    this.lastBlockedNoticeAt.set(sessionId, at)
    const elapsed = this.turnSeconds(sessionId)
    // One structured notice; clipping and the elapsed span are renderer rules.
    const notice = makeNotice({
      kind: 'session.blocked_reminder',
      sessionId,
      waiting: kind,
      title: String(session.title || '(untitled)'),
      ...(kind === 'approval'
        ? { tool: String(detail.toolName || 'unknown'), reason: String(detail.reason || '未说明') }
        : { question: String(detail.question || '（未提供问题）') }),
      ...(elapsed === undefined ? {} : { elapsedSeconds: elapsed }),
    })
    return await this.notifyChat(notice)
  }

  clearBlockedNotice(sessionId, kind) {
    this.blockedNotices.delete(String(sessionId) + '|' + kind)
  }

  /** Session-level approval notice: one immediate event-driven notice. */
  notifySessionApproval(sessionId, detail: Record<string, any> = {}) {
    const id = String(sessionId || '')
    if (!id) return false
    const toolName = this.clipNotice(detail.toolName || 'unknown', 40)
    const reason = this.clipNotice(detail.reason || '未说明', 80)
    const approvalKey = String(detail.approvalId || detail.callId || toolName)
    const key = id + '|' + approvalKey
    if (this.sessionApprovalNotices.has(key)) return false
    const ticket = this.workingTicketFor(id)
    const role = this.roleFor(id) || 'session'
    const affected = ticket ? 'ticket ' + ticket.ticketId : role + ' session ' + id
    const entry: any = {
      key,
      sessionId: id,
      toolName,
      reason,
      affected,
    }
    this.sessionApprovalNotices.set(key, entry)
    // Structured notice: the ticket reference (when bound) is derived from the
    // complete id inside renderNotice.
    this.queueChatNotice(makeNotice({
      kind: 'session.approval',
      sessionId: id,
      tool: toolName,
      reason,
      role,
      ...(ticket && ticket.ticketId ? { ticketId: String(ticket.ticketId) } : {}),
    }))
    return true
  }

  clearSessionApprovalNotices(sessionId) {
    const id = String(sessionId || '')
    for (const key of [...this.sessionApprovalNotices.keys()]) {
      if (this.sessionApprovalNotices.get(key).sessionId === id) this.sessionApprovalNotices.delete(key)
    }
  }

  turnSeconds(sessionId) {
    const started = this.turnStartedAt.get(String(sessionId))
    if (!Number.isFinite(started)) return undefined
    const elapsed = Math.round((now() - started) / 1000)
    return elapsed >= 0 ? elapsed : undefined
  }

  clipNotice(value, limit) {
    const body = String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
    return body.length > limit ? body.slice(0, limit) + '…' : body
  }

  async resolveIndependentTarget(args) {
    const sessions = await this.independentSessions()
    const sessionId = text(args.sessionId)
    if (sessionId) {
      const exact = sessions.find(item => item.sessionId === sessionId)
      if (!exact) {
        return {
          error: {
            ok: false,
            code: 'session_not_independent',
            message: '目标不是普通会话：' + sessionId + '。请检查会话标题或 sessionId。',
          },
        }
      }
      return { session: exact }
    }
    const query = text(args.title)
    if (!query) return { error: { ok: false, code: 'session_required', message: '请给出会话标题或 sessionId。' } }
    const ranked = sessions
      .map(item => ({ item, score: titleScore(query, item.title) }))
      .filter(entry => entry.score > 0)
      .sort((left, right) => right.score - left.score || Number(right.item.updatedAt || 0) - Number(left.item.updatedAt || 0))
    const best = ranked[0]
    const second = ranked[1]
    const describe = entry => ({
      sessionId: entry.item.sessionId,
      title: entry.item.title,
      cwd: entry.item.cwd,
      updatedAt: entry.item.updatedAt,
      score: Math.round(entry.score * 100) / 100,
    })
    if (!best) {
      return {
        error: {
          ok: false,
          code: 'session_missing',
          message: '没有找到匹配「' + query + '」的普通会话。请检查会话标题或 sessionId。',
          candidates: sessions.slice(0, 5).map(item => describe({ item, score: 0 })),
        },
      }
    }
    const clearWinner = best.score >= 0.8 && (!second || best.score - second.score >= 0.05)
    const likelyWinner = best.score >= 0.58 && (!second || best.score - second.score >= 0.12)
    if (clearWinner || likelyWinner) return { session: best.item }
    return {
      error: {
        ok: false,
        code: 'session_ambiguous',
        message: '匹配到多个会话，请用更完整的标题或 sessionId 指定。',
        candidates: ranked.slice(0, 10).map(describe),
      },
    }
  }

  async chatForward(args, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may forward a message' }
    const content = args.content
    if (typeof content !== 'string' || !content.trim()) {
      return { ok: false, code: 'invalid_argument', field: 'content', message: 'content must be a non-empty string' }
    }
    const sessionId = text(args.sessionId)
    const title = text(args.title)
    if (sessionId && title) return { ok: false, code: 'forward_target_conflict', message: 'pass exactly one of sessionId or title' }
    if (!sessionId && !title) return { ok: false, code: 'forward_target_required', message: 'sessionId or title is required' }
    let target
    if (sessionId) {
      const executor = this.state.executor(sessionId)
      if (executor && executor.kind === 'managed') return { ok: false, code: 'forward_managed_rejected', message: 'managed executor cannot be a forward target' }
      const role = this.roleFor(sessionId)
      if (role === 'advisor' || role === 'sage' || (role === 'executor' && executor && executor.kind !== 'co-managed')) {
        return { ok: false, code: 'forward_role_rejected', message: 'role session cannot be a forward target' }
      }
      const session = await this.independentSessionById(sessionId)
      if (!session) return { ok: false, code: 'forward_target_not_found', message: 'session not found: ' + sessionId }
      target = session
    } else {
      const resolved = await this.resolveIndependentTarget({ title })
      if (resolved.error) {
        const code = resolved.error.code === 'session_ambiguous' ? 'forward_target_ambiguous'
          : resolved.error.code === 'session_missing' ? 'forward_target_not_found' : resolved.error.code || 'forward_target_not_found'
        return { ...resolved.error, code }
      }
      target = resolved.session
    }
    const targetId = String(target.sessionId)
    const executor = this.state.executor(targetId)
    if (executor && executor.kind === 'managed') return { ok: false, code: 'forward_managed_rejected', message: 'managed executor cannot be a forward target' }
    const co = this.coManagement.watch(targetId)
    if (!co || co.status !== 'active') {
      const added = await this.chatCoManage({
        action: 'add', sessionId: targetId, cwd: target.cwd, allowDispatch: false,
      }, exec)
      if (!added.ok) return { ok: false, code: 'forward_auto_manage_failed', message: added.message || added.code || 'could not co-manage target' }
    } else if (executor && executor.kind !== 'co-managed') {
      return { ok: false, code: 'forward_role_rejected', message: 'session is not a co-managed target' }
    }
    const targetTitle = text(target.title) || targetId
    const rpcId = RIA_FORWARD_PREFIX + randomUUID()
    // Mark before injection: this turn's final reply is a task result (🔔),
    // regardless of whether the session also has an old ticket or a rpcId shape.
    this.markRiaTaskTurn(targetId, 'forward', rpcId)
    try {
      // One call, one delivery: content is passed through unchanged; executor
      // messages use source.kind=user, while the ria_ request id marks Ria origin.
      await this.injectUserMessage(targetId, content, 'user', rpcId)
    } catch (error) {
      this.clearRiaTaskTurn(targetId)
      return { ok: false, code: 'forward_send_failed', message: String(error && error.message ? error.message : error) }
    }
    this.routerEvent({
      event: 'forward.sent', ticketId: null, sessionId: targetId, actor: 'chat',
      reason: 'direct forward delivered',
      payload: { sessionId: targetId, title: targetTitle, contentLength: content.length, rpcId },
    })
    return { ok: true, sent: true, sessionId: targetId, title: targetTitle, contentLength: content.length, rpcId }
  }

  async chatGrant(args, exec) {
    if (!this.chatCaller(exec)) return { ok: false, code: 'forbidden', message: 'only the Chat may change Executor permissions' }
    const action = text(args.action) || 'list'
    if (action === 'list') {
      try { await this.service.grants.reconcile() } catch (error) {
        this.log('warn', 'grant reconcile failed: ' + String(error && error.message ? error.message : error))
      }
      const grants = this.service.grants.list()
      return { ok: true, grants, count: grants.length }
    }
    if (action === 'reset') {
      const grantId = text(args.grantId)
      if (!grantId) return { ok: false, code: 'grant_id_required', message: 'grantId is required for action=reset' }
      try {
        const result = await this.service.grants.restore(grantId, 'explicit-reset')
        if (result.missing) return { ok: false, code: 'grant_missing', message: 'grant not found: ' + grantId }
        if (result.busy) return { ok: false, code: 'grant_busy', message: 'grant is already being restored: ' + grantId }
        if (result.error) return { ok: false, code: 'grant_restore_failed', message: result.error }
        return { ok: true, ...result }
      } catch (error) {
        return { ok: false, code: 'grant_restore_failed', message: String(error && error.message ? error.message : error) }
      }
    }
    if (action !== 'set') return { ok: false, code: 'invalid_action', message: 'action must be set, list or reset' }
    const grantTicketId = text(args.ticketId)
    const grantTicket = grantTicketId ? this.service.tickets.ticket(grantTicketId) : null
    const sessionId = grantTicket ? text(grantTicket.executor) : text(args.sessionId)
    if (!sessionId) return { ok: false, code: 'session_required', message: 'ticketId with current executor or sessionId is required for action=set' }
    const reason = text(args.reason)
    if (!reason) return { ok: false, code: 'reason_required', message: 'reason is required for action=set' }
    const grantKind = text(args.kind) === 'emergency' ? 'emergency' : 'debug'
    const requested = {
      ...args,
      action: 'set',
      sessionId,
      reason,
      grantKind,
      // The user is the authority here; the tool is only callable from the
      // Chat after an explicit request. GrantService verifies the target is
      // a top-level session and enforces the escalation/TTL/audit rules.
      userConfirmed: true,
    }
    // Bind to the current ticket only for a managed Executor. Independent
    // sessions have no ticket and must still be grantable.
    const executor = this.state.executor(sessionId)
    if (!text(requested.ticketId) && executor) {
      requested.ticketId = executor.currentTicketId || (this.ticketForApproval(sessionId) || {}).ticketId || undefined
    }
    try {
      const grant = await this.service.grants.set(requested)
      const approvals = this.settleApprovalsForGrant(sessionId, grant)
      if (grant.ticketId) await this.finalizeSavedDone(grant.ticketId)
      if (approvals.settled.length) {
        this.queueChatNotice(makeNotice({
          kind: 'grant.applied',
          phase: 'settled',
          grantId: String(grant.grantId),
          items: approvals.settled.slice(0, 5).map(item => ({
            tool: String(item.toolName || 'unknown'),
            ...(item.ticketId ? { ticketId: String(item.ticketId) } : {}),
          })),
        }))
      }
      if (approvals.unresolved.length) {
        this.queueChatNotice(makeNotice({
          kind: 'grant.applied',
          phase: 'unresolved',
          grantId: String(grant.grantId),
          items: approvals.unresolved.slice(0, 5).map(item => ({ tool: String(item.toolName || 'unknown') })),
        }))
      }
      return {
        ok: true,
        grant,
        grantKind,
        ...(approvals.settled.length ? { settledApprovals: approvals.settled } : {}),
        ...(approvals.unresolved.length ? { unresolvedApprovals: approvals.unresolved } : {}),
        ...(approvals.superseded.length ? { supersededApprovals: approvals.superseded } : {}),
      }
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      try {
        if (this.service.grants && typeof this.service.grants.audit === 'function') {
          this.service.grants.audit({ event: 'grant/rejected', sessionId, reason, grant_kind: grantKind, error: message })
        }
      } catch { /* audit failures never block the tool result */ }
      return { ok: false, code: 'grant_rejected', message }
    }
  }

  /** Human-readable name for the pending-input kind a session is parked on. */
  inputLabel(state) {
    const pending = Array.isArray(state && state.pendingInput) ? state.pendingInput : []
    if (pending.includes('approval')) return 'approval'
    if (pending.includes('question')) return 'a question answer'
    if (pending.includes('other')) return 'another pending request'
    return 'input'
  }

  /** Why a session refuses a new message right now. */
  busyReason(state) {
    const label = this.inputLabel(state)
    return label === 'input' ? 'working on the current turn' : 'waiting for ' + label
  }

  /** Persist the full relay body before a truncated delivery can point at it. */
  ensureRelayBodyStored(ticket, sessionId, body) {
    if (!ticket || !ticket.ticketId) return
    const value = String(body == null ? '' : body)
    if (!value.trim()) return
    const reports = this.state.reportsFor(ticket.ticketId, 100)
    if (reports.some(report => report.raw === value || report.unstructured === value)) return
    const parsed = parseAssistantReport(value)
    try {
      this.state.addReport({
        reportId: newId('report_'), ticketId: ticket.ticketId, executorId: sessionId,
        status: 'progress', summary: parsed.summary || value.slice(0, 200),
        evidence: parsed.evidence, question: '', next: parsed.todo.join('；'), at: now(),
        structured: parsed.structured, unstructured: parsed.unstructured, raw: value,
      })
    } catch (error) {
      this.log('warn', 'could not store full relay body for ' + ticket.ticketId + ': ' + String(error && error.message ? error.message : error))
    }
  }

  async sendWatchRelay(watch, body, event) {
    const seq = Number.isSafeInteger(event && event.seq) ? event.seq : undefined
    const turn = Number.isSafeInteger(event && event.data && event.data.turn) ? event.data.turn : undefined
    // Co-managed dual track: while a session owns a working ticket, its
    // assistant turns belong exclusively to the ticket settlement lane and
    // must never emit watch relays or duplicate ticket-status notices.
    const working = this.executorWorkingTicket(watch.sessionId)
    if (working) {
      this.recordWatchRelaySkipped(watch, working, event)
      return
    }
    let settings: Record<string, any> = {}
    try { settings = this.service.store.settings() } catch { settings = {} }
    const maxChars = normalizeRelayMaxChars(settings.relay && settings.relay.maxChars)
    const taskTriggered = Boolean(event && event.riaTaskTurn === true)
    // A ticket-free co-managed session must relay its ordinary assistant reply,
    // even if the same session completed an older ticket. Only an active working
    // ticket belongs to the ticket-status lane above; a historical terminal
    // ticket must never be rendered as "just finished".
    const bounded = formatRelayBody(body, maxChars, { ticketId: null })
    const heading = '【协管·' + (watch.titleSnapshot || watch.sessionId) + '】\n'
    // A task-triggered turn is a direct forward/dispatch/resume: the user asked
    // this session a question and expects the answer itself. Folding it into the
    // "report is too long" teaser leaves the body only in the session record,
    // which is exactly what "Ria can read it, the phone got a hint" looks like.
    // Ambient conversation keeps the bounded body.
    // A task-triggered turn relays the answer itself, but the Claw copy is
    // still a bounded channel message: the truncation lives here, at the relay
    // notice, and NOT in the outbound queue (which must deliver every other
    // message verbatim, however long).
    const formatted = heading + (taskTriggered ? boundChannelText(String(body == null ? '' : body)) : bounded)
    // The Chat copy stays bounded: Ria can read the whole body from the session,
    // and a multi-KB relay must not become part of her own context.
    const chatCopy = heading + bounded
    this.watchRelayLog.push({ watchId: watch.watchId, sessionId: watch.sessionId, text: formatted, fullBody: String(body), at: now() })
    if (this.watchRelayLog.length > 200) this.watchRelayLog.splice(0, this.watchRelayLog.length - 150)
    const claw = this.service.wechatClaw
    if (claw && typeof claw.forwardAssistant === 'function') {
      // Task-triggered turns (forward/dispatch/resume) relay as 🔔 notice;
      // natural conversation stays 🌊 assistant. The marker was set at
      // injection time and copied onto the buffered event.
      const result = claw.forwardAssistant(formatted, event || {}, {
        kind: taskTriggered ? 'notice' : 'assistant',
        // Relay text is user-facing content, so a rejected/paused send must land
        // in the durable outbox instead of disappearing: forwardAssistant is
        // fire-and-forget (it returns undefined), so the checks below can never
        // see a delivery failure and CoManagement.deliver counts the turn as
        // relayed either way.
        fallback: true,
        // The durable fallback key is per source session, so two co-managed
        // sessions that happen to share an event seq never collapse into one
        // outbox entry (and one turn still produces exactly one entry).
        sessionId: watch.sessionId,
        ...(turn === undefined ? {} : { turn }),
        // Record the real outcome so a skipped/failed relay is provable in the
        // router event log instead of looking like a delivery.
        onSettled: record => this.recordWatchRelayOutcome(watch, record),
      })
      if (result === false) throw new Error('wechat claw rejected relay')
      const reason = result && typeof result === 'object' ? String(result.reason || '') : ''
      if (reason === 'send_failed' || reason === 'extract_failed') throw new Error('wechat claw ' + reason)
      if (reason === 'delivered') return
      // No configured channel / paused / empty: keep the text visible in the
      // Chat UI as well as in the durable outbox fallback.
      await this.notifyChat(chatCopy)
      return
    }
    // No external channel mounted (tests/headless): deliver through the Chat
    // prompt so the text is still user-visible.
    await this.notifyChat(chatCopy)
  }

  /**
   * Record that a co-managed relay was skipped because the session owns a
   * working ticket. Without this event the skip is indistinguishable from a
   * delivery (CoManagement.deliver treats a resolved send as success), which is
   * exactly how a lost turn looks in the log.
   */
  recordWatchRelaySkipped(watch, ticket, event) {
    try {
      const seq = Number.isSafeInteger(event && event.seq) ? event.seq : undefined
      const key = String(watch && watch.sessionId) + '|' + (seq === undefined ? 'no-seq' : seq)
      if (this.relaySkipNotices.has(key)) return
      this.relaySkipNotices.set(key, now())
      if (this.relaySkipNotices.size > 500) this.relaySkipNotices.delete(this.relaySkipNotices.keys().next().value)
      this.routerEvent({
        event: 'relay.skipped',
        ticketId: ticket && ticket.ticketId ? ticket.ticketId : null,
        sessionId: watch && watch.sessionId ? watch.sessionId : '',
        actor: 'router',
        reason: 'working_ticket',
        payload: {
          watchId: watch && watch.watchId ? watch.watchId : null,
          ticketId: ticket && ticket.ticketId ? ticket.ticketId : null,
          seq: seq === undefined ? null : seq,
          turn: Number.isSafeInteger(event && event.data && event.data.turn) ? event.data.turn : null,
          at: now(),
        },
      })
    } catch (error) {
      this.log('warn', 'could not record skipped relay: ' + String(error && error.message ? error.message : error))
    }
  }

  /** Record one co-managed relay outcome as a control-plane event. */
  recordWatchRelayOutcome(watch, record) {
    try {
      const reason = String(record && record.reason ? record.reason : 'unknown')
      this.routerEvent({
        event: reason === 'delivered' ? 'relay.delivered' : 'relay.failed',
        ticketId: null,
        sessionId: watch.sessionId,
        actor: 'router',
        reason,
        payload: {
          watchId: watch.watchId,
          seq: Number.isSafeInteger(record && record.eventSeq) ? record.eventSeq : null,
          turn: Number.isSafeInteger(record && record.turn) ? record.turn : null,
          chars: Number.isSafeInteger(record && record.chars) ? record.chars : null,
          ...(record && record.errorCode ? { errorCode: String(record.errorCode) } : {}),
          ...(record && Number.isFinite(record.ret) ? { ret: record.ret } : {}),
          fallbackQueued: Boolean(record && record.fallbackQueued),
          at: now(),
        },
      })
    } catch (error) {
      this.log('warn', 'could not record relay outcome: ' + String(error && error.message ? error.message : error))
    }
  }

  async sessionCwdFor(sessionId) {
    try {
      const listed = await this.ctx.sessionController.list({})
      const item = Array.isArray(listed && listed.items)
        ? listed.items.find(entry => String(entry && entry.sessionId) === String(sessionId))
        : null
      return text(item && item.cwd)
    } catch {
      return ''
    }
  }

  async evaluateWatchApproval(request) {
    const sessionId = String(request && request.agent && request.agent.id !== undefined ? request.agent.id : '')
    const watch = sessionId ? this.coManagement.active(sessionId) : null
    if (!watch) return null
    const toolName = text(request.toolName) || 'unknown'
    const callId = text(request.callId)
    const cached = this.approvalToolCalls.get(this.approvalKey(sessionId, toolName, callId))
    const args = cached && cached.toolName === toolName ? cached.args : {}
    const cwd = await this.sessionCwdFor(sessionId)
    const workspace = cwd
    let settings: Record<string, any> = {}
    try { settings = this.service.store.settings() } catch { settings = {} }
    const resolved = resolveEscalationPolicy({ ticket: {}, settings })
    const justification = text(request.reason) || text(args.justification)
    const inner = PTC_TRANSPORTS.has(toolName)
      ? (cached && cached.inner ? cached.inner : parseTransportCall(toolName, args))
      : null
    const risk = PTC_TRANSPORTS.has(toolName)
      ? this.classifyTransportRisk(inner, toolName, { cwd, workspace, justification })
      : classifyRisk({ toolName, args, cwd, workspace, justification })
    const decision = decideEscalation(risk.level, resolved.policy)
    return {
      watch,
      sessionId,
      toolName,
      callId,
      risk,
      decision,
      policy: resolved.policy,
      policySource: resolved.source,
    }
  }

  auditWatchApproval(evaluation) {
    const grantService = this.service && this.service.grants
    if (!grantService || typeof grantService.audit !== 'function') return
    try {
      grantService.audit({
        event: 'approval/decision',
        ticketId: null,
        sessionId: evaluation.sessionId,
        tool: evaluation.toolName,
        callId: evaluation.callId || null,
        level: evaluation.risk.level,
        reasons: evaluation.risk.reasons,
        decision: evaluation.decision === 'auto-allow' ? 'auto-allow' : 'ask',
        policy: evaluation.policy,
        policySource: evaluation.policySource,
        reason: 'watch-risk',
        kind: 'risk',
      })
    } catch (error) {
      this.log('warn', 'could not audit watch approval: ' + String(error && error.message ? error.message : error))
    }
  }

  async watchApproval(request, next) {
    const evaluation = await this.evaluateWatchApproval(request)
    if (!evaluation) return await next()
    const title = evaluation.watch.titleSnapshot || evaluation.sessionId
    if (evaluation.decision === 'auto-allow') {
      this.auditWatchApproval(evaluation)
      this.queueChatNotice(makeNotice({
        kind: 'grant.auto_allowed',
        scope: 'watch',
        title: String(title),
        tool: String(this.riskArgv({ risk: evaluation.risk }) || evaluation.toolName),
        reasons: Array.isArray(evaluation.risk.reasons) ? evaluation.risk.reasons.map(String) : [],
      }))
      return 'allowed-once'
    }
    this.auditWatchApproval(evaluation)
    // Ask/deny is announced by the unified session-level approval notice in
    // noticeApproval(); keep this listener risk-only to avoid duplicate Chat
    // messages.
    return await next()
  }

  async watchQuestion(request, next) {
    const sessionId = String(request && request.agent && request.agent.id !== undefined ? request.agent.id : '')
    const watch = sessionId ? this.coManagement.active(sessionId) : null
    if (!watch) return await next()
    const first = Array.isArray(request.questions) ? request.questions[0] : null
    this.coManagement.onUserQuestion(sessionId, first && first.question ? first.question : '', {
      questionId: first && first.id ? first.id : '',
      callId: request.callId || '',
    })
    // Delegate to the host answerer: watch never answers a question itself.
    return await next()
  }

  subscribeWatch() {
    const prepend = { prepend: true }
    const disposeApproval = this.ctx.on('approval/request', (request, next) => this.watchApproval(request, next), prepend)
    const disposeQuestion = this.ctx.on('user-questions/request', (request, next) => this.watchQuestion(request, next), prepend)
    // dsh-workspace dispatches this after the durable archive write; a listener
    // only registers follow-up work and returns. There is no equivalent event
    // for deletion, which startup reconcile covers with the missing-id check.
    const disposeArchived = this.ctx.on('workspace/session-archived', payload => this.onSessionArchived(payload))
    return () => {
      try { disposeApproval() } catch { /* already removed */ }
      try { disposeQuestion() } catch { /* already removed */ }
      try { disposeArchived() } catch { /* already removed */ }
    }
  }

  handleWatchEvent(sessionId, event) {
    const watch = this.coManagement.active(sessionId)
    if (!watch) return false
    if (event.type === 'assistant/message') {
      // Dual track: a co-managed session that owns a working ticket speaks as an
      // Executor (progress evidence + turn/end settlement), never as a
      // conversational watch relay. Only ticket-free sessions relay replies.
      const workingTicket = this.executorWorkingTicket(sessionId)
      if (workingTicket) {
        // Falling through keeps the executor lane (progress evidence) alive,
        // while the event makes the skipped relay provable afterwards.
        this.recordWatchRelaySkipped(watch, workingTicket, event)
        return false
      }
      const seq = Number.isSafeInteger(event.seq) ? event.seq : undefined
      const prose = assistantProse(event)
      // Carry the explicit injection-time marker into the buffered relay. The
      // relay may flush later, after turn/end has already cleared the map.
      const relayEvent = this.isRiaTaskTurn(sessionId) ? { ...event, riaTaskTurn: true } : event
      this.coManagement.onAssistant(sessionId, { seq, text: prose, event: relayEvent })
      this.observeCoManagedAutoTags(sessionId, prose, event)
      return true
    }
    if (event.type === 'user/message') {
      const data = event.data || {}
      const source = data.source && typeof data.source === 'object' ? data.source : {}
      if (source.kind && source.kind !== 'user') return false
      const rpcId = typeof source.rpcId === 'string' ? source.rpcId : ''
      const isForward = rpcId.startsWith(RIA_FORWARD_PREFIX)
      // Dispatch/steer/answer injections from Ria itself never trigger user
      // observation; ria_chat_forward (ria_fwd_) IS user-originated content and
      // enters the Router's observed-task intake path.
      if (isRiaRequestId(rpcId) && !isForward) return true
      const body = contentText(data.content)
      const seq = Number.isSafeInteger(event.seq) ? event.seq : undefined
      if (!isForward) {
        this.coManagement.onUserMessage(sessionId, { seq, text: body, event })
      }
      this.observeCoManagedAutoTags(sessionId, body, event)
      if (body && body.trim()) {
        const eventTurn = Number.isSafeInteger(data.turn) ? data.turn : null
        void this.observeCoManagedTaskMessage(sessionId, watch, body, { seq, isForward, rpcId, turn: eventTurn })
      }
      // Keep the normal session-event path alive for user messages.
      return false
    }
    if (event.type === 'turn/end') {
      // The turn boundary is the last event that belongs to this turn, so it is
      // the deadline for its relay: the merge-window timer must never be what
      // decides whether a finished turn reaches Claw. flush() splices the
      // buffer, so the still-armed timer cannot send the same text twice.
      // A session that owns a working ticket stays on the settlement lane.
      if (!this.executorWorkingTicket(sessionId)) void this.coManagement.flush(sessionId)
      return false
    }
    return false
  }

  /**
   * Router-side automatic task tracking for co-managed user messages (direct
   * user input or ria_chat_forward).
   * - If the session already owns a working ticket: no-op.
   * - If the session has a blocked(waitingOn=user) ticket: resume it to working
   *   because the user just replied directly in the session.
   * - Otherwise: ask the stateless LLM task classifier; when isTask=true,
   *   create a regular ticket with noWorkOrder=true, bind it to this session
   *   as working (without sending any dispatch prompt), and notify Chat.
   */
  async observeCoManagedTaskMessage(sessionId, watch, message, { seq, isForward = false, rpcId = '', turn = null }: Record<string, any> = {}) {
    // Bind the trigger turn before the async classification: by the time the
    // ticket exists the turn may already be over, and settlement must use this
    // turn's reply, never whatever prose happens to be last in the session.
    // Because user/message often arrives before turn/start increments lastTurn,
    // also capture the pre-message lastTurn and seq so we can resolve the
    // actual turn after the session finishes if turn wasn't on the event.
    let triggerTurn = Number.isSafeInteger(turn) ? turn : null
    const triggerSeq = Number.isSafeInteger(seq) ? seq : null
    const sid = String(sessionId || '')
    const body = String(message == null ? '' : message).trim()
    if (!sid || !body) return { ok: false, skipped: 'empty' }
    if (this.executorWorkingTicket(sid)) return { ok: true, skipped: 'already_working' }

    // 1. If a ticket on this session is waiting on the user, a direct reply
    // resumes it back to working instead of opening a duplicate ticket.
    const blockedTicket = this.service.tickets.tickets().find(item =>
      item.status === 'blocked' && item.waitingOn === 'user' && String(item.executor || '') === sid)
    if (blockedTicket) {
      return await this.withExecutorLock(sid, async () => {
        const current = this.service.tickets.ticket(blockedTicket.ticketId)
        if (!current || current.status !== 'blocked' || current.waitingOn !== 'user') {
          return { ok: true, skipped: 'state_changed' }
        }
        const opened = this.service.tickets.transitionTicket(current.ticketId, 'open', {
          actor: 'router', executor: sid, waitingOn: 'ria', failure: null, reason: 'user replied directly in co-managed session',
        })
        if (!opened.ok) return { ok: false, code: opened.code }
        const working = this.service.tickets.transitionTicket(current.ticketId, 'working', {
          actor: 'router', executor: sid, waitingOn: 'executor', reason: 'user replied directly in co-managed session',
        })
        if (!working.ok) return { ok: false, code: working.code }
        this.state.setTicketMeta(current.ticketId, { phase: 'working', executorId: sid })
        this.state.addExecutor(sid, { status: 'working', currentTicketId: current.ticketId, lastUsedAt: now() }, { trigger: 'co.observed.resume' })
        this.routerEvent({
          event: 'ticket.observed_resumed',
          ticketId: current.ticketId,
          sessionId: sid,
          actor: 'router',
          reason: 'user replied directly in co-managed session',
          payload: { ticketId: current.ticketId, sessionId: sid, isForward, seq: seq ?? null, at: new Date(now()).toISOString() },
        })
        return { ok: true, action: 'resumed', ticketId: current.ticketId }
      })
    }

    // 2. Ask the stateless LLM classifier whether this message is a task.
    const llm = this.service && (this.service.routerLlm || (this.ctx && typeof this.ctx.get === 'function' ? this.ctx.get('llm') : null))
    if (!llm || typeof llm.stream !== 'function') return { ok: false, skipped: 'llm_unavailable' }
    let selection
    try {
      selection = typeof this.chatModelFor === 'function'
        ? await this.chatModelFor(this.state && this.state.chatSessionId)
        : undefined
    } catch {
      selection = undefined
    }
    if (!selection || !selection.provider || !selection.model) return { ok: false, skipped: 'model_unavailable' }
    const timeoutOpt = this.service && this.service.options && Number(this.service.options.taskClassifyTimeoutMs)
    const timeoutMs = Number.isFinite(timeoutOpt) && timeoutOpt > 0 ? timeoutOpt : TASK_CLASSIFY_TIMEOUT_MS
    let classified
    try {
      classified = await classifyObservedUserMessage({
        llm,
        provider: selection.provider,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        message: body,
        sessionTitle: watch && watch.titleSnapshot ? watch.titleSnapshot : '',
        sessionCwd: watch && watch.cwd ? watch.cwd : '',
        timeoutMs,
      })
    } catch (error) {
      this.log('warn', 'co-managed task classify failed for ' + sid + ': ' + String(error && error.message ? error.message : error))
      return { ok: false, skipped: 'classify_error' }
    }
    if (!classified || !classified.ok || !classified.isTask) {
      return { ok: true, skipped: classified && classified.ok ? 'not_task' : 'invalid_classification' }
    }

    // 3. Under executorLock, re-check that no working ticket appeared while
    // classifying, then create the regular ticket with noWorkOrder=true.
    // A noWorkOrder ticket observes a turn the user already started: nothing is
    // dispatched, so there is no dispatch to confirm and waiting for a fresh
    // turn/start would park a running ticket as dispatch_unconfirmed after 60s.
    // attempt.confirmedAt is therefore written at creation, and the only open
    // question is whether that turn is still running.
    let createdForFallback = null
    const outcome = await this.withExecutorLock(sid, async () => {
      if (this.executorWorkingTicket(sid)) return { ok: true, skipped: 'already_working' }
      let busy: Record<string, any> = { running: false, busy: false, queued: 0 }
      try {
        if (this.service && typeof this.service.executorBusy === 'function') busy = await this.service.executorBusy(sid)
      } catch (error) {
        this.log('warn', 'could not read executor busy state for ' + sid + ': ' + String(error && error.message ? error.message : error))
        busy = { running: false, busy: true, queued: 0, unknown: true }
      }
      const turnRunning = this.turnStartedAt.has(sid)
      const queued = Number.isFinite(busy && busy.queued) ? busy.queued : 0
      const running = Boolean((busy && busy.running) || turnRunning)
      // queued > 0 with running=false is the transient where the turn has not
      // been picked up yet: the ticket is confirmed but must NOT be settled
      // from a reply that does not exist yet (turn/end will settle it).
      const idleNow = !running && !busy.busy && !busy.unknown && queued === 0
      const goal = classified.goal || clip(body, 200)
      const created = this.service.tickets.addTicket({
        status: 'working',
        executor: sid,
        waitingOn: 'executor',
        goal,
        acceptance: '',
        noWorkOrder: true,
        origin: {
          goal,
          createdAt: now(),
          source: isForward ? 'co_managed_forward' : 'co_managed_direct',
          sessionId: sid,
          ...(rpcId ? { requestId: rpcId } : {}),
        },
        attempt: { count: 1, lastRequestId: rpcId || newId('obs_'), startedAt: now(), legacy: false, confirmedAt: now() },
      })
      const ticketId = created.ticketId
      const projectCwd = (watch && watch.cwd) || (this.state.executor(sid) && this.state.executor(sid).cwd) || ''
      this.state.setTicketMeta(ticketId, {
        phase: 'working',
        executorId: sid,
        noWorkOrder: true,
        ...(projectCwd ? { projectCwd } : {}),
      })
      this.state.addExecutor(sid, {
        kind: CO_MANAGED_KIND,
        status: 'working',
        currentTicketId: ticketId,
        lastUsedAt: now(),
      }, { trigger: 'co.observed.ticket' })
      this.routerEvent({
        event: 'ticket.observed_created',
        ticketId,
        sessionId: sid,
        actor: 'router',
        reason: classified.reason || 'observed co-managed task',
        payload: {
          ticketId,
          sessionId: sid,
          goal,
          noWorkOrder: true,
          isForward,
          seq: seq ?? null,
          latencyMs: classified.latencyMs || 0,
          at: new Date(now()).toISOString(),
        },
      })
      const label = (watch && watch.titleSnapshot) || sid
      const notice = '📋 【协管·' + label + '】已自动建单 ' + ticketId + '（无 WorkOrder）：' + clip(goal, 120)
      try { this.queueChatNotice(notice) } catch { /* best effort */ }
      if (idleNow) createdForFallback = created
      return { ok: true, action: 'created', ticketId, goal, noWorkOrder: true }
    })
    if (createdForFallback) {
      // The observed turn had already finished while the classifier was running,
      // so no turn/end will arrive for this ticket: settle it now from that
      // turn's final reply (Router turn-verdict). The settle runs outside the
      // executor lock because settlement takes the same lock. A settle failure
      // must never fail the creation; the ticket then waits for a manual report.
      if (triggerTurn === null && triggerSeq === null) {
        // Unattributable: neither the turn nor the triggering seq is known, so
        // any "last prose" could be an unrelated turn's reply. Record why and
        // leave the ticket for a manual report instead of guessing.
        this.log('warn', 'observed ticket ' + createdForFallback.ticketId + ' left unsettled: trigger turn is unknown (needs verification)')
        this.routerEvent({
          event: 'ticket.observed_settle_deferred',
          ticketId: createdForFallback.ticketId,
          sessionId: sid,
          actor: 'router',
          reason: 'trigger turn unknown',
          payload: { ticketId: createdForFallback.ticketId, sessionId: sid, turn: null, at: new Date(now()).toISOString() },
        })
      } else {
        try {
          await this.settleCompletedTurnFallback(createdForFallback, sid, triggerTurn, { afterSeq: triggerSeq })
        } catch (error) {
          this.log('warn', 'could not settle observed ticket ' + createdForFallback.ticketId + ' immediately: ' + String(error && error.message ? error.message : error))
        }
      }
    }
    return outcome
  }

  /**
   * Retire one registration after its Session is durably archived or gone.
   * The CoManagement method only flips status to inactive (idempotently) and
   * preserves autoTags/stats; this wrapper appends the single audit event.
   */
  retireWatch(sessionId, reason) {
    const result = this.coManagement.retire(sessionId, reason)
    if (!result.ok) {
      if (result.code !== 'watch_missing') {
        this.log('warn', 'co-management retire failed for ' + sessionId + ': ' + String(result.message || result.code))
      }
      return result
    }
    if (result.already) return result
    const retireReason = result.reason || String(reason || 'unknown')
    this.routerEvent({
      event: 'co.auto_retired',
      ticketId: null,
      sessionId: result.watch.sessionId,
      actor: 'router',
      reason: retireReason,
      payload: { sessionId: result.watch.sessionId, reason: retireReason },
    })
    this.log('info', 'co-management auto-retired ' + result.watch.sessionId + ' (' + retireReason + ')')
    return result
  }

  /**
   * Trigger 1: the Workspace registry dispatched a durable archive. The host
   * dispatches this inside its write queue, so only register the work and
   * return; the state write happens on a later microtask.
   */
  onSessionArchived(payload) {
    const sessionId = String(payload && payload.sessionId ? payload.sessionId : '')
    if (!sessionId) return false
    const watch = this.coManagement.watch(sessionId)
    if (!watch || watch.status === 'inactive' || watch.status === 'revoked') return false
    const run = () => {
      try {
        this.retireWatch(sessionId, 'archived')
      } catch (error) {
        this.log('warn', 'could not auto-retire archived co-management ' + sessionId + ': ' + String(error && error.message ? error.message : error))
      }
    }
    if (typeof queueMicrotask === 'function') queueMicrotask(run)
    else void Promise.resolve().then(run)
    return true
  }

  /**
   * Trigger 2: one startup pass over every registration.
   *
   * Retire only when the session store and the Workspace archive set were both
   * read successfully AND the id is in the archive set or absent from the live
   * session list. A failed list/registry read, an unavailable daemon or an
   * empty startup list aborts the WHOLE round: a temporary outage is never
   * mistaken for deletion. "Present but dormant/agentAvailable=false" stays
   * active because listing does not require a live agent.
   */
  async reconcileWatches() {
    let items
    let archived
    try {
      const listed = await this.ctx.sessionController.list({})
      if (!listed || !Array.isArray(listed.items)) throw new Error('session list returned no items array')
      items = listed.items
      const archivedIds = this.ctx.workspaceRegistry && this.ctx.workspaceRegistry.archivedSessionIds
      if (!Array.isArray(archivedIds)) throw new Error('Workspace registry archive set is unavailable')
      archived = new Set(archivedIds.map(item => String(item)))
    } catch (error) {
      this.log('warn', 'co-management reconcile skipped; session store unavailable: ' + String(error && error.message ? error.message : error))
      return { ok: false, code: 'sessions_unavailable', checked: 0, retired: [] }
    }
    const known = new Set(items.map(item => String(item && item.sessionId ? item.sessionId : '')))
    const watches = this.coManagement.watches()
    if (!items.length && watches.some(watch => watch.status !== 'inactive' && watch.status !== 'revoked')) {
      // An empty list during startup is far more likely to be a store that has
      // not finished loading than a user deleting every watched session.
      this.log('warn', 'co-management reconcile skipped; session list is empty')
      return { ok: false, code: 'sessions_empty', checked: 0, retired: [] }
    }
    const result = { ok: true, checked: 0, retired: [] }
    for (const watch of watches) {
      if (watch.status === 'inactive' || watch.status === 'revoked') continue
      result.checked += 1
      const reason = archived.has(watch.sessionId) ? 'archived' : (!known.has(watch.sessionId) ? 'missing' : '')
      if (!reason) continue
      try {
        const retired = this.retireWatch(watch.sessionId, reason)
        if (retired && retired.ok && !retired.already) result.retired.push({ sessionId: watch.sessionId, reason })
      } catch (error) {
        // One bad entry must not stop the remaining checks.
        this.log('warn', 'could not auto-retire co-management ' + watch.sessionId + ': ' + String(error && error.message ? error.message : error))
      }
    }
    return result
  }

  /**
   * Unwrap DSH schedule framing (`[SCHEDULE REMINDER BATCH]` / `[SCHEDULE REMINDER]`)
   * into candidate `{ prompt, occurrenceAt }` entries, while still accepting
   * bare reminder text for direct/legacy deliveries.
   */
  extractScheduledReflectionReminder(body) {
    const text = String(body == null ? '' : body).trim()
    if (!text) return null
    const matchPrompt = (prompt, occurrenceAt = null) => {
      const cleaned = String(prompt == null ? '' : prompt).trim()
      if (!cleaned) return null
      const isCatchup = cleaned.startsWith('[REFLECTION CATCHUP]')
      const isSchedule = cleaned.startsWith('[RIA_REFLECTION_SCHEDULE]') || cleaned.startsWith('这是 Ria 的定期反思提醒。')
      if (!isCatchup && !isSchedule) return null
      return { prompt: cleaned, isCatchup, isSchedule, occurrenceAt }
    }
    if (text.startsWith('[SCHEDULE REMINDER BATCH]')) {
      const m = /(?:^|\n)reminders_json:\s*(.+)$/.exec(text)
      if (m) {
        try {
          const list = JSON.parse(m[1].trim())
          if (Array.isArray(list)) {
            for (const item of list) {
              if (!item || typeof item !== 'object') continue
              const parsedTime = typeof item.occurrence_at === 'string' ? Date.parse(item.occurrence_at) : NaN
              const hit = matchPrompt(item.reminder_prompt, Number.isFinite(parsedTime) ? parsedTime : null)
              if (hit) return hit
            }
          }
        } catch { /* fall through */ }
      }
      return null
    }
    if (text.startsWith('[SCHEDULE REMINDER]')) {
      const promptMatch = /(?:^|\n)reminder_prompt_json:\s*(.+)(?:\n|$)/.exec(text)
      const occMatch = /(?:^|\n)occurrence_at:\s*(.+)(?:\n|$)/.exec(text)
      if (promptMatch) {
        try {
          const prompt = JSON.parse(promptMatch[1].trim())
          const parsedTime = occMatch ? Date.parse(occMatch[1].trim()) : NaN
          return matchPrompt(prompt, Number.isFinite(parsedTime) ? parsedTime : null)
        } catch { /* fall through */ }
      }
      return null
    }
    return matchPrompt(text, null)
  }

  /**
   * Host-side interception for scheduled/catch-up reflection reminders delivered
   * into the Chat session. Unwraps DSH schedule batch/one-shot framing so
   * `[RIA_REFLECTION_SCHEDULE]` is reliably caught when the schedule fires.
   */
  maybeTriggerScheduledReflection(event) {
    const data = event && event.data ? event.data : {}
    const message = data.message && typeof data.message === 'object' ? data.message : data
    const body = contentText(message.content || data.content).trim()
    const reminder = this.extractScheduledReflectionReminder(body)
    if (!reminder) return false
    const { prompt, isCatchup, occurrenceAt } = reminder
    const settings = this.service && this.service.store && typeof this.service.store.reflectionSettings === 'function'
      ? this.service.store.reflectionSettings()
      : null
    if (settings && !settings.enabled) {
      this.log('info', 'ignoring scheduled reflection reminder because settings.reflection.enabled is false')
      if (typeof this.service.disableReflectionSchedule === 'function') {
        void this.service.disableReflectionSchedule().catch(() => {})
      }
      return false
    }
    const dateMatch = isCatchup ? /\bforDate=(\d{4}-\d{2}-\d{2})\b/.exec(prompt) : null
    const at = Number.isFinite(occurrenceAt)
      ? occurrenceAt
      : (Number.isFinite(message.time) ? message.time : (Number.isFinite(event.time) ? event.time : Date.now()))
    const today = reflectionDate(Date.now())
    let forDate = reflectionDate(at)
    if (dateMatch && isReflectionDate(dateMatch[1])) {
      forDate = dateMatch[1]
    } else if (settings && typeof settings.time === 'string' && settings.time) {
      const eventToday = reflectionDate(at)
      const occurrence = previousReflectionOccurrence(settings, at)
      const occurrenceDate = Number.isFinite(occurrence) ? reflectionDate(occurrence) : null
      // A scheduled reminder firing before today's scheduled time (or carrying a
      // stale occurrence from a previous day) must not backfill yesterday.
      if (occurrenceDate !== eventToday || (Number.isFinite(occurrenceAt) && eventToday !== today)) {
        this.log('info', 'ignoring scheduled reflection reminder outside today due window (today=' + today + ', eventDate=' + eventToday + ', occurrence=' + String(occurrenceDate) + ')')
        return false
      }
      forDate = eventToday
    }
    const trigger = isCatchup ? 'catchup' : 'schedule'
    if (!this.service || typeof this.service.startReflectionRun !== 'function') return false
    const notifyReflection = summary => {
      if (typeof this.queueChatNotice !== 'function') return
      try {
        this.queueChatNotice(makeNotice({ kind: 'reflection', summary }))
      } catch { /* best effort */ }
    }
    void this.service.startReflectionRun({ forDate, trigger, source: 'reflection-' + trigger }).then(result => {
      if (result && result.queued) {
        notifyReflection(forDate + ' 定期反思已开跑（' + String(result.runId || result.reflectionTicketId || '') + '）')
      } else if (result && !result.ok) {
        const detail = String(result.message || result.code || 'unknown')
        this.log('warn', 'scheduled reflection start failed (' + forDate + '): ' + detail)
        notifyReflection(forDate + ' 定期反思发起失败：' + detail)
      }
    }).catch(error => {
      const detail = String(error && error.message ? error.message : error)
      this.log('warn', 'scheduled reflection start threw (' + forDate + '): ' + detail)
      notifyReflection(forDate + ' 定期反思发起失败：' + detail)
    })
    return true
  }

  status() {
    const tickets = this.state.ticketMetas()
      .map(meta => {
        const ticket = this.service.tickets.ticket(meta.ticketId)
        if (!ticket) return null
        return {
          ticketId: ticket.ticketId,
          status: ticket.status,
          waitingOn: ticket.waitingOn || null,
          executor: ticket.executor || null,
          scope: meta.scope || 'global',
          projectId: meta.projectId || null,
          phase: meta.phase || null,
          executorId: meta.executorId || null,
        }
      })
      .filter(Boolean)
    return {
      chatSessionId: this.state.chatSessionId,
      advisors: this.advisors(),
      executors: this.state.executors(),
      tickets,
      lastError: this.state.data.lastError || null,
    }
  }

  /**
   * Tell the Chat that this process replaced a previous one (boot marker in
   * service.boot decides). Runs at the end of startup(), after interrupted
   * tickets were recovered, so the counts are real. At most one notice per
   * process; a first boot and a same-process re-init stay silent. Chat is the
   * only channel here — the per-channel "service recovered" notice remains in
   * notifyRestart().
   * @param {{recoveredTickets?: number, startupMs?: number}} details - recovery count and elapsed startup time.
   * @returns {object | null} the ria.restarted payload, or null when nothing was sent.
   */
  announceRiaRestart(details: Record<string, any> = {}) {
    try {
      if (this.bootAnnounced) return null
      const boot = this.service && this.service.boot
      const classification = boot && boot.classification
      if (!classification || classification.kind !== 'restart') return null
      this.bootAnnounced = true
      const prevPid = boot.prev && Number.isSafeInteger(boot.prev.pid) ? boot.prev.pid : null
      const newPid = boot.current && Number.isSafeInteger(boot.current.pid) ? boot.current.pid : process.pid
      const reason = classification.reason
      const recoveredTickets = Number.isSafeInteger(details.recoveredTickets) && details.recoveredTickets > 0
        ? details.recoveredTickets
        : 0
      const startupMs = Number.isFinite(details.startupMs) && details.startupMs >= 0
        ? Math.round(details.startupMs)
        : Math.max(0, Math.round(process.uptime() * 1000))
      const notice = makeNotice({ kind: 'restart', prevPid: prevPid == null ? 0 : prevPid, newPid, reason, recoveredTickets, startupMs })
      this.queueChatNotice(notice)
      const payload = { prevPid, newPid, reason, recoveredTickets, startupMs, notified: true, notice, at: now() }
      this.routerEvent({ event: 'ria.restarted', ticketId: null, sessionId: '', actor: 'system', reason, payload })
      return payload
    } catch (error) {
      this.log('warn', 'could not announce restart: ' + String(error && error.message ? error.message : error))
      return null
    }
  }

  /**
   * Tell every connected channel that this Ria process restarted. Channels log
   * in asynchronously, so retry for a minute instead of racing the first tick;
   * each channel gets at most one notice per process.
   */
  notifyRestart() {
    const message = 'Ria 已重启，服务已恢复。可以直接继续对话。'
    const channels = [
      ['wechat-claw', this.service.wechatClaw],
      ['wechat', this.service.wechat],
      ['qq-bot', this.service.qqBot],
    ]
    const done = new Set()
    const delays = [0, 5000, 15000, 30000, 60000]
    const attempt = async index => {
      for (const [name, service] of channels) {
        if (done.has(name) || !service || typeof service.statusView !== 'function') continue
        let status
        try {
          status = service.statusView()
        } catch (error) {
          this.log('warn', 'restart notice could not read ' + name + ' status: ' + String(error && error.message ? error.message : error))
          continue
        }
        if (!status || !status.loggedIn) continue
        try {
          // A restart notice is a system line: deliver it even if the user had
          // paused ordinary outbound messages.
          const sent = typeof service.sendPauseNotice === 'function'
            ? await service.sendPauseNotice(message, { durable: false })
            : false
          // Claw's enqueue resolves with undefined on success, while the other
          // channels return true; only false or a deferred marker means retry.
          if (sent !== false && !(sent && sent.deferred)) {
            done.add(name)
            this.log('info', 'restart notice sent via ' + name)
          }
        } catch (error) {
          this.log('warn', 'restart notice failed on ' + name + ': ' + String(error && error.message ? error.message : error))
        }
      }
      const next = index + 1
      if (next < delays.length && done.size < channels.length) {
        const timer = setTimeout(() => { void attempt(next) }, delays[next])
        if (timer.unref) timer.unref()
      }
    }
    void attempt(0)
  }

  async bootstrapCognition() {
    const db = this.cognition.openDb()
    if (!db) return { bootstrapped: false, code: 'cognition_db_unavailable' }
    const marker = db.prepare("SELECT value FROM schema_meta WHERE key='cognition_bootstrapped_at'").get()
    if (marker) return { bootstrapped: false }
    const existing = this.cognition.searchEntries({ scopes: ['principle'], limit: 1 })
    const seeded = []
    if (!existing.length) {
      const defaults = [
        { body: '全局唯一：只有一个阿汐，避免多头决策与资源争抢。', cause: 'DESIGN.md 核心原则 1：全局唯一。' },
        { body: '有始有终：用户交代的任务必须有明确结局，做完有结果，失败有原因，卡住说明在等谁、等什么。', cause: 'DESIGN.md 核心原则 2：有始有终。' },
        { body: '长期记忆：记住用户稳定偏好与项目认知，但不把对话原文或临时排查过程当长期记忆。', cause: 'DESIGN.md 核心原则 3：长期记忆。' },
        { body: '定期反思：按配置定期回看会话历史，沉淀可复用经验并优化记忆质量。', cause: 'DESIGN.md 核心原则 4：定期反思。' },
        { body: '兼容常规会话：无侵入地协管常规会话，不改原会话上下文。', cause: 'DESIGN.md 核心原则 5：兼容常规会话。' },
      ]
      for (const item of defaults) {
        const written = this.cognition.upsertEntry({
          scope: 'principle',
          kind: 'preference',
          body: item.body,
          cause: item.cause,
          sources: [{ type: 'file', ref: 'DESIGN.md', detail: 'core principles bootstrap' }],
        })
        if (written.ok) seeded.push(written.entry.id)
      }
    }
    const at = Date.now()
    db.prepare('INSERT OR REPLACE INTO schema_meta(key,value,updated_at) VALUES(?,?,?)')
      .run('cognition_bootstrapped_at', String(at), at)
    this.routerEvent({ event: 'cognition.bootstrap', ticketId: null, sessionId: 'sage', actor: 'sage', reason: 'initial cognition', payload: { entries: seeded } })
    return { bootstrapped: true, entries: seeded }
  }

  async reconcileInterruptedWorkingTickets() {
    const handled = new Set()
    let resumed = 0
    for (const meta of this.state.ticketMetas()) {
      const ticket = this.service.tickets.ticket(meta.ticketId)
      if (!ticket || ticket.status !== 'working') continue
      const moved = this.service.tickets.transitionTicket(ticket.ticketId, 'blocked', {
        actor: 'router',
        executor: ticket.executor,
        waitingOn: 'environment',
        blockedReason: 'interrupted: Ria 重启中断了这次执行',
        reason: 'interrupted',
      })
      if (!moved.ok) continue
      this.state.setTicketMeta(ticket.ticketId, { phase: 'blocked', reason: 'interrupted' })
      this.routerEvent({
        event: 'dispatch.blocked',
        ticketId: ticket.ticketId,
        sessionId: ticket.executor || 'self',
        actor: 'router',
        reason: 'startup recovery',
        payload: { executorId: ticket.executor || 'self', message: 'Ria 重启中断了这次执行' },
      })
      if (ticket.executor && ticket.executor !== 'self' && ticket.executor !== 'advisor') {
        this.releaseExecutorForTicket(ticket.ticketId, 'startup.interrupted')
      }
      handled.add(ticket.ticketId)
      const resume = await this.autoResumeInterruptedTicket(ticket.ticketId)
      if (resume && resume.resumed === true) resumed += 1
    }
    // A failed first auto-resume can already be blocked on the next startup.
    // Keep it blocked, but make the single-attempt state visible to Chat.
    for (const meta of this.state.ticketMetas()) {
      if (handled.has(meta.ticketId)) continue
      const ticket = this.service.tickets.ticket(meta.ticketId)
      if (!ticket || ticket.status !== 'blocked' || ticket.waitingOn !== 'environment') continue
      if (meta.reason !== 'interrupted' && !String(ticket.blockedReason || '').startsWith('interrupted')) continue
      const count = Number.isSafeInteger(meta.autoResumeCount) && meta.autoResumeCount >= 0 ? meta.autoResumeCount : 0
      if (count < 1) continue
      this.routerEvent({
        event: 'ticket.auto_resume.skipped', ticketId: ticket.ticketId, actor: 'router',
        reason: 'already auto-resumed once',
        payload: { ticketId: ticket.ticketId, reason: 'already_auto_resumed', autoResumeCount: count },
      })
      await this.notifyTicketStatus(ticket.ticketId, 'blocked', '自动恢复过一次，仍需人工处理', { waitingOn: 'environment', reason: '自动恢复已用尽' })
    }
    return { handled: handled.size, resumed }
  }

  /**
   * Startup auto-resume: interrupted tickets get exactly one automatic retry.
   * The attempt counter is persisted before dispatch, so a crash between the
   * two steps cannot cause a second resume on the next boot.
   */
  async autoResumeInterruptedTicket(ticketId) {
    const id = String(ticketId || '')
    if (!id) return { ok: false, code: 'invalid_ticket' }
    const meta = this.state.ticketMeta(id)
    const count = Number.isSafeInteger(meta.autoResumeCount) && meta.autoResumeCount >= 0 ? meta.autoResumeCount : 0
    if (count >= 1) {
      this.routerEvent({
        event: 'ticket.auto_resume.skipped', ticketId: id, actor: 'router',
        reason: 'already auto-resumed once',
        payload: { ticketId: id, reason: 'already_auto_resumed', autoResumeCount: count },
      })
      await this.notifyTicketStatus(id, 'blocked', '自动恢复过一次，仍需人工处理', { waitingOn: 'environment', reason: '自动恢复已用尽' })
      return { ok: true, resumed: false, skipped: true, reason: 'already_auto_resumed' }
    }
    // Re-read after the blocked transition; only the interrupted environment
    // state is eligible for automatic recovery.
    const current = this.service.tickets.ticket(id)
    if (!current || current.status !== 'blocked' || current.waitingOn !== 'environment'
      || (meta.reason !== 'interrupted' && !String(current.blockedReason || '').startsWith('interrupted'))) {
      return { ok: true, resumed: false, skipped: true, reason: 'not_interrupted' }
    }
    this.state.setTicketMeta(id, { autoResumeCount: 1, autoResumedAt: now() })
    const reopened = this.service.tickets.transitionTicket(id, 'open', {
      actor: 'router', executor: 'advisor', waitingOn: 'ria', failure: null,
      reason: 'startup auto-resume interrupted ticket',
    })
    if (!reopened.ok) {
      this.routerEvent({
        event: 'ticket.auto_resume.skipped', ticketId: id, actor: 'router',
        reason: 'reopen failed',
        payload: { ticketId: id, reason: reopened.code || 'reopen_failed', autoResumeCount: 1 },
      })
      await this.notifyTicketStatus(id, 'blocked', '自动恢复失败', { waitingOn: 'environment', reason: reopened.code || 'reopen_failed' })
      return { ok: false, resumed: false, skipped: true, reason: reopened.code || 'reopen_failed' }
    }
    const workOrder = this.state.workOrder(id)
    this.state.setTicketMeta(id, { phase: workOrder ? 'planned' : 'advisor' })
    let result
    try {
      if (workOrder) {
        const candidate = String(meta.executorId || current.executor || '')
        const executorId = candidate && this.state.executor(candidate) ? candidate : ''
        result = await this.redispatch(id, { executorId, by: 'startup-auto-resume' })
      } else {
        const request = meta.requestId ? this.state.request(meta.requestId) : null
        const advisorResult = await this.createAdvisorForTicket(reopened.ticket, meta, request, '')
        result = { ok: true, advisorResult, status: this.service.tickets.ticket(id)?.status || 'open' }
      }
    } catch (error) {
      result = { ok: false, message: String(error && error.message ? error.message : error) }
    }
    const after = this.service.tickets.ticket(id)
    if (result && result.ok && after && !['blocked', 'failed', 'cancelled'].includes(after.status)) {
      this.routerEvent({
        event: 'ticket.auto_resumed', ticketId: id, actor: 'router',
        reason: 'startup interrupted ticket',
        payload: { ticketId: id, attempt: 1, status: after.status, executorSessionId: result.executorSessionId || after.executor || null },
      })
      await this.notifyTicketStatus(id, 'working', 'Ria 重启后已自动恢复一次')
      return { ok: true, resumed: true, status: after.status, result }
    }
    const reason = result && (result.code || result.message) ? (result.code || result.message) : 'resume_failed'
    this.routerEvent({
      event: 'ticket.auto_resume.skipped', ticketId: id, actor: 'router',
      reason: 'auto resume failed',
      payload: { ticketId: id, reason: String(reason), autoResumeCount: 1 },
    })
    await this.notifyTicketStatus(id, 'blocked', '自动恢复失败', { waitingOn: 'environment', reason: String(reason) })
    return { ok: false, resumed: false, skipped: true, reason: String(reason), result }
  }

  async startup() {
    // A grant applied to a Executor must not survive a restart silently. Restore
    // expired/closed grants before any new work starts; failures are retried
    // by GrantService and must not prevent the Chat from coming up.
    try {
      await this.service.grants.reconcile()
    } catch (error) {
      this.log('warn', 'grant reconcile on startup failed: ' + String(error && error.message ? error.message : error))
    }
    try {
      await this.ensureChat()
    } catch (error) {
      this.state.recordError('chat.startup', error)
      this.log('error', 'Chat startup failed: ' + String(error && error.message ? error.message : error))
      return
    }
    try { await this.bootstrapCognition() } catch (error) {
      this.log('warn', 'cognition bootstrap failed: ' + String(error && error.message ? error.message : error))
    }
    // Stale bindings (deleted sessions) must not survive a restart and then win
    // a later selection only to fail the dispatch.
    try { await this.reconcileExecutorBindings() } catch (error) {
      this.log('warn', 'executor binding reconcile failed: ' + String(error && error.message ? error.message : error))
    }
    // Retire co-management registrations whose Sessions are durably archived or
    // missing. reconcileWatches aborts the whole pass when the store/registry
    // cannot be read, so a restart-time outage never retires a live watch.
    try { await this.reconcileWatches() } catch (error) {
      this.log('warn', 'co-management reconcile failed: ' + String(error && error.message ? error.message : error))
    }
    // One-off, idempotent repair for co-managed completion stats written before
    // coManagement[].stats existed. Safe on every start: it only fills gaps.
    try {
      this.backfillCoManagedExecutorStats()
    } catch (error) {
      this.log('warn', 'co-managed stats backfill failed: ' + String(error && error.message ? error.message : error))
    }
    try { await this.reconcileExecutorStates() } catch (error) {
      this.log('warn', 'executor state reconcile failed: ' + String(error && error.message ? error.message : error))
    }
    try { await this.ensureSage() } catch (error) {
      this.log('warn', 'Sage startup failed (Chat/Router still work): ' + String(error && error.message ? error.message : error))
    }
    try {
      await this.renameRoleSessions()
    } catch (error) {
      this.log('warn', 'role-session rename on startup failed: ' + String(error && error.message ? error.message : error))
    }
    try {
      await this.syncExecutorLabels()
    } catch (error) {
      this.log('warn', 'executor label sync on startup failed: ' + String(error && error.message ? error.message : error))
    }
    const recovery = await this.reconcileInterruptedWorkingTickets()
    for (const meta of this.state.ticketMetas()) {
      let ticket = this.service.tickets.ticket(meta.ticketId)
      if (!ticket) continue
      // A crash between creating the intake ticket and routing it leaves an
      // intake ticket that no one owns. Open it and hand it back to the Advisor.
      if (ticket.status === 'intake' && meta.phase === 'advisor') {
        const opened = this.service.tickets.transitionTicket(ticket.ticketId, 'open', {
          actor: 'router',
          executor: 'advisor',
          waitingOn: 'ria',
          reason: 'startup recovery: route the intake ticket',
        })
        if (!opened.ok) {
          this.log('warn', 'could not open intake ' + ticket.ticketId + ': ' + opened.message)
          continue
        }
        ticket = opened.ticket
      }
      if (ticket.status === 'open' && (meta.phase === 'advisor' || meta.phase === 'planned')) {
        try {
          const request = meta.requestId ? this.state.request(meta.requestId) : null
          await this.createAdvisorForTicket(ticket, meta, request, '[Startup] 继续处理这张 ticket。')
        } catch (error) {
          this.log('warn', 'could not resume ' + ticket.ticketId + ' on startup: ' + String(error && error.message ? error.message : error))
        }
      }
    }
    this.notifyRestart()
    // One Chat notice per restart, sent only after recovery finished so it can
    // report how many interrupted tickets actually resumed.
    this.announceRiaRestart({
      recoveredTickets: recovery && Number.isSafeInteger(recovery.resumed) ? recovery.resumed : 0,
      startupMs: Math.max(0, Math.round(process.uptime() * 1000)),
    })
  }
}

installModelResolver(Controller)
installTicketControl(Controller)
installDispatcher(Controller)
installTurnSettlement(Controller)
installChatToolHandlers(Controller)
installChatDebugHandlers(Controller)
