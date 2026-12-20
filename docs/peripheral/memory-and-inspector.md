# 外围设计 · 长期记忆、工作区摸底与定期反思

> **隶属**：[总体架构](../architecture.md) · 外围设计
> **关联文档**：[存储抽象层与领域模型](../core/storage-and-model.md) · [Supervisor 控制面](../core/supervisor-control.md) · [案例 01](../cases/01-takeover-workspaces.md) · [案例 07](../cases/07-memory-and-rules.md)

本层围绕 `state.sqlite` 的纯自然语言 `cognition_entries` / `workspaces` 与纯通用 Ticket 子系统的 `inspector: true` 只读工单模板构建，不引入独立队列、外部认知插件（暂不接入 `dsh-mnemon`）、复杂规则匹配 DSL 或额外向量库依赖。

---

## 1. 长期记忆精准按需注入与优先级铁律

### 1.1 写入与优先级规则
- **极简纯自然语言数据模型**：单表 `cognition_entries`（`scope ∈ {'user', 'project:<id>', 'executor:<id>'}`，`kind ∈ {'preference', 'rule', 'fact', 'experience'}`，`source ∈ {'user', 'inspector_onboard', 'inspector_audit'}`，`status ∈ {'pending_review', 'active', 'retired'}` + `replacedBy` + `title / body / sourceRef`）。
  - **彻底砍掉 `structuredRule` 及脆弱的模式匹配 DSL**：全局开关型配置（如 `observeAutoApproveDefault`）直接存于 `settings` 表；涉及「新建执行者 / 模型 / 归档」等业务路由规则直接以清晰自然语言 `body` 存库，在建单必跑的 **Gate & Phase A 单次 LLM 调用**中结合项目规则直接产出本单的 `dispatchSpec`，由 Phase B P1 零 LLM 照单执行——零额外 LLM、语义覆盖率远高于字符串正则、省掉一整套规则 DSL 维护成本。
- **同步直写**：用户表达持续意图（如快捷口令、分工/禁区/模型/归档规则、默认落盘目录）→ `ria_chat_memory` 预检模型授权可用性 + 同 `scope` 全量 `active` 查重/冲突检测 → 二元 Gate 通过后单事务原子直写 `state.sqlite`，下一轮立刻生效；涉及执行者正向分工或类别禁区（如「review 类型的任务不要派给阿程」）时同事务投影至 `executors.pinned_tags / neg_tags / role_note`（`retire` 解除时同事务移除，复杂条件禁区仅留纯自然语言规则不硬塞标签）。
- **优先级铁律**：**`source='user'` 与 `pinnedTags / negTags` 永远高于 `inspector_onboard / inspector_audit`**，任何自动摸底或反思均禁止自动写入、覆盖或静默废弃用户规则与正/负标签。
- **一次性临时要求不入长期库**：仅持续性偏好/约定可入库，一次性口头要求（如「这次简短点」）由 Gate 拦截。

### 1.2 按角色精准注入矩阵（严格只读 `status='active'`，绝不注入 `pending_review` 草稿）

| 消费方 | 注入哪些 `active` 条目 | 目的 |
|---|---|---|
| **Chat 会话** | `scope='user' AND kind='preference'` + 活跃工作区规则 `title` 索引 | 响应快捷口令与沟通风格，防上下文膨胀 |
| **Gate & Phase A** | `scope='user' AND kind='rule'` + 候选项目 `overview` 与 `kind IN ('rule','fact')` + **目标工作区 `dispatch` 执行者精简画像（`sandboxMode / pinnedTags / negTags / roleNote` 与 `executor:<id>` `active rule`）** | 判定新建目录约定、项目相关性、验收命令，并**直接产出本单 `dispatchSpec`（新建/模型/归档）、正向 `ruleTargetExecutorId` 与语义负向排除 `excludedExecutorIds`**（`negTags` 严禁子串/正则硬匹配；点名撞禁区时拦截确认） |
| **Phase B** | 同 `cwd` 候选执行者的 `sandboxMode`、`executor:<id>` 规则与 `pinnedTags / negTags / roleNote`（`dispatchSpec / ruleTargetExecutorId / excludedExecutorIds` 已由 Phase A 带入） | 确定性过滤只读沙箱与 `excludedExecutorIds`；P1/P3/P5 零 LLM 快路径（`reopen` 遇 `negTags` 或 `executor:<id>` 规则自动交 P6 把关）；P6 在过滤后候选池中遵守专长与禁区 |
| **`TaskBrief`（`brief-builder`）** | 目标 `project:<id>` 的 `overview` + 高相关 `fact` 与已审查转 `active` 的 `experience`（带溯源指针） | 让无侵入会话少踩历史坑，不泄露无关项目记忆 |
| **审批风险评估 LLM** | `user` 与目标 `project:<id>` 中审批/权限相关 `rule`（及 `settings` 全局开关） | 遵守审批松紧约定与特定禁令 |

---

## 2. 工作区 Lazy 摸底与 `syncWorkspaceProfile` 幂等闭环

取消旧版独立 `inspector_queue`：`onboard` 统一由**纯通用 Ticket 子系统**以一次性只读工单（`inspector: true, autoArchive: 'on_terminal'`）承载，不同工作区直接**并行摸底**，摸底期收到业务单零特判（按当前已知状态走正常 Phase B，能定直派、分不清直接 `ask`）。

1. **Workspace 级状态**：`workspaces` 按 `WorkspaceLocator = (hostId, cwd)` 唯一索引，维护 `profileStatus ('unprofiled' | 'profiling' | 'ready')`、`activeProfileTicketId`、`onboardedAt`、`onboardedHead`、`overview`；会话仅记 `profiledAt`。
2. **业务侧幂等 `syncWorkspaceProfile(locator)`（完整覆盖 6 状态，含 `blocked` 分支）**：
   - Ticket 子系统保持 100% 通用，仅在事务提交**之后**向外发出通用 `onTicketSettled(ticket)` 事件，不嵌入工作区业务逻辑；
   - 由 `WorkspaceProfileSyncer` 订阅 `onTicketSettled` 在 `T_onb` 落库后即刻自动执行幂等 `syncWorkspaceProfile(locator)`，并在 **`ensureWorkspaceRecon`（Runtime）、Runtime 执行期读画像前、与 `reconcileOnBoot`** 入口先调一次作幂等补齐；**严格禁止在只读的 Resolve / `Supervisor.judge` 阶段调用（严守 Resolve 零写库与 `ReadonlyRiaStorage` 编译隔离）**，按 `activeProfileTicketId` 指向的工单 `T` 状态分类处理：
     - **`open / running`** → 确实还在跑，直接返回；
     - **`blocked`**：
       - 若 `T.blockerCode === 'user_paused'`（如被紧急全停暂停）→ **保留 `activeProfileTicketId` 不清、绝不对 `blocked` 单调 `steer`**，`ensureWorkspaceRecon` 返回「摸底已暂停，可随时恢复或重新摸底」；
       - 若为其他异常卡点（如 `environment_lost / verdict_unavailable`）→ 清空 `activeProfileTicketId`，`profileStatus` 回退为 `'ready'`（有旧 `overview`）或 `'unprofiled'`，允许后续正常重开摸底；
     - **`done`** → 当场把 `T.resolution` 幂等写入 `workspaces`、`cognition_entries` 与各会话 `tags / roleNote / profiledAt`（跳过已取关会话防复活、绝不覆盖 `pinnedTags / negTags / 手动 roleNote`），完成后才清空 `activeProfileTicketId` 并向 Chat 发「接管摸底简报」（发完即闭环）；
     - **`failed / cancelled`** → 清空 `activeProfileTicketId`，`profileStatus` 回退为 `'ready'`（有旧 `overview`）或 `'unprofiled'`；
   - 彻底消除「工单已 `done` 但结论未写回工作区」的崩溃撕裂窗口，也消除「全停暂停后再次触发摸底误调 `steer` 报错」的边缘裂缝。
3. **两态极简入口（`ensureWorkspaceRecon`）**：
   - **已有活跃摸底单（`open / running`）**：直接 `steer` 给 `activeProfileTicketId` 追加新接入会话或范围（若为 `blocked(user_paused)` 则跳过 `steer` 并提示用户已暂停）；
   - **无活跃摸底单（`activeProfileTicketId == null`）**：按新鲜度（`hostId === 'local'` 走本机 Git `HEAD === onboardedHead` 或非 Git 时间窗；`hostId !== 'local'` 严禁调本机 `git`，优先调用驱动可选 `probeWorkspaceHead?(cwd)` 获取远端 HEAD，未实现则走时间窗）与会话 `profiledAt` 判定 `skip` / `sessions_only` 增量单 / `full` 完整单；
   - `unfollow` 整个工作区时同步 `cancel(activeProfileTicketId)` 并归档 Inspector 会话；遭遇紧急全停时随业务单统一 `pause` 落 `blocked(user_paused)`（不提前归档，零特判）。
4. **多主机 / 远程工作区摸底按 `hostId` 与 `capabilities.supportsReadOnlyInspector` 分档**：
   - **本机工作区（`hostId === 'local'`，含本机 DSH 与本机 stdio ACP）**：共享本机磁盘，直接复用本机一次性只读 DSH Inspector，单张摸底单同时完成本地代码库 `overview` 与本机 DSH / ACP 会话画像；
   - **远程工作区（`hostId !== 'local'`，含远程 DSH Relay 与远程/隔离 ACP）**：**严禁启动带本机 FS 工具的本机 DSH Inspector**（防误读本机同名路径），按目标驱动能力分档：
     - **支持强只读 Inspector（`capabilities.supportsReadOnlyInspector === true`）**：包括远程 DSH Relay（`driverId = 'dsh:<nodeId>'`，原生支持 `create({ cwd, inspector: true })` 在远端开仅挂只读工具的专用 Inspector 会话）与支持强只读模式的远程 ACP（如 `mode='plan'`）——直接在目标远程 `driverId` 上开一次性只读临时会话摸底远端真实仓库，结单后 `archive({ permanent: true })`（DSH 归档 / ACP `session/close + session/delete`）清理，不留脏历史；
     - **无强只读模式（`supportsReadOnlyInspector !== true`）**：如仅执行模式的远程 ACP，安全降级为无本机 FS 工具的轻量会话回查画像（仅读远程会话历史与元信息），绝不静默在后台拉起带写权限的远程会话。

---

## 3. 定期反思闭环（`Inspector audit`：全系统唯一 `scheduler` 周期任务）

遵循根目录 [DESIGN.md](../../DESIGN.md) 原则 4 与 [AGENTS.md](../../AGENTS.md) 工程红线：**定期反思借助 DSH 原生 `scheduler` 是全系统唯一的看门狗，Ria 内严禁任何业务定时器**（用户主动预约的定时 `Plan` 同理委托 DSH `ctx.schedule`，绝不用周期任务轮询修补状态漏洞）。

1. **只读承载方式**：到点由 `scheduler` 触发 Supervisor 创建一张 `audit` 一次性只读工单（`inspector: true, autoArchive: 'on_terminal'`），挂载 `read / glob / grep / ria_session_list / ria_session_events` 与只读存储查询（含 `ticket_events / plan_events` 历史回查与 `verifyLogProjections()` 物化一致性核验），严禁 `bash / write / edit`，不占用任何业务 Executor。
2. **三类结构化产出**：
   - **① 项目经验草稿（`kind='experience', source='inspector_audit', status='pending_review'`）**：
     - 从反复失败、卡住或返工的工单中提炼候选避坑经验（带 `sourceRef='T-xxx'` 溯源指针）；
     - **一律先落 `pending_review` 草稿，绝不注入任何 LLM 提示词**；随反思简报逐条呈报用户，仅经用户审查同意后通过 `ria_chat_memory(approve_draft / retire)`（可顺手微调文案）才正式转 `active` 生效；
   - **② 记忆健康与机制异常暴露**：
     - 发现过时、矛盾的 `fact` 条目 → 在反思报告中列出证据并提议用户确认废弃（绝不静默修改 `source='user'`）；
     - 发现异常卡死、状态不一致或事件漏收 → **绝不搞静默热修掩盖 bug**，完整输出根因与证据链以修复机制本身；
   - **③ 面向用户与 `dsh-ria` 开发者的反思简报**：
     - 汇总路由/Gate/审批/状态机改进建议，汇报到 Chat 并可选归档至 `<riaRoot>/reflections/YYYY-MM-DD.md`。

---

## 4. 外围只读会话分析 / 回查工具（暂不深入，外围扩展备忘）

Inspector 的 `onboard`（会话画像摸底）与 `audit`（定期反思诊断）在排查长会话时需要渐进式只读钻取能力（类似 `dsh-ria-session-review` 的 `list_sessions / session_summary / turn_outline / search_events / read_turns / diagnose` 分层工具面）：
- **定位**：纯只读外围工具，不介入核心调度、状态机与写事务，当前阶段暂不展开实现细节；
- **DSH / ACP 统一适配方向**：工具分析层只消费统一的 `NormalizedSession` 内存投影——DSH 侧直接读持久化事件日志；ACP 侧在 `agentCapabilities.loadSession === true` 时通过标准 `session/list` + `session/load` 重放归一化（实测 OpenCode v2.6.3 完整重放 `user_message_chunk / agent_thought_chunk / agent_message_chunk / tool_call / tool_call_update`），其余驱动专属统计项（如 DSH 耗时/重试/后台等待）优雅置空并标注 `source`；
- **3 条适配器护栏**：① 按 `(driverId, sessionId, updatedAt)` 做 LRU 缓存避免重复重放；② `session/load` 重放期间按 `loadingSessionIds` 与实时 `subscribe()` 通道严格隔离（且 `busy` 会话不触发重放），防误触发 `observedSlot`；③ 回查完非活跃 ACP 历史会话仅 `session/close` 释放内存，**严禁 `session/delete`**。
