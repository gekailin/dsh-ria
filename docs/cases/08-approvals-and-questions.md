# 案例 08：审批与带超时提问（多端竞速、轻量 LLM 代批与临界情况）

> **典型用户原话**：
> - **低风险静默代批**（无须打扰用户）：阿程在跑 `T-101` 时请求执行 `npm test` → 轻量 LLM 判低风险直接 `allow_once` 放行，仅留审计日志；
> - **参考资料按需静默交付**（无须打扰用户）：阿程（或 `observe` 会话 / ACP 会话）在 `ask_user_question / elicitation` 中纯粹索取目录内 `[C-07] SQLite 迁移与锁约束` 完整内容 → `assessQuestion` 校验范围白名单与防循环后直接静默返回最新完整 `body`（DSH 填 `custom` 文本），同 Turn 无缝继续；
> - **Chat / 微信远程审批**：「允许刚才阿程跑数据库迁移脚本」 / 「拒绝那个 `git push`，让他先只在本地提交」；
> - **批量回复或直接答复执行者提问**：「回答阿程：导出格式优先 CSV，日期统一 ISO-8601」；
> - **原生 UI 抢先点击**：用户正好开着阿程的原生会话窗口顺手点了「允许」，随后又在微信里说「允许」→ Chat 明确告知已在原生界面处理完成，不重复下发；
> - **带超时提问前台转后台（`wait.timed = true`）**：用户 2 分钟没回，DSH 原生倒计时结束、问题转 `continued`、阿程继续跑，5 分钟后用户在微信补答 → 经 `ctx.userQuestions.answer` 精准投递。
>
> **状态**：已定稿（与 [architecture.md](../architecture.md) 同步）
> **涉及要点**：合并后的正交工具 **`ria_chat_respond`**（统一承接工具审批、结构化审批卡/计划审阅与 `ask_user_question` 实时作答和 `continued` 迟到补答；DSH 拒绝审批带 `note` 时返回 `'rejected'` 并同回合经 `agent.inject()` 送达拒绝说明）、严格**零定时器红线**（所有倒计时与超时均封装在驱动层内部，对外只暴露统一的 `ExecutorInteractionRequest.timeout` 与携带结构化 `InteractionAbortReason` 的单一路 `signal`）、严格二分支互动契约（`kind: 'approval'` vs `kind: 'question'` 多题同构）与两类超时分流（`continue_in_background` 转 `continued_questions` 控制表 vs `fail_closed` 超时收口 `'timed_out'` + 看板 `timeout.hold()`）、审批/提问期间工单**始终停留在 `running`（挂起卡片全部存于 `Supervisor.runtime` 内存 `LiveDecisionSlot` 按 `requestId` 索引，自 `assessing` 起全程受同步 CAS 管控、绝不写入 `ticket_events` 与切 `blocked`）**、**会话事件一视同仁的无闪烁统一预评估**（`kind='approval'` 走 4 条硬护栏 + `assessApprovalRisk`，`kind='question'(intent='question')` 走 `assessQuestion` 纯参考资料静默答复最新完整 `body` 且不受 `settings.observeAutoApprove` 限制，由 `deliveredRefKeys(T) ∪ turnDeliveredRefKeys(E)` 防同版本死循环，凡夹带业务问题或不确定一律 Fail-closed 转多端 `ask_human`）、`continued` 迟到补答严格遵守 `withTicketLock(row.ticketId) → withExecutorLock(E)` 与双端防串台护栏、以及全部 11 类并发/超时/重启/ACP 临界情况的确定性闭环。

---

## 1. 前置现场（Mock 环境）

承接案例 01–07 的现场状态：
- `sess_cheng`（阿程，`driverId='dsh'`，`mode='dispatch'`，`sandboxMode='workspace-write'`）正在执行 `T-101(running, isClaimed=true)`（「实现工单导出功能」）；
- `sess_ui`（前端样式排查，`driverId='dsh'`，`mode='observe'`，`sandboxMode='workspace-write'`；当前全局开关 `settings.observeAutoApprove=false`）正在运行用户直发回合；
- `acp:opencode:ses_1`（OpenCode-重构，`driverId='acp:opencode'`，`mode='dispatch'`）正在执行 `T-301(running, isClaimed=true)`；
- 用户同时挂载了 Web GUI、看板与手机微信/QQ 远程通道（部分时刻可能**关闭了所有浏览器标签页**，仅在手机微信收消息）。

---

## 2. Chat 工具契约与三类底层交互归一

### 2.1 严格二分支交互契约与超时抽象（Driver 层归一）

| 底层机制 | DSH 信号 | ACP 信号 | Ria `ExecutorInteractionRequest` 契约 |
|---|---|---|---|
| **1. 一次性工具 / 沙箱权限审批** | `approval/request` waterfall（`prepend: true`）+ `watchTimeout` | `session/request_permission` + `$/cancel_request` | `kind: 'approval'`（`{ toolName, detail?, timeout?: { mode: 'fail_closed', remainingMs?, hold? } }`） |
| **2. 结构化审批 / 计划审阅** | `user-questions/request` waterfall（`intent.kind = 'approval' \| 'plan-review'`）+ `watchTimeout` / `holdTimeout` | `elicitation/create`（可选） | `kind: 'question'`（`intent: 'approval' \| 'plan_review'`, `questions: InteractionQuestion[]`, `timeout?: { mode: 'fail_closed', ... }`） |
| **3. 阻塞或可续答计时提问** | `user-questions/request` waterfall（`wait.timed = false \| true`；`askTimed` 双路 `ASK_TIMED_OUT` 转 `continued`） | `elicitation/create`（可选） | `kind: 'question'`（`intent: 'question'`, `questions[]`, `timeout?: { mode: 'continue_in_background' \| 'fail_closed', remainingMs?, callId?, hold? }`） |

> **关键状态机约定**（对齐 [ticket-executor-sm.md](../core/ticket-executor-sm.md) 与 [executor-driver.md](../core/executor-driver.md)）：
> - 以上交互挂起期间，对应工单**保持 `status = 'running'`**，实时卡片统一由 `Supervisor.runtime` 内存 **`LiveDecisionSlot`** 按 `requestId` 索引维护（SSE 实时推送看板与 Chat，**绝不写入 `ticket_events` 与刷新 `Ticket.version`**）；
> - 仅当 `timeout.mode === 'continue_in_background'` 前台超时转 `continued`（含重启前崩溃被 DSH `TOOL_OUTCOME_UNKNOWN` 转入者），才持久化至 `state.sqlite` 控制表 **`continued_questions`**（`{ callId (PK), ticketId (可空外键), executorId, questionsJson, createdAt }`，与 `questions[]` / `probe().continuedQuestions` 多题数组严格同构）；
> - 交互结算（允许 / 拒绝 / 回答 / 阻塞超时 `'timed_out'` / 取消 / 前台超时转 `continued`）后即移出内存 `LiveDecisionSlot`，**继续观察本轮直至 `turn_end`**——绝不把「一次审批被拒」或「阻塞超时失效」提前判死为 `blocked` 或 `failed`。

### 2.2 统一合并工具：`ria_chat_respond`

统一由单一正交工具 **`ria_chat_respond`** 承接远程工具审批与执行者提问作答（声明式线索，不要求 Chat 先查 `requestId`；仍过 Gate 核验用户原话明确授权）：

```ts
ria_chat_respond({
  responses: Array<{
    targetHint?: string          // 会话名 / 工单号 / requestId（全局仅 1 条待答/待批时可省略，自动唯一命中）
    kind?: 'approval' | 'question' // 可选；Supervisor 按当前挂起项类型自动识别
    decision?: 'allow_once' | 'reject' // 工具审批或结构化审批的明确表态（永远只允许 allow_once，绝不提供 allow_always）
    answers?: unknown            // 针对 user_question 的答案（选项标签/索引或自由文本，支持多题结构）
    note?: string                // 拒绝理由或替代方向说明（记入 audit.jsonl；支持原生理由字段的驱动直接透传，DSH approval/request 原生无 note 字段时返回 'rejected' 并同回合经 agent.inject()（origin='ria_steer'）送达模型下一步，绝不另起新 Turn 打架）
  }>,
  chatContext?: string           // 可选 ≤300 字自然语言背景线索
})
```

> **Gate 安全铁律**：
> - `ria_chat_respond` 必须核验 `RecentUserBuffer`：确认确实是**用户本人在近期消息中给出了批准/拒绝/答案意向**（严禁 Chat 在系统通知回合自行替用户点 `allow_once` 绕过审批！系统事件触发回合硬规则直接 `reject(code='invalid_intent')`）；
> - 若当前同时存在 ≥2 个待批/待答项而用户只说了模糊的「允许」未指明给谁 → Gate 返回 `reject(code='need_user_confirm')` 列出全部挂起项请用户指明。

---

## 3. 五大典型端到端流程

### 3.1 流程 A：轻量级 LLM 低风险自动代批（零打扰 + 不闪弹窗）

```text
阿程（sess_cheng, mode='dispatch'）执行 T-101，触发 bash("npm test") 审批
  │
  ├─ [Step 1] DshSessionDriver 极薄拦截 approval/request waterfall（prepend: true）→ 上抛 Supervisor.runtime
  │    · 首行 O(1) 调用 bridge.isManaged('sess_cheng')（即 isBridgeActive：未取关或仍有在途工单，所有在途工单统一处理不分叉；延长监听期由纯谓词 isTicketOwningCurrentTurn 判定，非归属回合直接透传 passthrough_to_native）→ true（否则直接 return next()，零延迟）
  │    · 通过 bridge.onInteraction 将纯请求 + fallbackToNativeUi 句柄交给 Supervisor.runtime
  │    · Supervisor.runtime 构造 LiveDecisionSlot（初始 state = 'assessing'），**此时绝不调用 fallbackToNativeUi()**（防止浏览器弹窗闪一下又消失！）
  │
  ├─ [Step 2] 极薄硬护栏（0ms，仅 4 条确定性前置）
  │    1. Inspector 只读会话任何提权 → hard_deny（绝不放行）；
  │    2. 全局审批策略为 'strict' → 跳过 LLM，直接转 ask_human；
  │    3. mode='observe' 且单一全局开关 settings.observeAutoApprove=false（不做单会话独立开关，见案例 06）→ 跳过 LLM，直接转 ask_human；
  │    4. 当前工单 accessMode='read' 或目标执行者 sandboxMode='read-only'（含未建单/observed 回合）且目标操作涉及写文件 / 改库 / 沙箱提权 / 破坏性变更 → 禁止自动代批，强制转 ask_human；
  │    · 本例 sess_cheng 为 dispatch、accessMode='write' 且策略为 default → 进入轻量级 LLM 风险评估
  │
  ├─ [Step 3] 无会话轻量 LLM 风险评估（Supervisor.judge.assessApprovalRisk，透传 request.signal）
  │    · 输入：toolName='bash', command='npm test', reason/justification,
  │            ticketGoal='实现工单导出功能', exact cwd, accessMode='write',
  │            用户审批相关长期记忆 rules
  │    · 评估中若上游 request.signal 触发 abort → 立即中断 LLM，直接收口 'cancelled'（不调 next()）
  │    · LLM 返回结构化 JSON：
  │        { risk: 'low', verdict: 'auto_allow', summary: '在工作区内运行项目测试套件', reason: '无破坏性副作用', affectedTargets: [] }
  │    · （Fail-closed：LLM 报错、超时、JSON 非法、或 risk='high' 一律降级为 verdict='ask_human'）
  │
  └─ [Step 4] 原子结案（永远只给 allow_once）
       · slot.trySettle(winner='assessing', outcome='allow_once') → 返回宿主 'allowed-once'
       · 静默写入 audit.jsonl 审计日志（**不主动向 Chat / 微信刷消息**；仅 ask_human、hard_deny 或真卡住时通知用户），不在原生 Web UI 闪弹窗，T-101 顺滑继续执行。
```

---

### 3.2 流程 B：中高风险转 `ask_human` + `LiveDecisionSlot` 多端竞速（Web / 微信 / 看板 / 原生 UI）

```text
阿程执行 T-101 遇到高危命令：bash("npx prisma migrate deploy") 或 bash("git push origin main")
  │
  ├─ [Step 1] 轻量 LLM 判 risk='high' → verdict='ask_human'
  │
  ├─ [Step 2] LiveDecisionSlot 切入 'waiting_human'，同时开放三路竞速入口（同步 CAS）
  │    · 入口 1（原生 Web UI）：用派生的 downstreamAbort 包装调用 fallbackToNativeUi({ signal: downstreamAbort.signal })；
  │        - ★ 关键保活：若用户此刻关了浏览器只在手机微信，底层 next() 会瞬间返回 'unavailable'；
  │          Slot 检测到 'unavailable' **绝不立刻结束槽位**，而是静默保持 'waiting_human' 等待入口 2/3 或上游 signal 超时！
  │    · 入口 2（Chat + 微信/QQ 通道）：推送简洁待批卡片（工单号、执行者、风险摘要、完整命令、受影响目标，并按 req.timeout 透传 remainingMs 与超时后果提示）；`[RIA_INTERACTION_CARD]` 会携带并渲染 `approval.request.detail`（toolName、arguments、DSH `req.reason` 提权/审批理由等，JSON 格式化并做长度截断），Chat 不再盲审 bash
  │    · 入口 3（看板 UI）：经 SSE 推送一键「允许一次 / 拒绝」待批卡片（源自 LiveDecisionSlot 内存投影；若含 mode='fail_closed' 且提供 hold()，用户点击进入卡片时对称调用 req.timeout.hold() 取消本次过期倒计时）
  │
  ├─ [Step 3A] 情形 1：用户在微信回复「允许阿程跑那个迁移」（Chat 先赢）
  │    · Chat 调 ria_chat_respond({ responses: [{ targetHint: '阿程', decision: 'allow_once' }] })
  │    · Gate 核验 RecentUserBuffer 确有用户明确同意 → approve
  │    · slot.trySettle(winner='chat', outcome='allow_once') 同步 CAS 胜出！
  │    · 立即执行 downstreamAbort.abort() → 经 Driver 私有 bridge.signal 通知网关下发 cancel 帧，目标会话原生 Web UI 卡片（含审批与提问）瞬间自动撤回且绝不中止已放行工具的原始 exec.signal（DSH 0.4.0-rc.1 的 api-remotes 会把共享 request 对象异步入队、api-gateway 稍后才读取 request.signal；Driver 必须把隔离 signal 保持到下游 waterfall Promise settle 后才能还原，否则网关会绑定上游 signal，Ria 胜出时原生弹窗不消失）
  │    · 从内存 LiveDecisionSlot 移除对应 requestId 槽位，向宿主返回 allow_once，记审计 audit.jsonl，Chat 回复「已放行（仅本次）」。
  │
  └─ [Step 3B] 情形 2：用户在阿程原生窗口先点了「允许」，2 秒后又在微信发「允许」（原生 UI 先赢）
      · fallbackToNativeUi() 先 resolve({ kind: 'allow_once' }) → slot.trySettle(winner='native_ui', outcome='allow_once') 同步 CAS 胜出！
      · 立即撤回看板与 Chat 待批状态、移出内存 LiveDecisionSlot 对应 requestId，记入有界 settledApprovals；
      · 若该卡片此前已通知 Chat，Supervisor 另发一条轻量 `[RIA_INTERACTION_SETTLED]`（requestId/kind/executorId/ticketId/winner/outcome），明确 winner=native_ui 且提示“不要把原生 UI 决定描述成 Chat 批准”；
       · 2 秒后微信消息触发 Chat 调 ria_chat_respond → 命中 settledApprovals 返回可读结果：
         `{ ok: false, code: 'already_decided', winner: 'native_ui', outcome: { kind: 'allow_once' } }`
       · Chat 自然告知：「这个审批你刚才已经在「阿程」原生界面允许过了，阿程正在继续执行。」
```

---

### 3.3 流程 C：可续答计时提问（`timeout.mode = 'continue_in_background'`）前台超时转 `continued` 与迟到补答

```text
阿程执行 T-101 调用 ask_user_question(timed=true)：「导出格式优先 CSV 还是 Excel？（2 分钟无回复将先按 CSV 实现）」
  │
  ├─ [Step 1] 桥接进入 LiveDecisionSlot（先过 state = 'assessing' 预评估：assessQuestion 识别为需人类拍板的业务选型问题而非纯参考资料索取 → Fail-closed 立刻切入 state = 'waiting_human'！）
  │    · 同步开放原生 UI（downstreamAbort 包装）+ 推送到 Chat / 微信 / 看板（标注为「带超时提问，超期将默认继续」；注：DSH req.wait 不自带 remainingMs，可省略或短开 attachWait 读首帧立即 abort 释放 claim，绝不空占）
  │    · T-101 保持 running，LiveDecisionSlot 登记 { kind: 'question', intent: 'question', requestId, timeout: { mode: 'continue_in_background', remainingMs?, callId } }
  │
  ├─ [Step 2] 用户 2 分钟内未回复，DSH 原生前台计时器到点（Ria 自身零定时器！）
  │    · 驱动层已统一捕获 DSH askTimed 双路超时（无浏览器 req.signal 与有浏览器 attachWait 倒计时 reject next()），
  │      向 Supervisor 交付 InteractionResolution = { kind: 'continued', callId }，并原样透抛使 DSH askTimed 返回 { pending: true, callId }，**当前 Turn 不取消，阿程继续运行**
  │    · Supervisor：
  │        - **绝不把 T-101 误判为 failed 或 blocked！**
  │        - 将 { callId (PK), ticketId: 'T-101', executorId: 'sess_cheng', questionsJson, createdAt } 写入 SQLite 控制表 continued_questions（无工单回合允许 ticketId = null）
  │        - 移出内存 LiveDecisionSlot 撤回看板即时卡，向 Chat/微信轻推送一条提示：「阿程的提问前台已超时（callId），他正在继续推进；你之后随时还可以补答。」
  │
  └─ [Step 3] 5 分钟后用户在微信补答：「还是做成 Excel 吧，带表头冻结」
       · Chat 调 ria_chat_respond({ responses: [{ targetHint: '阿程', answers: '做成 Excel，带表头冻结' }] })
        · Gate 核验通过 → Supervisor 查 continued_questions(callId) 得 row.ticketId='T-101'，严格按单向锁序 withTicketLock('T-101') → withExecutorLock('sess_cheng') 分流：
          ① 若 sess_cheng 正在跑原单 T-101（或原为 ticketId=null 无工单回合且 sess_cheng 无在跑单）：直接调用 driver.answerContinuedQuestion('sess_cheng', callId, answers) 并继续观测；
          ② 若 T-101 此刻已结算为 blocked(blockerOwner='user') 且 sess_cheng 空槽：先调用 driver.answerContinuedQuestion，并**确定性原地拉回 T-101 → running**（ticket.dispatched(trigger='human_direct')，0 LLM 分类！）追踪补答回合；
          ③ **双端防串台护栏**：若 sess_cheng 此刻正在跑另一张无关工单 T2（T2.ticketId !== row.ticketId）→ `ria_chat_respond` 拒绝直接调用 answerContinuedQuestion（防底层 steer 把 T-101 答案硬插进 T2 串台）并提示待 T2 完结或暂停后再补答；若用户改在原生 UI 补答触发 `input_committed(origin='continued_reply', callId)`，亦严禁拉回 T-101（保持 T-101 为 blocked、告警通知 Chat，绝不制造双 running 单）；
        · 无论来自 ria_chat_respond 还是原生 UI 补答，均同步核销 continued_questions 对应 callId（原生补答若 E 空槽需拉回原单时须跳出 executorLock(E) 按正序双锁复核；T-101 若被 Follow/done 核销亦一并清除）。
```

---

### 3.4 流程 D：审批被拒后的继续观测（不提前判死）与 `observe` 会话首次审批询问

1. **审批被拒（顺带透传拒绝理由 `note`），Agent 换方案跑通**：
   - 用户在微信说「拒绝那个 `git push`，让他先只做本地 commit」→ Chat 调 `ria_chat_respond({ responses: [{ targetHint: '阿程', decision: 'reject', note: '用户要求暂不 push，先仅做本地 commit' }] })`；
   - `LiveDecisionSlot` 写入 `audit.jsonl` 并返回 `'rejected'`：支持原生拒绝理由字段的驱动直接透传；在 DSH `approval/request`（原生 `ApprovalOutcome` 严格仅支持 `'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'`、无 `note` 字段）下，驱动返回 `'rejected'` 后**同回合经 `agent.inject()`（归类 `origin='ria_steer'`，异常 `turn/end` 同步 `inbox.remove()`）将 `[用户拒绝了上述工具审批并附说明：...]` 注入当前开放回合下一步**（绝不另起新 Turn 打架），确保阿程立即收到「先仅做本地 commit」的指示；
   - `T-101` **保持 `running`**（仅记入 `audit.jsonl` 与 `supervisor-events.jsonl`，不写 `ticket_events`），继续观察本轮：
      - 若阿程顺势改为仅做本地 `git commit` 并正常 `turn_end(completed)` → `TurnVerdict` 结合验收标准直接判 `done`；
      - 若阿程因被拒确实无法继续、停下来向用户说明卡点后 `turn_end` → `TurnVerdict` 自然落为 `blocked(blockerCode='need_clarification')`（派生 `blockerOwner='user'`）汇报给用户。
2. **`observe` 全局代批开关关闭时的审批**（衔接案例 06）：
   - `sess_ui`（`observe`，此时全局 `settings.observeAutoApprove=false`）触发工具审批 → 硬护栏跳过自动代批直入 `LiveDecisionSlot`；
   - 推送 Chat 审批卡片时顺带一句提示（仅首次，不反复刷屏）：“如希望后续所有仅关注会话的低风险审批都由我自动代批，回复我开启即可。”

### 3.5 流程 E：会话事件一视同仁的参考资料按需静默交付（`assessQuestion` 与 `TurnVerdict.request_references` 对称）

```text
执行者（无论 DSH 或 ACP、origin='ria' 或 'observed'、mode='dispatch' 或 'observe'）
看到 TaskBrief 文末的「可用的参考资料」目录（含已内联的重要条目及最后更新时间），需要查阅 [C-07] SQLite 迁移与锁约束：
  │
  ├─ 路径 1 · 中途调用 ask_user_question / ACP elicitation/create（kind='question', intent='question'）
  │    · 进入 LiveDecisionSlot(state='assessing')，评估期绝不调 fallbackToNativeUi()（零弹窗闪烁）；
  │    · Supervisor.judge.assessQuestion 读取允许范围（status='active', scope ∈ {'global', 'project:<workspaceId>'}；无工作区行降级仅 'global'）的目录清单，
  │      不依赖是否已挂工单，亦**不受 settings.observeAutoApprove=false 限制**（纯只读资料零副作用）；
  │    · 判定纯粹索取 [C-07] → 同步校验 'C-07@v' ∉ (deliveredRefKeys(T) ∪ turnDeliveredRefKeys(E)) 并原子占位写入 turnDeliveredRefKeys(E)；
  │    · slot.trySettle(winner='assessing', outcome={ kind: 'answer', answers })（DSH 填 custom 自由文本返回最新完整 body），
  │      记 supervisor-events.jsonl / judge-context.jsonl，执行者同 Turn 无缝继续，零打扰用户！
  │    · 若夹带业务选型问题、索取越权/已废弃（卡片附 replacedBy 提示）/本轮重复同版本资料或评估不确定 → Fail-closed 切入 waiting_human 走多端竞速！
  │
  └─ 路径 2 · 在普通文本回复中索取 [C-07] 并结束回合（turn_end）
       · TurnVerdict 判 outcome = 'request_references(['C-07'])'，同上校验范围白名单与 deliveredRefKeys(T) ∪ turnDeliveredRefKeys(E)；
       · 持单向双锁复核 deferredEvents[E] 结算窗无人类插话且会话非 busy：
           - 正常：合并 turnDeliveredRefKeys(E) 经 continueInSlot 写 pending_dispatches(payloadJson, commitSeq) → 原槽派发最新完整 body → 单同步事务删意图、
             提交 ticket.dispatched(trigger='reference_delivery', deliveredRefKeys, prevOutcome='reference_requested')、推进 lastObservedSeq 并移出 activeVerdicts（锁外排空 deferredEvents[E]，不释放槽位）；
           - 结算窗内人类已插话：落 latestReply + blocked(need_clarification) 同事务推进水位、移出 activeVerdicts 并锁外排空 deferredEvents[E]（溢出退回 replaySince）让人类消息正常进 observedSlot；
           - 投递失败：删意图、落 blocked(environment_lost) 并遵循槽位释放不变量。
```

---

## 4. 全部 11 类临界情况确定性处理矩阵

| # | 临界场景 | 底层实际行为 | Ria 确定性处理（零定时器） |
|---|---|---|---|
| **1** | **LLM 评估期间（`assessApprovalRisk / assessQuestion`），宿主超时或用户中止 Turn** | `request.signal` 携结构化 `InteractionAbortReason` 触发 abort | `LiveDecisionSlot` 自 `assessing` 创建起即受同步 CAS 管控，透传 `request.signal` 立即中断、不调 `fallbackToNativeUi()`、不弹窗，并严格按 `signal.reason` 精确分流收口 `'continued'`（写 `continued_questions`）/ `'timed_out'`（写审计+提示）/ `'cancelled'` |
| **2** | **Chat 批准与用户在原生会话点击同时发生** | 同微任务竞争 `LiveDecisionSlot` | `slot.trySettle()` 同步 CAS，先入者唯一胜出；后到侧收到撤回或可读的 `already_decided`，状态与审计严格一次 |
| **3** | **用户关闭所有浏览器，仅手机微信在线** | 无活跃前端时 `dsh-api-remotes` 的 `next()` 瞬间返回 `'unavailable'` | Slot 忽略 `'unavailable'` 继续挂起等待 Chat/微信/看板或上游 `request.signal` 取消，避免手机端来不及点就被瞬间拒绝 |
| **4** | **两类超时机制精确分流**（`continue_in_background` vs `fail_closed`） | ① `askTimed` 双路超时（无浏览器 `req.signal` / 有浏览器 `attachWait` reject）映射到 `continued`；<br>② 阻塞提问 / 提权审批超时（`watchTimeout` 到期，未调 `hold()`）失效 | ① `timeout.mode === 'continue_in_background'` → 写入 `continued_questions`（允许 `ticketId=null`）、撤回即时卡并轻提示 Chat/微信，工单留 `running` 追踪（见流程 C 三路防串台）；<br>② `timeout.mode === 'fail_closed'`（或工具审批超时）→ **绝不转 `continued`**，同步 CAS 收口为 **`'timed_out'`**（Fail-closed）、立即撤卡、写 `audit.jsonl` 并发「[已超时]」同步提示，工单仍保持 `running` 观测后续；用户在看板点击进入卡片即调 `req.timeout.hold()` 对称取消本次倒计时；Turn 中止 / ACP `$/cancel_request` 收口 `'cancelled'` |
| **5** | **`approval/asked` 与 `approval/request` 时序交错 / 迟到 `decided`** | 先写 `asked`，再走 waterfall，最后写 `decided` | 以 `LiveDecisionSlot` + `approval/decided` 闭合为准；已终结请求记入有界 `settledApprovals`（防内存泄漏），迟到事件幂等忽略 |
| **6** | **审批被拒后 Agent 换方案继续跑完 Turn** | 工具报错但 Turn 继续直至 `turn_end(completed)` | 拒绝后保持 `running` 继续观测，不提前锁死 `blocked`，交由最终 `turn_end + TurnVerdict` 真实结算 |
| **7** | **审批/提问挂起期间用户暂停/取消工单、确认 ACP `interruptAndContinue` 或 `unfollow` 会话** | Chat 提交 `ria_chat_stop(mode='pause'\|'cancel')`、`steer(interruptAndContinue)` 或 `ria_chat_scope(unfollow)` | **`pause / cancel` 工单**：Slot 主动 `trySettle(winner='stop', outcome='reject')` + `downstreamAbort.abort()` 撤弹窗并中止 Turn；<br>**ACP `interruptAndContinue`**：双锁发 `session/cancel` 前先同步结清 `E` 上全部挂起 `LiveDecisionSlot`（含 `assessing`）为 `'cancelled'` 解除 RPC 阻塞并撤卡；<br>**`unfollow` 会话**（案例 06）：仅撤回 Chat/看板卡片、**绝不误拒**，返回 `'passthrough_to_native'` 静默放手交给已打开的原生 UI 继续处理 |
| **8** | **审批或 `continued` 问答挂起期间 `dsh web` 重启** | 内存中 waterfall 与 `LiveDecisionSlot` 丢失（`askTimed` 若在等待期崩溃则被 DSH `TOOL_OUTCOME_UNKNOWN` 转入 `continued`） | `reconcileDriver` 按已落库水位 `lastObservedSeq` 回放：已落 `decided + turn_end` 则补正常结算；审批真随进程丢失则明确转 `blocked(blockerCode='environment_lost')` 并通知 Chat；同时将 `probe().continuedQuestions` 与本地 `continued_questions`（外键 `DEFERRABLE INITIALLY DEFERRED`）双向对账补齐（兼容无工单 `ticketId=null`），跨重启按单向锁序 `withTicketLock(row.ticketId) → withExecutorLock(E)` 承接补答（双端防 `T2` 串台） |
| **9** | **外部 ACP Agent 发起 `session/request_permission` / `elicitation/create`** | 无 DSH 原生 UI，选项可能含 `allow_always` | 复用同一套 `LiveDecisionSlot(state='assessing')`（`approval` 走 4 条硬护栏 + `assessApprovalRisk`，`elicitation` 走 `assessQuestion` 含参考资料静默按需交付；无 `fallbackToNativeUi` 分支，需人审项由 Chat/微信/看板接单）；批准一律**硬编码映射为 `allow_once`**（永不选 `allow_always`）；ACP 进程退出或 `$/cancel_request`（`{ kind: 'peer_cancelled' }`）自动收口 `'cancelled'` |
| **10** | **同一次 Turn 内出现多个工具审批，或同时存在多个会话待批** | DSH 串行或并行发起不同 `requestId` | 每个 `requestId` 独立持有各自的内存 `LiveDecisionSlot` 实例共存（不写入 `ticket_events`）；暂停/取消/重启/ACP `interruptAndContinue` 遍历结清该执行者全部挂起槽位；若多待批项同时挂起而用户未指明对象，Gate `reject(code='need_user_confirm')` 列出清单防止误批 |
| **11** | **执行者在同 Turn 内并行或重复调用 `ask_user_question` 索取同一版本参考资料，或混合询问业务决策** | 两次请求同一 `${cognitionId}@${version}` 或既要资料又要拍板 | `LiveDecisionSlot` 在静默应答前对 `deliveredRefKeys(T) ∪ turnDeliveredRefKeys(E)` 做同步原子检查与占位：重复索取同版本、索取越权/已废弃（卡片附 `replacedBy` 提示）或夹带业务决策一律 Fail-closed 转多端 `ask_human` 绝不死循环；若随后该单走 `TurnVerdict.request_references` 则自动归并 `turnDeliveredRefKeys(E)` 入 `AttemptRecord.deliveredRefKeys` 防跨路径乒乓循环 |
