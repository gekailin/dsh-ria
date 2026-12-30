# 案例 02：派发单任务（已有 / 新建 / 临时工作区 + 选执行者 + 回合结算）

> **典型用户原话**：
> - 「让阿程做一下工单导出功能」（已有工作区 + 指定执行者，主流程）
> - 「做一个日志脱敏工具」（独立新工具 → 默认先确认目录名与落盘方式，有约定则直建）
> - 「调研一下本地向量检索方案」（发现与已接管 `memory-manager` 领域相关 → 先问一句是否结合现状调研；无关联则直接落 `temp`）
> - 「跑一下缓存命中率对比实验」（独立实验 → `temp` 临时隔离工作区，会话默认不归档以承接后续强相关任务）
>
> **状态**：已定稿（与 [architecture.md](../architecture.md) 同步）
> **涉及要点**：统一双桶即时工单工具 **`ria_chat_tickets({ create?, actions?, chatContext? })`**（含 `update / steer / cancel / reopen / mark_reviewed`；独立叫停走 **`ria_chat_stop`**；会话运维走 **`ria_chat_session`**；多步动态编排、待办、一次性触发与事后归档/压缩收尾统一交 **`ria_chat_plan`**）、`Plan / follows / Topic` 极简正交设计（`Plan` 存于 `state.sqlite` 轻量 `plans` 表不设 `plan_events`，`pending` 即 Todo 待办，不存 `title / topicId`，对外标题稳定取 notes 首行；带 `planId` 建单同事务固化不可变 `planNotes`，既有工单可通过 update patch.planId 补绑 active Plan；单字段 `follows + followAppliedAt`；极简 `Topic { topicId, title, createdAt, updatedAt }` 随 Phase A / `TurnVerdict` / Gate 顺带更新、零额外 LLM 重算；`ticket_events` 只追加日志 100% 还原现态）、Gate+Phase A（直接产出 `dispatchSpec`）+ `resolveExecutor` 全解析阶段对库零写入、统一批量落库接口（`commitTicketBatch`）、Phase B 六级确定性优先选人漏斗（含 `sandboxMode` 与 `supportsImages` 过滤，`idle/busy` 仅作多候选参考；并发写靠 `concurrentPeers` 提示词与明显撞车 `ask`）、Ticket 子系统 6 状态（`open / running / blocked / done / failed / cancelled`，用 `currentAttempt(T)` / `backgroundWorkIds` 加内存 `activeVerdicts` / `LiveDecisionSlot` 细化 `running`）+ 单向毫秒双锁（`withTicketLock → withExecutorLock`，含运行时锁序防死锁断言、`activeVerdicts` 统一退场水位推进与已落库水位 `lastObservedSeq`）、`preferredExecutorId / executorId` 解耦、0ms 瞬态续跑（原会话仅发极简「继续」句）、用户直发 `origin='observed'` 经 `observedSlot` 6 条防竞态机制实时建单 + 事后归因兜底、`temp` 会话默认保留且可续接强相关任务、`brief-builder` 无侵入组装、`TurnVerdict` 结算（上限 64 KiB `latestReply`）+ 末端待阅。

---

## 1. 前置现场（Mock 环境）

承接案例 01 摸底完成后的现场状态：

| 工作区 | `WorkspaceLocator = (driverId, cwd)` | 派生状态 `workspaceProfileStatus(W)` | 已登记会话（`exact (driverId, cwd)`） |
|---|---|---|---|
| `ticket-system` | `('dsh', '/home/dev/proj/ticket-system')` | `'ready'` | `sess_cheng`（「阿程」，`dispatch`，`sandboxMode='workspace-write'`，空闲，`tags=['backend','api','state-machine']`）<br>`sess_wen`（「阿文」，`dispatch`，`sandboxMode='workspace-write'`，空闲，`tags=['docs','openapi']`）<br>`sess_ce`（「阿测」，`dispatch`，`sandboxMode='workspace-write'`，空闲，`tags=['testing','regression']`） |
| `memory-manager` | `('dsh', '/home/dev/proj/memory-manager')` | `'ready'` | `sess_mem1`（「向量索引优化」，`dispatch`，`sandboxMode='workspace-write'`，空闲，`tags=['vector','indexing','storage']`） |
| `sandbox-test` | `('dsh', '/home/dev/proj/sandbox-test')` | `'ready'` | `sess_tmp`（「临时压测」，`observe`，`sandboxMode='workspace-write'`，空闲，`tags=['benchmark']`） |

另外假设：
- 临时工作区根目录：`scratchRoot = <riaRoot>/scratch`（Ria 内置隔离目录，不注册为用户正式 DSH 工作区）；
- 长期记忆中已存在 1 条分工/归档规则（供验证规则钩子）：「`memory-manager` 项目的 code review 任务都派给新建的执行者，模型用 `deepseek v4 pro (max)`，做完 review 后归档」；
- 当前无活跃未完结的相关 Topic，也无正在并行的 `write` 工单。

---

## 2. Chat 工具契约与统一二元 Gate

沿用案例 01 确立的正交设计，所有即时工单创建与变更统一收敛到双桶工具 **`ria_chat_tickets`**（本案例聚焦 `create` 桶，即时建单立即进入派发；动态计划推进与待办统一走 **`ria_chat_plan`**，详见 [案例 03](03-serial-deps-and-follow.md)）：

```ts
ria_chat_tickets({
  create?: Array<{
    goal: string                // 忠实用户原话的任务目标
    acceptance?: string         // 合理且不越界的验收标准（可留空由 Supervisor 结合项目画像补全）
    workspaceHint?: string      // 用户提及的工作区名 / 路径 / 新建或临时意向（声明式线索）
    executorHint?: string       // 用户指定的执行者名 / 新建 / 模型 / 归档意向
    followsHint?: string[]      // 语义接棒线索（强绑定 Topic 归属，永远指向已存在的真实历史单，前置可处 done/failed/blocked）：已知 ticketId / 任务或主题描述
    planId?: string             // 可选：关联动态推进计划或待办（Plan）
    attachments?: Array<{ path: string; mime: string; name?: string }>
  }>,
  actions?: Array<{ action: 'update' | 'steer' | 'cancel' | 'reopen' | 'mark_reviewed'; ticketId: string; kind?: 'user' | 'context_assist'; message?: string; reason?: string; patch?: { goal?: string; acceptance?: string; executorHint?: string; followsHint?: string[]; accessMode?: 'read' | 'write'; attachments?: Array<{ path: string; mime: string; name?: string }>; topicId?: string } }>,
  chatContext?: string          // 统一可选自然语言背景线索（≤300 字：目录约定、归档要求、别名、显式主题命名/改名、对话背景）
})
```

### Chat 侧调用约束与「`Plan` / `follows` / `Topic` 正交定型」
1. **纯声明式 Hint，直呼即提交、不无谓预查**：`workspaceHint / executorHint / followsHint` 全部为声明式线索（零强耦合内部 ID）。用户原话明确（如「让阿程做一下工单导出功能」「阶段 1 可以了，接着做阶段 2」）时，Chat 直接提交 `ria_chat_tickets`，**不先调用** `ria_chat_query`；遇到「先 A 后 B 再验收」的多步/条件编排时，先调 `ria_chat_plan(create, status='active')` 并只派当前就绪单 A，待 A 结单通知带回 `Plan` 后再动态建 B（见案例 03）。仅当用户使用高度模糊指代且当前上下文无法辨识时，才先查 `ria_chat_query`。
2. **用 `chatContext` 传背景，严禁越权决策**：Chat 仅传达声明式字段；若长对话里存在用户先前的约定或口头要求（如目录约定、归档要求、显式给 Topic 命名/改名），写入自然语言 `chatContext`（≤300 字），由 Supervisor 结合 `RecentUserBuffer` 与长期记忆交叉核实，不擅自加码范围、不编造路径、不硬塞底层标志位。
3. **`Plan` / `follows` / `Topic` 正交极简定型（杜绝 Topic 乱飞与空 Topic 污染）**：
   - **即时工单与动态编排**：每张 Ticket 只代表当下真正要派发或排队的真实工作单；需要等某单结果或带分支/返工的多步任务，一律由 **`Plan(status='active')` + Chat 动态建单**驱动（待办备忘则存放在同一 SQLite 轻量 `plans` 表的 `status='pending'` 行，不设 `plan_events`、不创建空 `Topic`，发令开工时原地切为 `status='active'`）；
   - **`follows: string[]` + `followAppliedAt: number | null`（唯一语义拓扑边）**：永远只指向已存在的真实历史 `ticketId`（天然无环），单字段统一表达线性、返工、分叉（1 对多）与汇合（多对 1）；`followAppliedAt === null` 为排队期意向边（`open` 期可改，看板画虚线），派发成功同事务置 `followAppliedAt = now` 即冻结生效；末端叶节点 = 没有任何已生效 `follows` 指向它的工单；
   - **极简 Topic 归属（由最后一张关联单派生 `planTopicId`，零回写、零图论推理）**：
     1. 令 `planTopicId = findLastTicketTopicId(planId)`（直接查该 `planId` 最后一张创建工单所属 `topicId`，不在 `plans` 表单独存储也不维护绑定关系）；
     2. **无上游（`follows.length === 0`）** → 若 `planId !== null && planTopicId !== null` 则确定性归属 `planTopicId`（延续该计划最新 `Topic`）；否则确定性新开 Topic（绝不凭“看起来像”自由 `attach` 已有 Topic）；**有上游（`follows.length >= 1`）** → 仅可在 **`{ 这些上游工单所属的 Topic } ∪ (planTopicId ? { planTopicId } : ∅) ∪ { 新开 Topic }`** 中择一（常态沿用其中一个上游 Topic；若需求已演化为独立大目标或跨多主题汇合，也可新开 Topic 并照常保留跨 Topic `follows`）；
   - **极简 Topic 元信息（零额外重算 LLM、单事务同步落库）**：
     - `Topic = { topicId, title, createdAt, updatedAt }`（工单与 Topic 标题系统，Plan 的 `displayTitle` 稳定取 notes 首行，不随 Topic 跳动）；
     - 凡可能影响 **Topic 标题**的入口——**Phase A（新建/Follow 建单）、`TurnVerdict`（回合结算）、Gate（用户显式改名 Topic）**——本身都在执行 LLM 且输入已带旧 `topic.title`，直接顺带返回 `topicTitle?: string | null`（默认 `null` 保持不变），在同一次同步 SQLite 事务内原子更新 `topic.title`；Plan 的 `displayTitle` 稳定取 `notes` 首行，不随 Topic 跳动；
      - **零库副作用解析 + 统一 Batch 同步落库**：整个 ticket resolve 阶段（预解析 → Gate & Phase A → `resolveExecutor`）**对数据库 0 写入**；落库统一收口到单个批量事务接口 **`storage.commitTicketBatch({ newTopics?, topicTitleUpdates?, newWorkspaces?, observeExecutors?, tickets?, ticketActions?, expectedVersions? })`**（建单、调单与纯改名复用同一同步事务，先落 `ticket_events` 再同事务更新物化 `tickets`；带 `planId` 时在同事务内直读 `plans.notes` 一次性固化写入不可变 `Ticket.planNotes`，对 `plans` 表 0 写入）；
   - 由此取消 Chat 自由 `topicHint`：用户说「继续工单导出那个事」时直接填进 `followsHint`，显式给主题命名/改名则放进 `chatContext`（或纯改名动作）。

### 统一二元裁决（`approve / reject`）与「Resolve 阶段对库 0 影响 + Batch 同步落库」
- **纯函数复用、零额外复杂度**：整个 ticket resolve 阶段（预解析 → Gate & Phase A → `judge.resolveExecutor`）严格只读、**对数据库 0 写入、对硬盘 0 副作用**；`judge.resolveExecutor(ticketDraftOrTicket, snapshot)` 同时服务于**建单 Resolve 期**与**恢复重派期（`update / reopen` 原执行者失效时）**两条入口：
  - **建单 Resolve 期**：依次跑完「硬规则预解析 → Gate & Phase A → `resolveExecutor`」；只要任一步需用户拍板，直接返回 `reject(code='need_user_confirm', ...)`——**数据库零脏单、硬盘零脏目录**；全部明确后返回 `approve(resolvedBatchPlan)`（随附读时版本摘要防 Gate 期间并发漂移），由 Runtime 通过 `storage.commitTicketBatch(...)` 单事务同步落库后立即交给 Ticket 子系统派发（目标 `E` 若已有活跃占位则记 `executorId = E` 稳态留 `open` 按 `createdAt` 排队；否则不检人类 `idle` 直接 `queue` 投递，先写 `pending_dispatches` 意图，投递成功再同事务删意图并落 `running`（`currentAttempt` 记 `claimedAt=null`），单调匹配领取后置 `claimedAt=now`）。
  - **恢复重派期**（`update / reopen` 检查 `attempts.at(-1).executorId` 复用前置优先于 Phase B P1..P6；若不满足需重选且 `resolveExecutor` 返回 `ask`）：因工单已在库中，确定性切入 **`blocked(blockerCode='choose_executor')`**（派生 `blockerOwner='user'`）并通知 Chat。
- **单工单在途 + 不检人类 `idle`**：同执行者多张 Ria 工单排队直接利用 SQLite `status='open' AND executor_id=E ORDER BY created_at ASC`（100% 纯净 FIFO），任意时刻每个 Executor 物理线上至多 1 张活跃 Ria 工单（含内存 `activeVerdicts` 占槽）；无活跃占位时（哪怕正在跑人类短闲聊回合）直接 `queue` 投递。
- **二元裁决返回约定**：
  - **`approve(resolvedDispatchPlan)`**：全部明确，Runtime 照单原子落地；
  - **`reject({ ok: false, code, reason, question?, options?, candidates? })`**：不写库、不建目录：
    - `code: 'invalid_intent'`：Chat 误把纯问答当派活、遗漏约束/擅自加码、或参数非法 → Chat 当轮修正重调（或直接回答用户）；
    - `code: 'need_user_confirm'`：用户原话存在歧义、新项目目录/落盘方式未约定、通用调研与已有工作区领域相关需确认、指定执行者找不到/重名/已归档/跨仓、或 Phase B 候选难分高下 → 禁止 Chat 猜测重调，由 Chat 把清晰选项问给用户拍板后再重新发起。

---

## 3. 四类单任务场景端到端流程

### 3.1 主流程：已有工作区 + 指定执行者（「让阿程做一下工单导出功能」）

```text
用户发话：「让阿程做一下工单导出功能」
  │
  ├─ [Step 1] Chat 层内存热更新（零磁盘读）
  │    · RecentUserBuffer 实时记录该条 user/message（seq, turn, channel, text）
  │
  ├─ [Step 2] Chat 一步提交声明式 Intent
  │    · ria_chat_tickets({
  │        create: [{ goal: '实现工单导出功能', executorHint: '阿程' }]
  │      })
  │
  ├─ [Step 3] Resolve 阶段：预解析 + Gate & Phase A + Phase B 预判（全程对库 0 写入）
  │    · 确定性预解析：按 executorHint='阿程' 检索已纳管会话 → 唯一命中 sess_cheng
  │      （mode='dispatch', canonicalCwd='/home/dev/proj/ticket-system'）
  │    · 只读加载目标工作区已同步画像（T_onb 结算时已由 onTicketSettled 监听器异步幂等同步；Resolve 阶段严格 0 写库）
  │    · 注入上下文：RecentUserBuffer + 已接管工作区 overview 摘要 + 近期活跃 Topics/temp 工作区
  │      + 命中长期记忆 + 同 cwd 在跑工单 + 可选 chatContext
  │    · Gate & Phase A 一次 LLM 裁决：
  │        - Gate 核验：确为真实派活、未篡改原意
  │        - Phase A 输出：
  │            workspace     = { kind: 'existing', projectId: 'ticket-system', cwd: '/home/dev/proj/ticket-system' }
  │            accessMode    = 'write'
  │            acceptance    = '实现工单数据导出接口，并通过 npm run typecheck 与 npm test'
  │            topic         = { mode: 'create', title: '工单导出功能' }
  │    · Phase B 纯函数预判 resolveExecutor()（零 LLM 命中 P2）：
  │        - 用户直呼 sess_cheng，exact cwd 匹配、mode='dispatch'、无同仓写冲突 → dispatch(sess_cheng)
  │          （注：不再校验 sess_cheng 是否 idle，即使正忙决策不变）
  │    · 全部明确 → Gate 返回 approve(resolvedBatchPlan)（本步结束仍对库 0 写入）
  │
  ├─ [Step 4] Batch 原子同步落库 + Ticket 子系统直派（queue 投递，open → running）
  │    · 预先生成本批 ticketId = 'T-101'、topicId = 'TP-01'
  │    · storage.commitTicketBatch() 单事务原子同步写入：
  │        - Topic TP-01（title='工单导出功能'）
  │        - Ticket T-101（status='open', topicId='TP-01', driverId='dsh', workspaceCwd='/home/dev/proj/ticket-system'）
  │    · 锁外经 Supervisor runtime/brief-builder 组装无侵入 DispatchPayload（goal / acceptance / cwd /
  │      accessMode='write' / important=true 认知内联 + 项目概览单条与按 scope+kind 自动分组的可用参考资料目录 / concurrentPeers 并发提示）
  │    · Ticket 子系统直接派发（毫秒级快锁，零 LLM）：
  │        - withTicketLock(T-101) → withExecutorLock(sess_cheng)：
  │            · 若 sess_cheng 已有活跃占位（running 单或 observedSlot）→ 记 T-101.executorId = sess_cheng 稳态留 open（按 createdAt FIFO）
  │            · 若 sess_cheng 无活跃占位（不检人类 idle）→ 先同锁写入控制表 pending_dispatches 意图，再分配 dispatchMessageId 直接 queue 投递
  │            · 投递成功才同事务删 pending_dispatches 并提交 ticket.dispatched 置 T-101 为 running（currentAttempt 记 dispatchMessageId=M_d, claimedAt=null, claimedSeq=null；硬拒则直接 open → failed），登记 pendingMessageIds = [M_d]
  │
  ├─ [Step 5] Chat 秒级回复用户（阶段一派发回执）
  │    · 「已建单 T-101（工单导出功能），已发给 阿程（ticket-system），完成后第一时间把结果带给你。」
  │
  └─ [Step 6] 执行者侧单调 messageId 匹配（置 claimedAt）+ 锁外 TurnVerdict 结算（零定时器）
        · 执行者侧按单调 seq 匹配到 input_committed(M_d)：
            → 在毫秒级 executorLock 内提交 ticket.claimed（置 currentAttempt.claimedAt = now, claimedSeq = event.seq，并同事务推进 lastObservedSeq = event.seq；正式取得回合结算权；审批/提问由内存 LiveDecisionSlot 按 requestId 挂载，工单留驻 running 不切 blocked）
        · 收到 turn_end 且 pendingMessageIds 为空（所有 steer 均已匹配/核销）：
            → 在 executorLock 内冻结区间快照、将 T-101 登记入内存 activeVerdicts（不写 DB、不推进持久化 lastObservedSeq、窗内新领域事件暂存进 deferredEvents[sess_cheng]）并立即释放 executorLock（保持占槽直至 TurnVerdict 落库，防后单冲入与误归属！）
            → 锁外异步触发 1 次无会话 TurnVerdict LLM：
                - outcome    = 'done'（若判定仍在等后台 job / 异步 subagent 则走 waiting_background(waitIds) 留驻 running）
                - summary    = '已新增 /api/tickets/export（支持 JSON/CSV），补充单元测试，typecheck 与测试全部通过。'
                - topicTitle = null（原标题「工单导出功能」已足够清晰，无需修改）
        · 经统一 exitActiveVerdict 协议持毫秒级单向双锁 withTicketLock(T-101) → withExecutorLock(sess_cheng) 复核 version 与 activeVerdicts.has(T-101) 后经 RiaStorage.transaction() 原子结算：
            - T-101 → done，同事务推进 lastObservedSeq = Math.max(lastObservedSeq, entry.commitSeq)、写入 latestReply（≤64 KiB 上限，超限附原文指针）、resolution 与 finishedAt，置 reviewedAt=null（作为 Topic 末端叶节点保持待阅），并立即移出 activeVerdicts 释放活跃槽
            - 若产出新 topicTitle 则同事务更新 TP-01.title；解锁后按序排空 deferredEvents[sess_cheng]（溢出时退回 replaySince），再触发 wakeExecutorQueue(sess_cheng)
       · 通知投递给 Chat（内联或附指针供 ria_chat_query(includeReply: true) 读取）→ Chat 按「如实转告铁律」向用户汇报执行者结果
```

---

### 3.2 新建正式工作区（「做一个日志脱敏工具」）

用户需求是一个**独立的工具/项目**，与现有已纳管工作区（`ticket-system`、`memory-manager`、`sandbox-test`）均无归属关系：

| 现场条件 | Gate & Phase A 判定 | 后续动作 |
|---|---|---|
| **默认情况（无明确路径且无用户约定）** | **`reject(code='need_user_confirm')`**（先确认目录名与落盘方式，不建目录、不落脏单） | Chat 简洁给出清晰选项请用户一步拍板：<br>1. 新建正式工作区（请确认路径与目录名，如建议 `/home/dev/proj/log-sanitizer`）；<br>2. 先放在 Ria 临时隔离工作区里做原型；<br>3. 归入某个已有工作区下。 |
| **用户本次原话已明确位置，或存在长期记忆约定，或 Chat `chatContext` 补充了近期对话约定且经 Gate 核实成立** | `approve` → `workspace = { kind: 'create', name: 'log-sanitizer', cwd: '/home/dev/proj/log-sanitizer' }`, `accessMode = 'write'` | 1. Runtime `mkdir -p` 并规范化 `(driverId, cwd)`；<br>2. 在宿主工作区注册表与 Ria `workspaces` 中登记为正式工作区（写 `onboardedAt=now`，派生状态直接为 `'ready'`，**不白跑空目录 Inspector 摸底**）；<br>3. Phase B P4 见该 `exact (driverId, cwd)` 候选池为空 → **零 LLM 直接 `driver.create(ticket.driverId, { title: '日志脱敏工具' })`**，登记为 `mode='dispatch', createdBy='ria'` 后立即派发。 |
| **用户指定的目标目录在磁盘上已存在且非空**（此前未纳管） | `approve`（登记为既有目录正式工作区） | 不覆盖既有文件，登记 `(driverId, cwd)` 后直接派发；若目录内已有完整代码工程，可异步补一次 `ensureWorkspaceRecon` 建画像。 |

---

### 3.3 临时隔离工作区：纯调研 vs 对比实验（默认不归档 + 可续接强相关任务）

针对不依附正式业务仓库的调研/实验类任务，Phase A 使用 **`temp` 临时隔离工作区**：

- **路径与生命周期**：
  - 目录：`<riaRoot>/scratch/<YYYYMMDD>-<slug>-<shortId>`（规范化 `canonicalCwd`，在 Ria `workspaces` 标记 `kind='temp'`，**不注册到用户正式 DSH 工作区列表**，不跑 Inspector 摸底）；
  - **会话默认不归档**，保留完整对话上下文与 scratch 目录文件，以便**承接同 Topic 或后续强相关任务**（如基于刚跑完的调研/实验继续追加对比或写原型脚本）；
  - **何时归档**：业务工单不设 `autoArchive` 字段；当用户有**长期归档约定**或**本次明确要求做完归档/压缩**时，统一通过轻量 **`Plan` + `ria_chat_session`** 编排，在工单 `done` 回调汇报同一回合顺手执行收尾（详见案例 11）；
  - **不污染不相关任务**：`temp` 工作区仅向**同 Topic 或后续强相关任务**开放自动续接，不参与不相关新任务的默认工作区推荐。

| 子场景 | 原话示例 | Gate & Phase A 判定 | 后续行为 |
|---|---|---|---|
| **调研主题与已接管项目存在明显领域关联** | 现场已接管 `memory-manager`（专注向量索引），用户新开话题发「调研一下本地向量检索方案」 | **`reject(code='need_user_confirm')`**（宁可多问一句，不擅自假设是否要贴合现有项目） | Chat 问一句：「你已接管的 `memory-manager` 正在做向量索引，这次调研是要**结合 `memory-manager` 现有代码做选型**，还是在**临时目录里独立做通用方案调研**？」<br>· 若用户选「结合」→ 落 `existing(memory-manager)` + `accessMode='read'`（复用 `sess_mem1`，`TaskBrief` 明示只读不改代码）；<br>· 若用户选「独立」→ 落 `temp` + `accessMode='read'`，新建会话（默认不归档）。 |
| **调研/实验与所有已接管项目均无明显关联** | 「跑一下缓存命中率对比实验」（或「调研一下 Rust 异步运行时对比」） | `approve` → `workspace = { kind: 'temp', cwd: '<riaRoot>/scratch/...' }`；实验类 `accessMode='write'`（允许在 scratch 内写脚本/跑基准），纯调研 `accessMode='read'` | Phase B P4 候选池为 0 → 零 LLM `driver.create(ticket.driverId)`（默认保留会话；若用户明确要求做完归档则由 `Plan` + `ria_chat_session` 尾步执行）；跑完由 `TurnVerdict` 汇总对比指标与结论回报，会话与 scratch 产物保留。 |
| **基于刚才的临时调研/实验继续追问或延伸任务** | 紧接着发「基于刚才的缓存实验，再把 W-TinyLFU 加进去对比一遍」 | `followsHint` 命中原实验单 → Phase A 登记 `follows=[T_exp1]`（`followAppliedAt=null`），沿用原 Topic（可顺带返回新 `topicTitle` 如「缓存命中率与 W-TinyLFU 对比实验」）与原 `temp` 工作区（`workspace = { kind: 'existing', cwd: '<riaRoot>/scratch/...' }`） | 经 `storage.commitTicketBatch` 单事务原子落库新单与标题更新；Phase B 零 LLM 命中原 `temp` 会话无缝续跑，复用既有脚本、数据与完整上下文；先投递成功再同事务置 `followAppliedAt=now` 并将前单自动标已阅。 |

---

### 3.4 已有工作区未指定执行者 + 长期规则生效

- **例 1（未指定执行者，靠工作区画像选人）**：「给 `ticket-system` 加一个工单导出功能」
  - Phase A 锁定 `existing(ticket-system)`、`accessMode='write'`；
  - Phase B 看到候选池有 3 名空闲接管执行者（阿程 `backend/api`、阿文 `docs`、阿测 `testing`），走 1 次无会话 Phase B LLM（P6）→ 明确选出 `sess_cheng`（阿程）并立即派发。
- **例 2（命中长期分工/模型/归档规则）**：「帮 `memory-manager` 做一下最新改动的 code review」
  - Chat 结合活跃工作区规则索引（或由 Gate 提示补建）先建轻量 `Plan`（「按 `memory-manager` 规则派 review，验收 `done` 后归档新建临时会话」）再提交 `ria_chat_tickets(create, planId)`；
  - Gate + Phase A 读取 `project:memory-manager` 长期记忆（纯自然语言 `rule`，无规则匹配 DSL），命中规则直接产出 `dispatchSpec = { model: { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'max' } }`；
  - Phase B 确定性命中 P1 → **零 LLM 照单 `driver.create(ticket.driverId, { cwd, model: { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'max' } })`**（`createdBy='ria'`, `accessMode: 'read'`，TaskBrief 注明只读评审不改代码）；
  - 工单经 `TurnVerdict` 落库 `resolution` 转 `done` 唤醒 Chat 汇报 review 意见的**同一回调回合**，Chat 依 `Plan` 调 `ria_chat_session(archive)` 归档该 `createdBy='ria'` 临时会话（常规档无需高风险开关）并结项 `Plan`（若工单失败/卡住则保留现场供 `reopen`）。

### 3.5 后台工作等待闭环（`waiting_background` × `background_settled`，job 与异步 subagent 统一）

当执行者在本尝试中启动了异步后台工作（如 `run_in_background` 编译/测试 job 或异步 subagent）并先行结束当前回合：
1. **`turn_end` 携带 `activeBackground[]` → 裁决留槽**：`TurnVerdict` 识别执行者正在等待这些后台工作完成再继续交付，输出 `waiting_background(waitIds)`；Supervisor 在退出 `activeVerdicts` 前实时与 `probe(E).activeBackground` 求交集 `liveWaitIds`：
   - `liveWaitIds` 非空 → 提交 `ticket.background_updated(liveWaitIds)`，工单**保持 `running` 占槽**（不切 `blocked`、不放行后单冲入、不打扰用户）；
   - `liveWaitIds` 已为空（后台工作已在裁决窗内结清）→ 若已唤醒新回合或队列已有新 `turn_end`，清 `backgroundWorkIds = []` 留 `running` 等新回合结算；若会话已 `idle` 且未唤醒新回合，不释放 `activeVerdicts`，直接以 `allowWaitingBackground = false` 重跑至多 1 次 `TurnVerdict` 收口；
2. **后台完结事件 `background_settled({ seq?, settledIds, summary, wokeNextTurn })`**：
   - 驱动层已屏蔽 DSH `job` 微任务顺序与 `subagent/end` 差异；Supervisor 算 `remaining = backgroundWorkIds \ settledIds`；
   - 若 `remaining` 非空，或 `wokeNextTurn === true`，或 `probe(E).status === 'busy'` → 仅提交 `ticket.background_updated(remaining)` 留在 `running` 等待在跑/唤醒回合的 `turn_end`；
   - 仅当 `remaining` 清空且 `wokeNextTurn === false && probe(E).status === 'idle'` → 以 `commitSeq = event.seq ?? null` 登记 `activeVerdicts` 并以 **`allowWaitingBackground = false` 触发单次 `TurnVerdict`**（若仍返回 `waiting_background` 则 Fail-closed 落 `blocked(verdict_unavailable)`，绝不死循环）；
3. **常驻服务不追踪 & 叫停/重启闭环**：若执行者交付的是用户明确要求的常驻预览服务/Viewer，直接判 `done` 不填 `backgroundWorkIds`；若用户中途叫停，仅终止本单 `backgroundWorkIds`；重启对账若 `probe(E).activeBackground` 缺失已追踪 ID 则确定性落 `blocked(environment_lost)`。

---

## 4. 核心机制详细设计

### 4.1 Resolve 阶段与 Batch 同步落库（Resolve 对库 0 影响）

整个 ticket resolve 阶段（步骤 1–2 以及 `resolveExecutor` 选人）**严格只读、对数据库 0 写入、对硬盘 0 副作用**：

1. **硬规则确定性预解析（零 LLM）**：
   - 若带 `executorHint`：先在已纳管会话（`dispatch` 与 `observe` 均允许接用户显式直派单）中精确/别名匹配；若未命中已纳管池，继续扫描宿主未归档普通会话（排除内部 Chat / Inspector 会话）——**若唯一命中且与 `workspaceHint` 无跨仓冲突，在 `ResolvedBatchPlan` 登记待轻量纳管为 `mode='observe'`（Resolve 期仍对库 0 写入，待 Gate 通过后在 `commitTicketBatch` 同事务落盘 `observe` 并挂监听，不升 `dispatch`、不触发工作区摸底）**，自动带出其 `exact canonicalCwd`；命中（已纳管或宿主会话）时 `executorHint` 作为硬首选覆盖 Phase A 的 `preferredExecutorId`，不再静默落入 Phase B 自动选人；仅当找不到、重名、不兼容、已归档或跨仓冲突时短路返回 `reject(code='need_user_confirm', candidates)`；向 observe 会话派单仍须本轮人类原话或可信选项回答明确派单授权，仅转发/询问/讨论不构成授权；
   - 若带 `workspaceHint`：经 `workspaceRegistry` 精确匹配工作区；
   - 若带 `followsHint` / `planId`：按优先级确定性预消解——① 已有 `ticketId` / `planId` 精确命中 → ② 自然语言线索（任务描述、已有 Topic 名或 Plan 标题；命中 Topic 时解析到其末端叶节点）交由下方 Phase A 对照 `RecentUserBuffer` 与近期工单解析（多义/找不到时 `reject(code='need_user_confirm', candidates)`）；系统回调回合（`!isHumanTurn`）先硬校是否命中关联 `active Plan`；
   - 若带 **`newExecutor`**（用户明确要求「新建执行者并立即派发任务」）：按显式规格预解析并写入 `dispatchSpec`（`title / sandboxMode / preset / model`），直接走 P1 新建专用执行者并派发该单，不再进入默认候选池的忙碌/分工漏斗；与 `executorHint` 同时提供 `invalid_intent`，同名会话、非法沙箱或写单只读沙箱等在 Resolve 期 `need_user_confirm / invalid_intent`，零脏单；Chat 侧宿主 `ask_user_question` 卡片的人类选择以可信消息 `origin:'question_answer'` 进入本回合证据；
   - （`syncWorkspaceProfile` 已由 `onTicketSettled` 监听器及 Runtime 入口幂等完成；Resolve 阶段严格保持 `ReadonlyRiaStorage` 只读，若极窄窗恰逢 `T_onb` 刚 `done` 未同步则在内存只读其 `resolution`，绝不写库；）
   - 加载相关上下文：`RecentUserBuffer.snapshot()` + **全部已接管工作区的简明 `overview` 摘要**（用于判断调研是否关联已有项目）+ **近期活跃 `temp` 工作区/Topic/Plan 与近期工单摘要**（用于承接强相关续跑、解析 `followsHint / planId`）+ 命中长期记忆 + 同 `cwd` 在跑工单摘要 + Chat 传入的 `chatContext`。
2. **Gate & Phase A 合并单次结构化 LLM 裁决（仍对库 0 写入）**：
   - **Gate 职责**：对照 `RecentUserBuffer`、长期记忆与 `chatContext` 核验——是否真派活（非纯知识问答）？目标/限制是否忠实原话？`chatContext` 中引用的目录约定或归档要求是否有据可查？
   - **Phase A 职责**：为每条 ticket 分别判定：
     - `workspace`（`existing / create / temp / need_user_confirm`）、`accessMode ('read' | 'write')`、精炼 `acceptance`；
     - `dispatchSpec?`（结合自然语言长期规则直接产出的新建执行者/模型规格 `{ model? }`，供 P1 零 LLM 照单执行；若规则约定事后归档/压缩/恢复配置而本次未绑定 `active Plan`，Gate 返回 `reject(invalid_intent)` 引导 Chat 先建轻量 `Plan`）与 `preferredExecutorId?`；
     - 确定 **`follows: string[]`**（建单期 `followAppliedAt = null`，纯语义接棒，永远指向已存在的真实历史单 `done / failed / cancelled / blocked`，天然无环）与可选 **`planId: string | null`**；
     - **`topic` 确定性判定与顺带定名（零图论、零二次 LLM）**：令 `planTopicId = findLastTicketTopicId(planId)`（直接由该 `planId` 最后一张工单派生，不单独维护）；无 `follows` 且（`planId === null || planTopicId === null`）→ 确定性新开 Topic 并直接输出 `title`（禁止自由 `attach` 老 Topic）；无 `follows` 且 `planTopicId !== null` → 确定性归属 `planTopicId`；有 `follows`（≥1 个上游）→ 仅在 `{ 上游所属 Topic } ∪ (planTopicId ? { planTopicId } : ∅) ∪ { 新开 Topic }` 中择一；沿用 Topic 且新任务使需求更清晰或用户显式改名时，顺带输出更新后的 `topicTitle`（默认 `null` 不改，防抖动）。
3. **统一 Batch 同步落库（`storage.commitTicketBatch`）**：
   - Resolve 阶段全部通过（含 `resolveExecutor` 预判）后，为本批预先分配 `ticketId`（与新建 `topicId`）；
   - 通过统一的批量事务接口 **`storage.commitTicketBatch({ newTopics?, topicTitleUpdates?, newWorkspaces?, observeExecutors?, tickets?, ticketActions?, expectedVersions? })`** 在单次同步事务内原子写入本批新建 Topics、标题更新、新建工作区/轻量 `observe` 会话、新建 Tickets（带 `planId` 时直读同库 `plans.notes` 一次性固化写入不可变 `planNotes`，对 `plans` 表 0 写入）与既有单 `actions`（零额外异步重算 LLM）。

### 4.2 执行期：纯函数 `resolveExecutor` 与六级确定性优先选人漏斗

`judge.resolveExecutor(ticket, snapshot)` 为纯函数，无副作用；注：`update / reopen` 恢复时先优先检查复用 `attempts.at(-1).executorId`（原存活、仍在管 `dispatch / observe`、`exact (driverId, cwd)` 匹配、沙箱与图片能力兼容且用户未要求换人），仅当不满足时才回落 `resolveExecutor` P1..P6。自动派活候选池严格限定在 `executor.driverId === ticket.driverId && normalizeCwd(...) === ticket.workspaceCwd` 且 `mode === 'dispatch'` 且未归档的会话中；用户显式点名直派（P2，`preferredExecutorId`）同样支持 `exact (driverId, cwd)` 匹配的未归档 `mode === 'observe'` 会话（以及唯一命中宿主未归档普通会话经 Gate 批准自动轻量登记为 `observe` 者，均不自动升级为 `dispatch`、不触发工作区摸底）。

> **`idle / busy` 语义约定**：执行者是否 `idle` **仅作为多候选时的派发参考**（如多个同样胜任的候选里优先挑 `idle` 的）；当仅有一个合适候选或已明确指定某个执行者时，即使其处于 `busy` 也**不改变派发决策**，直接交给 Ticket 子系统 queue 投递即可。

| 优先级 | 命中条件 | 决策结果 | 是否需 LLM |
|---|---|---|---|
| **P1** | 本单 `dispatchSpec` 非空（由 Gate & Phase A 结合原话与自然语言 `rule` 直接产出 `{ model?, preset? }`，或由 `ria_chat_tickets.create.newExecutor` 显式给出 `{ title?, sandboxMode?, preset?, model? }`；事后归档/压缩等收尾步骤由关联 `Plan` + `ria_chat_session` 统一编排；带图片附件且 `ticket.driverId` 的 `supportsImages === false` → `reject(need_user_confirm)`） | `driver.create(ticket.driverId, spec)`（`title/sandboxMode` 随 spec 传入，直接建员并投递本单） | **否（0 次）** |
| **P2** | `preferredExecutorId` 显式指向唯一匹配的执行者 `E`（命中 `negTags` 且未明示破例先 `reject(need_user_confirm)` 确认破例或换人；`write` 点名只读会话或带图片点名 `supportsImages === false` 驱动属平台/沙箱硬约束不可盲目破例，直接 `reject(need_user_confirm)` 请改只读/调沙箱/去图片或换人） | 直接 `dispatch(E)`（无论 `E` 此刻 `idle` 或 `busy`，交由 Ticket 子系统排队或投递） | **否（0 次）** |
| **P3** | Phase A 结合目标工作区 `project:<id>` 长期分工规则产出 `ruleTargetExecutorId`（未被排除、沙箱与图片能力兼容） | 同 P2，直接 `dispatch(E)` | **否（0 次）** |
| **P4** | 原始 `dispatch` 候选池为空（`rawPool.length === 0`，典型如 `create` / 新建 `temp` / 空工作区；带图片附件且驱动 `supportsImages === false` 时 `reject(need_user_confirm)`） | `driver.create(ticket.driverId)`（默认保留会话，需做完归档时由 `Plan` + `ria_chat_session` 承接） | **否（0 次）** |
| **P5** | 经 `excludedExecutorIds`、`accessMode==='write' && sandboxMode==='read-only'` 与 `supportsImages` 硬过滤后仅剩 1 个候选 `E`（含已有 `temp` 续跑），且 `posTags` 无冲突（`update/reopen` 重选遇 `negTags` 或 `project:<id>` 规则转 P6） | 直接 `dispatch(E)`（即便 `E` 正 `busy` 也不改变决策） | **否（0 次）** |
| **P6** | 过滤后候选池 ≥ 2，或过滤后为 0 但原池非空（`rawPool.length > 0 && filteredPool.length === 0` → 直接 `ask` 请用户决定新建/换驱动/破例），或 `reopen` 唯一候选带 `negTags`/项目分工规则 | 调用 **1 次无会话 Phase B LLM** 综合 `posTags / negTags / tags / project:<id> 规则 / sandboxMode / idle 参考状态 / 同仓在跑 write 工单摘要` 裁决：`dispatch(E)` / `driver.create(ticket.driverId)` / `ask` | **是（1 次）** |

> 当 P6 输出 `ask` 时：
> - **建单 Resolve 期** → `reject(code='need_user_confirm', stage='phase_b', question, options)`，不落脏单；
> - **恢复重派期（`update / reopen` 原执行者不可用）** → 工单切入 `blocked(blockerCode='choose_executor')`（派生 `blockerOwner='user'`）并通知 Chat。

### 4.3 `TaskBrief` 无侵入组装

`TaskBrief` 由 Supervisor `runtime/brief-builder` 渲染为一条清晰结构化的标准用户消息投递给执行者，**绝不修改目标会话的系统提示词、工具列表或既有上下文**：
- 必填：`ticketId`、`goal`、`cwd`、`accessMode`；
- 分级认知与附件注入：`acceptance`、全部用户标记为 **`important === true`** 的 `active` 条目（`scope ∈ {'global', 'project:<workspaceId>'}`）直接内联（项目 `overview` 不再内联，改由项目概览单条按需提供），同时在末尾附上「可用参考资料目录」（项目概览以 `REF-overview-*` 单条先列、不再归入合集，其余按 scope+kind 自动分组为合集；目录列项目概览与合集 ID、标题、成员数与最后更新时间，不逐条列成员；执行者按项目概览 ID 或合集 ID 索取时返回最新**完整 `body`**（项目概览返回 overview 正文，合集返回组内全部成员），也兼容按单个 `cognitionId` / `REF-overview-*` 精确索取，详见 [案例 07](07-memory-and-rules.md) 与 [案例 08](08-approvals-and-questions.md)）、以及 `attachments`（Master 侧本地路径，由驱动透明适配上传）；
- 若 `accessMode === 'write'`：注入同工作区在跑 `concurrentPeers` 并发协作提示（列出并行工单目标摘要，提醒尽量收敛改动范围、勿 `git checkout -- .` / `git reset --hard`、勿随意切分支、遇冲突及时停下汇报）；
- 若 `accessMode === 'read'`：在指令中明示「本单为只读调研/评审，禁止修改业务仓库文件与提交改动」。

### 4.4 Ticket 子系统极简 6 状态机：单工单在途 + `pendingMessageIds` 匹配 + 单向双锁零 LLM（`open → running`）

完整规范见 [ticket-executor-sm.md](../core/ticket-executor-sm.md)，核心契约如下（严守零定时器）：
1. **单向毫秒级双锁 + 乐观 `version`（严格零 LLM + 防死锁断言）**：保留单向嵌套 `withTicketLock(ticketId) → withExecutorLock(executorId)`（`onExecutorEvent` 仅持 `executorLock` 严禁反向拿 `ticketLock`，每链路至多持 1+1 把锁，由 `AsyncLocalStorage` 运行时锁序断言保底防死锁）；`TurnVerdict`、实时分类与事后归因全在锁外跑，`TurnVerdict` 落库持 `withTicketLock(T) → withExecutorLock(E)` 复核 `version` 与活跃后台任务并回补窗内事件。
2. **同执行者纯净 SQLite FIFO 排队（与 `preferredExecutorId` 彻底解耦），单工单在途不检人类 `idle`**：
   - 若目标 Executor `E` 已有活跃占位（`running` 单含内存 `activeVerdicts` 结算中，或 `observedSlot`），记 `executorId = E` 稳态留在 **`open`**（SQLite 按 `createdAt` 自然 FIFO 排队；改派他人零残留）；前单 `done` 释放槽位时经 0-LLM 前置核验后唤醒下一单，前单已领取（`isClaimed(T)`）后非正常离场时下一单转 `blocked(blockerCode='executor_interrupted')`；
   - 若 `E` 无活跃占位（哪怕此刻正运行人类短闲聊回合），**不检查 `idle`**，分配唯一 `dispatchMessageId` 先同锁写入控制表 `pending_dispatches` 意图（防进程崩溃双写窗口），再直接以 `queue` 模式投递给 `driver.dispatch(E, payload)`；**投递成功即同事务删 `pending_dispatches` 并提交 `ticket.dispatched` 落 `running`（`currentAttempt` 记 `claimedAt=null, claimedSeq=null`）+ 执行期 Follow**（瞬态失败按 §4.6 原槽重试 ≤1 次；硬拒直接 `open → failed`，若为内部 `inspector: true` 单且刚新建临时会话仍触发内部回收防泄漏）。
3. **执行者侧极简 `pendingMessageIds` 单调匹配（不依赖 `turn` 编号，DSH / ACP 对称）**：
   - 传输层差异（DSH 待领期 `steer` 延迟排队与 `ifBusyOnly` 走 `agent.inject()`、无原生 `steer` 驱动 `supportsMidTurnSteer === false` 经当轮人类确认并结清挂起 `LiveDecisionSlot` 后走 `interruptAndContinue` 内部 `session/cancel + 续发 session/prompt` 且工单保持 `running` 不按取消处理）封装在 `ExecutorDriver` 内；显式 `steer` 统一先调 `driver.steer()` 仅 `{ delivered: true }` 才提交 `ticket.steered` 入 `pendingMessageIds` 防失败死锁；Ticket 核心只维护 `pendingMessageIds: string[]`：
     - `input_committed(dispatchMessageId)` 命中 → 移除 `M_d` 并置 **`currentAttempt(T).claimedAt = now, claimedSeq = event.seq`**（`!isClaimed(T)` 时忽略前序残留 `turn_end` 对 `T` 自身的结算/重试，但已纳管会话的前序非 Ria 回合仍照常走事后归因与 `session_reply`）；
     - 审批与阻塞提问挂起期间**保持 `running`**（由 `Supervisor.runtime` 内存 **`LiveDecisionSlot`** 按 `requestId` 维护实时多端卡片，不写 `ticket_events`）；
     - 收到 `turn_end` 时若 `pendingMessageIds` 非空（且非 `aborted / interrupted`），暂缓结算保持 `running`（并记住该 `turn_end` 以防待领 `steer` 被 `input_discarded` 时恢复结算）；为空则冻结区间快照、登记入内存 **`activeVerdicts`（释放 `executorLock(E)` 但保持占槽保护，不推进持久化 `lastObservedSeq`，窗内新领域事件统一暂存进 `deferredEvents[E]` 直至经统一 `exitActiveVerdict` 退出、同事务推进至 `entry.commitSeq` 并锁外排空 `deferredEvents[E]`）**，转锁外 `TurnVerdict`（若判定等待后台 `job` / 异步 `subagent`，经 `probe(E).activeBackground` 求交集后写 `backgroundWorkIds` 留驻 `running` 等待唤醒或 `background_settled`；当 `background_settled` 清空 `backgroundWorkIds` 且 `!wokeNextTurn && probe==='idle'` 进入 `activeVerdicts` 时亦暂不落清 `backgroundWorkIds` 与水位以保崩溃回放锚点）；
     - 未领消息被清队（`input_discarded`）或会话归档 → 立即转 `blocked(blockerCode='environment_lost')`。
4. **用户直发任务自动建单（`origin='observed'`，`observedSlot` 6 条防竞态机制）+ 事后归因与重启对账**：
   - 已纳管会话收到 `input_committed(origin='human')` 且无活跃单时，经极薄短确认词预过滤后登记内存 `observedSlot(epoch++, message)` 占槽并锁外轻量分类（期间不推进持久化 `lastObservedSeq`，同回合连发消息、`turn_end` 及后续快回合统一暂存于 Executor 唯一暂停队列 `deferredEvents[E]`）；落地 `new_task / resume_existing` 同事务推进 `lastObservedSeq = message.seq` 后按序排空 `deferredEvents[E]`（自动补推同回合追加 `steer` 的 `session_user_message(..., runningTicketId)` 并让早到 `turn_end` 无缝进入 `activeVerdicts`），`ignore` 置 `ignoringCurrentTurn` 防同回合重分类并排空进入标准事后归因/`session_reply`；**`ria_forward` 不进入本流程**（无运行工单时以 `forwardTurn` 直接 `session_reply`，有运行工单时作为该工单输入，详见案例 05）；通过 `slotEpoch + AbortController` + `resume_existing` 双锁目标单 `version` 复核、`try/finally` 防死槽与独立按 `executorId` 审批桥接保障并发安全；凡用户原生直发 / 中途 `steer`（`origin='human'`，不含 `ria_forward`）未建单/未续跑老单（短词跳过、`ignore`、降级、分类窗追加插话或 `running` 单期在跑插话），即时经 `session_user_message` 通知 Chat（仅在 `isClaimed(T)` 且非结算窗时附 `runningTicketId`），确保 Chat 完整掌握执行者动向；
   - 仅当回合判为 `ignore`（含预过滤跳过）且存在候选老单（`blocked` + 最近 1 张未 Follow `failed`）时，走无侵入事后归因兜底；
   - `reconcileOnBoot` 调用 `reconcileDriver(driverId)` 扫描全部 `pending_dispatches` 与 `running` 单按已落库水位 `lastObservedSeq` 回放对账（含 `activeVerdicts` 窗内崩溃中断补跑），随后对无 `running` 单、无 `pending_dispatches` 且无活跃 `observedSlot` 的在线纳管会话将 `lastObservedSeq` 对齐至 `probe(E).lastSeq`，并捞取唤醒全部就绪 `open` 单（含 `open(executorId = null)` 搁浅单）。

### 4.5 回合结算：`TurnVerdict` + 顺带微调 Topic 标题（零每轮 tag 抖动）

收到 `turn_end` 后触发 1 次无会话结构化 `TurnVerdict` 裁决：
- **输入**：工单 `goal / acceptance / accessMode`、`stopReason`、Executor 末轮 `finalText`（过长时首尾+关键工具摘要裁剪）、`[claimedSeq, endSeq]` 内用户中途 `steer` / 转发指令（`origin ∈ {'human', 'ria_steer', 'ria_forward'}`，排除 `context_assist`，以其修正后的最新意图为准；绝不因执行者未采纳可选 `context_assist` 参考判失败；若属连续资料下发链则衔接前序 `outcome='reference_requested'` 尝试摘要）、工具报错/审批被拒信号、Topic 当前 `title`；
- **输出**：
  - `outcome`: `'done'` | `'blocked'` | `'failed'` | `'waiting_background(waitIds)'` | `'request_references(cognitionIds[])'`（严格仅当执行者纯粹索取允许范围内参考资料目录（项目概览单条、合集或兼容的单条成员/概览 ID）且无夹带需人裁决的业务问题时触发：校验范围白名单与项目概览/合集/成员键均 `${referenceId}@${version} ∉ (deliveredRefKeys(T) ∪ turnDeliveredRefKeys(E))`，结算窗无人类插话时走原槽保槽 `ticket.dispatched(trigger='reference_delivery')` 交付最新完整 `body`（项目概览返回 overview 正文，合集返回组内全部成员，单条仍兼容）；若窗内人类已介入则落 `blocked(need_clarification)` 释放槽位并回补事件，若投递失败则落 `blocked(environment_lost)`）
  - `summary`: 面向用户的简洁可交付结论（含产物/验证情况）
  - `blockerCode?` / `blockerMessage?`: 当 `outcome='blocked'` 时必填（`blockerOwner(blockerCode)` 由纯函数派生）
  - `topicTitle?`: `string | null`（默认 `null`；仅当本轮结果明显揭示了原本模糊主题的具体内容时，直接给出更新后的简洁标题，同事务落库，零额外异步重算 LLM）
  > 注：Executor 的自动 `tags` 仅由 Inspector 摸底维护，`posTags / negTags` 仅由用户显式指令维护，不再在每轮 `TurnVerdict` 中微调，消除日常标签抖动。
- **确定性短路与 Fail-closed**：
  - 若 `stopReason === 'aborted'` → 直接收口为 `blocked(blockerCode='turn_aborted')`；若 `stopReason === 'interrupted'` → 直接收口为 `blocked(blockerCode='environment_lost')`；
  - 若 `TurnVerdict` LLM 调用异常/超时/输出非法 JSON → **Fail-closed**，确定性降级为 `blocked(blockerCode='verdict_unavailable')` 并附 Executor 末轮原文，同事务推进 `lastObservedSeq` 并释放活跃槽绝不滞留 `running`；
- **落库与后续触发顺序**：
  - `TurnVerdict` 在**无锁**状态下对冻结快照运行（原单通过内存 `activeVerdicts` 保持占槽保护）；返回后经统一 `exitActiveVerdict` 协议持毫秒级单向双锁 **`withTicketLock(ticketId) → withExecutorLock(E)`** 复核 `version` 与 `activeVerdicts.has(ticketId)`，在 `RiaStorage.transaction()` 内原子落库 `resolution`、`latestReply`（≤64 KiB 上限，超限附原文指针）、工单状态、推进 `lastObservedSeq = Math.max(lastObservedSeq, entry.commitSeq)`、`reviewedAt=null`（末端待阅），若产出新 `topicTitle` 则同事务更新 `topic.title`，并同步移出 `activeVerdicts` 释放活跃槽；解锁后按序排空 `deferredEvents[E]`（溢出时退回 `replaySince`）；
  - 事务提交并排空后再按统一槽位释放不变量触发 `wakeExecutorQueue(E)`（或异常离场时将排队单转 `executor_interrupted`），若工单带 `planId` 则通知自动附带 `plans` 表最新实时全文与关联单简表由 Chat 动态推进（含 `Plan` 尾步归档临时会话/压缩/恢复模型与权限）；系统内部 `inspector: true` 单由内部机制确定性回收（重启漏回收由 `reconcileDriver` 按 `inspector_cleaned_at IS NULL` 补齐）；
  - 最后由 Chat 按「如实转告铁律」向用户汇报执行者原文结果与结论。

### 4.6 终态分层、瞬态自动重试（至多 1 次）与 `failed / cancelled` 原单恢复

- **终态分层**：
  - **`done`**：唯一**严格不可变终态**；补充、返工或二期推进统一开 Follow 新单；
  - **`failed` / `cancelled`**：**软终态（可闭环、可显式恢复）**——默认算作已完结结局（满足「有始有终」），但保留审计历史 `attempts[]`，允许在护栏内显式 `reopen` 回到 `open`（不刷满重试废单）。
- **零定时器 0ms 瞬态自动重试（至多 1 次，极简续跑不污染上下文）**：
  - **严格限定触发条件**：仅当纯函数 `autoRetryCount(T) < 1` **且**属于明确无副作用或底层瞬态/上下文可恢复故障时（如派发投递瞬态失败、`turn_end(limit)`、网络/API 429·5xx/`max_tokens`/token limit 导致的 `turn_end(error)`、ACP 进程意外崩溃且尚未产生不可逆副作用；**绝不对** `aborted`、审批拒绝、业务验收不通过、用户反问或写操作半截失败盲目自动重试）；
  - **执行机制（零定时器 + 零空窗原槽重试 + 极简续跑句）**：触发重试时（含 `turn_end(limit)` 与网络/429/5xx/`max_tokens` 导致的 `turn_end(error)`）在 `withExecutorLock(E)` 内先将 `T` 登记入内存 **`activeVerdicts`（记 `commitSeq = event.seq`）继续占槽**（严禁先退回 `open` 释放槽位防插队），释放后立即持 `withTicketLock(T) → withExecutorLock(E)` 经 `continueInSlot` 原语先写 `pending_dispatches(payloadJson, commitSeq)` 再经 `brief-builder(retryMode='in_slot_transient')` 原槽调用 `driver.dispatch`，投递成功后同事务删 `pending_dispatches`、提交 `ticket.dispatched`（收口上条尝试为 `outcome='transient_error'` 并补记 `prevEndSeq / prevError`、追加 `trigger='auto_retry'` 新尝试，派生 `autoRetryCount(T)` 自然为 `1`）、**同事务推进 `lastObservedSeq = Math.max(lastObservedSeq, entry.commitSeq)`** 并移出 `activeVerdicts`（随后排空 `deferredEvents[E]`）。**若复用同一存活原会话 `E` 且上轮已领（`isClaimed(T) && currentAttempt(T)?.executorId === E`），重派时绝不重贴完整 `TaskBrief`，仅发送极简续跑消息（如「继续完成工单 T-101」/「继续」）**，避免重复上下文污染；仅当首次投递根本未入队或更换了新会话时才发完整 `TaskBrief`（若第 2 次仍失败则定格 `failed` 并同事务推进水位）。
- **用户显式原单恢复（`reopen`：`failed / cancelled → open`）**：
  - **硬护栏**：仅允许**未被任何已生效 `follows` 指向**的 `failed / cancelled` 工单恢复（已被 Follow 接棒或被 Follow 收口的老单严禁恢复，避免撕裂时间线；`done` 永不可恢复）；
  - **状态与审计**：保留历史 `attempts[]` 与上一轮 `latestReply`（直至下轮 `turn_end` 覆写），重置状态为 `open`、清空当前 `resolution`、重置 `reviewedAt = null`，可附带本次 `retryNote` 注入新一轮 `TaskBrief` 并立即进入派发判定（`autoRetryCount(T)` 自然归零）；
  - **执行者策略（选人前置优先于 Phase B P1..P6，含 `dispatchSpec`）**：先检查原绑定 Executor（`attempts.at(-1).executorId`）是否存活、未归档、仍处于纳管状态（`dispatch` 或 `observe`）、`(driverId, cwd)` 匹配、沙箱与图片能力兼容且用户未显式要求换人，满足则**直接复用原 Executor**（保留现场上下文）；不满足时才回落 Phase B `resolveExecutor` P1..P6（正因业务归档已移至 `Plan` 尾步且仅在验收 `done` 后执行，失败/取消天然保留原会话现场便于 `reopen` 续跑）。

---

## 5. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. Chat 误把纯问答当派活**（如「日志脱敏一般用什么正则？」） | Gate 对照 `RecentUserBuffer` 识破非派活 → `reject(code='invalid_intent')`，Chat 放弃建单直接回答 |
| **2. Chat 遗漏限制或擅自加码**（如漏掉「别动数据库」或私自扩范围） | Gate 核对原话后 `reject(code='invalid_intent', reason)`，Chat 当轮修正 `goal/acceptance` 重调 |
| **3. 指定执行者处于 `observe` 模式**（如「让临时压测跑一下」） | **允许直接派发**（P2 命中已纳管 `observe` 会话且 `exact cwd` 匹配）：正常建单、发 `TaskBrief` 与 `TurnVerdict` 闭环，**不自动将其升级为 `dispatch`**（后续仍不参与自动派活候选池） |
| **4. 指定执行者未纳管、找不到或重名** | · **唯一命中宿主未归档普通会话**（且无跨仓冲突）：Gate 核验通过后在 `commitTicketBatch` 同事务**自动轻量登记为 `mode='observe'`**（挂接事件与审批监听、不升 `dispatch`、不触发工作区摸底）并直接派发，在回执中如实告知「已顺手加入仅关注并派发」；<br>· **找不到、重名或已归档**：不瞎猜，返回 `reject(code='need_user_confirm', candidates)`，零脏单 |
| **5. 独立新工具/新项目建正式工作区**（如「做一个日志脱敏工具」） | **默认先向用户确认目录名与落盘方式**（`reject(code='need_user_confirm')`，不建目录、不落脏单）；仅当本次原话已明确、命中长期约定、或 Chat `chatContext` 补充的近期约定经 Gate 核实成立时，才直接创建开工 |
| **6. 通用调研与已接管工作区领域高度相关**（如接管了 `memory-manager` 后发「调研一下本地向量检索方案」） | 返回 `reject(code='need_user_confirm')`，主动问一句「结合 `memory-manager` 现状调研，还是独立在临时目录做通用调研？」；与已接管工作区无关联时直接落 `temp` |
| **7. 临时工作区做完任务后，用户紧接着发强相关延伸任务** | 因 `temp` 会话默认保留不归档，Phase A 命中原 `temp` 工作区与 Topic，Phase B 零 LLM 复用原会话无缝续跑；仅在用户有长期归档约定或单独要求时经 `Plan` + `ria_chat_session` 在验收 `done` 后归档 |
| **8. 用户指定的新建路径已存在且非空** | 不覆盖文件，登记为已有目录正式工作区后直接派发（可按需异步补一次 `ensureWorkspaceRecon`） |
| **9. 同步建单时 Phase B 分不清派给谁**（含工作区正在摸底 `tags` 为空） | 复用纯函数 `resolveExecutor` 预判 → 直接 `reject(code='need_user_confirm', stage='phase_b', options)` 不落脏单，提示候选或稍等摸底完再派（与案例 01 §4.4 一致） |
| **10. 指定或唯一候选执行者此刻正忙（`busy`）** | **不改变 Phase B 派发决策**：若该执行者已有**活跃占位**（正在跑 Ria `running` 单或 `observedSlot` 分类中），Ticket 子系统在锁内记 `executorId = E` 稳态留 `open`（SQLite 按 `createdAt` 自然 FIFO 排队，改派他人零残留，物理单工单在途）；若仅在跑**人类短闲聊回合**（无活跃占位），不检 `idle` 直接 `queue` 投递置 `running(claimedAt=null)`，待会话领取置 `claimedAt=now`（仅多候选均胜任时 `idle` 才作选人参考；详见案例 09） |
| **11. 同工作区不同执行者并行 `write` 可能写冲突** | 常规并行派发并在 `TaskBrief` 注入 `concurrentPeers` 并发防撞提示；若 Phase B 识别到极明显同模块撞车，则直接走 `ask`（建单期 `need_user_confirm` / 恢复唤醒期 `blocked`）请用户决定排队、入 `Plan` 还是并行，绝不偷偷塞隐藏排队边（详见案例 09） |
| **12. 执行者直接用文本反问用户并结束了 Turn**（未调 `ask_user_question`） | `TurnVerdict` 识破未完成、正在等澄清 → 结算为 `blocked(blockerCode='need_clarification', blockerMessage)`（派生 `blockerOwner='user'`，绝不误标 `done`），Chat 将问题带给用户 |
| **13. 执行中途用户直接打开目标会话接手、中止、插临时杂活再续跑** | 收到 `turn_end(aborted)` → 收口为 `blocked(blockerCode='turn_aborted')`（同执行者排队单转 `blocked(executor_interrupted)` 不冲入打扰）；随后用户直发新任务经 `observedSlot` 6 条防竞态机制实时分类建 `origin='observed'` 单，杂活归因 `unrelated` 零误触；用户说「继续刚才的任务」跑完后经事后归因（`blocked` + 最近 1 张未 Follow `failed`）自动结单 `done` 并通知 Chat |
| **14. 目标会话静默异常掉回 `idle` 或被用户手工归档** | `anomaly('idle_without_turn_end' \| 'error')` / `meta_changed(archived=true)` 触发事件驱动 `replaySince`；确认异常中断后置 `blocked(blockerCode='environment_lost')`（派生 `blockerOwner='environment'`）并通知 Chat（归档同步置 `mode='unfollowed'`） |
| **15. `TurnVerdict` LLM 故障或输出损坏** | Fail-closed：同步事务确定性置 `blocked(blockerCode='verdict_unavailable')` 推进 `lastObservedSeq` 释放活跃槽并附上 Executor 末轮原文，永不卡死在 `running` |
| **16. 处于 `running`（待领 / 执行 / `activeVerdicts` 结算窗）期间 `dsh web` 重启** | `reconcileDriver` 按已落库水位 `lastObservedSeq` 回放喂给单调匹配器对账：`!isClaimed(T)` 核对消息在队/已领/丢失；已有 `turn_end`（含 `activeVerdicts` 窗内崩溃未推进水位者）补跑 `TurnVerdict` 正常结算（`stopReason='interrupted'` 直落 `environment_lost`），确实中断则置 `blocked(blockerCode='environment_lost')` 并通知 Chat |
| **17. 语义跟进前置工单（无论前置处于 `done` / `failed` / `cancelled` / `blocked`）**（如阶段 1 已做完未点已阅，用户直接让做阶段 2；或同节点分叉；或前置单卡住后下新指令） | Chat 通过 `followsHint` 传递声明式线索（无需预查 ID）；Resolve 阶段对库 0 写入，Phase A 登记 `follows`（`followAppliedAt=null`）并在 `{ 上游所属 Topic } ∪ (planTopicId ? { planTopicId } : ∅) ∪ { 新开 Topic }` 中选定归属（可顺带返回新 `topicTitle`）；裁决通过后由 `storage.commitTicketBatch` 单事务原子落库新单与标题更新；**建单期不提前改动老单状态/已阅**，待新单先投递成功再同事务触发执行期原子 Follow：置 `followAppliedAt=now` 冻结生效、**将所有被 follow 的上游单自动置为已阅（`reviewedBy='auto_thread'`，分叉不误伤兄弟分支）**；仅 `blocked` 统一收口为 `cancelled(superseded_by_follow)`（绝不伪造 `done`）并核销残留 `continued` 待答项（详见案例 03/04） |
| **18. 一次请求包含多件无语义接棒关系的任务**（如「让阿程做导出功能，顺便帮我跑一下缓存对比实验」） | 单次 `ria_chat_tickets({ create: [t1, t2] })` 提交；因两者彼此无 `follows`，确定性分别归入独立 Topic（绝不乱合并），各自独立派发与待阅 |
| **19. 用户明确要求「先记着、暂不执行，等我发令再做」** | 调用 `ria_chat_plan(create, status='pending')` 写入 `state.sqlite` 轻量 `plans` 表（不设 `plan_events`、不挂 `trigger`、不创建空 `Topic`，与调度器及 `reconcileOnBoot` 物理隔离，内容随时可改，发令时原地切 `'active'`）；若 Chat 误调 `ria_chat_tickets(create)`，Gate 对照 `RecentUserBuffer` 返回 `reject(code='invalid_intent')` 拦截 |
| **20. 瞬态故障自动重试与 `failed / cancelled` 原单恢复** | 明确瞬态/上下文可恢复故障（投递瞬态失败、`turn_end(limit)`、网络/API 429·5xx/`max_tokens` 导致的 `turn_end(error)` 等）在 `autoRetryCount(T) < 1` 时零定时器原槽自动重试 1 次（记入 `attempts[]`），仍失败则定格 `failed`；未被已生效 `follows` 指向的 `failed / cancelled` 支持用户显式 `reopen` 回到 `open`（先优先复用原存活 Executor，不满足才重走 Phase B P1..P6）；`done` 严格不可变 |
| **21. 执行者启动后台 `job` / 异步 `subagent` 后结束当前回合，或后台工作在裁决窗已结清** | `TurnVerdict` 判 `waiting_background(waitIds)` 并实时与 `probe(E).activeBackground` 求交集 `liveWaitIds`：非空则留驻 `running` 静默占槽等待 `background_settled`；若交集已空且会话已空闲，则不释放 `activeVerdicts` 以 `allowWaitingBackground=false` 自动重跑 1 次 `TurnVerdict` 防死锁；若后台工作等待期间又收到用户 `steer`，`pendingMessageIds` 优先于 `backgroundWorkIds` 暂缓结算直至 `steer` 完成 |
| **22. 用户明确要求「新建执行者并立即派发某个任务」但首轮信息不足** | 语义 Gate 一次返回 `need_user_confirm` 与可操作选项；用户在提问卡片选择后，该选择以 `origin:'question_answer'` 进入本回合可信人类消息，Chat 改用 `ria_chat_tickets(create.newExecutor)` 一次建员并派发，不再要求重述任务/标题/权限；用户以短句「新建独立执行者立即派」确认且近期人类消息已给出具体任务时，结合展开后的 `goal` 核验即放行，不在同一授权上反复拦截 |
