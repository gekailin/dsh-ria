# 外围设计 · Chat 层与收敛工具面（`lib/chat/`）

> **隶属**：[总体架构](../architecture.md) · 外围设计
> **关联文档**：[Supervisor 控制面](../core/supervisor-control.md) · [存储抽象层与领域模型](../core/storage-and-model.md) · [看板 / 通道 / ACP 扩展](board-channels-acp.md)

Chat 是全局唯一面对用户的常驻 DSH 会话，负责自然语言沟通、澄清、进度汇报与待拍板选项呈现。**严禁直写 SQLite、严禁直连 Executor 或绕过驱动调用 `sessionController.prompt / agent.followup / steer / inject`**；所有写操作统一封装为声明式 Intent 提交给 `Supervisor`。

---

## 1. `RecentUserBuffer`（内存热更新，仅重启冷启动回填一次）

- **数据结构**：固定上限环形缓冲（默认保留最近 **10 条**真实人类用户消息，总字符上限 **12,000**），每条 `{ seq, turn, at, channel: 'web' | 'wechat' | 'qq' | 'board', text, attachments, origin? }`（`origin: 'question_answer'` 专用于宿主提问卡片的可信人类选择），并记录当前 `activeTurn`、`isHumanTurn: boolean`（所有 DSH `source.kind === 'schedule'` 消息——含 `[SCHEDULE REMINDER]` 与原生 UI 改动产生的 `[SCHEDULE CHANGE]`——恒过滤且保持 `isHumanTurn = false`，仅当本回合真实领取了人类消息时才为 `true`），以及两个同构因果唤醒集合 **`activeTurnWakePlanIds: Set<string>`** 与 **`activeTurnWakeTicketIds: Set<string>`** 及本回合 `usedContextAssistTicketIds: Set<string>`（**严禁在通知入队时写入，仅在顶层 Cordis waterfall `agent/pre-step` 依据本回合实际 `claimed` 到的 `UserMessage[]`——`[RIA_PLAN_SCHEDULE]`、Supervisor 出站 `messageId → wakePlanIds[]` 与 `messageId → wakeTicketIds[]`（覆盖全部 `observedSlot` 建单/续跑通知——不限原单 `origin='observed' | 'ria'`——及 `session_user_message(..., runningTicketId)`）有界映射表，各自固定 FIFO/LRU 上界 500 条防内存泄漏——按 `turn` 精确派生**；**同一 `turn` 内跨多次 `agent/pre-step` 时对 `isHumanTurn`（逻辑或）与两套因果唤醒集合（集合并集）做单调累积，仅在订阅 `session/event` 捕获 `event.type === 'turn/end'` 时统一清零并回收映射项**，杜绝多 Step 工具调用被后续空消息步覆盖误拒及并发回合串台）。
- **新增运行时字段**：`recentAssistantMessages`（最近几条 Chat `assistant/message` 文本，有界，保留跨 `turn/end` 直到被新消息覆盖或缓冲 `reset`；短回复只解析 `turn < activeTurn` 且 `seq < 当前回合在 messages 中的真实日志 seq` 的上一回合最后一条非空 Assistant；若尚无当前回合真实日志则只按 turn 判断、不被 `seq=0`/旧水位误杀；`user/message` 到达后会把真实 seq 回填到 `currentTurnHumanMessages`；标号解析剥离 `** / __ / 反引号` 等 Markdown 装饰但保留正文下划线如 `local_oc`）与 `forwardAttemptedThisTurn`（本回合是否调用过 `ria_chat_forward`，`turn/end` 清空）；另维护有界 `observedTicketVersions`（记录版本以及查询是否带 `includeReply`，仅在 `includeReply:true` 或工单无 `latestReply` 且无 active/relatedPendingPlan 待唤醒时才抑制同版本 `ticket.settled` 回声）。
- **运行期内存自动更新（0 次日志读）**：
  - 实时订阅 Chat 会话 `session/event`，采集人类 `user/message`（过滤系统/宿主通知注入），并关联 `ask_user_question` 的 `tool/call → tool/result`：仅提取宿主返回的 `answers`（`selected` / `custom`）生成 `origin: 'question_answer'` 的可信人类消息（带 `[提问卡片回答]` 语义标记），同时进入近期消息与本回合人类原话并把 `isHumanTurn` 置真；`turn/end` 与其他本回合消息一起清空当前回合副本，但保留在近期缓冲；模型自撰的 `chatContext` 不会进入这条通道；
  - 同时采集 Chat `assistant/message` 并经冷启动 hydration 恢复最近助手文本（含 A/B/C 选项）：`turn/end` 不清空，供 Semantic Gate / Phase A 通过 `recentAssistantMessages` 与确定性 `resolvedOptionReply` 解析用户短回复（如「A」「1」）；助手消息仅解释指代，**不是人类授权**，也不能替代高风险/权限/派单的明示授权；
  - 真实 DSH Web 人类消息可能携带宿主 `rpcId=UUID`（重试为 `source.kind === 'retry'`）：`source.kind ∈ {'user', 'retry'}` 且排除 `ria:sys: / ria:board: / ria:wechat: / ria:qq:` 前缀后，无论有无宿主 `rpcId` 一律归 `channel: 'web'`；
  - 同回合人类消息只按 `message.id` 去重，不再按 `(channel, text)` 二次去重；`turn/start` 不提前覆写 `activeTurn`，由下一次 `agent/pre-step` 显式切回合，避免漏发 `turn/end` 时上一回合状态泄漏；
  - `RecentUserSnapshot` 除 `usedContextAssistTicketIds`（来自 `TurnContextAssistQuota`）外，还注入 `activeVerdictTicketIds`（来自运行时 `activeVerdicts`），供 `context_assist` Level 1 硬门禁使用；
  - 即使 Chat 会话发生 context compaction，内存缓冲仍保留完整近期原话；仅在 Chat `sessionId` 重建时重置缓冲。
- **重启冷启动回填一次**：
  - 维护 `hydrated: boolean` 与单例 `hydrationPromise`；
  - 进程启动后首次提审时若 `!hydrated`，调用一次 `sessionController.events()` 从尾部回填最近 10 条人类消息，按 `seq` 与启动期实时捕获的消息去重合并，置 `hydrated = true`；此后正常运行时不再读日志。

---

## 2. 收敛后的 Chat 工具面（8 核心正交工具 + 1 会话运维工具 + 1 宿主只读工具）

所有核心写工具参数均为**声明式 Hint**（用户已直呼名称时 Chat 直接提审，**不无谓预调** `ria_chat_query`），并统一支持可选自然语言 **`chatContext?: string`**（≤300 字，传达近期对话约定、别名、目录/归档意向或显式主题命名，由 Gate 结合 `RecentUserBuffer` 独立核实）：

| 工具 | 职责 | 门禁层级 | 签名摘要 |
|---|---|---|---|
| **`ria_chat_query`** | Ria 领域多视角只读查询 | 不过 Gate | `({ queries: Array<{ view: 'workspaces' \| 'sessions' \| 'tickets' \| 'topics' \| 'plans' \| 'cognitions', filter?, limit?, includeReply?: boolean, includeLog?: boolean }> })`（`sessions` 返回 `sandboxMode / permissionPreset / posTags / negTags / tags`；`plans` 读取 SQLite 轻量 `plans` 表（统一含 `pending / active / paused`）并附带派生 `displayTitle(最后一张关联工单 Topic.title ?? notes 首行) / trigger` 及关联工单简表；`tickets` 含建单期不可变 `planNotes`；`cognitions` 支持按 `scope('global' \| 'user' \| 'project:<id>') / kind / status / important` 检索物化投影；`includeLog=true` 可读 `ticket_events / cognition_events` 只追加日志，含认知增删改合的 `source / source_ref / reason`） |
| **`ria_chat_scope`** | 声明式纳管与执行者组建（接管 / 仅关注 / 取关 / 全局关注代批开关 / 仅新建专用执行者；要同时立即派发工单请用 `ria_chat_tickets(create.newExecutor)`） | 先展开 + LLM Gate | `({ ops: Array<{ action: 'takeover' \| 'observe' \| 'unfollow' \| 'set_observe_auto_approve' \| 'create_executor', targetType?: 'all_workspaces' \| 'workspaces' \| 'sessions' \| 'auto', targets?: string[], forceRecon?: boolean, enabled?: boolean, workspaceHint?: string, driverHint?: string, title?: string, presetHint?: string, preset?: string, posTags?: string[], negTags?: string[], modelHint?: string, model?: ModelRef, sandboxMode?: 'read-only' \| 'workspace-write' \| 'danger-full-access', mode?: 'dispatch' \| 'observe' }>, chatContext? })`（其中 `set_observe_auto_approve` 仅操作单一全局开关 `settings.observeAutoApprove`，仅传 `enabled`，不按单会话配置；`create_executor` 支持设置会话标题 `title` 与 Agent `presetHint / preset`，经 `driver.listPresets()` 预检；本工具只建执行者，若用户要求「新建执行者并立即派发任务」，应改走 `ria_chat_tickets(create.newExecutor)` 一次完成） |
| **`ria_chat_plan`** | **统一一次性轻量计划与待办入口**（`pending / active / paused` 统一存于 `state.sqlite` 轻量 `plans` 表，不设 `plan_events`、不存 `title / topicId` 与工作区绑定字段，与 `tickets / topics` 共享同步 ACID 事务，随时可改；`done / cancelled` 终结即删行并记入 `supervisor-events.jsonl`；支持一次性 `schedule / on_boot / on_tickets / on_driver_ready` 触发器；不做周期 Plan，周期任务由 DSH 原生 `ctx.schedule` 每次触发新建独立 Plan） | 切入 `active` 必过 `isHumanTurn` + Gate（新建 `active Plan` 亦放行 DSH 原生周期 `scheduler` 触发回合且忠实于当次定时提示词）；工单回调回合仅可更新当前唤醒 `active` 计划 `notes`、标 `done` 或按既定计划设下一阶段一次性 `trigger` | `({ ops: Array<{ action: 'create' \| 'update' \| 'set_status' \| 'set_trigger' \| 'clear_trigger', planId?, topicTitle?, notes?, status?: 'pending' \| 'active' \| 'paused' \| 'done' \| 'cancelled', reason?, trigger?: { kind: 'schedule' \| 'on_boot' \| 'on_tickets' \| 'on_driver_ready', timing?: ScheduleTiming, watchTicketHints?: string[], mode?: 'all' \| 'any', match?: 'done' \| 'terminal', condition?: string, driverHint?: string } }>, chatContext? })`（`topicTitle` 仅在目标 `Plan` 已产单拥有派生 `Topic` 时用于改名） |
| **`ria_chat_tickets`** | **双桶即时工单入口**（只建当下真正要执行的单 + 既有单维护：`update / steer / cancel / reopen / mark_reviewed`；`create.newExecutor` 可在建单同批显式新建专用执行者并立即派发该单，避免占用现有忙执行者；带 `planId` 建单同事务直读 `plans.notes` 一次性固化不可变轻量快照 `planNotes`，0 写 `plans` 表） | `mark_reviewed` 0 LLM；系统回调 `create` 须命中 `active` + 可执行态（`trigger == null \|\| trigger.firedAt != null`）+ `activeTurnWakePlanIds`；`steer(kind='context_assist')` 须 `settings.contextAssist === true` + `isClaimed(T)` + 命中 `activeTurnWakeTicketIds` + 同回合每单至多 1 条占位 + 双层门控（`ifBusyOnly`）；对 `supportsMidTurnSteer === false` 执行者显式 `steer`（`kind='user'` 默认）须 `isHumanTurn` 且当轮用户明确确认后方走 `interruptAndContinue`（先结清挂起 `LiveDecisionSlot`，工单保持 `running` 不按取消处理）；其余过 Gate（建单合并 Phase A）；`create.newExecutor` 的标题/沙箱经 Resolve 写入 `dispatchSpec`，由 P1 直接新建执行者并派发，仍须语义 Gate 核实人类授权与任务落地 | `({ create?: [{ goal, acceptance?, workspaceHint?, executorHint?, newExecutor?: { title?, preset?, model?, sandboxMode? }, followsHint?, planId?, attachments? }], actions?: [{ action: 'update' \| 'steer' \| 'cancel' \| 'reopen' \| 'mark_reviewed', ticketId, kind?: 'user' \| 'context_assist', message?, reason?, patch? }], chatContext? })` |
| **`ria_chat_stop`** | **独立高优先级叫停与急停入口**（单单 / 执行者 / 工作区或最近项目「停」 / 全停，含无工单活跃会话中止；默认 `pause`） | `isHumanTurn` + 目标精确、显式全停或 `scope='workspace'` 省略 `target`（默认最近活跃项目）的 `pause` 均走 **0 LLM 毫秒快门禁**；显式目标多义或 `cancel` 过 LLM Gate | `({ mode: 'pause' \| 'cancel', scope: 'ticket' \| 'executor' \| 'workspace' \| 'all', target?: string, includeQueued?: boolean, reason?: string, chatContext? })` |
| **`ria_chat_forward`** | 严守逐字忠实的原文直接转发 | 两级严格防绕过 Gate | `({ target, content, attachments?, chatContext? })` |
| **`ria_chat_respond`** | 合并远程工具审批 + 提问/续答作答 | 硬规则拦截非人回合 + LLM Gate | `({ responses: [{ targetHint?, kind?, decision?: 'allow_once' \| 'reject', answers?, note? }], chatContext? })` |
| **`ria_chat_memory`** | 纯自然语言长期记忆直写（增 / 改 / 合并 / 软废弃 / 设置 `important` 重要标签）+ 反思草稿审查 | 预检模型 + LLM Gate | `({ ops: [{ action: 'upsert' \| 'merge' \| 'approve_draft' \| 'retire', scopeHint?: 'global' \| 'user' \| string, kind?, important?, cognitionId?, targetHint?, replacesHint?, mergedFromIds?, title?, body?, editedTitle?, editedBody?, reason? }], chatContext? })`（`important: boolean` 严格仅由用户控制，经 `commitCognitionBatch` 同事务追加 `cognition_events` 记录 `source / source_ref / reason` 并同步更新 `cognitions` 投影） |
| **`ria_chat_session`** | 统一执行者会话配置与运维（会话重命名、常规前后置会话动作、高风险权限调整与原生会话归档） | **两级风控 + 双路授权 + 强制写前 `audit.jsonl` + 空闲独占**：<br>· **常规档**（无需开关）：`title`（会话重命名，仅改标题免等空闲）/ `model` / `compact` / `archive(createdBy='ria')`<br>· **高风险档**（须开启设置页 `settings.allowHighRiskSessionOps`）：`sandboxMode / permission` 变更（含 `Plan` 中临时改权限与恢复）与 `archive(createdBy='user')`<br>· **Agent `preset` 约束**：DSH 暂不支持更改已有会话的 `preset`（仅新建会话时可设），尝试在既有会话改 `preset` 直接拒绝并引导新建<br>· **授权**：人类回合原话明示 **或** 回调回合命中 `active Plan + activeTurnWakePlanIds` + 语义 Gate 核验 `Plan.notes` 授权 | `({ ops: Array<{ action: 'update' \| 'compact' \| 'archive', target, title?, modelHint?, model?, sandboxMode?: 'read-only' \| 'workspace-write' \| 'danger-full-access', permission?, planId?, reason? }>, chatContext? })`（经 `ExecutorDriver` 按 `driverId` 路由；**不设 TTL 自动回滚**，Plan 中临时改权限须在 `Plan.notes` 持久化原权限档位并在结束/异常时显式恢复或显著告警；`update(model / sandboxMode / permission) / compact / archive` 在 `withExecutorLock(E)` 内要求会话空闲独占，正忙返回 `executor_busy(runningTicketId)`，纯改标题 `title` 经 `sessionController.rename` 同步执行无需等空闲；DSH 切模型直调 `agent.model.select + flush` 严禁覆写全局默认模型；`compact` 严格复用目标宿主原生 `/compact` 当前会话模型解析路径） |

> **`ria_chat_stop` vs `ria_chat_tickets.actions[cancel]` 清晰分工**：
> - 任何独立的暂停、取消、范围急停或中止无工单会话 → 一律走 **`ria_chat_stop`**（结构单一极简、模型零填错、`pause` 毫秒刹车）；
> **`ria_chat_query(tickets/plans)` compact 与 hard gate**：Chat 入口对 `tickets` 与 `plans` 默认 `compact:true`，ticket 项返回 `goalPreview/goalLength/acceptancePreview/planNotesPreview/attachmentCount/attemptCount` 等有界字段，plans 内嵌工单的 goal 也截断并附 `goalLength`；需要完整全文时显式 `compact:false`，完整 `latestReply` 仍用 `includeReply:true`（低层 `SupervisorQueryService` 直接调用默认仍为完整）。`ria_chat_tickets(create)` 在本回合调用过 `ria_chat_forward` 时只认显式派单/建单指令，转发正文业务动词不算授权；向 `mode='observe'` 会话派单须本回合人类原话/可信选项回答有派单语义，转发前缀正文同样不构成授权；系统回调回合的 `update/reopen/cancel` 只可操作本回合 `activeTurnWakeTicketIds` 内的工单，且命中后仍严禁自动恢复/变更 blocked 工单、严禁改写 `goal/acceptance`，统一 `need_user_confirm`；`create.executorHint` 是硬首选来源（未命中/不兼容/重名返回 `need_user_confirm`）。
> - `ria_chat_tickets.actions` 仅保留单单 `cancel` 供「取消在跑老单 + 建 Follow 新单」的**同批双桶原子换方案**（如案例 04）使用。
>
> **同回合先建计划再立即派首单约定**：若用户同时要求建立 `Plan` 并立即派第 1 张工单，Chat 先调 `ria_chat_plan` 写入轻量 `plans` 表取得新铸造的 `planId`，再在下一步调用 `ria_chat_tickets(create)` 传入该 `planId`——`commitTicketBatch` 在单次 SQLite 同步事务内创建/复用 `Topic` 并直读 `plans.notes` 固化写入不可变轻量快照 `ticket.planNotes`（对 `plans` 表 0 写入）。
>
> **工具非阻塞返回与纯无损 JSON 契约**：`ria_chat_scope` 与 `ria_chat_tickets` 在 SQLite 事务提交后立刻返回 Chat，后续工作区摸底（`ensureWorkspaceRecon`）与工单自动派发（`tryAutoDispatch`，含冷会话恢复与建员）交由 `CoreRuntime.tasks` 后台异步推进，绝不阻塞 Chat；全部 Chat 工具出口剥离内部 `resolvedPlan` 并净化为严格无损 JSON（无 `Map/Set`、无 `undefined` 键），满足 DSH `dsh-tools` 的 `snapshotJsonValue` 校验；Chat 空白锁定欢迎语须先写入空 `system/message` 占位头占据 `surface[0]`（`source: { kind: 'system-prompt' }`）再写欢迎 `assistant/message`，满足 DSH v4 日志回放与投影格式约束。
>
> **Chat 继承工具最小收敛**：Chat agent 挂载时通过 `agent.ctx.tools.restrict({ allow: ['read_image'] })` 裁剪全部继承工具（`read / glob / grep / bash / pwsh / write / edit / apply_patch / jobs / schedule / goal / plan / subagent / web / document` 等不可用），仅保留 `read_image` 查看图片；`ria_*` 为作用域自身注册工具，不受 restriction 影响。除 `read_image` 查看图片外，Chat 不直接读取或搜索本地文件；需要文件/会话内容时派发工单或使用 `ria_chat_query / ria_host_query` 只读查询。自定义 `chatPreset` 缺少 `read_image` 时自动收敛到实际存在的工具子集；若 `restrict` 仍抛错则记录 `chat.tool_restrict_failed`（缺失子集记录 `chat.tool_restrict_filtered`），并以 `allow: []` 兜底屏蔽全部继承工具，绝不阻断 Chat 创建。restriction disposer 纳入 agent effect，随 agent 回收清理，旧 Chat 会话恢复重挂时重新应用。
>
> **静态 Prompt 行为约束**：多步骤/含依赖/需要复查闭环的任务先 `ria_chat_plan` 建计划再派生工单（不要只零散建单）；仅转发时只调 `ria_chat_forward`，失败如实说明、不得自动改建工单；向 observe 会话派单需用户明示；不要在调用前承诺具体执行者，指定执行者必须传 `executorHint`；工具面固定为 9 个 `ria_chat_*` + `ria_host_query` + `read_image`（通道开启时另有 `ria_channel_send`），收到 `UNKNOWN_TOOL` 后立即改用现有工具，不重复旧工具调用。

---

## 3. 宿主运行时只读工具与外围弱耦合扩展边界（严控工具面膨胀）

以下能力与 Ria 核心状态机弱耦合，不混入上述 8 个核心领域工具，按需挂载且严控数量：

1. **统一宿主运行时只读工具 `ria_host_query`**（合并 `transcript`、`models` 与 `presets`，不过 Gate）：
   - `ria_host_query({ kind: 'transcript', target, maxChars? })`：透传 `ExecutorDriver.readTranscript`，供用户查看某执行者完整报错或近几轮原文；
   - `ria_host_query({ kind: 'models', driverId? })`：经 `ExecutorDriver.listModels()` 查询指定驱动主机（默认本机 `'dsh'`，也可按需汇总已注册驱动）当前已授权的可用模型目录，不绕过驱动层直连本机 `ctx`；
   - `ria_host_query({ kind: 'presets', driverId? })`：经 `ExecutorDriver.listPresets()` 查询指定驱动主机当前可用的 Agent Preset 目录（过滤 `broken` 项，供新建会话指定 `preset` 时查验）。
   - `ria_host_query({ kind: 'drivers' })`：返回已注册驱动（含 ACP）的 `driverId / kind / capabilities`；
   - `ria_host_query({ kind: 'sessions', driverId?, unmanagedOnly?, limit? })`：经 `ExecutorRegistry.listSessionsByDriver()` 返回包含外部驱动未纳管会话在内的会话列表，每项附带 `managed / mode / enrolled`，并原样透传驱动的 `errors[]`（连接/刷新失败原因）；默认最多 50 条、硬上限 200 条；旧的只实现 3 个方法的宿主端口会明确返回不支持。
2. **阶段 3 外围能力严格克制**（详见 [看板 / 通道 / ACP 扩展](board-channels-acp.md)）：
   - 仅保留微信 / QQ 本地图片与文件外发（强制 `.env / *.pem / *.key / .ssh/**` 敏感黑名单）+ 通道推送暂停开关（定期反思的手动触发与调频统一由 Web GUI 设置页承载，不额外扩增上述 8+1+1 Chat 工具面）；
   - **明确不在核心 8 工具中散落杂项会话 CRUD**：按角色分工在目标工作区批量组建专用执行者（如指定名称 `title`、Agent `preset`、分工、模型、只读权限）统一归口于 **`ria_chat_scope(create_executor)`**；若用户要求新建后立即派发任务，则使用 **`ria_chat_tickets(create.newExecutor)`** 在同一次 Gate/建单中完成建员与派发；而全部既有会话配置与收尾动作（会话重命名 `title` / 换模型 / 调权限与沙箱 / 归档 / 触发压缩，含 `Plan` 内编排的前后置动作；DSH 暂不支持更改已有会话 `preset`）统一收敛于受两级风控、空闲独占护栏与强制写前审计保护的 **`ria_chat_session`**（无 TTL 定时器）。

---

## 4. 通知呈现与防失忆约定

- **通知消息的 DSH 呈现来源**：所有 Supervisor 出站通知统一经 `ChatOutboundAdapter.deliver()` 以 `role: 'user'` + `source.kind: 'notice'` + `source.form: 'notice'` + `source.summary`（单行 ≤120 字）+ `rpcId: 'ria:sys:<kind>:<messageId>'` 注入 Chat；DSH Web 将非 `user` 来源且带 `form` 的 `user/message` 渲染为 context/折叠通知行，而非人类 user 气泡。真实人类输入（`submitHumanMessage` 与 DSH Web 原生消息）仍保持 `source.kind: 'user'`；`RecentUserBuffer` 仍只按 `ria:sys:` 等 rpcId 前缀把通知归为 system/ignore，唤醒映射仍按 `messageId` 正常消费。

> **统一动向完备不变量（让 Chat 掌握已纳管执行者的全部动向）**：
> - **用户发给执行者的消息（输入侧，三路互斥且完备）**：对已纳管执行者（`mode = 'dispatch' | 'observe'`，`isEnrolled = true`），每一条用户侧消息要么由 **Chat 自己通过派单/`steer`/`ria_chat_forward` 发出**（Chat 已天然知情，不回声通知），要么由用户原生直发经 `observedSlot` 建单/续跑后**通过 Ticket 通知到 Chat**，要么（凡用户原生直发且**未建单 / 未续跑老单**）直接经 **`session_user_message`** 通知到 Chat；
> - **执行者的回复（输出侧，二路互斥且完备）**：已纳管执行者的每一次 `turn_end` 回复，**要么通过 Ticket 通知到 Chat，要么直接经 `session_reply` 通知到 Chat**（`forward` 本身零状态）。

- **用户直接给执行者发消息 / 中途 `steer` 但未建单（`session_user_message`，仅知情同步、不改回复侧）**：
  - 仅针对已纳管执行者（`isEnrolled = true`）在模型领取落盘 **`user/message`** 后经驱动发出的真实人类原生直发 / 中途 `steer` 事件（**`input_committed(origin='human')`**；不监听 `agent/inbox/spliced` 入队瞬间防 QueueDock 撤回/改稿噪音；Chat 自己经 `ria_chat_tickets` / `ria_chat_forward` 发出的消息与宿主内部唤醒消息**绝不触发**，避免回声）；
  - 凡该直发 / `steer` 消息**未独立建 `origin='observed'` 新单且未作为首条消息续跑 `blocked(blockerOwner='user')` 老单**——包括：① 命中极短确认词预过滤跳过；② `observedSlot` 分类判 `ignore`（含分类异常降级或 `resume_existing` 双锁版本漂移降级）；③ `observedSlot` 分类窗内暂存于 `deferredEvents[E]` 的同回合追加 `origin='human'` 中途 `steer`（即便首条消息判 `new_task / resume_existing` 落地 `T`，分类释放后排空喂回 `onExecutorEvent` 自动补推 `session_user_message(..., runningTicketId: T.ticketId)` 防盲区）；④ 目标执行者此刻已有 `running` 工单 `T` 时用户在原生窗口直接 `steer` 插话（**仅当 `isClaimed(T)` 时附 `runningTicketId: T.ticketId`**；若 `!isClaimed(T)` 说明该 `steer` 属于尚未结束的前序人类回合，**不附 `runningTicketId`** 避免误归属）——Supervisor 立即向 Chat 推送极简 **`session_user_message`**（`{ executorId, executorTitle, text, runningTicketId? }`；超长文本截断附指针，可经 `ria_host_query(kind='transcript')` 读原文）；
  - `session_user_message` 与 `observedSlot` 建单/续跑通知均属系统事件（`RecentUserBuffer.isHumanTurn = false`，受分层 Gate 硬规则保护，严禁误调 `forward` 或擅自建/改单）；仅当全局设置 **`settings.contextAssist === true`** 且本回合在 `activeTurnWakeTicketIds` 命中对应已领取在跑工单（`isClaimed(T)`）时，Chat 可结合完整上下文判断是否存在高价值缺失背景（如近期聊过的跨会话背景、同仓并发写预警或可用参考资料目录），确有必要时通过 `ria_chat_tickets({ actions: [{ action: 'steer', kind: 'context_assist', ticketId, message }] })` 经 Supervisor 双层门控（含同回合每单至多 1 条占位）向正在开放回合内执行的会话以 `ifBusyOnly` 发送非强制补充说明（DSH 走 `agent.inject()` 绝不误唤醒空闲会话并在异常 `turn/end` 同步清除残留；无原生 `steer` 能力执行者直接返回 `{ delivered: false }` 零打断；无需补充时保持克制静默，不向用户刷屏）；已取关会话（`mode = 'unfollowed'`，含因在途工单维持的延长监听期）一律不再推送与已有工单无关的消息，`reconcileOnBoot` 启动对账亦不补发历史未建单闲聊。
- **有工单（统一涵盖普通工单与 `origin='observed'` 工单，含 `forward` 自动建单与续接 `blocked` 老单，绝不区分来源）**：
  - 每次 `turn_end` 结算落库时，执行者最终回复原文（`latestReply`）与结构化结论（`resolution`）统一记入 Ticket；
  - Supervisor 向 Chat 发送结构化标准工单通知（含完整 `ticketId`、状态、执行者 `executorId / executorTitle`〔结单释放 `ticket.executorId` 后自动回退末次 `attempt.executorId`〕、`resolution.summary`；中短原文直接内联 `latestReply`，超长原文附长度指针由 Chat 通过 `ria_chat_query({ queries: [{ view: 'tickets', filter: { ticketId }, includeReply: true }] })` 读取完整内容，**绝不跨去读会话日志替代工单结论**）；`ticket.claimed / ticket.queued / ticket.message_settled / ticket.background_updated` 及非 `observed` 派发不额外唤醒 Chat LLM；已成功完成（`status='done'`）的 `[RIA_ONBOARD]` / `[RIA_REFLECTION_AUDIT]` 内部摸底与反思工单统一由 `WorkspaceProfileSyncer`（【接管摸底简报】）与 `ReflectionResultApplier` 交付单条结构化简报，不再叠加原始 `ticket.settled` 重复唤醒；
  - `ticket.settled` 若由 Chat 自身工具动作产生（`actor='ria_chat'`，包括 `ria_chat_tickets(cancel)` 与 `ria_chat_stop`），不再回推唤醒 Chat；Chat 经 `ria_chat_query` 已看到的同版本 `ticketId+version` 仅在“查询带 `includeReply:true` 或工单无 `latestReply`”且“无 active / relatedPendingPlans 需要因果唤醒”时才抑制重唤醒，避免吞掉 `latestReply` 或 `wakePlanIds`；工单结算通知、observed 通知与重启告警均把对应工单 ID 登记到 `activeTurnWakeTicketIds`，系统回调仍须人类确认后方可恢复 blocked 工单；
  - 重启启动对账期间，`ChatOutboundAdapter.beginBootReconcile()` 会暂存 blocked 工单的逐张 `ticket.settled` 通知，由 `armRestartNotice` 的单条 `[系统告警 · reconcile]` 统一覆盖并携带 `ticketIds` 唤醒映射；重启告警投递失败时回退补投被覆盖的逐单通知，避免信息丢失；
  - **动态计划防失忆自动附带**：若该工单关联了 `planId` 且 `plans` 表中该计划处于 `active`（或刚暂停），标准工单通知自动从 `plans` 表读取并附带该计划的**最新实时全文**（`planId / displayTitle(派生 Topic.title 或 notes 摘要) / status / trigger / notes`）以及同 `planId` 下全部真实工单的状态简表（`ticketId / goal / status`），确保即使 Chat 经历 compaction 或重启也始终掌握全局进度并据此动态决定下一步（发返工单、设下一阶段触发器、进下一模块、等待并行同伴或请示用户）；触发器点火（`schedule / on_boot / on_tickets / on_driver_ready`）或监听告警（`plan_watch_degraded`）同样附带最新 `Plan` 全文及触发源工单 `latestReply`；
  - **Chat 如实转告铁律**：Chat 须如实把工单中记录的执行者回复与结论转告用户（事实与原文结论在前，不擅自隐瞒关键细节或夹带私货；如需发表评论或建议，另起一段附在最后）。
- **未被工单收录的执行者回复（全系统统一规则，`forward` 零状态）**：
  - 对于所有已纳管执行者（`mode = 'dispatch' | 'observe'`，含 `forward` 顺手登记 `observe` 者），凡一轮 `turn_end` **未被任何工单收录**（既无绑定 `running` 单、也未被 `observedSlot` 建单/续跑、也未被事后归因收进老单）且产生非空回复或明确错误，Supervisor 统一推送极简 **`session_reply`**（`{ executorId, executorTitle, finalText, stopReason, error? }`；超长提示经 `ria_host_query(kind='transcript')` 读原文），由 Chat 如实转告用户；
  - **无运行工单的 `ria_chat_forward` 回合**：不进入 `observedSlot`、不参与事后归因，`turn_end` 直接经 `session_reply` 回传 Chat；转发落在运行工单时只作为该工单输入；
  - 已取关会话（`mode = 'unfollowed'`，含因在途工单维持的延长监听期）不再推送 `session_reply`（延长监听期间仅已有在途工单通过标准 Ticket 通知交付，与已有工单无关的消息、回复与审批一律不再转发），彻底隔离噪音；`forward` 本身不维护任何状态表。
- **审批自动放行静默**：轻量 LLM 低风险自动放行仅静默写入 `audit.jsonl`，不主动往 Chat/微信刷屏；仅 `ask_human`、`hard_deny` 或工单真卡住时主动推送。
- **看板消息统一进 Chat**：来自看板「说」与工单交互的消息附带来源提示（如 `[来自看板: Topic TP-02 / T-201]`），统一经 Chat 标准流程处理，保证 Chat 始终保有完整上下文。
