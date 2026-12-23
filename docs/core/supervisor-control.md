# 核心设计 · Supervisor 控制面（`lib/supervisor/`）

> **隶属**：[总体架构](../architecture.md) · 核心设计
> **关联文档**：[存储抽象层与领域模型](storage-and-model.md) · [Executor 抽象层](executor-driver.md) · [Ticket × Executor 状态机](ticket-executor-sm.md)

Supervisor 拆分为 **`judge/`（纯裁决，零库写、零副作用）**、**`runtime/`（确定性状态机、`TaskBrief` 渲染、`LiveDecisionSlot` 审批竞速、单向毫秒双锁与纯通用 6 状态 Ticket 子系统）**、与 **`inspector/`（一次性只读 Inspector 模板，见[外围设计 · 记忆与反思](../peripheral/memory-and-inspector.md)）**。

---

## 1. 分层 Gate（0 LLM 硬规则快门禁 + 先展开再审核二元语义门禁）

按操作风险与语义歧义实行分层门禁，避免所有写操作一刀切走重 LLM Gate：

### 1.1 确定性硬规则快门禁（0 LLM，毫秒级放行）
- **`ria_chat_tickets(actions: [mark_reviewed])`**：纯 UI 阅读态，校验 `ticketId` 合法直接同步落库，0 LLM；
- **明确目标或最近项目的紧急刹车 `ria_chat_stop(mode='pause')`**：当 `RecentUserBuffer.isHumanTurn === true`（确为用户本轮亲口发话，非系统通知回合）且命中以下任一情况时，**0 LLM 瞬间放行立刻刹车止损**：① `scope='all'`（显式全停）；② 精确命中单张工单、单个会话或单个工作区；③ `scope='workspace'` 且省略 `target`（如用户单发「停」——Chat 若能从近期对话直接明确当前焦点工作区则传该 `target`，否则省略由 Resolve 确定性锁定最近活跃的有在跑/排队任务的工作区，仅暂停该工作区并在回执中列出其他仍在运行的工作区）。仅在显式 `target` 多义/未命中，或涉及 `mode='cancel'` 废单时才进入语义 LLM Gate。

### 1.2 先展开再审核的二元语义 LLM Gate（`approve / reject`）
- **独立取证**：读取 `RecentUserBuffer.snapshot()` + 预解析展开结果 + 活跃 Topic / 近期工单 + 同 `scope` 纯自然语言长期记忆 + 运行时开关（如 `contextAssist`）。
- **审核前完整展开（对库 0 写入、对硬盘 0 副作用）**：
  - **`ria_chat_scope`**：先完成工作区 `(hostId, cwd)` 解析、严格 `exact (hostId, cwd)` 会话扫描（支持按可选 `driverId` 过滤；同名路径命中多个 `hostId` 未指明时 `reject(need_user_confirm)`）与 Net Diff，生成精确到 `workspace + sessionId + targetMode` 及影响面（在跑单/`open` 排队单）的 `ResolvedScopePlan` 再送审；任一项有误暂缓整体不部分落地，Runtime 照单落地不再做发散二次扫描；
    - **同工具内支持 `create_executor`（在目标工作区批量新建专用执行者，如「在 `ticket-system` 工作区新建执行者阿文（负责文档）、阿审（负责 review，模型用 `deepseek v4 pro`，只读）」）**：
      - Resolve 期（0 写库、0 建会话）解析目标工作区 `(hostId, cwd)`（优先命中已纳管工作区，其次唯一命中宿主 `workspaceRegistry` 可随批准一并登记，找不到/多义则 `reject(need_user_confirm)`）、按 `driverHint` 或 `hostId` 默认驱动定驱动、将声明式 `modelHint` 对照 `driver.listModels()` 消解为精确已授权模型（不匹配/多义列选项 `reject(need_user_confirm)`）、校验目标驱动支持所需 `sandboxMode`（如 `'read-only'`；不支持强只读模式的 ACP 驱动 Fail-closed 拒绝）并检查同名会话碰撞；
      - Gate 批准后，Runtime 逐项调 `driver.create({ cwd, title, model, sandboxMode })`（DSH 按 `sessionController.create → resolveAgent → rename → selectModel → session.append('sandbox/mode', { mode })` 初始化；若批内任一项创建失败则立即尽力 `driver.archive` 补偿清理已建会话，严守整批原子、零孤儿会话），随后单同步事务写入 `executors`（`createdBy='ria'`, `mode='dispatch'`, `sandboxMode`, `pinnedTags`, `negTags`, `roleNote`, `profiledAt=now`），并按需将成员分工/禁区约定同步记入对应工作区 `project:<workspaceId>` 的 `source='user'` 规则；若目标工作区已 `ready` 不再对空白新会话白跑摸底，未 `ready` 时仅按需摸底仓库 `overview` 且严禁覆盖其 `pinnedTags / negTags / roleNote`；
  - **`ria_chat_plan`**：统一管理全部一次性轻量计划（存于 `<riaRoot>/state.json` 的 `plans[]`，不入 SQLite、不设 `plan_events`、不存 `title / topicId`）：`status='pending'` 即 Todo 待办（不挂 `trigger`，随时增删改）；`status='active' | 'paused'` 为正式生效/暂停中的一次性动态推进或定时/条件触发计划（支持可选一次性 `trigger`：`schedule / on_boot / on_tickets / on_driver_ready`；对外展示标题自动派生自关联首张工单的 `Topic.title` 或 `firstLinePreview(notes)`）；`done / cancelled` 终结即从 `state.json.plans[]` 移除并记入 `supervisor-events.jsonl`；**不做周期复用 `Plan`——周期任务直接交由 DSH 原生 `ctx.schedule` 管理，每次到点触发在 Chat 中独立新建一个全新一次性 `Plan`（或单张 `Ticket`）**：
    - **授权铁律**：将 `pending / paused` 切入 `active` 必须 **`isHumanTurn === true`**；创建全新 `active Plan` 仅允许在 **`isHumanTurn === true`** 或 **DSH 原生周期 `scheduler` 触发回合**（`source.kind === 'schedule'` 且非 `[SCHEDULE CHANGE]`，Gate 核验所建计划严格忠实于当次定时提示词）下放行，绝不允许普通工单回调回合擅自新开计划或把待办开工；
    - **触发器前置展开与校验（Resolve 0 写库、0 改文件）**：
      - **Todo（`pending`）门控**：`status === 'pending'` 严禁携带 `trigger`；凡用户明确预约一次性定时/重启/条件触发即直接以 `status='active'` + `trigger(state='armed')` 写入 `state.json.plans[]`；
      - `schedule`：校验宿主 `ctx.schedule` 可用（不可用则 Fail-closed 拒绝，**严禁回退 `setTimeout`**）与时间/时区无歧义且具未来触发点（歧义时间如未说明上午/晚上的“10 点”先 `reject(need_user_confirm)`；**从 `paused → active` 恢复已过期的一次性 `schedule` 时同样返回 `reject(need_user_confirm)`** 请用户选择「清触发器立即执行」或「改约新时间」，避免底层 `ctx.schedule.edit({ active: true })` 抛 `not_future`；若用户明确提出周期性重复任务如「每天 9 点…」，直接引导/委托 DSH 原生 `ctx.schedule` 建周期任务指向 `chatSessionId`，每次到点独立起新 `Plan`，不写入 `state.json.plans[]`）；
      - `on_boot`：绑定当前进程 `armedBootId = currentBootId`（确保不在当前进程误触，仅下次重启一次性触发）；
      - `on_tickets`：将声明式 `watchTicketHints` 预消解为精确已存在 `ticketIds[]`（找不到/多义或创建时已全满足则 `reject(need_user_confirm / invalid_intent)`，防武装死触发器或空等已完工单）；
      - `on_driver_ready`：校验 `driverId` 存在且当前确为离线（已在线则提示用户可直接派发）；
    - **两阶段落地与外部宿主同步（零半提交脏态）**：
      - 纯 Todo 操作（`pending` 新建/改稿/删除）直接原子更新 `<riaRoot>/state.json` 的 `plans[]`，0 SQLite 写、0 宿主 `schedule` 调用；
      - 涉及 `active / paused / done / cancelled` 的变更按单计划串行持 `withPlanLock(P)`：① 预分配新建 `planId` → 先对新增一次性 `schedule` 调 `ctx.schedule.create(..., chatSessionId)`（任务名取 `planDisplayTitle = derivedTopic?.title ?? firstLinePreview(notes)`；任一失败立即补偿删除已建项、不写文件）；② 原子写盘 `<riaRoot>/state.json` 更新 `plans[]`（若为 `done / cancelled` 则移出 `plans[]` 并记入 `supervisor-events.jsonl`；若产出了已产单计划的新 `topicTitle`，同步骤在 SQLite 同步更新 `topics.title`；若写盘失败亦补偿删除刚建的 DSH `scheduleId`）；③ 落盘后对既有 `scheduleId` 异步应用 `ctx.schedule.edit(..., chatSessionId)`（暂停 `active:false` / 恢复 `active:true` / 改时 / 改标题 / 终态 `delete`，全程传 `chatSessionId` 作 `actorSessionId` 以跳过向 Chat 注入冗余 `[SCHEDULE CHANGE]`）；④ 凡进入 `status='active' && trigger.state==='armed'`（含 `create / set_trigger / pending·paused → active`）立即执行一次同期复核（防 Gate 或 `paused` 期间目标工单/远端驱动已就绪造成永久搁浅）；
    - **系统回调回合（`!isHumanTurn`）权限边界**：仅当该 `Plan` 已为 `active` 且命中本回合因果唤醒源 `activeTurnWakePlanIds` 时，允许更新其 `notes`、标 `done`（移出 `state.json.plans[]`），或按 `Plan.notes` 既有授权设置下一阶段一次性 `trigger`（经语义 Gate 核验用户原计划确有此安排，如「先跑验证 → 再预约今晚 10 点发布」）；在 DSH 原生周期 `scheduler` 触发回合，允许新建忠实于该定时提示词的全新一次性 `active Plan`；
  - **`ria_chat_tickets`**：只建当下真正要执行的即时工单；先完成声明式 Hint 解析（`followsHint` 须命中已存在真实历史单、`planId` 须命中 `state.json.plans[]` 中 `active` 计划）、`workspace` 判定、以及 `resolveExecutor` 纯函数预判；
    - **系统回调回合（`!isHumanTurn`）动态推进三条件门控**：`create` 须满足以下两路之一，否则 0 LLM 直接拒绝：① **既有计划推进**：同时满足 `Plan.status === 'active'` + 可执行态（`trigger == null || trigger.state === 'fired'`，彻底杜绝尚处 `'armed'` 的未来计划被无关回调提前抢跑）+ 命中本回合因果唤醒源 **`activeTurnWakePlanIds`**（严禁在通知入队时写入，**仅在 Chat 会话 `agent/pre-step` 按本回合实际 `claimed` 到的 `UserMessage[]` 精确派生**——覆盖 `[RIA_PLAN_SCHEDULE]`、本回合新建的周期触发计划与 Supervisor 出站通知 `messageId → wakePlanIds[]` 映射表，回合 `turn/end` 清空回收）；② **DSH 原生周期 `scheduler` 触发回合**：由用户创建的周期定时消息（`source.kind === 'schedule'` 且非 `[SCHEDULE CHANGE]`、非内部反思提醒）直接派发单步工单或为同回合新建的一次性 `active Plan` 派发首单。通过硬规则后照常走二元语义 Gate（结合 `Plan` 全文 / 定时提示词、`trigger.condition` 与最新工单 `latestReply` 核验条件是否真正满足、是否符合授权范围或需请示用户，**零人为步数/返工硬上限**）；
    - **建单期 0 写 `state.json` + 自动固化 `planSnapshot`**：`commitTicketBatch` 在同步事务内落盘带 `planId` 的 Ticket 时，只读当前 `state.json.plans[]` 中目标计划的 `{ planId, notes }` 一次性固化写入 `ticket.created` 与 `tickets.planSnapshot`（建单后不可改绑、不随计划后续改稿回写），并按该 `planId` 最早工单确定性复用或新开 `Topic`（对 `state.json` **0 写入**）；
    - **跨工作区 / 跨主机 `follows` 与 `Plan` 合法性**：允许 `follows` 与同一 `Plan` 下的多步工单跨越不同的 `(hostId, cwd)`（如本机写代码 → 远程 GPU DSH/ACP 跑实验 → 本机汇总）；每张单自身的执行者选人与绑定仍严格遵守其自身 `exact (hostId, cwd)`，且 `dispatchSpec.driverId` 必须满足 `driver.hostId === ticket.workspaceHostId`；跨仓 `followsContext` 自动传递上游交付摘要；
  - **`ria_chat_stop`（显式目标多义或 `mode='cancel'`）**：展开精确的目标工单清单、`open` 排队单与无工单活跃会话清单 `abortSessions[]`；明确则立刻放行，模糊则 `reject(need_user_confirm)`；
  - **`ria_chat_forward`**：**完全无状态转发**——Level 1 硬规则拦截系统通知回合（`!isHumanTurn`）、内部角色会话、已归档会话与 `rawForward=false` 驱动（ACP v1）；Level 2 LLM 严格校验「用户确有显式直转意图 + 原文逐字忠实无夹带」；放行后若目标为未纳管普通会话则自动轻量登记为 `mode='observe'`，投递一律走 DSH **`steer` 模式尽快送达**（空闲立即开回合，在跑于最近 step 边界插入，不写入在跑工单 `pendingMessageIds`）并写 `audit.jsonl`，**不在 `forward` 层维护任何额外状态**（因消息由 Chat 自己转发、Chat 已天然知情，未建单时**不回推 `session_user_message` 回声**；后续回复统一复用已纳管执行者规则：被工单收录则走 Ticket 通知，未被工单收录则走 `session_reply` 转告用户）；
  - **`ria_chat_memory`**：预检模型/驱动授权可用性 + 同 `scope`（`global / user / project:<id>`）全量 `active` 条目防重、合并与冲突检测，经 `commitCognitionBatch` 追加 `cognition_events`（写清 `source / source_ref / reason`）并同步物化 `cognitions`；
  - **`ria_chat_respond`**：硬规则拦截系统通知回合，校验用户近期原话明确表态，多挂起项未指明目标时拒绝防误批；
  - **看板交互不做免 LLM Gate 快通道**：看板上的「说」与工单交互消息仅附带所在 Topic / Ticket 位置提示走 Chat 标准流程（防止用户点错入口误绑；仅挂起中的审批卡片「允许一次 / 拒绝」直接对接 Supervisor 的 `LiveDecisionSlot` 竞速槽）。
- **统一二元返回**：
  - **`approve(resolvedPlan)`（含读时前置版本摘要防并发漂移）**：`ResolvedScopePlan / ResolvedBatchPlan` 携带受影响实体的读时状态摘要（目标 `ticket.version`、目标 `executorId` 的 `{ mode, archived, hostId, cwd }`、目标 `workspace` 存在性）；Runtime 在落盘同步事务内（并对受影响新入池/目标会话做 0-LLM `probe().status !== 'archived'` 检查）复核前置条件，若 Gate 耗时期间发生冲突漂移则整批原子拒绝、零部分写入并返回 `need_user_confirm`；
  - **`reject({ ok: false, code, reason, question?, options?, candidates? })`**：零落盘、零脏目录：
    - `code: 'invalid_intent'`：Chat 调错（误把问答当派活、把补充回答误开 Follow、系统回调无 `active Plan` 擅自建单、篡改原文、引用不存在历史单等）→ Chat 当轮修正重调或直接回复；
    - `code: 'need_user_confirm'`：用户原话存疑、新项目目录未约定、通用调研与已有项目领域相关、指定会话找不到/重名/已归档/跨仓、同仓明显写撞车、或 Phase B 选人分歧 → **禁止 Chat 猜测重调**，原样呈现选项交由用户拍板。

---

## 2. 两阶段派活路由（Phase A 产出 `dispatchSpec` → 纯函数 Phase B 选人）

```text
[Chat 提交 ria_chat_tickets({ create?, actions?, chatContext? })]
        │
        ▼
┌─────────────────────────────────────────────────────────────┐
│  Resolve 阶段（严格只读，对数据库 0 写入、对硬盘 0 副作用）    │
│  1. 确定性预解析：Hint 匹配（follows/planId 存在性校验，天然无环）│
│     + 系统回合（!isHumanTurn）必须命中关联 active Plan 硬门控  │
│  2. Gate & Phase A（合并 1 次无会话结构化 LLM，注入纯自然语言 │
│     global/user/project:<id> 规则、目标工作区执行者画像（含  │
│     pinnedTags/negTags/roleNote/sandboxMode）与关联 Plan）： │
│     · Workspace 四选一：                                     │
│       - existing(projectId, cwd)                             │
│       - create(name, path)  默认先确认目录，有约定直建空目录ready │
│       - temp(scratchDir)    <riaRoot>/scratch/… 默认不归档   │
│       - need_user_confirm   含「通用调研与已有项目领域相关」  │
│     · 产出：accessMode('read'|'write')、acceptance、         │
│             preferredExecutorId?、ruleTargetExecutorId?、    │
│             excludedExecutorIds?（语义评判 negTags 与禁区）、 │
│             autoArchive(仅ria建生效)、dispatchSpec?({ … })   │
│             （结合项目自然语言规则与原话直接产出，供 P1 零 LLM │
│               照单执行，零模式匹配 DSL）、                   │
│             planId?、follows[]、Topic 归属 + 可选 topicTitle、│
│             同仓并发写明显撞车识别 concurrentWriteConflict    │
│  3. 当场调纯函数 resolveExecutor() 选人                       │
│     → 遇 ask 直接整批 reject(need_user_confirm)，零脏单！     │
└──────────────────────────┬──────────────────────────────────┘
                           │ Gate 返回 approve(resolvedBatchPlan)
                           ▼
      [storage.commitTicketBatch() 单事务同步落库 Topics/Tickets/Actions]
                           │
                           ▼ (每张单均立即进入派发判定，零期货单)
             [执行期：brief-builder → 双锁派发 / SQLite FIFO 排队]
             · 锁外现采 followsContext + concurrentPeers，
               经 runtime/brief-builder 渲染为纯文本 DispatchPayload
             · withTicketLock(T) → withExecutorLock(E)（0 LLM）：
                 - 若 E 有活跃占位（running 单或 observedSlot）
                   → 记 executorId=E 稳态留 open（纯净 FIFO 排队）
                 - 否则不检人类 idle，先写 pending_dispatches 再调 driver.dispatch
                   成功，随即同事务清除并置 running(claimedAt=null) + followAppliedAt=now
```

### Phase B 确定性优先 6 级选人漏斗（`judge.resolveExecutor` 纯函数）

| 优先级 | 命中条件 | 决策 | 是否调 LLM |
|---|---|---|---|
| **P1** | 本单 `dispatchSpec` 明确要求「新建执行者」（由 Gate & Phase A 结合用户原话、`chatContext` 与自然语言 `rule` 产出，精确指明 `driverId` 与可选模型；归档统一由顶层 `Ticket.autoArchive` 控制） | `create(driverId, spec)`（经 `ExecutorRegistry` 路由至目标驱动） | **否（0 次）** |
| **P2** | `preferredExecutorId` 非空（用户显式指定执行者，且 `exact (hostId, cwd)` 匹配、未归档；含 `dispatch / observe` 及唯一命中的宿主未纳管普通会话；**若点名命中该执行者负向禁区或 `write` 点名只读会话且用户未明示破例，Gate 先 `reject(need_user_confirm)` 确认破例或换人**） | `dispatch(E)`（即便 `E` 正忙也不变；未纳管普通会话在 `commitTicketBatch` 同事务轻量登记为 `observe`、不升 `dispatch`、不触发摸底；找不到/重名/跨仓/跨机→`need_user_confirm`） | **否（0 次）** |
| **P3** | Phase A 结合目标工作区 `project:<id>` 长期分工规则与执行者画像产出 `ruleTargetExecutorId`（且未被排除、沙箱权限兼容） | `dispatch(E)` | **否（0 次）** |
| **P4** | **原始** `dispatch` 候选池为空（`rawPool.length === 0`，如 `create` / 新建 `temp` / 空工作区） | 按 `workspaceHostId` 选默认驱动：`hostId==='local'` 默认 `create('dsh')`；非 `local` 唯一注册驱动直接 `create(driverId)`，同机 ≥2 驱动则 `ask`，0 驱动报错（严禁将远程单误落本机 DSH） | **否（0 次）** |
| **P5** | 经确定性预过滤（剔除 `excludedExecutorIds` 及 `accessMode==='write' && sandboxMode==='read-only'`）后仅剩 1 个候选 `E`（含已有 `temp` 续跑），且 `pinnedTags / roleNote` 无定位冲突；**若本次属 `update / reopen` 恢复重选（未经过 Phase A），仅当 `E.negTags.length === 0` 且目标工作区无 `active` `project:<id>` 分工/路由规则时才 0 LLM 直派，否则转 P6 把关** | `dispatch(E)`（即便 `E` 正忙也不变） | **否（0 次）** |
| **P6** | 过滤后候选池 ≥ 2，或过滤后为 0 但原池非空（`rawPool.length > 0 && filteredPool.length === 0` → 直接 `ask` 请用户决定新建或破例，绝不静默乱建或硬派），或 `reopen` 唯一候选带 `negTags` / 所在项目含 `project:<id>` 分工规则 | 调 **1 次无会话 Phase B LLM**（仅在过滤后候选池上参考 `tags / pinnedTags / negTags / roleNote / project:<id> 分工规则 / sandboxMode / idle 参考状态 / 同仓在跑 write 摘要`）→ `dispatch(E)` / `create(driverId)` / `ask`（顺带识别明显写撞车） | **是（1 次）** |

> **负向禁区（`negTags` + 规则）与只读沙箱（`sandboxMode`）双护栏**：
> - `negTags` 仅作高显著性语义信号交由 Phase A / Phase B LLM 判定并输出本单 `excludedExecutorIds`（**严禁做子串/正则硬匹配**，既不漏判“审一下这个 PR”等隐式 review，也不误伤“开发商品 review 评价接口”等业务词）；
> - `sandboxMode === 'read-only'` 对 `accessMode === 'write'` 工单在 Phase B 走 **0 LLM 机械硬过滤**；若全仓原有执行者均被排除（`rawPool.length > 0 && filteredPool.length === 0`），直接返回 `ask(need_user_confirm)` 问用户「新建执行者」还是「本次破例」，绝不违背用户禁区硬派。

---

## 3. 同 Executor 排队与同项目并发写协作

### 3.1 纯净 SQLite FIFO 排队（`open + executorId`，与 `preferredExecutorId` 解耦）
- **每张工单即刻就绪**：多步任务编排由 `Plan(status='active')` + Chat 动态建单驱动，SQLite 中每张 Ticket 均代表当下真正要派发或排队的真实工单；
- **纯净队列不变量**：静态指定记在 `preferredExecutorId`；仅当目标 `E` 已有活跃占位（`running` 单含内存 `activeVerdicts` 结算中，或 `observedSlot`）时，才写 `executorId = E` 稳态留 `open`（按 `createdAt ASC` 排队）。因此 **`status='open' AND executor_id=E ORDER BY created_at ASC`** 100% 纯净等价于 `E` 的就绪 FIFO 队列；中途改派、改需求或取消只需更新 SQLite 一行，零断链风险；DSH 与 ACP 100% 对称且永不与 `steer` 串台。
- **唤醒与防脏现场保护**：
  - 严格执行统一**槽位释放不变量**：
    - 会话已 `archived / closed` → 排队单转 `blocked(blockerCode='environment_lost')`；
    - 前单已领取（`claimedAt != null`）后非正常离场（`failed / cancelled / blocked`，含 `turn_aborted / user_paused`）→ 将未在阶段 A 冻结的同 `E` 就绪 `open` 排队单清空 `executorId=null` 并确定性转 **`blocked(blockerCode='executor_interrupted')`** 防冲入半成品现场；
    - 其余释放（`done`、`claimedAt === null` 暂停/取消、`observedSlot → ignore`）→ 触发 **`wakeExecutorQueue(E)`** 现采最新上下文派发队头（工单结算通知若带 `planId` 自动附带关联 `Plan` 由 Chat 动态推进下一步）。

### 3.2 同项目并发写协作（轻量双层防撞，零重型锁）
1. **零额外开销的明显撞车识别**：读+写直接并行；写+写且模块可区分允许并行；Gate & Phase A（0 额外调用）与命中 P6 时顺带输出 `concurrentWriteConflict`。识别到明显同文件/同核心撞车时，建单直接 `reject(need_user_confirm)` 问用户「排到同一执行者队列 / 记入 `Plan` 稍后再推 / 仍并行开跑」，唤醒单则转 `blocked(blockerCode='concurrent_write_conflict')`。
2. **`brief-builder` 共享仓库礼仪与 `concurrentPeers`**：`TaskBrief` 由 `lib/supervisor/runtime/brief-builder.ts` 统一渲染为纯文本 `DispatchPayload.text`。凡目标工作区存在 ≥2 个已纳管会话（或当前存在活跃同伴单），`write` 单派发时自动注入 `concurrentPeers` 快照与共享仓库 Git 安全礼仪（收敛改动范围、严禁对非本单未暂存改动执行 `git checkout -- . / git reset --hard / git clean -fd` 或随意切分支、遇直接文件冲突停下汇报），**绝不向已在跑同伴发系统 `steer` 打扰**。

### 3.3 `PlanTriggerEngine`（事件驱动触发与防重防漏闭环，零 Ria 内部定时器）

负责定时、重启、前置工单与远端驱动就绪等计划触发编排，复用统一事件机制与 DSH 原生能力，不侵入 Ticket 通用状态机（全系统遵守三层单向锁序 **`withPlanLock(P) → withTicketLock(T) → withExecutorLock(E)`** 且每层至多同时持 1 把锁，0 LLM 持锁并受 `AsyncLocalStorage` 运行时锁序断言保护）：

1. **一次性定时触发（`schedule` · 对接 DSH 原生 `ctx.schedule` + `agent/pre-step`）与周期任务直委 DSH `scheduler`**：
   - **一次性定时 `Plan`**：计划激活时由 Runtime 在 DSH 原生 `ctx.schedule` 注册一次性任务指向 `chatSessionId`（提示词携带 `[RIA_PLAN_SCHEDULE planId=... triggerVersion=...]`，以 `chatSessionId` 为 `actorSessionId`）；
   - **周期重复任务（不做周期复用 `Plan`）**：凡「每天早上 9 点检查昨日报错日志」类周期需求，直接由 DSH 原生 `ctx.schedule` 管理周期定时任务（指向 `chatSessionId`，不携带 `[RIA_PLAN_SCHEDULE]` 也不占 `state.json.plans[]`）；每次到点触发时作为独立定时回合进入 Chat，由 Chat 新建一个全新的**一次性 `active Plan`**（多步任务）或单张 `Ticket`（单步任务），各次执行天然隔离、绝不被昨日阻塞单卡死；
   - 到点投递到达 Chat 会话时（DSH `source.kind === 'schedule'`，含 `[SCHEDULE CHANGE]` 在内一律保持 `RecentUserBuffer.isHumanTurn = false`），通过 DSH 原生 **`agent/pre-step`** waterfall **严格遵循下游优先**：
     - 先执行 `const decision = await next()`，若 `decision.kind !== 'enter'` 直接原样透返（**零写库**）；否则仅扫描本步已领取的 `decision.messages`，非 `[RIA_PLAN_SCHEDULE]` 的消息（含周期定时提示、`[SCHEDULE CHANGE]`、定期反思提醒及真实人类消息）完整保留、绝不误吞；
     - 对命中 `[RIA_PLAN_SCHEDULE planId=... triggerVersion=...]` 的一次性计划条目分类处理：
       - **过时或真重复**：`Plan` 非 `active`、`triggerVersion` 过期，或已点火（`trigger.state === 'fired'` 且非下述提交前重试，或命中 `lastOccurrenceKey` 且为不同 `message.id`）→ 剥离该条目（顺手异步清理/停用孤儿 `scheduleId`）；若剥离后已无任何非 `runtime-context` 业务消息，则**连同 `runtime-context` 一并清空返回 `{ ...decision, messages: [] }`**（0 LLM 调用、以 `completed` 干净结束），且若此时 `agent.inbox.hasPending === true`（队列里还排着真实人类消息或其他通知），在紧随其后的 `agent/status('idle')` 边界执行 `remove(head.id) + followup(head)` 无定时器续唤醒队列，彻底杜绝 `{ kind: 'reject' }` / 空批次导致后续用户消息搁浅；
       - **`returnClaims()` 提交前重试**：若 `lastOccurrenceKey` 与 `lastDeliveryMessageId === msg.id` 均命中且该 `msg.id` 尚未落入 Chat 持久日志（如前次 `prepareCall()` 报错/取消被退回重领）→ 不重复点火改写 `state.json`，直接重新登记 `planId ∈ activeTurnWakePlanIds` 并替换为最新完整 `Plan` 上下文；
       - **首次有效点火（`trigger.state === 'armed'`）**：在 `withPlanLock(planId)` 内原子更新 `state.json.plans[]` 中该计划的 `trigger`（记 `lastOccurrenceKey`、`lastDeliveryMessageId = msg.id`、`lastFiredAt = now`、置 `state = 'fired'`，单调不可逆、不重武装，并记事件至 `supervisor-events.jsonl`）、登记 `planId ∈ activeTurnWakePlanIds`，替换为完整最新 `Plan` 上下文（`displayTitle(Topic.title 或 notes 摘要) / notes / trigger / 关联单简表`，免疫 Chat compaction），并事后异步删除已完结的 DSH 一次性 `scheduleId`；
   - 订阅 DSH **`schedule/changed`** 与启动期 `reconcileOnBoot` 双向对账：
     - 实时 `schedule/changed` 仅同步仍在 `'armed'` 计划的外部删除/暂停/改时（忽略一次性任务正常送达后的 `'ended'`）；
     - **`reconcileOnBoot` 补救 DSH 收据后丢失投递窗口**：若某 `active` 一次性 `schedule` 计划仍为 `trigger.state === 'armed'`，而 `ctx.schedule.view(scheduleId)` 已呈 `status === 'ended'` 且带 `lastDelivery`——检查若 `lastDelivery.messageId` **既不在 Chat `inbox` 中、又未命中 `lastOccurrenceKey`**（DSH 优雅停机丢弃未执行收件箱消息），当场将 `state.json.plans[]` 中该计划 `trigger` 置 `'fired'`（记 `lastFiredAt`、`lastOccurrenceKey`）并唤醒 Chat，彻底闭合丢单窗；同时清理无主 `[RIA_PLAN_SCHEDULE]` 孤儿条目。
2. **重启一次性触发（`on_boot` · 对接 `reconcileOnBoot`）**：
   - 武装时写入当前进程唯一 `armedBootId = currentBootId`（确保当次进程绝不误触）；
   - 下次 DSH 启动运行 `reconcileOnBoot`（在全部在线驱动 `reconcileDriver` 追平之后），扫描 `state.json.plans[]` 中 `status='active' && trigger.kind='on_boot' && trigger.state='armed'` 且 `armedBootId !== currentBootId && lastFiredBootId !== currentBootId` 的计划 → 原子更新 `state.json.plans[]` 置 `state='fired', lastFiredAt=now, lastFiredBootId=currentBootId`（单调不可逆，并记 `supervisor-events.jsonl`），推送唤醒消息到 Chat（经 `messageId → wakePlanIds[]` 映射表供领取回合的 `agent/pre-step` 写入 `activeTurnWakePlanIds`）。
3. **既有工单/条件触发（`on_tickets` · 订阅纯通用 `onTicketSettled`）**：
   - 与 `WorkspaceProfileSyncer` 并列订阅通用 `onTicketSettled(ticket)`（Ticket 子系统零业务耦合），并在任意入口使计划进入 `active(armed)`（含 `create / set_trigger / pending·paused → active`）后立即做一次同期复核（消除 Gate 或 `paused` 期间目标单已结算导致的永久搁浅）；
   - 监听单结算时检查 `state.json.plans[]` 中全部 `status='active' && trigger.kind='on_tickets' && trigger.state='armed'` 且包含该 `ticketId` 的计划：
     - 当目标集合按 `mode ('all' | 'any')` 与 `match ('done' | 'terminal')` 满足点火条件时 → 原子更新 `state.json.plans[]` 置 `state='fired', lastFiredAt=now`（并将点火监听单快照记入 `supervisor-events.jsonl`），立即唤醒 Chat（附 `Plan` 全文、`trigger.condition` 与各监听单最终 `status / summary / latestReply`，由 Chat + Gate 语义核验条件是否真正满足后再决定派发后续工单或汇报拦截）；
     - 当 `match === 'done'` 且某监听单落入 **`blocked / failed / cancelled`** 时 → **绝不误点火，也不静默烂尾**：保留 `armed`（允许后续 `blocked` 恢复或 `failed` `reopen` 后无缝继续等待）并立即向 Chat 推送 `plan_watch_degraded` 提示由用户决定是否 `reopen`、改听 Follow 新单或取消计划。
4. **远端驱动上线触发（`on_driver_ready` · 挂接 `ExecutorRegistry.onDriverReady`）**：
   - 当离线远端 DSH Relay / ACP 驱动重新就绪并完成 `reconcileDriver(driverId)`（或从 `paused → active` 同期复核见驱动已在线）后，自动点火监听该 `driverId` 的 `armed` 计划并唤醒 Chat。

---

## 4. 执行期原子 Follow、`blocked / failed` 四象限与叫停体系

### 4.1 执行期原子 Follow（先投递成功，再同事务提交）
- **零提前副作用**：建单期、排队期、投递失败期均对上游零影响；**绝不静默中止 `running` 老单**（老单在跑需用户明示，经双桶 `ria_chat_tickets({ actions:[cancel], create:[follow] })` 显式两步顺序执行：① 先在 `withTicketLock(T_old) → withExecutorLock(E)` 内对目标 `running` 单执行非阻塞 `driver.cancel({ removeMessageIds, stopBackgroundIds: T_old.backgroundWorkIds })` 并结挂起审批；② 再单次同步 `storage.commitTicketBatch()` 原子落库取消与新建 Follow 单，事务提交后再派发就绪新单——严守同步事务 0 `await` 且零误杀新单）。
- **锁外现采 `followsContext`**：同执行者接棒注直接上游精简结论；跨执行者接棒附直接上游详摘 + `readTranscript` 裁剪末轮回复 + 同 Topic 沿已生效 `follows` 最多 **3 跳祖先简摘**；跨执行者 Follow 异常 `write` 老单（`blocked / failed`）额外提示先以 `git status / git diff` 核查工作区残留未提交改动。
- **双锁内先向 `pending_dispatches` 控制表记轻量意图、再调 `driver.dispatch` 投递成功 → 同一次同步 `RiaStorage.transaction()` 原子提交**：删 `pending_dispatches`、`T_new` 切 `running(claimedAt=null, claimedSeq=null)` 并置 `followAppliedAt = now`（冻结 `follows` 生效）→ 所有 `follows` 上游设 `reviewedBy = 'auto_thread'`（分叉互不误伤兄弟叶节点）→ 仅 `blocked` 上游统一收口为 `cancelled(superseded_by_follow)` 并核销 `continued_questions` 中残留待答项（**绝不伪造 `done`**）；`failed` 上游保持 `failed` 不变并永久关闭 `reopen`（投递失败删 `pending_dispatches` 对上游零污染）。

### 4.2 `blocked / failed` 四象限动作边界
- `blocked` 原地恢复（回答问题 / 选人 / 暂停续跑）→ `ria_chat_tickets.actions[update]`（`blocked → open`）；
- `blocked` 换方案 / 改目标 → `ria_chat_tickets.create + followsHint`（执行期收口为 `cancelled(superseded_by_follow)`）；
- `failed`（无已生效 Follower）原目标重试 → `ria_chat_tickets.actions[reopen]`；
- `failed` 换方案 → `ria_chat_tickets.create + followsHint`（老单保持 `failed` 审计事实并永久关闭 `reopen`）。

### 4.3 叫停与暂停体系（`ria_chat_stop`，案例 10）
- **`pause` vs `cancel`、单发「停」与 `includeQueued` 契约**：紧急停止统一由独立高优先级工具 **`ria_chat_stop`** 承载，默认**一律统一走 `pause`**（`open / running → blocked(blockerCode='user_paused')`，含一次性只读摸底/反思单也一并 `pause` 不提前归档；按 Fail-safe 顺序**先**原子更新 `state.json.plans[]` 将受影响工单关联及当前执行中（`trigger == null || trigger.state === 'fired'`）的 `active Plan` 置为 `paused`，**再**同步事务落盘工单暂停并异步停用绑定 `scheduleId`，彻底掐断回调继续自动派下一步；尚处 `trigger.state === 'armed'` 且无在跑工单的未来定时/重启/条件计划不被急停静默抹除，仅在停机回执中列出提示由用户按需用 `ria_chat_plan` 单独暂停/取消）。当用户单发「停」且未点名对象时，默认走 `mode='pause', scope='workspace'`（优先按当前对话焦点或省略 `target` 由 Resolve 锁定最近活跃工作区，0 LLM 秒停且不误停未点名的无单 `observe` 原生回合，回执一并列出其他仍在运行的工作区）。一句「继续」走 `ria_chat_tickets.actions[update]` 与 `ria_chat_plan(set_status='active')` 原地恢复。其中：`scope='ticket'` 不连带暂停同执行者排队单（按槽位释放不变量走 `executor_interrupted` 或 `wakeExecutorQueue`）；`scope ∈ {'executor','workspace','all'}` 且 `includeQueued=true`（`pause` 默认）时阶段 A 先把目标排队 `open` 单冻为 `user_paused`（`cancel` 同理直落 `cancelled`），阶段 B 不再覆写为 `executor_interrupted`。
- **4 道防跑偏护栏**：
  1. `driver.cancel({ removeMessageIds, stopBackgroundIds })` **非阻塞发射中止 + 同步清空本单收件箱残留 + 非阻塞终止本单追踪的 `backgroundWorkIds`（后台 `job` 与异步 `subagent`）**（不可中断工具的软停止护栏由驱动层内部封装，绝不在 `executorLock` 内 `await` 阻塞）；
  2. 范围急停先单同步事务冻结目标 `open` 单防 `wakeExecutorQueue` 抢跑，再逐个持 `withTicketLock(T) → withExecutorLock(E)` 非阻塞刹车并遍历结清内存 `LiveDecisionSlot` 全部挂起槽位，覆盖无工单活跃会话；
  3. 并发的 `dispatch` 与 `stop` 经单向双锁 `withTicketLock(T) → withExecutorLock(E)` 串行互斥，消除停止窗误杀新单；
  4. 异步迟到 `turn_end(aborted)` 按已收口 `attemptNo` 幂等丢弃。

---

## 5. 审批与带超时提问机制（统一归属 `Supervisor.runtime`，零定时器 + 多端竞速）

- **架构归属**：`LiveDecisionSlot`、风险评估协调与三端（原生 UI / Chat·微信 / 看板）同步 CAS 竞速**统一归属 `lib/supervisor/runtime/`**；`lib/executor/` 仅通过 `setInteractionBridge`（`bridge.isManaged` 绑定 Supervisor 的 `isBridgeActive(E)`：`mode !== 'unfollowed' || hasActiveTickets(E)`，所有在途工单统一处理不分叉；延长监听期 `!isEnrolled(E) && hasActiveTickets(E)` 仅桥接归属已有活跃工单的交互，与已有工单无关的回合直接 `passthrough_to_native` 不转发）上抛原始请求与 `fallbackToNativeUi` 句柄，完全无业务耦合。
- **远程驱动本地缓存镜像与断网 Fail-open**：当 `isBridgeActive(E)` 集合变更或远程驱动重连就绪（`onDriverReady`）时，Supervisor 通过可选的 `driver.syncManagedExecutors(ids)` 将当前受管列表镜像下发给远端驱动本地缓存；远端在网络断开时自动 Fail-open 透传 `next()` 给远端原生 UI，绝不锁死远端用户交互。
- **三类底层互动统一桥接**：① 沙箱提权 / 工具审批（DSH `approval/request`、ACP `session/request_permission`）；② 结构化提权审批与计划审阅（含 DSH CUA `intent.kind === 'approval'` + `timeoutMs`）；③ 提问（DSH `user-questions/request` 含阻塞超时与 `askTimed`、ACP 可选 `elicitation/create`）。所有倒计时、超时原语与取消信号（含 DSH `attachWait / watchTimeout / bridge.signal` 与 ACP `$/cancel_request`）均封装在驱动层内部，对外只暴露统一的 `ExecutorInteractionRequest.timeout` 与单一路 `signal`；Ria 内严禁任何定时器。
- **无闪烁评估 + 4 条极薄前置硬护栏**：
  - 拦截先建 `LiveDecisionSlot(state='assessing')`，**评估期绝不调 `fallbackToNativeUi()`**（防原生弹窗闪现又消失）；若评估期间宿主 `req.signal` 因超时或 Turn 取消触发 abort，立即中断评估直接收口，绝不在已 abort 后调 `fallbackToNativeUi()`；
  - 4 条前置硬护栏：
    1. Inspector 只读会话提权 → `hard_deny`；
    2. 全局 `strict` 策略 → 直转 `ask_human`；
    3. `mode='observe'` 且全局开关 `settings.observeAutoApprove === false`（不做单会话独立开关）→ 直转 `ask_human`；
    4. **只读工单 / 只读执行者硬防线**：当前工单 `accessMode === 'read'` **或目标执行者 `sandboxMode === 'read-only'`**（含未建单/`observed` 回合）时，对任何写文件 / 改库 / 沙箱提权 / 破坏性变更类工具调用禁止低风险自动代批、强制 `ask_human`；
  - 其余走透传 `request.signal` 的无会话轻量 LLM 风险评估（`Supervisor.judge.assessApprovalRisk`）：Fail-closed（报错/超时/`high` 一律 `ask_human`），自动代批**永远只给 `allow_once`**（含 ACP 也强映射 `allow_once`），**静默写 `audit.jsonl` 不向 Chat/微信刷屏**。
- **`LiveDecisionSlot` 同步 CAS 多端竞速、超时统一收口与临界闭环**：
  - 同步开放原生 UI（`downstreamAbort` 包装 `fallbackToNativeUi()`）、Chat/微信/QQ、看板三路入口，同步 CAS 保证唯一胜者：Chat/看板先赢立刻 `downstreamAbort.abort()` 撤原生弹窗；原生 UI 先赢撤回卡片并对迟到 `ria_chat_respond` 返回 `already_decided`；
  - **超时元信息透传与 `timeout.hold()` 对称保活**：向 Chat / 微信 / 看板推送待批/提问卡片时，根据 `req.timeout` 透传 `remainingMs` 与明确超时后果（`mode === 'fail_closed'` 提示「超时后自动拒绝失效」；`mode === 'continue_in_background'` 提示「超时后执行者先继续其他工作，你仍可随时补答」）；当 `req.timeout?.mode === 'fail_closed'` 且提供 `hold()` 时，用户在看板点击进入卡片开始作答即调用 `req.timeout.hold()` 永久取消本次倒计时；
  - **纯手机保活**：无活跃浏览器时 `fallbackToNativeUi()` 返回 `'unavailable'` 绝不提前结束槽位，静默继续等手机/看板批复或上游 `signal` 超时；
  - **拒绝透传理由与继续观测**：拒绝审批时通过 `note` 优先透传给宿主审批接口返回给执行者（不强发 `steer` 打架），工单保持 `running` 继续观测本轮直至 `turn_end + TurnVerdict`；
  - **两类超时机制精确分流（同时覆盖 `ask` 与提权申请，零感知底层驱动细节）**：
    1. **可续答计时提问转 `continued`（`req.timeout?.mode === 'continue_in_background'`）**：驱动层已统一捕获 DSH 两路 `ASK_TIMED_OUT`（无浏览器 `req.signal` 与有浏览器 `attachWait` reject）并交付 `continued`——Supervisor 写入 `continued_questions` 控制表、撤回看板即时卡并向 Chat/微信发送极简「已转后台待答（`callId`）」提示，工单留在 `running` 继续观测本轮直至 `turn_end + TurnVerdict`；
    2. **阻塞提权审批 / 阻塞提问超时失效（`req.timeout?.mode === 'fail_closed'` 或 `approval/request` 命中宿主工具/审批超时）**：绝不转 `continued`，同步 CAS 收口为 **`'timed_out'`**（Fail-closed）、立即撤回 Chat/看板卡片、写 `audit.jsonl`（提权/审批）、并向 Chat/微信发送一条极简「[已超时] 提权/提问请求已失效，执行者将继续后续处理」同步提示（防用户对着过期卡片白回复），工单保持 `running` 观测本轮结局；Turn 主动中止或 ACP `$/cancel_request` 撤单收口 `'cancelled'`；
  - **`continued` 迟到补答闭环与防串台护栏（`ria_chat_respond` + `input_committed(origin='continued_reply')`）**：
    - 无论来自 `ria_chat_respond` 还是原生 UI 补答事件 `input_committed(origin='continued_reply', callId)`，均核销 `continued_questions` 对应 `callId`；
    - 补答时在 `withExecutorLock(E)` 内按执行者当前占位精确分流：① `E` 正在跑原单 `T` → 直接补答并继续观测本轮；② `E` 无在跑单且原单 `T` 处于 `blocked(blockerOwner='user')` → 确定性直接将 `T` 原地拉回 `running`（追加 `AttemptRecord(trigger='human_direct')`，0 LLM 分类）追踪补答回合；③ **`E` 此刻正在跑另一张无关工单 `T2`（`T2.ticketId !== T.ticketId`）** → **`ria_chat_respond` 拒绝直接调 `answerContinuedQuestion`（防底层 `agent.steer` 把 `T` 的答案硬插进 `T2` 串台）**，返回明确提示请待 `T2` 完结或暂停后再补答；
  - **`pause / cancel` vs `unfollow` 分流**：工单 `pause / cancel` 主动拒绝并撤弹窗中止 Turn；会话 `unfollow` 仅撤 Ria 侧卡片并返回 `'passthrough_to_native'` 将槽位静默交给原生 UI，**绝不误拒**。
