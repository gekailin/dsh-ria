# dsh-ria 全新重写实施路线图（临时文件，完成后删除）

> **临时文件说明**：本文件仅用于记录全新重写期间的阶段排期与验收里程碑，不属于长期架构规范；全部阶段完成并稳定后删除。
> **设计依据**：[总体架构](architecture.md) · [核心设计](core/storage-and-model.md) · [外围设计](peripheral/chat-and-tools.md) · [案例 01–10](cases/README.md)

按模块从核心底座向外围逐层重写，每步独立可测，全程保持 `npm run typecheck` 0 错误与 `npm test` 全部通过（测试通过顶层 `riaRoot` 指向临时目录直接验证真实 `<riaRoot>/state.sqlite`）：

## 阶段 1：核心底座层 —— `lib/storage/` + `lib/executor/`
- 按 [storage-and-model.md](core/storage-and-model.md) 从零搭建 `lib/storage/`（洁净 `state.sqlite` schema、严格同步 `transaction()` 与 `commitTicketBatch`、`rules.ts` 纯不变量校验、全量 repo 与日切日志）；
- 按 [executor-driver.md](core/executor-driver.md) 从零搭建 `lib/executor/`（`ExecutorDriver` 契约、`canonicalCwd` 严格 exact 匹配、`DshSessionDriver` 4 路事件捕获、驱动内封装 `dispatched` 期 `steer` 与 `cancel` 收件箱清理、零定时器 `LiveDecisionSlot` 同步 CAS 与无前端 `'unavailable'` 保活、`continued` 续答与 `unfollow` 安全脱钩）；
- 建立静态目录 import 红线单测。

## 阶段 2：核心控制面 —— `lib/supervisor/`（`judge/` + `runtime/` + `inspector/`）
- 按 [supervisor-control.md](core/supervisor-control.md) 实现 `Supervisor.judge`（二元 Intent Gate、Gate & Phase A、纯函数 Phase B 6 级 `resolveExecutor`、`TurnVerdict` 含事后归因选项 B 与 Fail-closed、4 条硬护栏 + 透传 `AbortSignal` 的轻量 LLM 审批风险评估）；
- 按 [ticket-executor-sm.md](core/ticket-executor-sm.md) 实现 `Supervisor.runtime`（纯通用 6 状态 Ticket 子系统、单向毫秒级双锁、`pendingMessageIds` 单调匹配、先投递后同事务提交 `dispatched` + 执行期原子 Follow、SQLite 原生同 Executor FIFO 排队、`observedPending` 槽实时直发建单、`pause / cancel` 4 道防跑偏护栏、`reconcileOnBoot` 全量对账、通用 `autoArchive` 与一次性只读 `inspector` 模板）；
- 按 [memory-and-inspector.md](peripheral/memory-and-inspector.md) 实现 Workspace 幂等 `syncWorkspaceProfile` / `ensureWorkspaceRecon`、单表记忆直写与 `pending_review` 草稿审查、以及 `Inspector onboard / audit`（对接 DSH 原生 `scheduler`）。

## 阶段 3：外围人机界面与通道 —— `lib/chat/` + `lib/board/` + `lib/channels/` + `lib/bootstrap.ts`
- 按 [chat-and-tools.md](peripheral/chat-and-tools.md) 实现 `lib/chat/`（`RecentUserBuffer` 内存热更新 + 重启冷回填、6+1 收敛工具面 + 独立宿主只读工具、统一通知与审批渲染）；
- 按 [board-channels-acp.md](peripheral/board-channels-acp.md) 重写全 TypeScript 看板（纵向 Thread 视图、仅末端待阅、审批卡直连 `LiveDecisionSlot`、「说」带锚点走 Chat 标准流程）；
- 接入外部消息通道（微信/QQ）并完成 `lib/bootstrap.ts` 极薄入口装配，清理旧版残留源码。

## 阶段 4：外部执行器扩展 —— `lib/executor/acp/`
- 按 [board-channels-acp.md](peripheral/board-channels-acp.md#3-外部-acp-agent-驱动扩展libexecutoracp阶段-4) 与 [acp-dsh-executor.md](research/acp-dsh-executor.md) 实现 ACP v1 stdio Client + `AcpDriver`（驱动内 `pendingSteers[]` 追跑、强制权限 `allow_once`、崩溃 `closed` 结算与 `unfollow` 子进程释放），与 DSH 达成 100% 对称调度。
