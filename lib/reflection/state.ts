// Daily-reflection state files, file lock, phase derivation, and Shanghai date windows.
import { accessSync, closeSync, constants as fsConstants, existsSync, fsyncSync, openSync, readFileSync, readdirSync, unlinkSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ensureDir, writeAtomic } from '../shared/fs.ts'

function ensurePrivateDir(dir) {
  ensureDir(dir, 0o700)
  try { accessSync(dir, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK) } catch { /* writeAtomic reports the real error */ }
}

function writeFileAtomic(file, text) {
  ensurePrivateDir(dirname(file))
  writeAtomic(file, text)
}

export const REFLECTION_TIMEZONE = 'Asia/Shanghai'
// The fixed topic that receives the monitoring ticket created for every
// reflection dispatch. It is deliberately stable so reports and the board line
// up across runs.
export const REFLECTION_WATCH_TOPIC_ID = 'topic_mwiuz6a8_mf0u06'
export const REFLECTION_LOCK_TTL_MS = 20 * 60 * 1000
const REFLECTION_DAY_MS = 24 * 60 * 60 * 1000

export function reflectionsDir(stateDir) {
  return join(stateDir, 'reflections')
}

export function reflectionStatePath(stateDir) {
  return join(reflectionsDir(stateDir), 'state.json')
}

export function reflectionLockPath(stateDir) {
  return join(reflectionsDir(stateDir), '.lock')
}

export function reflectionRunsDir(stateDir) {
  return join(reflectionsDir(stateDir), 'runs')
}

export function reflectionRunPath(stateDir, runId) {
  return join(reflectionRunsDir(stateDir), String(runId), 'run.json')
}

export function reflectionRunOrdinal(stateDir, forDate) {
  if (!isReflectionDate(forDate)) {
    throw Object.assign(new Error('invalid reflection date: ' + forDate), { code: 'invalid_date' })
  }
  const runsDir = reflectionRunsDir(stateDir)
  let entries
  try {
    entries = readdirSync(runsDir, { withFileTypes: true })
  } catch (error) {
    if (error && error.code === 'ENOENT') return 1
    throw error
  }
  let count = 0
  for (const entry of entries) {
    if (!entry || !entry.isDirectory()) continue
    try {
      const parsed = JSON.parse(readFileSync(join(runsDir, entry.name, 'run.json'), 'utf8'))
      if (parsed && parsed.runId === entry.name && parsed.forDate === forDate) count += 1
    } catch (error) {
      if (error && error.code === 'ENOENT') continue
      if (error instanceof SyntaxError) continue
      throw error
    }
  }
  return count + 1
}

export function emptyReflectionState() {
  return {
    schema: 2,
    timezone: REFLECTION_TIMEZONE,
    lastCompletedDate: null,
    lastPartialDate: null,
    lastRunId: null,
    lastStatus: null,
    lastAttemptAt: null,
    lastError: null,
    scheduleId: null,
    activeRunId: null,
    phase: 'idle',
    forDate: null,
    dueAt: null,
    attempts: 0,
    skipReason: null,
    updatedAt: null,
  }
}

export const REFLECTION_PHASES = Object.freeze(['idle', 'due', 'starting', 'running', 'completed', 'failed', 'skipped'])

/**
 * Human state machine for the status view. Persisted state is authoritative
 * when it belongs to the requested day; old state without phase is inferred.
 * A different day never inherits yesterday's completed/failed phase.
 */
export function deriveReflectionPhase(state, { forDate, today, dueAt, nowMs, enabled, activeRunId }: Record<string, any> = {}) {
  const targetDate = String(forDate || today || '')
  const raw = state && typeof state === 'object' ? state : {}
  const phase = REFLECTION_PHASES.includes(raw.phase) ? raw.phase : null
  const active = String(activeRunId || raw.activeRunId || '')
  if (enabled === false) return { phase: 'skipped', skipReason: raw.skipReason || 'reflection disabled' }
  if (active) {
    if (phase === 'starting') return { phase: 'starting' }
    if (phase === 'running' || raw.lastStatus === 'starting' || raw.lastStatus === 'running') {
      return { phase: phase === 'starting' ? 'starting' : 'running' }
    }
  }
  // No active run (no activeRunId and no lock handed in): a leftover
  // running/starting phase or lastStatus is a drifted record, not a live run.
  // Map it from the durable anchors instead of reporting a run that is gone.
  const staleActive = !active && (
    phase === 'starting' || phase === 'running' || raw.lastStatus === 'starting' || raw.lastStatus === 'running')
  if (staleActive) {
    if (raw.lastCompletedDate && targetDate && raw.lastCompletedDate >= targetDate) return { phase: 'completed' }
    return { phase: Number(nowMs) >= Number(dueAt) ? 'due' : 'idle' }
  }
  if (raw.forDate && raw.forDate !== targetDate) {
    return { phase: Number(nowMs) >= Number(dueAt) ? 'due' : 'idle' }
  }
  if (phase === 'due') return { phase }
  if (phase === 'idle') return { phase: Number(nowMs) >= Number(dueAt) ? 'due' : 'idle' }
  if (phase === 'starting' || phase === 'running') return { phase }
  if (phase === 'completed') return { phase: 'completed' }
  if (phase === 'failed') return { phase: 'failed' }
  if (phase === 'skipped') return { phase: 'skipped', skipReason: raw.skipReason || 'skipped' }
  if (raw.lastCompletedDate && targetDate && raw.lastCompletedDate >= targetDate) return { phase: 'completed' }
  if (raw.lastStatus === 'failed' || raw.lastStatus === 'timed_out' || raw.lastStatus === 'cancelled' || raw.lastError) return { phase: 'failed' }
  // "skipped" is a durable result too (the run was deliberately skipped), so it
  // must survive when the display phase is derived instead of persisted.
  if (raw.lastStatus === 'skipped' || raw.skipReason) return { phase: 'skipped', skipReason: raw.skipReason || 'skipped' }
  if (raw.lastStatus === 'starting') return { phase: 'starting' }
  if (raw.lastStatus === 'running') return { phase: 'running' }
  return { phase: Number(nowMs) >= Number(dueAt) ? 'due' : 'idle' }
}

export function readReflectionState(stateDir) {
  const base = emptyReflectionState()
  try {
    const parsed = JSON.parse(readFileSync(reflectionStatePath(stateDir), 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const merged = { ...base, ...parsed, schema: 2, timezone: REFLECTION_TIMEZONE }
      // Missing phase on an old state must stay null so status can infer it
      // from lastCompletedDate/lastStatus instead of treating it as idle.
      if (!Object.prototype.hasOwnProperty.call(parsed, 'phase')) merged.phase = null
      return merged
    }
  } catch (error) {
    if (error && error.code !== 'ENOENT') throw error
  }
  return base
}

export function writeReflectionState(stateDir, state) {
  ensurePrivateDir(reflectionsDir(stateDir))
  const next = {
    ...emptyReflectionState(),
    ...(state || {}),
    schema: 2,
    timezone: REFLECTION_TIMEZONE,
    updatedAt: Date.now(),
  }
  // phase and dueAt are derived at read time from the durable anchors (last
  // result, active run, success date). Persisting them let them drift out of
  // sync (e.g. activeRunId cleared while phase stayed "running"), so they are
  // stripped on write. Old files that still contain them are read compatibly;
  // readers must not trust the persisted values.
  const persisted = { ...next }
  delete persisted.phase
  delete persisted.dueAt
  writeFileAtomic(reflectionStatePath(stateDir), JSON.stringify(persisted, null, 2) + '\n')
  return next
}

export function readReflectionRun(stateDir, runId) {
  try {
    const parsed = JSON.parse(readFileSync(reflectionRunPath(stateDir, runId), 'utf8'))
    if (!parsed || parsed.runId !== runId) return null
    return parsed
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}

export function readReflectionLock(stateDir) {
  try {
    const parsed = JSON.parse(readFileSync(reflectionLockPath(stateDir), 'utf8'))
    if (!parsed || typeof parsed !== 'object') return null
    return parsed
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    return null
  }
}

export function acquireReflectionLock(stateDir, run) {
  ensurePrivateDir(reflectionsDir(stateDir))
  const lock = {
    runId: run.runId,
    forDate: run.forDate,
    attempt: run.attempt,
    startedAt: run.createdAt,
    deadlineAt: run.deadlineAt,
    executorSessionId: run.executorSessionId || null,
  }
  try {
    const fd = openSync(reflectionLockPath(stateDir), 'wx', 0o600)
    try {
      writeSync(fd, JSON.stringify(lock, null, 2) + '\n')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    return { ok: true, lock }
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      return { ok: false, lock: readReflectionLock(stateDir) }
    }
    throw error
  }
}

export function writeReflectionLock(stateDir, lock) {
  ensurePrivateDir(reflectionsDir(stateDir))
  writeFileAtomic(reflectionLockPath(stateDir), JSON.stringify(lock, null, 2) + '\n')
  return lock
}

export function removeReflectionLock(stateDir, runId) {
  const lock = readReflectionLock(stateDir)
  if (!lock) return false
  if (runId && lock.runId !== runId) return false
  try {
    unlinkSync(reflectionLockPath(stateDir))
    return true
  } catch (error) {
    if (error && error.code === 'ENOENT') return false
    throw error
  }
}

export function reflectionDate(ms = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: REFLECTION_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms))
  const value: Record<string, any> = {}
  for (const part of parts) value[part.type] = part.value
  return String(value.year) + '-' + String(value.month) + '-' + String(value.day)
}

export function isReflectionDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const ms = Date.parse(value + 'T00:00:00Z')
  if (!Number.isFinite(ms)) return false
  return new Date(ms).toISOString().slice(0, 10) === value
}

/** Upper bound for one reflection look-back window (two weeks). */
export const REFLECTION_WINDOW_MAX_MS = 14 * 24 * 60 * 60 * 1000

/**
 * Look-back window for a reflection run: from the previous successful
 * completion (or the cap floor) up to now.
 *
 * The old window was a fixed calendar day, so a missed day silently dropped out
 * of the next report. Anchoring on the last success makes every run cover the
 * gap since it, and the two-week cap stops a long outage from producing an
 * unreadable context.
 *
 * @param {object} input
 * @param {number} input.now - window end (epoch ms).
 * @param {number|null} [input.lastSuccessAt] - exact completion time of the previous successful run.
 * @param {string|null} [input.lastCompletedDate] - YYYY-MM-DD fallback when no exact time exists.
 * @returns {{start:number,end:number,truncatedByCap:boolean,source:string,dataQuality:string|null,capReason?:string}}
 */
export function reflectionLookbackWindow({ now, lastSuccessAt = null, lastCompletedDate = null }: Record<string, any> = {}) {
  const end = Number.isFinite(now) ? now : Date.now()
  const floor = end - REFLECTION_WINDOW_MAX_MS
  let candidate = null
  let source = 'fallback'
  let dataQuality = null
  if (Number.isFinite(lastSuccessAt)) {
    if (lastSuccessAt > end) dataQuality = 'future_last_success'
    else { candidate = lastSuccessAt; source = 'run_closed_at' }
  } else if (typeof lastCompletedDate === 'string' && lastCompletedDate) {
    if (isReflectionDate(lastCompletedDate)) {
      const dayStart = Date.parse(lastCompletedDate + 'T00:00:00+08:00')
      if (Number.isFinite(dayStart) && dayStart > end) dataQuality = 'future_last_success'
      else { candidate = dayStart; source = 'last_completed_date' }
    } else {
      dataQuality = 'invalid_last_completed_date'
    }
  } else if (lastCompletedDate !== null && lastCompletedDate !== undefined) {
    dataQuality = 'invalid_last_completed_date'
  } else {
    dataQuality = 'no_history'
  }
  if (candidate === null) {
    return { start: floor, end, truncatedByCap: false, source: 'fallback', dataQuality }
  }
  if (candidate < floor) {
    return { start: floor, end, truncatedByCap: true, source, dataQuality, capReason: 'max_window' }
  }
  return { start: candidate, end, truncatedByCap: false, source, dataQuality }
}

export function reflectionWindow(forDate, occurrenceAt) {
  if (!isReflectionDate(forDate)) throw new Error('invalid reflection date: ' + String(forDate))
  const start = Date.parse(forDate + 'T00:00:00+08:00')
  const dayEnd = start + REFLECTION_DAY_MS
  let end = dayEnd
  if (Number.isFinite(occurrenceAt) && occurrenceAt >= start && occurrenceAt < dayEnd) {
    end = occurrenceAt + 1
  }
  return { start, end }
}

export function reflectionManualPath(stateDir, forDate, nowMs = Date.now()) {
  if (!isReflectionDate(forDate)) throw new Error('invalid reflection date: ' + String(forDate))
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: REFLECTION_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(nowMs))
  const value: Record<string, any> = {}
  for (const part of parts) value[part.type] = part.value
  const hhmm = String(value.hour).padStart(2, '0') + String(value.minute).padStart(2, '0')
  const base = reflectionPaths(stateDir, forDate).manualPrefix + hhmm
  let file = base + '.md'
  for (let index = 2; index < 100 && existsSync(file); index += 1) file = base + '-' + index + '.md'
  return file
}

export function reflectionFileNames(forDate) {
  if (!isReflectionDate(forDate)) {
    throw Object.assign(new Error('invalid reflection date: ' + forDate), { code: 'invalid_date' })
  }
  return {
    final: forDate + '.md',
    partial: forDate + '.partial.md',
    manualPrefix: forDate + '.manual-',
  }
}

export function reflectionPaths(stateDir, forDate, options: Record<string, any> = {}) {
  if (!stateDir) throw new Error('stateDir is required')
  const names = reflectionFileNames(forDate)
  const root = reflectionsDir(stateDir)
  const runsDir = reflectionRunsDir(stateDir)
  const runId = options.runId ? String(options.runId) : ''
  const runDir = runId ? join(runsDir, runId) : ''
  return {
    root,
    final: join(root, names.final),
    partial: join(root, names.partial),
    manualPrefix: join(root, names.manualPrefix),
    runsDir,
    runDir,
    runFile: runDir ? join(runDir, 'run.json') : '',
    draft: runDir ? join(runDir, 'report.partial.md') : '',
    state: join(root, 'state.json'),
    lock: join(root, '.lock'),
  }
}

export function reflectionReportPath(run, status) {
  if (status === 'partial') return join(dirname(run.reportFinal), reflectionFileNames(run.forDate).partial)
  return run.reportFinal
}
