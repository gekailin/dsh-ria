# 核心设计 · Executor 抽象层与事件捕获（`lib/executor/`）

> **隶属**：[总体架构](../architecture.md) · 核心设计
> **关联文档**：[Ticket × Executor 状态机](ticket-executor-sm.md) · [Supervisor 控制面](supervisor-control.md) · [看板 / 通道 / ACP 扩展](../peripheral/board-channels-acp.md)

---

## 1. 设计原则与三态能力矩阵

所有工作执行体均为**无侵入标准会话**（不篡改系统提示词、工具集与用户配置），DSH 与 ACP 保持 100% 接口对称。

- **`cwd` 匹配铁律**：统一经 `canonicalCwd(p)`（`realpathSync` 优先，目录未建时回退 `path.resolve` 并去尾斜杠）做**严格等值匹配** `canonicalCwd(executor.cwd) === canonicalCwd(ticket.workspaceCwd)`，绝不做子目录模糊吞并。

| 能力维度 | `mode = 'dispatch'`（接管） | `mode = 'observe'`（仅关注） | 未纳管 / 已取关 |
|---|---|---|---|
| **Phase B 自动派活** | ✅ 参与候选池 | ❌ 永不参与 | ❌ 不可见 |
| **用户显式点名派工单**（`ria_chat_tickets`） | ✅ 直接派发 | ❌ Gate `reject(need_user_confirm)` 问是否升级 | ❌ Gate `reject(need_user_confirm)` 问是否接管 |
| **原文直转**（`ria_chat_forward`） | ✅ 允许（`queue` 模式） | ✅ 允许（不升 `dispatch`） | ✅ 唯一命中未归档普通会话时自动轻量登记 `observe` 后转发（不触发摸底） |
| **原生直发建单与回传** | ✅ `observedPending` 实时建 `origin='observed'` 单 + `turn_end` 汇报 | ✅ **完全一致** | ❌ 零监听、零建单 |
| **审批 / 问答桥接**（`LiveDecisionSlot`） | ✅ 轻量 LLM 低风险代批 + 多端竞速 | ✅ 默认不代批（Chat 主动询问，经用户明确同意置 `observeAutoApprove=true` 或全局规则后可低风险代批）+ 多端竞速 | ❌ waterfall 首行 O(1) 直接 `return next()`，零干扰 |
| **工作区 Lazy 摸底**（`ensureWorkspaceRecon`） | ✅ `ria_chat_scope` 触发 | ✅ `ria_chat_scope` 触发（单个会话也触发所在工作区摸底；`forward` 顺手轻量 `observe` 不触发） | ❌ 不摸底 |
| **退出 / 取关行为** | 降级 `dispatch→observe`：在跑单善始善终，`open` 排队单解绑转 `blocked(executor_mode_changed)` | `unfollow`：在跑活跃单先过 `need_user_confirm`；标准 DSH 会话**绝不归档/修改/中止**（ACP 释放子进程）；挂起 `LiveDecisionSlot` 撤 Ria 卡片静默交还原生 UI（绝不误拒）；保留历史工单/Topic/`overview`/记忆；重纳管以最新 `seq` 初始化 `lastObservedSeq` 不回放旧历史 | — |

---

## 2. 核心 TypeScript 接口契约

```ts
export type ExecutorDriverKind = 'dsh' | 'acp'

export interface ExecutorCapabilities {
  midTurnSteer: boolean          // DSH: true, ACP v1: false（传输差异在 Driver 内部封装）
  rawForward: boolean            // DSH: true, ACP v1: false
  hostSandboxGrant: boolean      // DSH: true, ACP v1: false
  canArchive: boolean            // DSH: true, ACP: close/dispose
  supportsImages: boolean
}

export interface ExecutorDescriptor {
  executorId: string             // DSH 为 sessionId；ACP 为 acp:<id>
  driver: ExecutorDriverKind
  title: string
  cwd: string                    // canonicalCwd，严格 exact 匹配
  mode: 'dispatch' | 'observe'
  observeAutoApprove: boolean    // 仅 mode='observe' 生效，默认 false，经用户同意后置 true
  lifecycle: 'persistent' | 'ephemeral'
  createdBy: 'user' | 'ria'
  tags: string[]                 // 由 Inspector 摸底初始化，不在每轮 TurnVerdict 抖动修改
  pinnedTags: string[]           // 用户锁定，任何自动流程禁止覆盖
  roleNote: string
  profiledAt: number | null
  lastObservedSeq: number
  model?: { provider?: string; model?: string; reasoningEffort?: string }
  capabilities: ExecutorCapabilities
}

export interface TaskBrief {
  ticketId: string
  dispatchMessageId: string      // 嵌入元数据，极端重启可无损认领
  goal: string
  acceptance?: string
  cwd: string
  accessMode: 'read' | 'write'
  sharedWorkspaceSafety?: boolean // 多会话共享仓库的 write 单默认注入 Git 安全礼仪
  concurrentPeers?: Array<{       // 同 exact cwd 当前其他活跃工单快照
    ticketId: string
    executorTitle: string
    accessMode: 'read' | 'write'
    goal: string
  }>
  cognitionDigest?: string        // 仅注入目标项目 status='active' 的 overview + 强相关 fact
  experience?: Array<{ id: string; body: string }> // 仅注入已审查转 status='active' 的 experience
  followsContext?: Array<{        // 锁外现采；跨执行者接棒自动附最多 3 跳祖先简摘 + 异常残留 git 检查提示
    ticketId: string
    status: string
    goal: string
    executorTitle?: string
    summary: string
    transcriptTail?: string
    ancestors?: Array<{ ticketId: string; goal: string; summary: string }>
    checkResidualChanges?: boolean
  }>
  attachments?: Array<{ path: string; mime: string; name?: string }>
  notes?: string
}

export type ExecutorEvent =
  | { seq: number; type: 'message_claimed'; executorId: string; messageId: string; at: number }
  | { seq: number; type: 'user_message'; executorId: string; messageId?: string; text: string; isRiaDispatch: boolean; isRiaForward: boolean; sourceKind?: string; at: number }
  | { seq: number; type: 'inbox_discarded'; executorId: string; messageId: string; reason?: string; at: number }
  | { seq: number; type: 'turn_start'; executorId: string; at: number }
  | { seq: number; type: 'assistant_delta'; executorId: string; text: string; at: number }
  | { seq: number; type: 'tool_activity'; executorId: string; callId: string; name: string; status: string; diff?: { path: string; oldText?: string; newText: string }; at: number }
  | { seq: number; type: 'approval_request'; executorId: string; requestId: string; toolName: string; detail: unknown; options?: Array<{ id: string; kind: string; label: string }>; at: number }
  | { seq: number; type: 'approval_settled'; executorId: string; requestId: string; outcome: 'allowed' | 'rejected' | 'cancelled'; at: number }
  | { seq: number; type: 'user_question'; executorId: string; requestId: string; question: string; options?: string[]; kind?: 'question' | 'approval' | 'plan_review'; timed?: boolean; callId?: string; at: number }
  | { seq: number; type: 'user_question_settled'; executorId: string; requestId: string; outcome: 'answered' | 'continued' | 'cancelled'; callId?: string; at: number }
  | { seq: number; type: 'turn_end'; executorId: string; stopReason: 'completed' | 'aborted' | 'error' | 'max_tokens' | 'refusal'; finalText: string; error?: string; at: number }
  | { seq: number; type: 'status_anomaly'; executorId: string; reportedStatus: 'idle' | 'error' | 'archived' | 'unreachable'; at: number }
  | { seq: number; type: 'closed'; executorId: string; reason: string; at: number }

export interface ExecutorDriver {
  readonly kind: ExecutorDriverKind
  readonly capabilities: ExecutorCapabilities

  listManaged(): Promise<ExecutorDescriptor[]>
  probe(executorId: string): Promise<{ status: 'idle' | 'busy' | 'unreachable' | 'archived'; lastSeq?: number }>

  create(spec: {
    cwd: string
    title?: string
    preset?: string
    inspector?: boolean          // true 时使用专用只读 Inspector 模板（仅 read/glob/grep/session 只读工具）
    model?: { provider?: string; model?: string; reasoningEffort?: string }
    lifecycle: 'persistent' | 'ephemeral'
    tags?: string[]
    roleNote?: string
  }): Promise<ExecutorDescriptor>

  dispatch(executorId: string, brief: TaskBrief): Promise<{ messageId: string; baseSeq: number }>
  steer(executorId: string, message: string, meta: { ticketId: string; messageId: string }): Promise<{ delivered: boolean }>
  forward(executorId: string, rawContent: string, opts?: { attachments?: Array<{ path: string; mime: string; name?: string }> }): Promise<{ messageId: string }>
  cancel(executorId: string, opts?: { removeMessageIds?: string[] }): Promise<{ hardAborted: boolean; removedMessageIds: string[] }>
  archive(executorId: string): Promise<void>

  respondApproval(executorId: string, requestId: string, decision: 'allow_once' | 'reject', note?: string): Promise<void>
  respondQuestion(executorId: string, requestId: string, answers: unknown, opts?: { continuedCallId?: string }): Promise<void>
  readTranscript(executorId: string, opts?: { maxChars?: number }): Promise<{ text: string; at?: number } | null>
  replaySince(executorId: string, afterSeq: number): Promise<ExecutorEvent[]>
  subscribe(listener: (event: ExecutorEvent) => void): () => void
}
```

---

## 3. 五道无遗漏事件捕获闭环（严格零定时器）

1. **双锁护航 + 先投递成功再同事务落 `dispatched`**：
   - 在 `withTicketLock(T) → withExecutorLock(E)`（0 LLM 毫秒级快锁）内，先调 `driver.dispatch(E, brief)` 确认入队成功，再于同一同步 `RiaStorage.transaction()` 内提交 `dispatched` + `pendingMessageIds = [M_d]` + 执行期原子 Follow（`followAppliedAt = now`）；
   - 持有 `executorLock(E)` 保证 `onExecutorEvent` 在事务提交并释放锁后才能消费紧随其后的 `claimed(M_d)`；投递抛错直接 `open → failed`（或瞬态重试 ≤1 次），对上游零污染。
2. **每执行体单调 `seq` + 驱动层封装传输差异（不依赖 `turn` 编号）**：
   - DSH 事件复用持久化日志单调递增 `seq`，ACP 使用会话内单调计数；Supervisor 按 `executorId` 串行消费并持久化推进 `lastObservedSeq`；
   - `DshSessionDriver` 内部封装 `dispatched` 期 `steer` 排队发送（绝不打断人类前置回合）；`AcpDriver` 内部封装 `pendingSteers[]` 回合后追跑；Ticket 核心只看极简 `pendingMessageIds`。
3. **全信道订阅 + `cancel` 同步清理收件箱 + `try/finally` 必出回执**：
   - **`DshSessionDriver` 订阅 4 路信号**：`session/event`、`approval/request` waterfall（`prepend: true`）、`user-questions/request` waterfall（`prepend: true`，兼容 `wait.timed = true` 转 `continued`）、以及 `workspace/session-archived` + `agent/status` 异常回落（触发事件驱动 `replaySince(lastObservedSeq)` 回补）；
   - **`DshSessionDriver.cancel({ removeMessageIds })`**：中止活跃 Turn 的同时按 `messageId` 摘除本单残留的收件箱消息（`dispatchMessageId` 及未领 `steer`）；底层工具若暂不可中断，保留一次性软停止护栏确保下一步前终止；
   - **`AcpDriver`**：硬绑定 `session/update`、`session/request_permission`、`session/prompt` Promise 与子进程 `exit / error / stdout close`。
4. **启动期一次性对账（`reconcileOnBoot`，非定时轮询）**：
   - 扫描全部 `dispatched / working` 工单，调用 `driver.probe + replaySince(lastObservedSeq)` 喂给同一单调匹配器（补结已 `turn_end` 的单、核对仍在队的 `dispatched`、明确标 `blocked(environment)` 暴露真中断或重启丢失的审批、补齐重启漏跑的 `autoArchive`）；
   - 同步扫描全部 `open` 工单：补唤醒依赖已全 `done` 的就绪单、补阻塞含 `failed / cancelled` 直接依赖的 `open` 单；
   - 调 `syncWorkspaceProfile` 补写已 `done` 但未落盘的工作区摸底结论；跨重启存活的 `continued` 问答仍经 `ctx.userQuestions.answer` 承接。
5. **结算层 Fail-closed**：
   - `TurnVerdict` 失败/超时/JSON 损坏时，绝不滞留 `working`，确定性落 `blocked(waitingOn='user', reason='verdict_unavailable')` 并附末轮原文。
