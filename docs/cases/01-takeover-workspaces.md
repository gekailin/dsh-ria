# 案例 01：接管与关注工作区/会话 + 组建专用执行者 + 自动 Lazy 增量摸底

> **主案例原话**：「接管“ticket-system”、“memory-manager”工作区」
> **复合命令扩展**：「接管 ticket-system 工作区和 sess_x 会话，关注 memory-manager 工作区和阿测会话，取关 sandbox-test」
> **新建专用执行者扩展**：「在 ticket-system 工作区新建执行者阿审（负责 review，模型用 deepseek v4 pro，只读）」
> **状态**：已定稿（与 [architecture.md](../architecture.md) 同步）
> **涉及要点**：Chat 正交复合工具（`ria_chat_query` vs `ria_chat_scope` + 自然语言 `chatContext`）、先扫描展开到具体 Session 再过 Gate 二元裁决（`approve(resolvedPlan) / reject`）、严格 `exact (driverId, cwd)` 匹配、`create_executor` 批量组建专用执行者（模型与 `sandboxMode` 预检 + 整批原子补偿防孤儿会话）、`workspaceProfileStatus(W)` 纯派生（无冗余列）、Ticket 子系统保持纯通用与透明单向双锁事务、Workspace 业务侧通过幂等 `syncWorkspaceProfile`（完整覆盖 6 状态含 `blocked`，经 `commitCognitionBatch` 写入 `cognition_events + cognitions`，绝不覆盖用户锁定 `posTags / negTags`）消除“工单已 `done` 但结论未写入工作区”的临界窗口、多工作区摸底并行 + 同工作区在跑直接 `steer` + 发简报即闭环。

---

## 1. 前置现场（Mock 环境）

假设当前 DSH 宿主里有 3 个活跃工作区与若干未归档普通 DSH 会话：

| 工作区名称 | 规范路径（`WorkspaceLocator = (driverId, cwd)`） | 当前已存在且未归档的标准会话 | 派生摸底状态 `workspaceProfileStatus(W)` |
|---|---|---|---|
| `ticket-system` | `('dsh', '/home/dev/proj/ticket-system')` | `sess_cheng`（「阿程」，近 3 天在改工单 API）<br>`sess_wen`（「阿文」，近 1 周在维护 API 文档）<br>`sess_ce`（「阿测」，原已在 Ria 里登记为 `mode='observe'` 关注，且有一轮未结束报错停着） | `'unprofiled'`（`activeProfileTicketId=null, onboardedAt=null`） |
| `memory-manager` | `('dsh', '/home/dev/proj/memory-manager')` | `sess_mem1`（「向量索引优化」，空闲） | `'unprofiled'`（`activeProfileTicketId=null, onboardedAt=null`） |
| `sandbox-test` | `('dsh', '/home/dev/proj/sandbox-test')` | `sess_tmp`（「临时压测」，空闲，本次未被点名） | `'unprofiled'`（`activeProfileTicketId=null, onboardedAt=null`） |

另外假设 `ticket-system` 目录下还有 1 个已归档会话 `sess_old_arch`，以及 1 个位于子目录 `/home/dev/proj/ticket-system/web` 的会话 `sess_sub`（用于验证严格 `exact` cwd 边界）。

---

## 2. Chat 工具边界：查/管正交 + 复合命令一次提交

| 工具 | 定位 | 签名与防误用规则 |
|---|---|---|
| `ria_chat_query` | **复合只读查询** | `ria_chat_query({ queries: QuerySpec[] })`，每条 `QuerySpec = { view: 'workspaces' \| 'sessions' \| 'tickets' \| 'topics' \| 'plans' \| 'cognitions', filter?, limit?, includeReply?, includeLog?, compact? }`（支持一次同查多个视角，如发 `s` 时一次查 `workspaces + sessions + tickets`；Chat 入口的 `tickets` 与 `plans` 默认 `compact:true`，tickets 返回 `goalPreview/goalLength` 等摘要、plans 内嵌工单 goal 截断并附 `goalLength`，需完整内容时传 `compact:false`）。<br>仅用于纯信息询问或模糊指代定位；用户已直呼名称时**不先调用**。 |
| `ria_chat_scope` | **声明式批量纳管与建员 Intent** | `ria_chat_scope({ ops: ScopeOp[], chatContext?: string })`，每条 `ScopeOp = { action: 'takeover' \| 'observe' \| 'unfollow' \| 'set_observe_auto_approve' \| 'create_executor', targetType?: 'all_workspaces' \| 'workspaces' \| 'sessions' \| 'auto', targets?: string[], forceRecon?: boolean, enabled?: boolean, workspaceHint?: string, driverHint?: string, title?: string, presetHint?: string, preset?: string, posTags?: string[], negTags?: string[], modelHint?: string, model?: ModelRef, sandboxMode?: 'read-only' \| 'workspace-write' \| 'danger-full-access', mode?: 'dispatch' \| 'observe' }`（其中 `set_observe_auto_approve` 为单一全局开关 `settings.observeAutoApprove`，仅传 `enabled`，不按单会话配置；`create_executor` 支持指定会话名 `title` 与 Agent `presetHint / preset`，DSH 仅新建会话可设 `preset`）<br>① 复合命令（如“接管 xx 工作区和 yy 会话，关注 zz 工作区和 ww 会话，取关 uu”）**合并为一次调用**；<br>② 严禁 Chat 自己把工作区展开成 `sessionIds`；若误展开，Gate 直接 `reject` 并写明原因让 Chat 重新调用；<br>③ **统一可选 `chatContext?: string`（自然语言，≤300 字）**：供 Chat 补充长对话里掌握的别名/背景线索（如“用户之前把「xxx文档管理」(sess_wen) 称为阿文”），由 Gate 结合 `RecentUserBuffer` + 长期记忆 + 宿主真实列表交叉核实。 |

### 先展开到具体 Session 再过 Gate 二元裁决（`approve / reject`）
- **先解析、扫描并算净变更（Approve 之前）**：
  - 收到 `ria_chat_scope({ ops, chatContext? })` 后，先解析工作区 `exact canonicalCwd`、**扫描目标工作区下当前已存在且未归档的标准会话（严格 `exact` 匹配）**，并按 `ops` 顺序叠加计算净变更（Net Diff），生成精确到具体 `workspace + sessionId + targetMode` 的待审变更清单（`ResolvedScopePlan`）。
  - 这样「Gate 审什么」与「Runtime 做什么」100% 一致，审计日志直接落到具体会话，且 `ResolvedScopePlan` 随附读时前置状态摘要（目标 `executor` 状态/`archived`、`workspace` 存在性），Runtime 拿到批准后做 0 LLM 前置复核（含 `probe().status !== 'archived'`）照单落地，不再做发散二次扫描或猜测（发生并发漂移则返回 `need_user_confirm`）。
- **Gate 二元裁决**：
  - **`approve(resolvedPlan)`**：校验通过，批准载荷精确到每个工作区及其具体的 `sessionId → targetMode` 变更；
  - **`reject`**：驳回、不执行、不落盘，返回 `{ ok: false, code, reason, candidates? }` 退回给 Chat：
    - `code: 'invalid_intent'`：Chat 调用方式或参数有误（如把工作区误展开成 `sessionIds`），Chat 可当轮修正参数重调；
    - `code: 'need_user_confirm'`：用户原话本身有名字写错、找不到、重名或歧义，**暂缓整个操作（不部分落地）**，明确禁止 Chat 自行猜测重调，由 Chat 把候选列出向用户确认清楚后再整体重新发起。
- **按工作区独立落地**：
  - 批准后，落地阶段**按工作区独立处理、独立摸底、独立汇报**，不做跨工作区汇总等待。

---

## 3. 端到端完整处理流程（以主案例为例）

```text
用户发话：「接管“ticket-system”、“memory-manager”工作区」
  │
  ├─ [Step 1] Chat 层内存热更新（零磁盘读）
  │    · RecentUserBuffer 实时捕获该条 user/message（seq, turn, channel, text）
  │
  ├─ [Step 2] Chat 一步提交声明式 Intent（不先调 ria_chat_query，不直接写状态）
  │    · ria_chat_scope({ ops: [{ action: 'takeover', targetType: 'workspaces',
  │                               targets: ['ticket-system', 'memory-manager'] }] })
  │
  ├─ [Step 3] 预解析展开到具体 Session + Supervisor.judge.gateIntent 审核（approve / reject）
  │    · 校验 Chat 调用方式（若 Chat 误展开为 sessionIds → reject(code='invalid_intent')，让 Chat 重调）
  │    · 经 workspaceRegistry 解析 exact canonicalCwd（任一找不到/重名 → 暂缓整体，reject(code='need_user_confirm', candidates)）
  │    · 在 approve 之前完成扫描：找出两个工作区下「当前已存在、未归档、cwd 严格 exact 匹配」的标准会话（共 4 个），
  │      并记录未纳入的子目录会话提示（sess_sub），按 ops 算净变更生成精确到 session 的 ResolvedScopePlan：
  │        - ticket-system  (/home/dev/proj/ticket-system):
  │            sess_cheng → dispatch, sess_wen → dispatch, sess_ce (observe → dispatch)
  │        - memory-manager (/home/dev/proj/memory-manager):
  │            sess_mem1  → dispatch
  │    · Gate 对照 RecentUserBuffer + chatContext 审核该精确到 session 的清单 → approve(resolvedPlan)
  │
  ├─ [Step 4] Supervisor.runtime 严格按 approvedPlan 逐工作区独立落地 + 触发 Lazy 摸底
  │    · 不再重新扫描，直接照单为每个工作区独立登记其纳管会话（陌生会话 tags=[], profiledAt=null）
  │      并挂接 DshSessionDriver 事件/审批/问答监听（完全无侵入）
  │    · 对每个工作区调用 Lazy 摸底入口 ensureWorkspaceRecon()：
  │        - ticket-system  → 新建 T_onb_1，置 activeProfileTicketId=T_onb_1（派生状态自动为 'profiling'）
  │        - memory-manager → 新建 T_onb_2，置 activeProfileTicketId=T_onb_2（派生状态自动为 'profiling'）
  │    · 两个工作区彼此独立，T_onb_1 与 T_onb_2 **并行派发**给各自的一次性只读 Inspector 会话
  │
  ├─ [Step 5] Chat 秒级回复用户（阶段一反馈，不阻塞马上派活）
  │    · 告知已接管 2 个工作区及 4 个会话，后台已并行启动只读摸底（T_onb_1、T_onb_2），现在即可派活
  │
  └─ [Step 6] 两个工作区并行摸底、内部 Inspector 确定性回收、业务侧独立落盘并闭环（零定时器）
       · T_onb_1（ticket-system）结束 → Ticket 子系统做通用结算：把结果存进 T_onb_1.resolution、转 done，
         并由内部 inspector=true 终态回收机制自动归档该临时只读 Inspector 会话（写 inspectorCleanedAt）
        · Workspace 业务侧触发 syncWorkspaceProfile(ticket-system)（幂等，只读 T_onb_1.resolution）：
          → 写入项目 overview、onboardedAt / onboardedHead、经 commitCognitionBatch 写初始 cognitions（cognition_events 记录 source='inspector_onboard'，严禁置 important=true 或改动用户重要标记）及 3 会话自动 tags & profiledAt（绝不覆盖用户锁定 posTags / negTags）
          → 清空 activeProfileTicketId（派生状态自动转为 'ready'）
          → 立刻发 1 条 ticket-system 摸底简报给用户（发完即闭环；后续有异议走新工单修正）
       · T_onb_2（memory-manager）并行完成 → 同上独立落盘与发简报
```

---

## 4. 核心机制详细设计

### 4.1 职责解耦原则：Ticket 子系统保持纯通用，业务一致性在业务侧闭环

- **Ticket 子系统**：
  - 内置严格同步事务（带乐观 `version`）与单向毫秒双锁（`withTicketLock` → `withExecutorLock`，含 `AsyncLocalStorage` 锁序防死锁断言），对外部完全透明；外部不接触底层 `storage` 事务细节；
  - 保持**100% 通用纯粹**：不嵌入 Workspace 业务逻辑；仅在结算事务提交**之后**向外发送只读 `onTicketSettled(ticket)` 事件，统一负责工单 6 状态流转、`steer` 与 `turn_end` 竞态、`resolution` 落盘，以及 **`inspector: boolean` 系统内部一次性只读模板与终态确定性回收**（仅用于 `onboard / audit`，终态后自动 `archive({ permanent: true })` 并写 `inspectorCleanedAt`；普通业务工单不设用户侧 `autoArchive`，业务侧事后归档/压缩/切配置统一归 `Plan` + `ria_chat_session`；对用户既有标准会话严守自动调度期无侵入原则，需要强只读硬约束时可通过 `ria_chat_scope(create_executor, sandboxMode='read-only')` 新建只读专用执行者或经高风险 `ria_chat_session` 显式授权调整）。
- **Workspace 业务侧（解决「工单已 `done` 但结论还没写到 workspace」的窗口）**：
  - `T_onb` 变 `done` **不自动释放** Workspace 的 `activeProfileTicketId`（派生 `workspaceProfileStatus(W)` 保持 `'profiling'`）；只有业务侧把 `T_onb.resolution` 真正写完到 Workspace 与各会话后，才更新 `onboardedAt` 并清空 `activeProfileTicketId`（派生状态自然转为 `'ready'`）；
  - 业务侧提供极轻的**幂等同步函数 `syncWorkspaceProfile(locator)`**（完全不碰 `ExecutorDriver`，只读 `T.resolution`）：
    1. 检查 `workspace.activeProfileTicketId`：若为空直接返回；
    2. 读对应工单 `T` 的状态：
       - 若 `T` 仍为 `open / running` → 说明确实还在跑，直接返回；
       - 若 `T` 为 `blocked`：
         - 若 `T.blockerCode === 'user_paused'`（例如被紧急全停暂停）→ **保留 `activeProfileTicketId` 不清、绝不向 `blocked` 单调 `steer`**，由 `ensureWorkspaceRecon` 返回「摸底已暂停，可随时恢复或重新摸底」；
         - 若为其他异常卡点（如 `environment_lost / verdict_unavailable`）→ 清空 `activeProfileTicketId`（派生状态自动回退为 `'ready'` 或 `'unprofiled'`），允许后续正常重开摸底；
        - 若 `T` 已为 **`done`** → **当场把 `T.resolution` 幂等写入** `workspaces`（`overview / onboardedAt / onboardedHead`）、`cognition_events + cognitions`（经 `commitCognitionBatch` 记录 `source='inspector_onboard'`、溯源工单号与缘由，严禁置 `important=true`）及各会话自动 `tags / profiledAt`（跳过已取关会话、绝不覆盖 `source='user'` 认知、用户 `important` 标记与 `posTags / negTags`），再清空 `activeProfileTicketId`（派生状态转为 `'ready'`）并触发发简报（因 `activeProfileTicketId` 已被清空，并发/重复调用天然 no-op，绝不重复写入或重发简报）；
       - 若 `T` 已为 **`failed / cancelled`** → 清空 `activeProfileTicketId`（派生状态自动回退为 `'ready'` 或 `'unprofiled'`）。
  - **`WorkspaceProfileSyncer` 的四个执行入口（严守 Resolve 阶段零写库）**：
    1. 订阅通用 `onTicketSettled` 的事后监听器（正常主路径：`T_onb` 结算事务提交后即刻同步落盘并推送简报）；
    2. Runtime 增量摸底入口 `ensureWorkspaceRecon(locator)`（先补齐再算增量，绝不会因结论未写而误判重跑，也不会误对 `user_paused` 单调 `steer`）；
    3. Runtime 执行期读该 Workspace 画像前（Runtime 侧确保刚 `done` 画像立刻可见；**Resolve / `Supervisor.judge` 严格只读不调写库，极窄窗下仅内存只读 `T_onb.resolution` 视图**）；
    4. 启动对账 `reconcileOnBoot`（即使上次进程恰好在 `T_onb -> done` 后、写 Workspace 前崩溃，重启后直接从 `T_onb.resolution` 补写落盘，无需重跑摸底）。

### 4.2 Workspace 级派生状态与极简两态 Lazy 增量摸底

Workspace 按 `UNIQUE(driver_id, cwd)` 唯一索引，维护 `kind ('project' | 'temp')`、`activeProfileTicketId`、`onboardedAt`、`onboardedHead`、`overview`（`workspaceProfileStatus(W) = activeProfileTicketId !== null ? 'profiling' : onboardedAt !== null ? 'ready' : 'unprofiled'` 纯函数派生，不存冗余列）；会话仅记 `profiledAt: number | null`。

`takeover`、`observe` 仅在出现新工作区或未画像会话时调用工作区层的 Lazy 摸底入口 `ensureWorkspaceRecon({ locator, sessionIds, force? })`；显式“重新调研”（`forceRecon`）始终调用。对既有已画像会话做 `observe` / `takeover` / `unfollow` 等纯模式变更不调度 recon，即使仓库 `HEAD` 已前进也不得借此触发 `full`：

#### 第一步：先补齐再算增量（零 LLM、零定时器）
先执行 `syncWorkspaceProfile(locator)`，确保不存在“工单已终态但结论未写回”的陈旧状态，再计算增量需求（非本机 `'dsh'` 驱动——远程 DSH `'dsh:<name>'` 与统一连接命令的 ACP `'acp:<name>'`——严禁调本机 `git`，优先调驱动 `probeWorkspaceHead?(cwd)` 或走时间窗；远程 DSH 若 `capabilities.supportsReadOnlyInspector` 为真则在目标驱动开只读临时会话，**ACP 一律降级为本机 DSH 的 `degraded_transcript` 回查会话画像**，不把本机 `<riaRoot>/inspectors` 路径传给 ACP，也不要求 ACP 调用 `ria_inspector_*` 工具）：

| 需求类型 | 判定条件 | 含义 |
|---|---|---|
| **`skip`** | `!force` **且** Workspace 已新鲜（`overview` 非空，非 Git 仓在新鲜窗口内 / Git `HEAD === onboardedHead`）**且** 传入会话均已 `profiledAt != null` | 沿用现有画像，不建工单 |
| **`sessions_only`** | Workspace 本身新鲜，但存在 `profiledAt == null` 的纳管会话（含新纳管，无论 `dispatch` 还是 `observe`） | 仅补齐缺失会话的自动 `tags`，跳过重扫项目文档 |
| **`full` / `refresh`** | `force === true`、或从未摸底、或上次摸底失败、或仓库 `HEAD` 已变化且超出新鲜窗口 | 全量/刷新项目 `overview` + 补齐未画像会话 |

#### 第二步：同工作区只有两种状态（极简，零额外分支）
1. **当前已有未终态摸底单**（`workspace.activeProfileTicketId != null`）：
   - 若对应工单处于 `open / running` 且新需求有未覆盖会话或 `force=true` → 直接调 Ticket 子系统 **`steer(activeProfileTicketId, delta)`**（或若尚未投递可更新需求）；
   - 若对应工单处于 `blocked(user_paused)` → 跳过 `steer`，提示用户先恢复暂停的摸底单或取消重开；
2. **当前没有未终态摸底单**（`workspace.activeProfileTicketId == null`）：
   - 按增量判定结果经 Ticket 子系统新建 1 张 `inspector: true` 系统内部只读摸底工单，写入 `activeProfileTicketId = T_onb.ticketId`（派生状态即为 `'profiling'`）并立即派发。

> `steer` 与 `turn_end`、`dispatch` 与 `settle` 等竞态均由 Ticket 子系统内部单向双锁与同步乐观事务透明解决；摸底业务层只面对极简两态。

#### 第三步：跨工作区并行摸底
- 不同工作区的摸底工单（如 `T_onb_1` 扫 `ticket-system`、`T_onb_2` 扫 `memory-manager`）**互不依赖、直接并行执行**；
- 所有 Inspector 会话统一使用 `<riaRoot>/inspectors` 作为 cwd，并由 driver 注册/挂接到 `Ria Inspectors` 工作区，不污染目标业务工作区；摸底/反思工单的 `workspaceCwd` 与该 Inspector 工作区一致，目标工作区仍通过 `activeProfileTicketId` 与 prompt 中的 locator 绑定；
- 每张 `onboard` 工单声明 `inspector: true`，由 Ticket 子系统拉起一次性只读 Inspector 会话（挂载 `read / glob / grep / ria_inspector_storage_read` 与 6 个 `ria_inspector_*` 会话复盘工具，禁止 `bash / write / edit`；会话标题为 `摸底 · <workspaceName>`，旧 `[RIA_ONBOARD]` 前缀标题会在启动迁移），在工单进入终态且 `resolution` 落盘后由内部 Inspector 回收机制自动 `archive({ permanent: true })` 并落盘 `ticket.inspector_cleaned`（若刚落终态即重启，由 `reconcileDriver` 按 `inspector = 1 AND inspector_cleaned_at IS NULL` 幂等补回收）。

### 4.3 摸底落盘规则与闭环语义

- `syncWorkspaceProfile(locator)` 写回结论时：
  - 跳过摸底期间已被取关的会话，绝不覆盖用户已设定的 `posTags / negTags`、`source='user'` 认知条目及用户 `important` 重要标记（摸底新增条目恒为 `important=false`）；
  - 写入后即发该工作区的摸底简报，**到此彻底闭环**；用户看了简报如有异议，提出来后走正常新工单/新指令修正，绝不把 `T_onb` 挂在 `blocked` 等确认。

### 4.4 摸底完成前的会话 `tags` 与业务单派发策略（零特判）

- **未完成前**：陌生会话 `tags = []`、`profiledAt = null`，保留原会话 `title`；已有画像或用户锁定 `posTags / negTags` 原样保留。
- **期间收到业务任务（完全复用常规 Phase B 逻辑，不做特殊排队）**：
  - Runtime 执行期先调一次 `syncWorkspaceProfile(locator)`（Resolve 阶段严格只读不写库），然后**简单按当前已知状态走正常 Phase B 决策**：
    - 依据充分（明确指定执行者 / 命中分工规则 / 0 或 1 个候选 / 会话标题强匹配）→ 立即正常派发；
    - 依据不足、分不清该派给谁（比如工作区还在摸底，多个泛名会话的 `tags` 尚为空）→ **直接按正常流程返回 ask**（向用户说明“当前工作区仍在摸底中，暂不确定派给谁——你可以先直接指定候选会话/新建会话，也可以稍等摸底完成后再发”），不做特殊挂单等待摸底逻辑。

### 4.5 `observe`（关注）与 `takeover`（接管）对齐 + 简报示例

- `takeover` 与 `observe` 仅在新增未画像会话或工作区未画像时调用 `ensureWorkspaceRecon()` 顺手摸底（唯一区别：`mode='observe'` 永不参与 Phase B 自动派活）；既有已画像会话的纯模式切换不触发摸底。
- **session-only 目标缺少工作区时自动绑定**：若 `(driverId, cwd)` 尚无 workspace，resolver 会生成一个 project workspace draft 并由 Runtime 在登记 executor 的同一批中落地；同批同 cwd 的多个会话共享这一个 workspace。既有 ACP 会话经 `acp:<name>` 的 `session/list` 发现时同样适用，接管后可直接参与探测与工单派发（见 [ACP 扩展](../peripheral/board-channels-acp.md)）。
- **阶段一（Step 5 秒级反馈）**：
  > 已接管 2 个工作区及当前已有的 4 个会话：
  > - **ticket-system**：阿程、阿文、阿测（已由“仅关注”升级为“接管”）
  > - **memory-manager**：向量索引优化
  >
  > （注：检测到 `ticket-system/web` 子目录下另有 1 个会话未纳入，如需一并接管请告诉我。）
  >
  > 后台已并行启动只读摸底（`T_onb_1`、`T_onb_2`），完成后分别把简报发你；现在就可以直接派活。
- **阶段二（Step 6 各工作区独立发简报，发完即闭环）**：
  > **ticket-system** 摸底完成（Node.js + TS 工单服务；`npm run typecheck` / `npm test`）：
  > - **阿程**：`backend / api / state-machine` — 负责工单核心 API 与状态机
  > - **阿文**：`docs / openapi` — 负责接口文档与说明
  > - **阿测**：`testing / regression` — 负责回归测试与复现（线索：上一轮因 SQLite 锁报错停住，未擅动）
  >
> 如有不准随时告诉我调整。

### 4.6 批量组建专用执行者（`ria_chat_scope(create_executor)`）

当用户说「在 `ticket-system` 工作区新建执行者阿审（用 `reviewer` preset，负责 review，模型用 `deepseek v4 pro`，只读）」时，复用同一 `ria_chat_scope` 工具链：
1. **Resolve 阶段（0 写库、0 建会话）**：解析目标工作区 `(driverId, cwd)`（优先已纳管工作区，其次唯一命中宿主 `workspaceRegistry` 可随批准一并登记，找不到/多义 → `reject(need_user_confirm)`）；按 `driverHint` 或工作区 `driverId`（默认 `'dsh'`）定驱动；若指定了 `presetHint / preset`，对照 `driver.listPresets()` 消解为精确可用的 Agent Preset ID（不存在/已损坏/多义列选项 `reject(need_user_confirm)`，驱动不支持 preset 时 Fail-closed 拒绝；**注意 DSH 仅在新建会话时支持设置 Agent `preset`，暂不支持更改既有会话的 `preset`**）；对照 `driver.listModels()` 将 `modelHint` 消解为精确已授权 `ModelRef`（不匹配/多义列选项 `reject(need_user_confirm)`）；校验目标驱动支持目标 `sandboxMode`（如 `'read-only'`，不支持强只读模式的 ACP 驱动 Fail-closed 拒绝）并检查同名会话碰撞；
2. **Gate 批准后整批原子落地**：Runtime 逐项调 `driver.create({ cwd, title, preset, model, sandboxMode })`（DSH 侧经 `sessionController.create({ cwd, agentPreset: preset })` 创建并绑定 preset、`sessionController.rename({ sessionId, title })` 命名、再经 `ctx.llm.resolveCallConfig` 校验后直调 `agent.model.select + ctx.sessions.flush`，**严禁调 `sessionController.selectModel()` 防篡改全局默认模型**；若批内任一项失败，立即尽力对本批已建会话执行 `driver.archive` 补偿清理，严守零孤儿会话）；随后在单次同步 SQLite 事务内登记 `executors`（`createdBy='ria'`, `mode='dispatch'`, `sandboxMode='read-only'`, `posTags=['review']`, `negTags=[]`, `tags=[]`, `profiledAt=now`），并经 `commitCognitionBatch` 将对应分工/禁区约定同步记入 `project:<workspaceId>` 的 `source='user'` 规则；
3. **零冗余摸底**：目标工作区已 `ready` 时绝不对新建空白会话白跑摸底；未 `ready` 时仅按需摸底仓库 `overview` 且严禁覆盖新会话的 `posTags / negTags`。

---

## 5. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. Chat 调用方式出错**（如把工作区误展开成 `sessionIds`） | Gate 返回 `reject(code='invalid_intent')` 并写明原因，由 Chat 当轮改用正确参数重调 |
| **2. 用户原话里任一名字发错/找不到/重名或有歧义** | **暂缓整个操作（不部分落地）**；Gate 返回 `reject(code='need_user_confirm', candidates)`，禁止 Chat 猜测重调，由 Chat 一次性列出全部存疑项向用户确认后再一起开始 |
| **3. 复合命令混合接管/关注/取关** | 单次 `ria_chat_scope({ ops, chatContext? })` 先完成工作区/会话扫描展开并算 Net Diff 生成精确到 `sessionId` 的清单 → 过 Gate 审核 `approve(resolvedPlan)` → 按工作区独立照单登记，仅对需画像的工作区调 `ensureWorkspaceRecon()`；`unfollow` 不中止正在跑的摸底单（跑完沉淀 `overview` 并跳过已取关会话绝不复活） |
| **4. 工作区曾调研过且无新会话 / 新增会话** | 无新未画像会话时纯模式变更不调度 recon；有新增会话时 `ensureWorkspaceRecon()` 先调 `syncWorkspaceProfile`，再自动判定 `skip` 或 `sessions_only` 增量单 |
| **5. 同一工作区摸底正在跑时又有新调研/新会话接入** | 只分「正在跑 / 没在跑」两态：正在跑直接 `steer` 给 `activeProfileTicketId`，没在跑则新建单；`steer` 与 `turn/end` 等竞态由 Ticket 子系统内部锁与事务透明解决 |
| **6. 摸底单已 `done`，但结论尚未写回 Workspace（含崩溃重启窗口）或摸底单被 `user_paused`** | `WorkspaceProfileSyncer` 通过幂等 `syncWorkspaceProfile(locator)` 闭环：`done` 立即补写后清空 `activeProfileTicketId`；`blocked(user_paused)` 保留锚点避免对 `blocked` 单误调 `steer`，非 `user_paused` 异常卡点清空锚点允许重开摸底；由 `onTicketSettled` 监听器、Runtime `ensureWorkspaceRecon`、Runtime 执行期读画像前与 `reconcileOnBoot` 执行（Resolve 严格零写库），零撕裂、零重跑、不耦合 Ticket 事务 |
| **7. 多工作区同时接管** | 不同工作区的 `onboard` 工单直接**并行执行**（各自一次性只读 Inspector 会话，做完归档） |
| **8. 摸底未完时来了业务单** | 不做特殊挂单逻辑；Supervisor 简单按当前已知状态走正常 Phase B 决策：能定则直接派发，信息不足分不清派给谁就直接返回 ask（列出候选并提示“工作区仍在摸底，可直接指定或稍等摸底完再派”） |
| **9. 摸底完成发简报后用户有异议** | 简报发出即闭环；用户提出异议后走正常新工单/记忆更新修正 |
| **10. 摸底期间用户取关或修改分工** | 写回前重检最新状态：已取关的不写入防复活（若工作区已无在管会话则静默落盘 `overview` 不再发简报）；用户 `posTags / negTags`、`source='user'` 认知条目与用户 `important` 重要标记绝不覆盖 |
| **11. 摸底期间 `dsh web` 重启** | 复用工单统一的 `reconcileOnBoot` 按 `seq` 回放对账 + 业务侧 `syncWorkspaceProfile` 补写已 `done` 未落盘的结论 |
| **12. 子目录会话与未来新开会话** | 严格 `exact` cwd 不自动吞子目录（仅回复提示）；仅纳管当前已有会话，未来用户新开会话不自动收编 |
| **13. 用户用口头别名/简称指代会话** | Chat 在 `chatContext`（自然语言，≤300 字）说明线索；Gate 结合 `RecentUserBuffer`、长期记忆与真实会话列表核实，合理则 `approve`，模糊/无据/多义则 `reject(code='need_user_confirm')` |
| **14. `create_executor` 模型未授权 / `preset` 不存在或损坏 / 驱动不支持只读沙箱 / 批内部分创建失败** | 模型未授权、`preset` 不存在或损坏、或同名碰撞在 Resolve 期 `reject(need_user_confirm)`（0 建会话）；ACP 不支持强只读 `sandboxMode='read-only'` 或不支持 Agent `preset` 时 Fail-closed 拒绝；若批内某项 `driver.create` 失败则立刻 `driver.archive` 补偿本批已建会话，严守整批原子、零孤儿会话 |
