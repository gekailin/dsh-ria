# 核心设计 · Executor 极薄传输抽象层与事件捕获（`lib/executor/`）

> **隶属**：[总体架构](../architecture.md) · 核心设计
> **关联文档**：[Ticket × Executor 状态机](ticket-executor-sm.md) · [Supervisor 控制面](supervisor-control.md) · [看板 / 通道 / ACP 扩展](../peripheral/board-channels-acp.md)

---

## 1. 设计原则：彻底“脱业务”的纯传输层

所有工作执行体均为**无侵入标准会话**（不篡改系统提示词、工具集与用户配置），DSH 与 ACP 保持 100% 接口对称。

**职责边界硬红线**：
- **`lib/executor/` 严禁持有任何业务概念**：不感知 `Ticket`、`TaskBrief`（文本渲染归 `lib/supervisor/runtime/brief-builder.ts`）、`LiveDecisionSlot`（多端竞速与风险评估归 `lib/supervisor/runtime/`）、`mode / tags / pinnedTags / negTags / roleNote / cognition`。它只负责把 DSH 会话或 ACP 子进程封装为统一的纯传输驱动；
- **三层正交身份与 `(hostId, cwd)` 匹配铁律（原生兼容本机多驱动、远程 DSH Relay、远程 ACP 与单驱动多会话）**：
  - **`WorkspaceLocator = (hostId, cwd)`** 标识物理/执行体命名空间上的唯一工作区，`hostId` 仅三种规范形态：
    - `'local'`：本机 DSH；
    - `'remote:<name>'`：统一指代远程 DSH（`<name>` 为用户配置的稳定逻辑名，与 IP/port 解耦）；
    - `'acp:<name>'`：统一指代 ACP（**同时涵盖本地 stdio 与远程端口连接的 ACP**，`<name>` 为用户配置的稳定逻辑名，不绑定进程 PID 或 IP/port，配置调整、进程重启或迁机改端口时工作区与历史主键保持连续不断链）；
  - **路径规范化按 `hostId` 分流**：`hostId === 'local'` 沿用 `canonicalCwd(p)`（`realpathSync` 优先，目录未建时回退 `path.resolve` 去尾斜杠）；`hostId !== 'local'`（即 `'remote:<name>'` 与 `'acp:<name>'`）**严禁触碰本地 FS 或调用本地 `realpathSync` / `path.resolve`**，仅做纯词法规范化；
  - **严格等值匹配**：`a.hostId === b.hostId && normalizeCwd(a.hostId, a.cwd) === normalizeCwd(b.hostId, b.cwd)`，绝不做子目录模糊吞并，也绝不跨 `hostId` 误配同名路径；
  - **单驱动实例 1:N 多 Executor**：`driverId` 支持 **`'dsh'`（本机 DSH，`hostId='local'`）、`'dsh:<name>'`（远程 DSH，`hostId='remote:<name>'`）与 `'acp:<name>'`（本地 stdio / 远程端口 ACP，`hostId='acp:<name>'`）**，均归属对应 `hostId` 并可同时并发管理多个不同 `cwd` 的会话；`executorId` 约定本机 `'dsh'` 保留原生 `sessionId`，**所有非本机驱动（远程 `'dsh:<name>'` 与全部 `'acp:<name>'`）统一采用 `${driverId}:${rawSessionId}`**，防止跨节点/跨实例主键碰撞并支持 O(1) 前缀路由。

### 纳管三态业务能力矩阵（由 Supervisor 基于 `executors.mode` 施加于传输层之上）

| 能力维度 | `mode = 'dispatch'`（接管） | `mode = 'observe'`（仅关注） | 未纳管 / 已取关 |
|---|---|---|---|
| **Phase B 自动派活** | ✅ 参与候选池 | ❌ 永不参与 | ❌ 不可见 |
| **用户显式点名派工单**（`ria_chat_tickets`） | ✅ 直接派发 | ✅ **允许直接派发**（不自动升级为 `dispatch`，仍维持 `mode='observe'`，完整走 Ticket 生命周期） | ✅ **唯一命中未归档普通会话时自动轻量登记为 `observe` 后直接派发**（不升 `dispatch`、不触发摸底；找不到/重名/已归档/跨仓才 `reject(need_user_confirm)`） |
| **原文直转**（`ria_chat_forward`） | ✅ 允许（`steer` 模式，尽快送达） | ✅ 允许（`steer` 模式，不升 `dispatch`） | ✅ 唯一命中未归档普通会话时自动轻量登记 `observe` 后以 `steer` 模式转发（不触发摸底） |
| **原生直发建单与动向回传** | ✅ `observedSlot` 实时建 `origin='observed'` 单或续跑老单（走 Ticket 通知）；未建单的用户原生直发（`isHumanDirect=true`，不含 `forward`）即时经 `session_user_message` 通知 Chat；执行者回复走 Ticket 或 `session_reply` | ✅ **完全一致** | ❌ 零监听、零建单、零通知 |
| **审批 / 问答桥接**（`LiveDecisionSlot`） | ✅ 轻量 LLM 低风险代批 + 多端竞速 | ✅ 默认不代批，受单一全局开关 `settings.observeAutoApprove` 控制（默认 `false`，不做单会话独立开关；用户开启后对全部 `observe` 会话统一启用轻量 LLM 低风险代批）+ 多端竞速 | ❌ 无在途工单时 `isBridgeActive(id)` O(1) 返回 `false`，waterfall 首行直接 `return next()`，零干扰（**有在途工单时统一保持桥接直至完结，不按 `origin` 分叉；延长监听期间仅处理归属已有工单的审批/问答，无关回合直接透传 `next()`**） |
| **工作区 Lazy 摸底**（`ensureWorkspaceRecon`） | ✅ `ria_chat_scope` 触发 | ✅ `ria_chat_scope` 触发（单个会话也触发所在工作区摸底；直派单与 `forward` 顺手轻量 `observe` 均不触发） | ❌ 不摸底 |
| **退出 / 取关行为** | 无论 `dispatch` 还是 `observe`，所有取关**一律直接 `unfollow`**（降级 `dispatch→observe` 亦仅停后续自动派活），**所有在途工单统一处理、零例外不分叉**（包括已派 `running / open` 单、已建 `origin='observed'` 旁听单以及正在跑的工作区只读摸底单 `T_onb`，均继续监听直至自然跑完结算交付，无需解绑、不切 `blocked`、不中止、不弹窗逼用户杀单）；`unfollow` 立即置 `isEnrolled(E)=false`（移出 Phase B、中止尚未落单的内存 `observedSlot`、停止新建旁听单与事后归因），若有在途工单则保持 `isBridgeActive(E)=true` 进入延长监听——**延长监听期间，与已有工单无关的消息（`session_user_message`）、无关回复（`session_reply`）及无关回合审批均不再转发**，全部在途工单终结后自动彻底摘除；若此刻无任何在途工单，则立刻将挂起 `LiveDecisionSlot` 静默交还原生 UI（`passthrough_to_native`，绝不误拒）并摘除监听；**会话级与驱动传输级解耦**：用户已有会话（标准 DSH 或 `createdBy='user'` 的 ACP 历史会话）**绝不归档/删除/修改/中止**，`createdBy='ria'` 的 ACP 会话等所有在途工单结完仅关闭该单会话（`session/close`），绝不牵连同 ACP 实例的兄弟会话（仅当 Ria 自拉起的本地 stdio ACP 子进程引用归零时才可回收空闲子进程）；保留历史工单/Topic/`overview`/记忆；重纳管以最新 `seq` 初始化 `lastObservedSeq` 不回放旧历史 | *(与左列完全一致：直接 `unfollow`，所有在途工单统一监听到结束)* | — |

---

## 2. 核心 TypeScript 接口契约（纯传输、零业务耦合）

```ts
export type ExecutorDriverKind = 'dsh' | 'acp'

export interface WorkspaceLocator {
  hostId: string                 // 'local'（本机 DSH）| 'remote:<name>'（远程 DSH）| 'acp:<name>'（本地 stdio 与远程端口 ACP 统一用逻辑名）
  cwd: string                    // 按 hostId 分流规范化（仅 local 调 realpathSync）
}

export interface ExecutorCapabilities {
  midTurnSteer: boolean          // DSH: true, ACP v1: false（传输差异在 Driver 内部封装）
  rawForward: boolean            // DSH: true, ACP v1: false
  hostSandboxGrant: boolean      // DSH: true, ACP v1: false
  canArchive: boolean            // DSH: true, ACP: close/dispose
  supportsImages: boolean
  backgroundJobs: boolean        // DSH: true（ctx.jobs / job/registered / job/settled）, ACP v1: false
  supportsReadOnlyInspector?: boolean // DSH（本机与远程 Relay）: true；ACP 按 mode='plan' 能力动态协商
}

export interface SessionSnapshot {
  executorId: string             // 本机 dsh 为 sessionId；所有非本机驱动（远程 dsh:<name> 与 acp:<name>）为 `${driverId}:${rawSessionId}`
  driverKind: ExecutorDriverKind // 远程 DSH Relay 仍为 'dsh'，完整继承 DSH 能力而非降级为 'acp'
  driverId: string               // 'dsh' | 'dsh:<name>' | 'acp:<name>'
  hostId: string                 // 'local' | 'remote:<name>' | 'acp:<name>'，与 cwd 组成 WorkspaceLocator
  title: string
  cwd: string                    // 按 hostId 规范化后的绝对路径，严格 (hostId, cwd) exact 匹配
  archived: boolean
  model?: { provider?: string; model?: string; reasoningEffort?: string }
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access' // 宿主会话当前真实文件沙箱档位（DSH 读自 sandboxPolicy / session 投影，供 Phase B 与审批护栏同步）
  capabilities: ExecutorCapabilities
}

export interface DispatchPayload {
  ticketId: string               // 仅用于嵌入元数据，供重启无损认领
  messageId: string              // dispatchMessageId
  text: string                   // 由 Supervisor brief-builder 渲染好的纯文本（含 TaskBrief 或极简续跑句）
  // 语义契约：attachments[].path 始终为 Master 侧本机可读路径；远程驱动（如 RemoteDshDriver）在传输层透明中转上传
  attachments?: Array<{ path: string; mime: string; name?: string }>
}

export type NativeInteractionOutcome =
  | { status: 'allowed_once' }
  | { status: 'rejected' }
  | { status: 'answered'; answers: unknown }
  | { status: 'continued'; callId: string }
  | { status: 'unavailable' }    // 无活跃前端浏览器（如纯手机在线），Supervisor Slot 忽略并保活等待
  | { status: 'cancelled' }

export interface ExecutorInteractionRequest {
  requestId: string
  executorId: string
  kind: 'approval' | 'question'
  subKind?: 'question' | 'approval' | 'plan_review'
  toolName?: string
  detail?: unknown
  question?: string
  options?: Array<{ id: string; kind?: string; label: string }>
  timed?: boolean                // DSH ask_user_question wait.timed=true
  callId?: string                // continued 迟到续答标识
  timeout?: { id: string; hold?: () => boolean | Promise<boolean> } // DSH 阻塞提问可选 deadline 句柄（兼容远程异步或仅本机有效）
  signal: AbortSignal            // 宿主原生超时 / Turn 中止信号
  fallbackToNativeUi?: (opts: { signal: AbortSignal }) => Promise<NativeInteractionOutcome>
}

export type InteractionDecision =
  | { kind: 'allow_once' }
  | { kind: 'reject'; note?: string }
  | { kind: 'answer'; answers: unknown }
  | { kind: 'continued'; callId: string } // wait.timed=true 且 ASK_TIMED_OUT 前台转后台续答
  | { kind: 'passthrough_to_native' } // unfollow 时静默脱钩交还原生 UI
  | { kind: 'cancelled' }

export type ExecutorEvent =
  | { seq: number; type: 'message_claimed'; executorId: string; messageId: string; at: number }
  | { seq: number; type: 'user_message'; executorId: string; messageId?: string; text: string; isHumanDirect: boolean; isRiaDispatch: boolean; isRiaForward: boolean; sourceKind?: string; at: number }
  | { seq: number; type: 'job_registered'; executorId: string; jobId: string; kind: string; label: string; startedAt: number; toolCall?: { callId?: string; rootCallId?: string }; at: number }
  | { seq: number; type: 'job_settled'; executorId: string; jobId: string; status: 'completed' | 'killed' | 'failed'; cause: string; detail?: string; startedAt: number; toolCall?: { callId?: string; rootCallId?: string }; at: number }
  | { seq: number; type: 'inbox_discarded'; executorId: string; messageId: string; reason?: string; at: number }
  | { seq: number; type: 'turn_start'; executorId: string; at: number }
  | { seq: number; type: 'assistant_delta'; executorId: string; text: string; at: number }
  | { seq: number; type: 'tool_activity'; executorId: string; callId: string; name: string; status: string; diff?: { path: string; oldText?: string; newText: string }; at: number }
  | { seq: number; type: 'approval_settled'; executorId: string; requestId: string; outcome: 'allowed' | 'rejected' | 'cancelled'; at: number }
  | { seq: number; type: 'user_question_settled'; executorId: string; requestId: string; outcome: 'answered' | 'continued' | 'cancelled'; callId?: string; at: number }
  | { seq: number; type: 'turn_end'; executorId: string; stopReason: 'completed' | 'aborted' | 'error' | 'max_tokens' | 'refusal'; finalText: string; error?: string; at: number }
  | { seq: number; type: 'status_anomaly'; executorId: string; reportedStatus: 'idle' | 'error' | 'archived' | 'unreachable'; at: number }
  | { seq: number; type: 'closed'; executorId: string; reason: string; at: number }

export interface ExecutorDriver {
  readonly kind: ExecutorDriverKind
  readonly driverId: string      // 'dsh' | 'dsh:<name>' | 'acp:<name>'
  readonly hostId: string        // 'local' | 'remote:<name>' | 'acp:<name>'
  readonly capabilities: ExecutorCapabilities

  listSessions(): Promise<SessionSnapshot[]>
  probe(executorId: string): Promise<{ status: 'idle' | 'busy' | 'unreachable' | 'archived'; wakePending?: boolean; lastSeq?: number; queuedMessageIds?: string[]; activeJobs?: Array<{ jobId: string; kind: string; label: string; startedAt: number; toolCall?: { callId?: string; rootCallId?: string }; status: 'running' | 'stopping' }> }>

  create(spec: {
    cwd: string
    title?: string
    preset?: string
    inspector?: boolean          // true 时使用专用只读 Inspector 模板（仅 read/glob/grep/session 只读工具）
    model?: { provider?: string; model?: string; reasoningEffort?: string }
    sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access' // 可选初始文件沙箱档位（因 DSH 默认 permissionPresets 仅含 workspace-write/danger-full-access、不含 read-only，DshSessionDriver.create 按 sessionController.create → resolveAgent → rename → selectModel → session.append('sandbox/mode', { mode }) 分步初始化并保持默认 approval='ask'；不支持强只读模式的 ACP 驱动须 Fail-closed 拒绝）
  }): Promise<SessionSnapshot>

  dispatch(executorId: string, payload: DispatchPayload): Promise<{ messageId: string; baseSeq: number }>
  // mode 由 Supervisor 按 claimedAt === null ? 'queue' : 'steer' 传入，保持 DshSessionDriver 无业务状态
  steer(executorId: string, message: string, meta: { ticketId: string; messageId: string; mode: 'queue' | 'steer' }): Promise<{ delivered: boolean }>
  // DSH 侧一律以 mode: 'steer' 投递以尽快送达（空闲立即开回合，在跑于最近 step 边界插入）；attachments[].path 为 Master 侧可读路径，远程驱动透明中转
  forward(executorId: string, rawContent: string, opts?: { requestId: string; attachments?: Array<{ path: string; mime: string; name?: string }> }): Promise<{ messageId: string }>

  // 严格非阻塞：立即发射中止信号 + 同步摘除收件箱残留 + 非阻塞终止指定后台任务即返回，绝不 await 不可中断工具结束
  // abortTurn 默认 true；为 false 时仅按 removeMessageIds 摘除收件箱待领消息而不中止正在运行的回合
  cancel(executorId: string, opts?: { removeMessageIds?: string[]; killJobIds?: string[]; abortTurn?: boolean }): Promise<{ signalSent: boolean; removedMessageIds: string[]; killedJobIds?: string[]; softGuardActive?: boolean }>
  // permanent=true 仅用于一次性 inspector 临时会话：ACP 侧追加 session/delete 清理历史列表，DSH 忽略
  archive(executorId: string, opts?: { permanent?: boolean }): Promise<void>

  answerContinuedQuestion?(executorId: string, callId: string, answers: unknown): Promise<void>
  readTranscript(executorId: string, opts?: { maxChars?: number }): Promise<{ text: string; at?: number } | null>
  replaySince(executorId: string, afterSeq: number): Promise<ExecutorEvent[]>
  subscribe(listener: (event: ExecutorEvent) => void): () => void
  setInteractionBridge(bridge: {
    isManaged: (executorId: string) => boolean // 绑定 Supervisor 的 isBridgeActive(E)（mode !== 'unfollowed' || hasActiveTickets(E)，所有在途工单统一处理不分叉）
    onInteraction: (req: ExecutorInteractionRequest) => Promise<InteractionDecision>
  }): () => void

  // —— 为远程 DSH Relay / 异构主机运维预留的极薄可选契约（零业务状态，上层禁止绕过驱动直连本机 ctx）——
  // 将 Supervisor 当前 isBridgeActive 集合镜像同步给远端驱动本地缓存（供远端本地同步判断 isManaged，断网时 Fail-open 透传 next() 给远端原生 UI）
  syncManagedExecutors?(executorIds: readonly string[]): Promise<void>
  // 按 driverId 查询目标主机已授权模型目录（支撑 ria_host_query(models) 与跨机模型路由）
  listModels?(): Promise<Array<{ provider: string; model: string; label?: string; reasoningEfforts?: string[] }>>
  // 支撑 ria_chat_debug 跨主机改标题 / 换模型 / 调权限，以及复用目标宿主原生 /compact 路径触发压缩
  updateSession?(executorId: string, patch: { title?: string; model?: { provider?: string; model?: string; reasoningEffort?: string }; sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'; permission?: string }): Promise<void>
  compact?(executorId: string): Promise<void>
  // 可选：查询目标主机指定 cwd 的 Git HEAD（供远程工作区摸底新鲜度判断；未实现时优雅回退时间窗）
  probeWorkspaceHead?(cwd: string): Promise<string | null>
}
```

> **极薄 `ExecutorRegistry`（`lib/executor/registry.ts`，阶段 1 落好）**：按 `driverId` 动态注册/注销 1..N 个 `ExecutorDriver`（阶段 1 挂本机 `DshSessionDriver('dsh', hostId='local')`，后续阶段无缝挂入本地 stdio / 远程端口 `AcpDriver('acp:<name>', hostId='acp:<name>')` 与远程 DSH Relay `RemoteDshDriver('dsh:<name>', hostId='remote:<name>')`），纯传输层按 `executorId` / `driverId` 路由全部方法调用并汇总 `listSessions / subscribe / setInteractionBridge / syncManagedExecutors`，不持有任何业务状态；当目标远程 `driverId` 尚未注册或暂时离线时，`probe(executorId)` 确定性返回 `{ status: 'unreachable' }`（绝不抛错、绝不误触发 `unfollow`）。同时暴露极薄事件 **`onDriverReady(listener: (driverId: string) => void)`**：当远程驱动晚到注册或断线重连就绪时通知 Supervisor 立即下发 `syncManagedExecutors` 并执行单驱动 **`reconcileDriver(driverId)`** 追平状态（严格零业务定时器）。

---

## 3. 五道无遗漏事件捕获闭环（严格零定时器）

1. **单向双锁护航 + `pendingDispatch` 持久化意图防崩溃双写**：
   - 在 `withTicketLock(T) → withExecutorLock(E)`（0 LLM 毫秒级快锁）内，先用极快同步事务记录轻量 **`T.pendingDispatch`**（仍保持 `open`、`followAppliedAt = null`，对上游零污染），再调 `driver.dispatch(E, payload)`，投递成功后于同一同步 `RiaStorage.transaction()` 内清 `pendingDispatch` 并提交 `running(claimedAt=null, claimedSeq=null)` + `pendingMessageIds = [M_d]` + 执行期原子 Follow（`followAppliedAt = now`）；若最后提交事务意外抛错，立刻尽力调用 `driver.cancel(E, { removeMessageIds: [M_d], abortTurn: false })` 补偿；
   - 持有 `executorLock(E)` 保证 `onExecutorEvent` 在事务提交并释放锁后才能消费紧随其后的 `claimed(M_d)`；投递抛错清 `pendingDispatch` 直接 `open → failed`（或瞬态重试 ≤1 次），对上游零污染。
2. **每执行体单调 `seq` + 驱动层封装传输差异（不依赖 `turn` 编号）**：
   - DSH 事件复用持久化日志单调递增 `seq`，ACP 使用会话内单调计数；Supervisor 按 `executorId` 串行消费并持久化推进 `lastObservedSeq`；
   - `steer` 显式传入纯传输 `mode: 'queue' | 'steer'`（由 Supervisor 按 `claimedAt === null` 判定），`DshSessionDriver` 零内部状态统一直译为 `sessionController.prompt({ requestId: messageId, mode })`（`queue` 不打断人类前置回合，`steer` 在执行中即时插入且在 `backgroundJobIds` 空闲间隙亦能拉起回合，自带 `requestId` 幂等去重与冷会话恢复）；`AcpDriver` 内部封装 `pendingSteers[]` 回合后追跑；Ticket 核心只看极简 `pendingMessageIds`。
3. **全信道订阅 + 非阻塞 `cancel` 同步清理收件箱 + 底层审批句柄透明上抛**：
   - **`DshSessionDriver` 订阅 4 路信号**：`session/event`（含持久化事件 `job/registered`、`job/settled`，透传 `startedAt` 与 `toolCall: { callId, rootCallId }`；因 DSH `dsh-jobs-local.settle()` 会先同步 `session.append("job/settled")` 再执行 `this.emit("settled")` 触发 `dsh-tool-jobs` 的 `deliverSettlement()`，驱动层/Supervisor 必须经纯微任务 `queueMicrotask` 等同步 `settle()` 调用栈走完后再通过 `probe()` 检查 `status === 'idle' && !wakePending` 判定是否无唤醒，绝不以“收件箱为空”判 `quiet`；因 DSH `sessionController.prompt` 统一写入 `source = { kind: 'user', rpcId: requestId }` 且 `message.id` 为 DSH 内部新生成，驱动层对 Ria 投递的消息统一以 **`source.rpcId`** 对齐 `ExecutorEvent.messageId`、`probe().queuedMessageIds` 与 `cancel({ removeMessageIds })`（非 Ria 消息回退 `message.id`），并严格按 **`isHumanDirect = (source.kind === 'user' && !isRiaDispatch && !isRiaForward)`** 区分真实人类直发与 Ria 派单/转发及 `tool-jobs / subagent-settled / schedule` 等 DSH 内部唤醒消息；**对用户在原生会话发送的中途 `steer` 统一仅在模型步骤领取并提交持久 `user/message` 时产生 `ExecutorEvent(type='user_message')`，不监听 `agent/inbox/spliced` 入队瞬间，避免 QueueDock 未生效草稿/撤回噪音并保证与模型实际输入 100% 一致**）、`approval/request` waterfall（`prepend: true`）、`user-questions/request` waterfall（`prepend: true`，识别 `req.timed === true && req.signal.reason?.code === 'ASK_TIMED_OUT'` 转 `continued` 并**必须原样透抛 `req.signal.reason`** 使 `askTimed` 映射返回 `{ pending: true, callId }`；Turn 中止 `ASK_ABORTED` 或阻塞提问超时 `timed !== true` 均收口 `'cancelled'` 并透抛）、以及 `workspace/session-archived` + `agent/status` 异常回落（触发事件驱动 `replaySince(lastObservedSeq)` 回补；实时收到 `archived` 时通知 Supervisor 自动将该会话置 `mode='unfollowed'`，仅保留元数据，绝不对瞬态 `unreachable` 误退管）；
   - **waterfall 极薄桥接**：首行调 `bridge.isManaged(sessionId)`（即 Supervisor 的 **`isBridgeActive(sessionId)`**：`mode !== 'unfollowed' || hasActiveTickets(sessionId)`，所有在途工单统一处理不分叉）O(1) 判断，非纳管且无在途工单立即 `return next()` 零干扰；否则构造 `ExecutorInteractionRequest`（包装 `fallbackToNativeUi`）上抛给 Supervisor 的 `LiveDecisionSlot`（处于延长监听期 `!isEnrolled && hasActiveTickets` 且当前交互不归属任何已领取活跃工单时，Supervisor 直接 `passthrough_to_native` 透传给原生 UI，绝不向 Chat 转发无关消息）；
     - **`fallbackToNativeUi({ signal: downstreamSignal })` 私有信号隔离（同时覆盖 `approval/request` 与 `user-questions/request`）**：因 DSH 的 `next()` 不接收参数，下游 `dsh-api-remotes / dsh-api-gateway` 直接观察同一请求对象的 `req.signal` 来向浏览器发送撤卡 `cancel` 帧；`DshSessionDriver` 必须在调 `next()` 前创建私有 `bridge = new AbortController()`（联动上游 `upstreamSignal` 与 `downstreamSignal`），**将 `req.signal` 替换为 `bridge.signal` 再调 `next()`**（于 `await next()` 的 `finally` 释放监听，**严禁直接 abort 原始 `exec.signal`**）。如此 Chat / 看板胜出或 `pause / cancel` 触发 `downstreamAbort.abort()` 时，浏览器端 `PendingApproval` 与 `PendingQuestion` 卡片瞬间自动撤销且绝不取消已放行的工具；而 `unfollow`（`passthrough_to_native`）保持 `downstreamAbort` 不中止，卡片安全留给原生 UI。
   - **`DshSessionDriver.probe(executorId)`**：同步汇总 `status / wakePending / lastSeq / queuedMessageIds` 与 `ctx.jobs.list(executorId)` 中 `running | stopping` 的 `activeJobs`（含 `startedAt` 与 `toolCall`）；
   - **`DshSessionDriver.cancel({ removeMessageIds, killJobIds, abortTurn })`**：`abortTurn !== false` 时非阻塞发射中止信号，同时按 `messageId`（对齐 `source.rpcId`）经 `sessionController.updateQueue({ action: { kind: 'remove' } })` 同步摘除本单残留收件箱消息（`abortTurn === false` 时仅摘除消息不中止在跑回合），并对 `killJobIds` 逐一非阻塞调用 `ctx.jobs.kill()` 后**立即返回**；若底层工具暂不可中断，记录一次性 `softGuardActive` 软停止护栏确保下一步前终止，**绝不阻塞 `executorLock(E)`**；
    - **传输离线（`status_anomaly('unreachable')`）与会话销毁（`closed`）严格解耦**：
      - 本机 stdio ACP 子进程 `exit / error / stdout close` 表明会话进程确已销毁，向该 `driverId` 下全部活跃 `executorId` 扇出 `closed` 各自独立结算；
      - 远程持久化驱动（未来远程 DSH Relay 或远程持久化 ACP 服务端）发生网络隧道断开时，远端会话仍在独立运行并落盘日志，**严禁扇出 `closed`**，仅发 `status_anomaly('unreachable')`（保留在跑 `running` 单与 `pendingDispatch` 现场、绝不自动 `unfollow`、绝不误判为未送达而双发），待重连触发 `onDriverReady(driverId)` 经 `reconcileDriver(driverId)` 无损追平；
    - **`AcpDriver`**：单驱动实例按 `sessionId` 多路复用管理 1..N 个会话，硬绑定 `session/update`、`session/request_permission`、`session/prompt` Promise 与生命周期事件。
4. **模块化对账：`reconcileDriver(driverId)` 与启动期一次性全量对账（`reconcileOnBoot`，非定时轮询）**：
   - **单驱动可复用原语 `reconcileDriver(driverId)`**：同时服务于启动期对账（逐个已注册驱动执行）与远程驱动晚到/重连事件（`onDriverReady(driverId)` 立即触发），确保零定时器追平断网期间的全部日志事件：
     - 若驱动当前在线，先同步下发 `syncManagedExecutors`（如实现），再扫描该驱动下全部已纳管会话：凡 `probe(E).status === 'archived'` 自动置 `mode='unfollowed'`（`unreachable` 保持不变防误判）；
     - **先于 `open` 唤醒**：扫描该驱动下全部 `pendingDispatch != null` 的工单——若 `probe(E).status === 'unreachable'` 则**原地保留 `pendingDispatch` 等待重连对账（绝不误清重派双写）**；在线时 DSH 侧查会话日志与 `probe().queuedMessageIds` 是否存在 `dispatchMessageId`（存在则幂等补完 `running` + 执行期 Follow 后进入下步 `running` 对账，不存在则清 `pendingDispatch` 恢复调度）；ACP 侧若无法经回放确认已收单，一律 Fail-closed 转 `blocked(environment, 'environment_lost')`（绝不对 `write` 单盲目双发）；
     - 扫描该驱动下全部 `running` 工单：若 `probe(E).status === 'unreachable'`（如远程驱动启动尚未重连），保持 `running` 静待 `onDriverReady` 追平（用户仍可随时人工 `cancel`）；在线时调用 `driver.probe + replaySince(lastObservedSeq)` 喂给同一单调匹配器（补结已 `turn_end` 的单含 `verdictPending` 中断补跑、对照 `probe().queuedMessageIds` 确定性核对 `claimedAt === null` 仍在队的单、核对 `backgroundJobIds` 对应进程内后台任务是否因重启终止、遍历清结重启丢失的全部 `pendingInteractions[]` 并明确标 `blocked(environment, 'environment_lost')` 暴露真中断）；另按 `auto_archive != 'none' AND auto_archived_at IS NULL AND status IN ('done','failed','cancelled')`（仅限 `createdBy === 'ria'` 会话）精准补齐重启/断网漏跑的 `autoArchive`；
   - **`reconcileOnBoot` 全局收口**：对全部已注册驱动执行 `reconcileDriver(driverId)`（离线未注册的远程驱动 `probe` 返回 `unreachable`，保留其 `pendingDispatch` 与 `running` 现场等待重连），随后同步扫描全部 `open` 工单按在线驱动与空闲槽位补调 `wakeExecutorQueue(E)` 唤醒就绪队头，并执行 `PlanTriggerEngine` 触发器对账与可执行计划续推（含 `ctx.schedule` 对账、`on_boot / on_tickets / on_driver_ready` 补点火与 `fired` 续推，详见 [Ticket × Executor 状态机](ticket-executor-sm.md)）；
   - 由 `WorkspaceProfileSyncer` 调 `syncWorkspaceProfile` 补写已 `done` 但未落盘的工作区摸底结论；跨重启存活的 `continued` 问答仍经 `driver.answerContinuedQuestion`（底层 `ctx.userQuestions.answer`）承接。
5. **结算层 Fail-closed**：
   - `TurnVerdict` 失败/超时/JSON 损坏时，绝不滞留 `running(verdictPending=true)`，确定性落 `blocked(waitingOn='user', blockerCode='verdict_unavailable')` 并附末轮原文，同步释放 `E` 活跃槽。
