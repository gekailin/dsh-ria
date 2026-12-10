# 案例 01：接管与关注工作区/会话 + 自动 Lazy 增量摸底

> **主案例原话**：「接管“ticket-system”、“memory-manager”工作区」
> **复合命令扩展**：「接管 ticket-system 工作区和 sess_x 会话，关注 memory-manager 工作区和阿测会话，取关 sandbox-test」
> **状态**：已按多轮讨论收口（待全部案例定稿后统一回写 [architecture.md](../architecture.md)）
> **涉及要点**：Chat 正交复合工具（`ria_chat_query` vs `ria_chat_scope` + 自然语言 `chatContext`）、先扫描展开到具体 Session 再过 Gate 二元裁决（`approve(resolvedPlan) / reject`）、严格 `exact` cwd 匹配、Ticket 子系统保持纯通用与透明锁事务、Workspace 业务侧通过幂等 `syncWorkspaceProfile` 消除“工单已 `done` 但结论未写入工作区”的临界窗口、多工作区摸底并行 + 同工作区在跑直接 `steer` + 发简报即闭环。

---

## 1. 前置现场（Mock 环境）

假设当前 DSH 宿主里有 3 个活跃工作区与若干未归档普通 DSH 会话：

| 工作区名称 | 规范路径（`canonicalCwd`） | 当前已存在且未归档的标准会话 | Workspace 摸底状态 |
|---|---|---|---|
| `ticket-system` | `/home/dev/proj/ticket-system` | `sess_cheng`（「阿程」，近 3 天在改工单 API）<br>`sess_wen`（「阿文」，近 1 周在维护 API 文档）<br>`sess_ce`（「阿测」，原已在 Ria 里登记为 `mode='observe'` 关注，且有一轮未结束报错停着） | `profileStatus='unprofiled'`，`activeProfileTicketId=null` |
| `memory-manager` | `/home/dev/proj/memory-manager` | `sess_mem1`（「向量索引优化」，空闲） | `profileStatus='unprofiled'`，`activeProfileTicketId=null` |
| `sandbox-test` | `/home/dev/proj/sandbox-test` | `sess_tmp`（「临时压测」，空闲，本次未被点名） | `profileStatus='unprofiled'`，`activeProfileTicketId=null` |

另外假设 `ticket-system` 目录下还有 1 个已归档会话 `sess_old_arch`，以及 1 个位于子目录 `/home/dev/proj/ticket-system/web` 的会话 `sess_sub`（用于验证严格 `exact` cwd 边界）。

---

## 2. Chat 工具边界：查/管正交 + 复合命令一次提交

| 工具 | 定位 | 签名与防误用规则 |
|---|---|---|
| `ria_chat_query` | **复合只读查询** | `ria_chat_query({ queries: QuerySpec[] })`，每条 `QuerySpec = { view: 'workspaces' \| 'sessions' \| 'tickets' \| 'topics' \| 'cognition', filter?, limit? }`（支持一次同查多个视角，如发 `s` 时一次查 `workspaces + sessions + tickets`）。<br>仅用于纯信息询问或模糊指代定位；用户已直呼名称时**不先调用**。 |
| `ria_chat_scope` | **声明式批量纳管 Intent** | `ria_chat_scope({ ops: ScopeOp[], chatContext?: string })`，每条 `ScopeOp = { action: 'takeover' \| 'observe' \| 'unfollow', targetType: 'all_workspaces' \| 'workspaces' \| 'sessions' \| 'auto', targets?: string[], forceRecon?: boolean }`<br>① 复合命令（如“接管 xx 工作区和 yy 会话，关注 zz 工作区和 ww 会话，取关 uu”）**合并为一次调用**；<br>② 严禁 Chat 自己把工作区展开成 `sessionIds`；若误展开，Gate 直接 `reject` 并写明原因让 Chat 重新调用；<br>③ **统一可选 `chatContext?: string`（自然语言，≤300 字）**：供 Chat 补充长对话里掌握的别名/背景线索（如“用户之前把「xxx文档管理」(sess_wen) 称为阿文”），由 Gate 结合 `RecentUserBuffer` + 长期记忆 + 宿主真实列表交叉核实。 |

### 先展开到具体 Session 再过 Gate 二元裁决（`approve / reject`）
- **先解析、扫描并算净变更（Approve 之前）**：
  - 收到 `ria_chat_scope({ ops, chatContext? })` 后，先解析工作区 `exact canonicalCwd`、**扫描目标工作区下当前已存在且未归档的标准会话（严格 `exact` 匹配）**，并按 `ops` 顺序叠加计算净变更（Net Diff），生成精确到具体 `workspace + sessionId + targetMode` 的待审变更清单（`ResolvedScopePlan`）。
  - 这样「Gate 审什么」与「Runtime 做什么」100% 一致，审计日志直接落到具体会话，Runtime 拿到批准后不再二次扫描或猜测。
- **Gate 只返回 2 种裁决**（不再单设 `ask_user` 或 `transform`）：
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
  │        - ticket-system  → 新建 T_onb_1，置 profileStatus='profiling', activeProfileTicketId=T_onb_1
  │        - memory-manager → 新建 T_onb_2，置 profileStatus='profiling', activeProfileTicketId=T_onb_2
  │    · 两个工作区彼此独立，T_onb_1 与 T_onb_2 **并行派发**给各自的一次性只读 Inspector 会话
  │
  ├─ [Step 5] Chat 秒级回复用户（阶段一反馈，不阻塞马上派活）
  │    · 告知已接管 2 个工作区及 4 个会话，后台已并行启动只读摸底（T_onb_1、T_onb_2），现在即可派活
  │
  └─ [Step 6] 两个工作区并行摸底、Ticket 子系统自动归档、业务侧独立落盘并闭环（零定时器）
       · T_onb_1（ticket-system）结束 → Ticket 子系统做通用结算：把结果存进 T_onb_1.resolution、转 done，
         并按工单配置 autoArchive='on_terminal' 自动归档该临时只读 Inspector 会话
       · Workspace 业务侧触发 syncWorkspaceProfile(ticket-system)（幂等，只读 T_onb_1.resolution）：
         → 写入项目 overview / 初始认知 / 3 会话 tags & roleNote
         → 置 profileStatus='ready'、清空 activeProfileTicketId
         → 立刻发 1 条 ticket-system 摸底简报给用户（发完即闭环；后续有异议走新工单修正）
       · T_onb_2（memory-manager）并行完成 → 同上独立落盘与发简报
```

---

## 4. 核心机制详细设计

### 4.1 职责解耦原则：Ticket 子系统保持纯通用，业务一致性在业务侧闭环

- **Ticket 子系统**：
  - 内置事务与并发双锁（`withTicketLock` → `withExecutorLock`），对外部完全透明；外部不接触底层 `storage` 事务细节；
  - 保持**100% 通用纯粹**：不嵌入 Workspace 回调钩子；统一负责工单状态流转、`steer` 与 `turn/end` 竞态、`resolution` 落盘，以及通用的**一次性会话自动归档（`autoArchive: 'none' | 'on_done' | 'on_terminal'`）**与 **`inspector?: boolean` 专用只读模板**（Inspector 必定只读；其他普通会话不设 `readOnly` 硬开关，严守无侵入原则，需要只读时由 `TaskBrief` 提示词约定）。
- **Workspace 业务侧（解决「工单已 `done` 但结论还没写到 workspace」的窗口）**：
  - `T_onb` 变 `done` **不自动释放** Workspace 的 `profileStatus='profiling'` 与 `activeProfileTicketId`；只有业务侧把 `T_onb.resolution` 真正写完到 Workspace 与各会话后，才清空 `activeProfileTicketId` 并置 `profileStatus='ready'`；
  - 业务侧提供极轻的**幂等同步函数 `syncWorkspaceProfile(cwd)`**（完全不碰 `ExecutorDriver`，只读 `T.resolution`）：
    1. 检查 `workspace.activeProfileTicketId`：若为空直接返回；
    2. 读对应工单 `T` 的状态：
       - 若 `T` 仍为 `open / working` → 说明确实还在跑，直接返回；
       - 若 `T` 已为 **`done`** → **当场把 `T.resolution` 幂等写入** `workspaces`（`overview / onboardedAt / onboardedHead`）、`cognition_entries` 与各会话 `tags / roleNote / profiledAt`，再置 `profileStatus='ready'`、`activeProfileTicketId=null`，并触发发简报（因 `activeProfileTicketId` 已被清空，并发/重复调用天然 no-op，绝不重复写入或重发简报）；
       - 若 `T` 已为 **`failed / cancelled`** → 清空 `activeProfileTicketId`，并将 `profileStatus` 回退为 `'ready'`（若有旧 `overview`）或 `'unprofiled'`。
  - **四个入口在读 Workspace 画像前统一先调一行 `syncWorkspaceProfile(cwd)`**：
    1. `T_onb` 结束的 `ticket.done / failed / cancelled` 业务监听器（正常主路径）；
    2. 增量摸底入口 `ensureWorkspaceRecon(cwd)`（即使新请求抢在事件监听器之前到达，也会先把刚 `done` 的结论同步落盘，**绝不会因结论未写而误判重跑**）；
    3. Phase B 读该 Workspace 画像选执行者前（确保已 `done` 的新鲜画像立刻可见）；
    4. 启动对账 `reconcileOnBoot`（即使上次进程恰好在 `T_onb -> done` 后、写 Workspace 前崩溃，重启后直接从 `T_onb.resolution` 补写落盘，无需重跑摸底）。

### 4.2 Workspace 级 `profileStatus` 与极简两态 Lazy 增量摸底

Workspace 维护 `profileStatus ('unprofiled' | 'profiling' | 'ready')`、`activeProfileTicketId`、`onboardedAt`、`onboardedHead`、`overview`；会话仅记 `profiledAt: number | null`。

`takeover`、`observe` 与显式“重新调研”统一调用工作区层的 Lazy 摸底入口 `ensureWorkspaceRecon({ cwd, sessionIds, force? })`：

#### 第一步：先补齐再算增量（零 LLM、零定时器）
先执行 `syncWorkspaceProfile(cwd)`，确保不存在“工单已终态但结论未写回”的陈旧状态，再计算增量需求：

| 需求类型 | 判定条件 | 含义 |
|---|---|---|
| **`skip`** | `!force` **且** Workspace 已新鲜（`overview` 非空，非 Git 仓在新鲜窗口内 / Git `HEAD === onboardedHead`）**且** 传入会话均已 `profiledAt != null` | 沿用现有画像，不建工单 |
| **`sessions_only`** | Workspace 本身新鲜，但存在 `profiledAt == null` 的新纳管会话（无论 `dispatch` 还是 `observe`） | 仅补齐缺失会话的 `tags / roleNote`，跳过重扫项目文档 |
| **`full` / `refresh`** | `force === true`、或从未摸底、或上次摸底失败、或仓库 `HEAD` 已变化且超出新鲜窗口 | 全量/刷新项目 `overview` + 补齐未画像会话 |

#### 第二步：同工作区只有两种状态（极简，零额外分支）
1. **当前正在跑**（`workspace.activeProfileTicketId != null`）：
   - 若新需求有未覆盖会话或 `force=true` → 直接调 Ticket 子系统 **`steer(activeProfileTicketId, delta)`**；否则无操作。
2. **当前没有在跑**（`workspace.activeProfileTicketId == null`）：
   - 按增量判定结果经 Ticket 子系统新建 1 张 `kind='onboard'` 只读工单，标记 `profileStatus='profiling'`、`activeProfileTicketId = T_onb.ticketId` 并立即派发。

> `steer` 与 `turn/end`、`dispatch` 与 `settle` 等竞态均由 Ticket 子系统内部双锁与事务透明解决；摸底业务层只面对「正在跑 / 没在跑」两态。

#### 第三步：跨工作区并行摸底
- 不同工作区的摸底工单（如 `T_onb_1` 扫 `ticket-system`、`T_onb_2` 扫 `memory-manager`）**互不依赖、直接并行执行**；
- 每张 `onboard` 工单声明 `inspector: true`、`autoArchive: 'on_terminal'`，由 Ticket 子系统拉起一次性只读 Inspector 会话（挂载 `read / glob / grep / ria_session_list / ria_session_events` + 只读认知查询，禁止 `bash / write / edit`），在工单进入终态且 `resolution` 落盘后由 Ticket 子系统自动归档（若刚落终态即重启，由 `reconcileOnBoot` 幂等补归档）。

### 4.3 摸底落盘规则与闭环语义

- `syncWorkspaceProfile(cwd)` 写回结论时：
  - 跳过摸底期间已被取关的会话，绝不覆盖用户已设定的 `pinnedTags` / 手动 `roleNote`；
  - 写入后即发该工作区的摸底简报，**到此彻底闭环**；用户看了简报如有异议，提出来后走正常新工单/新指令修正，绝不把 `T_onb` 挂在 `blocked` 等确认。

### 4.4 摸底完成前的会话 `tags` 与业务单派发策略（零特判）

- **未完成前**：陌生会话 `tags = []`、`roleNote = ''`、`profiledAt = null`，保留原会话 `title`；已有画像或 `pinnedTags` 原样保留。
- **期间收到业务任务（完全复用常规 Phase B 逻辑，不做特殊排队）**：
  - Supervisor 先调一次 `syncWorkspaceProfile(cwd)`，然后**简单按当前已知状态走正常 Phase B 决策**：
    - 依据充分（明确指定执行者 / 命中分工规则 / 0 或 1 个候选 / 会话标题强匹配）→ 立即正常派发；
    - 依据不足、分不清该派给谁（比如工作区还在摸底，多个泛名会话的 `tags` 尚为空）→ **直接按正常流程返回 ask**（向用户说明“当前工作区仍在摸底中，暂不确定派给谁——你可以先直接指定候选会话/新建会话，也可以稍等摸底完成后再发”），不做特殊的 `dependsOn(T_onb)` 自动挂单逻辑。

### 4.5 `observe`（关注）与 `takeover`（接管）对齐 + 简报示例

- `takeover` 与 `observe` 均统一调用 `ensureWorkspaceRecon()` 顺手摸底（唯一区别：`mode='observe'` 永不参与 Phase B 自动派活）。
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

---

## 5. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. Chat 调用方式出错**（如把工作区误展开成 `sessionIds`） | Gate 返回 `reject(code='invalid_intent')` 并写明原因，由 Chat 当轮改用正确参数重调 |
| **2. 用户原话里任一名字发错/找不到/重名或有歧义** | **暂缓整个操作（不部分落地）**；Gate 返回 `reject(code='need_user_confirm', candidates)`，禁止 Chat 猜测重调，由 Chat 一次性列出全部存疑项向用户确认后再一起开始 |
| **3. 复合命令混合接管/关注/取关** | 单次 `ria_chat_scope({ ops, chatContext? })` 先完成工作区/会话扫描展开并算 Net Diff 生成精确到 `sessionId` 的清单 → 过 Gate 审核 `approve(resolvedPlan)` → 按工作区独立照单登记并调 `ensureWorkspaceRecon()`；`unfollow` 同步取消对应未完摸底单 |
| **4. 工作区曾调研过且无新会话 / 新增会话** | `ensureWorkspaceRecon()` 先调 `syncWorkspaceProfile`，再自动判定 `skip` 或 `sessions_only` 增量单 |
| **5. 同一工作区摸底正在跑时又有新调研/新会话接入** | 只分「正在跑 / 没在跑」两态：正在跑直接 `steer` 给 `activeProfileTicketId`，没在跑则新建单；`steer` 与 `turn/end` 等竞态由 Ticket 子系统内部锁与事务透明解决 |
| **6. 摸底单已 `done`，但结论尚未写回 Workspace（含崩溃重启窗口）** | 业务侧通过幂等 `syncWorkspaceProfile(cwd)` 闭环：`activeProfileTicketId` 仅在写完 Workspace/会话结论后才清空；增量入口、Phase B、重启对账入口读前均先调一次 `syncWorkspaceProfile`，零撕裂、零重跑、不耦合 Ticket 事务 |
| **7. 多工作区同时接管** | 不同工作区的 `onboard` 工单直接**并行执行**（各自一次性只读 Inspector 会话，做完归档） |
| **8. 摸底未完时来了业务单** | 不做特殊挂单逻辑；Supervisor 简单按当前已知状态走正常 Phase B 决策：能定则直接派发，信息不足分不清派给谁就直接返回 ask（列出候选并提示“工作区仍在摸底，可直接指定或稍等摸底完再派”） |
| **9. 摸底完成发简报后用户有异议** | 简报发出即闭环；用户提出异议后走正常新工单/记忆更新修正 |
| **10. 摸底期间用户取关或修改分工** | 写回前重检最新状态：已取关的不写入防复活；用户 `pinnedTags` / 手动 `roleNote` 绝不覆盖 |
| **11. 摸底期间 `dsh web` 重启** | 复用工单统一的 `reconcileOnBoot` 按 `seq` 回放对账 + 业务侧 `syncWorkspaceProfile` 补写已 `done` 未落盘的结论 |
| **12. 子目录会话与未来新开会话** | 严格 `exact` cwd 不自动吞子目录（仅回复提示）；仅纳管当前已有会话，未来用户新开会话不自动收编 |
| **13. 用户用口头别名/简称指代会话** | Chat 在 `chatContext`（自然语言，≤300 字）说明线索；Gate 结合 `RecentUserBuffer`、长期记忆与真实会话列表核实，合理则 `approve`，模糊/无据/多义则 `reject(code='need_user_confirm')` |

---

## 6. 待后续统一回写 `docs/architecture.md` 的增量变更备忘

1. **Gate 审核前展开到具体 Session + 二元裁决（`approve / reject`）**：在 `approve` 之前先完成工作区解析、严格 `exact` cwd 会话扫描与 Net Diff，使 Gate 审核并批准的 `ResolvedScopePlan` 精确到具体 `workspace + sessionId + targetMode`，Runtime 严格照单落地、不再二次扫描；Gate 只返回 `approve` / `reject`（通过 `code` 区分 Chat 调错可重试 `invalid_intent` 与用户原话存疑禁止猜 `need_user_confirm`），任一项有误暂缓整体。异步执行期（如 `dependsOn` 唤醒后 Phase B 需拍板）仍走工单 `blocked(waitingOn='user')`。
2. **Ticket 子系统保持纯通用 + 事务与双锁透明 + 通用 `autoArchive` / `inspector`**：事务边界与 `withTicketLock` → `withExecutorLock` 封装在 Ticket 子系统内部，不挂跨领域业务回调；`steer` 与 `turn/end` 等竞态在 Ticket 子系统内统一解决；一次性会话归档（`autoArchive: 'none' | 'on_done' | 'on_terminal'`，先落 `resolution` 再归档，重启期 `reconcileOnBoot` 补归档）与 `inspector?: boolean` 专用只读模板均下沉至 Ticket 子系统（不设普通会话 `readOnly` 硬开关，普通调研/评审靠 `TaskBrief` 提示词约束）。
3. **Workspace 级 `profileStatus` + 业务侧幂等 `syncWorkspaceProfile` 闭环**：Workspace 维护 `profileStatus ('unprofiled' | 'profiling' | 'ready')`、`activeProfileTicketId`、`onboardedAt`、`onboardedHead`、`overview`，会话仅记 `profiledAt`；摸底结论由业务侧通过幂等 `syncWorkspaceProfile(cwd)` 写回后再释放 `activeProfileTicketId`（增量判定、Phase B、启动对账入口读前统一调一次），彻底消除“工单已 `done` 但结论未写回工作区”的窗口；摸底入口只分「正在跑（`steer`）/ 没在跑（`skip / create`）」两态。
4. **取消独立 `inspector_queue`，摸底工单跨工作区并行 + 发简报即闭环**：`onboard` 统一为只读工单，不同工作区用一次性只读 Inspector 会话直接并行执行（做完归档）；发完简报即闭环，用户后续异议走新工单/新指令修正。
5. **Chat 正交复合工具 + 统一自然语言 `chatContext`**：`ria_chat_query({ queries })` 与 `ria_chat_scope({ ops, chatContext? })`；所有提审 Intent 统一支持可选自然语言 `chatContext`（≤300 字）。
6. **摸底期业务单零特判**：工作区尚在摸底时收到业务单，Supervisor 不做特殊 `dependsOn(T_onb)` 自动排队，直接按当前已知状态走正常 Phase B 决策——能确定就立即派发，分不清派给谁就正常返回 ask（列出候选并提示用户可直接指定或稍等摸底完成）。
