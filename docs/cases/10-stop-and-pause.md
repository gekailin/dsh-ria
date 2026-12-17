# 案例 10：叫停与暂停体系（单单 `pause/cancel`、批量急停、无单会话中止与防跑偏护栏）

> **典型用户原话**：
> - **单单暂停（不废单、保现场）**：「让阿程**先停一下**，我看看他改了什么再决定继不继续」 / 「先把限流那单暂停，别自动开跑」
> - **单单取消（强停废单）**：「别做了，把工单导出那单取消掉」
> - **紧急全停 / 按范围急停**：「**全停！把现在在跑的都停掉**」 / 「先把 `ticket-system` 里所有在跑和排队的任务都停下来」
> - **叫停无工单的在跑会话**（含 `observe` 会话或刚 `forward` 出去的短回合）：「把“前端样式排查”正在跑的那轮停掉」
> - **暂停后恢复**：「看完了没问题，让阿程接着跑吧」 / 「不用接着做了，直接取消掉吧」
>
> **状态**：已对齐定稿（已统一回写至 [architecture.md](../architecture.md) 与 [ticket-executor-state-machine.md](../ticket-executor-state-machine.md)）
> **涉及要点**：严格区分 **`pause`（暂停到 `blocked(user_paused)`，不废单、不炸下游依赖）** 与 **`cancel`（终态 `cancelled`，废单、直接下游转 `dependency_cancelled`）**；**紧急停止一律统一默认走 `pause`（包括一次性只读摸底/反思单也一并 `pause`，零例外；取消或更换方向全靠用户后续指令）**；继续收敛在 **`ria_chat_tickets.actions`**（不新增一堆 `ria_chat_stop_*` 孤立工具），支持单单与声明式范围批量急停（`all | workspace | executor`，连带覆盖无工单活跃回合）；看板不做绕过 LLM Gate 的快通道，统一带上看板位置提示走 Chat 标准流程；以及 4 道底层防跑偏硬护栏（`DshSessionDriver.cancel` 同步清空本单收件箱防残留继续跑、批量先冻结 `open` 再停 `working` 防 `wakeExecutorQueue` 抢跑、单向双锁消除停止窗误杀新单、异步迟到 `turn_end(aborted)` 幂等防状态覆写）。

---

## 1. 前置现场（Mock 环境）

承接案例 01–09 的现场状态：
- `ticket-system` 工作区：
  - `sess_cheng`（阿程，`dispatch`）：正在执行 **`T-201(working)`**（「接口鉴权重构」），下游有业务依赖链 `T-202(open, dependsOn=[T-201]) → T-203(open)`；同时 `sess_cheng` 名下另排着 1 张无关的 **`T-205(open, executorId='sess_cheng')`**；
  - `sess_wen`（阿文，`dispatch`）：正在执行 **`T-206(working)`**（「补齐 OpenAPI 文档」），此刻恰有 1 个 `LiveDecisionSlot` 审批挂起中；
- `web-ui` 工作区：
  - `sess_ui`（前端样式排查，`observe`）：用户刚才在原生会话直发了一条排查请求，当前正运行中（未建 Ria 单或建为 `origin='observed'` 单 `T-209(working)`）；
- `memory-manager` 工作区：
  - 后台正在跑 1 张一次性只读摸底单 **`T_onb(working, inspector=true)`**。

---

## 2. `pause` vs `cancel` 精确语义对照（工具面零膨胀）

不新开独立叫停工具，统一收敛在既有的 **`ria_chat_tickets.actions`** 中新增 **`pause`** 动作，并让 `pause` / `cancel` 共享可选的批量范围目标：

```ts
actions?: Array<
  | {
      action: 'pause' | 'cancel'
      ticketId?: string               // 单单目标（与 stopScope 二选一）
      stopScope?: {                   // 批量急停 / 按会话急停（Supervisor 展开为精确工单与在跑会话清单）
        kind: 'all' | 'workspace' | 'executor'
        targetHint?: string           // workspace 或 executor 时填写声明式名称
        includeQueued?: boolean       // 是否一并暂停/取消尚未开跑的 open 单（默认：pause=true，cancel 按原话语义）
      }
      reason?: string                 // 暂停/取消原因，写入 blockerReason / resolution.reason
    }
  | { action: 'update' | 'steer' | 'reopen' | 'mark_reviewed'; ticketId: string; ... }
>
```

| 维度 | `pause`（先停一下，保留现场） | `cancel`（取消废单） |
|---|---|---|
| **目标工单最终状态** | **`blocked(waitingOn='user', blockerReason='user_paused')`**（非终态） | **`cancelled`**（软终态，同步置 `reviewedBy='user'` 不挂红点） |
| **`open` 单** | 切入 `blocked(user_paused)`（跳过自动唤醒与排队派发） | 切入 `cancelled` |
| **`dispatched` 单** | 撤回收件箱 `dispatchMessageId` 及未领 `steer` → `blocked(user_paused)` | 撤回收件箱 `dispatchMessageId` 及未领 `steer` → `cancelled` |
| **`working` 单** | 中止当前 Turn + 清未领 `steer` + 结清挂起审批（`reject` 撤弹窗）→ `blocked(user_paused)` | 中止当前 Turn + 清未领 `steer` + 结清挂起审批（`reject` 撤弹窗）→ `cancelled` |
| **直接 `dependsOn` 下游** | **稳态留在 `open`（绝不炸红点！）**，等原单恢复并 `done` 后照常唤醒 | 按标准规则自动转 **`blocked(waitingOn='user', reason='dependency_cancelled')`** |
| **同 Executor 后续 `open` 排队单** | 若被停单处于 `working`（现场可能有半成品）→ 排队单转 **`blocked(executor_interrupted)`** 防冲入；若原单在 `open/dispatched` 未动现场 → 不阻挡无关排队单 | 同左：`working` 期取消 → 排队单转 `blocked(executor_interrupted)`；`open/dispatched` 期取消 → 安全 `wakeExecutorQueue(E)` |
| **一次性会话 `autoArchive`** | **不归档**（含一次性只读摸底/反思单也一并 `pause` 保留现场，绝不提前归档；取消或换方向等用户后续指令） | 仅 `autoArchive='on_terminal'`（如 Inspector `onboard/audit`）触发归档；`on_done` 保留现场以支持 `reopen` |
| **如何恢复** | 用户一句「继续」→ 走既有 `actions.update` 原地 `blocked → open` 优先复用原会话；不想做了再 `cancel` | 仅当未被已生效 `follows` 指向时可显式 `actions.reopen` |

---

## 3. 四类核心叫停场景端到端流程

### 3.1 单单暂停与恢复（「让阿程先停一下，我看看他改了什么」）

```text
用户发话：「让阿程先停一下，我看看他改了什么」
  │
  ├─ [Step 1] Chat 一步提交声明式动作（不先调 ria_chat_query）
  │    · ria_chat_tickets({
  │        actions: [{ action: 'pause', ticketId: 'T-201', reason: '用户要求先暂停以便查看当前改动' }]
  │      })
  │      （若 Chat 不知确切 ticketId，也可传 stopScope: { kind: 'executor', targetHint: '阿程', includeQueued: false }）
  │
  ├─ [Step 2] Resolve 展开 + Gate 核验（对库 0 写入）
  │    · 命中 T-201(working, executorId='sess_cheng')；
  │    · 扫描出联动影响：
  │        - 直接业务下游 T-202(open)：因 pause 落非终态 blocked，保持 open 不炸红点；
  │        - 同执行者排队单 T-205(open, executorId='sess_cheng')：因 T-201 在 working 期中断，将自动转 blocked(executor_interrupted)；
  │    · Gate 对照 RecentUserBuffer 确认为用户明示暂停 → approve(resolvedPlan)
  │
  ├─ [Step 3] Runtime 双锁确定性刹车（毫秒级快锁，零 LLM）
  │    · withTicketLock('T-201') → withExecutorLock('sess_cheng')：
  │        1. 若 T-201 有挂起审批/问答 LiveDecisionSlot → trySettle('system_cancel', 'reject') + downstreamAbort.abort() 撤原生弹窗；
  │        2. 调用 driver.cancel('sess_cheng', { removeMessageIds: [M_d, ...pendingMessageIds] })：
  │             - 中止当前活跃 Turn；
  │             - 显式清除收件箱中本单残留的未领 steer 消息（防下一轮幽灵续跑）；
  │        3. 单次同步事务提交：
  │             - T-201: working → blocked(waitingOn='user', blockerReason='user_paused')，清空 pendingMessageIds，释放活跃槽；
  │             - T-205: open → blocked(waitingOn='user', blockerReason='executor_interrupted')；
  │             - T-202: 保持 open 不变；
  │    · 随后底层异步晚到的 turn_end(aborted) 被单调匹配器识别为「已收口尝试」→ **幂等忽略，零覆写、零重复通知**。
  │
  └─ [Step 4] Chat 秒级回复用户
       · 「已暂停阿程正在执行的 T-201（接口鉴权重构），当前回合已中止并保留现场。
           - 下游业务依赖 T-202/T-203 保持等待状态未取消；
           - 原排在阿程后面的 T-205 也已同步暂停防冲入现场。
           你看完改动后，直接说“继续”即可接着跑，或者也可以补充指示 / 取消。」
```

---

### 3.2 紧急全停 / 按工作区急停（「全停！把现在在跑的都停掉」）

```text
用户发话：「全停！把现在在跑的都停掉」
  │
  ├─ [Step 1] Chat 一步提交范围急停
  │    · ria_chat_tickets({
  │        actions: [{ action: 'pause', stopScope: { kind: 'all', includeQueued: true }, reason: '用户紧急全停' }]
  │      })
  │      （注：用户说「全停」未明说废单时默认按 pause 立刻刹车止损，保住现场与依赖链；
  │       仅当用户明说「全部取消 / 全部废掉」时传 action: 'cancel'）
  │
  ├─ [Step 2] Resolve 全量展开 + Gate 快速放行（急停绝不磨叽二次确认！）
  │    · 扫描全部活跃及排队工单：
  │        - working: [T-201(阿程), T-206(阿文), T-209(前端样式排查·observed), T_onb(memory-manager 摸底)]
  │        - open 排队: [T-205(排在阿程), T-202/T-203(等 T-201)]
  │    · 同步探针检查已纳管会话中「无活跃 Ria 单但宿主正在 running」的会话：如命中则一并列入 abortSessions[]
  │    · Gate 核验 RecentUserBuffer 确为用户亲口明确要求全停 → **直接 approve 立刻刹车**
  │      （仅在用户只说模糊「停一下」且有多单在跑无法判断范围时才 reject(need_user_confirm)）
  │
  ├─ [Step 3] Runtime「先冻队列、再逐个刹车」两步防抢跑执行
  │    · 阶段 A（单同步事务先冻结全部目标 open 单）：
  │        - 先把目标范围内所有就绪 open 单（含 T-205）置为 blocked(user_paused)，
  │          彻底掐断任何刚停掉前单瞬间由 wakeExecutorQueue / wakeDependents 触发的新派发！
  │    · 阶段 B（并行对各独立 Executor 持 ticketLock → executorLock 逐一刹车）：
  │        - 分别中止 T-201、T-206（同时撤掉阿文挂起中的审批弹窗）、T-209、T_onb 与 abortSessions[]；
  │        - ACP 会话调用 AcpDriver.cancel() 发送 session/cancel（无响应时按驱动规则安全终止当前 prompt）。
  │
  └─ [Step 4] Chat 给出清晰的一览式停机回执
       · 「已紧急暂停全部 4 个在跑任务（T-201 阿程、T-206 阿文、T-209 前端样式排查、memory-manager 摸底）及 1 个排队任务（T-205），并撤回了阿文挂起中的 1 条待批请求。所有改动现场与依赖关系已保留，随时告诉我恢复哪几个或全部取消。」
```

---

### 3.3 叫停无工单的在跑会话（含 `observe` 会话与 `forward` 短回合）

假设用户刚对 `sess_ui`（`observe`）做了 `forward`，或自己在原生窗口发了短指令（分类为 `ignore`，无 Ria 工单），正在刷长输出，用户说：「把前端样式排查正在跑的那轮停掉」：
1. Chat 提交 `ria_chat_tickets({ actions: [{ action: 'pause', stopScope: { kind: 'executor', targetHint: '前端样式排查' } }] })`（或直接匹配到其活跃单）；
2. Resolve 发现 `sess_ui` 无活跃 Ria 单，但 `driver.probe('sess_ui').status === 'busy'`；
3. Gate 核验 `RecentUserBuffer` 确为用户亲口要求中止「前端样式排查」→ `approve({ abortSessions: ['sess_ui'] })`；
4. Runtime 在 `withExecutorLock('sess_ui')` 内调用 `driver.cancel('sess_ui')` 立刻中止该回合（不伪造工单、不改动会话模式），秒级回复「已中止「前端样式排查」当前正在执行的回合」。

> **硬约束**：对 `observe` 会话或无工单会话的 `driver.cancel`，**仅当用户本人明确点名或全局急停时才允许触发**；Ria 自身绝不可在系统事件回合自发中止任何用户原生回合。

---

### 3.4 取消并清理工单（`cancel`）与看板操作联动边界

- **用户说「别做了，把 `T-201` 取消掉」**：
  - 走同一双锁刹车路径，区别在于终态落为 **`cancelled`**（`reviewedBy='user'`），其直接 `open` 下游 `T-202` 自动转 `blocked(dependency_cancelled)`；若用户同时说「把后面的限流和回归也一并取消」，Chat 在同一批 `actions` 里列出 `[cancel(T-201), cancel(T-202), cancel(T-203)]`，单事务先行收口下游不弹多余阻塞提示。
- **看板不做绕过 LLM Gate 的快通道（统一带提示走 Chat 标准流程）**：
  - 因为用户在看板上可能点错目标工单的「说」入口（例如在 `T-201` 下点开「说」实际却想暂停或指示 `T-206`），看板上的「说」与工单控制指令**不做绕过 LLM Gate 的直达快通道**；
  - 看板仅在发给 Chat 的用户消息中附带轻量位置提示（如 `[来自看板: Topic TP-02 / T-201]`），统一走 **Chat → 声明式 Intent → Gate 标准流程**（既防误绑，又让 Chat 天然保持完整上下文不失忆；仅挂起中的审批卡片「允许一次 / 拒绝」直接对接 `LiveDecisionSlot` 竞速槽）。

---

## 4. 四道底层防跑偏与并发硬护栏

吸取旧版 `ticket-control.ts` 踩过的真实工程坑，在驱动与状态机层建立 4 道不可违背的护栏：

1. **护栏 1 · `DshSessionDriver.cancel` 必须同步撤回收件箱残留**：
   - DSH `sessionController.cancel()` 只中断当前运行中的 Turn，**不会自动清空 `next-turn` 收件箱**里已入队的 `dispatchMessageId` 或未领取的 `steer`；
   - `driver.cancel(executorId, { removeMessageIds })` 必须同时执行「中止活跃 Turn + 按 `messageId` 从收件箱摘除本单全部待领消息」；若底层恰好处于不可打断的工具步骤而未能瞬间中止，驱动层保留一次性 `stopGuard` 标记，并在回执中诚实告知「已请求停止，当前工具步骤结束后立即终止，不会进入下一步」。
2. **护栏 2 · 批量急停「先冻队列、再逐个刹车」+ 双锁消除停止窗误杀**：
   - 批量急停必须先在单同步事务中冻结目标 `open` 单，再进入各执行者的 `ticketLock → executorLock` 执行 `driver.cancel()`；
   - 在 `driver.cancel()` 完成且确认执行者退出当前活跃 Turn 之前始终持有 `executorLock(E)`（零 LLM），彻底消除「前单刚释放槽位、新单抢先派入、随后被前单的 `cancel()` 误杀」的竞态窗口。
3. **护栏 3 · 迟到 `turn_end(aborted)` 与竞态幂等收口**：
   - `pause`（落 `blocked(user_paused)`）或 `cancel`（落 `cancelled`）在释放活跃槽前即记录该 `attemptNo / dispatchMessageId` 已由叫停终结；
   - 随后从宿主事件流异步晚到的 `turn_end(aborted)` 在 `executorLock(E)` 内命中已收口尝试 → **直接幂等丢弃**（绝不覆写 `cancelled → blocked(turn_aborted)`、绝不重跑 `TurnVerdict`、绝不重发通知）。
4. **护栏 4 · 审批槽结案与外发通道暂停的职责边界**：
   - `pause / cancel` 命中挂起中的 `LiveDecisionSlot` 一律主动 `reject` + `downstreamAbort.abort()` 撤弹窗（与案例 06 `unfollow` 静默交还原生 UI 严格区分）；
   - 另一类弱耦合的「暂停微信/QQ 外发推送」（如「先别给我微信发消息了」）属于 `lib/channels/` 通道开关，不混入工单状态机与 `ria_chat_tickets`。

---

## 5. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. 叫停瞬间工单刚好正常 `turn_end(completed)` 并落库 `done`** | 双锁互斥保证先后有序：`done` 是唯一不可变硬终态 → `pause / cancel` 返回清晰提示「该单已于刚才完成交付（`done`），未做取消，结果如下…」，绝不把已完成的单覆写为 `cancelled` |
| **2. 重复叫停同一张单**（连续发两次「停掉阿程」或看板与微信同时点取消） | 天然幂等：已处于 `cancelled` 再次 `cancel`、或已处于 `blocked(user_paused)` 再次 `pause` 均返回 `{ ok: true, idempotent: true }`，零二次状态转移、零重复通知 |
| **3. 叫停 `T-201(working)` 时，恰有一条迟到的 `steer` 也在发往 `T-201`** | 两者争抢同一 `ticketLock('T-201')`：`pause/cancel` 先赢则后到的 `steer` 见工单已非 `working` 直接干净拒绝；`steer` 先赢则 `pause/cancel` 连同该条未领 `steer` 一并从收件箱清除 |
| **4. 模糊叫停（「停一下」但当前有 3 个工作区同时在跑 4 张单）** | Gate 返回 `reject(code='need_user_confirm')`，列出全部在跑任务（标题 + 执行者）让用户点选单个或确认「全部暂停」 |
| **5. 「全停」命中了后台正在跑的 `onboard` 摸底单或 `audit` 反思单** | **一视同仁全部走 `pause`**：`onboard / audit` 单同样落 `blocked(waitingOn='user', reason='user_paused')`、中止当前 Turn 且**暂不触发 `autoArchive='on_terminal'`**（零特判），后续由用户决定「继续」恢复或「取消」归档 |
| **6. 叫停时目标为外部 ACP Agent（`driver='acp'`）** | `AcpDriver.cancel()` 清空驱动内 `pendingSteers[]` 并发送 ACP `session/cancel` 中止当前 `session/prompt`；若挂起 `session/request_permission` 则同步返回拒绝结案 |
| **7. 底层工具正卡在不可打断的同步步骤，`cancel()` 无法瞬时返回** | 驱动层标记软停止护栏，回执诚实告知「已请求停止，当前工具步骤结束后立即终止，不会继续下一步」，工单立即收口状态不再派新步 |
| **8. `pause` 之后用户忘记回复，直接去原生会话接着聊完把任务做完了** | 因为 `pause` 落的是标准 `blocked(waitingOn='user', reason='user_paused')`，无缝兼容状态机 §5.1 / §5.2 事后归因——用户在原生会话做完后自动识别 `done` 并唤醒下游 `T-202`！ |

---

## 6. 待后续统一回写 `docs/architecture.md` 的增量变更备忘

1. **`ria_chat_tickets.actions` 补齐 `pause` 与范围急停 `stopScope`**：在不增加核心工具数量的前提下，同时覆盖单单 `pause / cancel`、批量范围急停（`all | workspace | executor`）以及无工单在跑会话的中止；明确紧急停止**默认全部走 `pause`**（含一次性只读摸底/反思单，零例外；取消或更换方向全靠用户后续指令）；原话清晰直接放行不二次确认，模糊才问。
2. **明确 `pause → blocked(user_paused)` 状态语义**：非终态暂停保留现场与原执行者、不炸下游 `dependsOn` 红点（直接下游留 `open`）、支持一句「继续」经 `actions.update` 恢复或原生续跑事后归因；`working` 期被暂停时同执行者后续排队单仍转 `blocked(executor_interrupted)` 防撞半成品现场。
3. **看板不做免 LLM Gate 快通道**：看板「说」与工单交互消息统一带上位置提示走 Chat 标准流程，防用户点错入口误操作。
4. **补齐 4 道底层防跑偏护栏**：`DshSessionDriver.cancel` 同步撤回收件箱残留消息、批量急停「先冻 `open` 再逐个刹车」防 `wakeExecutorQueue` 抢跑、双锁消除停止窗误杀新单、迟到 `turn_end(aborted)` 幂等丢弃防覆写。
