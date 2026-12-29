import type {
  ApprovalRiskAssessment,
  JudgePort,
  ObservedTurnClassification,
  P6Selection,
  QuestionAssessment,
  TurnVerdict,
} from '../ports.ts'
import {
  invalidApprovalRiskReason,
  invalidObservedTurnClassificationReason,
  invalidP6SelectionReason,
  invalidQuestionAssessmentReason,
  invalidTurnVerdictReason,
} from './validators.ts'

export class JudgeOutputInvalidError extends Error {
  override readonly name = 'JudgeOutputInvalidError'
  readonly method: string
  readonly reason: string

  constructor(method: string, reason: string) {
    super(`${method} returned invalid output: ${reason}`)
    this.method = method
    this.reason = reason
  }
}

export interface GuardedJudgePortOptions {
  onInvalid?: (info: { method: string; reason: string }) => void
}

/**
 * Runtime boundary for the untrusted/LLM-backed JudgePort. Schema violations
 * are rejected here instead of being re-discovered by each caller. Methods with
 * a universally safe fallback return it directly; evaluateTurnVerdict throws so
 * the main verdict and post-hoc attribution can keep their different fail-closed
 * outcomes.
 */
export class GuardedJudgePort implements JudgePort {
  private readonly inner: JudgePort
  private readonly onInvalid?: (info: { method: string; reason: string }) => void

  constructor(inner: JudgePort, options: GuardedJudgePortOptions = {}) {
    this.inner = inner
    this.onInvalid = options.onInvalid
  }

  private reject(method: string, reason: string): void {
    try { this.onInvalid?.({ method, reason }) } catch { /* logging must not break judging */ }
  }

  async evaluateTurnVerdict(input: Parameters<JudgePort['evaluateTurnVerdict']>[0]): Promise<TurnVerdict> {
    const value = await this.inner.evaluateTurnVerdict(input)
    const reason = invalidTurnVerdictReason(value)
    if (reason !== null) {
      this.reject('evaluateTurnVerdict', reason)
      throw new JudgeOutputInvalidError('evaluateTurnVerdict', reason)
    }
    return value
  }

  async classifyObservedTurn(input: Parameters<JudgePort['classifyObservedTurn']>[0]): Promise<ObservedTurnClassification> {
    let value: ObservedTurnClassification
    try {
      value = await this.inner.classifyObservedTurn(input)
    } catch (error) {
      this.reject('classifyObservedTurn', error instanceof Error ? error.message : String(error))
      return { kind: 'ignore' }
    }
    const reason = invalidObservedTurnClassificationReason(value)
    if (reason !== null) {
      this.reject('classifyObservedTurn', reason)
      return { kind: 'ignore' }
    }
    return value
  }

  async assessApprovalRisk(input: Parameters<JudgePort['assessApprovalRisk']>[0]): Promise<ApprovalRiskAssessment> {
    let value: ApprovalRiskAssessment
    try {
      value = await this.inner.assessApprovalRisk(input)
    } catch (error) {
      this.reject('assessApprovalRisk', error instanceof Error ? error.message : String(error))
      return { decision: 'ask_human' }
    }
    const reason = invalidApprovalRiskReason(value)
    if (reason !== null) {
      this.reject('assessApprovalRisk', reason)
      return { decision: 'ask_human' }
    }
    return value
  }

  async assessQuestion(input: Parameters<JudgePort['assessQuestion']>[0]): Promise<QuestionAssessment> {
    let value: QuestionAssessment
    try {
      value = await this.inner.assessQuestion(input)
    } catch (error) {
      this.reject('assessQuestion', error instanceof Error ? error.message : String(error))
      return { kind: 'ask_human' }
    }
    const reason = invalidQuestionAssessmentReason(value)
    if (reason !== null) {
      this.reject('assessQuestion', reason)
      return { kind: 'ask_human' }
    }
    return value
  }

  async selectExecutorP6(input: Parameters<JudgePort['selectExecutorP6']>[0]): Promise<P6Selection> {
    let value: P6Selection
    try {
      value = await this.inner.selectExecutorP6(input)
    } catch (error) {
      this.reject('selectExecutorP6', error instanceof Error ? error.message : String(error))
      return { kind: 'ask' }
    }
    const reason = invalidP6SelectionReason(value)
    if (reason !== null) {
      this.reject('selectExecutorP6', reason)
      return { kind: 'ask' }
    }
    if (value.kind === 'dispatch') {
      if (Array.isArray(input.candidates)) {
        const candidate = input.candidates.find(item => item !== null && typeof item === 'object' && (item as { executorId?: unknown }).executorId === value.executorId)
        if (candidate === undefined) {
          this.reject('selectExecutorP6', `dispatch target ${value.executorId} is not in the filtered candidate pool`)
          return { kind: 'ask' }
        }
      }
      if (Array.isArray(input.excludedExecutorIds) && input.excludedExecutorIds.includes(value.executorId)) {
        this.reject('selectExecutorP6', `dispatch target ${value.executorId} is excluded`)
        return { kind: 'ask' }
      }
    }
    if (value.kind === 'create' && typeof input.driverId === 'string' && input.driverId.length > 0 && value.driverId !== input.driverId) {
      this.reject('selectExecutorP6', `cross-driver create ${value.driverId} does not match ticket driver ${input.driverId}`)
      return { kind: 'ask' }
    }
    return value
  }
}
