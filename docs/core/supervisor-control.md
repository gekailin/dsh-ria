# 核心设计 · Supervisor 控制面（`lib/supervisor/`）

> **隶属**：[总体架构](../architecture.md) · 核心设计
> **关联文档**：[存储抽象层与领域模型](storage-and-model.md) · [Executor 抽象层](executor-driver.md) · [Ticket × Executor 状态机](ticket-executor-sm.md)

Supervisor 拆分为 **`judge/`（纯裁决，零库写、零副作用）**、**`runtime/`（确定性状态机、`TaskBrief` 渲染、`LiveDecisionSlot` 审批竞速、单向毫秒双锁与纯通用 6 状态 Ticket 子系统）**、与 **`inspector/`（一次性只读 Inspector 模板，见[外围设计 · 记忆与反思](../peripheral/memory-and-inspector.md)）**。

---

## 1. 分层 Gate（0 LLM 硬规则快门禁 + 先展开再审核二元语义门禁）

按操作风险与语义歧义实行分层门禁，避免所有写操作一刀切走重 LLM Gate：

### 1.1 确定性硬规则快门禁（0 LLM，毫秒级放行）
- **`ria_chat_tickets(actions: [mark_reviewed])`**：纯 UI 阅读态，校验 `ticketId` 合法直接同步落库，0 LLM；
- **只转发不得擅自建单**：`ria_chat_forward` 被调用后，本 Chat 回合的 `forwardAttemptedThisTurn` 置真；同回合 `ria_chat_tickets(create)` 只有在用户本轮给出**显式派单/建单指令**（派单、建单、创建工单、改派工单、dispatch、create ticket，或显式选择建单选项）时才放行。转发正文里的“检查/修复/跑/处理”等业务动词不构成授权；无显式授权时直接 `reject(need_user_confirm)`，不进入 Phase A / 语义 Gate。forward 被拒或失败后，Chat 必须如实说明并等待指示；
- **向 observe 会话派单的窄化硬边界**：Resolve 完成后若目标执行者为 `mode='observe'`，硬门仅守三条机械红线：① 本回合调用过 `ria_chat_forward` 且原话无显式派单指令；② 本回合人类原话为纯转发指令前缀（仅锚定句首转发/转给/传话/发给或「转<对象>：」，不误伤正文出现「转发」名词的排查请求）；③ 无本回合因果唤醒 active Plan（亦非周期 scheduler）的系统回调回合。普通人类回合（如「让顾问复核一下」「先让顾问查查…」「同意授权」）以及命中有因果唤醒 active Plan 的相邻复核步骤统一交由 Semantic Gate 结合上下文裁决，不再用脆弱正向动词白名单一刀切硬拒；
- **新建工作区/新路径执行者确定性确认硬门（升级 C-f154a8f4-5 为代码护栏）**：`ria_chat_tickets`（任意 `newWorkspaces`）与 `ria_chat_scope`（`create_executor` 指向新路径或无既有会话的新工作区）在未获本轮有效确认前，0-LLM 直接 `reject(need_user_confirm)` 展示工作区路径（含 `<riaRoot>/scratch/` 临时目录）、执行者标题、沙箱权限与访问模式，并在 `SupervisorService` / `RecentUserBuffer` 中以轮次有界（零定时器）缓存 `PendingWorkspaceDraft`；用户下轮回复「确认 / 同意 / read-only / workspace-write」时 Resolve 复用同一 `workspaceId` 与路径，严禁 `allocateId` 自增漂移，且强制阻止沙箱权限高于用户选择；
- **无关人类回合夹带派单硬边界**：hard Gate 只做高确定性负向拦截——若人类回合 `create` 的原话仅要求清理/取消/归档工单（识别“工单/摸底/任务”、工单 ID `T-…` 与“这单/清理单”等），preGate 直接 `reject(need_user_confirm)`，不进入 Phase A / 语义 Gate；其他开放式自然语言判断（简短肯定、重启/合并/升级/评估方案等）不在 preGate 用正向动词白名单一刀切，交给 Semantic Gate 结合当前人类原话与上一轮上下文裁决；历史 active Plan/notes/系统通知不构成当前回合的新授权；
- **系统回调工单动作硬边界**：`!isHumanTurn` 时 `update / reopen / cancel` 必须命中本回合因果唤醒集 `activeTurnWakeTicketIds`（由 `ticket.settled` 通知、`observed` 通知与重启告警的 `ticketIds` 登记），非因果唤醒仍由 preGate 立即 `invalid_intent`；即使命中，**系统回调也严禁自动恢复或变更 blocked 工单**（含 need_clarification / user_paused / choose_executor / executor_interrupted / environment_lost deferred），统一明确 `reject(need_user_confirm)` 等人类确认；同时严禁系统回调改写任何工单的 `goal / acceptance`。不再存在 blocked restore 的 0-LLM 自动放行；
- **明确目标或最近项目的紧急刹车 `ria_chat_stop(mode='pause')`**：当 `RecentUserBuffer.isHumanTurn === true`（确为用户本轮亲口发话，非系统通知回合）且命中以下任一情况时，**0 LLM 瞬间放行立刻刹车止损**：① `scope='all'`（显式全停）；② 精确命中单张工单、单个会话或单个工作区；③ `scope='workspace'` 且省略 `target`（如用户单发「停」——Chat 若能从近期对话直接明确当前焦点工作区则传该 `target`，否则省略由 Resolve 确定性锁定最近活跃的有在跑/排队任务的工作区，仅暂停该工作区并在回执中列出其他仍在运行的工作区）。仅在显式 `target` 多义/未命中，或涉及 `mode='cancel'` 废单时才进入语义 LLM Gate。

### 1.2 先展开再审核的二元语义 LLM Gate（`approve / reject`）
- **独立取证**：读取 `RecentUserBuffer.snapshot()` + 预解析展开结果 + 活跃 Topic / 近期工单 + 同 `scope` 纯自然语言长期记忆 + 运行时开关（如 `contextAssist`）；Chat 中宿主 `ask_user_question` 卡片返回的人类选择会以 `origin:'question_answer'` 写入 `RecentUserBuffer`（提示中以 `[提问卡片回答]` 标记），与真实用户消息同属可信人类输入，模型自撰的 `chatContext` 不能替代。
- **上一轮请示与待确认上下文**：`RecentUserBuffer` 按 `turn` 去重仅保留每轮最终回复（消除 Step 1 进度话术噪音），窗口扩展为最近 **8 轮 / 12,000 字**，并有界记录最近 1 条未解决的 `pendingConfirmation`（含 `question / options / workspaceDrafts`，按轮次跨度自动失效、零定时器、不被系统回调清除）；Gate / Phase A 证据附带 `recentAssistantMessages`、`pendingConfirmation`、`resolvedOptionReply` 与 `resolvedConfirmationReply`（除 `A/B/1/2` 外亦识别「确认 / 同意 / 同意授权 / 可以 / 好 / read-only / workspace-write」等对单一请示的自然肯定与沙箱选择），不再要求用户照抄整句。
- **审核前完整展开（对库 0 写入、对硬盘 0 副作用）**：
  - **`ria_chat_scope`**：先完成工作区 `(driverId, cwd)` 解析、严格 `exact (driverId, cwd)` 会话扫描（同名路径命中多个 `driverId` 未指明时 `reject(need_user_confirm)`）与 Net Diff，生成精确到 `workspace + sessionId + targetMode` 及影响面（在跑单/`open` 排队单）的 `ResolvedScopePlan` 再送审；任一项有误暂缓整体不部分落地，Runtime 照单落地不再做发散二次扫描；
    - **同工具内支持 `create_executor`（在目标工作区批量新建专用执行者，如「在 `ticket-system` 工作区新建执行者阿文（负责文档）、阿审（用 `reviewer` preset，负责 review，模型用 `deepseek v4 pro`，只读）」）**：
      - Resolve 期（0 写库、0 建会话）解析目标工作区 `(driverId, cwd)`（优先命中已纳管工作区，其次唯一命中宿主 `workspaceRegistry` 可随批准一并登记，找不到/多义则 `reject(need_user_confirm)`）、按 `driverHint` 或目标工作区 `driverId`（默认 `'dsh'`）定驱动、将声明式 `presetHint / preset` 对照 `driver.listPresets()` 消解为精确可用的 Agent Preset ID（不存在/已损坏/多义列选项 `reject(need_user_confirm)`；目标驱动不支持 preset 时 Fail-closed 拒绝）、将声明式 `modelHint` 对照 `driver.listModels()` 消解为精确已授权模型（不匹配/多义列选项 `reject(need_user_confirm)`）、校验目标驱动支持所需 `sandboxMode`（如 `'read-only'`；不支持强只读模式的 ACP 驱动 Fail-closed 拒绝）并检查同名会话碰撞；
      - 若用户要求「新建执行者并立即派发某个具体任务」，不由本工具单独建空执行者，而改用 **`ria_chat_tickets(create.newExecutor)`** 在同一次语义 Gate 后完成建员与建单派发：`newExecutor` 的 `title / preset / model / sandboxMode` 由 Resolve 写入 `dispatchSpec`，P1 直接新建专用执行者并投递该工单（即使原候选正忙也不回退占用），仍须人类原话或可信提问回答授权新建且任务明确；高风险写/提权/跨工作区仍须明示授权。
      - Gate 批准后，Runtime 逐项调 `driver.create({ cwd, title, preset, model, sandboxMode })`（DSH 按 `sessionController.create({ cwd, agentPreset: preset }) → resolveAgent → sessionController.rename({ sessionId, title }) → ctx.llm.resolveCallConfig + agent.model.select + ctx.sessions.flush（严禁调 sessionController.selectModel() 防篡改全局默认模型） → session.append('sandbox/mode', { mode })` 初始化；若批内任一项创建失败则立即尽力 `driver.archive` 补偿清理已建会话，严守整批原子、零孤儿会话），随后单同步事务写入 `executors`（`createdBy='ria'`, `mode='dispatch'`, `sandboxMode`, `posTags`, `negTags`, `tags=[]`, `profiledAt=now`），并按需将成员分工/禁区约定同步记入对应工作区 `project:<workspaceId>` 的 `source='user'` 规则；若目标工作区已 `ready` 不再对空白新会话白跑摸底，未 `ready` 时仅按需摸底仓库 `overview` 且严禁覆盖其 `posTags / negTags`；
  - **`ria_chat_plan`**：统一管理全部一次性轻量计划（存于 `state.sqlite` 轻量 `plans` 表，不设 `plan_events`、不存 `title / topicId`，与 `tickets / topics` 共享同步 ACID 事务）：`status='pending'` 即 Todo 待办（不挂 `trigger`，随时增删改）；`status='active' | 'paused'` 为正式生效/暂停中的一次性动态推进或定时/条件触发计划（支持可选一次性 `trigger`：`schedule / on_boot / on_tickets / on_driver_ready`；**对外展示标题稳定取 `firstLinePreview(notes)`，不再跟随最后一张工单的 `Topic.title` 跳动**）；`done / cancelled` 终结即从 `plans` 表删行并记入 `supervisor-events.jsonl`；**不做周期复用 `Plan`——周期任务直接交由 DSH 原生 `ctx.schedule` 管理，每次到点触发在 Chat 中独立新建一个全新一次性 `Plan`（或单张 `Ticket`）**：
    - **授权铁律**：将 `pending / paused` 切入 `active` 必须 **`isHumanTurn === true`**；创建全新 `active Plan` 仅允许在 **`isHumanTurn === true`** 或 **DSH 原生周期 `scheduler` 触发回合**（`source.kind === 'schedule'` 且非 `[SCHEDULE CHANGE]`，Gate 核验所建计划严格忠实于当次定时提示词）下放行，绝不允许普通工单回调回合擅自新开计划或把待办开工；
    - **触发器前置展开与校验（Resolve 0 写库、0 改文件）**：
      - **Todo（`pending`）门控**：`status === 'pending'` 严禁携带 `trigger`；凡用户明确预约一次性定时/重启/条件触发即直接以 `status='active'` + `trigger(firedAt=null)` 写入 `plans` 表；
      - `schedule`：校验宿主 `ctx.schedule` 可用（不可用则 Fail-closed 拒绝，**严禁回退 `setTimeout`**）与时间/时区无歧义且具未来触发点（歧义时间如未说明上午/晚上的“10 点”先 `reject(need_user_confirm)`；**从 `paused → active` 恢复已过期的一次性 `schedule` 时同样返回 `reject(need_user_confirm)`** 请用户选择「清触发器立即执行」或「改约新时间」，避免底层 `ctx.schedule.edit({ id, action: 'update', patch: { active: true } }, chatSessionId)` 抛 `not_future`；若用户明确提出周期性重复任务如「每天 9 点…」，直接引导/委托 DSH 原生 `ctx.schedule` 建周期任务指向 `chatSessionId`，每次到点独立起新 `Plan`，不写入 `plans` 表）；
      - `on_boot`：绑定当前进程 `armedBootId = currentBootId`（确保不在当前进程误触，仅下次重启一次性触发）；
      - `on_tickets`：将声明式 `watchTicketHints` 预消解为精确已存在 `ticketIds[]`（找不到/多义或创建时已全满足则 `reject(need_user_confirm / invalid_intent)`，防武装死触发器或空等已完工单）；
      - `on_driver_ready`：校验 `driverId` 存在且当前确为离线（已在线则提示用户可直接派发）；
    - **高风险会话步骤前置预检与临时权限安全闭环**：
      - 若计划 `notes` 包含**变更既有会话 `sandboxMode / permission`**（含临时提权、先切只读再恢复读写）或**归档用户原生会话（`createdBy === 'user'`）**等高风险会话步骤，Resolve 期在创建/激活 `Plan` 前即预检 `settings.allowHighRiskSessionOps === true`——未开启时在第一步动手前直接 `reject(need_user_confirm)` 提示用户先在设置页开启高风险会话运维授权，绝不跑到半程才被拦将目标会话晾在临时权限上；
      - 涉及临时改权限的计划须在 `Plan.notes` 中显式记明目标会话的**原始权限档位与事后恢复步骤**（持久化于 `state.sqlite`，免疫 Chat compaction 与进程重启，严守零定时器红线不设 TTL 自动回滚）；
      - `set_status: 'done'` 经语义 Gate 核验 `Plan.notes` 中约定的恢复原权限 / 压缩 / 归档等收尾步骤确已完成（除非用户本轮明确豁免）；若计划因关联单 `failed / blocked` 或被 `pause / cancel` 中途停下且目标会话的实时 `executors.sandboxMode` 仍处于临时权限，Chat 须第一时间显著告警当前实际权限档位，由用户决定立即恢复还是保留现场重试；
    - **与在途关联工单的冲突门控及暂停分工（防删行造孤儿单）**：
      - **`set_status: 'done' | 'cancelled'` 严禁存在 `open / running` 关联工单**：Resolve 期查询 `tickets` 表中该 `planId` 是否仍存在 `status IN ('open', 'running')` 的在途工单；只要存在一律拦截拒绝（且在落盘同步 SQLite 事务内二次复核防 Gate 期间 TOCTOU 漂移）：
        - `set_status: 'done'`：系统回调回合返回 `reject(invalid_intent)`（仍有在跑/排队工单未结，须等待结算）；人类回合返回 `reject(need_user_confirm)` 列出在途工单，请用户选择等待完结或先用 `ria_chat_stop` 停止后再结项；
        - `set_status: 'cancelled'`：返回 `reject(invalid_intent)`（人类意图不明时 `need_user_confirm`）并附仍在途的 `open / running` 工单清单，明确引导先用 `ria_chat_stop(mode='cancel')` 取消关联在途工单，再调用 `ria_chat_plan(set_status='cancelled')` 删行并清理 `scheduleId`（已无 `open / running` 单时，即使仍有终态或 `blocked` 单，经语义 Gate 核验用户明确意图即可放行）；
      - **`set_status: 'paused'` vs `ria_chat_stop(mode='pause')`**：`ria_chat_plan(set_status='paused')` **仅暂停计划本身的后续自动推进并停用未点火 `scheduleId`**，不中止已在跑的 `running` 单、不冻结已排队的 `open` 单（回执中若存在在途关联单会明示提示）；若用户意在立即刹停在跑/排队工单，须改调 **`ria_chat_stop(mode='pause')`**（阶段 A 单事务联动暂停 `active Plan` + 冻结 `open` 单，阶段 B 非阻塞中止 `running` 单）；
    - **两阶段落地与外部宿主同步（零半提交脏态）**：
      - 纯 Todo 操作（`pending` 新建/改稿/删除）直接在同步 SQLite 事务内更新 `plans` 表（校对 `expectedUpdatedAt`），0 宿主 `schedule` 调用；
      - 涉及 `active / paused / done / cancelled` 的变更按单计划串行持 `withPlanLock(P)`：① 预分配新建 `planId` → 先对新增一次性 `schedule` 调 `ctx.schedule.create(..., chatSessionId)`（任务名稳定取 `planDisplayTitle = firstLinePreview(notes)`；任一失败立即补偿删除已建项、不写库）；② 在**单次同步 SQLite 事务**内校对 `expectedUpdatedAt`（若为 `done / cancelled` 同时复核 `tickets` 中无 `open / running` 关联单）并原子更新 `plans` 表（若为 `done / cancelled` 则删行并在事务后记入 `supervisor-events.jsonl`；若产出了已产单计划的新 `topicTitle`，同事务原子更新 `topics.title`；若事务失败亦补偿删除刚建的 DSH `scheduleId`）；③ 提交后对既有 `scheduleId` 异步应用 `ctx.schedule.edit(..., chatSessionId)`（暂停 `active:false` / 恢复 `active:true` / 改时 / 改标题 / 终态 `delete`，全程传 `chatSessionId` 作 `actorSessionId` 以跳过向 Chat 注入冗余 `[SCHEDULE CHANGE]`）；④ 凡进入 `status='active' && trigger.firedAt === null`（含 `create / set_trigger / pending·paused → active`）立即执行一次同期复核（防 Gate 或 `paused` 期间目标工单/远端驱动已就绪造成永久搁浅）；
    - **系统回调回合（`!isHumanTurn`）权限边界**：仅当该 `Plan` 已为 `active` 且命中本回合因果唤醒源 `activeTurnWakePlanIds` 时，允许更新其 `notes`、标 `done`（从 `plans` 表删行），或按 `Plan.notes` 既有授权设置下一阶段一次性 `trigger`（经语义 Gate 核验用户原计划确有此安排，如「先跑验证 → 再预约今晚 10 点发布」）；**例外闭环**：若某 `ticket.settled` 通知的工单 ID 以独立 token 出现在一张 `pending` **或 `active`** Plan 的 notes 中，`ChatOutboundAdapter` 会同时附带该 Plan 上下文并把其 ID 加入本回合 `activeTurnWakePlanIds`；系统回调仅可对 causally woken 的 pending Plan 执行 `set_status: 'active'`（仍须通过既有高风险会话步骤校验），并可在同回合以 `planId` 建单推进 active Plan；**系统回调允许创建无 `trigger` 的 `pending` TODO（零执行副作用）**，但禁止新建 `active` Plan（DSH 原生周期 `scheduler` 触发回合除外）；
  - **`ria_chat_tickets`**：只建当下真正要执行的即时工单；先完成声明式 Hint 解析（`followsHint` 须命中已存在真实历史单、`planId` 须命中 `plans` 表中 `active` 计划）、`workspace` 判定、以及 `resolveExecutor` 纯函数预判（当 `actions[update]` 对已排队 `open(executorId=E1)` 工单修改 `executorHint / accessMode / attachments` 时，同样在 Resolve 期执行目标执行者 P2 与沙箱/图片/禁区兼容性预检，批准后由 `ticket.updated` 清空旧 `executorId=null` 解绑出队并重入派发判定）；
    - **`create.executorHint` 是硬首选来源**：若用户/ Chat 明确指定执行者，Resolve 先按 ID 或唯一标题命中已纳管执行者并做工作区/沙箱/图片兼容性校验，直接覆盖 Phase A 的 `preferredExecutorId`；未命中纳管池时再精确匹配宿主现有会话（唯一命中则进入 observe 轻量纳管路径，重名/找不到/不兼容则 `need_user_confirm`），不再静默落到 Phase B 自动选人；`newExecutor` 与 `executorHint` 仍互斥；
    - **系统回调回合（`!isHumanTurn`）动态推进三条件门控**：`create` 须满足以下两路之一，否则 0 LLM 直接拒绝：① **既有计划推进**：同时满足 `Plan.status === 'active'` + 可执行态（`trigger == null || trigger.firedAt != null`，彻底杜绝尚处 `firedAt === null`（armed）的未来计划被无关回调提前抢跑）+ 命中本回合因果唤醒源 **`activeTurnWakePlanIds`**（严禁在通知入队时写入，**仅在 Chat 会话 `agent/pre-step` 按本回合实际 `claimed` 到的 `UserMessage[]` 精确派生并在同一 `turn` 内跨多 Step 单调并集累积**——覆盖 `[RIA_PLAN_SCHEDULE]`、本回合新建的周期触发计划与 Supervisor 出站通知 `messageId → wakePlanIds[]` 有界映射表，其中 `ticket.settled` 通知会附带 notes 引用该结算工单 ID 的 **pending 或 active** Plan 并登记其 planId，仅在回合 `turn/end` 清空回收）；② **DSH 原生周期 `scheduler` 触发回合**：由用户创建的周期定时消息（`source.kind === 'schedule'` 且非 `[SCHEDULE CHANGE]`、非内部反思提醒）直接派发单步工单或为同回合新建的一次性 `active Plan` 派发首单。通过硬规则后照常走二元语义 Gate（结合 `Plan` 全文 / 定时提示词、`trigger.condition` 与最新工单 `latestReply` 核验条件是否真正满足、是否符合授权范围或需请示用户，**零人为步数/返工硬上限**）；
    - **规则驱动收尾操作统一收拢至 `Plan`**：若 Gate & Phase A 命中的项目长期规则明确约定工单完成后执行归档临时会话、压缩上下文、切回模型或恢复权限等收尾动作，而本次 `create` 未绑定 `active Plan`，则 Gate 返回 `reject(invalid_intent)` 引导 Chat 先建立轻量 `Plan` 再派单，确保全部用户侧前后置会话操作统一走 `Plan` 管道（彻底消除 `Ticket` 与 `Plan` 双轨）；
    - **建单期同事务 0 写 `plans` + 自动固化 `planNotes`**：`commitTicketBatch` 在同步事务内落盘带 `planId` 的 Ticket 时，在同一 SQLite 事务内直读 `plans` 表目标计划的 `notes` 一次性固化写入 `ticket.created` 与 `tickets.plan_notes`（建单后不随计划后续改稿回写），并按该 `planId` 最后一张工单的 `topicId` 确定性复用或新开 `Topic`（不单独维护，对 `plans` 表 **0 写入**）；**既有工单可通过 `ria_chat_tickets(actions[update], patch:{planId})` 补绑当前 active Plan**（`null` 可解绑），storage 同事务补齐 `planNotes`，不得改绑到其他计划；**仅 planId 补绑特例允许 `running` 工单，`blocked` 工单则 `restore=false`、不隐式恢复**（改其他字段仍仅限 open/blocked）；
    - **跨工作区 / 跨主机 `follows` 与 `Plan` 合法性**：允许 `follows` 与同一 `Plan` 下的多步工单跨越不同的 `(driverId, cwd)`（如本机 `'dsh'` 写代码 → 远程 GPU `'dsh:<name>' / 'acp:<name>'` 跑实验 → 本机汇总）；每张单自身的执行者选人与绑定仍严格遵守其自身 `exact (driverId, cwd)`；跨仓 `followsContext` 自动传递上游交付摘要；
    - **不支持原生 `steer` 执行者的确认式中断续跑（`supportsMidTurnSteer === false`）**：当用户显式 `steer` 在跑工单 `T`、且目标执行者驱动的 `capabilities.supportsMidTurnSteer === false`（如标准 ACP v1）时，Level 1 硬门禁强制 `RecentUserBuffer.isHumanTurn === true`；若**当前人类回合原话**尚未明确确认中断当前 `(ticketId, attemptNo)`（严禁复用 `RecentUserBuffer` 中早期历史回合的旧确认），Gate 返回 `reject(code='need_user_confirm')` 提示「目标执行者不支持回合中插话，是否中断当前正在执行的步骤并追加这条指令继续（可能打断在跑工具调用，工单保持 `running` 不按取消处理），还是等当前回合完成后追派 Follow？」；用户当轮显式确认后 Gate 批准 `interruptAndContinue: true` 并写 `audit.jsonl`，Runtime 持双锁先同步结清 `E` 上全部挂起 `LiveDecisionSlot`（含 `assessing`）为 `cancelled`，再先调 `driver.steer(..., { interruptAndContinue: true })`（仅 `{ delivered: true }` 才提交 `ticket.steered`），由驱动内部完成非阻塞 `session/cancel` 屏蔽 `aborted` + 续发 `session/prompt`，**工单全程保持 `running` 不按取消处理**（若确认期间工单已进入 `activeVerdicts` 或结算则按版本/状态漂移干净拒绝）；
    - **Chat 主动补充说明（`context_assist`）双层门控**：当用户在已纳管监听会话（`dispatch / observe`）直发任务或中途插话时，Chat 结合完整对话上下文判断确有必要才发起 `ria_chat_tickets({ actions: [{ action: 'steer', kind: 'context_assist', ticketId, message }] })`：
      1. **Level 1 硬门禁（0 LLM）**：必须满足 `settings.contextAssist === true`；无论是否人类回合（人类亲口要求插话走标准 `kind='user'`），均必须命中本回合因果唤醒集 **`activeTurnWakeTicketIds`**（与 `activeTurnWakePlanIds` 同构，仅在 Chat `agent/pre-step` 按实际领取到的全部 `observedSlot` 建单/续跑通知——不限原单 `origin='observed' | 'ria'`——及 `session_user_message(..., runningTicketId)` 精确派生并跨 Step 单调并集，`session/event('turn/end')` 清零）；目标执行者必须仍在管 `isEnrolled(E) === true`；目标工单须满足 **`status === 'running' && isClaimed(T) && !activeVerdicts.has(T)`**（防未领期误注前序人类回合）；同 Chat 回合内由独立 **`TurnContextAssistQuota`**（严格区分 `inFlight` 并发占位与 `committed` 已送达集合，门禁与快照仅把 `committed` 视作已用，投递/门禁失败自动释放 `inFlight`、Chat `turn/end` 清零）实现每单至多 1 条防并发双调刷屏；
      2. **Level 2 语义 Gate（LLM）**：严格核验内容仅为非强制背景线索、同仓并发写预警或可用参考资料目录，绝不篡改、违背或扩充用户原任务意图，且具备明确增量价值；
      3. **无误唤醒投递与协议级标记**：Runtime 统一附加 `[阿汐补充参考（非强制指令，以用户原话为准）]` 前缀、写入 `audit.jsonl`，并以 **`ifBusyOnly: true, contextAssist: true`**（**不加入 `pendingMessageIds`**）投递（DSH 编码为 `ria:assist:<msgId>` 仅在开放回合调 `agent.inject()`，绝不误唤醒空闲会话；回放 `user/message` 时自动还原 `input_committed(origin='ria_steer', contextAssist=true)`，异常 `turn/end` / `agent/status('idle')` 直接扫描 `agent.inbox` 清除残留并补记 `audit.jsonl(context_assist.discarded_on_turn_end)`，零全局消息反查表、绝不触发 `session_user_message` 回声；`supportsMidTurnSteer === false` 执行者直接返回 `{ delivered: false }` 零打断）；
  - **`ria_chat_stop`（显式目标多义或 `mode='cancel'`）**：展开精确的目标工单清单、`open` 排队单与无工单活跃会话清单 `abortSessions[]`；明确则立刻放行，模糊则 `reject(need_user_confirm)`；
  - **`ria_chat_forward`**：**无运行工单时不进入 observedSlot、也不做 post-hoc 归因**——Level 1 硬规则拦截系统通知回合（`!isHumanTurn`）、内部角色会话与已归档会话；**所有驱动/会话均须实现 `forward()`，不再按驱动设置转发门槛**；Level 2 LLM 严格校验「用户确有显式直转意图 + 原文逐字忠实无夹带」；放行后若目标为未纳管普通会话则自动轻量登记为 `mode='observe'`，投递按驱动执行并写 `audit.jsonl`：DSH 以 **`steer` 模式尽快送达**（空闲立即开回合，在跑于最近 step 边界插入，不写入在跑工单 `pendingMessageIds`）；ACP v1 对既有会话直接发 **`session/prompt`**（空闲立即开回合，当前 prompt 在跑时事件驱动排队，结束后按序发送，不打断当前回合、不修改会话模型/配置、不新建会话，也不写入在跑工单 `pendingMessageIds`）；**转发落在运行中工单时**仅作为该工单输入；**无运行工单时**以本回合 `forwardTurn` 标记在 `turn_end` 直接经 `session_reply` 回传 Chat，绝不回推 `session_user_message` 回声，不改写历史 failed 工单，也不新建 observed 工单；
  - **`ria_chat_session`（统一执行者会话配置与运维，两级风控 + `Plan` 回调授权 + 空闲独占护栏）**：经 `ExecutorDriver`（`updateSession / compact / archive`）按 `driverId` 路由，严守零定时器不设 TTL 自动回滚：
    - **两级风控边界**：① **常规可控操作（无需高风险开关）**：**会话重命名（`title`，DSH 经 `sessionController.rename` 同步落盘并触发 `meta_changed(title)`；仅改标题时无需等待会话空闲）**、切换模型与思考强度（`model`，经 `driver.listModels()` 预检已授权可用）、触发上下文压缩（`compact`，经宿主根 `commands` 服务执行官方 `/compact`；模型切换后 routed header 陈旧时先用内部 follow-up 刷新，该内部回合不向 TicketEngine 发射 `turn_end`，不直接访问 preset 隔离组内的 compaction 服务）、归档 Ria 自建会话（`archive` 且 `E.createdBy === 'ria'`）；② **高风险操作（须开启持久化开关 `settings.allowHighRiskSessionOps === true`）**：变更既有会话 `sandboxMode / permission`（无论提权、降权或 `Plan` 中临时改权限与恢复）以及归档用户原生会话（`archive` 且 `E.createdBy === 'user'`）；
    - **Agent `preset` 不可热切换硬约束**：**DSH 暂不支持更改已有会话的 Agent `preset`**（仅新建会话时可通过 `ria_chat_scope(create_executor)` 或 `dispatchSpec.preset` 设置）；若用户在既有会话上请求切换 `preset`，Resolve/Gate 明确返回 `reject(code='need_user_confirm' | 'invalid_intent')` 说明限制，并引导改为在同工作区新建带目标 `preset` 的会话；
    - **双路授权 + 强制写前审计**：仅在①人类回合（`isHumanTurn === true`）用户原话明示，或②系统回调回合（`!isHumanTurn`）命中 `active Plan`（可执行态）+ 属于本回合 `activeTurnWakePlanIds` 且语义 Gate 核验 `Plan.notes` 明确授权该阶段对目标会话执行本操作时放行；落执行前须强制写入 `audit.jsonl`（含 `oldValue / newValue / planId? / reason / actor / outcome`，审计写失败则拒绝执行）；
    - **执行期空闲独占护栏（`withExecutorLock(E)`）**：`updateSession(model / sandboxMode / permission) / compact / archive` 均须在 `withExecutorLock(E)` 内复核 **`!hasActiveOccupancy(E) && probe(E).status === 'idle'`**（`archive` 额外校验无 `open(executorId = E)` 排队单；纯改标题 `title` 仅持 `withExecutorLock(E)` 无需等待空闲）；若目标会话正忙（如前序单未完或刚被 `wakeExecutorQueue` 唤醒另一张无关单 `T_other`），**严禁中途篡改模型/权限或撞车压缩**，确定性返回 `reject(code='executor_busy', runningTicketId)`——常规切模型/压缩可由 Chat 给 `Plan` 挂 `on_tickets([runningTicketId])` 等其结单自动续推，若属临时提权后的权限恢复遇阻则立即显著告警用户处理；
  - **`ria_chat_memory`**：预检模型/驱动授权可用性 + 同 `scope`（`global / user / project:<id>`）全量 `active` 条目防重、合并与冲突检测，支持用户显式维护 `important: boolean` 重要标签（严格限定仅用户操作可置/改 `important`），经 `commitCognitionBatch` 追加 `cognition_events`（写清 `source / source_ref / reason`）并同步物化 `cognitions`；
  - **`ria_chat_respond`**：硬规则拦截系统通知回合，校验用户近期原话明确表态，多挂起项未指明目标时拒绝防误批；
  - **看板交互不做免 LLM Gate 快通道**：看板上的「说」与工单交互消息仅附带所在 Topic / Ticket 位置提示走 Chat 标准流程（防止用户点错入口误绑；仅挂起中的审批卡片「允许一次 / 拒绝」直接对接 Supervisor 的 `LiveDecisionSlot` 竞速槽）。
- **统一二元返回**：
  - **`approve(resolvedPlan)`（`TrackedReadonlyStorage` 自动前置录制 + 读时版本校对 + `applyTickets` 部分失败保护）**：`resolveIntent` 统一通过只读追踪包装 **`TrackedReadonlyStorage`** 运行各域解析——精准点查自动录制已有实体的版本/快照并汇入语义 Gate 证据目标，而 `list*()` 全表扫描、缺失点查以及经 `untrackedStorage()` 发起的 ID 分配碰撞探测 / 候选枚举 / 展示查询绝不污染前置条件，最终以自动录制为底、由 `resolvedPlan` 显式前提优先覆盖；Runtime 在落盘同步事务内（并对受影响新入池/目标会话做 0-LLM `probe().status !== 'archived'` 检查）经 `verifyResolvedPreconditions` 复核前置条件，若 Gate 耗时期间发生冲突漂移则整批原子拒绝、零部分写入并返回 `need_user_confirm`；此外在 `ria_chat_tickets` 中，当 SQLite 批次已成功提交（或前序 `steer` 已成功送达）而后续实时 `steer` 失败（如 `ticket_busy`）时，`SupervisorService.applyTickets` **保留并返回已落盘的 `ticketIds / tickets / topics / steers`**，同时附带 `failedSteers[]` 与 `partialFailure: true`（绝不把已提交派发的工单吞成纯 `reject` 诱发 Chat 重复建单；仅当此前零提交且零成功 `steer` 时直接返回 `reject`）；
  - **`reject({ ok: false, code, reason, question?, options?, candidates?, runningTicketId?, winner?, outcome? })`**：零落盘、零脏目录：
    - `code: 'invalid_intent'`：Chat 调错（误把问答当派活、把补充回答误开 Follow、系统回调无 `active Plan` 擅自建单、篡改原文、引用不存在历史单等）→ Chat 当轮修正重调或直接回复；
    - `code: 'need_user_confirm'`：用户原话存疑、新项目目录未约定、通用调研与已有项目领域相关、指定会话找不到/重名/已归档/跨仓、同仓明显写撞车、无原生 `steer` 需确认中断续跑、或 Phase B 选人分歧 → **禁止 Chat 猜测重调**，原样呈现选项交由用户拍板；
    - `code: 'executor_busy'`（运行期并发状态码）：`ria_chat_session` 遇目标执行者正忙时返回（附 `runningTicketId?`），供 Chat 挂 `on_tickets` 等待或向用户告警；
    - `code: 'already_decided'`（运行期幂等状态码）：`ria_chat_respond` 命中已被原生 UI/看板抢先结案的审批或提问槽位时返回（附 `winner / outcome`），供 Chat 如实转告用户。

---

## 2. 两阶段派活路由（Phase A 产出 `dispatchSpec` → 纯函数 Phase B 选人）

```text
[Chat 提交 ria_chat_tickets({ create?, actions?, chatContext? })]
        │
        ▼
┌─────────────────────────────────────────────────────────────┐
│  Resolve 阶段（严格只读，对数据库 0 写入、对硬盘 0 副作用）    │
│  1. 确定性预解析：Hint 匹配（follows/planId 存在性校验，天然无环）│
│     + 系统回合（!isHumanTurn）必须命中关联 active Plan 硬门控  │
│  2. Gate & Phase A（合并 1 次无会话结构化 LLM，注入纯自然语言 │
│     global/user/project:<id> 规则、目标工作区执行者画像（含  │
│     posTags/negTags/tags/sandboxMode）与关联 Plan）：        │
│     · Workspace 四选一：                                     │
│       - existing(projectId, cwd)                             │
│       - create(name, path)  默认先确认目录，有约定直建空目录ready │
│       - temp(scratchDir)    <riaRoot>/scratch/… 默认不归档   │
│       - need_user_confirm   含「通用调研与已有项目领域相关」  │
│     · 产出：accessMode('read'|'write')、acceptance、         │
│             preferredExecutorId?、ruleTargetExecutorId?、    │
│             excludedExecutorIds?（语义评判 negTags 与禁区）、 │
│             dispatchSpec?({ model?, preset? })               │
│             （结合项目自然语言规则与原话直接产出，供 P1 零 LLM │
│               照单执行，零模式匹配 DSL；事后归档/压缩/恢复   │
│               配置类规则统一归 Plan + ria_chat_session）、   │
│             planId?、follows[]、Topic 归属 + 可选 topicTitle、│
│             同仓并发写明显撞车识别 concurrentWriteConflict    │
│  3. 当场调纯函数 resolveExecutor() 选人                       │
│     → 遇 ask 直接整批 reject(need_user_confirm)，零脏单！     │
└──────────────────────────┬──────────────────────────────────┘
                           │ Gate 返回 approve(resolvedBatchPlan)
                           ▼
      [storage.commitTicketBatch() 单事务同步落库 Topics/Tickets/Actions]
                           │
                           ▼ (每张单均立即进入派发判定，零期货单)
             [执行期：brief-builder → 双锁派发 / SQLite FIFO 排队]
             · 锁外现采 followsContext + concurrentPeers，
               经 runtime/brief-builder 渲染为纯文本 DispatchPayload
             · withTicketLock(T) → withExecutorLock(E)（0 LLM）：
                 - 若 E 有活跃占位（running 单或 observedSlot）
                   → 记 executorId=E 稳态留 open（纯净 FIFO 排队）
                 - 否则不检人类 idle，先写 pending_dispatches 再调 driver.dispatch
                   成功，随即同事务清除并置 running（未领）+ followAppliedAt=now
```

### Phase B 确定性优先 6 级选人漏斗（`judge.resolveExecutor` 纯函数）

| 优先级 | 命中条件 | 决策 | 是否调 LLM |
|---|---|---|---|
| **P1** | 本单 `dispatchSpec` 非空（由 Gate & Phase A 结合用户原话、`chatContext` 与自然语言 `rule` 产出 `{ model?, preset? }`；若规则含事后归档/压缩等收尾步骤由关联 `Plan` + `ria_chat_session` 统一承接；**若本单携带图片附件且 `ticket.driverId` 的 `capabilities.supportsImages === false` → `reject(need_user_confirm)`**；注：`update / reopen` 恢复优先复用原存活 `attempts.at(-1).executorId`，不满足时才进入 P1..P6） | `create(ticket.driverId, spec)`（经 `ExecutorRegistry` 路由至本单目标驱动） | **否（0 次）** |
| **P2** | `preferredExecutorId` 非空（用户显式指定执行者，且 `exact (driverId, cwd)` 匹配、未归档；含 `dispatch / observe` 及唯一命中的宿主未纳管普通会话；**若点名命中 `negTags` 负向禁区且未明示破例，Gate 先 `reject(need_user_confirm)` 确认破例或换人；若 `write` 点名只读会话或带图片附件点名 `supportsImages === false` 驱动，属平台/沙箱硬约束不可盲目破例，直接 `reject(need_user_confirm)` 请用户改为只读/调整沙箱/去掉图片或换执行者**） | `dispatch(E)`（即便 `E` 正忙也不变；未纳管普通会话在 `commitTicketBatch` 同事务轻量登记为 `observe`、不升 `dispatch`、不触发摸底；找不到/重名/跨仓/跨驱动→`need_user_confirm`） | **否（0 次）** |
| **P3** | Phase A 结合目标工作区 `project:<id>` 长期分工规则与执行者画像产出 `ruleTargetExecutorId`（且未被排除、沙箱与图片能力兼容） | `dispatch(E)` | **否（0 次）** |
| **P4** | **原始** `dispatch` 候选池为空（`rawPool.length === 0`，如 `create` / 新建 `temp` / 空工作区；**带图片附件且目标驱动 `supportsImages === false` 时 `reject(need_user_confirm)`**） | 直接 `create(ticket.driverId)`（若该 `driverId` 未注册则报错，严禁将远程/ACP 单误落本机 `'dsh'`） | **否（0 次）** |
| **P5** | 经确定性预过滤（剔除 `excludedExecutorIds`、`accessMode==='write' && sandboxMode==='read-only'`、以及带图片附件时 `driver.capabilities.supportsImages === false`）后仅剩 1 个候选 `E`（含已有 `temp` 续跑），且 `posTags` 无定位冲突；**若本次属 `update / reopen` 恢复重选（未经过 Phase A），仅当 `E.negTags.length === 0` 且目标工作区无 `active` `project:<id>` 分工/路由规则时才 0 LLM 直派，否则转 P6 把关** | `dispatch(E)`（即便 `E` 正忙也不变） | **否（0 次）** |
| **P6** | 过滤后候选池 ≥ 2，或过滤后为 0 但原池非空（`rawPool.length > 0 && filteredPool.length === 0` → 直接 `ask` 请用户决定新建、换驱动或破例，绝不静默乱建或硬派），或 `reopen` 唯一候选带 `negTags` / 所在项目含 `project:<id>` 分工规则 | 调 **1 次无会话 Phase B LLM**（仅在过滤后候选池上参考 `posTags / negTags / tags / project:<id> 分工规则 / sandboxMode / idle 参考状态 / 同仓在跑 write 摘要`）→ `dispatch(E)` / `create(ticket.driverId)` / `ask`（顺带识别明显写撞车） | **是（1 次）** |

> **负向禁区（`negTags` + 规则）、只读沙箱（`sandboxMode`）与图片能力（`supportsImages`）三重护栏**：
> - `negTags` 仅作高显著性语义信号交由 Phase A / Phase B LLM 判定并输出本单 `excludedExecutorIds`（**严禁做子串/正则硬匹配**，既不漏判“审一下这个 PR”等隐式 review，也不误伤“开发商品 review 评价接口”等业务词）；
> - `sandboxMode === 'read-only'` 对 `accessMode === 'write'` 工单、以及 `driver.capabilities.supportsImages === false` 对带图片附件工单在 Phase B 与 `wakeExecutorQueue` 均走 **0 LLM 机械硬过滤**（属平台/沙箱硬约束，**不可破例强派**，仅可通过改 `accessMode='read'`、经 `ria_chat_session` 调沙箱、去掉图片附件或新建/换驱动解决；仅 `negTags` 语义禁区支持用户明确「本次破例」）；若全仓原有执行者均被排除（`rawPool.length > 0 && filteredPool.length === 0`），直接返回 `ask(need_user_confirm)` 请用户拍板，绝不违背用户禁区硬派或静默丢弃图片；
> - **临时提权隔离防串享**：Phase B 自动候选池（P5/P6）默认隔离 `sandboxMode === 'danger-full-access'` 会话（仅剩唯一候选时转 `ask` 确认）；同时 Resolve 期进一步检查是否存在**另一张**含高风险权限步骤且关联该执行者的 `active Plan`（`otherPlan.planId !== planId`）——仅在该情形且用户未通过 `executorHint` 或 Phase A `preferredExecutorId` 显式点名时，才将该执行者追加进 `excludedExecutorIds`（连同 P3 `ruleTargetExecutorId` 一并避让），从而避免误伤无提权计划的常规全权限会话、同提权计划内步骤以及用户自然语言点名。

---

## 3. 同 Executor 排队与同项目并发写协作

### 3.1 纯净 SQLite FIFO 排队（`open + executorId`，与 `preferredExecutorId` 解耦）
- **每张工单即刻就绪**：多步任务编排由 `Plan(status='active')` + Chat 动态建单驱动，SQLite 中每张 Ticket 均代表当下真正要派发或排队的真实工单；
- **纯净队列不变量**：静态指定记在 `preferredExecutorId`；仅当目标 `E` 已有活跃占位（`running` 单含内存 `activeVerdicts` 结算中，或 `observedSlot`）时，才写 `executorId = E` 稳态留 `open`（按 `createdAt ASC` 排队）。因此 **`status='open' AND executor_id=E ORDER BY created_at ASC`** 100% 纯净等价于 `E` 的就绪 FIFO 队列；中途改派、改需求或取消只需更新 SQLite 一行，零断链风险；DSH 与 ACP 100% 对称且永不与 `steer` 串台。
- **唤醒与防脏现场保护**：
  - 严格执行统一**槽位释放不变量**：
    - 会话已 `archived / closed` → 排队单转 `blocked(blockerCode='environment_lost')`；
    - 前单已领取（`isClaimed(T)`）后非正常离场（`failed / cancelled / blocked`，含 `turn_aborted / user_paused`）→ 将未在阶段 A 冻结的同 `E` 就绪 `open` 排队单清空 `executorId=null` 并确定性转 **`blocked(blockerCode='executor_interrupted')`** 防冲入半成品现场；
    - 其余释放（`done`、`!isClaimed(T)` 暂停/取消、`observedSlot → ignore`）→ 触发 **`wakeExecutorQueue(E)`**（派发前先跑 0-LLM 前置核验：`!archived`、`E.cwd === T.workspaceCwd`、`!(write && read-only)`、带图则 `supportsImages === true`，不符则解绑转 `blocked`）现采最新上下文派发队头（工单结算通知若带 `planId` 自动附带关联 `Plan` 由 Chat 动态推进下一步）。

### 3.2 同项目并发写协作（轻量双层防撞，零重型锁）
1. **零额外开销的明显撞车识别**：读+写直接并行；写+写且模块可区分允许并行；Gate & Phase A（0 额外调用）与命中 P6 时顺带输出 `concurrentWriteConflict`。Phase A 输入现已携带全部同仓 running write 工单摘要（`concurrentWrites`），Resolve 另做确定性兜底：若目标工作区当前没有 running write 工单，忽略模型误报的 `concurrentWriteConflict=true`；仅当确有同仓 running write 才按该标记拦截。识别到明显同文件/同核心撞车时，建单直接 `reject(need_user_confirm)` 问用户「排到同一执行者队列 / 记入 `Plan` 稍后再推 / 仍并行开跑」，唤醒单则转 `blocked(blockerCode='concurrent_write_conflict')`。
2. **`brief-builder` 认知分级渲染（重要内联 + 目录按需索取）与共享仓库礼仪**：`TaskBrief` 由 `lib/supervisor/runtime/brief-builder.ts` 统一渲染为纯文本 `DispatchPayload.text`：
   - **重要认知内联 + 参考资料目录**：读取 `status === 'active'` 且 `scope ∈ {'global', 'project:<workspaceId>'}` 的认知条目（严禁泄露 `pending_review`、`user` 隐私或其他项目）：① 将用户标记为 **`important === true`** 的条目直接内联进 `TaskBrief`（项目概览不再内联，改由单条项目概览参考资料按需索取）；② 同时在末尾附上「可用的参考资料」目录：项目概览先作为单条 `[REF-overview-<workspaceId>] 项目概览（<workspaceName>）` 列出（仅列 ID、可读标题与最后更新时间，不列正文），其余按 `scope` 与 `kind`（`rule / fact / preference / experience`）自动分组为合集（如 `[REF-col-project-<id>-rule] 项目规则合集`、`[REF-col-global-fact] 全局事实合集`），合集项仅列稳定合集 ID、可读标题、成员数与最后更新时间，**目录不逐条列出成员 cognition**；执行者无论在普通回复（`turn_end`）还是提问交互（`ask_user_question / elicitation`）中按项目概览 ID 或合集 ID 索取时，Ria 均返回最新**完整 `body`**（项目概览单条返回 overview 正文，合集返回组内全部成员正文），也兼容按已知单个 `cognitionId` 精确索取；旧 `REF-col-overview-<workspaceId>` 仅作为兼容别名解析到项目概览单条、不再出现在目录；交付记录项目概览键 `<REF-overview-id>@<version>`、合集键 `<collectionId>@<collectionVersion>` 与各成员键 `<cognitionId>@<version>`（同版本去重、内容/成员更新后版本变化可重新索取），最大化兼容全部 DSH 与 ACP 执行者；
   - **共享仓库礼仪与 `concurrentPeers`**：凡目标工作区存在 ≥2 个已纳管会话（或当前存在活跃同伴单），`write` 单派发时自动注入 `concurrentPeers` 快照与共享仓库 Git 安全礼仪（收敛改动范围、严禁对非本单未暂存改动执行 `git checkout -- . / git reset --hard / git clean -fd` 或随意切分支、遇直接文件冲突停下汇报），**绝不向已在跑同伴发系统 `steer` 打扰**。

### 3.3 `PlanTriggerEngine`（事件驱动触发与防重防漏闭环，零 Ria 内部定时器）

负责定时、重启、前置工单与远端驱动就绪等计划触发编排，复用统一事件机制与 DSH 原生能力，不侵入 Ticket 通用状态机（全系统遵守三层单向锁序 **`withPlanLock(P) → withTicketLock(T) → withExecutorLock(E)`** 且每层至多同时持 1 把锁，0 LLM 持锁并受 `AsyncLocalStorage` 运行时锁序断言保护）：

1. **一次性定时触发（`schedule` · 对接 DSH 原生 `ctx.schedule` + `agent/pre-step`）与周期任务直委 DSH `scheduler`**：
   - **一次性定时 `Plan`**：计划激活时由 Runtime 在 DSH 原生 `ctx.schedule` 注册一次性任务指向 `chatSessionId`（提示词携带 `[RIA_PLAN_SCHEDULE planId=... triggerVersion=...]`，以 `chatSessionId` 为 `actorSessionId`）；
   - **周期重复任务（不做周期复用 `Plan`）**：凡「每天早上 9 点检查昨日报错日志」类周期需求，直接由 DSH 原生 `ctx.schedule` 管理周期定时任务（指向 `chatSessionId`，不携带 `[RIA_PLAN_SCHEDULE]` 也不占 `plans` 表）；每次到点触发时作为独立定时回合进入 Chat，由 Chat 新建一个全新的**一次性 `active Plan`**（多步任务）或单张 `Ticket`（单步任务），各次执行天然隔离、绝不被昨日阻塞单卡死；
   - 到点投递到达 Chat 会话时（DSH `source.kind === 'schedule'`，含 `[SCHEDULE CHANGE]` 在内一律保持 `RecentUserBuffer.isHumanTurn = false`），通过 DSH 原生 **`agent/pre-step`** waterfall **严格遵循下游优先**：
     - 先执行 `const decision = await next()`，若 `decision.kind !== 'enter'` 直接原样透返（**零写库**）；否则仅扫描本步已领取的 `decision.messages`，非 `[RIA_PLAN_SCHEDULE]` 的消息（含周期定时提示、`[SCHEDULE CHANGE]`、定期反思提醒及真实人类消息）完整保留、绝不误吞；
      - 对命中 `[RIA_PLAN_SCHEDULE planId=... triggerVersion=...]` 的一次性计划条目分类处理：
        - **过时或真重复**：`Plan` 非 `active`、`triggerVersion` 过期，或已点火（`trigger.firedAt != null` 且非下述提交前同消息重领）→ 剥离该条目（顺手异步清理/停用孤儿 `scheduleId`）；若剥离后已无任何非 `runtime-context` 业务消息，则**连同 `runtime-context` 一并清空返回 `{ ...decision, messages: [] }`**（0 LLM 调用、以 `completed` 干净结束），且若此时 **`agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0`**（队列里还排着真实人类消息或其他通知），在紧随其后的 `agent/status('idle')` 边界调用宿主原生 **`agent.wake()`** 无定时器续唤醒队列，彻底杜绝空批次导致后续用户消息搁浅；
        - **`returnClaims()` 提交前重试**：若 `trigger.firedAt != null && trigger.deliveryMessageId === msg.id` 且该 `msg.id` 尚未落入 Chat 持久日志（如前次 `prepareCall()` 报错/取消被退回重领）→ 不重复点火改写 `plans` 表，直接重新登记 `planId ∈ activeTurnWakePlanIds` 并替换为最新完整 `Plan` 上下文；
        - **首次有效点火（`trigger.firedAt === null`）**：在 `withPlanLock(planId)` 内通过同步 SQLite 事务原子更新 `plans` 表中该计划的 `trigger`（记 `firedAt = now`、`deliveryMessageId = msg.id`，单调不可逆、不重武装，并记事件至 `supervisor-events.jsonl`）、登记 `planId ∈ activeTurnWakePlanIds`，替换为完整最新 `Plan` 上下文（`displayTitle(notes 首行) / notes / trigger / 关联单简表`，免疫 Chat compaction），并事后异步删除已完结的 DSH 一次性 `scheduleId`；
   - 订阅 DSH **`schedule/changed`** 与启动期 `reconcileOnBoot` 双向对账：
      - 实时 `schedule/changed` 仅同步仍未点火（`firedAt === null`）计划的外部删除/暂停/改时（忽略一次性任务正常送达后的 `'ended'`）；
      - **`reconcileOnBoot` 补救 DSH 收据后丢失投递窗口**：若某 `active` 一次性 `schedule` 计划仍未点火（`trigger.firedAt === null`），而 `ctx.schedule.view({ id: scheduleId })` 已呈 `status === 'ended'` 且带 `lastDelivery`——检查若 `lastDelivery.messageId` **既不在 Chat `inbox` 中、又未落入 Chat 持久日志**（DSH 优雅停机丢弃未执行收件箱消息），当场在同步 SQLite 事务中将该计划 `trigger` 置 `firedAt = now, deliveryMessageId = lastDelivery.messageId` 并唤醒 Chat，彻底闭合丢单窗；同时清理无主 `[RIA_PLAN_SCHEDULE]` 孤儿条目。
2. **重启一次性触发（`on_boot` · 对接 `reconcileOnBoot`）**：
   - 武装时写入当前进程唯一 `armedBootId = currentBootId`（确保当次进程绝不误触）；
   - 下次 DSH 启动运行 `reconcileOnBoot`（在全部在线驱动 `reconcileDriver` 追平之后），扫描 `plans` 表中 `status='active' && trigger.kind='on_boot' && trigger.firedAt === null && armedBootId !== currentBootId` 的计划 → 同步 SQLite 事务置 `firedAt = now`（单调不可逆，并记 `supervisor-events.jsonl`），推送唤醒消息到 Chat（经 `messageId → wakePlanIds[]` 映射表供领取回合的 `agent/pre-step` 写入 `activeTurnWakePlanIds`）。
3. **既有工单/条件触发（`on_tickets` · 订阅纯通用 `onTicketSettled`）**：
   - 与 `WorkspaceProfileSyncer` 并列订阅通用 `onTicketSettled(ticket)`（Ticket 子系统零业务耦合），并在任意入口使计划进入 `active` 且 `trigger.firedAt === null`（含 `create / set_trigger / pending·paused → active`）后立即做一次同期复核（消除 Gate 或 `paused` 期间目标单已结算导致的永久搁浅）；
   - 监听单结算时检查 `plans` 表中全部 `status='active' && trigger.kind='on_tickets' && trigger.firedAt === null` 且包含该 `ticketId` 的计划：
     - 当目标集合按 `mode ('all' | 'any')` 与 `match ('done' | 'terminal')` 满足点火条件时 → 同步 SQLite 事务置 `firedAt = now`（并将点火监听单快照记入 `supervisor-events.jsonl`），立即唤醒 Chat（附 `Plan` 全文、`trigger.condition` 与各监听单最终 `status / summary / latestReply`，由 Chat + Gate 语义核验条件是否真正满足后再决定派发后续工单或汇报拦截）；
     - 当 `match === 'done'` 且某监听单落入 **`blocked / failed / cancelled`** 时 → **绝不误点火，也不静默烂尾**：保持 `firedAt === null`（允许后续 `blocked` 恢复或 `failed` `reopen` 后无缝继续等待）并立即向 Chat 推送 `plan_watch_degraded` 提示由用户决定是否 `reopen`、改听 Follow 新单或取消计划。
4. **远端驱动上线触发（`on_driver_ready` · 挂接 `ExecutorRegistry.onDriverReady`）**：
   - 当离线远端 DSH Relay / ACP 驱动重新就绪并完成 `reconcileDriver(driverId)`（或从 `paused → active` 同期复核见驱动已在线）后，自动点火监听该 `driverId` 且 `firedAt === null` 的计划并唤醒 Chat。

---

## 4. 执行期原子 Follow、`blocked / failed` 四象限与叫停体系

### 4.1 执行期原子 Follow（先投递成功，再同事务提交）
- **零提前副作用**：建单期、排队期、投递失败期均对上游零影响；**绝不静默中止 `running` 老单**（老单在跑需用户明示，经双桶 `ria_chat_tickets({ actions:[cancel], create:[follow] })` 显式两步顺序执行：① 先在 `withTicketLock(T_old) → withExecutorLock(E)` 内对目标 `running` 单执行非阻塞 `driver.cancel({ removeMessageIds, stopBackgroundIds: T_old.backgroundWorkIds })` 并结挂起审批；② 再单次同步 `storage.commitTicketBatch()` 原子落库取消与新建 Follow 单，事务提交后再派发就绪新单——严守同步事务 0 `await` 且零误杀新单）。
- **锁外现采 `followsContext`**：同执行者接棒注直接上游精简结论；跨执行者接棒附直接上游详摘 + `readTranscript` 裁剪末轮回复 + 同 Topic 沿已生效 `follows` 最多 **3 跳祖先简摘**；跨执行者 Follow 异常 `write` 老单（`blocked / failed`）额外提示先以 `git status / git diff` 核查工作区残留未提交改动。
- **上游仍 `open / running` 时 Follow 单保持 `open` 等待**（`executorId` 可先入队），不会提前结算 `blocked`；**上游在 Follow 建单后转为 `blocked / failed / cancelled` 时，Follow 单停泊为 `blocked(need_clarification)` 等人工决策，绝不自动派发、绝不自动取消上游**；仅上游 `done` 才由 `TicketEffectExit` 调用 `wakeFollowersOf` 自动唤醒（跨执行者同样生效）。等待状态由 `ticket.created / ticket.queued.waitingUpstream` 持久化标记识别（建单即写，封口后台建单首次入队前窗口），不依赖易漂移的 `updatedAt`；`dispatchOpenTicketToExecutor` 在双锁内对持久化等待标记复核，发现非 done 上游时立即停泊，封口启动对账/崩溃恢复/跨执行者队列抢跑，不派发也不取消上游；停泊后的 Follow 经人类 `update(restore)` 明确恢复时标记被 restore 事件清除并直接放行（若上游仍 `blocked`，按正常 Follow 语义收口为 `cancelled(superseded_by_follow)`）；建单时上游**已经**处于 `blocked / failed` 或同批显式 `cancel` 的 Case 04 显式换方案语义仍保留（无等待标记）；`wakeExecutorQueue` 会把等待上游的工单作为 `waiting_upstream` 跳过继续尝试后续独立/已就绪 Follow 单，不再队头阻塞。
- **双锁内先向 `pending_dispatches` 控制表记轻量意图、再调 `driver.dispatch` 投递成功 → 同一次同步 `RiaStorage.transaction()` 原子提交**：删 `pending_dispatches`、提交 `ticket.dispatched`（`T_new` 切 `running`、`currentAttempt` 记 `claimedAt=null, claimedSeq=null` 并置 `followAppliedAt = now` 冻结 `follows` 生效）→ 所有 `follows` 上游设 `reviewedBy = 'auto_thread'`（分叉互不误伤兄弟叶节点）→ 仅 `blocked` 上游统一收口为 `cancelled(superseded_by_follow)` 并核销 `continued_questions` 中残留待答项（**绝不伪造 `done`**）；`failed` 上游保持 `failed` 不变并永久关闭 `reopen`（投递失败删 `pending_dispatches` 对上游零污染）。

### 4.2 `blocked / failed` 四象限动作边界
- `blocked` 原地恢复（回答问题 / 选人 / 暂停续跑）→ `ria_chat_tickets.actions[update]`（`blocked → open`）；
- `blocked` 换方案 / 改目标 → `ria_chat_tickets.create + followsHint`（执行期收口为 `cancelled(superseded_by_follow)`）；
- `failed`（无已生效 Follower）原目标重试 → `ria_chat_tickets.actions[reopen]`；
- `failed` 换方案 → `ria_chat_tickets.create + followsHint`（老单保持 `failed` 审计事实并永久关闭 `reopen`）。

### 4.3 叫停与暂停体系（`ria_chat_stop`，案例 10）
- **`pause` vs `cancel`、单发「停」与 `includeQueued` 契约**：紧急停止统一由独立高优先级工具 **`ria_chat_stop`** 承载，默认**一律统一走 `pause`**（`open / running → blocked(blockerCode='user_paused')`，含一次性只读摸底/反思单也一并 `pause` 不提前归档；阶段 A 在**单次同步 SQLite 事务**内一并将受影响工单关联及当前执行中（`trigger == null || trigger.firedAt != null`）的 `active Plan` 置为 `paused` 并冻结目标 `open` 单，零崩溃撕裂窗彻底掐断回调继续自动派下一步；若被暂停计划仍持有未清除的 `scheduleId`，按 `planId` 顺序持 `withPlanLock(P)` **先重读复核 `P.status === 'paused'` 且 `scheduleId` 未变更**再异步调 `ctx.schedule.edit({ id: scheduleId, action: 'update', patch: { active: false } }, chatSessionId)`；尚处 `trigger.firedAt === null`（armed）且无在跑工单的未来定时/重启/条件计划不被急停静默抹除，仅在停机回执中列出提示由用户按需用 `ria_chat_plan` 单独暂停/取消）。当用户单发「停」且未点名对象时，默认走 `mode='pause', scope='workspace'`（优先按当前对话焦点或省略 `target` 由 Resolve 锁定最近活跃工作区，0 LLM 秒停且不误停未点名的无单 `observe` 原生回合，回执一并列出其他仍在运行的工作区）。一句「继续」走 `ria_chat_tickets.actions[update]` 与 `ria_chat_plan(set_status='active')` 原地恢复。其中：`scope='ticket'` 不连带暂停同执行者排队单（按槽位释放不变量走 `executor_interrupted` 或 `wakeExecutorQueue`）；`scope ∈ {'executor','workspace','all'}` 且 `includeQueued=true`（`pause` 默认）时阶段 A 先把目标排队 `open` 单冻为 `user_paused`（`cancel` 同理直落 `cancelled`），阶段 B 不再覆写为 `executor_interrupted`。
- **4 道防跑偏护栏**：
  1. `driver.cancel({ removeMessageIds, stopBackgroundIds })` **非阻塞发射中止 + 同步清空本单收件箱残留 + 非阻塞终止本单追踪的 `backgroundWorkIds`（后台 `job` 与异步 `subagent`）**（不可中断工具的软停止护栏由驱动层内部封装，绝不在 `executorLock` 内 `await` 阻塞）；
  2. 范围急停先单同步事务冻结目标 `open` 单防 `wakeExecutorQueue` 抢跑，再逐个持 `withTicketLock(T) → withExecutorLock(E)` 非阻塞刹车并遍历结清内存 `LiveDecisionSlot` 全部挂起槽位，覆盖无工单活跃会话；
  3. 并发的 `dispatch` 与 `stop` 经单向双锁 `withTicketLock(T) → withExecutorLock(E)` 串行互斥，消除停止窗误杀新单；
  4. 异步迟到 `turn_end(aborted)` 按已收口 `attemptNo` 幂等丢弃。

---

## 5. 审批与带超时提问机制（统一归属 `Supervisor.runtime`，零定时器 + 多端竞速）

- **架构归属**：`LiveDecisionSlot`、风险评估协调与三端（原生 UI / Chat·微信 / 看板）同步 CAS 竞速**统一归属 `lib/supervisor/runtime/`**；`lib/executor/` 仅通过 `setInteractionBridge`（`bridge.isManaged` 绑定 Supervisor 的 `isBridgeActive(E)`：`mode !== 'unfollowed' || hasActiveTickets(E)`，所有在途工单统一处理不分叉；延长监听期 `!isEnrolled(E) && hasActiveTickets(E)` 的交互归属由唯一纯谓词 **`isTicketOwningCurrentTurn(E) = exists running T on E where isClaimed(T) && !activeVerdicts.has(T)`** 精确判定，为 `false` 时一律直接 `passthrough_to_native` 不误截无关回合）上抛原始请求与 `fallbackToNativeUi` 句柄，完全无业务耦合。
- **远程驱动本地缓存镜像与断网 Fail-open**：当 `isBridgeActive(E)` 集合变更或远程驱动重连就绪（`onDriverReady`）时，Supervisor 通过可选的 `driver.syncManagedExecutors(ids)` 将当前受管列表镜像下发给远端驱动本地缓存；远端在网络断开时自动 Fail-open 透传 `next()` 给远端原生 UI，绝不锁死远端用户交互。
- **两分支底层互动统一桥接（`ExecutorInteractionRequest` 严格判别联合）**：① `kind: 'approval'`（工具 / 沙箱提权审批：DSH `approval/request`、ACP `session/request_permission`）；② `kind: 'question'`（结构化多题交互 `questions[]`，以 `intent: 'question' | 'approval' | 'plan_review'` 区分常规提问、CUA 等提权审批与计划审阅：DSH `user-questions/request` 含阻塞超时与 `askTimed`、ACP 可选 `elicitation/create`）。所有倒计时、超时原语与取消信号（含 DSH `attachWait / watchTimeout / bridge.signal` 与 ACP `$/cancel_request`）均封装在驱动层内部，对外只暴露统一的 `ExecutorInteractionRequest.timeout` 与单一路 `signal`；Ria 内严禁任何定时器。
- **会话事件一视同仁的无闪烁统一预评估（`LiveDecisionSlot(state='assessing')`）**：
  - 所有受管会话交互请求（无论 `origin='ria' | 'observed'`、`mode='dispatch' | 'observe'`，也无论 `kind='approval'` 还是 `kind='question'` 如 DSH `ask_user_question` / ACP `elicitation/create`）统一自 `state='assessing'` 创建起即纳入同步 CAS 状态机管控，**评估期绝不调 `fallbackToNativeUi()`**（防原生弹窗闪现又消失）；若评估期间宿主 `req.signal` 触发 abort（或遇 `unfollow / pause / cancel / interruptAndContinue`），立即按结构化 `req.signal.reason`（`InteractionAbortReason`）或控制动作中断评估并确定性分流收口（`continued / timed_out / cancelled / passthrough_to_native`），绝不在已 abort 后调 `fallbackToNativeUi()`：
  - **`kind === 'approval'`（工具 / 沙箱权限审批）— 4 条前置硬护栏 + `assessApprovalRisk`**：
    1. Inspector 只读会话提权 → `hard_deny`；
    2. 全局 `strict` 策略 → 直转 `ask_human`；
    3. `mode='observe'` 且全局开关 `settings.observeAutoApprove === false`（不做单会话独立开关）→ 直转 `ask_human`；
    4. **只读工单 / 只读执行者硬防线**：当前工单 `accessMode === 'read'` **或目标执行者 `sandboxMode === 'read-only'`**（含未建单/`observed` 回合）时，对任何写文件 / 改库 / 沙箱提权 / 破坏性变更类工具调用禁止低风险自动代批、强制 `ask_human`；
    - 其余走透传 `request.signal` 的无会话轻量 LLM 风险评估（`Supervisor.judge.assessApprovalRisk`）：Fail-closed（报错/超时/`high` 一律 `ask_human`），自动代批**永远只给 `allow_once`**（含 ACP 也强映射 `allow_once`），**静默写 `audit.jsonl` 不向 Chat/微信刷屏**。
  - **`kind === 'question'`（结构化提问 / 提权 / 计划审阅）— 统一 `assessQuestion`**：
    - `intent !== 'question'`（如 `approval / plan_review`）直转 `ask_human`；
    - `intent === 'question'` 时，按目标执行者所属工作区通过统一的参考资料目录聚合（`allowedCognitionsFor` / `collectAvailableReferences` / `buildReferenceCatalog` / `buildReferenceCollections`）读取允许范围（`status='active'` 且 `scope ∈ {'global', 'project:<workspaceId>'}`，项目概览仍映射为虚拟项目级单条参考条目 `[REF-overview-<workspaceId>] 项目概览（<workspaceName>）`，在目录中独立展示、不再归入合集；无工作区行时优雅降级为仅 `'global'`，绝不含 `user` 或其他项目条目）的**目录**（不依赖是否已挂工单，亦**不受 `settings.observeAutoApprove` 限制**，因只读资料答复零副作用），目录先列项目概览单条，再列按 `scope+kind` 自动分组的合集 ID、标题、成员数与更新时间，不逐条列出成员 cognition；并走透传 `req.signal` 的轻量 `Supervisor.judge.assessQuestion`（`TurnVerdict.request_references` 亦复用同一目录顺序、范围白名单与去重键）：若执行者**纯粹**是在索取目录内项目概览单条、合集或兼容的单个成员/概览 ID，先同步校验所请求项目概览/合集/成员键未出现在 `deliveredRefKeys(T) ∪ actor.turn.deliveredRefKeys`，项目概览单条按 `<REF-overview-id>@<version>` 原子占位；合集请求按当前成员全集展开并原子占位写入归属 `ExecutorActor.turn.deliveredRefKeys`（同时记录合集键与成员键；单个成员更新后合集版本变化即可重新索取），校验通过后 Ria 直接以 `{ kind: 'answer', answers }`（DSH 填 `custom` 自由文本返回最新完整 `body`；项目概览返回 overview 正文，合集返回组内全部成员正文；单个成员仍兼容，旧 `REF-col-overview-*` 仅作兼容别名）静默答复、写入 `supervisor-events.jsonl / judge-context.jsonl` 并由执行者在同一 Turn 内无缝继续，零打扰用户；凡夹带需人类拍板的业务问题、索取已废弃条目（卡片附 `replacedBy` 提示）/越权（含跨工作区 `REF-overview-*` 或 `REF-col-project-*`）/不存在/重复同版本项目概览、合集或成员/评估超时/不确定，一律 **Fail-closed** 照常转入下述多端竞速 `ask_human` 卡片。
- **`LiveDecisionSlot` 同步 CAS 多端竞速、超时统一收口与临界闭环**：
  - 同步开放原生 UI（`downstreamAbort` 包装 `fallbackToNativeUi()`）、Chat/微信/QQ、看板三路入口，同步 CAS 保证唯一胜者：Chat/看板先赢立刻 `downstreamAbort.abort()` 撤原生弹窗；原生 UI 先赢撤回卡片并对迟到 `ria_chat_respond` 返回 `already_decided`；
  - 槽位事件 `onSlotChanged` 严格成对：仅真正进入 `waiting_human` 并发射 `opened` 卡片的槽位才会发射 `settled`（由 `cardNotified` 配对）；`assessing` 阶段被取消或自动放行/直接作答不发射孤立 `settled`；
  - **超时元信息透传与 `timeout.hold()` 对称保活**：向 Chat / 微信 / 看板推送待批/提问卡片时，根据 `req.timeout` 透传 `remainingMs` 与明确超时后果（`mode === 'fail_closed'` 提示「超时后自动拒绝失效」；`mode === 'continue_in_background'` 提示「超时后执行者先继续其他工作，你仍可随时补答」）；当 `req.timeout?.mode === 'fail_closed'` 且提供 `hold()` 时，用户在看板点击进入卡片开始作答即调用 `req.timeout.hold()` 永久取消本次倒计时；
  - **纯手机保活**：无活跃浏览器时 `fallbackToNativeUi()` 返回 `'unavailable'` 绝不提前结束槽位，静默继续等手机/看板批复或上游 `signal` 超时；
  - **拒绝附注处理与继续观测**：拒绝审批时若用户给出非空 `note`，统一写入 `audit.jsonl`——支持原生拒绝理由字段的驱动直接透传，DSH `approval/request`（原生 `ApprovalOutcome` 仅支持 `'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'`、无 `note` 字段）返回 `'rejected'` 并同回合由驱动经 `agent.inject()`（`origin='ria_steer'`，异常 `turn/end` 同步 `inbox.remove()`）将拒绝理由送达模型下一步（绝不另起新 Turn 打架），工单保持 `running` 继续观测本轮直至 `turn_end + TurnVerdict`；
  - **两类超时机制精确分流（同时覆盖 `ask` 与提权申请，零感知底层驱动细节）**：
    1. **可续答计时提问转 `continued`（`req.timeout?.mode === 'continue_in_background'`）**：驱动层已统一捕获 DSH 两路 `ASK_TIMED_OUT`（无浏览器 `req.signal` 与有浏览器 `attachWait` reject）并交付 `continued`——Supervisor 写入 `continued_questions` 控制表（无工单回合允许 `ticketId = null`）、撤回看板即时卡并向 Chat/微信发送极简「已转后台待答（`callId`）」提示，有在跑工单时留在 `running` 继续观测本轮直至 `turn_end + TurnVerdict`；
    2. **阻塞提权审批 / 阻塞提问超时失效（`req.timeout?.mode === 'fail_closed'` 或 `approval/request` 命中宿主工具/审批超时）**：绝不转 `continued`，同步 CAS 收口为 **`'timed_out'`**（Fail-closed）、立即撤回 Chat/看板卡片、写 `audit.jsonl`（提权/审批）、并向 Chat/微信发送一条极简「[已超时] 提权/提问请求已失效，执行者将继续后续处理」同步提示（防用户对着过期卡片白回复），工单保持 `running` 观测本轮结局；Turn 主动中止或 ACP `$/cancel_request` 撤单收口 `'cancelled'`；
  - **`continued` 迟到补答闭环与防串台护栏（`ria_chat_respond` + `input_committed(origin='continued_reply')`）**：
    - 无论来自 `ria_chat_respond` 还是原生 UI 补答事件 `input_committed(origin='continued_reply', callId)`，均核销 `continued_questions` 对应 `callId`；
    - 严格遵守单向锁序 **`withTicketLock(row.ticketId) → withExecutorLock(E)`**（`row.ticketId === null` 时仅持 `withExecutorLock(E)`；原生 `onExecutorEvent` 收到 `continued_reply` 时先核销 `continued_questions`，仅当 `E` 无在跑单且 `row.ticketId != null` 时跳出 `executorLock(E)` 按正序双锁复核拉回）按执行者当前占位精确分流：① `E` 正在跑原单 `T`（或原为 `ticketId === null` 无工单回合且 `E` 无在跑工单）→ 直接补答并继续观测本轮；② `E` 无在跑单且原单 `T` 处于 `blocked(blockerOwner='user')` → 确定性直接将 `T` 原地拉回 `running`（追加 `AttemptRecord(trigger='human_direct')`，0 LLM 分类）追踪补答回合；③ **`E` 此刻正在跑另一张无关工单 `T2`（`T2.ticketId !== row.ticketId`）** → **双端防串台**：`ria_chat_respond` 拒绝直接调 `answerContinuedQuestion`（防底层 `agent.steer` 把无关续答硬插进 `T2` 串台）并提示待 `T2` 完结或暂停后再补答，原生 UI `continued_reply` 亦严禁拉回 `T`（保持 `T` 为 `blocked`、告警通知 Chat，绝不违背单执行者单在途单不变量）；
  - **`pause / cancel` vs `unfollow` 分流**：工单 `pause / cancel` 主动拒绝并撤弹窗中止 Turn；会话 `unfollow` 仅撤 Ria 侧卡片并返回 `'passthrough_to_native'` 将槽位静默交给原生 UI，**绝不误拒**。

## 6. 启动完成通知（Restart Notice）

- **唯一触发点**：master 角色的 `RiaBootstrap.start()` 在 `await ensureChatSession()` 与 `await supervisor.reconcileOnBoot()` 完成后，构造一条重启通知并通过现有 `ChatOutboundPort.notifySystemAlert({ kind: 'reconcile', message, ticketIds })` 发送；`relay` 在 `start()` 提前返回、没有 Chat/Supervisor，绝不发送。
- **内容**：`formatRestartNotice`（`lib/supervisor/runtime/restart-notice.ts`）输出一行：`Ria 已重启（PID <pid>，bootId <bootId>，启动耗时 X.X s，恢复工单 N 张）。需关注（M）：T-... [blocked] 重启中断；...`。
  - `恢复工单 N` 来自本轮 `ReconcileReport.recoveredPending` 去重结果；
  - `blocked` 列出**本轮启动对账新结算的 blocked**（标 `重启中断`），并另以 `existingBlocked` 列出**启动前已存在的 blocked**（标 `既有阻塞（待确认）`），两者都计入 `ticketIds` 与需关注总数，不再只列本轮新结算项；
  - 冷日志 deferred 的 running 工单按 Fail-closed 结算为 `blocked(environment_lost)`（结算会清理其过时 pending WAL），在通知中只渲染一次并标记 `[blocked] 待确认（冷日志）`；
  - 对账后仍处于 running 的工单（如远端驱动离线保留、等后台工作）以 `[running] 需关注` 列出；
  - 最多列 8 张，超出显示 `…另有 K 张`；无关注工单时写 `需关注：无。`。
- **只发一次、不阻塞、零定时器**：内存状态 `restartNoticePending / Sending / Sent` 保证每进程至多一次；通知投递是 fire-and-forget，不阻塞 `start()`；不引入 `setTimeout / setInterval`。`start()` 已先 `await ensureChatSession()`（Chat 未就绪时不会先发）；若 `chatSessionId` 仍为空则保留 pending 而不抛错。
- **合并/去重重启双唤醒**：`start()` 在 `reconcileOnBoot()` 前调用 `ChatOutboundAdapter.beginBootReconcile()`，期间 blocked 工单的逐张 `ticket.settled` 通知暂存而不立即投递；对账 effects 排空后 `endBootReconcile(blockedIds ∪ deferredIds)` 把被重启通知覆盖的条目留作 pending，未被覆盖的立即补投。重启通知成功投递后 `commitBootCovered()` 丢弃被覆盖项并抑制迟到同版本通知；通知投递失败或未能 arm 时 `releaseBootCovered()` 回退补投逐单通知，避免信息丢失。告警携带 `ticketIds`，经 `ChatOutboundAdapter.deliver` 注册为 `activeTurnWakeTicketIds`，使系统回调恢复 blocked 工单可命中确定性 Gate。
- **异常复位**：`start()` 用 `try/finally` 结束启动采集，`reconcileOnBoot()` 抛错时也会调用 `endBootReconcile([])` 复位 `bootCapture`，避免之后所有 blocked 通知永久被暂存；`endBootReconcile` 对重复调用幂等。
- **运行中消息不丢**：通知经现有 `notifySystemAlert`（`agent.followup`）进入 Chat，可能启动一个通知回合；投递完成后若 Chat 回到 idle 且 inbox 仍有非 notice / 非 `ria-chat-lock` 消息（例如通知回合期间到达的用户消息），会调用一次 `agent.wake()` 续跑，避免用户消息滞留在 `nextTurn`。
- **测试**：`test/core/39-restart-notice.test.mjs` 覆盖通知内容、单次去重、延迟 ensure、非阻塞启动、relay 不发；`test/core/12-crash-recovery-reconcile.test.mjs` 覆盖冷日志 deferred 工单 fail-closed 为 blocked；`test/joint` fixture 在 Chat agent 创建时即选择 fake 模型，以适配启动通知产生的 Chat 回合。
- **审计**：成功投递写 `audit.jsonl` 的 `restart.notice`（含 `bootId`、`pid`、`message`）；投递失败记 `restart.notice_failed` 并保留 pending，不影响启动。
- **重启自验证链路（安全边界）**：需要重启后自动自验证时，优先使用 `on_boot` Plan（重启点火后 `activeTurnWakePlanIds` 唤醒 Chat，仅可在该 active Plan 范围内创建新的验证工单）；历史 blocked 工单不得由系统回调自动恢复，仍必须走人类明确确认的 `ria_chat_tickets(actions[update], restore)` 路径，严禁把 `blocked` 恢复纳入 0-LLM 自动放行。
