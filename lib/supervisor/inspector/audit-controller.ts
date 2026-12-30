import { utcDate } from '../../storage/daily-logs.ts'
import type { StateConfigStore } from '../../storage/state-config.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { ReflectionAuditSettings, ReflectionRun, ReflectionSettings, RiaSettings } from '../../storage/types.ts'
import type { ClockPort, HostScheduleCreateRequest, HostSchedulePort, HostScheduleView, IdGeneratorPort } from '../ports.ts'
import type { CoreRuntime } from '../runtime/core-runtime.ts'
import { isValidDateString } from './report-json.ts'
import { INSPECTOR_SESSION_REVIEW_WORKFLOW } from './onboard-prompt.ts'
import { REFLECTION_TICKET_MARKER } from './markers.ts'
import { inspectorRootFor } from '../../executor/dsh/inspector-root.ts'

export { REFLECTION_TICKET_MARKER }
export const REFLECTION_SCHEDULE_MARKER = '[RIA_REFLECTION]'
export const REFLECTION_SCHEDULE_TITLE_PREFIX = '定期反思'

const REFLECTION_SCHEDULE_PROMPT = [
  `${REFLECTION_SCHEDULE_MARKER} 定期反思已到。`,
  '请为今天创建并派发一张只读 Inspector 反思审计工单（inspector: true，accessMode: \'read\'，driverId: \'dsh\'，workspaceCwd 为 riaRoot/inspectors），',
  '工单完成后由 ReflectionResultApplier 按 settings.reflection.audit 策略落盘并推送反思简报。',
  '不要启动业务执行者，也不要修改任何用户工作区。',
].join('')

export function buildReflectionAuditPrompt(input: { forDate: string; runId: string; audit: ReflectionAuditSettings }): string {
  const { forDate, runId, audit } = input
  const lines: string[] = []
  lines.push(`${REFLECTION_TICKET_MARKER} forDate=${forDate} runId=${runId}`)
  lines.push('你是阿汐的只读定期反思 Inspector。整个任务必须严格只读：不得修改任何文件、不得写入状态库、不得创建/取消/更新工单、不得调用 bash / write / edit 等写工具；不得调用 rebuildProjectionsFromLog 或其他自愈/热修逻辑。')
  lines.push('可用只读工具：ria_inspector_storage_read（只读查询 ticket_events / cognition_events / plans / verify_log_projections / supervisor-events / judge-context / audit）、6 个 ria_inspector_* 会话复盘工具（ria_inspector_list_sessions / ria_inspector_session_summary / ria_inspector_turn_outline / ria_inspector_read_turns / ria_inspector_diagnose / ria_inspector_search_events）以及只读 read / glob / grep。')
  lines.push(INSPECTOR_SESSION_REVIEW_WORKFLOW)
  lines.push('')
  lines.push('反思目标：')
  lines.push('- 回看近期失败、卡住、返工或反复出现的工单，提炼可复用的避坑经验（global 或 project:<workspaceId> scope）。')
  lines.push('- 检查记忆库是否有过时、矛盾或重复条目，给出清理/合并建议或安全动作。')
  lines.push('- 检查机制健康：调用 ria_inspector_storage_read(kind="verify_log_projections") 核验日志与物化投影一致性；若不一致，如实报告根因与证据，绝不静默修复。')
  lines.push('- 汇总面向 dsh-ria 开发者的路由/Gate/审批/状态机摩擦与改进建议。')
  lines.push('')
  lines.push('当前设置策略（仅作产出参考，最终落盘由 ReflectionResultApplier 决定）：')
  lines.push(`- experiences: ${audit.experiences}`)
  lines.push(`- cognitionMaintenance: ${audit.cognitionMaintenance}`)
  lines.push(`- checkSystemHealth: ${String(audit.checkSystemHealth)}`)
  lines.push(`- includeDevSuggestions: ${String(audit.includeDevSuggestions)}`)
  lines.push('')
  lines.push('最终回复必须是且仅是一个 JSON 代码块（```json ... ```），禁止附带额外解释。结构：')
  lines.push('{')
  lines.push('  "summary": "本次反思总结（必须非空）",')
  lines.push('  "healthFindings": [ { "title": "发现标题", "detail": "证据与影响", "severity": "critical|high|medium|low" } ],')
  lines.push('  "experiences": [ { "scope": "global|project:<workspaceId>", "kind": "experience", "title": "标题", "body": "内容", "reason": "提炼缘由" } ],')
  lines.push('  "cognitionActions": [')
  lines.push('    { "action": "retire", "cognitionId": "C-xx", "reason": "缘由" },')
  lines.push('    { "action": "merge", "targetCognitionId": "C-xx", "sourceCognitionIds": ["C-yy"], "title": "可选新标题", "body": "可选新内容", "reason": "缘由" }')
  lines.push('  ],')
  lines.push('  "devSuggestions": [ "面向 dsh-ria 开发者的改进建议" ],')
  lines.push('  "markdownReport": "可选：完整 Markdown 报告"')
  lines.push('}')
  lines.push('')
  lines.push('硬约束：')
  lines.push('- experiences 的 scope 只能是 global 或 project:<workspaceId>；严禁产出 user scope 或 important 字段。')
  lines.push('- cognitionActions 只能针对非 source=user 且 important=false 的条目；严禁试图修改 important、posTags、negTags。')
  lines.push('- 不得输出或建议修改用户规则；若目标不可安全修改请只在建议中说明。')
  lines.push('- 发现 verify_log_projections 为 false 时，必须写入 healthFindings，severity 取 critical，并说明未执行热修。')
  return lines.join('\n')
}

export interface InspectorAuditControllerDeps {
  core: CoreRuntime
  storage?: SupervisorStorage
  clock?: ClockPort
  ids?: IdGeneratorPort
  stateConfig?: StateConfigStore
  getSettings?: () => RiaSettings
}

export interface StartAuditOptions {
  forDate?: string
  force?: boolean
}

export type AuditStartReason = 'already_running' | 'already_completed' | 'already_failed' | 'creation_failed'

export interface AuditStartResult {
  started: boolean
  runId: string | null
  ticketId: string | null
  forDate: string
  reason?: AuditStartReason
  error?: string
}

/**
 * Owns the reflection run ledger and the one-shot system audit ticket. A same-date
 * reservation is written synchronously before any await so concurrent triggers cannot double-run.
 */
export class InspectorAuditController {
  private readonly core: CoreRuntime
  private readonly storage: SupervisorStorage
  private readonly clock: ClockPort
  private readonly ids: IdGeneratorPort
  private readonly getSettings: () => RiaSettings
  private readonly inflightForDates = new Set<string>()

  constructor(deps: InspectorAuditControllerDeps) {
    this.core = deps.core
    this.storage = deps.storage ?? deps.core.runtimeStorage
    this.clock = deps.clock ?? deps.core.clock
    this.ids = deps.ids ?? deps.core.ids
    this.getSettings = deps.getSettings ?? (() => this.core.stateConfig.read().settings)
  }

  private nextUniqueTicketId(): string {
    let ticketId = this.ids.next('T')
    for (let attempt = 0; attempt < 100 && this.storage.getTicket(ticketId) !== null; attempt += 1) {
      ticketId = this.ids.next('T')
    }
    return ticketId
  }

  async startAudit(options: StartAuditOptions = {}): Promise<AuditStartResult> {
    const now = this.clock.now()
    const rawDate = options.forDate
    if (rawDate !== undefined && !isValidDateString(rawDate)) {
      throw new Error(`forDate must be YYYY-MM-DD: ${rawDate}`)
    }
    const forDate = rawDate ?? utcDate(now)
    if (this.inflightForDates.has(forDate)) {
      return { started: false, runId: null, ticketId: null, forDate, reason: 'already_running' }
    }

    const runs = this.storage.listReflectionRuns().filter(run => run.forDate === forDate)
    const running = runs.find(run => run.status === 'running')
    if (running !== undefined) {
      if (running.ticketId !== null) {
        return { started: false, runId: running.runId, ticketId: running.ticketId, forDate, reason: 'already_running' }
      }
      // A reservation whose ticket creation never completed is an orphan from a crashed run.
      this.storage.putReflectionRun({
        ...running,
        status: 'failed',
        finishedAt: Math.max(now, running.startedAt),
        error: '反思工单创建中断',
      })
    }
    const completed = runs.find(run => run.status === 'completed')
    if (completed !== undefined && options.force !== true) {
      return { started: false, runId: completed.runId, ticketId: completed.ticketId, forDate, reason: 'already_completed' }
    }
    const failed = runs.find(run => run.status === 'failed')
    if (failed !== undefined && options.force !== true) {
      return { started: false, runId: failed.runId, ticketId: failed.ticketId, forDate, reason: 'already_failed' }
    }

    const runId = this.ids.next('R')
    const ticketId = this.nextUniqueTicketId()
    // FK on reflection_runs.ticket_id requires the ticket row to exist first; the
    // synchronous reservation still blocks concurrent same-date callers immediately.
    const reservation: ReflectionRun = {
      runId,
      forDate,
      ticketId: null,
      status: 'running',
      startedAt: now,
      finishedAt: null,
      error: null,
    }
    this.inflightForDates.add(forDate)
    this.storage.putReflectionRun(reservation)
    let createdTicketId: string | null = null
    try {
      const settings = this.getSettings()
      // Bind reflection_runs.ticket_id inside the same synchronous ticket-creation
      // transaction. The FK is DEFERRABLE INITIALLY DEFERRED, so the row may be
      // stamped before the ticket insert while COMMIT still verifies both rows.
      const committed = await this.core.submitTicketBatch({
        tickets: [{
          ticketId,
          goal: buildReflectionAuditPrompt({ forDate, runId, audit: settings.reflection.audit }),
          driverId: 'dsh',
          workspaceCwd: inspectorRootFor(this.storage.riaRoot),
          accessMode: 'read',
          inspector: true,
          origin: 'ria',
          topicTitle: `定期反思 ${forDate}`,
        }],
      }, {
        beforeCommit: () => {
          createdTicketId = ticketId
          this.storage.putReflectionRun({ ...reservation, ticketId })
        },
      })
      const ticket = committed.tickets.find(candidate => candidate.ticketId === ticketId) ?? null
      if (ticket === null) throw new Error('createTicket returned null')
      return { started: true, runId, ticketId: ticket.ticketId, forDate }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try {
        this.storage.putReflectionRun({
          ...reservation,
          ticketId: createdTicketId,
          status: 'failed',
          finishedAt: Math.max(this.clock.now(), now),
          error: message,
        })
      } catch { /* the original creation error is authoritative */ }
      return { started: false, runId, ticketId: createdTicketId, forDate, reason: 'creation_failed', error: message }
    } finally {
      this.inflightForDates.delete(forDate)
    }
  }
}

function defaultTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export function reflectionScheduleTitle(reflection: ReflectionSettings): string {
  return reflection.cadence === 'weekly'
    ? `${REFLECTION_SCHEDULE_TITLE_PREFIX}（每周 ${reflection.time}，星期 ${reflection.weekday}）`
    : `${REFLECTION_SCHEDULE_TITLE_PREFIX}（每日 ${reflection.time}）`
}

export function buildReflectionScheduleTiming(reflection: ReflectionSettings, timeZone: string): Record<string, unknown> {
  const time = reflection.time.length === 5 ? `${reflection.time}:00` : reflection.time
  if (reflection.cadence === 'weekly') {
    return { kind: 'weekly', weekly: { time, time_zone: timeZone, weekdays: [reflection.weekday] } }
  }
  return { kind: 'daily', daily: { time, time_zone: timeZone } }
}

function isReflectionScheduleView(view: HostScheduleView): boolean {
  if (view.prompt !== undefined && view.prompt.includes(REFLECTION_SCHEDULE_MARKER)) return true
  if (view.title !== undefined && view.title.startsWith(REFLECTION_SCHEDULE_TITLE_PREFIX)) return true
  return false
}

export interface ReflectionSchedulerDeps {
  hostSchedule?: HostSchedulePort
  getSettings: () => RiaSettings
  getChatSessionId: () => string | null
  /** IANA time zone sent to the DSH native scheduler; defaults to the host zone. */
  timeZone?: string
}

export interface ReflectionScheduleSyncResult {
  action: 'created' | 'updated' | 'deleted' | 'noop' | 'unsupported'
  scheduleId?: string
  reason?: string
}

/**
 * Idempotently mirrors settings.reflection into the single DSH-native recurring
 * schedule task. It never uses a timer: recurring execution is exclusively owned by
 * the host scheduler.
 */
export class ReflectionScheduler {
  private readonly deps: ReflectionSchedulerDeps
  private readonly timeZone: string

  constructor(deps: ReflectionSchedulerDeps) {
    this.deps = deps
    this.timeZone = deps.timeZone ?? defaultTimeZone()
  }

  async sync(): Promise<ReflectionScheduleSyncResult> {
    const host = this.deps.hostSchedule
    if (!host || typeof host.list !== 'function') {
      return { action: 'unsupported', reason: 'host_schedule_list_unavailable' }
    }
    const actorSessionId = this.deps.getChatSessionId() ?? ''
    const views = await host.list()
    const mine = views.filter(isReflectionScheduleView)

    const reflection = this.deps.getSettings().reflection
    if (!reflection.enabled) {
      if (mine.length === 0) return { action: 'noop' }
      for (const view of mine) {
        await host.delete(view.id, actorSessionId)
      }
      const first = mine[0]
      return first === undefined ? { action: 'noop' } : { action: 'deleted', scheduleId: first.id }
    }

    const title = reflectionScheduleTitle(reflection)
    const timing = buildReflectionScheduleTiming(reflection, this.timeZone)
    const prompt = REFLECTION_SCHEDULE_PROMPT
    const target = mine[0]
    for (const extra of mine.slice(1)) {
      await host.delete(extra.id, actorSessionId)
    }
    if (target === undefined) {
      if (typeof host.create !== 'function') return { action: 'unsupported', reason: 'host_schedule_create_unavailable' }
      const request: HostScheduleCreateRequest = {
        title,
        name: title,
        prompt,
        timing,
        ...(actorSessionId.length > 0 ? { target: { kind: 'session' as const, sessionId: actorSessionId } } : {}),
      }
      const created = await host.create(request, actorSessionId)
      return { action: 'created', scheduleId: created.id }
    }
    const promptMatches = target.prompt === undefined || target.prompt === prompt
    if (target.status === 'active' && target.title === title && promptMatches) {
      return { action: 'noop', scheduleId: target.id }
    }
    await host.edit({
      id: target.id,
      action: 'update',
      patch: { active: true, title, timing, prompt },
    }, actorSessionId)
    return { action: 'updated', scheduleId: target.id }
  }
}

export async function syncReflectionSchedule(deps: ReflectionSchedulerDeps): Promise<ReflectionScheduleSyncResult> {
  return new ReflectionScheduler(deps).sync()
}
