# dsh-ria 架构设计：Chat / Supervisor / Executor

> **基线**：对齐根目录 [DESIGN.md](../DESIGN.md) 的 5 条核心原则与 [AGENTS.md](../AGENTS.md) 的工程红线（全 TypeScript、零定时器、靠机制不靠看门狗）。
> **全新重写**：不承载旧版数据迁移与历史兼容包袱（无 Advisor、无 Sage、无直管工作 Executor、无 `autoTags`、无 `ria.json`/`state.json` 镜像、无旧工具别名、无 `dsh-mnemon` 外部依赖）。
> **端到端场景规范**：已与 [案例 01–10](cases/README.md) 及 [Ticket × Executor 联动状态机规范](ticket-executor-state-machine.md) 全部对齐定稿。

---

## 1. 总体架构与代码边界

系统由严格单向依赖的三层业务模块加统一存储抽象层组成：

```text
                       用户（Web GUI / 微信 / QQ / 看板）
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  1. Chat 层  lib/chat/                                                  │
│  · 全局唯一面对用户的常驻 DSH 会话（自然语言沟通、澄清、汇报、呈现待拍板项） │
│  · RecentUserBuffer：内存中实时维护用户近期原话（仅冷启动/重启回填一次）    │
│  · 收敛为 6 个正交业务工具 + 1 个调试工具；所有写操作提交声明式 Intent，   │
│    禁止直写 DB、禁止直连 Executor                                        │
└─────────────────────────────────────┬───────────────────────────────────┘
                                      │ 声明式 Intent（含可选 chatContext）+ 只读投影
                                      ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  2. Supervisor 层  lib/supervisor/                                      │
│  ├─ judge/      纯裁决层（无状态、对库 0 写入、纯单测可覆盖）              │
│  │   · Intent Gate（二元裁决 approve / reject，核验 RecentUserBuffer）   │
│  │   · Phase A：Workspace 裁决 + 顺带 Topic 归属/标题 & 同仓写冲突识别    │
│  │   · Phase B：纯函数 resolveExecutor（6 级确定性漏斗，同步/异步共用）   │
│  │   · Turn Verdict：回合结算 + 顺带 Topic 标题更新 + 事后归因（选项 B）  │
│  │   · Approval Risk：轻量级 LLM 风险评估（透传 AbortSignal，Fail-closed）│
│  ├─ runtime/    确定性控制面与纯通用 Ticket 子系统                        │
│  │   · 6 状态 Ticket 状态机 + 单向毫秒级双锁（0 LLM 持锁）                │
│  │   · 统一批量事务 commitTicketBatch + 执行期原子 Follow（先投递后提交） │
│  │   · SQLite 原生同 Executor FIFO 排队（与纯业务 dependsOn 彻底解耦）    │
│  │   · 实时用户直发建单（observedPending 槽）+ 零定时器审批/问答状态机     │
│  │   · Workspace 幂等 syncWorkspaceProfile 闭环 + 记忆直写与草稿审查     │
│  └─ inspector/  一次性只读 Inspector 模板（由通用 Ticket 子系统承载）     │
│      · onboard（跨工作区并行只读摸底）                                    │
│      · audit（DSH 原生 scheduler 定期反思：唯一周期任务与看门狗）         │
└─────────────────────────────────────┬───────────────────────────────────┘
                                      │ ExecutorDriver 统一抽象接口
                                      ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  3. Executor 层  lib/executor/                                          │
│  ├─ DshSessionDriver （标准无侵入 DSH 会话：用户已有或 Ria 按需新建）      │
│  └─ AcpDriver        （外部 ACP v1 Agent，如 OpenCode / Gemini CLI）     │
└─────────────────────────────────────────────────────────────────────────┘
```

### 1.1 目录划分与静态依赖红线

以静态 import 边界单测在 `npm test` 中强制锁死单向依赖：

| 目录 | 定位与职责 | 允许依赖 | 禁止依赖 |
|---|---|---|---|
| `lib/storage/` | 统一持久化抽象层（`RiaStorage` 同步事务接口、纯规则不变量、唯一 SQLite 实现 `state.sqlite`） | Node 标准库 | `chat` / `supervisor` / `executor` / DSH sessionController |
| `lib/executor/` | `ExecutorDriver` 抽象、DSH/ACP transport 封装、事件归一化、单调 seq 捕获、`LiveDecisionSlot` | `lib/storage/`（仅类型）、宿主 sessionController / ACP stdio | `lib/chat/`、`lib/supervisor/`、直接改写工单状态 |
| `lib/supervisor/` | `judge/`、`runtime/`、`inspector/`、审批协调与工作区摸底同步 | `lib/storage/`（`runtime` 读写、`judge` 只读）、`lib/executor/`（**仅通过抽象接口**） | `lib/chat/`、直接写 SQL、直接触碰 DSH `agent.inbox` 或 ACP 子进程 |
| `lib/chat/` | Chat 会话装配、`RecentUserBuffer`、6+1 工具注册、对人通知与待批渲染 | `lib/supervisor/`（Intent 提交 + 只读投影）、`lib/storage/`（只读） | `lib/executor/`、直写 SQLite、直接 `injectUserMessage` |
| `lib/board/` | 看板投影、Thread 树构建、HTTP/SSE 接口与全 TypeScript 前端 UI | `lib/supervisor/`（读投影 + 动作入口）、`lib/storage/`（只读） | `lib/executor/` |
| `lib/bootstrap.ts` | 极薄装配层：依赖注入、插件启停、宿主事件与 `scheduler` 接线 | 装配上述模块 | 业务逻辑 |

### 1.2 存储抽象层（`lib/storage/`）

全系统只维护**唯一一套持久化实现**，落盘至 `<riaRoot>/state.sqlite`（无 JSON 镜像、无额外 Memory 测试实现；测试统一通过顶层 `riaRoot` 指向临时目录直接验证真实 SQLite 行为）：

```text
lib/storage/
├─ types.ts              # Ticket / Topic / Workspace / Executor / Cognition / Control 等领域类型
├─ rules.ts              # 纯同步不变量（6 状态机转移、DAG 检环、needsReview、reopen 护栏，无 IO）
├─ storage.ts            # RiaStorage（可写，含 commitTicketBatch）与 ReadonlyRiaStorage（只读）
└─ sqlite/               # 唯一实现：基于 node:sqlite 操作 <riaRoot>/state.sqlite
   ├─ db.ts              # 连接管理、洁净建表 schema、严格同步 transaction()
   ├─ ticket-repo.ts     # 工单、attempts[]、纯业务 dependsOn、follows+followAppliedAt、执行期 Follow 事务
   ├─ topic-repo.ts      # 极简 Topic { topicId, title, createdAt, updatedAt } 与 Thread 投影
   ├─ workspace-repo.ts  # workspaces（exact canonicalCwd、profileStatus、activeProfileTicketId、overview）
   ├─ executor-repo.ts   # executors（mode、observeAutoApprove、tags/pinnedTags/roleNote、lastObservedSeq）
   ├─ cognition-repo.ts  # 单表 cognition_entries（pending_review / active / retired + structuredRule）
   ├─ control-repo.ts    # settings、chatSessionId、continued 问答索引等控制状态
   └─ logs.ts            # 只追加日切日志（supervisor-events / audit.jsonl，与事务库分离）
```

**关键约束**：
- **严格同步事务**：`RiaStorage.transaction(fn)` 拒绝 `AsyncFunction`，保证跨表复合操作（如 `commitTicketBatch`、执行期原子 Follow、`dispatch → observe` 降级解绑、记忆替换）天然原子、无 `await` 竞态；
- **Resolve 零副作用 + 统一 Batch 落库**：预解析 → Gate & Phase A → 同步单 `resolveExecutor` 全程只读、**对库 0 写入、对硬盘 0 副作用**；通过后统一经 `storage.commitTicketBatch({ newTopics?, topicTitleUpdates?, tickets?, ticketActions? })` 单事务落库；
- **编译期读写隔离**：`Supervisor.runtime` 持有 `RiaStorage`；`Supervisor.judge`、`Chat`、`Board` 仅注入 `ReadonlyRiaStorage`。

---

## 2. Executor 抽象层与无遗漏事件捕获（`lib/executor/`）

### 2.1 全无侵入、严格 `exact` 匹配、三态能力矩阵与 DSH/ACP 对称

所有工作执行体均为无侵入标准会话，统一以 `canonicalCwd(p)`（`realpathSync` 优先，目录未建时回退 `path.resolve` 并去尾斜杠）做**严格等值匹配** `canonicalCwd(executor.cwd) === canonicalCwd(ticket.workspaceCwd)`，绝不做子目录模糊吞并。

| 能力维度 | `mode = 'dispatch'`（接管） | `mode = 'observe'`（仅关注） | 未纳管 / 已取关 |
|---|---|---|---|
| **Phase B 自动派活** | ✅ 参与候选池 | ❌ 永不参与 | ❌ 不可见 |
| **用户显式点名派工单**（`ria_chat_tickets`） | ✅ 直接派发 | ❌ Gate `reject(need_user_confirm)` 问是否升级 | ❌ Gate `reject(need_user_confirm)` 问是否接管 |
| **原文直转**（`ria_chat_forward`） | ✅ 允许（`queue` 模式） | ✅ 允许（不升 `dispatch`） | ✅ 唯一命中未归档普通会话时自动轻量登记 `observe` 后转发（不触发摸底） |
| **原生直发建单与回传** | ✅ `observedPending` 实时建 `origin='observed'` 单 + `turn_end` 汇报 | ✅ **完全一致** | ❌ 零监听、零建单 |
| **审批 / 问答桥接**（`LiveDecisionSlot`） | ✅ 轻量 LLM 低风险代批 + 多端竞速 | ✅ 默认不代批（Chat 主动询问，经用户明确同意置 `observeAutoApprove=true` 或全局规则后可低风险代批）+ 多端竞速 | ❌ waterfall 首行 O(1) 直接 `return next()`，零干扰 |
| **工作区 Lazy 摸底**（`ensureWorkspaceRecon`） | ✅ `ria_chat_scope` 触发 | ✅ `ria_chat_scope` 触发（单个会话也触发所在工作区摸底；`forward` 顺手轻量 `observe` 不触发） | ❌ 不摸底 |
| **退出 / 取关行为** | 降级 `dispatch→observe`：在跑单善始善终，`open` 排队单解绑转 `blocked(executor_mode_changed)` | `unfollow`：标准 DSH 会话**绝不归档/修改/中止**（ACP 释放子进程）；挂起 `LiveDecisionSlot` 撤 Ria 卡片静默交还原生 UI（绝不误拒）；重纳管以最新 `seq` 初始化 `lastObservedSeq` 不回放旧历史 | — |

### 2.2 核心接口契约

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

### 2.3 无遗漏事件捕获机制（零定时器、五道事件驱动闭环）

1. **双锁护航 + 先投递成功再同事务落 `dispatched`（消除早到事件竞态与投递失败污染）**：
   - 在 `withTicketLock(T) → withExecutorLock(E)`（0 LLM 毫秒级快锁）内，先调用 `driver.dispatch(E, brief)` 确认入队成功，再于同一同步 `RiaStorage.transaction()` 内提交 `dispatched` + `pendingMessageIds = [M_d]` + 执行期原子 Follow（`followAppliedAt = now`）；
   - 因为整个过程持有 `executorLock(E)`，`onExecutorEvent` 必须在事务提交、释放双锁后才能消费紧随其后的 `claimed(M_d)`；若 `driver.dispatch` 抛错则直接 `open → failed`（或瞬态重试 ≤1 次），对上游零污染。
2. **每执行体单调 `seq` + 极简 `pendingMessageIds` 匹配（驱动层封装传输差异，不依赖 `turn` 编号）**：
   - DSH 事件复用持久化日志单调递增 `seq`；ACP 使用会话内单调计数；Supervisor 按 `executorId` 串行消费并持久化推进 `lastObservedSeq`；
   - Ticket 核心只维护 `dispatchMessageId` 与 `pendingMessageIds: string[]`（`DshSessionDriver` 内部封装 `dispatched` 期 `steer` 排队发送，`AcpDriver` 内部封装 `pendingSteers[]` 回合后追跑）；`turn_end` 到达时若 `pendingMessageIds` 非空（且非 `aborted`）则暂缓结算保持 `working` 直至清空；DSH 与 ACP 100% 对称。
3. **全信道订阅 + `try/finally` 必出回执**：
   - **`DshSessionDriver` 订阅 4 路信号**：`session/event`（含 `agent/inbox/claimed`、`user/message`、`turn/*`、`approval/*`、`session/ended|disposed`）、`approval/request` waterfall（`prepend: true`）、`user-questions/request` waterfall（`prepend: true`，支持 `wait.timed = true` 转 `continued`）、以及 `workspace/session-archived` + `agent/status` 异常回落（触发事件驱动 `replaySince(lastObservedSeq)` 回补）；
   - **`AcpDriver`**：硬绑定 `session/update`、`session/request_permission`、`session/prompt` Promise 与子进程 `exit / error / stdout close`。
4. **启动期一次性对账（`reconcileOnBoot`，非定时轮询）**：
   - 扫描全部 `dispatched / working` 工单，调用 `driver.probe + replaySince(lastObservedSeq)` 喂给同一单调匹配器（补结已 `turn_end` 的单、核对仍在队的 `dispatched`、明确标 `blocked(environment)` 暴露真中断或重启丢失的审批、补齐重启漏跑的 `autoArchive`）；
   - 同步扫描全部 `open` 工单：补唤醒依赖已全 `done` 的就绪单、补阻塞含 `failed / cancelled` 直接依赖的 `open` 单；
   - 调 `syncWorkspaceProfile` 补写已 `done` 但未落盘的工作区摸底结论；跨重启存活的 `continued` 问答仍经 `ctx.userQuestions.answer` 承接。
5. **结算层 Fail-closed**：
   - `TurnVerdict` 失败/超时/JSON 损坏时，绝不滞留 `working`，确定性落 `blocked(waitingOn='user', reason='verdict_unavailable')` 并附末轮原文。

---

## 3. Chat 层、原话缓存与收敛工具面（`lib/chat/`）

### 3.1 `RecentUserBuffer`（内存热更新，仅重启冷启动回填一次）

- **数据结构**：固定上限环形缓冲（默认最近 **10 条**真实人类用户消息，总字符上限 **12,000**），每条 `{ seq, turn, at, channel: 'web' | 'wechat' | 'qq' | 'board', text, attachments }`，并记录当前 `activeTurn` 与 `isHumanTurn: boolean`（用于硬规则识别系统通知自发回合）。
- **运行期内存自动更新（0 次日志读）**：实时订阅 Chat 会话 `session/event`，仅采集人类 `user/message`（过滤系统/宿主通知注入），不受 Chat context compaction 影响；仅在重启冷启动首调时通过单例 `hydrationPromise` 从尾部回填一次并按 `seq` 去重。

### 3.2 收敛后的 Chat 工具面（6 核心正交工具 + 1 调试工具）

所有工具参数均为**声明式 Hint**（用户已直呼名称时 Chat 直接提审，**不无谓预调** `ria_chat_query`），并统一支持可选自然语言 **`chatContext?: string`**（≤300 字，传达近期对话约定、别名、目录/归档意向或显式主题命名，由 Gate 结合 `RecentUserBuffer` 独立核实）：

| 工具 | 职责 | 签名摘要 |
|---|---|---|
| **`ria_chat_query`** | Ria 领域多视角只读查询（不过 Gate） | `({ queries: Array<{ view: 'workspaces' \| 'sessions' \| 'tickets' \| 'topics' \| 'cognition', filter?, limit? }> })`<br>*注：宿主原文读取（`transcript`）与模型目录（`models`）属宿主运行时只读能力，不混入本工具，按需放在独立只读工具中* |
| **`ria_chat_scope`** | 声明式纳管变更（接管 / 仅关注 / 取关 / 关注代批开关） | `({ ops: Array<{ action: 'takeover' \| 'observe' \| 'unfollow' \| 'set_observe_auto_approve', targetType: 'workspaces' \| 'sessions', targets: string[], enabled?: boolean }>, chatContext? })` |
| **`ria_chat_tickets`** | **双桶工单统一入口**（建单/多单 DAG + 既有单变更 + 暂停/范围急停） | `({ create?: [{ tempId?, goal, acceptance?, workspaceHint?, executorHint?, dependsHint?, followsHint?, attachments? }], actions?: [{ action: 'update' \| 'steer' \| 'pause' \| 'cancel' \| 'reopen' \| 'mark_reviewed', ticketId?, stopScope?: { kind: 'all' \| 'workspace' \| 'executor', targetHint?, includeQueued? }, message?, reason?, patch? }], chatContext? })` |
| **`ria_chat_forward`** | 严守逐字忠实的原文直接转发 | `({ target, content, attachments?, chatContext? })` |
| **`ria_chat_respond`** | 合并远程工具审批 + 提问/续答作答 | `({ responses: [{ targetHint?, kind?, decision?: 'allow_once' \| 'reject', answers?, note? }], chatContext? })` |
| **`ria_chat_memory`** | 长期记忆与规则直写 + 反思草稿审查 | `({ ops: [{ action: 'upsert' \| 'approve_draft' \| 'retire', ... }], chatContext? })` |
| **`ria_chat_debug`** | 合并调试与应急授权（原 `debug + grant`） | 仅限用户显式触发的模型/权限/归档/压缩等操作，受插件设置开关 + 显式确认 + `audit.jsonl` 三重门禁保护 |

---

## 4. Supervisor 控制面设计（`lib/supervisor/`）

Supervisor 拆分为 **`judge/`（纯裁决，零库写、零副作用）**、**`runtime/`（确定性状态机、双锁与纯通用 Ticket 子系统）**、**`inspector/`（一次性只读 Inspector 模板）**。

### 4.1 先展开再审核 + 统一二元 Gate（`approve / reject`）

- **独立取证**：读取 `RecentUserBuffer.snapshot()` + 预解析展开结果 + 活跃 Topic / 近期工单 + 同 scope 长期记忆 + 运行时开关（如 `contextAssist`）。
- **审核前完整展开（对库 0 写入）**：
  - `ria_chat_scope`：先完成工作区解析、严格 `exact` cwd 会话扫描与 Net Diff，生成精确到 `workspace + sessionId + targetMode` 及影响面（在跑单/`open` 排队单）的 `ResolvedScopePlan` 再送审，Runtime 照单落地不再二次扫描；
  - `ria_chat_tickets`：先完成声明式 Hint 解析、联合 DAG 检环、`workspace` 判定、下游 `executorHint` 静态合法性校验、以及首层同步即时单的 `resolveExecutor` 纯函数预判；
    - **跨工作区 DAG 合法性**：允许 `dependsOn / follows` 跨越不同的 `canonicalCwd`（如后端仓加接口 → 前端仓接按钮），静态预检不误拦跨仓依赖；每张单自身的执行者选人与绑定仍严格遵守其自身 `exact canonicalCwd`，跨仓 `followsContext` 自动传递上游交付摘要；
    - **急停快速放行**：用户原话明确指定范围或全停时直接 `approve` 立刻刹车（不二次确认耽误止损），仅原话模糊才 `reject(need_user_confirm)`；
  - **看板交互不做免 LLM Gate 快通道**：看板上的「说」与工单交互消息仅附带所在 Topic / Ticket 的位置提示（如 `[来自看板: Topic TP-02 / T-201]`），统一发往 Chat 走标准流程（防止用户点错入口误绑目标，且 Chat 始终知情；仅挂起中的审批卡片「允许一次 / 拒绝」直接对接 `LiveDecisionSlot` 竞速槽）；
  - `ria_chat_forward`：Level 1 硬规则直接拦截系统通知回合、内部角色会话、已归档会话与 `rawForward=false` 驱动（ACP v1）；Level 2 LLM 严格校验「用户确有显式直转意图 + 原文逐字忠实无夹带」；
  - `ria_chat_memory`：预检模型/驱动授权可用性 + 同 `scope` 全量 `active` 条目防重与冲突检测；
  - `ria_chat_respond`：硬规则拦截系统通知回合，校验用户近期原话明确表态，多挂起项未指明目标时拒绝防误批。
- **统一二元返回**：
  - **`approve(resolvedPlan)`**：一切明确，Runtime 单事务落地；
  - **`reject({ ok: false, code, reason, question?, options?, candidates? })`**：零落盘、零脏目录：
    - `code: 'invalid_intent'`：Chat 调错（误把问答当派活、把补充回答误开 Follow、篡改原文、非法环等）→ Chat 当轮修正重调或直接回复；
    - `code: 'need_user_confirm'`：用户原话存疑、新项目目录未约定、通用调研与已有项目领域相关、指定 `observe`/未纳管会话、取关在跑单、同仓明显写撞车、或同步单 Phase B 选人分歧 → **禁止 Chat 猜测重调**，原样呈现选项交由用户拍板。

### 4.2 两阶段派活路由（Phase A 建单期 → 纯函数 Phase B 执行期）

```text
[Chat 提交 ria_chat_tickets({ create?, actions?, chatContext? })]
        │
        ▼
┌─────────────────────────────────────────────────────────────┐
│  Resolve 阶段（严格只读，对数据库 0 写入、对硬盘 0 副作用）    │
│  1. 确定性预解析：Hint 匹配、DAG 检环、下游 executorHint 静态检 │
│  2. Gate & Phase A（合并 1 次无会话结构化 LLM）：             │
│     · Workspace 四选一：                                     │
│       - existing(projectId, cwd)                             │
│       - create(name, path)  默认先确认目录，有约定直建空目录ready │
│       - temp(scratchDir)    <riaRoot>/scratch/… 默认不归档   │
│       - need_user_confirm   含「通用调研与已有项目领域相关」  │
│     · 产出：accessMode('read'|'write')、acceptance、         │
│             autoArchive('none'|'on_done'|'on_terminal')、    │
│             follows[]（语义上游）、Topic 归属 + 可选 topicTitle、│
│             同仓并发写明显撞车识别 concurrentWriteConflict    │
│  3. 同步即时单（无 dependsOn）：当场调纯函数 resolveExecutor() │
│     → 遇 ask 直接整批 reject(need_user_confirm)，零脏单！     │
└──────────────────────────┬──────────────────────────────────┘
                           │ Gate 返回 approve(resolvedBatchPlan)
                           ▼
      [storage.commitTicketBatch() 单事务同步落库 Topics/Tickets/Actions]
                           │
         ┌─────────────────┴─────────────────┐
         ▼ (有未完业务 dependsOn)            ▼ (无阻塞依赖，立即派发)
    稳态留在 open                  [执行期：resolveExecutor → 双锁派发]
  (上游全 done 自动唤醒；           · 同步单沿用预判；异步唤醒单调同一纯函数
   直接上游 failed/cancelled        resolveExecutor()（异步遇 ask 切 blocked）
   自动转 blocked(user))           · 锁外现采 followsContext + concurrentPeers
                                   · withTicketLock → withExecutorLock（0 LLM）：
                                       - 若 E 有活跃 Ria 单 → 记 executorId=E
                                         稳态留 open（SQLite 按 createdAt FIFO 排队）
                                       - 否则不检人类 idle，先 driver.dispatch 成功
                                         再同事务置 dispatched + followAppliedAt=now
```

**Phase B 确定性优先 6 级选人漏斗（`judge.resolveExecutor` 纯函数）**：

| 优先级 | 命中条件 | 决策 | 是否调 LLM |
|---|---|---|---|
| **P1** | 用户原话、`chatContext` 核实要求或长期记忆 `structuredRule` 明确要求「新建执行者」（可带模型 / ACP / `autoArchive`） | `create_dsh(spec)` 或 `create_acp(spec)` | **否（0 次）** |
| **P2** | 用户显式指定执行者（且 `exact cwd` 匹配、`mode='dispatch'`） | `dispatch(E)`（即便 `E` 正忙也不变；`observe`/未纳管→`need_user_confirm`） | **否（0 次）** |
| **P3** | 唯一命中某执行者长期分工规则（`executor:<id>` / `structuredRule`）且无冲突 | `dispatch(E)` | **否（0 次）** |
| **P4** | 该 `exact cwd` 可派活候选池为空（0 个，如 `create` / 新建 `temp` / 空工作区） | `create_dsh(lifecycle='persistent', autoArchive='none')`（有归档约定除外） | **否（0 次）** |
| **P5** | 候选池仅 1 个执行者 `E`（含已有 `temp` 续跑），且 `pinnedTags / roleNote` 无定位冲突 | `dispatch(E)`（即便 `E` 正忙也不变） | **否（0 次）** |
| **P6** | 候选池 ≥ 2（或唯一候选存在定位冲突） | 调 **1 次无会话 Phase B LLM**（参考 `tags / pinnedTags / roleNote / idle 参考状态 / 同仓在跑 write 摘要`）→ `dispatch(E)` / `create_dsh` / `ask`（顺带识别明显写撞车） | **是（1 次）** |

### 4.3 同 Executor 排队：SQLite 原生 FIFO（彻底解耦 `dependsOn`）

彻底放弃 `dependsOn(scheduleOnly: true)` 隐藏边与底层 `prompt(mode='queue')` 叠单，全面收口到 `tickets` 表原生排队：

- **`dependsOn: string[]` 100% 纯业务化**：仅表达用户/业务依赖（等上游 `done`），系统永不注入内部排队边或写冲突边。
- **物理单票在途 + SQLite FIFO**：
  - 若目标执行者 `E` 当前已有活跃 Ria 单（`dispatched / working`，含人类直发实质任务建起的 `origin='observed'` 单），新单记录 `executorId = E` 稳态留在 `open`（按 `createdAt ASC` 自然排队）；中途改派其他执行者、改需求或取消只需更新 SQLite 一行，零断链风险；DSH 与 ACP 100% 对称且永不与 `steer` 串台；
  - 若 `E` 当前无活跃 Ria 单（即使正在跑人类极短 `ignore` 闲聊），不卡 `idle`，直接 `queue` 模式投递。
- **唤醒与防脏现场保护**：
  - 前单正常 `done` → 事务提交后依次调用 `wakeDependents(T)` + `wakeExecutorQueue(E)`（跳过业务 `dependsOn` 尚未全 `done` 的单），现采最新上下文派发队头；
  - 前单在 `working` 期非正常离场（`failed / cancelled / blocked`，含 `turn_aborted`）→ 不自动冲入，将排在 `E` 名下且业务依赖已满足的 `open` 排队单确定性转 **`blocked(waitingOn='user', blockerReason='executor_interrupted')`** 通知用户决定继续、改派还是取消（若前单在 `dispatched` 未领取时被干净取消则直接放行下一单）。

### 4.4 同项目并发写协作：轻量双层防撞（零重型目录锁）

不做文件目录锁与自动 Git Worktree，以低复杂度双层机制协同：

1. **零额外开销的明显撞车识别**：
   - 读+写直接并行；写+写且模块可区分（如 API 代码 vs OpenAPI 文档）允许并行；
   - 同步单在 Gate & Phase A（输入已自带同 `cwd` 活跃工单摘要，0 额外 LLM 调用）顺带输出 `concurrentWriteConflict`；异步唤醒单在命中 P6 时顺带识别（命中 P1–P5 直接派发）；
   - 识别到明显同文件/同核心撞车时**不偷建 `dependsOn`**，同步单返回 `reject(need_user_confirm)`、异步单转 `blocked(waitingOn='user', reason='concurrent_write_conflict')`，由用户决定排队、强行并行或暂缓。
2. **`TaskBrief` 共享仓库礼仪与 `concurrentPeers`**：
   - 凡目标工作区存在 ≥2 个已纳管会话（或当前存在活跃同伴单），`write` 单派发时自动注入 `concurrentPeers` 快照与共享仓库 Git 安全礼仪（收敛改动范围、严禁对非本单未暂存改动执行 `git checkout -- . / git reset --hard / git clean -fd` 或随意切分支、遇直接文件冲突停下汇报），**绝不向已在跑的同伴单发系统 `steer` 打扰其思路**。

### 4.5 Ticket × Executor 6 状态机、用户直发建单与事后归因

完整状态转移表、双锁边界与对账规则见 [docs/ticket-executor-state-machine.md](ticket-executor-state-machine.md)，核心设计摘要：

- **极简 6 状态**：`open`、`dispatched`、`working`（审批与提问留驻本态的轻量 `pendingInteraction` 投影，绝不来回切 `blocked`）、`blocked`（纯非终态卡点，必不占活跃 Turn）、`done`（**唯一严格不可变硬终态**，仅代表真正验收交付）、`failed / cancelled`（软终态，在**未被已生效 `follows` 指向**的护栏下允许显式 `reopen → open`，优先复用原存活 Executor；瞬态错误支持零定时器自动重试至多 1 次）。
- **单向毫秒级双锁（0 LLM 持锁）**：派发/`steer`/取消/归档持 `withTicketLock(T) → withExecutorLock(E)`；入站事件消费仅持 `withExecutorLock(E)`（绝不反向拿 `ticketLock`）；`TurnVerdict` / 实时分类 / 事后归因全在**锁外**执行；结论落库仅持 `withTicketLock(T)` 复核版本。
- **用户直发任务实时建单（`origin='observed'`）+ 事后归因（选项 B）**：
  - 已纳管会话（`dispatch` / `observe` 通用）收到非 Ria `user/message`（含 `ria_fwd_` 原文直转）且无活跃单时：经极薄短词预过滤后，先在 `executorLock(E)` 内登记单一内存槽 `observedPending = { msgId, startSeq, endedSnapshot: null }`，锁外调 1 次快速分类（`resume_existing | new_task | ignore`）；若分类期间回合已 `turn_end`，直接暂存快照进 `endedSnapshot` 一次收口，彻底消灭日志回扫切片竞态且永不与事后归因重复调 LLM；
  - 仅当非 Ria 回合判 `ignore`（含跳过短词）且该会话存在候选老单（全部 `blocked` + 最近 1 张未 Follow `failed`）时，在 `turn_end` 触发锁外事后归因（复用 `TurnVerdict` 扩展 `unrelated` 分支）：无关杂活零触碰，跑通则自动 `done` 并唤醒下游。
- **上游 `failed / cancelled` 联动下游 `open`**：任一直接 `dependsOn` 上游进入 `failed / cancelled`，直接 `open` 下游自动转 `blocked(waitingOn='user', reason='dependency_failed' | 'dependency_cancelled')`（间接下游留 `open` 防刷屏；不做自动重挂；上游 `reopen` 脱离异常终态时直接下游自动退回 `open`）。
- **叫停与暂停体系（案例 10）**：
  - 严格区分 **`pause`（`open / dispatched / working → blocked(waitingOn='user', reason='user_paused')`）** 与 **`cancel`（`cancelled`）**：紧急停止默认一律统一走 **`pause`**（包括一次性只读摸底/反思单也一并 `pause` 不提前归档，零例外；取消或更换方向由用户后续指令决定）；`pause` 保持直接 `dependsOn` 下游稳态在 `open` 不炸红点，一句「继续」经 `actions.update` 原地恢复；
  - 4 道防跑偏护栏：① `DshSessionDriver.cancel({ removeMessageIds })` 同步清空本单收件箱残留消息防幽灵续跑；② 范围急停「先单事务冻结目标 `open` 单、再逐个双锁刹车」防 `wakeExecutorQueue` 抢跑，并覆盖无工单活跃会话；③ 持双锁直至 `driver.cancel()` 完成消除停止窗误杀新单；④ 异步迟到的 `turn_end(aborted)` 按已收口尝试幂等丢弃防覆写状态。
- **统一标准工单通知**：每张单派发及结算均走标准工单通知给 Chat（无特殊轻量播报分支）；`TurnVerdict` 不再每轮微调 Executor `tags`（杜绝标签抖动）。

### 4.6 审批与带超时提问机制（零定时器 + 多端竞速）

- **三类底层互动统一桥接**：① `approval/request`（ACP `session/request_permission`）；② `user-questions/request` 结构化审批/计划审阅；③ 阻塞或带超时（`wait.timed = true`）提问。所有倒计时与超时由 DSH 原生（或 ACP）提供，Ria 内严禁任何定时器。
- **无闪烁评估 + 4 条极薄前置硬护栏**：
  - `approval/request` 拦截先建 `LiveDecisionSlot(state='assessing')`，**评估期绝不调 `next()`**（防原生弹窗闪现又消失）；
  - 4 条前置硬护栏：① Inspector 只读会话提权 `hard_deny`；② 全局 `strict` 策略直转 `ask_human`；③ `mode='observe'` 且未获用户代批授权（`observeAutoApprove=false` 且无全局记忆约定）直转 `ask_human`；④ **只读工单硬防线**：当前工单 `accessMode === 'read'` 时，对任何写文件 / 改库 / 破坏性变更类工具调用一律禁止低风险自动代批、强制转 `ask_human`（在不阉割标准会话工具的前提下守住「别改代码」约束）；
  - 其余走透传 `request.signal` 的无会话轻量 LLM 风险评估（`Supervisor.judge.assessApprovalRisk`）：Fail-closed（报错/超时/`high` 一律 `ask_human`），自动代批**永远只给 `allow_once`**（含 ACP 也强映射 `allow_once`），**静默记入 `audit.jsonl` 不向 Chat/微信刷屏**。
- **`LiveDecisionSlot` 同步 CAS 多端竞速与临界闭环**：
  - 同步开放原生 UI（`downstreamAbort` 包装 `next()`）、Chat/微信/QQ、看板三路入口，同步 CAS 保证唯一胜者：Chat/看板先赢立刻 `downstreamAbort.abort()` 撤原生弹窗；原生 UI 先赢撤回卡片并对迟到 `ria_chat_respond` 返回 `already_decided`；
  - **纯手机保活**：无活跃浏览器时 `next()` 返回 `'unavailable'` 绝不提前结束槽位，静默继续等手机/看板批复或上游 `signal` 超时；
  - **拒绝透传理由与继续观测**：用户拒绝审批时通过 `note` 优先透传给宿主审批接口返回给执行者（不强发 `steer` 打架），工单保持 `working` 继续观测本轮直至 `turn_end + TurnVerdict`；
  - **带超时提问转 `continued`**：前台超时不误判失败，保留 `callId` 供用户迟到经 `ctx.userQuestions.answer` 补答，原生直答由 `user-question-reply` 事件核销；
  - **`cancel` vs `unfollow` 分流**：工单 `cancel` 主动拒绝并撤弹窗中止 Turn；会话 `unfollow` 仅撤 Ria 侧卡片并将槽位静默交给原生 UI，**绝不误拒**。

---

## 5. 极简 Topic 线程化 + 执行期原子 Follow + 仅末端待阅

### 5.1 极简正交模型（砍除冗余列与异步标题重算）

- **极简 `Topic`**：`Topic = { topicId, title, createdAt, updatedAt }`（移除 `desc`、`titleLocked` 及异步 `proposals` 重算链路）。Phase A、`TurnVerdict` 与 Gate 在既有 LLM 调用中顺带返回可选 `topicTitle?: string | null`（默认 `null` 不变），同事务原子更新。
- **两步就地确定 Topic 归属（零自由乱合并）**：
  1. 无语义上游（`follows.length === 0`）→ 确定性新开 Topic；
  2. 有语义上游（`follows.length >= 1`）→ 仅在 **`{ 上游所属 Topic } ∪ { 新开 Topic }`** 中择一（允许跨 Topic 保留 `follows`）。
- **单字段语义拓扑边**：彻底移除 `parent_ticket_id`、`planned_follows_json` 与 `supersede_target`，统一收敛为 **`follows: string[]` + `followAppliedAt: number | null`**（天然支持线性、分叉与汇合；`followAppliedAt === null` 为 `open` 期可修改意向边，看板画虚线；派发成功同事务置 `followAppliedAt = now` 即冻结生效）。

### 5.2 执行期原子 Follow（先投递成功，再同事务提交）

> **不变量**：建单期、排队期、投递失败期均对上游零副作用；且**绝不静默中止 `working` 老单**（老单在跑需用户明示，经双桶 `actions:[cancel] + create:[follow]` 显式顺序执行）。

1. **锁外现采 `followsContext`**：同执行者接棒注直接上游精简结论；跨执行者接棒自动附直接上游详摘 + `readTranscript` 裁剪末轮回复 + 同 Topic 沿已生效 `follows` 最多 **3 跳祖先简摘**；若前置为跨执行者 `write` 异常单（`blocked / failed`），额外注入 `git status / git diff` 核查残留未提交改动提示。
2. **双锁内先 `driver.dispatch` 投递成功 → 同一次同步 `RiaStorage.transaction()` 原子提交**：
   - `T_new`：`open → dispatched`，写入 `dispatchMessageId / pendingMessageIds=[M_d]` 并置 **`followAppliedAt = now`**；
   - `T_new.follows` 中全部上游（无论 `done / failed / cancelled / blocked`）：设 `reviewedAt = now, reviewedBy = 'auto_thread'`（分叉互不误伤兄弟分支）；
   - 若上游处于 **`blocked`**：统一收口为 **`cancelled(superseded_by_follow)`** 并核销可能残留的 `continued` 待答项（**绝不伪造 `done`**，保护下游 `dependsOn` 与 `autoArchive='on_done'` 纯度）；若上游为 `failed` 则保持 `failed` 不变，且因已被已生效 `follows` 指向而永久关闭 `reopen`。

### 5.3 「仅末端待阅」精确不变量与看板 Thread UI

```ts
needsReview(T) =
  (T.status === 'done' || T.status === 'failed' || T.status === 'blocked')
  && T.reviewedAt === null
  && !existsTicket(X => X.followAppliedAt !== null && X.follows.includes(T.ticketId))
```

- **已阅写入源仅 3 处**：执行期 Follow 自动推进（`reviewedBy='auto_thread'`）、用户手动已阅 / `mark_reviewed`（`reviewedBy='user'`）、用户显式 `cancel` 工单同步置 `reviewedBy='user'`（防取消单挂红点）。
- **看板 Topic 弹窗（全 TypeScript 前端）**：纵向线性 Thread 为主视图，实线画已生效 `follows`、虚线预览 `open` 单 `follows` 与 `dependsOn` 胶囊、顶部芯片标注跨 Topic 承接 `↳ 承接自 [旧Topic / T-xxx]`；已阅过程节点默认紧凑折叠，在跑/阻塞/末端待阅节点展开完整结论、审批卡与「说」输入框。
  - **不做免 LLM Gate 快通道**：「说」输入框提交的消息仅附带当前 Topic/Ticket 位置提示并走 Chat 标准流程，避免用户点错入口造成误绑；审批卡片一键允许/拒绝直连 `LiveDecisionSlot` 竞速槽。

---

## 6. 记忆、工作区摸底与定期反思闭环

### 6.1 单表自持记忆（`cognition_entries`，暂不接入外部插件）

全量保存在 `<riaRoot>/state.sqlite` 的 **`cognition_entries`** 中（零外部图谱/向量库依赖）：
- **`scope`**：`'user'` | `'project:<id>'` | `'executor:<id>'`
- **`kind`**：`'preference'` | `'rule'` | `'fact'` | `'experience'`
- **`source`**：`'user'` | `'inspector_onboard'` | `'inspector_audit'`（优先级铁律：**`source='user'` 与 `pinnedTags` 永远高于 Inspector 自动产出**，任何自动流程禁止覆盖）
- **`status`**：`'pending_review' | 'active' | 'retired'` + `replacedBy`（软废弃保留审计链）
- **自然语言 `body` + 可选 `structuredRule` 双轨**：高确定性路由/模型/归档规则（如 `memory-manager` code review 新建执行者 + 指定模型 + `autoArchive='on_done'`）在写入前校验宿主模型授权可用性，并提取 `structuredRule` 供 Phase B **P1 零 LLM 命中**；执行者分工规则同步锁定 `executors.pinned_tags / role_note`；表达偏好与复杂约定靠 `body` 无损生效。
- **精准按需注入（仅读取 `status='active'`，绝不注入 `pending_review` 草稿）**：
  - Chat：`user preference` + 活跃工作区规则标题索引；
  - Gate & Phase A：`user rule` + 候选项目 `overview` 与 `rule / fact`；
  - Phase B：目标项目 `rule`（含 `structuredRule`）+ 同 `cwd` 候选执行者 `executor:<id>` 规则与 `pinnedTags/roleNote`；
  - `TaskBrief`：目标项目 `overview` + 强相关 `fact` 与已审查 `experience`（带溯源指针）；
  - 审批评估：审批/权限相关 `rule`。

### 6.2 工作区 Lazy 摸底与 `syncWorkspaceProfile` 幂等闭环

取消独立 `inspector_queue`，`onboard` 统一由**纯通用 Ticket 子系统**以一次性只读工单（`inspector: true, autoArchive: 'on_terminal'`）承载，不同工作区直接**并行摸底**，摸底期收到业务单零特判（按当前已知状态正常走 Phase B，能定直派、分不清直接 `ask`）：

1. **Workspace 级状态**：`workspaces` 维护 `profileStatus ('unprofiled' | 'profiling' | 'ready')`、`activeProfileTicketId`、`onboardedAt`、`onboardedHead`、`overview`；会话仅记 `profiledAt`。
2. **业务侧幂等 `syncWorkspaceProfile(cwd)`**：Ticket 子系统保持 100% 通用不挂回调；`ensureWorkspaceRecon`、Phase B 读前、与 `reconcileOnBoot` 均先调一次幂等 `syncWorkspaceProfile(cwd)`——若 `activeProfileTicketId` 对应工单已 `done`，当场把 `resolution` 写入 `workspaces / cognition_entries / executors`（跳过已取关会话防复活、绝不覆盖 `pinnedTags/手动 roleNote`），完成后才清空 `activeProfileTicketId` 并向 Chat 发「接管摸底简报」（发完即闭环），彻底消除“工单已 `done` 但结论未写回工作区”的崩溃撕裂窗口。
3. **两态极简入口**：调用 `ensureWorkspaceRecon` 时只分「正在跑（直接 `steer` 给 `activeProfileTicketId` 追加新会话/新范围）」与「没在跑（判定 `skip` / `sessions_only` 增量 / `full` 新建单）」两态；`unfollow` 整个工作区时同步 `cancel(activeProfileTicketId)` 并自动归档 Inspector 会话。

### 6.3 定期反思闭环（`Inspector audit`：唯一 `scheduler` 周期任务）

- 通过 **DSH 原生 `scheduler`** 按配置周期触发（全系统唯一的周期机制与看门狗，严禁 `setTimeout / setInterval`），复用同一一次性只读工单模板（`inspector: true, autoArchive: 'on_terminal'`），不占任何业务 Executor。
- 只读巡检近期工单、`supervisor-events`、审批审计与活跃记忆，产出三类结果：
  1. **项目经验草稿（`kind='experience', source='inspector_audit', status='pending_review'`）**：带 `sourceRef` 溯源指针，**一律先落 `pending_review` 草稿，绝不注入任何提示词**；随反思简报逐条呈报用户审查，经用户通过 `ria_chat_memory(approve_draft / retire)` 审查确认（可顺手修改文案）后才正式转 `active` 入库；
  2. **记忆健康与机制异常暴露**：发现过时 `fact` 提议用户核验/废弃（不碰 `source='user'`）；发现异常卡死或事件漏收时完整记录根因与证据链暴露给用户与开发者，**绝不靠静默热修掩盖机制 bug**；
  3. **面向用户与 `dsh-ria` 开发者的反思简报**：汇总路由/Gate/审批/状态机改进建议，汇报到 Chat 并可选归档至 `<riaRoot>/reflections/YYYY-MM-DD.md`。

---

## 7. 全新重写实施路线图

按模块从底层向上重写，每步独立可测，全程保持 `npm run typecheck` 0 错误与 `npm test` 全部通过（测试通过顶层 `riaRoot` 指向临时目录直接验证真实 `<riaRoot>/state.sqlite`）：

### 阶段 1：底座层 —— `lib/storage/` + `lib/executor/`
- 从零搭建 `lib/storage/`：洁净 `state.sqlite` schema（含极简 `Topic`、单字段 `follows + followAppliedAt`、纯业务 `dependsOn`、单表 `cognition_entries` 三态与 `structuredRule`、`workspaces` 与 `executors` 完整字段）、严格同步 `transaction()` 与 `commitTicketBatch`、`rules.ts` 纯不变量校验、全部 repo 与日切日志；
- 从零搭建 `lib/executor/`：`ExecutorDriver` 契约、`canonicalCwd` 严格 exact 匹配、`DshSessionDriver`（无侵入、4 路事件捕获、驱动内封装 `dispatched` 期 `steer`、零定时器 `LiveDecisionSlot` 同步 CAS 与无前端 `'unavailable'` 保活、`continued` 续答与 `unfollow` 安全脱钩）；
- 建立静态目录 import 红线单测。

### 阶段 2：核心控制面 —— `lib/supervisor/`（`judge/` + `runtime/` + `inspector/`）
- 实现 `Supervisor.judge`：二元 Intent Gate（含 `forward` 两级防绕过、记忆查重/模型可用性校验、审批/问答原话校验）、Gate & Phase A（含 Workspace 裁决、两步 Topic 归属与顺带标题、零额外成本同仓写冲突识别）、纯函数 Phase B 6 级 `resolveExecutor`、`TurnVerdict`（含事后归因选项 B 与 Fail-closed）、透传 `AbortSignal` 的轻量 LLM 审批风险评估（3 条极薄硬护栏）；
- 实现 `Supervisor.runtime`：纯通用 6 状态 Ticket 子系统（单向毫秒级双锁、极简 `pendingMessageIds` 单调匹配、先投递后同事务落 `dispatched` + 执行期原子 Follow、SQLite 原生同 Executor FIFO 排队与 `executor_interrupted` 保护、`observedPending` 槽实时用户直发建单、直接依赖失败/取消自动 `blocked` 与 `reopen` 自动解锁、`reconcileOnBoot` 全量对账、通用 `autoArchive` 与一次性只读 `inspector` 模板）、Workspace 幂等 `syncWorkspaceProfile` 与 `ensureWorkspaceRecon` 闭环、单表记忆直写与 `pending_review` 草稿审查；
- 实现 `Supervisor.inspector`：`onboard`（跨工作区并行只读摸底）与 `audit`（接入 DSH 原生 `scheduler` 的定期反思简报与 `pending_review` 经验草稿产出）。

### 阶段 3：人机界面层 —— `lib/chat/` + `lib/board/` + `lib/channels/` + `lib/bootstrap.ts`
- 实现 `lib/chat/`：`RecentUserBuffer` 内存热更新 + 重启冷回填、收敛后的 6 核心工具（`ria_chat_query`、`ria_chat_scope`、`ria_chat_tickets`、`ria_chat_forward`、`ria_chat_respond`、`ria_chat_memory`）+ `ria_chat_debug`、对人通知与审批/待拍板渲染；
- 重写看板服务端投影、HTTP/SSE 接口与全 TypeScript 看板前端（纵向 Thread 线程视图、实线/虚线 `follows`、跨 Topic 承接芯片、仅末端待阅、一键审批卡片）；
- 接入外部消息通道（微信/QQ）并完成 `lib/bootstrap.ts` 极薄插件入口装配，清理全部旧版残留源码。

### 阶段 4：首个 ACP Executor 驱动
- 基于 [acp-dsh-executor.md](research/acp-dsh-executor.md) 在 `lib/executor/acp/` 实现 ACP v1 stdio Client + `AcpDriver`（优先 OpenCode 或 Gemini CLI），在驱动层内部封装 `pendingSteers[]` 追跑、强制权限 `allow_once` 映射、子进程崩溃 `closed` 结算与 `unfollow` 子进程释放，实现与 DSH 100% 对称调度。
