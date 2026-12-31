# 核心设计 · Executor 极薄传输抽象层与事件捕获（`lib/executor/`）

> **隶属**：[总体架构](../architecture.md) · 核心设计
> **关联文档**：[Ticket × Executor 状态机](ticket-executor-sm.md) · [Supervisor 控制面](supervisor-control.md) · [看板 / 通道 / ACP 扩展](../peripheral/board-channels-acp.md)

---

## 1. 设计原则：彻底“脱业务”的纯传输层

所有工作执行体均为**无侵入标准会话**（不篡改系统提示词、工具集与用户配置），DSH 与 ACP 保持 100% 接口对称。

**职责边界硬红线**：
- **`lib/executor/` 严禁持有任何业务概念**：不感知 `Ticket`、`TaskBrief`（文本渲染归 `lib/supervisor/runtime/brief-builder.ts`）、`LiveDecisionSlot`（多端竞速与风险评估归 `lib/supervisor/runtime/`）、`mode / posTags / negTags / tags / cognition`。它只负责把 DSH 会话或 ACP 子进程封装为统一的纯传输驱动；
- **极简正交身份与 `(driverId, cwd)` 匹配铁律（原生兼容本机 DSH、远程 DSH Relay、多实例 ACP 与单驱动多会话）**：
  - **`WorkspaceLocator = (driverId, cwd)`** 标识驱动命名空间上的唯一工作区，`driverId` 仅三种规范形态：
    - `'dsh'`：本机 DSH（`isLocalDriver(driverId) === true`）；
    - `'dsh:<name>'`：远程 DSH Relay（`<name>` 为用户配置的稳定逻辑名，与 IP/port 解耦）；
    - `'acp:<name>'`：ACP 驱动（**不分本地与远程，统一通过配置的不同连接命令 `command / args / env`（如本机 CLI、`ssh` 或容器命令）以 stdio 方式接入**，`<name>` 为用户配置的稳定逻辑名，不绑定进程 PID 或具体命令参数，调整连接命令或重启进程时工作区与历史主键保持连续不断链）；
  - **路径规范化按 `driverId` 分流**：`driverId === 'dsh'` 沿用 `canonicalCwd(p)`（`realpathSync` 优先，目录未建时回退 `path.resolve` 去尾斜杠）；`driverId !== 'dsh'`（即 `'dsh:<name>'` 与 `'acp:<name>'`）**严禁触碰本地 FS 或调用本地 `realpathSync` / `path.resolve`**，仅做纯词法规范化；
  - **严格等值匹配**：`a.driverId === b.driverId && normalizeCwd(a.driverId, a.cwd) === normalizeCwd(b.driverId, b.cwd)`，绝不做子目录模糊吞并，也绝不跨 `driverId` 误配同名路径；
  - **单驱动实例 1:N 多 Executor**：每个 `driverId` 可同时并发管理多个不同 `cwd` 的会话；`executorId` 约定本机 `'dsh'` 保留原生 `sessionId`，**所有非本机驱动（远程 `'dsh:<name>'` 与全部 `'acp:<name>'`）统一采用 `${driverId}:${rawSessionId}`**，防止跨节点/跨实例主键碰撞并支持 O(1) 前缀路由。

### 纳管三态业务能力矩阵（由 Supervisor 基于 `executors.mode` 施加于传输层之上）

| 能力维度 | `mode = 'dispatch'`（接管） | `mode = 'observe'`（仅关注） | 未纳管 / 已取关 |
|---|---|---|---|
| **Phase B 自动派活** | ✅ 参与候选池 | ❌ 永不参与 | ❌ 不可见 |
| **用户显式点名派工单**（`ria_chat_tickets`） | ✅ 直接派发 | ✅ **允许直接派发**（不自动升级为 `dispatch`，仍维持 `mode='observe'`，完整走 Ticket 生命周期） | ✅ **唯一命中未归档普通会话时自动轻量登记为 `observe` 后直接派发**（不升 `dispatch`、不触发摸底；找不到/重名/已归档/跨仓才 `reject(need_user_confirm)`） |
| **原文直转**（`ria_chat_forward`） | ✅ 允许（`driver.forward()`；DSH `steer`，ACP 既有会话 `session/prompt`，忙时排队） | ✅ 允许（不升 `dispatch`） | ✅ 唯一命中未归档普通会话时自动轻量登记 `observe` 后转发（不触发摸底） |
| **原生直发建单与动向回传** | ✅ `observedSlot` 实时建 `origin='observed'` 单或续跑老单（走 Ticket 通知）；未建单的用户原生直发（`input_committed(origin='human')`，不含 `ria_forward`）即时经 `session_user_message` 通知 Chat；执行者回复走 Ticket 或 `session_reply` | ✅ **完全一致** | ❌ 零监听、零建单、零通知 |
| **审批 / 问答桥接**（`LiveDecisionSlot`） | ✅ 轻量 LLM 低风险代批 + 多端竞速 | ✅ 默认不代批，受单一全局开关 `settings.observeAutoApprove` 控制（默认 `false`，不做单会话独立开关；用户开启后对全部 `observe` 会话统一启用轻量 LLM 低风险代批）+ 多端竞速 | ❌ 无在途工单时 `isBridgeActive(id)` O(1) 返回 `false`，waterfall 首行直接 `return next()`，零干扰（**有在途工单时统一保持桥接直至完结，不按 `origin` 分叉；延长监听期间仅处理归属已有工单的审批/问答，无关回合直接透传 `next()`**） |
| **工作区 Lazy 摸底**（`ensureWorkspaceRecon`） | ✅ 仅新工作区/未画像会话/显式 `forceRecon` 时由 `ria_chat_scope` 触发 | ✅ 同上（已画像会话的 `observe` / `takeover` 等纯模式变更不触发摸底；直派单与 `forward` 顺手轻量 `observe` 均不触发） | ❌ 不摸底 |
| **退出 / 取关行为** | 无论 `dispatch` 还是 `observe`，所有取关**一律直接 `unfollow`**（降级 `dispatch→observe` 亦仅停后续自动派活），**所有在途工单统一处理、零例外不分叉**（包括已派 `running / open` 单、已建 `origin='observed'` 旁听单以及正在跑的工作区只读摸底单 `T_onb`，均继续监听直至自然跑完结算交付，无需解绑、不切 `blocked`、不中止、不弹窗逼用户杀单）；`unfollow` 立即置 `isEnrolled(E)=false`（移出 Phase B、中止尚未落单的内存 `observedSlot`、停止新建旁听单与事后归因），若有在途工单则保持 `isBridgeActive(E)=true` 进入延长监听——**延长监听期间，与已有工单无关的消息（`session_user_message`）、无关回复（`session_reply`）及无关回合审批均不再转发**，全部在途工单终结后自动彻底摘除；若此刻无任何在途工单，则立刻将挂起 `LiveDecisionSlot` 静默交还原生 UI（`passthrough_to_native`，绝不误拒）并摘除监听；**会话级与驱动传输级解耦**：用户已有会话（标准 DSH 或 `createdBy='user'` 的 ACP 历史会话）**绝不归档/删除/修改/中止**，`createdBy='ria'` 的 ACP 会话等所有在途工单结完仅关闭该单会话（`session/close`），绝不牵连同 ACP 实例的兄弟会话（仅当该 ACP 驱动子进程活跃会话引用归零时事件驱动立即关闭子进程，严禁引入 idle 定时器）；保留历史工单/Topic/`overview`/记忆；重纳管以最新 `seq` 初始化 `lastObservedSeq` 不回放旧历史 | *(与左列完全一致：直接 `unfollow`，所有在途工单统一监听到结束)* | — |

---

## 2. 核心 TypeScript 接口契约（纯传输、零业务耦合）

```ts
export type ExecutorDriverKind = 'dsh' | 'acp'

export interface ModelRef {
  provider?: string
  model?: string
  reasoningEffort?: string
}

export interface WorkspaceLocator {
  driverId: string               // 'dsh'（本机 DSH）| 'dsh:<name>'（远程 DSH）| 'acp:<name>'（ACP 驱动，不分本地/远程仅连接命令不同，统一用逻辑名）
  cwd: string                    // 按 driverId 分流规范化（仅 driverId === 'dsh' 调 realpathSync）
}

export interface ExecutorCapabilities {
  // 原文转发不设 capability 门槛；所有驱动都必须实现 forward()
  supportsMidTurnSteer: boolean      // DSH（本机与远程 Relay）: true；ACP 按 initialize capabilities 动态协商（v1 基线为 false）；为 false 时不支持 context_assist 弱插话，显式 steer 须经用户确认后走 interruptAndContinue
  supportsImages: boolean            // 供 Phase B 与 wakeExecutorQueue 对携带图片附件的工单做确定性过滤 / 需用户确认
  supportsReadOnlyInspector: boolean // DSH（本机与远程 Relay）: true；ACP 固定 false（plan mode 只影响会话权限投影，不支持 Ria 只读 Inspector）
}

export interface BackgroundWorkRef {
  id: string                     // 后台工作唯一标识（DSH 为 jobId 或 subagentSessionId，屏蔽内部差异）
  kind: 'job' | 'subagent'
  label: string
  startedDuringTurn?: boolean    // 由 Driver 内部结合本尝试边界归属判定，不向外部泄露 toolCall/startedAt 细节
}

export interface SessionSnapshot {
  executorId: string             // 本机 dsh 为 sessionId；所有非本机驱动（远程 dsh:<name> 与 acp:<name>）为 `${driverId}:${rawSessionId}`
  driverId: string               // 'dsh' | 'dsh:<name>' | 'acp:<name>'（driverKind 由 driverKindOf(driverId) 派生，能力由 driver.capabilities 读取）
  title: string
  cwd: string                    // 按 driverId 规范化后的绝对路径，严格 (driverId, cwd) exact 匹配
  archived: boolean
  preset?: string | null         // 会话创建时绑定的 Agent Preset ID（DSH 读自 session.header.agentPreset / ctx.agentPresets.presetForSession）
  model?: ModelRef
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access' // 宿主会话当前真实文件沙箱档位（DSH 读自 sandboxPolicy / session 投影，供 Phase B 与审批护栏同步）
  permissionPreset?: string | null // 宿主会话当前真实权限预设名（与 sandboxMode 对称同步，供 ria_chat_session 审计 oldValue / newValue）
}

export interface SessionListReport {
  sessions: SessionSnapshot[]
  error?: string                 // 远端连接或 session/list 刷新失败原因；sessions 可能为旧缓存
}

export interface DispatchPayload {
  messageId: string              // dispatchMessageId（纯传输关联键，不携带业务 ticketId）
  text: string                   // 由 Supervisor brief-builder 渲染好的纯文本（含 TaskBrief 或极简续跑句）
  // 语义契约：attachments[].path 始终为 Master 侧本机可读路径；DshSessionDriver 在传输层适配为 base64 image 或 ctx.attachments.saveImage / saveFile，远程驱动透明中转上传
  attachments?: Array<{ path: string; mime: string; name?: string }>
}

export type InteractionResolution =
  | { kind: 'allow_once' }
  | { kind: 'reject'; note?: string }     // DSH approval/request 协议仅支持返回 'rejected'（无原生 note 字段）；当 note 非空时 DshSessionDriver 返回 'rejected' 并同回合经 agent.inject()（origin='ria_steer'）向模型补充拒绝说明
  | { kind: 'answer'; answers: unknown }
  | { kind: 'continued'; callId: string } // 驱动层已统一捕获 DSH askTimed 双路超时（req.signal 与前端 attachWait reject）
  | { kind: 'timed_out' }                 // 阻塞提问 / 提权审批超时失效（Fail-closed，不转 continued）
  | { kind: 'cancelled' }

export type NativeInteractionOutcome =
  | InteractionResolution
  | { kind: 'unavailable' }               // 无活跃前端浏览器（如纯手机在线），Supervisor Slot 忽略并保活等待

export type InteractionDecision =
  | InteractionResolution
  | { kind: 'passthrough_to_native' }     // unfollow 时静默脱钩交还原生 UI

// 统一交互超时契约：屏蔽 DSH attachWait / watchTimeout / req.wait.timed 与 ACP $/cancel_request 底层差异
export interface InteractionTimeout {
  mode: 'continue_in_background' | 'fail_closed' // continue_in_background = DSH askTimed；fail_closed = 阻塞超时提问/提权审批
  remainingMs?: number           // fail_closed 经 watchTimeout 首帧读取透传；askTimed（req.wait 不含 remainingMs）可省略或短开 attachWait 读首帧后立即 abort 释放 claim（严禁空占）
  callId?: string                // mode='continue_in_background' 时的迟到续答标识
  hold?: () => boolean | Promise<boolean> // mode='fail_closed' 且宿主支持时由看板点击进入卡片调用（DSH holdTimeout）
}

export interface InteractionQuestion {
  id?: string
  question: string
  options?: Array<{ id: string; kind?: string; label: string }>
  multiSelect?: boolean
}

export type InteractionAbortReason =
  | { kind: 'ask_timed_out'; callId: string }
  | { kind: 'timeout' }
  | { kind: 'turn_aborted' }
  | { kind: 'peer_cancelled' }

interface ExecutorInteractionBase {
  requestId: string
  executorId: string
  timeout?: InteractionTimeout
  signal: AbortSignal            // 宿主原生超时 / Turn 中止 / ACP $/cancel_request 统一信号；abort 时携带结构化 InteractionAbortReason 作为 signal.reason，供 assessing 与纯手机态精确分流 continued / timed_out / cancelled
  fallbackToNativeUi?: (opts: { signal: AbortSignal }) => Promise<NativeInteractionOutcome>
}

// 严格二分支判别联合：审批与多题结构化交互完全正交，且与 continued_questions / probe() 多题数组同构
export type ExecutorInteractionRequest =
  | (ExecutorInteractionBase & {
      kind: 'approval'           // 工具 / 沙箱权限审批（DSH approval/request、ACP session/request_permission）
      toolName: string
      detail?: unknown
    })
  | (ExecutorInteractionBase & {
      kind: 'question'           // 结构化问答 / 提权审批 / 计划审阅（DSH user-questions/request、ACP elicitation/create）
      intent: 'question' | 'approval' | 'plan_review'
      questions: InteractionQuestion[]
    })

export type InputOrigin =
  | 'ria_dispatch'               // Ria 派单输入（匹配 dispatchMessageId）
  | 'ria_steer'                  // Ria 执行中追加 steer
  | 'ria_forward'                // Ria 原文直转（不回推 session_user_message，也不进 observedSlot；有运行工单时作为工单输入，否则 turn_end 直接 session_reply）
  | 'human'                      // 真实人类原生直发 / 中途 steer（仅在模型步骤领取落盘 user/message 时触发，零撤回噪音）
  | 'continued_reply'            // 原生 UI 对 continued 提问的迟到补答（DSH source.kind='user-question-reply'，携带 callId）
  | 'internal'                   // 宿主内部唤醒（tool-jobs / subagent-settled / schedule 等，不触发 observedSlot）

export type TurnStopReason =
  | 'completed'
  | 'aborted'
  | 'error'
  | 'limit'                      // DSH max-tokens 或 ACP max_turn_requests
  | 'blocked'                    // DSH turn/end(blocked)（如被 pre-step 拦截）
  | 'interrupted'                // DSH 重启断尾补记 turn/end(interrupted)（直入 environment_lost，不误判正常完成）
  | 'refusal'                    // ACP / 子 Agent 拒答（DSH TurnEndReasonMap 中的 forked 映射为 aborted）

// 收敛为 7 个纯控制面正交语义事件（覆盖 DSH + ACP 全场景，按是否落盘持久化日志精确区分 seq，严禁驱动层伪造 seq 跳过真实日志事件）
// · 必带持久化 seq: number（落库提交后可推进 lastObservedSeq）：input_committed / input_discarded / turn_end
// · 可选 seq?: number（源自持久化日志如 job/settled、sandbox/mode 时携带，源自带外信号如 subagent/end、workspace/session-archived 时省略且绝不推进 lastObservedSeq）：background_settled / meta_changed
// · 无 seq（纯带外状态/网络/进程信号，绝不推进 lastObservedSeq；控制面仍正常记入 supervisor-events.jsonl 与 ticket_events）：anomaly / closed
export type ExecutorEvent =
  | { seq: number; type: 'input_committed'; executorId: string; origin: InputOrigin; messageId?: string; text: string; callId?: string; contextAssist?: boolean; at: number }
  | { seq: number; type: 'input_discarded'; executorId: string; messageId: string; reason?: string; at: number }
  | { seq: number; type: 'turn_end'; executorId: string; stopReason: TurnStopReason; finalText: string; deliverables?: string[]; error?: string; activeBackground: BackgroundWorkRef[]; at: number }
  | { seq?: number; type: 'background_settled'; executorId: string; settledIds: string[]; summary: string; wokeNextTurn: boolean; at: number }
  | { seq?: number; type: 'meta_changed'; executorId: string; patch: { title?: string; cwd?: string; sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'; permissionPreset?: string | null; model?: ModelRef; archived?: boolean }; at: number }
  | { type: 'anomaly'; executorId: string; kind: 'idle_without_turn_end' | 'error' | 'unreachable'; at: number }
  | { type: 'closed'; executorId: string; reason: string; at: number }

export interface ExecutorDriver {
  readonly kind: ExecutorDriverKind
  readonly driverId: string      // 'dsh' | 'dsh:<name>' | 'acp:<name>'
  readonly capabilities: ExecutorCapabilities

  listSessions(): Promise<SessionSnapshot[]>
  listSessionsReport?(): Promise<SessionListReport> // 可选诊断列表；失败时不抛错而是返回 error，供只读查询展示
  probe(executorId: string): Promise<{
    status: 'idle' | 'busy' | 'unreachable' | 'archived'
    lastSeq?: number
    pendingInputIds?: string[]
    activeBackground?: BackgroundWorkRef[]
    continuedQuestions?: Array<{ callId: string; questions: InteractionQuestion[] }>
  }>

  create(spec: {
    cwd: string
    title?: string
    workspaceTitle?: string     // 可选：当 cwd 无宿主 Workspace 时创建分组使用的显示名（Supervisor 透传 Ria Workspace 名称；缺省回退目录 basename）
    preset?: string              // Agent Preset ID（DSH 侧经 sessionController.create({ cwd, agentPreset: spec.preset }) 设置；仅建会话时可设，DSH 暂不支持更改已有会话的 Agent preset）
    inspector?: boolean          // true 时使用专用只读 Inspector 模板（仅 read/glob/grep/session 只读工具）
    model?: ModelRef
    sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access' // 可选初始文件沙箱档位（DSH 内部分步初始化；不支持强只读模式的 ACP 驱动须 Fail-closed 拒绝）
    allowInheritedTools?: readonly string[] // 可选 Inspector 继承工具白名单（传入 [] 可屏蔽 read/glob/grep，供非本机/非只读驱动降级回查使用）
  }): Promise<SessionSnapshot>

  dispatch(executorId: string, payload: DispatchPayload): Promise<{ messageId: string; baseSeq: number }>
  // 驱动层内部封装队列/插队差异：
  // · supportsMidTurnSteer === true（DSH）：普通模式查本地 inbox.nextTurn 决定 queue/steer（afterMessageId 仍在队尾待领则 queue，否则 steer）；ifBusyOnly === true（如 context_assist）仅在 agent.status === 'running' && inOpenTurn 时构造含自定义 messageId 与 Ria source 的 UserMessage 调原生 agent.inject(msg)（返回 void，next-step, wakeup: false，绝不误唤醒已 idle 或已闭合回合的会话；开放回合中 DSH 会确保在最近 step 边界吸收）；若遇 aborted/error/blocked 等异常 turn/end 时仍未领，驱动须在 session/event('turn/end') 回调内同步调 agent.inbox.remove(messageId)（早于 AgentLoop 的 hasPending 续跑检查，并于 agent/status('idle') 防御清理，严禁伪造 seq 发 input_discarded，仅补记 audit.jsonl(discarded_on_turn_end)）；
  // · supportsMidTurnSteer === false（标准 ACP v1）：ifBusyOnly === true 直接返回 { delivered: false } 零打断；interruptAndContinue !== true 拒绝静默硬打断；若已有 interruptSteer 进行中返回 { delivered: false, reason: 'interrupt_in_progress' }；interruptAndContinue === true（仅用户显式确认且 Supervisor 先结清 E 上全部挂起 LiveDecisionSlot 后传入）非阻塞置内部 interruptSteer 并发 session/cancel 即返回（绝不阻塞锁），屏蔽该次内部 cancelled 的 turn_end(aborted)，锁外异步等待原 prompt 结算后立即衔接续发追加 session/prompt（覆盖 cancelled 与恰巧 end_turn 竞态；期间若外部 driver.cancel() 介入则清除 interruptSteer 彻底让位；若续发失败或原 prompt 非预期报错，清除 interruptSteer 并严格按序发射 input_discarded(messageId) → turn_end(stopReason='error') 或 closed 杜绝死锁），续发受理后发射 input_committed(origin='ria_steer') 与最终 turn_end，工单全程保持 running 不按取消处理
  steer(executorId: string, message: string, meta: { messageId: string; afterMessageId?: string; ifBusyOnly?: boolean; interruptAndContinue?: boolean; contextAssist?: boolean }): Promise<{ delivered: boolean; reason?: string }>
  // DSH 侧一律以 mode: 'steer' 投递以尽快送达（空闲立即开回合，在跑于最近 step 边界插入）；attachments[].path 为 Master 侧可读路径，远程驱动透明中转
  forward(executorId: string, rawContent: string, opts?: { requestId: string; attachments?: Array<{ path: string; mime: string; name?: string }> }): Promise<{ messageId: string }>

  // 严格非阻塞：发射中止信号 + 摘除收件箱残留 + 非阻塞终止指定后台工作（job/subagent）即返回，绝不阻塞调用方；底层不可中断工具软护栏封装在驱动内部
  cancel(executorId: string, opts?: { removeMessageIds?: string[]; stopBackgroundIds?: string[]; abortTurn?: boolean }): Promise<{ signalSent: boolean; removedMessageIds: string[] }>
  // permanent=true 仅用于一次性 inspector 临时会话：ACP 侧追加 session/delete 清理历史列表，DSH 忽略
  archive(executorId: string, opts?: { permanent?: boolean }): Promise<void>

  answerContinuedQuestion?(executorId: string, callId: string, answers: unknown): Promise<void>
  readTranscript(executorId: string, opts?: { fromSeq?: number; toSeq?: number; maxChars?: number }): Promise<{ text: string; at?: number } | null>
  replaySince(executorId: string, afterSeq: number): Promise<ExecutorEvent[]>
  subscribe(listener: (event: ExecutorEvent) => void): () => void
  setInteractionBridge(bridge: {
    isManaged: (executorId: string) => boolean // 绑定 Supervisor 的 isBridgeActive(E)（mode !== 'unfollowed' || hasActiveTickets(E)，所有在途工单统一处理不分叉）
    onInteraction: (req: ExecutorInteractionRequest) => Promise<InteractionDecision>
  }): () => void

  // —— 为远程 DSH Relay / 异构主机运维预留的极薄可选契约（零业务状态，上层禁止绕过驱动直连本机 ctx）——
  syncManagedExecutors?(executorIds: readonly string[]): Promise<void>
  listModels?(): Promise<Array<{ provider: string; model: string; label?: string; reasoningEfforts?: string[] }>>
  // 查询目标驱动当前可用的 Agent Preset 目录（DSH 读自 ctx.agentPresets.list() / remoteExportList()，过滤 broken 项，供新建会话 presetHint 消解）
  listPresets?(): Promise<Array<{ id: string; name?: string; description?: string; isDefault?: boolean }>>
  // DSH 侧：title 调 sessionController.rename({ sessionId, title }) 重命名；切模型严禁调 sessionController.selectModel()（会覆写用户全局默认模型），须经 ctx.llm.resolveCallConfig 校验后直接调 agent.model.select(selected) + ctx.sessions.flush(agent.session)；注意 DSH 暂不支持更改已有会话的 Agent preset（仅 create() 可设）
  updateSession?(executorId: string, patch: { title?: string; model?: ModelRef; sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'; permission?: string }): Promise<void>
  compact?(executorId: string): Promise<void>
  probeWorkspaceHead?(cwd: string): Promise<string | null>
  dispose?(): void               // 幂等释放宿主事件/桥接监听并清空驱动内部缓存（热重载与运行时销毁）
}
```

> **极薄 `ExecutorRegistry`（`lib/executor/registry.ts`，阶段 1 落好）**：按 `driverId` 动态注册/注销 1..N 个 `ExecutorDriver`（阶段 1 挂本机 `DshSessionDriver('dsh')`，后续阶段无缝挂入多实例 `AcpDriver('acp:<name>')`（不分本地/远程，仅连接命令不同）与远程 DSH Relay `RemoteDshDriver('dsh:<name>')`），纯传输层按 `executorId` / `driverId` 路由全部方法调用并汇总 `listSessions / listSessionsByDriver / subscribe / setInteractionBridge / syncManagedExecutors`，不持有任何业务状态；`listSessionsByDriver()` 优先调用驱动的 `listSessionsReport()`，按驱动保留 `error`（连接/刷新失败原因）而不是静默丢弃；当目标远程 `driverId` 尚未注册或暂时离线时，`probe(executorId)` 确定性返回 `{ status: 'unreachable' }`（绝不抛错、绝不误触发 `unfollow`）。同时暴露极薄事件 **`onDriverReady(listener: (driverId: string) => void)`**：当远程驱动晚到注册或断线重连就绪时通知 Supervisor 立即下发 `syncManagedExecutors` 并执行单驱动 **`reconcileDriver(driverId)`** 追平状态（严格零业务定时器）。

---

## 3. 五道无遗漏事件捕获闭环（严格零定时器）

1. **单向双锁护航 + `pending_dispatches` 控制表防崩溃双写**：
   - 在 `withTicketLock(T) → withExecutorLock(E)`（0 LLM 毫秒级快锁）内，先用极快同步事务向 `pending_dispatches` 控制表写入轻量防崩溃意图（`Ticket` 仍保持 `open`、`followAppliedAt = null`，零污染 `ticket_events` 与上游），再调 `driver.dispatch(E, payload)`，投递成功后于同一同步 `RiaStorage.transaction()` 内删 `pending_dispatches` 并提交 `ticket.dispatched` 切 `running`（`currentAttempt` 记 `dispatchMessageId=M_d, claimedAt=null, claimedSeq=null`）+ `pendingMessageIds = [M_d]` + 执行期原子 Follow（`followAppliedAt = now`）；若最后提交事务意外抛错，立刻尽力调用 `driver.cancel(E, { removeMessageIds: [M_d], abortTurn: false })` 补偿；
   - 持有 `executorLock(E)` 保证 `onExecutorEvent` 在事务提交并释放锁后才能消费紧随其后的 `input_committed(M_d)`；投递抛错删 `pending_dispatches` 直接 `open → failed`（或瞬态重试 ≤1 次），对上游零污染。
2. **每执行体单调 `seq` + 驱动层彻底封装底层传输与宿主差异（不依赖 `turn` 编号）**：
   - **DSH 1-based 游标对齐**：真实 DSH `0.4.0-rc.1` 的 `SessionSeq` 从 `0` 开始（`session.seq` 等于日志条数），而 Supervisor 的 `lastObservedSeq = 0` 表示「尚未消费任何事件」并过滤 `seq <= lastObservedSeq`；因此 `DshSessionDriver` 将持久化事件统一映射为 **`seq = rawSeq + 1`（1-based）**，既保证首条事件（raw 0 → public 1）可被正常观察，又使 `probe().lastSeq`（即 `session.seq`）与最后发射的事件 `seq` 严格相等（ACP 同样使用 1-based 会话内单调计数）；带外信号（`anomaly / closed`、`subagent/end`、`workspace/session-archived`）省略 `seq`、严禁伪造序号；新纳管或新建会话由 `ScopeCoordinator` / Resolve 用 `probe().lastSeq` 播种初始 `lastObservedSeq`，避免把既有历史重放进新工单；Supervisor 严格以 **`lastObservedSeq` 作为已落库事务水位（committed cursor）**（进入异步裁决窗时不推进、缺 `seq` 不推进），彻底免疫崩溃重启漏事件或跳事件；
   - **`steer` 传输差异与 `context_assist` 协议编码全下沉**：`DshSessionDriver` 按 `source.rpcId` 显式区分 5 类前缀（`ria:dispatch:`、`ria:steer:`、`ria:assist:`、`ria:inject:`、`ria:forward:`）：普通 `steer` 查 `agent.inbox.nextTurn` 决定 `queue`（`afterMessageId` 仍在队尾待领时）或 `steer`；`ifBusyOnly: true` 时仅在 `agent.status === 'running' && inOpenTurn` 下调 `agent.inject(userMessage)`，其中 `contextAssist: true` 编码为 `ria:assist:<msgId>`（普通 `ifBusyOnly` 如审批拒绝附注编码为 `ria:inject:<msgId>`）——回放 `user/message` 时 `ria:assist:` 自动产出 `input_committed(origin='ria_steer', contextAssist=true)`（进程重启 `replaySince` 仍可还原、无需运行时维护全局消息表），异常 `turn/end` 与 `agent/status('idle')` 回调直接扫描 `agent.inbox` 中带 `injected` 标记的条目同步 `inbox.remove()` 并抑制伪造 `input_discarded`（仅补记 `audit.jsonl`）；`supportsMidTurnSteer === false` 驱动（标准 ACP v1）在 `ifBusyOnly: true` 时静默返回 `{ delivered: false }`，在用户确认后的 `interruptAndContinue: true` 下由驱动内部完成非阻塞 `session/cancel` 屏蔽 `aborted` + 续发 `session/prompt`（续发失败必按序发射 `input_discarded(M_s) → turn_end(error)` 防死锁）。
   - **ACP 重启序号种子**：`AcpDriverOptions.seedSeq` 在 `createState` 与重新附着时以 SQLite `executors.lastObservedSeq` 对齐 `AcpSessionState.seq`（取 `Math.max` 只增不减），确保进程重启后首个新事件序号严格大于已持久化水位，不被 `ticket-ingress` 的单调守卫丢弃。
3. **全信道封装（内部消化 DSH / ACP 复杂性，对外只吐 7 个纯控制面正交事件）**：
   - **`DshSessionDriver` 内部订阅并归一全部宿主信号**：
     - **`session/event` → `input_committed / input_discarded / turn_end / meta_changed`**：
        - 对 Ria 投递的消息统一以 **`source.rpcId`**（`ria:dispatch / steer / assist / inject / forward`）对齐 `messageId`、`probe().pendingInputIds` 与 `cancel({ removeMessageIds })`（非 Ria 消息回退 `message.id`），并确定性归一化为 `input_committed.origin`（`ria:assist:` 额外置 `contextAssist: true`，`ria:inject:` 归为 `'ria_steer'`，**绝不归为 `'human'`** 防死循环）；附件由 `DshSessionDriver` 在传输层从 Master 本地路径适配为 base64 image 或经 `ctx.attachments.saveImage / saveFile` 挂载；用户原生直发与中途 `steer` 仅在模型步骤领取落盘 `user/message` 时触发 `origin='human'`（不监听 `agent/inbox/spliced` 入队瞬间，防 QueueDock 撤回/改稿噪音；真实 DSH `0.4.0-rc.1` 常规 `user/message` 均带 `surfaceOp: 'append'`，因此仅当 **`surfaceOp !== undefined && surfaceOp !== 'append'`**（如 `{ op: 'replace', ... }` 压缩替换）或 **`source.kind === 'compact-checkpoint'`** 时才归类为 `origin='internal'`）；`source.kind === 'user-question-reply'` 映射为 `origin='continued_reply'`（携带 `callId`）；
        - 运行期捕获持久化事件 `sandbox/mode`（写入时不附加非法 `source` 字段）、`permission/preset`、`session/title`、`model/selection`、`workspace-root/change`（携带 1-based `seq`）以及注册表事件 `workspace/session-archived`（无 `seq`，并同步触发 `cleanupSession(sessionId)` 回收每会话内存缓存），统一映射为 **`meta_changed`**；`listSessions()` 对在线会话优先读取 `ctx.workingDirectory?.get(session)`、对冷会话回退 `workingDirectory` 持久化投影而非不可变的 `header.cwd`；
        - `turn/end`（经 `session/event` 监听 `event.type === 'turn/end'`）完整覆盖 DSH `TurnEndReasonMap`（`completed / aborted / forked→aborted / error / max-tokens→limit / blocked / interrupted`），顺带汇总本轮 `deliverables/presented` 交付文件清单与当前仍活跃的后台 `job` / 异步 `subagent`（`activeBackground[]`）；
      - **后台工作统一聚合（`job` + 异步 `subagent` → `background_settled`）**：DSH `jobs.list(executorId)` 会返回无主任务，驱动严格按 `job.owner === executorId` 过滤并忽略 `cause === 'teardown'` 的清理结算；`jobSettledSeq` 映射按上限 1,000 条 FIFO 有界淘汰防泄漏；微任务顺序（先 `append("job/settled")` 后 `deliverSettlement()`，带 1-based `seq`）、`probe().wakePending` 判定及异步 `subagent/end`（带外信号省略 `seq`）全部封装在 `DshSessionDriver` 内部，统一向 Supervisor 发出 **`background_settled({ seq?, settledIds, summary, wokeNextTurn })`**；
      - **交互与超时统一封装（`approval/request` + `user-questions/request`）**：
        - 两个 waterfall 均须以 **`{ prepend: true }`** 注册以确保先于 `dsh-api-remotes` 拦截（防评估期原生弹窗闪烁）；入口 O(1) 检查 `bridge.isManaged(sessionId)`（绑定 Supervisor `isBridgeActive(E)`），非纳管且无在途单直接 `return next()` 零干扰；
        - 内部封装 **`fallbackToNativeUi` 的私有 `bridge.signal` 隔离**（在调用 `next()` 前隔离替换 `signal`，保持到下游 waterfall Promise settle 后才在 `finally` 还原——DSH `api-remotes` 异步入队、`api-gateway` 稍后才读取 `request.signal`，提前还原会让原生网关绑定上游 signal，Ria 胜出后无法下发 cancel 帧关闭弹窗；绝不 abort 原始 `exec.signal`；无浏览器连接时 DSH `user-questions/request` 抛出 `code === 'NO_PROVIDER'` 映射为 `{ kind: 'unavailable' }` 保活）、`askTimed` 的**双路 `ASK_TIMED_OUT` 捕获**（严格区分前台超时与用户主动中止 `turn_aborted`，绝不把主动取消误判为 `ask_timed_out`；严禁 Ria 空占 `attachWait`）、以及阻塞超时请求的首帧 `watchTimeout` 与 `holdTimeout` 包装；对 DSH `approval/request` 返回 `'rejected'` 且附带非空 `note` 时，同回合经 `agent.inject()`（`ria:inject:`，`origin='ria_steer'`）补充拒绝理由；对外只暴露统一的 `ExecutorInteractionRequest.timeout` 与带结构化 `InteractionAbortReason` 的单一路 `signal`；
      - `agent/status` / `agent/error` 异常回落（带外发射无 `seq` 的 `anomaly('idle_without_turn_end' | 'error')`，严禁推进 `lastObservedSeq`，触发事件驱动 `replaySince` 回补，控制面同步记入 `supervisor-events.jsonl`）。
   - **`DshSessionDriver.probe(executorId, opts?)` 与冷会话零读盘**：在线会话直读活 `Agent / Session` 状态与 `ctx.sessionProjections.getProjections(session, ['userQuestions'])`；未激活冷会话优先走 **`sessionPersistence.stat()`（仅读文件头）+ `sessionProjections.getProjectionsFromCache(header, ['inbox', 'userQuestions'])`（零日志解压）** 恢复 `lastSeq / pendingInputIds / continuedQuestions`；调度/选人场景使用 `{ mode: 'fast' }` 即使缓存未命中也绝不解压冷日志；启动对账对无在途工作的空闲执行者强制 `{ mode: 'fast' }`，仅当该执行者存在 `running` 工单、`pending_dispatches` 或 `continued_questions` 时才允许 `mode: 'full'`（首次接管缓存缺失兜底）；为避免重启时单个巨型日志撑爆堆，`full` 仅在 `stat` 的 `sizeBytes <= 4 MiB`（若提供 `eventCount`，还须 `<= 10,000`）时才允许通过 `sessionPersistence.open` 单次读取，超大冷会话只返回缓存投影并标记 `coldReadDeferred`，启动对账不再对其 replay、确认 pending 或唤醒 open 队列；对冷日志 deferred 后仍为 `running` 的工单按 Fail-closed 结算为 `blocked(environment_lost)`（结算清理其过时 pending WAL），并由重启通知列为“待确认（冷日志）”；`full` 仍不经 `sessionController.state()` / `sessionQuery.readSession()` 三次全量解压并污染 `SessionObservationReader` 内存缓存；`listSessions()` 在挂载 `sessionProjections` 时仅读零 I/O 投影缓存，不再对无标题冷会话逐条调用 `readTitle()` 全量读盘；归档或 `dispose()` 时通过统一 `cleanupSession` / `clear` 彻底回收 `inspectorSessionIds / inboxMirrors / turnCaches / subagentRuns / toolArgsCache / jobSettledSeq`；
   - **`DshSessionDriver.cancel({ removeMessageIds, stopBackgroundIds, abortTurn })`**：`abortTurn !== false` 时非阻塞发射中止信号，同步摘除 `removeMessageIds` 收件箱残留，并对 `stopBackgroundIds` 统一非阻塞终止对应后台 `job`（`ctx.jobs.kill`）或异步 `subagent`（`ctx.subagents.interrupt(subagentSessionId, { kind: 'user' })`）后**立即返回**；不可中断工具的软停止护栏完全封装在驱动内部，不对外暴露，**绝不阻塞 `executorLock(E)`**；
   - **传输离线（`anomaly('unreachable')`）与会话销毁（`closed`）严格解耦**：
     - ACP 子进程（无论连接命令指向本机还是远端）发生 `exit / error / stdout close` 时，表明当前传输进程已退出，向该 `driverId` 下全部活跃 `executorId` 扇出 `closed` 各自独立结算；
     - 远程持久化驱动（未来远程 DSH Relay `dsh:<name>`）发生网络隧道断开时，远端会话仍在独立运行并落盘日志，**严禁扇出 `closed`**，仅发 `anomaly('unreachable')`（保留在跑 `running` 单与 `pending_dispatches` 现场、绝不自动 `unfollow`、绝不误判为未送达而双发），待重连触发 `onDriverReady(driverId)` 经 `reconcileDriver(driverId)` 无损追平；
    - **`AcpDriver` 完整协议映射**：单驱动实例按 `sessionId` 多路复用管理 1..N 个会话，硬绑定 `session/update`（`agent_message_chunk` 在驱动内部聚合为 `turn_end.finalText` 不向外刷流式碎片、`current_mode_update / config_option_update → meta_changed`；`AcpDriver.archive` 完成后发射 `meta_changed(archived=true)` 与 DSH 对称）、`session/prompt`（含 `stopReason: 'max_turn_requests' → 'limit'`；当 `supportsMidTurnSteer === false` 且收到经用户确认的 `steer(..., { interruptAndContinue: true })` 时，若已有 `interruptSteer` 进行中返回 `{ delivered: false, reason: 'interrupt_in_progress' }`，否则驱动内部置 `interruptSteer` 并非阻塞发 `session/cancel`，吞掉该次内部 `cancelled` 不发 `turn_end(aborted)`，锁外待原 prompt 结算后重置本段输出缓冲并立即续发追加 `session/prompt`——`readTranscript(claimedSeq, endSeq)` 完整保留前段中断前记录 + `ria_steer` + 续发段，最终 `turn_end.finalText` 取续发段终答；若续发失败或原 prompt 异常报错，清除 `interruptSteer` 并按序发射 `input_discarded(M_s) → turn_end(error)` 防死锁；且让位于任何外部 `driver.cancel()`）、`session/request_permission`（`kind: 'approval'`）、可选 `elicitation/create`（`kind: 'question', intent: 'question'`，按能力协商）与 **`$/cancel_request`**（立即以 `{ kind: 'peer_cancelled' }` abort 对应交互的 `req.signal` 触发 `LiveDecisionSlot` 撤卡收口）。

   - **ACP 兼容与诊断**：除 `configOptions` 外读取 `models.currentModelId / availableModels`（作为初始模型、`listModels` 与无 model 配置项或 model configOption 候选为空时的模型候选），模型切换回退 `session/set_model`；显式 `provider` 时只接受精确 `provider/model` 匹配；子进程 stderr 经凭据脱敏后仅把 error/warn/fatal 行通过 `onAudit` 记入 `acp.stderr`，连接关闭原因携带脱敏截断摘要，`probe` 不可达附可选 `diagnostic`，新建连接会清空旧 stderr 缓存。

   > **ACP v1 实现备注（2026-12-30）**：`lib/executor/acp/` 已实现上述最小闭环。配置入口（`config.acpDrivers` 与 `state.json drivers.acp` 合并）、真实 opencode 2.6.7 实测差异与未实现项（`elicitation/create`、`compact`、会话引用归零自动关闭子进程等）见 [board-channels-acp.md §3.1](../peripheral/board-channels-acp.md)。实现上 `dispatch` 不发射 `input_committed`；`steer` 的 `input_committed(origin='ria_steer')` 在续发 `session/prompt` 成功返回后、最终 `turn_end` 前发射，续发失败则 `input_discarded → turn_end(error)`；`readTranscript` 以 turn 分段的起始 `seq` 选择转录段（先中断段与续发段可同属原 attempt）。

4. **模块化对账：`reconcileDriver(driverId)` 与启动期一次性全量对账（`reconcileOnBoot`，非定时轮询）**：
   - **单驱动可复用原语 `reconcileDriver(driverId)`**：同时服务于启动期对账（逐个已注册驱动执行）与远程驱动晚到/重连事件（`onDriverReady(driverId)` 立即触发），确保零定时器追平断网期间的全部日志事件：
     - 若驱动当前在线，先同步下发 `syncManagedExecutors`（如实现），再扫描该驱动下全部已纳管会话：无 `running` 工单、无 `pending_dispatches` 且无 `continued_questions` 的空闲执行者以 `{ mode: 'fast' }` probe（只读 `stat()` + 投影缓存，绝不整份读冷日志），只有确有在途工作需精确核对 inbox/续答状态时才使用 full probe（若日志 `sizeBytes > 4 MiB` 或 `eventCount > 10,000`，则即使有在途工作也只返回缓存投影并跳过本次 replay/pending 确认/队列唤醒，避免巨量日志在启动时撑爆堆）；凡 `probe(E).status === 'archived'` 自动置 `mode='unfollowed'`（`unreachable` 保持不变防误判）；
     - **先于 `open` 唤醒**：扫描 `pending_dispatches` 控制表中归属该驱动的全部待对账工单——若为远程 `'dsh:<name>'` 且 `probe(E).status === 'unreachable'` 则**原地保留 `pending_dispatches` 等待重连对账（绝不误清重派双写）**；在线时 DSH 侧查会话日志与 `probe().pendingInputIds` 是否存在 `dispatchMessageId`（存在则反序列化 `payloadJson` 并附 `commitSeq` 幂等补完 `ticket.dispatched` + 推进 `lastObservedSeq` + 执行期 Follow 并删意图后进入下步 `running` 对账，不存在则删意图交后续步骤恢复调度）；ACP 侧若无法经回放确认已收单，一律 Fail-closed 删意图并转 `blocked(blockerCode='environment_lost')`（绝不对 `write` 单盲目双发）；
     - 扫描该驱动下全部 `running` 工单：若 `probe(E).status === 'unreachable'`（如远程驱动启动尚未重连），保持 `running` 静待 `onDriverReady` 追平（用户仍可随时人工 `cancel`）；在线时调用 `driver.probe + replaySince(lastObservedSeq)`（因 `lastObservedSeq` 为严格已落库水位，崩溃于 `activeVerdicts` 窗内的未决 `turn_end` 必被完整重放）喂给同一单调匹配器（补结已 `turn_end` 的单，其中 `stopReason === 'interrupted'` 直落 `blocked(environment_lost)`、对照 `probe().pendingInputIds` 确定性核对未领取（`!isClaimed(T)`）仍在队的单、对照 `probe().activeBackground` 核对 `backgroundWorkIds` 是否因重启终止，真中断则明确标 `blocked(blockerCode='environment_lost')` 暴露）；同时将在线会话的 `probe().continuedQuestions`（含前台等待期崩溃被 DSH `TOOL_OUTCOME_UNKNOWN` 自动转入 `continued` 的提问，无工单回合允许 `ticketId=null`）与本地 `continued_questions` 控制表双向对账补齐缺失项并清理已核销残留；另按 `inspector = 1 AND inspector_cleaned_at IS NULL AND status IN ('done','failed','cancelled')`（仅限系统内部 `inspector: true` 临时只读会话，`archive({ permanent: true })`）精准补齐重启/断网漏回收的临时 Inspector 会话；
     - **空闲纳管会话水位对齐**：对本驱动下所有在线已纳管会话 `E`（`mode !== 'unfollowed'` 且 `probe(E).status` 非 `unreachable / archived`，`probe(E).lastSeq != null`），在上述对账收口后于 `withExecutorLock(E)` 内复核若当前**无 `running` 工单（含未处于 `activeVerdicts`）、无 `pending_dispatches` 且无活跃内存 `observedSlot`**，将 `executors.lastObservedSeq` 单调对齐至 `Math.max(E.lastObservedSeq, probe(E).lastSeq)`（绝不跨越任何正在结算中的 `activeVerdicts / observedSlot` 未决事件，防止无工单的闲聊/未建单会话跨重启或远端断连恢复后水位长期滞后）；
     - **唤醒本驱动全部就绪 `open` 工单（含 `executorId = null` 搁浅单）**：对已排队的 `open(executorId = E)` 按空闲槽位补调 `wakeExecutorQueue(E)`；对因建单/`update`/`reopen`/建会话前崩溃或远端离线而滞留的 **`open(executorId IS NULL)`** 工单，一并送入统一派发选人入口，绝不永久搁浅；
   - **`reconcileOnBoot` 全局收口**：对全部已注册驱动执行 `reconcileDriver(driverId)`；对未注册/启动失败的驱动按 `driverKindOf(driverId)` 分流——仅远程 **`'dsh:<name>'`**（`probe` 返回 `unreachable`）保留其 `pending_dispatches` 与 `running` 现场等待重连，而 **`'acp:<name>'`** stdio 子进程已随进程重启终止，对其残留的 `pending_dispatches` 与 `running` 工单立即 Fail-closed 删意图并落 `blocked(blockerCode='environment_lost')` 通知 Chat（杜绝孤儿 `running` 单永久卡死）；随后执行 `PlanTriggerEngine` 触发器对账与可执行计划续推（含 `ctx.schedule` 对账、`on_boot / on_tickets / on_driver_ready` 补点火与无非终态单的可执行计划续推，详见 [Ticket × Executor 状态机](ticket-executor-sm.md)）；
   - 由 `WorkspaceProfileSyncer` 调 `syncWorkspaceProfile` 补写已 `done` 但未落盘的工作区摸底结论；跨重启存活的 `continued_questions` 问答仍经 `driver.answerContinuedQuestion`（底层 `ctx.userQuestions.answer`）承接。
5. **结算层 Fail-closed**：
   - `TurnVerdict` 失败/超时/JSON 损坏时，绝不滞留 `running` 占槽，确定性落 `blocked(blockerCode='verdict_unavailable')`、同事务推进 `lastObservedSeq` 至冻结快照 `endSeq`（如非空）、移出内存 `activeVerdicts` 并回补窗内滞留事件、附末轮原文，同步释放 `E` 活跃槽。
