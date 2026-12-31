# 第二步实施方案：核心控制面完善、真实 DSH 宿主驱动与 LLM Judge 接入

> **文档性质**：临时实施与测试规范（第 2 步完成后随 [rewrite-roadmap.md](rewrite-roadmap.md) 统筹推进并在全量重构稳定后移除）。
> **前置基线**：`exp` 分支 Step 1 核心底座已收口至 `270c0bb`（`npm test` 19/19 通过，含 175 格 L1 状态-事件矩阵与 9 组固化 L2 DST 回归种子）。
> **权威依据**：[DESIGN.md](../DESIGN.md)（严禁修改）· [AGENTS.md](../AGENTS.md) · [architecture.md](architecture.md) · [executor-driver.md](core/executor-driver.md) · [supervisor-control.md](core/supervisor-control.md) · [ticket-executor-sm.md](core/ticket-executor-sm.md) · [memory-and-inspector.md](peripheral/memory-and-inspector.md) · [chat-and-tools.md](peripheral/chat-and-tools.md)

---

## 1. 第二步范围与工程红线

本步在 **不破坏 Step 1 任何现有 API 与 19 套核心测试** 的前提下，把 Step 1 已验证的抽象内核接入真实 **DSH `0.4.0-rc.1` 宿主** 与 **无会话 LLM 裁决层**，并补齐 Supervisor 业务协调器与 Inspector 只读摸底/定期反思闭环，使整套 `Supervisor + DshSessionDriver` 具备完整端到端可运行能力。

- **本步包含**：
  1. `lib/storage/` 最小必要只读/控制面导出补充 + `lib/supervisor/runtime/workspace-syncer.ts` 完整闭环补全；
  2. `lib/executor/dsh/`：真实本机 `DshSessionDriver('dsh')`、`DshHostSchedulePort` 与结构化 `DshHostContext`；
  3. `lib/supervisor/judge/`：无会话 `DshJudgeLlmClient` + `LlmJudgePort`（5 方法）+ 分层 Gate（0-LLM 硬规则快门禁 + 二元语义 Gate）+ 严格只读 `Resolve` 预解析（覆盖 8 核心 + 1 会话运维写工具）；
  4. `lib/supervisor/runtime/` 领域协调器：`ScopeCoordinator`、`PlanCoordinator`（含 `PlanSchedulePreStepHandler`）、`SessionOpsCoordinator`、`CognitionCoordinator`、`ReconManager`、`SupervisorQueryService` 与统一门面 `SupervisorService`；
  5. `lib/supervisor/inspector/`：`onboard` / `audit` 模板、Inspector 专属只读工具、`ReflectionResultApplier` 与 `ReflectionScheduler`；
  6. **L4 驱动契约一致性套件（`Driver Conformance Suite`）** + `FakeDshHost` + 7 套 Step 2 集成测试。
- **本步不包含（留待后续阶段）**：`lib/chat/`（Chat 工具注册、`RecentUserBuffer`）、`lib/board/`（Web 看板与设置页）、`lib/channels/`（微信/QQ）、`lib/executor/acp/`（外部 ACP 进程）、`lib/executor/remote-dsh/` 与 `lib/bootstrap.ts` 完整插件装配。

### 1.1 工程红线（含 Step 2 避坑铁律）

1. **严格 TypeScript**：`tsconfig.json` `"strict": true` + `"noUncheckedIndexedAccess": true` + `"erasableSyntaxOnly": true`；禁止 `@ts-nocheck` / `@ts-ignore` / `@ts-expect-error` / `as any`；`dist/` 禁止手改；`npm run typecheck` 必须 **0 错误**。
2. **零业务定时器**：`lib/` 与 `test/` 严禁 `setTimeout` / `setInterval` / `setImmediate`；所有异步等待使用确定性 Promise 屏障、`AbortSignal` 与 `ManualClock`。
3. **静态单向依赖（对照 `test/core/01-static-guards.test.mjs` 防返工）**：
   - `lib/storage/`：仅允许 `node:*` 与 `storage/*`；
   - `lib/executor/dsh/` 属于 `lib/executor/`：**仅允许 `node:*` 与 `executor/*`，严禁导入 `storage/`、`supervisor/`（含 `import type`！）或未安装进本仓 `node_modules` 的 `@deepseek-ai/dsh-*` 子包**。统一在 `lib/executor/dsh/host-types.ts` 定义结构化接口 `DshHostContext`（运行时可零转型接收 Cordis `ctx`，测试中接收 `FakeDshHost`），`DshHostSchedulePort` 亦仅使用本层结构化类型并保持与 `HostSchedulePort` 结构兼容；
   - **`lib/supervisor/judge/` 严禁导入 `lib/supervisor/runtime/` 或 `lib/storage/sqlite/`**（`01-static-guards.test.mjs` 强制检查！）。需要共用的纯兼容校验（`executorCompatibilityIssue` / `executorImageIssue`）**必须从 `lib/supervisor/runtime/executor-compat.ts` 下沉至 `lib/supervisor/judge/compat.ts`**（`runtime/` 再从该处导入并重导出），严禁 `judge/` 反向引用 `runtime/`；
   - 全部 `resolve*` 只读展开函数参数类型强制声明为 **`ReadonlyRiaStorage`**，在编译期彻底锁死 Resolve 对库 0 写入。
4. **DSH 宿主禁区**：严禁调用 `sessionController.selectModel()`（会覆写用户全局默认模型）；切模型必须走 `ctx.llm.resolveCallConfig → agent.model.select → ctx.sessions.flush(agent.session)`。
5. **术语一致**：全库代码、注释、错误文案与测试描述统一使用「工单」，严禁「票」。

---

## 2. Step 1 底座最小必要增强（前置补丁）

### 2.1 `lib/storage/` 补充导出

| 文件 | 补充内容与要求 |
|---|---|
| `lib/storage/storage.ts` | 在 `ReadonlyRiaStorage` 与 `RiaStorage` 增补：<br>· `listTicketEvents(ticketId: string): TicketEvent[]`（调用 `this.tickets.eventsFor(ticketId)`）<br>· `allTicketEvents(): TicketEvent[]`（调用 `this.tickets.allEvents()`）<br>· `listCognitionEvents(cognitionId: string): CognitionEvent[]`（调用 `this.cognitions.eventsFor(cognitionId)`）<br>· `allCognitionEvents(): CognitionEvent[]`（调用 `this.cognitions.allEvents()`）<br>· `getReflectionRun(runId: string): ReflectionRun | null`（在 `ControlRepo` 补 `getReflectionRun(runId)`）<br>· `insertWorkspace(workspace: Workspace): void`（同步事务内按 `normalizeCwd(workspace.driverId, workspace.cwd)` 落盘） |
| `lib/storage/supervisor-storage.ts` | 在 `SupervisorStorage` Pick 联合与 `createSupervisorStorage` 转发对象中补齐：`getWorkspace`、`insertWorkspace`、`getTopic`、`listTopics`、`insertPlan`、`updatePlan`、`deletePlan`、`setPlanStatus`、`commitCognitionBatch`、`updateExecutorTags`、`putReflectionRun`、`getReflectionRun`、`listReflectionRuns`、`listPendingDispatches`、`listContinuedQuestions`、`listTicketEvents`、`allTicketEvents`、`listCognitionEvents`、`allCognitionEvents`、`listOpenTickets`、`listRunningTickets`、`verifyLogProjections`，使 `SupervisorStorage` 成为 `ReadonlyRiaStorage` 的严格超集。<br>（`commitCognitionBatch`、`insertPlan`、`updatePlan`、`deletePlan`、`setPlanStatus` 保持同步事务；`commitTicketBatch` 等仍走 `runWrite` 发布已提交领域事件。） |
| `lib/supervisor/judge/compat.ts` | 从 `lib/supervisor/runtime/executor-compat.ts` 下沉 `executorImageIssue` 与 `executorCompatibilityIssue` 至 `lib/supervisor/judge/compat.ts`，并由 `lib/supervisor/runtime/executor-compat.ts` 重导出（`lib/storage/` 严禁导入 `lib/executor/`、`lib/supervisor/judge/` 严禁导入 `lib/supervisor/runtime/`，此举保证 `01-static-guards.test.mjs` 100% 绿灯）。 |
| `lib/supervisor/ports.ts` | 对 `HostSchedulePort` 做最小向后兼容扩展：`HostScheduleEditRequest.patch` 增补可选 `timing?: unknown`、`prompt?: string`（供 `PlanCoordinator` 改时/改词）；`HostSchedulePort` 增补可选 `list?(): Promise<HostScheduleView[]>`（供 `ReflectionScheduler` 跨重启幂等查重）。 |
| `lib/supervisor/runtime/core-runtime.ts` & `ticket-dispatcher.ts` & `ticket-steer-controller.ts` | 1. `CoreRuntime` 向 `WorkspaceProfileSyncer` 传入 `{ chat: options.chat, clock: this.clock, tasks: this.tasks }`；<br>2. `CoreRuntime` 新增 `addTicketSettledListener(fn: (ticket: Ticket) => Promise<void> \| void): () => void`（按 `planTrigger → workspaceSyncer → extraListeners → inspectorLifecycle` 顺序执行，供 `ReflectionResultApplier` 无侵入挂接）并暴露 `readonly runtimeStorage: SupervisorStorage`；<br>3. **`context_assist` 单一占位权协调（防自相残杀）**：`CoreRuntime` 暴露 `tryReserveContextAssist(ticketId) / releaseContextAssist(ticketId)` 操作 `engine.state.usedContextAssistTicketIds`，且 `SteerTicketOptions` 增补可选 `reservationHeld?: boolean`（为 `true` 时 `TicketSteerController` 跳过重复 `usedContextAssistTicketIds.has` 拒判，投递失败仍释放占位），杜绝 Gate 提前占位导致 `steerTicket` 误返 `already_used`；<br>4. **Inspector 隔离防串派**：`TicketDispatcher.tryAutoDispatch` 对 `ticket.inspector === true && ticket.preferredExecutorId === null` 直接走 `{ kind: 'create', driverId: ticket.driverId }` 建一次性只读会话（绝不占用用户业务执行者），且新建 Inspector 执行者落库 **`mode: 'observe'`**（严禁写 `'dispatch'`，防止业务单被 Phase B 误派进临时 Inspector 会话）。 |

### 2.2 `lib/supervisor/runtime/workspace-syncer.ts` 完整闭环补全

Step 1 的 `WorkspaceProfileSyncer` 仅更新了 `workspaces` 行。Step 2 须按 [memory-and-inspector.md §2](peripheral/memory-and-inspector.md) 与 [案例 01 §4.1](cases/01-takeover-workspaces.md) 补全 `done` 分支，同时**保持 `new WorkspaceProfileSyncer(storage)` 单参构造器与同步返回 `Workspace | null` 签名，100% 向后兼容 Step 1 测试 11**：

1. 构造器签名：`constructor(storage: SupervisorStorage, deps?: { chat?: ChatOutboundPort; clock?: ClockPort; tasks?: TaskTracker })`。
2. **防反思单误绑护栏**：入口先校验 `ticket.ticketId` 不属于 `storage.listReflectionRuns()` 中的反思单，避免 `audit` 工单抢占 `workspace.activeProfileTicketId`。
3. 当 `ticket.status === 'done'` 且 `next.activeProfileTicketId === ticket.ticketId` 时：
   - **解析结构化摸底结论**（兼容 JSON 块 `{ overview?, onboardedHead?, sessionTags?: Record<string, string[]>, cognitions?: Array<{ kind: 'fact' | 'rule', title, body }> }` 与纯文本回退）：
     - 若有 `onboardedHead`，写入 `next.onboardedHead`；`next.overview` 取结构化 `overview` 或回退 `latestReply / resolution.summary`；`next.onboardedAt = at`；
     - 在**单次同步 `storage.transaction()`** 内：
       - 对 `sessionTags` 中的每个 `executorId`：仅当执行者存在、属于本工作区且 **`mode !== 'unfollowed'`** 时，收集为 `executorTagUpdates` 更新 **`tags` 与 `profiledAt = at`**（**严禁写入或覆盖 `posTags / negTags`**）；
       - 对 `cognitions[]` 中的每条新事实/规范：按同 `scope = 'project:' + workspace.workspaceId` 既有 `active` 条目做标题去重后，经 `commitCognitionBatch` 写入 `cognition.created`（`source: 'inspector_onboard'`, `sourceRef: ticket.ticketId`, `status: 'active'`, `important: false`, `reason: '工作区摸底沉淀'`）——**严禁覆盖 `source === 'user'` 条目、严禁设置或修改 `important`**；
     - 清空 `next.activeProfileTicketId = null` 并落盘 `updateWorkspace(next)`（因 `activeProfileTicketId` 已清空，幂等重复调用天然 no-op）。
   - **异步简报发送（事务外）**：事务提交后，若该工作区当前仍存在至少 1 个 `mode !== 'unfollowed'` 且 `!archived` 的执行者，触发 `deps?.chat?.notifySystemAlert` 向 Chat 推送「接管摸底简报」（含工作区名、`overview` 与各纳管会话 `tags`），并通过 `deps?.tasks?.track(...)` 挂入 `CoreRuntime.drain()` 确定性收口；若已全部取关则静默落盘不发简报。

---

## 3. 模块一：`lib/executor/dsh/`（本机 DSH `0.4.0-rc.1` 真实纯传输驱动）

### 3.1 文件清单

| 文件 | 核心职责 |
|---|---|
| `lib/executor/dsh/host-types.ts` | 严格结构化定义 `DshHostContext` 及 DSH `0.4.0-rc.1` 宿主服务/事件类型（零外部 `@deepseek-ai/dsh-*` 包导入），确保离线 `tsc --strict` 0 错误且 `FakeDshHost` 与真实 Cordis `ctx` 完全同构。 |
| `lib/executor/dsh/dsh-driver.ts` | `DshSessionDriver implements ExecutorDriver`（`kind = 'dsh'`, `driverId = 'dsh'`），完整封装 5 道事件闭环、交互瀑布流、附件适配、`ifBusyOnly` 注入与异常清理、`updateSession / compact / archive` 与冷会话只读查询。 |
| `lib/executor/dsh/schedule-port.ts` | `DshHostSchedulePort`（零 `supervisor/storage` 导入，结构上 100% 满足 `HostSchedulePort`），封装 `ctx.schedule`（`create / view / list / edit / delete`）及一次性/周期 `ScheduleTiming` 转换与错误归一化。 |
| `lib/executor/dsh/index.ts` | 导出 `DshSessionDriver`、`DshHostSchedulePort` 与 `DshHostContext` 相关类型。 |

### 3.2 `DshSessionDriver` 对接 DSH `0.4.0-rc.1` 精确实现细则

#### A. 能力声明与只读目录
- `capabilities = { supportsMidTurnSteer: true, supportsImages: true, supportsReadOnlyInspector: true }`。
- **必传有效 `AbortSignal`**：DSH `sessionController.list / state / events / prompt / projections` 均无条件调用 `signal.throwIfAborted()`，任何调用都必须显式传入 `new AbortController().signal`（或调用方 `signal`），绝不可省略。
- `listSessions()`：优先调 `ctx.sessionQuery.listSessions()`（或 `sessionController.list({}, signal)`），结合 `ctx.workspaceRegistry.archivedSessionIds`、`ctx.sessions.get(id)` 与冷会话 `ctx.sessionProjections?.getProjectionsFromCache(header)` / `sessionQuery.readTitle()` 构建 `SessionSnapshot[]`（在线会话 `sandboxMode` 读自 `ctx.sandboxPolicy?.overrideOf(session) ?? ctx.sandboxPolicy?.defaultMode`、`permissionPreset` 读自 `ctx.permissionPresets?.current(session)`；冷会话读缓存投影或 `observeSession`），过滤 `origin === 'subagent'`（子代理不作为顶级执行者）。
- `listModels()`：调用 `ctx.modelController.catalog()`（或逐 provider 调 `ctx.llm.listProviders() + ctx.llm.listModels(provider)`），展开为 `Array<{ provider, model, label?, reasoningEfforts? }>`。
- `listPresets()`：优先调用 `ctx.agentPresets?.remoteExportList()`（返回 `{ presets: AgentPresetRow[] }` 且**唯一携带 `isDefault`**；无该方法时回退 `ctx.agentPresets?.list()`），**过滤 `preset.broken !== undefined` 项**，映射为 `{ id, name, description, isDefault }`。

#### B. `create(spec)` 与 `inspector: true` 隔离
1. 调用 `ctx.sessionController.create({ cwd, ...(spec.preset ? { agentPreset: spec.preset } : {}) })`（不传 `sessionId`、不传 `workspaceId`）；`spec.inspector === true` 时 `cwd` 固定为 `<riaRoot>/inspectors` 并先创建该目录；
2. 非 Inspector 先 `ctx.workspaceRegistry?.resolveByPath?.(cwd)` 查找已有工作区；未命中时 `workspaceRegistry.create(cwd, spec.workspaceTitle ?? basename(cwd))` 创建（`workspaceTitle` 由 Supervisor 从 Ria Workspace 名称透传，缺省回退目录 basename），再 `attachSession(sessionId)`；已存在则直接 attach，不重复创建。Inspector 通过 `workspaceRegistry.create(<riaRoot>/inspectors, 'Ria Inspectors')` 创建/复用专属工作区并 `attachSession(sessionId)`（不挂到目标业务工作区）。attach 失败或找不到 Workspace 时写 `workspace.attach_failed` 审计（含 `sessionId / cwd / workspaceId / reason / error`），不阻断执行者创建；
3. `const { agent } = await ctx.sessionController.resolveAgent(sessionId)`（失败抛错）；
4. 若 `spec.title` 非空，调 `await ctx.sessionController.rename({ sessionId, title: spec.title })`；
5. 若 `spec.model?.provider && spec.model?.model`：先 `const resolved = await ctx.llm.resolveCallConfig({ provider, model, reasoningEffort })`，再调 `agent.model.select(resolved)` + `await ctx.sessions.flush(agent.session)`（**严禁调 `sessionController.selectModel()`**）；
6. 目标沙箱：`targetMode = spec.inspector ? 'read-only' : spec.sandboxMode`；若非空且 `ctx.sandboxPolicy?.overrideOf(agent.session) !== targetMode`，追加 `agent.session.append('sandbox/mode', { mode: targetMode })`（**严禁传 `source: 'ria'`**：DSH `0.4.0-rc.1` 的 `sandbox/mode` 仅允许省略 `source` 或 `'delegation'`）+ `await ctx.sessions.flush(agent.session)`；
7. 若 `spec.inspector === true`：
   - 记入内部 `inspectorSessionIds: Set<string>`；
   - 调可选钩子 `options.onInspectorCreated?.(agent, spec)`（供装配层在 `agent.ctx.tools` 按模式挂载：非降级 `ria_inspector_storage_read` + 6 个 `ria_inspector_*` 会话复盘工具；降级仅 `ria_session_list / ria_session_events / ria_inspector_storage_read`，钩子返回 `{ allowInheritedTools: [] }` 以彻底屏蔽本机 `read / glob / grep`）；
   - 执行 `agent.ctx.tools.restrict({ allow: inheritedAllow ?? ['read', 'glob', 'grep'] })`（DSH `ToolRestriction` 仅裁剪继承工具、绝不屏蔽 `agent.ctx` 自身注册的 Inspector 专属工具）；
   - 调 `ctx.approval?.setPolicy(agent, 'never')`（双重防线，与 `LiveDecisionSlot` 硬拒绝互补）。

#### C. `dispatch` / `forward` / `steer` 与附件适配
- **跨重启无状态 `rpcId` 编解码（防 `replaySince` 丢失 `origin`）**：`dispatch / steer / forward` 构造 `UserMessage` 时统一设 `id: messageId` **且** 在 `source.rpcId` 编码稳定前缀——`ria:dispatch:<messageId>`、`ria:steer:<messageId>`、`ria:forward:<messageId>`；在 `session/event`、`replaySince`、`probe().pendingInputIds` 与 `cancel({ removeMessageIds })` 读取或匹配时统一解码还原为 `(origin, messageId)`（无此前缀的 `user/message` 恒归 `'human'`）；同时维护 `injectedContextAssistIds: Map<string, string>`（`messageId → executorId`）专用于异常 `turn/end` 同步 `inbox.remove`。由此即使进程崩溃重启，`replaySince` 仍 100% 确定性还原 `ria_dispatch / ria_steer / ria_forward / human`。
- **附件适配**（`buildMessageContent(text, attachments)`）：
  - 若无附件，返回 `[{ type: 'text', text }]`；
  - 对每个附件读取 Master 本地文件 `readFileSync(att.path)`：
    - `att.mime.startsWith('image/')`：调 `await ctx.attachments.saveImage({ mediaType: att.mime, data: bytes, name: att.name })` 生成 `{ type: 'image', attachment: ref }`；
    - 其余文件：调 `await ctx.attachments.saveFile({ data: bytes, name: att.name })` 生成 `{ type: 'file', attachment: ref }`（若底层不支持 `saveFile`，优雅回退在文本附带路径提示）。
- **`dispatch(executorId, payload)`**：
  - `resolveAgent(executorId)` → `baseSeq = Number(agent.session.seq)`；
  - 构造 `UserMessage`（`id: payload.messageId`, `source: { kind: 'user', rpcId: 'ria:dispatch:' + payload.messageId }`, `content`）→ 调 `agent.followup(msg)`（`queue` 模式，不打断正在跑的人类回合）；
  - 返回 `{ messageId: payload.messageId, baseSeq }`。
- **`forward(executorId, rawContent, opts)`**：
  - `messageId = opts?.requestId ?? nextId('F')`；
  - 构造 `UserMessage`（`id: messageId`, `source: { kind: 'user', rpcId: 'ria:forward:' + messageId }`, `content`）→ 调 `agent.steer(msg)`（DSH 原生 `steer` 空闲开回合、忙时最近 step 边界吸收），返回 `{ messageId }`。
- **`steer(executorId, message, meta)`**：
  - **分支 1：`meta.ifBusyOnly === true`**（`context_assist` 与 `LiveDecisionSlot.onRejectNote` 共用）：
    - 查 `const agent = ctx.agents.get(executorId)`（绝不冷唤醒）；
    - 校验 `agent !== undefined && agent.status === 'running' && ctx.agents.turnBoundaryOf(agent.session).openTurnStartSeq !== null`；不满足直接返回 `{ delivered: false, reason: 'not_in_open_turn' }`；
    - 登记 `injectedContextAssistIds.set(meta.messageId, executorId)`；
    - 构造 `UserMessage`（`id: meta.messageId`, `source: { kind: 'user', rpcId: 'ria:steer:' + meta.messageId }`）调 `agent.inject(msg)`（`wakeup: false`），返回 `{ delivered: true }`。
  - **分支 2：普通 `steer`**：
    - `resolveAgent(executorId)`；
    - 构造 `UserMessage`（`id: meta.messageId`, `source: { kind: 'user', rpcId: 'ria:steer:' + meta.messageId }`）；若 `meta.afterMessageId` 仍在 `agent.inbox.nextTurn` 中（按 `msg.id` 与解码后 `rpcId` 匹配，前序消息尚未领取），调 `agent.followup(msg)`（`queue` 排在其后，不打断前序人类回合）；否则调 `agent.steer(msg)`；返回 `{ delivered: true }`。
- **`ifBusyOnly` 异常 `turn/end` 防泄漏**：
  - 在 `session/event('turn/end')`（当 `reason.kind ∈ {'aborted', 'error', 'blocked', 'interrupted', 'forked'}`）及 `agent/status('idle')` 同步回调中，遍历属于该 `session.id` 的 `injectedContextAssistIds`：若仍在 `agent.inbox.nextStep` 或 `agent.inbox.nextTurn` 中，**同步调 `agent.inbox.remove(messageId)`**，删除追踪项，**绝不伪造 `seq` 发 `input_discarded`**，仅调用可选 `onAudit?.({ event: 'context_assist.discarded_on_turn_end', executorId, messageId })`。

#### D. `cancel` / `archive` / `updateSession` / `compact`
- **`cancel(executorId, opts)`**（严格非阻塞）：
  - `agent = ctx.agents.get(executorId)`；
  - 遍历 `opts?.removeMessageIds ?? []`：扫描 `agent?.inbox.nextTurn` / `nextStep` 按 `msg.id` 或解码后 `rpcId` 定位待移除消息并调 `agent.inbox.remove(msg.id)`（返回 `true` 即记录原始 `id` 进 `removedMessageIds`）；
  - 遍历 `opts?.stopBackgroundIds ?? []`：优先尝试 `ctx.jobs?.kill(id, executorId, 'ria cancel')`，再尝试 `ctx.subagents?.interrupt(id, { kind: 'user' })`（吞掉 absent/unauthorized）；
  - 若 `opts?.abortTurn !== false && agent?.status === 'running'`：`agent.cancel({ kind: 'user' }, { keepInbox: true })`（**必须传 `keepInbox: true`**）；
  - 立即返回 `{ signalSent, removedMessageIds }`。
- **`archive(executorId, opts)`**：调用 `ctx.workspaceRegistry?.archiveSession(executorId)`（DSH 侧 `permanent` 参数忽略不物理删用户会话；`workspace/session-archived` 事件将自然发射 `meta_changed(archived=true)`）。
- **`updateSession(executorId, patch)`**（绝不改 `preset`）：
  - `patch.title`：`await ctx.sessionController.rename({ sessionId: executorId, title: patch.title })`；
  - `patch.model`：`resolveAgent` → `ctx.llm.resolveCallConfig(...)` → `agent.model.select(resolved)` → `await ctx.sessions.flush(agent.session)`（严禁 `sessionController.selectModel`）；
  - `patch.permission`：`resolveAgent` → `ctx.permissionPresets.set(agent.session, patch.permission)` → `await ctx.sessions.flush(agent.session)`（若同时传 `patch.sandboxMode`，先应用 `permission` 再追加 `sandbox/mode` 覆盖）；
  - `patch.sandboxMode`：`resolveAgent` → `agent.session.append('sandbox/mode', { mode: patch.sandboxMode })` → `await ctx.sessions.flush(agent.session)`。
- **`compact(executorId)`**：`resolveAgent(executorId)` → 检查 `agent.model.current() ?? agent.options` 与 `session.requestHeader().config`；若 routed header 陈旧，在 `agent.status === 'idle'` 且 `whenIdle` 可用时以内部 `source.kind='ria-compact-refresh'` 的极小 follow-up 回合刷新 header（严格 `await whenIdle`，零定时器；该回合在 `TurnCache` 标记 `internalRefresh`，命中 `turn/end` 时不发射 `turn_end`，避免进入 post-hoc 或向 Chat 回传垃圾回复）→ 通过根可选服务 `ctx.commands.execute(agent, '/compact', [], signal)` 执行官方 `/compact`；返回 `undefined` 视为命令未注册、`result.kind === 'error'` 视为失败并抛错，不再直接访问根平面 `ctx.compaction`，也不在 profile 顶层重新启用 `compaction-basic / command-compact`。

#### E. 5 道无遗漏事件捕获与归一化
1. **`session/event` 监听**（按 `session.id` 维护 `inboxMirror: { 'next-turn': Array<{ id: string; rpcId?: string }>; 'next-step': Array<{ id: string; rpcId?: string }> }` 与本回合 `turnAssistantTexts` / `turnDeliverables`）：
   - `user/message`：
     - **先判压缩替换事件**：DSH `0.4.0-rc.1` 中所有 `user/message` 均带 `surfaceOp: 'append' | { op: 'replace', startSeq, endSeq }`，**必须判定 `(event.surfaceOp !== undefined && event.surfaceOp !== 'append') || event.data.source?.kind === 'compact-checkpoint'`** → **`origin = 'internal'`**（严禁判 `event.surfaceOp !== undefined`，否则会误吞全部人类/Ria 消息！）；
     - 再按 `source.kind`：`'user-question-reply'` → `'continued_reply'`（`callId = source.callId`）；`'tool-jobs' | 'subagent-settled' | 'schedule' | 'runtime-context'`（及一切非 `'user' | 'retry'`）→ `'internal'`；
     - `'user' | 'retry'`：优先按 `ria:dispatch: / ria:steer: / ria:forward:` 解码 `source.rpcId` 得到 `(origin, messageId)`（未命中前缀则回退 `'human'` 与 `event.data.id`）；提取文本块拼接为 `text`，发 `{ seq, type: 'input_committed', executorId, origin, messageId, text, callId?, at }`。
   - `agent/inbox/spliced`：DSH 载荷为 `{ target, start, removedCount?, inserted, outcome? }`（不含 `removedIds`）。按数组语义对 `inboxMirror[target]` 执行 `const removed = mirror.splice(start, removedCount ?? 0, ...insertedEntries)`；**仅当 `outcome === 'canceled' && removed.length > 0`** 时，对每个解码后属于 Ria 派单/`steer` 且未命中 `inserted` 同 ID、且非 `injectedContextAssistIds` 的被删条目，发射 `{ seq, type: 'input_discarded', executorId, messageId, reason: 'inbox_canceled', at }`。
   - `assistant/message` / `deliverables/presented`（`data.files.map(f => f.path)`）：缓存本回合最新助手文本与交付文件路径列表。
   - `turn/end`：按 `TurnEndReasonMap` 映射 `stopReason`（`forked → 'aborted'`，`max-tokens → 'limit'`），读取 `probeActiveBackground(sessionId)` 填入 `activeBackground`，发射 `{ seq, type: 'turn_end', ... }` 并清理本回合缓存。
   - `sandbox/mode` / `permission/preset` / `session/title` / `model/selection` / `workspace-root/change`（DSH `0.4.0-rc.1` 权威目录变更事件；忽略已废弃的 `working-directory/change`）：发射带真实 `seq` 的 `meta_changed`。
2. **`workspace/session-archived`**：发射**无 `seq`** 的 `meta_changed({ executorId, patch: { archived: true }, at })`。
3. **`jobs.events` + `subagent/end` → `background_settled`**：
   - `jobs.events.subscribe({ owners: 'all' })` 收到 `settled`（且 `cause !== 'teardown'`）时，结合刚写入的 `job/settled` 事件 `seq`，在 `queueMicrotask` 后（等 `deliverSettlement()` 完成入队）检查 `agent.status === 'running' || agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0` 判定 `wokeNextTurn`，发 `background_settled({ seq, settledIds: [job.id], summary, wokeNextTurn, at })`；
   - `subagent/end` 同理，在 `queueMicrotask` 后判定 `wokeNextTurn`，发**无 `seq`** 的 `background_settled`。
4. **`agent/status('idle')` / `agent/error`**：若存在未闭合 `openTurnStartSeq !== null` 且未见 `turn/end`，或收到 `agent/error`，发**无 `seq`** 的 `anomaly('idle_without_turn_end' | 'error')`。

#### F. 交互瀑布流桥接（`approval/request` + `user-questions/request`）
1. 两个 `ctx.on(..., { prepend: true })` 均在入口 O(1) 检查 `bridge.isManaged(agent.id)`（或本地镜像集合），非纳管直接 `return next()`。
2. **工具参数实证缓存（供 `assessApprovalRisk` 读取 `detail`）**：DSH `approval/request` 的 `ApprovalRequestEvent` 仅含 `{ agent, toolName, callId?, reason?, displayReason?, signal? }` 不带原始工具参数；驱动层须以 `{ prepend: true }` 监听 `tools/pre-execute`（当 `exec.agent && bridge.isManaged(exec.agent.id)` 时把 `(exec.agent.id, exec.callId) → { name: exec.name, arguments: exec.arguments }` 记入有界缓存，上限 500，随后直接 `return next()`）并在 `tools/result` 释放，桥接 `approval/request` 时按 `callId` 拼入 `ExecutorInteractionRequest.detail`（缺失则显式置 `{ argsUnknown: true }` 供风控按高风险 Fail-closed 处理）。
3. **私有 `bridge.signal` 隔离（保持到下游 waterfall settle）**：构造 `fallbackToNativeUi: ({ signal }) => ...` 时，保存 `req` 原 `signal` 描述符，以 `Object.defineProperty(req, 'signal', { value: signal, configurable: true, writable: true })` 注入 `downstreamAbort.signal`，同步调用 `next()` 并**在整个下游 Promise settle 后才在 `finally` 还原原 `req.signal`**，再归一化返回 `NativeInteractionOutcome`（`dsh-api-remotes` 把共享 `request` 对象异步入队，`api-gateway` 稍后才读取 `request.signal`；若在 `next()` 返回后立即还原，网关会绑定上游 signal，Chat/看板胜出时 `downstreamAbort.abort()` 无法下发 cancel 帧，原生 Web UI 审批/提问弹窗不会消失；保持隔离 signal 同时绝不污染上游 `req.signal`）。
4. **`askTimed` 双路 `ASK_TIMED_OUT` 捕获**：
   - 当 `request.wait?.timed === true`：`timeout = { mode: 'continue_in_background', callId: request.wait.callId }`（**严禁长期空占 `attachWait`**）；
   - 监听原生 `req.signal` abort：若未携带结构化原因，包装为 `{ kind: 'ask_timed_out', callId }`（针对 `timed` 提问）或 `{ kind: 'turn_aborted' }`；
   - 若 `fallbackToNativeUi` 中 `next()` 抛出 `UserQuestionError` 且 `code === 'ASK_TIMED_OUT'`，返回 `{ kind: 'continued', callId }`。
5. **阻塞超时（`request.timeout?.id`）**：`mode: 'fail_closed'`，读取 `watchTimeout` 首帧 `remainingMs`（读完即关闭流）并挂 `hold: () => ctx.userQuestions.holdTimeout(agent, timeoutId)`；`req.signal` 因 `ASK_TIMED_OUT` abort 时传递 `{ kind: 'timeout' }`。
6. **审批结果精确映射与防双发 `reject(note)`**：DSH `ApprovalOutcome` 严格为 `'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'`（注意连字符 `'allowed-once'`！）：`allow_once → 'allowed-once'`、`reject → 'rejected'`、`cancelled / timed_out → 'cancelled'`、`passthrough_to_native → return next()`。`CoreRuntime` 已通过 `LiveDecisionSlotDeps.onRejectNote` 调用 `registry.steer(..., { ifBusyOnly: true })` 向 DSH 注入拒绝附注，因此 `DshSessionDriver` 收到 `{ kind: 'reject' }` 时**直接返回 `'rejected'`**，绝不重复 `inject`（同时确保 `ifBusyOnly` `steer` 已覆写异常 `turn/end` 清理逻辑）。
7. **问答结果规范化、异常映射与迟到补答**：
   - `decision.kind === 'answer'`：若 `decision.answers` 为纯字符串（如 `LiveDecisionSlot` 参考资料静默答复），映射为 `{ answers: request.questions.map(q => ({ id: q.id, selected: [], custom: text })) }`；若为对象则按 `AskUserQuestionAnswer` 结构补齐后返回 `user-questions/request`；
   - `decision.kind === 'passthrough_to_native'`：`return next()`；
   - `decision.kind === 'timed_out' | 'continued'` / `'cancelled'`：抛出结构兼容 DSH `restoreUserQuestionError` 的错误对象（`Object.assign(new Error(...), { name: 'UserQuestionError', code: kind === 'cancelled' ? 'ASK_ABORTED' : 'ASK_TIMED_OUT' })`，零外部包导入即可被 DSH `askTimed / ask` 精确识别！）；
   - **`answerContinuedQuestion(executorId, callId, answers)`**：`resolveAgent(executorId)` → 规范化为 `AskUserQuestionAnswer` → 调用 `const accepted = ctx.userQuestions.answer(agent, callId, normalized)`（返回 `false` 时抛错交由 Supervisor 通知用户该提问已关闭）。

#### G. `probe` / `replaySince` / `readTranscript` / `probeWorkspaceHead` / `DshHostSchedulePort`
- `probe(executorId)`：汇总 `{ status, lastSeq, pendingInputIds（对 inbox.nextTurn + nextStep 经 rpcId 解码还原逻辑 messageId，未命中前缀回退 msg.id）, activeBackground（jobs + active subagents）, continuedQuestions（通过 ctx.sessionProjections.getProjections(session, ['userQuestions']).values.userQuestions?.active 过滤 state === 'continued' 项；冷会话读 getProjectionsFromCache(header, ['userQuestions'])，注意 ctx.userQuestions 无公开 stateOf 方法！） }`。
- `replaySince(executorId, afterSeq)`：读取 `seq > afterSeq` 的持久事件（在线走 `session.snapshotEvents` / 离线走 `sessionQuery.readSession`）并喂入同一归一化器，绝不伪造 `seq`。
- `readTranscript(executorId, opts)`：按 `fromSeq..toSeq` 抽取 `user/message`、`assistant/message` 与关键 `tool/result` 摘要，按 `maxChars` 尾部/中部裁剪返回 `{ text, at }`。
- `probeWorkspaceHead(cwd)`：本机执行 `execFile('git', ['-C', cwd, 'rev-parse', 'HEAD'])`（失败或非 Git 仓返回 `null`）。
- **`DshHostSchedulePort`**：适配 `ctx.schedule`（严格零外部包、零 `supervisor/storage` 导入，结构上满足 `HostSchedulePort`）：
  - `create(req, actorSessionId)`：将一次性 `ScheduleTiming` 转为 `{ kind: 'at', at: new Date(t.at).toISOString() }` / `{ kind: 'after', after_seconds: t.afterSeconds }`，并透传周期 `daily / weekly` timing（供 `ReflectionScheduler`）；`actorSessionId` 为空串时传 `undefined`；
  - `view({ id })`：将 `{ code: 'schedule_not_found' }` 转为 `null`，并将 `lastDelivery.scheduledAt / deliveredAt` ISO 字符串转为 epoch 毫秒（`Date.parse`）；
  - `list()`：调用 `ctx.schedule.catalog()`（或 `list()`）归一化为 `HostScheduleView[]`；
  - `edit(req, actorSessionId)` 与 `delete(id, actorSessionId)`：**DSH `ctx.schedule` 无独立 `.delete()` 方法**，`delete` 统一经 `ctx.schedule.edit({ id, action: 'delete' }, actorSessionId || undefined)` 执行（全程透传有效 `actorSessionId` 避免向 Chat 注入 `[SCHEDULE CHANGE]` 噪音）。

---

## 4. 模块二：`lib/supervisor/judge/`（真实 LLM `JudgePort` + 分层 Gate + 只读 `Resolve`）

> **静态依赖铁律**：`lib/supervisor/judge/*` **严禁导入 `lib/supervisor/runtime/*` 或 `lib/storage/sqlite/*`**（受 `01-static-guards.test.mjs` 硬守卫）。共享的纯执行者兼容函数（`executorCompatibilityIssue / executorImageIssue`）统一放在 `lib/supervisor/judge/compat.ts`，由 `runtime/executor-compat.ts` 重导出；所有 `resolve*` 函数仅依赖 `ReadonlyRiaStorage`。

### 4.1 文件清单

| 文件 | 核心职责 |
|---|---|
| `lib/supervisor/judge/compat.ts` | 纯执行者兼容校验（复用 `lib/storage/executor-binding.ts` + `supportsImages` + `requireEnrolled`），供 `judge/` 与 `runtime/` 共用且零循环。 |
| `lib/supervisor/judge/llm-client.ts` | 声明 `JudgeLlmClient` 端口（`completeJson<T>(req)`）、最小结构化宿主切片 `DshJudgeLlmHost`（`llm / modelController? / agentDefaultModel?`，与 `lib/executor/dsh/` 零耦合便于并行开发）及 `DshJudgeLlmClient` 实现（透传 `AbortSignal`，全量脱敏记录 `judge-context.jsonl`）。 |
| `lib/supervisor/judge/prompts.ts` | 5 个 `JudgePort` 裁决方法与 Gate/Phase A 结构化 Prompt 构造器（仅注入最小精确上下文，严格禁止泄露 `pending_review`、`user` 隐私到 `TaskBrief`/非相关项目）。 |
| `lib/supervisor/judge/llm-judge.ts` | `LlmJudgePort implements JudgePort`（基于 `JudgeLlmClient` 实现 5 个裁决方法，始终套在 `GuardedJudgePort` 内使用）。 |
| `lib/supervisor/judge/gate-types.ts` | 8 核心 + 1 会话运维写工具的声明式 Intent、`Resolved*Plan`（含读时前置版本摘要）、`RecentUserSnapshot` 与统一二元返回值 `GateOutcome<T>`（`approve(resolvedPlan)` / `reject({ ok: false, code, reason, question?, options?, candidates?, runningTicketId?, winner?, outcome? })`）。 |
| `lib/supervisor/judge/hard-gates.ts` | 0-LLM 确定性硬规则快门禁与前置授权检查（覆盖全部 Level 1 拦截）。 |
| `lib/supervisor/judge/resolve-intent.ts` | 只读 `Resolve` 预解析 + 二元语义 `SemanticGatePort` 协同（对库 0 写入、对硬盘 0 副作用）。 |

### 4.2 `DshJudgeLlmClient` 与 `LlmJudgePort`

1. **无会话单轮 JSON 调用**：
   - 路由解析：支持可选注入 `resolveRoute?(signal)`（供 Stage 3 装配层挂接独立辅助模型槽）；默认依次回退 `ctx.modelController?.catalog()` 中的 `auxiliaryAutomatic`（当为 `{ provider, model }` 对象时）→ `ctx.agentDefaultModel?.currentSelection()` → `ctx.llm.listProviders() + listModels()` 首个可用路由；经 `ctx.llm.prepareCall({ ...route, maxTokens }, signal, configure)` 发起流式请求，消费 `StreamChunk`（遇 `type === 'finish'` 且 `reason.kind === 'error' | 'aborted'` 立即抛错），拼装 `text-delta` 后提取首个合法 JSON 对象（兼容 ```json 代码块包裹）。
   - **全程零定时器**：不设 `setTimeout`，超时控制完全交由调用方传入 `AbortSignal`（如交互的 `req.signal`）。
   - **脱敏上下文日志**：每次调用前后通过 `appendDailyLog(riaRoot, 'judge-context', { stage, ticketId, executorId, promptPreview, rawResponse, error }, clock.now(), settings.logRetentionDays)` 自动脱敏 + 32 KiB 截断。
2. **5 个 `JudgePort` 方法精确契约**：
   - `evaluateTurnVerdict`：结合 `ticket / executor / snapshot / humanSteers / contextAssistSeen / allowWaitingBackground` 裁决 `done / failed / blocked / waiting_background / request_references / unrelated`；显式指令约束：**若 `humanSteers` 非空，必须以用户最新修正意图为准；若 `contextAssistSeen` 为 true，不得因未采纳可选参考判失败/阻塞；`allowWaitingBackground === false` 时禁止返回 `waiting_background`**。
   - `classifyObservedTurn`：传入 `messages / endedSnapshot / blockedTickets / settings`，输出 `new_task | resume_existing | ignore`（`new_task` 必须给出 `goal / accessMode`，不确定取 `'read'`）。
   - `assessApprovalRisk`：注入 `global / user / project:<id>` 的审批相关 `active rule` 与 `request`，输出 `allow_once | ask_human | hard_deny`（任何不确定返回 `ask_human`）。
   - `assessQuestion`：注入 `allowedCognitions` 与 `deliveredRefKeys`（项目概览单条独立展示、不再归入合集，其余按 scope+kind 汇总为合集；目录列项目概览与合集 ID/标题/成员数/更新时间，不逐条列成员；兼容单个成员/概览 ID），仅当执行者**纯粹**索取目录内项目概览单条、合集或兼容的单条 ID、且不夹带业务问题时返回 `reference_request(cognitionIds)`，否则 `ask_human`；项目概览单条按 `REF-overview` 键记录，合集请求会展开全部成员并同时记录合集键与成员键做同版本去重。
   - `selectExecutorP6`：在过滤后候选池上参考 `posTags / negTags / tags / project:<id> rule / sandboxMode / probes / 同仓 write 摘要`，输出 `dispatch(executorId) | create(driverId, model?) | ask`。

### 4.3 分层 Gate 与只读 `Resolve` 预解析细则（全 8+1 写工具）

- **统一读时前置版本校对摘要**：每个 `Resolved*Plan` 必带受影响实体的读时状态（`expectedTicketVersions`、`expectedRunningSteerTargets`（running `user steer` 仅核验工单仍为 `running` 且绑定 `executorId` 未变，不因执行者中间事件递增 `version` 误拒；`update/cancel/reopen/mark_reviewed` 保持严格精确版本校验）、`expectedCognitionVersions`、`expectedPlanUpdatedAt`、`expectedExecutorSnapshots: Map<id, { mode, archived, driverId, cwd, sandboxMode }>`、`expectedWorkspaceLocators`），供 Runtime 在落盘同步事务内复核，漂移即整批原子拒绝返回 `need_user_confirm`。
- **0-LLM 硬规则快门禁（`hard-gates.ts`）**：
  1. `ria_chat_tickets(actions: [mark_reviewed])`（批内仅含 `mark_reviewed`）→ **0 LLM 直接放行**（仅校验工单存在且符合 `needsReview` 终态/阻塞态）；
  2. `ria_chat_stop(mode='pause')` 且 `isHumanTurn === true` → 当 `scope='all'`、精确命中单工单/单会话/单工作区、或 `scope='workspace'` 省略 `target`（确定性锁定最近活跃有 `running / open` 单的工作区，并在回执列出其他仍在运行工作区）时 → **0 LLM 瞬间放行**；
  3. `!isHumanTurn`（系统回调回合）：
     - `ria_chat_respond`、`ria_chat_forward` → **0 LLM 直接拒绝 `invalid_intent`**；
     - `ria_chat_tickets(create)` → 必须命中「既有可执行 `active Plan`（`trigger == null || trigger.firedAt != null`）且 `planId ∈ activeTurnWakePlanIds`」**或**「DSH 原生周期 `scheduler` 触发回合（`isScheduleTurn && !isScheduleChange`）」，否则 **0 LLM 直接 `reject(invalid_intent)`**；
     - `ria_chat_tickets(steer, kind='context_assist')` → Level 1 硬门控：`settings.contextAssist === true` + `T.status === 'running' && isClaimed(T)` + `T.ticketId ∈ activeTurnWakeTicketIds` + `isEnrolled(E)` + `!isContextAssistUsed(T.ticketId)`，否则 **0 LLM 直接拒绝**（`SupervisorService` 同步调 `coreRuntime.tryReserveContextAssist(T.ticketId)` 占位 → 过语义 Gate → 驳回则 `releaseContextAssist`，通过则传 `reservationHeld: true` 调 `steerTicket`）；
     - `ria_chat_tickets(steer, kind='user')` 且目标驱动 `supportsMidTurnSteer === false` → 必须 `isHumanTurn === true`，若当轮人类原话未明确确认中断当前 `(ticketId, attemptNo)` 直接 `reject(need_user_confirm)`；
     - `ria_chat_plan`：`pending / paused → active` 必须 `isHumanTurn === true`；新建 `active Plan` 仅限 `isHumanTurn === true` 或周期 `scheduler` 触发回合；回调回合仅可更新命中 `activeTurnWakePlanIds` 的 `active Plan` `notes`、标 `done` 或按既有 `notes` 授权设下一阶段一次性 `trigger`；
     - `ria_chat_session`：必须满足 `isHumanTurn === true` **或** `planId ∈ activeTurnWakePlanIds` 且该 `Plan` 为可执行 `active`；变更 `sandboxMode / permission` 或 `archive(createdBy='user')` 须 `settings.allowHighRiskSessionOps === true`；**请求修改既有会话 `preset` 一律硬拒绝并引导 `create_executor` 新建**。
- **各工具 Resolve 展开要点（`resolve-intent.ts`）**：
  1. **`resolveScopeIntent`**：禁止 Chat 把工作区误展开成 `sessionIds`（`invalid_intent`）；解析 `(driverId, cwd)`（严格 `exact` 匹配；同名多 `driverId` 未指明 → `need_user_confirm`）；扫描未归档普通会话算 Net Diff 生成 `ResolvedScopePlan`；对 `create_executor` 预检目标工作区（已纳管或唯一命中宿主 `workspaceRegistry`）、`driver.listPresets()`、`driver.listModels()`、`sandboxMode` 能力与同名会话碰撞。
  2. **`resolvePlanIntent`**：`pending` 禁带 `trigger`；`schedule` 校验 `hostSchedule` 可用、未来有效时间、`paused → active` 过期拦截（`need_user_confirm`）；`on_tickets` 消解 `watchTicketHints` 为精确 `ticketIds` 且创建时不得已满足；`on_driver_ready` 校验离线；`on_boot` 绑定 `armedBootId`；**高风险会话步骤预检 `settings.allowHighRiskSessionOps === true`**；**`done / cancelled` 拦截存在 `open / running` 关联单**。
  3. **`resolveTicketsIntent`**：解析 `followsHint`（仅可指向已存在真实单）与 `planId`；调 `Phase A` 一次性无会话 LLM（注入 `global/user/project:<id>` `active` 规则 + 候选项目 + `dispatch` 执行者精简画像 + 关联 `Plan` + 同仓 running write 工单摘要 `concurrentWrites`）产出 `Workspace` 四选一（`existing / create / temp / need_user_confirm`）、`accessMode`、`dispatchSpec`、`ruleTargetExecutorId`、`excludedExecutorIds`、`concurrentWriteConflict`、`topicTitle`；**规则约定事后归档/压缩/恢复配置但未传 `planId` → `reject(invalid_intent)` 引导先建 `Plan`**；**临时提权隔离防串享**：非用户显式点名时，若某执行者因 `active Plan` 处于临时 `sandboxMode === 'danger-full-access'`，优先将其纳入自动派活避让（仅剩唯一候选时转 `ask` 确认）；`actions[update]` 改派/改 `accessMode/attachments` 同步跑 `resolveExecutor` / 兼容性预检；调用纯函数 `resolveExecutor()` 选人，遇 `ask` 或明显并发写撞车整批 `reject(need_user_confirm)`；Resolve 对目标工作区无同仓 running write 工单时的 `concurrentWriteConflict=true` 做确定性忽略，杜绝 LLM 无依据误报。
  4. **`resolveStopIntent` / `resolveForwardIntent` / `resolveRespondIntent` / `resolveMemoryIntent` / `resolveSessionIntent`**：均在只读态完成目标消解、候选列举（多义 → `need_user_confirm`）、`listModels()` 模型校验与 `expectedVersions` 打包，交二元语义 `SemanticGatePort` 把关后输出 `Resolved*Plan`。

---

## 5. 模块三：`lib/supervisor/runtime/`（业务用例协调器与 `SupervisorService`）

### 5.1 文件清单

| 文件 | 核心职责 |
|---|---|
| `lib/supervisor/runtime/recon-manager.ts` | `ReconManager.ensureWorkspaceRecon({ locator, sessionIds?, force? })`：先调 `workspaceSyncer.syncWorkspaceProfile(locator)`，再按 `driverId` 与 `supportsReadOnlyInspector` 分档发起/增量 `steer` 摸底单（`blocked(user_paused)` 跳过 `steer` 并返回暂停提示）。 |
| `lib/supervisor/runtime/scope-coordinator.ts` | `ScopeCoordinator.apply(resolvedScopePlan)`：复核读时前置状态（含 `probe !== 'archived'`）→ `create_executor` 逐项 `driver.create`（批内任一失败立即 `driver.archive` 补偿清理）→ 单同步事务写 `workspaces / executors` 与 `user` 分工规则 → 仅对新工作区/新纳管或未画像会话/显式 `forceRecon` 的工作区调 `reconManager.ensureWorkspaceRecon` 并 `syncManagedExecutors`；已画像会话的纯模式变更不调度 recon；`unfollow` 调 `engine.applyScopeUnfollow(executorId)`。 |
| `lib/supervisor/runtime/plan-coordinator.ts` | `PlanCoordinator.apply(resolvedPlanOp)`（两阶段落地，持 `withPlanLock`）+ `PlanSchedulePreStepHandler`（Chat `agent/pre-step` 下游优先防重防搁浅处理器）。 |
| `lib/supervisor/runtime/session-ops-coordinator.ts` | `SessionOpsCoordinator.apply(resolvedSessionOp)`：写前强制落 `audit.jsonl`（失败拒执行）→ `withExecutorLock(E)`（纯 `title` 免等空闲；`model / sandboxMode / permission / compact / archive` 强校验 `!hasOccupancy(E) && probe.status==='idle'`，`archive` 额外无 `open(executorId=E)` 排队单，正忙返回 `executor_busy(runningTicketId)`）。 |
| `lib/supervisor/runtime/cognition-coordinator.ts` | `CognitionCoordinator.apply(resolvedCognitionPlan)`：通过 `commitCognitionBatch` 单同步事务落盘 `cognition_events + cognitions + executorTagUpdates`（带 `expectedVersions` 乐观锁防并发冲突）。 |
| `lib/supervisor/runtime/query-service.ts` | `SupervisorQueryService`：实现 `ria_chat_query` 后端 6 视角只读查询（`workspaces / sessions / tickets / topics / plans / cognitions`，含 `planDisplayTitle`、`planNotes`、`includeReply`、`includeLog` 读 `ticket_events / cognition_events`）。 |
| `lib/supervisor/runtime/supervisor-service.ts` | 统一业务门面 `SupervisorService`：组合 `CoreRuntime`、Resolve/Gate、Coordinators、`ReconManager`、`Inspector` 与 `QueryService`，供 Stage 3 `lib/chat/` 与 `lib/board/` 直接调用。 |

### 5.2 关键协调器防错契约

1. **`PlanCoordinator` 两阶段同步 + 零半提交脏态**：
   - 纯 Todo（`pending` 增删改）：直接单同步 SQLite 事务（校对 `expectedUpdatedAt`），0 `hostSchedule` 调用；
   - 涉及 `active / paused / done / cancelled`：按 `planId` 持 `withPlanLock(planId)`：
     1. 若需新建一次性 `schedule`，先调 `hostSchedule.create({ title: planDisplayTitle, prompt: '[RIA_PLAN_SCHEDULE planId=' + planId + ' triggerVersion=' + v + '] ...', timing, target: { kind: 'session', sessionId: chatSessionId } }, chatSessionId)`；
     2. 单次同步 `storage.transaction()`：校对 `expectedUpdatedAt`；若 `done / cancelled` 复核 `tickets` 中无 `open / running` 关联单（防 TOCTOU），从 `plans` 表删行并事务后记 `supervisor-events.jsonl`；若有新 `topicTitle` 同事务更新 `topics.title`；**若事务失败立即补偿删除刚建的 `scheduleId`**；
     3. 提交后对既有 `scheduleId` 异步调 `hostSchedule.edit / delete(..., chatSessionId)`；
     4. 凡进入 `status === 'active' && trigger?.firedAt === null`：立即执行一次同期复核（`on_tickets` 是否已满足、`on_driver_ready` 驱动是否已在线），消除 Gate/暂停期间目标就绪导致的永久搁浅。
2. **`PlanSchedulePreStepHandler`（Chat `agent/pre-step` 下游优先处理器）**：
   - 先执行 `const decision = await next()`；若 `decision.kind !== 'enter'` 原样返回（0 写库）；
   - 仅解析 `decision.messages` 中带 `[RIA_PLAN_SCHEDULE planId=... triggerVersion=...]` 的消息（其余 `schedule` 周期提示、`[SCHEDULE CHANGE]`、反思提醒与人类消息原样保留）：
     - **过时或真重复**（`Plan` 非 `active`、`triggerVersion` 过期、或 `firedAt != null && deliveryMessageId !== msg.id`）：剥离该消息并异步清理孤儿 `scheduleId`；
     - **`returnClaims()` 提交前同消息重领**（`firedAt != null && deliveryMessageId === msg.id`）：不改表，将 `planId` 加入 `activeTurnWakePlanIds` 并替换为最新完整 `Plan` 上下文；
     - **首次有效点火**（`firedAt === null`）：持 `withPlanLock(planId)` 同步事务调 `markPlanTriggerFired(planId, now, msg.id, now)` + 记 `supervisor-events.jsonl` + 加入 `activeTurnWakePlanIds` + 替换为最新完整 `Plan` 上下文 + 事后异步删除宿主 `scheduleId`；
   - **空跳与防搁浅**：若剥离过时条目后 `messages` 中已无任何非 `runtime-context` 业务消息，连同 `runtime-context` 一并清空返回 `{ ...decision, messages: [] }`；且若此时 `agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0`，注册一次性 `agent/status('idle')` 监听，在到达 `idle` 边界时优先调用 DSH `0.4.0-rc.1` 原生 **`agent.wake()`**（不改写/重追加收件箱持久日志且严格保序，无定时器续唤醒队列；仅当宿主未提供 `agent.wake` 时回退 `remove + followup`）。
3. **`SessionOpsCoordinator`**：
   - 写前**必须**同步写 `audit.jsonl`（含 `oldValue / newValue / planId? / reason / actor / outcome`），写日志抛错立即拒绝执行；
   - 持 `withExecutorLock(executorId)`：重读 `executor` 校验读时快照未漂移；纯 `title` 重命名无需等空闲；`model / sandboxMode / permission / compact / archive` 强制校验 `!engine.hasOccupancy(executorId) && (await registry.probe(executorId)).status === 'idle'`（`archive` 额外校验 `listOpenTicketsForExecutor(executorId).length === 0`），不满足返回 `{ ok: false, code: 'executor_busy', runningTicketId }`；通过后调 `driver.updateSession / compact / archive`。

---

## 6. 模块四：`lib/supervisor/inspector/`（工作区只读摸底、定期反思与结果落地）

### 6.1 文件清单

| 文件 | 核心职责 |
|---|---|
| `lib/supervisor/inspector/onboard-prompt.ts` | 生成 `onboard` 只读摸底工单提示词与结构化 JSON 输出规范（区分 `'full' / 'sessions_only' / 'degraded_transcript'` 三种模式；对非本机或无 `supportsReadOnlyInspector` 驱动明确声明严禁触碰本地 FS，仅做会话回查画像）。 |
| `lib/supervisor/inspector/readonly-tools.ts` | Inspector 内部专属只读工具实现（仅挂载到 `inspector: true` 临时会话的 `agent.ctx.tools`，**绝不暴露至用户 Chat 工具面**）：<br>· `ria_session_list`：经 `ExecutorRegistry.listSessions()` 列出受管/目标工作区会话元数据；<br>· `ria_session_events`：经 `ExecutorRegistry.readTranscript()` / `replaySince()` 分页只读查看指定会话历史；<br>· `ria_inspector_storage_read`：基于 `ReadonlyRiaStorage` 与 `daily-logs.ts` 透明读 `.jsonl(.zstd)`，提供 `ticket_events / cognition_events / plans / verifyLogProjections() / supervisor-events / judge-context / audit` 只读查询（0 写权限）。非降级 Inspector 仅挂载 `ria_inspector_storage_read`，降级模式才挂载全部三个。 |
| `lib/supervisor/inspector/session-title.ts` | 为 Inspector 会话生成可读标题（摸底/会话画像/降级摸底/定期反思/只读巡检），并仅对标题仍以 `[RIA_ONBOARD]` / `[RIA_REFLECTION_AUDIT]` 开头的受管会话执行启动迁移；非 Inspector 标题保持不变。 |
| `lib/supervisor/inspector/audit-controller.ts` | `InspectorAuditController`：按 `forDate` 防止同日/并发双跑（写 `reflection_runs(status='running', ticketId)`），以 `workspaceCwd = <riaRoot>/inspectors` 创建一张 `inspector: true, accessMode: 'read'` 系统内部反思工单并经 `CoreRuntime.createTicket` 派发（绝不与用户工作区摸底冲突）；附 `ReflectionScheduler` 通过 `HostSchedulePort.list / create / edit / delete` 将 `settings.reflection`（`enabled / cadence / time / weekday`）幂等同步为 DSH 原生 `ctx.schedule` 唯一看门狗周期任务（`daily / weekly`，严禁 `setInterval`）。 |
| `lib/supervisor/inspector/reflection-applier.ts` | `ReflectionResultApplier`：订阅通用 `onTicketSettled(ticket)`（经 `CoreRuntime` 扩展回调挂接，**不侵入 Ticket 事务**），对照 `reflection_runs.ticket_id` 识别反思单，解析并强校验结构化反思报告 JSON 后，严格按 `<riaRoot>/state.json` 中 `settings.reflection.audit.*` 策略确定性落盘与通知。 |

### 6.2 `ReflectionResultApplier` 落盘与用户主权硬护栏

反思工单结算后（无论 `done / failed / cancelled`），`ReflectionResultApplier` 必须遵守：
1. **非 `done` 终态（`failed / cancelled`）**：将 `reflection_runs` 标记 `status = 'failed'`、`finishedAt = now`、`error = summary`，视 `notifyChat` 通知用户失败原因；`blocked(user_paused)` 不关闭 `reflection_runs`（与不回收 Inspector 会话保持一致）。
2. **`done` 终态结构化报告校验与策略落盘**：
   - 解析报告 `{ summary, healthFindings[], experiences[], cognitionActions[], devSuggestions[], markdownReport? }`；解析失败按 Fail-closed 记 `reflection_runs.status = 'failed'` 并告警（绝不静默丢弃或乱写库）。
   - **① 经验提炼（`audit.experiences`）**：
     - `'off'`：跳过；
     - `'review'`（默认）：全部写入 `cognition.created(status='pending_review', source='inspector_audit', sourceRef='T-xxx / audit:<runId>', important=false)`（**绝不注入 LLM 提示词**，待用户经 `ria_chat_memory(approve_draft / retire)` 审查）；
     - `'auto'`：做同 `scope` 标题/内容防重与冲突校验后写入 `cognition.created(status='active', source='inspector_audit', sourceRef=..., important=false)`。
   - **② 记忆健康维护（`audit.cognitionMaintenance`）**：
     - `'off'`：跳过；
     - `'suggest'`（默认）：仅把 `cognitionActions` 附证据写入反思简报与归档报告，**0 写库**；
     - `'auto_non_user'`：逐条前置复核目标认知当前态——凡 **`cognition.source === 'user'`** 或试图设置/修改 `important` 或修改 `posTags / negTags` 的动作一律**硬拦截跳过并记录告警**；仅对非 `'user'` 条目经 `commitCognitionBatch` 执行 `cognition.merged`（配对 `cognition.retired(replacedBy)`）或 `cognition.retired`。
   - **③ 机制健康检查（`audit.checkSystemHealth`）**：当场执行 `storage.verifyLogProjections()`，若为 `false` 强制追加最高优先级异常发现（**绝不静默调用 `rebuildProjectionsFromLog()` 掩盖 bug**，忠实暴露根因）。
   - **④ 报告归档与推送**：
     - `audit.archiveReport === true`：以 `writeAtomic` 原子写入 `<riaRoot>/reflections/<forDate>.md`；
     - `audit.notifyChat`：`'always'` 必推；`'on_findings'` 仅在存在 `healthFindings` / 待审 `pending_review` / `cognitionActions` / `devSuggestions` 时推送；`'never'` 静默；
     - 更新 `reflection_runs(status='completed', finishedAt=now, error=null)`。

---

## 7. 支撑夹具与 L4 驱动契约一致性套件（`test/support/`）

| 文件 | 设计能力与要求 |
|---|---|
| `test/support/fake-dsh-host.ts` | **高保真内存 `FakeDshHost`（实现 `DshHostContext`，零定时器）**：完整模拟 DSH `0.4.0-rc.1` 的 `sessionController`（含 `signal.throwIfAborted()` 强校验！）、`sessions`、`sessionProjections`（`getProjections` + `getProjectionsFromCache`，含 `userQuestions` 投影）、`agents`（含 `turnBoundaryOf`、`inbox.nextTurn / nextStep`、`agent.inject`、`agent.wake`、`agent.model.select`、`agent.cancel({ keepInbox })`、`runMaintenance`、`agent/inbox/spliced` `{ target, start, removedCount, inserted, outcome }`）、`agentDefaultModel`（**断言绝不被 `updateSession / create` 覆写！**）、`modelController`（`catalog()`）、`llm`（`prepareCall / stream / resolveCallConfig / listProviders / listModels`）、`agentPresets`（`remoteExportList()` + `list()`）、`sandboxPolicy`（校验 `sandbox/mode` 不含非法 `source`）、`permissionPresets`（`set / current`）、`approval`（waterfall + `{ prepend: true }` + `'allowed-once'` 词表）、`userQuestions`（`askTimed` 双路 `ASK_TIMED_OUT` + `restoreUserQuestionError` + `watchTimeout` + `holdTimeout` + `answer`）、`jobs`（先 `job/settled` 后同步/微任务 `deliverSettlement`）、`subagents`（`subagent/end` + `interrupt`）、`attachments`（`saveImage / saveFile`）、`compaction`（普通 `user/message` 带 `surfaceOp: 'append'`，压缩替换带 `surfaceOp: { op: 'replace', startSeq, endSeq }` + `source.kind = 'compact-checkpoint'`！）、`workspaceRegistry`（`archivedSessionIds` + `workspace/session-archived`）与 `schedule`（`create / view / catalog / edit({ action: 'delete' })` + `schedule/changed`）。 |
| `test/support/driver-conformance.ts` | **共享 L4 驱动契约一致性测试函数 `runDriverConformanceSuite(factory)`**：对任意 `ExecutorDriver` 实现（Step 1 `SimExecutorDriver`、Step 2 `DshSessionDriver`、未来 Step 4 `AcpDriver` / `RemoteDshDriver`）运行统一契约断言：<br>1. `dispatch / forward / steer` `messageId` 与 `origin` 单调保真；<br>2. `replaySince(afterSeq)` 仅返回严格 `seq > afterSeq` 的持久化事件且无伪造 `seq`；<br>3. 带外事件（`anomaly / closed / workspace/session-archived / subagent/end`）严格省略 `seq`；<br>4. `surfaceOp` 压缩替换消息恒归 `origin='internal'`；<br>5. `ifBusyOnly: true` 空闲不唤醒、开放回合 `inject` 吸收、异常 `turn/end` 同步 `inbox.remove` 且不伪造 `input_discarded`；<br>6. `cancel` 严格非阻塞、`keepInbox` 保留非目标消息；<br>7. `setInteractionBridge` 遵循 `isManaged` 透传、私有 `bridge.signal` 隔离（保持到下游 waterfall settle 且不 abort 上游 `req.signal`；含异步读取 signal / 原生先胜 / 并行审批隔离回归）、`askTimed` 双路超时、`fail_closed` `hold()`、以及 `reject(note)` 不双发；<br>8. `updateSession(model)` 绝不篡改全局默认模型；`create({ inspector: true })` 强只读且隔离工具。 |
| `test/support/fake-judge-llm.ts` | 可编程 `FakeJudgeLlmClient implements JudgeLlmClient`：支持脚本队列、脏 JSON / Markdown 代码块 / 空数组 / 异常 / `AbortSignal` 取消注入，以及请求提示词断言（验证绝不向 `TaskBrief` / `assessQuestion` / `Phase A` 泄露 `pending_review` 或跨项目隐私）。 |

---

## 8. Step 2 测试矩阵（7 套新增套件 + 静态守卫升级）

在保留 Step 1 全部 **19 套测试（`01..19`）0 修改或纯兼容通过** 的基础上，新增 `test/core/20..26` 共 7 套确定性测试套件，并升级 `01-static-guards.test.mjs`：

1. **升级 `test/core/01-static-guards.test.mjs`**
   - 确认 `lib/executor/dsh/` 仅依赖 `node:*` 与 `executor/*`（0 业务依赖、0 未声明外部包）；
   - 确认 `lib/supervisor/judge/` 仍 0 导入 `supervisor/runtime/` 与 `storage/sqlite/`；
   - 确认全局 `lib/**/*.ts` 仍 0 个 `setTimeout / setInterval / setImmediate`、0 个 `sessionController.selectModel`、0 个 `@ts-ignore / as any`、import 图 100% 无环。
2. **`test/core/20-driver-conformance.test.mjs`（L4 驱动契约一致性套件）**
   - 对 `SimExecutorDriver('dsh')` 与 `DshSessionDriver('dsh')`（基于 `FakeDshHost`）运行同一套 `runDriverConformanceSuite`，覆盖全部 8 项传输契约与 `DshHostSchedulePort` 往返测试。
3. **`test/core/21-dsh-driver-integration.test.mjs`（`DshSessionDriver` × `CoreRuntime` 真实闭环）**
   - 用真实 `DshSessionDriver` + `FakeDshHost` 驱动完整 `CoreRuntime`：派单 → 领取 → `/compact`（普通消息带 `surfaceOp: 'append'` 正常分类，压缩替换 `surfaceOp: { op: 'replace' }` / `compact-checkpoint` 归 `internal` 不触发 `observedSlot`）→ `context_assist` 开放回合 `inject` 与异常 `turn/end` 同步清理 → `job/settled` + `subagent/end` 后台等待与唤醒 → `approval/request` `{ prepend: true }` 零闪烁代批 / 多端竞速 / `bridge.signal` 隔离 → `askTimed` 双路超时转 `continued_questions` 与 `userQuestions.answer` 补答 → `updateSession`（重命名 / 切模型不改全局默认 / 沙箱 / 权限预设）→ 崩溃重启 `reconcileOnBoot`。
4. **`test/core/22-llm-judge-and-prompts.test.mjs`（`DshJudgeLlmClient` + `LlmJudgePort` × `GuardedJudgePort`）**
   - 测试 5 个 `JudgePort` 方法正常 JSON / Markdown 包裹 JSON 解析、`judge-context.jsonl` 32 KiB 脱敏落盘、`AbortSignal` 实时取消；
   - 测试脏 JSON / 缺字段 / 非法 `blockerCode` / 空 `cognitionIds` / 跨驱动 `P6 create` 经 `GuardedJudgePort` 100% Fail-closed；
   - 断言角色隔离：提示词绝不泄露 `pending_review` 或无关项目/`user` 记忆。
5. **`test/core/23-layered-gate-and-resolve.test.mjs`（分层 Gate + 8+1 工具只读 Resolve）**
   - 验证全部 **0-LLM 硬规则快门禁**（`mark_reviewed`、精确/最近项目 `stop(pause)`、`!isHumanTurn` 全拦截组合、`context_assist` Level 1、`supportsMidTurnSteer=false` 当轮确认、既有会话禁改 `preset`）；
   - 验证 **Resolve 零副作用不变量**：执行全部 `resolve*` 前后对 `state.sqlite` 做快照深比对（0 行变更、0 事件追加）；
   - 验证读时前置版本漂移（Gate 期间目标工单/认知/计划/执行者被并发改动）→ Runtime 整批原子拒绝 `need_user_confirm`，零半提交。
6. **`test/core/24-coordinators-scope-plan-session.test.mjs`（`Scope / Plan / SessionOps / Cognition / Query` 协调器端到端）**
   - `ScopeCoordinator`：`create_executor` 批内第 2 项失败自动 `archive` 补偿第 1 项零孤儿、`takeover / observe / unfollow` 净变更；
   - `PlanCoordinator` + `PlanSchedulePreStepHandler`：`schedule` 两阶段同步 + 事务失败补偿删 `scheduleId`、`done / cancelled` 拦截 `open / running` 关联单、`agent/pre-step` 下游优先（过时剥离空跳 + `agent/status('idle')` 调 `agent.wake()` 续唤醒防搁浅、`returnClaims` 重领防重、首次点火原子锁）；
   - `SessionOpsCoordinator`：Tier 1 vs Tier 2 `allowHighRiskSessionOps`、写前 `audit.jsonl` 失败拒执行、纯 `title` 忙时允许 vs `model / sandboxMode / compact / archive` 忙时返 `executor_busy(runningTicketId)`、`archive` 排队单拦截；
   - `SupervisorQueryService`：6 视角投影 + `includeLog=true` 读取 `ticket_events / cognition_events`。
7. **`test/core/25-inspector-onboard-and-audit.test.mjs`（工作区摸底与定期反思完整闭环）**
   - `ReconManager` + `WorkspaceProfileSyncer`：`skip / sessions_only / full` 判定、`blocked(user_paused)` 跳过 `steer`、`done` 写回 `overview + onboardedHead + cognitions(source='inspector_onboard') + session tags` 且跳过已取关会话、绝不覆写 `user / important / posTags / negTags`；非本机驱动严禁拉起本机 FS Inspector；
   - `InspectorAuditController` + `ReflectionResultApplier`：覆盖 `experiences: 'review' | 'auto' | 'off'`、`cognitionMaintenance: 'suggest' | 'auto_non_user' | 'off'`（验证 `auto_non_user` 绝不触碰 `source='user'` 与 `important`）、`checkSystemHealth` 暴露损坏不静默热修、`archiveReport` 写入 `<riaRoot>/reflections/<forDate>.md`、`notifyChat` 三档策略与 `Inspector` 终态回收。
8. **`test/core/26-supervisor-service-e2e.test.mjs`（`SupervisorService` 全链路案例回归）**
   - 用 `SupervisorService + DshSessionDriver + FakeDshHost + FakeJudgeLlmClient` 完整端到端跑通 [案例 01](cases/01-takeover-workspaces.md)、[案例 07](cases/07-memory-and-rules.md) 与 [案例 11](cases/11-plan-session-ops-and-temp-permissions.md)（动态 Plan 切模型 → review → 修复 → 压缩 → 结项；临时提权前置拦截 → 开启开关 → 提权执行 → 恢复原权限 → 异常告警）。

---

## 9. 多 Agent 并行落地分工与 Step 2 验收标准

### 9.1 推荐并行分工（4 步低冲突编排）

1. **串行前置（Lead / Agent-0，约 10 分钟）**：落地 **§2.1 前置补丁**（`storage.ts` / `supervisor-storage.ts` / `control-repo.ts` 导出补全、`judge/compat.ts` 下沉与 `runtime/executor-compat.ts` 重导出、`ports.ts` `HostSchedulePort` 最小扩展、`core-runtime.ts` / `ticket-dispatcher.ts` / `ticket-steer-controller.ts` 挂接点及 `workspace-syncer.ts` 可选二参构造签名），跑通现有 19 套测试作为统一基线。
2. **三路并行（零文件写冲突）**：
   - **Agent-A（传输驱动线）**：`lib/executor/dsh/*` + `test/support/fake-dsh-host.ts` + `test/support/driver-conformance.ts` + `test/core/20-*`、`21-*`；
   - **Agent-B（LLM Judge & Gate/Resolve 线）**：`lib/supervisor/judge/{llm-client,prompts,llm-judge,gate-types,hard-gates,resolve-intent}.ts` + `test/support/fake-judge-llm.ts` + `test/core/22-*`、`23-*`；
   - **Agent-C（Inspector & 摸底/反思线）**：升级 `lib/supervisor/runtime/workspace-syncer.ts` + `lib/supervisor/runtime/recon-manager.ts` + `lib/supervisor/inspector/*` + `test/core/25-*`。
3. **串行合流（Agent-D / Lead）**：落地 `scope / plan / session-ops / cognition / query / supervisor-service` 协调器、更新 `lib/index.ts` 公共导出与 `01-static-guards.test.mjs`（将核心套件门槛更新至 `>= 26`），跑通 `24-*`、`26-*` 并对 L2 DST 跑多组随机种子回归。

### 9.2 Step 2 验收标准

全部满足以下条件方可视为 Step 2 完成并进入 Step 3（`lib/chat/`、`lib/board/`、`lib/channels/`、`lib/bootstrap.ts`）：
1. `npm run typecheck`（`"strict": true`）**0 错误**；
2. `npm run build` 成功产出 `dist/`（无手改 `dist/` 残留）；
3. `npm test` 跑通全部 **26 套核心测试（`01..26`）0 失败、0 跳过**；
4. L2 DST 扩种压测通过：`DST_SEEDS=$(seq -s, 1 50) node test/core/19-deterministic-simulation-dst.test.mjs` **50/50 PASS**；
5. `01-static-guards.test.mjs` 确认 `lib/` 下 0 定时器、0 `sessionController.selectModel`、0 类型逃逸、全图无环且四层依赖红线 100% 纯净；
6. 根目录 [DESIGN.md](../DESIGN.md) 与工作区既有未跟踪文件均未被改动。
