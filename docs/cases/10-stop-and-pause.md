# 案例 10：叫停与暂停体系（单单 `pause/cancel`、批量急停、无单会话中止与防跑偏护栏）

> **典型用户原话**：
> - **单单 / 单执行者暂停（不废单、保现场）**：「暂停阿程的工作」 / 「让阿程**先停一下**，我看看他改了什么再决定继不继续」 / 「先把限流那单暂停，别自动开跑」
> - **单发「停」（暂停最近活跃项目）**：「**停**」（未点名对象时，立刻暂停当前对话焦点或最近活跃工作区的在跑与排队任务，并在回执中列出其余仍在运行的工作区）
> - **单单取消（强停废单）**：「别做了，把工单导出那单取消掉」
> - **紧急全停 / 按范围急停**：「**全停**」 / 「**全停！把现在在跑的都停掉**」 / 「先把 `ticket-system` 里所有在跑和排队的任务都停下来」
> - **叫停无工单的在跑会话**（含 `observe` 会话或刚 `forward` 出去的短回合）：「把“前端样式排查”正在跑的那轮停掉」
> - **暂停后恢复**：「看完了没问题，让阿程接着跑吧」 / 「不用接着做了，直接取消掉吧」
>
> **状态**：已定稿（与 [architecture.md](../architecture.md)、[ticket-executor-sm.md](../core/ticket-executor-sm.md) 同步）
> **涉及要点**：严格区分 **`pause`（暂停到 `blocked(user_paused)` 并同事务暂停关联执行中 `active Plan` 为 `paused`，不废单）** 与 **`cancel`（终态 `cancelled`，废单）**；**紧急停止一律统一默认走 `pause`（包括一次性只读摸底/反思单也一并 `pause`，零例外；取消或更换方向全靠用户后续指令）**；将独立叫停、按范围批量急停与中止无工单活跃会话拆出为极简高优先级工具 **`ria_chat_stop`**（人类回合且目标明确时 `pause` 走 **0 LLM 硬规则快门禁**瞬间止损；`ria_chat_tickets.actions` 保持纯粹，仅留单单 `cancel` 供同批换方案使用）；看板不做绕过 Gate 的快通道，统一带上看板位置提示走 Chat 标准流程；以及 4 道底层防跑偏硬护栏（`driver.cancel({ removeMessageIds, stopBackgroundIds })` **非阻塞发射中止** + 同步清空本单收件箱防残留继续跑 + 非阻塞终止 `backgroundWorkIds`（job / 异步 subagent）、阶段 A 在单次同步 SQLite 事务内先冻结 `open` 与执行中 `active Plan` 再逐个刹车 `running` 防 `wakeExecutorQueue` 与回调抢跑、单向双锁 `withTicketLock(T) → withExecutorLock(E)` 含运行时锁序防死锁断言消除停止窗误杀并移出 `activeVerdicts`、异步迟到 `turn_end(aborted)` 按已收口尝试幂等防状态覆写）。

---

## 1. 前置现场（Mock 环境）

承接案例 01–09 的现场状态：
- `ticket-system` 工作区：
  - `sess_cheng`（阿程，`dispatch`）：正在执行 **`T-201(running, isClaimed=true, planId='PL-02')`**（「接口鉴权重构」），归属于 SQLite 轻量 `plans` 表计划 `PL-02(status='active')`（后续待推进步骤「限流中间件 / 回归测试」写在 `plans.notes`，无未开跑期货工单）；同时 `sess_cheng` 名下另排着 1 张无关的 **`T-205(open, executorId='sess_cheng')`**；
  - `sess_wen`（阿文，`dispatch`）：正在执行 **`T-206(running, isClaimed=true)`**（「补齐 OpenAPI 文档」），此刻恰有 1 个内存 `LiveDecisionSlot` 审批挂起中；
- `web-ui` 工作区：
  - `sess_ui`（前端样式排查，`observe`）：用户刚才在原生会话直发了一条排查请求，当前正运行中（未建 Ria 单或建为 `origin='observed'` 单 `T-209(running)`）；
- `memory-manager` 工作区：
  - 后台正在跑 1 张一次性只读摸底单 **`T_onb(running, inspector=true)`**。

---

## 2. 极简叫停工具 `ria_chat_stop` 与 `pause` vs `cancel` 精确语义对照

从 `ria_chat_tickets.actions` 拆出独立、参数正交的高优先级工具 **`ria_chat_stop`**（统一承接单单暂停/取消、按执行者/工作区/全局急停与中止无工单会话；`ria_chat_tickets.actions` 仅保留单单 `cancel` 供同批 `create + cancel` 换方案）：

```ts
ria_chat_stop({
  mode: 'pause' | 'cancel'            // 紧急停止默认一律传 'pause'
  scope: 'ticket' | 'executor' | 'workspace' | 'all'
  target?: string                     // scope 为 ticket / executor / workspace 时填声明式名称或 ID；仅当 mode='pause' 且 scope='workspace' 时允许省略（如用户单发「停」），由 Resolve 自动锁定最近活跃工作区（对话上下文明确指向某在跑工作区时 Chat 直接传该 target，否则省略由 Resolve 取最近活跃工作区）
  includeQueued?: boolean             // 仅当 scope 为 'executor' | 'workspace' | 'all' 时生效：是否一并冻结/取消目标排队 open 单（pause 默认 true，cancel 按原话语义；scope='ticket' 不连带处理兄弟排队单，转由槽位释放不变量判定）
  reason?: string                     // 暂停/取消原因，写入 blockerMessage / resolution.reason
  chatContext?: string                // 可选 ≤300 字自然语言背景线索
})
```

| 维度 | `pause`（先停一下，保留现场） | `cancel`（取消废单） |
|---|---|---|
| **目标工单最终状态** | **`blocked(blockerCode='user_paused')`**（非终态，派生 `blockerOwner='user'`） | **`cancelled`**（软终态，同步置 `reviewedBy='user'` 不挂红点，核销 `continued_questions`） |
| **`open` 单** | 切入 `blocked(user_paused)`（跳过自动唤醒与排队派发） | 切入 `cancelled` |
| **`running`（`!isClaimed(T)` 待领）** | 撤回收件箱 `pendingMessageIds`（`dispatchMessageId` 及未领 `steer`）→ `blocked(user_paused)` | 撤回收件箱 `pendingMessageIds` → `cancelled` |
| **`running`（`isClaimed(T)` 已领，含 `backgroundWorkIds` 后台工作）** | 非阻塞中止当前 Turn（若 `scope='ticket'` 恰命中已 `turn_end` 的 `activeVerdicts`，传 `abortTurn: false` 防误杀用户新回合）+ 清未领 `steer` + 非阻塞终止本单追踪 `backgroundWorkIds`（job 与异步 subagent）+ **遍历结清该执行者内存 `LiveDecisionSlot` 全部挂起槽位**（`reject` 撤弹窗）；命中 `activeVerdicts` 时经统一 `exitActiveVerdict` 同事务推进 `lastObservedSeq` 至 `entry.commitSeq`（凡非空）、移出并锁外排空 `deferredEvents[E]` → `blocked(user_paused)` | 非阻塞中止当前 Turn（同左 `abortTurn` 护栏）+ 清未领 `steer` + 非阻塞终止 `backgroundWorkIds` + **遍历结清内存 `LiveDecisionSlot` 全部挂起槽位**（`reject` 撤弹窗）；命中 `activeVerdicts` 时经统一 `exitActiveVerdict` 同事务推进 `lastObservedSeq` 至 `entry.commitSeq`（凡非空）、移出并锁外排空 `deferredEvents[E]` → `cancelled` |
| **关联的 `active Plan`** | 阶段 A **同 SQLite 事务一并置为 `paused`**（覆盖受影响工单关联及当前执行中 `trigger == null \|\| trigger.firedAt != null` 的 `active Plan`，若仍持有未清除 `scheduleId` 按 `planId` 顺序持 `withPlanLock(P)` 先重读复核 `P.status === 'paused'` 且 `scheduleId` 未变更再异步调 `ctx.schedule.edit({ id: scheduleId, action: 'update', patch: { active: false } }, chatSessionId)`，掐断回调继续派下一步；尚处 `firedAt === null` 且无在跑单的未来计划不静默抹除，在回执中列出由用户按需另停） | 保持原态或按用户指令同步更新 `notes` / 标 `cancelled`（从 `plans` 表删行记 `supervisor-events.jsonl` 并删除 DSH `scheduleId`） |
| **同 Executor 后续 `open` 排队单（`includeQueued` 优先级契约）** | ① 若在 `includeQueued=true` 范围急停内（`scope='executor'\|'workspace'\|'all'` 默认）：阶段 A **直接置 `blocked(user_paused)`**（阶段 B 不覆写为 `executor_interrupted`）；<br>② 若未在范围急停内（如 `scope='ticket'` 或显式 `includeQueued=false`）：遵循槽位释放不变量——前单 **`isClaimed(T)`** 则排队单转 **`blocked(executor_interrupted)`**，前单 **`open / !isClaimed(T)`** 则**必调 `wakeExecutorQueue(E)`** 放行 | 同左：① 在 `includeQueued=true` 范围内直接取消落 `cancelled`；② 未在范围内时，前单 `isClaimed(T)` 取消 → 排队单转 `blocked(executor_interrupted)`；`open / !isClaimed(T)` 取消 → **必调 `wakeExecutorQueue(E)`** 放行 |
| **内部 Inspector 回收（业务归档归 `Plan`）** | **不提前回收**（含一次性只读摸底/反思单也一并 `pause` 保留现场，绝不提前归档；取消或换方向等用户后续指令） | 仅系统内部 `inspector: true`（摸底/反思）单触发终态回收 `archive({ permanent: true })`；普通业务会话不自动归档（保留现场支持 `reopen`，事后归档统一归 `Plan` + `ria_chat_session`） |
| **如何恢复** | 用户一句「继续」→ 走既有 `actions.update` 原地 `blocked → open` 优先复用原会话；不想做了再 `cancel` | 仅当未被已生效 `follows` 指向时可显式 `actions.reopen` |

---

## 3. 四类核心叫停场景端到端流程

### 3.1 单单暂停与恢复（「让阿程先停一下，我看看他改了什么」）

```text
用户发话：「让阿程先停一下，我看看他改了什么」
  │
  ├─ [Step 1] Chat 一步提交声明式动作（不先调 ria_chat_query）
  │    · ria_chat_stop({
  │        mode: 'pause', scope: 'ticket', target: 'T-201', reason: '用户要求先暂停以便查看当前改动'
  │      })
  │      （若 Chat 不知确切 ticketId，也可传 scope: 'executor', target: '阿程', includeQueued: false）
  │
  ├─ [Step 2] Resolve 展开 + 分层 Gate 毫秒快放行（0 LLM，对库 0 写入）
  │    · 命中 T-201(running, isClaimed=true, executorId='sess_cheng')；
  │    · 扫描出联动影响：
  │        - 关联推进计划 PL-02(active)：将同事务置为 paused 防回调误推进；
  │        - 同执行者排队单 T-205(open, executorId='sess_cheng')：因 scope='ticket' 不连带暂停排队单且 T-201 已领取运行，按槽位释放不变量将转 blocked(executor_interrupted)（若 T-201 尚处 !isClaimed 未领，单单暂停会直接 wakeExecutorQueue 放行 T-205）；
  │    · 命中 0 LLM 硬规则快门禁：RecentUserBuffer.isHumanTurn === true 且目标唯一明确 → **0 LLM 瞬间放行**
  │
  ├─ [Step 3] Runtime 单向双锁确定性刹车（非阻塞、毫秒级快锁，零 LLM）
  │    · 先在单次同步 SQLite 事务把 PL-02 置 paused（若含 scheduleId 顺序持 withPlanLock 重读复核 paused 后停用）；
  │    · 再持 withTicketLock('T-201') → withExecutorLock('sess_cheng')：
  │        1. 遍历该执行者内存 LiveDecisionSlot 全部挂起槽位逐一 trySettle('stop', 'reject') + downstreamAbort.abort() 撤原生弹窗；
  │        2. 调用 driver.cancel('sess_cheng', { removeMessageIds: T-201.pendingMessageIds, stopBackgroundIds: T-201.backgroundWorkIds, abortTurn: !activeVerdicts.has('T-201') })：
  │             - 非阻塞立即发射中止信号（若恰命中已 turn_end 的 activeVerdicts 则 abortTurn: false 防误杀用户新回合，绝不 await 不可中断工具结束）；
  │             - 同步清除收件箱中本单残留的未领消息并终止本单追踪的后台工作（job 与异步 subagent，防下一轮幽灵续跑）；
  │        3. 单次同步事务提交：
  │             - T-201: running → blocked(blockerCode='user_paused', blockerMessage='用户要求先暂停...')，清空 pendingMessageIds / backgroundWorkIds 与 executorId，释放活跃槽（若命中 activeVerdicts，经统一 exitActiveVerdict 同事务推进 lastObservedSeq 至 entry.commitSeq、移出并锁外排空 deferredEvents）；
  │             - T-205: open → blocked(blockerCode='executor_interrupted')，清空 executorId；
  │    · 随后底层异步晚到的 turn_end(aborted) 被单调匹配器识别为「已收口尝试」→ **幂等忽略，零覆写、零重复通知**。
  │
  └─ [Step 4] Chat 秒级回复用户
       · 「已暂停阿程正在执行的 T-201（接口鉴权重构），当前回合已中止并保留现场。
           - 关联推进计划 PL-02 已同步暂停（暂停期间不会自动往下一步派单）；
           - 原排在阿程后面的 T-205 也已同步暂停防冲入现场。
           你看完改动后，直接说“继续”即可接着跑，或者也可以补充指示 / 取消。」
```

---

### 3.2 紧急全停 / 按工作区急停（「全停！把现在在跑的都停掉」）

```text
用户发话：「全停！把现在在跑的都停掉」
  │
  ├─ [Step 1] Chat 一步提交范围急停
  │    · ria_chat_stop({
  │        mode: 'pause', scope: 'all', includeQueued: true, reason: '用户紧急全停'
  │      })
  │      （注：用户说「全停」未明说废单时默认按 pause 立刻刹车止损，保住现场与依赖链；
  │       仅当用户明说「全部取消 / 全部废掉」时传 mode: 'cancel'）
  │
  ├─ [Step 2] Resolve 全量展开 + 0 LLM 快门禁秒级放行（急停绝不拖延迟疑！）
  │    · 扫描全部活跃及排队工单：
  │        - running: [T-201(阿程), T-206(阿文), T-209(前端样式排查·observed), T_onb(memory-manager 摸底)]
  │        - open 排队: [T-205(排在阿程)]；active Plan: [PL-02]
  │    · 同步探针检查已纳管会话中「无活跃 Ria 单但宿主正在 running」的会话：如命中则一并列入 abortSessions[]
  │    · 命中 0 LLM 硬规则快门禁：RecentUserBuffer.isHumanTurn === true 且 scope='all' → **0 LLM 立刻放行**
  │      （若用户只单发一个「停」，Chat 传 mode='pause', scope='workspace'（对话焦点明确则传该工作区 target，否则省略由 Resolve 取最近活跃工作区），同样走 0 LLM 无损秒停并在回执里列出其他仍在运行的工作区；仅在显式目标多义或涉及 mode='cancel' 模糊废单时才进语义 Gate 返回 reject(need_user_confirm)）
  │
  ├─ [Step 3] Runtime「先冻队列、再逐个刹车」两步防抢跑执行
  │    · 阶段 A（单同步事务先一并暂停执行中 active Plan 与冻结全部目标 open 单，零崩溃撕裂窗）：
  │        - 在单次同步 SQLite 事务内将目标范围内所有就绪 open 单（含 T-205）置为 blocked(user_paused)，并一并将受影响工单关联及当前执行中（trigger == null || firedAt != null）的 active Plan（PL-02）置为 paused（如含未清 scheduleId 随后按 planId 顺序持 withPlanLock 先重读复核 paused 再异步停用），
  │          彻底掐断任何刚停掉前单瞬间由 wakeExecutorQueue 或系统回调触发的新派发（阶段 B 不再将其覆写为 executor_interrupted）！
  │    · 阶段 B（并行对各独立 Executor 持 withTicketLock(T) → withExecutorLock(E) 逐一非阻塞刹车）：
  │        - 分别中止 T-201、T-206（同时撤掉阿文挂起中的审批弹窗）、T-209、T_onb 与 abortSessions[]；
  │        - ACP 会话调用 AcpDriver.cancel() 发送 session/cancel（无响应时按驱动规则安全终止当前 prompt）。
  │
  └─ [Step 4] Chat 给出清晰的一览式停机回执
       · 「已紧急暂停全部 4 个在跑任务（T-201 阿程、T-206 阿文、T-209 前端样式排查、memory-manager 摸底）及 1 个排队任务（T-205），并撤回了阿文挂起中的 1 条待批请求。所有改动现场与依赖关系已保留，随时告诉我恢复哪几个或全部取消。」
```

---

### 3.3 叫停无工单的在跑会话（含 `observe` 会话与 `forward` 短回合）

假设用户刚对 `sess_ui`（`observe`）做了 `forward`，或自己在原生窗口发了短指令（分类为 `ignore`，无 Ria 工单），正在刷长输出，用户说：「把前端样式排查正在跑的那轮停掉」：
1. Chat 提交 `ria_chat_stop({ mode: 'pause', scope: 'executor', target: '前端样式排查' })`（或直接匹配到其活跃单）；
2. Resolve 发现 `sess_ui` 无活跃 Ria 单，但 `driver.probe('sess_ui').status === 'busy'`；
3. 命中 `isHumanTurn` 且目标唯一明确 → 0 LLM 快门禁秒级放行（`abortSessions: ['sess_ui']`）；
4. Runtime 在 `withExecutorLock('sess_ui')` 内调用 `driver.cancel('sess_ui')` 立刻中止该回合（不伪造工单、不改动会话模式），秒级回复「已中止「前端样式排查」当前正在执行的回合」。

> **硬约束**：对 `observe` 会话或无工单会话的 `driver.cancel`，**仅当用户本人明确点名或全局急停时才允许触发**；Ria 自身绝不可在系统事件回合自发中止任何用户原生回合。

---

### 3.4 取消并清理工单（`cancel`）与看板操作联动边界

- **用户说「别做了，把 `T-201` 取消掉」**：
  - 走同一单向双锁刹车路径（`ria_chat_stop(mode='cancel')` 或同批换方案时走 `ria_chat_tickets.actions[cancel]`），区别在于终态落为 **`cancelled`**（`reviewedBy='user'`、核销 `continued_questions`）；若用户同时说「后面的限流和回归也不做了」，Chat 同步调用 `ria_chat_plan(set_status: 'cancelled', planId: 'PL-02')` 从 `plans` 表删行（记 `supervisor-events.jsonl` 并删除 DSH `scheduleId`）取消关联计划即可，无需批量废掉一堆期货单。
- **看板不做绕过 LLM Gate 的快通道（统一带提示走 Chat 标准流程）**：
  - 因为用户在看板上可能点错目标工单的「说」入口（例如在 `T-201` 下点开「说」实际却想暂停或指示 `T-206`），看板上的「说」与工单控制指令**不做绕过 LLM Gate 的直达快通道**；
  - 看板仅在发给 Chat 的用户消息中附带轻量位置提示（如 `[来自看板: Topic TP-02 / T-201]`），统一走 **Chat → 声明式 Intent → Gate 标准流程**（既防误绑，又让 Chat 天然保持完整上下文不失忆；仅挂起中的审批卡片「允许一次 / 拒绝」直接对接 `LiveDecisionSlot` 竞速槽）。

---

## 4. 四道底层防跑偏与并发硬护栏

在驱动与状态机层建立 4 道不可违背的并发与防跑偏护栏：

1. **护栏 1 · `DshSessionDriver.cancel` 必须非阻塞发中止、同步撤回收件箱残留并终止本单后台任务**：
   - DSH `sessionController.cancel()` 只中断当前运行中的 Turn，**不会自动清空 `next-turn` 收件箱**里已入队的 `dispatchMessageId` 或未领取的 `steer`；
   - `driver.cancel(executorId, { removeMessageIds, stopBackgroundIds })` **严格非阻塞**：立即向底层发射中止信号、同时按 `messageId` 从收件箱摘除本单全部待领消息，并对 `stopBackgroundIds`（仅限本单 `Ticket.backgroundWorkIds`，统一涵盖后台 `job` 与异步 `subagent`，绝不误杀已交付常驻 Viewer/服务）逐一非阻塞终止后立刻返回，**绝不在 `executorLock(E)` 内 `await` 不可打断工具结束**（避免长阻塞或与迟到 `turn_end(aborted)` 互堵）；若底层恰处不可打断步骤，驱动层内部封装软停止护栏，回执如实告知用户。
2. **护栏 2 · 批量急停「先冻队列、再逐个刹车」+ 单向双锁防停止窗误杀**：
   - 批量急停必须先在单同步事务中暂停执行中 `active Plan` 并冻结目标 `open` 单，再对各在跑单逐个持单向双锁 `withTicketLock(T) → withExecutorLock(E)`（无工单活跃会话仅持 `withExecutorLock(E)`）执行非阻塞 `driver.cancel()` + 遍历结清全部内存 `LiveDecisionSlot` 槽位，同事务落 `blocked / cancelled`（若命中 `activeVerdicts`，同事务推进 `lastObservedSeq` 至 `entry.commitSeq`（凡非空）、移出并在锁外排空 `deferredEvents[E]`）；
   - 新单派发与叫停经单向双锁串行互斥，彻底消除停止窗误杀新单；同时因 `cancel()` 非阻塞且严守 3 条防死锁铁律，绝不出现死锁卡死。
3. **护栏 3 · 迟到 `turn_end(aborted)` 与竞态幂等收口**：
   - `pause`（落 `blocked(user_paused)`）或 `cancel`（落 `cancelled`）在释放活跃槽前即记录该 `attemptNo / dispatchMessageId` 已由叫停终结；
   - 随后从宿主事件流异步晚到的 `turn_end(aborted)` 在 `executorLock(E)` 内命中已收口尝试 → **直接幂等丢弃**（绝不覆写 `cancelled → blocked(turn_aborted)`、绝不重跑 `TurnVerdict`、绝不重发通知）。
4. **护栏 4 · 审批槽结案与外发通道暂停的职责边界**：
   - `pause / cancel` 命中挂起中的全部内存 `LiveDecisionSlot` 一律主动 `reject` + `downstreamAbort.abort()` 撤弹窗（与案例 06 `unfollow` 静默交还原生 UI 严格区分）；
   - 另一类弱耦合的「暂停微信/QQ 外发推送」（如「先别给我微信发消息了」）属于 `lib/channels/` 通道开关，不混入工单状态机与 `ria_chat_stop`。

---

## 5. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. 叫停瞬间工单刚好正常 `turn_end(completed)` 并落库 `done`** | 单向双锁 + 乐观 `version` 互斥保证先后有序：`done` 是唯一不可变硬终态 → `pause / cancel` 返回清晰提示「该单已于刚才完成交付（`done`），未做取消，结果如下…」，绝不把已完成的单覆写为 `cancelled` |
| **2. 重复叫停同一张单**（连续发两次「停掉阿程」或看板与微信同时点取消） | 天然幂等：已处于 `cancelled` 再次 `cancel`、或已处于 `blocked(user_paused)` 再次 `pause` 均返回 `{ ok: true, idempotent: true }`，零二次状态转移、零重复通知 |
| **3. 叫停 `T-201(running)` 时，恰有一条迟到的 `steer` 也在发往 `T-201`** | 两者争抢同一 `withTicketLock('T-201')`：`pause/cancel` 先赢则后到的 `steer` 见工单已非 `running` 直接干净拒绝；`steer` 先赢则 `pause/cancel` 连同该条未领 `steer` 一并从收件箱清除 |
| **4. 单发「停」（未点名，当前有多个工作区同时在跑）** | 默认走 `mode='pause', scope='workspace'`（Chat 优先按当前对话焦点传 `target`，否则省略由 Resolve 取最近活跃工作区），**0 LLM 立刻无损暂停该工作区的在跑/排队单与关联执行中 `Plan`**（不擅自误停未点名的无单 `observe` 原生回合），并在回执中列出其他仍在运行的工作区供用户按需补停或喊「全停」；若为模糊**取消**（`mode='cancel'` 且无法唯一定位）则仍由语义 Gate 返回 `reject(code='need_user_confirm')` 列出候选请用户确认 |
| **5. 「全停」命中了后台正在跑的 `onboard` 摸底单或 `audit` 反思单** | **一视同仁全部走 `pause`**：`onboard / audit` 单同样落 `blocked(blockerCode='user_paused')`（派生 `blockerOwner='user'`）、中止当前 Turn 且**暂不触发内部 `inspector: true` 终态回收**（零特判；`syncWorkspaceProfile` 会保留暂停中的 `activeProfileTicketId` 防止后续摸底触发误 `steer`），后续由用户决定「继续」恢复或「取消」回收 |
| **6. 叫停时目标为外部 ACP Agent（`driverId='acp:<name>'`）** | `AcpDriver.cancel()` 非阻塞清除驱动内 `interruptSteer`（彻底取消任何待续发指令让位于外部叫停）并发送 ACP `session/cancel` 中止当前 `session/prompt`；若挂起 `session/request_permission` / `elicitation/create` 则同步结清 `LiveDecisionSlot` 撤卡 |
| **7. 底层工具正卡在不可打断的同步步骤** | `driver.cancel()` 非阻塞立即返回并释放 `executorLock`，驱动层内部封装软停止护栏确保当前步骤安全终止，工单立即收口状态并如实告知用户 |
| **8. `pause` 之后用户忘记回复，直接去原生会话接着聊完把任务做完了** | 因为 `pause` 落的是标准 `blocked(blockerCode='user_paused')`，无缝兼容状态机 §5.1 / §5.3 事后归因——用户在原生会话做完后自动识别 `done` 并通知 Chat（若用户要继续后续 `PL-02(paused)` 计划，经人类 `isHumanTurn` 确认即可恢复推进）！ |
| **9. 被 `pause / cancel` 叫停的工单恰处于 `Plan` 的临时改权限步骤（如临时 `danger-full-access`）** | 停机回执同步读取目标执行者实时 `executors.sandboxMode`，第一时间显著提醒用户该会话当前仍处于临时权限，由用户决定立刻经 `ria_chat_session` 恢复原权限还是保留现场重试（详见 [案例 11](11-plan-session-ops-and-temp-permissions.md)） |
| **10. 对不支持原生 `steer` 的执行者（`supportsMidTurnSteer === false`，如标准 ACP v1）执行用户显式 `steer`** | 与 `ria_chat_stop` 严格区分：Gate 先返回 `reject(code='need_user_confirm')` 提示中断当前步骤/工具的风险；经当轮用户明确确认后，Supervisor 持双锁结清 `E` 挂起 `LiveDecisionSlot` 并传 `interruptAndContinue: true`（仅 `{ delivered: true }` 才提交 `ticket.steered`），`AcpDriver` 内部 `session/cancel` 屏蔽该次内部 `cancelled` 不发 `turn_end(aborted)` 并续发 `session/prompt`——**工单全程保持 `running` 不按取消或 `turn_aborted` 处理、不释放槽位、不触发排队单 `executor_interrupted`**（续发失败则按序发 `input_discarded → turn_end(error)` 防死锁；若期间收到外部 `ria_chat_stop` 则立刻清除 `interruptSteer` 让位并正常刹车） |
