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
├─ types.ts              # Ticket / Topic / Plan / Workspace / Executor / Cognition / Control 等领域类型
├─ rules.ts              # 纯同步不变量（6 状态机转移、follows/planId 引用校验、needsReview、reopen 护栏，无 IO）
├─ storage.ts            # RiaStorage（可写，含 commitTicketBatch）与 ReadonlyRiaStorage（只读）
└─ sqlite/               # 唯一实现：基于 node:sqlite 操作 <riaRoot>/state.sqlite
   ├─ db.ts              # 连接管理、洁净建表 schema、严格同步 transaction()
   ├─ ticket-repo.ts     # 工单（含 version 乐观校验）、attempts[]、planId、follows+followAppliedAt、执行期 Follow 事务
   ├─ topic-repo.ts      # 极简 Topic { topicId, title, createdAt, updatedAt } 与 Thread 投影
   ├─ workspace-repo.ts  # workspaces（exact (hostId, cwd) 唯一键、profileStatus、activeProfileTicketId、overview）
   ├─ executor-repo.ts   # executors（driverKind/driverId/hostId/cwd、mode、observeAutoApprove、tags/pinnedTags/roleNote、lastObservedSeq）
   ├─ cognition-repo.ts  # 单表纯自然语言 cognition_entries（pending_review / active / retired）
   ├─ control-repo.ts    # settings（含 observeAutoApproveDefault、debugToolsEnabled 等持久化开关）、chatSessionId、continued 问答索引
   ├─ plan-repo.ts       # 统一极简 plans 表（pending = 待办 Todo，active = Chat 动态推进计划，paused / done / cancelled）
   └─ logs.ts            # 只追加日切日志（supervisor-events / audit.jsonl，与事务库分离）
```

---

## 2. 三条硬约束

1. **严格同步事务 + 乐观 `version`**：`RiaStorage.transaction(fn)` 拒绝 `AsyncFunction`（运行时断言），配合 `Ticket.version` 单调递增，保证跨表复合操作——如 `commitTicketBatch`、执行期原子 Follow、`TurnVerdict` 结算落库、纳管状态切换、记忆替换与批量急停冻结——天然原子、无 `await` 竞态。
2. **Resolve 零副作用 + 统一 Batch 落库**：
   - 整个提案解析阶段（确定性预解析 → Gate & Phase A → `resolveExecutor` 选人）严格只读、**对数据库 0 写入、对硬盘 0 副作用**（`syncWorkspaceProfile` 等维护同步均在事后事件监听器与 Runtime 入口执行，绝不出现在 Resolve 阶段）；
   - 裁决通过后统一经单接口 **`storage.commitTicketBatch({ newTopics?, topicTitleUpdates?, tickets?, ticketActions? })`** 在单个同步事务中原子落盘。
3. **编译期读写隔离**：
   - `Supervisor.runtime` 持有完整 `RiaStorage`；
   - `Supervisor.judge`、`Chat`、`Board` 仅注入只读接口 `ReadonlyRiaStorage`；
   - 静态依赖红线禁止 `lib/storage/` 反向依赖任何业务层或 DSH sessionController。

---

## 3. 核心领域数据模型（极简正交设计）

### 3.1 `Topic`（极简元信息，零异步标题重算）

- 结构：`Topic = { topicId, title, createdAt, updatedAt }`。
- 彻底移除旧版 `desc`、`titleLocked` 及异步 `proposals` 重算链路。
- 凡可能影响标题的入口——**Phase A（新建/Follow 建单）、`TurnVerdict`（回合结算）、Gate（用户显式改名）**——在既有 LLM 调用中顺带返回可选 `topicTitle?: string | null`（默认 `null` 不改），在同一同步事务内原子更新。
- **两步就地确定 Topic 归属（杜绝自由乱合并）**：
  1. 无语义上游（`follows.length === 0`）→ 确定性新开 Topic；
  2. 有语义上游（`follows.length >= 1`）→ 仅在 **`{ 上游所属 Topic } ∪ { 新开 Topic }`** 中择一（允许跨 Topic 保留 `follows`）。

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
- **`planId: string | null`（可选动态计划归属，取代静态期货 `dependsOn`）**：
  - 指向 `plans.plan_id`；系统**彻底取消静态期货 `dependsOn` 建图**，每张 Ticket 只代表当下真正要执行的单子（立即开跑，或在目标执行者忙时进其 FIFO 队列）；
  - 带 `planId` 的工单结算或卡住通知 Chat 时，Supervisor 自动附带该 `Plan` 全文与同 `planId` 下全部关联工单的简表（O(1) 索引查询，无 JSON 数组同步问题）。
- **`follows: string[]` + `followAppliedAt: number | null`（唯一语义拓扑边）**：
  - 永远只指向**已存在的真实历史 `ticketId`**（天然无环），单字段统一支持线性、返工、分叉（1 对多）与汇合（多对 1），允许跨工作区/跨主机与跨 Topic；
  - `followAppliedAt === null` 为 `open` 期意向边（可修改，看板画虚线）；派发投递成功后同事务置 `followAppliedAt = now` 即冻结生效。
- **执行、调度与审计字段**：
  - `version: number`（每次变更单调 +1，同步事务乐观锁校验）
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
  - `latestReply: string | null` 与 `AttemptRecord.finalReply?: string`：每次 `turn_end` 结算落库时，**同步将本轮执行者的完整最终回复原文落盘记入 Ticket**（与 `resolution.summary` 并存，不区分普通派单或 `forward` 自动建单），供 Chat 如实转告用户与看板工单详情弹板直接展示。
  - `pendingInteractions`: `PendingInteraction[]`（默认 `[]`，按 `requestId` 索引的 `running` 态轻量审批/提问投影数组；支持同一 Turn 并行发起多个不同 `requestId` 的待批项，审批/提问不切出 `running`）
  - `reviewedAt: number | null`、`reviewedBy: 'user' | 'auto_thread' | null`
  - **事件联动边界**：Ticket 子系统保持 100% 通用纯粹，仅在结算同步事务提交**之后**向外发送只读通知事件 `onTicketSettled(ticket)`，供 `WorkspaceProfileSyncer` 等外围业务订阅者执行幂等同步（绝不在 Ticket 事务内嵌入业务回调）。

### 3.3 `Workspace` 与 `Executor`（业务元数据全在 Storage，不在 `lib/executor/`）

- **`workspaces`**：按 **`UNIQUE(host_id, cwd)`** 唯一索引，维护 `workspaceId`、`name`、`hostId`、`cwd`、`kind ('existing' | 'create' | 'temp')`、`profileStatus ('unprofiled' | 'profiling' | 'ready')`、`activeProfileTicketId`、`onboardedAt`、`onboardedHead`、`overview`（`cognition_entries` 按 `project:<workspaceId>` 索引，天然免疫跨机同名路径碰撞）。
- **`executors`**：维护 `executorId`（本机 `'dsh'` 为原生 `sessionId`，所有非本机驱动含远程 `'dsh:<nodeId>'` 与 `'acp:<instanceId>'` 统一为 `${driverId}:${rawSessionId}`）、`driverKind ('dsh' | 'acp')`、`driverId ('dsh' | 'dsh:<nodeId>' | 'acp:<instanceId>')`、`hostId`、`title`、`cwd`（按 `hostId` 规范化）、`mode ('dispatch' | 'observe' | 'unfollowed')`、`observeAutoApprove (boolean)`、`createdBy ('user' | 'ria')`、`tags`、`pinnedTags`（用户锁定，任何自动流程禁止覆盖）、`roleNote`、`profiledAt`、`lastObservedSeq`、`model`（`mode='unfollowed'` 时移出纳管池、不再建新 `observed` 单，但已派单善始善终跑完后自动彻底摘除该会话监听）。

### 3.4 `cognition_entries`（单表纯自然语言自持记忆，零规则 DSL）

暂不接入外部认知插件（如 `dsh-mnemon`），全量自持在单表 `cognition_entries` 中，**彻底移除 `structuredRule` 及易碎的模式匹配 DSL**（开关型全局配置如 `observeAutoApproveDefault` 直接存放 `settings` 表）：
- `scope`: `'user' | 'project:<id>' | 'executor:<id>'`
- `kind`: `'preference' | 'rule' | 'fact' | 'experience'`
- `source`: `'user' | 'inspector_onboard' | 'inspector_audit'`（`source='user'` 与 `pinnedTags` 优先级严格高于自动产出）
- `status`: `'pending_review' | 'active' | 'retired'` + `replacedBy`（软废弃保留审计链；Inspector 反思产出的 `experience` 一律先落 `pending_review`，经用户审查确认后才转 `active`）
- `title`、`body`、`sourceRef`

### 3.5 统一极简 `plans`（待办 Todo + 动态推进计划一轨统一）

- **`plans`**（`plan-repo.ts`）：极简单表 `{ planId, title, notes, status: 'pending' | 'active' | 'paused' | 'done' | 'cancelled', topicId: string | null, workspaceHostId: string | null, workspaceCwd: string | null, createdAt, updatedAt }`：
  - **`notes` 为纯自然语言 / Markdown 清单**：记录目标、模块步骤、验收与返工笔记，Chat 可随真实执行结果自由增删改，零刚性 `steps[]` 子表、零人为步数或返工硬上限字段；
  - **`status = 'pending'` 即普通待办（Todo）**：机制级硬隔离——绝不作为系统回调回合的建单授权，也绝不被 `reconcileOnBoot` 唤醒；用户要求开工时直接转 `active`（或单步直派后标 `done`）；
  - **`status = 'active'` 即用户授权由 Chat 动态推进的计划**：仅允许在人类回合（`isHumanTurn === true`）创建为 `active` 或由 `pending / paused` 切回 `active`；工单关联通过 `tickets.plan_id` 单向索引，零冗余数组同步；`ria_chat_stop(mode='pause')` 暂停相关工单时同步将关联 `active Plan` 置为 `paused`。

---

## 4. 纯规则不变量（`lib/storage/rules.ts`）

以下不变量均为纯同步函数（无 IO、可直接高覆盖率单测）：

1. **`follows` 与 `planId` 引用存在性校验**：`follows` 仅允许指向已存在且不等于自身的真实 `ticketId`（天然无环，彻底取消 DAG 检环）；`planId` 非空时须命中已存在的 `Plan`。
2. **仅末端待阅公式（零冗余列）**：
   ```ts
   needsReview(T) =
     (T.status === 'done' || T.status === 'failed' || T.status === 'blocked')
     && T.reviewedAt === null
     && !existsTicket(X => X.followAppliedAt !== null && X.follows.includes(T.ticketId))
   ```
  - 已阅写入源仅 3 处：执行期 Follow 自动推进（`auto_thread`）、用户手动已阅 / `mark_reviewed`（`user`）、用户显式 `cancel` 工单同步置 `reviewedBy='user'`。
  - **已阅复位不变量**：凡工单重新进入 `open / running`（含 `blocked` 恢复与 `reopen`）或产生新一轮 `done / failed / blocked` 结算，一律强制复位 `reviewedAt = null, reviewedBy = null`，杜绝旧 `blocked` 已阅标记吞掉最终 `done` 交付待阅。
3. **`done` 不可变与 `reopen` 护栏**：
   - `done` 为唯一不可变硬终态；
   - `failed / cancelled` 仅在 `!existsTicket(X => X.followAppliedAt !== null && X.follows.includes(T.ticketId))` 成立时允许显式 `reopen → open`。
4. **状态字段正交不变量（每次写事务落库前校验）**：
   - `status !== 'running'` ⇒ 必满足 `claimedAt === null`、`claimedSeq === null`（历史领取时间存于 `attempts[]`）、`verdictPending === false`、`backgroundJobIds.length === 0`、`pendingMessageIds.length === 0`、`pendingInteractions.length === 0`；
   - `pendingDispatch !== null` ⇒ 仅允许在 `status === 'open'` 或 `status === 'running' && verdictPending === true`（0ms 原槽重试 handoff 期）短暂持有；
   - `status === 'blocked'` ⇒ 必满足 `executorId === null`、`waitingOn != null`、`blockerCode != null`；
   - `status ∈ {'done', 'failed', 'cancelled'}` ⇒ 必满足 `executorId === null`、`finishedAt != null`。
5. **日切审计日志分离**：`supervisor-events` 与 `audit.jsonl`（审批自动放行、原文转发、调试操作审计）通过 `sqlite/logs.ts` 只追加写入，与事务库 `state.sqlite` 物理隔离。
