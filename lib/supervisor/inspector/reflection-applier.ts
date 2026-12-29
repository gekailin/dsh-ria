import { join } from 'node:path'
import { appendDailyLog } from '../../storage/daily-logs.ts'
import { writeAtomic } from '../../storage/state-config.ts'
import type { StateConfigStore } from '../../storage/state-config.ts'
import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type {
  Cognition,
  CognitionEventDraft,
  ReflectionAuditSettings,
  ReflectionRun,
  RiaSettings,
  Ticket,
} from '../../storage/types.ts'
import type { ChatOutboundPort, ClockPort } from '../ports.ts'
import type { CoreRuntime } from '../runtime/core-runtime.ts'
import { extractStructuredObject, isRecord, isValidDateString } from './report-json.ts'

export type ReflectionExperienceScope = 'global' | `project:${string}`
export type ReflectionExperienceKind = 'experience' | 'rule' | 'fact'

export interface ReflectionHealthFinding {
  title: string
  detail?: string
  severity?: string
}

export interface ReflectionExperienceDraft {
  scope: ReflectionExperienceScope
  kind: ReflectionExperienceKind
  title: string
  body: string
  reason: string
}

export interface ReflectionCognitionAction {
  action: 'retire' | 'merge'
  cognitionId?: string
  targetCognitionId?: string
  sourceCognitionIds?: string[]
  reason?: string
  title?: string
  body?: string
  /** User-sovereign fields found anywhere in the raw action; any entry is hard-blocked. */
  forbiddenFields: string[]
}

export interface ReflectionReport {
  summary: string
  healthFindings: ReflectionHealthFinding[]
  experiences: ReflectionExperienceDraft[]
  cognitionActions: ReflectionCognitionAction[]
  devSuggestions: string[]
  markdownReport?: string
}

const FORBIDDEN_ACTION_FIELDS = new Set([
  'important',
  'posTags',
  'negTags',
  'pos_tags',
  'neg_tags',
  'setImportant',
  'set_important',
])

function trimmedOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function isExperienceScope(value: string): value is ReflectionExperienceScope {
  return value === 'global' || /^project:.+/.test(value)
}

function isExperienceKind(value: unknown): value is ReflectionExperienceKind {
  return value === 'experience' || value === 'rule' || value === 'fact'
}

function collectForbiddenFields(value: unknown, prefix = ''): string[] {
  if (value === null || typeof value !== 'object') return []
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => collectForbiddenFields(item, `${prefix}[${index}]`))
  }
  const out: string[] = []
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix.length > 0 ? `${prefix}.${key}` : key
    if (FORBIDDEN_ACTION_FIELDS.has(key) && item !== undefined) out.push(path)
    else out.push(...collectForbiddenFields(item, path))
  }
  return out
}

export type ParseReflectionReportResult =
  | { ok: true; report: ReflectionReport }
  | { ok: false; error: string }

export function parseReflectionReport(raw: Record<string, unknown>): ParseReflectionReportResult {
  const summary = trimmedOrNull(raw.summary)
  if (summary === null) return { ok: false, error: 'summary must be a non-empty string' }

  const healthFindings: ReflectionHealthFinding[] = []
  if (raw.healthFindings !== undefined) {
    if (!Array.isArray(raw.healthFindings)) return { ok: false, error: 'healthFindings must be an array' }
    for (const item of raw.healthFindings) {
      if (typeof item === 'string') {
        const title = trimmedOrNull(item)
        if (title === null) return { ok: false, error: 'healthFindings string entry must be non-empty' }
        healthFindings.push({ title })
        continue
      }
      if (!isRecord(item)) return { ok: false, error: 'healthFindings entry must be an object or string' }
      const title = trimmedOrNull(item.title) ?? trimmedOrNull(item.summary)
      if (title === null) return { ok: false, error: 'healthFindings entry requires a non-empty title' }
      const detail = typeof item.detail === 'string' && item.detail.trim().length > 0 ? item.detail.trim() : undefined
      const severity = typeof item.severity === 'string' && item.severity.trim().length > 0 ? item.severity.trim() : undefined
      healthFindings.push({
        title,
        ...(detail !== undefined ? { detail } : {}),
        ...(severity !== undefined ? { severity } : {}),
      })
    }
  }

  const experiences: ReflectionExperienceDraft[] = []
  if (raw.experiences !== undefined) {
    if (!Array.isArray(raw.experiences)) return { ok: false, error: 'experiences must be an array' }
    for (const item of raw.experiences) {
      if (!isRecord(item)) return { ok: false, error: 'experiences entry must be an object' }
      const scopeRaw = trimmedOrNull(item.scope)
      if (scopeRaw === null || !isExperienceScope(scopeRaw)) {
        return { ok: false, error: 'experience scope must be global or project:<workspaceId>' }
      }
      const kindRaw = item.kind === undefined ? 'experience' : item.kind
      if (!isExperienceKind(kindRaw)) return { ok: false, error: 'experience kind must be experience, rule or fact' }
      const title = trimmedOrNull(item.title)
      const body = trimmedOrNull(item.body)
      if (title === null) return { ok: false, error: 'experience title must be non-empty' }
      if (body === null) return { ok: false, error: 'experience body must be non-empty' }
      const reason = trimmedOrNull(item.reason) ?? '定期反思经验提炼'
      experiences.push({ scope: scopeRaw, kind: kindRaw, title, body, reason })
    }
  }

  const cognitionActions: ReflectionCognitionAction[] = []
  if (raw.cognitionActions !== undefined) {
    if (!Array.isArray(raw.cognitionActions)) return { ok: false, error: 'cognitionActions must be an array' }
    for (const item of raw.cognitionActions) {
      if (!isRecord(item)) return { ok: false, error: 'cognitionActions entry must be an object' }
      const action = item.action
      if (action !== 'retire' && action !== 'merge') {
        return { ok: false, error: 'cognitionActions action must be retire or merge' }
      }
      const forbiddenFields = collectForbiddenFields(item)
      const reason = trimmedOrNull(item.reason) ?? undefined
      if (action === 'retire') {
        const cognitionId = trimmedOrNull(item.cognitionId)
        if (cognitionId === null) return { ok: false, error: 'retire action requires a non-empty cognitionId' }
        cognitionActions.push({ action, cognitionId, ...(reason !== undefined ? { reason } : {}), forbiddenFields })
        continue
      }
      const targetCognitionId = trimmedOrNull(item.targetCognitionId)
      if (targetCognitionId === null) return { ok: false, error: 'merge action requires a non-empty targetCognitionId' }
      if (!Array.isArray(item.sourceCognitionIds)) return { ok: false, error: 'merge action requires sourceCognitionIds array' }
      const sourceIds: string[] = []
      for (const source of item.sourceCognitionIds) {
        const id = trimmedOrNull(source)
        if (id === null) return { ok: false, error: 'merge sourceCognitionIds must contain non-empty strings' }
        if (!sourceIds.includes(id)) sourceIds.push(id)
      }
      if (sourceIds.length === 0) return { ok: false, error: 'merge action requires at least one source cognition' }
      const title = trimmedOrNull(item.title) ?? undefined
      const body = trimmedOrNull(item.body) ?? undefined
      cognitionActions.push({
        action,
        targetCognitionId,
        sourceCognitionIds: sourceIds,
        ...(reason !== undefined ? { reason } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(body !== undefined ? { body } : {}),
        forbiddenFields,
      })
    }
  }

  const devSuggestions: string[] = []
  if (raw.devSuggestions !== undefined) {
    if (!Array.isArray(raw.devSuggestions)) return { ok: false, error: 'devSuggestions must be an array' }
    for (const item of raw.devSuggestions) {
      if (typeof item !== 'string') return { ok: false, error: 'devSuggestions entries must be strings' }
      const suggestion = trimmedOrNull(item)
      if (suggestion !== null) devSuggestions.push(suggestion)
    }
  }

  let markdownReport: string | undefined
  if (raw.markdownReport !== undefined) {
    if (typeof raw.markdownReport !== 'string') return { ok: false, error: 'markdownReport must be a string' }
    if (raw.markdownReport.trim().length > 0) markdownReport = raw.markdownReport
  }

  return {
    ok: true,
    report: {
      summary,
      healthFindings,
      experiences,
      cognitionActions,
      devSuggestions,
      ...(markdownReport !== undefined ? { markdownReport } : {}),
    },
  }
}

function describeCognitionAction(action: ReflectionCognitionAction): string {
  const reason = action.reason !== undefined && action.reason.trim().length > 0 ? `（${action.reason.trim()}）` : ''
  if (action.action === 'retire') return `retire ${action.cognitionId ?? '?'}${reason}`
  const sources = (action.sourceCognitionIds ?? []).join(', ')
  const updated = action.body !== undefined && action.body.trim().length > 0 ? '，合并更新正文' : ''
  return `merge ${sources} → ${action.targetCognitionId ?? '?'}${updated}${reason}`
}

export interface ReflectionMarkdownInput {
  forDate: string
  runId: string
  ticketId: string
  summary: string
  healthFindings: readonly ReflectionHealthFinding[]
  experiences: ReadonlyArray<{ cognitionId: string; title: string; status: 'pending_review' | 'active'; scope: string }>
  experiencesMode: ReflectionAuditSettings['experiences']
  cognitionActions: readonly ReflectionCognitionAction[]
  cognitionMaintenance: ReflectionAuditSettings['cognitionMaintenance']
  appliedActions: readonly string[]
  guardWarnings: readonly string[]
  warnings: readonly string[]
  devSuggestions: readonly string[]
  markdownReport?: string
}

export function buildReflectionMarkdown(input: ReflectionMarkdownInput): string {
  const lines: string[] = []
  lines.push(`# 定期反思报告（${input.forDate}）`)
  lines.push('')
  lines.push(`- 工单：${input.ticketId}`)
  lines.push(`- 反思运行：${input.runId}`)
  lines.push(`- 摘要：${input.summary}`)
  lines.push('')
  lines.push('## 机制健康发现')
  if (input.healthFindings.length === 0) {
    lines.push('- （无）')
  } else {
    for (const finding of input.healthFindings) {
      const severity = finding.severity !== undefined ? `[${finding.severity}] ` : ''
      const detail = finding.detail !== undefined ? `：${finding.detail}` : ''
      lines.push(`- ${severity}${finding.title}${detail}`)
    }
  }
  lines.push('')
  lines.push(`## 经验提炼（${input.experiencesMode}）`)
  if (input.experiences.length === 0) {
    lines.push('- （无）')
  } else {
    for (const experience of input.experiences) {
      const label = experience.status === 'pending_review' ? '待审' : '已生效'
      lines.push(`- [${label}] ${experience.title}（${experience.scope}，${experience.cognitionId}）`)
    }
  }
  lines.push('')
  lines.push(`## 记忆健康维护（${input.cognitionMaintenance}）`)
  if (input.cognitionMaintenance === 'off') {
    lines.push('- （已关闭）')
  } else if (input.cognitionMaintenance === 'suggest') {
    if (input.cognitionActions.length === 0) lines.push('- （无）')
    for (const action of input.cognitionActions) {
      lines.push(`- [建议] ${describeCognitionAction(action)}`)
    }
  } else {
    if (input.appliedActions.length === 0 && input.cognitionActions.length === 0) lines.push('- （无）')
    for (const applied of input.appliedActions) lines.push(`- [已执行] ${applied}`)
    for (const action of input.cognitionActions) lines.push(`- [报告动作] ${describeCognitionAction(action)}`)
  }
  lines.push('')
  lines.push('## 开发者改进建议')
  if (input.devSuggestions.length === 0) {
    lines.push('- （无）')
  } else {
    for (const suggestion of input.devSuggestions) lines.push(`- ${suggestion}`)
  }
  if (input.guardWarnings.length > 0 || input.warnings.length > 0) {
    lines.push('')
    lines.push('## 护栏与备注')
    for (const warning of input.guardWarnings) lines.push(`- [护栏拦截] ${warning}`)
    for (const warning of input.warnings) lines.push(`- [备注] ${warning}`)
  }
  if (input.markdownReport !== undefined) {
    lines.push('')
    lines.push('## 完整报告')
    lines.push(input.markdownReport)
  }
  return lines.join('\n') + '\n'
}

export interface ReflectionBriefInput {
  forDate: string
  summary: string
  healthFindings: readonly ReflectionHealthFinding[]
  experiences: ReadonlyArray<{ title: string; status: 'pending_review' | 'active'; scope: string }>
  cognitionActions: readonly ReflectionCognitionAction[]
  cognitionMaintenance: ReflectionAuditSettings['cognitionMaintenance']
  appliedActions: readonly string[]
  guardWarnings: readonly string[]
  warnings: readonly string[]
  devSuggestions: readonly string[]
  archivedPath: string | null
}

export function buildReflectionBrief(input: ReflectionBriefInput): string {
  const lines: string[] = []
  lines.push(`【定期反思简报 · ${input.forDate}】`)
  lines.push(`摘要：${input.summary}`)
  if (input.healthFindings.length > 0) {
    lines.push('机制健康发现：')
    for (const finding of input.healthFindings) {
      const severity = finding.severity !== undefined ? `[${finding.severity}] ` : ''
      const detail = finding.detail !== undefined ? `：${finding.detail}` : ''
      lines.push(`- ${severity}${finding.title}${detail}`)
    }
  }
  if (input.experiences.length > 0) {
    lines.push('经验提炼：')
    for (const experience of input.experiences) {
      lines.push(`- [${experience.status === 'pending_review' ? '待审' : '已生效'}] ${experience.title}（${experience.scope}）`)
    }
  }
  if (input.cognitionMaintenance !== 'off') {
    const actionLines = input.cognitionMaintenance === 'auto_non_user' ? input.appliedActions : input.cognitionActions.map(describeCognitionAction)
    if (actionLines.length > 0) {
      lines.push(input.cognitionMaintenance === 'auto_non_user' ? '记忆维护已执行：' : '记忆维护建议：')
      for (const line of actionLines) lines.push(`- ${line}`)
    }
  }
  if (input.devSuggestions.length > 0) {
    lines.push('开发者改进建议：')
    for (const suggestion of input.devSuggestions) lines.push(`- ${suggestion}`)
  }
  if (input.guardWarnings.length > 0) {
    lines.push('护栏拦截：')
    for (const warning of input.guardWarnings) lines.push(`- ${warning}`)
  }
  if (input.warnings.length > 0) {
    lines.push('备注：')
    for (const warning of input.warnings) lines.push(`- ${warning}`)
  }
  if (input.archivedPath !== null) lines.push(`完整报告：${input.archivedPath}`)
  return lines.join('\n')
}

export interface ReflectionResultApplierDeps {
  core: CoreRuntime
  storage?: SupervisorStorage
  clock?: ClockPort
  stateConfig?: StateConfigStore
  getSettings?: () => RiaSettings
  chat?: ChatOutboundPort
  /** Defaults to true: subscribe via CoreRuntime.addTicketSettledListener on construction. */
  autoAttach?: boolean
}

export interface ReflectionApplyResult {
  handled: boolean
  runId?: string
  status?: ReflectionRun['status']
  reason?: string
  experiencesWritten?: number
  actionsApplied?: number
  guardBlocks?: number
  archivedPath?: string | null
  notified?: boolean
}

/**
 * Applies a settled reflection audit ticket to the reflection ledger and memory/log
 * stores. It is registered through the generic ticket-settled listener so the ticket
 * state machine stays untouched, and it never throws out of the listener.
 */
export class ReflectionResultApplier {
  private readonly storage: SupervisorStorage
  private readonly clock: ClockPort
  private readonly getSettings: () => RiaSettings
  private readonly chat?: ChatOutboundPort
  private unsubscribe: (() => void) | null = null

  constructor(deps: ReflectionResultApplierDeps) {
    this.storage = deps.storage ?? deps.core.runtimeStorage
    this.clock = deps.clock ?? deps.core.clock
    const stateConfig = deps.stateConfig
    this.getSettings = deps.getSettings
      ?? (stateConfig !== undefined ? () => stateConfig.read().settings : () => deps.core.stateConfig.read().settings)
    this.chat = deps.chat
    if (deps.autoAttach !== false) {
      this.unsubscribe = deps.core.addTicketSettledListener(async ticket => { await this.onTicketSettled(ticket) })
    }
  }

  dispose(): void {
    if (this.unsubscribe !== null) {
      this.unsubscribe()
      this.unsubscribe = null
    }
  }

  private findRun(ticketId: string): ReflectionRun | null {
    return this.storage.listReflectionRuns().find(run => run.ticketId === ticketId) ?? null
  }

  private finishRun(run: ReflectionRun, status: 'completed' | 'failed', finishedAt: number, error: string | null): void {
    const latest = this.storage.getReflectionRun(run.runId) ?? run
    this.storage.putReflectionRun({ ...latest, status, finishedAt, error })
  }

  private async maybeNotify(
    mode: ReflectionAuditSettings['notifyChat'],
    triggerOnFindings: boolean,
    message: string,
    ticketId: string,
  ): Promise<boolean> {
    if (mode === 'never') return false
    if (mode === 'on_findings' && !triggerOnFindings) return false
    if (!this.chat) return false
    try {
      await this.chat.notifySystemAlert({ kind: 'other', message, ticketId })
      return true
    } catch {
      return false
    }
  }

  private async failReport(
    run: ReflectionRun,
    ticket: Ticket,
    now: number,
    audit: ReflectionAuditSettings,
    retentionDays: number,
    error: string,
  ): Promise<ReflectionApplyResult> {
    this.finishRun(run, 'failed', now, error)
    try {
      appendDailyLog(this.storage.riaRoot, 'audit', {
        event: 'reflection.report_invalid',
        ticketId: ticket.ticketId,
        runId: run.runId,
        error,
      }, now, retentionDays)
    } catch { /* logging must not break the settled listener */ }
    const notified = await this.maybeNotify(
      audit.notifyChat,
      true,
      `定期反思 ${run.forDate} 报告处理失败：${error}`,
      ticket.ticketId,
    )
    return { handled: true, runId: run.runId, status: 'failed', reason: 'invalid_report', notified }
  }

  async onTicketSettled(ticket: Ticket): Promise<ReflectionApplyResult> {
    const run = this.findRun(ticket.ticketId)
    if (run === null) return { handled: false }
    if (run.status !== 'running') return { handled: false, runId: run.runId, status: run.status, reason: 'already_finalized' }
    try {
      return await this.apply(ticket, run)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const now = Math.max(this.clock.now(), run.startedAt, ticket.updatedAt)
      const latest = this.storage.getReflectionRun(run.runId) ?? run
      if (latest.status === 'running') this.finishRun(latest, 'failed', now, message)
      let notified = false
      try {
        const audit = this.getSettings().reflection.audit
        notified = await this.maybeNotify(audit.notifyChat, true, `定期反思 ${run.forDate} 处理失败：${message}`, ticket.ticketId)
      } catch { /* notification failure must never escape */ }
      return { handled: true, runId: run.runId, status: 'failed', reason: 'apply_failed', notified }
    }
  }

  private async apply(ticket: Ticket, run: ReflectionRun): Promise<ReflectionApplyResult> {
    const settings = this.getSettings()
    const audit = settings.reflection.audit
    const now = Math.max(this.clock.now(), run.startedAt, ticket.updatedAt)
    if (ticket.status === 'blocked') {
      // blocked(user_paused) and other transient blockers keep the run open for resume.
      return { handled: true, runId: run.runId, status: 'running', reason: ticket.blockerCode ?? 'blocked' }
    }
    if (ticket.status === 'failed' || ticket.status === 'cancelled') {
      const errorText = trimmedOrNull(ticket.resolution?.reason)
        ?? trimmedOrNull(ticket.resolution?.summary)
        ?? trimmedOrNull(ticket.blockerMessage)
        ?? `反思工单 ${ticket.status}`
      this.finishRun(run, 'failed', now, errorText)
      const notified = await this.maybeNotify(
        audit.notifyChat,
        true,
        `定期反思 ${run.forDate} 未完成（${ticket.status}）：${errorText}`,
        ticket.ticketId,
      )
      return { handled: true, runId: run.runId, status: 'failed', reason: ticket.status, notified }
    }
    if (ticket.status !== 'done') {
      return { handled: false, runId: run.runId, status: run.status, reason: 'not_settled' }
    }
    const reply = trimmedOrNull(ticket.latestReply) ?? trimmedOrNull(ticket.resolution?.summary) ?? ''
    const raw = extractStructuredObject(reply)
    if (raw === null) {
      return this.failReport(run, ticket, now, audit, settings.logRetentionDays, '反思报告 JSON 解析失败')
    }
    const parsed = parseReflectionReport(raw)
    if (!parsed.ok) {
      return this.failReport(run, ticket, now, audit, settings.logRetentionDays, `反思报告结构校验失败：${parsed.error}`)
    }
    const report = parsed.report
    const sourceRef = `${ticket.ticketId} / audit:${run.runId}`
    const warnings: string[] = []
    const guardWarnings: string[] = []

    // 1) Experience extraction (review drafts never become active automatically).
    let experiencesWritten = 0
    const writtenExperiences: Array<{
      cognitionId: string
      title: string
      status: 'pending_review' | 'active'
      scope: ReflectionExperienceScope
    }> = []
    if (audit.experiences !== 'off' && report.experiences.length > 0) {
      const status: 'pending_review' | 'active' = audit.experiences === 'auto' ? 'active' : 'pending_review'
      const existing = this.storage.listCognitions()
      const seenKeys = new Set<string>()
      const events: CognitionEventDraft[] = []
      const expectedVersions: Record<string, number> = {}
      let createdIndex = 0
      for (const experience of report.experiences) {
        const key = `${experience.scope}\u0000${experience.title.trim()}`
        if (seenKeys.has(key)) {
          warnings.push(`跳过报告内重复经验：${experience.title}`)
          continue
        }
        seenKeys.add(key)
        if (audit.experiences === 'auto') {
          const duplicate = existing.some(cognition =>
            cognition.scope === experience.scope
            && cognition.status === 'active'
            && (cognition.title.trim() === experience.title.trim() || cognition.body.trim() === experience.body.trim()),
          )
          if (duplicate) {
            warnings.push(`自动经验与既有 active 条目重复，已跳过：${experience.title}`)
            continue
          }
        }
        let cognitionId = `C-aud-${run.runId}-${createdIndex + 1}`
        createdIndex += 1
        while (this.storage.getCognition(cognitionId) !== null) {
          createdIndex += 1
          cognitionId = `C-aud-${run.runId}-${createdIndex}`
        }
        events.push({
          cognitionId,
          type: 'cognition.created',
          payload: {
            scope: experience.scope,
            kind: experience.kind,
            status,
            important: false,
            title: experience.title,
            body: experience.body,
          },
          source: 'inspector_audit',
          sourceRef,
          reason: experience.reason,
          at: now,
        })
        expectedVersions[cognitionId] = 0
        writtenExperiences.push({ cognitionId, title: experience.title, status, scope: experience.scope })
      }
      if (events.length > 0) {
        this.storage.commitCognitionBatch({ cognitionEvents: events, expectedVersions })
        experiencesWritten = events.length
      }
    }

    // 2) Memory health maintenance with hard user-sovereignty guards.
    let actionsApplied = 0
    const appliedActionSummaries: string[] = []
    if (audit.cognitionMaintenance === 'auto_non_user' && report.cognitionActions.length > 0) {
      const events: CognitionEventDraft[] = []
      const expectedVersions: Record<string, number> = {}
      const touched = new Set<string>()
      const defaultReason = '定期反思：记忆健康维护'
      const logAction = (
        action: ReflectionCognitionAction,
        reasonDetail: string,
        event: 'reflection.guard_blocked' | 'reflection.action_skipped',
      ): void => {
        if (event === 'reflection.guard_blocked') guardWarnings.push(`护栏拦截：${reasonDetail}`)
        else warnings.push(`跳过认知动作：${reasonDetail}`)
        try {
          appendDailyLog(this.storage.riaRoot, 'audit', {
            event,
            ticketId: ticket.ticketId,
            runId: run.runId,
            action: action.action,
            cognitionId: action.cognitionId ?? null,
            targetCognitionId: action.targetCognitionId ?? null,
            sourceCognitionIds: action.sourceCognitionIds ?? [],
            forbiddenFields: action.forbiddenFields,
            reason: reasonDetail,
          }, now, settings.logRetentionDays)
        } catch { /* audit logging must not break the settled listener */ }
      }
      for (const action of report.cognitionActions) {
        if (action.forbiddenFields.length > 0) {
          logAction(action, `动作试图修改用户主权字段（${action.forbiddenFields.join(', ')}）`, 'reflection.guard_blocked')
          continue
        }
        if (action.action === 'retire') {
          const cognitionId = action.cognitionId
          if (cognitionId === undefined) {
            logAction(action, 'retire 缺少 cognitionId', 'reflection.action_skipped')
            continue
          }
          const cognition = this.storage.getCognition(cognitionId)
          if (!cognition) {
            logAction(action, `目标认知不存在：${cognitionId}`, 'reflection.action_skipped')
            continue
          }
          if (cognition.source === 'user') {
            logAction(action, `禁止自动废弃 source=user 认知：${cognitionId}`, 'reflection.guard_blocked')
            continue
          }
          if (cognition.important) {
            logAction(action, `禁止自动废弃 important 认知：${cognitionId}`, 'reflection.guard_blocked')
            continue
          }
          if (cognition.status === 'retired') {
            logAction(action, `认知已 retired：${cognitionId}`, 'reflection.action_skipped')
            continue
          }
          if (touched.has(cognitionId)) {
            logAction(action, `同一批动作重复触及认知：${cognitionId}`, 'reflection.action_skipped')
            continue
          }
          const reason = trimmedOrNull(action.reason) ?? defaultReason
          events.push({
            cognitionId,
            type: 'cognition.retired',
            payload: { replacedBy: null },
            source: 'inspector_audit',
            sourceRef,
            reason,
            at: now,
          })
          expectedVersions[cognitionId] = cognition.version
          touched.add(cognitionId)
          appliedActionSummaries.push(`retire ${cognitionId}「${cognition.title}」`)
          continue
        }
        const targetId = action.targetCognitionId
        const sourceIds = action.sourceCognitionIds ?? []
        if (targetId === undefined || sourceIds.length === 0) {
          logAction(action, 'merge 缺少 targetCognitionId 或 sourceCognitionIds', 'reflection.action_skipped')
          continue
        }
        if (sourceIds.includes(targetId)) {
          logAction(action, `merge 的 target 不能同时作为 source：${targetId}`, 'reflection.guard_blocked')
          continue
        }
        const target = this.storage.getCognition(targetId)
        if (!target) {
          logAction(action, `merge 目标认知不存在：${targetId}`, 'reflection.action_skipped')
          continue
        }
        if (target.source === 'user') {
          logAction(action, `禁止自动合并 source=user 目标认知：${targetId}`, 'reflection.guard_blocked')
          continue
        }
        if (target.important) {
          logAction(action, `禁止自动合并 important 目标认知：${targetId}`, 'reflection.guard_blocked')
          continue
        }
        if (target.status === 'retired') {
          logAction(action, `merge 目标认知已 retired：${targetId}`, 'reflection.action_skipped')
          continue
        }
        if (touched.has(targetId)) {
          logAction(action, `同一批动作重复触及目标认知：${targetId}`, 'reflection.action_skipped')
          continue
        }
        const sources: Cognition[] = []
        let blocked = false
        for (const sourceId of sourceIds) {
          const source = this.storage.getCognition(sourceId)
          if (!source) {
            logAction(action, `merge 来源认知不存在：${sourceId}`, 'reflection.action_skipped')
            blocked = true
            break
          }
          if (source.source === 'user') {
            logAction(action, `禁止自动合并 source=user 认知：${sourceId}`, 'reflection.guard_blocked')
            blocked = true
            break
          }
          if (source.important) {
            logAction(action, `禁止自动合并 important 认知：${sourceId}`, 'reflection.guard_blocked')
            blocked = true
            break
          }
          if (source.status === 'retired') {
            logAction(action, `merge 来源认知已 retired：${sourceId}`, 'reflection.action_skipped')
            blocked = true
            break
          }
          if (touched.has(sourceId)) {
            logAction(action, `同一批动作重复触及来源认知：${sourceId}`, 'reflection.action_skipped')
            blocked = true
            break
          }
          sources.push(source)
        }
        if (blocked) continue
        const reason = trimmedOrNull(action.reason) ?? defaultReason
        const title = trimmedOrNull(action.title) ?? target.title
        const body = trimmedOrNull(action.body) ?? target.body
        events.push({
          cognitionId: targetId,
          type: 'cognition.merged',
          payload: { mergedFromIds: sourceIds, title, body },
          source: 'inspector_audit',
          sourceRef,
          reason,
          at: now,
        })
        expectedVersions[targetId] = target.version
        for (const source of sources) {
          events.push({
            cognitionId: source.cognitionId,
            type: 'cognition.retired',
            payload: { replacedBy: targetId },
            source: 'inspector_audit',
            sourceRef,
            reason,
            at: now,
          })
          expectedVersions[source.cognitionId] = source.version
          touched.add(source.cognitionId)
        }
        touched.add(targetId)
        appliedActionSummaries.push(`merge ${sourceIds.join(', ')} → ${targetId}`)
      }
      if (events.length > 0) {
        try {
          this.storage.commitCognitionBatch({ cognitionEvents: events, expectedVersions })
          actionsApplied = appliedActionSummaries.length
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          warnings.push(`记忆维护写入失败：${message}`)
          try {
            appendDailyLog(this.storage.riaRoot, 'audit', {
              event: 'reflection.action_skipped',
              ticketId: ticket.ticketId,
              runId: run.runId,
              reason: `记忆维护写入失败：${message}`,
            }, now, settings.logRetentionDays)
          } catch { /* logging must not break the settled listener */ }
          appliedActionSummaries.length = 0
          actionsApplied = 0
        }
      }
    }

    // 3) Mechanism health check: expose broken projections, never silently rebuild.
    const healthFindings: ReflectionHealthFinding[] = [...report.healthFindings]
    if (audit.checkSystemHealth) {
      const consistent = this.storage.verifyLogProjections()
      if (!consistent) {
        healthFindings.unshift({
          title: '日志投影一致性核验失败（verifyLogProjections=false）',
          detail: 'ticket_events / cognition_events 与物化投影不一致；已保留现场，未执行 rebuildProjectionsFromLog 或任何热修，请排查根因。',
          severity: 'critical',
        })
      }
    }

    // 4) Archive and notify.
    const devSuggestions = audit.includeDevSuggestions ? report.devSuggestions : []
    const archiveActions = audit.cognitionMaintenance === 'off' ? [] : report.cognitionActions
    let archivedPath: string | null = null
    if (audit.archiveReport) {
      const safeDate = isValidDateString(run.forDate) ? run.forDate : run.forDate.replace(/[^0-9A-Za-z._-]/g, '_')
      archivedPath = join(this.storage.riaRoot, 'reflections', `${safeDate}.md`)
      const markdown = buildReflectionMarkdown({
        forDate: run.forDate,
        runId: run.runId,
        ticketId: ticket.ticketId,
        summary: report.summary,
        healthFindings,
        experiences: writtenExperiences,
        experiencesMode: audit.experiences,
        cognitionActions: archiveActions,
        cognitionMaintenance: audit.cognitionMaintenance,
        appliedActions: appliedActionSummaries,
        guardWarnings,
        warnings,
        devSuggestions,
        ...(report.markdownReport !== undefined ? { markdownReport: report.markdownReport } : {}),
      })
      writeAtomic(archivedPath, markdown, 0o600)
    }

    const pendingReviewCount = writtenExperiences.filter(experience => experience.status === 'pending_review').length
    const hasFindings = healthFindings.length > 0
      || pendingReviewCount > 0
      || (audit.cognitionMaintenance !== 'off' && report.cognitionActions.length > 0)
      || (audit.includeDevSuggestions && report.devSuggestions.length > 0)
    const brief = buildReflectionBrief({
      forDate: run.forDate,
      summary: report.summary,
      healthFindings,
      experiences: writtenExperiences,
      cognitionActions: report.cognitionActions,
      cognitionMaintenance: audit.cognitionMaintenance,
      appliedActions: appliedActionSummaries,
      guardWarnings,
      warnings,
      devSuggestions,
      archivedPath,
    })
    const notified = await this.maybeNotify(audit.notifyChat, hasFindings, brief, ticket.ticketId)
    this.finishRun(run, 'completed', now, null)
    return {
      handled: true,
      runId: run.runId,
      status: 'completed',
      experiencesWritten,
      actionsApplied,
      guardBlocks: guardWarnings.length,
      archivedPath,
      notified,
    }
  }
}
