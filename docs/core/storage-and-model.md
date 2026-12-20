# 核心设计 · 存储抽象层与领域模型（`lib/storage/`）

> **隶属**：[总体架构](../architecture.md) · 核心设计
> **关联文档**：[Ticket × Executor 状态机](ticket-executor-sm.md) · [Supervisor 控制面](supervisor-control.md) · [记忆与定期反思](../peripheral/memory-and-inspector.md)

---

## 1. 持久化定位与模块划分

全系统只维护**唯一一套持久化实现**，全部落盘至 `<riaRoot>/state.sqlite`：
- 无 `ria.json` / `state.json` 镜像、无额外内存 Mock 实现；
- 全部自动化测试通过顶层 `riaRoot` 指向临时目录，直接验证真实 SQLite 行为与事务原子性。

```text
lib/storage/
├─ types.ts              # Ticket / TicketEvent / Topic / Plan / PlanEvent / PlanTrigger / Workspace / Executor / Cognition / Control 等领域类型
├─ reducers.ts           # 纯确定性事件归约器 applyTicketEvent / replayTicket 与 applyPlanEvent / replayPlan（零 Date.now / 零 IO）
├─ rules.ts              # 纯同步不变量（6 状态机转移、follows/planId↔planEventSeq 引用校验、PlanTrigger 合法性、needsReview、reopen 护栏，无 IO）
├─ storage.ts            # RiaStorage（可写，含 commitTicketBatch / commitPlanBatch / rebuildProjectionsFromLog / verifyLogProjections）与 ReadonlyRiaStorage（只读，含 getPlanStateAt）
└─ sqlite/               # 唯一实现：基于 node:sqlite 操作 <riaRoot>/state.sqlite
   ├─ db.ts              # 连接管理、洁净建表 schema（含 ticket_events / plan_events 只追加防改删触发器）、严格同步 transaction()
   ├─ ticket-repo.ts     # 工单（append-only ticket_events + 同步物化投影 tickets、version 乐观校验、planId+planEventSeq、attempts[]、follows+followAppliedAt、执行期 Follow 事务）
   ├─ topic-repo.ts      # 统一极简 Topic { topicId, title, createdAt, updatedAt }（Ticket 与 Plan 共享唯一标题系统）与 Thread 投影
   ├─ workspace-repo.ts  # workspaces（exact (hostId, cwd) 唯一键、profileStatus、activeProfileTicketId、overview）
   ├─ executor-repo.ts   # executors（driverKind/driverId/hostId/cwd、mode、sandboxMode、observeAutoApprove、tags/pinnedTags/negTags/roleNote、lastObservedSeq）
   ├─ cognition-repo.ts  # 单表纯自然语言 cognition_entries（pending_review / active / retired）
   ├─ control-repo.ts    # settings（含 observeAutoApproveDefault、debugToolsEnabled 等持久化开关）、chatSessionId、continued 问答索引
   ├─ plan-repo.ts       # 统一 Plan（append-only plan_events + 同步物化投影 plans，无独立 title 复用 Topic.title；支持 trigger：schedule / on_boot / on_tickets / on_driver_ready）
   └─ logs.ts            # 只追加日切日志（supervisor-events / audit.jsonl，与事务库分离）
```

---

## 2. 四条硬约束

1. **严格同步事务 + 乐观 `version`**：`RiaStorage.transaction(fn)` 拒绝 `AsyncFunction`（运行时断言），配合 `Ticket.version` 与 `Plan.version` 单调递增（`UNIQUE(ticket_id, version)` / `UNIQUE(plan_id, version)`），保证跨表复合操作——如 `commitTicketBatch`、`commitPlanBatch`、执行期原子 Follow、`TurnVerdict` 结算落库、触发器点火、纳管状态切换、记忆替换与批量急停冻结——天然原子、无 `await` 竞态。
2. **Append-Only Event Log + 同步物化投影（可仅用日志 100% 恢复当前状态）**：
   - **`Ticket` 与 `Plan` 均各自维护严格只追加事件日志表**（`ticket_events`、`plan_events`，由 SQLite `BEFORE UPDATE / BEFORE DELETE` 触发器在数据库层物理禁止 `UPDATE / DELETE`）；
   - 为保证 O(1) 查询与队列索引效率，同库同步维护当前状态物化表 **`tickets`** 与 **`plans`**；
   - **单一写入口铁律**：任何对 `Ticket` 或 `Plan` 的状态修改都**禁止**绕过日志直接 `UPDATE` 物化表，必须在同一次同步 `RiaStorage.transaction()` 内先向 `ticket_events / plan_events` 追加 1 条不可变事件（经 `INSERT ... RETURNING seq` 获得全局单调不可变日志号 `seq`），再用纯确定性归约函数 `applyTicketEvent(prev, event)` / `applyPlanEvent(prev, event)`（零 `Date.now()`、零随机、零外部 IO）计算出下一完整状态并校验不变量，最后原子写入物化表对应行；
   - **完全可恢复不变量**：仅凭 `plan_events`（按 `(plan_id, version ASC)` 重放）即可 100% 逐字段还原整张 `plans` 表；仅凭 `ticket_events`（按 `(ticket_id, version ASC)` 重放）即可 100% 逐字段还原整张 `tickets` 表（含 `attempts[]`、`pendingDispatch`、`pendingInteractions[]`、`planEventSeq` 等全部字段）。因 `tickets(plan_id)` 外键依赖 `plans(plan_id)`，在开启 `PRAGMA foreign_keys = ON` 下存储层暴露单事务原子的 **`rebuildProjectionsFromLog()`**（按 `DELETE tickets → DELETE plans → replay plan_events → replay ticket_events` 顺序重建，绝不关闭外键约束）与纯只读内存深等价校验 **`verifyLogProjections()`**，供自动化测试、启动诊断与定期反思校验「物化当前态 === 日志重放态」。
3. **Resolve 零副作用 + 统一 Batch 落库**：
   - 整个提案解析阶段（确定性预解析 → Gate & Phase A → `resolveExecutor` 选人）严格只读、**对数据库 0 写入、对硬盘 0 副作用**（`syncWorkspaceProfile` 等维护同步均在事后事件监听器与 Runtime 入口执行，绝不出现在 Resolve 阶段）；
   - 裁决通过后统一经单接口 **`storage.commitTicketBatch({ newTopics?, topicTitleUpdates?, tickets?, ticketActions? })`** 与 **`storage.commitPlanBatch({ newTopics?, topicTitleUpdates?, planEvents })`** 在单个同步事务中原子落盘（建单关联 `planId` 时在同事务内自动写入 `planEventSeq = plan.lastEventSeq`）。
4. **编译期读写隔离**：
   - `Supervisor.runtime` 持有完整 `RiaStorage`；
   - `Supervisor.judge`、`Chat`、`Board` 仅注入只读接口 `ReadonlyRiaStorage`；
   - 静态依赖红线禁止 `lib/storage/` 反向依赖任何业务层或 DSH sessionController。

---

## 3. 核心领域数据模型（极简正交设计）

### 3.1 `Topic`（Ticket 与 Plan 共享的唯一标题系统，零异步标题重算）

- 结构：`Topic = { topicId, title, createdAt, updatedAt }`。
- **全系统唯一标题源**：`Plan` **不设独立 `title` 字段**，与 `Ticket` 一样统一通过非空 `topicId` 归属 `Topic`，对外展示标题恒取 `Topic.title`（彻底消除双轨标题与同步漂移）；彻底移除旧版 `desc`、`titleLocked` 及异步 `proposals` 重算链路。
- 凡可能影响标题的入口——**`ria_chat_plan` Gate（新建/更新计划）、Phase A（新建/Follow 建单）、`TurnVerdict`（回合结算）、Gate（用户显式改名）**——在既有 LLM 调用中顺带返回可选 `topicTitle?: string | null`（默认 `null` 不改），在同一同步事务内原子更新 `topics.title`（若该 Topic 关联了已绑定 DSH `scheduleId` 的计划，事后异步同步其宿主定时任务标题）。
- **确定性 Topic 归属（杜绝自由乱合并）**：
  - **新建 `Plan`**：未显式承接既有工作线索时确定性新开 `Topic`（同事务原子落库）；若明确承接某已有 Topic / 工单线索，则仅在 `{ 目标 Topic } ∪ { 新开 Topic }` 中择一；
  - **新建 `Ticket`**：
    1. `follows.length === 0 && planId === null` → 确定性新开 Topic；
    2. `follows.length === 0 && planId !== null` → **确定性归属 `plan.topicId`**（计划与所建首单天然共享同一 Topic 标题，可顺带微调 `topicTitle`）；
    3. `follows.length >= 1` → 仅在 **`{ 上游所属 Topic } ∪ (planId ? { plan.topicId } : ∅) ∪ { 新开 Topic }`** 中择一（允许跨 Topic 保留 `follows`）。

### 3.2 `Ticket`（真正 6 状态 + 清晰字段解耦）

- **状态集（严格 6 状态 = 3 非终态 + 3 终态）**：`'open' | 'running' | 'blocked' | 'done' | 'failed' | 'cancelled'`（其中 `done` 为唯一不可变硬终态，`failed / cancelled` 为软终态；详见 [Ticket × Executor 状态机](ticket-executor-sm.md)）。
- **`running` 细化字段**：
  - `claimedAt: number | null`：`null` 表示消息已入队待会话领取（原 `dispatched`）；非 `null` 表示会话已单调匹配并领取执行；
  - `claimedSeq: number | null`：当前尝试在执行者侧实际被领取的 `seq`（`claimedAt === null` 时恒为 `null`；用于锚定 `TurnEndSnapshot` 起始边界与后台任务归属，严格隔离前序人类/残留回合的 `turn_end`）；
  - `verdictPending: boolean`：`turn_end` 冻结快照后置 `true`、释放 `executorLock(E)` 但**继续占住 `E` 的业务活跃槽**，直至 `TurnVerdict` 同步事务落地 `done / blocked / failed` 后清 `false` 释放活跃槽。
  - `backgroundJobIds: string[]`（默认 `[]`）：`turn_end` 时若 `TurnVerdict` 判定执行者正等待 DSH `run_in_background` 异步任务完成再续跑，填入待跟踪的 `jobId[]` 并**留驻 `running` 占槽**（静默等待 DSH `wakeup` 唤醒新回合，绝不切 `blocked` 误放后单冲入或打扰用户；持久化守护/Viewer 已交付时照常判 `done`、不填本字段）。
- **彻底解耦执行者字段（消除三重重载）**：
  - `preferredExecutorId: string | null`：用户显式点名或规则预绑定的静态偏好（供 Phase B P2 使用，绝不参与 FIFO 队列查询）；
  - `executorId: string | null`：**仅在两种状态下非空**——① `status='open'` 正排在 `E` 的 FIFO 队列中；② `status='running'` 占用 `E` 的活跃槽。因此 **`status='open' AND executor_id=E ORDER BY created_at ASC` 100% 纯净等价于 `E` 的就绪 FIFO 队列**！`blocked / failed / cancelled` 恢复或 `reopen` 时优先复用原会话直接查 `attempts.at(-1)?.executorId`。
- **强类型卡点字段解耦**：
  - `waitingOn: 'user' | 'environment' | null`
  - `blockerCode: BlockerCode | null`：有限强类型枚举（`user_paused | need_clarification | choose_executor | executor_interrupted | concurrent_write_conflict | turn_aborted | environment_lost | verdict_unavailable`），供程序逻辑精确分支；
  - `blockerMessage: string | null`：面向人类展示的具体卡点说明或用户暂停理由。
- **`planId: string | null` + `planEventSeq: number | null`（动态计划归属 + 创建时 Plan 状态日志不可变引用，取代静态期货 `dependsOn`）**：
  - `planId` 指向 `plans.plan_id`；系统**彻底取消静态期货 `dependsOn` 建图**，每张 Ticket 只代表当下真正要执行的单子（立即开跑，或在目标执行者忙时进其 FIFO 队列）；
  - **`planId + planEventSeq` 建单期一次性固化不可变溯源**：在 `commitTicketBatch` 同步事务中创建带 `planId` 的 Ticket 时，存储层**自动**读取目标 `Plan` 当前最新的 `plan.lastEventSeq` 并写入 `ticket.created` 事件载荷与物化列 `tickets.plan_event_seq`（Chat 无需手工传参；建单后 `planId` 与 `planEventSeq` 不可改绑，如需归属新计划一律另开 Follow 单）。因 `plan_events` 严格只追加不可变，即便后续 `Plan.notes`、`trigger` 或 `status` 继续演进，调用只读接口 **`getPlanStateAt(planId, ticket.planEventSeq)`** 即可 100% 精确还原该工单创建那一刻的 `Plan` 完整状态（便于看板、Gate 与定期反思对照「建单时计划快照 `#seqA` vs 当前计划 `#seqB`」）；
  - 带 `planId` 的工单结算或卡住通知 Chat 时，Supervisor 自动附带该 `Plan` 全文（含 `Topic.title`、`notes`、`trigger`、当前 `lastEventSeq`）与同 `planId` 下全部关联工单的简表（含各自 `planEventSeq`，O(1) 索引查询，无 JSON 数组同步问题）。
- **`follows: string[]` + `followAppliedAt: number | null`（唯一语义拓扑边）**：
  - 永远只指向**已存在的真实历史 `ticketId`**（天然无环），单字段统一支持线性、返工、分叉（1 对多）与汇合（多对 1），允许跨工作区/跨主机与跨 Topic；
  - `followAppliedAt === null` 为 `open` 期意向边（可修改，看板画虚线）；派发投递成功后同事务置 `followAppliedAt = now` 即冻结生效。
- **执行、调度与审计字段**：
  - `version: number`（每次事件追加单调 +1，与 `ticket_events(ticket_id, version)` 唯一约束对应，同步事务乐观锁校验）
  - `lastEventSeq: number`（最近一次落盘的 `ticket_events.seq` 全局不可变日志号，直接由归约器从 `event.seq` 推导）
  - `origin`: `'ria' | 'observed'`（人类原生会话直发任务）
  - `workspaceHostId`: 所属文件系统空间（默认 `'local'`，远程/隔离 ACP 为 `'acp:<instanceId>'` / `'remote:<hostName>'`）
  - `workspaceCwd`: 按 `workspaceHostId` 分流规范化后的严格绝对路径（与 `workspaceHostId` 共同构成 `WorkspaceLocator`）
  - `accessMode`: `'read' | 'write'`
  - `autoArchive`: `'none' | 'on_done' | 'on_terminal'`（**机制级硬护栏**：仅对 `createdBy === 'ria'` 的会话生效；任何 `createdBy === 'user'` 用户原生会话 `autoArchive` 恒被强约束忽略、绝不自动归档，除非用户单独显式指令归档）
  - `autoArchivedAt`: `number | null`（一次性会话归档完成后落盘时间戳，供 `reconcileOnBoot` 精准补齐重启漏跑的 `autoArchive`）
  - `inspector?: boolean`（一次性只读 Inspector 模板标记）
  - `dispatchSpec?: { policy: 'create'; driverId: string; model?: { provider?: string; model?: string; reasoningEffort?: string } } | null`（由 Gate & Phase A 既有 LLM 结合自然语言 `rule` 直接产出，如 `driverId: 'dsh' | 'dsh:<nodeId>' | 'acp:opencode'`，供 Phase B P1 零 LLM 照单新建执行者；Resolve 期校验 `driver.hostId === ticket.workspaceHostId`；归档策略统一以顶层 `autoArchive` 为唯一事实源）
  - `pendingDispatch`: `{ attemptNo: number; executorId: string; dispatchMessageId: string; dispatchedAt: number; trigger: AttemptTrigger } | null`（防“先投递后落库”进程崩溃双写窗口的轻量持久化意图：先同双锁极快同步写库登记，再调 `driver.dispatch`，投递成功立即清零并晋升 `running`；启动期与驱动重连期 `reconcileDriver` 优先按 `dispatchMessageId` 对账；远端驱动离线 `unreachable` 时原地保留绝不误清重发）
  - `dispatchMessageId`、`pendingMessageIds: string[]`、`attempts: AttemptRecord[]`、`autoRetryCount`
  - `retryNote: string | null`（`blocked → open` 恢复补充或 `reopen` 附加说明，供 `brief-builder` 注入下一轮 `TaskBrief`，在 `ticket.dispatched` 消费投递后归约清 `null`）
  - `resolution: TicketResolution | null`（终态交付/失败/取消结构化结论，非终态恒为 `null`）
  - `latestReply: string | null` 与 `AttemptRecord.finalReply?: string`：每次 `turn_end` 结算落库时，**同步将本轮执行者的完整最终回复原文落盘记入 Ticket**（与 `resolution.summary` 并存，不区分普通派单或 `forward` 自动建单），供 Chat 如实转告用户与看板工单详情弹板直接展示。
  - `pendingInteractions`: `PendingInteraction[]`（默认 `[]`，按 `requestId` 索引的 `running` 态轻量审批/提问投影数组；支持同一 Turn 并行发起多个不同 `requestId` 的待批项，审批/提问不切出 `running`）
  - `reviewedAt: number | null`、`reviewedBy: 'user' | 'auto_thread' | null`
  - `finishedAt: number | null`、`createdAt: number`、`updatedAt: number`（全部由归约器严格取自对应 `event.at`，零 `Date.now()`）
  - **事件联动边界**：Ticket 子系统保持 100% 通用纯粹，仅在结算同步事务提交**之后**向外发送只读通知事件 `onTicketSettled(ticket)`，供 `WorkspaceProfileSyncer`、`PlanTriggerEngine` 等外围业务订阅者执行幂等同步或条件触发（绝不在 Ticket 事务内嵌入业务回调）。
- **Append-Only 日志表 `ticket_events` 与归约事件集**：
  - 表结构：`ticket_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL, version INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE(ticket_id, version))`，配 `BEFORE UPDATE / BEFORE DELETE` 触发器强制只追加；
  - 完整事件集合（覆盖 `Ticket` 全部字段与 6 状态机转移，确保 `replayTicket(events)` 逐字段等价于物化表 `tickets`）：
    - `ticket.created`（完整初始字段，含自动落盘的不可变 `planId + planEventSeq`、`retryNote=null`；`origin='observed'` 直入 `running` 含首条 `attempt` 与当时挂接的 `pendingInteractions[]`）
    - `ticket.updated`（修改需求/验收/偏好/未生效 `follows`/`topicId`，或 `blocked → open` 原地恢复并可选记 `retryNote`；禁止改绑 `planId / planEventSeq`）
    - `ticket.queued`（排入 `E` 的 FIFO 队列，`status='open', executorId=E`）
    - `ticket.dispatch_prepared` / `ticket.dispatch_aborted`（写入/清零 `pendingDispatch` 崩溃防双发意图；投递瞬态失败记入 `attempts[]` 并按 `incrementAutoRetry` 递增 `autoRetryCount`）
    - `ticket.dispatched`（清 `pendingDispatch` 与 `retryNote=null` 切 `running`，记录 `executorId / dispatchMessageId / pendingMessageIds / claimedAt / claimedSeq`、0ms 重试时同步收口上一条尝试为 `transient_error` 并递增 `autoRetryCount`、追加新 `attempt`、生效 `followAppliedAt=event.at`、复位已阅）
    - `ticket.claimed`（单调匹配 `dispatchMessageId`，置 `claimedAt=event.at, claimedSeq=seq` 并更新当前 `attempt.claimedAt`）
    - `ticket.steered` / `ticket.message_settled`（向 `pendingMessageIds` 追加 `steer` 或按 `claimed / user_message / discarded` 单调移除）
    - `ticket.interaction_opened` / `ticket.interaction_updated` / `ticket.interaction_settled`（维护 `pendingInteractions[]` 挂起审批/提问投影及审计链）
    - `ticket.verdict_started`（置 `verdictPending=true` 并记 `endSeq`）
    - `ticket.background_waiting` / `ticket.background_job_settled`（清 `verdictPending=false` 并维护 `backgroundJobIds[]`）
    - `ticket.resumed_observed`（`observedSlot` 识别 `resume_existing` 将 `blocked → running`，绑定直发消息设 `claimedAt=event.at, claimedSeq`、追加 `AttemptRecord(trigger='human_direct')` 并挂接当前 `pendingInteractions[]`）
    - `ticket.settled`（统一落盘 `done / failed / cancelled / blocked`、清空 `executorId / dispatchMessageId / pendingDispatch / claimedAt / claimedSeq / verdictPending / backgroundJobIds / pendingMessageIds / pendingInteractions`、写入 `resolution / blocker / latestReply / finishedAt`、显式按 `attemptMode: 'finalize_current' | 'append_completed' | 'none'` 处理 `attempts[]`（正常 `running` 结算用 `finalize_current`；§5.3 事后归因直接结算与 `open → failed` 投递硬拒用 `append_completed`；`open / blocked` 取消或阻塞用 `none`）、按指定写入或复位 `reviewedAt / reviewedBy`）
    - `ticket.reopened`（`failed / cancelled → open`，保留历史 `attempts[]`、更新 `preferredExecutorId` 与 `retryNote`、清空 `resolution / finishedAt / reviewed`）
    - `ticket.reviewed`（写入 `reviewedAt=event.at, reviewedBy`）
    - `ticket.auto_archived`（写入 `autoArchivedAt=event.at`）

### 3.3 `Workspace` 与 `Executor`（业务元数据全在 Storage，不在 `lib/executor/`）

- **`workspaces`**：按 **`UNIQUE(host_id, cwd)`** 唯一索引，维护 `workspaceId`、`name`、`hostId`、`cwd`、`kind ('existing' | 'create' | 'temp')`、`profileStatus ('unprofiled' | 'profiling' | 'ready')`、`activeProfileTicketId`、`onboardedAt`、`onboardedHead`、`overview`（`cognition_entries` 按 `project:<workspaceId>` 索引，天然免疫跨机同名路径碰撞）。
- **`executors`**：维护 `executorId`（本机 `'dsh'` 为原生 `sessionId`，所有非本机驱动含远程 `'dsh:<nodeId>'` 与 `'acp:<instanceId>'` 统一为 `${driverId}:${rawSessionId}`）、`driverKind ('dsh' | 'acp')`、`driverId ('dsh' | 'dsh:<nodeId>' | 'acp:<instanceId>')`、`hostId`、`title`、`cwd`（按 `hostId` 规范化）、`mode ('dispatch' | 'observe' | 'unfollowed')`、`sandboxMode ('read-only' | 'workspace-write' | 'danger-full-access' | null)`（反映宿主会话真实文件沙箱档位，同步支撑 Phase B 只读不接 `write` 单与审批硬护栏）、`observeAutoApprove (boolean)`、`createdBy ('user' | 'ria')`、`tags`、`pinnedTags`（用户锁定正向专长标签，任何自动流程禁止覆盖）、`negTags`（与 `pinnedTags` 对称的用户锁定负向禁区标签，如 `['review']`，仅由用户显式指令增删并同事务对齐 `cognition_entries`，任何 Inspector 自动流程严禁写入或覆盖；绝不做子串/正则硬匹配，仅供 Phase A / Phase B LLM 语义裁决与 P5 安全阀使用）、`roleNote`、`profiledAt`、`lastObservedSeq`、`model`（`mode='unfollowed'` 时移出纳管池、不再建新 `observed` 单，但已派单善始善终跑完后自动彻底摘除该会话监听）。

### 3.4 `cognition_entries`（单表纯自然语言自持记忆，零规则 DSL）

暂不接入外部认知插件（如 `dsh-mnemon`），全量自持在单表 `cognition_entries` 中，**彻底移除 `structuredRule` 及易碎的模式匹配 DSL**（开关型全局配置如 `observeAutoApproveDefault` 直接存放 `settings` 表）：
- `scope`: `'user' | 'project:<id>' | 'executor:<id>'`
- `kind`: `'preference' | 'rule' | 'fact' | 'experience'`
- `source`: `'user' | 'inspector_onboard' | 'inspector_audit'`（`source='user'` 与 `pinnedTags / negTags` 优先级严格高于自动产出）
- `status`: `'pending_review' | 'active' | 'retired'` + `replacedBy`（软废弃保留审计链；Inspector 反思产出的 `experience` 一律先落 `pending_review`，经用户审查确认后才转 `active`）
- `title`、`body`、`sourceRef`

### 3.5 统一 `Plan`（待办 Todo + 动态推进 + 定时/重启/条件触发一轨统一，复用 `Topic.title` + Append-Only Log）

- **物化当前态结构（`plans` 表，无独立 `title` 字段）**：
  `Plan = { planId, version, lastEventSeq, topicId, notes, status: 'pending' | 'active' | 'paused' | 'done' | 'cancelled', trigger: PlanTrigger | null, workspaceHostId: string | null, workspaceCwd: string | null, pauseReason: string | null, closeReason: string | null, createdAt, updatedAt }`
  - **无独立 `title`，统一使用 `Topic.title`**：`topicId` 为非空外键指向 `topics.topic_id`，所有查询、看板、Chat 通知与 DSH 定时任务名称均统一关联 `Topic.title`；
  - **`notes` 为纯自然语言 / Markdown 清单**：记录目标、模块步骤、验收与返工笔记，Chat 可随真实执行结果自由增删改，零刚性 `steps[]` 子表、零人为步数或返工硬上限字段；
  - **`status = 'pending'` 即普通待办（Todo）**：机制级硬隔离——**硬不变量要求 `trigger === null`**（杜绝悬挂未生效/过期触发器），绝不向 DSH `ctx.schedule` 注册任务、绝不自动触发、绝不作为系统回调回合的建单授权、也绝不被 `reconcileOnBoot` 唤醒；用户要求开工或设触发器时在人类回合转 `active`；
  - **`status = 'active'` 即用户授权生效的计划**：仅允许在人类回合（`isHumanTurn === true`）创建为 `active` 或由 `pending / paused` 切回 `active`：
    - 当 `trigger === null`：立即生效的动态多步计划（靠关联工单 `tickets.plan_id` 结算回调持续推进）；
    - 当 `trigger != null && trigger.state === 'armed'`：已授权但**正在等待触发条件达成**（尚未点火前**严禁**被无关系统回调提前建单）；
    - 当 `trigger != null && trigger.state === 'fired'`：触发器已点火，进入可执行态（周期性触发器 `once === false` 通过 `plan_event_seq >= trigger.lastFiredEventSeq` 隔离本轮周期工单，本轮关联单已无 `open / running / blocked` 且 Chat 回合结束时自动经 `plan.trigger_rearmed` 回到 `'armed'` 等待下一轮，绝不被昨日历史 `blocked` 单永久卡死）；
  - **`status = 'paused'`**（人工暂停或 `ria_chat_stop(mode='pause')` 联动暂停）：同步停用触发器（若绑定 DSH `scheduleId` 则同步将其置 `active: false`）；`status ∈ {'done', 'cancelled'}`（终态）同步删除绑定的 DSH `scheduleId`，绝不遗留孤儿定时任务。
- **统一触发器模型 `PlanTrigger`（取代静态 `dependsOn`，零 Ria 内部定时器）**：
  ```ts
  type PlanTriggerState = 'armed' | 'fired'
  type PlanTrigger =
    | {
        kind: 'schedule'                  // 「10点开始做xxx」「2小时后压测」「每天9点巡检」——100% 委托 DSH 原生 ctx.schedule，零 setTimeout
        timing: ScheduleTiming            // 直接复用 DSH ctx.schedule 的 at / after / every / daily / weekly / cron / rrule
        scheduleId: string | null         // 绑定的 DSH 原生 ScheduleId（paused 保持 ID 且 active:false；终态删除后清 null）
        triggerVersion: number            // 每次重设触发器递增，防旧定时消息误触
        once: boolean                     // true = 一次性定时；false = 周期性重复
        state: PlanTriggerState
        fireCount: number
        lastFiredAt: number | null
        lastFiredEventSeq: number | null  // 最近一次 plan.trigger_fired 的 event.seq（用于周期工单隔离与重启续推判定）
        lastOccurrenceKey: string | null  // DSH scheduleId + occurrenceAt 幂等键，防崩溃重复投递双触发
        lastDeliveryMessageId: string | null // 最近一次触发对应的 Chat UserMessage.id，精准区分 returnClaims() 未提交重试 vs 崩溃重复投递
        nextScheduledAt: string | null
      }
    | {
        kind: 'on_boot'                   // 「等下次 DSH 重启后执行xxx」「每次重启后校验xxx」——由 reconcileOnBoot 触发
        armedBootId: string               // 武装时当前 Ria 进程 bootId；仅当 currentBootId !== armedBootId 时触发
        once: boolean                     // 默认 true
        state: PlanTriggerState
        fireCount: number
        lastFiredAt: number | null
        lastFiredEventSeq: number | null
        lastFiredBootId: string | null    // 防同进程重复触发
      }
    | {
        kind: 'on_tickets'                // 「等 yyy 验证跑通后执行xxx」「等 T-101 与 T-102 都完后部署」——订阅通用 onTicketSettled
        ticketIds: string[]               // 监听的一张或多张既有真实工单（可跨 Topic / 跨工作区 / 跨主机 / 跨 Plan，无需篡改对方 planId）
        mode: 'all' | 'any'               // 默认 'all'
        match: 'done' | 'terminal'        // 默认 'done'（仅全部/任一达成 done 点火；遇 failed/cancelled/blocked 立即告警不静默烂尾也不误触发）；'terminal' 表示任一终态即点火
        condition: string | null          // 可选自然语言语义条件（如「验证跑通」），点火后由 Chat + Gate 对照监听单 latestReply 语义把关
        once: boolean                     // 默认 true
        state: PlanTriggerState
        fireCount: number
        lastFiredAt: number | null
        lastFiredEventSeq: number | null
        settledSnapshot?: Record<string, { status: TicketStatus; version: number }>
      }
    | {
        kind: 'on_driver_ready'           // 「等远端 GPU 主机 / ACP 重连上线后执行xxx」——挂接 ExecutorRegistry.onDriverReady
        driverId: string
        once: boolean                     // 默认 true
        state: PlanTriggerState
        fireCount: number
        lastFiredAt: number | null
        lastFiredEventSeq: number | null
      }
  ```
- **Append-Only 日志表 `plan_events` 与 8 类归约事件**：
  - 表结构：`plan_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, plan_id TEXT NOT NULL, version INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE(plan_id, version))`，配 `BEFORE UPDATE / BEFORE DELETE` 触发器强制只追加；
  - 完整 8 类事件（`replayPlan(events)` 100% 逐字段等价于物化表 `plans`）：
    1. `plan.created`（初始 `topicId / notes / status / workspaceHostId / workspaceCwd / trigger`）
    2. `plan.updated`（更新 `notes / workspaceHostId / workspaceCwd / topicId`）
    3. `plan.status_changed`（`toStatus / reason?`；切离 `paused` 清 `pauseReason`，进 `done / cancelled` 记 `closeReason` 并解除武装；`on_boot` 由 `paused -> active` 若仍 `'armed'` 更新 `armedBootId`）
    4. `plan.trigger_set`（新建或替换触发器，递增 `triggerVersion`，供单计划多阶段动态衔接如「先跑验证 → 再预约今晚 10 点发布」）
    5. `plan.trigger_cleared`（移除触发器切回手动/即时）
    6. `plan.trigger_synced`（同步 DSH `ctx.schedule` 的 `scheduleId / timing / nextScheduledAt / once / lastOccurrenceKey` 元信息）
    7. `plan.trigger_fired`（记录点火事实与幂等键 `lastOccurrenceKey / lastDeliveryMessageId / lastFiredBootId / settledSnapshot`，置 `state='fired', fireCount+=1, lastFiredAt=event.at, lastFiredEventSeq=event.seq`）
    8. `plan.trigger_rearmed`（周期触发器 `once=false` 本轮收口后自动重武装回 `state='armed'`，若为 `on_boot` 同步刷新 `armedBootId`）

---

## 4. 纯规则不变量（`lib/storage/rules.ts`）

以下不变量均为纯同步函数（无 IO、可直接高覆盖率单测）：

1. **`follows`、`planId ↔ planEventSeq` 与 `PlanTrigger` 引用校验**：
   - `follows` 仅允许指向已存在且不等于自身的真实 `ticketId`（天然无环，彻底取消 DAG 检环）；
   - `planId` 与 `planEventSeq` 严格成对且建单后不可变：`(T.planId === null) === (T.planEventSeq === null)`；非空时 `planId` 须命中已存在 `Plan`，且 `plan_events` 须存在 `(seq = T.planEventSeq, plan_id = T.planId)`；
   - `Plan.topicId` 恒非空且须命中 `topics`；**`Plan.status === 'pending'` ⇒ 必满足 `trigger === null`**；`Plan.trigger.kind === 'on_tickets'` 时 `ticketIds` 须非空且全部命中已存在真实 `ticketId`；`Plan.status ∈ {'done', 'cancelled'}` 时 `trigger` 不得处于 `'armed'`。
2. **日志可重放等价不变量（`reducers.ts`）**：`applyTicketEvent / applyPlanEvent` 严格纯函数（零 `Date.now()` / 零外部状态），每次事务写后物化行必与从 `ticket_events / plan_events` 从头归约结果深等价（由纯只读 `verifyLogProjections()` 在测试与定期反思中校验）；`rebuildProjectionsFromLog()` 在单事务内按 `DELETE tickets → DELETE plans → replay plan_events → replay ticket_events` 严格保外键重建。
3. **仅末端待阅公式（零冗余列）**：
   ```ts
   needsReview(T) =
     (T.status === 'done' || T.status === 'failed' || T.status === 'blocked')
     && T.reviewedAt === null
     && !existsTicket(X => X.followAppliedAt !== null && X.follows.includes(T.ticketId))
   ```
  - 已阅写入源仅 3 处：执行期 Follow 自动推进（`auto_thread`）、用户手动已阅 / `mark_reviewed`（`user`）、用户显式 `cancel` 工单同步置 `reviewedBy='user'`。
  - **已阅复位不变量**：凡工单重新进入 `open / running`（含 `blocked` 恢复与 `reopen`）或产生新一轮 `done / failed / blocked` 结算，一律强制复位 `reviewedAt = null, reviewedBy = null`，杜绝旧 `blocked` 已阅标记吞掉最终 `done` 交付待阅。
4. **`done` 不可变与 `reopen` 护栏**：
   - `done` 为唯一不可变硬终态；
   - `failed / cancelled` 仅在 `!existsTicket(X => X.followAppliedAt !== null && X.follows.includes(T.ticketId))` 成立时允许显式 `reopen → open`。
5. **状态字段正交不变量（每次写事务落库前校验）**：
   - `status !== 'running'` ⇒ 必满足 `claimedAt === null`、`claimedSeq === null`（历史领取时间存于 `attempts[]`）、`verdictPending === false`、`backgroundJobIds.length === 0`、`pendingMessageIds.length === 0`、`pendingInteractions.length === 0`；
   - `pendingDispatch !== null` ⇒ 仅允许在 `status === 'open'` 或 `status === 'running' && verdictPending === true`（0ms 原槽重试 handoff 期）短暂持有；
   - `status === 'blocked'` ⇒ 必满足 `executorId === null`、`waitingOn != null`、`blockerCode != null`；
   - `status ∈ {'done', 'failed', 'cancelled'}` ⇒ 必满足 `executorId === null`、`finishedAt != null`。
6. **日切审计日志分离**：`supervisor-events` 与 `audit.jsonl`（审批自动放行、原文转发、调试操作审计）通过 `sqlite/logs.ts` 只追加写入，与事务库 `state.sqlite`（及其内部的 `ticket_events / plan_events` 领域事件日志）职责清晰分离。
