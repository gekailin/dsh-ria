# dsh-ria 全新重写实施路线图（临时文件，完成后删除）

> **临时文件说明**：本文件仅用于记录全新重写期间的阶段排期与验收里程碑，不属于长期架构规范；全部阶段完成并稳定后删除。
> **设计依据**：[总体架构](architecture.md) · [核心设计](core/storage-and-model.md) · [外围设计](peripheral/chat-and-tools.md) · [案例 01–10](cases/README.md)

按模块从核心底座向外围逐层重写，每步独立可测，全程保持 `npm run typecheck` 0 错误与 `npm test` 全部通过（测试通过顶层 `riaRoot` 指向临时目录直接验证真实 `<riaRoot>/state.sqlite`）：

## 阶段 1：核心底座层 —— `lib/storage/` + `lib/executor/`
- 按 [storage-and-model.md](core/storage-and-model.md) 从零搭建 `lib/storage/`（洁净 `state.sqlite` schema、严格同步 `transaction()` + 乐观 `version` + `commitTicketBatch`、`workspaces UNIQUE(host_id, cwd)` 与 `executors` `driverId/hostId`、`tickets` `workspaceHostId/workspaceCwd` 与 `dispatchSpec.driverId`、真正 6 状态与 `preferredExecutorId / executorId` 解耦、`claimedSeq`、`pendingDispatch`、`backgroundJobIds`、`pendingInteractions[]`、`latestReply / AttemptRecord.finalReply`、强类型 `blockerCode + blockerMessage`、持久化 `settings.debugToolsEnabled`、纯自然语言 `cognition_entries`、`rules.ts` 纯不变量校验、全量 repo 与日切日志）；
- 按 [executor-driver.md](core/executor-driver.md) 从零搭建**极薄纯传输层** `lib/executor/`（`ExecutorDriver` / `ExecutorRegistry` / `WorkspaceLocator(hostId, cwd)` / `SessionSnapshot` / `DispatchPayload` / `setInteractionBridge` 契约、按 `hostId` 分流的严格 `(hostId, cwd)` exact 匹配、`probe()` `wakePending + queuedMessageIds + activeJobs(startedAt, toolCall)`、`job_registered / job_settled` 携带 `toolCall` 与 `user_message.isHumanDirect` 精准区分、`DshSessionDriver` 4 路事件捕获、无状态 `steer(mode)` 与非阻塞 `cancel({ removeMessageIds, killJobIds, abortTurn })`、waterfall 极薄透传含 `ASK_TIMED_OUT` `continued` 与 `bridge.signal` 隔离句柄上抛——0 业务状态、0 `TaskBrief` 渲染、0 `LiveDecisionSlot`）；
- 建立静态目录 import 红线单测。

## 阶段 2：核心控制面 —— `lib/supervisor/`（`judge/` + `runtime/` + `inspector/`）
- 按 [supervisor-control.md](core/supervisor-control.md) 实现 `Supervisor.judge`（分层 Gate：0 LLM 硬规则快门禁 + 二元语义 LLM 门禁 + 读时前置版本摘要防并发漂移；Gate & Phase A 直接结合自然语言规则产出 `dispatchSpec`；纯函数 Phase B 6 级 `resolveExecutor`；`TurnVerdict` 含 `waiting_background(waitJobIds)` 有界重判识别、事后归因选项 B 与 Fail-closed；4 条硬护栏 + 透传 `AbortSignal` 的轻量 LLM 审批风险评估）；
- 按 [ticket-executor-sm.md](core/ticket-executor-sm.md) 实现 `Supervisor.runtime`（`brief-builder` 渲染、零定时器 `LiveDecisionSlot` 同步 CAS 多端竞速 / `'unavailable'` 保活 / `isBridgeActive` 桥接与 `ASK_TIMED_OUT` `continued`、纯通用 6 状态 Ticket 子系统 + `onTicketSettled`、单向毫秒双锁 `withTicketLock → withExecutorLock` 含 `AsyncLocalStorage` 锁序防死锁断言 + 乐观 `version`、`verdictPending` 锁槽解耦、`claimedAt/claimedSeq` 回合归属铁律、`backgroundJobIds` 按本尝试 `toolCall` 归属占槽 + `queueMicrotask` 无唤醒有界兜底、`pendingMessageIds` 单调匹配、`pendingInteractions[]` 并行多请求、完整回复落盘 `Ticket.latestReply` / 未建单原生直发 `session_user_message`（`forward` 不回声）/ 未收录回复 `session_reply`、`pendingDispatch` 持久化意图先写再投递后同事务提交 `running(claimedAt=null)` + 执行期原子 Follow、纯净 SQLite FIFO 排队与统一槽位释放不变量、0ms 极简续跑瞬态重试、`observedSlot` 实时直发建单与 `blocked(user)` 双锁版本复核原地续跑 6 条防竞态机制含 `deferredTurns` 队列、宿主归档自动置 `unfollowed`、`ria_chat_stop` 4 道防跑偏护栏、`reconcileOnBoot` 全量对账含 `pendingDispatch` 优先对账、仅 `createdBy==='ria'` 生效的 `autoArchive` 与一次性只读 `inspector` 模板）；
- 按 [memory-and-inspector.md](peripheral/memory-and-inspector.md) 实现 `WorkspaceProfileSyncer`（订阅 `onTicketSettled` 幂等 `syncWorkspaceProfile` 含 `blocked` 分支，不进入 Resolve）/ `ensureWorkspaceRecon`、纯自然语言单表记忆直写与 `pending_review` 草稿审查、以及 `Inspector onboard / audit`（对接 DSH 原生 `scheduler`）。

## 阶段 3：外围人机界面与通道 —— `lib/chat/` + `lib/board/` + `lib/channels/` + `lib/bootstrap.ts`
- 按 [chat-and-tools.md](peripheral/chat-and-tools.md) 实现 `lib/chat/`（`RecentUserBuffer` 内存热更新 + 重启冷回填、7+1 收敛核心工具面含独立 `ria_chat_stop` 与无 TTL `ria_chat_debug`、统一宿主只读 `ria_host_query`、Ticket `latestReply` 统一如实转告、未建单原生直发 `session_user_message` 知情同步与未收录回复 `session_reply` 渲染）；
- 实现低耦合外围 `lib/todo/`（`todo-repo.ts` + `ria_chat_todo`，与 Ticket 调度器物理隔离、永不自动派发）；
- 按 [board-channels-acp.md](peripheral/board-channels-acp.md) 重写全 TypeScript 看板（纵向 Thread 视图、`claimedAt / backgroundJobIds / verdictPending` 阶段展示、工单详情展示 `latestReply`、仅末端待阅、独立待办清单面板、审批卡直连 Supervisor `LiveDecisionSlot`、「说」带锚点走 Chat 标准流程）；
- 接入外部消息通道（微信/QQ）并完成 `lib/bootstrap.ts` 极薄入口装配，清理旧版残留源码。

## 阶段 4：外部执行器扩展 —— `lib/executor/acp/`
- 按 [board-channels-acp.md](peripheral/board-channels-acp.md#3-外部-acp-agent-驱动扩展libexecutoracp阶段-4) 与 [acp-dsh-executor.md](../reports/research/acp-dsh-executor.md) 实现多实例本地/远程 ACP v1 Client + `AcpDriver`（接入 `ExecutorRegistry`、单实例 1:N 多会话多 `cwd` 并发、`(hostId, cwd)` 隔离、动态能力协商与 `configOptions`、`pendingSteers[]` 追跑、非阻塞 `cancel`、权限经 `setInteractionBridge` 强制 `allow_once`、断连按 `driverId` 扇出 `closed`、会话级与传输级 `unfollow` 解耦、远程 `mode='plan'` 分档摸底、以及外围只读会话回查工具的 `session/load` 适配），与 DSH 达成 100% 对称调度。
