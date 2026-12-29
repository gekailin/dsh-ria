import { createHash } from 'node:crypto'
import {
  closeSync,
  chmodSync,
  createReadStream,
  createWriteStream,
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
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { constants as zlibConstants, createZstdCompress, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { RiaInvariantError, truncateUtf8 } from './rules.ts'

export type DailyLogChannel = 'supervisor-events' | 'judge-context' | 'audit'
export type LogEntry = Record<string, unknown>

export const JUDGE_CONTEXT_MAX_BYTES = 32 * 1024
const DAY_MS = 24 * 60 * 60 * 1000
const CHANNELS: DailyLogChannel[] = ['supervisor-events', 'judge-context', 'audit']
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const lastObservedDate = new Map<string, string>()
const maintainingRoots = new Set<string>()
let logTempSeq = 0

export function utcDate(at: number): string {
  return new Date(at).toISOString().slice(0, 10)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const NON_SECRET_TOKEN_KEY = /^(prompt|completion|total|max|input|output|cached|reasoning)_?tokens?$|^token_?(count|usage|budget|limit)$/i
const SENSITIVE_KEY = /(token|password|passwd|secret|api[_-]?key|authorization|cookie|credential)/i

function isSensitiveKey(key: string): boolean {
  if (NON_SECRET_TOKEN_KEY.test(key)) return false
  return SENSITIVE_KEY.test(key)
}

export function redactSecrets<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === 'string') {
    return value
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
      .replace(/\bsk-[A-Za-z0-9_-]{6,}/g, '[REDACTED]')
      .replace(/\b(api[_-]?key|password|passwd|secret|authorization)\s*([=:])\s*[^\s,;'"&]+/gi, '$1$2[REDACTED]') as T
  }
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Date) return value.toISOString() as T
  if (value instanceof Error) {
    return { name: value.name, message: redactSecrets(value.message, seen) } as T
  }
  if (seen.has(value)) return '[Circular]' as T
  seen.add(value)
  try {
    if (Array.isArray(value)) return value.map(item => redactSecrets(item, seen)) as T
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveKey(key) ? '[REDACTED]' : redactSecrets(item, seen)
    }
    return out as T
  } finally {
    seen.delete(value)
  }
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

function pickSummaryFields(entry: Record<string, unknown>): Record<string, unknown> {
  const meta: Record<string, unknown> = {}
  for (const key of ['event', 'stage', 'ticketId', 'executorId', 'requestId', 'planId']) {
    const val = entry[key]
    if (typeof val === 'string' && val.length <= 128) meta[key] = val
  }
  return meta
}

export function buildLogLine(channel: DailyLogChannel, entry: LogEntry, at: number): string {
  const redacted = redactSecrets(entry)
  if (channel !== 'judge-context') {
    return JSON.stringify({ ...redacted, ts: at })
  }
  const payload = { ...redacted }
  const digest = sha256Hex(JSON.stringify(payload))
  const full = JSON.stringify({ ...payload, ts: at, sha256: digest })
  if (Buffer.byteLength(full, 'utf8') <= JUDGE_CONTEXT_MAX_BYTES) return full
  const meta = pickSummaryFields(redacted)
  const hint = JSON.stringify(redacted)
  let budget = Math.max(0, JUDGE_CONTEXT_MAX_BYTES - 256)
  for (;;) {
    const preview = truncateUtf8(hint, budget)
    const compact = JSON.stringify({
      ...meta,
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

function assertValidDate(date: string): void {
  if (!DATE_RE.test(date)) {
    throw new RiaInvariantError(`invalid daily log date: ${date}`)
  }
}

function assertValidChannel(channel: string): asserts channel is DailyLogChannel {
  if (!isDailyLogChannel(channel)) {
    throw new RiaInvariantError(`invalid daily log channel: ${channel}`)
  }
}

function logDir(riaRoot: string, date: string): string {
  assertValidDate(date)
  return join(riaRoot, 'logs', date)
}

function logPath(riaRoot: string, date: string, channel: DailyLogChannel, compressed: boolean): string {
  assertValidChannel(channel)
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
  assertValidChannel(channel)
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
  if (!previous || date > previous) {
    lastObservedDate.set(riaRoot, date)
    if (previous && date > previous) {
      void maintainDailyLogs(riaRoot, at, retentionDays).catch(() => { /* logging must not break control flow */ })
    }
  }
}

function readFileIfExists(path: string): string | null {
  try { return readFileSync(path, 'utf8') } catch { return null }
}

function readZstdIfExists(path: string): string | null {
  if (!existsSync(path)) return null
  try {
    return zstdDecompressSync(readFileSync(path)).toString('utf8')
  } catch {
    return null
  }
}

function nonEmptyLines(text: string): string[] {
  return text.split('\n').filter(line => line.trim().length > 0)
}

/**
 * Compute the non-overlapping tail of `plainLines` relative to `existingLines` by finding
 * the longest suffix of `existingLines` that equals a prefix of `plainLines`.
 * Handles both pure rename-before-unlink crash windows (100% overlap) and crash windows
 * where additional entries were appended before recovery (partial overlap), without
 * collapsing legitimate duplicate lines or normal late backfills (0 overlap).
 */
function nonOverlappingTail(existingLines: readonly string[], plainLines: readonly string[]): string[] {
  const maxOverlap = Math.min(existingLines.length, plainLines.length)
  for (let k = maxOverlap; k > 0; k -= 1) {
    const start = existingLines.length - k
    let matched = true
    for (let i = 0; i < k; i += 1) {
      if (existingLines[start + i] !== plainLines[i]) {
        matched = false
        break
      }
    }
    if (matched) return plainLines.slice(k)
  }
  return [...plainLines]
}

export function readDailyLogsSync(
  riaRoot: string,
  channel: DailyLogChannel,
  date: string,
): LogEntry[] {
  assertValidChannel(channel)
  assertValidDate(date)
  const zstdPath = logPath(riaRoot, date, channel, true)
  const plainPath = logPath(riaRoot, date, channel, false)
  const zstd = readZstdIfExists(zstdPath)
  const plain = readFileIfExists(plainPath)
  if (zstd === null && plain === null) return []
  const zLines = zstd !== null ? nonEmptyLines(zstd) : []
  const pLines = plain !== null ? nonEmptyLines(plain) : []
  const lines = zLines.length === 0
    ? pLines
    : pLines.length === 0
      ? zLines
      : [...zLines, ...nonOverlappingTail(zLines, pLines)]
  const entries: LogEntry[] = []
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as unknown
      if (isRecord(parsed)) entries.push(parsed)
    } catch {
      // Ignore a partially written trailing line; the next append starts cleanly.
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
      .filter(entry => entry.isDirectory() && DATE_RE.test(entry.name))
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

function mergePayloadBytes(source: string, target: string): Buffer | null {
  const raw = readFileSync(source)
  if (!existsSync(target)) return raw
  try {
    const existing = zstdDecompressSync(readFileSync(target))
    if (existing.length === 0) return raw
    if (raw.length === 0) return null
    const zLines = nonEmptyLines(existing.toString('utf8'))
    const pLines = nonEmptyLines(raw.toString('utf8'))
    if (pLines.length === 0) return null
    const tail = nonOverlappingTail(zLines, pLines)
    if (tail.length === 0) return null
    const tailBuf = Buffer.from(tail.join('\n') + '\n', 'utf8')
    const needsNewline = existing[existing.length - 1] !== 0x0a
    return needsNewline ? Buffer.concat([existing, Buffer.from('\n'), tailBuf]) : Buffer.concat([existing, tailBuf])
  } catch {
    return raw
  }
}

function compressHistoryFileSync(riaRoot: string, date: string, file: string): string | null {
  const source = join(logDir(riaRoot, date), file)
  if (!existsSync(source)) return null
  const target = source + '.zstd'
  const merged = mergePayloadBytes(source, target)
  if (merged === null) {
    removeIfExists(source, [])
    return target
  }
  const compressed = zstdCompressSync(merged, { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } })
  const temp = `${target}.tmp-${process.pid}-${++logTempSeq}`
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

async function compressHistoryFileAsync(riaRoot: string, date: string, file: string): Promise<string | null> {
  const source = join(logDir(riaRoot, date), file)
  if (!existsSync(source)) return null
  const target = source + '.zstd'
  let merged: Buffer | null = null
  const hasExisting = existsSync(target)
  if (hasExisting) {
    merged = mergePayloadBytes(source, target)
    if (merged === null) {
      removeIfExists(source, [])
      return target
    }
  }
  const temp = `${target}.tmp-${process.pid}-${++logTempSeq}`
  try {
    const compressor = createZstdCompress({ params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } })
    const output = createWriteStream(temp, { mode: 0o600 })
    if (hasExisting && merged !== null) {
      await pipeline(Readable.from([merged]), compressor, output)
    } else {
      await pipeline(createReadStream(source), compressor, output)
    }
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
  if (maintainingRoots.has(riaRoot)) return { compressed: [], removed: [] }
  maintainingRoots.add(riaRoot)
  try {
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
            try {
              const target = await compressHistoryFileAsync(riaRoot, date, file)
              if (target) compressed.push(target)
            } catch { /* isolate per-file compression failure */ }
          }
        }
      }
    }
    return { compressed, removed }
  } finally {
    maintainingRoots.delete(riaRoot)
  }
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
  if (maintainingRoots.has(riaRoot)) return { compressed: [], removed: [] }
  maintainingRoots.add(riaRoot)
  try {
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
            try {
              const target = compressHistoryFileSync(riaRoot, date, file)
              if (target) compressed.push(target)
            } catch { /* isolate per-file compression failure */ }
          }
        }
      }
    }
    return { compressed, removed }
  } finally {
    maintainingRoots.delete(riaRoot)
  }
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
