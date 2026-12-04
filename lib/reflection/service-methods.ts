// Daily-reflection orchestration, schedule sync, and reflection tools installed onto RiaService.prototype.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { TICKET_STATUSES, isTerminal, normalizeTicket } from '../tickets.ts'
import { ensureDir, writeAtomic, writeAtomicNew } from '../shared/fs.ts'
import { measureText } from '../shared/text.ts'
import { readRoleContext } from '../role-context.ts'
import { readSageContext } from '../reflection-sage-context.ts'
import { recordInvalidToolInput, validateToolInput } from '../tools/input-validation.ts'
import { REFLECTION_SCHEDULE_PROMPT, REFLECTION_CATCHUP_PROMPT } from '../prompts/reflection.ts'
import { REFLECTION_SCHEDULE_TITLE, buildReflectionScheduleSpec, decideReflectionScheduleSync } from './schedule-sync.ts'
import {
  REFLECTION_SETTINGS_DEFAULTS,
  REFLECTION_DAY_MS,
  normalizeReflectionSettings,
  nextReflectionOccurrence,
  previousReflectionOccurrence,
  reflectionDueAt,
  voicePrompt,
} from '../settings/normalize.ts'
import {
  REFLECTION_LOCK_TTL_MS,
  REFLECTION_WATCH_TOPIC_ID,
  acquireReflectionLock,
  applyReflectionReportStats,
  eventTime,
  insideWindow,
  isReflectionDate,
  makeReflectionRun,
  normalizeEvents,
  readArchiveSession,
  sessionArchiveInfo,
  readMemoryContext,
  readOutboxContext,
  readReflectionLock,
  readReflectionRun,
  readReflectionState,
  ensureReflectionMemorySource,
  reflectionDate,
  reflectionInstruction,
  reflectionManualPath,
  reflectionReportPath,
  reflectionRunOrdinal,
  reflectionStatusView,
  reflectionTitle,
  reflectionLookbackWindow,
  removeReflectionLock,
  ticketView,
  querySession,
  validateReflectionReport,
  writeReflectionFinalReport,
  writeReflectionLock,
  writeReflectionReport,
  writeReflectionRun,
  writeReflectionState,
  deriveReflectionPhase,
} from '../reflection.ts'

// These four were module-level declarations in lib/index.js before the split;
// service-methods.mjs uses them, so they must live here now (same values).
const RECENT_EXECUTOR_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const NEVER_ABORTED = new AbortController().signal
const now = () => Date.now()
const newId = prefix => prefix + now().toString(36) + '_' + randomUUID().replace(/-/g, '').slice(0, 10)
const asString = value => typeof value === 'string' ? value.trim() : ''

function sessionTitle(summary) {
  const title = summary && summary.projections && summary.projections.values
    ? summary.projections.values.title
    : undefined
  return typeof title === 'string' ? title.trim() : ''
}
const REFLECTION_CATCHUP_TITLE_PREFIX = 'Ria: 反思补跑 '

function losslessToolValue(value) {
  if (value === null || value === undefined) return value
  if (Array.isArray(value)) return value.map(item => losslessToolValue(item))
  if (typeof value === 'object') {
    const record: Record<string, any> = {}
    for (const [key, item] of Object.entries<any>(value)) {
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

class ReflectionServiceMethods {
  declare _startingReflectionRun: any;
  declare _reflectionScheduleQueue: any;
  declare reflectionScheduleError: any;
  declare stateDir: any;
  declare reflections: any;
  declare log: any;
  declare listSessions: any;
  declare currentRiaTurn: any;
  declare tickets: any;
  declare store: any;
  declare controller: any;
  declare reflectionBindings: any;
  declare reflectionSeenRefs: any;
  declare reflectionActivity: any;
  declare routerEvents: any;
  declare executorBusy: any;
  declare schedule: any;
  declare resolve: any;
  declare ensure: any;
  declare routerEvent: any;
  declare grants: any;
  declare ctx: any;
  declare reflectionDisposers: any;
  declare outbox: any;
  declare reflectionInstalled: any;
  openReflectionRun(input: Record<string, any> = {}) {
    const next = { ...input }
    if (!Number.isSafeInteger(next.ordinal) || next.ordinal < 1) {
      const forDate = String(next.forDate || reflectionDate(Number.isFinite(next.createdAt) ? next.createdAt : Date.now()))
      next.ordinal = reflectionRunOrdinal(this.stateDir, forDate)
    }
    const run = makeReflectionRun(next, { stateDir: this.stateDir })
    run.status = 'running'
    this.reflections.set(run.runId, run)
    writeReflectionRun(run, this.stateDir)
    return run
  }

  reflectionRunById(runId) {
    const id = String(runId || '')
    if (!id) return undefined
    let run = this.reflections.get(id)
    if (!run) {
      const stored = readReflectionRun(this.stateDir, id)
      if (stored) {
        run = stored
        this.reflections.set(id, run)
      }
    }
    return run
  }

  /** Status must never expose a report path that is not on disk. Prefer the
   * run's own final report, then the canonical <forDate>.md. */
  reflectionReportPathForStatus(run) {
    if (!run) return ''
    const final = asString(run.reportFinal)
    if (final && existsSync(final)) return final
    const date = asString(run.forDate)
    if (!date) return ''
    const canonical = join(this.stateDir, 'reflections', date + '.md')
    return existsSync(canonical) ? canonical : ''
  }

  reflectionRunSummary(run) {
    if (!run) return null
    return {
      runId: run.runId,
      forDate: run.forDate,
      ordinal: run.ordinal || 1,
      title: run.title || reflectionTitle(run.forDate, run.ordinal || 1),
      trigger: run.trigger,
      attempt: run.attempt,
      status: run.status,
      executorSessionId: run.executorSessionId || null,
      reportPath: this.reflectionReportPathForStatus(run),
      partialPath: run.reportPartial,
      window: Number.isFinite(run.windowStart) && Number.isFinite(run.windowEnd)
        ? {
            from: new Date(run.windowStart).toISOString(),
            to: new Date(run.windowEnd).toISOString(),
            truncatedByCap: run.windowTruncatedByCap === true,
            source: run.windowSource || null,
            dataQuality: run.windowDataQuality || null,
            ...(run.windowCapReason ? { capReason: run.windowCapReason } : {}),
          }
        : null,
      deadlineAt: run.deadlineAt || null,
      error: run.error || null,
    }
  }

  /**
   * Exact completion time of the previous successful reflection, from its run
   * record (closedAt). The date-only lastCompletedDate stays the fallback.
   */
  reflectionLastSuccessAt(state) {
    const lastCompletedDate = state && state.lastCompletedDate ? String(state.lastCompletedDate) : ''
    const lastRunId = state && state.lastRunId ? String(state.lastRunId) : ''
    // Only a run the scheduler itself recorded as done is a success anchor; a
    // later failure keeps lastCompletedDate but must not lend its clock time.
    if (!lastRunId || !lastCompletedDate) return null
    if (String(state.lastStatus || '') !== 'done') return null
    try {
      const run = readReflectionRun(this.stateDir, lastRunId)
      if (!run || String(run.forDate || '') !== lastCompletedDate) return null
      if (run.status && run.status !== 'completed') return null
      return Number.isFinite(run.closedAt) ? run.closedAt : null
    } catch {
      return null
    }
  }

  /** Window for this run: since the last success, capped at two weeks. */
  reflectionWindowFor(at) {
    const state = readReflectionState(this.stateDir)
    return reflectionLookbackWindow({
      now: at,
      lastSuccessAt: this.reflectionLastSuccessAt(state),
      lastCompletedDate: state.lastCompletedDate || null,
    })
  }

  logReflectionWindow(window) {
    if (!window) return
    const span = new Date(window.start).toISOString() + ' → ' + new Date(window.end).toISOString()
    if (window.truncatedByCap) {
      this.log('info', 'reflection window truncated by the 2-week cap (' + span + ')')
    } else if (window.dataQuality) {
      this.log('warn', 'reflection window fell back to the 2-week cap (' + window.dataQuality + ', ' + span + ')')
    }
  }

  async reflectionCandidates(signal) {
    const items = await this.listSessions(signal)
    const ids = []
    for (const item of items) {
      if (!item || item.origin === 'subagent') continue
      const id = String(item.sessionId || '')
      if (id && !ids.includes(id)) ids.push(id)
    }
    return ids
  }

  /**
   * Pick the intake ticket that asked for this reflection. A turn may contain
   * several intakes; only a reflection-shaped or forDate-shaped one is bound.
   * Never fall back to "the only intake": it may belong to unrelated work.
   */
  reflectionIntakeCandidate(forDate) {
    if (!Number.isSafeInteger(this.currentRiaTurn)) return undefined
    const intakes = this.tickets.intakesForTurn(this.currentRiaTurn)
    if (!Array.isArray(intakes) || !intakes.length) return undefined
    const textOf = ticket => [ticket.goal, ticket.origin && ticket.origin.text, ticket.acceptance].filter(Boolean).join(' ')
    const reflectionLike = intakes.filter(ticket => /反思|反省|reflection/i.test(textOf(ticket)))
    if (reflectionLike.length) return reflectionLike[0]
    if (forDate) {
      const dateLike = intakes.filter(ticket => textOf(ticket).includes(forDate))
      if (dateLike.length) return dateLike[0]
    }
    return undefined
  }

  reflectionIntakeMatches(run, intake) {
    const text = [intake.goal, intake.origin && intake.origin.text, intake.acceptance].filter(Boolean).join(' ')
    if (/反思|反省|reflection/i.test(text)) return true
    return Boolean(run && run.forDate && text.includes(run.forDate))
  }

  reflectionStats(run) {
    const current = run && run.stats && typeof run.stats === 'object' ? run.stats : {}
    const number = value => Number.isFinite(value) && value >= 0 ? value : 0
    const stats = {
      compressedBytesRead: number(current.compressedBytesRead),
      decompressedBytesRead: number(current.decompressedBytesRead),
      readCalls: number(current.readCalls),
    }
    if (run && typeof run === 'object') run.stats = stats
    return stats
  }

  /**
   * Answer or block only the intake bound at begin. The binding is durable in
   * run.json, so a later finish cannot mistake another intake in the turn for
   * the reflection's own. Returns null when the run has no captured intake.
   */
  settleReflectionIntake(run, disposition) {
    const ticketId = run && run.intakeTicketId ? String(run.intakeTicketId) : ''
    if (!ticketId) return null
    const warnIntake = message => {
      if (run && run.runId) {
        run.intakeWarning = message
        try {
          writeReflectionRun(run, this.stateDir)
        } catch (error) {
          this.log('warn', 'could not persist reflection intake warning: ' + String(error && error.message ? error.message : error))
        }
      }
      return message
    }
    const intake = this.tickets.ticket(ticketId)
    if (!intake) {
      return { ticketId, status: 'missing', code: 'intake_missing', warning: warnIntake('未关闭工单 ' + ticketId + '：工单已不存在。') }
    }
    if (intake.status !== 'intake') {
      return { ticketId, status: intake.status }
    }
    if (!this.reflectionIntakeMatches(run, intake)) {
      return {
        ticketId,
        status: intake.status,
        code: 'intake_unrelated',
        warning: warnIntake('未关闭工单 ' + ticketId + '：它的目标与本次反思不相关。'),
      }
    }
    const resolved = this.tickets.resolveIntake(ticketId, disposition)
    if (!resolved.ok) {
      this.log('warn', 'could not settle reflection intake ' + ticketId + ': ' + resolved.code)
      return { ticketId, status: 'failed', code: resolved.code, message: resolved.message }
    }
    if (run && run.runId) {
      run.intakeDisposition = disposition.kind
      writeReflectionRun(run, this.stateDir)
    }
    return { ticketId, status: resolved.ticket ? resolved.ticket.status : 'done' }
  }

  reflectionAcceptedIntake(run) {
    return this.settleReflectionIntake(run, {
      kind: 'answered',
      summary: '定期反思已受理，报告完成后另行通知',
    })
  }

  reflectionFailureIntake(run) {
    return this.settleReflectionIntake(run, {
      kind: 'blocked',
      waitingOn: 'user',
      blockedReason: '反思失败：' + String(run && run.error ? run.error : '没有产出报告'),
      attention: {
        kind: 'reflection_failed',
        question: '反思失败了，要现在重试还是明天再说？',
        options: ['现在重试', '明天再说'],
      },
    })
  }

  updateReflectionState({ runId, forDate = null, status, error = null }: Record<string, any> = {}) {
    const id = String(runId || '')
    const normalized = status === 'completed' || status === 'done' ? 'done'
      : status === 'cancelled' ? 'cancelled'
        : status === 'failed' || status === 'aborted' || status === 'timed_out' || status === 'abandoned' ? 'failed'
          : status === 'partial' ? 'partial' : String(status || 'failed')
    const state = readReflectionState(this.stateDir)
    const same = state.lastRunId === id && state.lastStatus === normalized && state.activeRunId === null
    if (same && (normalized !== 'done' || !forDate || (state.lastCompletedDate && state.lastCompletedDate >= forDate))) return state
    if (state.activeRunId === id) state.activeRunId = null
    state.lastRunId = id
    state.lastStatus = normalized
    state.lastAttemptAt = now()
    if (normalized === 'done' && forDate && (!state.lastCompletedDate || forDate > state.lastCompletedDate)) state.lastCompletedDate = forDate
    state.phase = normalized === 'done' ? 'completed' : normalized === 'skipped' ? 'skipped' : 'failed'
    state.forDate = forDate || state.forDate || reflectionDate(now())
    state.dueAt = reflectionDueAt(this.store && typeof this.store.reflectionSettings === 'function' ? this.store.reflectionSettings() : null, state.forDate)
    state.lastError = error ? String(error) : null
    state.skipReason = normalized === 'skipped' ? (error ? String(error) : 'skipped') : null
    writeReflectionState(this.stateDir, state)
    return state
  }

  updateReflectionStateFromTicket(ticketId, status) {
    try {
      const meta = this.controller && this.controller.state ? this.controller.state.ticketMeta(ticketId) : null
      if (!meta || meta.mode !== 'reflection' || !isReflectionDate(meta.reflectionForDate)) return null
      const normalized = status === 'done' ? 'done' : status === 'cancelled' ? 'cancelled' : 'failed'
      const state = this.updateReflectionState({ runId: ticketId, forDate: meta.reflectionForDate, status: normalized })
      // Close the ticket-bound run and drop its tool bindings. The legacy
      // ria_reflect flow owns its own lifecycle and is unaffected.
      const run = this.reflectionRunById(ticketId)
      if (run) {
        if (!['completed', 'failed', 'cancelled', 'aborted'].includes(run.status)) {
          run.status = normalized === 'done' ? 'completed' : normalized
          run.closedAt = now()
          if (normalized !== 'done') run.error = 'reflection ticket ' + normalized
          try { writeReflectionRun(run, this.stateDir) } catch {}
        }
        for (const [sessionId, bound] of [...this.reflectionBindings]) {
          if (bound === run.runId) this.unbindReflectionSession(sessionId)
        }
        this.reflectionSeenRefs.delete(run.runId)
        this.reflectionActivity.delete(run.runId)
      }
      // Canonical is written only for done. Every other terminal state records
      // explicitly why nothing was written instead of silently skipping it.
      const latest = readReflectionState(this.stateDir)
      if (normalized === 'done') {
        if (latest.lastCanonicalSkip) {
          delete latest.lastCanonicalSkip
          writeReflectionState(this.stateDir, latest)
        }
      } else {
        latest.lastCanonicalSkip = {
          at: now(),
          status: normalized,
          ticketId,
          reason: 'reflection ticket reached ' + normalized + '; canonical report is written only when the run finishes done',
        }
        writeReflectionState(this.stateDir, latest)
        try {
          this.routerEvents.append({
            ts: Date.now(), event: 'reflection.canonical.skipped', ticketId, actor: 'host',
            payload: { status: normalized, reason: latest.lastCanonicalSkip.reason },
          })
        } catch {}
      }
      return state
    } catch { return null }
  }

  async endReflectionRun(run, status, error, busy = null) {
    if (!run) return undefined
    const at = now()
    run.status = status
    run.closedAt = at
    if (error) run.error = String(error)
    if (Array.isArray(run.attempts) && run.attempts.length) {
      const last = run.attempts[run.attempts.length - 1]
      last.outcome = status
      last.endedAt = at
      if (error) last.error = String(error)
      if (busy && busy.running === true) last.executorRunning = true
    }
    writeReflectionRun(run, this.stateDir)
    removeReflectionLock(this.stateDir, run.runId)
    this.updateReflectionState({ runId: run.runId, forDate: run.forDate, status, error })
    for (const [sessionId, bound] of [...this.reflectionBindings]) {
      if (bound === run.runId) this.unbindReflectionSession(sessionId)
    }
    this.reflectionSeenRefs.delete(run.runId)
    this.reflectionActivity.delete(run.runId)
    await this.closeReflectionWatch(run, status === 'cancelled' || status === 'aborted' ? 'cancelled' : 'failed', {
      reason: error || status,
    })
    return run
  }

  /**
   * Evaluate the active run. A live run stays locked. A run whose 20-minute
   * lock expired while its executor is idle and no report exists is abandoned so
   * the next begin can take over. An expired dispatched run with a still-running
   * executor becomes timed_out; an idle dispatched executor with no report becomes
   * failed. Nothing here starts a retry; begin decides that.
   */
  /**
   * A reflection ticket failed to dispatch. Clear the scheduler's active run so
   * the next begin can retry; keep the failure visible in reflections/state.json.
   */
  clearReflectionDispatchFailure(ticketId, message) {
    const id = String(ticketId || '')
    if (!id) return false
    const state = readReflectionState(this.stateDir)
    if (state.activeRunId !== id) return false
    state.activeRunId = null
    state.lastRunId = id
    state.lastStatus = 'failed'
    state.lastError = String(message || 'dispatch failed')
    state.phase = 'failed'
    state.forDate = state.forDate || reflectionDate(now())
    state.dueAt = reflectionDueAt(this.store && typeof this.store.reflectionSettings === 'function' ? this.store.reflectionSettings() : null, state.forDate)
    state.lastAttemptAt = now()
    writeReflectionState(this.stateDir, state)
    return true
  }

  async reflectionActive(signal = NEVER_ABORTED) {
    const state = readReflectionState(this.stateDir)
    const lock = readReflectionLock(this.stateDir)
    let run
    if (state.activeRunId) run = this.reflectionRunById(state.activeRunId)
    if (!run && lock) run = this.reflectionRunById(lock.runId)
    if (!run) {
      if (lock) {
        const started = Number(lock.startedAt) || 0
        if (started && now() < started + REFLECTION_LOCK_TTL_MS) return { run: null, lock, live: true, busy: { running: false, unknown: true, queued: 0 }, partial: false }
        removeReflectionLock(this.stateDir, null)
      }
      return { run: null, lock: null, live: false, busy: null, partial: false }
    }
    if (!['starting', 'running'].includes(run.status)) {
      if (lock && lock.runId === run.runId) removeReflectionLock(this.stateDir, run.runId)
      if (state.activeRunId === run.runId) {
        state.activeRunId = null
        writeReflectionState(this.stateDir, state)
      }
      return { run, lock, live: false, busy: null, partial: false }
    }
    const busy = run.executorSessionId
      ? await this.executorBusy(run.executorSessionId, signal)
      : { running: false, unknown: true, queued: 0 }
    const partial = existsSync(run.reportPartial)
    const deadline = Number(run.deadlineAt) || 0
    const at = now()
    const lockStarted = Number(lock && lock.runId === run.runId && lock.startedAt) || Number(run.createdAt) || 0
    if (!busy.running && !partial && lockStarted && at >= lockStarted + REFLECTION_LOCK_TTL_MS) {
      await this.endReflectionRun(run, 'abandoned', '反思运行锁已过期，executor 已空闲且没有产出报告', busy)
      return { run, lock, live: false, busy, partial, ended: 'abandoned' }
    }
    if (run.dispatchedAt && deadline > 0 && at >= deadline) {
      if (busy.running) {
        await this.endReflectionRun(run, 'timed_out', '反思 executor 超过 15 分钟仍在运行', busy)
        return { run, lock, live: false, busy, partial, ended: 'timed_out' }
      }
      if (partial) return { run, lock, live: true, busy, partial }
      if (busy.unknown) {
        const started = Number(lock && lock.startedAt) || 0
        if (!started || at < started + REFLECTION_LOCK_TTL_MS) return { run, lock, live: true, busy, partial }
      }
      await this.endReflectionRun(run, 'failed', '反思 executor 在截止时间前没有产出报告', busy)
      return { run, lock, live: false, busy, partial, ended: 'failed' }
    }
    return { run, lock, live: true, busy, partial }
  }

  reflectionSettingsView() {
    return {
      ...this.store.reflectionSettings(),
      implemented: true,
      scheduleAvailable: Boolean(this.schedule),
    }
  }

  /** Chat durable memory text, sourced from SQLite cognition_entries (user:preference / user:agreement). */
  chatMemoryText() {
    const cognition = this.controller && this.controller.cognition
    if (!cognition || typeof cognition.chatDigest !== 'function') return ''
    try {
      const digest = cognition.chatDigest()
      const raw = String(digest && digest.text ? digest.text : '').trim()
      if (!raw) return ''
      // Strip the one-line prompt header so stats count actual "- [cog_N] ..." entries.
      return raw.split('\n').filter(line => line.startsWith('- ')).join('\n')
    } catch {
      return ''
    }
  }

  settingsPayload() {
    const settings = this.store.settings()
    settings.style = { ...settings.style, effectiveText: voicePrompt(settings.style) }
    settings.reflectionStatus = this.reflectionStatusSummary()
    return settings
  }

  reflectionScheduleView() {
    const state = readReflectionState(this.stateDir)
    return {
      id: state.scheduleId || null,
      available: Boolean(this.schedule),
      error: this.reflectionScheduleError || null,
    }
  }

  reflectionStatusSummary() {
    const state = readReflectionState(this.stateDir)
    const settings = this.store.reflectionSettings()
    const today = reflectionDate(now())
    const dueAt = reflectionDueAt(settings, today)
    const lock = readReflectionLock(this.stateDir)
    let runId = state.activeRunId || (lock && lock.runId) || null
    // Manual runs use the reflection ticket id as the durable handle. Hide it
    // once the ticket is terminal rather than reporting a zombie activeRunId.
    if (runId && !this.reflections.get(runId)) {
      const ticket = this.tickets.ticket(runId)
      if (!ticket || ['done', 'failed', 'cancelled'].includes(ticket.status)) runId = null
    }
    const run = runId ? this.reflectionRunById(runId) : null
    // Derive from the durable anchors, never from a persisted phase: a stale
    // "running" left behind by an older build must not survive.
    const view = deriveReflectionPhase({ ...state, phase: null }, {
      forDate: today,
      today,
      dueAt,
      nowMs: now(),
      enabled: settings.enabled !== false,
      activeRunId: runId,
    })
    const phase = view.phase
    const displayForDate = phase === 'running' || phase === 'starting' ? (state.forDate || today) : today
    const attempts = displayForDate === today ? (Number.isInteger(state.attempts) ? state.attempts : 0) : 0
    const statusText = '今天 ' + today + ' ' + settings.time + ' 应跑；当前 ' + phase +
      '；runId=' + (runId || '—') + '；第 ' + attempts + ' 次尝试' +
      (view.skipReason ? '；跳过原因：' + view.skipReason : '') +
      (state.lastError ? '；最近错误：' + state.lastError : '')
    return {
      lastCompletedDate: state.lastCompletedDate || null,
      lastStatus: state.lastStatus || null,
      lastError: state.lastError || null,
      activeRunId: runId,
      phase,
      forDate: displayForDate,
      dueAt: displayForDate === today ? dueAt : reflectionDueAt(settings, displayForDate),
      attempts,
      skipReason: view.skipReason || null,
      statusText,
      executorSessionId: run && run.executorSessionId ? run.executorSessionId : (lock && lock.runId === runId ? lock.executorSessionId || null : null),
      scheduleId: state.scheduleId || null,
      enabled: this.store.reflectionSettings().enabled,
      scheduleAvailable: Boolean(this.schedule),
      scheduleError: this.reflectionScheduleError || null,
    }
  }

  /** Start a manual reflection without asking Chat to run ria_reflect.
   * A reflection ticket is the durable run handle; activeRunId points at it
   * until the ticket reaches a terminal state. */
  /**
   * Host-side canonical write for a reflection ticket that finished done.
   * Reflection executors cannot write reflections/<date>.md (EROFS); they return
   * their report through the normal executor report, and this method materializes
   * it. Never overwrites a different canonical report: it writes the executor copy
   * beside it instead.
   */
  writeReflectionCanonicalFromTicket(ticketId, report: Record<string, any> = {}, { ioWrite = writeAtomic, force }: Record<string, any> = {}) {
    const meta = this.controller && this.controller.state ? this.controller.state.ticketMeta(ticketId) : null
    if (!meta || meta.mode !== 'reflection' || !isReflectionDate(meta.reflectionForDate)) return { skipped: true, reason: 'not_reflection' }
    const effectiveForce = force !== undefined ? Boolean(force) : Boolean(meta.reflectionForce)
    const forDate = meta.reflectionForDate
    const run = this.reflectionRunById ? this.reflectionRunById(ticketId) : null
    let sourcePath = null
    let content = null
    if (run && run.reportFinal && existsSync(run.reportFinal)) {
      sourcePath = run.reportFinal
      content = readFileSync(sourcePath)
    } else if (run && run.reportPartial && existsSync(run.reportPartial)) {
      // Ticket-bound runs never call the legacy finish step, so the executor's
      // draft is the only report on disk.
      sourcePath = run.reportPartial
      content = readFileSync(sourcePath)
    } else if (typeof report.raw === 'string' && report.raw.trim()) {
      content = Buffer.from(report.raw)
    } else {
      const summary = String(report.summary || '').trim()
      const evidence = Array.isArray(report.evidence) ? report.evidence.map(item => String(item).trim()).filter(Boolean) : []
      if (!summary && !evidence.length) return { skipped: true, reason: 'empty_report' }
      content = Buffer.from([summary, ...evidence.map(item => '- ' + item)].filter(Boolean).join('\n\n') + '\n')
    }
    if (run && sourcePath) {
      const finishedAt = Number.isFinite(run.closedAt) ? run.closedAt : now()
      const durationMs = Number.isFinite(run.createdAt) ? Math.max(0, finishedAt - run.createdAt) : 0
      const stats = {
        compressedBytesRead: Number(run.stats && run.stats.compressedBytesRead) || 0,
        decompressedBytesRead: Number(run.stats && run.stats.decompressedBytesRead) || 0,
        durationMs,
      }
      content = Buffer.from(applyReflectionReportStats(content.toString('utf8'), stats), 'utf8')
    }
    const sourceSha256 = createHash('sha256').update(content).digest('hex')
    const dir = join(this.stateDir, 'reflections')
    ensureDir(dir)
    const target = join(dir, forDate + '.md')
    const executorCopy = join(dir, forDate + '.executor.md')
    const sameFile = path => {
      try { return existsSync(path) && readFileSync(path).equals(content) } catch { return false }
    }
    if (existsSync(target)) {
      if (sameFile(target)) return { skipped: true, path: target, reason: 'same_content', bytes: content.length, sourceSha256 }
      // Different content for the same day. Without force this is a refusal,
      // never an overwrite. A forced rerun publishes the next numbered copy.
      if (!sourcePath) {
        ioWrite(executorCopy, content)
        return { skipped: false, path: target, executorPath: executorCopy, reason: 'different_content', bytes: content.length, sourceSha256 }
      }
      if (!effectiveForce) {
        return { skipped: true, path: target, reason: 'already_completed', bytes: content.length, sourceSha256 }
      }
    }
    let writtenPath = null
    const candidates = [target]
    if (sourcePath && existsSync(target)) {
      for (let index = 2; index < 100; index += 1) candidates.push(join(dir, forDate + '.r' + index + '.md'))
    }
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        if (sameFile(candidate)) return { skipped: true, path: candidate, reason: 'same_content', bytes: content.length, sourceSha256 }
        continue
      }
      try {
        if (ioWrite === writeAtomic) writeAtomicNew(candidate, content)
        else ioWrite(candidate, content)
        writtenPath = candidate
        break
      } catch (error) {
        // A concurrent publish won the race: try the next numbered target.
        if (error && (error.code === 'EEXIST' || error.code === 'ENOTEMPTY')) continue
        const code = String(error && error.code ? error.code : 'WRITE_FAILED')
        const markerDir = join(dir, 'runs', String(ticketId || 'unknown'))
        ensureDir(markerDir)
        const markerPath = join(markerDir, 'canonical-write-failed.json')
        try { ioWrite(markerPath, JSON.stringify({ code, sourcePath, sourceSha256, at: new Date().toISOString() }, null, 2) + '\n') } catch { /* marker best effort */ }
        try { this.routerEvents.append({ ts: Date.now(), event: 'reflection.canonical.failed', ticketId, actor: 'host', payload: { code, sourcePath, sourceSha256, markerPath } }) } catch {}
        return { skipped: false, ok: false, path: candidate, markerPath, reason: 'write_failed', code, sourcePath, sourceSha256, bytes: content.length }
      }
    }
    if (!writtenPath) {
      const error = Object.assign(new Error('could not allocate a unique reflection report path'), { code: 'report_path_exists' })
      throw error
    }
    try {
      // Normal-path reports no longer get a duplicate .executor.md; the
      // canonical report is the only durable copy. The conflict fallback above
      // still preserves a differing draft that has no canonical target.
      return { skipped: false, path: writtenPath, ...(sourcePath ? { sourcePath } : {}), reason: 'written', bytes: content.length, sourceSha256 }
    } catch (error) {
      const code = String(error && error.code ? error.code : 'WRITE_FAILED')
      // Failure metadata is isolated under runs/<runId>; never touch the
      // canonical report path or its numbered copies.
      const markerDir = join(dir, 'runs', String(ticketId || 'unknown'))
      ensureDir(markerDir)
      const markerPath = join(markerDir, 'canonical-write-failed.json')
      try {
        ioWrite(markerPath, JSON.stringify({ code, sourcePath, sourceSha256, writtenPath, at: new Date().toISOString() }, null, 2) + '\n')
      } catch { /* marker is best effort */ }
      try {
        this.routerEvents.append({ ts: Date.now(), event: 'reflection.canonical.failed', ticketId, actor: 'host', payload: { code, sourcePath, sourceSha256, markerPath } })
      } catch {}
      return { skipped: false, ok: false, path: writtenPath, markerPath, reason: 'write_failed', code, sourcePath, sourceSha256, bytes: content.length }
    }
  }

  recordReflectionAlreadyActive(runId, forDate, source) {
    const id = asString(runId)
    if (!id) return
    try {
      this.routerEvents.append({
        ts: Date.now(), event: 'reflection.run.already_active', ticketId: id, actor: 'host',
        payload: { runId: id, forDate: forDate || null, source: source || 'unknown' },
      })
    } catch { /* audit must not change the trigger result */ }
  }

  async startReflectionRun({ forDate, force = false, trigger = 'manual', source = '' }: Record<string, any> = {}) {
    // In-process single-flight gate: turn/start (reflectionDueCheck) and
    // user/message (maybeTriggerScheduledReflection) fire back-to-back on the
    // same tick; without serialization both pass the activeRunId check before
    // requestTicket finishes and create duplicate reflection tickets.
    if (this._startingReflectionRun) {
      return await this._startingReflectionRun
    }
    const run = this._startReflectionRunUnlocked({ forDate, force, trigger, source })
    this._startingReflectionRun = run
    try {
      return await run
    } finally {
      if (this._startingReflectionRun === run) this._startingReflectionRun = null
    }
  }

  async _startReflectionRunUnlocked({ forDate, force = false, trigger = 'manual', source = '' }: Record<string, any> = {}) {
    const date = asString(forDate) || reflectionDate(now())
    if (!isReflectionDate(date)) return { ok: false, code: 'invalid_forDate', message: 'forDate must be YYYY-MM-DD' }
    const resolvedTrigger = trigger === 'schedule' || trigger === 'catchup' ? trigger : 'manual'
    const resolvedSource = asString(source) || (resolvedTrigger === 'manual' ? 'reflection-api' : 'reflection-' + resolvedTrigger)
    if (!this.controller || typeof this.controller.requestTicket !== 'function') {
      return { ok: false, code: 'reflection_unavailable', message: 'reflection tickets require the state controller' }
    }
    // One active run globally. A second trigger returns the existing run
    // handle instead of creating another ticket/run.
    const existingState = readReflectionState(this.stateDir)
    if (!force && (resolvedTrigger === 'schedule' || resolvedTrigger === 'catchup') && existingState.lastCompletedDate && existingState.lastCompletedDate >= date) {
      return { ok: true, queued: false, skipped: 'completed', forDate: date,
        runId: existingState.lastRunId || null, lastCompletedDate: existingState.lastCompletedDate }
    }
    const activeRunId = asString(existingState.activeRunId)
    if (activeRunId) {
      const activeTicket = this.tickets.ticket(activeRunId)
      if (activeTicket && !['done', 'failed', 'cancelled'].includes(activeTicket.status)) {
        this.recordReflectionAlreadyActive(activeRunId, date, 'startReflectionRun')
        return { queued: false, already_running: true, alreadyActive: true, ok: true, forDate: date,
          runId: activeRunId, reflectionTicketId: activeRunId, status: activeTicket.status }
      }
      // Stale active pointer: clear it, then fall through to the same-date scan.
      existingState.activeRunId = null
      writeReflectionState(this.stateDir, existingState)
    }
    for (const ticket of this.tickets.tickets()) {
      if (!ticket || ['done', 'failed', 'cancelled'].includes(ticket.status)) continue
      const meta = this.controller.state.ticketMeta(ticket.ticketId)
      if (meta && meta.mode === 'reflection' && meta.reflectionForDate === date) {
        this.recordReflectionAlreadyActive(ticket.ticketId, date, 'startReflectionRun')
        return { queued: false, already_running: true, alreadyActive: true, ok: true, forDate: date,
          runId: ticket.ticketId, reflectionTicketId: ticket.ticketId, status: ticket.status }
      }
    }
    const recordStartFailure = errorMessage => {
      if (resolvedTrigger !== 'schedule' && resolvedTrigger !== 'catchup') return
      try {
        const failedState = readReflectionState(this.stateDir)
        const nextAttempts = failedState.forDate === date ? Math.max(1, Number(failedState.attempts) || 0) + 1 : 1
        failedState.forDate = date
        failedState.dueAt = reflectionDueAt(this.store.reflectionSettings(), date)
        failedState.attempts = nextAttempts
        failedState.lastAttemptAt = now()
        failedState.lastStatus = 'failed'
        failedState.phase = 'failed'
        failedState.lastError = String(errorMessage || 'reflection_start_failed')
        writeReflectionState(this.stateDir, failedState)
      } catch { /* best effort */ }
    }
    const sourceLabel = resolvedTrigger === 'schedule' ? '定时调度' : (resolvedTrigger === 'catchup' ? '启动补跑' : (resolvedSource === 'chat' ? 'Chat 发起' : '手动 API'))
    const ticketTrigger = resolvedTrigger === 'manual' ? 'manual' : 'schedule'
    const goal = '反思 ' + date + '：读取最近的会话与工单，产出反思报告与认知提案。来源：' + sourceLabel + '。'
    let result
    try {
      result = await this.controller.requestTicket({
        goal, acceptance: '通过 ria_reflect_report 提交 ' + date + ' 反思报告草稿，由宿主写入最终报告（无需提权或直接写文件）', source: resolvedSource,
        reflectionForDate: date, reflectionTrigger: ticketTrigger,
      }, { agent: { id: resolvedSource } }, { mode: 'reflection' })
    } catch (error) {
      const msg = String(error && error.message ? error.message : error)
      recordStartFailure(msg)
      return { ok: false, code: 'reflection_start_failed', message: msg }
    }
    if (!result || result.ok !== true || !result.ticketId) {
      const msg = result && result.message ? result.message : 'reflection ticket was not created'
      recordStartFailure(msg)
      return { ok: false, code: result && result.code ? result.code : 'reflection_start_failed',
        message: msg,
        reflectionTicketId: result && result.ticketId ? result.ticketId : null }
    }
    if (result.outcome === 'blocked' || result.status === 'blocked') {
      // The ticket was created but parked before an Executor started. It must
      // not occupy activeRunId or be reported as queued/running.
      const msg = result.message || 'reflection dispatch blocked before execution'
      recordStartFailure(msg)
      return { ok: false, created: true, outcome: 'blocked', code: result.code || 'reflection_dispatch_blocked',
        message: msg, ticketId: result.ticketId, reflectionTicketId: result.ticketId }
    }
    this.controller.state.setTicketMeta(result.ticketId, { reflectionForDate: date, reflectionTrigger: ticketTrigger, ...(force ? { reflectionForce: true } : {}) })
    // The reflection ticket may have already reached a terminal state before
    // requestTicket resolved (e.g. fast synchronous test or immediate abort).
    // Never overwrite a finished run back to active/running.
    const latestTicket = this.tickets.ticket(result.ticketId)
    if (latestTicket && ['done', 'failed', 'cancelled'].includes(latestTicket.status)) {
      return { ok: true, queued: false, created: true, outcome: latestTicket.status, forDate: date, trigger: resolvedTrigger,
        runId: result.ticketId, reflectionTicketId: result.ticketId, status: latestTicket.status }
    }
    const state = readReflectionState(this.stateDir)
    const nextAttempts = state.forDate === date ? Math.max(1, Number(state.attempts) || 0) + 1 : 1
    state.activeRunId = result.ticketId
    state.lastRunId = result.ticketId
    state.lastStatus = 'running'
    state.phase = 'running'
    state.forDate = date
    state.dueAt = reflectionDueAt(this.store.reflectionSettings(), date)
    state.attempts = nextAttempts
    state.skipReason = null
    state.lastAttemptAt = now()
    state.lastError = null
    writeReflectionState(this.stateDir, state)
    return { ok: true, queued: true, forDate: date, trigger: resolvedTrigger, runId: result.ticketId,
      reflectionTicketId: result.ticketId, status: result.status || 'open' }
  }

  /**
   * The single construction site for a bound reflection dispatch. The manual
   * API (POST /reflection/run), the schedule prompt and every other reflection
   * ticket reach it through Controller.dispatchTicketReserved, so a reflection
   * Executor can never be dispatched without its instruction, its runId/forDate
   * and its eight read-only ria_reflect_* tools.
   *
   * The run is bound to the ticket id (runId === ticketId) so terminal
   * accounting and the canonical write find it without a second registry.
   */
  async boundReflectionDispatch(ticketId, executorSessionId) {
    const id = asString(ticketId)
    const sessionId = String(executorSessionId || '')
    if (!id || !sessionId) throw new Error('ticketId and executorSessionId are required')
    const meta = this.controller && this.controller.state ? this.controller.state.ticketMeta(id) : null
    if (!meta || meta.mode !== 'reflection') throw new Error('ticket ' + id + ' is not a reflection ticket')
    const at = now()
    const forDate = isReflectionDate(meta.reflectionForDate) ? meta.reflectionForDate : reflectionDate(at)
    const trigger = meta.reflectionTrigger === 'schedule' ? 'schedule' : 'manual'
    const ticket = this.tickets && typeof this.tickets.ticket === 'function' ? this.tickets.ticket(id) : null
    const attempt = ticket && ticket.attempt && Number.isSafeInteger(ticket.attempt.count) && ticket.attempt.count > 0
      ? ticket.attempt.count : 1
    let candidates = []
    try { candidates = await this.reflectionCandidates(undefined) } catch { candidates = [] }
    const window = this.reflectionWindowFor(at)
    this.logReflectionWindow(window)
    const run = makeReflectionRun({
      runId: id,
      forDate,
      ordinal: 1,
      trigger,
      attempt,
      windowStart: window.start,
      windowEnd: window.end,
      windowTruncatedByCap: window.truncatedByCap,
      windowCapReason: window.capReason || null,
      windowSource: window.source,
      windowDataQuality: window.dataQuality || null,
      createdAt: at,
      candidates,
      executorSessionId: sessionId,
      status: 'running',
    }, { stateDir: this.stateDir, now: () => at })
    // Ticket-bound runs never call the legacy finish step: keep reportFinal
    // private so writeReflectionCanonicalFromTicket reads the executor draft.
    run.reportFinal = join(dirname(run.reportPartial), 'report.final.md')
    this.reflections.set(run.runId, run)
    writeReflectionRun(run, this.stateDir)
    this.reflectionBindings.set(sessionId, run.runId)
    const resolved = await this.resolve(sessionId)
    if (!resolved || resolved.error || !resolved.agent) {
      this.abortTicketReflectionRun(id, 'reflection executor session could not be resolved')
      throw new Error('reflection executor session could not be resolved: ' + sessionId)
    }
    this.installReflectionTools(resolved.agent, run.runId, { restrict: false })
    if (!meta.reflectionForDate) {
      this.controller.state.setTicketMeta(id, { reflectionForDate: forDate, reflectionTrigger: trigger })
    }
    const state = readReflectionState(this.stateDir)
    const sameDay = state.forDate === forDate
    state.activeRunId = run.runId
    state.lastRunId = run.runId
    state.lastStatus = 'running'
    state.phase = 'running'
    state.forDate = forDate
    state.dueAt = reflectionDueAt(this.store.reflectionSettings(), forDate)
    state.attempts = sameDay ? Math.max(1, Number(state.attempts) || 0) : 1
    state.skipReason = null
    state.lastAttemptAt = at
    state.lastError = null
    writeReflectionState(this.stateDir, state)
    return reflectionInstruction(run)
      + '\n\n[工单绑定]\n'
      + 'ticketId: ' + id + '\n'
      + 'forDate: ' + forDate + '\n'
      + '先用 ria_reflect_report 写完整报告草稿（含「Sage 质量检查」小节），再用 ria_executor_report(ticketId="' + id + '", status="done", summary=<完整 markdown 报告>, evidence=[...]) 报完成；canonical 由宿主从草稿写入。无法完成时用 status="blocked" 说明原因。'
  }

  /** Undo a ticket-bound dispatch that failed before the executor ran. */
  abortTicketReflectionRun(ticketId, reason) {
    const run = this.reflectionRunById(ticketId)
    if (run) {
      if (!['completed', 'failed', 'cancelled', 'aborted'].includes(run.status)) {
        run.status = 'failed'
        run.closedAt = now()
        run.error = String(reason || 'dispatch failed')
        try { writeReflectionRun(run, this.stateDir) } catch {}
      }
      for (const [sessionId, bound] of [...this.reflectionBindings]) {
        if (bound === run.runId) this.unbindReflectionSession(sessionId)
      }
      this.reflectionSeenRefs.delete(run.runId)
      this.reflectionActivity.delete(run.runId)
    }
    try { this.clearReflectionDispatchFailure(ticketId, reason) } catch {}
  }

  async reflectionScheduleItems() {
    if (!this.schedule) return []
    const page = await this.schedule.list({ limit: 500 })
    if (!page || !Array.isArray(page.items)) throw new Error('schedule list returned no items')
    return page.items
  }

  async ensureReflectionSchedule(reason = 'settings') {
    // Serialize enable/disable syncs for this profile: a slow earlier request
    // must not finish after a newer settings change and overwrite its intent.
    const previous = this._reflectionScheduleQueue || Promise.resolve()
    const current = previous.catch(() => {}).then(() => this._ensureReflectionScheduleUnlocked(reason))
    this._reflectionScheduleQueue = current
    try {
      return await current
    } finally {
      if (this._reflectionScheduleQueue === current) this._reflectionScheduleQueue = null
    }
  }

  async _ensureReflectionScheduleUnlocked(reason = 'settings') {
    const settings = this.store.reflectionSettings()
    if (!settings.enabled) return { ok: true, disabled: true }
    if (!this.schedule) {
      this.reflectionScheduleError = '宿主没有 schedule 服务，无法创建自动反思计划；设置已保存。'
      return { ok: false, code: 'schedule_unavailable', message: this.reflectionScheduleError }
    }
    try {
      const info = await this.ensure()
      const sessionId = info.sessionId
      const spec = buildReflectionScheduleSpec(settings, REFLECTION_SCHEDULE_PROMPT, now())
      const timing = spec.timing
      const target = { kind: 'session', sessionId }
      const items = await this.reflectionScheduleItems()
      const mine = items.filter(item => item && item.title === REFLECTION_SCHEDULE_TITLE)
      const state = readReflectionState(this.stateDir)
      let chosen = state.scheduleId ? mine.find(item => item.id === state.scheduleId) : undefined
      if (!chosen && mine.length) chosen = mine[0]
      for (const item of mine) {
        if (chosen && item.id === chosen.id) continue
        try {
          await this.schedule.edit({ id: item.id, action: 'delete' })
        } catch (error) {
          this.log('warn', 'could not delete a duplicate reflection schedule: ' + String(error && error.message ? error.message : error))
        }
      }
      // Prompt AND timing both decide: an unchanged prompt must never hide a
      // cadence/time/weekday change, which is what left the stored RRULE at the
      // old time and stopped the timer from firing.
      const decision = decideReflectionScheduleSync({
        item: chosen || null,
        spec,
        state,
        settingsChangedAt: state.settingsUpdatedAt,
        at: now(),
      })
      if (chosen && decision.action === 'skip-user-override') {
        // The stored entry was changed after the settings (a human edit or a
        // manual pause), so settings must not overwrite it.
        this.reflectionScheduleError = null
        this.log('info', 'reflection schedule kept (user override: ' + (decision.fields.join(',') || 'timing') + '): ' + chosen.id)
        return { ok: true, scheduleId: chosen.id, unchanged: true, skipped: 'user-override', changedFields: decision.fields }
      }
      if (chosen && decision.action === 'none') {
        // Prompt and timing already current. Avoid edit() because it bumps
        // updatedAt even when every persisted field is unchanged.
        const scheduleId = chosen.id
        if (state.scheduleId !== scheduleId) {
          const latest = readReflectionState(this.stateDir)
          if (latest.scheduleId !== scheduleId) {
            latest.scheduleId = scheduleId
            writeReflectionState(this.stateDir, latest)
          }
        }
        this.reflectionScheduleError = null
        this.log('info', 'reflection schedule unchanged (' + reason + '): ' + scheduleId)
        return { ok: true, scheduleId, unchanged: true, created: false }
      }
      let entry
      if (chosen) {
        const fields = Array.isArray(decision.fields) ? decision.fields : []
        const onlyActive = fields.length > 0 && fields.every(field => field === 'active')
        // Re-enabling a paused plan must not rewrite RRULE/prompt: only the
        // activation changed, and a needless edit bumps updatedAt over a human
        // override. Timing/prompt changes still send their full patch.
        const patch = onlyActive
          ? { active: true }
          : {
            title: spec.title,
            prompt: spec.prompt,
            timing: spec.timing,
            target,
            active: true,
          }
        entry = await this.schedule.edit({ id: chosen.id, action: 'update', patch })
      } else {
        entry = await this.schedule.create({
          title: spec.title,
          prompt: spec.prompt,
          timing: spec.timing,
          target,
          active: true,
        })
      }
      if (entry && entry.code) throw new Error(entry.code)
      const scheduleId = entry && entry.id ? entry.id : (chosen && chosen.id)
      if (!scheduleId) throw new Error('schedule service returned no id')
      {
        // Re-read before writing: a reflection may finish while we edit the
        // schedule, and the stale copy would roll back lastCompletedDate.
        const latest = readReflectionState(this.stateDir)
        if (latest.scheduleId !== scheduleId) latest.scheduleId = scheduleId
        // Remember when we last wrote the entry, so a later manual edit wins.
        latest.scheduleSyncedAt = now()
        writeReflectionState(this.stateDir, latest)
      }
      this.reflectionScheduleError = null
      this.log('info', 'reflection schedule ' + (chosen ? 'updated' : 'created') + ' (' + reason + '): ' + scheduleId)
      return { ok: true, scheduleId, created: !chosen }
    } catch (error) {
      this.reflectionScheduleError = '无法维护自动反思计划：' + String(error && error.message ? error.message : error)
      this.log('warn', this.reflectionScheduleError)
      return { ok: false, code: 'schedule_failed', message: this.reflectionScheduleError }
    }
  }

  async disableReflectionSchedule() {
    const state = readReflectionState(this.stateDir)
    if (!state.scheduleId) {
      this.reflectionScheduleError = null
      return { ok: true, disabled: true }
    }
    if (!this.schedule) {
      this.reflectionScheduleError = '宿主没有 schedule 服务，无法暂停自动反思计划。'
      return { ok: false, code: 'schedule_unavailable', message: this.reflectionScheduleError }
    }
    try {
      const entry = await this.schedule.edit({ id: state.scheduleId, action: 'update', patch: { active: false } })
      if (entry && entry.code === 'schedule_not_found') {
        const latest = readReflectionState(this.stateDir)
        latest.scheduleId = null
        writeReflectionState(this.stateDir, latest)
        this.reflectionScheduleError = null
        return { ok: true, missing: true }
      }
      if (entry && entry.code) throw new Error(entry.code)
      {
        const latest = readReflectionState(this.stateDir)
        latest.scheduleSyncedAt = now()
        writeReflectionState(this.stateDir, latest)
      }
      this.reflectionScheduleError = null
      return { ok: true, scheduleId: state.scheduleId }
    } catch (error) {
      this.reflectionScheduleError = '无法暂停自动反思计划：' + String(error && error.message ? error.message : error)
      this.log('warn', this.reflectionScheduleError)
      return { ok: false, code: 'schedule_failed', message: this.reflectionScheduleError }
    }
  }

  /**
   * Save reflection settings and make the schedule follow them. A host schedule
   * failure rolls enabled back to false; a missing schedule service keeps the
   * settings and reports why the schedule could not be maintained.
   */
  async applyReflectionSettings(patch) {
    const previous = this.store.reflectionSettings()
    const next = normalizeReflectionSettings({ ...previous, ...(patch || {}) })
    // Who changed last: a real change to the reflection settings is stamped here
    // so ensureReflectionSchedule may override the stored entry, while a later
    // manual schedule edit keeps working.
    if (JSON.stringify(previous) !== JSON.stringify(next)) {
      const current = readReflectionState(this.stateDir)
      current.settingsUpdatedAt = Date.now()
      writeReflectionState(this.stateDir, current)
    }
    this.store.setSettings({ reflection: next })
    let warning
    if (next.enabled) {
      const result = await this.ensureReflectionSchedule('settings')
      if (!result.ok) {
        if (result.code === 'schedule_unavailable') {
          warning = result.message
        } else {
          this.store.setSettings({ reflection: { ...next, enabled: false } })
          return { ok: false, error: result.message, settings: this.settingsPayload() }
        }
      }
    } else {
      const result = await this.disableReflectionSchedule()
      if (!result.ok) warning = result.message
    }
    return { ok: true, settings: this.settingsPayload(), ...(warning ? { warning } : {}) }
  }

  /**
   * Startup sync: keep the host schedule entry aligned with settings.
   * No automatic cross-day catch-up is created: if a past reflection was missed
   * or failed, the user can ask Chat (or click the UI) to run it explicitly.
   */
  async reflectionStartupCheck() {
    const settings = this.store.reflectionSettings()
    const state = readReflectionState(this.stateDir)
    if (!settings.enabled) {
      if (state.scheduleId && this.schedule) await this.disableReflectionSchedule()
      return
    }
    if (this.schedule) {
      const ensured = await this.ensureReflectionSchedule('startup')
      if (!ensured.ok && ensured.code !== 'schedule_unavailable') this.log('warn', ensured.message)
    }
  }

  /**
   * B-fallback: if today's scheduled reflection time has arrived (`at >= today's
   * occurrence`) and today has neither completed nor been attempted yet, start
   * today's reflection directly. Never backfills previous days and never
   * auto-retries a failed run; manual catch-up is triggered by the user via Chat.
   */
  async reflectionDueCheck(reason = 'turn', at = now()) {
    const settings = this.store.reflectionSettings()
    const state = readReflectionState(this.stateDir)
    const today = reflectionDate(at)
    const occurrence = previousReflectionOccurrence(settings, at)
    const occurrenceDate = Number.isFinite(occurrence) ? reflectionDate(occurrence) : null
    // Only today's own due occurrence may auto-trigger. If today's scheduled
    // time has not arrived yet (occurrenceDate < today), wait until it arrives.
    const forDate = occurrenceDate === today ? today : null
    const finish = result => {
      const value = result && typeof result === 'object' ? result : {}
      const label = value.ok === false ? 'failed'
        : value.skipped ? 'skipped:' + String(value.skipped) : 'started'
      try {
        this.routerEvent({
          event: 'reflection.auto_check',
          ticketId: value.runId ? String(value.runId) : null,
          sessionId: '', actor: 'router', reason,
          payload: {
            forDate,
            today,
            occurrenceDate,
            reason,
            result: label,
            ok: Boolean(value.ok),
            skipped: value.skipped ? String(value.skipped) : null,
            code: value.code ? String(value.code) : null,
            activeRunId: state.activeRunId || null,
            stateForDate: state.forDate || null,
            attempts: Number(state.attempts) || 0,
            at: now(),
          },
        })
      } catch { /* observability must never change the trigger result */ }
      return value
    }
    if (!settings.enabled) return finish({ ok: true, skipped: 'disabled' })
    if (!Number.isFinite(occurrence)) return finish({ ok: true, skipped: 'no_occurrence' })
    if (occurrenceDate !== today) return finish({ ok: true, skipped: 'not_due_today' })
    if (state.lastCompletedDate && state.lastCompletedDate >= forDate) return finish({ ok: true, skipped: 'completed' })
    if (state.activeRunId) return finish({ ok: true, skipped: 'active', runId: state.activeRunId })
    const result = await this.startReflectionRun({ forDate, trigger: 'schedule', source: 'reflection-due-' + reason })
    return finish(result)
  }

  async toolReflectStatus(signal) {
    const active = await this.reflectionActive(signal)
    const state = readReflectionState(this.stateDir)
    let run = active && active.run ? active.run : null
    if (!run && state.lastRunId) run = this.reflectionRunById(state.lastRunId)
    return {
      ok: true,
      state,
      status: this.reflectionStatusSummary(),
      run: this.reflectionRunSummary(run),
      lock: active && active.lock ? active.lock : null,
      schedule: this.reflectionScheduleView(),
      settings: this.reflectionSettingsView(),
    }
  }

  async toolReflectBegin(args, signal) {
    const at = now()
    const forDate = asString(args.forDate) || reflectionDate(at)
    if (!isReflectionDate(forDate)) return this.reflectionInvalid('forDate must be YYYY-MM-DD')
    const trigger = asString(args.trigger) || 'manual'
    if (!['manual', 'schedule'].includes(trigger)) return this.reflectionInvalid('trigger must be manual or schedule')
    const force = args.force === true
    const intakeCandidate = this.reflectionIntakeCandidate(forDate)
    const intakeShell = { forDate, intakeTicketId: intakeCandidate ? intakeCandidate.ticketId : null }
    let state = readReflectionState(this.stateDir)

    if (!force && state.lastCompletedDate && state.lastCompletedDate >= forDate) {
      const intake = this.reflectionAcceptedIntake(intakeShell)
      return {
        ok: true,
        locked: false,
        skipped: 'completed',
        forDate,
        runId: state.lastRunId,
        lastCompletedDate: state.lastCompletedDate,
        intake,
      }
    }

    const active = await this.reflectionActive(signal)
    if (active.live) {
      const intake = this.reflectionAcceptedIntake(active.run || intakeShell)
      return {
        ok: true,
        locked: true,
        forDate,
        runId: active.run ? active.run.runId : (active.lock && active.lock.runId) || null,
        activeRun: this.reflectionRunSummary(active.run),
        intake,
      }
    }

    state = readReflectionState(this.stateDir)
    const blockedStatus = ['failed', 'timed_out', 'cancelled', 'partial'].includes(state.lastStatus)
    if (!force && blockedStatus) {
      const previous = state.lastRunId ? this.reflectionRunById(state.lastRunId) : null
      const sameDate = previous ? previous.forDate === forDate : true
      const attempts = previous && Array.isArray(previous.attempts) ? previous.attempts.length : 2
      if (sameDate && (state.lastStatus !== 'failed' || attempts >= 2)) {
        const intake = this.reflectionAcceptedIntake(intakeShell)
        return {
          ok: true,
          locked: false,
          skipped: state.lastStatus,
          forDate,
          runId: state.lastRunId,
          lastCompletedDate: state.lastCompletedDate,
          intake,
        }
      }
    }

    let attempt = 1
    let previous = null
    if (!force && state.lastStatus === 'failed' && state.lastRunId) {
      const candidate = this.reflectionRunById(state.lastRunId)
      const priorAttempts = candidate && Array.isArray(candidate.attempts) ? candidate.attempts.length : 0
      if (candidate && candidate.forDate === forDate && priorAttempts < 2) {
        previous = candidate
        attempt = Number(candidate.attempt || 1) + 1
      }
    }

    const window = this.reflectionWindowFor(at)
    this.logReflectionWindow(window)
    const candidates = await this.reflectionCandidates(signal)
    const ordinal = reflectionRunOrdinal(this.stateDir, forDate)
    const run = makeReflectionRun({
      forDate,
      ordinal,
      trigger,
      attempt,
      windowStart: window.start,
      windowEnd: window.end,
      windowTruncatedByCap: window.truncatedByCap,
      windowCapReason: window.capReason || null,
      windowSource: window.source,
      windowDataQuality: window.dataQuality || null,
      createdAt: at,
      candidates,
      attempts: previous && Array.isArray(previous.attempts) ? previous.attempts : [],
      intakeTicketId: intakeCandidate ? intakeCandidate.ticketId : null,
      status: 'starting',
    }, { stateDir: this.stateDir, now: () => at })
    if (force && existsSync(run.reportFinal)) run.reportFinal = reflectionManualPath(this.stateDir, forDate, at)
    run.attempts.push({ attempt, runId: run.runId, startedAt: at, executorSessionId: null, outcome: null })
    const acquired = acquireReflectionLock(this.stateDir, run)
    if (!acquired.ok) {
      const intake = this.reflectionAcceptedIntake(intakeShell)
      return {
        ok: true,
        locked: true,
        forDate,
        runId: acquired.lock ? acquired.lock.runId : null,
        activeRun: acquired.lock || null,
        intake,
      }
    }
    this.reflections.set(run.runId, run)
    try {
      writeReflectionRun(run, this.stateDir)
      state = readReflectionState(this.stateDir)
      const sameDay = state.forDate === forDate
      state.activeRunId = run.runId
      state.lastRunId = run.runId
      state.lastStatus = 'starting'
      state.phase = 'starting'
      state.forDate = forDate
      state.dueAt = reflectionDueAt(this.store.reflectionSettings(), forDate)
      state.attempts = sameDay ? Math.max(1, Number(state.attempts) || 0) : 1
      state.skipReason = null
      state.lastAttemptAt = at
      state.lastError = null
      writeReflectionState(this.stateDir, state)
    } catch (error) {
      removeReflectionLock(this.stateDir, run.runId)
      this.reflections.delete(run.runId)
      this.reflectionActivity.delete(run.runId)
      throw error
    }
    const intake = this.reflectionAcceptedIntake(run)
    const spawn = {
      title: run.title,
      cwd: this.stateDir,
      agentPreset: 'minimal',
      reflectionRunId: run.runId,
    }
    // Reflection follows Ria's default model: the spawn carries no per-run
    // model override.
    return {
      ok: true,
      locked: false,
      runId: run.runId,
      forDate,
      ordinal: run.ordinal,
      title: run.title,
      window: { from: new Date(run.windowStart).toISOString(), to: new Date(run.windowEnd).toISOString() },
      reportPath: run.reportFinal,
      plannedReportPath: run.reportFinal,
      instruction: reflectionInstruction(run),
      spawn,
      attempt: run.attempt,
      intake,
    }
  }

  /**
   * The monitoring topic is fixed so every reflection watch ticket lands in
   * the same place. Create it on demand (the live state already has it), and
   * degrade to no watch ticket if it cannot be used.
   */
  ensureReflectionWatchTopic() {
    const existing = this.store.topic(REFLECTION_WATCH_TOPIC_ID)
    if (existing) {
      if (existing.archivedAt || existing.mergedInto) return undefined
      return existing.topicId
    }
    try {
      const topic = this.store.addTopic({ topicId: REFLECTION_WATCH_TOPIC_ID, title: '记忆与反思' })
      return topic.topicId
    } catch (error) {
      this.log('warn', 'could not create the reflection watch topic: ' + String(error && error.message ? error.message : error))
      return undefined
    }
  }

  /**
   * Give every dispatched reflection a durable monitoring ticket. The ticket
   * is the host-side record that the run is still being watched; finish closes
   * it with the report path, abort cancels it, and a failed run blocks it so
   * the board shows why the report never arrived.
   */
  ensureReflectionWatch(run) {
    if (!run || !run.runId) return undefined
    const existingId = asString(run.watchTicketId)
    if (existingId) {
      const existing = this.tickets.ticket(existingId)
      if (existing) return existing
    }
    const executorSessionId = asString(run.executorSessionId)
    if (!executorSessionId) {
      this.log('warn', 'reflection ' + run.runId + ' has no executor session; no watch ticket created')
      return undefined
    }
    const topicId = this.ensureReflectionWatchTopic()
    try {
      const ticket = this.tickets.addTicket({
        goal: '反思 ' + run.forDate + ' 运行监控',
        acceptance: '反思报告完成并写入最终报告',
        executor: executorSessionId,
        status: 'working',
        topicId,
        origin: {
          kind: 'reflection-watch',
          text: '反思 ' + run.forDate + ' 运行监控（' + run.runId + '）',
          sessionId: executorSessionId,
        },
      })
      run.watchTicketId = ticket.ticketId
      run.watchCreatedAt = ticket.createdAt
      writeReflectionRun(run, this.stateDir)
      return ticket
    } catch (error) {
      this.log('warn', 'could not create the reflection watch ticket for ' + run.runId + ': ' + String(error && error.message ? error.message : error))
      return undefined
    }
  }

  async closeReflectionWatch(run, outcome, detail: Record<string, any> = {}) {
    const ticketId = asString(run && run.watchTicketId)
    if (!ticketId) return undefined
    const ticket = this.tickets.ticket(ticketId)
    if (!ticket || isTerminal(ticket.status)) return ticket
    const at = now()
    let to
    let options
    if (outcome === 'done') {
      to = 'done'
      options = {
        actor: 'system',
        reason: 'reflection report finished',
        resolution: {
          kind: 'reflection',
          summary: '反思 ' + run.forDate + ' 已完成',
          reportPath: detail.reportPath || run.reportFinal || '',
          bytes: Number.isFinite(detail.bytes) ? detail.bytes : 0,
          status: run.status,
          runId: run.runId,
          warnings: Array.isArray(detail.warnings) ? detail.warnings.slice() : [],
        },
      }
    } else if (outcome === 'cancelled') {
      to = 'cancelled'
      options = {
        actor: 'system',
        reason: 'reflection cancelled',
        resolution: {
          kind: 'reflection_cancelled',
          reason: detail.reason || run.error || '反思已取消',
          status: run.status,
          runId: run.runId,
        },
      }
    } else {
      to = 'blocked'
      const reason = detail.reason || run.error || '反思失败'
      options = {
        actor: 'system',
        reason: 'reflection failed',
        waitingOn: 'user',
        blockedReason: '反思运行监控：' + reason,
        resolution: { kind: 'reflection_failed', reason, status: run.status, runId: run.runId },
        failure: { code: 'reflection_failed', message: reason, at },
      }
    }
    const moved = this.tickets.transitionTicket(ticketId, to, options)
    if (!moved.ok) {
      this.log('warn', 'could not close reflection watch ticket ' + ticketId + ': ' + moved.code + ' ' + moved.message)
      return undefined
    }
    run.watchClosedAt = at
    try {
      writeReflectionRun(run, this.stateDir)
    } catch (error) {
      this.log('warn', 'could not persist the reflection watch state: ' + String(error && error.message ? error.message : error))
    }
    try {
      await this.grants.onTicketChanged(moved.ticket)
    } catch (error) {
      this.log('warn', 'could not update grants for the reflection watch ticket: ' + String(error && error.message ? error.message : error))
    }
    return moved.ticket
  }

  async toolReflectDispatch(args, signal) {
    const runId = asString(args.runId)
    const sessionId = asString(args.sessionId)
    if (!runId) return this.reflectionInvalid('runId is required')
    if (!sessionId) return this.reflectionInvalid('sessionId is required')
    const run = this.reflectionRunById(runId)
    if (!run) return { ok: false, code: 'run_missing', message: '反思运行不存在：' + runId }
    if (run.status !== 'starting') return { ok: false, code: 'run_not_starting', message: '反思运行 ' + runId + ' 当前是 ' + run.status + '，只有 starting 可以 dispatch。' }
    if (this.reflectionBindings.get(sessionId) !== run.runId) {
      return { ok: false, code: 'session_not_bound', message: '会话 ' + sessionId + ' 不是这次反思运行绑定的 executor。' }
    }
    const at = now()
    run.status = 'running'
    run.executorSessionId = sessionId
    run.dispatchedAt = at
    run.deadlineAt = at + 15 * 60 * 1000
    if (Array.isArray(run.attempts) && run.attempts.length) {
      const last = run.attempts[run.attempts.length - 1]
      last.executorSessionId = sessionId
      last.dispatchedAt = at
    }
    writeReflectionRun(run, this.stateDir)
    const lock = readReflectionLock(this.stateDir)
    if (lock && lock.runId === run.runId) {
      lock.executorSessionId = sessionId
      lock.deadlineAt = run.deadlineAt
      writeReflectionLock(this.stateDir, lock)
    }
    this.ensureReflectionWatch(run)
    try {
      await this.ctx.sessionController.prompt({
        requestId: newId('refl_'),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: reflectionInstruction(run) }],
      }, signal)
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      await this.endReflectionRun(run, 'failed', 'dispatch failed: ' + message)
      const intake = this.reflectionFailureIntake(run)
      return { ok: false, code: 'dispatch_failed', message, error: message, runId, attempts: run.attempts, intake }
    }
    const state = readReflectionState(this.stateDir)
    state.activeRunId = run.runId
    state.lastRunId = run.runId
    state.lastStatus = 'running'
    state.lastAttemptAt = at
    state.lastError = null
    writeReflectionState(this.stateDir, state)
    return { ok: true, runId, sessionId, dispatchedAt: at, deadlineAt: run.deadlineAt }
  }

  reflectionSageAudit(run, markdown) {
    const problems = []
    const lines = String(markdown).split('\n')
    const start = lines.findIndex(line => /^#{2,4}\s*Sage 质量检查\s*$/.test(line))
    if (start < 0) problems.push('missing section: Sage 质量检查')
    else {
      let end = lines.length
      for (let i = start + 1; i < lines.length; i += 1) if (/^#{1,4}\s/.test(lines[i])) { end = i; break }
      const body = lines.slice(start + 1, end)
      const refs = body.filter(line => /\.md\b/.test(line) && /20\d\d-\d\d-\d\d/.test(line) && /锚点|#|›|—|-/.test(line))
      if (refs.length < 2) problems.push('Sage 质量检查 needs at least 2 citations with file + anchor + date (found ' + refs.length + ')')
    }
    if (!run.sageContextRead) problems.push('missing call: ria_reflect_read_sage_context')
    return { ok: problems.length === 0, problems }
  }

  markReflectionSageMissing(markdown) {
    const marker = 'sage_audit: missing'
    if (/^---\n[\s\S]*?\n---/.test(markdown)) {
      return markdown.replace(/^---\n([\s\S]*?)\n---/, (all, body) => '---\n' + body + '\n' + marker + '\n---')
    }
    return marker + '\n\n' + markdown
  }

  async toolReflectFinish(args, signal) {
    const runId = asString(args.runId)
    if (!runId) return this.reflectionInvalid('runId is required')
    const status = asString(args.status)
    if (!['complete', 'partial'].includes(status)) return this.reflectionInvalid('status must be complete or partial')
    const run = this.reflectionRunById(runId)
    if (!run) return { ok: false, code: 'run_missing', message: '反思运行不存在：' + runId }
    if (run.status !== 'running') return { ok: false, code: 'run_not_running', message: '反思运行 ' + runId + ' 当前是 ' + run.status + '，不能 finish。' }
    let markdown
    try {
      markdown = readFileSync(run.reportPartial, 'utf8')
    } catch (error) {
      const message = '没有找到反思草稿：' + run.reportPartial
      await this.endReflectionRun(run, 'failed', message)
      const intake = this.reflectionFailureIntake(run)
      return { ok: false, code: 'report_missing', message, error: message, runId, attempts: run.attempts, intake }
    }
    markdown = ensureReflectionMemorySource(markdown)
    let audit = this.reflectionSageAudit(run, markdown)
    if (!audit.ok) {
      if (!run.sageAuditRetry) {
        run.sageAuditRetry = true
        try { writeReflectionRun(run, this.stateDir) } catch {}
        try {
          this.routerEvents.append({ ts: Date.now(), event: 'reflection.sage_audit.retry', ticketId: run.runId, sessionId: String(args.executorSessionId || ''), actor: 'reflection', payload: { problems: audit.problems } })
        } catch {}
        return { ok: false, code: 'sage_audit_required', message: 'Sage 质量检查未通过，请补充后再次 finish（仅允许回退 1 次）', problems: audit.problems, runId, retry: 1 }
      }
      markdown = this.markReflectionSageMissing(markdown)
      run.sageAudit = 'missing'
      run.sageAuditProblems = audit.problems.slice()
      try {
        this.routerEvents.append({ ts: Date.now(), event: 'reflection.sage_audit.missing', ticketId: run.runId, sessionId: String(args.executorSessionId || ''), actor: 'reflection', payload: { problems: audit.problems } })
      } catch {}
    }
    const checked = validateReflectionReport({ run, markdown, status })
    if (!checked.ok) {
      await this.endReflectionRun(run, 'failed', checked.message)
      const intake = this.reflectionFailureIntake(run)
      return { ok: false, code: checked.code, message: checked.message, error: checked.message, runId, attempts: run.attempts, intake }
    }
    const warnings = checked.warnings ? checked.warnings.slice() : []
    if (warnings.length) {
      run.warnings = warnings.slice()
      for (const warning of warnings) this.log('warn', 'reflection ' + run.runId + ': ' + warning)
    } else {
      delete run.warnings
    }
    const at = now()
    // Cost fields belong to the host. Overwrite whatever the model wrote.
    const stats: Record<string, any> = this.reflectionStats(run)
    const startedAt = Number.isFinite(run.dispatchedAt) ? run.dispatchedAt : run.createdAt
    stats.durationMs = Math.max(0, at - (Number.isFinite(startedAt) ? startedAt : at))
    markdown = applyReflectionReportStats(markdown, stats)
    let final = reflectionReportPath(run, status)
    if (existsSync(final)) final = reflectionManualPath(this.stateDir, run.forDate, at)
    const written = writeReflectionFinalReport(markdown, final)
    run.status = status === 'complete' ? 'completed' : 'partial'
    run.reportFinal = final
    run.closedAt = at
    run.error = null
    if (Array.isArray(run.attempts) && run.attempts.length) {
      const last = run.attempts[run.attempts.length - 1]
      last.outcome = status
      last.endedAt = at
      last.reportPath = final
    }
    writeReflectionRun(run, this.stateDir)
    removeReflectionLock(this.stateDir, run.runId)
    const state = this.updateReflectionState({ runId: run.runId, forDate: run.forDate, status: run.status, error: null })
    if (status !== 'complete' && (!state.lastPartialDate || run.forDate > state.lastPartialDate)) {
      state.lastPartialDate = run.forDate
      writeReflectionState(this.stateDir, state)
    }
    for (const [sessionId, bound] of [...this.reflectionBindings]) {
      if (bound === run.runId) this.unbindReflectionSession(sessionId)
    }
    this.reflectionSeenRefs.delete(run.runId)
    this.reflectionActivity.delete(run.runId)
    await this.closeReflectionWatch(run, 'done', { reportPath: written.path, bytes: written.bytes, warnings })
    const intake = this.settleReflectionIntake(run, {
      kind: 'answered',
      summary: '定期反思完成，报告：' + final,
    })
    if (intake && intake.warning && !warnings.includes(intake.warning)) {
      warnings.push(intake.warning)
      run.warnings = warnings.slice()
      try {
        writeReflectionRun(run, this.stateDir)
      } catch (error) {
        this.log('warn', 'could not persist reflection warning: ' + String(error && error.message ? error.message : error))
      }
    }
    return { ok: true, runId, reportPath: written.path, bytes: written.bytes, lastCompletedDate: state.lastCompletedDate, warnings, intake }
  }

  async toolReflectAbort(args) {
    const runId = asString(args.runId)
    if (!runId) return this.reflectionInvalid('runId is required')
    const run = this.reflectionRunById(runId)
    if (!run) return { ok: false, code: 'run_missing', message: '反思运行不存在：' + runId }
    if (!['starting', 'running'].includes(run.status)) {
      return { ok: false, code: 'run_closed', message: '反思运行 ' + runId + ' 已经结束。' }
    }
    const reason = asString(args.reason) || 'aborted by Ria'
    const status = args.cancelled === true ? 'cancelled' : 'aborted'
    await this.endReflectionRun(run, status, reason)
    const intake = this.settleReflectionIntake(run, { kind: 'answered', summary: '定期反思已取消：' + reason })
    return { ok: true, runId, status, reason, intake }
  }

  toolReflectValidate(args) {
    const runId = asString(args.runId)
    if (!runId) return this.reflectionInvalid('runId is required')
    const run = this.reflectionRunById(runId)
    if (!run) return { ok: false, code: 'run_missing', message: '反思运行不存在：' + runId }
    if (run.status !== 'running') return { ok: false, code: 'run_not_running', message: '反思运行 ' + runId + ' 当前是 ' + run.status + '，不能 validate。' }
    const status = asString(args.status)
    if (!['complete', 'partial'].includes(status)) return this.reflectionInvalid('status must be complete or partial')
    const markdown = asString(args.markdown)
    if (!markdown.trim()) return this.reflectionInvalid('markdown is required')
    return validateReflectionReport({ run, markdown, status })
  }

  async toolReflect(args, exec) {
    const signal = exec && exec.signal ? exec.signal : NEVER_ABORTED
    const action = asString(args.action)
    if (action === 'status') return this.toolReflectStatus(signal)
    if (action === 'begin') return this.toolReflectBegin(args, signal)
    if (action === 'dispatch') return this.toolReflectDispatch(args, signal)
    if (action === 'finish') return this.toolReflectFinish(args, signal)
    if (action === 'validate') return this.toolReflectValidate(args)
    if (action === 'abort') return this.toolReflectAbort(args)
    return this.reflectionInvalid('action must be status, begin, dispatch, finish, validate or abort')
  }

  reflectionRunFor(sessionId, runId) {
    const run = this.reflections.get(String(runId))
    if (!run || run.status !== 'running') return undefined
    if (this.reflectionBindings.get(String(sessionId)) !== run.runId) return undefined
    return run
  }

  bindReflectionSession(sessionId, runId) {
    const run = this.reflections.get(String(runId))
    if (!run || run.status !== 'running') return false
    this.reflectionBindings.set(String(sessionId), run.runId)
    if (!run.candidates.includes(String(sessionId))) run.candidates.push(String(sessionId))
    writeReflectionRun(run, this.stateDir)
    return true
  }

  unbindReflectionSession(sessionId) {
    const id = String(sessionId)
    const runId = this.reflectionBindings.get(id)
    if (!runId) return
    this.reflectionBindings.delete(id)
    const disposers = this.reflectionDisposers.get(id)
    this.reflectionDisposers.delete(id)
    if (Array.isArray(disposers)) {
      for (const dispose of disposers) {
        try { dispose() } catch (error) {
          this.log('warn', 'could not dispose reflection tools for ' + id + ': ' + String(error && error.message ? error.message : error))
        }
      }
    }
  }

  /** Finish or abort a run: persist the terminal state, then remove the tools. */
  closeReflectionRun(runId, status = 'completed', error) {
    const run = this.reflections.get(String(runId))
    if (!run) return undefined
    run.status = status
    run.closedAt = now()
    if (error) run.error = String(error)
    writeReflectionRun(run, this.stateDir)
    for (const [sessionId, bound] of [...this.reflectionBindings]) {
      if (bound === run.runId) this.unbindReflectionSession(sessionId)
    }
    this.reflectionSeenRefs.delete(run.runId)
    this.reflectionActivity.delete(run.runId)
    return run
  }

  reflectionSeenFor(runId, sessionId) {
    let bySession = this.reflectionSeenRefs.get(runId)
    if (!bySession) {
      bySession = new Map()
      this.reflectionSeenRefs.set(runId, bySession)
    }
    let seen = bySession.get(sessionId)
    if (!seen) {
      seen = new Set()
      bySession.set(sessionId, seen)
    }
    return seen
  }

  reflectionToolResult(value) {
    const result = value && typeof value === 'object' ? value : { ok: false, code: 'tool_failed', message: 'reflection tool returned no result' }
    return losslessToolValue(result)
  }

  reflectionInvalid(message) {
    return { ok: false, code: 'invalid_argument', message, error: message }
  }

  reflectionClosed() {
    const message = '反思运行已结束，读取工具不再可用。'
    return { ok: false, code: 'run_closed', message, error: message }
  }

  /**
   * load events without resuming a cold session. Live snapshots are fullest;
   * sessionController.events is the normal cold path. The raw archive is a
   * fallback for a window older than the host's page, and is never rewritten.
   */
  async reflectionSessionEvents(sessionId, run, signal, options: Record<string, any> = {}) {
    let records = []
    let source = 'events'
    try {
      const resolved = await this.ctx.sessionController.resolveAgent(sessionId)
      if (!('error' in resolved)) {
        const events = resolved.agent.session.snapshotEvents()
        records = Array.isArray(events) ? events : []
        source = 'live'
      }
    } catch {
      // A cold session is expected; continue with events().
    }
    if (!records.length) {
      try {
        const page = await this.ctx.sessionController.events({ address: { kind: 'session', sessionId }, maxMessages: 5000 }, signal)
        records = Array.isArray(page && page.records) ? page.records : []
        source = 'events'
      } catch (error) {
        this.log('warn', 'reflection could not page events for ' + sessionId + ': ' + String(error && error.message ? error.message : error))
      }
    }
    let events = normalizeEvents(records)
    let corruptFrames = 0
    let compressedBytes = 0
    let decompressedBytes = 0
    const archive = () => {
      const read = readArchiveSession(sessionId)
      compressedBytes = read.compressedBytes || 0
      decompressedBytes = read.decompressedBytes || 0
      if (read.events.length) {
        events = read.events
        corruptFrames = read.corruptFrames
        source = 'archive'
      }
    }
    if (!events.length) archive()
    // The host's event page may start after the reflection window. If the
    // earliest page event is later than the window start, the raw log is the
    // only way to see the beginning of the day.
    if (source !== 'archive' && events.length && Number.isFinite(run.windowStart)) {
      const times = events.map(event => event.time || event.at || (event.data && event.data.time)).filter(Number.isFinite)
      const earliest = times.length ? Math.min(...times) : undefined
      if (earliest !== undefined && earliest > run.windowStart) {
        // Activity checks already know a page event is in the window. Only a
        // page that starts after the window needs the archive fallback.
        const windowHit = options.windowOnly && events.some(event => {
          const at = eventTime(event)
          return Number.isFinite(at) && at >= run.windowStart && at < run.windowEnd
        })
        if (!windowHit) archive()
      }
    }
    if (source !== 'archive') decompressedBytes = events.length ? Buffer.byteLength(JSON.stringify(events)) : 0
    return { events, source, corruptFrames, compressedBytes, decompressedBytes }
  }

  reflectionTicketIds(executor) {
    return this.tickets.tickets()
      .filter(ticket => ticket.executor === executor)
      .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
      .slice(0, 20)
      .map(ticket => ticket.ticketId)
  }

  reflectionActivityFor(run) {
    let cache = this.reflectionActivity.get(run.runId)
    if (!cache) {
      cache = new Map()
      this.reflectionActivity.set(run.runId, cache)
    }
    return cache
  }

  async reflectionSessionActive(run, sessionId, running = false) {
    const cache = this.reflectionActivityFor(run)
    const key = String(sessionId)
    if (cache.has(key)) return cache.get(key)
    let active = false
    try {
      // A persisted log is only appended to. If its mtime is older than the
      // window start, it cannot contain a window event, so skip decompression.
      // Running sessions may have unflushed events; always inspect them.
      if (!running && Number.isFinite(run.windowStart)) {
        const info = sessionArchiveInfo(key)
        if (Number.isFinite(info.mtimeMs) && info.mtimeMs < run.windowStart) {
          cache.set(key, false)
          return false
        }
      }
      const loaded = await this.reflectionSessionEvents(key, run, undefined, { windowOnly: true })
      active = loaded.events.some(event => {
        const at = eventTime(event)
        return Number.isFinite(at) && at >= run.windowStart && at < run.windowEnd
      })
    } catch (error) {
      this.log('warn', 'reflection could not inspect ' + key + ': ' + String(error && error.message ? error.message : error))
    }
    cache.set(key, active)
    return active
  }

  async reflectionSessions(run, scope, limit) {
    const items = await this.listSessions()
    const byId = new Map<string, any>(items.map((item: any) => [String(item.sessionId), item]))
    const view = sessionId => {
      const summary: any = byId.get(String(sessionId))
      const used = this.store.recentExecutor(sessionId)
      const item: Record<string, any> = {
        sessionId: String(sessionId),
        title: sessionTitle(summary),
        running: Boolean(summary && summary.running),
        blank: Boolean(summary && summary.blank),
        ticketIds: this.reflectionTicketIds(String(sessionId)),
      }
      if (used && used.lastUsedAt) item.lastUsedAt = used.lastUsedAt
      return item
    }
    const cap = Math.max(1, Math.min(50, Number.isSafeInteger(limit) ? limit : 50))
    if (scope === 'recent') {
      const cutoff = now() - RECENT_EXECUTOR_WINDOW_MS
      const records = Object.entries<any>(this.store.recentExecutors())
        .filter(([sessionId, record]) => record && record.lastUsedAt >= cutoff && byId.has(sessionId))
        .sort((a, b) => b[1].lastUsedAt - a[1].lastUsedAt)
      const selected = records.slice(0, Math.min(20, cap))
      return {
        scope: 'recent',
        sessions: selected.map(([sessionId]) => view(sessionId)),
        total: records.length,
        truncated: records.length > selected.length,
      }
    }
    const all = (run.candidates || []).map(String)
    if (scope === 'all') {
      return {
        scope: 'all',
        sessions: all.slice(0, cap).map(view),
        total: all.length,
        truncated: all.length > cap,
      }
    }
    const sessions = []
    let index = 0
    for (; index < all.length; index += 1) {
      if (sessions.length >= cap) break
      const summary = byId.get(all[index])
      if (await this.reflectionSessionActive(run, all[index], Boolean(summary && summary.running))) sessions.push(view(all[index]))
    }
    return {
      scope: 'candidates',
      sessions,
      total: all.length,
      truncated: index < all.length && sessions.length >= cap,
    }
  }

  reflectionTickets(run, args) {
    const scope = args.scope === 'open' || args.scope === 'history' ? args.scope : 'window'
    const limit = Math.max(1, Math.min(200, Number.isSafeInteger(args.limit) ? args.limit : 80))
    const detail = args.detail === 'full' ? 'full' : 'summary'
    const hot = this.tickets.tickets()
    let list
    if (scope === 'open') {
      list = hot.filter(ticket => !isTerminal(ticket.status))
    } else if (scope === 'history') {
      list = hot.filter(ticket => isTerminal(ticket))
      const seen = new Set(list.map(ticket => ticket.ticketId))
      for (const record of this.tickets.historyRecords()) {
        const ticket = normalizeTicket(record.ticket)
        if (ticket.ticketId && !seen.has(ticket.ticketId)) {
          seen.add(ticket.ticketId)
          list.push(ticket)
        }
      }
    } else {
      const byId = new Map()
      for (const record of this.tickets.historyRecords()) {
        const ticket = normalizeTicket(record.ticket)
        if (!ticket.ticketId) continue
        const known = byId.get(ticket.ticketId)
        if (!known || (ticket.closedAt || 0) > (known.closedAt || 0)) byId.set(ticket.ticketId, ticket)
      }
      for (const ticket of hot) byId.set(ticket.ticketId, ticket)
      list = [...byId.values()].filter(ticket => insideWindow(ticket, run))
    }
    if (typeof args.status === 'string' && args.status) list = list.filter(ticket => ticket.status === args.status)
    if (typeof args.executor === 'string' && args.executor) list = list.filter(ticket => ticket.executor === args.executor)
    list.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
    return { detail, tickets: list.slice(0, limit).map(ticket => ticketView(ticket, { detail })), total: list.length, truncated: list.length > limit }
  }

  async toolReflectSessionStatus(sessionId, runId, args: Record<string, any> = {}) {
    const run = this.reflectionRunFor(sessionId, runId)
    if (!run) return this.reflectionClosed()
    const scope = args && args.scope === 'all' ? 'all' : 'candidates'
    const listing = await this.reflectionSessions(run, scope, 50)
      .catch(() => ({ sessions: [], total: (run.candidates || []).length, truncated: false }))
    return reflectionStatusView(run, {
      candidates: listing.sessions,
      candidateTotal: listing.total,
      candidatesTruncated: listing.truncated,
      memoryChars: measureText(this.chatMemoryText()).chars,
    })
  }

  async toolReflectReadTickets(sessionId, runId, args) {
    const run = this.reflectionRunFor(sessionId, runId)
    if (!run) return this.reflectionClosed()
    return this.reflectionTickets(run, args)
  }

  async toolReflectReadSessions(sessionId, runId, args) {
    const run = this.reflectionRunFor(sessionId, runId)
    if (!run) return this.reflectionClosed()
    const scope = args.scope === 'recent' ? 'recent' : (args.scope === 'all' ? 'all' : 'candidates')
    const limit = Math.max(1, Math.min(50, Number.isSafeInteger(args.limit) ? args.limit : 50))
    return this.reflectionSessions(run, scope, limit)
  }

  async toolReflectReadSession(sessionId, runId, args, signal) {
    const run = this.reflectionRunFor(sessionId, runId)
    if (!run) return this.reflectionClosed()
    const target = asString(args.sessionId)
    if (!target) return this.reflectionInvalid('ria_reflect_read_session 需要 sessionId。')
    if (!run.candidates.includes(target)) {
      const message = '会话 ' + target + ' 不在本次反思的候选会话中。'
      return { ok: false, code: 'session_not_allowed', message, error: message }
    }
    const loaded = await this.reflectionSessionEvents(target, run, signal)
    const stats = this.reflectionStats(run)
    stats.readCalls += 1
    stats.compressedBytesRead += loaded.compressedBytes || 0
    stats.decompressedBytesRead += loaded.decompressedBytes || 0
    try {
      writeReflectionRun(run, this.stateDir)
    } catch (error) {
      this.log('warn', 'could not persist reflection read stats: ' + String(error && error.message ? error.message : error))
    }
    const result = querySession({
      run,
      events: loaded.events,
      source: loaded.source,
      corruptFrames: loaded.corruptFrames,
      mode: args.mode,
      from: args.from,
      to: args.to,
      refs: args.refs,
      tailTurns: args.tailTurns,
      maxMessages: args.maxMessages,
      maxChars: args.maxChars,
      seenRefs: this.reflectionSeenFor(run.runId, target),
    })
    return result
  }

  resolveReflectionSince(rawSince, run) {
    if (rawSince === 'last_reflection' || rawSince === undefined || rawSince === null || rawSince === '') {
      if (run && Number.isFinite(run.windowStart)) return new Date(run.windowStart).toISOString()
      return rawSince === 'last_reflection' ? undefined : rawSince
    }
    return rawSince
  }

  toolReflectReadRoleContext(sessionId, runId, args: Record<string, any> = {}) {
    const run = this.reflectionRunFor(sessionId, runId)
    if (!run) return this.reflectionClosed()
    const resolvedSince = args.ticketId && (args.since === undefined || args.since === null || args.since === '')
      ? undefined
      : this.resolveReflectionSince(args.since, run)
    return readRoleContext(this.stateDir, {
      role: args.role === 'router' ? 'router' : 'advisor',
      since: resolvedSince,
      before: args.before,
      ticketId: args.ticketId,
      limit: args.limit,
      maxChars: args.maxChars,
      // When reading a broad window (no specific ticketId), compact verbose system prompts and duplicate raw JSON so more entries fit the budget.
      compact: !args.ticketId,
    })
  }

  async toolReflectReadSageContext(sessionId, runId, args: Record<string, any> = {}, exec) {
    const run = this.reflectionRunFor(sessionId, runId)
    if (!run) return this.reflectionClosed()
    if (!run.sageContextRead) {
      run.sageContextRead = true
      run.sageContextReadAt = Date.now()
      try { writeReflectionRun(run, this.stateDir) } catch { /* observation only */ }
    }
    const since = this.resolveReflectionSince(args.since, run)
    const fromTime = typeof since === 'number' && Number.isFinite(since) ? since
      : (typeof since === 'string' && Number.isFinite(Date.parse(since)) ? Date.parse(since) : Date.now() - 24 * 60 * 60 * 1000)
    const sageSessionId = String(
      (this.controller && this.controller.state && this.controller.state.sageSessionId)
      || (this.store && this.store.data && this.store.data.sageSessionId)
      || ''
    )
    let events = []
    if (sageSessionId && this.controller && typeof this.controller.sessionEvents === 'function') {
      try {
        const result = await this.controller.sessionEvents({
          sessionId: sageSessionId,
          fromTime,
          types: ['turn/*', 'tool/*', 'assistant/*', 'user/*', 'approval/*'],
          limit: 200,
          summaryChars: 1,
        }, exec)
        if (result && result.ok && Array.isArray(result.events)) events = result.events
      } catch { /* activity is optional; keep the other blocks */ }
    }
    return readSageContext(this.stateDir, { since, maxChars: args.maxChars, events, sageSessionId, cognition: this.controller ? this.controller.cognition : null, log: (level, message) => this.log(level, message) })
  }

  toolReflectReadContext(sessionId, runId, args) {
    const run = this.reflectionRunFor(sessionId, runId)
    if (!run) return this.reflectionClosed()
    const kind = args.kind === 'outbox' || args.kind === 'schedule' ? args.kind : 'memory'
    if (kind === 'memory') return readMemoryContext(this.stateDir)
    if (kind === 'outbox') return readOutboxContext(this.outbox.all(), run)
    // Today's orchestration does not create scheduled reflection runs. Keep the
    // tool shape stable and return an empty view instead of inventing data.
    return { text: '', bytes: 0, truncated: false }
  }

  toolReflectReport(sessionId, runId, args) {
    const run = this.reflectionRunFor(sessionId, runId)
    if (!run) return this.reflectionClosed()
    const allowed = new Set(['markdown', 'status', 'counts', 'degraded', 'cognitionActions'])
    const extra = Object.keys(args).filter(key => !allowed.has(key))
    if (extra.length) return this.reflectionInvalid('ria_reflect_report 不接受参数：' + extra.join(', '))
    const result = writeReflectionReport({ run, markdown: args.markdown, status: args.status, counts: args.counts, degraded: args.degraded })
    if (result.ok && Array.isArray(args.cognitionActions)) {
      run.cognitionActions = args.cognitionActions.slice(0, 5)
      try { writeReflectionRun(run, this.stateDir) } catch { /* report already persisted */ }
      this.applyReflectionCognitionActions(run, run.cognitionActions)
    }
    if (result.ok) {
      this.log('info', 'reflection ' + run.runId + ' wrote ' + result.path + ' (' + result.bytes + ' bytes)')
    }
    return result
  }

  applyReflectionCognitionActions(run, actions) {
    const pending = this.controller && this.controller.cognition ? this.controller.cognition.listProposals() : []
    for (const action of Array.isArray(actions) ? actions.slice(0, 5) : []) {
      const body = String(action && (action.body || action.text) || '').trim()
      if (!body) continue
      const target = String(action.targetEntryId || '')
      const kind = action.kind === 'retire' ? 'retire' : (action.kind === 'add' ? 'add' : 'correct')
      if (pending.some(item => item.body === body && item.source === 'ria_reflect_report')) continue
      try {
        const proposal = this.controller.cognition.propose({
          author: 'reflection', source: 'ria_reflect_report', kind, targetEntryId: target,
          scope: String(action.scope || 'global'), body, cause: String(action.cause || action.reason || ''),
          sources: Array.isArray(action.sources) ? action.sources : [], priority: 'high',
        })
        if (this.controller.notifySageProposal) this.controller.notifySageProposal(proposal)
      } catch (error) {
        this.log('warn', 'reflection cognition action failed: ' + String(error && error.message ? error.message : error))
      }
    }
  }

  installReflectionTools(agent, runId, options: Record<string, any> = {}) {
    if (this.reflectionInstalled.has(agent)) return
    const run = this.reflections.get(String(runId))
    if (!run || (run.status !== 'running' && run.status !== 'starting')) return
    this.reflectionInstalled.add(agent)
    const sessionId = String(agent.id)
    const disposers = []
    const register = (toolName, description, parameters, execute) => {
      const dispose = agent.ctx.tools.register({
        name: toolName,
        description,
        parameters,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        execute: async (args, exec) => {
          // Reflection tools use their own registration path, so they need the
          // same strict boundary as ToolRegistry: a rejected call never runs.
          const input = args === undefined ? {} : args
          const invalidInput = validateToolInput(toolName, parameters, input)
          if (invalidInput) {
            recordInvalidToolInput({
              stateDir: this.stateDir,
              sessionId,
              error: invalidInput,
              routerEvent: event => this.routerEvent(event),
              log: (level, message) => this.log(level, message),
            })
            return this.reflectionToolResult(invalidInput)
          }
          return this.reflectionToolResult(await execute(input, exec))
        },
      })
      if (typeof dispose === 'function') disposers.push(dispose)
    }

    register(
      'ria_reflect_status',
      'Read the state of this reflection run: runId, forDate, the run window, deadline and remaining time, candidate sessions, limits, memory size, partial report path and state. scope=candidates (default) lists only sessions with at least one event inside the run window; scope=all lists every candidate regardless of activity. Either list is capped at 50; candidateTotal counts all candidates before activity filtering and candidatesTruncated marks a cap. Read-only. After the run finishes or aborts every reflect tool returns run_closed.',
      {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['candidates', 'all'] },
        },
        additionalProperties: false,
      },
      args => this.toolReflectSessionStatus(sessionId, runId, args),
    )

    register(
      'ria_reflect_read_tickets',
      'Read tickets for this reflection run. scope=window (default) covers the hot store plus archived history touched inside the run window; scope=open covers non-terminal tickets only; scope=history covers terminal tickets. Optional status and executor filters. limit is 1-200 (default 80). detail=summary (default) returns only ticketId, goal, status, waitingOn, executor and updatedAt; detail=full adds acceptance, noWorkOrder (boolean: true when observing a user-started turn without a WorkOrder), attention, resolution, failure, dependencies, checklist and all timestamps, with goal/acceptance/reason/checklist text shortened to 500 characters. total is the matched count before limit. Read-only.',
      {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['window', 'open', 'history'] },
          status: { type: 'string', enum: TICKET_STATUSES },
          executor: { type: 'string', description: 'Exact executor session id, or self.' },
          detail: { type: 'string', enum: ['summary', 'full'] },
          limit: { type: 'number', minimum: 1, maximum: 200 },
        },
        additionalProperties: false,
      },
      args => this.toolReflectReadTickets(sessionId, runId, args),
    )

    register(
      'ria_reflect_read_sessions',
      'List candidate sessions for this run. scope=candidates (default) returns only sessions with at least one event inside the run window; scope=all returns every candidate regardless of activity; scope=recent returns recently used executors from the last 7 days. limit is 1-50 (default 50). For candidates and all, total is the candidate universe (including inactive sessions); for recent, total is the matching executors before the limit. truncated marks a list cut by the limit. Each item includes sessionId, title, running, blank, optional lastUsedAt and ticketIds. Read-only; it never resolves, resumes or appends to a session.',
      {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['candidates', 'all', 'recent'] },
          limit: { type: 'number', minimum: 1, maximum: 50 },
        },
        additionalProperties: false,
      },
      args => this.toolReflectReadSessions(sessionId, runId, args),
    )

    register(
      'ria_reflect_read_session',
      'Read one candidate session without resuming it. mode=summary (default) keeps user messages, the last assistant text per turn, and folded tool/thinking briefs; refs on those items can be expanded later with mode=full. mode=full returns raw events and requires refs or from/to. from/to are ISO 8601 times with a timezone or 0-based event indexes, left-closed/right-open, and must use the same type. refs accepts 1-50 refs returned earlier by summary for this session and cannot be combined with from/to. tailTurns (1-50, summary only) returns the last N distinct turns inside the run window and cannot be combined with refs or from/to; priority is latest events first, while the returned messages stay in chronological order. maxMessages defaults 50/20 (summary/full), maxChars 10000/40000. Bad archive frames are skipped and counted in corruptFrames; the log is never rewritten. Only sessions in this run candidates are allowed.',
      {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          mode: { type: 'string', enum: ['summary', 'full'] },
          from: { anyOf: [{ type: 'string' }, { type: 'number' }] },
          to: { anyOf: [{ type: 'string' }, { type: 'number' }] },
          refs: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50 },
          tailTurns: { type: 'number', minimum: 1, maximum: 50 },
          maxMessages: { type: 'number', minimum: 1, maximum: 200 },
          maxChars: { type: 'number', minimum: 1, maximum: 40000 },
        },
        required: ['sessionId'],
        additionalProperties: false,
      },
      (args, exec) => this.toolReflectReadSession(sessionId, runId, args, exec.signal),
    )

    register(
      'ria_reflect_read_context',
      'Read one small context slice for this run: memory (cognition/chat: preferences.md, agreements.md, decisions.md; at most 4KB), outbox (at most 50 recent or undelivered entries), or schedule (today returns an empty view because scheduled reflection runs are not wired yet). Text is redacted before it leaves the tool. Read-only.',
      {
        type: 'object',
        properties: { kind: { type: 'string', enum: ['memory', 'outbox', 'schedule'] } },
        required: ['kind'],
        additionalProperties: false,
      },
      args => this.toolReflectReadContext(sessionId, runId, args),
    )

    register(
      'ria_reflect_read_role_context',
      'Read append-only Router/Advisor context entries for this reflection run, newest first. role is router or advisor. since accepts an ISO timestamp or a number of days (defaults to run windowStart); before accepts an ISO timestamp or epoch ms (strict upper bound: entry.at < before) for backward pagination — when dropped > 0, pass nextBefore as the next call\'s before cursor to walk older entries within the same since window. ticketId optionally filters one ticket. limit is 1-100 (default 20), maxChars is the per-page character budget (default 20000, max 100000). Response includes sampled (true when dropped > 0, meaning the page is a sample rather than full coverage), samplingRatio (returned/total), and nextBefore. Entries include at/role/ticketId/phase/model/durationMs/attempt/degraded/error/input/output/inputHash/outputHash/truncated; sensitive values are redacted and oversized entries were truncated at write time. Read-only.',
      {
        type: 'object',
        properties: {
          role: { type: 'string', enum: ['router', 'advisor'] },
          since: { anyOf: [{ type: 'string' }, { type: 'number' }] },
          before: { anyOf: [{ type: 'string' }, { type: 'number' }], description: 'Exclusive upper bound (ISO timestamp or epoch ms) for backward pagination; pass previous response nextBefore.' },
          ticketId: { type: 'string' },
          limit: { type: 'number', minimum: 1, maximum: 100 },
          maxChars: { type: 'number', minimum: 1, maximum: 100000 },
        },
        required: ['role'],
        additionalProperties: false,
      },
      args => this.toolReflectReadRoleContext(sessionId, runId, args),
    )

    register(
      'ria_reflect_read_sage_context',
      'Read-only Sage context for this reflection run: cognition/chat entry counts + recent changes, pending cognition proposals, proposal decision history (or 无记录), and a metadata-only Sage activity summary. since accepts ISO/epoch or last_reflection (falls back to 24h when no persisted last-reflection time); maxChars defaults to 20000. Returns four blocks + truncated + counts; no event body or full session transcript is returned.',
      {
        type: 'object',
        properties: {
          since: { anyOf: [{ type: 'string' }, { type: 'number' }] },
          maxChars: { type: 'number', minimum: 1, maximum: 100000 },
        },
        additionalProperties: false,
      },
      (args, exec) => this.toolReflectReadSageContext(sessionId, runId, args, exec),
    )

    register(
      'ria_reflect_report',
      'Write the partial reflection report for this run to runs/<runId>/report.partial.md. markdown is required and at most 30KB; status is complete or partial; counts is an object; degraded is an optional array of strings. The write is atomic and private (0600). This tool accepts no path, runId or sessionId parameter. Read-only tools remain available until the orchestration closes the run.',
      {
        type: 'object',
        properties: {
          markdown: { type: 'string' },
          status: { type: 'string', enum: ['complete', 'partial'] },
          counts: { type: 'object', additionalProperties: true },
          degraded: { type: 'array', items: { type: 'string' } },
          cognitionActions: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Max 5 structured reflex actions: kind add|update|retire|audit_fix, targetEntryId?, scope, body, cause, sources, reason.' },
        },
        required: ['markdown', 'status', 'counts'],
        additionalProperties: false,
      },
      args => this.toolReflectReport(sessionId, runId, args),
    )
    this.reflectionDisposers.set(sessionId, disposers)
    // The reflection executor must never inherit preset tools: no shell, no file
    // writes, no MCP, no network. The six tools above are scoped registrations
    // and survive the restriction; every global/preset tool is refused.
    // A ticket-bound dispatch runs after the registry already restricted the
    // executor to read-only tools, so it skips the second restriction.
    if (options.restrict !== false) {
      if (!agent.ctx.tools || typeof agent.ctx.tools.restrict !== 'function') {
        throw new Error('reflection executor cannot be restricted to read-only tools')
      }
      agent.ctx.tools.restrict({ allow: [] })
    }
  }


  /**
   * A executor is busy when its current turn is running or it already has queued
   * or steering input. Dispatching another queue item would silently push the
   * new task behind work Ria never saw, so the request is refused instead of
   * accepted and hidden in the inbox.
   */
}

export function installReflectionMethods(targetClass) {
  for (const name of Object.getOwnPropertyNames(ReflectionServiceMethods.prototype)) {
    if (name === 'constructor') continue
    Object.defineProperty(targetClass.prototype, name, Object.getOwnPropertyDescriptor(ReflectionServiceMethods.prototype, name))
  }
}
