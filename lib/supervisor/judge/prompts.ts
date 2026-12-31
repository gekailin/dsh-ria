// Structured prompts for the five JudgePort verdicts, the binary semantic Gate,
// and Phase A. Builders only inject the minimal exact context for their role and
// defensively drop pending_review / out-of-scope memory.

import type {
  ApprovalRiskInput,
  ObservedTurnInput,
  P6SelectionInput,
  QuestionAssessmentInput,
  TurnVerdictInput,
} from '../ports.ts'
import type { Cognition, Ticket } from '../../storage/types.ts'
import type {
  PhaseACognitionEntry,
  PhaseAInput,
  PhaseAWorkspaceProfile,
  PendingConfirmationContext,
  ResolvedConfirmationReply,
  SemanticGateInput,
} from './gate-types.ts'
import {
  buildReferenceCatalog,
  type ReferenceCatalogEntry,
} from './reference-catalog.ts'

export interface JudgePrompt {
  stage: string
  system: string
  prompt: string
}

function clip(text: string, max = 4000): string {
  if (text.length <= max) return text
  return text.slice(0, max) + `…（已截断，原长度 ${text.length}）`
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

function referenceCatalogLine(entry: ReferenceCatalogEntry, index: number): string {
  if (entry.kind === 'overview') {
    return `${index + 1}. [${entry.reference.cognitionId}] ${entry.reference.title}（version=${entry.reference.version}，最后更新 ${new Date(entry.reference.updatedAt).toISOString()}）`
  }
  return `${index + 1}. [${entry.collection.collectionId}] ${entry.collection.title}（version=${entry.collection.version}，成员 ${entry.collection.members.length}，最后更新 ${new Date(entry.collection.updatedAt).toISOString()}）`
}

function activeOnly(cognitions: readonly Cognition[]): Cognition[] {
  return cognitions.filter(cognition => cognition.status === 'active')
}

function renderCognitions(cognitions: readonly Cognition[], options: { withBody?: boolean } = {}): string {
  const list = activeOnly(cognitions)
  if (list.length === 0) return '（无）'
  return list
    .slice()
    .sort((a, b) => a.cognitionId.localeCompare(b.cognitionId))
    .map(cognition => {
      const head = `- [${cognition.cognitionId}] scope=${cognition.scope} kind=${cognition.kind} important=${cognition.important ? 'true' : 'false'} 标题：${cognition.title}`
      if (!options.withBody) return head
      return `${head}\n  正文：${clip(cognition.body, 1200)}`
    })
    .join('\n')
}

function renderPhaseACognitions(entries: readonly PhaseACognitionEntry[]): string {
  if (entries.length === 0) return '（无）'
  return entries
    .slice()
    .sort((a, b) => a.cognitionId.localeCompare(b.cognitionId))
    .map(entry => `- [${entry.cognitionId}] scope=${entry.scope} kind=${entry.kind} important=${entry.important ? 'true' : 'false'} 标题：${entry.title}\n  正文：${clip(entry.body, 1200)}`)
    .join('\n')
}

function renderPendingConfirmation(pending: PendingConfirmationContext | null | undefined): string[] {
  if (pending === undefined || pending === null) return []
  return [
    '## 待确认请示上下文（上一轮 Gate 拦截摘要）',
    json({
      sourceTurn: pending.sourceTurn,
      tool: pending.tool,
      reason: clip(pending.reason, 800),
      ...(pending.question !== undefined ? { question: clip(pending.question, 600) } : {}),
      ...(pending.options !== undefined ? { options: pending.options } : {}),
      ...(pending.candidates !== undefined ? { candidates: pending.candidates } : {}),
      ...(pending.workspaceDrafts !== undefined && pending.workspaceDrafts.length > 0
        ? { workspaceDrafts: pending.workspaceDrafts }
        : {}),
    }),
    '',
  ]
}

function renderConfirmationReplyLine(reply: ResolvedConfirmationReply | null | undefined): string[] {
  if (reply === undefined || reply === null) return []
  if (reply.kind === 'option') return []
  if (reply.kind === 'sandbox_choice') {
    return [`- 本回合用户短回复明确选择了沙箱权限：${reply.sandboxMode}（原文：${clip(reply.text, 200)}，对应第 ${reply.sourceTurn} 轮请示）`]
  }
  return [`- 本回合用户短回复为对第 ${reply.sourceTurn} 轮请示的直接肯定确认：${clip(reply.text, 200)}`]
}

const JSON_ONLY_RULE = '只输出一个合法 JSON 对象，不要输出 Markdown 代码块、解释或额外文字。'

// ---------------------------------------------------------------------------
// 1. evaluateTurnVerdict
// ---------------------------------------------------------------------------

export function buildTurnVerdictPrompt(input: TurnVerdictInput): JudgePrompt {
  const { ticket, executor, snapshot } = input
  const humanSteers = input.humanSteers
  const allowWaitingBackground = input.allowWaitingBackground !== false
  const delivered = new Set(input.deliveredRefKeys ?? [])
  const availableCatalog = input.allowedCognitions === undefined
    ? null
    : buildReferenceCatalog(input.allowedCognitions, delivered)
  const system = [
    '你是阿汐（Ria）监督控制面的回合结算裁决器。',
    '你只依据提供的工单、执行者、回合快照和人类中途消息判断本轮执行结果。',
    JSON_ONLY_RULE,
  ].join('\n')
  const prompt = [
    '## 裁决任务：evaluateTurnVerdict',
    '判断执行者在本次回合结束后，工单应落到哪一种结果。',
    '',
    '## 工单',
    json({
      ticketId: ticket.ticketId,
      status: ticket.status,
      goal: ticket.goal,
      acceptance: ticket.acceptance,
      accessMode: ticket.accessMode,
      workspaceCwd: ticket.workspaceCwd,
      driverId: ticket.driverId,
      planId: ticket.planId,
      planNotes: ticket.planNotes === null ? null : clip(ticket.planNotes, 3000),
      latestReply: ticket.latestReply === null ? null : clip(ticket.latestReply, 2000),
      attempts: ticket.attempts.map(attempt => ({
        attemptNo: attempt.attemptNo,
        executorId: attempt.executorId,
        outcome: attempt.outcome,
        trigger: attempt.trigger,
      })),
    }),
    '',
    '## 执行者',
    json({
      executorId: executor.executorId,
      driverId: executor.driverId,
      title: executor.title,
      cwd: executor.cwd,
      mode: executor.mode,
      sandboxMode: executor.sandboxMode,
      posTags: executor.posTags,
      negTags: executor.negTags,
      tags: executor.tags,
      model: executor.model,
    }),
    '',
    '## 本回合快照',
    json({
      ticketId: snapshot.ticketId,
      executorId: snapshot.executorId,
      attemptNo: snapshot.attemptNo,
      claimedSeq: snapshot.claimedSeq,
      endSeq: snapshot.endSeq,
      stopReason: snapshot.stopReason,
      finalText: clip(snapshot.finalText, 12000),
      deliverables: snapshot.deliverables,
      activeBackground: snapshot.activeBackground,
    }),
    '',
    '## 人类中途消息（按 seq 升序）',
    humanSteers.length === 0
      ? '（无）'
      : humanSteers.map(steer => `- seq=${steer.seq} origin=${steer.origin}${steer.messageId ? ` messageId=${steer.messageId}` : ''}：${clip(steer.text, 2000)}`).join('\n'),
    '',
    ...(availableCatalog === null
      ? []
      : [
          '## 可用参考资料目录（含项目概览单条与按 scope/kind 分组的活跃参考合集；仅列项目概览与合集，已排除本单已交付条目）',
          availableCatalog.length === 0
            ? '（无可索取条目）'
            : availableCatalog.map(referenceCatalogLine).join('\n'),
          '',
        ]),
    '## 约束（必须严格遵守）',
    `- humanSteers 非空时，必须以用户最新修正意图为准，不得依据已被用户修正的旧目标判失败或要求返工。`,
    `- contextAssistSeen = ${input.contextAssistSeen ? 'true' : 'false'}：若为 true，本轮包含阿汐补充的可选参考（非强制指令）；不得因执行者未采纳可选参考而判 failed 或 blocked。`,
    `- allowWaitingBackground = ${allowWaitingBackground ? 'true' : 'false'}：若为 false，禁止返回 waiting_background（后台工作已全部结清）。`,
    '- kind 只能是 done / failed / blocked / waiting_background / request_references / unrelated。',
    '- blocked 必须给合法 blockerCode（user_paused | need_clarification | choose_executor | executor_interrupted | concurrent_write_conflict | turn_aborted | environment_lost | verdict_unavailable）与非空 blockerMessage。',
    '- failed 必须给非空 error。',
    '- done 可给 summary / deliverables（字符串数组）/ resolution（若给则 outcome 必须为 "done"）/ topicTitle。',
    '- waiting_background 必须给非空 backgroundWorkIds（字符串数组，取自 activeBackground）。',
    '- request_references 必须给非空 cognitionIds（字符串数组），仅当执行者明确向阿汐索取参考资料（含项目概览单条，可按条目/合集编号、短 ID、标题或已内联单条 ID 指代）时使用；优先精确取自上方目录的项目概览 ID / 合集 ID，也兼容单个成员 cognitionId / REF-overview ID 的精确索取；不得请求已交付或范围外条目。',
    '- unrelated 仅当本轮内容与该工单无关时使用。',
    '',
    '## 输出 JSON 结构',
    json({
      kind: 'done | failed | blocked | waiting_background | request_references | unrelated',
      summary: '可选字符串',
      topicTitle: '可选字符串或 null',
      deliverables: ['可选字符串数组（done）'],
      resolution: { outcome: 'done', summary: '可选', deliverables: ['可选'] },
      error: 'failed 时必填',
      blockerCode: 'blocked 时必填',
      blockerMessage: 'blocked 时必填',
      backgroundWorkIds: ['waiting_background 时必填'],
      cognitionIds: ['request_references 时必填'],
    }),
  ].join('\n')
  return { stage: 'turn_verdict', system, prompt }
}

// ---------------------------------------------------------------------------
// 2. classifyObservedTurn
// ---------------------------------------------------------------------------

export function buildObservedTurnPrompt(input: ObservedTurnInput): JudgePrompt {
  const system = [
    '你是阿汐（Ria）监听会话的回合分类器。',
    '你只根据执行者会话中用户直接发送的消息，判断它属于新任务、续跑已阻塞工单还是忽略。',
    JSON_ONLY_RULE,
  ].join('\n')
  const prompt = [
    '## 裁决任务：classifyObservedTurn',
    '识别用户在已纳管监听会话中的这次直接发言意图。',
    '',
    '## 执行者',
    json({
      executorId: input.executor.executorId,
      driverId: input.executor.driverId,
      title: input.executor.title,
      cwd: input.executor.cwd,
      mode: input.executor.mode,
      sandboxMode: input.executor.sandboxMode,
      posTags: input.executor.posTags,
      negTags: input.executor.negTags,
      tags: input.executor.tags,
    }),
    '',
    '## 用户消息',
    input.messages.length === 0
      ? '（无）'
      : input.messages.map(message => `- seq=${message.seq} origin=${message.origin}${message.msgId ? ` msgId=${message.msgId}` : ''}：${clip(message.text, 4000)}`).join('\n'),
    '',
    '## 最近结束的回合',
    input.endedSnapshot === null
      ? '（无）'
      : json({
          stopReason: input.endedSnapshot.stopReason,
          finalText: clip(input.endedSnapshot.finalText, 4000),
          deliverables: input.endedSnapshot.deliverables,
        }),
    '',
    '## 可续跑的阻塞工单',
    input.blockedTickets.length === 0
      ? '（无）'
      : input.blockedTickets.map(ticket => `- [${ticket.ticketId}] status=${ticket.status} goal=${clip(ticket.goal, 400)} blockerCode=${ticket.blockerCode ?? 'null'} blockerMessage=${clip(ticket.blockerMessage ?? '', 400)} latestReply=${clip(ticket.latestReply ?? '', 600)}`).join('\n'),
    '',
    '## 设置摘要',
    json({
      observeAutoApprove: input.settings.observeAutoApprove,
      approvalPolicy: input.settings.approvalPolicy,
      contextAssist: input.settings.contextAssist,
    }),
    '',
    '## 约束',
    '- kind 只能是 new_task / resume_existing / ignore。',
    '- new_task 必须提供非空 goal 与 accessMode（"read" 或 "write"）；无法确定读写时取 "read"。可给 topicTitle / acceptance。',
    '- resume_existing 必须提供 ticketId，且只能从上方“可续跑的阻塞工单”中选取；没有合适工单时不要猜测。',
    '- 闲聊、极短确认词、与任务无关的内容、无法判断时返回 ignore。',
    '- 不得把用户对执行者任务的补充/修正误判为忽略；若明确是继续此前任务，选择对应工单续跑。',
    '',
    '## 输出 JSON 结构',
    json({
      kind: 'new_task | resume_existing | ignore',
      goal: 'new_task 必填',
      accessMode: 'new_task 必填：read | write',
      topicTitle: '可选字符串或 null',
      acceptance: '可选字符串或 null',
      ticketId: 'resume_existing 必填',
    }),
  ].join('\n')
  return { stage: 'observed_turn', system, prompt }
}

// ---------------------------------------------------------------------------
// 3. assessApprovalRisk
// ---------------------------------------------------------------------------

export function buildApprovalRiskPrompt(input: ApprovalRiskInput, rules: readonly Cognition[] = []): JudgePrompt {
  const { request, ticket, executor, settings } = input
  const activeRules = activeOnly(rules).filter(cognition => cognition.kind === 'rule')
  const system = [
    '你是阿汐（Ria）的审批风险评估器。',
    '你只判断这一次工具审批请求是否可在不打断用户的前提下自动“允许一次”，或必须询问用户，或必须硬拒绝。',
    '任何不确定都必须返回 ask_human。',
    JSON_ONLY_RULE,
  ].join('\n')
  const prompt = [
    '## 裁决任务：assessApprovalRisk',
    '',
    '## 审批请求',
    json({
      requestId: request.requestId,
      executorId: request.executorId,
      toolName: request.toolName,
      detail: request.detail === undefined ? { argsUnknown: true } : request.detail,
    }),
    '',
    '## 工单',
    ticket === null
      ? '（无关联工单）'
      : json({
          ticketId: ticket.ticketId,
          status: ticket.status,
          goal: clip(ticket.goal, 1200),
          acceptance: ticket.acceptance === null ? null : clip(ticket.acceptance, 800),
          accessMode: ticket.accessMode,
          inspector: ticket.inspector,
          workspaceCwd: ticket.workspaceCwd,
          driverId: ticket.driverId,
          planId: ticket.planId,
          planNotes: ticket.planNotes === null ? null : clip(ticket.planNotes, 2000),
        }),
    '',
    '## 执行者',
    json({
      executorId: executor.executorId,
      driverId: executor.driverId,
      title: executor.title,
      cwd: executor.cwd,
      mode: executor.mode,
      sandboxMode: executor.sandboxMode,
      permissionPreset: executor.permissionPreset,
      negTags: executor.negTags,
    }),
    '',
    '## 审批相关长期规则（仅 active）',
    renderCognitions(activeRules, { withBody: true }),
    '',
    '## 设置',
    json({
      approvalPolicy: settings.approvalPolicy,
      observeAutoApprove: settings.observeAutoApprove,
    }),
    '',
    '## 约束',
    '- decision 只能是 allow_once / ask_human / hard_deny；任何不确定返回 ask_human。',
    '- 明显破坏性、不可逆、越权、越过项目红线或被长期规则明确禁止的操作返回 hard_deny。',
    '- 只读/检查类且与任务目标直接相关的低风险操作可返回 allow_once。',
    '- 参数未知（argsUnknown=true）、超出任务范围、涉及外部发布/网络/删除/权限提升等无法确认安全时返回 ask_human。',
    '- 不得仅凭工具名称猜测；务必结合 detail 与任务目标。',
    '',
    '## 输出 JSON 结构',
    json({ decision: 'allow_once | ask_human | hard_deny', reason: '简短理由' }),
  ].join('\n')
  return { stage: 'approval_risk', system, prompt }
}

// ---------------------------------------------------------------------------
// 4. assessQuestion
// ---------------------------------------------------------------------------

export function buildQuestionAssessmentPrompt(input: QuestionAssessmentInput): JudgePrompt {
  const delivered = new Set(input.deliveredRefKeys)
  const availableCatalog = buildReferenceCatalog(input.allowedCognitions, delivered)
  const { request, ticket, executor, settings } = input
  const system = [
    '你是阿汐（Ria）的资料索取提问评估器。',
    '只有当执行者纯粹索取下方“可用参考资料目录”中的项目概览、合集（或兼容的单个成员/概览 ID）、且不夹带任何业务问题时，才可返回 reference_request。',
    '其他任何情况返回 ask_human。',
    JSON_ONLY_RULE,
  ].join('\n')
  const prompt = [
    '## 裁决任务：assessQuestion',
    '',
    '## 执行者提问',
    json({
      requestId: request.requestId,
      executorId: request.executorId,
      intent: request.intent,
      questions: request.questions,
    }),
    '',
    '## 工单',
    ticket === null
      ? '（无关联工单）'
      : json({
          ticketId: ticket.ticketId,
          status: ticket.status,
          goal: clip(ticket.goal, 1200),
          workspaceCwd: ticket.workspaceCwd,
          driverId: ticket.driverId,
        }),
    '',
    '## 执行者',
    json({
      executorId: executor.executorId,
      driverId: executor.driverId,
      title: executor.title,
      cwd: executor.cwd,
      mode: executor.mode,
    }),
    '',
    '## 可用参考资料目录（含项目概览单条与按 scope/kind 分组的活跃参考合集；仅列项目概览与合集，已排除本轮已交付条目）',
    availableCatalog.length === 0
      ? '（无可索取条目）'
      : availableCatalog.map(referenceCatalogLine).join('\n'),
    '',
    '## 设置摘要',
    json({ observeAutoApprove: settings.observeAutoApprove, approvalPolicy: settings.approvalPolicy }),
    '',
    '## 约束',
    '- kind 只能是 reference_request 或 ask_human。',
    '- reference_request 仅在执行者纯粹索取上述目录内项目概览单条或合集（可按条目/合集编号、标题或短 ID 指代），或精确索取单个成员 cognitionId / REF-overview ID，且不夹带业务问题、确认请求或越权内容时返回；cognitionIds 必须是非空字符串数组，优先为上方目录中的项目概览 ID / 合集 ID，也兼容单个成员 cognitionId / REF-overview ID，不得请求范围外或已交付条目。',
    '- 只要夹带业务问题、要求执行新任务、请求目录外或已交付条目，返回 ask_human。',
    '',
    '## 输出 JSON 结构',
    json({ kind: 'reference_request | ask_human', cognitionIds: ['reference_request 时必填'], reason: '简短理由' }),
  ].join('\n')
  return { stage: 'question_assessment', system, prompt }
}

// ---------------------------------------------------------------------------
// 5. selectExecutorP6
// ---------------------------------------------------------------------------

export interface P6PromptContext {
  rules?: readonly Cognition[]
  overview?: string | null
  concurrentWrites?: readonly Ticket[]
}

export function buildP6Prompt(input: P6SelectionInput, context: P6PromptContext = {}): JudgePrompt {
  const candidateIds = new Set(input.candidates.map(executor => executor.executorId))
  const rules = activeOnly(context.rules ?? []).filter(cognition => cognition.kind === 'rule')
  const system = [
    '你是阿汐（Ria）的 Phase B 选人裁决器。',
    '你只能在给定过滤后候选池中挑选执行者，或按同一驱动新建执行者，或请求用户确认。',
    JSON_ONLY_RULE,
  ].join('\n')
  const prompt = [
    '## 裁决任务：selectExecutorP6',
    '',
    '## 工单信息',
    json(input.ticket),
    '',
    '## 目标驱动与访问模式',
    json({
      driverId: input.driverId,
      accessMode: input.accessMode,
      hasImages: input.hasImages,
      hasProjectDispatchRules: input.hasProjectDispatchRules,
      excludedExecutorIds: input.excludedExecutorIds,
    }),
    '',
    '## 候选执行者（过滤后）',
    input.candidates.length === 0
      ? '（无）'
      : json(input.candidates.map(executor => ({
          executorId: executor.executorId,
          title: executor.title,
          driverId: executor.driverId,
          mode: executor.mode,
          sandboxMode: executor.sandboxMode,
          createdBy: executor.createdBy,
          posTags: executor.posTags,
          negTags: executor.negTags,
          tags: executor.tags,
          archived: executor.archived,
          model: executor.model,
          probe: input.probes[executor.executorId] ?? 'unknown',
        }))),
    '',
    '## 项目长期分工/禁区规则（仅 active rule）',
    renderCognitions(rules, { withBody: true }),
    '',
    '## 项目概览',
    context.overview == null || context.overview.trim().length === 0 ? '（无）' : clip(context.overview, 2000),
    '',
    '## 同仓正在运行的写工单摘要',
    (context.concurrentWrites ?? []).length === 0
      ? '（无）'
      : (context.concurrentWrites ?? []).map(ticket => `- [${ticket.ticketId}] executor=${ticket.executorId ?? 'null'} status=${ticket.status} goal=${clip(ticket.goal, 300)}`).join('\n'),
    '',
    '## 约束',
    '- kind 只能是 dispatch / create / ask。',
    `- dispatch 的 executorId 必须来自上方候选池（candidateIds=${[...candidateIds].join(',')}），不得选择被排除或不兼容的执行者。`,
    `- create 的 driverId 必须严格等于 "${input.driverId}"，可选给出 model（provider/model/reasoningEffort）。`,
    '- 仅有唯一合理候选时选 dispatch；候选均明显不合适或存在明显同仓写撞车时选 ask 并说明理由。',
    '- 遵守项目长期分工与 negTags 语义禁区，不得只看字段子串。',
    '',
    '## 输出 JSON 结构',
    json({
      kind: 'dispatch | create | ask',
      executorId: 'dispatch 时必填',
      driverId: 'create 时必填，必须等于目标驱动',
      model: { provider: '可选', model: '可选', reasoningEffort: '可选' },
      reason: 'ask 时说明',
    }),
  ].join('\n')
  return { stage: 'executor_p6', system, prompt }
}

// ---------------------------------------------------------------------------
// Binary semantic Gate
// ---------------------------------------------------------------------------

export function buildSemanticGatePrompt(input: SemanticGateInput): JudgePrompt {
  const { resolvedPlan, snapshot, settings, evidence } = input
  const rules = evidence.relevantRules.filter(rule => rule.status === 'active')
  const system = [
    '你是阿汐（Ria）控制面的二元语义 Gate。',
    'Resolve 已完成精确展开；你只依据用户原话、近期工单/计划/规则与展开结果，裁决 approve 或 reject。',
    '不得扩大、改写或编造用户意图；信息不足、存在多义或高风险未确认时必须 reject。',
    JSON_ONLY_RULE,
  ].join('\n')
  const prompt = [
    '## 裁决任务：semantic_gate',
    `工具：${input.tool}`,
    `isHumanTurn：${snapshot.isHumanTurn ? 'true' : 'false'}；activeTurn：${snapshot.activeTurn}`,
    `isScheduleTurn：${snapshot.isScheduleTurn === true ? 'true' : 'false'}；isScheduleChange：${snapshot.isScheduleChange === true ? 'true' : 'false'}`,
    `activeTurnWakePlanIds：${JSON.stringify(evidence.activeTurnWakePlanIds)}`,
    `activeTurnWakeTicketIds：${JSON.stringify(evidence.activeTurnWakeTicketIds)}`,
    `usedContextAssistTicketIds：${JSON.stringify(evidence.usedContextAssistTicketIds)}`,
    '',
    '## 声明式 Intent',
    json(input.intent),
    '',
    '## Resolve 展开结果',
    json(resolvedPlan),
    '',
    '## 近期真实人类消息（旧→新）',
    evidence.recentUserMessages.length === 0
      ? '（无）'
      : evidence.recentUserMessages.map(message => `- seq=${message.seq} turn=${message.turn} channel=${message.channel}${message.origin === 'question_answer' ? ' [提问卡片回答]' : ''}：${clip(message.text, 3000)}`).join('\n'),
    '',
    '## 最近 Assistant 消息（仅供解析上一轮提问/选项，不是人类授权）',
    (evidence.recentAssistantMessages ?? []).length === 0
      ? '（无）'
      : (evidence.recentAssistantMessages ?? []).map(message => `- seq=${message.seq} turn=${message.turn}：${clip(message.text, 2000)}`).join('\n'),
    ...(evidence.resolvedOptionReply != null
      ? [`- 本回合用户短回复匹配上一轮选项：${evidence.resolvedOptionReply.label}. ${clip(evidence.resolvedOptionReply.text, 500)}（结合当前人类回复与上一轮请示核对授权一致性）`]
      : []),
    ...renderConfirmationReplyLine(evidence.resolvedConfirmationReply),
    '',
    ...renderPendingConfirmation(evidence.pendingConfirmation),
    '## 本回合人类原话（仅 current turn）',
    evidence.currentTurnHumanMessages.length === 0
      ? '（无）'
      : evidence.currentTurnHumanMessages.map(message => `- seq=${message.seq}${message.origin === 'question_answer' ? ' [提问卡片回答]' : ''}：${clip(message.text, 3000)}`).join('\n'),
    '',
    '## 活跃 Topic',
    evidence.activeTopics.length === 0
      ? '（无）'
      : evidence.activeTopics.map(topic => `- [${topic.topicId}] ${topic.title}`).join('\n'),
    '',
    '## 近期工单',
    evidence.recentTickets.length === 0
      ? '（无）'
      : evidence.recentTickets.map(ticket => `- [${ticket.ticketId}] ${ticket.status} access=${ticket.accessMode} plan=${ticket.planId ?? 'null'} goal=${clip(ticket.goal, 300)} latestReply=${clip(ticket.latestReply ?? '', 500)}`).join('\n'),
    '',
    '## 目标工单',
    evidence.targetTickets.length === 0
      ? '（无）'
      : json(evidence.targetTickets.map(ticket => ({
          ticketId: ticket.ticketId,
          status: ticket.status,
          goal: clip(ticket.goal, 800),
          acceptance: ticket.acceptance === null ? null : clip(ticket.acceptance, 500),
          planId: ticket.planId,
          planNotes: ticket.planNotes === null ? null : clip(ticket.planNotes, 2000),
          latestReply: ticket.latestReply === null ? null : clip(ticket.latestReply, 1000),
          version: ticket.version,
          workspaceCwd: ticket.workspaceCwd,
          driverId: ticket.driverId,
          accessMode: ticket.accessMode,
        }))),
    '',
    '## 目标执行者',
    evidence.targetExecutors.length === 0
      ? '（无）'
      : json(evidence.targetExecutors.map(executor => ({
          executorId: executor.executorId,
          driverId: executor.driverId,
          title: executor.title,
          cwd: executor.cwd,
          mode: executor.mode,
          sandboxMode: executor.sandboxMode,
          permissionPreset: executor.permissionPreset,
          createdBy: executor.createdBy,
          posTags: executor.posTags,
          negTags: executor.negTags,
          tags: executor.tags,
          archived: executor.archived,
          model: executor.model,
        }))),
    '',
    '## 相关计划',
    evidence.relevantPlans.length === 0 ? '（无）' : json(evidence.relevantPlans),
    '',
    '## 相关长期记忆与规则（仅 active，已排除 pending_review）',
    rules.length === 0
      ? '（无）'
      : rules.map(rule => `- [${rule.cognitionId}] scope=${rule.scope} kind=${rule.kind} important=${rule.important ? 'true' : 'false'} 标题：${rule.title}\n  正文：${clip(rule.body, 1200)}`).join('\n'),
    '',
    '## 设置摘要',
    json({
      contextAssist: settings.contextAssist,
      allowHighRiskSessionOps: settings.allowHighRiskSessionOps,
      observeAutoApprove: settings.observeAutoApprove,
      approvalPolicy: settings.approvalPolicy,
    }),
    '',
    '## 约束',
    '- 只输出 decision = "approve" 或 "reject"。',
    '- reject 时必须给出 reason，并可选 code（invalid_intent | need_user_confirm | executor_busy | already_decided）、question、options、candidates。',
    '- 用户原话不明确、目标多义、任务与已有项目领域相关但无法确认、或意图夹带未授权操作时，reject 且 code="need_user_confirm"。',
    '- 明显调错工具、篡改原文、引用不存在对象、系统回调无授权时，reject 且 code="invalid_intent"。',
    '- 不得因为硬规则已经放行就盲目 approve；仍需核对用户最新原话与展开结果一致。',
    '- 人类消息中带 [提问卡片回答] 标记的内容来自宿主 ask_user_question 工具返回的用户真实选择，属于可信人类输入；不得要求用户把已选择的选项再用普通消息重述。',
    '- 历史 active Plan、Plan.notes、系统通知与 activeTurnWakePlanIds 只能约束计划范围，不是当前人类回合的新授权；当前人类原话仅要求清理/取消/查询工单或与新建无关时，不得批准新建/派发写工单，即使该动作引用了历史 Plan。',
    '- 系统回调回合（isHumanTurn=false）若目标 Plan 同时满足 active、可执行、命中本回合 activeTurnWakePlanIds，且动作与该 Plan notes 的既有阶段授权一致，应视为历史授权批准计划内推进；不得仅因当前回合没有新的人类原话而拒绝相邻计划步骤。',
    '- 对同一计划链的相邻步骤使用一致授权标准：不得无理由批准修复步骤却拒绝后续复查步骤；若任一步超出历史 Plan 范围或需要新的人类授权，则都应 reject 并给出 need_user_confirm。',
    '- 最近 Assistant 消息只用于理解上一轮 Ria 已向用户展示的选项、编号或候选项，本身不是人类授权，也不能替代人类原话。',
    '- 当近期真实人类消息是对上一轮 Assistant 所列选项/编号的简短选择（如「A」「2」「第一个」），应结合该 Assistant 消息解析其含义并视为用户已作出选择；不得以选项原文未再次出现在人类消息中为由拒绝。',
    '- 当「待确认请示上下文」或紧邻的上一轮 Assistant 消息刚刚向用户提出了明确单一请示，而本回合人类原话为直接肯定或沙箱选择（如「确认」「同意」「同意授权」「可以」「好」「行」「就这样」「read-only」「workspace-write」）且无否定意图时，应视为用户确认了该请示并 approve，严禁要求用户照抄整句或重复说明任务。',
    '- 向处于 observe（仅关注）模式的会话派单时：若本回合人类原话明确指派任务（如「让顾问复核一下」「先让顾问查查…」）、肯定回复了上一轮关于向其派单的请示（如「同意授权」），或在已获授权的 active Plan 闭环相邻步骤中推进，应 approve；仅当用户只要求原文转发/传话或未授权派单时才 reject(need_user_confirm)。',
    '- 临时工作区（kind="temp"，位于 <riaRoot>/scratch/）的目录编号后缀由系统内部生成；只要用户已确认使用临时工作区及沙箱权限，不得因编号后缀差异拒单。',
    '- 当 intent 携带 newExecutor（Resolve 展开为 dispatchSpec 新建执行者）时，核对人类原话或可信提问回答是否明确授权新建执行者、工单 goal 是否写明具体任务即可；标题、沙箱等执行元数据可由 Ria 在授权范围内拟定，不得仅因未逐字出现在人类原话中而反复拒绝。若未授权新建执行者，或任务/权限仍不明确，仍 reject 且 code="need_user_confirm"。',
    '- 新建工作区（newWorkspaces 非空）不得以“元数据可由 Ria 拟定”为由绕过审批：必须确认工作区路径（或临时工作区）、执行者与沙箱权限已经展示并获用户确认，否则必须 reject 且 code="need_user_confirm"。',
    '- 必须核对任务实际目标路径/系统域与目标工作区 cwd 是否匹配：把 DSH 宿主配置（如 ~/.dsh/profiles/...）、全局系统环境或跨仓库写任务派给不匹配的业务代码工作区（如 dsh-ria）时，必须 reject 且 code="need_user_confirm"。',
    '- 变更既有会话的 sandboxMode / permission（如从 read-only 改为 workspace-write 或 danger-full-access）属于高风险操作：仅当用户本轮原话明确要求调整权限/沙箱、或明确确认了上一轮关于提权/改沙箱的请示时才可 approve；若用户本轮只是询问/查看设置开关状态而未确认变更目标会话沙箱，必须 reject 且 code="need_user_confirm"。',
    '- 用户以短句确认新建执行者并派发（如「新建独立执行者立即派」）时，应结合紧邻且主题一致的近期人类消息与该工单已展开的 goal 判断；授权与任务一致就 approve，不得反复要求用户重述任务、标题或沙箱。',
    '- 高风险写、权限提升（如 danger-full-access）、跨工作区等仍必须有人类原话或可信提问回答的明示授权；chatContext 不能替代可信人类输入。',
    '',
    '## 输出 JSON 结构',
    json({
      decision: 'approve | reject',
      code: '仅 reject 时可选：invalid_intent | need_user_confirm | executor_busy | already_decided',
      reason: '仅 reject 时必填',
      question: '可选反问句',
      options: ['可选候选项'],
      candidates: ['可选候选 ID'],
    }),
  ].join('\n')
  return { stage: 'semantic_gate', system, prompt }
}

// ---------------------------------------------------------------------------
// Phase A (Gate + Phase A single no-session structured LLM call for ticket creation)
// ---------------------------------------------------------------------------

function renderPhaseAWorkspace(workspace: PhaseAWorkspaceProfile): string {
  const rules = workspace.rules
    .filter(rule => rule.scope.startsWith('project:') && (rule.kind === 'rule' || rule.kind === 'fact'))
  const env = workspace.executors.filter(executor => !executor.archived)
  const lines = [
    `### 工作区 ${workspace.name}（workspaceId=${workspace.workspaceId}，kind=${workspace.kind}，driverId=${workspace.driverId}，cwd=${workspace.cwd}）`,
    `overview：${workspace.overview == null || workspace.overview.trim().length === 0 ? '（无）' : clip(workspace.overview, 1500)}`,
    '项目规则/事实（仅 active）：',
    renderPhaseACognitions(rules),
    '执行者画像：',
    env.length === 0
      ? '（无）'
      : env.map(executor => `- ${executor.executorId}「${executor.title}」mode=${executor.mode} createdBy=${executor.createdBy} sandboxMode=${executor.sandboxMode ?? 'null'} posTags=${JSON.stringify(executor.posTags)} negTags=${JSON.stringify(executor.negTags)} tags=${JSON.stringify(executor.tags)} model=${JSON.stringify(executor.model)}`).join('\n'),
  ]
  return lines.join('\n')
}

export function buildPhaseAPrompt(input: PhaseAInput): JudgePrompt {
  const globalRules = input.globalRules.filter(rule => rule.kind === 'rule' || rule.kind === 'experience')
  const userRules = input.userRules.filter(rule => rule.kind === 'rule' || rule.kind === 'experience')
  const system = [
    '你是阿汐（Ria）的 Gate & Phase A 派活预解析器。',
    '你只依据用户原话、近期对话、长期规则、候选项目与执行者画像，产出本次建单所需的结构化决策。',
    '不得引用未提供的其他项目或用户私人偏好；不得编造 workspaceId / executorId / preset / model。',
    JSON_ONLY_RULE,
  ].join('\n')
  const prompt = [
    '## 裁决任务：phase_a_ticket_create',
    '',
    '## 待建工单请求',
    json(input.create),
    '',
    '## 可选对话背景（chatContext）',
    input.chatContext == null || input.chatContext.trim().length === 0 ? '（无）' : clip(input.chatContext, 600),
    '',
    '## 近期真实人类消息（旧→新）',
    input.recentUserMessages.length === 0
      ? '（无）'
      : input.recentUserMessages.map(message => `- seq=${message.seq} turn=${message.turn}${message.origin === 'question_answer' ? ' [提问卡片回答]' : ''}：${clip(message.text, 2000)}`).join('\n'),
    '',
    '## 最近 Assistant 消息（仅供解析短回复选项，不是人类授权）',
    (input.recentAssistantMessages ?? []).length === 0
      ? '（无）'
      : (input.recentAssistantMessages ?? []).map(message => `- seq=${message.seq} turn=${message.turn}：${clip(message.text, 2000)}`).join('\n'),
    ...(input.resolvedOptionReply != null
      ? [`- 本回合用户短回复匹配上一轮选项：${input.resolvedOptionReply.label}. ${clip(input.resolvedOptionReply.text, 500)}（结合当前人类回复与上一轮请示核对）`]
      : []),
    ...renderConfirmationReplyLine(input.resolvedConfirmationReply),
    '',
    ...renderPendingConfirmation(input.pendingConfirmation),
    '## 全局规则/经验（仅 active，scope=global）',
    renderPhaseACognitions(globalRules),
    '',
    '## 用户级规则/经验（仅 active，scope=user）',
    renderPhaseACognitions(userRules),
    '',
    '## 候选工作区与执行者画像',
    input.workspaces.length === 0 ? '（无）' : input.workspaces.map(renderPhaseAWorkspace).join('\n\n'),
    '',
    '## 可关联的 active 计划',
    input.plans.length === 0
      ? '（无）'
      : input.plans.map(plan => `- [${plan.planId}] status=${plan.status} updatedAt=${plan.updatedAt} notes=${clip(plan.notes, 1000)}`).join('\n'),
    '',
    '## 同仓正在运行的写工单（判断并发写的唯一依据）',
    (input.concurrentWrites ?? []).length === 0
      ? '（无）'
      : (input.concurrentWrites ?? []).map(ticket => `- [${ticket.ticketId}] driverId=${ticket.driverId} cwd=${ticket.workspaceCwd} executor=${ticket.executorId ?? '未派发'} goal=${clip(ticket.goal, 300)}`).join('\n'),
    '',
    '## 环境',
    json({
      drivers: input.drivers,
      scratchRoot: input.scratchRoot,
      settings: input.settings,
    }),
    '',
    '## 约束',
    '- workspace 必须是四选一：existing(workspaceId) / create(name, path, driverId?) / temp(name?) / need_user_confirm(reason, options?)。',
    '- workspaceHint 与 executorHint 仅作参考，不等同于用户授权；不得因 Chat 传入了 workspaceHint/executorHint 就无条件选 existing。必须核对任务实际要操作的目录或系统域（如 ~/.dsh/ 宿主配置、全局环境、远端主机、其他仓库）与候选工作区 cwd 是否匹配；若任务属于宿主/全局/跨仓库操作且候选工作区中无对应工作区，必须返回 need_user_confirm，严禁误派给 dsh-ria 等不匹配的业务代码工作区。',
    '- 只在用户原话明确指向已有项目、或任务域与候选工作区真实匹配时选 existing；新建目录若原话未明确确认路径，选 need_user_confirm。若「待确认请示上下文」已给出固定的 temp scratch 草案且用户已确认临时工作区，返回 kind="temp" 即可，Resolve 会复用固定路径。',
    '- 通用调研与已有项目领域相关但无法确定归属时选 need_user_confirm。',
    '- accessMode 只能是 "read" 或 "write"，依据用户原话判断（只读审阅/调研/解释默认 read；修改文件/实现/提交为 write）。',
    '- preferredExecutorId 仅在用户显式点名执行者时填写，且必须来自上方执行者画像；否则为 null。',
    '- 若请求 create 已携带 newExecutor，preferredExecutorId 保持 null，dispatchSpec 可留空；Resolve 会按显式 newExecutor 新建专用执行者并派发，不要要求用户重新提供标题或沙箱。',
    '- ruleTargetExecutorId 由项目项目规则中的分工规则推导，且必须来自画像或为 null；excludedExecutorIds 仅用于语义负向禁区（negTags / 规则），必须来自画像。',
    '- dispatchSpec 仅当规则或用户原话明确要求新建执行者并指定 model / preset 时给出；否则为 null。model 必须来自已知目录时由外部校验；不确定时留空。若请求已携带 newExecutor，preferredExecutorId 保持 null、dispatchSpec 可留空，Resolve 会采用显式 newExecutor 创建新执行者。',
    '- concurrentWriteConflict 仅在目标工作区与上方“同仓正在运行的写工单”中某张工单的 driverId + cwd 完全相同，且本单与该工单明显同文件/同核心撞车时为 true；上方列表为空，或没有同仓在跑写工单时，必须为 false。',
    '- 若项目规则约定工单完成后还要归档/压缩/恢复权限等收尾步骤，且本次请求未提供 planId，则 requiresPlanForWrapUp=true 并说明原因。',
    '- topicTitle 可给简短标题或 null；planId 仅可沿用请求中已给出的 active planId，不得编造。',
    '- 若用户是对上一轮 Assistant 所列选项的短回复（如「A」），按匹配到的选项原文理解；无法唯一对应时选 need_user_confirm。Assistant 消息本身不是人类授权。',
    '',
    '## 输出 JSON 结构',
    json({
      workspace: { kind: 'existing | create | temp | need_user_confirm', workspaceId: 'existing 时', name: 'create/temp 时', path: 'create 时', driverId: '可选', reason: 'need_user_confirm 时', options: ['可选'] },
      accessMode: 'read | write',
      acceptance: '可选字符串或 null',
      preferredExecutorId: '可选字符串或 null',
      ruleTargetExecutorId: '可选字符串或 null',
      excludedExecutorIds: ['可选执行者 ID 数组'],
      dispatchSpec: { model: { provider: '可选', model: '可选', reasoningEffort: '可选' }, preset: '可选' },
      concurrentWriteConflict: false,
      topicTitle: '可选字符串或 null',
      planId: '可选字符串或 null',
      follows: ['可选工单 ID'],
      requiresPlanForWrapUp: false,
      requiresPlanReason: '可选字符串或 null',
    }),
  ].join('\n')
  return { stage: 'phase_a', system, prompt }
}
