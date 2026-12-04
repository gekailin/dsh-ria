// Read persisted DSH session archives (.zstd) for daily reflection.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

export function normalizeEvents(records) {
  if (!Array.isArray(records)) return []
  const events = []
  for (const raw of records) {
    const event = raw && raw.type === 'event' && raw.event && typeof raw.event === 'object' ? raw.event : raw
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') continue
    if (event.type === 'session') continue
    events.push(event)
  }
  return events
}


// Locate a persisted session log without decompressing it. Callers that only
// need to know whether a log could contain a window event can use mtimeMs as a
// cheap necessary condition before paying for a decompression.
export function sessionArchiveInfo(sessionId, options: Record<string, any> = {}) {
  const id = String(sessionId || '')
  const empty = { file: undefined, mtimeMs: undefined }
  if (!id) return empty
  const dshHome = String(options.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh'))
  const root = join(dshHome, 'sessions')
  let workspaces = []
  try { workspaces = readdirSync(root) } catch { return empty }
  for (const workspace of workspaces) {
    const candidate = join(root, workspace, id, 'session.v4.jsonl.zstd')
    try {
      const stat = statSync(candidate)
      if (stat.isFile()) return { file: candidate, mtimeMs: stat.mtimeMs }
    } catch {
      // Not this workspace.
    }
  }
  return empty
}

export function readArchiveSession(sessionId, options: Record<string, any> = {}) {
  const id = String(sessionId || '')
  if (!id) return { events: [], corruptFrames: 0, file: undefined, compressedBytes: 0, decompressedBytes: 0 }
  const info = sessionArchiveInfo(id, options)
  const file = info.file
  if (!file) return { events: [], corruptFrames: 0, file: undefined, compressedBytes: 0, decompressedBytes: 0 }
  let buffer
  try { buffer = readFileSync(file) } catch { return { events: [], corruptFrames: 0, file, compressedBytes: 0, decompressedBytes: 0 } }
  const starts = []
  for (let index = 0; index <= buffer.length - ZSTD_MAGIC.length; index += 1) {
    if (buffer[index] === 0x28 && buffer[index + 1] === 0xb5 && buffer[index + 2] === 0x2f && buffer[index + 3] === 0xfd) starts.push(index)
  }
  let corruptFrames = 0
  let compressedBytes = 0
  let decompressedBytes = 0
  const lines = []
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index]
    const end = index + 1 < starts.length ? starts[index + 1] : buffer.length
    const frame = buffer.subarray(start, end)
    compressedBytes += frame.length
    try {
      const raw = zstdDecompressSync(frame)
      decompressedBytes += raw.length
      for (const line of raw.toString('utf8').split('\n')) if (line.trim()) lines.push(line)
    } catch {
      corruptFrames += 1
    }
  }
  const events = []
  for (const line of lines) {
    try {
      const value = JSON.parse(line)
      if (value && typeof value === 'object') events.push(value)
    } catch {
      corruptFrames += 1
    }
  }
  return { events: normalizeEvents(events), corruptFrames, file, compressedBytes, decompressedBytes }
}
