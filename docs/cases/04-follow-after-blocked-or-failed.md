# 案例 04：阻塞 / 失败老单后的 Follow 新指令

> **典型用户原话**：
> - **阻塞老单换方案 Follow（主流程）**：「算了，别沿用老的 Session Cookie 方案了，直接改成无状态 JWT 鉴权」
> - **阻塞老单换方案 + 明确续跑下游**：「别用 Cookie 了，改成无状态 JWT 鉴权，做好后接着跑后面的限流和回归」
> - **阻塞老单仅补充回答（应原单恢复而非 Follow）**：「过期时间配 24 小时，支持 refresh token，继续做吧」
> - **失败老单换思路 Follow vs 原单 `reopen`**：「导出别折腾 Excel 了，改做 CSV 分片流式导出」 / 「依赖库我升级好了，把刚才失败的导出单重新跑一遍」
> - **在跑老单中途弃做换方案**：「停掉阿程正在跑的鉴权单，改成无状态 JWT 鉴权」
>
> **状态**：已对齐定稿（已统一回写至 [architecture.md](../architecture.md)）
> **涉及要点**：`blocked` 老单上「补充恢复原单（`actions.update`）」与「另开 Follow 新单（`create + followsHint`）」的清晰分界及 Gate 防误判、`failed` 软终态上「原单 `reopen`」与「开 Follow 新单（保留 `failed` 审计事实 + 关闭 `reopen`）」的精确语义、**执行期原子 Follow（先 `driver.dispatch` 投递成功 → 同事务置 `followAppliedAt = now` + 收口 `blocked → cancelled(superseded_by_follow)` + 上游自动已阅）**、建单期/排队期/投递失败期的「对老单零提前副作用」护栏、老单转 `cancelled` 后直接下游按 `dependsOn` 自动转 `blocked` 与双桶原子重挂对比、以及跨执行者接棒的现场上下文现采与残留代码提示。

---

## 1. 前置现场（Mock 环境）

承接案例 01–03 的 `ticket-system` 工作区（`/home/dev/proj/ticket-system`，`profileStatus='ready'`，已接管阿程 `sess_cheng`、阿文 `sess_wen`、阿测 `sess_ce`），假设当前存在两处异常停住的工单现场：

| Topic | 工单 | 状态 | 执行者 | 依赖 / 语义关系 | 现场说明 |
|---|---|---|---|---|---|
| `TP-02`「接口鉴权重构、限流中间件与回归测试」 | `T-201`（重构接口鉴权模块） | **`blocked`**<br>`waitingOn='user'`<br>`blockerReason='need_auth_scheme'` | `sess_cheng`（阿程） | `dependsOn=[]`<br>`follows=[]` | 阿程改造前发现旧代码混用了 Session Cookie 与 API Key，在回复中反问「要继续保留 Cookie 还是切纯无状态方案？」后结束了 Turn；`reviewedAt=null`（末端待阅） |
| `TP-02` | `T-202`（实现限流中间件） | **`open`** | `null` | `dependsOn=['T-201']`<br>`follows=['T-201']`<br>`followAppliedAt=null` | 因 `T-201` 仅是非终态 `blocked`，`T-202` 稳态留在 `open` |
| `TP-02` | `T-203`（回归测试） | **`open`** | `null` | `dependsOn=['T-202']`<br>`follows=['T-202']`<br>`followAppliedAt=null` | 间接下游，稳态留在 `open` |
| `TP-01`「工单导出功能」 | `T-301`（补做 Excel 流式导出） | **`failed`** | `sess_cheng`（阿程） | `dependsOn=[]`<br>`follows=['T-101']`<br>`followAppliedAt=t0` | 因 Excel 导出依赖版本不兼容、测试未通过，经 `TurnVerdict` 落 `failed`；`reviewedAt=null`（末端待阅，尚无任何已生效 Follower） |
| `TP-01` | `T-302`（补充 Excel 导出文档） | **`blocked`**<br>`waitingOn='user'`<br>`blockerReason='dependency_failed'` | `null` | `dependsOn=['T-301']`<br>`follows=['T-301']`<br>`followAppliedAt=null` | `T-301` 落 `failed` 时，按案例 03 标准规则自动转入 `blocked` 等用户决策 |

---

## 2. 决策分界表：遇到 `blocked` / `failed` 老单，该走哪条路？

全部收敛在同一个双桶工具 **`ria_chat_tickets({ create?, actions?, chatContext? })`** 下，但不同意图有**严格、不重叠**的动作选择（由 Gate 对照 `RecentUserBuffer` + 老单 `status / blockerReason` 独立把关）：

| 老单当前状态 | 用户真实意图 | 正确调用 | 老单结局与下游影响 |
|---|---|---|---|
| **`blocked`** | **仅回答卡点 / 补充信息 / 指定执行者 / 环境已修好让续跑**（原目标不变） | `actions: [{ action: 'update', ticketId, reason?, patch? }]` | **不开新单**；老单 `blocked → open` 原地恢复（优先复用原存活 Executor），下游 `dependsOn` 丝毫无损 |
| **`blocked`** | **换方案 / 改目标 / 基于半成品另起新任务** | `create: [{ goal, followsHint: [T_old], ... }]`（若用户同时要求续跑下游，同批 `actions: [update(T_next, ...)]`） | 建单期老单不动；新单投递成功同事务置 `followAppliedAt=now`：老单**收口为 `cancelled(superseded_by_follow)`** + 自动已阅；未重挂的直接 `open` 下游按标准 `dependsOn` 自动转 `blocked(dependency_cancelled)` |
| **`failed`**（无已生效 Follower） | **外部条件修复 / 原目标再试一次** | `actions: [{ action: 'reopen', ticketId, reason?, patch? }]` | **不开新单**；老单 `failed → open`（保留 `attempts[]`，优先复用原存活 Executor）；原本因它而 `blocked(dependency_failed)` 的直接下游自动退回 `open` |
| **`failed`** | **换实现思路 / 改方案另做** | `create: [{ goal, followsHint: [T_old], ... }]` | 建单期老单不动；新单投递成功同事务置 `followAppliedAt=now`：**老单保持 `failed` 不变**（如实留存失败审计），自动已阅，且**永久关闭老单 `reopen` 能力**；未重挂的直接下游保持 `blocked(dependency_failed)` |
| **`working`**（还在跑） | **用户明确要求停掉老单并换方案** | 同一次双桶调用：`actions: [cancel(T_old)]` + `create: [{ ..., followsHint: [T_old] }]` | 执行期 Follow **永不静默中止 `working` 老单**；必须显式 `cancel`（若用户原话模糊未明说是否中止，Gate 返回 `reject(code='need_user_confirm')`） |

> **Gate 防误判护栏**：若老单因反问具体参数处于 `blocked`，用户只是回复了答案（如「过期时间配 24 小时」），Chat 却误调 `create` 开 Follow 新单 → Gate 对照 `RecentUserBuffer` 与老单 `blockerReason` 返回 `reject(code='invalid_intent', reason='用户是在补充回答 T-201 的卡点，请用 actions.update 恢复原单而非新建 Follow 单')`，避免误杀老单与扯断下游。

---

## 3. 端到端完整流程

### 3.1 主流程：`blocked` 老单后的 Follow 换方案（「算了，别沿用老的 Session Cookie 方案了，直接改成无状态 JWT 鉴权」）

```text
用户发话：「算了，别沿用老的 Session Cookie 方案了，直接改成无状态 JWT 鉴权」
  │
  ├─ [Step 1] Chat 一步提交声明式 Follow 建单（不先调 ria_chat_query，不擅自重挂 T-202）
  │    · ria_chat_tickets({
  │        create: [{
  │          goal: '改用无状态 JWT 方案重构 ticket-system 接口鉴权模块，废弃旧 Session Cookie 方案',
  │          workspaceHint: 'ticket-system',
  │          followsHint: ['T-201'],
  │        }]
  │      })
  │
  ├─ [Step 2] Resolve 阶段（对数据库 0 写入、对老单 T-201 零改动）
  │    · 硬规则预解析：followsHint=['T-201'] 命中 T-201 (status='blocked', topicId='TP-02', cwd=ticket-system)
  │    · Gate & Phase A 单次合并裁决：
  │        - Gate 核验：用户明确放弃原 Cookie 方案、切换为 JWT 新方案 → 确属 Follow 新单（非原单补充）
  │        - Phase A 输出：
  │            workspace = existing('ticket-system')
  │            accessMode = 'write'
  │            dependsOn = []                      ← T-201 已处 blocked，绝不写入 dependsOn
  │            follows   = ['T-201']               ← 建单期 followAppliedAt = null
  │            topic     = { mode: 'reuse', topicId: 'TP-02',
  │                          topicTitle: 'JWT 鉴权重构、限流中间件与回归测试' }
  │    · Phase B 纯函数 resolveExecutor（参考 follows=['T-201'] 原执行者阿程，选出 sess_cheng）
  │    · Gate 返回 approve(resolvedBatchPlan)
  │
  ├─ [Step 3] Batch 原子同步落库（此时 T-201 与 T-202 均纹丝不动！）
  │    · storage.commitTicketBatch() 单事务写入：
  │        - T-204: status='open', topicId='TP-02', dependsOn=[], follows=['T-201'], followAppliedAt=null
  │        - TP-02.title 更新为 'JWT 鉴权重构、限流中间件与回归测试'
  │    · 护栏校验：此刻 T-201 仍为 blocked（未阅），T-202 仍为 open
  │
  ├─ [Step 4] 锁外现采 followsContext + 双锁「先投递成功 → 同事务提交 dispatched + 原子收口老单」
  │    · 锁外现采 T-201 上下文：
  │        - 读取 T-201 的 goal / status='blocked' / blockerReason / resolution.summary
  │        - 若 T-204 换了新执行者（非阿程）：额外调用 driver.readTranscript('sess_cheng') 裁剪末轮回复
  │          + 附同 Topic 近期祖先摘要 + 提示检查工作区可能残留的 T-201 未提交改动
  │        - 若仍由阿程承接：精简注入 followsContext（阿程原会话已有完整上下文）
  │        - 组装无侵入 TaskBrief（含 ticketId='T-204', dispatchMessageId=M_d）
  │    · 获取毫秒级单向双锁 withTicketLock(T-204) → withExecutorLock(sess_cheng)（零 LLM）：
  │        - 复核 T-204 仍为 open、sess_cheng 无活跃 Ria 单
  │          （若 sess_cheng 恰好被别的 Ria 单占用 → 记 T-204.executorId=sess_cheng 留 open 排队，
  │            **不收口 T-201、不标已阅、不触发 Follow**，直接返回！）
  │        - 先调 driver.dispatch(sess_cheng, brief)（queue 投递）：
  │            · 若投递失败 → 瞬态重试 ≤1 或 T-204: open→failed，**T-201 与 T-202 零污染**
  │            · 若投递成功 → 同一次同步 RiaStorage.transaction() 原子提交：
  │                1. T-204: open → dispatched, followAppliedAt = now, pendingMessageIds = [M_d]
  │                2. T-201: blocked → cancelled（resolution = { outcome: 'superseded_by_follow',
  │                          supersededBy: 'T-204', reason: '用户改用无状态 JWT 方案，由 T-204 接棒' }）
  │                          并置 reviewedAt = now, reviewedBy = 'auto_thread'
  │                          （若 T-201 残留 continued 后台待答项一并核销）
  │                3. 按标准 dependsOn 规则：T-201 进入 cancelled 终态，其直接 open 下游
  │                   T-202 自动转入 blocked(waitingOn='user', blockerReason='dependency_cancelled')
  │                   （间接下游 T-203 保持 open 防刷屏）
  │
  └─ [Step 5] 标准工单出站通知 + Chat 回复用户
       · Chat 回复：
         「已新建并派发 T-204（无状态 JWT 鉴权重构）给阿程，原卡住的 T-201 已自动收口为已取消（由 T-204 替代）。
           另外，原依赖 T-201 的下游 T-202（限流中间件）已转为等待你决定：需要改挂到 T-204 完成后自动继续，还是先取消？」
```

---

### 3.2 变体 A：用户一句带过续跑下游（双桶原子建单 + 重挂，零多余告警）

用户原话：「别用 Cookie 了，改成无状态 JWT 鉴权，做好后接着跑后面的限流和回归」

```ts
ria_chat_tickets({
  create: [{
    tempId: 't_jwt',
    goal: '改用无状态 JWT 方案重构 ticket-system 接口鉴权模块',
    workspaceHint: 'ticket-system',
    followsHint: ['T-201'],
  }],
  actions: [{
    action: 'update',
    ticketId: 'T-202',
    patch: { dependsHint: ['t_jwt'], followsHint: ['t_jwt'] },
  }],
})
```

- **执行效果**：
  1. Resolve 阶段对 `create + actions` 联合检环通过；
  2. `commitTicketBatch` 单事务原子写入 `T-204(open)` 并把 `T-202` 的 `dependsOn / follows` 改挂为 `['T-204']`（`T-203` 依赖 `T-202` 无需改动）；
  3. 紧接着 `T-204` 投递成功、同事务收口 `T-201 → cancelled(superseded_by_follow)` 时，**没有任何 `open` 单再依赖 `T-201`**，因此 `T-202` 全程稳态留在 `open` 等待 `T-204 done`，**零多余 `blocked(dependency_cancelled)` 弹窗**！

---

### 3.3 变体 B：`failed` 老单后的两条路径对比

面对前置现场中已 `failed` 的 `T-301`（及自动转 `blocked(dependency_failed)` 的 `T-302`）：

| 维度 | 路径 1：原单 `reopen`（「依赖升级好了，重跑 T-301」） | 路径 2：Follow 新单（「改做 CSV 分片流式导出」） |
|---|---|---|
| **Chat 调用** | `ria_chat_tickets({ actions: [{ action: 'reopen', ticketId: 'T-301', reason: '依赖已升级至 v2，重新验证' }] })` | `ria_chat_tickets({ create: [{ goal: '改做 CSV 分片流式导出', workspaceHint: 'ticket-system', followsHint: ['T-301'] }] })` |
| **护栏检查** | 校验 `!exists(X => X.followAppliedAt !== null && X.follows.includes('T-301'))`（若已有已生效 Follow，Gate 直接 `reject(code='invalid_intent')` 拒绝复活） | 校验 `T-301` 存在即可（`failed` 随时可被 Follow，甚至支持多分支分叉） |
| **老单 `T-301` 状态** | `failed → open`（保留 `attempts[]`，清空当前 `resolution` 与 `reviewedAt`，`retryNote` 注入新一轮 `TaskBrief`） | **始终保持 `failed` 不变**（保留真实失败审计）；待新单 `T-303` 投递成功同事务置 `followAppliedAt=now` 后，`T-301` 置 `reviewedBy='auto_thread'`，且 `reopen` 能力永久关闭 |
| **执行者选择** | 默认**优先复用原存活且未归档的 `dispatch` 会话（阿程）**；若阿程已归档/失联或用户指定换人，解绑后重走 Phase B | 正常走 Phase B 选人（将原执行者阿程作为上下文延续线索传入） |
| **直接下游 `T-302`** | `T-301` 脱离 `failed` 后，因 `T-301` 而 `blocked(dependency_failed)` 的 `T-302` 若无其他失败/取消依赖，**自动退回 `open`** 等待 `T-301 done` | **不做自动重挂**：`T-302` 仍留在 `blocked(dependency_failed)` 等用户决定（除非用户本次同批 `actions.update` 显式改挂到 `T-303`） |

---

### 3.4 变体 C：老单尚在 `working` 时用户中途喊停换方案

- **硬不变量**：执行期原子 Follow **仅收口 `blocked` 老单，绝不静默中止 `working` 或撤回 `dispatched` 老单**。
- **用户已明确要求停掉**（「停掉阿程正在跑的鉴权单，改成 JWT 方案」）：
  - Chat 一次双桶提交 `actions: [{ action: 'cancel', ticketId: 'T-201', reason: '用户改用 JWT 方案' }]` + `create: [{ goal: '改用 JWT 方案...', followsHint: ['T-201'] }]`；
  - Runtime 顺序执行：先对 `T-201` 执行标准 `cancel`（中止活跃 Turn、释放阿程活跃槽、置 `T-201 → cancelled` 与 `reviewedBy='user'`），再将新单 `T-204` 投递给阿程（因 `T-201` 已释放槽位，可直接 `queue` 投递），同事务置 `followAppliedAt = now` 承接上下文。
- **用户原话未明说是否停掉**（`T-201` 仍在 `working`，用户只发「要不鉴权改成 JWT 方案吧」）：
  - Gate 对照 `T-201` 当前为 `working`，返回 `reject(code='need_user_confirm')` 请用户拍板：「`T-201`（鉴权重构）阿程正在跑，是要**直接停掉老单改做 JWT**，还是**在当前回合用 `steer` 追加调整**，还是**等这轮跑完再改**？」

---

## 4. 核心机制细节与不变量

### 4.1 为什么 `blocked` 老单收口一律转 `cancelled(superseded_by_follow)` 而非 `done`？
1. **`done` 唯一纯度**：`done` 严格只代表「真正通过验收交付」；伪造 `done` 会误唤醒下游 `dependsOn` 顶着半成品开跑、也会误触发 `autoArchive='on_done'` 销毁可能还需参考现场的会话；
2. **产出不丢**：`T-201` 在卡住前已做完的代码/调研结论依然完整留在 `T-201.resolution` 与会话记录里，通过 `followsContext` 现采交给 `T-204`；
3. **防止复活**：`T-201` 被 `T-204`（`followAppliedAt != null`）指向后，虽然 `cancelled` 属软终态，但 `reopen` 护栏会确定性拒绝复活已被 Follow 替代的 `T-201`，避免历史分叉。

### 4.2 建单期 / 排队期 / 投递失败期的「零提前副作用」
- 因为执行期 Follow 与老单收口严格绑定在 **「`driver.dispatch` 同步成功 → 同事务写 `dispatched` + `followAppliedAt = now`」** 这一刻：
  - 若 `T-204` 因业务 `dependsOn` 还在等别的前置单 → `followAppliedAt = null`，老单保持原态；
  - 若 `T-204` 因目标执行者 `E` 正在跑另一张 Ria 单而记 `executorId = E` 留在 `open` 排队 → `followAppliedAt = null`，老单保持原态；
  - 若 `T-204` 派发时 `driver.dispatch` 同步硬拒直接 `open → failed` → `followAppliedAt = null`，老单保持原态；
  - 若 `T-204` 在开跑前被用户取消 → 直接 `open → cancelled`，老单保持原态，**零回滚代码**。

### 4.3 `blocked` 原单恢复（`actions.update`）的精确规则
- 适用全部 `blocked` 原因：
  - `need_user_clarification` / 执行者反问 / `turn_aborted` / `verdict_unavailable` / 环境故障：用户补充说明放进 `reason`（注入新一轮 `TaskBrief.notes`），或经 `patch` 微调 `goal / acceptance / executorHint`，工单 `blocked → open` 立即重派（默认优先复用原存活 Executor，除非 `patch.executorHint` 明确要求换人或原会话已归档）；
  - `choose_executor`：用户选定执行者放进 `patch.executorHint`，工单 `blocked → open` 并直派；
  - `dependency_failed` / `dependency_cancelled`：用户通过 `patch.dependsHint` 解除依赖（`[]`）或改挂到新上游（可引用同批 `create[].tempId`），满足新依赖后回到 `open`（若全 `done` 立即唤醒）；
  - `executor_interrupted`（同执行者前单运行中异常中断）：用户确认继续原执行者（仅传 `action: 'update'` 无 `patch`）或通过 `patch.executorHint` 改派其他执行者，工单 `blocked → open` 立即恢复。
- **不与 `reopen` 重叠**：`update` 面向 `open / blocked`（非终态），`reopen` 仅面向无已生效 Follower 的 `failed / cancelled`（软终态）。

### 4.4 跨执行者接棒的现场承接与并发安全
- `blocked` 与 `failed` 老单均**绝不占用任何活跃 Turn**，因此跨执行者 Follow 不存在双会话同时跑同一张旧单的竞争；
- 锁外现采 `followsContext` 时：
  - **同执行者接棒**：仅注入精简 `ticketId / status / goal / blockerReason / summary`（会话已有原始上下文）；
  - **跨执行者接棒**：注入完整 `goal / status / blockerReason / resolution.summary` + `driver.readTranscript(oldExecutorId)` 裁剪末轮回复 + 同 Topic 沿已生效 `follows` 最多 3 跳祖先摘要；若老单为 `write` 任务且新老执行者不同，在 `TaskBrief` 显式附加提示：「前置工单 `T-xxx` 在其他会话中因卡点/失败中止，动手前请先用 `git status / git diff` 检查工作区可能残留的未提交改动，按需复用或清理」。

---

## 5. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. `blocked` 老单是在等用户回答具体问题，Chat 误开 Follow 新单** | Gate 对照 `RecentUserBuffer` 与老单 `blockerReason` 返回 `reject(code='invalid_intent')`，要求改为 `actions.update` 原地恢复原单，避免误杀老单与断开下游 |
| **2. `T-201(blocked)` 上先后被建了两张待跑的 Follow 单（如分叉探索方案 A / 方案 B）** | 两张单建单期均记 `follows=['T-201'], followAppliedAt=null`；先投递成功的那张同事务把 `T-201` 收口为 `cancelled(superseded_by_follow)` 并标已阅；第二张投递时见 `T-201` 已是 `cancelled`（非 `blocked`），幂等置 `followAppliedAt=now` 并照常采纳 `T-201` 上下文，两分支各自独立待阅 |
| **3. 同一批对 `T-201(blocked)` 建 Follow 新单 `T-204`，且 `T-204` 投递给阿程时阿程正忙（跑着另一张 Ria 单）** | `T-204` 记 `executorId=sess_cheng` 稳态留 `open`（`followAppliedAt=null`）；**`T-201` 暂保持 `blocked` 不提前收口**，待阿程空出、`T-204` 真正投递成功那一刻再原子收口 `T-201` |
| **4. Follow 新单 `T-204` 投递同步硬拒失败，或开跑前被用户取消** | `T-204` 落 `failed` 或 `cancelled`，因 `followAppliedAt` 始终为 `null`，**`T-201`（`blocked` 或 `failed`）原封不动、未标已阅、保留恢复/`reopen` 能力** |
| **5. `T-301(failed)` 已被 Follow 新单 `T-303` 投递执行后，用户又要求 `reopen(T-301)`** | 触发硬护栏：`exists(X => X.followAppliedAt != null && X.follows.includes('T-301'))` → Gate 返回 `reject(code='invalid_intent')` 拒绝复活，提示改对 `T-303` 操作或新开 Follow |
| **6. `T-201` 是 `failed`（有已 `blocked(dependency_failed)` 的直接下游 `T-302`），用户选了 `reopen(T-201)`** | `T-201` 回到 `open` 的同事务内，检查所有因 `T-201` 而 `blocked(dependency_failed)` 的直接下游：若已无其他 `failed/cancelled` 直接依赖，自动退回 `open`（零手动解锁） |
| **7. `T-201(blocked)` 收口转 `cancelled` 时，其 `sess_cheng` 之前还排着一张无关的 `T_other`（因 `turn_aborted` 处于 `blocked(executor_interrupted)`）** | `T-204` 正常派发给 `sess_cheng`；`T_other` 仍保持 `blocked(executor_interrupted)` 等待用户明确决定（恢复、取消或改派他人），绝不擅自唤醒 |
| **8. `T-201` 仍在 `working` 时用户发「改用 JWT 鉴权吧」（未明说是否停掉老单）** | 执行期 Follow 永不静默中止 `working` 老单；Gate 返回 `reject(code='need_user_confirm')` 请用户确认：中止改做 / `steer` 调整 / 等跑完再改 |
| **9. 跨 Topic 建 Follow（老单卡住后演化成全新大需求，Phase A 判新开 Topic `TP-05`）** | `T-204` 归入 `TP-05` 且保留跨 Topic `follows=['T-201']`；投递成功时同样原子把 `TP-02` 里的 `T-201` 收口为 `cancelled(superseded_by_follow)` 并置 `reviewedBy='auto_thread'`，看板在 `T-204` 顶部显示 `↳ 承接自 [TP-02 / T-201]` |
| **10. `T-201` 处于 `blocked` 期间，用户其实已直连原生会话把 `T-201` 跑通触发事后归因转为 `done`，而同一瞬间用户在 Chat 提了 Follow 新单** | Resolve 阶段重读最新 `T-201.status === 'done'`：若用户原话基于「以为它卡住了换方案」→ Gate 及时发现已 `done` 并 `reject(code='need_user_confirm')` 告知最新结果；若用户在派发前瞬间才刚变 `done` → `T-204` 仅对 `blocked` 老单做收口，对已 `done` 的 `T-201` 绝不改状态（`done` 严格不可变），仅正常置已阅并现采最新 `done` 结论 |
| **11. `T-201(blocked)` 残留过期的 `continued` 带超时提问，被 `T-204` Follow 收口** | 同事务收口 `T-201 → cancelled(superseded_by_follow)` 时一并核销 `T-201` 遗留的 `continued` 待答记录，避免看板/Chat 残存死问答卡片 |

---

## 6. 待后续统一回写 `docs/architecture.md` 的增量变更备忘

1. **明确 `blocked` / `failed` 老单后的四象限动作边界（全收敛于 `ria_chat_tickets`）**：
   - `blocked` 补充回答/选人/解除依赖/确认继续 → `actions.update` 原地 `blocked → open`；
   - `blocked` 换方案/改目标 → `create + followsHint`（执行期原子收口 `blocked → cancelled(superseded_by_follow)`，绝不伪造 `done`）；
   - `failed`（无已生效 Follower）原目标重试 → `actions.reopen`（原 `blocked(dependency_failed)` 直接下游自动退回 `open`）；
   - `failed` 换方案 → `create + followsHint`（老单保持 `failed` 不变、置 `reviewedBy='auto_thread'`、永久关闭 `reopen`）；
   - Gate 独立校验防误判（如把补充回答误建 Follow 新单）。
2. **执行期 Follow 绝不静默中止 `working` 老单**：老单仍在 `working` 时，需用户明示取消并通过双桶 `actions:[cancel] + create:[follow]` 显式顺序执行；原话模糊时 Gate 返回 `need_user_confirm`。
3. **跨执行者 Follow 异常老单的残留现场提示**：当 `write` 任务的前置异常老单（`blocked / failed`）与新单执行者不同时，锁外 `followsContext` 除注入摘要与裁剪末轮回复外，额外提示新执行者先以 `git status / git diff` 核查工作区可能残留的未提交改动。
4. **收口 `blocked` 老单时清理可能残留的 `continued` 后台待答项**（与简化后「审批/阻塞提问留驻 `working`、`blocked` 必不占活跃 Turn」的状态机完全一致）。
5. **合并调试工具**：原 `ria_chat_debug` 与 `ria_chat_grant` 合并为单一 `ria_chat_debug`（仅限用户显式触发，受开关、显式确认与审计门禁保护）。
