# 案例 02：派发单任务（已有 / 新建 / 临时工作区 + 选执行者 + 回合结算）

> **典型用户原话**：
> - 「让阿程做一下工单导出功能」（已有工作区 + 指定执行者，主流程）
> - 「做一个日志脱敏工具」（独立新工具 → 默认先确认目录名与落盘方式，有约定则直建）
> - 「调研一下本地向量检索方案」（发现与已接管 `memory-manager` 领域相关 → 先问一句是否结合现状调研；无关联则直接落 `temp`）
> - 「跑一下缓存命中率对比实验」（独立实验 → `temp` 临时隔离工作区，会话默认不归档以承接后续强相关任务）
>
> **状态**：已对齐定稿（待全部案例定稿后统一回写 [architecture.md](../architecture.md)）
> **涉及要点**：统一 `ria_chat_request` 复合提案（含自然语言 `chatContext`）、`dependsOn / follows / Topic` 正交极简设计（去掉 `parent_ticket_id`、`scheduleOnly` 与 `Topic.desc`，采用单表 `proposals` JSON 列表随工单批量同步落库并用 LLM 重算 `title`）、Gate+Phase A+resolveExecutor 全解析阶段对库零写入、纯函数 `resolveExecutor` 复用实现同步即时单零复杂度「不落脏单」、统一批量落库接口（`commitTicketBatch`）、Phase B 六级确定性优先选人漏斗（`idle/busy` 仅作多候选参考）、Ticket 子系统极简 6 状态与单调 `messageId` 匹配（同执行者排队走 `dependsOn`、单票在途不检人类 `idle`、审批留 `working`、双锁零 LLM 持锁、用户直发 `origin='observed'` 实时建单 + 事后归因兜底）、`temp` 会话默认不归档且可续接强相关任务、`TaskBrief` 无侵入组装、`TurnVerdict` 结算 + 末端待阅 + 通用 `autoArchive`。

---

## 1. 前置现场（Mock 环境）

承接案例 01 摸底完成后的现场状态：

| 工作区 | `canonicalCwd` | `profileStatus` | 已登记会话（`exact` cwd） |
|---|---|---|---|
| `ticket-system` | `/home/dev/proj/ticket-system` | `ready` | `sess_cheng`（「阿程」，`dispatch`，空闲，`tags=['backend','api','state-machine']`）<br>`sess_wen`（「阿文」，`dispatch`，空闲，`tags=['docs','openapi']`）<br>`sess_ce`（「阿测」，`dispatch`，空闲，`tags=['testing','regression']`） |
| `memory-manager` | `/home/dev/proj/memory-manager` | `ready` | `sess_mem1`（「向量索引优化」，`dispatch`，空闲，`tags=['vector','indexing','storage']`） |
| `sandbox-test` | `/home/dev/proj/sandbox-test` | `ready` | `sess_tmp`（「临时压测」，`observe`，空闲，`tags=['benchmark']`） |

另外假设：
- 临时工作区根目录：`scratchRoot = <riaRoot>/scratch`（Ria 内置隔离目录，不注册为用户正式 DSH 工作区）；
- 长期记忆中已存在 1 条分工/归档规则（供验证规则钩子）：「`memory-manager` 项目的 code review 任务都派给新建的执行者，模型用 `deepseek v4 pro (max)`，做完 review 后归档」；
- 当前无活跃未完结的相关 Topic，也无正在并行的 `write` 工单。

---

## 2. Chat 工具契约与统一二元 Gate

沿用案例 01 确立的正交设计，所有建单类派活统一收敛到 `ria_chat_request`（原生支持单单与案例 03 的多单 DAG，避免拆出单单/多单两套工具）：

```ts
ria_chat_request({
  tickets: Array<{
    tempId?: string             // 仅用于同批多单互相引用（如 t1, t2）
    goal: string                // 忠实用户原话的任务目标
    acceptance?: string         // 合理且不越界的验收标准（可留空由 Supervisor 结合项目画像补全）
    workspaceHint?: string      // 用户提及的工作区名 / 路径 / 新建或临时意向（声明式线索）
    executorHint?: string       // 用户指定的执行者名 / 新建 / 模型 / 归档意向
    dependsHint?: string[]      // 纯调度等待线索（等谁 done 再开跑，与 Topic 无关）：同批 tempId / 已知 ticketId / 自然语言描述
    followsHint?: string[]      // 语义接棒线索（强绑定 Topic 归属，前置可处 done/failed/blocked 或同批上游）：已知 ticketId / 同批 tempId / 任务或主题描述
    attachments?: Array<{ path: string; mime: string; name?: string }>
  }>,
  chatContext?: string          // 统一可选自然语言背景线索（≤300 字：目录约定、归档要求、别名、显式主题命名/改名、对话背景）
})
```

### Chat 侧调用约束与「`dependsOn` / `follows` / `Topic` 正交定型」
1. **纯声明式 Hint，直呼即提交、不无谓预查**：`workspaceHint / executorHint / dependsHint / followsHint` 全部为声明式线索（零强耦合内部 ID）。用户原话明确（如「让阿程做一下工单导出功能」「阶段 1 可以了，接着做阶段 2」「等刚才导出单做完再跑回归测试」）时，Chat 直接提交 `ria_chat_request`，**不先调用** `ria_chat_query`；仅当用户使用高度模糊指代且当前上下文无法辨识时，才先查 `ria_chat_query`。
2. **用 `chatContext` 传背景，严禁越权决策**：Chat 仅传达声明式字段；若长对话里存在用户先前的约定或口头要求（如目录约定、归档要求、显式给 Topic 命名/改名），写入自然语言 `chatContext`（≤300 字），由 Supervisor 结合 `RecentUserBuffer` 与长期记忆交叉核实，不擅自加码范围、不编造路径、不硬塞底层标志位。
3. **`dependsOn` / `follows` / `Topic` 正交极简定型（杜绝 Topic 乱飞）**：
   - **`dependsOn: string[]`（纯调度等待，与 Topic 无关）**：只表达「必须等某张单 `done` 后才能开跑」（无论源自用户要求还是执行者忙/写冲突排队），**不再需要 `scheduleOnly` 标记**，绝不传导 Topic 归属、不采对方上下文、不标对方已阅；
   - **`follows`（建单期 `plannedFollows` → 执行期 `follows`，唯一语义拓扑边）**：去掉冗余 `parent_ticket_id`，用 `follows: string[]` 统一表达线性、分叉（1 对多）与汇合（多对 1）；末端叶节点 = 没有任何已生效 `follows` 指向它的工单；
   - **极简 Topic 归属（两步就地判定，零图论推理）**：
     1. 先找语义上游（`plannedFollows`，0 个、1 个或多个）；
     2. **无上游（0 个）** → 确定性新开 Topic（绝不凭“看起来像”自由 `attach` 已有 Topic）；**有上游（≥1 个）** → 仅可在 **`{ 这些上游工单所属的 Topic } ∪ { 新开 Topic }`** 中选一个（常态沿用其中一个上游 Topic；若需求已演化为独立大目标或跨多主题汇合，也可新开 Topic 并照常保留跨 Topic `follows`）；
   - **极简 Topic 元信息与 `proposals` 列表随 Ticket 批量同步落库（单表无分表、无 `desc`、无锁）**：
     - `Topic = { topicId, title, proposals, createdAt, updatedAt }`（`proposals` 为单表 JSON 数组，无需分表与额外业务锁）；
     - 每条提案 `Proposal = { content: string, source: { kind: 'init' | 'follow' | 'verdict' | 'user', ticketId?, sessionId?, turnId? }, at: number }`（`content` 可为自然语言描述或修订指令，如「增加体现流式导出与 CSV 支持」；凡由工单建单/跟进/结算产生的提案均**明确标注 `ticketId`**，含 `kind: 'init'`；**一般情况下，仅用户明确要求单独修改 Topic 时，才会出现无 `ticketId` 的提案**）；
     - **零库副作用解析 + 统一 Batch 同步落库**：整个 ticket resolve 阶段（预解析 → Gate & Phase A → 同步单 `resolveExecutor`）**对数据库 0 写入**；落库统一收口到单个批量事务接口 **`storage.commitTicketBatch({ newTopics?, tickets?, topicProposals? })`**（不再拆分重复的 `createTicketsBatch` 与 `appendTopicProposals`）——
       - 建单场景：预先分配本批 `ticketId`（与新建 `topicId`），在单次同步事务内把本批新建 Topics、Tickets 及所有标注好 `source.ticketId` 的 `topicProposals` 同步原子落库；
       - 纯改名场景（用户明确单独修改 Topic 标题）：省略 `newTopics / tickets`，仅传 `topicProposals` 批量原子追加；
     - 提案列表有更新时，**按批次统一由 LLM 基于当前全部 `proposals` 重算 1 次 `title`**（单次请求对同一 Topic 产生多条提案仅重算 1 次；写入时按单调计数 `proposals.length` 条件更新 `WHERE topic_id = ? AND title_proposal_count < ?` 防并发乱序回写，LLM 偶发失败时保留原 `title` 不阻塞主流程，全程零业务锁、零定时器）；
   - 由此取消 Chat 自由 `topicHint`：用户说「继续工单导出那个事」时直接填进 `followsHint`，显式给主题命名/改名则放进 `chatContext`（或纯改名动作）。

### 统一二元裁决（`approve / reject`）与「Resolve 阶段对库 0 影响 + Batch 同步落库」
- **纯函数复用、零额外复杂度**：整个 ticket resolve 阶段（预解析 → Gate & Phase A → 同步单 `judge.resolveExecutor`）严格只读、**对数据库 0 写入、对硬盘 0 副作用**；`judge.resolveExecutor(ticketDraftOrTicket, snapshot)` 同时服务于**同步即时派活**与**异步唤醒**两条入口（共用同一套 `applyPhaseBDecision` 落地逻辑，唯一区别仅在于 `ask` 分支）：
  - **同步即时单**（无 `dependsOn`）：在 resolve 阶段依次跑完「硬规则预解析 → Gate & Phase A → `resolveExecutor`」；只要任一步需用户拍板，直接返回 `reject(code='need_user_confirm', ...)`——**数据库零脏单、硬盘零脏目录**；全部明确后返回 `approve(resolvedBatchPlan)`，由 Runtime 通过统一批量落库接口 `storage.commitTicketBatch(...)` 单事务同步落库本批 Tickets、Topics 与 `topicProposals`（并按需批量触发 LLM 重算 `title`），随即交给 Ticket 子系统派发（目标 `E` 若已有活跃工单则自动追 `dependsOn` 留 `open`；否则不检人类 `idle` 直接 `queue` 投递，成功才置 `dispatched`，单调匹配领取后切 `working`）。
  - **异步唤醒单**（有 `dependsOn`）：建单期仅过 Gate + Phase A（若为多单 DAG，仅对首张立即执行的单同步跑 Phase B 预判），稳态留在 `open`（无冗余 `waitingOn='dependency'`）；后续依赖全部 `done` 唤醒时，调用**同一个** `resolveExecutor`；若此时返回 `ask`，因工单早已合法落库，确定性切入 **`blocked(waitingOn='user', reason='choose_executor', candidates)`** 并通知 Chat。
  - **单票在途 + 不检人类 `idle`**：同执行者多张 Ria 工单排队由 Ticket 子系统在锁内统一追加 `dependsOn` 留 `open`，任意时刻每个 Executor 物理线上至多 1 张活跃 Ria 工单；无活跃 Ria 工单时（哪怕正在跑人类手发回合）直接 `queue` 投递。
- **二元裁决返回约定**：
  - **`approve(resolvedDispatchPlan)`**：全部明确，Runtime 照单原子落地；
  - **`reject({ ok: false, code, reason, question?, options?, candidates? })`**：不写库、不建目录：
    - `code: 'invalid_intent'`：Chat 误把纯问答当派活、遗漏约束/擅自加码、或参数非法 → Chat 当轮修正重调（或直接回答用户）；
    - `code: 'need_user_confirm'`：用户原话存在歧义、新项目目录/落盘方式未约定、通用调研与已有工作区领域相关需确认、指定执行者为 `observe`/未纳管/重名、或 Phase B 候选难分高下 → 禁止 Chat 猜测重调，由 Chat 把清晰选项问给用户拍板后再重新发起。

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
  │    · ria_chat_request({
  │        tickets: [{ goal: '实现工单导出功能', executorHint: '阿程' }]
  │      })
  │
  ├─ [Step 3] Resolve 阶段：预解析 + Gate & Phase A + Phase B 预判（全程对库 0 写入）
  │    · 确定性预解析：按 executorHint='阿程' 检索已纳管会话 → 唯一命中 sess_cheng
  │      （mode='dispatch', canonicalCwd='/home/dev/proj/ticket-system'）
  │    · 调一次 syncWorkspaceProfile('/home/dev/proj/ticket-system')（已 ready，即时 no-op）
  │    · 注入上下文：RecentUserBuffer + 已接管工作区 overview 摘要 + 近期活跃 Topics/temp 工作区
  │      + 命中长期记忆 + 同 cwd 在跑工单 + 可选 chatContext
  │    · Gate & Phase A 一次 LLM 裁决：
  │        - Gate 核验：确为真实派活、未篡改原意
  │        - Phase A 输出：
  │            workspace     = { kind: 'existing', projectId: 'ticket-system', cwd: '/home/dev/proj/ticket-system' }
  │            accessMode    = 'write'
  │            writeScope    = ['src/export/*', 'src/routes/*']
  │            acceptance    = '实现工单数据导出接口，并通过 npm run typecheck 与 npm test'
  │            topic         = { mode: 'create', proposal: { content: '工单导出功能', kind: 'init' } }
  │    · Phase B 纯函数预判 resolveExecutor()（零 LLM 命中 P2）：
  │        - 用户直呼 sess_cheng，exact cwd 匹配、mode='dispatch'、无同仓写冲突 → dispatch(sess_cheng)
  │          （注：不再校验 sess_cheng 是否 idle，即使正忙决策不变）
  │    · 全部明确 → Gate 返回 approve(resolvedBatchPlan)（本步结束仍对库 0 写入）
  │
  ├─ [Step 4] Batch 原子同步落库 + Ticket 子系统直派（queue 投递，open → dispatched → working）
  │    · 预先生成本批 ticketId = 'T-101'、topicId = 'TP-01'，补齐提案来源 source = { kind: 'init', ticketId: 'T-101' }
  │    · storage.commitTicketBatch() 单事务原子同步写入：
  │        - Topic TP-01（title='工单导出功能', proposals=[{ content: '工单导出功能', source: { kind: 'init', ticketId: 'T-101' }, at }]）
  │        - Ticket T-101（status='open', topicId='TP-01'）
  │        （注：若本批对已有 Topic 追加了多条 proposals，同步落库后按 Topic 批量触发 1 次 LLM 重算 title）
  │    · 组装无侵入 TaskBrief（goal / acceptance / cwd / accessMode='write' / writeScope /
  │      cognitionDigest / experience / 并发提示）
  │    · Ticket 子系统直接派发（毫秒级快锁，零 LLM）：
  │        - withTicketLock(T-101) → withExecutorLock(sess_cheng)：
  │            · 若 sess_cheng 已有活跃 Ria 工单 → 自动把链尾追入 T-101.dependsOn 稳态留 open
  │            · 若 sess_cheng 无活跃 Ria 工单（不检人类 idle）→ 分配 dispatchMessageId 直接 queue 投递
  │            · 投递成功才置 T-101 为 dispatched（硬拒则直接 open → failed），登记单调消息表 [M_d: sent]
  │
  ├─ [Step 5] Chat 秒级回复用户（阶段一派发回执）
  │    · 「已建单 T-101（工单导出功能），已发给 阿程（ticket-system），完成后第一时间把结果带给你。」
  │
  └─ [Step 6] 执行者侧单调 messageId 匹配（dispatched → working）+ 锁外 TurnVerdict 结算（零定时器）
       · 执行者侧按单调 seq 匹配到 dispatchMessageId（agent/inbox/claimed 或 user/message 落盘）：
           → 在毫秒级 executorLock 内将 T-101 由 dispatched 更新为 working（审批/提问留在 working.pendingInteraction，不切 blocked）
       · 收到 turn_end 且本单所有 trackedMessages（含 steer）均已匹配/核销：
           → 在 executorLock 内冻结区间快照并立即释放活跃槽与 executorLock（不阻塞后续事件）
           → 锁外异步触发 1 次无会话 TurnVerdict LLM：
               - outcome            = 'done'
               - summary            = '已新增 /api/tickets/export（支持 JSON/CSV），补充单元测试，typecheck 与测试全部通过。'
               - executorTagPatch   = { add: ['export'], remove: [] }（严禁触碰 pinnedTags）
               - topicTitleProposal = null（原标题「工单导出功能」已足够清晰，无需追加提案）
       · 仅拿毫秒级 withTicketLock(T-101) 复核版本未变后经 RiaStorage.transaction() 原子结算：
           - T-101 → done，写 resolution 与 finishedAt，reviewedAt=null（作为 Topic 末端叶节点保持待阅）
           - 更新 sess_cheng.tags、唤醒下游 dependsOn（若产出 topicTitleProposal 则原子 append 并触发 title 重算）
       · 出站通知（outbox）投递给 Chat → Chat 向用户汇报交付结果与验证情况
```

---

### 3.2 新建正式工作区（「做一个日志脱敏工具」）

用户需求是一个**独立的工具/项目**，与现有已纳管工作区（`ticket-system`、`memory-manager`、`sandbox-test`）均无归属关系：

| 现场条件 | Gate & Phase A 判定 | 后续动作 |
|---|---|---|
| **默认情况（无明确路径且无用户约定）** | **`reject(code='need_user_confirm')`**（先确认目录名与落盘方式，不建目录、不落脏单） | Chat 简洁给出清晰选项请用户一步拍板：<br>1. 新建正式工作区（请确认路径与目录名，如建议 `/home/dev/proj/log-sanitizer`）；<br>2. 先放在 Ria 临时隔离工作区里做原型；<br>3. 归入某个已有工作区下。 |
| **用户本次原话已明确位置，或存在长期记忆约定，或 Chat `chatContext` 补充了近期对话约定且经 Gate 核实成立** | `approve` → `workspace = { kind: 'create', name: 'log-sanitizer', cwd: '/home/dev/proj/log-sanitizer' }`, `accessMode = 'write'` | 1. Runtime `mkdir -p` 并规范化 `canonicalCwd`；<br>2. 在宿主工作区注册表与 Ria `workspaces` 中登记为正式工作区，因是全新空目录直接置 `profileStatus='ready'`（**不白跑空目录 Inspector 摸底**）；<br>3. Phase B 见该 `exact cwd` 候选池为空 → **零 LLM 直接 `create_dsh(lifecycle='persistent', title='日志脱敏工具')`**，登记为 `mode='dispatch', createdBy='ria'`、`autoArchive='none'` 后立即派发。 |
| **用户指定的目标目录在磁盘上已存在且非空**（此前未纳管） | `approve`（登记为既有目录正式工作区） | 不覆盖既有文件，登记 `canonicalCwd` 后直接派发；若目录内已有完整代码工程，可异步补一次 `ensureWorkspaceRecon` 建画像。 |

---

### 3.3 临时隔离工作区：纯调研 vs 对比实验（默认不归档 + 可续接强相关任务）

针对不依附正式业务仓库的调研/实验类任务，Phase A 使用 **`temp` 临时隔离工作区**：

- **路径与生命周期**：
  - 目录：`<riaRoot>/scratch/<YYYYMMDD>-<slug>-<shortId>`（规范化 `canonicalCwd`，在 Ria `workspaces` 标记 `kind='temp'`，**不注册到用户正式 DSH 工作区列表**，不跑 Inspector 摸底）；
  - **会话默认不归档**（`lifecycle='persistent', autoArchive='none'`），保留完整对话上下文与 scratch 目录文件，以便**承接同 Topic 或后续强相关任务**（如基于刚跑完的调研/实验继续追加对比或写原型脚本）；
  - **何时归档**：仅当用户有**长期归档约定**（长期记忆）或**本次单独要求归档**（原话明说，或 Chat 在 `chatContext` 中提供上下文线索并经 Gate 核实）时，才设为 `autoArchive = 'on_done'`（或 `'on_terminal'`）；
  - **不污染不相关任务**：`temp` 工作区仅向**同 Topic 或后续强相关任务**开放自动续接，不参与不相关新任务的默认工作区推荐。

| 子场景 | 原话示例 | Gate & Phase A 判定 | 后续行为 |
|---|---|---|---|
| **调研主题与已接管项目存在明显领域关联** | 现场已接管 `memory-manager`（专注向量索引），用户新开话题发「调研一下本地向量检索方案」 | **`reject(code='need_user_confirm')`**（宁可多问一句，不擅自假设是否要贴合现有项目） | Chat 问一句：「你已接管的 `memory-manager` 正在做向量索引，这次调研是要**结合 `memory-manager` 现有代码做选型**，还是在**临时目录里独立做通用方案调研**？」<br>· 若用户选「结合」→ 落 `existing(memory-manager)` + `accessMode='read'`（复用 `sess_mem1`，`TaskBrief` 明示只读不改代码）；<br>· 若用户选「独立」→ 落 `temp` + `accessMode='read'`，新建会话（默认不归档）。 |
| **调研/实验与所有已接管项目均无明显关联** | 「跑一下缓存命中率对比实验」（或「调研一下 Rust 异步运行时对比」） | `approve` → `workspace = { kind: 'temp', cwd: '<riaRoot>/scratch/...' }`；实验类 `accessMode='write'`（允许在 scratch 内写脚本/跑基准），纯调研 `accessMode='read'` | Phase B 候选池为 0 → 零 LLM `create_dsh(lifecycle='persistent')`、`autoArchive='none'`（除非用户另有约定或单独要求，由 `chatContext`/记忆体现）；跑完由 `TurnVerdict` 汇总对比指标与结论回报，会话与 scratch 产物保留。 |
| **基于刚才的临时调研/实验继续追问或延伸任务** | 紧接着发「基于刚才的缓存实验，再把 W-TinyLFU 加进去对比一遍」 | `followsHint` 命中原实验单 → Phase A 登记 `plannedFollows=[T_exp1]`，沿用原 Topic（可选附带标题提案，如「补充体现 W-TinyLFU 算法对比」，`source={kind:'follow', ticketId}`）与原 `temp` 工作区（`workspace = { kind: 'existing', cwd: '<riaRoot>/scratch/...' }`） | 经 `storage.commitTicketBatch` 同步落库新单与该条提案（触发 1 次 LLM 重算 Topic 标题）；Phase B 零 LLM 命中原 `temp` 会话无缝续跑，复用既有脚本、数据与完整上下文；执行期原子 Follow 现采前单结论并将前单自动标已阅。 |

---

### 3.4 已有工作区未指定执行者 + 长期规则生效

- **例 1（未指定执行者，靠工作区画像选人）**：「给 `ticket-system` 加一个工单导出功能」
  - Phase A 锁定 `existing(ticket-system)`、`accessMode='write'`；
  - Phase B 看到候选池有 3 名空闲接管执行者（阿程 `backend/api`、阿文 `docs`、阿测 `testing`），走 1 次无会话 Phase B LLM（P6）→ 明确选出 `sess_cheng`（阿程）并立即派发。
- **例 2（命中长期分工/模型/归档规则）**：「帮 `memory-manager` 做一下最新改动的 code review」
  - Gate + Phase A 读取 `project:memory-manager` 长期记忆，命中规则：「code review 任务都派给新建的执行者，模型用 `deepseek v4 pro (max)`，做完 review 后归档」；
  - Phase B 确定性命中 P1 → **零 LLM 直接 `create_dsh({ cwd, model: { model: 'deepseek-v4-pro', reasoningEffort: 'max' }, lifecycle: 'ephemeral' })`**，并为该工单设置通用字段 **`autoArchive: 'on_done'`**（`accessMode: 'read'`，TaskBrief 注明只读评审不改代码）；
  - 工单经 `TurnVerdict` 落库 `resolution` 并转 `done` 后，Ticket 子系统自动归档该一次性执行者，向用户回报 review 意见。

---

## 4. 核心机制详细设计

### 4.1 Resolve 阶段与 Batch 同步落库（Resolve 对库 0 影响）

整个 ticket resolve 阶段（步骤 1–2 以及同步单的 `resolveExecutor` 预判）**严格只读、对数据库 0 写入、对硬盘 0 副作用**：

1. **硬规则确定性预解析（零 LLM）**：
   - 若带 `executorHint`：先在已纳管会话中精确/别名匹配；若唯一命中且 `mode='dispatch'`，自动带出其 `exact canonicalCwd` 作为强线索；若命中 `mode='observe'`、未接管会话或重名冲突，直接短路返回 `reject(code='need_user_confirm')`；
   - 若带 `workspaceHint`：经 `workspaceRegistry` 精确匹配工作区；
   - 若带 `dependsHint` / `followsHint`：按优先级确定性预消解——① 同批 `tempId` 精确命中（并做纯规则 DAG 检环）→ ② 已有 `ticketId` 精确命中 → ③ 自然语言线索（任务描述或已有 Topic 名；命中 Topic 时解析到其末端叶节点）交由下方 Phase A 对照 `RecentUserBuffer` 与近期工单解析（多义/找不到时 `reject(code='need_user_confirm', candidates)`）；
   - 对命中的已有工作区先调一次 `syncWorkspaceProfile(cwd)`（消除案例 01 的摸底写回窗口）；
   - 加载相关上下文：`RecentUserBuffer.snapshot()` + **全部已接管工作区的简明 `overview` 摘要**（用于判断调研是否关联已有项目）+ **近期活跃 `temp` 工作区/Topic 与近期工单摘要**（用于承接强相关续跑、解析 `dependsHint / followsHint`）+ 命中长期记忆 + 同 `cwd` 在跑工单摘要 + Chat 传入的 `chatContext`。
2. **Gate & Phase A 合并单次结构化 LLM 裁决（仍对库 0 写入）**：
   - **Gate 职责**：对照 `RecentUserBuffer`、长期记忆与 `chatContext` 核验——是否真派活（非纯知识问答）？目标/限制是否忠实原话？`chatContext` 中引用的目录约定或归档要求是否有据可查？
   - **Phase A 职责**：为每条 ticket 分别判定：
     - `workspace`（`existing / create / temp / need_user_confirm`）、`accessMode ('read' | 'write')`、粗粒度 `writeScope[]`、精炼 `acceptance`、`autoArchive`（默认 `'none'`，仅在有约定或用户单独要求时设 `'on_done' | 'on_terminal'`）；
     - 正交分离 **`dependsOn: string[]`**（纯调度等待，仅指向尚未 `done` 且确需等待其完成的前置单；前置若已处 `done / failed / cancelled / blocked` 绝不写入 `dependsOn`）与 **`plannedFollows: string[]`**（纯语义接棒，无论前置是同批上游还是已处 `done / failed / cancelled / blocked / working` 的老单；语义串行接棒可同时落入 `dependsOn` 与 `plannedFollows`，纯错峰排队只落 `dependsOn`）；
     - **`topic` 两步就地判定与提案生成（零图论推理）**：无 `plannedFollows`（0 个上游）→ 确定性新开 Topic 并生成初始提案（`source.kind='init'`，禁止自由 `attach` 老 Topic）；有 `plannedFollows`（≥1 个上游）→ 仅在 `{ 上游所属 Topic } ∪ { 新开 Topic }` 中择一；沿用上游 Topic 且新任务使需求更清晰时产出自然语言标题提案（`source.kind='follow'`，默认 `null` 防抖动）；用户原话/`chatContext` 显式改名则产出 `source.kind='user'` 提案。
3. **统一 Batch 同步落库（`storage.commitTicketBatch`）**：
   - Resolve 阶段全部通过（含同步即时单的 `resolveExecutor` 预判）后，为本批预先分配 `ticketId`（与新建 `topicId`），将同批 `tempId` 引用替换为真实 `ticketId`，并为所有工单关联的 `topicProposals` 标注 `source.ticketId`（包括 `kind='init'`；一般仅用户明确单独改 Topic 标题时才产生无 `ticketId` 的提案）；
   - 通过统一的批量事务接口 **`storage.commitTicketBatch({ newTopics?, tickets?, topicProposals? })`** 在单次同步事务内原子写入：本批新建 Topics、本批全部 Tickets 及对应 `topicProposals`（同属一个 Topic 的多条提案一次批量追加；纯用户改名时直接省略 `newTopics / tickets` 复用同一接口）；
   - 事务提交后，对本批有新增提案的每个 Topic 分别触发 **1 次 LLM** 基于当前全部 `proposals` 重算 `title`（按 `proposals.length` 单调条件防并发乱序回写）。

### 4.2 执行期：纯函数 `resolveExecutor` 与六级确定性优先选人漏斗

`judge.resolveExecutor(ticket, snapshot)` 为纯函数，无副作用，同步即时单与异步唤醒单共享同一实现。严格在 `canonicalCwd(executor.cwd) === canonicalCwd(ticket.workspaceCwd)` 且 `mode === 'dispatch'` 且未归档的候选池中决策。

> **`idle / busy` 语义约定**：执行者是否 `idle` **仅作为多候选时的派发参考**（如多个同样胜任的候选里优先挑 `idle` 的）；当仅有一个合适候选或已明确指定某个执行者时，即使其处于 `busy` 也**不改变派发决策**，直接交给 Ticket 子系统 queue 投递即可。

| 优先级 | 命中条件 | 决策结果 | 是否需 LLM |
|---|---|---|---|
| **P1** | 用户原话、`chatContext` 核实要求或长期规则明确要求「新建执行者」（可带模型 / ACP / `autoArchive` 要求） | `create_dsh(spec)` 或 `create_acp(spec)` | **否（0 次）** |
| **P2** | 用户显式指定了候选池中的唯一执行者 `E` | 直接 `dispatch(E)`（无论 `E` 此刻 `idle` 或 `busy`，交由 Ticket 子系统 queue 投递） | **否（0 次）** |
| **P3** | 命中唯一长期分工规则指向候选执行者 `E`（如「文档全给阿文」） | 同 P2，直接 `dispatch(E)` | **否（0 次）** |
| **P4** | 候选池为空（0 个可派活执行者，典型如 `create` / 新建 `temp` / 空工作区） | `create_dsh(spec)`（默认 `lifecycle='persistent', autoArchive='none'`，除非已明确归档要求） | **否（0 次）** |
| **P5** | 候选池仅 1 个执行者 `E`（含已有 `temp` 工作区续跑），且其 `pinnedTags / roleNote` 与当前任务无冲突 | 直接 `dispatch(E)`（即便 `E` 正 `busy` 也不改变决策） | **否（0 次）** |
| **P6** | 候选池 ≥ 2（或唯一候选存在定位冲突、或同 `cwd` 有并行 `write` 需评估写范围重叠） | 调用 **1 次无会话 Phase B LLM** 综合 `tags / pinnedTags / roleNote / profileStatus / idle 参考状态 / writeScope` 裁决：`dispatch(E)` / `create_dsh` / `queue_on_ticket`（仅用于同仓不同执行者 `writeScope` 撞车错峰）/ `ask` | **是（1 次）** |

> 当 P6 输出 `ask` 时：
> - **同步即时单** → `reject(code='need_user_confirm', stage='phase_b', question, options)`，不落脏单；
> - **异步唤醒单** → 工单切入 `blocked(waitingOn='user', reason='choose_executor', candidates)` 并通知 Chat。

### 4.3 `TaskBrief` 无侵入组装

`TaskBrief` 渲染为一条清晰结构化的标准用户消息投递给执行者，**绝不修改目标会话的系统提示词、工具列表或既有上下文**：
- 必填：`ticketId`、`goal`、`cwd`、`accessMode`；
- 按需注入：`acceptance`、`cognitionDigest`（精简项目 overview + 强相关规范）、`experience`（命中历史经验教训）、`attachments`（用户原消息携带的图片/文件路径）；
- 若 `accessMode === 'write'`：注入 `writeScope` 与 `concurrentPeers`（提醒勿 `git checkout -- .` / `git reset --hard`、勿随意切分支、遇冲突及时停下汇报）；
- 若 `accessMode === 'read'`：在指令中明示「本单为只读调研/评审，禁止修改业务仓库文件与提交改动」。

### 4.4 Ticket 子系统极简状态机：单票在途 + 单调 `messageId` 匹配 + 双锁零 LLM（`open → dispatched → working`）

完整规范见 [ticket-executor-state-machine.md](../ticket-executor-state-machine.md)，核心契约如下（严守零定时器）：
1. **双锁毫秒级快锁（严格零 LLM）**：保留单向嵌套 `withTicketLock(ticketId)` → `withExecutorLock(executorId)`（`onExecutorEvent` 仅持 `executorLock`），两把锁内严禁任何 LLM 调用（`TurnVerdict`、任务分类与事后归因全在锁外跑，落库时仅拿 `ticketLock` 复核版本号提交）。
2. **同执行者排队统一走 `dependsOn`，单票在途不检人类 `idle`**：
   - 若目标 Executor `E` 已有活跃 Ria 工单（`dispatched / working`），自动把 `E` 当前排队链尾追加到本单 `dependsOn` 并稳态留在 **`open`**（无冗余 `waitingOn='dependency'`，与 Topic / `follows` 完全正交）；
   - 若 `E` 无活跃 Ria 工单（哪怕此刻正运行人类手发回合），**不检查 `idle`**，分配唯一 `dispatchMessageId` 直接以 `queue` 模式投递给 `driver.dispatch(E, brief)`；**投递成功才置 `dispatched`**（瞬态失败按 §4.6 立即重试 1 次，硬拒直接 `open → failed`，绝不进 `dispatched`）。
3. **执行者侧单调 `messageId` 匹配（不依赖 `turn` 编号，DSH / ACP 对称）**：
   - 维护本单 `trackedMessages`（`dispatch` 与全部 `steer` 的 `pending_send / sent / matched / discarded` 状态），按单调 `seq` 消费事件：
     - `claimed / user/message(dispatchMessageId)` 命中 → **`dispatched → working`**；
     - 审批与阻塞提问挂起期间**保持 `working`**（仅挂轻量投影 `pendingInteraction`，彻底移除 `working ⇄ blocked` 回环）；
     - 收到 `turn_end` 时若仍有未匹配/待发 `steer`（非 `aborted`），暂缓结算保持 `working` 直至所有 `steer` 得到回复（ACP 优先追跑待发 `steer`，因同执行者排队走 `dependsOn`，绝不与下一单合批串台）；全部匹配后冻结区间快照、**立刻释放活跃槽与 `executorLock`**，转锁外 `TurnVerdict`；
     - 未领消息被清队（`inbox_discarded`）或会话归档 → 立即转 `blocked(environment)`。
4. **用户直发任务自动建单（`origin='observed'`）+ 事后归因（选项 B）与重启对账**：
   - 已纳管会话收到非 Ria `user/message(msgId)` 且无活跃工单时，锁外实时分类为 `resume_existing / new_task / ignore`：命中任务即直绑 `msgId` 建 `origin='observed'` 单切入 `working`（分类期间若已 `turn_end` 则按精确 `[msgId.seq, turn_end.seq]` 快照直接结算）；
   - 非 Ria 绑定回合 `turn_end` 时，对当前会话的 **`blocked` 工单 + 最近 1 张未 Follow `failed` 工单**做无侵入事后归因兜底（支持「用户中止 → 插临时杂活 → 说『继续刚才的任务』」自动结单，杂活 `unrelated` 零误触）；
   - `reconcileOnBoot` 扫描全部 `dispatched / working` 工单，按 `lastObservedSeq` 回放喂给同一单调匹配器对账。

### 4.5 回合结算：`TurnVerdict` + 顺带维护 `tags` / Topic 标题提案

收到 `turn_end` 后触发 1 次无会话结构化 `TurnVerdict` 裁决：
- **输入**：工单 `goal / acceptance / accessMode`、`stopReason`、Executor 末轮 `finalText`（过长时首尾+关键工具摘要裁剪）、工具报错/审批被拒信号、执行者当前 `tags / pinnedTags`、Topic 当前 `title`；
- **输出**：
  - `outcome`: `'done'` | `'blocked'` | `'failed'`
  - `summary`: 面向用户的简洁可交付结论（含产物/验证情况）
  - `waitingOn?` / `blockerReason?`: 当 `outcome='blocked'` 时必填（`'user'` | `'environment'`）
  - `executorTagPatch?`: `{ add?: string[], remove?: string[] }`（用于动态维护 `executor.tags`，**严禁改动或覆盖 `pinnedTags`**，零额外 LLM 调用）
  - `topicTitleProposal?`: `string | null`（默认 `null`；仅当本轮结果明显揭示了原本模糊主题的具体内容时，产出一句自然语言标题提案，如「明确为 SQLite 并发写锁超时排查」，以 `source: { kind: 'verdict', ticketId, sessionId, turnId }` 原子 append 到 `topic.proposals` 并触发 `title` 重算）
- **确定性短路与 Fail-closed**：
  - 若 `stopReason === 'aborted'` → 直接收口为 `blocked(waitingOn='user', reason='turn_aborted')`；
  - 若 `TurnVerdict` LLM 调用异常/超时/输出非法 JSON → **Fail-closed**，确定性降级为 `blocked(waitingOn='user', reason='verdict_unavailable')` 并附 Executor 末轮原文，绝不让工单滞留在 `working`；
- **落库与归档顺序**：
  - `TurnVerdict` 在**无锁**状态下对冻结快照运行；返回后仅拿毫秒级 `withTicketLock(ticketId)` 复核版本未变，在 `RiaStorage.transaction()` 内原子落库 `resolution`、工单状态、`reviewedAt=null`（末端待阅）、`executor.tags`，若产出 `topicTitleProposal` 则原子 append 至 `topic.proposals`；
  - 若 `proposals` 有新增，统一由 LLM 基于当前全部 `proposals` 重算 `topic.title`（按 `proposals.length` 单调条件防乱序回写，失败保留原 `title` 不阻塞主流程）；
  - 事务提交后再唤醒下游 `dependsOn` 并按工单 `autoArchive`（默认为 `'none'`；仅当有约定或单独要求设为 `'on_done' | 'on_terminal'` 时）经 `ticketLock → executorLock` 自动归档一次性执行者（重启漏归档由 `reconcileOnBoot` 补齐）；
  - 最后经出站通知（outbox）送达 Chat 汇报用户。

### 4.6 终态分层、瞬态自动重试（至多 1 次）与 `failed / cancelled` 原单恢复

- **终态分层**：
  - **`done`**：唯一**严格不可变终态**；补充、返工或二期推进统一开 Follow 新单；
  - **`failed` / `cancelled`**：**软终态（可闭环、可显式恢复）**——默认算作已完结结局（满足「有始有终」），但保留审计历史 `attempts[]`，允许在护栏内显式 `reopen` 回到 `open`（同时保住下游 `dependsOn` 依赖拓扑、不刷满重试废单）。
- **零定时器自动重试（至多 1 次，仅限明确瞬态/可重试错误）**：
  - **严格限定触发条件**：仅当 `autoRetryCount < 1` **且**属于明确无副作用或底层瞬态故障时（如派发投递瞬态失败、LLM API 429/5xx/网络中断导致的 `turn_end(error)`、ACP 进程意外崩溃且尚未产生不可逆副作用；**绝不对** `aborted`、审批拒绝、业务验收不通过、用户反问或写操作半截失败盲目自动重试）；
  - **执行机制（零定时器）**：不引入 `setTimeout` 延迟退避——在 `withTicketLock` 内将当前失败记入 `attempts[]`、递增 `autoRetryCount`（上限 1），立即把工单切回 `open` 并直接走下一次 `queue` 直派（若第 2 次仍失败则定格为 `failed` 并回报用户；若是上游 LLM 瞬时限流，DSH 自身请求层已有重试，Ticket 层最多补 1 次回合级自愈）。
- **用户显式原单恢复（`reopen`：`failed / cancelled → open`）**：
  - **硬护栏**：仅允许**未被任何已生效 `follows` 指向**的 `failed / cancelled` 工单恢复（已被 Follow 接棒或被 Follow 收口的老单严禁恢复，避免撕裂时间线；`done` 永不可恢复）；
  - **状态与审计**：保留历史 `attempts[]`，重置状态为 `open`（若上游仍有未完 `dependsOn` 则回到等待依赖）、清空当前 `resolution`、重置 `reviewedAt = null`，可附带本次 `retryNote` 注入新一轮 `TaskBrief`；
  - **执行者策略（优先复用原会话）**：若原绑定 Executor 仍存活、未归档、仍为 `dispatch` 模式且用户未显式要求换人，**直接复用原 Executor**（保留现场上下文）；若原会话已归档/失联或用户明确要求换人，则解绑旧会话并重新走 Phase B `resolveExecutor`；因此普通业务一次性规则推荐用 `autoArchive = 'on_done'`（失败/取消先保留会话便于原单恢复）。

---

## 5. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. Chat 误把纯问答当派活**（如「日志脱敏一般用什么正则？」） | Gate 对照 `RecentUserBuffer` 识破非派活 → `reject(code='invalid_intent')`，Chat 放弃建单直接回答 |
| **2. Chat 遗漏限制或擅自加码**（如漏掉「别动数据库」或私自扩范围） | Gate 核对原话后 `reject(code='invalid_intent', reason)`，Chat 当轮修正 `goal/acceptance` 重调 |
| **3. 指定执行者处于 `observe` 模式**（如「让临时压测跑一下」） | 不越权派活；返回 `reject(code='need_user_confirm')`，询问是否升级为 `dispatch` 后派发或改派他人/新建 |
| **4. 指定执行者未纳管、找不到或重名** | 不擅自侵入未纳管会话、不瞎猜；返回 `reject(code='need_user_confirm', candidates)`（若宿主存在同名未接管会话可提示“是否先接管再派”），零脏单 |
| **5. 独立新工具/新项目建正式工作区**（如「做一个日志脱敏工具」） | **默认先向用户确认目录名与落盘方式**（`reject(code='need_user_confirm')`，不建目录、不落脏单）；仅当本次原话已明确、命中长期约定、或 Chat `chatContext` 补充的近期约定经 Gate 核实成立时，才直接创建开工 |
| **6. 通用调研与已接管工作区领域高度相关**（如接管了 `memory-manager` 后发「调研一下本地向量检索方案」） | 返回 `reject(code='need_user_confirm')`，主动问一句「结合 `memory-manager` 现状调研，还是独立在临时目录做通用调研？」；与已接管工作区无关联时直接落 `temp` |
| **7. 临时工作区做完任务后，用户紧接着发强相关延伸任务** | 因 `temp` 会话默认不归档（`autoArchive='none'`），Phase A 命中原 `temp` 工作区与 Topic，Phase B 零 LLM 复用原会话无缝续跑；仅在用户有长期归档约定或单独要求（经 `chatContext`/原话核实）时才做完归档 |
| **8. 用户指定的新建路径已存在且非空** | 不覆盖文件，登记为已有目录正式工作区后直接派发（可按需异步补一次 `ensureWorkspaceRecon`） |
| **9. 同步建单时 Phase B 分不清派给谁**（含工作区正在摸底 `tags` 为空） | 复用纯函数 `resolveExecutor` 预判 → 直接 `reject(code='need_user_confirm', stage='phase_b', options)` 不落脏单，提示候选或稍等摸底完再派（与案例 01 §4.4 一致） |
| **10. 指定或唯一候选执行者此刻正忙（`busy`）** | **不改变 Phase B 派发决策**：若该执行者正在跑**另一张 Ria 工单**，Ticket 子系统在锁内自动将排队链尾追入本单 `dependsOn` 并稳态留 `open`（物理单票在途，绝不与前单 `steer` 串台）；若仅在跑**人类手发回合**（无活跃 Ria 单），不检 `idle` 直接 `queue` 投递置 `dispatched`，待会话领取切 `working`（仅多候选均胜任时 `idle` 才作选人参考；详见案例 09） |
| **11. 同工作区不同执行者并行 `write` 且 `writeScope` 撞车** | Phase B 可通过纯 `dependsOn` 错开先后或 `need_user_confirm`（不跨 Topic 产生 `follows`）；若 `writeScope` 明确隔离，则并行派发并在 `TaskBrief` 注入 `concurrentPeers` 并发防撞提示（详见案例 09） |
| **12. 执行者直接用文本反问用户并结束了 Turn**（未调 `ask_user_question`） | `TurnVerdict` 识破未完成、正在等澄清 → 结算为 `blocked(waitingOn='user', blockerReason)`（绝不误标 `done`），Chat 将问题带给用户 |
| **13. 执行中途用户直接打开目标会话接手、中止、插临时杂活再续跑** | 收到 `turn_end(aborted)` → 收口为 `blocked(waitingOn='user', reason='turn_aborted')`（同执行者排队单停 `open` 不冲入打扰）；随后用户直发新任务经 `msgId` 实时分类建 `origin='observed'` 单，杂活归因 `unrelated` 零误触；用户说「继续刚才的任务」跑完后经事后归因（选项 B：`blocked` + 最近 1 张未 Follow `failed`）自动结单 `done` 并唤醒下游 |
| **14. 目标会话静默异常掉回 `idle` 或被用户手工归档** | `status_anomaly` / `workspace/session-archived` 触发事件驱动 `replaySince`；确认异常中断后置 `blocked(waitingOn='environment')` 并通知 Chat |
| **15. `TurnVerdict` LLM 故障或输出损坏** | Fail-closed：确定性置 `blocked(waitingOn='user', reason='verdict_unavailable')` 并附上 Executor 末轮原文，永不卡死在 `working` |
| **16. 处于 `dispatched` 或 `working` 期间 `dsh web` 重启** | `reconcileOnBoot` 按 `lastObservedSeq` 回放喂给单调匹配器对账：`dispatched` 核对消息在队/已领/丢失；`working` 若重启前已有 `turn_end` 则补跑 `TurnVerdict` 正常结算，确实中断则置 `blocked(waitingOn='environment', reason='restart_interrupted')` 并通知 Chat |
| **17. 语义跟进前置工单（无论前置处于 `done` / `failed` / `cancelled` / `blocked`）**（如阶段 1 已做完未点已阅，用户直接让做阶段 2；或同节点分叉；或前置单卡住后下新指令） | Chat 通过 `followsHint` 传递声明式线索（无需预查 ID）；Resolve 阶段对库 0 写入，Phase A 登记 `plannedFollows` 并在 `{ 上游所属 Topic } ∪ { 新开 Topic }` 中选定归属；裁决通过后由 `storage.commitTicketBatch` 同步原子落库新单与附带标题提案（标注 `source.ticketId`）并按 Topic 批量重算 `title`；**建单期不提前改动老单状态/已阅**，待新单真正进入派发时触发执行期原子 Follow：`plannedFollows` 转正为 `follows`、现采前置单最新上下文、**将所有被 follow 的上游单自动置为已阅（`reviewedBy='auto_thread'`，分叉不误伤兄弟分支）**；仅 `blocked` 统一收口为 `cancelled(superseded_by_follow)`（绝不伪造 `done`）并清遗留审批（详见案例 03/04） |
| **18. 一次请求包含多件无语义接棒关系的任务**（如「让阿程做导出功能，顺便帮我跑一下缓存对比实验」） | 单次 `ria_chat_request({ tickets: [t1, t2] })` 提交；因两者彼此无 `plannedFollows`，确定性分别归入独立 Topic（绝不乱合并），各自独立派发与待阅 |
| **19. 用户明确要求「先记着、暂不执行，等我发令再做」** | 在无独立轻量 todo 系统之前，不建工单、不调用 `ria_chat_request`，由 Chat 先记着（必要时记入轻量待办记忆），等用户明确发令后再正式提单派发；若 Chat 误提单，Gate 对照 `RecentUserBuffer` 返回 `reject(code='invalid_intent')` 拦截 |
| **20. 瞬态故障自动重试与 `failed / cancelled` 原单恢复** | 明确瞬态故障（投递瞬态失败、网络/API 429/5xx 导致的 `turn_end(error)` 等）在 `autoRetryCount < 1` 时零定时器自动重试 1 次（记入 `attempts[]`），仍失败则定格 `failed`；未被已生效 `follows` 指向的 `failed / cancelled` 支持用户显式 `reopen` 回到 `open`（默认优先复用原存活 Executor，已归档/失联或用户要求换人时重走 Phase B），保住下游 `dependsOn` 拓扑；`done` 严格不可变 |

---

## 6. 待后续统一回写 `docs/architecture.md` 的增量变更备忘

1. **统一 `ria_chat_request` 纯声明式 Hint 签名，且 `dependsOn / follows / Topic` 三者彻底正交**：
   - 顶层收敛为 `{ tickets[], chatContext? }`（与 `ria_chat_scope({ ops, chatContext? })` 完全对称），取消 Chat 自由 `topicHint`、单独的 `supersedeTicketId` 与延迟放行 `holdForUser`（在引入独立轻量 todo 系统前，暂不执行的待办由 Chat 先记着，等用户发令再正式建单；若 Chat 误提单由 Gate 拦截），每条 ticket 内置 `workspaceHint / executorHint / dependsHint / followsHint`（零内部 ID 强耦合）；
   - **`dependsOn: string[]` 降纯为时序调度边**（彻底移除 `scheduleOnly` 标志位），与 Topic 归属、Follow 上下文及自动已阅完全无关；
   - **`follows`（建单期 `plannedFollows` → 执行期 `follows`）成为唯一语义拓扑边**：去掉冗余 `parent_ticket_id`，天然支持线性、分叉与汇合；末端叶节点 = 无已生效 `follows` 指向它的工单；执行期原子 Follow 将被 follow 上游（无论 `done / failed / cancelled / blocked`）置已阅，仅 `blocked` 统一收口为 `cancelled(superseded_by_follow)`（绝不伪造 `done`）；
   - **极简 Topic 归属、Resolve 零写库与统一 Batch 落库**：去掉 `Topic.desc` 与 `titleLocked`，单表存 `{ topicId, title, proposals, createdAt, updatedAt }`（`proposals` 为 JSON 数组，零业务锁；`proposal = { content, source: { kind, ticketId?, sessionId?, turnId? }, at }`，凡工单关联提案包括 `kind='init'` 均标注 `ticketId`，一般仅用户明确单独修改 Topic 时才出现无 `ticketId` 提案，`content` 可为自然语言建议）；建单期两步就地定 Topic——无语义上游必新开，有语义上游仅在 `{ 上游所属 Topic } ∪ { 新开 Topic }` 中择一（零图论、防乱飞）；整个 ticket resolve 阶段（预解析 → Gate & Phase A → 同步单 `resolveExecutor`）严格对数据库 0 写入；落库合并为单一批量事务接口 **`storage.commitTicketBatch({ newTopics?, tickets?, topicProposals? })`**（兼顾批量建单同步写提案与纯用户改名追加提案，消除重复接口），每批落库后按 Topic **统一由 LLM 基于全部 `proposals` 重算 1 次 `title`**（避免同批多提案重复调用 LLM，按 `proposals.length` 单调条件防并发乱序回写，失败保留原 `title` 不阻塞主流程）；目录约定、归档要求、别名、显式主题改名统一经自然语言 `chatContext` 交由 Supervisor 核实。
2. **纯函数 `judge.resolveExecutor` 实现同步即时单零复杂度「不落脏单」**：Phase B 选执行者抽为无副作用纯函数，同步即时单与异步唤醒单完全共用；同步即时单遇 `ask` 直接 `reject(code='need_user_confirm')` 不落库，异步唤醒单遇 `ask` 切 `blocked(waitingOn='user')`。
3. **Phase B 确定性优先 6 级漏斗（P1–P6）+ `idle` 仅作多候选参考**：规则/要求新建 / 显式指定 / 唯一分工规则 / 空候选池 / 无冲突单候选均走零 LLM 快路径，仅多候选或并发写冲突场景调 1 次 Phase B LLM；执行者 `idle / busy` 仅作多候选时的优先参考，单候选或已指定执行者即便 `busy` 也不改变派发决策。
4. **Ticket × Executor 极简 6 状态联动规范（详见 [ticket-executor-state-machine.md](../ticket-executor-state-machine.md)）**：
   - 保留单向双锁 `withTicketLock → withExecutorLock` 且**两把锁内严禁任何 LLM 调用（毫秒级快锁）**；
   - 同执行者排队统一走 `dependsOn` 稳态留 `open`（去掉 `waitingOn='dependency'`，上游异常不改下游状态），物理单票在途；无活跃 Ria 单时不检人类 `idle` 直接 `queue` 投递，**投递成功才置 `dispatched`**（硬败直接 `open → failed`）；
   - 执行者侧单调 `messageId` 匹配（不依赖 `turn` 编号，DSH / ACP 100% 对称）：匹配领取切 `working`，审批/提问留驻 `working.pendingInteraction`（砍掉 `working ⇄ blocked` 回环），`turn_end` 遇未回复 `steer` 自动延缓结算；
   - 保留用户直发任务自动建单（`origin='observed'`：`msgId` 实时分类建 `working` 单 + `turn_end` 无侵入事后归因选项 B 兜底，支持中止→插杂活→续跑自动结单）；`reconcileOnBoot` 扫描 `dispatched / working` 复用同一单调匹配器对账。
5. **新建工作区与临时工作区规则细化**：
   - 独立新项目 `create` **默认先向用户确认目录名与落盘方式**，除非本次原话明确、命中长期约定或经 `chatContext` 核实的近期约定；新建空目录直接 `profileStatus='ready'` 不白跑空摸底；
   - `temp` 临时工作区落 `<riaRoot>/scratch/<YYYYMMDD>-<slug>-<shortId>`、不注册正式 DSH 工作区、不跑摸底；其会话**默认不归档（`lifecycle='persistent', autoArchive='none'`）以承接后续强相关任务**，仅在用户有长期约定或单独要求（由原话/`chatContext` 经 Gate 核实）时自动归档；
   - 通用调研主题若与已接管工作区存在明显领域相关性，Phase A 主动 `reject(code='need_user_confirm')` 问一句是否结合该项目现状调研。
6. **不越权派活给 `observe` / 未接管会话**：显式点名 `observe` 或未接管会话时，统一 `reject(code='need_user_confirm')` 征求升级/接管确认。
7. **终态分层、瞬态自动重试（≤1 次）与 `failed / cancelled` 原单恢复**：`done` 为唯一严格不可变终态；`failed / cancelled` 为软终态，支持在**未被任何已生效 `follows` 指向**的护栏下显式 `reopen` 回到 `open`（保留 `attempts[]` 历史、保住下游 `dependsOn` 拓扑，默认优先复用原存活 Executor，已归档/失联或用户指定换人时重走 Phase B）；明确瞬态故障支持零定时器自动重试至多 1 次（`autoRetryCount < 1`），业务失败/中止/反问不自动重试。
