import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { RiaInvariantError, isAsyncFunction, isThenable } from './rules.ts'
import type {
  AcpDriverConfig,
  ChannelSettings,
  DriversConfig,
  ReflectionAuditSettings,
  ReflectionSettings,
  RiaSettings,
  StateConfig,
  StyleSettings,
} from './types.ts'

const DEFAULTS: StateConfig = {
  role: 'master',
  chatSessionId: null,
  settings: {
    observeAutoApprove: false,
    approvalPolicy: 'default',
    contextAssist: false,
    allowHighRiskSessionOps: false,
    style: { enabled: false, preset: 'warm', custom: '' },
    reflection: {
      enabled: false,
      cadence: 'daily',
      time: '09:00',
      weekday: 1,
      audit: {
        experiences: 'review',
        cognitionMaintenance: 'suggest',
        checkSystemHealth: true,
        includeDevSuggestions: true,
        notifyChat: 'always',
        archiveReport: true,
      },
    },
    channels: { maxChars: 2000, paused: false },
    logRetentionDays: 90,
  },
  drivers: { acp: {}, remoteDsh: {} },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) return null
  return [...value]
}

function stringRecord(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') return null
    out[key] = item
  }
  return out
}

function normalizeStyle(raw: unknown): StyleSettings {
  const record = isRecord(raw) ? raw : {}
  const preset = record.preset === 'concise' || record.preset === 'warm' || record.preset === 'formal' || record.preset === 'playful'
    ? record.preset
    : 'warm'
  return {
    enabled: bool(record.enabled, false),
    preset,
    custom: stringOr(record.custom, ''),
  }
}

function normalizeAudit(raw: unknown): ReflectionAuditSettings {
  const record = isRecord(raw) ? raw : {}
  const experiences = record.experiences === 'auto' || record.experiences === 'off' || record.experiences === 'review'
    ? record.experiences
    : 'review'
  const maintenance = record.cognitionMaintenance === 'auto_non_user' || record.cognitionMaintenance === 'off' || record.cognitionMaintenance === 'suggest'
    ? record.cognitionMaintenance
    : 'suggest'
  const notify = record.notifyChat === 'always' || record.notifyChat === 'on_findings' || record.notifyChat === 'never'
    ? record.notifyChat
    : 'always'
  return {
    experiences,
    cognitionMaintenance: maintenance,
    checkSystemHealth: bool(record.checkSystemHealth, true),
    includeDevSuggestions: bool(record.includeDevSuggestions, true),
    notifyChat: notify,
    archiveReport: bool(record.archiveReport, true),
  }
}

function normalizeReflection(raw: unknown): ReflectionSettings {
  const record = isRecord(raw) ? raw : {}
  const time = typeof record.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(record.time) ? record.time : '09:00'
  const weekday = typeof record.weekday === 'number' && Number.isInteger(record.weekday) && record.weekday >= 1 && record.weekday <= 7
    ? record.weekday
    : 1
  return {
    enabled: bool(record.enabled, false),
    cadence: record.cadence === 'weekly' ? 'weekly' : 'daily',
    time,
    weekday,
    audit: normalizeAudit(record.audit),
  }
}

function normalizeChannels(raw: unknown): ChannelSettings {
  const record = isRecord(raw) ? raw : {}
  return {
    maxChars: positiveInteger(record.maxChars, 2000),
    paused: bool(record.paused, false),
  }
}

function normalizeSettings(raw: unknown): RiaSettings {
  const record = isRecord(raw) ? raw : {}
  return {
    observeAutoApprove: bool(record.observeAutoApprove, false),
    approvalPolicy: record.approvalPolicy === 'strict' ? 'strict' : 'default',
    contextAssist: bool(record.contextAssist, false),
    allowHighRiskSessionOps: bool(record.allowHighRiskSessionOps, false),
    style: normalizeStyle(record.style),
    reflection: normalizeReflection(record.reflection),
    channels: normalizeChannels(record.channels),
    logRetentionDays: positiveInteger(record.logRetentionDays, 90),
  }
}

function isValidDriverLogicalName(name: string): boolean {
  return name.trim().length > 0 && !name.includes(':')
}

function normalizeDrivers(raw: unknown): DriversConfig {
  const record = isRecord(raw) ? raw : {}
  const drivers: DriversConfig = { acp: {}, remoteDsh: {} }
  const acpRaw = isRecord(record.acp) ? record.acp : {}
  for (const [name, value] of Object.entries(acpRaw)) {
    if (!isValidDriverLogicalName(name)) continue
    if (!isRecord(value) || typeof value.command !== 'string' || value.command.trim().length === 0) continue
    const args = stringArray(value.args)
    const env = value.env === undefined ? undefined : stringRecord(value.env)
    const entry: AcpDriverConfig = { command: value.command }
    if (args !== null) entry.args = args
    if (env != null) entry.env = env
    drivers.acp = { ...(drivers.acp ?? {}), [name]: entry }
  }
  const remoteRaw = isRecord(record.remoteDsh) ? record.remoteDsh : {}
  for (const [name, value] of Object.entries(remoteRaw)) {
    if (!isValidDriverLogicalName(name)) continue
    if (!isRecord(value)) continue
    const copy: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) copy[key] = item
    drivers.remoteDsh = { ...(drivers.remoteDsh ?? {}), [name]: copy }
  }
  return drivers
}

export function createDefaultStateConfig(): StateConfig {
  return structuredClone(DEFAULTS)
}

export function normalizeStateConfig(raw: unknown): StateConfig {
  const record = isRecord(raw) ? raw : {}
  const role = record.role === 'relay' ? 'relay' : 'master'
  const chatSessionId = typeof record.chatSessionId === 'string' && record.chatSessionId.trim().length > 0
    ? record.chatSessionId
    : null
  return {
    role,
    chatSessionId,
    settings: normalizeSettings(record.settings),
    drivers: normalizeDrivers(record.drivers),
  }
}

let tempCounter = 0

export function writeAtomic(filePath: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.tmp-${process.pid}-${++tempCounter}`
  let fd: number | null = null
  try {
    fd = openSync(tempPath, 'w', mode)
    writeFileSync(fd, content, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(tempPath, filePath)
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
    try { unlinkSync(tempPath) } catch { /* ignore */ }
    throw error
  }
}

export function cleanupStateTmp(riaRoot: string): string[] {
  const removed: string[] = []
  let entries: string[] = []
  try {
    entries = readdirSync(riaRoot)
  } catch {
    return removed
  }
  for (const name of entries) {
    if (
      name.startsWith('state.json.tmp-')
      || name.startsWith('state.json.zstd.tmp-')
      || name.startsWith('AGENTS.md.tmp-')
    ) {
      try {
        unlinkSync(join(riaRoot, name))
        removed.push(name)
      } catch {
        // Startup cleanup is best-effort.
      }
    }
  }
  return removed
}

function assertSyncMutator(mutator: unknown): asserts mutator is (current: StateConfig) => StateConfig | void {
  if (typeof mutator !== 'function') throw new RiaInvariantError('updateStateConfig() requires a mutator function')
  if (isAsyncFunction(mutator)) {
    throw new RiaInvariantError('updateStateConfig() rejects AsyncFunction mutators')
  }
}

export function readStateConfig(riaRoot: string): StateConfig {
  const path = join(riaRoot, 'state.json')
  try {
    if (!existsSync(path)) return createDefaultStateConfig()
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return normalizeStateConfig(raw)
  } catch {
    return createDefaultStateConfig()
  }
}

function readStrictStateConfig(riaRoot: string): StateConfig {
  const path = join(riaRoot, 'state.json')
  if (!existsSync(path)) return createDefaultStateConfig()
  const rawText = readFileSync(path, 'utf8')
  try {
    const raw = JSON.parse(rawText) as unknown
    return normalizeStateConfig(raw)
  } catch (error) {
    const backup = `${path}.corrupt-${Date.now()}`
    try { writeFileSync(backup, rawText, { mode: 0o600 }) } catch { /* best effort backup */ }
    throw new RiaInvariantError(
      `state.json is corrupt (backed up to ${backup}): ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

export function mutateStateConfig(
  riaRoot: string,
  mutator: (current: StateConfig) => StateConfig | void,
): StateConfig {
  assertSyncMutator(mutator)
  const current = structuredClone(readStrictStateConfig(riaRoot))
  const result = mutator(current)
  if (isThenable(result)) throw new RiaInvariantError('updateStateConfig() rejects asynchronous return values')
  const next = normalizeStateConfig(result === undefined ? current : result)
  writeAtomic(join(riaRoot, 'state.json'), JSON.stringify(next, null, 2) + '\n', 0o600)
  return next
}

export function updateStateConfig(
  riaRoot: string,
  mutator: (current: StateConfig) => StateConfig | void,
): StateConfig {
  return mutateStateConfig(riaRoot, mutator)
}

export class StateConfigStore {
  readonly riaRoot: string
  readonly path: string
  private readonly listeners = new Set<(config: StateConfig) => void>()

  constructor(riaRoot: string) {
    this.riaRoot = riaRoot
    this.path = join(riaRoot, 'state.json')
    cleanupStateTmp(riaRoot)
  }

  read(): StateConfig {
    return readStateConfig(this.riaRoot)
  }

  updateStateConfig(mutator: (current: StateConfig) => StateConfig | void): StateConfig {
    const next = mutateStateConfig(this.riaRoot, mutator)
    this.notify(next)
    return next
  }

  write(config: StateConfig): StateConfig {
    const next = normalizeStateConfig(config)
    writeAtomic(this.path, JSON.stringify(next, null, 2) + '\n', 0o600)
    this.notify(next)
    return next
  }

  /** Subscribe to state writes; listeners run synchronously after the atomic write with failures isolated. */
  subscribe(listener: (config: StateConfig) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private notify(config: StateConfig): void {
    for (const listener of [...this.listeners]) {
      try { listener(config) } catch { /* observers must not fail a committed state write */ }
    }
  }
}
