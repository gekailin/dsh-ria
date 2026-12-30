# 外围设计 · 长期记忆、工作区摸底与定期反思

> **隶属**：[总体架构](../architecture.md) · 外围设计
> **关联文档**：[存储抽象层与领域模型](../core/storage-and-model.md) · [Supervisor 控制面](../core/supervisor-control.md) · [案例 01](../cases/01-takeover-workspaces.md) · [案例 07](../cases/07-memory-and-rules.md)

本层围绕 `state.sqlite` 的纯自然语言 `cognition_events + cognitions`（只追加事件日志 + 同步物化投影）/ `workspaces` 与纯通用 Ticket 子系统的 `inspector: true` 只读工单模板构建，无独立调度队列、无规则匹配 DSL、无外部认知服务或向量库依赖。

---

## 1. 长期记忆精准按需注入与优先级铁律

### 1.1 写入与优先级规则
- **Append-Only Event Log + 纯自然语言物化投影**：以 **`cognition_events`**（只追加不可变日志，记录增、改、合并、审查转正、软删除/废弃全操作及其来源 `source`、可选溯源指针 `source_ref` 与缘由 `reason`）+ **`cognitions`**（同步物化投影，不含 `sourceRef`）构成极简纯自然语言记忆库——`scope ∈ {'global', 'user', 'project:<id>'}`（其中 `'global'` 承载跨项目、跨用户的全局经验如 Agent 常犯的错误与通用避坑准则，成员分工与禁区路由约定归属对应项目的 `'project:<id>'` 并按需投影到 `executors.pos_tags / neg_tags`），`kind ∈ {'preference', 'rule', 'fact', 'experience'}`，`source ∈ {'user', 'inspector_onboard', 'inspector_audit'}`，`status ∈ {'pending_review', 'active', 'retired'}` + `important: boolean`（默认 `false`，**完全由用户控制**）+ `replacedBy` + `title / body`。
  - **纯自然语言规则（零模式匹配 DSL）**：全局开关型配置（如 `settings.observeAutoApprove`、`settings.allowHighRiskSessionOps`、`settings.reflection`）直接存于 `<riaRoot>/state.json` 的 `settings` 段并在设置页配置；涉及「新建执行者 / 模型」的路由规则以清晰自然语言 `body` 存库，在建单必跑的 **Gate & Phase A 单次 LLM 调用**中直接产出本单的 `dispatchSpec`，由 Phase B P1 零 LLM 照单执行；若规则同时约定做完后归档临时会话、压缩上下文或恢复模型/权限等收尾动作，则统一通过 **`Plan` + `ria_chat_session`** 编排执行——零额外 LLM、语义覆盖率远高于字符串正则、免维护规则 DSL。
- **同步直写（支持增 / 改 / 合并 / 审查 / 软废弃 / 标记重要）**：用户表达持续意图（如快捷口令、全局或项目避坑经验、分工/禁区/模型/归档规则、默认落盘目录，或显式将某条目设为 `important`）→ `ria_chat_memory` 预检模型授权可用性 + 同 `scope` 全量 `active` 查重/冲突检测 → 二元 Gate 通过后经 `commitCognitionBatch` 在单同步事务内追加 `cognition_events`（写清 `source / source_ref / reason`）并同步更新 `cognitions` 物化投影，下一轮立刻生效；涉及执行者正向分工或类别禁区（如「review 类型的任务不要派给阿程」）时同事务投影至 `executors.pos_tags / neg_tags`（`retire` 解除时同事务移除，复杂条件禁区仅留纯自然语言规则不硬塞标签）。
- **优先级铁律**：**`source='user'`、`important` 标记与 `posTags / negTags` 永远高于 `inspector_onboard / inspector_audit`**（自动摸底仅写 `tags`），任何自动摸底或反思均禁止自动写入、修改、合并或静默废弃用户规则与正/负标签，亦严禁自动设置或改动 `important` 标记。
- **一次性临时要求不入长期库**：仅持续性偏好/约定/经验可入库，一次性口头要求（如「这次简短点」）由 Gate 拦截。

### 1.2 按角色精准注入矩阵（严格只读 `status='active'`，绝不注入 `pending_review` 草稿）

| 消费方 | 注入哪些 `active` 条目 | 目的 |
|---|---|---|
| **Chat 会话** | `scope='user' AND kind='preference'` + 高相关 `global` 通用准则与活跃工作区规则 `title` 索引 | 响应快捷口令与沟通风格，防上下文膨胀 |
| **Gate & Phase A** | `scope IN ('global', 'user') AND kind IN ('rule', 'experience')` + 候选项目 `overview` 与 `project:<id>` `kind IN ('rule','fact')`（含成员分工/禁区路由规则）+ **目标工作区 `dispatch` 执行者精简画像（`sandboxMode / posTags / negTags / tags`）** | 判定新建目录约定、项目相关性、验收命令与全局避坑约束，并**直接产出本单 `dispatchSpec`（`{ model? }`）、正向 `ruleTargetExecutorId` 与语义负向排除 `excludedExecutorIds`**（`negTags` 严禁子串/正则硬匹配；点名撞禁区时拦截确认） |
| **Phase B** | 同 `(driverId, cwd)` 候选执行者的 `sandboxMode`、驱动能力（`supportsImages`）、`posTags / negTags / tags` 与目标工作区 `project:<id>` `active rule`（`dispatchSpec / ruleTargetExecutorId / excludedExecutorIds` 已由 Phase A 带入） | 确定性过滤只读沙箱、图片能力不匹配与 `excludedExecutorIds`；P1/P3/P5 零 LLM 快路径（`update / reopen` 先优先复用原存活执行者，回落重选遇 `negTags` 或目标工作区 `project:<id>` 分工规则自动交 P6 把关）；P6 在过滤后候选池中遵守专长与禁区 |
| **`TaskBrief`（`brief-builder`）** | ① **直接内联**：仅直接内联全部用户标为 **`important === true`** 的 `active` 条目（`scope ∈ {'global', 'project:<id>'}`），**不再把 `workspace.overview` 作为独立 `## 项目概览` 大段内联**；<br>② **参考资料目录按需索取**：将目标工作区非空 `workspace.overview` 映射为项目级虚拟参考条目（`[REF-overview-<workspaceId>] 项目概览（<workspaceName>）`，`scope='project:<workspaceId>'`，`important=false`，`version` 由正文内容哈希派生、零状态库结构变更），并在目录中作为单条独立展示（不再归入合集）；其余 `scope ∈ {'global', 'project:<id>'}`（无工作区行时优雅降级为仅 `'global'`）下全部 `active` 条目按 scope+kind 自动分组为合集（`REF-col-project-<id>-rule/fact/preference/experience`、`REF-col-global-*`），合集标题如「项目规则合集」「项目事实合集」「全局规则合集」，合集项只列稳定合集 ID、标题、成员数与最后更新时间，**目录不逐条列出成员 cognition**；执行者在普通回复（`turn_end` → `TurnVerdict.request_references`）或结构化提问（`ask_user_question / elicitation` → `assessQuestion`）中按项目概览 ID 或合集 ID 索取时返回最新**完整正文**（项目概览返回 overview 正文，合集返回组内全部成员），也兼容按已知单个 `cognitionId` / `REF-overview-<workspaceId>` 精确索取；旧 `REF-col-overview-<workspaceId>` 仅作兼容别名、不出现在目录（共享范围白名单、已废弃 `replacedBy` 提示与项目概览/合集/成员同版本去重；内容或成员更新后版本变化可重新索取；跨项目或 `user` 隐私一律拒绝） | 最大化兼容全部 DSH / ACP 无侵入会话（不注入工具、不改系统提示词），既保证用户指定的硬红线必达，又避免大段项目概览造成上下文膨胀，且长会话可凭更新时间自主决定是否重取最新版；绝不泄露 `user` 隐私或无关项目记忆，也不触碰用户主权字段 |
| **审批风险评估 LLM** | `global`、`user` 与目标 `project:<id>` 中审批/权限相关 `rule`（及 `settings` 全局开关） | 遵守审批松紧约定与特定禁令 |

---

## 2. 工作区 Lazy 摸底与 `syncWorkspaceProfile` 幂等闭环

`onboard` 统一由**纯通用 Ticket 子系统**以系统内部一次性只读工单（`inspector: true`，终态由 Runtime 确定性清理该临时只读会话，无用户侧 `autoArchive`）承载，无需独立摸底队列；不同工作区直接**并行摸底**，摸底期收到业务单零特判（按当前已知状态走正常 Phase B，能定直派、分不清直接 `ask`）。

1. **Workspace 级状态**：`workspaces` 按 `WorkspaceLocator = (driverId, cwd)` 唯一索引，维护 `kind ('project' | 'temp')`、`activeProfileTicketId`、`onboardedAt`、`onboardedHead`、`overview`（不落冗余 `profileStatus` 列，统一由 `workspaceProfileStatus(W)` 纯函数派生 `'unprofiled' | 'profiling' | 'ready'`）；会话仅记 `profiledAt`。
2. **业务侧幂等 `syncWorkspaceProfile(locator)`（完整覆盖 6 状态，含 `blocked` 分支）**：
   - Ticket 子系统保持 100% 通用，仅在事务提交**之后**向外发出通用 `onTicketSettled(ticket)` 事件，不嵌入工作区业务逻辑；
   - 由 `WorkspaceProfileSyncer` 订阅 `onTicketSettled` 在 `T_onb` 落库后即刻自动执行幂等 `syncWorkspaceProfile(target)`（按工单定位工作区时优先反查绑定指针 `activeProfileTicketId === T.ticketId`，其次按精确 `(driverId, cwd)` 定位，绝不跨驱动按目录名猜测），并在 **`ensureWorkspaceRecon`（Runtime）、Runtime 执行期读画像前、与 `reconcileOnBoot`** 入口先调一次作幂等补齐；**严格禁止在只读的 Resolve / `Supervisor.judge` 阶段调用（严守 Resolve 零写库与 `ReadonlyRiaStorage` 编译隔离）**，按 `activeProfileTicketId` 指向的工单 `T` 状态分类处理：
     - **`open / running`** → 确实还在跑，直接返回；
     - **`blocked`**：
       - 若 `T.blockerCode === 'user_paused'`（如被紧急全停暂停）→ **保留 `activeProfileTicketId` 不清、绝不对 `blocked` 单调 `steer`**，`ensureWorkspaceRecon` 返回「摸底已暂停，可随时恢复或重新摸底」；
       - 若为其他异常卡点（如 `environment_lost / verdict_unavailable`）→ 清空 `activeProfileTicketId`（派生状态自动回退为 `'ready'` 或 `'unprofiled'`），允许后续正常重开摸底；
     - **`done`** → 当场把 `T.resolution` 幂等写入 `workspaces`（含 `onboardedAt / onboardedHead / overview`）、`cognition_events + cognitions`（经 `commitCognitionBatch` 记录 `source='inspector_onboard'`、溯源工单号与缘由）与各会话 `tags / profiledAt`（跳过已取关会话防复活、绝不覆盖 `source='user'` 认知条目及 `posTags / negTags`），完成后才清空 `activeProfileTicketId`；若该工作区当前仍有在管会话则向 Chat 发「接管摸底简报」（发完即闭环），若已全部取关则静默落盘不发简报打扰；
     - **`failed / cancelled`** → 清空 `activeProfileTicketId`（派生状态自动回退为 `'ready'` 或 `'unprofiled'`）；
   - 彻底消除「工单已 `done` 但结论未写回工作区」的崩溃撕裂窗口，也消除「全停暂停后再次触发摸底误调 `steer` 报错」的边缘裂缝。
3. **两态极简入口（`ensureWorkspaceRecon`）**：
   - **已有活跃摸底单（`open / running`）**：直接 `steer` 给 `activeProfileTicketId` 追加新接入会话或范围（若为 `blocked(user_paused)` 则跳过 `steer` 并提示用户已暂停）；
   - **无活跃摸底单（`activeProfileTicketId == null`）**：按新鲜度（`driverId === 'dsh'` 走本机 Git `HEAD === onboardedHead` 或非 Git 时间窗；`driverId !== 'dsh'` 严禁调本机 `git`，优先调用驱动可选 `probeWorkspaceHead?(cwd)` 获取远端 HEAD，未实现则走时间窗）与会话 `profiledAt` 判定 `skip` / `sessions_only` 增量单 / `full` 完整单；
   - **scope 调度边界**：`ria_chat_scope` 仅在目标工作区尚未完成画像、出现未画像会话或显式 `forceRecon` 时才调度上述入口；对既有已画像会话做 `observe` / `takeover` / `unfollow` 等纯模式变更不调度 recon，不应因仓库 `HEAD` 前进而误发 `full` 摸底单；
   - `unfollow` 整个工作区时**不中止**正在运行的摸底单 `activeProfileTicketId`（零例外：自然跑完幂等沉淀 `overview`、跳过已取关会话绝不复活、由 `inspector: true` 内部终态回收机制自动归档一次性 Inspector 会话，若该工作区已无在管会话则静默落盘不发简报）；遭遇紧急全停时随业务单统一 `pause` 落 `blocked(user_paused)`（不提前回收，零特判）。
4. **多主机 / 异构驱动工作区摸底按 `driverId` 与 `capabilities.supportsReadOnlyInspector` 分档**：
   - **本机 DSH 工作区（`driverId === 'dsh'`）**：直接复用本机一次性只读 DSH Inspector，单张摸底单同时完成本地代码库 `overview` 与会话画像；所有本机 DSH Inspector 会话（涵盖 `onboard` 的 `full / sessions_only / degraded_transcript` 与定期反思 `audit`）由 `TicketDispatcher.createExecutorAndDispatch` 创建时默认固定使用 **`preset: 'ptc'`**，模型通过 `CoreRuntime / TicketEngine / TicketDispatcher` 注入的 `getChatModel`（`bootstrap` 接入 `resolveChatModelRoute`）跟随 Chat 当前模型路由（`provider / model / reasoningEffort`；Chat 路由暂不可解析或 `model` 为 `MODEL_PLACEHOLDER_*` 时省略 `model`、绝不阻塞创建）；接线已预留 `decision.spec` / 解析器优先级以便后续设置页无缝扩展为「`Inspector 配置 ?? Chat 配置`」与「`Supervisor 配置 ?? Chat 配置`」；
   - **远程 DSH（`driverId = 'dsh:<name>'`）与 ACP（`driverId = 'acp:<name>'`，不分本地/远程，仅连接命令不同）**：**严禁启动带本机 FS 工具的本机 DSH Inspector**（防误读本机同名路径或耦合部署位置），统一按目标驱动能力分档：
     - **支持强只读 Inspector（`capabilities.supportsReadOnlyInspector === true`）**：包括远程 DSH Relay（`driverId = 'dsh:<name>'`，原生支持 `create({ cwd, inspector: true })` 在远端开仅挂只读工具的专用 Inspector 会话）与支持强只读模式的 ACP（如 `mode='plan'`）——直接在目标驱动 `driverId` 上开一次性只读临时会话摸底目标仓库，结单后 `archive({ permanent: true })`（DSH 归档 / ACP `session/close + session/delete`）清理，不留脏历史；**ACP Inspector 不继承 Chat 模型**（`TicketDispatcher` 对 `driverKind='acp'` 不注入 `getChatModel`），由 ACP Agent 使用自身默认模型；ACP 驱动在 Agent 不暴露 model config option、不支持请求模型或模型为 `MODEL_PLACEHOLDER_*` 时跳过模型设置并保留会话当前模型，不因此阻塞 Inspector 创建；
     - **无强只读模式（`supportsReadOnlyInspector !== true`）**：如仅执行模式的 ACP，安全降级为 `degraded_transcript`——在本机 `'dsh'` 上锚定 `workspaceCwd = <riaRoot>/inspectors` 并传 `allowInheritedTools: []` 彻底屏蔽本机 `read / glob / grep` 工具（仅保留 `ria_session_list / ria_session_events / ria_inspector_storage_read` 读目标会话历史与元信息，绝不将远端路径传给本机 DSH、绝不静默拉起目标驱动带写权限的会话），且借助 `workspaces.active_profile_ticket_id` 的 `DEFERRABLE INITIALLY DEFERRED` 外键在 `submitTicketBatch(..., { beforeCommit })` 建单同事务原子绑定 `activeProfileTicketId`（消除派发同步结算竞态）。

---

## 3. 定期反思闭环（`Inspector audit`：全系统唯一 `scheduler` 周期任务）

遵循根目录 [DESIGN.md](../../DESIGN.md) 原则 4 与 [AGENTS.md](../../AGENTS.md) 工程红线：**定期反思借助 DSH 原生 `scheduler` 是全系统唯一的看门狗，Ria 内严禁任何业务定时器**（用户主动预约的定时 `Plan` 同理委托 DSH `ctx.schedule`，绝不用周期任务轮询修补状态漏洞）。

1. **只读承载方式 + 运行时按设置页落地**：
   - 到点由 `scheduler`（`ReflectionScheduler` 经 `HostSchedulePort.view / list` 比对 `prompt + timing` 幂等同步 DSH 原生定时任务）触发 `InspectorAuditController.startAudit` 创建一张 `audit` 系统内部一次性只读工单（`inspector: true`，锚定 `driverId='dsh', workspaceCwd=<riaRoot>/inspectors`，创建时固定 `preset: 'ptc'` 并经 `getChatModel` 跟随 Chat 当前模型路由，借助 `reflection_runs.ticket_id` 的 `DEFERRABLE INITIALLY DEFERRED` 外键在 `submitTicketBatch(..., { beforeCommit })` 建单同事务原子绑定 `reflection_runs`，消除同步失败结算漏收竞态；终态由 `InspectorLifecycle` 确定性回收该临时只读会话），非降级模式挂载 `read / glob / grep`、`ria_inspector_storage_read` 与 6 个 `ria_inspector_*` 会话复盘工具（覆盖 `state.sqlite` 全表与 `ticket_events / cognition_events`、`verifyLogProjections()`、以及 `logs/YYYY-MM-DD/*.jsonl(.zstd)` 透明解压只读查询），严禁 `bash / write / edit`，不占用任何业务 Executor；所有 Inspector 会话由 driver 统一放在 `<riaRoot>/inspectors` 并注册/挂接到 `Ria Inspectors` 工作区，标题统一生成可读格式（如 `摸底 · <workspaceName>`、`定期反思 · <forDate>`），旧的 `[RIA_ONBOARD]` / `[RIA_REFLECTION_AUDIT]` 前缀标题在启动对账后幂等迁移；
   - 工单终态结算后，由 Supervisor 运行时的 `ReflectionResultApplier`（订阅通用 `onTicketSettled` 并对照 `reflection_runs` 控制表识别反思单，不嵌入 Ticket 核心事务）读取 `<riaRoot>/state.json` 中用户在**设置页**配置的 `settings.reflection.audit.*` 行为选择，确定性将结构化回复经 `commitCognitionBatch` 落盘并执行归档/通知（Inspector 会话本身全程零写库权限）。
2. **可配置的 `audit` 行为与产出（均在设置页独立选择）**：
   - **① 经验提炼策略（`audit.experiences`，可在设置页选 `'review' | 'auto' | 'off'`，默认 `'review'`）**：
     - 开启（`'review'` 或 `'auto'`）时，从反复失败、卡住或返工的工单中提炼 `global`（跨项目通用避坑，如 Agent 常犯的错误）或 `project:<id>` 避坑 `experience`（在 `cognition_events` 中记录 `source='inspector_audit'`、`source_ref='T-xxx / audit:<runId>'` 与提炼缘由 `reason`）；
     - **`'review'`（默认）**：一律先落 `status='pending_review'` 草稿，**绝不注入任何 LLM 提示词**；随反思简报逐条呈报用户，仅经用户审查同意后通过 `ria_chat_memory(approve_draft / retire)`（可顺手微调文案）才正式转 `active` 生效；
     - **`'auto'`**：经防重/冲突校验后直接落为 `status='active'` 生效，仍完整写入 `cognition_events` 日志并在反思简报中明示，方便用户随时回查、修改、合并或废弃；
     - **`'off'`**：关闭经验提炼。
   - **② 记忆健康巡检与维护策略（`audit.cognitionMaintenance`，可在设置页选 `'suggest' | 'auto_non_user' | 'off'`，默认 `'suggest'`）**：
     - **`'suggest'`（默认）**：发现过时、矛盾或重复的认知条目时，仅在反思简报中列出证据与清理/合并建议交用户确认，不动库；
    - **`'auto_non_user'`**：允许 `ReflectionResultApplier` 对非 `source='user'` 的自动产出条目经 `commitCognitionBatch` 执行 `cognition.merged / cognition.retired`（全量写入 `cognition_events` 留存来源、溯源指针与缘由）；**硬不变量保护：无论选哪一档，严禁自动修改、合并或废弃 `source='user'` 条目与 `posTags / negTags`，亦严禁自动置 `important=true` 或改动用户已设定的 `important` 标记**；
     - **`'off'`**：跳过记忆健康巡检。
   - **③ 机制健康与一致性检查（`audit.checkSystemHealth`，默认开启）**：
     - 执行 `verifyLogProjections()`（核验 `ticket_events / cognition_events` 两张日志与物化表一致）并排查异常卡死、状态不一致或事件漏收——**绝不搞静默热修掩盖 bug**，完整输出根因与证据链以修复机制本身；
   - **④ 面向 `dsh-ria` 开发者的改进建议与报告交付（`audit.includeDevSuggestions`、`audit.notifyChat`、`audit.archiveReport`）**：
     - `includeDevSuggestions`（默认开启）：汇总路由/Gate/审批/状态机摩擦与面向 `dsh-ria` 开发者的改进建议；
     - `notifyChat`（默认 `'always'`，可选 `'always' | 'on_findings' | 'never'`）：控制将反思简报推送至 Chat 的时机；
     - `archiveReport`（默认开启）：将完整反思报告归档至 `<riaRoot>/reflections/YYYY-MM-DD.md`。

---

## 4. 外围只读会话分析 / 回查工具（暂不深入，外围扩展备忘）

Inspector 的 `onboard`（会话画像摸底）与 `audit`（定期反思诊断）在排查长会话时需要渐进式只读钻取能力（类似 `dsh-ria-session-review` 的 `list_sessions / session_summary / turn_outline / search_events / read_turns / diagnose` 分层工具面）：
- **定位**：纯只读外围工具，不介入核心调度、状态机与写事务，当前阶段暂不展开实现细节；
- **DSH / ACP 统一适配方向**：工具分析层只消费统一的 `NormalizedSession` 内存投影——DSH 侧直接读持久化事件日志；ACP 侧在 `agentCapabilities.loadSession === true` 时通过标准 `session/list` + `session/load` 重放归一化（实测 OpenCode v2.6.3 完整重放 `user_message_chunk / agent_thought_chunk / agent_message_chunk / tool_call / tool_call_update`），其余驱动专属统计项（如 DSH 耗时/重试/后台等待）优雅置空并标注 `source`；
- **3 条适配器护栏**：① 按 `(driverId, sessionId, updatedAt)` 做 LRU 缓存避免重复重放；② `session/load` 重放期间按 `loadingSessionIds` 与实时 `subscribe()` 通道严格隔离（且 `busy` 会话不触发重放），防误触发 `observedSlot`；③ 回查完非活跃 ACP 历史会话仅 `session/close` 释放内存，**严禁 `session/delete`**。
