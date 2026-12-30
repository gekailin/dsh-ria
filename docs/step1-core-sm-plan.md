# 第一步实施方案：核心底座与 Ticket × Executor 核心状态机（含全状态及事件交错测试矩阵）

> **文档性质**：临时实施与测试规范（第 1 步完成后随 [rewrite-roadmap.md](rewrite-roadmap.md) 统筹推进并在全量重构稳定后移除）。
> **权威依据**：[DESIGN.md](../DESIGN.md)（5 大原则，严禁修改）· [AGENTS.md](../AGENTS.md)（全 TypeScript、零定时器、唯一看门狗）· [storage-and-model.md](core/storage-and-model.md) · [executor-driver.md](core/executor-driver.md) · [ticket-executor-sm.md](core/ticket-executor-sm.md) · [supervisor-control.md](core/supervisor-control.md)

---

## 1. 第一步范围与工程边界

本阶段专心把**存储底座 + 纯传输契约 + 核心状态机 + 并发锁与防竞态控制面**做扎实，并以高覆盖率的确定性单元测试与并发交错测试验证到位；**本阶段不接真实 LLM API、不接 DSH Cordis 运行时注入、不写 `lib/chat/` / `lib/board/` / `lib/channels/` / `AcpDriver` 外部进程**。

### 1.1 必须严格遵守的工程红线
1. **严格 TypeScript**：开启 `tsconfig.json` `"strict": true`；源码全在 `lib/**/*.ts`；禁止 `// @ts-nocheck`、`// @ts-ignore`、`as any` 逃逸；`npm run typecheck` 必须 **0 错误**。
2. **零业务定时器**：`lib/` 内严禁任何 `setTimeout` / `setInterval`（测试夹具中亦不得依赖 `sleep` 墙钟超时，全部使用确定性 Promise 屏障与微任务调度）。
3. **单向依赖红线**（由静态扫描单测强制守卫）：
   - `lib/storage/`：仅允许导入 Node 内置模块（`node:*`），禁止导入 `executor / supervisor`。
   - `lib/executor/`：仅允许导入 Node 内置模块（`node:*`），严禁导入 `lib/storage/`、`lib/supervisor/` 或任何业务模型。
   - `lib/supervisor/`：仅允许导入 `node:*`、`lib/storage/`、`lib/executor/`（仅限抽象接口与 `ExecutorRegistry`），禁止反向导入外围或直接操作 SQLite 内部私有连接。
4. **单向三层锁序（0 LLM 持锁）**：严格 `withPlanLock(P) → withTicketLock(T) → withExecutorLock(E)`，每层同一调用链至多持有 1 把锁，由 `AsyncLocalStorage` 运行时断言实时校验并立即抛错。
5. **术语一致**：全库代码注释、错误文案与测试描述统一使用「工单」，不使用「票」。

### 1.2 工具链与构建脚本前置对齐（第一步首任务）
在开始编写 `lib/` 源码前，先同步清理旧遗留配置使其适配阶段化重构：
1. **`tsconfig.json`**：
   - 将 `"strict": false`、`"noImplicitAny": false`、`"noImplicitThis": false` 全部改为 **`true`**，并显式启用 `"noUncheckedIndexedAccess": true`（或至少严格 `strictNullChecks`）与 `"noEmitOnError": true`；保留 `"module": "NodeNext"`、`"moduleResolution": "NodeNext"`、`"allowImportingTsExtensions": true`、`"rewriteRelativeImportExtensions": true`、`"erasableSyntaxOnly": true`、`"rootDir": "lib"`、`"outDir": "dist"`。
2. **`scripts/build.mjs`**：
   - 执行 `tsc -p tsconfig.json` 编译 `lib/**/*.ts → dist/`；
   - 仅当 `lib/client.js` 存在时才复制 `dist/client.js`（兼容阶段 3 前尚无看板前端的阶段性构建）。
3. **`scripts/run-tests.mjs`**：
   - 升级为**递归**发现 `test/**/*.mjs`（自动排除 `test/support/**` 与 `test/fixtures/**`），按相对路径字典序逐文件以子进程运行，保留命令行子串过滤参数。
4. **`package.json`**：
   - `"test"` 脚本调整为：`"npm run typecheck && npm run build && node scripts/run-tests.mjs"`，保证每次 `npm test` 均先过严格类型检查并针对真实编译产物 `dist/` 运行全部测试。
5. **`lib/index.ts`**：
   - 阶段 1 先导出 `lib/storage/`、`lib/executor/`、`lib/supervisor/` 公共符号与类型（满足 `package.json` `"main": "dist/index.js"`）。

---

## 2. 模块设计与文件清单

### 2.1 `lib/storage/`（完整真实 SQLite + Append-Only 日志 + 配置 + 日切日志）

| 文件 | 核心职责与精确接口约定 |
|---|---|
| `lib/storage/types.ts` | 定义领域模型与事件负载类型：<br>· `TicketStatus = 'open' \| 'running' \| 'blocked' \| 'done' \| 'failed' \| 'cancelled'`<br>· `BlockerCode = 'user_paused' \| 'need_clarification' \| 'choose_executor' \| 'executor_interrupted' \| 'concurrent_write_conflict' \| 'turn_aborted' \| 'environment_lost' \| 'verdict_unavailable'`<br>· `BlockerOwner = 'user' \| 'environment'`<br>· `AttemptTrigger = 'ria' \| 'auto_retry' \| 'reopen' \| 'human_direct' \| 'reference_delivery'`<br>· `AttemptOutcome = 'running' \| 'done' \| 'failed' \| 'blocked' \| 'cancelled' \| 'transient_error' \| 'reference_requested'`<br>· `AttemptRecord`、`TicketResolution`、`AttachmentRef`、`Ticket`（含 `preferredExecutorId / executorId / planId / planNotes / follows / followAppliedAt / backgroundWorkIds / pendingMessageIds / retryNote / latestReply / inspector / inspectorCleanedAt / dispatchSpec`）<br>· 12 类 `TicketEvent` 判别联合（`ticket.created / updated / queued / dispatched / claimed / steered / message_settled / background_updated / settled / reopened / reviewed / inspector_cleaned`）<br>· `Topic`、`PlanItem`（`status: 'pending' \| 'active' \| 'paused'`）、`PlanTrigger`（`schedule / on_boot / on_tickets / on_driver_ready`）<br>· `Workspace`、`Executor`（含 `sandboxMode`、`permissionPreset`、`posTags`、`negTags`、`tags`、`lastObservedSeq`、`model`、`archived`）<br>· `Cognition`（含短 ID `C-xx`、`scope: 'global' \| 'user' \| \`project:${string}\``、`important: boolean`、`replacedBy`）与 5 类 `CognitionEvent`（`created / updated / merged / approved / retired`）<br>· `PendingDispatch`（`{ ticketId, executorId, dispatchMessageId, payloadJson, commitSeq, dispatchedAt }`）、`ContinuedQuestion`、`ReflectionRun`、`StateConfig`、`RiaSettings`、`CommitTicketBatchInput`、`CommitCognitionBatchInput` |
| `lib/storage/rules.ts` | 纯同步规则与派生函数（零 IO、零 `Date.now()`）：<br>· `blockerOwner(code)`、 `workspaceProfileStatus(W)`、`driverKindOf(driverId)`、`isLocalDriver(driverId)`、`runningPhase(T, isVerdictActive)`<br>· `normalizeCwd(driverId, cwd)`：仅 `driverId === 'dsh'` 调用 `realpathSync` 回退 `path.resolve`；`'dsh:<name>'` 与 `'acp:<name>'` 仅做词法规范化，严禁碰本地 FS<br>· `currentAttempt(T)`、`isClaimed(T)`、`autoRetryCount(T)`、`deliveredRefKeys(T)`（从末尾回溯穿过 `'reference_delivery'` 与 `'auto_retry'`，遇 `'ria' \| 'reopen' \| 'human_direct'` 终止）<br>· `isTriggerFired(trigger)`、`needsReview(T)`、`canReopen(T, hasAppliedFollow)`、`truncateUtf8(text, maxBytes)`<br>· `validateTicketInvariants(T)`：强制检查 `open/running` 时 `blocker*/resolution/finishedAt` 全 `null`、非 `running` 时 `backgroundWorkIds/pendingMessageIds` 为空、`blocked` 时 `executorId===null && blockerCode!=null && resolution===null && finishedAt===null`、终态时 `executorId===null && finishedAt!=null && blockerCode===null`、`(planId===null)===(planNotes===null)`、`follows` 无自指<br>· `validatePlanItem(P)` & `validateCognitionInvariants(C, event)`（严格校验非 `'user'` 来源禁设/改 `important`、禁修改 `source==='user'`） |
| `lib/storage/reducers.ts` | 纯确定性归约器（零 `Date.now()`、零随机、零 IO）：<br>· `applyTicketEvent(prev, event)` & `replayTicket(events)`（支持 `ticket.settled` 显式 `attemptMode: 'finalize_current' \| 'append_completed' \| 'none'` 与 `latestReply` 可选补丁语义；`ticket.dispatched` 支持 `prevOutcome / prevEndSeq / prevSummary / prevError` 收口前序尝试并清 `backgroundWorkIds / retryNote / blocker* / reviewed*`）<br>· `applyCognitionEvent(prev, event)` & `replayCognition(events)` |
| `lib/storage/sqlite/db.ts` | 基于 `node:sqlite` `DatabaseSync`：<br>· 开启 `PRAGMA journal_mode = WAL` 与 `PRAGMA foreign_keys = ON`<br>· 创建全套表与索引；在 `ticket_events` 与 `cognition_events` 建 `BEFORE UPDATE / BEFORE DELETE` 触发器物理禁改删<br>· **关键外键**：`continued_questions.ticket_id`、`cognitions.replaced_by`、`pending_dispatches.ticket_id`、`workspaces.active_profile_ticket_id`、`reflection_runs.ticket_id` 声明为 **`ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED`**（SQLite 延迟外键仅对 `NO ACTION` 生效）<br>· `transaction(fn)` 严格校验禁止 `AsyncFunction` 与异步返回值（`SAVEPOINT / COMMIT` 同步提交，支持嵌套只读或最外层事务） |
| `lib/storage/sqlite/*-repo.ts` | 拆分 `ticket-repo.ts`、`topic-repo.ts`、`plan-repo.ts`、`workspace-repo.ts`、`executor-repo.ts`、`cognition-repo.ts`、`control-repo.ts`，每个领域写方法均经日志表写入 + 归约 + 校验 + 物化落盘 |
| `lib/storage/storage.ts` | 暴露 `RiaStorage` 与 `ReadonlyRiaStorage`：<br>· `commitTicketBatch({ newTopics?, topicTitleUpdates?, newWorkspaces?, observeExecutors?, tickets?, ticketActions?, expectedVersions? })`（建单带 `planId` 时同事务直读 `plans.notes` 固化 `planNotes`，对 `plans` 表 0 写入）<br>· `commitCognitionBatch({ cognitionEvents, executorTagUpdates?, expectedVersions? })`<br>· `rebuildProjectionsFromLog()`：不关外键，单事务内 `DELETE FROM tickets → DELETE FROM cognitions → replay ticket_events → replay cognition_events`，`COMMIT` 时校验延迟外键<br>· `verifyLogProjections()`：只读深比对所有 `tickets` / `cognitions` 与各自日志重放结果 |
| `lib/storage/state-config.ts` | `<riaRoot>/state.json` 读写：同步 `updateStateConfig(mutator)`（拒 `AsyncFunction`）、`writeAtomic`、启动清 `*.tmp-*`、安全 `normalize`（含 `settings.observeAutoApprove / approvalPolicy / contextAssist / allowHighRiskSessionOps / logRetentionDays=90 / reflection.audit.*`） |
| `lib/storage/daily-logs.ts` | `<riaRoot>/logs/YYYY-MM-DD/{supervisor-events,judge-context,audit}.jsonl(.zstd)`：UTC 日切、`redact → sha256 → truncate → append`、`judge-context` 32 KiB 上限、基于 `node:zlib` 的 `maintainDailyLogs(now, retentionDays)`（单飞惰性异步流式压缩历史日并合并既有 `.zstd` 防丢日志、清理过期文件，先 `.tmp-*` + `fsync` + `rename`，严格零定时器）及透明解压查询 |

### 2.2 `lib/executor/`（纯传输抽象与驱动注册表，0 业务状态）

| 文件 | 核心职责与精确接口约定 |
|---|---|
| `lib/executor/types.ts` | 与 [executor-driver.md](core/executor-driver.md) 100% 对齐的类型契约：<br>· `ExecutorDriverKind`, `ModelRef`, `WorkspaceLocator`, `ExecutorCapabilities`（含 `supportsMidTurnSteer`, `rawForward`, `supportsImages`, `supportsReadOnlyInspector`）, `BackgroundWorkRef`, `SessionSnapshot`（含 `sandboxMode`, `permissionPreset`）, `DispatchPayload`<br>· `InteractionResolution`, `NativeInteractionOutcome`, `InteractionDecision`, `InteractionTimeout`, `InteractionQuestion`, `InteractionAbortReason`, `ExecutorInteractionRequest`（严格二分支判别联合）<br>· `InputOrigin`, `TurnStopReason`, `ExecutorEvent`（精确 7 类正交事件，严格区分必带 `seq` / 可选 `seq` / 无 `seq`）<br>· `ExecutorDriver`, `SteerOptions`, `CancelOptions`, `ArchiveOptions` |
| `lib/executor/registry.ts` | 极薄 `ExecutorRegistry`：<br>· `registerDriver(driver)` / `unregisterDriver(driverId)` / `notifyDriverReady(driverId)` / `onDriverReady(listener)`<br>· 按 `driverId` 与 `executorId`（无前缀按 `'dsh'`，其余按 `${driverId}:${rawSessionId}` 前缀）纯路由全部驱动调用<br>· 驱动未注册或离线时，`probe(executorId)` 确定性返回 `{ status: 'unreachable' }` 绝不抛错；统一透传 `subscribe` 与 `setInteractionBridge` |

### 2.3 `lib/supervisor/`（核心状态机 + 纯裁决辅助 + 注入端口）

| 文件 | 核心职责与精确接口约定 |
|---|---|
| `lib/supervisor/runtime/ports.ts` | 第 1 步状态机依赖的纯接口端口（由第 2/3 步注入真实实现，第 1 步测试注入可控 Fake）：<br>· `JudgePort`：`evaluateTurnVerdict(...)`、`classifyObservedTurn(...)`、`assessApprovalRisk(...)`、`assessQuestion(...)`、`selectExecutorP6(...)`<br>· `ChatOutboundPort`：`notifyTicketEvent(...)`、`notifySessionUserMessage(...)`（回传 `messageId` 供唤醒集测试校验）、`notifySessionReply(...)`、`notifyInteractionCard(...)`、`notifyPlanTrigger(...)`、`notifyPlanWatchDegraded(...)`、`notifySystemAlert(...)`<br>· `HostSchedulePort`：`view({ id })`、`edit(req, actorSessionId)`、`delete(id, actorSessionId)`<br>· `ClockPort`（`now(): number`）与 `IdGeneratorPort` |
| `lib/supervisor/runtime/locks.ts` | 单向三层毫秒锁管理器：`withPlanLock(planId, fn)`、`withTicketLock(ticketId, fn)`、`withExecutorLock(executorId, fn)`：<br>· 借助 `AsyncLocalStorage` 维护当前异步执行链已持锁栈；<br>· **违序即抛错**（严禁在 `ticketLock` 内拿 `planLock`，严禁在 `executorLock` 内拿 `ticketLock` 或 `planLock`）；<br>· **同层超额即抛错**（严禁同时嵌套两把同层锁，如在 `ticketLock(A)` 内拿 `ticketLock(B)`） |
| `lib/supervisor/judge/resolve-executor.ts` | 纯函数 `resolveExecutor(ticketOrDraft, snapshot, deps)`：<br>· `update / reopen` 恢复重选时先校验复用 `attempts.at(-1).executorId`（存活、仍在管、`exact (driverId, cwd)`、沙箱与图片能力兼容、未指定换人）<br>· 实现 P1..P6 完整选人漏斗；区分 `negTags` 语义破例 vs `write + read-only` / `图片 + supportsImages=false` 平台硬约束不可盲目破例；优先隔离处于临时 `danger-full-access` 的会话 |
| `lib/supervisor/runtime/brief-builder.ts` | `buildDispatchBrief(...)` 与 `buildFollowsContext(...)`：<br>· `retryMode === 'in_slot_transient' && isClaimed(T) && currentAttempt(T)?.executorId === E` 时生成瞬态极简续跑句；`retryMode === 'blocked_resume'`（或 `open` 且上一尝试 `outcome='blocked'` 且执行者相同）时仅发「继续刚才的任务」，新增 `retryNote` 仅作单行 ≤200 字增量；首次派发/换执行者/reopen 仍发送完整 `TaskBrief`<br>· 渲染 `important=true` 内联 + 项目概览单条与按 scope+kind 自动分组的「可用参考资料目录」（项目概览以 `REF-overview-<workspaceId>` 单条展示、不再归入合集；其余目录只列合集 ID/标题/成员数/`updatedAt`，不逐条列成员；兼容单个成员/概览 ID 精确索取）<br>· 跨执行者 Follow 注入上游详摘 + `readTranscript` 末轮摘要 + 同 Topic 沿生效 `follows` 最多 3 跳祖先简摘 + `write` 残留核查提示<br>· `write` 单注入 `concurrentPeers` 与共享仓库 Git 安全礼仪；`read` 单声明禁止改代码 |
| `lib/supervisor/runtime/live-decision-slot.ts` | 归属 `Supervisor.runtime` 的完整 `LiveDecisionSlotManager`：<br>· `isBridgeActive(E)`、`isTicketOwningCurrentTurn(E)`、`syncManagedExecutors()`<br>· 统一入口 `handleInteraction(req)`：自 `state = 'assessing'` 创建起纳入同步 CAS（`trySettle`），绝不在 `'assessing'` 调用 `fallbackToNativeUi()`<br>· `kind === 'approval'`：4 条前置硬护栏 + `JudgePort.assessApprovalRisk`（仅 `allow_once`，Fail-closed 转 `ask_human`，静默写 `audit.jsonl`）；拒绝带 `note` 时记审计并在 DSH 驱动触发 `injectRejectNote`<br>· `kind === 'question'`：`intent !== 'question'` 直转 `ask_human`；`intent === 'question'` 校验允许范围（无工作区行优雅降级仅 `'global'`）+ `JudgePort.assessQuestion` + 对合集/成员键与 `deliveredRefKeys(T) ∪ turnDeliveredRefKeys(E)` 做同步原子防重校验与占位（合集请求展开全部成员），返回 `{ kind: 'answer', answers }`（DSH `custom` 自由文本），目录只列 scope+kind 合集、兼容单条 ID，异常/混合/越权/已废弃（附 `replacedBy`）/重复同版本均 Fail-closed 转 `waiting_human`<br>· `waiting_human` 多端竞速：`'unavailable'` 保活、`downstreamAbort` 撤原生弹窗、有界 `settledApprovals` 返 `already_decided`、`timeout.hold()` 对接<br>· `req.signal` abort 按 `InteractionAbortReason` 分流：`ask_timed_out` → `continued_questions`、`timeout` → `'timed_out'`、`turn_aborted / peer_cancelled` → `'cancelled'`<br>· 控制动作结清：`settleAllForStop(E, 'reject')`、`settleAllForInterruptSteer(E)`、`settleAllForUnfollow(E)` / `settleUnownedForUnfollow(E)`（无在途单或非归属回合 `'passthrough_to_native'`）<br>· `turnDeliveredRefKeys` 生命周期：`getTurnDeliveredRefKeys(E)`、`consumeTurnDeliveredRefKeys(E)`、`clearTurnDeliveredRefKeys(E)` |
| `lib/supervisor/runtime/observed-slot.ts` | 精简 `ObservedSlotManager`（配合 Executor 统一暂停队列 `deferredEvents[]` 实现全部 6 条防竞态机制）：<br>· 短确认词预过滤（存在 `blockerOwner==='user'` 的 `blocked` 单时禁用）<br>· `slotEpoch + AbortController`（`unfollow / stop / closed` 递增并 abort）<br>· 落地双锁版本复核（`resume_existing` 必须 `withTicketLock(T) → withExecutorLock(E)` 复核 `slotEpoch + isEnrolled + !hasRunningTicket + T.status==='blocked' + blockerOwner==='user' + T.version`）并回填 `continued_questions.ticket_id`<br>· `new_task / resume_existing / ignore` 落地后释放槽位并统一交由 `TicketEngine` 排空 `deferredEvents[E]`（同回合 `steer`、`turn_end`、事后归因与后续快回合零交接竞态；`ignore` 置 `ignoringCurrentTurn` 防同回合二次分类） |
| `lib/supervisor/runtime/ticket-engine.ts` / `ticket-dispatcher.ts` / `ticket-reconciler.ts` | 模块化核心状态机（按事件路由与结算窗 / WAL 派发与原槽续跑 / 崩溃对账拆分为内聚子模块；详见 §3） |
| `lib/supervisor/runtime/plan-trigger-engine.ts` | `PlanTriggerEngine`：订阅 `onTicketSettled`（`on_tickets` 点火与 `plan_watch_degraded`）及 `onDriverReady`（`on_driver_ready` 点火）；提供 `reconcilePlansOnBoot(currentBootId)`（`on_boot`、`schedule` `ended+lastDelivery` 丢单恢复、已可执行无非终态单续推提醒）；提供 `syncPausedPlanSchedule(planId)`（持 `withPlanLock` 重读 `P.status==='paused'` 后才异步停用宿主定时任务） |
| `lib/supervisor/runtime/workspace-syncer.ts` | `WorkspaceProfileSyncer`：`syncWorkspaceProfile(locator)` 完整覆盖 6 状态幂等写回（`blocked(user_paused)` 保留 `activeProfileTicketId`、`done` 幂等落盘且跳过已取关会话、绝不覆盖用户规则/`important`/`posTags`/`negTags`） |
| `lib/supervisor/runtime/inspector-lifecycle.ts` | 系统内部 `inspector: true` 终态回收（`done / failed / cancelled` 调 `archive({ permanent: true })` 并写 `ticket.inspector_cleaned`；`blocked(user_paused)` 不回收；启动按 `inspector=1 AND inspector_cleaned_at IS NULL` 补齐） |
| `lib/supervisor/runtime/core-runtime.ts` | 统一组装对象 `CoreRuntime`，暴露所有入站入口：`submitTicketBatch`、`steerTicket`、`stopTickets`、`respondInteraction`、`applyScopeUnfollow`、`onExecutorEvent`、`onInteraction`、`reconcileDriver`、`reconcileOnBoot` 等 |

---

## 3. 核心状态机关键执行路径细则（实现防错约束）

1. **派发前核验与 `pending_dispatches` WAL + 原子 Follow**：
   - `tryAutoDispatch(T)` / `dispatchOpenTicketToExecutor(T, E)`（持 `withTicketLock(T) → withExecutorLock(E)`）：若 `hasActiveOccupancy(E)` 仅写 `ticket.queued(executorId=E)` 留 `open`；否则先跑 0-LLM 前置核验（`!archived`、`E.cwd === T.workspaceCwd`、`!(write && read-only)`、带图则 `supportsImages`）→ 写入 `pending_dispatches` → 锁内调 `driver.dispatch(E, payload)` → 成功后单同步事务删 `pending_dispatches`、提交 `ticket.dispatched`（含原子 Follow：置 `followAppliedAt=now`、上游全部 `reviewedBy='auto_thread'`、`blocked` 上游收口 `cancelled(superseded_by_follow)` 并核销 `continued_questions`）；若事务失败尽力 `driver.cancel({ removeMessageIds: [M_d], abortTurn: false })`；若投递瞬态失败且 `autoRetryCount(T) < 1` 同锁瞬态重试 1 次，硬拒直落 `open → failed`（`inspector: true` 仍触发清理）。
2. **`steer` 先投递再落库 + 三路分流**：
   - `steerTicket` 持 `withTicketLock(T) → withExecutorLock(E)` 复核 `T.status === 'running' && !activeVerdicts.has(T)`：
     - **用户 `steer`**：若 `capabilities.supportsMidTurnSteer === false` 须校验调用侧已传入经当轮人类确认的 `interruptAndContinue: true`（否则直接拒绝），并在调驱动前**先同步结清 `E` 上全部挂起 `LiveDecisionSlot`（含 `assessing`）为 `'cancelled'`**；随后统一**先调 `await driver.steer(...)`**，仅返回 `{ delivered: true }` 才同锁同步提交 `ticket.steered(M_s)` 加入 `pendingMessageIds`（提交失败尽力 `cancel({ removeMessageIds: [M_s], abortTurn: false })`）。
     - **`context_assist`**：校验 `settings.contextAssist === true`、`isClaimed(T)`、`isEnrolled(E)`、唤醒集与 `usedContextAssistTicketIds` 同步占位，附加 `[阿汐补充参考（非强制指令，以用户原话为准）]` 前缀，写 `audit.jsonl`，调 `driver.steer(..., { ifBusyOnly: true })`，**绝不写入 `pendingMessageIds`**。
3. **统一 Per-Executor 暂停队列、`activeVerdicts` 唯一退场协议 & `continueInSlot`（`auto_retry` + `request_references`）**：
   - 任意异步裁决窗（`observedSlot`、`activeVerdicts`、`postHocBusy`）期间，带外控制事件（`meta_changed / anomaly / closed`）直通，其余领域事件统一暂存进 `deferredEvents[E]`（上限 256 条，溢出置 `overflowNeedsReplay` 退回 `replaySince`）。
   - 任何路径退出 `activeVerdicts`（`TurnVerdict` 结算、`request_references`、`verdict_unavailable`、0ms 重试、`pause`、`cancel`、`closed`）均走唯一 `exitActiveVerdict` 协议，在 `withTicketLock(T) → withExecutorLock(E)` 同一次同步事务内提交工单事件并（凡 `entry.commitSeq != null`）推进 `lastObservedSeq = Math.max(lastObservedSeq, entry.commitSeq)`、移出 `activeVerdicts` 并按需清理本回合 `turnDeliveredRefKeys(E)`；解锁后排空 `deferredEvents[E]`，最后按统一槽位释放不变量执行三选一。
   - `0ms auto_retry`（覆盖投递瞬态失败、`turn_end(limit)` 及网络/429/5xx/`max_tokens` 导致的 `turn_end(error)`）与 `request_references(cognitionIds[])` 共用 `continueInSlot` + `dispatchWithWal` 原语：`request_references` 直接扫描 `deferredEvents[E]`（及 `overflowNeedsReplay` / `probe(E).status === 'busy'`）判定结算窗内是否有人类插话；有人类插话则走 `exitActiveVerdict` 落 `blocked(need_clarification)` 并排空 `deferredEvents[E]`，否则写 `pending_dispatches(payloadJson, commitSeq)` 原槽续跑。
4. **`unfollow` 延长监听门控**：
   - `isEnrolled(E) = (E.mode !== 'unfollowed')`；`isBridgeActive(E) = isEnrolled(E) || hasActiveTickets(E)`；
   - 当 `!isEnrolled(E) && hasActiveTickets(E)` 时，由 `isTicketOwningCurrentTurn(E) = (exists running T on E where isClaimed(T) && !activeVerdicts.has(T))` 判定交互归属：非归属回合直接 `passthrough_to_native` 且不转发任何 `session_user_message / session_reply`。

---

## 4. 可控仿真驱动与测试支撑规范（`test/support/`）

| 支撑模块 | 设计能力 |
|---|---|
| `test/support/sim-driver.ts` | **高保真可控 `SimExecutorDriver`（单类可配置 `'dsh' \| 'dsh:<name>' \| 'acp:<name>'`）**：<br>· **DSH 模式**：完整模拟 `nextTurn` / `nextStep` 收件箱、`agent.inject()`（不唤醒空闲会话、开放回合必在下一 step 消费）、`turn/end` 异常同步 `inbox.remove()`、`surfaceOp` 归 `internal`、`askTimed`（超时发 `InteractionAbortReason={ kind: 'ask_timed_out', callId }` + 记录 `continuedQuestions` + `answerContinuedQuestion` 补答发 `origin='continued_reply'`）、`fail_closed` 超时（`{ kind: 'timeout' }` + `hold()`）、`backgroundWork(job / subagent)` 延迟结算与 `wokeNextTurn` 控制、`selectModel` 防覆写全局默认断言。<br>· **ACP 模式**：`supportsMidTurnSteer: false`（可配）、`interruptSteer` 状态位、`session/cancel` 屏蔽内部 `cancelled` 衔接续发 `session/prompt`、可注入 `end_turn` 抢跑竞态、续发 RPC 失败钩子（验证按序发 `input_discarded → turn_end(error)`）、`$/cancel_request`（`{ kind: 'peer_cancelled' }`）、进程退出 `closed` 与临时 `unreachable`。<br>· **精确屏障（Barrier）控制**：允许测试在任意临界点暂停（如 `beforeDispatchCommit`、`beforeClaim`、`duringAssessing`、`beforeTurnEnd`、`duringTurnVerdict`、`duringObservedClassify`、`duringInterruptCancel`），确定性注入并发 Chat 操作或第二个 Executor 事件。 |
| `test/support/fake-ports.ts` | 可编程 `FakeJudgePort`（可设屏障、故障、JSON 损坏、记录完整入参供断言）、`FakeHostSchedulePort`、`RecordingChatOutboundPort`（自动维护 `messageId → wakePlanIds[] / wakeTicketIds[]` 与 `usedContextAssistTicketIds` 模拟验证）、`ManualClock`（单调自增毫秒时钟，零墙钟依赖）。 |
| `test/support/oracle.ts` | **全系统不变量校验器 `assertSystemInvariants(runtime, storage)`**：在任意测试节点断言 `verifyLogProjections()` 100% 通过、每执行者最多 1 张 `running` 单、`open + executorId` 严格按 `createdAt` 排队、非 `running` 单无残留 `pendingMessageIds / backgroundWorkIds`、`continued_questions` 无孤儿残留等。 |

---

## 5. 全覆盖测试矩阵（按测试文件与具体用例规划）

要求实现全部 **14 个测试套件**（均通过 `node:sqlite` + 真实临时目录 `<tmp>/riaRoot` + 编译后 `dist/` 运行）：

1. **`test/core/01-static-guards.test.mjs`（工程与红线守卫）**
   - 静态扫描 `lib/**/*.ts`：禁止 `setTimeout` / `setInterval`、禁止 `@ts-nocheck` / `@ts-ignore`、禁止 `sessionController.selectModel`、禁止跨层反向 `import`（验证 `storage` 零业务依赖、`executor` 零 `storage/supervisor` 依赖、`supervisor` 不直接导入 `chat/board/channels`）。
2. **`test/core/02-storage-and-logs.test.mjs`（持久化、外键、重放与日切日志）**
   - `RiaStorage.transaction()` / `updateStateConfig()` 拒绝 `AsyncFunction` 与异步返回值；
   - `ticket_events` / `cognition_events` 物理触发器拦截直接 `UPDATE / DELETE`；
   - `commitTicketBatch` 同事务直读 `plans.notes` 固化不可变 `planNotes`（对 `plans` 表 0 写入），`expectedVersions` 乐观锁碰撞整批回滚；
   - `Cognition.important` 权限护栏（`inspector_onboard / inspector_audit` 置 `important=true` 或修改 `source='user'` 抛错）；
   - `rebuildProjectionsFromLog()` 在 `PRAGMA foreign_keys = ON` 且存在 `continued_questions(ticket_id IS NOT NULL)`、循环前向引用的 `cognitions.replaced_by`、`workspaces.active_profile_ticket_id`、`reflection_runs.ticket_id` 时单事务无损重建，`verifyLogProjections()` 通过；
   - `daily-logs.ts`：`redact` 密钥脱敏、32 KiB 截断、`maintainDailyLogs` `node:zlib` zstd 压缩历史日、透明解压读取、按自定义 `settings.logRetentionDays` 清理过期目录。
3. **`test/core/03-locks-and-rules.test.mjs`（单向锁序与纯派生规则）**
   - `AsyncLocalStorage` 断言：正序 `plan → ticket → executor` 通过；逆序 `executor → ticket`、`ticket → plan`、`executor → plan` 及同层嵌套 `ticket(A) → ticket(B)` 立即抛错；
   - `rules.ts` 全边界：`blockerOwner`（8 种）、`workspaceProfileStatus`、`normalizeCwd`（非本机不调用 `realpathSync`）、`deliveredRefKeys(T)` 穿过 `auto_retry` 并在 `reopen / human_direct` 清零、`needsReview(T)` 分叉与汇合、状态字段正交不变量全否定测试。
4. **`test/core/04-brief-and-phase-b.test.mjs`（`brief-builder` 与纯函数 `resolveExecutor`）**
   - `brief-builder`：`important=true` 内联 + 项目概览单条与按 scope+kind 自动分组的可用参考资料目录（项目概览以 `REF-overview-<workspaceId>` 单条展示、不再归入合集；目录列项目概览与合集 ID/标题/成员数/`updatedAt`，不逐条列成员；兼容单条 ID 精确索取）；`user` 与他项目条目绝不泄露；跨执行者 3 跳祖先摘要 + `write` 残留核查；`retryMode === 'in_slot_transient'` 仅发瞬态极简句、`blocked_resume` 仅发「继续刚才的任务」+ 截断增量，首次派发/换执行者/reopen 仍完整；
   - `resolveExecutor` P1..P6 全部命中分支；`update / reopen` 原存活执行者前置复用；`write + read-only` / `图片 + supportsImages=false` 硬拒绝（不可盲目破例）vs `negTags` 语义破例；临时 `danger-full-access` 执行者自动派活隔离。
5. **`test/core/05-ticket-basic-sm.test.mjs`（6 状态全覆盖与常规流转）**
   - `open → running(!isClaimed) → running(isClaimed) → done` 正常结算、`needsReview`、末端待阅、`mark_reviewed`；
   - `open → failed` 投递硬拒（含 `inspector: true` 仍触发清理）；
   - `TurnVerdict` 判 `blocked(need_clarification)` / `failed` / `verdict_unavailable`（Fail-closed 推进水位释放槽位）；
   - `reopen` 恢复 `failed / cancelled → open`（保留 `attempts[]` 与 `latestReply`、重置 `autoRetryCount`；有已生效 `follows` 时拒绝 `reopen`）；
   - `update` 在 `blocked → open` 清除 `blocker* / reviewed*` 并注入一次性 `retryNote`（派发消费后清 `null`）；
   - 0ms 瞬态原槽重试：投递瞬态失败重试 1 次；`turn_end(error)` 瞬态错原槽重试 1 次（发极简续跑句）、第 2 次失败落 `failed` + `executor_interrupted`。
6. **`test/core/06-dispatch-and-claim-races.test.mjs`（派发与未领期 `!isClaimed(T)` 交错组合）**
   - `pending_dispatches` 先写后 `driver.dispatch` 再落库，事务失败补偿 `cancel({ removeMessageIds })`；
   - `E` 正运行前序人类闲聊，`T` 入队待领 `!isClaimed(T)` 期间交错接入：
     1. 前序人类 Turn `turn_end(completed / aborted / error)` → 不结算 `T`、不重试 `T`，照常触发前序回合 `session_reply` 与事后归因；
     2. 原生人类再发 `input_committed(origin='human')` → `session_user_message` **不带 `runningTicketId`**；
     3. Chat 发用户 `steer(M_s)` → `queue` 在 `M_d` 之后不打断人类回合；
     4. 用户清队 `input_discarded(M_d)` → `blocked(environment_lost)` 释放槽位唤醒后续；
     5. `anomaly('idle_without_turn_end')` + `M_d ∈ pendingInputIds` → 摘除并 0ms 补发（上限 1 次）；
     6. `stop(pause)` / `stop(cancel)` 在 `!isClaimed(T)` 时 → 清 `M_d` 且 **必须唤醒同 `E` 排队 `open` 单**（不转 `executor_interrupted`）。
7. **`test/core/07-steer-assist-and-acp-interrupt.test.mjs`（中途 `steer`、`context_assist` 与 ACP `interruptAndContinue` 全组合）**
   - **用户显式 `steer`**：
     - `driver.steer()` 失败 / 返回 `{ delivered: false }` → **绝不写入 `pendingMessageIds`**，`turn_end` 正常结单不死锁；
     - `steer` 在 `turn_end` 前入槽 → 首轮 `turn_end` 因 `pendingMessageIds` 非空暂缓结单，领取 `M_s` 后次轮 `turn_end` 才走 `TurnVerdict`；
     - `steer` 在 `activeVerdicts` 结算窗到达 → 拒绝不污染当前结算；
     - `TurnVerdict` 收到 `origin ∈ {'human', 'ria_steer', 'ria_forward'}` 修正意图后按新意图裁决。
   - **原生人类 `steer` 撞上 `activeVerdicts` 窗**：
     - 窗口期 `input_committed(origin='human')` 暂存 `deferredEvents[E]`，`TurnVerdict` 退场推进 `lastObservedSeq` 后排空进入 `observedSlot`（绝不误标旧单 `runningTicketId`）。
   - **`context_assist`**：
     - 全部 Level 1 拦截组合：`!contextAssist`、`!isClaimed(T)`、`T ∉ activeTurnWakeTicketIds`、`!isEnrolled(E)`、`T ∈ activeVerdicts`、同回合并发双调（`usedContextAssistTicketIds` 仅放行 1 条）；
     - DSH 开放回合 `agent.inject()` 成功送达：`origin='ria_steer'` 不回推 `session_user_message`、`TurnVerdict` 豁免未采纳参考；
     - 异常 `turn/end(aborted | error | blocked)` 回调内同步 `inbox.remove(M_s)` 清理残留、不泄入下轮、不伪造 `input_discarded`、审计记录 `discarded_on_turn_end`；
     - 空闲会话 & ACP `supportsMidTurnSteer=false` → `{ delivered: false }` 零唤醒、零打断。
   - **ACP `supportsMidTurnSteer === false` `interruptAndContinue`**：
     - 无当轮确认拒绝（不复用历史回合旧确认）；
     - 确认后先结清挂起 `LiveDecisionSlot(assessing | waiting_human)` 为 `'cancelled'` 再发 `session/cancel`；
     - 内部 `cancelled` 吞掉不发 `turn_end(aborted)`，工单全程 `running`、同 `E` 排队单不转 `executor_interrupted`；
     - 覆盖 `end_turn` 抢跑竞态、并发二次 `steer` 拒绝 `interrupt_in_progress`、续发 `session/prompt` 失败按序发射 `input_discarded(M_s) → turn_end(error)`（不死锁）、以及外部 `stop()` 中途介入清除 `interruptSteer` 让位。
8. **`test/core/08-interactions-and-references.test.mjs`（`LiveDecisionSlot`、多端竞速、`continued_questions` 与参考资料按需交付）**
   - `assessing` 阶段绝不调 `fallbackToNativeUi`；`assessApprovalRisk` 4 条硬护栏 + `observeAutoApprove` 全局开关；DSH `reject(note)` 同回合 `agent.inject()`；
   - `assessQuestion`：覆盖 `ria / observed`、`dispatch / observe`（不受 `observeAutoApprove=false` 阻断）、无工作区行降级 `'global'`、同步原子占用 `turnDeliveredRefKeys(E)` 防并行/重复同版本死循环、更新 `version` 允许重取、混合问题/越权/`retired`（带 `replacedBy`）Fail-closed 转 `waiting_human`；
   - 多端竞速 CAS：`chat` 胜出撤原生弹窗、原生胜出返回 `already_decided`、`'unavailable'` 保活、`fail_closed` 超时与 `timeout.hold()`、`assessing` 期 abort 按 `InteractionAbortReason` 精确分流；
   - `continued_questions`：`askTimed` 超时落库（`ticketId != null` 与 `ticketId === null`）；`continued_reply` 严格按 `withTicketLock → withExecutorLock` 执行，原单 `running` 直接补答、原单 `blocked` 且 `E` 空闲原地拉回 `running`、**`E` 跑无关 `T2` 时 Chat 端与原生 UI 端双双阻止串台**；
   - `TurnVerdict.request_references`：跨 `assessQuestion → TurnVerdict` 合集与单条兼容合并去重、原槽连续交付（含接 `auto_retry`）、窗内人类插话落 `latestReply + blocked(need_clarification)` + `replaySince`、投递失败落 `blocked(environment_lost)`。
9. **`test/core/09-observed-slot-and-attribution.test.mjs`（`observedSlot` 6 条防竞态机制与事后归因）**
   - 短确认词预过滤（无 `blocked(user)` 跳过发 `session_user_message`；有 `blocked(user)` 进入分类）；
   - `deferredEvents[E]` 排空补推分类窗内同回合追加的 `origin='human'` 中途 `steer`（`session_user_message(..., runningTicketId)`，排除 `ria_forward`）；
    - 分类未返先 `turn_end` + 后续快回合排队（`deferredEvents[E]` 保序暂存）→ `observedSlot` 落地后自动排空 `turn0` 的 `turn_end` 进 `activeVerdicts`，`TurnVerdict` 退场后再消费 `turn1`，零丢失、零交接竞态；
   - `ignore` 带事后归因候选时不早推 `lastObservedSeq`，归因 `done / failed / blocked / unrelated` 全分支；
   - `resume_existing` 与并发 Chat `update / cancel / pause` 竞态（`slotEpoch` / `version` 漂移安全降级 `ignore`）；
   - `unfollow / stop` 递增 `slotEpoch + abort()` 防幽灵单；分类抛错 `try/finally` 释放槽位并 `wakeExecutorQueue(E)`；未建单先 `askTimed(ticketId=null)` 后分类建单自动回填 `ticket_id`。
10. **`test/core/10-queue-follow-stop-unfollow.test.mjs`（排队、改派、原子 Follow、叫停急停与取关延长监听）**
    - FIFO 排队、`update` 改目标保队序 vs 改派清空 `executorId` 重派 vs 版本竞态拦截；`meta_changed(cwd / sandboxMode / archived)` 与 `wakeExecutorQueue` 前置核验拦截；
    - 原子 Follow：排队期/派发失败零污染上游；投递成功同事务冻结 `followAppliedAt`、`blocked → cancelled(superseded_by_follow)`（保 `latestReply` + 核销 `continued_questions`）、`failed` 保原态禁 `reopen`、分叉不误伤兄弟叶节点；
    - `stop(pause / cancel)` 覆盖 `ticket / executor / workspace / all`：阶段 A 先冻 `open` 与执行中 `active Plan`（不动 armed `firedAt===null` 计划）防阶段 B `executor_interrupted` 覆写、不回收 `inspector: true`、`activeVerdicts` 命中传 `abortTurn: false`（`scope='ticket'`）、迟到 `turn_end(aborted)` 幂等忽略；`pause` 异步停用 `scheduleId` 持 `withPlanLock` 重读复核 `paused`；
    - `unfollow` 延长监听：`isTicketOwningCurrentTurn(E)` 仅桥接已有在途单回合，无关人类消息/回复/审批全部 `passthrough_to_native` 不转发，末单结算自动摘桥；无在途单时待批 `LiveDecisionSlot` 静默 `'passthrough_to_native'`。
11. **`test/core/11-background-plans-and-syncer.test.mjs`（后台工作、`PlanTriggerEngine`、`WorkspaceProfileSyncer` 与 `Inspector` 回收）**
    - `backgroundWorkIds`（job + subagent）：部分结算留 `running`、`wokeNextTurn=true` 等下轮 `turn_end`、`wokeNextTurn=false && idle` 触发单次 `TurnVerdict(allowWaitingBackground=false)` 且落库前不丢状态锚点；
    - `PlanTriggerEngine`：`on_tickets` 全通过点火 vs 退化告警 `plan_watch_degraded`、`on_driver_ready` 点火、`schedule` 与 `on_boot`；
    - `WorkspaceProfileSyncer`：`onTicketSettled` 6 状态幂等同步（`blocked(user_paused)` 保锚点、跳过已取关会话、绝不覆写用户锁定标记）；
    - `Inspector` 终态回收（`done / failed / cancelled` 清理并落 `ticket.inspector_cleaned`，`blocked(user_paused)` 不清理）。
12. **`test/core/12-crash-recovery-reconcile.test.mjs`（崩溃重启与断线重连全场景 `reconcileDriver / reconcileOnBoot`）**
    - DSH `pending_dispatches` 崩溃（含 `payloadJson + commitSeq` 的 `auto_retry` 与 `reference_delivery`，以及消息已被领取落入 `replaySince` 但未 `completeDispatch` 时的防双发恢复）；
    - ACP `pending_dispatches` 崩溃 Fail-closed；
    - 远程 `'dsh:<name>'` `unreachable` 保留 `running` 与 `pending_dispatches`、重连 `onDriverReady` 无损追平 vs 未注册 `'acp:<name>'` 启动 Fail-closed；
    - `activeVerdicts` 窗内崩溃（因未推进 `lastObservedSeq`，重启 `replaySince` 必补结 `TurnVerdict`）；
    - `turn_end(interrupted)` 直落 `environment_lost`；
    - `continued_questions` 双向对账补齐；漏回收 `inspector=1 AND inspector_cleaned_at IS NULL` 补齐；闲置已纳管会话 `lastObservedSeq` 对齐；`open(executorId=null)` 搁浅单捞起；`schedule` `ended + lastDelivery` 丢单恢复；`WorkspaceProfileSyncer` 启动补落盘。
13. **`test/core/13-end-to-end-case-scenarios.test.mjs`（端到端核心场景闭环）**
    - 用状态机 + 仿真驱动完整跑通核心案例流：单单派发与返工 Follow、排队与改派、阻塞原地回答 vs Follow 收口、急停全停再恢复、原生直发建单与中途 `steer` 插话、跨驱动并行与参考资料目录多轮按需交付。
14. **`test/core/14-fuzz-state-machine-interleaving.test.mjs`（多回合随机并发事件交错 Fuzz 压测）**
    - 使用固定种子的伪随机生成器（可 100% 复现），在多个工作区、多个执行者（混跑 DSH 与 ACP 驱动）、多张并发工单上随机交错触发：
      - Chat 动作：`create` / `Follow` / `update` / `reopen` / `steer(user)` / `steer(context_assist)` / `stop(pause|cancel)` / `respond` / `unfollow` / `re-enroll`；
      - Executor 事件：`claim` / `human_steer` / `short_reply` / `approval` / `question` / `askTimed_timeout` / `background_settled` / `turn_end(completed|aborted|error|interrupted)` / `meta_changed` / `anomaly` / `crash_and_reconcileOnBoot`。
    - 每步及结束排空后执行 `assertSystemInvariants`：校验 `verifyLogProjections()`、单执行者最多 1 张 `running` 单、队列严格保序、零死锁、全部非暂停/非卡点工单最终稳定收敛。

---

## 6. 第一步验收标准

全部满足以下条件方可视为第一步完成并进入后续阶段（LLM `judge/` 与 `DshSessionDriver` 真实宿主适配）：
1. `npm run typecheck`（`"strict": true`）**0 错误**；
2. `npm run build` 成功产出 `dist/`（无手改 `dist/` 残留）；
3. `npm test` 跑通全部 14 个核心测试套件 **0 失败、0 跳过**；
4. 静态守卫确认 `lib/` 下 **0 个** `setTimeout` / `setInterval`、**0 个** `@ts-nocheck` / `@ts-ignore`、三层单向依赖 100% 纯净；
5. `verifyLogProjections()` 与 `rebuildProjectionsFromLog()`（`PRAGMA foreign_keys = ON`）在全量测试后 100% 通过。
