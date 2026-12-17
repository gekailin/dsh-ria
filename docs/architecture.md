# dsh-ria 总体架构设计（Chat / Supervisor / Executor）

> **基线**：对齐根目录 [DESIGN.md](../DESIGN.md) 的 5 条核心原则与 [AGENTS.md](../AGENTS.md) 的工程红线（全 TypeScript、零定时器、靠机制不靠看门狗）。
> **全新重写**：不承载旧版数据迁移与历史兼容包袱（无 Advisor、无 Sage、无直管工作 Executor、无 `autoTags`、无 `ria.json`/`state.json` 镜像、无旧工具别名、无 `dsh-mnemon` 外部依赖）。

---

## 1. 文档导航（总体 / 核心 / 外围 / 案例）

架构文档按耦合度清晰分为**总体架构、核心设计、外围设计、端到端案例库**四层，阅读与实现时各司其职：

| 层级 | 文档 | 定位与覆盖内容 |
|---|---|---|
| **总体架构** | [architecture.md](architecture.md)（本文） | 三层全景、静态依赖红线、全局工程红线与文档总导航 |
| **核心设计**（`docs/core/`） | [storage-and-model.md](core/storage-and-model.md) | `lib/storage/` 唯一 SQLite 实现、`state.sqlite` 领域模型、同步事务与 `commitTicketBatch`、纯规则不变量 |
| **核心设计**（`docs/core/`） | [executor-driver.md](core/executor-driver.md) | `lib/executor/` 抽象契约、严格 `exact` cwd、三态能力矩阵、DSH/ACP 对称封装与 5 道无遗漏事件闭环 |
| **核心设计**（`docs/core/`） | [ticket-executor-sm.md](core/ticket-executor-sm.md) | 6 状态 Ticket × Executor 联动状态机、`pendingMessageIds` 单调匹配、双锁 0 LLM、SQLite 排队、实时直发建单与事后归因 |
| **核心设计**（`docs/core/`） | [supervisor-control.md](core/supervisor-control.md) | 二元 Gate 先展开再审核、Phase A/B 纯函数 6 级选人、跨仓 DAG、执行期原子 Follow、并发写防撞、`pause/cancel` 叫停体系、审批 4 条硬护栏与 `LiveDecisionSlot` |
| **外围设计**（`docs/peripheral/`） | [chat-and-tools.md](peripheral/chat-and-tools.md) | `lib/chat/` 装配、`RecentUserBuffer`、6+1 收敛工具面与宿主只读工具分离边界 |
| **外围设计**（`docs/peripheral/`） | [memory-and-inspector.md](peripheral/memory-and-inspector.md) | 单表记忆按需注入矩阵、工作区 Lazy 摸底（`syncWorkspaceProfile` 幂等闭环）、DSH `scheduler` 定期反思与 `pending_review` 经验草稿 |
| **外围设计**（`docs/peripheral/`） | [board-channels-acp.md](peripheral/board-channels-acp.md) | 看板 Thread UI（不做免 Gate 快通道）、微信/QQ 外围通道边界、阶段 4 ACP v1 扩展接入 |
| **场景案例库**（`docs/cases/`） | [案例 01–10 索引](cases/README.md) | 覆盖接管、派单、串行/Follow、异常接棒、原文直转、关注/取关、记忆反思、审批提问、排队并发写、叫停暂停全场景 |

---

## 2. 三层总体架构全景

系统由严格单向依赖的三层业务模块加统一存储抽象层组成：

```text
                       用户（Web GUI / 微信 / QQ / 看板）
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  1. Chat 层  lib/chat/                                   [外围设计]      │
│  · 全局唯一面对用户的常驻 DSH 会话（自然语言沟通、澄清、汇报、呈现选项）   │
│  · RecentUserBuffer：内存实时维护用户近期原话（仅冷启动/重启回填一次）     │
│  · 6 核心正交业务工具 + 1 调试工具；所有写操作提交声明式 Intent，          │
│    禁止直写 DB、禁止直连 Executor                                        │
└─────────────────────────────────────┬───────────────────────────────────┘
                                      │ 声明式 Intent（含可选 chatContext）+ 只读投影
                                      ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  2. Supervisor 层  lib/supervisor/                       [核心 + 外围]   │
│  ├─ judge/      纯裁决层（无状态、对库 0 写入、纯单测可覆盖）              │
│  │   · Intent Gate（先展开再审核，二元裁决 approve / reject）             │
│  │   · Phase A：Workspace 裁决 + Topic 归属/标题 + 同仓写冲突识别         │
│  │   · Phase B：纯函数 resolveExecutor（6 级确定性漏斗，同步/异步共用）   │
│  │   · Turn Verdict：回合结算 + 顺带 Topic 标题 + 事后归因（选项 B）      │
│  │   · Approval Risk：4 条硬护栏 + 轻量 LLM 评估（透传 AbortSignal）      │
│  ├─ runtime/    确定性控制面与纯通用 6 状态 Ticket 子系统                 │
│  │   · 单向毫秒级双锁（0 LLM 持锁）+ 统一批量事务 commitTicketBatch        │
│  │   · 执行期原子 Follow（先投递后提交）+ SQLite 原生同 Executor FIFO 排队 │
│  │   · observedPending 实时直发建单 + pause/cancel 防跑偏护栏             │
│  │   · LiveDecisionSlot 零定时器多端审批/问答竞速 + reconcileOnBoot 对账  │
│  └─ inspector/  一次性只读 Inspector 模板（复用通用 Ticket 子系统）        │
│      · onboard（跨工作区并行只读摸底 + syncWorkspaceProfile 幂等闭环）    │
│      · audit（DSH 原生 scheduler 定期反思：唯一周期任务，经验先审后入库）  │
└─────────────────────────────────────┬───────────────────────────────────┘
                                      │ ExecutorDriver 统一抽象接口
                                      ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  3. Executor 层  lib/executor/                           [核心设计]      │
│  ├─ DshSessionDriver （标准无侵入 DSH 会话：用户已有或 Ria 按需新建）      │
│  └─ AcpDriver        （外部 ACP v1 Agent，如 OpenCode / Gemini CLI）     │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 3. 目录划分与静态依赖红线

以静态 import 边界单测在 `npm test` 中强制锁死单向依赖，严禁跨层直连与循环依赖：

| 目录 | 层次归属 | 定位与职责 | 允许依赖 | 禁止依赖 |
|---|---|---|---|---|
| `lib/storage/` | **核心底座** | `RiaStorage` 严格同步事务接口、纯规则不变量、唯一 SQLite 实现 `state.sqlite` | Node 标准库 | `chat` / `supervisor` / `executor` / DSH sessionController |
| `lib/executor/` | **核心底座** | `ExecutorDriver` 抽象、DSH/ACP transport 封装、事件归一化、单调 seq 捕获、`LiveDecisionSlot` | `lib/storage/`（仅类型）、宿主 sessionController / ACP stdio | `lib/chat/`、`lib/supervisor/`、直接改写工单状态 |
| `lib/supervisor/` | **核心控制面** | `judge/`、`runtime/`、`inspector/`、审批协调与工作区摸底同步 | `lib/storage/`（`runtime` 读写、`judge` 只读）、`lib/executor/`（**仅通过抽象接口**） | `lib/chat/`、直接写 SQL、直接触碰 DSH `agent.inbox` 或 ACP 子进程 |
| `lib/chat/` | **外围交互** | Chat 会话装配、`RecentUserBuffer`、6+1 工具注册、对人通知与待批渲染 | `lib/supervisor/`（Intent 提交 + 只读投影）、`lib/storage/`（只读） | `lib/executor/`、直写 SQLite、直接 `injectUserMessage` |
| `lib/board/` | **外围交互** | 看板投影、Thread 树构建、HTTP/SSE 接口与全 TypeScript 前端 UI | `lib/supervisor/`（读投影 + 审批槽入口）、`lib/chat/`（带锚点送入 Chat）、`lib/storage/`（只读） | `lib/executor/` |
| `lib/channels/` | **外围通道** | 微信 / QQ 外部消息收发与多媒体桥接 | `lib/chat/`、`lib/supervisor/`（审批响应） | `lib/executor/`、直写 SQLite |
| `lib/bootstrap.ts` | **装配入口** | 极薄装配层：依赖注入、插件启停、宿主事件与 `scheduler` 接线 | 装配上述模块 | 业务逻辑 |

---

## 4. 全系统不可违背的 8 条全局红线

1. **全 TypeScript、零错误**：源码全在 `lib/**/*.ts`，禁止 `// @ts-nocheck` / `// @ts-ignore`，`npm run typecheck` 始终保持 0 错误。
2. **严禁 Ria 内任何定时器**：禁止 `setTimeout` / `setInterval` 轮询或超时兜底；所有前台超时由宿主提供，**定期反思借助 DSH 原生 `scheduler` 是全系统唯一的周期任务**。
3. **绝对无侵入调度**：不篡改标准 DSH 会话的系统提示词、工具与配置；`unfollow` 绝不归档/修改/中止用户原生 DSH 会话且静默交还原生审批 UI。
4. **单向毫秒级双锁（0 LLM 持锁）**：所有跨工单与执行者临界区严格遵守 `withTicketLock(T) → withExecutorLock(E)`，两把锁内严禁任何 LLM 调用。
5. **Resolve 零副作用 + 严格同步事务**：预解析、Gate、Phase A 与同步 `resolveExecutor` 对库 0 写入、对硬盘 0 副作用；落库走严格同步 `RiaStorage.transaction()` 与 `commitTicketBatch`。
6. **正交极简拓扑**：`dependsOn` 100% 纯业务依赖（允许跨工作区）；`follows + followAppliedAt` 为唯一语义拓扑边；同执行者排队利用 SQLite `open + executorId` 按 `createdAt` FIFO 排队，绝不污染 `dependsOn`。
7. **终态纯度与安全默认**：`done` 为唯一严格不可变硬终态；审批自动放行永远只给 `allow_once` 且 Fail-closed；紧急停止默认统一走 `pause`（含只读摸底/反思单）；看板「说」统一带位置提示走 Chat 标准流程，不做免 LLM Gate 快通道。
8. **用户主权优先**：`source='user'` 与 `pinnedTags` 优先级严格高于 Inspector 自动产出；定期反思产出的 `experience` 一律先落 `pending_review` 草稿，经用户审查后方可转 `active` 入库。
