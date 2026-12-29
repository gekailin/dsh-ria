import { isBlockerCode } from '../../storage/rules.ts'
import type { ObservedTurnClassification, P6Selection, QuestionAssessment, TurnVerdict, ApprovalRiskAssessment } from '../ports.ts'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function nonEmptyStringArray(value: unknown): value is string[] {
  return stringArray(value) && value.length > 0 && value.every(item => item.trim().length > 0)
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string'
}

function nullableOptionalString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string'
}

const TURN_VERDICT_KINDS = new Set(['done', 'failed', 'blocked', 'waiting_background', 'request_references', 'unrelated'])

export function invalidTurnVerdictReason(value: unknown): string | null {
  if (!isPlainRecord(value)) return '裁决必须是对象'
  const kind = value.kind
  if (typeof kind !== 'string' || !TURN_VERDICT_KINDS.has(kind)) return `未知裁决类型 ${String(kind)}`
  if (value.summary !== undefined && typeof value.summary !== 'string') return 'summary 必须是字符串'
  if (value.topicTitle !== undefined && value.topicTitle !== null && typeof value.topicTitle !== 'string') {
    return 'topicTitle 必须是字符串或 null'
  }
  if (kind === 'blocked') {
    if (!isBlockerCode(value.blockerCode)) return `非法 blockerCode ${String(value.blockerCode)}`
    if (typeof value.blockerMessage !== 'string' || value.blockerMessage.trim().length === 0) return 'blockerMessage 不能为空'
  }
  if (kind === 'failed') {
    if (typeof value.error !== 'string' || value.error.trim().length === 0) return 'failed 裁决缺少 error'
  }
  if (kind === 'done') {
    if (value.deliverables !== undefined && !stringArray(value.deliverables)) return 'deliverables 必须是字符串数组'
    if (value.resolution !== undefined && value.resolution !== null) {
      if (!isPlainRecord(value.resolution)) return 'resolution 必须是对象'
      if (value.resolution.outcome !== 'done') return 'done 裁决的 resolution.outcome 必须是 done'
      if (value.resolution.deliverables !== undefined && !stringArray(value.resolution.deliverables)) {
        return 'resolution.deliverables 必须是字符串数组'
      }
      for (const key of ['summary', 'reason'] as const) {
        const field = value.resolution[key]
        if (field !== undefined && field !== null && typeof field !== 'string') return `resolution.${key} 必须是字符串`
      }
    }
  }
  if (kind === 'waiting_background' && !nonEmptyStringArray(value.backgroundWorkIds)) {
    return 'backgroundWorkIds 必须是非空字符串数组'
  }
  if (kind === 'request_references' && !nonEmptyStringArray(value.cognitionIds)) {
    return 'cognitionIds 必须是非空字符串数组'
  }
  return null
}

export function invalidObservedTurnClassificationReason(value: unknown): string | null {
  if (!isPlainRecord(value)) return '分类必须是对象'
  const kind = value.kind
  if (kind === 'ignore') return null
  if (kind === 'new_task') {
    if (typeof value.goal !== 'string' || value.goal.trim().length === 0) return 'goal 不能为空'
    if (value.accessMode !== 'read' && value.accessMode !== 'write') return 'accessMode 必须是 read 或 write'
    if (!nullableOptionalString(value.topicTitle)) return 'topicTitle 必须是字符串或 null'
    if (!nullableOptionalString(value.acceptance)) return 'acceptance 必须是字符串或 null'
    return null
  }
  if (kind === 'resume_existing') {
    if (typeof value.ticketId !== 'string' || value.ticketId.trim().length === 0) return 'ticketId 不能为空'
    return null
  }
  return `未知分类类型 ${String(kind)}`
}

export function invalidApprovalRiskReason(value: unknown): string | null {
  if (!isPlainRecord(value)) return '审批评估必须是对象'
  if (value.decision !== 'allow_once' && value.decision !== 'ask_human' && value.decision !== 'hard_deny') {
    return `未知审批决策 ${String(value.decision)}`
  }
  if (!optionalString(value.reason)) return 'reason 必须是字符串'
  return null
}

export function invalidQuestionAssessmentReason(value: unknown): string | null {
  if (!isPlainRecord(value)) return '提问评估必须是对象'
  if (value.kind !== 'reference_request' && value.kind !== 'ask_human') return `未知提问评估类型 ${String(value.kind)}`
  if (!optionalString(value.reason)) return 'reason 必须是字符串'
  if (value.kind === 'reference_request' && !nonEmptyStringArray(value.cognitionIds)) {
    return 'cognitionIds 必须是非空字符串数组'
  }
  return null
}

export function invalidP6SelectionReason(value: unknown): string | null {
  if (!isPlainRecord(value)) return '选人结果必须是对象'
  if (value.kind === 'dispatch') {
    if (typeof value.executorId !== 'string' || value.executorId.trim().length === 0) return 'executorId 不能为空'
    return null
  }
  if (value.kind === 'create') {
    if (typeof value.driverId !== 'string' || value.driverId.trim().length === 0) return 'driverId 不能为空'
    if (value.model !== undefined) {
      if (!isPlainRecord(value.model)) return 'model 必须是对象'
      if (typeof value.model.provider !== 'string' || value.model.provider.trim().length === 0) return 'model.provider 必须是非空字符串'
      if (typeof value.model.model !== 'string' || value.model.model.trim().length === 0) return 'model.model 必须是非空字符串'
      if (!optionalString(value.model.reasoningEffort)) return 'model.reasoningEffort 必须是字符串'
    }
    return null
  }
  if (value.kind === 'ask') {
    if (!optionalString(value.reason)) return 'reason 必须是字符串'
    return null
  }
  return `未知选人结果类型 ${String(value.kind)}`
}

// Keep type-only imports referenced for documentation completeness.
export type JudgeValidatedOutput = TurnVerdict | ObservedTurnClassification | ApprovalRiskAssessment | QuestionAssessment | P6Selection
