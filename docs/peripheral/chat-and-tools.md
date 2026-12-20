# 外围设计 · Chat 层与收敛工具面（`lib/chat/`）

> **隶属**：[总体架构](../architecture.md) · 外围设计
> **关联文档**：[Supervisor 控制面](../core/supervisor-control.md) · [存储抽象层与领域模型](../core/storage-and-model.md) · [看板 / 通道 / ACP 扩展](board-channels-acp.md)

Chat 是全局唯一面对用户的常驻 DSH 会话，负责自然语言沟通、澄清、进度汇报与待拍板选项呈现。**严禁直写 SQLite、严禁直连 Executor 或调用 `injectUserMessage`**；所有写操作统一封装为声明式 Intent 提交给 `Supervisor`。

---

## 1. `RecentUserBuffer`（内存热更新，仅重启冷启动回填一次）

- **数据结构**：固定上限环形缓冲（默认保留最近 **10 条**真实人类用户消息，总字符上限 **12,000**），每条 `{ seq, turn, at, channel: 'web' | 'wechat' | 'qq' | 'board', text, attachments }`，并记录当前 `activeTurn`、`isHumanTurn: boolean`（所有 DSH `source.kind === 'schedule'` 消息——含 `[SCHEDULE REMINDER]` 与原生 UI 改动产生的 `[SCHEDULE CHANGE]`——恒过滤且保持 `isHumanTurn = false`，仅当本回合真实领取了人类消息时才为 `true`），以及 **`activeTurnWakePlanIds: Set<string>`**（**严禁在通知入队时写入，仅在 `agent/pre-step` 依据本回合实际 `claimed` 到的 `UserMessage[]`（`[RIA_PLAN_SCHEDULE]` 与 Supervisor 出站 `messageId → wakePlanIds[]` 映射表）按 `turn` 精确派生**，于 `turn/end` 清空并回收映射项，杜绝并发回合串台或误拒）。
- **运行期内存自动更新（0 次日志读）**：
  - 实时订阅 Chat 会话 `session/event`，仅采集人类 `user/message`（过滤系统/宿主通知注入）；
  - 即使 Chat 会话发生 context compaction，内存缓冲仍保留完整近期原话；仅在 Chat `sessionId` 重建时重置缓冲。
- **重启冷启动回填一次**：
  - 维护 `hydrated: boolean` 与单例 `hydrationPromise`；
  - 进程启动后首次提审时若 `!hydrated`，调用一次 `sessionController.events()` 从尾部回填最近 10 条人类消息，按 `seq` 与启动期实时捕获的消息去重合并，置 `hydrated = true`；此后正常运行时不再读日志。

---

## 2. 收敛后的 Chat 工具面（8 核心正交工具 + 1 调试工具 + 1 宿主只读工具）

所有核心写工具参数均为**声明式 Hint**（用户已直呼名称时 Chat 直接提审，**不无谓预调** `ria_chat_query`），并统一支持可选自然语言 **`chatContext?: string`**（≤300 字，传达近期对话约定、别名、目录/归档意向或显式主题命名，由 Gate 结合 `RecentUserBuffer` 独立核实）：

| 工具 | 职责 | 门禁层级 | 签名摘要 |
|---|---|---|---|
| **`ria_chat_query`** | Ria 领域多视角只读查询 | 不过 Gate | `({ queries: Array<{ view: 'workspaces' \| 'sessions' \| 'tickets' \| 'topics' \| 'plans' \| 'cognition', filter?, limit?, includeReply?: boolean, includeLog?: boolean, planStateAtSeq?: number }> })`（`sessions` 返回 `sandboxMode / pinnedTags / negTags / roleNote`；`plans` 联查 `Topic.title / trigger / lastEventSeq` 及关联单；`includeLog=true` 可读 `ticket_events / plan_events` 只追加日志；`planStateAtSeq` 可按日志号还原历史快照） |
| **`ria_chat_scope`** | 声明式纳管与执行者组建（接管 / 仅关注 / 取关 / 关注代批开关 / 新建专用执行者） | 先展开 + LLM Gate | `({ ops: Array<{ action: 'takeover' \| 'observe' \| 'unfollow' \| 'set_observe_auto_approve' \| 'create_executor', targetType?: 'all_workspaces' \| 'workspaces' \| 'sessions' \| 'auto', targets?: string[], forceRecon?: boolean, enabled?: boolean, workspaceHint?: string, driverHint?: string, title?: string, roleNote?: string, pinnedTags?: string[], negTags?: string[], modelHint?: string, model?: { provider?: string; model?: string; reasoningEffort?: string }, sandboxMode?: 'read-only' \| 'workspace-write' \| 'danger-full-access', mode?: 'dispatch' \| 'observe' }>, chatContext? })` |
| **`ria_chat_plan`** | **统一计划与待办入口**（无独立 `title`、复用 `Topic.title`；`pending` 为纯待办 Todo 恒 `trigger === null`；`active` 承接即时动态推进及 `schedule / on_boot / on_tickets / on_driver_ready` 条件触发） | 创建/切入 `active` 必过 `isHumanTurn` + Gate；系统回调回合仅可更新当前唤醒 `active` 计划 `notes`、标 `done` 或按既定计划设下一阶段 `trigger` | `({ ops: Array<{ action: 'create' \| 'update' \| 'set_status' \| 'set_trigger' \| 'clear_trigger', planId?, topicId?, topicTitle?, notes?, status?: 'pending' \| 'active' \| 'paused' \| 'done' \| 'cancelled', reason?, workspaceHint?, trigger?: { kind: 'schedule' \| 'on_boot' \| 'on_tickets' \| 'on_driver_ready', once?: boolean, timing?: ScheduleTiming, watchTicketHints?: string[], mode?: 'all' \| 'any', match?: 'done' \| 'terminal', condition?: string, driverHint?: string } }>, chatContext? })` |
| **`ria_chat_tickets`** | **双桶即时工单入口**（只建当下真正要执行的单 + 既有单维护：`update / steer / cancel / reopen / mark_reviewed`；带 `planId` 建单期一次性固化当时 `planEventSeq` 与 `plan.topicId`，不可改绑） | `mark_reviewed` 0 LLM；系统回调 `create` 须命中 `active` + 可执行态（非 `'armed'`）+ `activeTurnWakePlanIds`；其余过 Gate（建单合并 Phase A） | `({ create?: [{ goal, acceptance?, workspaceHint?, executorHint?, followsHint?, planId?, attachments? }], actions?: [{ action: 'update' \| 'steer' \| 'cancel' \| 'reopen' \| 'mark_reviewed', ticketId, message?, reason?, patch? }], chatContext? })` |
| **`ria_chat_stop`** | **独立高优先级叫停与急停入口**（单单 / 执行者 / 工作区或最近项目「停」 / 全停，含无工单活跃会话中止；默认 `pause`） | `isHumanTurn` + 目标精确、显式全停或 `scope='workspace'` 省略 `target`（默认最近活跃项目）的 `pause` 均走 **0 LLM 毫秒快门禁**；显式目标多义或 `cancel` 过 LLM Gate | `({ mode: 'pause' \| 'cancel', scope: 'ticket' \| 'executor' \| 'workspace' \| 'all', target?: string, includeQueued?: boolean, reason?: string, chatContext? })` |
| **`ria_chat_forward`** | 严守逐字忠实的原文直接转发 | 两级严格防绕过 Gate | `({ target, content, attachments?, chatContext? })` |
| **`ria_chat_respond`** | 合并远程工具审批 + 提问/续答作答 | 硬规则拦截非人回合 + LLM Gate | `({ responses: [{ targetHint?, kind?, decision?: 'allow_once' \| 'reject', answers?, note? }], chatContext? })` |
| **`ria_chat_memory`** | 纯自然语言长期记忆直写 + 反思草稿审查 | 预检模型 + LLM Gate | `({ ops: [{ action: 'upsert' \| 'approve_draft' \| 'retire', ... }], chatContext? })` |
| **`ria_chat_debug`** | 合并运维调试与应急授权（原 `debug + grant`） | 持久化设置开关（`settings.debugToolsEnabled`，重启不重置）+ 用户显式要求 + `audit.jsonl` | 经 `ExecutorDriver`（`updateSession / archive / compact`）按 `driverId` 路由，支持本机及未来远程 DSH 会话的**改标题 / 调模型与思考强度 / 调权限 / 归档 / 触发上下文压缩**；**不设 TTL 自动回滚**；触发压缩严格复用目标宿主原生 `/compact` 的当前会话模型解析路径 |

> **`ria_chat_stop` vs `ria_chat_tickets.actions[cancel]` 清晰分工**：
> - 任何独立的暂停、取消、范围急停或中止无工单会话 → 一律走 **`ria_chat_stop`**（结构单一极简、模型零填错、`pause` 毫秒刹车）；
> - `ria_chat_tickets.actions` 彻底去掉 `pause` 与 `stopScope`，仅保留单单 `cancel` 供「取消在跑老单 + 建 Follow 新单」的**同批双桶原子换方案**（如案例 04）使用。
>
> **同回合先建计划再立即派首单约定**：若用户同时要求建立 `Plan` 并立即派第 1 张工单，Chat 先调 `ria_chat_plan` 取得新铸造的 `planId`（与 `topicId`、`lastEventSeq`），再在下一步调用 `ria_chat_tickets(create)` 传入该 `planId`——存储层自动关联 `plan.topicId` 并固化写入 `ticket.planEventSeq = plan.lastEventSeq`。

---

## 3. 宿主运行时只读工具与外围弱耦合扩展边界（严控工具面膨胀）

以下能力与 Ria 核心状态机弱耦合，不混入上述 8 个核心领域工具，按需挂载且严控数量：

1. **统一宿主运行时只读工具 `ria_host_query`**（合并 `transcript` 与 `models`，不过 Gate）：
   - `ria_host_query({ kind: 'transcript', target, maxChars? })`：透传 `ExecutorDriver.readTranscript`，供用户查看某执行者完整报错或近几轮原文；
   - `ria_host_query({ kind: 'models', driverId? })`：经 `ExecutorDriver.listModels()` 查询指定驱动主机（默认本机 `'dsh'`，也可按需汇总已注册驱动）当前已授权的可用模型目录，不绕过驱动层直连本机 `ctx`。
2. **阶段 3 外围能力严格克制**（详见 [看板 / 通道 / ACP 扩展](board-channels-acp.md)）：
   - 仅保留微信 / QQ 本地图片与文件外发（强制 `.env / *.pem / *.key / .ssh/**` 敏感黑名单）+ 通道推送暂停开关 + 定期反思手动触发/调频入口；
   - **明确不在核心 8 工具中散落杂项会话 CRUD**：按角色分工在目标工作区批量组建专用执行者（如指定名称、分工、模型、只读权限）统一归口于 **`ria_chat_scope(create_executor)`**，而日常偶发修改既有会话的改标题 / 换模型 / 调权限 / 归档 / 触发压缩统一收敛于受开关与审计保护的 **`ria_chat_debug`**（无 TTL）。

---

## 4. 通知呈现与防失忆约定

> **统一动向完备不变量（让 Chat 掌握已纳管执行者的全部动向）**：
> - **用户发给执行者的消息（输入侧，三路互斥且完备）**：对已纳管执行者（`mode = 'dispatch' | 'observe'`，`isEnrolled = true`），每一条用户侧消息要么由 **Chat 自己通过派单/`steer`/`ria_chat_forward` 发出**（Chat 已天然知情，不回声通知），要么由用户原生直发经 `observedSlot` 建单/续跑后**通过 Ticket 通知到 Chat**，要么（凡用户原生直发且**未建单 / 未续跑老单**）直接经 **`session_user_message`** 通知到 Chat；
> - **执行者的回复（输出侧，二路互斥且完备）**：已纳管执行者的每一次 `turn_end` 回复，**要么通过 Ticket 通知到 Chat，要么直接经 `session_reply` 通知到 Chat**（`forward` 本身零状态）。

- **用户直接给执行者发消息但未建单（`session_user_message`，仅知情同步、不改回复侧）**：
  - 仅针对已纳管执行者（`isEnrolled = true`）收到的真实人类原生直发消息（**`isHumanDirect === true`**；Chat 自己经 `ria_chat_tickets` / `ria_chat_forward` 发出的消息与 DSH 内部唤醒消息**绝不触发**，避免回声）；
  - 凡该直发消息**未建 `origin='observed'` 新单且未续跑 `blocked(waitingOn='user')` 老单**——包括：① 命中极短确认词预过滤跳过；② `observedSlot` 分类判 `ignore`（含分类异常降级或 `resume_existing` 双锁版本漂移降级）；③ 目标执行者此刻正运行 `running` 工单、用户在原生窗口直接插话——Supervisor 立即向 Chat 推送极简 **`session_user_message`**（`{ executorId, executorTitle, text, runningTicketId? }`；超长文本截断附指针，可经 `ria_host_query(kind='transcript')` 读原文）；
  - `session_user_message` 属系统知情事件（`RecentUserBuffer.isHumanTurn = false`，受分层 Gate 硬规则保护，防 Chat 误调 `forward` 或擅自建/改单）；已取关会话（`mode = 'unfollowed'`）不再推送，`reconcileOnBoot` 启动对账亦不补发历史未建单闲聊。
- **有工单（统一涵盖普通工单与 `origin='observed'` 工单，含 `forward` 自动建单与续接 `blocked` 老单，绝不区分来源）**：
  - 每次 `turn_end` 结算落库时，执行者最终回复原文（`latestReply`）与结构化结论（`resolution`）统一记入 Ticket；
  - Supervisor 向 Chat 发送结构化标准工单通知（含完整 `ticketId`、状态、`resolution.summary`；中短原文直接内联 `latestReply`，超长原文附长度指针由 Chat 通过 `ria_chat_query({ queries: [{ view: 'tickets', filter: { ticketId }, includeReply: true }] })` 读取完整内容，**绝不跨去读会话日志替代工单结论**）；
  - **动态计划防失忆自动附带**：若该工单关联了 `planId` 且对应 `Plan` 处于 `active`（或刚暂停），标准工单通知自动附带该 `Plan` 的全文（`planId / topicTitle / status / lastEventSeq / trigger / notes`）以及同 `planId` 下全部真实工单的状态简表（`ticketId / goal / status / planEventSeq`），确保即使 Chat 经历 compaction 或重启也始终掌握全局进度与计划演进差异，并据此动态决定下一步（发返工单、设下一阶段触发器、进下一模块、等待并行同伴或请示用户）；触发器点火（`schedule / on_boot / on_tickets / on_driver_ready`）或监听告警（`plan_watch_degraded`）同样附带完整 `Plan` 及触发源工单 `latestReply`；
  - **Chat 如实转告铁律**：Chat 须如实把工单中记录的执行者回复与结论转告用户（事实与原文结论在前，不擅自隐瞒关键细节或夹带私货；如需发表评论或建议，另起一段附在最后）。
- **未被工单收录的执行者回复（全系统统一规则，`forward` 零状态）**：
  - 对于所有已纳管执行者（`mode = 'dispatch' | 'observe'`，含 `forward` 顺手登记 `observe` 者），凡一轮 `turn_end` **未被任何工单收录**（既无绑定 `running` 单、也未被 `observedSlot` 建单/续跑、也未被事后归因收进老单）且产生非空回复或明确错误，Supervisor 统一推送极简 **`session_reply`**（`{ executorId, executorTitle, finalText, stopReason, error? }`；超长提示经 `ria_host_query(kind='transcript')` 读原文），由 Chat 如实转告用户；
  - 已取关会话（`mode = 'unfollowed'`）不再推送 `session_reply`，彻底隔离噪音；`forward` 本身不维护任何状态表。
- **审批自动放行静默**：轻量 LLM 低风险自动放行仅静默写入 `audit.jsonl`，不主动往 Chat/微信刷屏；仅 `ask_human`、`hard_deny` 或工单真卡住时主动推送。
- **看板消息统一进 Chat**：来自看板「说」与工单交互的消息附带来源提示（如 `[来自看板: Topic TP-02 / T-201]`），统一经 Chat 标准流程处理，保证 Chat 始终保有完整上下文。
