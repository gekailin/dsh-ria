# Ticket × Executor 联动状态机设计规范

> **定位**：沉淀最终收口后的 Ticket 子系统状态机、Executor 会话状态机（DSH / ACP 对称）、极简 `pendingMessageIds` 单调匹配协议（驱动层封装传输差异）、SQLite 持久化同执行者排队（与业务 `dependsOn` 彻底解耦）、用户直发任务自动建单（`origin='observed'` 轻量实时建单 + `turn_end` 事后归因）、双锁零 LLM 持锁边界与零定时器异常对账闭环。
> **依据**：遵循根目录 [DESIGN.md](../DESIGN.md) 的 5 条核心原则与 [AGENTS.md](../AGENTS.md) 的工程红线（全 TypeScript、零定时器、靠机制不靠看门狗）；已与 [案例 01–10](cases/README.md) 全部对齐，与 [architecture.md](architecture.md) 同步定稿。
> **可视化参考**：`.archify/architecture-ticket-executor-sm-20261212-225937/ticket-executor-sm.html`

---

## 1. 设计总则与核心不变量

1. **Ticket 状态是唯一事实源（`state.sqlite`）**：所有状态转移与审计记录（`attempts[]`、`lastObservedSeq`、`resolution`）经同步事务落盘；全子系统坚持单向双锁 **`withTicketLock(ticketId)` → `withExecutorLock(executorId)`**，且**两把锁内严禁任何 LLM 调用（毫秒级快锁）**。
2. **Resolve 阶段对库 0 影响 + 统一 Batch 落库**：预解析、Gate & Phase A、同步单 `resolveExecutor` 全程只读、对库 0 写入；通过后统一经 `storage.commitTicketBatch({ newTopics?, topicTitleUpdates?, tickets?, ticketActions? })` 单事务落库（Topic 标题由 Phase A / `TurnVerdict` / Gate 在既有 LLM 调用中顺带返回，零额外异步重算）。
3. **无侵入标准会话 + `dependsOn` 纯业务化 + SQLite 持久化同执行者排队**：
   - `idle / busy` **仅作 Phase B 多候选选人参考**；单候选、显式指定执行者或 `reopen` 复用原会话时，即使 `busy` 也不改变派发决策；
   - **`dependsOn` 100% 回归纯粹的业务/用户依赖**（系统永不往 `dependsOn` 塞内部排队边）；
   - **同执行者排队直接利用 `tickets` 表（`status='open' AND executor_id=E ORDER BY created_at ASC`）**：目标 Executor `E` 已有活跃单（`dispatched / working`）时，新单记 `executorId = E` 稳态留 `open`，任意时刻 `E` 物理在途**至多 1 张活跃单**；用户改派其他执行者时直接更新 `executorId` 零残留；
   - 若 `E` 当前无活跃单（哪怕此刻正运行人类手发回合），**不检查 `idle`**，直接以 `queue` 模式投递上物理线，**先投递成功再同事务落 `dispatched` + 执行期 Follow**。
4. **执行者侧极简 `pendingMessageIds` 单调匹配（驱动层封装传输差异，彻底不依赖 `turn` 编号）**：
   - DSH `dispatched` 期 `steer` 排队发送与 ACP 无 `midTurnSteer` 的回合后追跑均下沉在 `ExecutorDriver` 内部；
   - Ticket 核心只维护 `pendingMessageIds: string[]`：收到 `claimed / user/message(id) / discarded(id)` 即按 `seq` 单调移除；`turn_end` 到达时若 `pendingMessageIds` 非空（且非 `aborted`）则暂缓结算保持 `working` 直至清空；且因同执行者物理单票在途，后续单绝不会与 `steer` 合批串台，DSH 与 ACP 100% 对称。
5. **审批 / 提问留驻 `working`，`blocked` 100% 纯粹**：审批与阻塞提问挂起期间工单始终保持 `working`（仅附轻量投影 `pendingInteraction`），砍掉 `working ⇄ blocked` 往返环；凡是 `blocked` 必不占任何活跃 Turn。
6. **严禁 Ria 内任何定时器**：不设 `setTimeout / setInterval`；全靠事件驱动、DSH 原生超时与 `AbortSignal`、异常即时 `replaySince` 回补与启动期 `reconcileOnBoot` 一次性对账。
7. **终态分层与 Follow 收口纯化**：
   - 语义拓扑收敛为单字段 **`follows: string[]` + `followAppliedAt: number | null`**（未执行前可修改并画虚线预览；派发成功同事务置 `followAppliedAt = now` 即冻结生效）；
   - **`done`** 是**唯一严格不可变硬终态**，且**仅代表真正通过验收**（Follow 收口旧 `blocked` 单一律统一转 `cancelled(superseded_by_follow)`，绝不伪造 `done` 误唤醒下游或误触发归档）；
   - **`failed` / `cancelled`** 为**软终态**（默认已闭环；在**未被任何已生效 `follows`（`followAppliedAt != null`）指向**的护栏下，支持显式 `reopen → open`，优先复用原存活 Executor）。

---

## 2. Ticket 子系统状态机（极简 6 状态）

### 2.1 状态集合

| 状态 | 性质 | 关键附带字段与语义 |
|---|---|---|
| **`open`** | 初始 / 就绪 / 等依赖 / 等执行者槽 | **无冗余子态，不存 `waitingOn='dependency'`**：有未完成业务 `dependsOn` 或已指定 `executorId = E` 且 `E` 正忙时均稳态留在 `open`（FIFO 顺序由 `createdAt` 决定，不污染 `dependsOn`）；一旦任一直接 `dependsOn` 上游进入 `failed / cancelled`，自动转入 `blocked(waitingOn='user')` 等用户决策（间接下游保持 `open` 防刷屏；该上游 `reopen` 脱离异常终态时自动退回 `open`）。自动重试与 `reopen` 均回到本态。 |
| **`dispatched`** | 消息已入队 · 待会话领取 | **仅在投递同步成功后进入**，记录 `executorId`、`dispatchMessageId`、`attemptNo`、`pendingMessageIds: [M_d]`（投递硬拒直接 `open → failed`，不进 `dispatched`）。此时消息已在 DSH 收件箱等待领取（或 ACP 刚发起前夕），只等单调匹配推进至 `working`。 |
| **`working`** | 会话已领取 · 执行中 | 单调匹配到 `dispatchMessageId`（或用户直发 `origin='observed'` 建单绑定 `msgId`）后切入。维护极简 `pendingMessageIds: string[]`（待匹配的 `steer` 消息 ID）以及轻量交互投影 `pendingInteraction: { kind: 'approval' \| 'question', requestId, summary, continued? } \| null`（审批/提问期间不切出 `working`）。 |
| **`blocked`** | 非终态卡点（必不占活跃 Turn） | `waitingOn: 'user' \| 'environment'`，`blockerReason`。涵盖：用户显式暂停（`user_paused`，含紧急全停，保留现场与下游 `open` 不炸红点、不触发 `autoArchive`）、直接依赖进入 `failed / cancelled`（`dependency_failed / dependency_cancelled`）、同执行者前单运行中异常中断/暂停（`executor_interrupted`）、异步唤醒 Phase B 选人分歧、未领消息被清队/会话归档、用户中止 Turn、执行者反问、静默异常、重启中断、TurnVerdict LLM 故障（Fail-closed）。可由用户 `update` 补充/改挂或上游 `reopen` 自动退回 `open`、由后续 Follow 开跑收口为 `cancelled`、或由用户直连原生会话跑完触发事后归因结案。 |
| **`done`** | **唯一严格不可变硬终态** | 仅由 `TurnVerdict` 或事后归因确认通过验收进入：落盘 `resolution`、`finishedAt`，若为 Topic 末端则 `reviewedAt = null`（待阅），唤醒下游 `dependsOn` 与同 Executor 排队单，按 `autoArchive`（`on_done` / `on_terminal`）归档一次性会话。返工/二期一律开 Follow 新单。 |
| **`failed`** | **软终态（可闭环、可恢复）** | 投递硬败、瞬态自动重试 1 次仍失败、或 `TurnVerdict` / 事后归因判业务失败进入。保留完整 `attempts[]`；未被已生效 `follows` 指向时支持显式 `reopen → open`（优先复用原存活 Executor），且最近 1 张未 Follow `failed` 单参与事后归因。 |
| **`cancelled`** | **软终态（可闭环、可恢复）** | 用户显式取消、或被后续 Follow 单开跑原子收口原 `blocked` 单（`superseded_by_follow`）进入；清遗留审批并按 `autoArchive='on_terminal'` 归档。未被已生效 `follows` 指向时支持显式 `reopen → open`（已被 Follow 收口者自带指向，天然禁止复活）。 |

### 2.2 状态转移总表

| 当前状态 | 触发事件 / 动作 | 目标状态 | 关键副作用与护栏 |
|---|---|---|---|
| *(Ria 建单)* | `commitTicketBatch` | `open` | 有未完 `dependsOn` 稳态留 `open`；全完成即进入派发判定 |
| *(用户直发)* | 非 Ria `user/message(msgId)` 经轻量实时分类判 `new_task` | `working` | 建 `origin='observed'` 单并直绑 `msgId` 进 `working`（详见 §5）；分类器只看单条用户消息，与 `turn_end` 经 `observedPending` 槽无缝衔接 |
| `open` | `dependsOn` 全部 `done` → 选定执行者 `E` 已有活跃单 | `open` | 记 `executorId = E` 稳态留 `open`（SQLite 按 `createdAt` 自然 FIFO 排队，**绝不写入 `dependsOn`**；改派他人零残留） |
| `open` | 选定执行者 `E` 无活跃单 → 先 `queue` 投递**成功** | `dispatched` | 投递成功后同一次同步事务落 `dispatched` + 执行期原子 Follow（见 §7）；投递失败对上游零污染 |
| `open` | 投递瞬态失败（`autoRetryCount < 1`） | `open` | 记 `attempts[]`，`autoRetryCount += 1`，零定时器立即重试 1 次 |
| `open` | 投递硬拒 / 自动重试已耗尽 | `failed` | 不进入 `dispatched`，直接落 `failed` 与 `resolution` |
| `open` | 异步唤醒 Phase B `resolveExecutor` 返回 `ask` | `blocked` | `waitingOn='user', reason='choose_executor'`，通知 Chat |
| `open` | 任一直接 `dependsOn` 上游进入 `failed` 或 `cancelled` | `blocked` | `waitingOn='user', reason='dependency_failed' \| 'dependency_cancelled'`，走标准工单通知等用户决策；间接下游保持 `open` |
| `open` | 所排 Executor `E` 上在跑 Ria 单落 `failed / cancelled / blocked(turn_aborted)` | `blocked` | `E` 上排队的下一张 `open` 单转 `blocked(waitingOn='user', reason='executor_interrupted')` 防顶着脏现场或人类接手冲入；用户可恢复、取消或改派他人 |
| `dispatched` | 单调匹配到 `dispatchMessageId`（`claimed / user/message`） | `working` | 标记 `dispatch` 已匹配，记起始 `seq` |
| `dispatched` | `inbox_discarded(dispatchMessageId)` / 会话归档 / 启动对账丢失 | `blocked` | `waitingOn='environment'`，通知 Chat（若为用户显式取消工单则走 `cancelled`） |
| `working` | 触发需人审的审批 / 阻塞提问（`LiveDecisionSlot`） | `working` | 挂起 `pendingInteraction` 通知 Chat/看板多端竞速，**不切 `blocked`**；批复、拒绝或带超时提问转 `continued` 后清除投影继续观测本轮 |
| `working` | Chat `steer(M_s)` 追加提示（经 `ria_chat_tickets(actions: [steer])`） | `working` | 将 `M_s` 加入 `pendingMessageIds` 并交 `driver.steer()`（DSH 立即发 `steer`，ACP 驱动层内部追跑） |
| `working` | `turn_end` 到达，但 `pendingMessageIds` 非空（非 `aborted`） | `working` | **暂缓 `TurnVerdict` 不结单**，等待已入队的 `steer` 匹配并完成新轮 `turn_end` |
| `working` | `turn_end(aborted)`（用户直接中止 Turn） | `blocked` | `waitingOn='user', reason='turn_aborted'`，立即释放 `E` 活跃槽，绝不擅自重启 |
| `working` | `status_anomaly` / 会话归档 / ACP 崩溃 / 重启真中断 | `blocked` | 先事件驱动 `replaySince` 回补：有漏收 `turn_end` 补结算，真中断则转 `blocked(environment)` |
| `working` | `turn_end(error)` 属明确瞬态错（网络/429/5xx）且 `autoRetryCount < 1` | `open` | 零定时器自动重试 1 次：记 `attempts[]`，`autoRetryCount += 1`，立即回 `open` 重派 |
| `working` | `turn_end` 且 `pendingMessageIds` 为空 → 锁外 `TurnVerdict` | `done` / `blocked` / `failed` | `executorLock` 在冻结快照时即释放；LLM 返回后仅拿 `ticketLock` 复核版本落库 `resolution`、`attempts[]`、可选顺带更新 `topic.title`（无每轮 `executorTagPatch` 抖动）；LLM 故障 Fail-closed 落 `blocked(user, 'verdict_unavailable')`；事务提交后触发 `wakeDependents` + `wakeExecutorQueue(E)` 并按 `autoArchive` 归档 |
| `blocked` | 用户 `update` 补充/改挂、恢复重派，或原失败/取消依赖经 `reopen` 脱离异常终态 | `open` | 若为恢复执行优先复用原存活 Executor（策略同 `reopen`）；依赖已全 `done` 则顺势唤醒 |
| `blocked` | 用户直连原生会话回复该卡点（实时分类判 `resume_existing`） | `working` | 绑定该条 `user/message(msgId)` 恢复执行（详见 §5） |
| `blocked` | 后继 Follow 新单真正进入派发（执行期原子 Follow） | `cancelled` | **统一收口为 `cancelled(superseded_by_follow)`**，旧单产出照常经 `followsContext` 注入新单，并置 `reviewedBy='auto_thread'`（绝不伪造 `done`） |
| `blocked` / 最近 1 张未 Follow `failed` | 非 Ria 回合 `turn_end` 触发无侵入事后归因（选项 B） | `done` / `failed` / `blocked` | 归因判定已做完 → `done` 并唤醒下游 `dependsOn`；归因判定明确失败 → `failed`；归因仍未完 → 刷新 `blocked`；无关杂活（`unrelated`）零改动 |
| `open / dispatched / working` | 用户显式暂停 / 紧急全停（`pause`） | `blocked` | `waitingOn='user', blockerReason='user_paused'`：`dispatched` 撤收件箱、`working` 持双锁调 `driver.cancel({ removeMessageIds })` 中止活跃 Turn 并清本单未领 `steer` + 结挂起审批（`reject` 撤弹窗）；**不触发 `autoArchive`**（含一次性只读摸底/反思单）；直接 `dependsOn` 下游稳态留 `open`；`working` 期暂停将同 `E` 就绪排队单转 `blocked(executor_interrupted)`；迟到 `turn_end(aborted)` 幂等忽略 |
| `open / dispatched / working / blocked` | 用户显式取消（`cancel`） | `cancelled` | `dispatched` 撤回排队消息、`working` 持双锁调 `driver.cancel({ removeMessageIds })` 中止活跃 Turn 并清未领 `steer` + 结遗留审批，同步置 `reviewedBy='user'` 并按 `autoArchive='on_terminal'` 归档；直接 `dependsOn` 下游转 `blocked(dependency_cancelled)`；`open/dispatched` 期取消安全 `wakeExecutorQueue(E)`，`working` 期取消将同 `E` 就绪排队单转 `blocked(executor_interrupted)`；迟到 `turn_end(aborted)` 幂等忽略 |
| `failed / cancelled` | 用户显式 `reopen`（**护栏：未被任何已生效 `follows` 指向**） | `open` | 保留历史 `attempts[]`，清当前 `resolution` 与 `reviewedAt`，可附 `retryNote`；**默认优先复用原存活 Executor**（已归档/失联/非 `dispatch`/要求换人时解绑重走 Phase B），因它 `blocked` 的直接下游自动退回 `open` |

---

## 3. Executor 会话状态机与单调 `messageId` 匹配（DSH / ACP 对称）

Ria 不篡改任何标准工作会话的系统提示词、工具或配置；`ExecutorDriver` 统一映射底层会话状态，并在执行者侧以 `seq` 单调推进消息匹配：

| Executor 状态 | DSH 标准会话对应事实 | ACP v1 Agent 对应事实 | 与 Ticket 状态机的联动 |
|---|---|---|---|
| **`idle`** | 无活跃 Turn 且收件箱空 | 无在途 `session/prompt` | 仅作 Phase B 多候选选人参考；无活跃工单时直接接新单 |
| **`inbox queued`** | `prompt({ mode: 'queue' })` 已入 `next-turn` 收件箱 | *(因物理单票在途，ACP 无需跨单队列，仅在驱动层内部缓存本单 `pendingSteers`)* | 对应 Ticket **`dispatched`**；未领取被清空触发 `inbox_discarded` → Ticket 转 `blocked` |
| **`running`** | `agent/inbox/claimed` + `turn/start` + `user/message(id)` 落盘 | Driver 发起 `session/prompt` 并流式消费 `session/update`（驱动层内部串行追跑完本单 `pendingSteers` 再发最终 `turn_end`） | 单调匹配 `dispatchMessageId` 驱动 **`dispatched → working`**；命中 `pendingMessageIds` 逐条移除；最终 `turn_end` 释放活跃槽并唤醒同 `E` 排队下一单 |
| **`wait_approval`** | `approval/request` 或 `user-questions/request` waterfall 挂起 | `session/request_permission` 挂起 | 低风险由轻量 LLM `allow_once` 放行；需人工拍板经 `LiveDecisionSlot` 写入 Ticket `working.pendingInteraction` 多端竞速，决策或 `continued` 后清除投影回 `running` |
| **`archived / lost`** | `workspace/session-archived`、`session/disposed`、重启中断 | 子进程 `exit / error / stdout close` 或显式 `close` | 正常 `autoArchive` 在终态落盘后触发；非预期终止立刻发出 `closed / status_anomaly`，触发 `replaySince` 回补或转 `blocked(environment)` |

### 3.1 极简单调匹配器规则（`pendingMessageIds` + 驱动层封装传输差异）

每个 Executor 仅维护活跃单的 **`dispatchMessageId`** 与 **`pendingMessageIds: string[]`**（彻底移除 `pending_send` 态，传输差异下沉进 `ExecutorDriver`）：

1. **派发入槽**：`open → dispatched` 时设置 `dispatchMessageId = M_d`、`pendingMessageIds = [M_d]`；
2. **`steer` 入槽**：调用 `driver.steer(E, M_s)` 并将 `M_s` 追加到 `pendingMessageIds`：
   - **`DshSessionDriver` 内部封装**：若 `M_d` 尚未被领取（本单仍在 `dispatched`，排在人类回合后面），驱动层直接以 `queue` 模式发入收件箱（或等 `claimed(M_d)` 后转发），避免打断人类回合；若已进入 `working`，立即调用 `agent.steer(M_s)`；
   - **`AcpDriver` 内部封装**：将 `M_s` 记入驱动层 `pendingSteers[]`，当前 `session/prompt` 返回时在驱动内部继续追跑完所有 `pendingSteers[]`，全部完成后才向 Ticket 层发出最终 `turn_end`；
3. **按单调 `seq` 消费事件**：
   - `claimed(id) / user/message(id)` 命中 `M_d` → 从 `pendingMessageIds` 移除 `M_d`，工单 **`dispatched → working`**；
   - `claimed(id) / user/message(id) / discarded(id)` 命中 `M_s` → 从 `pendingMessageIds` 移除 `M_s`；
   - `turn_end` 到达时检查 `pendingMessageIds`：
     - 非空（仍有已发 `steer` 等待新轮回复）且非 `aborted` → **暂缓结算、保持 `working`**；
     - 为空（或 `aborted`）→ **冻结从 `M_d.seq` 到本 `turn_end.seq` 的区间快照、立即释放活跃槽位与 `executorLock`**，转交锁外 `TurnVerdict` 结算。

### 3.2 双状态机核心联动流（ASCII 速览）

```text
   [Chat 事件插入] (steer / 取消 / 代批 / reopen / Follow)
          │
          ▼
  ┌───────── Ticket 子系统状态机（6 稳态 · state.sqlite 唯一事实源） ─────────┐
  │  (同Executor忙→记executorId留open按createdAt排队，不碰dependsOn)            │
  │                                                                            │
  │   open ──(投递成功)──▶ dispatched ──(单调匹配M_d)──▶ working (含审批/steer)│
  │    │ ▲ ▲                  │                           │    │      │        │
  │    │ │ │ (瞬态自动重试≤1) │(清队/归档)                │    │(中止/│(turn_end
  │    │ │ └──────────────────┼───────────────────────────┘    │ 异常)│ 锁外   │
  │    │ │ (无Follow reopen)  ▼                                ▼      │ Verdict)
  │    │ ├─────────── blocked (纯卡点,不占Turn) ◄─────────────────────┼────────┤
  │    │ │              │   │        ▲                                ▼        │
  │    ▼ │              │   │        │(事后归因选项B)           done (唯一硬终态)
  │  failed ◄───────────┼───┼────────┼─────────────────┐                       │
  │    ▲                │   │        │                 │                       │
  │    └────────────────┼───┘  (Follow统一收口)        │                       │
  │  cancelled ◄────────┴──────────────────────────────┘                       │
  └───────┬──────────────────────────▲──────────────────────────▲──────────────┘
          │ queue投递/steer          │ 单调seq匹配/事件流       │ 实时分类/事后归因
          ▼                          │                          │
  ┌───────┴──── Executor 会话状态机（无侵入 DSH / ACP 对称） ──────────────────┐
  │  idle ──▶ inbox queued ──▶ running ⇄ wait_approval        archived / lost  │
  │   ▲                          │                                   ▲         │
  │   └──── turn_end(回空闲) ────┘                                   │         │
  └──────────────────────────────▲───────────────────────────────────┴─────────┘
                                 │                                   ▲
                       [用户直接介入目标会话]                 [系统异常终止]
                (直发新任务/抢批/中止/插临时活/续跑)        (重启/崩溃/静默掉idle)
```

---

## 4. 双锁与并发边界（严格零 LLM 持锁）

保留单向双锁 **`withTicketLock(ticketId)` → `withExecutorLock(executorId)`**，解决 Chat 并发操作与 Executor 入站事件同时改写同一张工单的冲突，并将持锁时间压缩到毫秒级：

| 临界区 | 持锁方式 | 内部允许的操作 | 持锁时长 |
|---|---|---|---|
| **派发 / `steer` / 取消 / 归档** | `ticketLock(T)` → `executorLock(E)` | 复核工单状态、检查 `E` 活跃槽（忙则记 `executorId=E` 留 `open`）、宿主短 RPC（`prompt / steer / cancel / archive`）、同步 SQLite 写入 | 毫秒级（**0 LLM**） |
| **Executor 入站事件消费**（`claimed / user/message / turn_end / discarded / status_anomaly / closed`） | 仅 `executorLock(E)`（严禁反向嵌套 `ticketLock`） | 按单调 `seq` 推进 `lastObservedSeq` 与 `pendingMessageIds`；`turn_end` 完结时冻结区间快照、标记本尝试进入待结算并立即释放 `E` 活跃槽 | 毫秒级（**0 LLM**） |
| **`TurnVerdict` / 实时分类 / 事后归因 LLM** | **无锁** | 对冻结快照异步调用无会话 LLM | 秒级（绝不堵 `E` 上任何事件或审批） |
| **结算结论 / 归因落库 & `reopen` / `Follow` 收口** | 仅 `ticketLock(T)` | 复核工单当前状态与版本号（防并发 `cancel` 覆写），同步事务落 `done / blocked / failed` 与可选顺带更新 `topic.title`；随后触发 `wakeDependents` + `wakeExecutorQueue(E)`（按需另进 `ticketLock → executorLock` 派发或 `autoArchive`） | 毫秒级（**0 LLM**） |

---

## 5. 用户直发任务自动建单（`origin='observed'`，原 `noWorkOrder`）与无侵入事后归因

保留**「从非 Ria `user/message` 即刻开始建单」**的产品体验，同时用 **3 条极简规则**把实现复杂度压到最低（零切片竞态、极少废调 LLM）：

### 5.1 简化后的实时监听建单（`user/message` 阶段）
1. **极薄规则预过滤（零 LLM 过滤纯噪声）**：已纳管会话 `E`（`dispatch` / `observe` 通用）收到非 Ria `user/message(msgId, seq)` 且 `E` 当前无活跃单时，仅跳过极短确认词/纯标点（如「好」「ok」「继续」「谢谢」，直接留给 §5.2 事后归因兜底），其余进入轻量分类。
2. **内存中单一 `observedPending` 槽位（消除分类与 `turn_end` 并发切片竞态）**：
   - 收到非 Ria `user/message(msgId, seq)` 时，在 `executorLock(E)` 内先登记 `observedPending = { msgId, startSeq: seq, endedSnapshot: null }`，然后**锁外**调 1 次快速轻量分类 LLM（`resume_existing(ticketId) | new_task(goal, topicTitle) | ignore`）；
   - 若在分类返回前该回合已经到达 `turn_end`：`onExecutorEvent` 在 `executorLock(E)` 内发现 `observedPending != null`，直接把本次 `turn_end` 冻结快照存入 `observedPending.endedSnapshot` 暂不触发事后归因，等分类返回后一次收口——**彻底消灭手工回扫日志算 `[msgId.seq, turn_end.seq]` 的复杂分支，也绝不和 §5.2 重叠跑两次 LLM**；
   - 分类返回后拿毫秒级锁一次性收口：
     - 判 **`ignore`** → 释放 `observedPending`；若 `endedSnapshot != null` 且 `E` 上有候选老单，再交 §5.2 跑一次事后归因（否则 O(1) 结束）；
     - 判 **`new_task` / `resume_existing`** → 建 `origin='observed'` 单（或恢复命中的 `blocked` 老单）切入 `working` 并通知 Chat；若 `endedSnapshot == null`（仍在跑），后续审批/`steer`/中止/`TurnVerdict` **100% 复用主流程**；若 `endedSnapshot != null`（分类期间已跑完），直接拿这份现成的 `endedSnapshot` 交给标准 `TurnVerdict` 结算即可。

### 5.2 无侵入事后归因（`turn_end` 兜底，选项 B）
- **触发条件**：仅当非 Ria 回合落入 `ignore`（含规则预过滤跳过的「继续」等短句）且 `E` 上存在候选工单（**所有 `blocked` 工单 + 最近 1 张未被已生效 `follows` 指向的 `failed` 工单**；无候选 O(1) 跳过，**0 LLM**）时触发——绝不与 §5.1 已绑定回合重复调用；
- **锁外 1 次归因裁决（复用 `TurnVerdict` 扩展 `unrelated` 分支）**：
  - **`unrelated`**（如用户插入的临时杂活）→ 候选工单原封不动，零写入、零打扰；
  - **`done` / `failed` / `blocked`** → 获取 `withTicketLock(T)` 复核版本未变后推进状态、追加 `attempts[]`（标注 `trigger: 'human_direct'`）；若为 `done` 自动唤醒下游 `dependsOn` 与同 `E` 排队单并通知 Chat；
  - **多单模糊歧义** → Fail-closed 保持不动，仅在 Chat 轻提示一句请用户确认。

---

## 6. 三类外部介入与系统异常终止处理矩阵

| 类别 | 具体场景 | 底层信号 / 检测机制 | 确定性收口行为（零定时器） |
|---|---|---|---|
| **Chat 异步事件插入** | 执行中追加提示（`steer`） | `ria_chat_tickets(actions: [steer])` → Gate 核验 | `ticketLock → executorLock` 将 `M_s` 加入 `pendingMessageIds` 并调用 `driver.steer()`（DSH/ACP 传输差异由驱动层封装）；若本轮已进待结算则干净拒绝提示改开 Follow |
| **Chat 异步事件插入** | 远程审批 / 回答提问 | `ria_chat_respond`（合并原审批与问答入口） | `LiveDecisionSlot.trySettle()` 同步 CAS；胜出后 `downstreamAbort.abort()` 撤回原生 UI 弹窗，清除 `working.pendingInteraction` 继续执行 |
| **Chat 异步事件插入** | 暂停 / 紧急全停（`pause`） | `ria_chat_tickets(actions: [pause])`（支持单单与 `stopScope` 范围批量，含无单活跃会话） | 批量先单事务冻结目标 `open` 单防 `wakeExecutorQueue` 抢跑，再逐个持双锁调 `driver.cancel({ removeMessageIds })` 中止 Turn + 清收件箱残留 + 撤审批弹窗，全量落 `blocked(user_paused)`（含只读摸底/反思单，不归档、不炸下游 `open`）；迟到 `turn_end(aborted)` 幂等忽略 |
| **Chat 异步事件插入** | 取消未终态单（`cancel`） | `ria_chat_tickets(actions: [cancel])`（支持单单与 `stopScope`） | `open` 直接取消；`dispatched` 移除收件箱消息；`working` 持双锁调 `driver.cancel({ removeMessageIds })` 中止活跃 Turn 并清收件箱残留；清遗留审批并落 `cancelled`（直接下游自动转 `blocked(dependency_cancelled)`，同 `E` 排队单按前单阶段释放或转 `blocked(executor_interrupted)`；迟到 `turn_end(aborted)` 幂等忽略） |
| **Chat 异步事件插入** | 恢复 `failed / cancelled` 原单 | `ria_chat_tickets(actions: [reopen])` | 护栏：未被已生效 `follows` 指向 → 回 `open`，保留 `attempts[]`，默认优先复用原存活 Executor（因它 `blocked` 的直接下游自动退回 `open`） |
| **Chat 异步事件插入** | 下达 Follow 新单 / 复合改计划 | `ria_chat_tickets({ create?, actions? })` | 建单期不改老单；新单先 `driver.dispatch` 投递成功再同事务提交 `dispatched` + 执行期原子 Follow：上游统一置已阅（`reviewedBy='auto_thread'`），老 `blocked` 单统一收口为 `cancelled(superseded_by_follow)` |
| **用户直接介入目标会话** | 在原生会话直发新任务 | 非 Ria `user/message(msgId)` | §5.1 实时分类建 `origin='observed'` 工单直入 `working` 并通知 Chat，后续全流程复用 |
| **用户直接介入目标会话** | 原生 Web UI 抢先点审批/问答 | `LiveDecisionSlot` 同步 CAS | 原生 UI 胜出锁定 `winner='native_ui'`，撤回 Chat/看板卡片；Chat 迟到调用返回 `already_decided` |
| **用户直接介入目标会话** | 中止当前 Turn → 插临时杂活 → 说「继续刚才的任务」 | `turn_end(aborted)` + 后续非 Ria `turn_end` | 中止瞬间原单转 `blocked(turn_aborted)`（排在同执行者名下已满足业务依赖的 `open` 排队单自动转 `blocked(waitingOn='user', reason='executor_interrupted')` 不冲入打扰）；临时杂活归因 `unrelated` 零误触；续跑完成后由 §5.1 / §5.2 事后归因自动推进 `blocked → done` 并唤醒下游 |
| **用户直接介入目标会话** | 清空收件箱 / 手工归档会话 | `inbox_discarded` / `workspace/session-archived` | 立即感知并转 `blocked(environment)` 通知 Chat |
| **系统异常终止** | 会话静默掉回 `idle / error` 且未发 `turn_end` | `agent/status` → `status_anomaly` | 立即事件驱动 `replaySince(lastObservedSeq)` 回补：日志有 `turn_end` 补结算，真中断转 `blocked(environment)` |
| **系统异常终止** | `dsh web` 进程重启 | 启动期 `reconcileOnBoot`（非定时轮询） | 扫描全部 `dispatched` 与 `working` 工单，按 `lastObservedSeq` 回放日志喂给同一单调匹配器：已落 `turn_end` 补结算，合法在队保持 `dispatched`，真中断或审批丢失转 `blocked(environment)`；同时扫描全部 `open` 单补唤醒全 `done` 就绪单、补阻塞含 `failed/cancelled` 直接依赖的单；跨重启 `continued` 问答继续走 `ctx.userQuestions.answer` 承接 |
| **系统异常终止** | ACP 子进程崩溃 / 管道关闭 | 子进程 `exit / error / stdout close` → `closed` | 明确无副作用瞬态崩溃且 `autoRetryCount < 1` 自动重试 1 次，否则转 `blocked(environment)` 或 `failed` |
| **系统异常终止** | `TurnVerdict` LLM 超时 / 报错 / 非法 JSON | `TurnVerdict` 异常捕获 | **Fail-closed**：确定性落 `blocked(waitingOn='user', reason='verdict_unavailable')` 并附末轮原文，绝不滞留 `working` |

---

## 7. 瞬态自动重试、执行期 Follow 与 `autoArchive` 协同

1. **瞬态自动重试（至多 1 次，零定时器）**：
   - 仅限明确瞬态错误（投递瞬态失败、网络/API 429·5xx 导致的 `turn_end(error)`、未产生不可逆副作用的 ACP 进程退出）；业务失败、用户中止、审批拒绝、反问、写操作半截失败绝不自动重试；
   - 每次执行追加 `AttemptRecord = { attemptNo, executorId, dispatchMessageId, trigger: 'ria' | 'auto_retry' | 'reopen' | 'human_direct', startedAt, finishedAt?, outcome, error?, summary? }` 供完整审计。
2. **执行期原子 Follow（先 `driver.dispatch` 投递成功，再同事务落 `dispatched` + `followAppliedAt = now`）**：
   - 锁外现采 `follows` 上游最新结论/末轮回复注入 `TaskBrief.followsContext` → `ticketLock → executorLock` 内先调 `driver.dispatch` 确认成功 → 单次同步 `RiaStorage.transaction()` 原子提交：`T_new` 置 `dispatched` 并置 `followAppliedAt = now`（冻结 `follows` 生效）→ 所有被 follow 上游（无论 `done / failed / cancelled / blocked`）置 `reviewedBy='auto_thread'`（分叉互不误伤兄弟叶节点）→ 仅 `blocked` 上游统一收口为 `cancelled(superseded_by_follow)` 并清遗留审批；投递失败对上游零污染；
   - 一旦某张 `failed / cancelled` 工单已被任何已生效 `follows`（`followAppliedAt != null`）指向，其 `reopen` 能力即自动关闭。
3. **一次性会话自动归档（`autoArchive`）**：
   - `autoArchive: 'none' | 'on_done' | 'on_terminal'` 均严格在 `resolution` 事务提交**之后**经 `ticketLock → executorLock` 执行（重启漏归档由 `reconcileOnBoot` 补齐）；
   - 只读 Inspector 摸底单用 `autoArchive = 'on_terminal'`；普通业务规则推荐 `autoArchive = 'on_done'`（失败/取消保留现场会话，支持 `reopen` 优先复用原会话）。
