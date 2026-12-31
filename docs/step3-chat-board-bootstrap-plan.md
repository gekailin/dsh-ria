# 第三步实施方案：Chat 控制层、Inspector 会话复盘工具、外部通道（微信 Claw / QQ 机器人）与 Cordis 插件装配

> **文档性质**：临时实施与测试规范（第 3 步完成后随 [rewrite-roadmap.md](rewrite-roadmap.md) 统筹推进并在全量重构稳定后移除）。
> **前置基线**：`exp` 分支已收口至 `6f60201`（Step 1 + Step 2 + 核心状态解耦与文档同步完成：`npm test` 27/27 PASS、L2 DST 50 种子 PASS、真实 DSH `0.4.0-rc.1` `npm run test:joint` PASS）。
> **权威依据**：[DESIGN.md](../DESIGN.md)（严禁修改）· [AGENTS.md](../AGENTS.md) · [architecture.md](architecture.md) · [chat-and-tools.md](peripheral/chat-and-tools.md) · [board-channels-acp.md](peripheral/board-channels-acp.md) · [supervisor-control.md](core/supervisor-control.md) · [memory-and-inspector.md](peripheral/memory-and-inspector.md)

---

## 1. 第三步范围、阶段边界与工程红线

本步在不破坏 Step 1 / Step 2 任何既有接口与既有核心测试的前提下，先将 **Chat 控制面、Inspector 渐进式会话复盘工具、微信 Claw / QQ 机器人双通道、以及 Cordis 插件装配与精简无头控制 HTTP 路由** 打通为可运行的 DSH `0.4.0-rc.1` 插件。完整 Thread / SSE 看板延至 **阶段 4（`lib/board/`）**，外部 ACP 驱动延至 **阶段 5（`lib/executor/acp/`）**；极简看板、设置页与通道管理已先行落入 `lib/client.js`（侧边栏「阿汐・Ria」主入口 + 行右侧 chat/settings chips + main 内容区满宽滚动看板 + DSH `settings.section`）与 `GET /dashboard`。

- **本步包含**：
  1. **底座最小增量扩展**：`LiveDecisionSlotManager` 槽位打开/结算事件订阅（`onSlotChanged`）供通道侧同步推卡与撤卡；`SupervisorStorage` / `CoreRuntime` 补齐 `commitCognitionBatch` 提交后钩子（`onCognitionsChanged`）及 `StateConfigStore.subscribe` 补齐配置变更订阅，统一驱动 `<riaRoot>/AGENTS.md` 同步；`test/core/01-static-guards.test.mjs` 补齐阶段 3 层级依赖守卫；
  2. **模块一 `lib/chat/`**：`RecentUserBuffer`（内存热更新 + 重启一次性冷回填 + `agent/pre-step` 因果唤醒集派生 + `turn/end` 复位）、`ChatOutboundAdapter`（`ChatOutboundPort` 实现 + 有界 500 条出站唤醒映射 + 活跃计划上下文自动附带）、**静/动分离 Prompt 架构**——`prompt.ts` 仅保留 100% 静态不变的系统提示词（保活 KV-cache），**`ChatAgentsMdSyncer` 将全部低中频易变提示（说话风格 `settings.style`、当前运行时策略开关摘要、长期记忆 `cognitions` 与待审草稿计数）统一原子同步至 `<riaRoot>/AGENTS.md`，靠 DSH `standard` preset 内置的 `@deepseek-ai/dsh-agent-instructions` 自动基线加载与增量刷新注入**、收敛后的 **8 核心领域工具 + 1 会话运维工具 + 1 宿主只读工具 `ria_host_query`**（外加按需挂载的强敏感黑名单外发工具 `ria_channel_send`）、以及 `ChatSessionController`（全局唯一 Chat 会话创建/复用与 `[RIA_REFLECTION]` 定时消息拦截）；
  3. **模块二 `lib/supervisor/inspector/session-review/`**：将本机已实现且验证过的 **`dsh-ria-session-review`** 完整移植为 Inspector 专属只读会话复盘工具集（按需改名为 **`ria_inspector_*` 前缀的 6 个渐进式复盘工具**，避免与独立安装的 `dsh-ria-session-review` 发生工具名冲突），与 Step 2 已有的 `ria_inspector_storage_read` 统一经 `onInspectorCreated` 挂载到非降级一次性只读 Inspector 会话；`ria_session_list / ria_session_events` 仅保留给 `degraded_transcript` 降级分支；
  4. **模块三 `lib/channels/`**：**仅实现微信 Claw（`wechat-claw`，iLink Bot 协议）与 QQ 机器人（`qq-bot`，复用 `@tencent-connect/qqbot-nodejs`），彻底移除旧版微信网页版「文件传输助手（`wxweb`）」通道**；含敏感路径/软链逃逸强制拦截 `path-guard.ts`、无定时器背压合并队列 `ChannelOutboundQueue`、快失败熔断防空转，以及配合 `LiveDecisionSlot` `'unavailable'` 的无浏览器手机远程审批保活；
  5. **模块四 `lib/bootstrap.ts` 与精简无头控制 HTTP 路由**：Cordis `apply(ctx, config)` 插件入口、`role: 'master' | 'relay'` 启动分流、`onInspectorCreated` 闭环装配、零定时器启动对账与反序优雅卸载，外加极薄无头 REST 路由 `/plugins/dsh-ria/api/{meta,chat/ensure,settings,reflection/run,channels/*,dashboard,dashboard/tickets/:ticketId,dashboard/tickets/:ticketId/log}`（支撑通道扫码登录、设置修改、手动触发反思、极简只读看板与按需工单详情/脱敏日志，完整 SSE 路由可继续在同一前缀扩展）。
- **本步不包含**：
  - **阶段 4**：`lib/board/` 完整 Thread / SSE Web 看板（`protocol.ts`、`BoardProjectionBuilder`、SSE `BoardEventHub`、`tsconfig.client.json` 与 `dist/client.js` 5 个原生 DSH Client 槽位）；极简只读看板 + 设置/通道管理已先以 `lib/client.js` 的 3 个 slots 入口落地；
  - **阶段 5 / 后续**：`lib/executor/acp/`（外部 ACP 进程驱动）与 `lib/executor/remote-dsh/`（完整反向 WSS 远程 DSH Relay 代理；本步仅保留 `role === 'relay'` 启动分流守卫）；
  - **已废弃**：微信网页版文件传输助手（`wxweb` / `filehelper`）。

### 1.1 已核实的 DSH `0.4.0-rc.1` 宿主事实（防踩坑清单）

1. **`ctx.webServer.register(route)`**：支持 `{ kind: 'exact' | 'prefix', path, handler, auth?: 'required' | 'anonymous' | 'deny' }`，`auth` 默认 `'required'`；本插件显式声明 `auth: 'required'`，并在所有非 `GET/HEAD` 接口校验自定义请求头 `x-dsh-ria: 1` 作二次 CSRF 防护；卸载必须释放返回的 disposer。
2. **`agent.ctx.tools.register` / `restrict` / `systemPrompt.section`**：
   - `ToolDefinition` 必填 `name`、`description`、`parameters`、`output: { schema, render }` 与 `execute(args, exec)`；
   - 在 `agent/created` 内注册在 `agent.ctx` 上的工具与提示词受「agent 销毁」与「插件卸载」双生命周期约束，必须在 `agent.ctx.effect` 内包裹并同时把 disposer 存入插件自身清理表（keyed by `agent.id`）；
   - `agent.ctx.tools.restrict({ allow / deny })` 仅裁剪继承工具，绝不屏蔽 `agent.ctx` 自身注册的 `ria_*` 工具；
   - `sessionController.list / state / events / prompt / projections` 无条件调用 `signal.throwIfAborted()`，任何调用必传有效 `AbortSignal`。
3. **`agent/pre-step` Waterfall**：非 Chat 会话直接 `return next()`；改写 `decision.messages` 时必须 `{ ...decision, messages }` 保留 `startsRequestSeries`；当过滤后仅剩 runtime-context 时返回 `{ ...decision, messages: [] }`，若队列非空则调用原生 `agent.wake()` 续推。
4. **`ctx.sessionPersistence` 与实时 `Session` 读法**：
   - DSH `0.4.0-rc.1` 的 live `Session` 暴露 `snapshotEvents()`（而非旧版 `events()`）；移植 `dsh-ria-session-review` 的 `SessionReviewStore` 时须优先检查 `snapshotEvents()` 再回退 `events()` 与 `sessionPersistence.open(id, 'read', { signal })`，既减少磁盘重读又 100% 兼容冷/热会话；
   - `SessionPersistenceSnapshot` 以 `header.id` + `revision` 为变化令牌（支持 LRU 缓存精确失效）。
5. **DSH 原生 `@deepseek-ai/dsh-agent-instructions` 记忆自动注入机制（实测核验）**：
   - `standard` preset 内置 `@deepseek-ai/dsh-agent-instructions`（`maxBytes: 65536`），默认候选文件名为**大小写敏感的大写 `AGENTS.md`**（Linux 下小写 `agents.md` 不会被加载！）；
   - 该插件在每次 `agent/pre-step` 均对 `ancestorChain(projectRoot, cwd)`（含 Chat 工作目录 `<riaRoot>`）下的 `AGENTS.md` 做版本/SHA-1 摘要对账：文件经 `writeAtomic`（临时文件 + `fsync` + `rename`）变更后，下一 `agent/pre-step`（甚至同一回合内调用 `ria_chat_memory` 后的下一步）即自动以 `source.kind === 'agent-instructions'` 增量注入最新内容；内容未变则 0 注入、天然保活 KV-cache。

### 1.2 阶段 3 工程红线与静态层级依赖守卫

1. **严格 TypeScript 0 错误**：`tsconfig.json` 保持 `"strict": true`、`"noUncheckedIndexedAccess": true`、`"erasableSyntaxOnly": true`；禁止 `@ts-nocheck` / `@ts-ignore` / `@ts-expect-error` / `as any`；禁止手改 `dist/`。
2. **全仓严格零业务定时器**：`lib/`（含 `lib/chat/`、`lib/supervisor/inspector/session-review/`、`lib/channels/`、`lib/control-http.ts`、`lib/bootstrap.ts`）与 `test/` 严禁 `setTimeout`、`setInterval`、`setImmediate`；网络超时一律用 `AbortSignal.timeout(ms)`，通道异常防空转使用确定性**快失败熔断器**，出站防刷屏使用**背压同步合并队列**。
3. **新增层级单向依赖边界（同步固化入 `test/core/01-static-guards.test.mjs`）**：
   - `lib/chat/`：**严禁导入 `storage/sqlite/*`、`supervisor/runtime/ticket-*.ts`、`executor/dsh/dsh-driver.ts`**；仅允许 `node:*`、`chat/*`、`storage/{types,rules,storage}.ts`（只读类型）、`supervisor/{ports,judge/gate-types,runtime/supervisor-service,runtime/plan-coordinator,runtime/query-service}.ts`、`executor/dsh/host-types.ts`、`channels/types.ts`；
   - `lib/supervisor/inspector/session-review/`：归属 `supervisor/`，仅允许 `node:*`、`supervisor/inspector/session-review/*` 与 `storage/storage.ts`（仅 `ReadonlyRiaStorage` 类型），**严禁外部包、严禁 `storage/sqlite/*`**；
   - `lib/channels/`：**严禁导入 `lib/executor/*`、`lib/storage/sqlite/*`、`lib/supervisor/runtime/ticket-*.ts`**；仅允许 `node:*`、`qrcode`、`@tencent-connect/qqbot-nodejs`、`storage/{types,state-config,daily-logs}.ts`、`channels/*`；
   - `lib/control-http.ts`：**严禁导入 `lib/executor/*` 与 `lib/storage/sqlite/*`**；
   - `lib/bootstrap.ts` 为唯一顶层装配根，保持全 `lib/` 运行时导入图 100% 无环。
4. **核心设定与术语铁律**：严禁修改根目录 [DESIGN.md](../DESIGN.md)；全库代码、注释、错误提示与测试统一使用「工单」，严禁「票」。

---

## 2. 底座最小增量扩展与 `dsh-ria-session-review` 移植（Inspector 会话复盘工具）

### 2.1 `LiveDecisionSlotManager` 最小订阅扩展（向后 100% 兼容）

为支持通道层实时推送与撤回 `ask_human` 卡片（并为阶段 4 看板 SSE 预留统一槽位观测口），以及统一触发 `<riaRoot>/AGENTS.md` 记忆同步，对底座仅做以下轻量向后兼容扩展：

- 新增 `PendingInteractionCard`（完整展示字段：`requestId / kind / intent / executorId / executorTitle / ticketId / toolName / detail / questions / timeoutMode / remainingMs / callId / createdAt / hint`）；
- 新增只读方法 `activeInteractionCards(): PendingInteractionCard[]`；
- 新增 `onSlotChanged(listener: (event: InteractionSlotChangeEvent) => void): () => void`：在槽位进入 `waiting_human` 时发射 `{ kind: 'opened', card }`，在任一胜出者（`chat / board / native_ui / signal / stop / unfollow / timeout`）完成 CAS 结算时发射 `{ kind: 'settled', requestId, executorId, ticketId, winner }`（`assessing` 静默放行/硬拒未建卡的不发射）；
- 在 `lib/storage/supervisor-storage.ts` 与 `lib/supervisor/runtime/core-runtime.ts` 为全仓唯一的记忆写入口 `commitCognitionBatch`（覆盖 `CognitionCoordinator`、`WorkspaceProfileSyncer`、`ReflectionResultApplier`、`ScopeCoordinator` 全部路径）增加提交后同步通知 `onCognitionsChanged(listener): () => void`；
- 在 `lib/storage/state-config.ts` 的 `StateConfigStore` 增加 `subscribe(listener: (config: StateConfig) => void): () => void`（在 `updateStateConfig / write` 原子落盘后同步触发，异常隔离），并在 `cleanupStateTmp(riaRoot)` 顺带清理残留 `AGENTS.md.tmp-*`。

### 2.2 移植 `dsh-ria-session-review` 为 Inspector 专属只读会话复盘工具

本机已安装的 `dsh-ria-session-review`（`/home/gkl/.dsh/profiles/web/plugins/dsh-ria-session-review/src/`）已是纯零依赖严格 TypeScript、严格零定时器，且经真实 DSH `0.4.0-rc.1` 验证。本步将其核心分析与读取模块迁入 `lib/supervisor/inspector/session-review/`，**去掉其独立插件入口/Schemastery 白名单/浏览器 Settings 页面**，直接挂接为 Ria 一次性只读 Inspector 的内置会话工具：

#### A. 文件清单（`lib/supervisor/inspector/session-review/`）

| 文件 | 来源与适配改动 |
|---|---|
| `lib/supervisor/inspector/session-review/types.ts` | 源自 `dsh-ria-session-review/src/types.ts`：删去 `VolatileRef / PluginConfig / ToolActivationContext` 等独立插件配置类型；`LiveSession` 补齐 DSH `0.4.0-rc.1` 的 `snapshotEvents?(fromSeq?, toSeqExclusive?): readonly RawSessionEvent[]`；`SessionSnapshotItem` 补可选 Ria 业务投影字段 `ria?: { mode, createdBy, tags, posTags, negTags, profiledAt }`。 |
| `lib/supervisor/inspector/session-review/utils.ts` | 源自 `dsh-ria-session-review/src/utils.ts`：保留密钥脱敏（`redactText`）、头尾保留中间截断与稀疏 `*Truncated` 标记、`<system-reminder>` / 时间头剥离（`stripUserNoiseDetailed`）与错误签名归一化；移除无用的白名单与 `readVolatile` 辅助函数。 |
| `lib/supervisor/inspector/session-review/session-store.ts` | 源自 `dsh-ria-session-review/src/session-store.ts`：`loadSession()` 优先读取 `live.snapshotEvents()`（DSH `0.4.0-rc.1` 零磁盘热读），其次兼容 `live.events()`，冷会话仍走 `sessionPersistence.stat`（revision 缓存命中）→ `sessionPersistence.open(id, 'read', { signal })`；保留有界 LRU 缓存（默认 8 条）；`listSessions` 保留全部过滤项并按需从可选 `ReadonlyRiaStorage` 附带执行者 Ria 纳管画像。 |
| `lib/supervisor/inspector/session-review/analyzers.ts` | 源自 `dsh-ria-session-review/src/analyzers.ts`：完整保留 5 大纯事件分析器——`buildSessionSummary`（规模/耗时/Token 与缓存命中/工具画像/异常结局/父子谱系）、`buildTurnOutline`（逐轮大纲 + 9 类事件异常标记 + `compact: true` 200 轮骨架模式）、`buildTurnDetails`（1–10 轮 `messages / tools / full` 下钻）、`runDiagnostics`（6 类确定性诊断：`tool_failures / tmp_sandbox / interruptions / file_hotspots / job_waits / retries`）、`searchSessionEvents`（5 作用域正则/关键词检索，零 FTS 依赖）。 |
| `lib/supervisor/inspector/session-review/schemas.ts` | 源自 `dsh-ria-session-review/src/schemas.ts`：保留全部严格输入/输出 JSON Schema 与 fail-loudly 参数校验 `validateToolArgs`，描述文案同步为 `ria_inspector_*` 工具名。 |
| `lib/supervisor/inspector/session-review/toolset.ts` | 新增装配入口 `createInspectorSessionReviewTools(deps)`：构造 6 个并发安全只读 `InspectorToolDefinition`（统一启用 `redactSecrets = true`，默认 `maxCacheEntries = 8`）。 |
| `lib/supervisor/inspector/session-review/index.ts` | 统一导出 `createInspectorSessionReviewTools`、`SessionReviewStore` 及相关类型。 |

#### B. 工具重命名与兼容性策略（防命名冲突 + 保全 Step 2 测试 25）

| 原 `dsh-ria-session-review` 工具名 | Inspector 内新工具名 | 核心用途 |
|---|---|---|
| `ria_session_review_list_sessions` | **`ria_inspector_list_sessions`** | 浏览/按 `query / cwd_prefix / since / until / include_subagents / include_archived` 筛选历史会话（附 Ria 纳管画像） |
| `ria_session_review_session_summary` | **`ria_inspector_session_summary`** | 单会话全貌（规模、耗时拆分、Token/缓存、工具画像、结局异常、父子谱系） |
| `ria_session_review_diagnose` | **`ria_inspector_diagnose`** | 6 类确定性诊断（工具失败聚类、`/tmp` 沙箱缺失、异常中断、文件热点、后台等待、LLM 重试） |
| `ria_session_review_turn_outline` | **`ria_inspector_turn_outline`** | 分页逐轮异常大纲（支持 `compact: true` 每页 200 轮） |
| `ria_session_review_search_events` | **`ria_inspector_search_events`** | 跨 `user / assistant / tool_args / tool_result / error` 正则/关键词检索 |
| `ria_session_review_read_turns` | **`ria_inspector_read_turns`** | 下钻读取 1–10 个指定轮次（`messages / tools / full` + `include_reasoning / include_user_noise`） |

**与 Step 2 `readonly-tools.ts` 的无冲突融合**：
1. **命名完全隔离**：采用 `ria_inspector_*` 前缀，即使宿主的全局 Profile 同时启用了独立插件 `dsh-ria-session-review`（`ria_session_review_*`），两者零冲突、绝不触发 DSH `ToolCompositionError`；
2. **保留 Step 2 `createInspectorReadonlyToolset` 100% 兼容**：继续保留 `ria_inspector_storage_read`（读 `state.sqlite` 投影/事件日志、`verify_log_projections` 与按日压缩 `.jsonl(.zstd)` 日志）；驱动无关回退工具 `ria_session_list / ria_session_events` 仅用于 `degraded_transcript` 分支（确保 [25-inspector-onboard-and-audit.test.mjs](../test/core/25-inspector-onboard-and-audit.test.mjs) 的降级断言仍覆盖会话历史回查）；
3. **动态挂载规则（`onInspectorCreated`）**：
   - 当 Inspector 运行在具备 `sessionPersistence` 的本机 DSH 上且不是 `degraded_transcript`（即 `allowInheritedTools` 非 `[]`）时，一次性向 `agent.ctx.tools` 挂载 **6 个 `ria_inspector_*` 会话复盘工具 + `ria_inspector_storage_read`**（`isConcurrencySafe: () => true`），不再挂载旧的 `ria_session_list / ria_session_events`；
   - 当处于 `degraded_transcript`（非本机/非强只读驱动降级画像，`allowInheritedTools: []`）时，仅挂载驱动无关的 **`ria_session_list / ria_session_events / ria_inspector_storage_read`**，严格屏蔽本机 FS 工具与本机 `sessionPersistence` 直读，防止误把本机其他会话混入远端驱动画像；
   - 同步微调 `lib/supervisor/inspector/onboard-prompt.ts` 与 `lib/supervisor/inspector/audit-controller.ts`：非降级提示词列出 `ria_inspector_storage_read` + 6 个 `ria_inspector_*` 工具并保留 5 步渐进式会话复盘工作流指引（`ria_inspector_list_sessions → session_summary → diagnose → turn_outline/search_events → read_turns`）；只有 `degraded_transcript` 提示词继续列出 `ria_session_list / ria_session_events / ria_inspector_storage_read`。

---

## 3. 模块一：`lib/chat/`（Chat 控制层、因果唤醒缓冲与收敛工具面）

### 3.1 文件清单

| 文件 | 核心职责 |
|---|---|
| `lib/chat/types.ts` | Chat 会话结构化端口（`ChatHostPort`、`HostQueryPort`、`ChannelSendPort`）、入站通道类型与 `rpcId` 前缀常量。 |
| `lib/chat/recent-user-buffer.ts` | `RecentUserBuffer`：10 条 / 12,000 字符环形人类消息缓冲、启动一次性冷回填（`ensureHydrated`）、有界 500 条出站唤醒映射表、`agent/pre-step` 因果唤醒集单调累积与 `turn/end` 清零。 |
| `lib/chat/outbound.ts` | `ChatOutboundAdapter implements ChatOutboundPort`：将 Supervisor 7 类出站通知格式化并投递进 Chat 会话，登记 `wakePlanIds / wakeTicketIds`、附带活跃 `Plan` 实时全文与关联工单简表，并记录已投递 `messageId` 供 `PlanTriggerEngine` 幂等去重。 |
| `lib/chat/tools.ts` | 注册收敛后的 **8 核心领域工具 + 1 会话运维工具 + 1 宿主只读工具 `ria_host_query`**（外加通道启用时的弱耦合敏感路径门控外发工具 `ria_channel_send`），统一 JSON Schema 与 `ToolOutputDefinition`。 |
| `lib/chat/agents-md-syncer.ts` | `ChatAgentsMdSyncer`：将 Chat 的全部易变 Prompt 段（说话风格 `settings.style`、当前运行时协作开关摘要、以及 `state.sqlite` 活跃认知投影与待审草稿计数）渲染并经 `writeAtomic`（仅内容变化时落盘）同步至 `<riaRoot>/AGENTS.md`，由 DSH `dsh-agent-instructions` 自动基线注入与增量刷新。 |
| `lib/chat/prompt.ts` | 构建 **100% 静态不变** 的 `ria-chat` System Prompt（阿汐身份与核心原则、如实转告铁律、声明式工具分工与安全红线）；所有易变段落均移至 `<riaRoot>/AGENTS.md`，彻底杜绝运行期 System Prompt 变动破坏 KV-cache。 |
| `lib/chat/chat-controller.ts` | `ChatSessionController`：全局唯一 Chat 会话创建/复用与重建复位、`agent/created` 工具与提示词隔离挂载、`agent/pre-step` 三段串联（`[RIA_REFLECTION]` 拦截 → `PlanSchedulePreStepHandler` → `RecentUserBuffer`）以及统一人类入站投递口 `submitHumanMessage`。 |
| `lib/chat/index.ts` | 模块导出汇总。 |

### 3.2 `rpcId` 协议分类与 `RecentUserBuffer` 因果派生细节

为保证**实时订阅**与**重启一次性冷回填（`sessionController.events()`）**对每条消息来源的判定 100% 确定且无隐式内存依赖，Chat 会话 `UserMessage.source.rpcId` 统一编码如下：

| `source.kind` / `rpcId` 前缀 | 归类 | 写入环形缓冲 | `isHumanTurn` | `isScheduleTurn` / `isScheduleChange` |
|---|---|---|---|---|
| `source.kind === 'user'` 且无 `ria:` 前缀 | Web GUI 人类消息（`channel: 'web'`） | 是 | `\|= true` | 不变 |
| `rpcId = 'ria:board:<id>'` | 看板「说 / 送入 Chat」（预留给 Step 4，`channel: 'board'`） | 是 | `\|= true` | 不变 |
| `rpcId = 'ria:wechat:<id>'` | 微信 Claw 人类消息（`channel: 'wechat'`） | 是 | `\|= true` | 不变 |
| `rpcId = 'ria:qq:<id>'` | QQ 机器人人类消息（`channel: 'qq'`） | 是 | `\|= true` | 不变 |
| `rpcId = 'ria:sys:<kind>:<id>'` | Supervisor 系统出站通知 | 否 | 不变（`false`） | 不变（查表推导 `wakePlanIds / wakeTicketIds`） |
| `source.kind === 'schedule'` 含 `[RIA_REFLECTION]` | 定期反思定时触发 | 否 | 不变 | 在 `agent/pre-step` 直接拦截调 `supervisor.runReflection()` 并剔除消息，不浪费 Chat 回合 |
| `source.kind === 'schedule'` 含 `[RIA_PLAN_SCHEDULE ...]` | 一次性计划定时触发 | 否 | 不变 | 交 `PlanSchedulePreStepHandler` 核验版本并写入 `activeTurnWakePlanIds` |
| `source.kind === 'schedule'` 含 `[SCHEDULE CHANGE]` | 原生定时修改提示 | 否 | 不变 | `isScheduleChange \|= true`（不可建 `active Plan`） |
| `source.kind === 'schedule'` 其余消息 | DSH 原生周期定时提醒 | 否 | 不变 | `isScheduleTurn \|= true`（允许按提示新建独立 `active Plan`） |
| `surfaceOp !== 'append'` 或 `source.kind ∈ {'compact-checkpoint', 'agent-instructions'}` / 宿主内部提醒 | 压缩替换 / `AGENTS.md` 注入 / 系统上下文 | 否 | 不变 | 不变 |

**四条核心不变量**：
1. **严禁在通知入队时写入活跃唤醒集**：`ChatOutboundAdapter` 在向 Chat 投递消息时，仅写入 `RecentUserBuffer` 内两张独立有界 FIFO 映射表 `outboundWakePlans`（上限 500）与 `outboundWakeTickets`（上限 500）；
2. **跨 Step 单调累积**：同一 Chat `turn` 内多轮工具调用时（后续 `agent/pre-step` 的 `messages` 为空数组），`RecentUserBuffer.onPreStepClaimed(turn, messages)` 仅在新 `turn !== activeTurn` 时初始化，同 `turn` 内对 `isHumanTurn`、`isScheduleTurn`、`isScheduleChange`、`activeTurnWakePlanIds`、`activeTurnWakeTicketIds` 与 `currentTurnHumanMessages` 一律做单调并集，绝不被空消息 Step 清零；
3. **精确 `turn/end` 复位**：订阅 Chat 会话 `session/event`，捕获 `event.type === 'turn/end'` 时统一清零本回合全部标志位与因果唤醒集、回收本回合消费过的 `outboundWake*` 键，并同步调用 `core.clearTurnScopedSets()` 复位 `TurnContextAssistQuota`（**绝不触碰**业务执行者的 `ExecutorActor.turn.deliveredRefKeys`）；
4. **一次性冷回填**：维护 `hydrated: boolean` 与单例 `hydrationPromise`。进程启动后首次取 `RecentUserSnapshot` 时若 `!hydrated`，调用一次 `sessionController.events({ address: { sessionId }, maxMessages: 40 }, signal)` 从尾部解析真实人类消息，按 1-based `seq = rawSeq + 1` 与启动期间实时监听捕获的消息去重合并，按最近 10 条 / 12,000 字符截断后置 `hydrated = true`；此后运行期 **0 次日志读**；仅在 Chat `sessionId` 重建时完整重置缓冲。

### 3.3 `ChatOutboundAdapter` 唤醒映射与防失忆渲染规则

| `ChatOutboundPort` 方法 | 投递模式与 `rpcId` | 登记的唤醒映射 | 渲染与截断约束 |
|---|---|---|---|
| `notifyTicketEvent(notice)` | `agent.followup`<br>`ria:sys:ticket:<id>` | · `notice.ticket.planId` 非空且 `notice.plan?.status === 'active'` → 登记 `wakePlanIds: [planId]`<br>· `notice.reason === 'observed' \|\| notice.reason === 'observed_resume'` → 登记 `wakeTicketIds: [ticketId]` | 必含 `ticketId / status / executorId / resolution.summary`；`latestReply` ≤ 3,000 字内联，超长附截断提示引导调 `ria_chat_query(view='tickets', includeReply=true)`；若关联 `active / paused` 计划则强制附带该计划**实时全文**与同 `planId` 全部工单简表。 |
| `notifySessionUserMessage(msg)` | `agent.followup`<br>`ria:sys:user_msg:<id>` | · `msg.runningTicketId` 非空 → 登记 `wakeTicketIds: [msg.runningTicketId]` | 极简结构 `{ executorId, executorTitle, runningTicketId?, text }`，超 1,500 字截断并提示用 `ria_host_query(kind='transcript')` 读原文；返回 `messageId`。 |
| `notifySessionReply(msg)` | `agent.followup`<br>`ria:sys:reply:<id>` | 无 | 极简结构 `{ executorId, executorTitle, stopReason, error?, text }`，超 3,000 字截断附 `ria_host_query` 指针。 |
| `notifyInteractionCard(card)` | `agent.followup`<br>`ria:sys:card:<id>` | 无 | 展示 `requestId / kind / executorTitle / ticketId / toolName 或 questions[] / timeoutMode / remainingMs`，引导 Chat 向用户呈现选项并等待人类明示后经 `ria_chat_respond` 作答；同时由 `ChannelManager`（订阅 `liveDecision.onSlotChanged`）镜像推送到活跃通道。 |
| `notifyPlanTrigger(notice)` | `agent.followup`<br>`ria:sys:plan_trigger:<id>` | 登记 `wakePlanIds: [notice.plan.planId]` | 附带实时 `Plan` 全文（`planId / displayTitle / status / trigger / notes`）、同计划全部工单简表及触发源工单 `latestReply`（若 `notice.ticketId` 存在）；返回 `messageId` 供 `PlanTriggerEngine` 落盘 `deliveryMessageId`。 |
| `notifyPlanWatchDegraded(notice)` | `agent.followup`<br>`ria:sys:plan_degraded:<id>` | 登记 `wakePlanIds: [notice.plan.planId]` | 说明被监听工单进入异常/暂停态、附带实时 `Plan` 全文与工单卡点原因。 |
| `notifySystemAlert(alert)` | `agent.followup`<br>`ria:sys:alert:<id>` | 无 | `[系统告警 · <kind>]` 单段结构化正文。 |

同时维护有界 `deliveredMessageIds`（FIFO 500 条），接入 `CoreRuntime` 的 `wasMessageDelivered` 回调，确保 `PlanTriggerEngine` 跨重启精确去重。

### 3.4 收敛工具面与 `ChatSessionController` 隔离细则

1. **工具清单（严格 8 + 1 + 1，外加按需 1 个通道外发工具）**：
   - 8 核心领域工具：`ria_chat_query`、`ria_chat_scope`、`ria_chat_plan`、`ria_chat_tickets`、`ria_chat_stop`、`ria_chat_forward`、`ria_chat_respond`、`ria_chat_memory`；
   - 1 会话运维工具：`ria_chat_session`；
   - 1 宿主只读工具：`ria_host_query`（`kind: 'transcript' | 'models' | 'presets'`，不过 Gate，经 `HostQueryPort` 路由至 `ExecutorRegistry.readTranscript / listModels / listPresets`，**Chat 层不直连 DSH 宿主服务**）；
   - 1 可选外围外发工具：`ria_channel_send`（`channel?: 'wechat-claw' | 'qq-bot' | 'auto'`、`filePath`、`caption?`——前置强制走 `lib/channels/path-guard.ts` 敏感黑名单与 `settings.channels.paused` 检查，零业务状态写副作用）。
   - 全部 9 个领域工具的参数 Schema 与 `lib/supervisor/judge/gate-types.ts` 已定型的 `ChatToolIntent` 字段名 100% 对齐（含 `chatContext?: string`），调用前执行 `await buffer.ensureHydrated()` 并提交 `supervisor.submit(intent, snapshot)`。
2. **Chat 会话创建、提示词与工具隔离**：
   - `ensureChatSession()` 读取 `stateConfig.read().chatSessionId`；验证会话仍在宿主列表中且未归档；缺失时以 `cwd = riaRoot`、**`agentPreset = config.chatPreset ?? 'standard'`（DSH 标准模式；Chat 挂载时再通过 `tools.restrict` 仅保留 `read_image` 继承工具）** 调 `sessionController.create`，立即 `resolveAgent(sessionId)` 并把初始标题设为 `'阿汐・Ria'`（恢复时若标题仍为旧默认 `'阿汐 (Ria)'` 则一次性迁移，用户自定义标题不覆盖），并将**初始文件沙箱权限设为 `'read-only'`**（`agent.session.append('sandbox/mode', { mode: 'read-only' })` + `ctx.sessions.flush(agent.session)`，不传 `source: 'ria'`），随后通过 `stateConfig.updateStateConfig` 原子写入 `chatSessionId` 并重置 `RecentUserBuffer`；新建与恢复已有会话时均调用 `workspaceRegistry.create(riaRoot, 'Ria')` 并把该会话 `attachSession(sessionId)` 到 `Ria` 工作区（失败仅告警，不阻断 Chat 启动）；对仍为 blank 的 Chat 会话（新建或恢复）注入一次内部 `ria-chat-lock` 回合（prepend `agent/pre-step` 短路，跳过模型请求，并在该回合内追加一条 assistant 侧 greeting 的 `step/start` + `assistant/message` + `step/end`），以真实 `turn/start` 锁定 preset 与工作区，并等待回合结束后清理残留锁消息、唤醒期间排队的用户输入；对已被旧版空回合锁定、没有人类提示（`lastPromptAt === null`）且没有任何 user/assistant 消息的历史会话，启动时补一次 greeting 回合，已有 greeting 或对话的会话不重复注入；
   - `onAgentCreated(agent)` 命中 `chatSessionId` 时，在 `agent.ctx.effect` 内：① 注册 **100% 静态不变**的 `ria-chat` System Prompt（`order: 40, interpolate: false`：核心原则、如实转告铁律、声明式工具分工、严禁绕过 Supervisor 擅自改项目代码；所有易变部分一律交由 `<riaRoot>/AGENTS.md`）；② 注册 8+1+1（+可选 1）个工具；③ 调用 `agent.ctx.tools.restrict({ allow: ['read_image'] })` 裁剪继承的 `read / glob / grep` 文件工具与写/执行/调度/子代理工具（`ria_*` 自身工具不受影响），自定义 preset 缺失 `read_image` 时收敛到空子集即 fail-closed 屏蔽全部继承工具、仍抛错则记录 `chat.tool_restrict_failed` 并以 `allow: []` 兜底而不阻断创建，并保留 `read-only` 初始沙箱护栏；restriction disposer 与工具/prompt disposer 一并存入插件级清理表，agent 回收后恢复时重新应用；
   - `submitHumanMessage({ channel, text, attachments? })`：统一承接微信 Claw、QQ 机器人（及 Step 4 看板「说」）的人类入站消息，按 `rpcId = 'ria:<channel>:<id>'` 编码，并按「阿汐忙时先 `steer`，失败以同 `requestId` 回退 `queue`」幂等投递（自动经 `ctx.attachments` 持久化图片/文件附件）。

### 3.5 `<riaRoot>/AGENTS.md` 易变 Prompt 统一同步投影（`ChatAgentsMdSyncer`）

Chat 工作目录即 `riaRoot`。`state.sqlite`（`cognition_events + cognitions`）与 `state.json`（`settings`）仍是唯一权威事实源，`<riaRoot>/AGENTS.md` 为 Chat 全部**低中频易变 Prompt 段**的统一派生 Markdown 投影（**文件名固定为大写 `AGENTS.md`** 以匹配 DSH `@deepseek-ai/dsh-agent-instructions` 默认候选名），从而让 `ria-chat` System Prompt 保持 100% 静态不可变、全程保活 KV-cache：

1. **同步内容结构与预算（≤ 48 KiB，低于宿主默认 64 KiB `maxBytes` 上限；严禁混入高频变动的 `tickets / plans` 防每步重刷）**：
   - **第一段 · 说话风格（Voice / `settings.style`）**：当 `settings.style.enabled === true` 时输出所选预设（`concise / warm / formal / playful`）的风格说明、固定内容契约优先边界以及 `custom`（≤ 300 字）；关闭时省略该段；
   - **第二段 · 当前运行时协作策略摘要（`settings` 关键开关）**：精简列出 `observeAutoApprove`、`approvalPolicy`、`contextAssist`、`allowHighRiskSessionOps`、`channels.paused` 的当前值，供 Chat 在决策/回复时准确知悉当前授权边界；
   - **第三段 · 重要记忆（`status === 'active' && important === true`，`user / global` 作用域完整内联）**：按 `scope (user → global) / kind (rule → preference → fact → experience) / cognitionId` 确定性排序，输出 `[C-xx] (scope/kind) 标题` 与完整正文；预算紧张时始终优先保全前 3 段；
   - **第四段 · 其他活跃用户与全局记忆（`status === 'active' && important === false`，`user / global` 作用域）**：按 `updatedAt` 降序内联，超出预算时明确提示通过 `ria_chat_query(view='cognitions')` 查全量；
   - **第五段 · 项目认知索引（`status === 'active'`，`project:<workspaceId>` 作用域，仅目录不跨项目污染）**：按工作区列出活跃项目认知短 ID、标题与类别/重要标记，需要正文时由 Chat 查 `ria_chat_query(view='cognitions', filter={ scope: 'project:<id>' })`；
   - **待审草稿计数提示**：仅当存在 `status === 'pending_review'` 反思经验草稿时在文末附一行计数提示（**严禁内联 `pending_review` 或 `retired` 正文**）；
   - 渲染时转义正文中的字面 `</system-reminder>` 标签，避免破坏 DSH 指令包装帧。
2. **写盘幂等与全路径同步触发（零定时器）**：
   - 写入前先比对现有 `<riaRoot>/AGENTS.md` 内容，**内容完全一致时跳过写盘**（不改变文件 `mtime/inode`，保护 KV-cache）；内容变化时经 `writeAtomic(..., 0o600)` 原子替换；
   - **触发时机**：① `bootstrap.start()` 阶段在 `ensureChatSession()` 之前先执行一次初始化同步（保证首轮 `agent/pre-step` 即把 `<riaRoot>/AGENTS.md` 纳入基线），并在 `reconcileOnBoot()` 完成后再补同步一次；② 订阅 `core.onCognitionsChanged`（挂在唯一写入口 `SupervisorStorage.commitCognitionBatch` 后），任何来源的记忆变更（`ria_chat_memory` 增/改/合/审/废弃/改 `important`、摸底 `WorkspaceProfileSyncer`、定期反思 `ReflectionResultApplier`、`ScopeCoordinator`）提交事务后当场同步落盘；③ 订阅 `stateConfig.subscribe`（挂在 `updateStateConfig / write` 后），任何设置改动（说话风格 `style`、安全/协作开关、`channels.paused`）落盘后即时刷新；④ 工作区新增或重命名时同步刷新第五段项目名称索引。

---

## 4. 模块三：`lib/channels/`（微信 Claw + QQ 机器人，去除微信文件传输助手）

外部消息通道严格独立于 Ticket / Executor 核心状态机；**本重写版仅保留微信 Claw（`wechat-claw`）与 QQ 机器人（`qq-bot`），不再实现也不保留旧版微信网页版「文件传输助手（`wxweb`）」**。

### 4.1 文件清单

| 文件 | 核心职责 |
|---|---|
| `lib/channels/types.ts` | `ExternalChannelId`（严格限定 `'wechat-claw' \| 'qq-bot'`）、`ExternalChannelAdapter`、`ChannelStatusSnapshot`、`ChannelLoginView`、`InboundChannelMessage`、`OutboundChannelNotice`、`ChannelSendResult` 等统一契约。 |
| `lib/channels/path-guard.ts` | 本地图片/文件外发安全门禁：先 `realpathSync` 解符号链接防逃逸，再强制拦截敏感文件名与目录段黑名单、校验常规文件与 20 MiB 上限，以及安全扩展名白名单；任何拒绝同步写入 `audit.jsonl`。 |
| `lib/channels/outbound-queue.ts` | `ChannelOutboundQueue`：单通道串行背压队列（上限 50 条）+ **无定时器背压合并**（在途发送期间积压的可合并普通文本通知在出队前自动以 `\n\n---\n\n` 合并，超过 `maxChars` 按段切分；高优先级 `ask_human` 审批/提问卡片严禁合并或丢弃）。 |
| `lib/channels/wechat-claw/crypto.ts` | iLink CDN 媒体 AES-128-ECB 加解密、`parseAesKey`、`getuploadurl` 上传与入站图片/文件解密落盘（纯 `node:crypto` + `fetch(AbortSignal.timeout)`）。 |
| `lib/channels/wechat-claw/adapter.ts` | `WechatClawAdapter implements ExternalChannelAdapter`：iLink QR 扫码登录（服务端长轮询 `get_qrcode_status`）、`getupdates` 长轮询入站、同批多图+说明聚合、快失败熔断器、AES CDN 图片/文件双向传输、`<riaRoot>/channels/wechat-claw/creds.json`（`0o600` 原子写，7 天 `replyTarget` TTL，随入站刷新）。 |
| `lib/channels/qq-bot/adapter.ts` | `QqBotAdapter implements ExternalChannelAdapter`：基于 `@tencent-connect/qqbot-nodejs` WebSocket 网关的事件驱动 C2C / 群 @ 入站与出站 + QQ 开放平台 AES-256-GCM 扫码绑定（单次 `pollLogin()` 校验，零 `setTimeout` 轮询）+ `<riaRoot>/channels/qq-bot/creds.json`（`0o600` 原子写）。 |
| `lib/channels/channel-manager.ts` | `ChannelManager`：统筹双通道生命周期与状态订阅、入站转 `chatController.submitHumanMessage`（标记 `channel: 'wechat' \| 'qq'`）、订阅 Chat `assistant/message` 与 `LiveDecisionSlot.onSlotChanged` 执行出站镜像与 `'unavailable'` 远程审批保活、维护单通道手动暂停态与全局 `settings.channels.paused`、暴露 `ChannelSendPort` 供 `ria_channel_send` 调用。 |
| `lib/channels/index.ts` | 模块导出汇总。 |

### 4.2 安全黑名单、零定时器机制与无浏览器审批闭环

1. **敏感路径黑名单（`lib/channels/path-guard.ts`）**：
   - 必须先对输入路径做 `realpathSync` 规范化，彻底封堵软链绕过；
   - 目录段命中 `.ssh / .gnupg / .aws / .kube / .docker / .git`，或文件名匹配 `.env` / `.env.*` / `*.pem` / `*.key` / `*.p12` / `*.pfx` / `*.jks` / `id_rsa*` / `id_ed25519*` / `id_ecdsa*` / `credentials*` / `*secret*` / `.npmrc` / `.netrc` / `.pypirc` / `*.kubeconfig` / `state.sqlite*`，一律 **Fail-closed 拒绝**并写 `audit.jsonl`；
   - 仅放行常规文件（`stat.isFile()`）、字节数 ≤ 20 MiB，且扩展名位于安全文档/归档/文本/图片白名单内（`pdf / doc / docx / xls / xlsx / ppt / pptx / zip / gz / tar / 7z / rar / txt / md / csv / json / html / xml / yml / yaml / log / png / jpg / jpeg / gif / webp`）。
2. **全程零 `setTimeout / setInterval` 实现细节**：
   - **QQ 机器人运行期**：完全事件驱动于 `@tencent-connect/qqbot-nodejs` WebSocket 网关，零轮询；扫码绑定由 `startLogin()` 创建绑定任务并生成 PNG Data URL，`pollLogin()` 执行单次状态查询与 AES-256-GCM 解密落盘；
   - **微信 Claw 运行期**：
     - 扫码登录调用服务端阻塞长轮询 `get_qrcode_status`（`AbortSignal.any([loginAbort.signal, AbortSignal.timeout(35_000)])`，至多 15 轮自动推进，亦支持 `pollLogin()` 单次查询）；
     - 入站主循环调用 `getupdates`（`AbortSignal.any([runAbort.signal, AbortSignal.timeout(45_000)])`）；
     - **快失败熔断防空转**：若连续 3 次 `getupdates` 均在 `< 1,000ms` 内失败（断网 / DNS 失败 / Token 失效），立即退出循环并切至 `phase: 'error'`（记 `lastError` 并通知状态订阅者），等待调用 `reconnect()` 或重启恢复，彻底杜绝 CPU 空转与 `setTimeout` 退避；
     - **同批多图聚合**：单次 `getupdates` 返回的同一发送者连续多条消息（如连发 3 张图 + 文本说明）在入站前合并为单条 `InboundChannelMessage`（保留全部解密落盘的图片路径与拼接文本），无需防抖定时器；
   - **出站并发合并**：由 `ChannelOutboundQueue` 在途背压自然合并相邻普通文本通知，`ask_human` 审批/提问卡片标为 `priority: 'high', coalescable: false` 优先直达。
3. **无浏览器远程审批保活**：
   - 全部浏览器标签页关闭后，DSH 原生审批返回 `'unavailable'`，Step 1/2 的 `LiveDecisionSlot` 保持 `waiting_human` 态；
   - `ChannelManager` 监听 `liveDecision.onSlotChanged({ kind: 'opened', card })`，立即把结构化审批/提问卡片镜像发往所有活跃未暂停通道；
   - 用户在微信 Claw / QQ 直接回复决定 → 入站进入 Chat（`channel: 'wechat' | 'qq'`, `isHumanTurn = true`）→ Chat 调 `ria_chat_respond` → Gate 核验近期原话 → `LiveDecisionSlot.respond(..., 'chat')` 完成 CAS 胜出，目标执行者继续推进；若已被原生 UI 或急停结算，`onSlotChanged({ kind: 'settled' })` 同步感知并停止重推。

---

## 5. 模块四：`lib/bootstrap.ts`、动态跟随 Chat 模型与精简无头控制 API

### 5.1 文件清单与插件元数据

| 文件 | 职责与变更 |
|---|---|
| `lib/control-http.ts` | 极薄无头控制 HTTP 路由（前缀 `/plugins/dsh-ria/api`，`auth: 'required'`，非 GET 强校 `x-dsh-ria: 1`，零 `lib/executor/` 与 `storage/sqlite/` 依赖），提供 `/meta`、`/settings`、`/channels/*`、`/chat/ensure`、只读 `/chat/session`（兼容保留，当前客户端不再依赖）、`/reflection/run` 与只读 `/dashboard` 摘要；完整 SSE / 交互卡片路由仍可由阶段 4 `lib/board/` 在同一前缀上叠加。 |
| `lib/bootstrap.ts` | 完整顶层装配器 `RiaBootstrap` + `createRiaBootstrap(ctx, config)` + `applyRiaPlugin(ctx, config)`，串联 `storage`、`executor/dsh`、`supervisor`（含 Inspector 会话复盘工具）、`chat`、`channels`、`control-http`。 |
| `lib/index.ts` | 保留全部 Step 1/2 命名导出、补充 Step 3 导出，并暴露 Cordis 插件标准入口：`export const name = 'dsh-ria'`、`export const inject = [...]`、`export function apply(ctx, config)`（无 `default` 类导出）。 |
| `cordis.patch.yml` | 保持 `- id: ria / name: dsh-ria` 插入行，注释同步 `stateDir / role / chatPreset` 配置说明。 |
| `package.json`、`locale/{zh,en}.json`、`icon.svg` | 补齐插件元数据导出（`./locale/*.json`、`./icon`、`files` 清单）；`dsh.client` + `lib/client.js` 只保留一个 `sidebar.panellist` + `main` 入口「阿汐・Ria」（主入口在 `/dashboard` 只读数据上于 main 内容区铺满可滚动看板，不再注册 `shell.overlay`；图标取 `docs/icon.svg`）；侧边栏行 trailing 槽之前以 DOM 注入 `data-ria-chip-group` 的 chat/settings 两个 chips（避开 DSH 取消固定按钮并留出空间；展开显示、折叠隐藏；Chat 头部不再注册重复 chips）：气泡 chip 缓存 `chatSessionId`、必要时仅调用一次 `/chat/ensure`，再经 `openKnown/openSession` 跳转 Ria Chat（仅未知/已回收 session 触发一次 `sessions.refresh` 重试），设置 chip 经无注入访问 `ctx.get('settingsNavigation').open({ section: 'ria' })` 定位到 DSH `settings.section`（`id='ria'`、`label='阿汐・Ria'`）呈现的 `/settings` 表单与 `/channels` 通道管理；完整 Thread / SSE 看板仍留待 `lib/board/`。 |

**`inject` 声明策略**：
- 硬依赖 `inject`：`['webServer', 'sessionController', 'sessions', 'agents', 'llm', 'workspaceRegistry']`；
- 可选 `ctx.get(...)`：`sessionPersistence`、`sessionProjectionCache`、`sessionProjections`、`sessionQuery`、`sandboxPolicy`、`permissionPresets`、`approval`、`userQuestions`、`schedule`、`agentPresets`、`modelController`、`agentDefaultModel`、`attachments`、`jobs`、`subagents`、`compaction`、`commands`、`workingDirectory`、`logger`。

### 5.2 Supervisor 模型配置动态跟随 Chat 会话当前配置

`DshJudgeLlmClient` 已具备最高优先级动态路由回调 `options.resolveRoute(signal)`。在 `lib/bootstrap.ts` 中通过 `resolveChatModelRoute(ctx, getChatSessionId, signal)` 让全部 Supervisor 无会话 LLM 裁决（`TurnVerdict`、`ObservedSlot` 分类、`ApprovalRisk`、`QuestionAssessment`、`P6`、`SemanticGate`、`Phase A`）**实时跟随 Chat 会话当时的模型配置（`provider / model / reasoningEffort`）**：

1. **优先读活跃 Chat Agent 实时配置**：若 `chatSessionId` 存在且 `const agent = ctx.agents.get(chatSessionId)` 在线，读取 `agent.model.current()`；只要包含有效 `provider + model` 即原样返回（含 `reasoningEffort`）；用户在 Web GUI 切换阿汐对话模型后，下一笔 Supervisor 裁决立即生效，无需重启；
2. **冷会话回退读持久化投影 / 请求头**：若进程刚重启、Chat 会话尚未被唤醒进 `ctx.agents`（例如业务执行者先触发了 `turn_end`），依次尝试读取 `ctx.sessions.get(chatSessionId)?.requestHeader()?.config` 与 `sessionController.projections({ sessionId: chatSessionId }, signal)` 的 `modelSelection`（优先 `pending / next / current`，其次 `lastUsed`）；
3. **全新空白 Chat 会话兜底**：若 Chat 会话尚未产生任何模型选择记录，返回 `null`，交由 `DshJudgeLlmClient` 内置兜底链（`agentDefaultModel.currentSelection()` → `modelController.catalog().default` → 首个已授权模型）解析。

### 5.3 精简无头控制 HTTP 路由（`lib/control-http.ts`，前缀 `/plugins/dsh-ria/api`）

| 方法与路径 | 安全与校验 | 后端动作 |
|---|---|---|
| `GET /meta` | 只读 | 返回 `{ chatSessionId, role, bootId, chatModel }`。 |
| `GET /chat/session` | 只读 | 仅返回当前 `chatSessionId`（不触发 Chat 创建或模型解析）；兼容保留，当前侧边栏 chips 不依赖当前 Chat 会话。 |
| `POST /chat/ensure` | 需 `x-dsh-ria: 1` | 调用 `chatController.ensureChatSession()` 返回 `{ chatSessionId }`。 |
| `GET /settings` / `PATCH /settings` | `PATCH` 需 `x-dsh-ria: 1` | 白名单校验并经 `stateConfig.updateStateConfig` 原子写入 `<riaRoot>/state.json`；变更安全开关（`observeAutoApprove / approvalPolicy / contextAssist / allowHighRiskSessionOps`）必同步写 `audit.jsonl`；若 `reflection` 段变化，立即 `await supervisor.syncReflectionSchedule()`。 |
| `POST /reflection/run` | 需 `x-dsh-ria: 1` | 调 `supervisor.runReflection({ force, forDate })` 立即拉起一次性只读审计工单。 |
| `GET /channels` | 只读 | 返回 `wechat-claw` 与 `qq-bot` 状态快照（连接态、登录态、暂停态、最近错误）。 |
| `POST /channels/:id/login` | 需 `x-dsh-ria: 1` | 发起二维码扫码绑定，返回 `{ channelId, phase, qrDataUrl?, expiresAt? }`。 |
| `POST /channels/:id/login/poll` | 需 `x-dsh-ria: 1` | 执行单次扫码状态查询（QQ 确认时自动 AES-256-GCM 解密落盘并启动网关）。 |
| `POST /channels/:id/logout` | 需 `x-dsh-ria: 1` | 停止通道并清除本地凭据文件。 |
| `POST /channels/:id/reconnect` | 需 `x-dsh-ria: 1` | 从已存凭据重置熔断并重连通道。 |
| `POST /channels/:id/pause` | 需 `x-dsh-ria: 1` | 手动暂停/恢复该通道推送（不牵动工单状态机）。 |

### 5.4 Master 启动与反序销毁确定性时序（严格零定时器）

1. 解析 `riaRoot`（`config.stateDir ?? join(dshHome(), 'state', 'ria')`），`0o700` 建目录并执行 `cleanupStateTmp(riaRoot)`；
2. 校验 `effectiveRole = config.role ?? stateConfig.read().role`：若为 `'relay'`，仅初始化轻量本机 `DshSessionDriver` 占位并记日志，**绝不打开 `state.sqlite`、绝不建 Chat 会话、绝不启 Supervisor/反思/通道**；
3. 同步构图：`RiaStorage` → `ExecutorRegistry` + `DshSessionDriver(ctx, { onInspectorCreated })`（按 §2.2 非降级挂载 6 个 `ria_inspector_*` 会话复盘工具 + `ria_inspector_storage_read`，降级只挂 3 个回退工具）→ `DshHostSchedulePort` → `DshJudgeLlmClient`（接入 §5.2 `resolveChatModelRoute`）→ `LlmJudgePort / SemanticGate / PhaseA` → `RecentUserBuffer` + `ChatOutboundAdapter` → `CoreRuntime` + `SupervisorService` → `ChatAgentsMdSyncer`（订阅 `core.onCognitionsChanged` 与 `stateConfig.subscribe`）→ `ChatSessionController` → `ChannelManager`（`wechat-claw` + `qq-bot`）→ `ControlHttpRouter`；
4. 在 `ctx.effect` 内注册 `agent/created`（如 Chat agent 已在线立即补挂）、`agent/pre-step`、`session/event`、`liveDecision.onSlotChanged`（桥接 `ChannelManager` 推卡/撤卡）、`core.onCognitionsChanged` 与 `stateConfig.subscribe`（均触发 `agentsMdSyncer.sync()`）以及 `webServer.register({ kind: 'prefix', path: '/plugins/dsh-ria/api', auth: 'required', ... })`；
5. 立即触发单条无定时器异步启动链 `bootstrap.start()`（保留 `startPromise` 供测试与卸载等待）：① `agentsMdSyncer.sync()`（先于 Chat 首轮落盘 `<riaRoot>/AGENTS.md` 基线）→ ② `await chatController.ensureChatSession()` → ③ 幂等对账 Ria 自己管理但尚未归属宿主 Workspace 的 DSH 顶级会话（仅 `createdBy=ria`、非 `mode=unfollowed`、SQLite 未 archived 且不在宿主 `workspaceRegistry.archivedSessionIds`、非 Inspector（`inspectorRoot`/`executor.cwd`/`cwd` 均先经 `normalizeCwd('dsh', ...)` 比较）、非 subagent/side；先 `resolveBySession`，未归属则按 cwd `resolveByPath ?? create(cwd, Ria Workspace 名称)` 后 `attachSession`；不触碰用户原生会话，失败日志告警不阻塞启动）→ ④ `await supervisor.reconcileOnBoot()` → ⑤ `agentsMdSyncer.sync()`（纳入对账补写的摸底/反思记忆）→ ⑥ `await channelManager.startFromSavedCredentials()`；
6. `dispose()` 按严格反序释放：① `channelManager.dispose()` → ② HTTP 路由与全部 Cordis 监听器 → ③ `chatController.dispose()` 与 `inspectorDisposers` → ④ `dshDriver.dispose()` → ⑤ `core.dispose()`（关闭 `state.sqlite`）。

---

## 6. 分批次实施顺序与独立提交波次

按 6 个小步原子波次顺序实施，每波独立通过 `npm test` 且 `git diff --check` 零问题：

| 波次 | 目标范围 | 独立验收闸门 |
|---|---|---|
| **Wave 3A** | `LiveDecisionSlotManager` 槽位事件与 `activeInteractionCards`、`SupervisorStorage / CoreRuntime.onCognitionsChanged`、`StateConfigStore.subscribe` 钩子 + `01-static-guards.test.mjs` 升级（新增 `chat/`、`channels/`、`control-http.ts`、`inspector/session-review/` 边界守卫） | `npm test` 27/27 全绿 |
| **Wave 3B** | 移植 `dsh-ria-session-review` 至 `lib/supervisor/inspector/session-review/`（6 个 `ria_inspector_*` 工具、DSH `0.4.0-rc.1` `snapshotEvents()` 优先读、Ria 画像融合）+ 提示词增补引导 | 新增套件 `28` 全绿 + 原有套件 `25` 零回归 |
| **Wave 3C** | `lib/chat/` 全部模块（`RecentUserBuffer`、`ChatOutboundAdapter`、`ChatAgentsMdSyncer` 统一同步易变 Prompt 至 `<riaRoot>/AGENTS.md`、8+1+1 工具面、纯静态 `prompt.ts`、`ChatSessionController` —— `standard` preset + 初始 `read-only` 沙箱） | 新增套件 `29`、`30` 全绿 |
| **Wave 3D** | `lib/channels/`（`path-guard.ts`、`ChannelOutboundQueue`、`WechatClawAdapter`、`QqBotAdapter`、`ChannelManager` + 按需 `ria_channel_send`，零微信文件传输助手） | 新增套件 `31`、`32` 全绿 |
| **Wave 3E** | `lib/control-http.ts`、`lib/bootstrap.ts`（含 Supervisor 动态跟随 Chat 当前模型配置）、`lib/index.ts`、`cordis.patch.yml`、`package.json`、`locale/*.json`、`icon.svg` | 新增套件 `33` 全绿 |
| **Wave 3F** | 扩展 `scripts/joint-dsh-test.mjs` 真宿主插件装配 + Chat/Inspector/Supervisor 跟随模型联调冒烟 + L2 DST 50 种子复测 + 同步 `docs/rewrite-roadmap.md` | `npm test` **33/33** + DST 50/50 + `npm run test:joint` 全绿 |

---

## 7. 阶段 3 自动化测试矩阵（`test/core/28..33` + 真宿主联调）

全部测试保持 **100% 确定性、零真实网络、零业务定时器、使用独立临时 `riaRoot`**：

| 套件文件 | 核心覆盖与关键断言 |
|---|---|
| `test/core/28-inspector-session-review.test.mjs` | 1. 6 个重命名工具（`ria_inspector_list_sessions / session_summary / turn_outline / read_turns / diagnose / search_events`）完整功能与参数 fail-loudly 校验；<br>2. Live 会话优先走 `snapshotEvents()` 零磁盘读，冷会话走 `sessionPersistence.stat(revision)` LRU 缓存 + `open('read')`；<br>3. 中间截断 `*Truncated`、`<system-reminder>` 噪音剥离与 `include_user_noise: true` 还原、密钥脱敏、`compact: true` 骨架模式、6 类诊断聚类与 5 作用域搜索；<br>4. 名称与 `ria_session_review_*` 完全隔离，且与 `ria_inspector_storage_read` 无缝协同。 |
| `test/core/29-recent-user-buffer-and-prestep.test.mjs` | 1. 10 条 / 12,000 字符环形截断与按 1-based `seq` 去重；<br>2. 启动期 `ensureHydrated()` 仅读日志一次，运行期 0 次读日志，Chat 重建时复位；<br>3. `rpcId` 区分 `web / board / wechat / qq / sys / schedule / [SCHEDULE CHANGE] / [RIA_PLAN_SCHEDULE] / [RIA_REFLECTION]`；<br>4. 同 `turn` 多 Step 空消息调用下 `isHumanTurn`、`activeTurnWakePlanIds`、`activeTurnWakeTicketIds` 单调保持；<br>5. `turn/end` 精确清零并调 `core.clearTurnScopedSets()`（不影响业务执行者 `deliveredRefKeys`）；<br>6. `[RIA_REFLECTION]` 在 `agent/pre-step` 直接拦截调 `runReflection()`，空消息步用 `agent.wake()` 续推队列。 |
| `test/core/30-chat-tools-and-outbound.test.mjs` | 1. Chat 会话创建使用 `agentPreset: 'standard'` 且写入初始 `sandbox/mode: 'read-only'`（不传 `source: 'ria'`）并 `flush`；<br>2. 8 核心 + 1 `ria_chat_session` + 1 `ria_host_query`（+ 可选 `ria_channel_send`）工具完整注册，且继承工具 restriction 仅保留 `read_image`（`read / glob / grep` 均不可见，`ria_*` 工具不受影响，恢复时重新应用；自定义 preset 缺失 `read_image` 时收敛为空集 fail-closed，抛错被记录且不阻断创建）；<br>3. `ChatOutboundAdapter` 精确登记 `outboundWakePlans / outboundWakeTickets`（500 条 FIFO 上界）、关联活跃/暂停计划时附带实时全文与工单简表、长回复截断并附查询指针；<br>4. `ChatAgentsMdSyncer` 与纯静态 `buildChatSystemPrompt`：验证 `buildChatSystemPrompt()` 跨设置与记忆变化输出完全一致（100% 静态保活 KV-cache）；验证 `<riaRoot>/AGENTS.md`（大写文件名）在说话风格 `settings.style`（含 4 档预设与 300 字截断）、安全/协作开关变更、以及 `upsert / merge / approve_draft / retire / important` 与 `WorkspaceProfileSyncer / ReflectionResultApplier` 提交后自动同步，仅包含 `active` 记忆（重要优先 + 项目仅目录索引 + `pending_review` 仅计数提示 + `</system-reminder>` 转义 + ≤ 48 KiB 预算 + 内容未变不重写 `mtime`）；<br>5. `submitHumanMessage` 忙时 `steer`、失败以同 `requestId` 回退 `queue`。 |
| `test/core/31-channels-security-and-queue.test.mjs` | 1. `path-guard.ts` 完整黑名单矩阵：拦截 `.env* / *.pem / *.key / id_rsa* / .ssh/** / credentials* / state.sqlite*`、目录、超 20 MiB、非白名单扩展名以及**指向敏感文件的符号链接**，拒绝写 `audit.jsonl`；<br>2. `ChannelOutboundQueue` 背压合并（在途阻塞时多条普通通知自动合并，零定时器）、超 `maxChars` 分段、高优 `ask_human` 卡片不合并且插队优先、队列 50 条有界。 |
| `test/core/32-channels-adapters-e2e.test.mjs` | 1. `WechatClawAdapter`：AES-128-ECB 加解密往返、QR 扫码长轮询与 `0o600` 凭据落盘、同批多图+文本聚合、`message_id` 去重、连续 3 次 `< 1s` 快失败触发熔断（零空转、零 `setTimeout`）及 `reconnect()` 恢复；<br>2. `QqBotAdapter`：AES-256-GCM 扫码绑定、`pollLogin` 单次校验、mock WS 事件入站与去重；<br>3. `ChannelManager`：手动/全局暂停、以及 `LiveDecisionSlot` 遇原生 `'unavailable'` 后卡片推至微信 Claw / QQ 并经手机回复走 Chat → `ria_chat_respond` 完成 CAS 放行；<br>4. 明确验证全仓无 `wxweb` / 微信文件传输助手残留。 |
| `test/core/33-bootstrap-plugin-e2e.test.mjs` | 1. `apply(fakeCordisCtx, { stateDir })` 端到端装配：先同步 `<riaRoot>/AGENTS.md` 再建 `standard + read-only` Chat 会话并挂工具/继承工具 restriction、执行 `reconcileOnBoot()`、`ria_chat_memory` 修改记忆或 `PATCH /settings` 修改说话风格/策略开关后 `<riaRoot>/AGENTS.md` 即时刷新、Supervisor `DshJudgeLlmClient` 动态读取 Chat 会话当前模型（含 Chat 切模型后下一次 Judge 立即跟随、冷会话回退投影、空白会话兜底）；<br>2. 摸底 / 反思 Inspector 触发 `onInspectorCreated`：正常模式挂 7 个工具（6 个 `ria_inspector_*` + `ria_inspector_storage_read`），`degraded_transcript` 仅挂 3 个回退工具并设 `allowInheritedTools: []`；<br>3. 精简无头 HTTP API（`/meta`、只读 `/chat/session`、`/chat/ensure`、`/settings` 含 CSRF 校验 + 安全开关写 `audit.jsonl` + `syncReflectionSchedule`、`/reflection/run`、`/channels/*`）；<br>4. `role: 'relay'` 启动隔离验证与反序 `dispose()` 零泄漏、二次 `apply` 无冲突。 |

**真宿主联调扩展（`scripts/joint-dsh-test.mjs`）**：
- 追加 **Scenario 4（真实 DSH `0.4.0-rc.1` 插件装配冒烟）**：调用 `apply(realHostCtx, { stateDir })`，验证自动创建的 Chat 会话具备 `agentPreset === 'standard'` 与 `sandboxMode === 'read-only'`、继承工具 restriction 仅保留 `read_image`（`read / glob / grep` 不可见）、`<riaRoot>/AGENTS.md` 随记忆写入同步更新并被真实 DSH `@deepseek-ai/dsh-agent-instructions` 自动加载进 Chat 回合上下文、挂载全部 `ria_*` 工具、`resolveChatModelRoute` 读到 Chat 实时模型、`GET /plugins/dsh-ria/api/meta` 返回 200、且卸载后干净退出无残留句柄。

---

## 8. 阶段 3 最终验收标准

1. **严格类型与构建**：`npm run typecheck`（0 错误）与 `npm run build` 洁净通过，无手改 `dist/`；
2. **静态红线 100% 通过**：`test/core/01-static-guards.test.mjs` 全绿（全 `lib/` 零 `setTimeout / setInterval / setImmediate`、零类型逃逸、零 `sessionController.selectModel`、零循环依赖、严格单向层级隔离）；
3. **全量核心测试通过**：`npm test` **33/33** 套件全绿；
4. **压测与真宿主联调通过**：`DST_SEEDS=$(seq -s, 1 50) node test/core/19-deterministic-simulation-dst.test.mjs` **50/50 PASS** 且 `npm run test:joint` **PASS**；
5. **边界与术语合规**：根目录 [DESIGN.md](../DESIGN.md) 零改动；全仓新增代码与文档统一使用「工单」（零「票」）；工作区既有未跟踪文件不受影响。
