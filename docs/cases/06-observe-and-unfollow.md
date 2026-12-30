# 案例 06：仅关注 / 取关工作区与会话（直接 `unfollow`，绝不影响已派单）

> **典型用户原话**：
> - **关注单个会话**：「关注“阿测”会话」（或「关注一下「前端样式排查」会话，别给它自动派活」）
> - **关注整个工作区**：「关注 sandbox-test 工作区」
> - **接管降级为关注**：「把阿程改成只关注，先别给他自动派活了」
> - **取关单个会话 / 整个工作区**：「取关 sandbox-test 工作区」 / 「不用再关注“阿测”了」
> - **复合纳管指令**：「把阿程降为只关注，顺便取关 sandbox-test 工作区」
>
> **状态**：已定稿（与 [architecture.md](../architecture.md) 同步）
> **涉及要点**：完全复用案例 01 的 `ria_chat_scope({ ops, chatContext? })` 先展开到具体 Session 再过二元 Gate、`observe` 与 `dispatch` 的精确能力矩阵（旁听回传 + 仅听落盘 `input_committed(origin='human')` 含原生中途 `steer` 与 `isClaimed(T)` 归属 + `observedSlot` 实时 `origin='observed'` 建单 + 审批/问答桥接且受单一全局开关 `settings.observeAutoApprove` 门控 + 允许用户显式直派单与显式 `forward` + 触发工作区 Lazy 摸底、永不参与自动派活）、**所有取关一律直接 `unfollow`（含 `dispatch` 直接取关与 `dispatch → observe` 降级），且所有在途工单统一处理、零例外不分叉**（已派 `running / open` 单、已建 `origin='observed'` 旁听单及工作区只读摸底单 `T_onb` 均继续监听直至自然跑完结算交付，无需解绑、不切 `blocked`、不逼用户杀单；**延长监听期间由纯谓词 `isTicketOwningCurrentTurn(E)` 精确界定归属，与已有工单无关的消息、回复与审批均不再转发**，全部在途工单终结后再彻底摘除监听）、`unfollow` 严格无侵入退出（绝不归档/修改/中止用户原生 DSH 会话、无在途工单时审批槽 `passthrough_to_native` 静默交还原生 UI、保留工作区认知与历史审计）、以及未纳管/已取关会话对宿主 waterfall 的零干扰透传。

---

## 1. 前置现场（Mock 环境）

承接案例 01–05 的现场状态：

| 工作区 | `WorkspaceLocator = (driverId, cwd)` | 会话 ID（`executorId`） | 标题 | `driverId` | 当前 `mode` | 当前任务状态 |
|---|---|---|---|---|---|---|
| `ticket-system` | `('dsh', '/home/dev/proj/ticket-system')` | `sess_cheng` | 阿程 | `'dsh'` | `'dispatch'` | 正在跑 `T-204(running, isClaimed=true)`，且名下另排着 1 张 `T-205(open, executorId='sess_cheng')` |
| `ticket-system` | `('dsh', '/home/dev/proj/ticket-system')` | `sess_ce` | 阿测 | `'dsh'` | `'dispatch'` | 空闲 |
| `sandbox-test` | `('dsh', '/home/dev/proj/sandbox-test')` | `sess_tmp` | 临时压测 | `'dsh'` | `'observe'` | 空闲（派生 `workspaceProfileStatus='ready'`） |
| `web-ui` | `('dsh', '/home/dev/proj/web-ui')` | `sess_ui` | 前端样式排查 | `'dsh'` | *(未纳管)* | 宿主已存在且未归档的标准 DSH 会话 |
| `ticket-system` | `('acp:opencode', '/home/dev/proj/ticket-system')` | `acp:opencode:ses_1` | OpenCode-重构 | `'acp:opencode'` | `'dispatch'` | 空闲（与本机 `'dsh'` 按 `(driverId, cwd)` 严格隔离） |

---

## 2. `dispatch` / `observe` / 未纳管（已取关）三态能力矩阵

清晰划分三种纳管状态在全系统内的所有行为边界，杜绝灰色地带：

| 能力维度 | `mode = 'dispatch'`（接管） | `mode = 'observe'`（仅关注） | 未纳管 / 已取关 |
|---|---|---|---|
| **Phase B 自动派活** | ✅ 参与候选池 | ❌ 永不参与 | ❌ 不可见 |
| **用户显式点名派工单**（`ria_chat_tickets`） | ✅ 直接派发 | ✅ **允许直接派发**（不自动升级为 `dispatch`，仍保持 `observe`）；但硬 Gate 要求本轮人类原话或可信选项回答明确表达派单/执行任务，**仅转发、询问或讨论不构成派单授权**（`reject(need_user_confirm)`）；转发指令前缀（转发/转给/传话/发给，以及“转<对象>：”简写）之后的正文业务动词不算授权，只看前缀前是否有明确派单指令 | ✅ **唯一命中未归档普通会话时自动轻量登记为 `observe` 后直接派发**（不升 `dispatch`、不触发摸底；同样需本轮人类明示派单授权；找不到/重名/已归档/跨仓才 `reject(need_user_confirm)`） |
| **原文直转**（`ria_chat_forward`） | ✅ 允许 | ✅ 允许（不自动升级） | ✅ 唯一命中时自动轻量登记为 `observe` 后转发（案例 05） |
| **用户在原生会话直发任务 / 中途 `steer`** | ✅ 仅监听模型领取落盘 `input_committed(origin='human')`（零 QueueDock 撤回噪音）：`observedSlot` 实时建 `origin='observed'` 单或原地续跑 `blocked` 老单（走 Ticket 通知）；**未建单的用户原生直发 / 分类窗暂存 `deferredEvents[E]` 排空补推的同回合追加 `steer` / `running` 期插话**即时经 **`session_user_message`** 通知 Chat（仅在 `isClaimed(T) && !activeVerdicts.has(T)` 时附 `runningTicketId`，均进入 `activeTurnWakeTicketIds` 供 `settings.contextAssist === true` 时经双层门控按需 `ifBusyOnly` 补充；`TurnVerdict` 按 `[claimedSeq, endSeq]` 最新修正意图结算）；执行者回复走 Ticket 或 `session_reply` | ✅ **完全一致**（建单/续跑走 Ticket 通知，未建单直发与中途 `steer` 走 `session_user_message`，同样覆盖 `settings.contextAssist` 双层门控，回复走 Ticket 或 `session_reply`） | ❌ 零监听、零建单、零通知 |
| **审批 / 问答多端桥接**（`LiveDecisionSlot`） | ✅ 接管桥接（统一 `LiveDecisionSlot(state='assessing')`：工具审批走 `assessApprovalRisk` 自动代批 + 提问 `intent='question'` 走 `assessQuestion` 纯参考资料静默答复 + 多端竞速） | ✅ **接管桥接（会话事件一视同仁）**：工具审批默认不代批，受单一全局开关 `settings.observeAutoApprove` 控制（默认 `false`，跳过自动代批直入 `ask_human`，不做单会话独立开关；开启后对全部 `observe` 会话统一启用低风险代批）；**但 `assessQuestion` 纯粹索取允许范围内只读参考资料目录条目的静默答复零副作用、不受 `settings.observeAutoApprove` 限制**（详见 [案例 08](08-approvals-and-questions.md)） | ❌ **无在途工单时 `isBridgeActive`（即 `bridge.isManaged`）返回 `false`，waterfall 瞬间透传 `next()`，零干预（有在途工单时保持桥接直至完结；延长监听期由 `isTicketOwningCurrentTurn(E)` 判定，非当前工单拥有回合直接 `passthrough_to_native` 透传 `next()`）** |
| **Lazy 增量摸底**（`ensureWorkspaceRecon`） | ✅ 仅新工作区/未画像会话/显式 `forceRecon` 时由 `ria_chat_scope` 触发 | ✅ 同上（已画像会话的 `observe` / `takeover` 等纯模式变更不触发摸底；直派单与 `forward` 顺手轻量 `observe` 均不触发） | ❌ 不摸底 |

---

## 3. 三类核心场景端到端流程

### 3.1 关注会话 / 工作区（「关注“前端样式排查”会话」 / 「关注 sandbox-test 工作区」）

```text
用户发话：「关注“前端样式排查”会话」
  │
  ├─ [Step 1] Chat 一步提交声明式 Intent（复用案例 01 的 ria_chat_scope）
  │    · ria_chat_scope({
  │        ops: [{ action: 'observe', targetType: 'sessions', targets: ['前端样式排查'] }]
  │      })
  │
  ├─ [Step 2] 预解析展开 + Gate 二元裁决（对库 0 写入）
  │    · 经宿主会话列表按 title 精确/别名匹配 → 唯一命中 sess_ui (cwd='/home/dev/proj/web-ui')
  │      （若未命中/重名/已归档/内部角色会话 → reject(code='need_user_confirm' | 'invalid_intent')）
  │    · 算净变更生成精确到 session 的 ResolvedScopePlan：
  │        web-ui (/home/dev/proj/web-ui): sess_ui (unmanaged → observe)
  │    · Gate 对照 RecentUserBuffer + chatContext 审核 → approve(resolvedPlan)
  │
  ├─ [Step 3] Runtime 原子登记 + 挂接无侵入监听 + Lazy 摸底
  │    · 在 state.sqlite 登记 workspace(web-ui) 与 executor(sess_ui, mode='observe', profiledAt=null)
  │    · 挂接 DshSessionDriver 事件、审批与问答监听（零改动目标会话系统提示/工具/上下文）
  │    · 调用 ensureWorkspaceRecon({ locator: { driverId: 'dsh', cwd: '/home/dev/proj/web-ui' }, sessionIds: ['sess_ui'] })
  │      （若该工作区已摸底新鲜且仅新增 sess_ui → 自动走 sessions_only 增量摸底；否则走 full 摸底）
  │
  └─ [Step 4] Chat 秒级回复用户（全局开关关闭时顺带询问一次是否开启全局关注代批）
       · 「已开始仅关注「前端样式排查」（web-ui）：后续它的进展、结果和审批/提问我都会同步给你，不会自动给它派活。后台已启动所在工作区的只读摸底，完成后发简报。
           另外，当前仅关注会话默认不自动代批；如果你希望所有仅关注会话遇到低风险工具审批时都由我自动代批，直接告诉我开启即可。」
       · 若用户后续回复「开启 / 低风险直接帮我批」：
           - Chat 调 `ria_chat_scope({ ops: [{ action: 'set_observe_auto_approve', enabled: true }] })` 开启单一全局开关 `settings.observeAutoApprove = true`（不做单会话独立开关）；
           - 开启前始终保持默认保守策略（不自动代批，直接进 `LiveDecisionSlot` 同步弹出原生 UI + 推送 Chat/微信）。
```

---

### 3.2 接管降级为关注（「把阿程改成只关注，先别给他自动派活了」）

假设此时 `sess_cheng`（阿程）正运行 `T-204(running)`，且 SQLite 里还有 1 张排在阿程名下的 `T-205(open, executorId='sess_cheng')`：

```text
用户发话：「把阿程改成只关注，先别给他自动派活了」
  │
  ├─ [Step 1] Chat 提交 ria_chat_scope({ ops: [{ action: 'observe', targetType: 'sessions', targets: ['阿程'] }] })
  │
  ├─ [Step 2] Resolve 展开 + Gate 审核
  │    · 唯一命中 sess_cheng (dispatch → observe)
  │    · 核心原则：绝不影响已派单（T-204 与已排队的 T-205 均不受打扰、照常跑完结算）
  │    · Gate 对照原话确认无歧义 → approve(resolvedPlan)
  │
  ├─ [Step 3] Runtime 同步事务落地（withExecutorLock + 同步乐观事务，零 LLM）
  │    · withExecutorLock('sess_cheng') + RiaStorage.transaction()：
  │        1. sess_cheng.mode: 'dispatch' → 'observe'（不再参与后续 Phase B 自动派活，仍允许用户显式直派与观察回传）
  │        2. T-204(running) 与已排队 T-205(open, executorId='sess_cheng')：原封不动、照常排队跑完结算（善始善终！）
  │    · 不触发摸底（sess_cheng 已有 profiledAt 且工作区已画像 → scope 不调度 ensureWorkspaceRecon，HEAD 漂移也不影响纯模式变更）
  │
  └─ [Step 4] Chat 回复用户（标准工单通知协同）
       · 「已将阿程改为仅关注（后续不再自动派活）。已在跑的 T-204 和已排队的 T-205 不受影响，都会继续跑完并向你汇报；如需改派或暂停随时告诉我。」
```

---

### 3.3 取关工作区 / 会话（「取关 sandbox-test 工作区」 / 「不用再关注阿程了」）

#### 情形 A：目标会话无活跃 Ria 工单（如主示例「取关 sandbox-test 工作区」）

```text
用户发话：「取关 sandbox-test 工作区」
  │
  ├─ [Step 1] Chat 提交 ria_chat_scope({
  │      ops: [{ action: 'unfollow', targetType: 'workspaces', targets: ['sandbox-test'] }]
  │    })
  │
  ├─ [Step 2] Resolve 展开 + 影响面检查 + Gate 审核
  │    · 命中工作区 ('dsh', '/home/dev/proj/sandbox-test') 下全部已纳管会话：[sess_tmp]
  │    · 检查是否存在活跃 Ria 工单（open / running）：无
  │    · Gate 审核通过 → approve(resolvedPlan)
  │
  ├─ [Step 3] Runtime 无侵入退出（严守「不碰用户原生会话」铁律）
  │    · 同步事务 + 内存槽清理：
  │        1. 将 sess_tmp 标记为 mode='unfollowed'，**绝不归档/不修改/不中止原生 DSH 会话**；
  │        2. 若该工作区存在正在运行的摸底工单 activeProfileTicketId → **无需中止**，让其自然跑完沉淀工作区 overview（写回前跳过已取关会话绝不复活；因工作区已无在管会话则静默落盘不发简报）并由内部 inspector=true 终态回收机制自动归档一次性 Inspector 会话；
  │        3. 保留 sandbox-test 的历史工单、Topic、工作区 overview 与 cognitions 长期记忆（不删库、不丢审计）；
  │        4. 递增 `observedSlot.epoch`、调用 `abort()` 并清除该会话内存槽（防晚归分类建幽灵单）；
  │    · 若远程驱动已实现 syncManagedExecutors，同步下发最新受管白名单；若此刻恰有挂起审批/问答的 LiveDecisionSlot：
  │        → 撤回 Chat/看板卡片、退出 Ria 侧等待，**返回 `'passthrough_to_native'` 放行原生 UI 继续处理（绝不误拒！）**；
  │
  └─ [Step 4] Chat 秒级回复用户
       · 「已取关 sandbox-test 工作区及其会话（临时压测）。原生会话本身未受任何改动，历史工单与项目记忆已保留，之后随时可以重新接管或关注。」
```

#### 情形 B：待取关会话上已有在途工单（`running` 或已排队 `open`，所有在途工单统一处理不分叉）

例如用户对正在跑 `T-204(running)` 且排着 `T-205(open, executorId='sess_cheng')` 的阿程直接说「取关阿程」（或是对正跑着已建 `origin='observed'` 旁听单的关注会话说「取关」）：
1. **一律直接 `unfollow`（不弹窗拦截、不废单、不中止）**：
   - Gate 核验用户原话无歧义后**直接 `approve`**，Runtime 在同步事务内立刻将 `sess_cheng.mode` 置为 `'unfollowed'`（立即置 `isEnrolled=false` 移出纳管池并清除尚未落单的内存 `observedSlot`：不再参与后续自动派活、不再新建旁听单、不再做无关事后归因）；
2. **所有在途工单统一延长监听到结束，无关消息不再转发**：
   - 已在途工单（无论普通派单还是已建 `origin='observed'` 旁听单，统一处理、此处不分叉）**完全不受影响**，保留极薄的延长监听继续跑完结算、唤醒下游并向用户汇报结果（严守「有始有终」；如用户确实想同时停掉在跑单，可随时另说一句走 `ria_chat_stop`）；
   - 延长监听期间 `isBridgeActive(sess_cheng)=true`、`isEnrolled(sess_cheng)=false`：**仅当纯谓词 `isTicketOwningCurrentTurn(E)`（`exists running T on E where isClaimed(T) && !activeVerdicts.has(T)`）成立时处理归属已有在途工单的事件与审批/问答；与已有工单无关的用户原生消息（`session_user_message`）、无关回复（`session_reply`）及非当前工单回合审批一律 `passthrough_to_native` 不再转发给 Chat**；
   - 一旦 `sess_cheng` 上最后一张在途工单结算终结，`isBridgeActive` 自动转 `false`，彻底摘除全部监听（此后对用户原生消息/审批零监听、`waterfall` 首行 O(1) `return next()` 零干扰；若为 `createdBy='ria'` 的 ACP 会话则此时仅对该单会话调 `session/close`，绝不关闭 `createdBy='user'` 历史会话，也不影响同 ACP 实例兄弟会话）；
   - Chat 秒级回复：「已取关阿程（后续不再纳管或自动派活，也不会转发与已有工单无关的消息）。在途的 `T-204` 和排队的 `T-205` 不受影响，会在跑完汇报结果后彻底断开连接。」

---

## 4. 核心机制细节与不变量

### 4.1 `observe` 会话的审批代批全局开关（不做单会话独立开关）
- **默认不代批（Fail-closed）**：`observe` 会话本质是用户亲自操作的原生会话，统一受**单一全局开关 `settings.observeAutoApprove`** 控制（默认 `false`），**不做单会话独立开关**（`executors` 表无 `observe_auto_approve` 列）。
- **用户开启/关闭全局开关**：Chat 可在首次 `observe` 或首次转发审批时询问一次；用户明确同意后（或直接说「以后关注会话的低风险审批都直接帮我代批」），Chat 调 `ria_chat_scope({ ops: [{ action: 'set_observe_auto_approve', enabled: true }] })`（或通过设置界面）将 `settings.observeAutoApprove` 置为 `true`，对全部 `observe` 会话统一生效，也可随时说「关闭关注会话自动代批」全局关闭；
- 开启全局开关后复用与 `dispatch` 相同的轻量 LLM 风险评估引擎（永远只批低风险 `allow_once`，中高风险或 LLM 不可用一律转 `ask_human` 走 `LiveDecisionSlot`；细节见案例 08）。

### 4.2 严守无侵入退出铁律（DSH vs ACP 差异）
- **标准 DSH 会话（`driverKindOf(driverId) === 'dsh'`）**：无论 `createdBy='user'` 还是 `createdBy='ria'`，`unfollow` **一律不归档、不发消息、不篡改任何会话配置**——用户打开原生 Web UI 时它跟没被 Ria 碰过一样完整存在。
- **外部 ACP 会话（`driverKindOf(driverId) === 'acp'`，不分本地/远程仅连接命令不同，会话级与传输级生命周期严格解耦）**：
  - **`createdBy === 'user'` 的 ACP 历史会话**：与标准 DSH 会话同等保护——仅摘除 Ria 监听、**绝不调 `session/close` 或 `session/delete`**；
  - **`createdBy === 'ria'` 的 ACP 会话**：`unfollow` 无在途工单时（若有则等最后一单跑完结算后），**仅对该单会话调 `session/close`**（绝不牵连同 ACP 实例的兄弟会话）；当该 ACP 驱动子进程活跃会话引用归零时，**事件驱动立即关闭子进程（严禁引入 idle 定时器）**。
- **审批/问答 `LiveDecisionSlot` 安全脱钩**：
  - 摘除监听时若该会话正有 `waiting_human` 的 `LiveDecisionSlot`，Ria **绝不向宿主返回 `reject`**，而是撤销 Chat/看板待批卡片，把控制权静默留给已打开的原生 UI `next()` 分支，直到用户在原生 UI 点击或宿主自然超时；
  - 对所有未纳管或已取关且无在途工单的 DSH 会话，`approval/request` 与 `user-questions/request` waterfall 在首行 O(1) 调用 `bridge.isManaged()`（即 `isBridgeActive`）返回 `false` 即直接 `return next()`，零性能与交互开销；处于延长监听期的已取关会话若 `!isTicketOwningCurrentTurn(E)`，同样直接 `passthrough_to_native` 透传，绝不转发无关消息（远程 DSH Relay 断网时本地缓存自动 Fail-open 透传 `next()`）。
- **ACP 实现现状（2026-12-30）**：
  - `unfollow` 只改 `mode`、摘除监听，不调用 `archive`；当前实现中 Ria 自建 ACP 会话在 `unfollow` 后自动 `session/close` 尚未接入。
  - `AcpDriver.archive` 仅对本次驱动进程内 `session/new` 创建的会话按 `permanent` 发 `session/close`/`session/delete`；经 `session/list` 发现的既有会话（含驱动重启后重新发现的会话）只做本地 `archived` 标记，**绝不 close/delete**。因此用户 ACP 历史会话的 unfollow / 归档 / 取关操作不会破坏原会话。
  - ACP 既有会话的 observe 是降级语义：可登记、attach、接收该连接上的 `session_info_update / current_mode_update / config_option_update`；但 ACP v1 不向外部客户端推送其他 opencode CLI/UI 的用户消息或 turn end，`session/load` 的历史回放不会被当作新的 `input_committed(origin='human')`，也不写入 live turn 转录。因此不能自动旁听外部用户回合、为既有 ACP 会话重放历史建 `origin='observed'` 工单；Ria 仍需通过 `takeover` 或显式派发来驱动该会话。

### 4.3 工作区级取关 vs 会话级取关的精确定义
- **`unfollow` 单个会话**：仅移出该会话；同工作区下其他已纳管会话照常运行，工作区本身保持纳管与画像可用。
- **`unfollow` 整个工作区**：展开到该工作区下（严格 `exact (driverId, cwd)`）**所有**当前已纳管会话（包括 `dispatch` 与 `observe`），一并移出；正在运行的 `onboard` 只读摸底单**无需中止**（让其自然跑完沉淀工作区 `overview` 并自动归档一次性 Inspector 会话，不复活已取关会话）；**保留工作区的 `overview` 与 `cognitions` 长期记忆条目**（不误删用户辛苦积累的认知）。
- **子目录边界一致**：与案例 01 完全一致，取关 `ticket-system`（`/home/dev/proj/ticket-system`）不会误取关子目录 `/home/dev/proj/ticket-system/web` 下的独立工作区会话（如有则在回复中提示）。

### 4.4 摸底防复活与重新纳管
- 取关期间若后台摸底单 `T_onb` 自然结算，`syncWorkspaceProfile` 写回前重检每个会话的当前纳管状态，已取关会话直接跳过绝不复活（案例 01 §5 #10），若该工作区此时已无在管会话则静默落盘 `overview` 不再发简报打扰 Chat；
- 历史 `done / failed / cancelled` 工单、Topic 与审计日志永久保留；
- 日后用户再次 `observe` 或 `takeover` 同一会话时，重新挂接监听（以宿主会话当前最新 `seq` 初始化 `lastObservedSeq`，不重放取关期间的旧历史以免误建一堆陈年 `origin='observed'` 工单！）；仅当工作区/会话尚未画像或显式 `forceRecon` 时才调用 `ensureWorkspaceRecon` 补画像。

---

## 5. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. 对已处于 `observe` 的会话再次发「关注 X」** | Net Diff 判定无变更，幂等成功并友好回复“已在仅关注列表中”（若工作区/会话尚未摸底可顺手补 `ensureWorkspaceRecon`） |
| **2. 对根本未纳管的会话/工作区发「取关 X」** | Net Diff 判定本来就未纳管，幂等回复“当前并未接管或关注该目标”，不报错不落脏日志 |
| **3. 复合命令「接管 ticket-system，但阿测只关注，且取关 sandbox-test」** | 单次 `ria_chat_scope({ ops: [...] })` 按序叠加算 Net Diff：阿程/阿文 → `dispatch`，阿测 → `observe`，临时压测 → `unfollow`；整批过一次 Gate 后逐工作区独立落地 |
| **4. 降级 `dispatch → observe` 时，该会话正在跑 `T-204(running)` 且后面排着 `T-205(open)`** | **均不受影响**：仅改 `mode='observe'` 停止后续自动派活，`T-204` 与已排队的 `T-205` 照常跑完结算（不解绑、不切 `blocked`） |
| **5. `unfollow` 时目标会话正有在途工单（无论已派 `running / open` 单还是已建 `origin='observed'` 旁听单）** | **一律直接 `unfollow`，所有在途工单统一处理不分叉**：立刻置 `isEnrolled=false` 移出纳管池并清除尚未落单的内存 `observedSlot`，同时保持 `isBridgeActive=true` 延长监听直至全部在途工单自然跑完结算交付，完结后自动彻底摘除监听；**延长监听期间由 `isTicketOwningCurrentTurn(E)` 精确界定归属，与已有工单无关的消息（`session_user_message`）、无关回复（`session_reply`）及非归属回合审批均不再转发**，也不新建旁听单或做事后归因 |
| **6. `unfollow` 时目标会话恰有挂起中的审批或 `ask_user_question`** | 撤销 Ria 侧 Chat/看板待批卡片，将 `LiveDecisionSlot` 静默交给原生 UI 分支继续等待，**绝不误向宿主返回 `reject`** |
| **7. `unfollow` 工作区时，该工作区的 `T_onb` 只读摸底单仍在跑** | **不中止 `T_onb`（零例外）**：让其自然跑完，结算后由 `syncWorkspaceProfile` 幂等沉淀工作区 `overview`（跳过已取关会话绝不复活；因工作区已无在管会话静默落盘不发简报）并由内部 `inspector=true` 终态回收机制自动归档一次性 Inspector 会话（若用户确实想立即停掉，可随时走 `ria_chat_stop`） |
| **8. `unfollow` 某会话后，用户在原生会话发新消息** | 因监听已彻底摘除，Ria 零响应、零建单、不拦截任何审批/问答 |
| **9. `unfollow` 某会话几天后重新 `observe` / `takeover`** | 重新挂接监听时以当前最新 `seq` 初始化 `lastObservedSeq`，**绝不回放取关期间的旧对话**去批量补建陈年 `origin='observed'` 工单 |
| **10. 取关后用户又对原绑定该会话的 `blocked` 老单点恢复或 `reopen` 软终态老单** | `update / reopen` 复用检查发现 `attempts.at(-1).executorId` 已不在纳管池（已取关）中 → 清除 `preferredExecutorId`（如有），回落 Phase B `resolveExecutor` P1..P6 选人（或 `ask`） |
| **11. 对内部角色会话（Chat / Inspector）发 `observe` 或 `unfollow`** | Gate 硬规则拦截 `reject(code='invalid_intent')`，内部会话不在纳管操作范围内 |
| **12. `observe` 会话触发工具审批，但全局开关 `settings.observeAutoApprove` 尚未开启** | 严格按默认保守策略处理：跳过轻量 LLM 自动代批，直接进 `LiveDecisionSlot` 同步原生 UI 与 Chat/微信，并在转发审批时顺带询问一次是否开启全局关注会话低风险代批 |
| **13. 已纳管会话被用户在原生 DSH UI 手动归档** | 实时带外 `meta_changed(archived=true)`（无 `seq`，不推进 `lastObservedSeq`）或启动/重连 `reconcileDriver` 探测到 `probe==='archived'` 时，**自动将其置为 `mode='unfollowed'`**（保留 `tags / posTags / negTags / overview / 历史工单`；若为瞬态 `unreachable` 绝不误退管） |
