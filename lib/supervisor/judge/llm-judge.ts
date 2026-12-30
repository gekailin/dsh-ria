// LlmJudgePort: implements the five JudgePort methods on top of JudgeLlmClient.
// Always wrap in GuardedJudgePort at the runtime boundary; this class adds only
// semantic fail-closed checks that the schema validators cannot express.

import type {
  ApprovalRiskAssessment,
  ApprovalRiskInput,
  JudgePort,
  ObservedTurnClassification,
  ObservedTurnInput,
  P6Selection,
  P6SelectionInput,
  QuestionAssessment,
  QuestionAssessmentInput,
  TurnVerdict,
  TurnVerdictInput,
} from '../ports.ts'
import type { ReadonlyRiaStorage } from '../../storage/storage.ts'
import type { Cognition, Ticket } from '../../storage/types.ts'
import type { JudgeLlmClient } from './llm-client.ts'
import { JudgeLlmError } from './llm-client.ts'
import {
  buildReferenceCollections,
  collectionCoveredMemberIds,
  isReferenceCollectionId,
  overviewReferenceIdFromCollectionAlias,
  referenceCollectionDelivered,
  referenceCollectionKey,
  referenceKey,
} from './reference-catalog.ts'
import {
  buildApprovalRiskPrompt,
  buildObservedTurnPrompt,
  buildPhaseAPrompt,
  buildSemanticGatePrompt,
  buildP6Prompt,
  buildQuestionAssessmentPrompt,
  buildTurnVerdictPrompt,
  type JudgePrompt,
  type P6PromptContext,
} from './prompts.ts'
import type { PhaseAHandler, SemanticGatePort, SemanticGateInput, SemanticGateDecision } from './gate-types.ts'
import { normalizePhaseAResult, normalizeSemanticGateDecision } from './gate-types.ts'

export interface LlmJudgeContextPort {
  /** Active approval/permission related rules for global, user and the target project. */
  approvalRules?(input: ApprovalRiskInput): readonly Cognition[] | Promise<readonly Cognition[]>
  /** Active project rules for the target workspace (P6). */
  projectRules?(input: P6SelectionInput): readonly Cognition[] | Promise<readonly Cognition[]>
  /** Optional project overview text for the target workspace (P6). */
  projectOverview?(input: P6SelectionInput): string | null | Promise<string | null>
  /** Optional running write tickets in the same repository (P6). */
  concurrentWrites?(input: P6SelectionInput): readonly Ticket[] | Promise<readonly Ticket[]>
}

export interface LlmJudgePortOptions {
  context?: LlmJudgeContextPort
  maxTokens?: number
  temperature?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Read-only context adapter backed by ReadonlyRiaStorage. It enforces the
 * memory injection matrix: only status='active' entries of the allowed scopes
 * ever reach a prompt (never pending_review, never another project's rules).
 */
export function createReadonlyJudgeContext(
  storage: Pick<ReadonlyRiaStorage, 'listCognitions' | 'getWorkspaceByLocator' | 'listRunningTicketsByLocator'>,
): LlmJudgeContextPort {
  const workspaceScopeOf = (driverId: string, cwd: string): string | null => {
    const workspace = storage.getWorkspaceByLocator(driverId, cwd)
    return workspace ? `project:${workspace.workspaceId}` : null
  }
  return {
    approvalRules(input) {
      const scope = workspaceScopeOf(input.executor.driverId, input.executor.cwd)
      return storage.listCognitions().filter(cognition =>
        cognition.status === 'active'
        && cognition.kind === 'rule'
        && (cognition.scope === 'global' || cognition.scope === 'user' || (scope !== null && cognition.scope === scope))
      )
    },
    projectRules(input) {
      const scope = workspaceScopeOf(input.ticket.driverId, input.ticket.workspaceCwd)
      if (scope === null) return []
      return storage.listCognitions().filter(cognition =>
        cognition.status === 'active'
        && cognition.kind === 'rule'
        && cognition.scope === scope
      )
    },
    projectOverview(input) {
      const workspace = storage.getWorkspaceByLocator(input.ticket.driverId, input.ticket.workspaceCwd)
      return workspace?.overview ?? null
    },
    concurrentWrites(input) {
      return storage.listRunningTicketsByLocator(input.ticket.driverId, input.ticket.workspaceCwd)
        .filter(ticket => ticket.accessMode === 'write')
    },
  }
}

export class LlmJudgePort implements JudgePort {
  private readonly client: JudgeLlmClient
  private readonly context: LlmJudgeContextPort
  private readonly maxTokens: number | undefined
  private readonly temperature: number | undefined

  constructor(client: JudgeLlmClient, options: LlmJudgePortOptions = {}) {
    this.client = client
    this.context = options.context ?? {}
    this.maxTokens = options.maxTokens
    this.temperature = options.temperature
  }

  private async call<T>(prompt: JudgePrompt, ticketId?: string | null, executorId?: string | null, signal?: AbortSignal): Promise<T> {
    return this.client.completeJson<T>({
      stage: prompt.stage,
      system: prompt.system,
      prompt: prompt.prompt,
      ...(ticketId !== undefined ? { ticketId } : {}),
      ...(executorId !== undefined ? { executorId } : {}),
      ...(this.maxTokens !== undefined ? { maxTokens: this.maxTokens } : {}),
      ...(this.temperature !== undefined ? { temperature: this.temperature } : {}),
      ...(signal !== undefined ? { signal } : {}),
    })
  }

  async evaluateTurnVerdict(input: TurnVerdictInput): Promise<TurnVerdict> {
    const prompt = buildTurnVerdictPrompt(input)
    const verdict = await this.call<TurnVerdict>(prompt, input.ticket.ticketId, input.executor.executorId)
    if (isRecord(verdict) && verdict.kind === 'waiting_background' && input.allowWaitingBackground === false) {
      throw new JudgeLlmError(
        'evaluateTurnVerdict returned waiting_background while allowWaitingBackground is false',
        'judge_semantic_violation',
      )
    }
    return verdict
  }

  async classifyObservedTurn(input: ObservedTurnInput): Promise<ObservedTurnClassification> {
    const prompt = buildObservedTurnPrompt(input)
    const classification = await this.call<ObservedTurnClassification>(prompt, null, input.executor.executorId)
    if (isRecord(classification) && classification.kind === 'resume_existing') {
      const ticketId = classification.ticketId
      if (typeof ticketId !== 'string' || !input.blockedTickets.some(ticket => ticket.ticketId === ticketId)) {
        return { kind: 'ignore' }
      }
    }
    return classification
  }

  async assessApprovalRisk(input: ApprovalRiskInput): Promise<ApprovalRiskAssessment> {
    const rules = this.context.approvalRules ? await this.context.approvalRules(input) : []
    const prompt = buildApprovalRiskPrompt(input, rules)
    const assessment = await this.call<ApprovalRiskAssessment>(prompt, input.ticket?.ticketId ?? null, input.executor.executorId, input.request.signal)
    if (isRecord(assessment) && assessment.decision === 'allow_once') {
      if (input.settings.approvalPolicy === 'strict') {
        return { decision: 'ask_human', reason: 'approvalPolicy=strict 禁止自动代批' }
      }
      if (input.ticket?.inspector === true) {
        return { decision: 'hard_deny', reason: 'Inspector 只读会话不允许权限提升' }
      }
      const detail = input.request.detail
      const argsUnknown = detail === undefined || detail === null
        || (isRecord(detail) && detail.argsUnknown === true)
      if (argsUnknown) {
        return { decision: 'ask_human', reason: '审批请求缺少工具参数（argsUnknown），按高风险 Fail-closed 交人工' }
      }
    }
    return assessment
  }

  async assessQuestion(input: QuestionAssessmentInput): Promise<QuestionAssessment> {
    const prompt = buildQuestionAssessmentPrompt(input)
    const assessment = await this.call<QuestionAssessment>(prompt, input.ticket?.ticketId ?? null, input.executor.executorId, input.request.signal)
    if (isRecord(assessment) && assessment.kind === 'reference_request') {
      const delivered = new Set(input.deliveredRefKeys)
      const allowedIndividuals = new Map(input.allowedCognitions
        .filter(cognition => cognition.status === 'active' && cognition.scope !== 'user')
        .map(cognition => [cognition.cognitionId, cognition]))
      const collections = new Map(
        buildReferenceCollections(input.allowedCognitions).map(collection => [collection.collectionId, collection]),
      )
      const seen = new Set(delivered)
      const ids = assessment.cognitionIds
      if (!Array.isArray(ids) || ids.length === 0 || !ids.every(id => typeof id === 'string')) {
        return { kind: 'ask_human', reason: '索取的参考资料不在当前允许目录或已交付版本内' }
      }
      const coveredByBatchCollection = collectionCoveredMemberIds(ids, collections)
      for (const id of ids) {
        const referenceId = overviewReferenceIdFromCollectionAlias(id) ?? id
        if (isReferenceCollectionId(referenceId)) {
          const collection = collections.get(referenceId)
          if (!collection || referenceCollectionDelivered(collection, seen)) {
            return { kind: 'ask_human', reason: '索取的参考资料不在当前允许目录或已交付版本内' }
          }
          seen.add(referenceCollectionKey(collection))
          for (const member of collection.members) seen.add(referenceKey(member))
          continue
        }
        const cognition = allowedIndividuals.get(referenceId)
        if (!cognition) return { kind: 'ask_human', reason: '索取的参考资料不在当前允许目录或已交付版本内' }
        if (coveredByBatchCollection.has(referenceId)) continue
        const key = referenceKey(cognition)
        if (seen.has(key)) return { kind: 'ask_human', reason: '索取的参考资料不在当前允许目录或已交付版本内' }
        seen.add(key)
      }
    }
    return assessment
  }

  async selectExecutorP6(input: P6SelectionInput): Promise<P6Selection> {
    const context: P6PromptContext = {}
    if (this.context.projectRules) context.rules = await this.context.projectRules(input)
    if (this.context.projectOverview) {
      const overview = await this.context.projectOverview(input)
      if (overview !== null) context.overview = overview
    }
    if (this.context.concurrentWrites) context.concurrentWrites = await this.context.concurrentWrites(input)
    const prompt = buildP6Prompt(input, context)
    const selection = await this.call<P6Selection>(prompt, input.ticket.ticketId ?? null, null)
    if (isRecord(selection)) {
      if (selection.kind === 'dispatch') {
        const executorId = selection.executorId
        const executor = typeof executorId === 'string'
          ? input.candidates.find(candidate => candidate.executorId === executorId)
          : undefined
        if (!executor || input.excludedExecutorIds.includes(String(executorId))) {
          return { kind: 'ask', reason: 'P6 选择了不在候选池或被排除的执行者，按 Fail-closed 交人工' }
        }
      }
      if (selection.kind === 'create' && selection.driverId !== input.driverId) {
        return {
          kind: 'ask',
          reason: `P6 试图在跨驱动（${String(selection.driverId)}）新建执行者，而本单驱动为 ${input.driverId}，按 Fail-closed 交人工`,
        }
      }
    }
    return selection
  }
}

// ---------------------------------------------------------------------------
// Optional ready-to-use Gate / Phase A ports built from a JudgeLlmClient
// ---------------------------------------------------------------------------

export interface LlmGatePortOptions {
  maxTokens?: number
  temperature?: number
}

export function createLlmSemanticGatePort(client: JudgeLlmClient, options: LlmGatePortOptions = {}): SemanticGatePort {
  return {
    async review(input: SemanticGateInput): Promise<SemanticGateDecision> {
      const prompt = buildSemanticGatePrompt(input)
      const raw = await client.completeJson<unknown>({
        stage: prompt.stage,
        system: prompt.system,
        prompt: prompt.prompt,
        ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      })
      return normalizeSemanticGateDecision(raw)
    },
  }
}

export function createLlmPhaseAPort(client: JudgeLlmClient, options: LlmGatePortOptions = {}): PhaseAHandler {
  return async (input) => {
    const prompt = buildPhaseAPrompt(input)
    const raw = await client.completeJson<unknown>({
      stage: prompt.stage,
      system: prompt.system,
      prompt: prompt.prompt,
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    })
    const result = normalizePhaseAResult(raw)
    if (result === null) {
      throw new JudgeLlmError('Phase A returned invalid output shape', 'phase_a_invalid_output')
    }
    return result
  }
}

// Re-export prompt builders so assembly layers only import judge/llm-judge.
export { buildPhaseAPrompt, buildSemanticGatePrompt }
export type { PhaseAHandler }
