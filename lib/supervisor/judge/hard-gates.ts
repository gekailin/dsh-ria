// Zero-LLM deterministic hard gates (fast approve / fast reject).
// Pre-resolve checks reject unauthorized intents before Phase A / semantic LLM calls;
// post-resolve checks implement the 0-LLM fast-approve paths and remaining hard rules.

import { isClaimed, normalizeCwd } from '../../storage/rules.ts'
import type { ReadonlyRiaStorage } from '../../storage/storage.ts'
import type { Executor, PlanItem, RiaSettings, SandboxMode, Ticket } from '../../storage/types.ts'
import {
  activePendingWorkspaceDrafts,
  extractSandboxModeChoice,
  hasId,
  reject,
  resolveConfirmationReply,
  resolvePreviousOptionReply,
} from './gate-types.ts'
import type {
  ChatToolIntent,
  GateRejectDetails,
  PendingWorkspaceDraft,
  RecentUserMessage,
  RecentUserSnapshot,
  ResolveEnvironment,
  ResolvedBatchPlan,
  ResolvedPlanBatch,
  ResolvedScopePlan,
  ResolvedStopPlan,
  ResolvedToolPlan,
} from './gate-types.ts'

export interface HardGateInput {
  intent: ChatToolIntent
  snapshot: RecentUserSnapshot
  settings: RiaSettings
  storage: ReadonlyRiaStorage
  env?: ResolveEnvironment
  resolved?: ResolvedToolPlan
}

export type HardGateDecision =
  | { kind: 'approve' }
  | { kind: 'reject'; reject: GateRejectDetails }
  | { kind: 'continue' }
  | { kind: 'semantic' }

export function isEnrolledExecutor(executor: Executor | null | undefined): executor is Executor {
  return executor != null && executor.mode !== 'unfollowed' && !executor.archived
}

export function currentTurnHumanMessages(snapshot: RecentUserSnapshot): RecentUserMessage[] {
  if (snapshot.currentTurnHumanMessages !== undefined) return [...snapshot.currentTurnHumanMessages]
  return snapshot.messages.filter(message => message.turn === snapshot.activeTurn)
}

const EXPLICIT_DISPATCH_CUE = /派单|派发|派活|建单|新建(?:工单|任务|执行者)|创建(?:工单|任务)|改派(?:工单)?|立即派|派给|dispatch|create\s+(?:a\s+)?ticket|new\s+ticket|assign\s+(?:a\s+)?(?:ticket|task)/i
const BROAD_DISPATCH_CUE = /交给|交由|安排|要求|指示|让.{0,20}(?:做|跑|执行|处理|修|改|实现|开发|检查|验证|跟进|推进|接手|复核|复查|查查|排查|调研|审阅|审核|看看|分析)|执行|处理|跑|修复|实现|开发|修改|检查|验证|复核|复查|查查|排查|调研|审阅|审核|跟进|推进|开工|接手|干活|同意授权|授权|dispatch|execute|run|fix|implement|handle|create (?:a )?(?:ticket|task)|check|review|audit|investigate/i
const NEGATED_DISPATCH = /不(?:要|需|用|必)?(?:派单|派发|派活|建单|新建(?:工单|任务)|创建(?:工单|任务)|改派|立即派|派给|dispatch|create\s+(?:a\s+)?ticket)/gi
const FORWARD_LEADING_VERB = /^(?:(?:请|帮我|麻烦|直接|先|只|仅)\s*)*(?:(?:原样|原文|直接)\s*)?(?:转发|转给|转述|转告|传话|forward\b)/i
const FORWARD_SEND_TO = /^(?:(?:请|帮我|麻烦|直接|先|只|仅)\s*)*发给(?!.{0,16}的(?:通知|消息|简报|提示))/i
const FORWARD_BA = /^(?:(?:请|帮我|麻烦|直接|先|只|仅)\s*)*把.{1,60}(?:转发|转给|转述|转告|传话|发给)/i
const FORWARD_SHORTHAND = /^(?:请|帮我|麻烦)?\s*转(?!换|向|行|移|化|正|折)[^：:，,。！？!?\n]{1,24}$/i

function looksLikeForwardInstruction(text: string): boolean {
  const firstClause = (text.split(/[：:]/)[0] ?? text).trim()
  return FORWARD_LEADING_VERB.test(firstClause)
    || FORWARD_SEND_TO.test(firstClause)
    || FORWARD_BA.test(firstClause)
    || FORWARD_SHORTHAND.test(firstClause)
}

function dispatchInstructionText(text: string): string {
  return looksLikeForwardInstruction(text) ? (text.split(/[：:]/)[0] ?? text) : text
}

function hasExplicitDispatchCue(text: string): boolean {
  return EXPLICIT_DISPATCH_CUE.test(text.replace(NEGATED_DISPATCH, ''))
}

function hasBroadDispatchCue(text: string): boolean {
  return BROAD_DISPATCH_CUE.test(text.replace(NEGATED_DISPATCH, ''))
}

const HOUSEKEEPING_CUE = /清理|取消|删除|归档|移除/
const HOUSEKEEPING_TARGET = /工单|摸底|任务|T-[A-Za-z0-9-]+|(?:清理|取消|删除|归档|移除)(?:这|那|两|三|几)?(?:张|个)?单/i
const NEW_WORK_CUE = /派单|派发|派活|建单|新建|创建|重建|另建|重派|重开|改派|开单|做|实现|开发|修|改|处理|检查|验证|排查|复核|复查|跟进|推进|跑|执行|写|加|删|优化|重构|测试|部署|提交|继续|开始|安排|交给|让.{0,20}(?:做|跑|执行|处理|修|改|实现|开发|检查|验证|跟进|推进|接手)|看看|查看|调研|分析|确认|同意|追加|按上述|整理|清理|补|完成|解决|上线|发布|回滚|审阅|审核|handle|fix|implement|run|check|test|review|verify|write|add|update|modify|continue|start|dispatch|execute|create|recreate|rebuild|build|develop|process/i

function stripHousekeepingWords(text: string): string {
  return text.replace(/(?:清理|取消|删除|归档|移除|工单|摸底|任务|两张|这些|这个|那个|请|帮我|把|一下|掉|了|的)/g, '')
}

function isTicketHousekeepingOnly(snapshot: RecentUserSnapshot): boolean {
  const messages = currentTurnHumanMessages(snapshot)
  if (messages.length === 0) return false
  const combined = messages.map(message => message.text).join('\n')
  if (!HOUSEKEEPING_CUE.test(combined) || !HOUSEKEEPING_TARGET.test(combined)) return false
  return !messages.some(message =>
    hasExplicitDispatchCue(dispatchInstructionText(message.text))
    || NEW_WORK_CUE.test(stripHousekeepingWords(message.text)))
}

/** Has this turn's human input explicitly authorized creating/dispatching a ticket? */
export function hasExplicitDispatchAuthorization(snapshot: RecentUserSnapshot): boolean {
  const messages = currentTurnHumanMessages(snapshot)
  const forwardOnly = snapshot.forwardAttemptedThisTurn === true
  for (const message of messages) {
    const instruction = dispatchInstructionText(message.text)
    if (hasExplicitDispatchCue(instruction)) return true
    if (!forwardOnly && !looksLikeForwardInstruction(message.text) && hasBroadDispatchCue(instruction)) return true
  }
  const optionReply = resolvePreviousOptionReply(snapshot)
  if (optionReply === null) return false
  if (hasExplicitDispatchCue(optionReply.text)) return true
  return !forwardOnly && hasBroadDispatchCue(optionReply.text)
}

/** True when this human turn consists solely of raw-forward phrasing without explicit dispatch authorization. */
function isPureForwardOnlyHumanTurn(snapshot: RecentUserSnapshot): boolean {
  const messages = currentTurnHumanMessages(snapshot)
  if (messages.length === 0) return false
  const optionReply = resolvePreviousOptionReply(snapshot)
  if (optionReply !== null && (hasExplicitDispatchCue(optionReply.text) || hasBroadDispatchCue(optionReply.text))) {
    return false
  }
  let sawForward = false
  for (const message of messages) {
    const text = message.text.trim()
    if (text.length === 0) continue
    const instruction = dispatchInstructionText(text)
    if (hasExplicitDispatchCue(instruction)) return false
    if (looksLikeForwardInstruction(text)) {
      sawForward = true
    } else {
      return false
    }
  }
  return sawForward
}

function sameNormalizedLocator(driverId: string, left: string, right: string): boolean {
  try {
    return normalizeCwd(driverId, left) === normalizeCwd(driverId, right)
  } catch {
    return left === right
  }
}

/** Collect new-workspace creation drafts that require explicit user confirmation (C-f154a8f4-5). */
export function collectNewWorkspaceConfirmationDrafts(
  intent: ChatToolIntent,
  resolved: ResolvedToolPlan | undefined,
  snapshot: RecentUserSnapshot,
): PendingWorkspaceDraft[] {
  if (resolved === undefined) return []
  if (intent.tool === 'ria_chat_tickets') {
    const plan = resolved as ResolvedBatchPlan
    if (plan.newWorkspaces.length === 0) return []
    const out: PendingWorkspaceDraft[] = []
    for (const workspace of plan.newWorkspaces) {
      const create = plan.creates.find(item =>
        (item.workspace.kind === 'create' || item.workspace.kind === 'temp')
        && item.workspace.workspaceId === workspace.workspaceId,
      )
      const sandboxMode = create?.dispatchSpec?.sandboxMode
        ?? (create !== undefined ? (create.accessMode === 'read' ? 'read-only' : 'workspace-write') : null)
      out.push({
        sourceTurn: snapshot.activeTurn,
        tool: 'ria_chat_tickets',
        workspaceId: workspace.workspaceId,
        name: workspace.name,
        driverId: workspace.driverId,
        cwd: workspace.cwd,
        kind: workspace.kind,
        executorTitle: create?.dispatchSpec?.title ?? null,
        sandboxMode,
        accessMode: create?.accessMode ?? null,
      })
    }
    return out
  }
  if (intent.tool === 'ria_chat_scope') {
    const plan = resolved as ResolvedScopePlan
    if (plan.newWorkspaces.length === 0) return []
    const out: PendingWorkspaceDraft[] = []
    const seen = new Set<string>()
    for (const create of plan.createExecutors) {
      if (!create.workspace.create || create.workspace.draft === undefined) continue
      const draft = create.workspace.draft
      seen.add(draft.workspaceId)
      out.push({
        sourceTurn: snapshot.activeTurn,
        tool: 'ria_chat_scope',
        workspaceId: draft.workspaceId,
        name: draft.name,
        driverId: draft.driverId,
        cwd: draft.cwd,
        kind: draft.kind,
        executorTitle: create.title,
        sandboxMode: create.sandboxMode,
        accessMode: null,
      })
    }
    // Adopting existing unmanaged host sessions (sessionChanges.length > 0) registers
    // their existing directory metadata without creating a new directory/executor.
    if (plan.sessionChanges.length === 0) {
      for (const workspace of plan.newWorkspaces) {
        if (seen.has(workspace.workspaceId)) continue
        out.push({
          sourceTurn: snapshot.activeTurn,
          tool: 'ria_chat_scope',
          workspaceId: workspace.workspaceId,
          name: workspace.name,
          driverId: workspace.driverId,
          cwd: workspace.cwd,
          kind: workspace.kind,
          executorTitle: null,
          sandboxMode: null,
          accessMode: null,
        })
      }
    }
    return out
  }
  return []
}

const NEW_WORKSPACE_REJECT_RE = /不同意|不确认|不要新建|不新建|取消新建|拒绝|暂不|先不|复用现有|不创建|cancel|reject|deny/i
const NEW_WORKSPACE_APPROVE_CUE_RE = /确认|同意|同意授权|批准|允许|可以|好|行|就用|用这个|用新的临时工作区|用临时工作区|新建工作区|创建工作区|confirm|approve|yes|ok/i
const DANGER_SANDBOX_EXPLICIT_RE = /danger-full-access|完全访问/i

function sandboxAllowedByChoice(chosen: SandboxMode | null, requested: SandboxMode | null): boolean {
  if (chosen === null || requested === null) return true
  if (chosen === 'read-only') return requested === 'read-only'
  if (chosen === 'workspace-write') return requested !== 'danger-full-access'
  return true
}

function isNewWorkspaceDraftConfirmed(draft: PendingWorkspaceDraft, snapshot: RecentUserSnapshot): boolean {
  if (!snapshot.isHumanTurn) return false
  const messages = currentTurnHumanMessages(snapshot)
  const combined = messages.map(message => message.text.trim()).filter(Boolean).join('\n')
  if (combined.length === 0) return false

  const confirmation = resolveConfirmationReply(snapshot)
  const optionReply = resolvePreviousOptionReply(snapshot)
  const explicitSandbox = confirmation?.sandboxMode ?? extractSandboxModeChoice(combined)

  if (draft.sandboxMode === 'danger-full-access') {
    const dangerMentioned = DANGER_SANDBOX_EXPLICIT_RE.test(combined)
      || (confirmation !== null && DANGER_SANDBOX_EXPLICIT_RE.test(confirmation.text))
    if (!dangerMentioned) return false
  }

  // 1. Confirmed against a prior-turn cached PendingWorkspaceDraft (keeps workspaceId fixed).
  const priorDrafts = activePendingWorkspaceDrafts(snapshot, { allowSameTurn: false })
  const matchedPrior = priorDrafts.find(prior => {
    if (prior.driverId !== draft.driverId || prior.kind !== draft.kind) return false
    if (draft.kind === 'temp') {
      return prior.workspaceId === draft.workspaceId
        || sameNormalizedLocator(draft.driverId, prior.cwd, draft.cwd)
    }
    return sameNormalizedLocator(draft.driverId, prior.cwd, draft.cwd)
  })
  if (matchedPrior !== undefined) {
    if (NEW_WORKSPACE_REJECT_RE.test(combined)) return false
    if (optionReply !== null && NEW_WORKSPACE_REJECT_RE.test(optionReply.text)) return false
    const hasQuestionAnswer = messages.some(message => message.origin === 'question_answer')
    const positive = confirmation !== null
      || hasQuestionAnswer
      || NEW_WORKSPACE_APPROVE_CUE_RE.test(combined)
      || explicitSandbox !== null
    if (positive && sandboxAllowedByChoice(explicitSandbox, draft.sandboxMode)) {
      return true
    }
  }

  // 2. Trusted ask_user_question card answer or numbered option reply explicitly confirming this workspace.
  const hasQuestionAnswer = messages.some(message => message.origin === 'question_answer')
  if (hasQuestionAnswer || optionReply !== null) {
    const selectedText = optionReply?.text ?? combined
    if (!NEW_WORKSPACE_REJECT_RE.test(selectedText) && !NEW_WORKSPACE_REJECT_RE.test(combined)) {
      const matchesTarget = draft.kind === 'temp'
        ? /临时工作区|scratch/i.test(selectedText) || selectedText.includes(draft.cwd)
        : selectedText.includes(draft.cwd) || selectedText.includes(draft.name)
      if (matchesTarget && sandboxAllowedByChoice(explicitSandbox, draft.sandboxMode)) {
        return true
      }
    }
  }

  // 3. Single-turn explicit human authorization stating path (or temp + delegate/sandbox) and sandbox.
  if (NEW_WORKSPACE_REJECT_RE.test(combined)) return false
  const explicitCreateOrApprove = /(?:批准|确认|同意|授权).{0,24}(?:新建|创建|用)|(?:新建|创建).{0,16}(?:工作区|执行者)|用(?:新的)?临时工作区/i.test(combined)
  if (!explicitCreateOrApprove) return false
  if (draft.kind === 'project') {
    const mentionsPath = combined.includes(draft.cwd)
    if (!mentionsPath) return false
    if (explicitSandbox !== null) return sandboxAllowedByChoice(explicitSandbox, draft.sandboxMode)
    return false
  }
  const mentionsTemp = /临时工作区|scratch/i.test(combined)
  const delegatesDir = /(?:目录|路径).{0,10}(?:自定|自己定|系统分配|自动)|scratch/i.test(combined)
  if (!mentionsTemp) return false
  if (explicitSandbox !== null) return sandboxAllowedByChoice(explicitSandbox, draft.sandboxMode)
  return delegatesDir && (draft.sandboxMode === null || draft.sandboxMode === 'read-only')
}

function evaluateNewWorkspaceHardGate(
  intent: ChatToolIntent,
  resolved: ResolvedToolPlan | undefined,
  snapshot: RecentUserSnapshot,
): GateRejectDetails | null {
  const drafts = collectNewWorkspaceConfirmationDrafts(intent, resolved, snapshot)
  if (drafts.length === 0) return null
  const unconfirmed = drafts.filter(draft => !isNewWorkspaceDraftConfirmed(draft, snapshot))
  if (unconfirmed.length === 0) return null
  const summary = unconfirmed.map(draft => {
    const pathDisplay = draft.kind === 'temp'
      ? `${draft.cwd}（系统分配的临时 scratch 目录）`
      : draft.cwd
    const fields = [
      `工作区路径：${pathDisplay}`,
      `工作区名称：${draft.name}`,
      `驱动：${draft.driverId}`,
      `执行者：${draft.executorTitle ?? '待新建专用执行者'}`,
      `沙箱权限：${draft.sandboxMode ?? '未指定'}`,
      ...(draft.accessMode !== null ? [`访问模式：${draft.accessMode}`] : []),
    ]
    return fields.join('，')
  }).join('；')
  const singleTempOrRead = unconfirmed.length === 1 && (unconfirmed[0]?.kind === 'temp' || unconfirmed[0]?.accessMode === 'read')
  const options = singleTempOrRead
    ? ['确认新建工作区（沙箱 read-only）', '确认新建工作区（沙箱 workspace-write）', '取消，不新建工作区']
    : ['确认按上述路径、执行者与沙箱权限新建工作区', '取消，不新建工作区']
  return reject({
    code: 'need_user_confirm',
    reason: `新建工作区须经用户明确审批，请先向用户展示并确认：${summary}`,
    question: `是否确认新建以下工作区与执行者？${summary}`,
    options,
    pendingWorkspaceDrafts: unconfirmed,
  })
}

/** Same-turn explicit confirmation that the current running step may be interrupted. */
export function hasExplicitInterruptConfirmation(
  snapshot: RecentUserSnapshot,
  ticket: Pick<Ticket, 'ticketId' | 'attempts'> | null,
): boolean {
  const messages = currentTurnHumanMessages(snapshot)
  const ticketRef = ticket?.ticketId ?? null
  for (const message of messages) {
    const text = message.text.trim()
    if (text.length === 0) continue
    const confirmCue = /确认|确定|是的|同意|可以|没问题|直接|继续|就按|照这个|好|行|confirm|yes|ok/i.test(text)
    const interruptCue = /中断|打断|停掉当前|停止当前|终止当前|打断当前|插话|interrupt/i.test(text)
    if (confirmCue && interruptCue) return true
    if (ticketRef !== null && text.includes(ticketRef) && interruptCue) return true
    if (/当前(?:正在执行的)?(?:步骤|回合|工具)/.test(text) && /中断|打断/.test(text) && confirmCue) return true
  }
  return false
}

export interface HighRiskNotesDetection {
  highRisk: boolean
  reasons: string[]
}

/**
 * Deterministic preflight for high-risk session steps embedded in free-form Plan notes.
 * Covers sandboxMode / permission changes and archiving sessions created by the user.
 */
export function detectHighRiskSessionSteps(notes: string, storage: ReadonlyRiaStorage): HighRiskNotesDetection {
  const reasons: string[] = []
  if (notes.trim().length === 0) return { highRisk: false, reasons }
  const permissionCue = /sandboxMode|permission(?:Preset)?|danger-full-access|workspace-write|完全访问|提权|降权|临时权限|恢复.{0,6}权限|权限.{0,6}(?:改|调|恢复|变更|设为|切换)|(?:改|调|恢复|变更|设|切换).{0,6}权限/i
  const readOnlyCue = /(?:切(?:换|到|为|回)|改(?:成|为|回)|设(?:为|成|回)|调整(?:为|成)?|降为|锁为).{0,6}(?:只读|read-only)|恢复(?:为|成|到)?(?:只读|read-only)|(?:只读|read-only)(?:权限|沙箱)|(?:权限|沙箱).{0,8}(?:只读|read-only)/i
  if (permissionCue.test(notes)) reasons.push('计划 notes 包含变更既有会话 sandboxMode/permission 的步骤')
  else if (readOnlyCue.test(notes)) reasons.push('计划 notes 包含切换既有会话只读/沙箱权限的步骤')
  const archiveCue = /归档|archive/i.test(notes)
  if (archiveCue) {
    if (/归档.{0,12}(?:用户|原生|已有|现有).{0,8}会话|(?:用户|原生|已有|现有).{0,8}会话.{0,12}归档/i.test(notes)) {
      reasons.push('计划 notes 包含归档用户原生会话的步骤')
    } else {
      for (const executor of storage.listExecutors()) {
        if (executor.createdBy !== 'user') continue
        if (notes.includes(executor.title) || notes.includes(executor.executorId)) {
          reasons.push(`计划 notes 包含归档用户原生会话「${executor.title}」的步骤`)
          break
        }
      }
    }
  }
  return { highRisk: reasons.length > 0, reasons }
}

function preGate(input: HardGateInput): GateRejectDetails | null {
  const { intent, snapshot, settings, storage, env } = input
  switch (intent.tool) {
    case 'ria_chat_forward':
    case 'ria_chat_respond': {
      if (!snapshot.isHumanTurn) {
        return reject({
          code: 'invalid_intent',
          reason: intent.tool === 'ria_chat_forward'
            ? '系统回调回合禁止调用 ria_chat_forward 转发用户原文'
            : '系统回调回合禁止调用 ria_chat_respond 代用户作答',
        })
      }
      return null
    }
    case 'ria_chat_tickets': {
      const actions = intent.actions ?? []
      for (const action of actions) {
        if (action.action !== 'steer') continue
        if (action.kind === 'context_assist') {
          const blocked = contextAssistLevel1(action.ticketId, snapshot, settings, storage)
          if (blocked !== null) return blocked
        } else {
          const blocked = midTurnSteerGate(action.ticketId, snapshot, storage, env)
          if (blocked !== null) return blocked
        }
      }
      if (!snapshot.isHumanTurn) {
        for (const action of actions) {
          if (action.action === 'update' || action.action === 'reopen' || action.action === 'cancel') {
            if (!hasId(snapshot.activeTurnWakeTicketIds, action.ticketId)) {
              return reject({
                code: 'invalid_intent',
                reason: `系统回调回合仅可恢复/变更本回合因果唤醒的工单（${action.ticketId} 不在 activeTurnWakeTicketIds 中）`,
              })
            }
          }
        }
      }
      const creates = intent.create ?? []
      if (snapshot.isHumanTurn === true && snapshot.forwardAttemptedThisTurn === true
        && creates.length > 0 && !hasExplicitDispatchAuthorization(snapshot)) {
        return reject({
          code: 'need_user_confirm',
          reason: '本回合用户只要求转发原文，未授权建单或派单；forward 失败/被拒后不得自动改建工单。',
          question: '是否仍要建单派发？',
          options: ['只转发原文，不建单', '明确授权建单派发'],
        })
      }
      if (!snapshot.isHumanTurn && creates.length > 0) {
        const scheduleTurn = snapshot.isScheduleTurn === true && snapshot.isScheduleChange !== true
        if (!scheduleTurn) {
          for (const item of creates) {
            if (item.planId === undefined) {
              return reject({ code: 'invalid_intent', reason: '系统回调回合建单必须绑定既有可执行 active Plan，否则禁止自动建单' })
            }
            const plan = storage.getPlan(item.planId)
            if (plan === null || plan.status !== 'active') {
              return reject({ code: 'invalid_intent', reason: `系统回调回合建单必须命中 active Plan（${item.planId} 不存在或非 active）` })
            }
            const executable = plan.trigger == null || plan.trigger.firedAt != null
            if (!executable) {
              return reject({ code: 'invalid_intent', reason: `计划 ${plan.planId} 的触发器尚未点火（armed），禁止系统回调提前建单` })
            }
            if (!hasId(snapshot.activeTurnWakePlanIds, plan.planId)) {
              return reject({ code: 'invalid_intent', reason: `计划 ${plan.planId} 不是本回合因果唤醒源，禁止系统回调在其上建单` })
            }
          }
        }
      }
      if (snapshot.isHumanTurn === true && creates.length > 0) {
        if (isTicketHousekeepingOnly(snapshot)) {
          return reject({
            code: 'need_user_confirm',
            reason: '本轮用户仅要求清理/取消工单，未授权新建或派发工单，禁止借无关人类回合夹带派单',
            question: '是否要新建并派发工单？',
            options: ['只清理现有工单，不新建', '明确授权新建工单'],
          })
        }
      }
      return null
    }
    case 'ria_chat_plan': {
      const ops = intent.ops
      if (!Array.isArray(ops) || ops.length === 0) {
        return reject({ code: 'invalid_intent', reason: '计划操作不能为空' })
      }
      for (const op of ops) {
        if (!snapshot.isHumanTurn) {
          const scheduleTurn = snapshot.isScheduleTurn === true && snapshot.isScheduleChange !== true
          if (op.action === 'create') {
            const status = op.status ?? (op.trigger !== undefined ? 'active' : 'pending')
            if (status === 'pending' && op.trigger === undefined) {
              // A pending TODO without a trigger has zero execution side effects.
            } else if (!scheduleTurn) {
              return reject({ code: 'invalid_intent', reason: '系统回调回合禁止新建 active 计划；可记录无触发器的 pending TODO，或仅 DSH 原生周期 scheduler 触发回合可新建一次性 active 计划' })
            } else if (status !== 'active') {
              return reject({ code: 'invalid_intent', reason: 'scheduler 触发回合仅允许新建 active 的一次性计划' })
            }
          } else {
            if (op.planId === undefined) {
              return reject({ code: 'invalid_intent', reason: '系统回调回合仅可操作本回合因果唤醒的 active Plan，必须提供 planId' })
            }
            const plan = storage.getPlan(op.planId)
            // Only a pending Plan explicitly woken for this callback (settled-ticket
            // notes reference via ChatOutboundAdapter) may be activated; unrelated
            // pending/paused plans stay human-only.
            const activatingPending = plan !== null
              && plan.status === 'pending'
              && op.action === 'set_status'
              && op.status === 'active'
              && hasId(snapshot.activeTurnWakePlanIds, plan.planId)
            if (plan === null || (plan.status !== 'active' && !activatingPending)) {
              return reject({ code: 'invalid_intent', reason: `系统回调回合仅可操作 active Plan，或激活本回合因果唤醒的 pending Plan（${op.planId} 不存在或状态不允许）` })
            }
            const executable = plan.trigger == null || plan.trigger.firedAt != null
            if (!executable) {
              return reject({ code: 'invalid_intent', reason: `计划 ${plan.planId} 触发器尚未点火，禁止系统回调提前推进` })
            }
            if (!hasId(snapshot.activeTurnWakePlanIds, plan.planId)) {
              return reject({ code: 'invalid_intent', reason: `计划 ${plan.planId} 不是本回合因果唤醒源，禁止系统回调修改` })
            }
            if (op.action === 'set_status') {
              if (op.status !== 'done' && !activatingPending) {
                return reject({ code: 'invalid_intent', reason: '系统回调回合仅可将计划标记为 done，或激活本回合因果唤醒的 pending 计划' })
              }
            } else if (op.action === 'update' || op.action === 'set_trigger') {
              // allowed
            } else {
              return reject({ code: 'invalid_intent', reason: '系统回调回合仅可更新 notes、标 done 或按既有 notes 授权设下一阶段一次性 trigger' })
            }
          }
        }
        const existing = op.planId !== undefined ? storage.getPlan(op.planId) : null
        const desired = op.action === 'create'
          ? (op.status ?? (op.trigger !== undefined ? 'active' : 'pending'))
          : op.action === 'set_status'
            ? (op.status ?? existing?.status ?? 'pending')
            : op.action === 'set_trigger'
              ? 'active'
              : (existing?.status ?? 'pending')
        if (desired === 'pending' && op.trigger !== undefined) {
          return reject({ code: 'invalid_intent', reason: 'pending 待办严禁携带 trigger；预约一次性触发请直接以 status=active 创建' })
        }
        if (desired === 'active') {
          const notes = op.notes ?? existing?.notes ?? ''
          const detected = detectHighRiskSessionSteps(notes, storage)
          const requiresHighRisk = detected.highRisk || op.highRiskSessionOps === true
          if (requiresHighRisk && settings.allowHighRiskSessionOps !== true) {
            const detail = detected.reasons.length > 0 ? detected.reasons.join('；') : '计划声明包含高风险会话运维步骤'
            return reject({
              code: 'need_user_confirm',
              reason: `${detail}。请先在设置页开启高风险会话运维授权（settings.allowHighRiskSessionOps）后再激活该计划`,
              options: ['先在设置页开启高风险会话运维授权', '改写计划移除高风险会话步骤'],
            })
          }
        }
      }
      return null
    }
    case 'ria_chat_session': {
      const ops = intent.ops
      if (!Array.isArray(ops) || ops.length === 0) {
        return reject({ code: 'invalid_intent', reason: '会话运维操作不能为空' })
      }
      for (const op of ops) {
        const presetRequested = (typeof op.preset === 'string' && op.preset.trim().length > 0)
          || (typeof op.presetHint === 'string' && op.presetHint.trim().length > 0)
        if (presetRequested) {
          return reject({
            code: 'need_user_confirm',
            reason: 'DSH 暂不支持更改已有会话的 Agent preset；请改用 ria_chat_scope(create_executor, preset=...) 在同工作区新建带目标 preset 的专用执行者',
            options: ['在同工作区新建带目标 preset 的执行者', '保持当前会话 preset 不变'],
          })
        }
        if (!snapshot.isHumanTurn) {
          if (op.planId === undefined) {
            return reject({ code: 'invalid_intent', reason: '系统回调回合执行会话运维必须关联命中的 active Plan（planId）' })
          }
          const plan = storage.getPlan(op.planId)
          if (plan === null || plan.status !== 'active') {
            return reject({ code: 'invalid_intent', reason: `系统回调回合仅可在 active Plan 授权下执行会话运维（${op.planId} 不存在或非 active）` })
          }
          const executable = plan.trigger == null || plan.trigger.firedAt != null
          if (!executable) {
            return reject({ code: 'invalid_intent', reason: `计划 ${plan.planId} 触发器尚未点火，禁止系统回调执行会话运维` })
          }
          if (!hasId(snapshot.activeTurnWakePlanIds, plan.planId)) {
            return reject({ code: 'invalid_intent', reason: `计划 ${plan.planId} 不是本回合因果唤醒源，禁止系统回调执行会话运维` })
          }
        }
        const changingPermissions = op.action === 'update' && (op.sandboxMode !== undefined || op.permission !== undefined)
        let archivingUserSession = false
        if (op.action === 'archive') {
          const match = findExecutorForTarget(storage, op.target)
          if (match !== null && match !== 'ambiguous' && match.createdBy === 'user') archivingUserSession = true
        }
        if ((changingPermissions || archivingUserSession) && settings.allowHighRiskSessionOps !== true) {
          return reject({
            code: 'need_user_confirm',
            reason: archivingUserSession
              ? '归档用户原生会话属于高风险会话运维，请先在设置页开启 settings.allowHighRiskSessionOps'
              : '变更既有会话 sandboxMode / permission 属于高风险会话运维，请先在设置页开启 settings.allowHighRiskSessionOps',
            options: ['先在设置页开启高风险会话运维授权', '取消高风险操作'],
          })
        }
      }
      return null
    }
    default:
      return null
  }
}

export function contextAssistLevel1(
  ticketId: string,
  snapshot: RecentUserSnapshot,
  settings: RiaSettings,
  storage: ReadonlyRiaStorage,
): GateRejectDetails | null {
  if (settings.contextAssist !== true) {
    return reject({ code: 'invalid_intent', reason: 'settings.contextAssist 未开启，禁止发送 context_assist 补充说明' })
  }
  const ticket = storage.getTicket(ticketId)
  if (ticket === null) {
    return reject({ code: 'invalid_intent', reason: `context_assist 目标工单不存在：${ticketId}` })
  }
  if (ticket.status !== 'running' || !isClaimed(ticket)) {
    return reject({ code: 'invalid_intent', reason: 'context_assist 仅可发送给 running 且已被执行者领取的工单' })
  }
  const executor = ticket.executorId !== null ? storage.getExecutor(ticket.executorId) : null
  if (!isEnrolledExecutor(executor)) {
    return reject({ code: 'invalid_intent', reason: 'context_assist 目标执行者未纳管、已取关或已归档' })
  }
  if (!hasId(snapshot.activeTurnWakeTicketIds, ticket.ticketId)) {
    return reject({ code: 'invalid_intent', reason: `工单 ${ticket.ticketId} 不是本回合因果唤醒源，禁止发送 context_assist` })
  }
  if (hasId(snapshot.usedContextAssistTicketIds, ticket.ticketId)) {
    return reject({ code: 'invalid_intent', reason: `工单 ${ticket.ticketId} 本回合已发送过一条 context_assist，禁止刷屏` })
  }
  if (hasId(snapshot.activeVerdictTicketIds, ticket.ticketId)) {
    return reject({ code: 'invalid_intent', reason: '目标工单正处于结算裁决窗口，禁止注入补充说明' })
  }
  return null
}

export function midTurnSteerGate(
  ticketId: string,
  snapshot: RecentUserSnapshot,
  storage: ReadonlyRiaStorage,
  env: ResolveEnvironment | undefined,
): GateRejectDetails | null {
  const ticket = storage.getTicket(ticketId)
  if (ticket === null) return null
  const lastAttempt = ticket.attempts[ticket.attempts.length - 1]
  const executorId = ticket.executorId ?? lastAttempt?.executorId ?? null
  const executor = executorId !== null ? storage.getExecutor(executorId) : null
  const driverId = executor?.driverId ?? ticket.driverId
  const driver = env?.getDriver(driverId)
  if (!driver || driver.capabilities.supportsMidTurnSteer !== false) return null
  if (!snapshot.isHumanTurn) {
    return reject({ code: 'invalid_intent', reason: '系统回调回合不得向不支持回合中插话（supportsMidTurnSteer=false）的执行者发送 user steer' })
  }
  if (!hasExplicitInterruptConfirmation(snapshot, ticket)) {
    const attemptNo = lastAttempt?.attemptNo ?? null
    return reject({
      code: 'need_user_confirm',
      reason: `目标执行者不支持回合中插话（supportsMidTurnSteer=false）；本回合用户原话尚未明确确认中断工单 ${ticket.ticketId} 第 ${attemptNo ?? '?'} 次尝试的当前步骤`,
      question: '目标执行者不支持回合中插话，是否中断当前正在执行的步骤并追加这条指令继续（可能打断在跑工具调用，工单保持 running 不按取消处理），还是等当前回合完成后追派 Follow？',
      options: ['中断当前步骤并继续追加指令', '等当前回合完成后追派 Follow'],
      candidates: [ticket.ticketId],
      runningTicketId: ticket.ticketId,
    })
  }
  return null
}

function findExecutorForTarget(storage: ReadonlyRiaStorage, target: string): Executor | 'ambiguous' | null {
  const trimmed = target.trim()
  if (trimmed.length === 0) return null
  const byId = storage.getExecutor(trimmed)
  if (byId !== null) return byId
  const matches = storage.listExecutors().filter(executor => executor.title === trimmed)
  if (matches.length === 1) return matches[0] ?? null
  if (matches.length > 1) return 'ambiguous'
  return null
}

function postGate(input: HardGateInput): HardGateDecision {
  const { intent, snapshot, settings, storage, env, resolved } = input
  if (resolved === undefined) return { kind: 'continue' }
  if (intent.tool === 'ria_chat_query') return { kind: 'approve' }
  if (intent.tool === 'ria_chat_stop') {
    const plan = resolved as ResolvedStopPlan
    if (plan.mode === 'pause' && snapshot.isHumanTurn) {
      const fastKinds = new Set(['all', 'single_ticket', 'single_executor', 'explicit_workspace', 'nearest_workspace'])
      if (fastKinds.has(plan.resolution)) return { kind: 'approve' }
    }
    return { kind: 'semantic' }
  }
  if (intent.tool === 'ria_chat_tickets') {
    const plan = resolved as import('./gate-types.ts').ResolvedBatchPlan
    if (plan.markReviewedOnly) return { kind: 'approve' }
    if (snapshot.isHumanTurn === false && plan.actions.length > 0) {
      for (const action of plan.actions) {
        const ticket = storage.getTicket(action.ticketId)
        if (action.type === 'update'
          && (action.patch.goal !== undefined || action.patch.acceptance !== undefined)) {
          return {
            kind: 'reject',
            reject: reject({
              code: 'need_user_confirm',
              reason: `系统回调回合不得改写工单 ${action.ticketId} 的 goal/acceptance，需人类明确确认`,
            }),
          }
        }
        if (ticket?.status === 'blocked'
          && (action.type === 'update' || action.type === 'cancel' || action.type === 'reopen')) {
          return {
            kind: 'reject',
            reject: reject({
              code: 'need_user_confirm',
              reason: `系统回调回合不得自动恢复或变更 blocked 工单 ${action.ticketId}（blocker=${ticket.blockerCode ?? 'unknown'}），需人类明确确认`,
              question: '是否由人类确认恢复或处理这张 blocked 工单？',
              options: ['保持 blocked，等待用户确认', '由用户明确授权后恢复/处理'],
            }),
          }
        }
      }
    }
    for (const create of plan.creates) {
      const targetId = create.preferredExecutorId
        ?? (create.executorDecision.kind === 'dispatch' ? create.executorDecision.executorId : null)
      if (targetId === null) continue
      const target = create.observeExecutor?.executorId === targetId
        ? create.observeExecutor
        : storage.getExecutor(targetId)
      if (target === null) continue
      const isObserve = target.mode === 'observe' || create.observeExecutor?.executorId === targetId
      if (!isObserve) continue
      if (!snapshot.isHumanTurn) {
        const scheduleTurn = snapshot.isScheduleTurn === true && snapshot.isScheduleChange !== true
        const activePlan = create.planId !== null ? storage.getPlan(create.planId) : null
        const wokenActivePlan = activePlan !== null
          && activePlan.status === 'active'
          && (activePlan.trigger == null || activePlan.trigger.firedAt != null)
          && hasId(snapshot.activeTurnWakePlanIds, activePlan.planId)
        if (!scheduleTurn && !wokenActivePlan) {
          return {
            kind: 'reject',
            reject: reject({
              code: 'need_user_confirm',
              reason: `目标会话「${target.title}」处于仅关注（observe）模式，系统回调回合缺少本回合因果唤醒的 active Plan，禁止自动向其派单。`,
              question: '是否授权向该 observe 会话派单？',
              options: ['只转发原文，不建单', '明确授权向该会话派单（或先 takeover）'],
            }),
          }
        }
        continue
      }
      const blockedByForwardRedLine = (
        snapshot.forwardAttemptedThisTurn === true && !hasExplicitDispatchAuthorization(snapshot)
      ) || isPureForwardOnlyHumanTurn(snapshot)
      if (blockedByForwardRedLine) {
        return {
          kind: 'reject',
          reject: reject({
            code: 'need_user_confirm',
            reason: `目标会话「${target.title}」处于仅关注（observe）模式，本回合用户未明确授权向其派单；仅转发原文不构成派单授权。`,
            question: '是否授权向该 observe 会话派单？',
            options: ['只转发原文，不建单', '明确授权向该会话派单（或先 takeover）'],
          }),
        }
      }
    }
    const newWorkspaceReject = evaluateNewWorkspaceHardGate(intent, resolved, snapshot)
    if (newWorkspaceReject !== null) return { kind: 'reject', reject: newWorkspaceReject }
    return { kind: 'semantic' }
  }
  if (intent.tool === 'ria_chat_plan') {
    const plan = resolved as ResolvedPlanBatch
    for (const op of plan.ops) {
      if (op.requiresHighRiskOps && settings.allowHighRiskSessionOps !== true) {
        const detail = op.highRiskReasons.length > 0 ? op.highRiskReasons.join('；') : '计划包含高风险会话运维步骤'
        return {
          kind: 'reject',
          reject: reject({
            code: 'need_user_confirm',
            reason: `${detail}。请先在设置页开启高风险会话运维授权（settings.allowHighRiskSessionOps）`,
            options: ['先在设置页开启高风险会话运维授权', '改写计划移除高风险会话步骤'],
          }),
        }
      }
    }
    return { kind: 'semantic' }
  }
  if (intent.tool === 'ria_chat_session') {
    const plan = resolved as import('./gate-types.ts').ResolvedSessionBatch
    for (const op of plan.ops) {
      if (op.highRisk && settings.allowHighRiskSessionOps !== true) {
        return {
          kind: 'reject',
          reject: reject({
            code: 'need_user_confirm',
            reason: '变更既有会话 sandboxMode / permission 或归档用户原生会话属于高风险会话运维，请先在设置页开启 settings.allowHighRiskSessionOps',
            options: ['先在设置页开启高风险会话运维授权', '取消高风险操作'],
          }),
        }
      }
    }
    return { kind: 'semantic' }
  }
  if (intent.tool === 'ria_chat_forward') {
    const plan = resolved as import('./gate-types.ts').ResolvedForwardPlan
    if (env?.chatSessionId != null && plan.executorId === env.chatSessionId) {
      return { kind: 'reject', reject: reject({ code: 'invalid_intent', reason: '禁止向阿汐内部角色会话转发原文' }) }
    }
    const executor = storage.getExecutor(plan.executorId)
    if (executor?.archived === true) {
      return { kind: 'reject', reject: reject({ code: 'invalid_intent', reason: `目标会话已归档：${plan.executorId}` }) }
    }
    return { kind: 'semantic' }
  }
  if (intent.tool === 'ria_chat_respond') return { kind: 'semantic' }
  if (intent.tool === 'ria_chat_scope') {
    const newWorkspaceReject = evaluateNewWorkspaceHardGate(intent, resolved, snapshot)
    if (newWorkspaceReject !== null) return { kind: 'reject', reject: newWorkspaceReject }
    return { kind: 'semantic' }
  }
  if (intent.tool === 'ria_chat_memory') return { kind: 'semantic' }
  return { kind: 'semantic' }
}

/**
 * Evaluate all zero-LLM hard rules. With resolved === undefined only pre-resolve
 * rejections and 'continue' are returned; with resolved provided the result is
 * approve (0-LLM fast path), reject, or semantic (must call SemanticGatePort).
 */
export function evaluateHardGate(input: HardGateInput): HardGateDecision {
  const blocked = preGate(input)
  if (blocked !== null) return { kind: 'reject', reject: blocked }
  return postGate(input)
}

// Re-export common constants/types used by resolve-intent tests.
export { hasId }
