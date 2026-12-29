import type {
  DshHostContext,
  DshScheduleCatalogEntry,
  DshScheduleCreateRequest,
  DshScheduleEditResult,
  DshScheduleEditRequest,
  DshSchedulePatch,
  DshScheduleService,
  DshScheduleTiming,
} from './host-types.ts'

export interface DshHostScheduleView {
  id: string
  status: 'active' | 'paused' | 'ended'
  lastDelivery?: { messageId: string; scheduledAt?: number; deliveredAt?: number } | null
  title?: string
  prompt?: string
  timing?: DshScheduleTiming
}

export interface DshHostScheduleEditRequest {
  id: string
  action: 'update' | 'delete'
  patch?: { active?: boolean; title?: string; timing?: unknown; prompt?: string }
}

export interface DshHostScheduleCreateRequest {
  id?: string
  name?: string
  title?: string
  prompt: string
  timing?: unknown
  target?: { kind: 'session'; sessionId: string }
  actorSessionId?: string
}

export class DshScheduleConflictError extends Error {
  override readonly name = 'DshScheduleConflictError'
  constructor() {
    super('schedule_conflict')
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isScheduleService(source: DshHostContext | DshScheduleService): source is DshScheduleService {
  return 'create' in source && 'view' in source && 'edit' in source
}

function normalizeTime(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('schedule time must be a string')
  const matched = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(raw.trim())
  if (!matched) throw new Error(`invalid schedule time: ${raw}`)
  const hour = (matched[1] ?? '0').padStart(2, '0')
  const minute = matched[2] ?? '00'
  const second = matched[3] ?? '00'
  const fraction = matched[4]
  return `${hour}:${minute}:${second}${fraction === undefined ? '' : `.${fraction}`}`
}

function normalizeTimeZone(record: Record<string, unknown>): string {
  const zone = record.time_zone ?? record.timeZone
  if (typeof zone === 'string' && zone.length > 0) return zone
  return 'UTC'
}

type DshAtInput = Extract<DshScheduleTiming, { kind: 'at' }>['at']

function normalizeIsoInstant(raw: unknown): DshAtInput {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new Error('schedule at must be a finite epoch millisecond value')
    return new Date(raw).toISOString()
  }
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) throw new Error('schedule at must be a valid date')
    return raw.toISOString()
  }
  if (typeof raw === 'string') {
    if (raw.trim().length === 0) throw new Error('schedule at must not be empty')
    return raw
  }
  if (isRecord(raw)) {
    const date = raw.date
    const time = raw.time
    const zone = raw.time_zone ?? raw.timeZone
    if (typeof date === 'string' && typeof time === 'string' && typeof zone === 'string') {
      return { date, time, time_zone: zone }
    }
  }
  throw new Error('unsupported schedule at value')
}

export function normalizeDshScheduleTiming(value: unknown): DshScheduleTiming {
  if (!isRecord(value)) throw new Error('schedule timing is required')
  const kind = value.kind
  if (kind === 'after') {
    const seconds = value.after_seconds ?? value.afterSeconds
    if (typeof seconds !== 'number') throw new Error('schedule after timing requires after_seconds')
    return { kind: 'after', after_seconds: seconds }
  }
  if (kind === 'at') {
    return { kind: 'at', at: normalizeIsoInstant(value.at) }
  }
  if (kind === 'every') {
    const seconds = value.every_seconds ?? value.everySeconds
    if (typeof seconds !== 'number') throw new Error('schedule every timing requires every_seconds')
    return { kind: 'every', every_seconds: seconds }
  }
  if (kind === 'daily') {
    if (isRecord(value.daily)) {
      return {
        kind: 'daily',
        daily: {
          time: normalizeTime(value.daily.time),
          time_zone: normalizeTimeZone(value.daily),
        },
      }
    }
    return {
      kind: 'daily',
      daily: { time: normalizeTime(value.time), time_zone: normalizeTimeZone(value) },
    }
  }
  if (kind === 'weekly') {
    const source = isRecord(value.weekly) ? value.weekly : value
    const rawWeekdays = source.weekdays
    const weekdays = Array.isArray(rawWeekdays)
      ? rawWeekdays.filter((item): item is number => typeof item === 'number')
      : typeof source.weekday === 'number'
        ? [source.weekday]
        : []
    if (weekdays.length === 0) throw new Error('schedule weekly timing requires weekdays')
    return {
      kind: 'weekly',
      weekly: {
        time: normalizeTime(source.time),
        time_zone: normalizeTimeZone(source),
        weekdays,
      },
    }
  }
  if (kind === 'cron') {
    const source = isRecord(value.cron) ? value.cron : value
    if (typeof source.expression !== 'string') throw new Error('schedule cron timing requires an expression')
    return {
      kind: 'cron',
      cron: { expression: source.expression, time_zone: normalizeTimeZone(source) },
    }
  }
  if (kind === 'rrule') {
    const source = isRecord(value.rrule) ? value.rrule : value
    const rrule = source.rrule
    if (typeof rrule !== 'string') throw new Error('schedule rrule timing requires an rrule string')
    return { kind: 'rrule', rrule }
  }
  throw new Error(`unsupported schedule timing kind: ${String(kind)}`)
}

function parseIsoMs(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function isNotFound(result: DshScheduleEditResult): boolean {
  return 'code' in result && result.code === 'schedule_not_found'
}

function toView(entry: DshScheduleCatalogEntry): DshHostScheduleView {
  const view: DshHostScheduleView = {
    id: entry.id,
    status: entry.status,
    ...(entry.title === undefined ? {} : { title: entry.title }),
    ...(entry.prompt === undefined ? {} : { prompt: entry.prompt }),
  }
  const timing = timingFromEntry(entry)
  if (timing !== undefined) view.timing = timing
  if (entry.lastDelivery !== undefined) {
    const scheduledAt = parseIsoMs(entry.lastDelivery.scheduledAt)
    const deliveredAt = parseIsoMs(entry.lastDelivery.deliveredAt)
    view.lastDelivery = {
      messageId: entry.lastDelivery.messageId,
      ...(scheduledAt === undefined ? {} : { scheduledAt }),
      ...(deliveredAt === undefined ? {} : { deliveredAt }),
    }
  }
  return view
}

function timingFromEntry(entry: DshScheduleCatalogEntry): DshScheduleTiming | undefined {
  switch (entry.kind) {
    case 'after':
      return typeof entry.afterSeconds === 'number' ? { kind: 'after', after_seconds: entry.afterSeconds } : undefined
    case 'at':
      return typeof entry.scheduledAt === 'string' && entry.scheduledAt.length > 0
        ? { kind: 'at', at: entry.scheduledAt }
        : undefined
    case 'every':
      return typeof entry.everySeconds === 'number' ? { kind: 'every', every_seconds: entry.everySeconds } : undefined
    case 'daily':
      return typeof entry.time === 'string' && typeof entry.timeZone === 'string'
        ? { kind: 'daily', daily: { time: entry.time, time_zone: entry.timeZone } }
        : undefined
    case 'weekly':
      return typeof entry.time === 'string' && typeof entry.timeZone === 'string' && Array.isArray(entry.weekdays)
        ? { kind: 'weekly', weekly: { time: entry.time, time_zone: entry.timeZone, weekdays: [...entry.weekdays] } }
        : undefined
    case 'cron':
      return typeof entry.expression === 'string' && typeof entry.timeZone === 'string'
        ? { kind: 'cron', cron: { expression: entry.expression, time_zone: entry.timeZone } }
        : undefined
    case 'rrule':
      return typeof entry.rrule === 'string' ? { kind: 'rrule', rrule: entry.rrule } : undefined
    default:
      return undefined
  }
}

export class DshHostSchedulePort {
  private readonly schedule: DshScheduleService | undefined

  constructor(source: DshHostContext | DshScheduleService) {
    if (isScheduleService(source)) this.schedule = source
    else this.schedule = source.schedule
  }

  get available(): boolean {
    return this.schedule !== undefined
  }

  private requireSchedule(): DshScheduleService {
    if (!this.schedule) throw new Error('DSH schedule service is unavailable')
    return this.schedule
  }

  private actorOf(actorSessionId: string): string | undefined {
    return actorSessionId.length > 0 ? actorSessionId : undefined
  }

  async view(input: { id: string }): Promise<DshHostScheduleView | null> {
    const result = await this.requireSchedule().view({ id: input.id })
    if ('code' in result) return null
    return toView(result)
  }

  async list(): Promise<DshHostScheduleView[]> {
    const schedule = this.requireSchedule()
    let entries: readonly DshScheduleCatalogEntry[] = []
    if (typeof schedule.catalog === 'function') {
      entries = await schedule.catalog()
    } else if (typeof schedule.list === 'function') {
      entries = (await schedule.list()).items
    }
    return entries.map(toView)
  }

  async create(req: DshHostScheduleCreateRequest, actorSessionId: string): Promise<{ id: string }> {
    const schedule = this.requireSchedule()
    const title = (req.title ?? req.name ?? req.prompt).trim().slice(0, 120)
    if (title.length === 0) throw new Error('schedule title is required')
    const request: DshScheduleCreateRequest = {
      title,
      prompt: req.prompt,
      timing: normalizeDshScheduleTiming(req.timing),
      ...(req.target !== undefined ? { target: { kind: req.target.kind, sessionId: req.target.sessionId } } : {}),
    }
    const entry = await schedule.create(request, this.actorOf(actorSessionId))
    return { id: entry.id }
  }

  async edit(req: DshHostScheduleEditRequest, actorSessionId: string): Promise<void> {
    const schedule = this.requireSchedule()
    const actor = this.actorOf(actorSessionId)
    if (req.action === 'delete') {
      const result = await schedule.edit({ id: req.id, action: 'delete' }, actor)
      if (isNotFound(result)) return
      if ('code' in result && result.code === 'schedule_conflict') throw new DshScheduleConflictError()
      return
    }
    const patch: DshSchedulePatch = {
      ...(req.patch?.active === undefined ? {} : { active: req.patch.active }),
      ...(req.patch?.title === undefined ? {} : { title: req.patch.title }),
      ...(req.patch?.prompt === undefined ? {} : { prompt: req.patch.prompt }),
      ...(req.patch?.timing === undefined ? {} : { timing: normalizeDshScheduleTiming(req.patch.timing) }),
    }
    const result = await schedule.edit({ id: req.id, action: 'update', patch }, actor)
    if (isNotFound(result)) return
    if ('code' in result && result.code === 'schedule_conflict') throw new DshScheduleConflictError()
  }

  async delete(id: string, actorSessionId: string): Promise<void> {
    const schedule = this.requireSchedule()
    const result = await schedule.edit({ id, action: 'delete' }, this.actorOf(actorSessionId))
    if (isNotFound(result)) return
    if ('code' in result && result.code === 'schedule_conflict') throw new DshScheduleConflictError()
  }
}
