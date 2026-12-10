# 案例 02：派发单任务（已有 / 新建 / 临时工作区 + 选执行者 + 回合结算）

> **典型用户原话**：
> - 「让阿程做一下工单导出功能」（已有工作区 + 指定执行者，主流程）
> - 「做一个日志脱敏工具」（独立新工具 → 新建正式工作区 `create` 或确认位置）
> - 「调研一下本地向量检索方案」（纯调研 → 临时工作区 `temp` 或关联项目只读调研）
> - 「跑一下缓存命中率对比实验」（脚本/压测实验 → 临时工作区 `temp` 隔离写或已有项目基准测试）
>
> **状态**：初稿待对齐（对齐后一并纳入 [architecture.md](../architecture.md) 统一回写）
> **涉及要点**：统一 `ria_chat_request` 提案工具、Gate+Phase A 单次裁决 + 同步即时单的 Phase B 预判（需拍板时不落脏单）、Phase B 确定性优先选人漏斗、`TaskBrief` 无侵入组装、双锁加 `baseSeq` 派发、`TurnVerdict` 结算并顺带维护 `tags` / `Topic.desc` + 末端待阅 + 通用 `autoArchive`。

---

## 1. 前置现场（Mock 环境）

承接案例 01 摸底完成后的现场状态：

| 工作区 | `canonicalCwd` | `profileStatus` | 已登记会话（`exact` cwd） |
|---|---|---|---|
| `ticket-system` | `/home/dev/proj/ticket-system` | `ready` | `sess_cheng`（「阿程」，`dispatch`，空闲，`tags=['backend','api','state-machine']`）<br>`sess_wen`（「阿文」，`dispatch`，空闲，`tags=['docs','openapi']`）<br>`sess_ce`（「阿测」，`dispatch`，空闲，`tags=['testing','regression']`） |
| `memory-manager` | `/home/dev/proj/memory-manager` | `ready` | `sess_mem1`（「向量索引优化」，`dispatch`，空闲，`tags=['vector','indexing','storage']`） |
| `sandbox-test` | `/home/dev/proj/sandbox-test` | `ready` | `sess_tmp`（「临时压测」，`observe`，空闲，`tags=['benchmark']`） |

另外假设：
- 临时工作区根目录：`scratchRoot = <riaRoot>/scratch`（Ria 内置隔离目录，不注册为用户正式工作区）；
- 长期记忆中已存在 1 条分工/归档规则（供验证规则钩子）：「`memory-manager` 项目的 code review 任务都派给新建的执行者，模型用 `deepseek v4 pro (max)`，做完 review 后归档」；
- 当前无活跃未完结的相关 Topic，也无正在并行的 `write` 工单。

---

## 2. Chat 工具契约与统一二元 Gate

沿用案例 01 确立的正交设计，所有建单类派活统一收敛到 `ria_chat_request`（原生支持单单与案例 03 的多单 DAG，避免拆出单单/多单两套工具）：

```ts
ria_chat_request({
  tickets: Array<{
    tempId?: string             // 多单互相引用时使用（案例 03）
    goal: string                // 忠实用户原话的任务目标
    acceptance?: string         // 合理且不越界的验收标准（可留空由 Supervisor 结合项目画像补全）
    workspaceHint?: string      // 用户提及的工作区名 / 路径 / 新建或临时意向（声明式线索）
    executorHint?: string       // 用户指定的执行者名 / 新建 / 模型 / 归档意向
    dependsOn?: string[]        // 前置依赖 tempId 或已有 ticketId（案例 03）
    holdForUser?: boolean       // 仅建单暂不执行，等用户发令（案例 04）
    supersedeTicketId?: string  // 意向替代的阻塞/失败老单（案例 04）
    attachments?: Array<{ path: string; mime: string; name?: string }>
  }>,
  topicId?: string,             // 显式归属的已有 Topic（可选）
  topicTitle?: string,          // 新开 Topic 的建议标题（可选）
  chatContext?: string          // 统一可选自然语言背景线索（≤300 字）
})
```

### Chat 侧调用约束
1. **直呼即提交，不无谓预查**：用户原话明确（如「让阿程做一下工单导出功能」「做一个日志脱敏工具」）时，Chat 直接提交 `ria_chat_request`，**不先调用** `ria_chat_query`；仅当用户使用模糊指代（如「按刚才那张单继续」）且当前上下文无法辨识时，才先查 `ria_chat_query`。
2. **严禁擅自加码或造路径**：Chat 仅传达声明式 `goal / acceptance / workspaceHint / executorHint`，不擅自扩展功能范围，不替用户编造绝对路径，不越过 Supervisor 查宿主会话列表后强塞内部 `sessionId`。

### 统一二元裁决（`approve / reject`）与「同步即时单不落脏单」原则
- **建单期（Gate + Phase A）与同步立即执行单的 Phase B 预判**：
  - 对于没有 `dependsOn` 且 `holdForUser !== true` 的**单任务即时派活**，在落库建单之前，依次完成「硬规则预解析 → Gate & Phase A（1 次结构化 LLM）→ Phase B 选执行者（优先零 LLM 确定性快路径）」。
  - 只有全部明确无歧义时，Gate 才返回 **`approve(resolvedDispatchPlan)`**，Runtime 一次落地（建 Topic/Ticket + 必要时建目录/建会话 + 立即派发或排队），直接把最终状态（已开跑 / 已排队）同步回报给 Chat。
  - 若任一环节出现问题，统一返回 **`reject({ ok: false, code, reason, question?, options?, candidates? })`**，**数据库零脏单、硬盘零脏目录**：
    - `code: 'invalid_intent'`：Chat 误把纯知识咨询当派活、擅自加码/遗漏用户限制、或传错参数 → Chat 当轮修正重调（或放弃建单直接回答用户）；
    - `code: 'need_user_confirm'`：用户原话存在歧义、重名、目标执行者为 `observe` 模式/未接管、新项目落盘位置未定、或 Phase B 多个候选执行者难分高下 → 禁止 Chat 猜测重调，由 Chat 将 `question + options` 整理发给用户拍板后再重新发起。
- **异步唤醒单的区分**：若工单因 `dependsOn` 或 `holdForUser` 在建单期并未立刻跑 Phase B，而是在后续异步唤醒时 Phase B 出现分歧，此时工单早已合法落库，确定性切入 **`blocked(waitingOn='user', reason='choose_executor', candidates)`** 并主动通知 Chat（详见案例 03/04）。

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
  ├─ [Step 3] 预解析 + Gate & Phase A 裁决（合并为 1 次结构化 LLM）
  │    · 确定性预解析：按 executorHint='阿程' 检索已纳管会话 → 唯一命中 sess_cheng
  │      （mode='dispatch', canonicalCwd='/home/dev/proj/ticket-system'）
  │    · 调一次 syncWorkspaceProfile('/home/dev/proj/ticket-system')（已 ready，即时 no-op）
  │    · 注入上下文：RecentUserBuffer + ticket-system overview + 近期活跃 Topics + 命中长期记忆 + 在跑工单
  │    · Gate & Phase A 一次 LLM 裁决：
  │        - Gate 核验：确为真实派活、未篡改原意
  │        - Phase A 输出：
  │            workspace  = { kind: 'existing', projectId: 'ticket-system', cwd: '/home/dev/proj/ticket-system' }
  │            accessMode = 'write'
  │            writeScope = ['src/export/*', 'src/routes/*']
  │            acceptance = '实现工单数据导出接口，并通过 npm run typecheck 与 npm test'
  │            topic      = { mode: 'create', title: '工单导出功能', desc: '在 ticket-system 实现工单导出功能' }
  │
  ├─ [Step 4] Phase B（零 LLM 快路径）+ 原子落库 + 加锁派发
  │    · Phase B 确定性匹配：用户直呼 sess_cheng，exact cwd 匹配、mode='dispatch'、probe='idle'、
  │      同 cwd 无撞车在跑 write 单 → 直接命中 dispatch_now(sess_cheng)（0 次额外 LLM）
  │    · RiaStorage.transaction() 原子写入 Topic TP-01 与 Ticket T-101（status='open'）
  │      （新 Topic 首个节点，执行期 Follow 无前置可结）
  │    · 组装无侵入 TaskBrief（goal / acceptance / cwd / accessMode='write' / writeScope /
  │      cognitionDigest / experience / 并发提示）
  │    · withTicketLock(T-101) → withExecutorLock(sess_cheng)：
  │        - 复核 sess_cheng 仍空闲，记 baseSeq = lastObservedSeq，先置 T-101 为 working 并绑定 sess_cheng
  │        - 调用 DshSessionDriver.dispatch('sess_cheng', brief)（标准消息投递，不篡改会话配置）
  │
  ├─ [Step 5] Chat 秒级回复用户（阶段一派发回执）
  │    · 「已建单 T-101（工单导出功能），已派给 阿程（ticket-system）开始执行，完成后第一时间把结果带给你。」
  │
  └─ [Step 6] 事件驱动观测 + TurnVerdict 回合结算（零定时器）
       · DshSessionDriver 按单调 seq 串行推送 turn_start / tool_activity / turn_end
         （若中途触发审批或提问，按案例 08 桥接 LiveDecisionSlot；每条事件推进 lastObservedSeq）
       · 收到 turn_end(stopReason='completed', finalText=...) → 触发 1 次无会话 TurnVerdict LLM：
           - outcome          = 'done'
           - summary          = '已新增 /api/tickets/export（支持 JSON/CSV），补充单元测试，typecheck 与测试全部通过。'
           - executorTagPatch = { add: ['export'], remove: [] }（不碰 pinnedTags）
           - topicDesc        = '在 ticket-system 实现工单导出功能（已完成 JSON/CSV 导出接口并通过验证）'
       · RiaStorage.transaction() 原子结算：
           - T-101 → done，写 resolution 与 finishedAt，reviewedAt=null（作为 Topic 末端叶节点保持待阅）
           - 更新 sess_cheng.tags、刷新 TP-01.desc、释放执行者占用
       · 出站通知（outbox）投递给 Chat → Chat 向用户汇报交付结果与验证情况
```

---

### 3.2 新建正式工作区（「做一个日志脱敏工具」）

用户需求是一个**独立的工具/项目**，与现有已纳管工作区（`ticket-system`、`memory-manager`、`sandbox-test`）均不匹配：

| 现场条件 | Gate & Phase A 判定 | 后续动作 |
|---|---|---|
| **用户未指定存放位置，且无默认新项目根目录约定** | `reject(code='need_user_confirm')`（不落脏单、不建目录） | Chat 给出清晰选项请用户一步拍板：<br>1. 新建正式工作区（请给路径或项目名，如 `/home/dev/proj/log-sanitizer`）；<br>2. 先在 Ria 临时工作区里做个独立工具原型；<br>3. 放到某个已有工作区下。 |
| **用户已明确目录/项目名**（如「在 `/home/dev/proj/log-sanitizer` 新建项目做一个日志脱敏工具」），**或已确认上述选项 1** | `approve` → `workspace = { kind: 'create', name: 'log-sanitizer', cwd: '/home/dev/proj/log-sanitizer' }`, `accessMode = 'write'` | 1. Runtime `mkdir -p` 并规范化 `canonicalCwd`；<br>2. 在宿主工作区注册表与 Ria `workspaces` 中登记为正式工作区，因是全新空目录直接置 `profileStatus='ready'`（**不白跑空目录 Inspector 摸底**）；<br>3. Phase B 见该 `exact cwd` 下候选池为空 → **零 LLM 直接 `create_dsh(lifecycle='persistent', title='日志脱敏工具')`**，登记为 `mode='dispatch', createdBy='ria'` 后立刻派发。 |
| **用户指定路径在磁盘上已存在且非空**（但此前未纳管） | 仍可 `approve`（登记为既有目录的正式工作区） | 不覆盖原文件，登记 `canonicalCwd` 后直接派发；若目录内已有代码工程，可异步补一次 `ensureWorkspaceRecon` 建画像。 |

---

### 3.3 临时隔离工作区：纯调研 vs 对比实验

针对不依附正式业务仓库、不希望污染工作区列表的探索类任务，Phase A 启用 **`temp` 临时隔离工作区**：

- **路径生成**：`<riaRoot>/scratch/<YYYYMMDD>-<slug>-<shortId>`（确定性创建，规范化 `canonicalCwd`，在 Ria `workspaces` 中标记 `kind='temp'`、**不注册到用户正式 DSH 工作区列表**，不触发 Inspector 摸底）。

| 子场景 | 原话示例 | Workspace & `accessMode` 判定 | 执行者与归档行为 |
|---|---|---|---|
| **通用纯调研** | 「调研一下本地向量检索方案」（近期对话与 `memory-manager` 无明显上下文关联） | `workspace = { kind: 'temp', cwd: '<riaRoot>/scratch/...' }`<br>`accessMode = 'read'`（不碰任何用户项目，可在临时目录保存调研报告如 `report.md`） | Phase B 候选池为 0 → 零 LLM `create_dsh`；在 `TaskBrief` 中要求输出结构化对比结论（并可落报告文件）；结算后回报完整结论（会话是否默认 `autoArchive='on_done'` 见 §6 讨论点 #2） |
| **结合已有项目的只读调研** | 「结合 `memory-manager` 现状调研一下本地向量检索方案」（或近期对话刚在讨论 `memory-manager` 的检索改造） | `workspace = { kind: 'existing', projectId: 'memory-manager', cwd }`<br>`accessMode = 'read'` | Phase B 命中 `sess_mem1`（空闲则复用）；无侵入原则下**不设硬只读开关**，在 `TaskBrief` 提示词明确约定「只读调研、严禁修改仓库代码」 |
| **独立对比实验** | 「跑一下缓存命中率对比实验」（对比 LRU / LFU / W-TinyLFU 等，不绑定具体业务仓） | `workspace = { kind: 'temp', cwd: '<riaRoot>/scratch/...' }`<br>`accessMode = 'write'`（允许在临时隔离目录内编写基准脚本与数据并运行） | Phase B 零 LLM `create_dsh`，跑完实验由 `TurnVerdict` 提炼对比指标与结论回报，脚本与原始数据保留在 scratch 目录供随时查阅或同 Topic 追问复用 |
| **疑似关联已有项目且存在歧义** | 「调研一下本地向量检索方案」且无法判断是要通用选型还是贴合 `memory-manager` 源码做方案 | 仅当确实两可时 → `reject(code='need_user_confirm')` | Chat 问一句：「是独立做通用方案调研（放临时目录），还是结合 `memory-manager` 现有代码做选型？」 |

---

### 3.4 已有工作区未指定执行者 + 长期规则生效

- **例 1（未指定执行者，靠工作区画像选人）**：「给 `ticket-system` 加一个工单导出功能」
  - Phase A 锁定 `existing(ticket-system)`、`accessMode='write'`；
  - Phase B 看到候选池有 3 名空闲接管执行者（阿程 `backend/api`、阿文 `docs`、阿测 `testing`），走 1 次无会话 Phase B LLM 裁决 → 明确选出 `sess_cheng`（阿程）并立即派发。
- **例 2（命中长期分工/模型/归档规则）**：「帮 `memory-manager` 做一下最新改动的 code review」
  - Gate + Phase A 读取 `project:memory-manager` 长期记忆，命中规则：「code review 任务都派给新建的执行者，模型用 `deepseek v4 pro (max)`，做完 review 后归档」；
  - Phase B 确定性命中规则第 1 优先级 → **零 LLM 直接 `create_dsh({ cwd, model: { model: 'deepseek-v4-pro', reasoningEffort: 'max' }, lifecycle: 'ephemeral' })`**，并为该工单设置通用字段 **`autoArchive: 'on_done'`**（`accessMode: 'read'`，TaskBrief 注明只读评审不改代码）；
  - 工单经 `TurnVerdict` 落库 `resolution` 并转 `done` 后，Ticket 子系统自动归档该一次性执行者，向用户回报 review 意见。

---

## 4. 核心机制详细设计

### 4.1 建单期：预解析 + Gate & Phase A（1 次 LLM）

1. **硬规则确定性预解析（零 LLM）**：
   - 若带 `executorHint`：先在已纳管会话中精确/别名匹配；若唯一命中且 `mode='dispatch'`，自动带出其 `exact canonicalCwd` 作为强线索；若命中 `mode='observe'`、未接管会话或重名冲突，直接短路返回 `reject(code='need_user_confirm')`；
   - 若带 `workspaceHint`：经 `workspaceRegistry` 精确匹配工作区；
   - 对命中的已有工作区先调一次 `syncWorkspaceProfile(cwd)`（消除案例 01 的摸底写回窗口）；
   - 加载相关上下文：`RecentUserBuffer.snapshot()` + 候选工作区 `overview` + 活跃 Topic 摘要 + 命中长期记忆 + 同 `cwd` 在跑工单摘要。
2. **Gate & Phase A 合并单次结构化 LLM 裁决**：
   - **Gate 职责**：核对 `RecentUserBuffer` 与可选 `chatContext`——是否真派活（非纯知识问答）？目标/限制是否忠实原话（未擅自加码或丢失否定约束）？
   - **Phase A 职责**：判定 `workspace`（`existing / create / temp / need_user_confirm`）、`accessMode ('read' | 'write')`、粗粒度 `writeScope[]`、精炼 `acceptance`、`topic` 归属（`create` 新开或 `attach` 已有活跃 Topic）。

### 4.2 执行期：Phase B 确定性优先选人漏斗

严格在 `canonicalCwd(executor.cwd) === canonicalCwd(ticket.workspaceCwd)` 且 `mode === 'dispatch'` 且未归档的候选池中决策，尽量避免无谓 LLM 调用：

| 优先级 | 命中条件 | 决策结果 | 是否需 LLM |
|---|---|---|---|
| **P1** | 用户原话或长期规则明确要求「新建执行者」（可带模型 / ACP / `autoArchive` 要求） | `create_dsh(spec)` 或 `create_acp(spec)` | **否（0 次）** |
| **P2** | 用户显式指定了候选池中的唯一执行者 `E` | `E` 空闲且无写撞车 → `dispatch_now(E)`；`E` 正忙 → `queue_on_ticket(E.tail, E)` | **否（0 次）** |
| **P3** | 命中唯一长期分工规则指向候选执行者 `E`（如「文档全给阿文」） | 同 P2（空闲直派 / 忙则排队） | **否（0 次）** |
| **P4** | 候选池为空（0 个可派活执行者，典型如 `create` / `temp` / 空工作区） | `create_dsh(spec)`（默认模型跟随配置） | **否（0 次）** |
| **P5** | 候选池仅 1 个执行者 `E`，且其 `pinnedTags / roleNote` 与当前任务无冲突 | 空闲直派 `dispatch_now(E)` / 忙则排队 | **否（0 次）** |
| **P6** | 候选池 ≥ 2（或唯一候选存在定位冲突、或同 `cwd` 有并行 `write` 需评估写范围重叠） | 调用 **1 次无会话 Phase B LLM** 综合 `tags / pinnedTags / roleNote / profileStatus / 当前负载 / writeScope` 裁决：`dispatch_now` / `create_dsh` / `queue_on_ticket` / `ask` | **是（1 次）** |

> 当 P6 输出 `ask` 时：
> - **同步即时建单** → 不落脏单，返回 `reject(code='need_user_confirm', stage='phase_b', question, options)` 退回 Chat 问用户；
> - **异步唤醒单**（`dependsOn` / `holdForUser` 后续触发）→ 工单落 `blocked(waitingOn='user', reason='choose_executor', candidates)` 并通知 Chat。

### 4.3 `TaskBrief` 无侵入组装

`TaskBrief` 渲染为一条清晰结构化的标准用户消息投递给执行者，**绝不修改目标会话的系统提示词、工具列表或既有上下文**：
- 必填：`ticketId`、`goal`、`cwd`、`accessMode`；
- 按需注入：`acceptance`、`cognitionDigest`（精简项目 overview + 强相关规范）、`experience`（命中历史经验教训）、`attachments`（用户原消息携带的图片/文件路径）；
- 若 `accessMode === 'write'`：注入 `writeScope` 与 `concurrentPeers`（提醒勿 `git checkout -- .` / `git reset --hard`、勿随意切分支、遇冲突及时停下汇报）；
- 若 `accessMode === 'read'`：在指令中明示「本单为只读调研/评审，禁止修改业务仓库文件与提交改动」。

### 4.4 加锁投递与事件驱动闭环

严格遵守五道无遗漏闭环（零定时器）：
1. 按固定锁序获取 `withTicketLock(ticketId)` → `withExecutorLock(executorId)`；
2. 锁内二次复核执行者空闲（防止并发抢占），写入 `attempt = { requestId, baseSeq: lastObservedSeq, startedAt }` 并先将工单切为 `working`；
3. 调用 `driver.dispatch(executorId, brief)`；若同步抛错或被宿主拒绝，立即同步结算为 `failed` 并释放执行者；
4. 后续按 `executorId` 严格 FIFO 消费 `ExecutorEvent` 并持久化推进 `lastObservedSeq`；若出现 `status_anomaly`（无 `turn_end` 却掉回 `idle/error/archived`）立刻事件驱动执行一次 `replaySince(lastObservedSeq)` 回补。

### 4.5 回合结算：`TurnVerdict` + 顺带维护 `tags` / `Topic.desc`

收到 `turn_end` 后触发 1 次无会话结构化 `TurnVerdict` 裁决：
- **输入**：工单 `goal / acceptance / accessMode`、`stopReason`、Executor 末轮 `finalText`（过长时首尾+关键工具摘要裁剪）、工具报错/审批被拒信号、执行者当前 `tags / pinnedTags`、Topic 当前 `desc`；
- **输出**：
  - `outcome`: `'done'` | `'blocked'` | `'failed'`
  - `summary`: 面向用户的简洁可交付结论（含产物/验证情况）
  - `waitingOn?` / `blockerReason?`: 当 `outcome='blocked'` 时必填（`'user'` | `'environment'`）
  - `executorTagPatch?`: `{ add?: string[], remove?: string[] }`（用于动态维护 `executor.tags`，**严禁改动或覆盖 `pinnedTags`**，零额外 LLM 调用）
  - `topicDesc`: 刷新后的 1~2 句 Topic 摘要（目标 + 当前最新进展/结论/卡点）
- **确定性短路与 Fail-closed**：
  - 若 `stopReason === 'aborted'` → 直接收口为 `blocked(waitingOn='user', reason='turn_aborted')`；
  - 若 `TurnVerdict` LLM 调用异常/超时/输出非法 JSON → **Fail-closed**，确定性降级为 `blocked(waitingOn='user', reason='verdict_unavailable')` 并附 Executor 末轮原文，绝不让工单滞留在 `working`；
- **落库与归档顺序**：
  - 先在 `RiaStorage.transaction()` 内原子落库 `resolution`、工单终态、`reviewedAt=null`（末端待阅）、`executor.tags`、`topic.desc` 并释放执行者；
  - 事务提交后再按工单 `autoArchive`（`'on_done' | 'on_terminal'`）归档一次性执行者（重启漏归档由 `reconcileOnBoot` 补齐）；
  - 最后经出站通知（outbox）送达 Chat 汇报用户。

---

## 5. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. Chat 误把纯问答当派活**（如「日志脱敏一般用什么正则？」） | Gate 对照 `RecentUserBuffer` 识破非派活 → `reject(code='invalid_intent')`，Chat 放弃建单直接回答 |
| **2. Chat 遗漏限制或擅自加码**（如漏掉「别动数据库」或私自扩范围） | Gate 核对原话后 `reject(code='invalid_intent', reason)`，Chat 当轮修正 `goal/acceptance` 重调 |
| **3. 指定执行者处于 `observe` 模式**（如「让临时压测跑一下」） | 不越权派活；返回 `reject(code='need_user_confirm')`，询问是否升级为 `dispatch` 后派发或改派他人/新建 |
| **4. 指定执行者未纳管、找不到或重名** | 不擅自侵入未纳管会话、不瞎猜；返回 `reject(code='need_user_confirm', candidates)`（若宿主存在同名未接管会话可提示“是否先接管再派”），零脏单 |
| **5. 新工具/新项目未指定落盘路径**（如「做一个日志脱敏工具」） | 视配置决定（见 §6 讨论点 #3）：无明确目录约定则 `reject(code='need_user_confirm')` 给出“新建正式工作区 / 临时目录 / 归入已有工作区”选项，不建空目录、不落脏单 |
| **6. 用户指定的新建路径已存在且非空** | 不覆盖文件，登记为已有目录正式工作区后直接派发（可按需异步补一次 `ensureWorkspaceRecon`） |
| **7. 同步建单时 Phase B 分不清派给谁**（含工作区正在摸底 `tags` 为空） | 同步即时单直接 `reject(code='need_user_confirm', stage='phase_b', options)` 不落脏单，提示候选或稍等摸底完再派（与案例 01 §4.4 完全一致） |
| **8. 指定或选中的执行者正在忙于另一张单** | Phase B 走 `queue_on_ticket(tailTicketId, E)` 挂载 `scheduleOnly: true` 依赖排队，Chat 立刻告知“已建单并排在上一单之后，做完自动接棒”（详见案例 09） |
| **9. 同工作区已有并行的 `write` 工单且 `writeScope` 撞车** | Phase B 优先通过 `dependsOn(scheduleOnly=true)` 错开排队或 `need_user_confirm`；若 `writeScope` 明确隔离，则并行派发并在 `TaskBrief` 注入 `concurrentPeers` 并发防撞提示（详见案例 09） |
| **10. 执行者直接用文本反问用户并结束了 Turn**（未调 `ask_user_question`） | `TurnVerdict` 识破未完成、正在等澄清 → 结算为 `blocked(waitingOn='user', blockerReason)`（绝不误标 `done`），Chat 将问题带给用户 |
| **11. 执行中途用户直接打开目标会话接手并中止 Turn** | 收到 `turn_end(aborted)` → 收口为 `blocked(waitingOn='user', reason='turn_aborted')` 并回报用户，绝不硬重启或覆盖用户操作 |
| **12. 目标会话静默异常掉回 `idle` 或被用户手工归档** | `status_anomaly` / `workspace/session-archived` 触发事件驱动 `replaySince`；确认异常中断后置 `blocked(waitingOn='environment')` 并通知 Chat |
| **13. `TurnVerdict` LLM 故障或输出损坏** | Fail-closed：确定性置 `blocked(waitingOn='user', reason='verdict_unavailable')` 并附上 Executor 末轮原文，永不卡死在 `working` |
| **14. 执行期间 `dsh web` 重启** | `reconcileOnBoot` 按 `lastObservedSeq` 回放对账：重启前已有 `turn_end` 则补跑 `TurnVerdict` 正常结算；确实中断则置 `blocked(waitingOn='environment', reason='restart_interrupted')` 并通知 Chat |
| **15. 目标工作区尚有未完结相关 Topic**（如紧接着「顺便加上导出功能」） | Phase A 判定 `topic.mode = 'attach'`；执行期原子挂载到该 Topic 主干末端并将前置过程节点自动标为已阅（若前置老单正卡住则触发案例 04 结老建新） |

---

## 6. 待讨论对齐的 4 个决策点

请确认以下 4 个产品与机制细节，对齐后我即刻定稿案例 02：

1. **同步即时单在 Phase B 遇 `ask` 是否「不落脏单」**：
   - 草案采用：同步立即执行的单任务，若 Phase B 分不清派给谁，直接 `reject(code='need_user_confirm')` 不落库（与 Phase A 体验统一，看板零废单）；仅异步唤醒单（如案例 03 `dependsOn` 完成后唤醒）遇分歧才落 `blocked(waitingOn='user')`。是否认可？
2. **`temp` 临时工作区会话的默认归档策略**：
   - 「调研一下本地向量检索方案」「跑一下缓存命中率对比实验」这类在 `<riaRoot>/scratch/...` 里建的一次性会话，做完后默认是 **`autoArchive = 'on_done'`（自动归档会话，保留 scratch 目录文件）**，还是默认 **`autoArchive = 'none'`（不自动归档，保持常驻直到用户手工归档或命中显式归档规则）**？
3. **「做一个日志脱敏工具」遇到已配置默认项目根目录时的行为**：
   - 当未配置默认项目根目录时肯定先问用户；若用户已在设置/长期记忆里配置了默认新项目根目录（如 `/home/dev/proj`），是**直接按规范目录名新建正式工作区开工**，还是依然先向用户确认目录名与是否建正式项目？
4. **通用调研遇到相关已接管项目时的默认倾向**：
   - 如现场已接管 `memory-manager`，用户新开话题发一句「调研一下本地向量检索方案」（近期对话并无 `memory-manager` 上下文）：默认是**直接落 `temp` 隔离目录不打扰用户**，还是**偏向问一句要不要结合 `memory-manager`**？

---

## 7. 待后续统一回写 `docs/architecture.md` 的增量变更备忘（草案）

1. **统一 `ria_chat_request` 复合签名**：单单与多单 DAG（`tickets[]` + `topicId?` + `chatContext?`）统一入口，兼容案例 02/03/04。
2. **同步即时单的 Phase B 预判与零脏单约定**：即时单在落库前完成「Gate + Phase A + Phase B」，任一步需要用户拍板均统一返回 `reject(code='need_user_confirm')`，不在数据库留脏单；异步唤醒单需拍板时再切 `blocked(waitingOn='user')`。
3. **Phase B 确定性优先 6 级漏斗（P1–P6）**：规则新建 / 显式指定 / 唯一分工规则 / 空候选池 / 无冲突单候选均走零 LLM 快路径，仅多候选或冲突场景调 1 次 Phase B LLM。
4. **`temp` 临时工作区与新建空工作区规则**：`temp` 落 `<riaRoot>/scratch/<YYYYMMDD>-<slug>-<shortId>`、不注册为正式 DSH 工作区、不跑摸底；`create` 新建空工作区直接置 `profileStatus='ready'` 不白跑空摸底；`temp` 会话默认归档策略待 §6 确认。
5. **不越权派活给 `observe` / 未接管会话**：显式点名 `observe` 或未接管会话时，统一 `reject(code='need_user_confirm')` 征求升级/接管确认。
