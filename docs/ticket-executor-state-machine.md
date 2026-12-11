# Ticket × Executor 联动状态机设计规范

> **定位**：沉淀当前已对齐的 Ticket 子系统状态机、Executor 会话状态机、双状态机事件联动契约、外部介入路径（Chat 事件插入 / 用户无侵入直连目标会话）及系统异常终止与零定时器对账闭环。
> **依据**：遵循根目录 [DESIGN.md](../DESIGN.md) 的 5 条核心原则与 [AGENTS.md](../AGENTS.md) 的工程红线（全 TypeScript、零定时器、靠机制不靠看门狗）；已与 [案例 01](cases/01-takeover-workspaces.md)、[案例 02](cases/02-dispatch-single-task.md) 完全对齐，待全部场景案例收口后统一回写 [architecture.md](architecture.md)。
> **可视化参考**：`.archify/architecture-ticket-executor-sm-20261211-225348/ticket-executor-sm.html`

---

## 1. 设计总则与核心不变量

1. **Ticket 状态是唯一事实源（`state.sqlite`）**：所有状态转移与审计记录（`attempts[]`、`lastObservedSeq`、`resolution`）均经同步事务落盘；Ticket 子系统内部封装双锁（`withTicketLock` → `withExecutorLock`），对业务侧透明。
2. **Resolve 阶段对库 0 影响 + Batch 同步落库**：预解析、Gate & Phase A、同步单 `resolveExecutor` 全程只读，对数据库与硬盘零副作用；通过后统一经 `storage.commitTicketBatch({ newTopics?, tickets?, topicProposals? })` 单事务落库。
3. **无侵入标准会话 + 队列直派（不强检 `idle`）**：
   - 执行者状态 `idle / busy` **仅作为 Phase B 多候选选人参考**；单候选、显式指定执行者或 `reopen` 复用原会话时，即便 `busy` 也不改变派发决策；
   - 派发不再强检目标会话是否空闲，由 Ticket 子系统分配 `dispatchMessageId` 直接以 `queue` 模式投递并置 `dispatched`，待会话正式领取消息后再切 `working`。
4. **严禁 Ria 内任何定时器**：不设 `setTimeout / setInterval` 轮询或超时兜底；所有状态推进依赖事件驱动、DSH 原生超时与 `AbortSignal`、异常瞬时回补（`replaySince`）以及启动期一次性确定性对账（`reconcileOnBoot`）。
5. **终态分层**：
   - **`done`** 为**唯一严格不可变硬终态**；
   - **`failed` / `cancelled`** 为**软终态**（默认已完结闭环，满足「有始有终」；在未被任何已生效 `follows` 指向的护栏下，支持显式 `reopen` 回到 `open`）。
6. **正交边分离**：`dependsOn: string[]` 仅表达纯调度等待（与 Topic / Follow / 已阅无关）；`plannedFollows` → 执行期 `follows: string[]` 为唯一语义拓扑边（支持线性、分叉、汇合），仅在真正进入执行时原子生效。

---

## 2. Ticket 子系统状态机

### 2.1 状态集合（6 个持久化状态 + 1 个瞬态裁决步骤）

| 状态 | 性质 | 关键附带字段 / 语义 |
|---|---|---|
| **`open`** | 初始 / 就绪 / 等依赖 | `waitingOn: null \| 'dependency'`。存在未完成 `dependsOn` 时停在等待依赖（纯调度）；依赖全 `done` 或无依赖时即就绪，直接进入队列直派。自动重试与 `reopen` 均回到本态。 |
| **`dispatched`** | 消息已发 · 排队待领 | 记录 `executorId`、`dispatchMessageId`、`attemptNo`。消息已进入 DSH 会话收件箱（`next-turn`）或 ACP Driver 内部有序队列，等待会话领取。 |
| **`working`** | 会话已领取 · 执行中 | 监听到 `dispatchMessageId` 正式被会话领取（绑定 `turn` 与 `baseSeq`）后切入。按 `executorId` 严格 FIFO 消费 `ExecutorEvent` 并推进 `lastObservedSeq`，支持 `steer` 追加提示。 |
| **`blocked`** | 非终态挂起（可恢复 / 可收口） | `waitingOn: 'approval' \| 'question' \| 'user' \| 'environment'`，`blockerReason`：<br>① **交互挂起**（`approval` / `question`）：经 `LiveDecisionSlot` 多端竞速，决策后回到 `working` 继续本轮；<br>② **卡点挂起**（`user` / `environment`）：反问、中止、入队失效、静默异常、重启中断、上游异常/异步选人 `ask`、Verdict 故障等，可用户补充后回 `open` 重派，或由 Follow 新单开跑时原子收口。 |
| **`done`** | **严格不可变硬终态** | 写入 `resolution`、`finishedAt`，若为 Topic 末端则 `reviewedAt = null`（待阅），唤醒下游 `dependsOn`，按 `autoArchive`（`on_done` / `on_terminal`）归档一次性会话。后续返工/二期一律开 Follow 新单。 |
| **`failed`** | **软终态（可闭环、可恢复）** | 写入 `resolution` 与失败原因并记入 `attempts[]`。保留失败现场供 Follow 承接；在**未被任何已生效 `follows` 指向**的护栏下支持用户显式 `reopen` 回 `open`。 |
| **`cancelled`** | **软终态（可闭环、可恢复）** | 用户主动取消、入队消息被清空取消、或被 Follow 换方案收口原 `blocked` 单进入；同步清遗留审批。**未被任何已生效 `follows` 指向**时支持显式 `reopen` 回 `open`（被 Follow 收口者已带 `follows` 指向，天然禁止复活）。 |

> 注：`TurnVerdict` 为收到 `turn_end` 后的瞬态结算步骤（无独立持久化滞留态）；若其 LLM 调用故障，Fail-closed 确定性落入 `blocked(waitingOn='user', reason='verdict_unavailable')`，绝不滞留 `working`。

### 2.2 状态转移总表

| 当前状态 | 触发事件 / 动作 | 目标状态 | 关键副作用与护栏 |
|---|---|---|---|
| *(建单)* | `commitTicketBatch` | `open` | 有未完 `dependsOn` 则 `waitingOn='dependency'`，否则就绪 |
| `open (等依赖)` | 所有 `dependsOn` 达成 `done` | `open (就绪)` | 唤醒后跑纯函数 `resolveExecutor`；若遇分歧转 `blocked(user, 'choose_executor')` |
| `open (等依赖)` | 任一 `dependsOn` 变 `failed / cancelled / blocked` | `open (告警)` / `blocked` | 不硬跑，发出依赖告警等待解卡、解除依赖或上游 `reopen` |
| `open (就绪)` | Ticket 子系统 `queue` 直派（不检 `idle`） | `dispatched` | 写 `dispatchMessageId`、`executorId`；同步触发执行期原子 Follow（见 §5）；若投递同步硬拒且无重试机会则转 `failed` |
| `dispatched` | 监听到 `dispatchMessageId` 被会话正式领取 | `working` | 绑定 `turn` 与 `baseSeq`，开始 FIFO 观测事件流 |
| `dispatched` | 投递瞬态失败（`autoRetryCount < 1`） | `open` | 记入 `attempts[]`，`autoRetryCount += 1`，零定时器立刻重派 |
| `dispatched` | 投递硬拒 / 自动重试已耗尽 | `failed` | 记入 `attempts[]` 与 `resolution` |
| `dispatched` | `agent/inbox/discarded`（未领取即被清队）/ 会话归档 / 启动对账丢失 | `blocked` / `cancelled` | 若源自用户明确取消走 `cancelled`，否则转 `blocked(environment)` 并通知 Chat |
| `working` | Chat `steer` 追加提示 | `working` | 经 DSH `next-step` 注入（ACP 降级提示），不中断当前 `turn` |
| `working` | 需人工拍板的审批 / 阻塞提问 | `blocked (交互)` | 挂入 `LiveDecisionSlot` 多端竞速（低风险已由轻量 LLM `allow_once` 放行，不进此态） |
| `blocked (交互)` | 批复 / 拒绝 / 带超时提问转 `continued` | `working` | 审批被拒不提前锁死，继续观测本轮直到 `turn_end`；重启致审批失效转 `blocked(environment)` |
| `working` | `turn_end(aborted)`（用户直接中止 Turn） | `blocked (user)` | `reason='turn_aborted'`，通知 Chat，绝不擅自重启 |
| `working` | `status_anomaly` / 会话归档 / ACP 崩溃 / 重启真中断 | `blocked (environment)` | 先事件驱动 `replaySince` 回补：有漏收 `turn_end` 则补结算，确实中断则转 `blocked` |
| `working` | `turn_end(error)` 且属明确瞬态错（网络/429/5xx）且 `autoRetryCount < 1` | `open` | 零定时器自动重试 1 次：记入 `attempts[]`，`autoRetryCount += 1`，立即回 `open` 重派 |
| `working` | `turn_end` → `TurnVerdict` 裁决 | `done` / `blocked` / `failed` | 单事务落 `resolution`、`attempts[]`、更新 `executor.tags`、可选追加 Topic 提案；LLM 故障 Fail-closed 落 `blocked(user, 'verdict_unavailable')`；事务后按 `autoArchive` 归档一次性会话 |
| `blocked` | 用户补充说明 / 恢复重派 | `open` | 注入补充说明，优先复用原存活 Executor（策略同 `reopen`） |
| `blocked` | 后继 Follow 新单真正开跑（执行期原子 Follow） | `done` / `cancelled` | 采纳既有产出推进 → `done (accepted_by_follow)`；换方案放弃旧卡点 → `cancelled (superseded_by_follow)`；同步清遗留审批并置 `reviewedBy='auto_thread'` |
| `open / dispatched / working / blocked` | 用户显式取消 | `cancelled` | 撤回排队消息或中止活跃 Turn，清遗留审批，按 `autoArchive='on_terminal'` 归档 |
| `failed / cancelled` | 用户显式 `reopen`（**护栏：未被已生效 `follows` 指向**） | `open` | 保留历史 `attempts[]`，清当前 `resolution` 与 `reviewedAt`，可附 `retryNote`；有未完 `dependsOn` 回等待依赖，否则就绪直派；**默认优先复用原存活 Executor**（已归档/失联/非 `dispatch`/用户要求换人时解绑重走 Phase B） |

---

## 3. Executor 会话状态机（无侵入标准会话：DSH / ACP 对称）

Ria 不篡改任何标准工作会话的系统提示词、工具或配置，仅通过 `ExecutorDriver` 观测和映射其真实生命周期：

| Executor 状态 | DSH 标准会话对应事实 | ACP v1 Agent 对应事实 | 对 Ticket 状态机的驱动语义 |
|---|---|---|---|
| **`idle`** | Agent 无活跃 Turn 且收件箱空 | 无在途 `session/prompt` 且内部队列空 | 仅作为 Phase B 多候选时的选人参考；不阻止 `queue` 投递 |
| **`inbox queued`** | `prompt({ mode: 'queue' })` 已入 `next-turn` 收件箱 | `AcpDriver` 内部有序待发队列 | 对应 Ticket **`dispatched`**；若条目被清空/覆盖触发 `agent/inbox/discarded` → 通知 Ticket 收口 |
| **`running`** | `agent/inbox/claimed` + `turn/start` + `user/message` 落盘，处于 step/tool 循环 | Driver 发出 `session/prompt` 并在途消费 `session/update` | 领取指定 `dispatchMessageId` 严格驱动 Ticket **`dispatched → working`**；支持执行期 `steer`（DSH `next-step`） |
| **`wait_approval`** | `approval/request` 或 `user-questions/request` waterfall 挂起 | `session/request_permission` 挂起 | 低风险由轻量 LLM `allow_once` 直接放行；需人工拍板时经 `LiveDecisionSlot` 桥接至 Ticket **`blocked(交互)`**；决策或带超时提问转 `continued` 后回 `running` |
| **`archived / lost`** | `workspace/session-archived`、`session/disposed`、重启致进程中断 | 子进程 `exit / error / stdout close` 或显式 `close` | 正常 `autoArchive` 发生在 Ticket 终态落盘后；非预期归档/崩溃立即发出 `closed / status_anomaly`，由 Ticket 立即事件驱动 `replaySince` 对账并转 `blocked(environment)` |

### 3.1 双状态机核心联动流（ASCII 速览）

```text
           [Chat 事件插入] (steer / 取消 / 代批 / reopen / Follow)
                  │
                  ▼
  ┌─────────── Ticket 子系统状态机（state.sqlite 唯一事实源） ───────────┐
  │                                                                      │
  │   open ──(queue直派,不检idle)──▶ dispatched ──(收到领取)──▶ working   │
  │    ▲  ▲                                                       │  ▲   │
  │    │  └──── 瞬态错自动重试≤1 / reopen(无Follow) ◄──── failed  │  │   │
  │    │  └──── reopen(无Follow) ◄──────────────────── cancelled  │  │   │
  │    │  └──── 补充重派 ◄────────── blocked ◄──(审批/中止/异常)──┘  │   │
  │    │                              │  ▲         (已决/continued)──┘   │
  │    │                 (Follow收口) ▼  │                               │
  │    │                   done / cancelled   ◄── TurnVerdict ◄─turn_end │
  └────┼──────────────────┬───────────▲──────────────▲───────────────────┘
       │                  │ queue投递 │ 领取+事件流  │ LiveDecisionSlot / 对账
       │                  ▼           │              │
  ┌────┴─────── Executor 会话状态机（无侵入 DSH / ACP） ─────────────────┐
  │  idle ──▶ inbox queued ──▶ running ⇄ wait_approval     archived/lost │
  │   ▲                          │                             ▲         │
  │   └──── turn_end(回空闲) ────┘                             │         │
  └──────────────────────────────▲─────────────────────────────┴─────────┘
                                 │                             ▲
                       [用户直接介入目标会话]           [系统异常终止]
                   (原生UI抢批 / 中止 / 插话 / 归档)  (重启/崩溃/静默掉idle)
```

---

## 4. 三类外部插入与异常终止处理矩阵

| 类别 | 具体场景 | 底层信号 / 检测机制 | 确定性收口行为（零定时器） |
|---|---|---|---|
| **Chat 异步事件插入** | 执行中追加提示（`steer`） | `ria_chat_steer` → Gate 核验 | 经 `driver.steer()` 注入 `next-step`（保持 `working` 不中断 Turn） |
| **Chat 异步事件插入** | 远程审批 / 回答提问 | `ria_chat_approval_decide` / `ria_chat_answer` | 进入 `LiveDecisionSlot.trySettle()` 同步 CAS；胜出后 `downstreamAbort.abort()` 撤回目标会话原生 UI 弹窗，工单回 `working` |
| **Chat 异步事件插入** | 取消未终态单 | `ria_chat_ticket_action(cancel)` | `open` 直接取消；`dispatched` 尝试从收件箱移除；`working` 取消活跃 Turn；终落 `cancelled` |
| **Chat 异步事件插入** | 恢复 `failed / cancelled` 原单 | `ria_chat_ticket_action(reopen)` | 校验未被任何已生效 `follows` 指向 → 回 `open`，保留 `attempts[]`，默认优先复用原存活 Executor |
| **Chat 异步事件插入** | 下达 Follow 新单 | `ria_chat_request` | 建单期不改老单；新单真正开跑时触发执行期原子 Follow：老单自动置已阅，老 `blocked` 单原子收口为 `done` 或 `cancelled` |
| **用户直接介入目标会话** | 在目标会话原生 Web UI 抢先点审批/问答 | `LiveDecisionSlot` 同步 CAS | 原生 UI 胜出锁定 `winner='native_ui'`，撤回 Chat/看板待批卡片；Chat 迟到调用返回 `already_decided` |
| **用户直接介入目标会话** | 在目标会话主动中止正在跑的 Turn | `turn_end(stopReason='aborted')` | 确定性收口为 `blocked(waitingOn='user', reason='turn_aborted')` 并回报 Chat，绝不擅自重启覆盖用户操作 |
| **用户直接介入目标会话** | 直接在目标会话发消息 / 清空收件箱 / 手工归档 | `agent/inbox/discarded` / `workspace/session-archived` / `user/message` | 未领取即被清队或会话被归档 → 立即感知并转 `blocked(environment)` 通知 Chat；用户自己发新消息不误绑到旧工单 |
| **系统异常终止** | 会话静默掉回 `idle / error` 且未发 `turn_end` | `agent/status` 变化 → `status_anomaly` | 立刻事件驱动执行一次 `replaySince(lastObservedSeq)`：日志已有 `turn_end` 则补结算，确实异常中断则转 `blocked(environment)` |
| **系统异常终止** | `dsh web` 进程重启 | 启动期 `reconcileOnBoot`（非定时轮询） | 按 `lastObservedSeq` 与收件箱对账所有 `dispatched / working / blocked(approval)` 工单：已落 `turn_end` 补结算；仍合法在队保持 `dispatched`；真中断或审批丢失转 `blocked(environment)`；跨重启 `continued` 问答仍走 `ctx.userQuestions.answer` 承接 |
| **系统异常终止** | ACP 子进程崩溃 / 管道关闭 | 子进程 `exit / error / stdout close` → `closed` | 若属无副作用瞬态崩溃且 `autoRetryCount < 1` 可自动重试 1 次，否则转 `blocked(environment)` 或 `failed` |
| **系统异常终止** | `TurnVerdict` LLM 超时 / 报错 / 非法 JSON | `TurnVerdict` 异常捕获 | **Fail-closed**：确定性转 `blocked(waitingOn='user', reason='verdict_unavailable')` 并附上 Executor 末轮原文，绝不滞留 `working` |

---

## 5. 瞬态自动重试、原单恢复与执行期 Follow 交互约束

1. **自动重试边界（至多 1 次，零定时器）**：
   - 仅限明确瞬态错误：`dispatched` 投递瞬态失败、网络/API 429·5xx 导致的 `turn_end(error)`、未产生不可逆副作用的 ACP 进程意外退出；
   - **禁止自动重试**：用户中止（`aborted`）、审批拒绝、业务验收失败、执行者文本反问、写操作中途报错；
   - 每次执行独立记录一条 `AttemptRecord = { attemptNo, executorId, dispatchMessageId, turn?, startedAt, finishedAt?, outcome, error?, summary? }`，确保重试与恢复全过程可审计。
2. **执行期原子 Follow（真正开跑即 `open → dispatched` 时触发）**：
   - 在单次 `RiaStorage.transaction()` 内：`plannedFollows` 转正为 `follows` → 所有被 follow 上游（无论 `done / failed / cancelled / blocked`）置 `reviewedBy='auto_thread'`（分叉互不误伤兄弟叶节点）→ 仅 `blocked` 上游同步收口为 `done` 或 `cancelled` 并清遗留审批 → 现采上游最新结论/末轮回复注入 `TaskBrief.followsContext`；
   - 一旦某张 `failed / cancelled` 工单已被任何后继单的已生效 `follows` 指向，其 `reopen` 能力即自动关闭（防止时间线撕裂）。
3. **一次性会话自动归档（`autoArchive`）与 `reopen` 协同**：
   - `autoArchive: 'none' | 'on_done' | 'on_terminal'` 均严格在工单 `resolution` 事务提交**之后**执行（重启漏归档由 `reconcileOnBoot` 补齐）；
   - 内部一次性只读 Inspector 摸底单使用 `autoArchive = 'on_terminal'`；普通业务规则（如 code review 一次性会话）推荐 `autoArchive = 'on_done'`，失败或取消时先保留现场会话以支持策略 1 原单恢复复用。
