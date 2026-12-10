# dsh-ria 架构设计：Chat / Supervisor / Executor

> **基线**：对齐根目录 [DESIGN.md](../DESIGN.md) 的 5 条核心原则与 [AGENTS.md](../AGENTS.md) 的工程红线（全 TypeScript、零定时器、靠机制不靠看门狗）。
> **全新重写**：不承载旧版数据迁移与历史兼容包袱（无 Advisor、无 Sage、无直管工作 Executor、无 `autoTags`、无 `ria.json`/`state.json` 镜像、无旧工具别名）。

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
│  · 所有写操作封装为标准化 Intent 提审；禁止直写 DB、禁止直连 Executor       │
└─────────────────────────────────────┬───────────────────────────────────┘
                                      │ Intent + 只读投影
                                      ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  2. Supervisor 层  lib/supervisor/                                      │
│  ├─ judge/      纯裁决层（无状态、零副作用、纯单测可覆盖）                  │
│  │   · Intent Gate（读 RecentUserBuffer 独立审核 Chat 提案）              │
│  │   · Phase A：Workspace 裁决（existing / create / temp / ask_user）     │
│  │   · Phase B：Executor 裁决（reuse / create_dsh / create_acp / ask）   │
│  │   · Turn Verdict（回合结算 + 顺带动态维护 Executor tags & Topic desc） │
│  │   · Approval Risk（轻量级 LLM 风险评估）                               │
│  ├─ runtime/    确定性控制面与执行局                                       │
│  │   · Ticket & Topic Thread 状态机、执行期原子 Follow 事务               │
│  │   · 基于 dependsOn 的 Ticket 层排队与冲突感知调度                       │
│  │   · TaskBrief 组装（含写入范围与并发提示）、加锁派发、回合结算           │
│  │   · SQLite 记忆直写（即时偏好/分工规则）与自动已阅推进                  │
│  └─ inspector/  Inspector 只读专用会话（唯一保留的内部专用会话与看门狗）    │
│      · onboard（接管工作区/会话摸底）> verify（认知核查）> audit（定期反思）│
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
| `lib/executor/` | `ExecutorDriver` 抽象、DSH/ACP transport、事件归一化、单调 seq 捕获、`LiveDecisionSlot` | `lib/storage/`（仅类型）、宿主 sessionController / ACP stdio | `lib/chat/`、`lib/supervisor/`、直接改写工单状态 |
| `lib/supervisor/` | `judge/`、`runtime/`、`inspector/`、审批协调 | `lib/storage/`（`runtime` 读写、`judge` 只读）、`lib/executor/`（**仅通过抽象接口**） | `lib/chat/`、直接写 SQL、直接触碰 DSH `agent.inbox` 或 ACP 子进程 |
| `lib/chat/` | Chat 会话装配、`RecentUserBuffer`、工具注册（Intent 入口）、对人通知渲染 | `lib/supervisor/`（Intent 提交 + 只读投影）、`lib/storage/`（只读） | `lib/executor/`、直写 SQLite、直接 `injectUserMessage` |
| `lib/board/` | 看板投影、Thread 树构建、HTTP/SSE 接口与前端 UI | `lib/supervisor/`（读投影 + 动作入口）、`lib/storage/`（只读） | `lib/executor/` |
| `lib/bootstrap.ts` | 极薄装配层：依赖注入、插件启停、宿主事件接线 | 装配上述模块 | 业务逻辑 |

### 1.2 存储抽象层（`lib/storage/`）

全系统只维护**唯一一套持久化实现**，落盘至 `<riaRoot>/state.sqlite`（无 JSON 镜像、无额外 Memory 测试实现；测试统一通过顶层 `riaRoot` 指向临时目录直接验证真实 SQLite 行为）：

```text
lib/storage/
├─ types.ts              # Ticket / Topic / Executor / Cognition / Grant 等领域类型
├─ rules.ts              # 纯同步不变量（状态机转移、DAG 环检测、Thread 校验，无 IO）
├─ storage.ts            # RiaStorage（可写）与 ReadonlyRiaStorage（只读）接口定义
└─ sqlite/               # 唯一实现：基于 node:sqlite 操作 <riaRoot>/state.sqlite
   ├─ db.ts              # 连接管理、洁净建表 schema、同步 transaction()
   ├─ ticket-repo.ts     # 工单、历史、依赖/Follow、执行期 Follow 原子事务
   ├─ topic-repo.ts      # Topic、desc、Thread 树与末端叶节点投影
   ├─ executor-repo.ts   # Executor 描述符、tags/pinnedTags、lastObservedSeq
   ├─ cognition-repo.ts  # cognition_entries 与 cognition_projects
   ├─ control-repo.ts    # settings、grants、chatSessionId、inspectorSessionId
   └─ logs.ts            # 只追加日切日志（supervisor-events / audit.jsonl，与事务库分离）
```

**关键约束**：
- **同步事务**：`RiaStorage.transaction(fn)` 严格同步（拒绝 `AsyncFunction`），保证跨表复合操作（如执行期 Follow = 结老单 + 绑新单 + 标已阅 + 更新执行者绑定）天然原子、无 `await` 竞态；
- **编译期读写隔离**：`Supervisor.runtime` 持有 `RiaStorage`；`Supervisor.judge`、`Chat`、`Board` 仅注入 `ReadonlyRiaStorage`。

---

## 2. Executor 抽象层与无遗漏事件捕获（`lib/executor/`）

### 2.1 全无侵入、严格 `exact` 匹配、DSH 与 ACP 完全对称

所有工作执行体均为无侵入标准会话，以统一描述符建模：

- **`driver`**：`'dsh'` | `'acp'`
- **`mode`**：`'dispatch'`（接管：可派活 + 观测汇报）| `'observe'`（关注：仅旁听汇报，支持显式原文 `forward`）
- **`lifecycle`**：`'persistent'`（常驻复用）| `'ephemeral'`（一次性任务会话，如按规则做完 code review 后自动归档）
- **`cwd` 匹配铁律**：统一经 `canonicalCwd(p)`（`realpathSync` 优先，目录未建时回退 `path.resolve` 并去尾斜杠）做**严格等值匹配** `canonicalCwd(executor.cwd) === canonicalCwd(ticket.workspaceCwd)`，不提供子目录模糊匹配。

### 2.2 核心接口契约

```ts
export type ExecutorDriverKind = 'dsh' | 'acp'

export interface ExecutorCapabilities {
  midTurnSteer: boolean          // DSH: true, ACP v1: false
  rawForward: boolean            // DSH: true, ACP: false
  hostSandboxGrant: boolean      // DSH: true, ACP: false
  canArchive: boolean            // DSH: true, ACP: close/dispose
  supportsImages: boolean
}

export interface ExecutorDescriptor {
  executorId: string             // DSH 为 sessionId；ACP 为 acp:<id>
  driver: ExecutorDriverKind
  title: string
  cwd: string                    // canonicalCwd，严格 exact 匹配
  mode: 'dispatch' | 'observe'
  lifecycle: 'persistent' | 'ephemeral'
  createdBy: 'user' | 'ria'
  tags: string[]                 // Supervisor 动态维护
  pinnedTags: string[]           // 用户显式锁定，Supervisor 不得覆盖
  roleNote: string
  model?: { provider?: string; model?: string; reasoningEffort?: string }
  capabilities: ExecutorCapabilities
}

export interface TaskBrief {
  ticketId: string
  goal: string
  acceptance?: string
  cwd: string
  accessMode: 'read' | 'write'
  writeScope?: string[]          // 写入任务的大致写入范围（目录/模块/文件模式）
  concurrentPeers?: Array<{      // 同工作区正在并行的其他工单提示
    ticketId: string
    summary: string
    writeScope?: string[]
  }>
  cognitionDigest?: string
  experience?: Array<{ id: string; body: string }>
  followsContext?: Array<{ ticketId: string; status: string; goal: string; summary: string }>
  attachments?: Array<{ path: string; mime: string; name?: string }>
  notes?: string
}

export type ExecutorEvent =
  | { seq: number; type: 'turn_start'; executorId: string; turn?: number; at: number }
  | { seq: number; type: 'assistant_delta'; executorId: string; text: string; at: number }
  | { seq: number; type: 'tool_activity'; executorId: string; callId: string; name: string; status: string; diff?: { path: string; oldText?: string; newText: string }; at: number }
  | { seq: number; type: 'approval_request'; executorId: string; requestId: string; toolName: string; detail: unknown; options?: Array<{ id: string; kind: string; label: string }>; at: number }
  | { seq: number; type: 'approval_settled'; executorId: string; requestId: string; outcome: 'allowed' | 'rejected' | 'cancelled'; at: number }
  | { seq: number; type: 'user_question'; executorId: string; requestId: string; question: string; options?: string[]; timed?: boolean; callId?: string; at: number }
  | { seq: number; type: 'user_question_settled'; executorId: string; requestId: string; outcome: 'answered' | 'continued' | 'cancelled'; at: number }
  | { seq: number; type: 'turn_end'; executorId: string; turn?: number; stopReason: 'completed' | 'aborted' | 'error' | 'max_tokens' | 'refusal'; finalText: string; error?: string; at: number }
  | { seq: number; type: 'status_anomaly'; executorId: string; reportedStatus: 'idle' | 'error' | 'archived' | 'unreachable'; at: number }
  | { seq: number; type: 'closed'; executorId: string; reason: string; at: number }

export interface ExecutorDriver {
  readonly kind: ExecutorDriverKind
  readonly capabilities: ExecutorCapabilities

  listManaged(): Promise<ExecutorDescriptor[]>
  probe(executorId: string): Promise<{ status: 'idle' | 'busy' | 'unreachable' | 'archived'; lastSeq?: number; turn?: number }>

  create(spec: {
    cwd: string
    title?: string
    preset?: string
    model?: { provider?: string; model?: string; reasoningEffort?: string }
    lifecycle: 'persistent' | 'ephemeral'
    tags?: string[]
    roleNote?: string
  }): Promise<ExecutorDescriptor>

  dispatch(executorId: string, brief: TaskBrief): Promise<{ requestId: string; baseSeq: number; turn?: number }>
  steer(executorId: string, message: string, meta?: { ticketId?: string }): Promise<{ delivered: boolean; mode: 'immediate' | 'queued' }>
  forward(executorId: string, rawContent: string): Promise<{ requestId: string }>
  cancel(executorId: string): Promise<void>
  archive(executorId: string): Promise<void>

  respondApproval(executorId: string, requestId: string, decision: 'allow_once' | 'reject'): Promise<void>
  respondQuestion(executorId: string, requestId: string, answers: unknown): Promise<void>
  readTranscript(executorId: string, opts?: { turn?: number; maxChars?: number }): Promise<{ text: string; turn?: number; at?: number } | null>
  replaySince(executorId: string, afterSeq: number): Promise<ExecutorEvent[]>
  subscribe(listener: (event: ExecutorEvent) => void): () => void
}
```

### 2.3 无遗漏事件捕获机制（零定时器、五道事件驱动闭环）

为保证工单端对 Executor 的卡住、失败、询问、归档、重启绝不失联，在 Driver 与 Supervisor 交界处建立 5 道闭环：

1. **先绑单、记 `baseSeq`，再投递（消除早到事件竞态）**
   - 在 `withExecutorLock(executorId)` 内，先记录 `attempt = { requestId, baseSeq, startedAt }` 并切工单为 `working`，再调用 `driver.dispatch()`；
   - 若 `driver.dispatch()` 抛错或被拒绝，立刻同步结算为派发失败并释放执行者，绝不留下幽灵 `working` 单。
2. **每执行体单调 `seq` + 严格 FIFO 串行消费（防乱序与吞事件）**
   - DSH 事件复用持久化日志单调递增 `seq`；ACP 使用会话内单调计数；
   - Supervisor 按 `executorId` 串行消费事件队列，每处理一条持久化推进 `lastObservedSeq`，杜绝 `turn_start / approval_request / turn_end` 并发交错导致的状态覆盖。
3. **全信道订阅 + `try/finally` 必出回执（防审批/提问/静默退出失联）**
   - **`DshSessionDriver` 订阅全部 4 路信号**：
     - `session/event`：`turn/start`、`turn/end`、`assistant/message`、`tool/*`、`approval/asked`、`approval/decided`、`session/ended`、`session/disposed`、`session/end-seed`；
     - `approval/request` waterfall（`prepend: true`）：统一经 `LiveDecisionSlot` 桥接，`try/finally` 保证无论谁先结案或取消都必发 `approval_settled`；
     - `user-questions/request` waterfall（`prepend: true`）：同理经 `LiveDecisionSlot` 桥接并兼容 `wait.timed = true` 前台超时转 `continued`；
     - `workspace/session-archived` + **`agent/status` 变更**：当宿主将活跃执行者切回 `idle` / `error` / `archived`，而工单仍为 `working` 且无挂起审批/提问时，发出 `status_anomaly` 触发 Supervisor 立即执行一次**事件驱动的 `replaySince(lastObservedSeq)` 回补**：日志里有漏掉的 `turn/end` 就补结算；确实异常掉回 `idle` 且无结束事件则立刻转 `blocked(environment)` 并通知 Chat。
   - **`AcpDriver`**：硬绑定 `session/update`、`session/request_permission`、`session/prompt` Promise 的 resolve/reject 以及子进程 `exit / error / stdout close`；进程一旦异常退出立即发出 `closed` 结算工单。
4. **启动期按 `seq` 增量回放对账（`reconcileOnBoot`，抗 `dsh web` 重启）**
   - 插件启动时对所有仍处于 `working` 或 `blocked(approval)` 的工单执行一次性确定性对账（非定时轮询）：
     - 调用 `driver.probe(executorId)` + `driver.replaySince(executorId, lastObservedSeq)`；
     - 若重启前日志里已落 `turn/end` → 直接按真实 `turn/end` 补结算；
     - 若确实中途崩断、会话消失/已归档、或挂起审批已随进程失效 → 清理死审批、释放执行者、明确置 `blocked(environment, reason='restart_interrupted')` 并通知 Chat。
5. **结算层 Fail-closed（防 LLM Verdict 故障导致工单卡死）**
   - `turn_end` 触发 `TurnVerdict` 若失败或中断，绝不让工单滞留在 `working`，确定性降级为 `blocked(waitingOn='user', reason='verdict_unavailable')` 并附上 Executor 末轮原文，第一时间暴露给用户。

---

## 3. Chat 层与用户近期原话缓存（`lib/chat/`）

### 3.1 `RecentUserBuffer`（内存热更新，仅重启冷启动回填一次）

由 `lib/chat/` 维护 `RecentUserBuffer`，供 `Supervisor.judge` 只读采样：

- **数据结构**：固定上限的环形缓冲（默认保留最近 **10 条**真实用户消息，总字符上限 **12,000**），每条结构：
  `{ seq, turn, at, channel: 'web' | 'wechat' | 'qq' | 'board', text, attachments: [{ path, mime, name }] }`，并记录当前 `activeTurn`。
- **运行期内存自动更新（0 次日志读）**：
  - 订阅 Chat 会话的 `session/event`，仅捕获真实人类发送的 `user/message`（过滤系统/宿主通知注入），按 `seq` 实时追加进内存缓冲；
  - 即使 Chat 会话发生 context compaction，内存缓冲仍保留完整近期原话；
  - 仅在 Chat `sessionId` 重建时重置缓冲。
- **仅重启丢失后回填一次**：
  - 维护 `hydrated: boolean` 与单例 `hydrationPromise`；
  - 进程启动后（或首次提审触发时）若 `!hydrated`，调用一次 `sessionController.events()` 从尾部回填最近 10 条用户消息，按 `seq` 与启动期间实时捕获的消息去重合并，置 `hydrated = true`；此后正常运行时不再读日志。

### 3.2 Chat 工具面（提案 + 只读）

Chat 不直接操作状态机、数据库或会话注入，所有写操作收敛为标准化 Intent 提案：
- `ria_chat_request` → `Intent(create_ticket)`
- `ria_chat_forward` → `Intent(forward_message)`
- `ria_chat_steer` → `Intent(steer_ticket)`
- `ria_chat_ticket_action` → `Intent(start | cancel | reopen | close)`
- `ria_chat_memory` → `Intent(memory_upsert | memory_retire)`
- `ria_chat_session` → `Intent(takeover_workspace | takeover_sessions | observe_sessions | unfollow | config_session)`
- `ria_chat_approval_decide` / `ria_chat_answer` / `ria_chat_grant` → 对应审批、问答与授权 Intent（经 Gate 校验用户原话授权）
- 只读查询：`ria_chat_status`、`ria_chat_cognition_search`、`ria_chat_read`、`ria_chat_session_list`、`ria_chat_inspector_status`。

---

## 4. Supervisor 控制面设计（`lib/supervisor/`）

Supervisor 拆分为 **`judge/`（纯裁决，零副作用）**、**`runtime/`（确定性状态机与执行）**、**`inspector/`（只读专用会话）** 三部分。

### 4.1 审核 Gate（`Supervisor.judge.gateIntent`）

- **独立取证**：直接读取 `RecentUserBuffer.snapshot()` + 活跃 Topic / 近期工单摘要 + 命中的长期记忆 + 运行时开关（如 `contextAssist`）。
- **两级审核**：
  1. **硬规则层（零延迟）**：开关拦截（如 `contextAssist=false` 时拒绝辅助 steer 或借 `forward` 夹带背景信息）、参数校验、目标存活检查、看板明确按钮直达快通道；
  2. **无会话 LLM 裁决**（跟随 Chat 模型）：对照用户原话核验 Chat 操作是否合理（真派活还是口头问答？`forward` 是否确为用户要求的原文直转？目标/验收/延迟条件/写范围是否忠实原话？是否关联已有 Topic 或替代卡住老单？记忆写入是否重复/冲突？审批/授权是否确经用户明示？）。
- **四种返回**：`approve` | `transform`（修正参数/补全关系）| `reject`（退回 Chat 重做）| `ask_user`（附 `{ question, options[] }` 退回 Chat 由用户拍板）。

### 4.2 两阶段派活路由（Phase A 建单期 → Phase B 执行期）

```text
[Chat 提交 create_ticket Intent]
        │
        ▼
┌─────────────────────────────────────────────────────────────┐
│  建单期：Gate 审核 + Phase A（判定 Workspace & 写入范围）      │
│  （共享同一份上下文，合并为 1 次结构化 LLM 裁决）              │
│  Workspace 四选一：                                          │
│   1. existing(projectId, cwd)  命中已有工作区                │
│   2. create(name, path)        新建正式工作区                │
│   3. temp(scratchDir)          临时隔离工作区（调研/实验）    │
│   4. ask_user(candidates, q)   打回用户拍板，不落脏工单       │
│  同步产出：accessMode ('read'|'write')、粗粒度 writeScope[]、 │
│           topic 归属意向、plannedFollows / supersedeTarget   │
└──────────────────────────┬──────────────────────────────────┘
                           │ Workspace 锁定，落库为 open
                           ▼
        [若存在显式 dependsOn 或需等用户放行 (waitingOn='user')]
         → 停在 open，不触发 Follow，不占 Executor
                           │
                           ▼ (依赖满足 / 用户放行，准备实际执行)
┌─────────────────────────────────────────────────────────────┐
│  执行期步骤 1：Phase B（判定 Executor + Ticket 层排队决策）    │
│  输入：已锁定 exact cwd + writeScope + 长期分工/模型规则      │
│        + 同 cwd 全部接管 Executor 实时状态（含当前在跑工单）  │
│  输出：                                                      │
│   1. dispatch_now(executorId)        复用空闲匹配会话立即派发 │
│   2. create_dsh(spec)                新建标准 DSH 会话立即派发│
│   3. create_acp(spec)                新建/绑定 ACP 会话派发  │
│   4. queue_on_ticket(tailTicketId, executorId)               │
│      → 目标执行者忙 / 写范围高度撞车：追加 dependsOn 排队      │
│   5. ask_user(candidates, q)         存在分歧→打回用户决策    │
└──────────────────────────┬──────────────────────────────────┘
                           │ 确认可立即派发（非排队、非 ask_user）
                           ▼
┌─────────────────────────────────────────────────────────────┐
│  执行期步骤 2：原子 Follow 结算（仅在真正开跑这一刻触发）       │
│   · 绑定 parentTicketId & follows                           │
│   · 若为新命令替代卡住/失败老单 → 原子结老单并清审批           │
│   · 现采前置单截至此刻的最新结论/卡点/Executor 回复           │
│   · 将同 Thread 被接棒的过程节点自动标为已阅                  │
└──────────────────────────┬──────────────────────────────────┘
                           ▼
┌─────────────────────────────────────────────────────────────┐
│  执行期步骤 3：组装 TaskBrief → 加锁复核 → Driver.dispatch    │
│   · 含 goal、acceptance、认知/经验、followsContext、附件      │
│   · 若为 write 任务：注入 writeScope 与同工作区并行并发提示    │
└─────────────────────────────────────────────────────────────┘
```

### 4.3 同 Executor 排队：统一收口到 Ticket 层 `dependsOn`

不维护独立内存排队队列，也不用底层会话 `prompt(mode='queue')`，全部复用工单层的 `dependsOn` 触发：

- **排队挂载**：目标执行者 `E1` 正忙于 `T1` 时，找到 `E1` 当前任务链的尾单 `T_tail`（自然形成 FIFO 链 `T1 ← T2 ← T3`），将 `T_tail` 写入新单的 `dependsOn`（标记 `scheduleOnly: true`）并记录 `preferredExecutorId = E1`，停在 `open(waitingOn='dependency')`。
- **唤醒与异常保护**：
  - `T_tail` 达成 `done` → `dependsOn` 事件自动唤醒下一张单进入执行期 → 现采最新上下文并派发；
  - `T_tail` 变为 `blocked / failed / cancelled` → 后续单天然暂停并发出 `dependencyAlerts` 通知用户（等解卡、解除依赖或改派），绝不顶着脏现场硬跑；
  - 排队期间随时可取消、改目标或改派，DSH 与 ACP 完全一致。
- **与语义 Follow 隔离**：`scheduleOnly: true` 的跨 Topic 排队依赖只控先后顺序，**不**建立 `parentTicketId / follows` 关联，也**不**自动已阅无关 Topic 的前置单。

### 4.4 同项目并发写冲突避免：任务安排 + 提示词约束

不做重型目录锁或自动 Git Worktree，以轻量双层方式减少冲突：

1. **任务安排层（粗粒度 `writeScope`）**：Phase A 对 `write` 工单划定粗粒度写入范围（目录/模块/文件）；Phase B 派发前对照同 `exact cwd` 下在跑 `write` 工单的 `writeScope`——明显撞车时优先通过 `dependsOn` 排队错开（或 `ask_user`），范围可区分时允许并行派发。
2. **提示词层（`TaskBrief` 并发协作提示）**：对 `write` 工单自动注入本单预期写入范围与同工作区并行工单摘要，提醒执行者**当前仓库可能有其他 Agent 同时在工作**——尽量收敛改动范围、切勿对非本单引起的未暂存改动执行 `git checkout -- .` / `git reset --hard`、不要随意切换分支，遇到直接文件冲突及时停下汇报。

### 4.5 动态维护 Executor `tags` 与 Topic `desc`

- **Executor `tags` + `roleNote`**：无 `autoTags` 衰减计数表；仅保留 `tags`（Supervisor 动态维护）、`pinnedTags`（用户锁定，禁止覆盖）与 `roleNote`。写入源：接管摸底（Inspector 初始化）、用户分工规则（Supervisor 写 `pinnedTags`）、工单结算（复用 `TurnVerdict` 同一次 LLM 输出顺带微调 `executorTagPatch`，零额外调用）。
- **Topic `desc`**：创建时初始化；每次末端工单结算或执行期 Follow 结老建新时，复用 `TurnVerdict` / 结算结果顺带刷新 `desc`（1~2 句概括主题目标与最新结论/卡点）。

### 4.6 审批与交互询问机制（零定时器 + DSH 原生超时兼容 + 轻量级 LLM 风险评估）

#### 4.6.1 红线与统一入口
- **Ria 内严禁任何定时器**：不设任何 `setTimeout / setInterval`；所有前台倒计时与超时由 **DSH 原生**（或 ACP 侧）提供，Ria 仅通过 `AbortSignal`、waterfall 结案与会话日志事件驱动响应。
- **三类底层互动由 Driver 单一入口桥接**：
  1. 一次性工具审批（`approval/request` waterfall，配合 `approval/asked` / `approval/decided`）；
  2. 结构化审批卡片 / 计划审阅（`user-questions/request`，`intent.kind = 'approval' | 'plan-review'`）；
  3. 阻塞或带超时的用户询问（`user-questions/request`，含 `wait.timed = true` 超时后返回 `{ pending: true, callId }` 并转 `continued`，不取消当前 Turn）。

#### 4.6.2 轻量级 LLM 风险评估（`Supervisor.judge.assessApprovalRisk`）
- **极薄硬护栏（仅 2 条）**：① `Inspector` 只读会话任何提权一律 `hard_deny`；② 全局/单工单策略为 `strict` 时跳过代批直接 `ask_human`。
- **主体走无会话轻量级 LLM**（可配置快速模型，并**绑定请求的 `AbortSignal`**）：
  - 输入：`toolName` + 实际参数/命令（含 `run_code` 内层拆解）+ `reason / justification` + 工单目标 + `exact cwd` + `writeScope` + 会话模式 + 用户长期约定；
  - 输出结构化 JSON：`{ risk: 'low' | 'medium' | 'high', verdict: 'auto_allow' | 'ask_human' | 'hard_deny', summary: string, reason: string, affectedTargets: string[] }`；
  - **Fail-closed**：LLM 不可用、解析失败或判 `high` 一律转 `ask_human`；代批放行**永远只给 `allowed-once`**；
  - **并发约束**：LLM 评估期间不提前调 `next()`（防止浏览器弹窗闪现又消失）；若评估中 `request.signal` 触发 abort 立即中断 LLM。

#### 4.6.3 多端审批竞速：`LiveDecisionSlot`
落入 `ask_human` 的请求封装为**单次性原子竞速槽（`LiveDecisionSlot`：`assessing → waiting_human → settled(winner, outcome)`）**，同步开放目标会话原生 UI（经派生 `downstreamAbort` 包装的 `next()`）、Ria Chat / 微信 / QQ / 看板、以及显式 `ria_chat_grant` 三端入口，同步 CAS 保证唯一胜者：
- Chat / 看板 / Grant 先赢 → `downstreamAbort.abort()` 自动撤掉目标会话原生 Web UI 弹窗，向宿主返回 outcome；
- 目标会话原生 UI 先赢 → 槽位锁定 `winner='native_ui'`，撤销 Chat/看板待批状态；Chat 迟到调用仅返回可读的 `already_decided`；
- 宿主超时 / 取消 / 异常 → `try/finally` 保证必发唯一结算事件。

#### 4.6.4 临界情况处理矩阵

| 临界场景 | DSH / 底层实际行为 | Ria 的检测与确定性处理 |
|---|---|---|
| **1. LLM 评估期间，宿主超时或用户中止 Turn** | `request.signal` 触发 abort | LLM 透传 `request.signal` 立刻中断，不调 `next()`、不落 `blocked(approval)`，直接收口 `'cancelled'` 并记审计 |
| **2. Chat 批准与用户在目标会话点击并发发生** | 同微任务竞争 `LiveDecisionSlot` | `slot.trySettle()` 同步 CAS，先入者赢；另一侧收到撤回或 `already_decided`，审计与状态转移严格一次 |
| **3. 仅在微信/无浏览器连接时触发 `ask_human`** | 无活跃前端客户端时 `dsh-api-remotes` 的 `next()` 会瞬间返回 `'unavailable'` | `next()` 返回 `'unavailable'` 时**不立刻结束槽位**，保持 `LiveDecisionSlot` 挂起等待 Chat/微信/看板批复（直到用户回复或上游 `request.signal` 超时/取消），避免手机端来不及审就被拒 |
| **4. 带超时的 `ask_user_question`（`wait.timed = true`）前台超时** | DSH 中止前台 waterfall `signal`，工具返回 `{ pending: true, callId }`，问题转 `continued`，**不取消 Turn** | 不把工单误标失败；记录 `continued` 待答项并通知用户“已转后台待答，Agent 仍在继续”；用户经 Chat 迟到作答时改走 **`ctx.userQuestions.answer(agent, callId, batch)`**；用户在目标会话直答时监听 `user/message(source.kind='user-question-reply')` 自动核销 |
| **5. `approval/asked` 与 `approval/request` 顺序 / 迟到 `decided`** | 先写 `asked`，再走 waterfall，最后写 `decided` | 以 `LiveDecisionSlot` + `approval/decided` 闭合为准；已终结请求记入有界 `settledApprovals`，迟到事件幂等忽略 |
| **6. 审批被拒后，Agent 换方案继续跑完 Turn** | 工具收到拒绝错误但 Turn 未结束，随后正常 `turn_end(completed)` | 拒绝后工单保持/回到 `working` 继续观测本轮（仅记 `approval_denied` 事件与提示），不提前锁死在 `blocked`；若因此卡住或失败由紧随其后的 `turn_end + TurnVerdict` 收口 |
| **7. 审批挂起期间，`dsh web` 重启** | 内存中的 waterfall 与 `LiveDecisionSlot` 丢失 | `reconcileOnBoot` 按 `replaySince` 对账：已落 `decided + turn/end` 则补正常结算；否则明确转 `blocked(environment, reason='approval_lost_on_restart')` 并通知 Chat；跨重启存活的 `continued` 问答仍可通过 `ctx.userQuestions.answer` 承接 |
| **8. 外部 ACP Agent 发起权限请求** | `session/request_permission` 无 DSH 原生弹窗，可能带 `allow_always` | 复用 `LiveDecisionSlot` 与轻量级 LLM 风险评估；批准一律**强制映射 `allow_once`**（绝不选 `allow_always`）；ACP 进程退出或 `$/cancel_request` 自动收口 |

---

## 5. Topic 线程化 + 执行期 Follow + 仅末端待阅

### 5.1 数据模型（Thread-first：线性为主，支持树形分叉）

洁净建表 `state.sqlite` 中 `tickets` 关键字段：
- `parent_ticket_id TEXT`：Topic Thread 中的唯一主父节点（常态线性 `T1 → T2 → T3`；并行拆解或分支探索自然成树 `T1 → {T2a, T2b}`）；
- `depends_json TEXT`：调度硬依赖列表（元素含 `{ ticketId, scheduleOnly?: boolean }`）；
- `follows_json TEXT`：已生效的语义前置列表；
- `planned_follows_json TEXT`：建单期登记的意向前置列表（执行前不生效）；
- `supersede_target TEXT`：建单期登记的意向替代阻塞/失败老单 ID（执行前不结老单）；
- `access_mode TEXT` / `write_scope_json TEXT`：读写分级与预期写入范围；
- `reviewed_at INTEGER` / `reviewed_by TEXT`（`'user' | 'auto_thread' | null`）。

### 5.2 执行期原子 Follow（Execute-time Follow）

> **不变量**：建单只登记意向，**绝不提前结老单、绝不提前已阅、绝不提前冻结上下文**。只有当 `T_new` 确认即将进入 `working` 执行的那一刻，才在单个 `RiaStorage.transaction()` 内原子提交：

1. **绑定主父与 `follows`**：
   - 有显式 `supersedeTarget` / `plannedFollows` → 写入 `follows` 与 `parent_ticket_id`；
   - 否则若存在同 Topic 的非 `scheduleOnly` `dependsOn` → 自动纳入 `follows`，主父取最新完成上游；
   - 否则若同 Topic 已有工单且未显式另起新分支 → 自动挂接该 Topic 当前主干末端节点。
2. **原子结老单（针对卡住/失败老单的新命令）**：
   - 若被 follow/supersede 的老单 `T_old` 处于 `blocked` 或 `failed`：
     - 换方案/取代旧卡点 → `T_old` 转 `cancelled`（`resolution = { outcome: 'superseded', supersededBy: T_new.ticketId, reason }`）；
     - 采纳旧单已有产出推进下一步 → `T_old` 转 `done`（`resolution = { outcome: 'superseded_done', supersededBy: T_new.ticketId, summary }`）；
   - 同步清理 `T_old` 遗留审批并释放其执行者，满足「有始有终」。
3. **现采最新上下文**：
   - 在此刻读取 `follows` 目标截至当下的最新结论、卡点原因、产物与 `driver.readTranscript()` 末轮回复，注入 `T_new` 的 `TaskBrief.followsContext`。
4. **过程节点自动已阅**：
   - 将同 Topic 下被 `T_new` 接棒的前置过程节点及其祖先过程节点统一标记 `reviewedAt = now, reviewedBy = 'auto_thread'`。

> 若 `T_new` 因 `dependsOn` 或 `waitingOn='user'` 暂未执行，或未执行就被取消，`T_old` 始终原封不动、无需回滚。

### 5.3 待阅规则与看板 Thread UI

- **待阅不变量**：仅 **Topic 末端叶节点**（无已执行子节点接棒）处于终态（`done / failed`）或阻塞态时显示待阅；所有中间过程节点均自动已阅。树形分叉 `T1 → {T2a, T2b}` 中 `T1` 自动已阅，`T2a`/`T2b` 各自待阅，汇合出已执行的 `T3` 后 `T2a`/`T2b` 自动已阅。
- **看板 Topic 弹窗**：改为**纵向线性 Thread 为主视图**（已阅过程节点紧凑折叠可展开，末端节点展开完整目标/结论/Executor 回复与「说」输入框），仅在分叉处局部缩进展示树分支；看板前端代码与后端一样统一使用 TypeScript 构建。

---

## 6. 记忆与 `Inspector` 只读专用会话（`lib/supervisor/inspector/`）

### 6.1 即时记忆（同步直写 `state.sqlite`）
- 用户下达偏好、分工规则、快捷口令、项目说明 → Chat 提 `memory_upsert / memory_retire` Intent → `Supervisor.judge` 结合 `RecentUserBuffer` 与同 scope 既有条目审核（防重、覆盖旧规、冲突提示）→ `Supervisor.runtime` 当场原子写入 `state.sqlite` 的 `cognition_entries / cognition_projects`，立刻生效。

### 6.2 `Inspector` 只读专用会话
- **唯一保留的内部专用 DSH 会话**，独立于工作 Executor 池，模型跟随 Chat（或单独配置）；其定期巡检是全系统**唯一借助 DSH 原生 `scheduler` 的周期任务**，也是唯一的看门狗。
- **只读工具铁律**：仅挂载 `read`、`glob`、`grep`、`ria_session_list`、`ria_session_events` 与只读认知查询工具；严格禁止 `bash`、`write`、`edit` 与业务代码修改。
- **串行优先级队列（3 类只读任务）**：`onboard`（接管摸底） > `verify`（认知事实核查） > `audit`（定期巡检反思）。

### 6.3 「接管工作区 / 会话」三步摸底能力

响应 `「接管全部工作区」`、`「接管 "ticket-system" 工作区」`、`「接管 "阿程"、"阿文" 会话」` 等指令，采用**「秒级登记 + Inspector 只读摸底 + 简报确认」**闭环：

1. **Step 1 · 秒级登记（同步、仅接管当前已有会话）**
   - 解析目标工作区（`exact` cwd；“全部工作区”取 DSH `workspaceRegistry` 中所有活跃工作区）；
   - 扫描该工作区下**当前已存在且未归档**的标准会话，统一登记为 `mode='dispatch', lifecycle='persistent'`（**不**自动接管未来用户新开的会话）；
   - 在 `cognition_projects` 登记项目档案（`onboardingStatus='scanning'`）；
   - Chat 立刻回复已接管的工作区与会话清单，并告知正在后台摸底。
2. **Step 2 · Inspector 只读摸底（异步、有预算控制）**
   - **项目摸底**：只读查看根目录 `README`、`AGENTS.md`、项目清单（`package.json` 等）、一级目录布局与必要元信息，提炼项目定位、技术栈、模块划分、构建测试命令与约束红线；
   - **会话摸底**：按预算抽样读取本次接管会话的最近若干轮记录（单批上限 N 个活跃会话、每会话尾部 K 轮），提炼每个会话的长期分工（初始 `tags` + `roleNote`），并识别是否停留在未完结任务或待确认提问上；
   - **多工作区节流**：接管多个工作区时按最近活跃度排序，逐工作区串行在 `Inspector` 上执行，不阻塞正常工单派发。
3. **Step 3 · 结构化落库 + 接管简报**
   - Supervisor 校验 Inspector 的结构化输出，落库 `cognition_projects.overview`、高价值且带精确来源指针的初始 `project:<id>` 认知条目，以及各 Executor 的初始 `tags` 与 `roleNote`（绝不覆盖用户已有的 `pinnedTags`）；
   - 向 Chat 发送一份简洁的**「接管摸底简报」**：项目概况 + 各会话分工标签 + 发现的未决线索，请用户确认或纠偏（**绝不擅自替用户对旧会话建单或派活**）。

---

## 7. 全新重写实施路线图

按模块从底层向上重写，每步独立可测，全程保持 `npm run typecheck` 0 错误与 `npm test` 全部通过（测试通过顶层 `riaRoot` 指向临时目录跑真实 `state.sqlite`）：

### 阶段 1：底座层 —— `lib/storage/` + `lib/executor/`
- 从零搭建 `lib/storage/`：洁净 `state.sqlite` schema、同步 `RiaStorage` / `ReadonlyRiaStorage` 接口、`rules.ts` 纯不变量校验、全部 repo（ticket/topic/executor/cognition/control/logs）；
- 从零搭建 `lib/executor/`：`ExecutorDriver` 契约、`canonicalCwd` 严格 exact 匹配、`DshSessionDriver`（无侵入、5 道事件闭环、`LiveDecisionSlot` 零定时器审批/问答桥接、`reconcileOnBoot`）；
- 建立静态目录 import 红线单测。

### 阶段 2：核心控制面 —— `lib/supervisor/`（`judge/` + `runtime/` + `inspector/`）
- 实现 `Supervisor.judge`（Intent Gate、Phase A Workspace 裁决、Phase B Executor 裁决、Turn Verdict + 动态维护 `tags`/`desc`、轻量级 LLM 风险评估）；
- 实现 `Supervisor.runtime`（执行期原子 Follow、基于 `dependsOn` 的 Ticket 层排队、`writeScope` + 并发协作提示、零定时器审批状态机、即时记忆直写）；
- 实现 `Supervisor.inspector`（独立只读专用会话、串行任务队列：`onboard` 接管摸底 / `verify` / `audit` 定期反思）。

### 阶段 3：人机界面层 —— `lib/chat/` + `lib/board/` + `lib/channels/` + `lib/bootstrap.ts`
- 实现 `lib/chat/`（`RecentUserBuffer` 内存热更新 + 重启冷回填、全量 Intent 提案工具面、对人通知与审批/待拍板渲染）；
- 重写看板服务端投影、HTTP/SSE 接口与全 TypeScript 看板前端（纵向 Thread 线程视图、仅末端待阅、一键审批卡片）；
- 接入外部消息通道（微信/QQ）并完成 `lib/bootstrap.ts` 插件入口装配，清理全部旧版残留源码。

### 阶段 4：首个 ACP Executor 驱动
- 基于 [acp-dsh-executor.md](research/acp-dsh-executor.md) 在 `lib/executor/acp/` 实现 ACP v1 stdio Client + `AcpDriver`（优先 OpenCode 或 Gemini CLI），打通端到端派单、流式观测、审批 `allow_once / reject` 桥接与崩溃结算。
