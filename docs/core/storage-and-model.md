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

---

## 2. 三条硬约束

1. **严格同步事务**：`RiaStorage.transaction(fn)` 拒绝 `AsyncFunction`（运行时断言），保证跨表复合操作——如 `commitTicketBatch`、执行期原子 Follow、`dispatch → observe` 降级解绑、记忆替换与批量急停冻结——天然原子、无 `await` 竞态。
2. **Resolve 零副作用 + 统一 Batch 落库**：
   - 整个提案解析阶段（确定性预解析 → Gate & Phase A → 同步即时单 `resolveExecutor`）严格只读、**对数据库 0 写入、对硬盘 0 副作用**；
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

### 3.2 `Ticket`（6 状态 + 正交 `dependsOn / follows`）

- **状态集**：`'open' | 'dispatched' | 'working' | 'blocked' | 'done' | 'failed' | 'cancelled'`（其中 `done` 为唯一不可变硬终态，`failed / cancelled` 为软终态；详见 [Ticket × Executor 状态机](ticket-executor-sm.md)）。
- **`dependsOn: string[]`（100% 纯业务/用户调度依赖）**：
  - 仅表达业务/用户要求的「必须等指定上游全部 `done` 后才能开跑」，彻底移除 `scheduleOnly` 标志位；
  - 系统**永不**把同执行者排队或并发写冲突塞进 `dependsOn`；
  - 允许跨工作区（不同 `canonicalCwd`）与跨 Topic 依赖；绝不传导 Topic 归属、不采对方上下文、不标对方已阅。
- **`follows: string[]` + `followAppliedAt: number | null`（唯一语义拓扑边）**：
  - 彻底移除 `parent_ticket_id`、`planned_follows_json` 与 `supersede_target`，单字段统一支持线性、分叉（1 对多）与汇合（多对 1），允许跨工作区与跨 Topic；
  - `followAppliedAt === null` 为 `open` 期意向边（可修改，看板画虚线）；派发投递成功后同事务置 `followAppliedAt = now` 即冻结生效。
- **执行与审计字段**：
  - `origin`: `'ria' | 'observed'`（人类原生会话直发任务）
  - `workspaceCwd`: 严格 `canonicalCwd`
  - `accessMode`: `'read' | 'write'`
  - `autoArchive`: `'none' | 'on_done' | 'on_terminal'`
  - `inspector?: boolean`（一次性只读 Inspector 模板标记）
  - `executorId`: 绑定或排队目标执行者 ID（同执行者原生 FIFO 排队直接查 `status='open' AND executor_id=E ORDER BY created_at ASC`）
  - `dispatchMessageId`、`pendingMessageIds: string[]`、`attempts: AttemptRecord[]`、`autoRetryCount`
  - `pendingInteraction`: `working` 态轻量审批/提问投影（审批/提问不切出 `working`）
  - `reviewedAt: number | null`、`reviewedBy: 'user' | 'auto_thread' | null`

### 3.3 `Workspace` 与 `Executor`

- **`workspaces`**：按 `exact canonicalCwd` 唯一索引，维护 `workspaceId`、`name`、`cwd`、`kind ('existing' | 'create' | 'temp')`、`profileStatus ('unprofiled' | 'profiling' | 'ready')`、`activeProfileTicketId`、`onboardedAt`、`onboardedHead`、`overview`。
- **`executors`**：维护 `executorId`、`driver ('dsh' | 'acp')`、`title`、`cwd (exact canonicalCwd)`、`mode ('dispatch' | 'observe')`、`observeAutoApprove (boolean)`、`lifecycle ('persistent' | 'ephemeral')`、`createdBy ('user' | 'ria')`、`tags`、`pinnedTags`（用户锁定，任何自动流程禁止覆盖）、`roleNote`、`profiledAt`、`lastObservedSeq`、`model`。

### 3.4 `cognition_entries`（单表自持记忆）

暂不接入外部认知插件（如 `dsh-mnemon`），全量自持在单表 `cognition_entries` 中：
- `scope`: `'user' | 'project:<id>' | 'executor:<id>'`
- `kind`: `'preference' | 'rule' | 'fact' | 'experience'`
- `source`: `'user' | 'inspector_onboard' | 'inspector_audit'`（`source='user'` 与 `pinnedTags` 优先级严格高于自动产出）
- `status`: `'pending_review' | 'active' | 'retired'` + `replacedBy`（软废弃保留审计链；Inspector 反思产出的 `experience` 一律先落 `pending_review`，经用户审查确认后才转 `active`）
- `title`、`body`、`sourceRef`、`structuredRule?`（供 Phase B **P1** 零 LLM 确定性命中）

---

## 4. 纯规则不变量（`lib/storage/rules.ts`）

以下不变量均为纯同步函数（无 IO、可直接高覆盖率单测）：

1. **DAG 检环**：批量建单与 `update(dependsHint)` 联合构图，存在环即在 Resolve 阶段拒绝（`invalid_intent`）。
2. **仅末端待阅公式（零冗余列）**：
   ```ts
   needsReview(T) =
     (T.status === 'done' || T.status === 'failed' || T.status === 'blocked')
     && T.reviewedAt === null
     && !existsTicket(X => X.followAppliedAt !== null && X.follows.includes(T.ticketId))
   ```
   - 已阅写入源仅 3 处：执行期 Follow 自动推进（`auto_thread`）、用户手动已阅 / `mark_reviewed`（`user`）、用户显式 `cancel` 工单同步置 `reviewedBy='user'`。
3. **`done` 不可变与 `reopen` 护栏**：
   - `done` 为唯一不可变硬终态；
   - `failed / cancelled` 仅在 `!existsTicket(X => X.followAppliedAt !== null && X.follows.includes(T.ticketId))` 成立时允许显式 `reopen → open`。
4. **日切审计日志分离**：`supervisor-events` 与 `audit.jsonl`（审批自动放行、原文转发、调试操作审计）通过 `sqlite/logs.ts` 只追加写入，与事务库 `state.sqlite` 物理隔离。
