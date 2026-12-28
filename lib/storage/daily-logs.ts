import { createHash } from 'node:crypto'
import {
  closeSync,
  chmodSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { truncateUtf8 } from './rules.ts'

export type DailyLogChannel = 'supervisor-events' | 'judge-context' | 'audit'
export type LogEntry = Record<string, unknown>

export const JUDGE_CONTEXT_MAX_BYTES = 32 * 1024
const DAY_MS = 24 * 60 * 60 * 1000
const CHANNELS: DailyLogChannel[] = ['supervisor-events', 'judge-context', 'audit']
const lastObservedDate = new Map<string, string>()

export function utcDate(at: number): string {
  return new Date(at).toISOString().slice(0, 10)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const SENSITIVE_KEY = /(token|password|passwd|secret|api[_-]?key|authorization|cookie|credential)/i

export function redactSecrets<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === 'string') {
    return value
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
      .replace(/\bsk-[A-Za-z0-9_-]{6,}/g, '[REDACTED]') as T
  }
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]' as T
  seen.add(value)
  if (Array.isArray(value)) return value.map(item => redactSecrets(item, seen)) as T
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_KEY.test(key) ? '[REDACTED]' : redactSecrets(item, seen)
  }
  return out as T
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

export function buildLogLine(channel: DailyLogChannel, entry: LogEntry, at: number): string {
  const redacted = redactSecrets(entry)
  if (channel !== 'judge-context') {
    return JSON.stringify({ ts: at, ...redacted })
  }
  const payload = { ...redacted }
  const digest = sha256Hex(JSON.stringify(payload))
  const full = JSON.stringify({ ts: at, ...payload, sha256: digest })
  if (Buffer.byteLength(full, 'utf8') <= JUDGE_CONTEXT_MAX_BYTES) return full
  const hint = JSON.stringify(redacted)
  let budget = Math.max(0, JUDGE_CONTEXT_MAX_BYTES - 160)
  for (;;) {
    const preview = truncateUtf8(hint, budget)
    const compact = JSON.stringify({
      ts: at,
      truncated: true,
      preview,
      sha256: digest,
    })
    const bytes = Buffer.byteLength(compact, 'utf8')
    if (bytes <= JUDGE_CONTEXT_MAX_BYTES || budget === 0) return compact
    const excess = bytes - JUDGE_CONTEXT_MAX_BYTES
    budget = Math.max(0, budget - Math.max(excess, Math.ceil(budget / 4)))
  }
}

function logDir(riaRoot: string, date: string): string {
  return join(riaRoot, 'logs', date)
}

function logPath(riaRoot: string, date: string, channel: DailyLogChannel, compressed: boolean): string {
  return join(logDir(riaRoot, date), `${channel}.jsonl${compressed ? '.zstd' : ''}`)
}

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  try { chmodSync(path, 0o700) } catch { /* best effort on non-POSIX filesystems */ }
}

function fsyncFile(path: string): void {
  const fd = openSync(path, 'r+')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

export function appendDailyLog(
  riaRoot: string,
  channel: DailyLogChannel,
  entry: LogEntry,
  at = Date.now(),
  retentionDays = 90,
): void {
  const date = utcDate(at)
  const dir = logDir(riaRoot, date)
  ensureDir(dir)
  const file = logPath(riaRoot, date, channel, false)
  const line = buildLogLine(channel, entry, at) + '\n'
  const fd = openSync(file, 'a', 0o600)
  try {
    writeFileSync(fd, line, 'utf8')
  } finally {
    closeSync(fd)
  }
  try { chmodSync(file, 0o600) } catch { /* best effort */ }
  const previous = lastObservedDate.get(riaRoot)
  lastObservedDate.set(riaRoot, date)
  if (previous && previous !== date) {
    void maintainDailyLogs(riaRoot, at, retentionDays).catch(() => { /* logging must not break control flow */ })
  }
}

function readFileIfExists(path: string): string | null {
  try { return readFileSync(path, 'utf8') } catch { return null }
}

export function readDailyLogsSync(
  riaRoot: string,
  channel: DailyLogChannel,
  date: string,
): LogEntry[] {
  const zstdPath = logPath(riaRoot, date, channel, true)
  const plainPath = logPath(riaRoot, date, channel, false)
  const chunks: string[] = []
  if (existsSync(zstdPath)) {
    chunks.push(zstdDecompressSync(readFileSync(zstdPath)).toString('utf8'))
  }
  const plain = readFileIfExists(plainPath)
  if (plain !== null) chunks.push(plain)
  if (chunks.length === 0) return []
  const entries: LogEntry[] = []
  for (const content of chunks) {
    for (const line of content.split('\n')) {
      if (line.trim().length === 0) continue
      try {
        const parsed = JSON.parse(line) as unknown
        if (isRecord(parsed)) entries.push(parsed)
      } catch {
        // Ignore a partially written trailing line; the next append starts cleanly.
      }
    }
  }
  return entries
}

export async function readDailyLogs(
  riaRoot: string,
  channel: DailyLogChannel,
  date: string,
): Promise<LogEntry[]> {
  return readDailyLogsSync(riaRoot, channel, date)
}

export function listLogDates(riaRoot: string): string[] {
  const root = join(riaRoot, 'logs')
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name))
      .map(entry => entry.name)
      .sort()
  } catch {
    return []
  }
}

function removeIfExists(path: string, removed: string[]): void {
  try {
    unlinkSync(path)
    removed.push(path)
  } catch {
    // File may already have been moved or removed.
  }
}

function compressHistoryFile(riaRoot: string, date: string, file: string): string | null {
  const source = join(logDir(riaRoot, date), file)
  const target = source + '.zstd'
  if (existsSync(target)) {
    removeIfExists(source, [])
    return target
  }
  const raw = readFileSync(source)
  const compressed = zstdCompressSync(raw, { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } })
  const temp = `${target}.tmp-${process.pid}`
  try {
    writeFileSync(temp, compressed, { mode: 0o600 })
    fsyncFile(temp)
    renameSync(temp, target)
    removeIfExists(source, [])
    return target
  } catch (error) {
    try { unlinkSync(temp) } catch { /* ignore */ }
    throw error
  }
}

export interface MaintainDailyLogsResult {
  compressed: string[]
  removed: string[]
}

export async function maintainDailyLogs(
  riaRoot: string,
  now = Date.now(),
  retentionDays = 90,
): Promise<MaintainDailyLogsResult> {
  return maintainDailyLogsSync(riaRoot, now, retentionDays)
}

/** Exposed for startup wiring and diagnostics. */
export function cleanupLogTemps(riaRoot: string): string[] {
  const removed: string[] = []
  for (const date of listLogDates(riaRoot)) {
    const dir = logDir(riaRoot, date)
    let files: string[] = []
    try { files = readdirSync(dir) } catch { continue }
    for (const file of files) {
      if (file.includes('.tmp-')) removeIfExists(join(dir, file), removed)
    }
  }
  return removed
}

/** Synchronous version used by callers that cannot await lazy maintenance. */
export function maintainDailyLogsSync(
  riaRoot: string,
  now = Date.now(),
  retentionDays = 90,
): MaintainDailyLogsResult {
  const today = utcDate(now)
  const keepDays = Number.isFinite(retentionDays) && retentionDays >= 1 ? Math.floor(retentionDays) : 90
  const cutoff = utcDate(now - (keepDays - 1) * DAY_MS)
  const compressed: string[] = []
  const removed: string[] = []
  for (const date of listLogDates(riaRoot)) {
    const dir = logDir(riaRoot, date)
    let files: string[] = []
    try { files = readdirSync(dir) } catch { continue }
    if (date < cutoff) {
      for (const file of files) removeIfExists(join(dir, file), removed)
      try { rmdirSync(dir) } catch { /* directory not empty or already gone */ }
      continue
    }
    if (date < today) {
      for (const file of files) {
        if (file.includes('.tmp-')) {
          removeIfExists(join(dir, file), removed)
          continue
        }
        if (file.endsWith('.jsonl')) {
          const target = compressHistoryFile(riaRoot, date, file)
          if (target) compressed.push(target)
        }
      }
    }
  }
  return { compressed, removed }
}

export function isDailyLogChannel(value: string): value is DailyLogChannel {
  return (CHANNELS as string[]).includes(value)
}

export function logChannelNames(): DailyLogChannel[] {
  return [...CHANNELS]
}

/** Returns true when the file is a regular log file (used by diagnostics). */
export function isRegularLogFile(path: string): boolean {
  try { return statSync(path).isFile() } catch { return false }
}
