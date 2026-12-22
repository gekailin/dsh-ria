# 案例 08：审批与带超时提问（多端竞速、轻量 LLM 代批与临界情况）

> **典型用户原话**：
> - **低风险静默代批**（无须打扰用户）：阿程在跑 `T-101` 时请求执行 `npm test` → 轻量 LLM 判低风险直接 `allow_once` 放行，仅留审计日志；
> - **Chat / 微信远程审批**：「允许刚才阿程跑数据库迁移脚本」 / 「拒绝那个 `git push`，让他先只在本地提交」；
> - **批量回复或直接答复执行者提问**：「回答阿程：导出格式优先 CSV，日期统一 ISO-8601」；
> - **原生 UI 抢先点击**：用户正好开着阿程的原生会话窗口顺手点了「允许」，随后又在微信里说「允许」→ Chat 明确告知已在原生界面处理完成，不重复下发；
> - **带超时提问前台转后台（`wait.timed = true`）**：用户 2 分钟没回，DSH 原生倒计时结束、问题转 `continued`、阿程继续跑，5 分钟后用户在微信补答 → 经 `ctx.userQuestions.answer` 精准投递。
>
> **状态**：已定稿（与 [architecture.md](../architecture.md) 同步）
> **涉及要点**：合并后的正交工具 **`ria_chat_respond`**（统一承接工具审批、结构化审批卡/计划审阅与 `ask_user_question` 作答；拒绝时支持透传 `note` 作为拒绝理由给执行者）、严格**零定时器红线**（所有倒计时与超时均由 DSH 原生或 ACP 提供，Ria 仅消费 `AbortSignal` 与事件）、审批/提问期间工单**始终停留在 `running`（按 `requestId` 维护轻量投影数组 `pendingInteractions[]`，原生支持单 Turn 并行多待批项，绝不切 `blocked`）**、轻量级 LLM 风险评估（`Supervisor.judge.assessApprovalRisk`，绑定 `request.signal`、永远只放行 `allow_once`、自动放行静默入 `audit.jsonl` 不刷屏 Chat、遵循案例 06 的单一全局开关 `settings.observeAutoApprove` 门控）、统一归属 `Supervisor.runtime` 的单次性原子多端竞速槽 **`LiveDecisionSlot`**（`ExecutorDriver` 纯透传 `fallbackToNativeUi` 句柄；同步 CAS 保证唯一胜者 + 无前端 `'unavailable'` 保活等待手机端）、以及全部 10 类并发/超时/重启/ACP 临界情况的确定性闭环。

---

## 1. 前置现场（Mock 环境）

承接案例 01–07 的现场状态：
- `sess_cheng`（阿程，`driver='dsh'`，`mode='dispatch'`）正在执行 `T-101(running, claimedAt!=null)`（「实现工单导出功能」）；
- `sess_ui`（前端样式排查，`driver='dsh'`，`mode='observe'`；当前全局开关 `settings.observeAutoApprove=false`）正在运行用户直发回合；
- `acp_opencode_1`（OpenCode-重构，`driver='acp'`，`mode='dispatch'`）正在执行 `T-301(running, claimedAt!=null)`；
- 用户同时挂载了 Web GUI、看板与手机微信/QQ 远程通道（部分时刻可能**关闭了所有浏览器标签页**，仅在手机微信收消息）。

---

## 2. Chat 工具契约与三类底层交互归一

### 2.1 三类底层交互统一桥接（Driver 层归一）

| 底层机制 | DSH 信号 | ACP 信号 | Ria 归一化事件 |
|---|---|---|---|
| **1. 一次性工具审批** | `approval/request` waterfall（`prepend: true`）+ `approval/asked` / `approval/decided` | `session/request_permission` | `approval_request` / `approval_settled` |
| **2. 结构化审批 / 计划审阅** | `user-questions/request` waterfall（`intent.kind = 'approval' \| 'plan-review'`） | *(如工具自定义提问)* | `user_question(kind='approval'\|'plan_review')` / `user_question_settled` |
| **3. 阻塞或带超时提问** | `user-questions/request` waterfall（`wait.timed = false \| true`，超时转 `continued`） | *(同上)* | `user_question(timed?)` / `user_question_settled` |

> **关键状态机约定**（对齐 [ticket-executor-sm.md](../core/ticket-executor-sm.md)）：
> - 以上三类交互挂起期间，对应工单**保持 `status = 'running'`**，按 `requestId` 刷新轻量投影数组 `running.pendingInteractions[]`（每项含 `{ kind: 'approval' | 'question', requestId, callId?, summary, options?, timed?, continued: boolean, createdAt }`）；
> - 交互结算（允许 / 拒绝 / 回答 / 取消 / 前台超时转 `continued`）后，清除（或更新 `continued=true`）投影，**继续观察本轮直至 `turn_end`**——绝不把「一次审批被拒」提前判死为 `blocked` 或 `failed`。

### 2.2 统一合并工具：`ria_chat_respond`

统一由单一正交工具 **`ria_chat_respond`** 承接远程工具审批与执行者提问作答（声明式线索，不要求 Chat 先查 `requestId`；仍过 Gate 核验用户原话明确授权）：

```ts
ria_chat_respond({
  responses: Array<{
    targetHint?: string          // 会话名 / 工单号 / requestId（全局仅 1 条待答/待批时可省略，自动唯一命中）
    kind?: 'approval' | 'question' // 可选；Supervisor 按当前挂起项类型自动识别
    decision?: 'allow_once' | 'reject' // 工具审批或结构化审批的明确表态（永远只允许 allow_once，绝不提供 allow_always）
    answers?: unknown            // 针对 user_question 的答案（选项标签/索引或自由文本，支持多题结构）
    note?: string                // 拒绝理由或替代方向说明（拒绝审批时优先透传给宿主审批接口返回给执行者，不额外强发 steer 打架）
  }>,
  chatContext?: string           // 可选 ≤300 字自然语言背景线索
})
```

> **Gate 安全铁律**：
> - `ria_chat_respond` 必须核验 `RecentUserBuffer`：确认确实是**用户本人在近期消息中给出了批准/拒绝/答案意向**（严禁 Chat 在系统通知回合自行替用户点 `allow_once` 绕过审批！系统事件触发回合硬规则直接 `reject(code='invalid_intent')`）；
> - 若当前同时存在 ≥2 个待批/待答项而用户只说了模糊的「允许」未指明给谁 → Gate 返回 `reject(code='need_user_confirm')` 列出全部挂起项请用户指明。

---

## 3. 四大典型端到端流程

### 3.1 流程 A：轻量级 LLM 低风险自动代批（零打扰 + 不闪弹窗）

```text
阿程（sess_cheng, mode='dispatch'）执行 T-101，触发 bash("npm test") 审批
  │
  ├─ [Step 1] DshSessionDriver 极薄拦截 approval/request waterfall（prepend: true）→ 上抛 Supervisor.runtime
  │    · 首行 O(1) 调用 bridge.isManaged('sess_cheng')（即 isBridgeActive：未取关或仍有在途工单，所有在途工单统一处理不分叉；延长监听期无关回合直接透传 next()）→ true（否则直接 return next()，零延迟）
  │    · 通过 bridge.onInteraction 将纯请求 + fallbackToNativeUi 句柄交给 Supervisor.runtime
  │    · Supervisor.runtime 构造 LiveDecisionSlot（初始 state = 'assessing'），**此时绝不调用 fallbackToNativeUi()**（防止浏览器弹窗闪一下又消失！）
  │
  ├─ [Step 2] 极薄硬护栏（0ms，仅 4 条确定性前置）
  │    1. Inspector 只读会话任何提权 → hard_deny（绝不放行）；
  │    2. 全局审批策略为 'strict' → 跳过 LLM，直接转 ask_human；
  │    3. mode='observe' 且单一全局开关 settings.observeAutoApprove=false（不做单会话独立开关，见案例 06）→ 跳过 LLM，直接转 ask_human；
  │    4. 当前工单 accessMode='read' 且目标操作涉及写文件 / 改库 / 变更副作用 → 禁止自动代批，强制转 ask_human；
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
       · slot.trySettle(winner='auto_llm', outcome='allow_once') → 返回宿主 'allowed-once'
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
  │    · 入口 2（Chat + 微信/QQ 通道）：推送简洁待批卡片（工单号、执行者、风险摘要、完整命令、受影响目标）
  │    · 入口 3（看板 UI）：经 SSE 推送一键「允许一次 / 拒绝」待批卡片（刷新 ticket.pendingInteractions[]）
  │
  ├─ [Step 3A] 情形 1：用户在微信回复「允许阿程跑那个迁移」（Chat 先赢）
  │    · Chat 调 ria_chat_respond({ responses: [{ targetHint: '阿程', decision: 'allow_once' }] })
  │    · Gate 核验 RecentUserBuffer 确有用户明确同意 → approve
  │    · slot.trySettle(winner='chat', outcome='allow_once') 同步 CAS 胜出！
  │    · 立即执行 downstreamAbort.abort() → 经 Driver 私有 bridge.signal 通知网关下发 cancel 帧，目标会话原生 Web UI 卡片（含审批与提问）瞬间自动撤回且绝不中止已放行工具的原始 exec.signal
  │    · 按 requestId 从 T-101.pendingInteractions[] 移除对应项，向宿主返回 'allowed-once'，记审计，Chat 回复「已放行（仅本次）」。
  │
  └─ [Step 3B] 情形 2：用户在阿程原生窗口先点了「允许」，2 秒后又在微信发「允许」（原生 UI 先赢）
       · fallbackToNativeUi() 先 resolve({ status: 'allowed_once' }) → slot.trySettle(winner='native_ui', outcome='allow_once') 同步 CAS 胜出！
       · 立即撤回看板与 Chat 待批状态、按 requestId 移除 T-101.pendingInteractions[] 对应项，记入有界 settledApprovals；
       · 2 秒后微信消息触发 Chat 调 ria_chat_respond → 命中 settledApprovals 返回可读结果：
         `{ status: 'already_decided', winner: 'native_ui', outcome: 'allow_once' }`
       · Chat 自然告知：「这个审批你刚才已经在「阿程」原生界面允许过了，阿程正在继续执行。」
```

---

### 3.3 流程 C：带超时的用户提问（`wait.timed = true`）前台超时转 `continued` 延迟作答

```text
阿程执行 T-101 调用 ask_user_question(timed=true)：「导出格式优先 CSV 还是 Excel？（2 分钟无回复将先按 CSV 实现）」
  │
  ├─ [Step 1] 桥接进入 LiveDecisionSlot（state = 'waiting_human'，不做 LLM 代答！）
  │    · 同步开放原生 UI（downstreamAbort 包装）+ 推送到 Chat / 微信 / 看板（标注为「带超时提问，超期将默认继续」）
  │    · T-101 保持 running，pendingInteractions[] 压入 { kind: 'question', requestId, callId, timed: true, continued: false }
  │
  ├─ [Step 2] 用户 2 分钟内未回复，DSH 原生前台计时器到点（Ria 自身零定时器！）
  │    · DSH 中止本次 waterfall 的 request.signal，向工具返回 `{ pending: true, callId }`，
  │      该问题在宿主内转为 `continued` 状态，**当前 Turn 不取消，阿程继续运行**
  │    · Ria 的 LiveDecisionSlot 精确核验 `req.timed === true && req.signal.reason?.code === 'ASK_TIMED_OUT'` 判定为 `continued`（Driver 随后**必须原样透抛 `req.signal.reason`** 使 DSH `askTimed` 映射返回 `{ pending: true, callId }`；若为 Turn 中止 `ASK_ABORTED` 或普通阻塞提问 `timed !== true` 超时则按 `'cancelled'` 收口）：
  │        - **绝不把 T-101 误判为 failed 或 blocked！**
  │        - 保留该条 `continued` 待答索引（记录 `executorId, callId, question, createdAt`），
  │          将 pendingInteractions[] 中该 requestId 项更新为 continued = true（或转为可迟到作答项）
  │        - 向 Chat 轻推送一条提示：「阿程的提问前台已超时，他正在继续推进；你之后随时还可以补答。」
  │
  └─ [Step 3] 5 分钟后用户在微信补答：「还是做成 Excel 吧，带表头冻结」
       · Chat 调 ria_chat_respond({ responses: [{ targetHint: '阿程', answers: '做成 Excel，带表头冻结' }] })
       · Gate 核验通过 → Supervisor 识别目标为 `continued` 待答项，调用 **`driver.answerContinuedQuestion(executorId, callId, answers)`**（底层走宿主 **`ctx.userQuestions.answer`**）
       · 若用户是在阿程原生窗口直接补答 → DshSessionDriver 监听 `user/message(source.kind='user-question-reply')` 自动核销该条 `continued` 记录；
       · 若阿程已在补答前结束或该 `callId` 已在宿主过期 → 返回清晰提示，由 Chat 建议改为正常 `steer` 或开 Follow 单。
```

---

### 3.4 流程 D：审批被拒后的继续观测（不提前判死）与 `observe` 会话首次审批询问

1. **审批被拒（顺带透传拒绝理由 `note`），Agent 换方案跑通**：
   - 用户在微信说「拒绝那个 `git push`，让他先只做本地 commit」→ Chat 调 `ria_chat_respond({ responses: [{ targetHint: '阿程', decision: 'reject', note: '用户要求暂不 push，先仅做本地 commit' }] })`；
   - `LiveDecisionSlot` 返回 `'rejected'` 并将 `note` 透传给宿主审批接口（若宿主支持理由字段则直接随工具拒绝结果带回给阿程；**不额外强发 `steer`**，避免与拒绝回执打架；若宿主不支持透传且后续仍需补指令，再由标准 `steer` 补充）；
   - `T-101` **保持 `running`**（仅记一条 `approval_denied` 事件与审计），继续观察本轮：
     - 若阿程顺势改为仅做本地 `git commit` 并正常 `turn_end(completed)` → `TurnVerdict` 结合验收标准直接判 `done`；
     - 若阿程因被拒确实无法继续、停下来向用户说明卡点后 `turn_end` → `TurnVerdict` 自然落为 `blocked(waitingOn='user')` 汇报给用户。
2. **`observe` 全局代批开关关闭时的审批**（衔接案例 06）：
   - `sess_ui`（`observe`，此时全局 `settings.observeAutoApprove=false`）触发工具审批 → 硬护栏跳过自动代批直入 `LiveDecisionSlot`；
   - 推送 Chat 审批卡片时顺带一句提示（仅首次，不反复刷屏）：“如希望后续所有仅关注会话的低风险审批都由我自动代批，回复我开启即可。”

---

## 4. 全部 10 类临界情况确定性处理矩阵

| # | 临界场景 | 底层实际行为 | Ria 确定性处理（零定时器） |
|---|---|---|---|
| **1** | **LLM 评估期间，宿主超时或用户中止 Turn** | `request.signal` 触发 abort | `assessApprovalRisk` 透传 `request.signal` 立即中断，不调 `fallbackToNativeUi()`、不弹窗、不落 `blocked`，直接收口 `'cancelled'` 并记审计 |
| **2** | **Chat 批准与用户在原生会话点击同时发生** | 同微任务竞争 `LiveDecisionSlot` | `slot.trySettle()` 同步 CAS，先入者唯一胜出；后到侧收到撤回或可读的 `already_decided`，状态与审计严格一次 |
| **3** | **用户关闭所有浏览器，仅手机微信在线** | 无活跃前端时 `dsh-api-remotes` 的 `next()` 瞬间返回 `'unavailable'` | Slot 忽略 `'unavailable'` 继续挂起等待 Chat/微信/看板或上游 `request.signal` 取消，避免手机端来不及点就被瞬间拒绝 |
| **4** | **带超时提问（`wait.timed=true`）前台超时** | 宿主以 `UserQuestionError('ASK_TIMED_OUT')` 中止 `signal`，waterfall 抛出后由 `askTimed` 映射返回 `{ pending: true, callId }`、Turn 不中断 | `req.timed === true && reason.code === 'ASK_TIMED_OUT'` → Slot 置 `continued` 登记待答项、Driver 透抛 `reason` 让 DSH 返回 `{ pending: true, callId }`，保持 `running` 不标失败（Turn 中止 `ASK_ABORTED` 或阻塞提问 `timed!==true` 超时收口 `'cancelled'`）；迟到回答走 `driver.answerContinuedQuestion`（底层 `ctx.userQuestions.answer`），原生回复靠 `user-question-reply` 事件核销 |
| **5** | **`approval/asked` 与 `approval/request` 时序交错 / 迟到 `decided`** | 先写 `asked`，再走 waterfall，最后写 `decided` | 以 `LiveDecisionSlot` + `approval/decided` 闭合为准；已终结请求记入有界 `settledApprovals`（防内存泄漏），迟到事件幂等忽略 |
| **6** | **审批被拒后 Agent 换方案继续跑完 Turn** | 工具报错但 Turn 继续直至 `turn_end(completed)` | 拒绝后保持 `running` 继续观测，不提前锁死 `blocked`，交由最终 `turn_end + TurnVerdict` 真实结算 |
| **7** | **审批挂起期间用户暂停/取消工单或 `unfollow` 会话** | Chat 提交 `ria_chat_stop(mode='pause'\|'cancel')` 或 `ria_chat_scope(unfollow)` | **`pause / cancel` 工单**：Slot 主动 `trySettle(winner='system_cancel', outcome='reject')` + `downstreamAbort.abort()` 撤弹窗并中止 Turn；<br>**`unfollow` 会话**（案例 06）：仅撤回 Chat/看板卡片、**绝不误拒**，返回 `'passthrough_to_native'` 静默放手交给已打开的原生 UI 继续处理 |
| **8** | **审批或 `continued` 问答挂起期间 `dsh web` 重启** | 内存中 waterfall 与 `LiveDecisionSlot` 丢失 | `reconcileOnBoot` 按 `lastObservedSeq` 回放：已落 `decided + turn_end` 则补正常结算；审批真随进程丢失则明确转 `blocked(environment, blockerCode='environment_lost')` 并通知 Chat；跨重启存活的 `continued` 问答仍可由 `driver.answerContinuedQuestion` 承接 |
| **9** | **外部 ACP Agent 发起 `session/request_permission`** | 无 DSH 原生 UI，选项可能含 `allow_always` | 复用同一套 `assessApprovalRisk` + `LiveDecisionSlot`（无 `fallbackToNativeUi` 分支，由 Chat/微信/看板接单）；批准一律**硬编码映射为 `allow_once`**（永不选 `allow_always`）；ACP 进程退出或 `$/cancel_request` 自动收口 `'cancelled'` |
| **10** | **同一次 Turn 内出现多个工具审批，或同时存在多个会话待批** | DSH 串行或并行发起不同 `requestId` | 每个 `requestId` 独立持有各自的 `LiveDecisionSlot` 并以数组项共存于 `Ticket.pendingInteractions[]`；暂停/取消/重启按全部项遍历结清；若多待批项同时挂起而用户未指明对象，Gate `reject(code='need_user_confirm')` 列出清单防止误批 |
