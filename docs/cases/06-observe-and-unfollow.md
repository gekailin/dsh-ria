# 案例 06：仅关注 / 取关工作区与会话（含降级与在跑单保护）

> **典型用户原话**：
> - **关注单个会话**：「关注“阿测”会话」（或「关注一下「前端样式排查」会话，别给它自动派活」）
> - **关注整个工作区**：「关注 sandbox-test 工作区」
> - **接管降级为关注**：「把阿程改成只关注，先别给他自动派活了」
> - **取关单个会话 / 整个工作区**：「取关 sandbox-test 工作区」 / 「不用再关注“阿测”了」
> - **复合纳管指令**：「把阿程降为只关注，顺便取关 sandbox-test 工作区」
>
> **状态**：已对齐定稿（已统一回写至 [architecture.md](../architecture.md)）
> **涉及要点**：完全复用案例 01 的 `ria_chat_scope({ ops, chatContext? })` 先展开到具体 Session 再过二元 Gate、`observe` 与 `dispatch` 的精确能力矩阵（旁听回传 + `origin='observed'` 建单 + 审批/问答桥接且仅在用户明确授权后启用代批 + 允许显式 `forward` + 触发工作区 Lazy 摸底、严禁自动/显式派工单）、`dispatch → observe` 降级时对在跑单与 `open` 排队单的精准处理、`unfollow` 严格无侵入退出（绝不归档/修改/中止用户原生 DSH 会话、审批槽安全脱钩透传、保留工作区认知与历史审计）、在跑 Ria 工单遇到 `unfollow` 时的安全确认闭环、以及未纳管/已取关会话对宿主 waterfall 的零干扰透传。

---

## 1. 前置现场（Mock 环境）

承接案例 01–05 的现场状态：

| 工作区 | `canonicalCwd` | 会话 ID | 标题 | `driver` | 当前 `mode` | 当前任务状态 |
|---|---|---|---|---|---|---|
| `ticket-system` | `/home/dev/proj/ticket-system` | `sess_cheng` | 阿程 | `dsh` | `dispatch` | 正在跑 `T-204(working)`，且名下另排着 1 张 `T-205(open, executorId='sess_cheng')` |
| `ticket-system` | `/home/dev/proj/ticket-system` | `sess_ce` | 阿测 | `dsh` | `dispatch` | 空闲 |
| `sandbox-test` | `/home/dev/proj/sandbox-test` | `sess_tmp` | 临时压测 | `dsh` | `observe` | 空闲（工作区摸底已 `ready`） |
| `web-ui` | `/home/dev/proj/web-ui` | `sess_ui` | 前端样式排查 | `dsh` | *(未纳管)* | 宿主已存在且未归档的标准 DSH 会话 |
| `ticket-system` | `/home/dev/proj/ticket-system` | `acp_opencode_1` | OpenCode-重构 | `acp` | `dispatch` | 空闲（由 Ria 托管子进程） |

---

## 2. `dispatch` / `observe` / 未纳管（已取关）三态能力矩阵

清晰划分三种纳管状态在全系统内的所有行为边界，杜绝灰色地带：

| 能力维度 | `mode = 'dispatch'`（接管） | `mode = 'observe'`（仅关注） | 未纳管 / 已取关 |
|---|---|---|---|
| **Phase B 自动派活** | ✅ 参与候选池 | ❌ 永不参与 | ❌ 不可见 |
| **用户显式点名派工单**（`ria_chat_tickets`） | ✅ 直接派发 | ❌ Gate `reject(code='need_user_confirm')` 问是否升级为 `dispatch` | ❌ Gate `reject(code='need_user_confirm')` 问是否先接管 |
| **原文直转**（`ria_chat_forward`） | ✅ 允许 | ✅ 允许（不自动升级） | ✅ 唯一命中时自动轻量登记为 `observe` 后转发（案例 05） |
| **用户在原生会话直发任务** | ✅ `observedPending` 实时建 `origin='observed'` 单 + `turn_end` 汇报 | ✅ **完全一致**（实时建 `origin='observed'` 单 + 短问答 `turn_end` 摘要回传） | ❌ 零监听、零建单 |
| **审批 / 问答多端桥接**（`LiveDecisionSlot`） | ✅ 接管桥接（轻量 LLM 风险评估自动代批 + 多端竞速） | ✅ **接管桥接（默认不代批，先问用户是否授权代批）**：默认跳过自动代批直入 `LiveDecisionSlot`；若该会话尚未明确代批意向，Chat 在 `observe` 回复或首次审批时主动询问用户，**用户明确同意后写入 `observeAutoApprove = true`（会话级或经长期记忆全局约定）方启用轻量 LLM 低风险代批** | ❌ **waterfall 瞬间透传 `next()`，零干预** |
| **Lazy 增量摸底**（`ensureWorkspaceRecon`） | ✅ `ria_chat_scope` 触发 | ✅ `ria_chat_scope` 触发（即使仅 `observe` 单个会话也触发其所在工作区的 Lazy 摸底；`forward` 顺手轻量 `observe` 不触发） | ❌ 不摸底 |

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
  │    · 调用 ensureWorkspaceRecon({ cwd: '/home/dev/proj/web-ui', sessionIds: ['sess_ui'] })
  │      （若该工作区已摸底新鲜且仅新增 sess_ui → 自动走 sessions_only 增量摸底；否则走 full 摸底）
  │
  └─ [Step 4] Chat 秒级回复用户（顺带向用户确认代批授权）
       · 「已开始仅关注「前端样式排查」（web-ui）：后续它的进展、结果和审批/提问我都会同步给你，不会自动给它派活。后台已启动所在工作区的只读摸底，完成后发简报。
           另外，这个仅关注会话上如果遇到低风险工具审批，要我像接管会话一样按低风险规则自动帮你代批，还是每次都原样转给你确认？」
       · 若用户后续回复「可以代批 / 低风险直接帮我批」：
           - 仅针对该会话 → Chat 调 `ria_chat_scope`（或在原话表态是长期偏好时调 `ria_chat_memory`）记录授权（`observeAutoApprove = true`）；
           - 授权前始终保持默认保守策略（不自动代批，直接进 `LiveDecisionSlot` 同步弹出原生 UI + 推送 Chat/微信）。
```

---

### 3.2 接管降级为关注（「把阿程改成只关注，先别给他自动派活了」）

假设此时 `sess_cheng`（阿程）正运行 `T-204(working)`，且 SQLite 里还有 1 张排在阿程名下的 `T-205(open, executorId='sess_cheng')`：

```text
用户发话：「把阿程改成只关注，先别给他自动派活了」
  │
  ├─ [Step 1] Chat 提交 ria_chat_scope({ ops: [{ action: 'observe', targetType: 'sessions', targets: ['阿程'] }] })
  │
  ├─ [Step 2] Resolve 展开 + Gate 审核
  │    · 唯一命中 sess_cheng (dispatch → observe)
  │    · 同时扫描出影响面附在 ResolvedScopePlan 中：
  │        - activeTicket: T-204 (working)   → 不中断，允许其自然跑完结算
  │        - queuedOpen:   [T-205]           → 将解绑 executorId 并转 blocked(executor_mode_changed)
  │    · Gate 对照原话确认无歧义 → approve(resolvedPlan)
  │
  ├─ [Step 3] Runtime 同步事务落地（毫秒级双锁，零 LLM）
  │    · withExecutorLock('sess_cheng') + RiaStorage.transaction()：
  │        1. sess_cheng.mode: 'dispatch' → 'observe'（继续保留事件/审批监听，不断线！）
  │        2. T-204(working)：保持原状继续追踪直至 TurnVerdict 正常结算（善始善终）
  │        3. T-205(open, executorId='sess_cheng')：清空 executorId=null，
  │           转 blocked(waitingOn='user', blockerReason='executor_mode_changed')
  │           （绝不偷偷改派给别人，也不让它死等一个已降级为 observe 的执行者）
  │    · 不重复跑摸底（sess_cheng 已有 profiledAt 且工作区新鲜 → ensureWorkspaceRecon 判定 skip）
  │
  └─ [Step 4] Chat 回复用户（标准工单通知协同）
       · 「已将阿程改为仅关注（不再自动派活）。
           - 正在跑的 T-204 会继续跟完并向你汇报结果；
           - 原先排在阿程名下尚未开跑的 T-205 已暂停为待决定，要改派给其他人、取消，还是等会再处理？」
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
  │    · 命中工作区 sandbox-test 下全部已纳管会话：[sess_tmp]
  │    · 检查是否存在活跃 Ria 工单（dispatched / working）：无
  │    · Gate 审核通过 → approve(resolvedPlan)
  │
  ├─ [Step 3] Runtime 无侵入退出（严守「不碰用户原生会话」铁律）
  │    · 同步事务：
  │        1. 将 sess_tmp 从纳管表移出（或标记 unfollowed），**绝不归档/不修改/不中止原生 DSH 会话**；
  │        2. 若该工作区存在尚未完结的摸底工单 activeProfileTicketId → 同步调用 cancel 取消并自动归档一次性 Inspector 会话；
  │        3. 保留 sandbox-test 的历史工单、Topic、工作区 overview 与长期记忆（不删库、不丢审计）；
  │        4. 取消该会话上的 `observedPending` 内存槽；
  │    · 摘除 DshSessionDriver 对 sess_tmp 的监听；若此刻恰有挂起审批/问答的 LiveDecisionSlot：
  │        → 撤回 Chat/看板卡片、退出 Ria 侧等待，**直接放行原生 UI 继续处理（绝不误拒！）**；
  │
  └─ [Step 4] Chat 秒级回复用户
       · 「已取关 sandbox-test 工作区及其会话（临时压测）。原生会话本身未受任何改动，历史工单与项目记忆已保留，之后随时可以重新接管或关注。」
```

#### 情形 B：待取关会话上正有活跃 Ria 工单（`dispatched / working`）

例如用户对正在跑 `T-204(working)` 的阿程说「取关阿程」：
1. **默认先确认，不静默丢单（`reject(code='need_user_confirm')`）**：
   - Resolve 阶段检测到 `sess_cheng` 正绑定活跃 Ria 工单 `T-204(working)`（且未在用户原话中明说“立刻强行取关/不要管在跑的单”）；
   - Gate 返回 `reject(code='need_user_confirm')`，由 Chat 清晰告知：「阿程当前正在执行工单 `T-204`，请确认：
     1. **立刻取关**：阿汐停止追踪并把 `T-204` 收口为已取消（原会话本身仍在正常运行，不会中止它）；
     2. **中止并取关**：先停掉 `T-204` 当前回合再取关；
     3. **暂不取关**：等 `T-204` 跑完汇报后再取关。」
2. **用户确认「立刻取关」后落地**：
   - `T-204` 收口为 `cancelled(reason='executor_unfollowed', reviewedBy='user')`（**不向原生会话发 `cancel`，避免破坏用户想自己接手的运行中回合**）；
   - `T-204` 的直接 `dependsOn` 下游按标准规则转 `blocked(dependency_cancelled)`；
   - `sess_cheng` 名下其他 `open` 排队单（如 `T-205`）解绑 `executorId=null` 并转 `blocked(waitingOn='user', reason='executor_unfollowed')`；
   - `sess_cheng` 名下既有 `blocked` 老单清空 `executorId`（或标原执行者已取关），保留 `blocked` 历史与结论，后续用户恢复/Follow 时自动重走 Phase B 选人；
   - 摘除监听、释放 `LiveDecisionSlot` 交还原生 UI，彻底脱钩。

---

## 4. 核心机制细节与不变量

### 4.1 `observe` 会话的审批代批授权机制
- **默认不代批（Fail-closed）**：`observe` 会话本质是用户亲自操作的原生会话，新建或降级进入 `observe` 时默认 `observeAutoApprove = false`（除非存在用户已批准的全局长期记忆规则明确授权“所有关注会话均允许低风险自动代批”）。
- **经用户同意后才开代批**：Chat 在确认开始 `observe` 或首次转发该会话审批时询问用户；用户明确同意后：
  - 单会话授权：记录在 `executors.observe_auto_approve = 1`（经 `ria_chat_scope` Gate 核验用户原话落地，也可随时「别再替它代批了」关闭）；
  - 全局授权：用户若说「以后所有关注会话的低风险审批都直接帮我代批」，写入长期记忆规则（案例 07），对全部 `observe` 会话生效；
- 开启代批后复用与 `dispatch` 相同的轻量 LLM 风险评估引擎（永远只批低风险 `allow_once`，中高风险或 LLM 不可用一律转 `ask_human` 走 `LiveDecisionSlot`；细节见案例 08）。

### 4.2 严守无侵入退出铁律（DSH vs ACP 差异）
- **标准 DSH 会话（`driver='dsh'`）**：无论 `createdBy='user'` 还是 `createdBy='ria'`，`unfollow` **一律不归档、不发消息、不篡改任何会话配置**——用户打开原生 Web UI 时它跟没被 Ria 碰过一样完整存在。
- **外部 ACP 会话（`driver='acp'`）**：由于 ACP 子进程是 Ria 自己拉起并持有的 stdio 连接，`unfollow` 时需显式 `driver.archive/close` 释放子进程避免孤儿进程泄漏（若有在跑单同样先过 `need_user_confirm`）。
- **审批/问答 `LiveDecisionSlot` 安全脱钩**：
  - 摘除监听时若该会话正有 `waiting_human` 的 `LiveDecisionSlot`，Ria **绝不向宿主返回 `reject`**，而是撤销 Chat/看板待批卡片，把控制权静默留给已打开的原生 UI `next()` 分支，直到用户在原生 UI 点击或宿主自然超时；
  - 对所有未纳管或已取关的 DSH 会话，`approval/request` 与 `user-questions/request` waterfall 在首行 O(1) 判定非纳管即直接 `return next()`，零性能与交互开销。

### 4.3 工作区级取关 vs 会话级取关的精确定义
- **`unfollow` 单个会话**：仅移出该会话；同工作区下其他已纳管会话照常运行，工作区本身保持纳管与画像可用。
- **`unfollow` 整个工作区**：展开到该工作区下（严格 `exact canonicalCwd`）**所有**当前已纳管会话（包括 `dispatch` 与 `observe`），一并移出；同步取消该工作区尚未完结的 `onboard` 摸底单；**保留工作区的 `overview` 与长期记忆条目**（不误删用户辛苦积累的认知）。
- **子目录边界一致**：与案例 01 完全一致，取关 `ticket-system`（`/home/dev/proj/ticket-system`）不会误取关子目录 `/home/dev/proj/ticket-system/web` 下的独立工作区会话（如有则在回复中提示）。

### 4.4 摸底防复活与重新纳管
- 取关期间若恰巧有后台摸底单 `T_onb` 同步结算，`syncWorkspaceProfile` 写回前重检每个会话的当前纳管状态，已取关会话直接跳过绝不复活（案例 01 §5 #10）；
- 历史 `done / failed / cancelled` 工单、Topic 与审计日志永久保留；
- 日后用户再次 `observe` 或 `takeover` 同一会话时，重新挂接监听（恢复记录的最新 `lastObservedSeq`，不重放取关期间的旧历史以免误建一堆陈年 `origin='observed'` 工单！），再走 `ensureWorkspaceRecon` 按需补画像。

---

## 5. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. 对已处于 `observe` 的会话再次发「关注 X」** | Net Diff 判定无变更，幂等成功并友好回复“已在仅关注列表中”（若工作区/会话尚未摸底可顺手补 `ensureWorkspaceRecon`） |
| **2. 对根本未纳管的会话/工作区发「取关 X」** | Net Diff 判定本来就未纳管，幂等回复“当前并未接管或关注该目标”，不报错不落脏日志 |
| **3. 复合命令「接管 ticket-system，但阿测只关注，且取关 sandbox-test」** | 单次 `ria_chat_scope({ ops: [...] })` 按序叠加算 Net Diff：阿程/阿文 → `dispatch`，阿测 → `observe`，临时压测 → `unfollow`；整批过一次 Gate 后逐工作区独立落地 |
| **4. 降级 `dispatch → observe` 时，该会话正在跑 `T-204(working)` 且后面排着 `T-205(open)`** | `T-204` 保持运行直至自然结算；`T-205` 解绑 `executorId=null` 转 `blocked(waitingOn='user', reason='executor_mode_changed')` 通知用户改派或取消 |
| **5. `unfollow` 时目标会话正运行 Ria 活跃单 `T-204(working)`** | 默认 `reject(code='need_user_confirm')` 给出 3 选 1（立刻取关并收口 `T-204` 为 `cancelled` 且不动原生 Turn / 中止 Turn 再取关 / 等跑完再取关）；若为 `origin='observed'` 观察单也同理，默认立刻取关仅收口追踪单、绝不杀用户自己的原生 Turn |
| **6. `unfollow` 时目标会话恰有挂起中的审批或 `ask_user_question`** | 撤销 Ria 侧 Chat/看板待批卡片，将 `LiveDecisionSlot` 静默交给原生 UI 分支继续等待，**绝不误向宿主返回 `reject`** |
| **7. `unfollow` 工作区时，该工作区的 `T_onb` 只读摸底单仍在跑** | 同步调用 Ticket 子系统 `cancel(T_onb)` 中止并按 `autoArchive='on_terminal'` 自动归档一次性 Inspector 会话 |
| **8. `unfollow` 某会话后，用户在原生会话发新消息** | 因监听已彻底摘除，Ria 零响应、零建单、不拦截任何审批/问答 |
| **9. `unfollow` 某会话几天后重新 `observe` / `takeover`** | 重新挂接监听时以当前最新 `seq` 初始化 `lastObservedSeq`，**绝不回放取关期间的旧对话**去批量补建陈年 `origin='observed'` 工单 |
| **10. 取关后用户又对原绑定该会话的 `blocked` 老单点恢复或 `reopen` 软终态老单** | 复核原 `executorId` 已不在纳管 `dispatch` 池中 → 自动解绑旧 `executorId`，重新走 Phase B `resolveExecutor` 选人（或 `ask`） |
| **11. 对内部角色会话（Chat / Inspector）发 `observe` 或 `unfollow`** | Gate 硬规则拦截 `reject(code='invalid_intent')`，内部会话不在纳管操作范围内 |
| **12. `observe` 会话触发工具审批，但用户尚未回复是否允许代批** | 严格按默认保守策略处理：跳过轻量 LLM 自动代批，直接进 `LiveDecisionSlot` 同步原生 UI 与 Chat/微信，并在转发审批时顺带询问一次是否允许后续对该会话低风险代批 |

---

## 6. 待后续统一回写 `docs/architecture.md` 的增量变更备忘

1. **三态能力矩阵定型**：`observe` 会话完整享受「原生直发与 `forward` 实时建 `origin='observed'` 单 + `turn_end` 回传 + `LiveDecisionSlot` 审批/问答桥接 + 所在工作区 Lazy 摸底」，但严禁自动/显式派工单；其工具审批**默认不自动代批**，由 Chat 询问用户，用户明确同意后（会话级 `observeAutoApprove=true` 或全局长期记忆约定）方可启用轻量 LLM 低风险代批；未纳管/已取关会话对宿主 waterfall 首行 O(1) 透传 `next()`，零干扰。
2. **`dispatch → observe` 降级保护**：正在跑的活跃单善始善终跑完结算；名下尚未开跑的 `open` 排队单解绑 `executorId=null` 并转 `blocked(waitingOn='user', reason='executor_mode_changed')` 等用户决策。
3. **`unfollow` 无侵入退出与活跃单确认**：标准 DSH 会话永不归档/修改/中止；ACP 会话显式释放子进程；挂起中的 `LiveDecisionSlot` 撤回 Ria 卡片并静默交还原生 UI（绝不误拒）；保留历史工单、Topic、工作区 `overview` 与长期记忆；若会话正跑活跃单先过 `need_user_confirm`；重新纳管时以最新 `seq` 初始化 `lastObservedSeq` 防止回放取关期旧消息。
