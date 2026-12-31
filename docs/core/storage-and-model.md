# 核心设计 · 存储抽象层与领域模型（`lib/storage/`）

> **隶属**：[总体架构](../architecture.md) · 核心设计
> **关联文档**：[Ticket × Executor 状态机](ticket-executor-sm.md) · [Supervisor 控制面](supervisor-control.md) · [记忆与定期反思](../peripheral/memory-and-inspector.md)

---

## 1. 持久化定位与模块划分

全系统只维护**唯一一套持久化实现**，按“低频配置 JSON / 事务权威库 / 按日分文件日志”清晰分层落盘于 `<riaRoot>/` 下：
- **`<riaRoot>/state.json`（纯低频非事务配置与驱动绑定，手工编辑友好）**：仅存放不涉及多表事务、低频变更的全局配置与逻辑名连接绑定（`role / chatSessionId / settings / drivers`），采用严格同步 `updateStateConfig(mutator)`（拒绝 `AsyncFunction`、消除设置页与工具并发写丢失更新）+ 原子写（`writeAtomic`）与启动清理残留 `state.json.tmp-*` + `normalize` 容错归一化；**严禁混入 `plans` 或作为 SQLite 业务数据镜像**（不存 `plans / tickets / topics / workspaces / executors / cognitions`），彻底杜绝双写漂移与手工配置被高频状态冲掉；
- **`<riaRoot>/state.sqlite`（唯一事务权威库）**：承载全部需要严格同步事务与强不变量的领域状态与领域事件日志——**`ticket_events` + `tickets` 与 `cognition_events` + `cognitions` 保持只追加日志 + 同步物化还原**，同时托管 `topics`、**轻量 `plans` 表（不设 `plan_events`、合一承载 `pending` 待办与 `active / paused` 计划，与 `tickets / topics` 共享同步 ACID 事务）**、`workspaces / executors` 与运行时控制表（`pending_dispatches / continued_questions / reflection_runs`）；
- **`<riaRoot>/logs/YYYY-MM-DD/*.jsonl(.zstd)`（按日期分文件纯日志，默认保留 90 天且设置页可调整期限 + 跨天自动压缩）**：统一按 UTC 日期分目录（目录 `0o700`、文件 `0o600`）只追加存储过程事件流（`supervisor-events.jsonl`）、LLM 裁决脱敏上下文（`judge-context.jsonl`）与安全审计日志（`audit.jsonl`）；当日明文 `.jsonl` 追加写，跨天后通过 Node 内置 `node:zlib` 自动 zstd 压缩历史日文件为 `.jsonl.zstd`（零外部依赖，与 DSH 原生后缀统一）并按保留期（默认 **90 天**，设置页可调整期限）清理过期文件与空日期目录（启动期 + 跨日写入惰性触发，严格零定时器）；
- 全部自动化测试通过顶层 `riaRoot` 指向临时目录，直接验证真实 SQLite、`state.json` 与日切日志行为（无额外内存 Mock 存储实现）。

```text
<riaRoot>/
├─ state.json                 # 纯低频非事务配置与逻辑名连接绑定（role / chatSessionId / settings / drivers；绝不混入 plans 或镜像 SQLite）
├─ state.sqlite               # 唯一事务权威库（ticket_events / cognition_events + 物化投影、轻量 plans 表与全部事务业务表）
└─ logs/
   └─ YYYY-MM-DD/             # 统一按 UTC 日期分目录只追加 JSONL（统一默认保留 90 天；跨天自动压缩为 .jsonl.zstd，零定时器）
      ├─ supervisor-events.jsonl(.zstd)  # 控制面过程事件流（默认保留 90 天）
      ├─ judge-context.jsonl(.zstd)      # LLM 裁决脱敏上下文（默认保留 90 天，单行 ≤32 KiB）
      └─ audit.jsonl(.zstd)              # 安全与运维审计日志（默认保留 90 天）

lib/storage/
├─ types.ts              # Ticket / TicketEvent / Topic / PlanItem / PlanTrigger / Workspace / Executor / Cognition / CognitionEvent / ModelRef / StateConfig 等领域类型
├─ domain-events.ts      # CommittedDomainEvent（ticket.settled / follow.cancelled），供事务提交后统一效果出口按序消费
├─ reducers.ts           # 纯确定性事件归约器 applyTicketEvent / replayTicket 与 applyCognitionEvent / replayCognition（零 Date.now / 零 IO）
├─ rules.ts              # 纯同步不变量与派生函数（6 状态机转移、blockerOwner / workspaceProfileStatus / driverKindOf / isLocalDriver / currentAttempt / runningPhase / unclaimedDispatchMessageId / pendingSteerMessageIds / autoRetryCount / deliveredRefKeys、follows 校验、PlanItem/PlanTrigger 合法性、Cognition 权限/important/合并/引用约束、needsReview、reopen 护栏；除本机 normalizeCwd('dsh', ...) 调 realpathSync 外零 IO）
├─ executor-binding.ts   # 执行者绑定兼容不变量单点校验（driver / cwd / sandboxMode / archived），供派发、队列唤醒与对账共用
├─ storage.ts            # RiaStorage（可写，含 commitTicketBatch / commitCognitionBatch / rebuildProjectionsFromLog / verifyLogProjections）与 ReadonlyRiaStorage（只读）
├─ supervisor-storage.ts # SupervisorStorage 包装层：在 RiaStorage.transactionWithEvents() 外层事务提交后向唯一 TicketEffectExit 发射已提交领域事件
├─ state-config.ts       # <riaRoot>/state.json 纯低频配置读写（严格同步 updateStateConfig + writeAtomic + 清理残留 tmp + schema normalize 容错；绝不镜像 SQLite）
├─ daily-logs.ts         # <riaRoot>/logs/YYYY-MM-DD/{supervisor-events,judge-context,audit}.jsonl(.zstd) 按日分目录读写（透明解压 .zstd）、脱敏截断哈希、跨天自动 zstd 压缩与默认 90 天保留清理（设置页可调，零外部依赖、零定时器）
└─ sqlite/               # 唯一事务库实现：基于 node:sqlite 操作 <riaRoot>/state.sqlite
   ├─ db.ts              # 连接管理、洁净建表 schema（含 ticket_events / cognition_events 只追加防改删触发器）、严格同步 transaction()
   ├─ ticket-repo.ts     # 工单（append-only ticket_events + 同步物化投影 tickets、version 乐观校验、planId+planNotes、attempts[]、follows+followAppliedAt、执行期 Follow 事务）
   ├─ topic-repo.ts      # 统一极简 Topic { topicId, title, createdAt, updatedAt }（Ticket 与已产单 Plan 共享唯一标题系统）与 Thread 投影
   ├─ plan-repo.ts       # 轻量 plans 表（无 plan_events，合一承载 pending / active / paused 一次性计划，与 tickets / topics 共享严格同步 ACID 事务，终态 done / cancelled 删行记日志）
   ├─ workspace-repo.ts  # workspaces（exact (driverId, cwd) 唯一键、kind('project'|'temp')、activeProfileTicketId、onboardedAt/Head、overview）
   ├─ executor-repo.ts   # executors（driverId/cwd、mode、sandboxMode、posTags/negTags/tags、lastObservedSeq）
   ├─ cognition-repo.ts  # 纯自然语言记忆（append-only cognition_events + 同步物化投影 cognitions；事件记录来源/溯源指针/缘由，投影不含 sourceRef）
   └─ control-repo.ts    # 运行时事务控制表（pending_dispatches 派发防双写意图、continued_questions 跨重启续答索引、reflection_runs 反思运行记录）
```

---

## 2. 四条硬约束

1. **严格同步事务 + 乐观 `version`**：`RiaStorage.transaction(fn)` 拒绝 `AsyncFunction`（运行时断言），配合 `Ticket.version` 与 `Cognition.version` 单调递增（`UNIQUE(ticket_id, version)` / `UNIQUE(cognition_id, version)`），保证跨表复合操作——如 `commitTicketBatch`、`commitCognitionBatch`、执行期原子 Follow、`TurnVerdict` 结算落库、纳管状态切换、记忆合并/替换与批量急停冻结——天然原子、无 `await` 竞态。
2. **Append-Only Event Log + 同步物化投影（可仅用日志 100% 恢复当前状态）**：
   - **`Ticket` 与 `Cognition` 均各自维护严格只追加事件日志表**（`ticket_events`、`cognition_events`，由 SQLite `BEFORE UPDATE / BEFORE DELETE` 触发器在数据库层物理禁止 `UPDATE / DELETE`）；
   - 为保证 O(1) 查询与队列/范围索引效率，同库同步维护当前状态物化表 **`tickets`** 与 **`cognitions`**；
   - **单一写入口铁律**：任何对 `Ticket` 或 `Cognition` 的状态修改都**禁止**绕过日志直接 `UPDATE` 物化表，必须在同一次同步 `RiaStorage.transaction()` 内先向 `ticket_events / cognition_events` 追加 1 条不可变事件（经 `INSERT ... RETURNING seq` 获得全局单调不可变日志号 `seq`），再用纯确定性归约函数 `applyTicketEvent(prev, event)` / `applyCognitionEvent(prev, event)`（零 `Date.now()`、零随机、零外部 IO）计算出下一完整状态并校验不变量，最后原子写入物化表对应行；
   - **完全可恢复不变量**：仅凭 `ticket_events`（按 `(ticket_id, version ASC)` 重放）即可 100% 逐字段还原整张 `tickets` 表（含 `attempts[]`、`backgroundWorkIds`、`pendingMessageIds`、`planNotes` 等全部领域字段）；仅凭 `cognition_events`（按 `(cognition_id, version ASC)` 重放）即可 100% 逐字段还原整张 `cognitions` 表。所有指向物化表 `tickets / cognitions` 的外键（`continued_questions.ticket_id`、`cognitions.replaced_by`、`pending_dispatches.ticket_id`、`workspaces.active_profile_ticket_id`、`reflection_runs.ticket_id`）均显式声明为 **`ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED`**（SQLite 仅对 `NO ACTION` 生效延迟外键；`RESTRICT` 总是立即校验）；在开启 `PRAGMA foreign_keys = ON` 下存储层暴露单事务原子的 **`rebuildProjectionsFromLog()`**（无需 `PRAGMA defer_foreign_keys`，按 `DELETE tickets → DELETE cognitions → replay ticket_events → replay cognition_events` 顺序重建并于 `COMMIT` 时统一校验外键完整性，绝不关闭外键约束亦绝不误删 `continued_questions`）与纯只读内存深等价校验 **`verifyLogProjections()`**，供自动化测试、启动诊断与定期反思校验「物化当前态 === 日志重放态」。
3. **Resolve 零副作用 + 统一 Batch 落库**：
   - 整个提案解析阶段（确定性预解析 → Gate & Phase A → `resolveExecutor` 选人）严格只读、**对数据库 0 写入、对硬盘 0 副作用**（`syncWorkspaceProfile` 等维护同步均在事后事件监听器与 Runtime 入口执行，绝不出现在 Resolve 阶段）；
   - 裁决通过后统一经单接口 **`storage.commitTicketBatch({ newTopics?, topicTitleUpdates?, newWorkspaces?, observeExecutors?, tickets?, ticketActions?, expectedVersions? })`** 与 **`storage.commitCognitionBatch({ cognitionEvents, executorTagUpdates?, expectedVersions? })`** 在单个同步事务中原子落盘（建单关联 `planId` 时在同一次同步事务内直读 `plans.notes` 一次性固化不可变 `planNotes`，对 `plans` 表 0 写入）。
4. **编译期读写隔离**：
   - `Supervisor.runtime` 持有完整 `RiaStorage`；
   - `Supervisor.judge`、`Chat`、`Board` 仅注入只读接口 `ReadonlyRiaStorage`；
   - 静态依赖红线禁止 `lib/storage/` 反向依赖任何业务层或 DSH sessionController。

---

## 3. 核心领域数据模型（极简正交设计）

### 3.1 `Topic`（Ticket 与已产单 Plan 共享的唯一标题系统，零异步标题重算）

- 结构：`Topic = { topicId, title, createdAt, updatedAt }`。
- **Plan 展示标题稳定取 `notes` 首行**：`PlanItem` 不存 `title` / `topicId`；某计划关联的 `Topic` 仍由最后一张工单派生用于工单归属，但对外展示标题（`displayTitle`、通知中的计划标题、定时任务标题）统一取 `firstLinePreview(notes)`，不再跟随最后一张工单的 `Topic.title` 跳动；计划阶段推进时应先更新 `notes`（首行保持稳定目标/标题），彻底消除双轨标题与跨存储回写。
- 凡可能影响 **Topic 标题**的入口——**Phase A（新建/Follow 建单）、`TurnVerdict`（回合结算）、Gate（用户显式改名 Topic）**——在既有 LLM 调用中顺带返回可选 `topicTitle?: string | null`（默认 `null` 不改），在同一同步事务内原子更新 `topics.title`；Plan 的 `displayTitle` 不再跟随 Topic 标题，稳定取 `notes` 首行。
- **确定性 Topic 归属（杜绝自由乱合并）**：
  - **新建 `PlanItem`**（写入 `plans` 表）：不创建也不绑定 `Topic`；
  - **新建 `Ticket`**（在 `commitTicketBatch` 同步事务内落盘，**0 写 `plans` 表**；令 `planTopicId = findLastTicketTopicId(planId)`，直接取该 `planId` 最后一张工单的 `topicId`，不单独维护）：
    1. `follows.length === 0 && (planId === null || planTopicId === null)` → 确定性新开 `Topic`；
    2. `follows.length === 0 && planId !== null && planTopicId !== null` → **确定性归属 `planTopicId`**（延续该计划最后一张工单所属 `Topic`，共享同一 `Topic.title`，可顺带微调 `topicTitle`）；
    3. `follows.length >= 1` → 仅在 **`{ 上游所属 Topic } ∪ (planTopicId ? { planTopicId } : ∅) ∪ { 新开 Topic }`** 中择一（允许跨 Topic 保留 `follows`）。

### 3.2 `Ticket`（6 状态 + 清晰字段解耦，严禁易失运行态污染领域日志）

- **状态集（严格 6 状态 = 3 非终态 + 3 终态）**：`'open' | 'running' | 'blocked' | 'done' | 'failed' | 'cancelled'`（其中 `done` 为唯一不可变硬终态，`failed / cancelled` 为软终态；详见 [Ticket × Executor 状态机](ticket-executor-sm.md)）。
- **核心业务字段**：
  - `ticketId: string`、`topicId: string`（外键指向 `topics.topic_id`）
  - `goal: string`、`acceptance: string | null`
  - `attachments: AttachmentRef[]`（默认 `[]`，持久化 Master 侧可读附件路径与元信息，确保 `open` 排队单延迟派发时附件不丢失）
- **`running` 持久化细化字段（易失运行态留在内存、绝不入库）**：
  - **活跃尝试指针单一事实源（`currentAttempt(T)` 纯派生，零顶层双存）**：活跃尝试的 `dispatchMessageId`、`claimedAt` 与 `claimedSeq` 唯一存放于 `attempts.at(-1)`，统一经 `rules.ts` 纯函数 **`currentAttempt(T)`**（`T.status === 'running' ? T.attempts.at(-1) ?? null : null`）与 **`isClaimed(T)`**（`currentAttempt(T)?.claimedSeq != null`）读取：`claimedSeq === null` 表示消息已入队待会话领取，非 `null` 表示会话已单调匹配并领取执行（锚定 `TurnEndSnapshot` 起始边界与后台工作归属，严格隔离前序人类/残留回合的 `turn_end`）；
  - `pendingMessageIds: string[]`（默认 `[]`）：追踪本单尚未领取的派发/中途 `steer` 消息 ID；运行期统一经正交派生视图 **`unclaimedDispatchMessageId(T)`**（未领取初始派发消息 ID）与 **`pendingSteerMessageIds(T)`**（剔除未领派发消息后的中途 `steer` 列表）解耦读取，零 schema 变更即消除两类消息生命周期混杂；
  - `backgroundWorkIds: string[]`（默认 `[]`）：`turn_end` 时若 `TurnVerdict` 判定执行者正等待本尝试产生的异步后台工作（统一涵盖 DSH `run_in_background` 任务与异步 `subagent`）完成再续跑，填入待跟踪的 `id[]` 并**留驻 `running` 占槽**（静默等待宿主唤醒新回合，绝不切 `blocked` 误放后单冲入或打扰用户；持久化守护/Viewer 已交付时照常判 `done`、不填本字段）；
  - **两类纯内存易失态（归 `Supervisor.runtime`，严禁入 `tickets / ticket_events`）**：
    - `activeVerdicts`（`turn_end` 后到 `TurnVerdict` 落库间的 1–3 秒占槽标记，与 `observedSlot` 同为进程内内存态；崩溃后重启时 `T` 仍为 `running`，`reconcileDriver` 回放日志见到 `turn_end` 自动补跑 `TurnVerdict`）；
    - `LiveDecisionSlot` 挂起审批/提问投影（按 `requestId` 索引的实时审批卡片；跨重启存活的 `continued` 问答存于 `control` 表的 `continued_questions`，审批审计写入 `audit.jsonl`，不污染 `ticket_events` 与 `Ticket.version`）。
- **彻底解耦执行者字段（消除三重重载）**：
  - `preferredExecutorId: string | null`：用户显式点名或规则预绑定的静态偏好（供 Phase B P2 使用，绝不参与 FIFO 队列查询）；
  - `executorId: string | null`：**仅在两种状态下非空**——① `status='open'` 正排在 `E` 的 FIFO 队列中；② `status='running'` 占用 `E` 的活跃槽。因此 **`status='open' AND executor_id=E ORDER BY created_at ASC` 100% 纯净等价于 `E` 的就绪 FIFO 队列**！`blocked / failed / cancelled` 恢复或 `reopen` 时优先复用原会话直接查 `attempts.at(-1)?.executorId`。
- **强类型卡点字段（单事实源，零冗余派生列）**：
  - `blockerCode: BlockerCode | null`：有限强类型枚举（`user_paused | need_clarification | choose_executor | executor_interrupted | concurrent_write_conflict | turn_aborted | environment_lost | verdict_unavailable`），供程序逻辑精确分支；**不落冗余 `waitingOn` 列**，统一由 `rules.ts` 纯函数 **`blockerOwner(blockerCode)`** 确定性派生（仅 `'environment_lost' → 'environment'`，其余 7 项均为 `'user'`，`null → null`）；
  - `blockerMessage: string | null`：面向人类展示的具体卡点说明或用户暂停理由。
- **`planId: string | null` + `planNotes: string | null`（软关联计划 + 建单期不可变轻量快照）**：
  - `planId` 为纯字符串软关联（SQLite `tickets.plan_id` 建索引但**不建外键**），软指向轻量 `plans` 表；每张 Ticket 只代表当下真正要执行的即时工作单（立即开跑，或在目标执行者忙时进其 FIFO 队列）；
  - **建单期同事务一次性固化不可变 `planNotes`**：在 `commitTicketBatch` 同步事务中创建带 `planId` 的 Ticket 时（**0 写 `plans` 表**），在同一 SQLite 事务内直读 `plans` 表该计划的 `notes` 原文作为纯 `TEXT` 列写入 `ticket.created` 事件载荷与 `tickets.plan_notes`（建单后 `planId` 与 `planNotes` 均不可改绑、绝不随计划后续改稿回写，无多余 JSON 包装与 `planId` 双存）；即便后续计划修改 `notes` 或完结后从 `plans` 表删行，历史工单仍永久保留「当年建单时的计划 `notes` 快照」供看板对照与反思复盘；
  - 带 `planId` 的工单结算或卡住通知 Chat 时，Supervisor 从 `plans` 表读取该计划的**最新实时态**（含派生展示标题 `Topic.title`、最新 `notes`、`status`、`trigger`）并附带同 `planId` 下全部关联工单的简表（SQLite `WHERE plan_id = ?` O(1) 查询）。
- **`follows: string[]` + `followAppliedAt: number | null`（唯一语义拓扑边）**：
  - 永远只指向**已存在的真实历史 `ticketId`**（天然无环），单字段统一支持线性、返工、分叉（1 对多）与汇合（多对 1），允许跨工作区/跨主机与跨 Topic；
  - `followAppliedAt === null` 为 `open` 期意向边（可修改，看板画虚线）；派发投递成功后同事务置 `followAppliedAt = now` 即冻结生效。
- **执行、调度与审计字段**：
  - `version: number`（每次事件追加单调 +1，与 `ticket_events(ticket_id, version)` 唯一约束对应，同步事务乐观锁校验）
  - `origin`: `'ria' | 'observed'`（人类原生会话直发任务）
  - `driverId`: 所属驱动命名空间（仅 `'dsh'` 本机 DSH、`'dsh:<name>'` 远程 DSH、`'acp:<name>'` ACP 驱动三种形态——ACP 不分本地/远程仅连接命令不同，`<name>` 为稳定逻辑名）
  - `workspaceCwd`: 按 `driverId` 分流规范化后的严格绝对路径（仅 `driverId === 'dsh'` 调本机 `realpathSync`，与 `driverId` 共同构成 `WorkspaceLocator`）
  - `accessMode`: `'read' | 'write'`
  - `inspector: boolean`（默认 `false`，系统内部一次性只读 Inspector 模板标记，仅用于 `onboard / audit`；终态时由 Runtime 确定性清理该临时只读会话，业务工单不设用户侧 `autoArchive`——业务侧事后归档、压缩会话、切回模型与恢复临时权限均统一由 `Plan` + `ria_chat_session` 编排）
  - `inspectorCleanedAt`: `number | null`（仅 `inspector === true` 生效：内部临时只读 Inspector 会话终态归档清理完成后的落盘时间戳，供 `reconcileDriver` 精准补齐重启/断网漏回收的临时 Inspector 会话）
  - `dispatchSpec: { model?: ModelRef; preset?: string } | null`（非空即表示由 Gate & Phase A 结合自然语言 `rule` 产出「在本单 `driverId` 上新建执行者」规格并可选指定 `model` 与 Agent `preset`，供 Phase B P1 零 LLM 照单新建执行者；若规则同时约定做完后归档、压缩或恢复配置，则统一经 `Plan` 收尾步骤执行）
  - `attempts: AttemptRecord[]`（活跃尝试指针 `dispatchMessageId / claimedAt / claimedSeq` 经 `currentAttempt(T)` 派生，当前派发轮次自动重试次数经 `rules.ts` 纯函数 **`autoRetryCount(T)`** 派生，当前连续执行轮次已按需下发的参考资料版本集经 **`deliveredRefKeys(T)`** 派生；轻量 `AttemptRecord = { attemptNo, executorId, dispatchMessageId?: string | null, trigger: 'ria' | 'auto_retry' | 'reopen' | 'human_direct' | 'reference_delivery', deliveredRefKeys?: string[], startedAt, claimedAt?, claimedSeq?, endSeq?, finishedAt?, outcome: AttemptOutcome, error?, summary? }`，其中 `AttemptOutcome = 'running' | 'done' | 'failed' | 'blocked' | 'cancelled' | 'transient_error' | 'reference_requested'`；以 `(executorId, claimedSeq, endSeq)` 作为指向执行者原生会话日志的零拷贝精确区间指针供看板/Chat/反思按需回查中间消息与工具过程，绝不把流式碎片或长篇 `finalReply` 重复塞进 `attempts[]` / `ticket_events`；崩溃防双发意图 `pending_dispatches` 存于 §3.6 运行时控制表、不污染 `Ticket` 与 `ticket_events`）
  - `retryNote: string | null`（`blocked → open` 恢复补充或 `reopen` 附加说明：同执行者 `blocked` 恢复时由 `brief-builder` 仅作单行 ≤200 字的极短增量附在「继续刚才的任务」后（纯续跑语义不重复追加），不重发完整 `TaskBrief`；`reopen` 附加说明仍注入完整 `TaskBrief`；在 `ticket.dispatched` 消费投递后归约清 `null`）
  - `resolution: TicketResolution | null`（终态交付/失败/取消结构化结论，非终态恒为 `null`）
  - `latestReply: string | null`：每次 `turn_end` 结算落库时，**同步将本轮执行者的最终回复原文落盘记入 `Ticket.latestReply`**（同时保留在 `ticket.settled` 事件载荷中供历史回查，不在 `attempts[]` 重复双存；**落盘保护上限 64 KiB**，超限时截断并附 `(executorId, claimedSeq, endSeq)` 指针供 `readTranscript` 回查全量原文，防巨量输出撑爆 `state.sqlite` 与 `ticket_events`），供 Chat 如实转告用户与看板工单详情弹板直接展示。
  - `reviewedAt: number | null`、`reviewedBy: 'user' | 'auto_thread' | null`
  - `finishedAt: number | null`、`createdAt: number`、`updatedAt: number`（全部由归约器严格取自对应 `event.at`，零 `Date.now()`）
  - **事件联动边界**：Ticket 子系统保持 100% 通用纯粹，仅在结算同步事务提交**之后**向外发送只读通知事件 `onTicketSettled(ticket)`，供 `WorkspaceProfileSyncer`、`PlanTriggerEngine`、`ReflectionResultApplier` 等外围业务订阅者执行幂等同步或条件触发（绝不在 Ticket 事务内嵌入业务回调）。
- **Append-Only 日志表 `ticket_events` 与 12 类纯领域归约事件**：
  - 表结构：`ticket_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL, version INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE(ticket_id, version))`，配 `BEFORE UPDATE / BEFORE DELETE` 触发器强制只追加；
  - 完整 12 类纯领域事件（彻底剔除易失运行态与 WAL 意图噪音，确保 `replayTicket(events)` 逐字段等价于物化表 `tickets`）：
    1. `ticket.created`（完整初始字段，含 `topicId / driverId / workspaceCwd / goal / acceptance / attachments / inspector / dispatchSpec`、软关联 `planId` 与建单期一次性固化的不可变 `planNotes`、`retryNote=null`；若建单时任一 `follows` 上游处于 `open / running`，同时写入内部 `waitingUpstream=true` 标记以封口后台建单首次入队前窗口；同批 `cancel` 的老单不写该标记以保留显式顶替语义；`origin='observed'` 直入 `running` 含首条带 `claimedAt / claimedSeq` 的 `attempt`）
    2. `ticket.updated`（修改需求/验收/附件/偏好/未生效 `follows`/`topicId`，或 `blocked → open` 原地恢复并可选记 `retryNote`；当已排队 `open(executorId=E1)` 工单经 `update` 改派执行者或因 `patch` 与原排队执行者不再兼容时，同事件清空 `executorId = null` 解绑出队以重新进入派发判定；**既有工单可由未绑定状态补绑到一个 active `planId`**，storage 同事务补齐 `planNotes`，已绑其他计划则禁止改绑；**仅 planId 补绑特例允许 `running` 工单，`blocked` 工单则 `restore=false`、不隐式恢复**）
    3. `ticket.queued`（排入 `E` 的 FIFO 队列，`status='open', executorId=E`；Follow 等待上游期间附带内部 `waitingUpstream=true` 标记，供非 done 结算时确定性停泊、人类 restore 后清除放行）
    4. `ticket.dispatched`（统一承接 `open → running`、`running` 0ms 原槽瞬态重试、`running` 原槽参考资料按需下发（`trigger='reference_delivery'`，收口前序尝试为 `outcome='reference_requested'` 并合并记录本次及本轮 `turnDeliveredRefKeys` 的 `deliveredRefKeys: ['<cognitionId>@<version>', ...]`）、以及 `blocked → running`（`observedSlot.resume_existing` 与 `continued_reply` 续跑，`trigger='human_direct'`）：置 `status='running'`、清 `retryNote / blockerCode / blockerMessage / reviewed* / backgroundWorkIds`、写 `executorId / pendingMessageIds`、追加新 `AttemptRecord`（含可选 `dispatchMessageId`、`deliveredRefKeys` 与即时领取时的 `claimedAt / claimedSeq`）；当由原槽瞬态重试或参考资料下发衔接前序尝试时，载荷同步携带 `prevOutcome`、`prevEndSeq?`、`prevSummary?`、`prevError?` 以确定性收口前序 `AttemptRecord`；若携带未生效 `follows` 则置 `followAppliedAt=event.at`；同事务清除 `pending_dispatches` 意图行）
    5. `ticket.claimed`（单调匹配 `currentAttempt(T).dispatchMessageId`，从 `pendingMessageIds` 移除该 ID 并写入 `attempts.at(-1).claimedAt = event.at, claimedSeq = seq`）
    6. `ticket.steered`（向 `pendingMessageIds` 追加用户强制中途 `steer` 的 `messageId`，含不支持原生 `steer` 执行者经用户确认后的 `interruptAndContinue` 续跑消息；最佳努力非阻塞 `context_assist` 弱补充不入 `pendingMessageIds`、仅记 `audit.jsonl` 与 `supervisor-events.jsonl`，防回合关闭死等）
    7. `ticket.message_settled`（按 `input_committed / input_discarded` 从 `pendingMessageIds` 单调移除已落地或已丢弃的 `messageId`）
    8. `ticket.background_updated`（更新 `backgroundWorkIds[]`：`TurnVerdict` 判定等待本尝试后台工作（job / 异步 subagent）时写入待跟踪 `id[]`，`background_settled` 完结时写入剩余 `id[]`，始终保持 `running` 占槽）
    9. `ticket.settled`（统一落盘 `done / failed / cancelled / blocked`、清空 `executorId / backgroundWorkIds / pendingMessageIds`、写入 `resolution / blockerCode / blockerMessage / finishedAt` 及 `attempt.endSeq`（其中落 `blocked` 时固定置 `resolution = null, finishedAt = null`；零拷贝区间指针 `(executorId, claimedSeq, endSeq)`，绝不复制中间流式碎片）；**`latestReply` 采用可选补丁语义**：仅当 `payload.latestReply !== undefined`（如 `turn_end` 结算，上限 64 KiB）时更新，省略时保留 `prev.latestReply`，确保 `blocked → cancelled(superseded_by_follow)` 或人工取消绝不抹除原末轮回复；显式按 `attemptMode: 'finalize_current' | 'append_completed' | 'none'` 处理 `attempts[]`（正常 `running` 结算用 `finalize_current`；§5.3 事后归因直接结算与 `open → failed` 投递硬拒用 `append_completed`；`open / blocked` 取消或阻塞用 `none`）、按指定写入或复位 `reviewedAt / reviewedBy`）
    10. `ticket.reopened`（`failed / cancelled → open`，保留历史 `attempts[]` 与上一轮 `latestReply`（直至下轮 `turn_end` 覆写）、更新 `preferredExecutorId` 与 `retryNote`、清空 `resolution / finishedAt / reviewed*`；新轮次 `autoRetryCount(T)` 由纯函数自然归零）
    11. `ticket.reviewed`（写入 `reviewedAt=event.at, reviewedBy`）
    12. `ticket.inspector_cleaned`（仅 `inspector === true`：写入 `inspectorCleanedAt=event.at`）

### 3.3 `Workspace` 与 `Executor`（业务元数据全在 Storage，不在 `lib/executor/`）

- **`workspaces`**：按 **`UNIQUE(driver_id, cwd)`** 唯一索引，维护 `workspaceId`、`name`、`driverId ('dsh' | 'dsh:<name>' | 'acp:<name>')`、`cwd`、`kind ('project' | 'temp')`（建目录动作完成落库后即为 `'project'`，不把动作动词 `'create'` 混入持久化枚举）、`activeProfileTicketId`、`onboardedAt`、`onboardedHead`、`overview`（`profileStatus` 由 `rules.ts` 纯函数 **`workspaceProfileStatus(W)`** 派生：`activeProfileTicketId !== null ? 'profiling' : onboardedAt !== null ? 'ready' : 'unprofiled'`，彻底杜绝状态漂移；`cognitions` 按 `project:<workspaceId>` 索引，天然免疫跨驱动/跨机同名路径碰撞）。
- **`executors`**：维护 `executorId`（本机 `'dsh'` 为原生 `sessionId`，所有非本机驱动含远程 `'dsh:<name>'` 与 `'acp:<name>'` 统一为 `${driverId}:${rawSessionId}`）、`driverId ('dsh' | 'dsh:<name>' | 'acp:<name>')`（`driverKind` 与本机判定由 `rules.ts` 纯函数 **`driverKindOf(driverId)`** 与 **`isLocalDriver(driverId)`** 派生）、`title`、`cwd`（按 `driverId` 规范化）、`mode ('dispatch' | 'observe' | 'unfollowed')`、`sandboxMode ('read-only' | 'workspace-write' | 'danger-full-access' | null)`、`permissionPreset (string | null)`（反映宿主会话真实文件沙箱档位与权限预设，同步支撑 Phase B 只读不接 `write` 单、审批硬护栏与 `ria_chat_session` 审计 `oldValue / newValue`）、`createdBy ('user' | 'ria')`、**`posTags`**（用户锁定正向专长标签，任何自动流程禁止覆盖）、**`negTags`**（与 `posTags` 对称的用户锁定负向禁区标签，如 `['review']`，仅由用户显式指令增删并同事务对齐 `cognitions`，任何 Inspector 自动流程严禁写入或覆盖；绝不做子串/正则硬匹配，仅供 Phase A / Phase B LLM 语义裁决与 P5 安全阀使用）、**`tags`**（由 `inspector_onboard` 自动打标，优先级严格低于 `posTags / negTags`）、`profiledAt`、**`lastObservedSeq`**（**严格定义为已落库事务水位 committed cursor**：仅当事件对应状态已同步提交至 SQLite 时才推进；进入内存 `activeVerdicts / observedSlot` 异步 LLM 窗期间不落盘推进，且不带持久化 `seq` 的带外信号绝不推进，确保崩溃重启 `replaySince` 绝不漏收未决 `turn_end`）、`model: ModelRef | null`、`archived: boolean`（运行期经 `ExecutorEvent(type='meta_changed')` 实时同步 `title / cwd / sandboxMode / permissionPreset / model / archived`，防配置漂移；`mode='unfollowed'` 时移出纳管池、不再建新 `observed` 单，但所有已有在途工单统一延长监听直至跑完结算后自动彻底摘除监听，延长监听期与已有工单无关的消息/回复不再转发；不设单会话代批开关，`observe` 会话代批统一由 `settings.observeAutoApprove` 单一全局开关控制）。

### 3.4 `cognitions`（Append-Only Event Log + 同步物化投影，纯自然语言自持记忆）

长期记忆全量自持在 **`cognition_events`（只追加不可变日志） + `cognitions`（同步物化投影）** 中，全部以纯自然语言 `title + body` 存储、不引入模式匹配 DSL（开关型全局配置如 `settings.observeAutoApprove`、`settings.reflection` 直接存放于 `<riaRoot>/state.json` 的 `settings` 段并在设置页配置）：

- **物化投影当前态结构（`cognitions` 表，不含 `sourceRef`）**：
  `Cognition = { cognitionId, version, scope, kind, source, status, important, title, body, replacedBy, createdAt, updatedAt }`（`cognitionId` 统一采用稳定短 ID，如 `C-01`，与工单 `T-101` 对称；`cognitionId` 仍用于精确索取，`brief-builder` 参考资料目录中项目概览为单条 `REF-overview-<workspaceId>` 条目（不再归入合集），其余按 scope+kind 汇总为合集、不逐条列出成员）
  - `scope`: `'global' | 'user' | 'project:<id>'`
    - **`'global'`**：跨用户、跨项目的全局通用认知与经验（如 Agent 常犯的错误、通用工程/工具避坑经验与协作通病）；
    - **`'user'`**：当前用户的个人偏好、快捷口令、沟通习惯与跨项目个人约定；
    - **`'project:<id>'`**：绑定特定 `workspaceId` 的项目事实、规范、成员分工/禁区路由约定与项目级经验（单个执行者的结构化正/负专长与禁区同时直接投影在 `executors` 的 `posTags / negTags` 字段中，不另设 `executor` 作用域）。
  - `kind`: `'preference' | 'rule' | 'fact' | 'experience'`
  - `source`: `'user' | 'inspector_onboard' | 'inspector_audit'`（条目当前权威归属来源；**`source='user'` 与 `posTags / negTags` 优先级严格高于自动产出**，任何自动流程严禁改写、合并或废弃 `source='user'` 条目）
  - `status`: `'pending_review' | 'active' | 'retired'` + `replacedBy: string | null`（软废弃/被替代/被合并入的目标 `cognitionId`，单纯删除或驳回草稿时为 `null`；**`Inspector audit` 反思产出的 `experience` 由设置页三态策略 `settings.reflection.audit.experiences`（`'review' | 'auto' | 'off'`，默认 `'review'`）控制：`'review'` 先落 `pending_review` 经用户审查确认后才转 `active`，`'auto'` 直接落 `active` 生效，`'off'` 关闭提炼**）
  - `important`: `boolean`（默认 `false`，**完全由用户控制**；仅 `event.source === 'user'` 可置 `true` 或修改，任何 Inspector 自动摸底/反思严禁置 `important=true` 或改动用户重要性标记；向执行者渲染 `TaskBrief` 时，`important=true` 的 `active` 条目直接内联，同时全部 `active` 条目（含已内联的重要条目）渲染为「可用参考资料目录」（项目概览以 `REF-overview-<workspaceId>` 单条独立展示、不再归入合集；其余按 scope+kind 汇总为合集，目录只列项目概览与合集 ID/标题/成员数/更新时间、不逐条列成员），执行者按项目概览 ID 索取返回完整 overview 正文、按合集 ID 索取返回组内全部成员最新完整正文，也兼容按单个 `cognitionId` 精确索取）
  - `title`、`body`（**投影表不存 `sourceRef`**，所有操作的来源、溯源指针与缘由完整保留在 `cognition_events` 日志中，投影保持轻量纯净）
- **Append-Only 日志表 `cognition_events` 与 5 类归约事件（覆盖增、改、合并、审查转正、软删除/废弃全操作）**：
  - 表结构：`cognition_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, cognition_id TEXT NOT NULL, version INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, source TEXT NOT NULL, source_ref TEXT, reason TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE(cognition_id, version))`，配 `BEFORE UPDATE / BEFORE DELETE` 触发器物理禁止改删；
  - 每条事件强制记录 **`source`**（操作来源：`'user' | 'inspector_onboard' | 'inspector_audit'`）、可选 **`source_ref`**（操作溯源指针，如 chat seq、工单号 `T-108`、文件路径或反思 `runId`，仅存日志不进投影）与非空 **`reason`**（本次操作的明确缘由）；
  - 完整 5 类事件（`replayCognition(events)` 100% 逐字段等价于物化表 `cognitions`）：
    1. **`cognition.created`**（新增）：初始化 `scope / kind / status ('pending_review' | 'active') / important (默认 false，仅 source='user' 可置 true) / title / body`，归约写入 `source = event.source, replacedBy = null, createdAt = updatedAt = event.at`；
    2. **`cognition.updated`**（修改）：在 `status !== 'retired'` 下更新 `title / body / scope / kind / important`（非 `'user'` 来源严禁置 `important=true` 或修改 `source === 'user'` 条目）；若操作 `event.source === 'user'` 同步升级当前权威归属 `source = 'user'`；
    3. **`cognition.merged`**（合并）：将一条或多条源条目整合进目标条目（载荷含 `{ mergedFromIds, title, body, scope?, kind?, important? }`），须在同一同步事务 `commitCognitionBatch` 内为每条被并入源条目同步追加 `cognition.retired({ replacedBy: targetCognitionId })` 并记录一致的合并来源与缘由（非 `'user'` 来源严禁合并或废弃任何 `source === 'user'` 条目，亦严禁设置 `important=true`）；
    4. **`cognition.approved`**（审查转正）：仅允许 `event.source === 'user'` 将 `status = 'pending_review'` 草稿转为 `'active'`（可附带微调后的 `title / body / scope / kind / important`，转正后归属升级为 `source = 'user'`，原始创建来源与溯源指针保留于 `cognition.created` 事件链中）；
    5. **`cognition.retired`**（软删除 / 废弃 / 替代）：将 `pending_review | active` 置为 `'retired'` 并可选记录 `replacedBy`（指向替代或合并的目标 `cognitionId`；单纯删除或驳回草稿时为 `null`；非 `'user'` 来源禁止废弃 `source === 'user'` 条目；日志物理不可删，完整保留审计链）。

### 3.5 统一轻量 `Plan`（SQLite 轻量 `plans` 表，与 Todo 合一、无 `plan_events`）

待办（`pending`）与实施/触发中的计划（`active / paused`）统一存放在 `state.sqlite` 的轻量 **`plans`** 表中（`lib/storage/sqlite/plan-repo.ts`，与 `tickets / topics` 共享严格同步 ACID 事务，彻底消除跨文件竞态与丢失更新，同时让 `state.json` 保持纯低频配置），**不设 `plan_events`、不存 `title`、`topicId` 与工作区绑定字段**；计划推进过程中产出的每张 `Ticket` 在建单瞬间同事务自持不可变轻量快照 **`planNotes`**，形成「实时计划在轻量 `plans` 表自由演化、历史快照永久沉淀在 `tickets / ticket_events`」的极简分工：

- **统一结构（`plans(plan_id PK, status, notes, status_reason, trigger_json, created_at, updated_at)`）**：
  ```ts
  interface PlanItem {
    planId: string
    status: 'pending' | 'active' | 'paused' // pending 即待办 Todo（不挂 trigger）；done / cancelled 终结后从 plans 表删行并写入 supervisor-events.jsonl，防表膨胀
    notes: string                           // 纯自然语言 / Markdown 清单，随时可由 Chat 或手工编辑修改，零刚性 steps[] 子表、零人为步数或返工硬上限
    statusReason?: string | null            // paused 时的暂停缘由；pending / active 恒为 null
    trigger?: PlanTrigger | null            // pending 时恒为 null
    createdAt: number
    updatedAt: number
  }
  ```
- **核心契约与边界**：
  - **`pending`（Todo 待办）与 `active` 一体流转**：Todo 无需跨存储迁移；`pending` 严禁挂载 `trigger`，绝不向 DSH `ctx.schedule` 注册任务、绝不在 `reconcileOnBoot` 中误触发；人类回合（`isHumanTurn === true`）发令开工或预约触发器时，直接原地将 `status` 切换为 `'active'`（并按需写入 `trigger`）；系统回调回合仅当该 pending Plan 的 notes 以独立 token 引用本回合 `ticket.settled` 工单、从而被出站通知加入 `activeTurnWakePlanIds` 时，才允许激活它（仍受既有高风险会话步骤校验），其余 pending 不会被自动触发；
  - **无独立 `title` 与 `topicId`（不单独维护，零表间回写）**：对外展示标题与 DSH 定时任务名统一稳定取 **`planDisplayTitle = firstLinePreview(plan.notes)`**（不再按最后一张工单 `Topic.title` 变化）；建单 `commitTicketBatch` 在同一次 SQLite 同步事务内直读 `plans.notes` 写入 `Ticket.planNotes`，对 `plans` 表 **0 写入**；
  - **`status = 'active'` 即用户授权生效的一次性计划（不做周期 Plan）**：仅允许在人类回合（`isHumanTurn === true`）或 DSH 原生周期 `scheduler` 触发回合创建为 `'active'`（人类回合亦可由 `'pending' / 'paused'` 切入 `'active'`）：
    - 当 `trigger == null`：立即生效的动态多步计划（靠关联工单 `tickets.plan_id` 结算回调持续推进）；
    - 当 `trigger != null && trigger.firedAt === null`（armed）：已授权但**正在等待一次性触发条件达成**（尚未点火前**严禁**被无关系统回调提前建单）；
    - 当 `trigger != null && trigger.firedAt != null`（fired）：触发器已点火进入可执行态（严格单调不可逆，绝不重武装；`schedule` 点火后即清理已完结的 DSH 一次性 `scheduleId`）；
    - **周期任务归属 DSH 原生 `ctx.schedule`**：系统不做周期复用的 `Plan`——凡「每天早上 9 点检查昨日报错日志」类周期需求，直接由 DSH 原生 `ctx.schedule` 建周期任务指向 `chatSessionId`（不占 `plans` 表），每次到点触发由 Chat 独立起一个全新的**一次性 `Plan`**（或单张 `Ticket`），各次执行天然隔离、互不卡死；
  - **`status = 'paused'`**（人工暂停或 `ria_chat_stop(mode='pause')` 联动暂停）：急停时可在**单次同步 SQLite 事务内**一并将受影响执行中的 `active Plan` 置为 `'paused'` 并冻结目标 `open` 工单（Fail-safe 零崩溃撕裂窗；若该计划仍持有未清除的 `scheduleId`，随后按受影响 `planId` 逐个顺序持 `withPlanLock(P)`，**先重读复核 `P.status === 'paused'` 且 `scheduleId` 未变更**再异步调 `ctx.schedule.edit({ id: scheduleId, action: 'update', patch: { active: false } }, chatSessionId)`，防误禁期间已被用户恢复的定时任务）；
  - **`done / cancelled`（终态删行）**：计划完结或取消时，同步删除绑定的 DSH `scheduleId`（绝不遗留孤儿定时任务），**从 `plans` 表删除该行**，并将终结记录（含 `planId / outcome / reason / finalNotes`）追加至 `supervisor-events.jsonl`；所有关联历史工单继续永久保留 `planId` 与 `planNotes`。
- **统一一次性触发器模型 `PlanTrigger`（严格单调 `firedAt: null → number`，零冗余状态与周期残留字段，零 Ria 内部定时器）**：
  ```ts
  type ScheduleTiming =
    | { kind: 'at'; at: number }          // 一次性绝对时间戳（ms）
    | { kind: 'after'; afterSeconds: number }

  // firedAt === null 等价于 armed（等待触发）；firedAt != null 等价于 fired（已点火，单调不可逆）
  type PlanTrigger =
    | {
        kind: 'schedule'                  // 一次性定时：「下午2点重构导出接口」「2小时后压测」——100% 委托 DSH 原生 ctx.schedule，零 setTimeout（周期任务直接由 DSH scheduler 每次触发新建独立 Plan）
        timing: ScheduleTiming            // 一次性时间规则（at / after；复用 DSH ctx.schedule）
        scheduleId: string | null         // 绑定的 DSH 原生一次性 ScheduleId（paused 保持 ID 且 active:false；点火或终态即删除清 null）
        triggerVersion: number            // 每次重设/改时递增，防同 scheduleId 改时后旧时刻消息误触
        firedAt: number | null
        deliveryMessageId: string | null  // 首次点火对应的 Chat UserMessage.id，精准区分 returnClaims() 提交前同消息重领 vs 崩溃重复投递
      }
    | {
        kind: 'on_boot'                   // 「等下次 DSH 重启后执行全量回归」——由 reconcileOnBoot 一次性触发
        armedBootId: string               // 武装时当前 Ria 进程 bootId；仅当 currentBootId !== armedBootId && firedAt === null 时触发
        firedAt: number | null
      }
    | {
        kind: 'on_tickets'                // 「等缓存实验验证跑通后合入新策略」「等 T-101 与 T-102 都完后部署」——订阅通用 onTicketSettled 一次性触发
        ticketIds: string[]               // 监听的一张或多张既有真实工单（可跨 Topic / 跨工作区 / 跨主机 / 跨 Plan，无需篡改对方 planId）
        mode: 'all' | 'any'               // 默认 'all'
        match: 'done' | 'terminal'        // 默认 'done'（仅全部/任一达成 done 点火；遇 failed/cancelled/blocked 立即告警不静默烂尾也不误触发）；'terminal' 表示任一终态即点火
        condition: string | null          // 可选自然语言语义条件（如「验证跑通」），点火后由 Chat + Gate 对照监听单 latestReply 语义把关
        firedAt: number | null
      }
    | {
        kind: 'on_driver_ready'           // 「等远端 GPU 主机 / ACP 重连上线后执行压测」——挂接 ExecutorRegistry.onDriverReady 一次性触发
        driverId: string
        firedAt: number | null
      }
  ```

### 3.6 运行时事务控制表（`control-repo.ts`，与只追加领域日志清晰解耦）

承载需要事务持久化与跨重启存活、但不属于领域演进历史的三张极简控制表（同在 `state.sqlite` 内，支持与 `tickets` 共享同步事务，但不进入 `ticket_events`）：
1. **`pending_dispatches`**：`{ ticketId (PK), executorId, dispatchMessageId, payloadJson, commitSeq, dispatchedAt }`
   - 防「`driver.dispatch` 投递成功但事务提交前进程崩溃」双写窗口的轻量 WAL 意图：`payloadJson` 直接序列化完整的 `TicketDispatchedPayload`（覆盖普通派发、`auto_retry` 与 `reference_delivery` 全部字段，恢复期零条件分支直接复用），`commitSeq` 记录同事务应推进的 `executors.last_observed_seq`（若非空）；双锁内先同步写入，投递成功在提交 `ticket.dispatched` 的**同一次同步事务**内删除并推进 `lastObservedSeq`（投递失败即删）；`reconcileDriver` 启动或远端重连时同时核查 `probe().pendingInputIds` 与 `replaySince(lastObservedSeq)` 中是否已落 `input_committed(dispatchMessageId)`（任一命中即直接反序列化 `payloadJson` 幂等补完 `completeDispatch` 防双发；远程 `'dsh:<name>'` `unreachable` 时原地保留；未注册/已退出的 `'acp:<name>'` 立即 Fail-closed 清理）。
2. **`continued_questions`**：`{ callId (PK), ticketId (TEXT NULL, ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED 外键), executorId, questionsJson, createdAt }`
   - 索引跨重启存活的 DSH `askTimed` `ASK_TIMED_OUT` 后台续答项（`ticketId` 允许为 `null` 以完整兼容未建单闲聊回合或 `observedSlot` 分类未返窗内的超时提问，若随后建单/续跑则顺带回填 `ticketId`；延迟外键确保 `rebuildProjectionsFromLog()` 单事务重建 `tickets` 时完整保留且在 `COMMIT` 校验引用；`questionsJson` 与 `probe().continuedQuestions` 及 `ExecutorInteractionRequest(kind='question').questions` 多题数组严格同构，含前台等待期崩溃被 DSH `TOOL_OUTCOME_UNKNOWN` 自动转入 `continued`、由 `reconcileDriver` 从 DSH `userQuestions` 投影双向对账补齐的条目），供 `ria_chat_respond` 经 `driver.answerContinuedQuestion` 补答及原生 `input_committed(origin='continued_reply', callId)` 确定性衔接原工单；在答复完成或关联工单 `cancelled / done` 时同事务核销。
3. **`reflection_runs`**：`{ runId (PK), forDate, ticketId, status ('running' | 'completed' | 'failed'), startedAt, finishedAt, error }`
   - 记录定期反思运行状态与当前活跃 `audit` 工单 `ticketId`（供 `ReflectionResultApplier` 识别 `onTicketSettled`、防止并发双跑、以及设置页展示最近反思状态）。

### 3.7 非事务配置（`state.json`）与按日分文件日志（`logs/YYYY-MM-DD/*.jsonl(.zstd)`）

- **`<riaRoot>/state.json`（`lib/storage/state-config.ts`，纯低频非事务配置、手工编辑友好）**：
  - **定位与硬边界**：只存放不参与多表事务、低频变更的全局配置与逻辑名连接定义；**严禁混入 `plans` 或镜像任何 SQLite 业务实体**（`plans / tickets / topics / workspaces / executors / cognitions` 统一由 `state.sqlite` 托管）。
  - **建议结构（`settings` 项均可在 Web GUI 设置页统一修改）**：
    - `role`: `'master' | 'relay'`（默认 `'master'`）
    - `chatSessionId`: `string | null`（阿汐主 Chat 会话 ID）
    - `settings`:
      - `observeAutoApprove`: `boolean`（单一全局关注代批开关，默认 `false`）
      - `approvalPolicy`: `'default' | 'strict'`（全局审批策略，默认 `'default'`）
      - `contextAssist`: `boolean`（监听会话主动补充说明开关，默认 `false`；开启后当用户在已纳管监听会话中直接下发任务或中途插话时，Chat 可结合完整上下文判断是否确有高价值缺失背景并通过 `ria_chat_tickets(actions:[steer, kind='context_assist'])` 发起补充，经 Supervisor 双层门控后以非强制、仅在开放回合生效的 `ifBusyOnly` 方式投递：DSH 经 `agent.inject()` 绝不误唤醒空闲会话并在异常 `turn/end` 同步 `inbox.remove()` 防残留泄漏，无原生 `steer` 能力的执行者返回 `{ delivered: false }` 零打断）
      - `allowHighRiskSessionOps`: `boolean`（高风险会话运维持久化授权开关，默认 `false`、重启不重置；仅保护 `ria_chat_session` 中的高风险操作——变更既有会话 `sandboxMode / permission`（含 `Plan` 中的临时改权限）以及归档用户原生会话 `createdBy === 'user'`；常规改标题 / 切模型 / 压缩会话 / 归档 `createdBy === 'ria'` 临时会话在用户或关联 `active Plan` 明确授权下经语义 Gate + `audit.jsonl` 放行，不受本开关阻拦）
      - `style`: `{ enabled: boolean; preset: 'concise' | 'warm' | 'formal' | 'playful'; custom: string }`
      - `reflection`（定期反思与 `Inspector audit` 行为设置，全部支持在设置页修改）：
        - `enabled`: `boolean`（启停定期反思，默认 `false`）
        - `cadence`: `'daily' | 'weekly'`（反思频率）
        - `time`: `string`（触发时刻 `HH:MM`）
        - `weekday`: `number`（`1..7`，仅 `weekly` 生效）
        - `audit`: `Inspector audit` 各项巡检与输出行为选择：
          - `experiences`: `'review' | 'auto' | 'off'`（**默认 `'review'`**；`'review'` = 从反复失败/卡住/返工工单提炼 `global / project:<id>` 避坑 `experience` 先落 `pending_review` 草稿，经用户审查确认后才转 `active`；`'auto'` = 提炼后直接落 `active` 生效，仍完整记录于 `cognition_events` 与反思简报；`'off'` = 关闭经验提炼）
          - `cognitionMaintenance`: `'suggest' | 'auto_non_user' | 'off'`（默认 `'suggest'`；发现过时/矛盾/重复认知时的行为：`'suggest'` 仅在简报附证据提议、`'auto_non_user'` 允许自动合并或软废弃非 `source='user'` 条目并完整记入 `cognition_events`、`'off'` 关闭记忆健康巡检；无论哪一档严禁自动触碰 `source='user'` 条目与 `posTags / negTags`）
          - `checkSystemHealth`: `boolean`（默认 `true`，是否执行 `verifyLogProjections()` 与状态不一致/卡死/事件漏收诊断；严禁静默热修掩盖 bug）
          - `includeDevSuggestions`: `boolean`（默认 `true`，是否汇总面向 `dsh-ria` 开发者的改进建议）
          - `notifyChat`: `'always' | 'on_findings' | 'never'`（默认 `'always'`，反思简报推送至 Chat 的时机）
          - `archiveReport`: `boolean`（默认 `true`，是否归档完整反思报告至 `<riaRoot>/reflections/YYYY-MM-DD.md`）
      - `channels`: 外部通道推送暂停状态与摘要字数上限（`maxChars`）等轻量开关
      - `logRetentionDays`: `number`（统一覆盖三类日切日志的保留天数，默认 **`90`**，可在设置页调整期限）
    - `drivers`: 按稳定逻辑名 `<name>` 组织的连接配置（如 `acp: Record<name, { command, args?, env? }>` 不分本地/远程仅连接命令不同、`remoteDsh: Record<name, ...>`），修改连接命令、重启换 PID 或远程 DSH 改地址时直接修改 `state.json` 即可保持 `driverId / executorId` 连续不变。
  - **读写可靠性**：暴露与 `RiaStorage.transaction` 对称的严格同步 `updateStateConfig(mutator)`（拒绝 `AsyncFunction`、防止设置页与工具并发写丢失更新），写盘采用临时文件 + 原子替换（`writeAtomic`，启动时清理遗留 `state.json.tmp-*`）；读取经过纯 `normalize` 校验，对缺失或手工误改的非法字段自动回退安全默认值，绝不将脏值带入控制面。
- **`<riaRoot>/logs/YYYY-MM-DD/*.jsonl(.zstd)`（`lib/storage/daily-logs.ts`，统一按日分目录只追加日志）**：
  - **目录布局与权限**：按 UTC 日期分区 `<riaRoot>/logs/YYYY-MM-DD/`（目录 `0o700`、文件 `0o600`），每行一个 JSON 对象（JSONL），三类日志**统一默认保留 90 天**（可在设置页经 `settings.logRetentionDays` 调整），与 SQLite 内的事务性领域日志 `ticket_events / cognition_events` 清晰分离：
    | 文件名 | 默认保留 | 用途与写盘约定 |
    |---|---|---|
    | `supervisor-events.jsonl(.zstd)` | **90 天** | 控制面过程事件流（派发、steer、触发器点火、计划完结/取消、叫停刹车、对账、通道状态等），每条含 `{ ts, event, ticketId, planId, executorId, actor, reason, payload }`；支持按时间/工单/事件通配符倒序只读查询（单次上限 500 条）；写入失败仅 warn 不抛错 |
    | `judge-context.jsonl(.zstd)` | **90 天** | Gate / Phase A / Phase B / TurnVerdict / ApprovalRisk / ObservedSlot 的 LLM 裁决上下文日志，专供定期反思复盘；写盘管道 **`redact（密钥/password/api_key/authorization 深度脱敏，豁免 promptTokens/totalTokens 等非密钥计数）→ sha256(16 hex) → truncate(32 KiB 保留顶层检索字段) → append`**，单行上限 **32 KiB**（超限截断并标 `truncated: true`），写入失败绝不影响控制面 |
    | `audit.jsonl(.zstd)` | **90 天** | 安全与运维审计日志：工具审批决策（自动代批 `allow_once` / 人类批复 / `hard_deny`）、`ria_chat_forward` 原文转发、`context_assist` 主动补充说明、`interruptAndContinue` 用户确认中断续跑 `steer`、`ria_chat_session` 全部会话配置与运维改动（改标题/切模型/改权限与沙箱/压缩/归档，含 `oldValue / newValue / planId? / reason / actor / outcome`，写前审计失败须拒绝执行）、ACP 子进程脱敏后的 error/warn/fatal `acp.stderr` 诊断摘要、`workspace.attach_failed` 宿主 Workspace 归属失败记录与关键安全开关变更 |
  - **零定时器跨天自动 zstd 压缩与保留清理（`maintainDailyLogs()`）**：
    - **触发时机**：启动期执行一次，并在跨 UTC 日写入检测到日期切换（`todayUtc !== lastObservedUtcDate`）时惰性触发一次（同进程带单飞防重入标记，**严禁使用 `setInterval` / `setTimeout`**）；
    - **跨天自动 zstd 压缩（零外部依赖）**：当日（`todayUtc`）始终保持明文 `.jsonl` 快速追加写；凡已完结的历史 UTC 日期目录（`date < todayUtc`）中尚未压缩的 `.jsonl` 文件自动使用 Node 原生 `node:zlib` 的 `createZstdCompress`（启用帧校验 `ZSTD_c_checksumFlag: 1`，与 DSH 统一且零第三方依赖）异步流式压缩为 **`*.jsonl.zstd`**（`0o600`），采用先写临时文件 `*.jsonl.zstd.tmp-*` → `fsync` → 原子 `rename` 后再删除原 `.jsonl` 的崩溃安全协议（启动期一并清理残留 `*.zstd.tmp-*`），绝不因压缩中途崩溃丢日志；
    - **透明只读查询**：`daily-logs.ts` 读接口同时透明兼容当日明文 `.jsonl` 与历史日 `.jsonl.zstd`（按需流式 `createZstdDecompress` 解压），上层反思与诊断查询无感知；
    - **过期清理**：按 `settings.logRetentionDays`（默认 90 天）自动删除超期 `.jsonl / .jsonl.zstd` 文件及留空的 `YYYY-MM-DD/` 目录。

---

## 4. 纯规则不变量与派生函数（`lib/storage/rules.ts`）

以下不变量与派生函数均为纯同步函数（除本机 `normalizeCwd('dsh', ...)` 调用 `realpathSync` 外其余零 IO，可直接高覆盖率单测）：

1. **零冗余纯派生函数（不在 DB 存冗余列）**：
   - `blockerOwner(blockerCode)`: `'environment_lost' → 'environment'`，其余 7 个 `BlockerCode → 'user'`，`null → null`；
   - `workspaceProfileStatus(W)`: `W.activeProfileTicketId !== null ? 'profiling' : W.onboardedAt !== null ? 'ready' : 'unprofiled'`；
   - `driverKindOf(driverId)` / `isLocalDriver(driverId)`: `driverId === 'dsh' || driverId.startsWith('dsh:') ? 'dsh' : 'acp'`；`isLocalDriver(driverId) = (driverId === 'dsh')`；
   - `currentAttempt(T)` / `isClaimed(T)`: `T.status === 'running' ? T.attempts.at(-1) ?? null : null`；`isClaimed(T) = currentAttempt(T)?.claimedSeq != null`（活跃尝试的 `dispatchMessageId / claimedAt / claimedSeq` 均由此派生）；
   - `runningPhase(T, isVerdictActive)`、`unclaimedDispatchMessageId(T)` 与 `pendingSteerMessageIds(T)`：`runningPhase` 对 `T.status === 'running'` 按 `'unclaimed' > 'verdict' > 'steering' > 'waiting_background' > 'executing'` 纯派生兼容展示子阶段（对外与数据库严格保持 6 状态）；状态机入站匹配与启动对账则按正交投影 `unclaimedDispatchMessageId(T)`、`pendingSteerMessageIds(T)` 与 `backgroundWorkIds` 独立核验（确保后台等待期叠加中途 `steer` 时绝不互相遮蔽）；
   - `autoRetryCount(T)`: 从 `T.attempts` 末尾向前统计本轮内 `trigger === 'auto_retry'` 的条数（穿透 `'reference_delivery'`，遇轮次边界 `'ria' | 'reopen' | 'human_direct'` 终止；`reopen` 开启新尝试时自然归零）；
   - `deliveredRefKeys(T)`: 从 `T.attempts` 末尾向前汇总直至遇到轮次边界 `trigger ∈ {'ria', 'reopen', 'human_direct'}`（穿过 `'reference_delivery'` 与 `'auto_retry'`，避免瞬态重试意外清零）已交付的 `${referenceId}@${version}` 集合（单个成员/项目概览用 `<cognitionId>@<version>`，合集用 `<collectionId>@<collectionVersion>`；按合集交付时同时记录合集键与全部成员键），并在运行期与归属 `ExecutorActor.turn.deliveredRefKeys` 的进程内回合集合（由 `LiveDecisionSlot` 经窄接口 `TurnRefKeyStore` 写入、随 `ExecutorActor.resetTurnContext()` 单点清零，`ObservedSlot` 与 Chat 回合结束均不介入）取并集实现零新表、无硬步数上限的确定性同版本防循环保护（成员/合集版本递增或工单开启新轮次时自动允许重取最新版；单个成员更新使合集版本变化）；
   - `isTriggerFired(trigger)`: `trigger.firedAt != null`（`null` 即 `armed`，非 `null` 即 `fired`）。
2. **`follows`、`planId ↔ planNotes` 与 `PlanItem / PlanTrigger` 校验**：
   - `follows` 仅允许指向已存在且不等于自身的真实 `ticketId`（天然无环）；
   - `planId` 与 `planNotes` 严格成对且建单后不可变：`(T.planId === null) === (T.planNotes === null)`；`planId` 为软关联，建单时目标计划须存在于 `plans` 表且处于 `status === 'active'`（后续计划完结删行后历史工单的 `planId + planNotes` 依然完整有效）；
   - `PlanItem`（存于 `plans` 表，仅含 `'pending' | 'active' | 'paused'` 三态；`done / cancelled` 终结即删行并记入 `supervisor-events.jsonl`）：`notes.trim().length > 0`；`status === 'pending'` 时必满足 `trigger == null && statusReason == null`；`status === 'active'` 时必满足 `statusReason == null`；`trigger.kind === 'on_tickets'` 时 `ticketIds` 须非空且全部命中已存在真实 `ticketId`。
3. **日志可重放等价不变量（`reducers.ts`）**：`applyTicketEvent / applyCognitionEvent` 严格纯函数（零 `Date.now()` / 零外部状态），每次事务写后物化行必与从 `ticket_events / cognition_events` 从头归约结果深等价（由纯只读 `verifyLogProjections()` 在测试与定期反思中校验）；指向 `tickets / cognitions` 的外键声明为 `ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED`，`rebuildProjectionsFromLog()` 在单事务内按 `DELETE tickets → DELETE cognitions → replay ticket_events → replay cognition_events` 于 `COMMIT` 严格保外键重建。
4. **`cognitions` 权限、合并与引用不变量**：
   - `scope` 须严格属于 `'global' | 'user' | 'project:<id>'`；`cognition_events` 每条事件必须填写非空 `reason` 与合法操作 `source`（`source_ref` 仅留事件日志、绝不出现在 `cognitions` 投影中）；
   - **`source === 'user'` 与 `important` 不可越权护栏**：任何非 `'user'` 来源操作严禁对当前 `source === 'user'` 的条目执行 `cognition.updated / cognition.merged / cognition.retired`，亦严禁在任何事件中将 `important` 置为 `true` 或修改用户已设定的 `important` 标记；`cognition.approved` 仅允许 `event.source === 'user'` 将 `pending_review → active`（可同步设置 `important`）；
   - **合并与软废弃引用完整性**：`cognition.merged` 须在同一次同步事务内配对为每条 `mergedFromId` 追加 `cognition.retired({ replacedBy: targetCognitionId })`；`replacedBy !== null` 仅允许在 `status === 'retired'` 时出现且必须指向已存在且不等于自身的 `cognitionId`。
5. **仅末端待阅公式（零冗余列）**：
   ```ts
   needsReview(T) =
     (T.status === 'done' || T.status === 'failed' || T.status === 'blocked')
     && T.reviewedAt === null
     && !existsTicket(X => X.followAppliedAt !== null && X.follows.includes(T.ticketId))
   ```
  - 已阅写入源仅 3 处：执行期 Follow 自动推进（`auto_thread`）、用户手动已阅 / `mark_reviewed`（`user`）、用户显式 `cancel` 工单同步置 `reviewedBy='user'`。
  - **已阅复位不变量**：凡工单重新进入 `open / running`（含 `blocked` 恢复与 `reopen`）或产生新一轮 `done / failed / blocked` 结算，一律强制复位 `reviewedAt = null, reviewedBy = null`，杜绝旧 `blocked` 已阅标记吞掉最终 `done` 交付待阅。
6. **`done` 不可变与 `reopen` 护栏**：
   - `done` 为唯一不可变硬终态；
   - `failed / cancelled` 仅在 `!existsTicket(X => X.followAppliedAt !== null && X.follows.includes(T.ticketId))` 成立时允许显式 `reopen → open`（新轮次以 `trigger='reopen'` 派发，`autoRetryCount(T)` 自然归零）。
7. **状态字段正交不变量（每次写事务落库前校验）**：
   - `status ∈ {'open', 'running'}` ⇒ 必满足 `blockerCode === null`、`blockerMessage === null`、`resolution === null`、`finishedAt === null`；
   - `status !== 'running'` ⇒ 必满足 `backgroundWorkIds.length === 0`、`pendingMessageIds.length === 0`（`currentAttempt(T)` 纯派生为 `null`）；
   - `status === 'blocked'` ⇒ 必满足 `executorId === null`、`blockerCode != null`、`resolution === null`、`finishedAt === null`；
   - `status ∈ {'done', 'failed', 'cancelled'}` ⇒ 必满足 `executorId === null`、`finishedAt != null`、`blockerCode === null`。
8. **持久化分层职责严格分离**：
   - `state.json` 仅存纯低频非事务配置与逻辑名连接定义（同步 `updateStateConfig` 原子写），绝不混入 `plans` 或镜像任何 SQLite 业务数据；
   - `state.sqlite` 统一承载全部事务性业务表：`ticket_events / cognition_events` 与物化表同事务原子提交；轻量 `plans` 表不设 `plan_events` 但与 `tickets / topics` 共享同步 ACID 事务（终态 `done / cancelled` 删行记入 `supervisor-events.jsonl`）；`pending_dispatches / continued_questions / reflection_runs` 作为运行时控制表与领域日志分离；`activeVerdicts` 与 `LiveDecisionSlot` 挂起交互卡片保持纯内存易失态、绝不落库；
   - `logs/YYYY-MM-DD/{supervisor-events,judge-context,audit}.jsonl(.zstd)` 通过 `lib/storage/daily-logs.ts` 按 UTC 日期分目录只追加写入，并于启动期及跨日写入时惰性执行基于 `node:zlib` 的跨天自动 zstd 压缩与默认 90 天保留清理（设置页可调整期限，零外部依赖、严格零定时器），与事务库 `state.sqlite` 职责清晰分离。
