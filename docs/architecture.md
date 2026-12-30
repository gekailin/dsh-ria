# dsh-ria 总体架构设计（Chat / Supervisor / Executor）

> **基线**：对齐根目录 [DESIGN.md](../DESIGN.md) 的 5 条核心原则与 [AGENTS.md](../AGENTS.md) 的工程红线（全 TypeScript、零定时器、靠机制不靠看门狗）。

---

## 1. 文档导航（总体 / 核心 / 外围 / 案例）

架构文档按耦合度清晰分为**总体架构、核心设计、外围设计、端到端案例库**四层，阅读与实现时各司其职：

| 层级 | 文档 | 定位与覆盖内容 |
|---|---|---|
| **总体架构** | [architecture.md](architecture.md)（本文） | 三层全景、静态依赖红线、全局工程红线与文档总导航 |
| **核心设计**（`docs/core/`） | [storage-and-model.md](core/storage-and-model.md) | `lib/storage/` 分层持久化：`state.sqlite` 唯一事务库（`ticket_events` 12 类事件 / `cognition_events` 5 类事件只追加日志与同步物化还原、`cognitions` 含 `global` 作用域与用户可控 `important` 标签且投影不含 `sourceRef`、`Ticket.planNotes`、轻量 `plans` 表（不设 `plan_events`，合一承载 `pending` 待办与 `active / paused` 计划）与 3 张运行时控制表）、`state.json` 纯低频非事务配置与驱动绑定（`settings` 含 `contextAssist`、设置页反思经验审查与 `audit` 行为选择）、`logs/YYYY-MM-DD/*.jsonl(.zstd)` 按日分文件 zstd 压缩与默认 90 天保留日志（设置页可调整期限）、同步事务与纯规则不变量 |
| **核心设计**（`docs/core/`） | [executor-driver.md](core/executor-driver.md) | `lib/executor/` 极薄纯传输抽象契约（0 业务规则）、`ExecutorRegistry`（含 `onDriverReady`）、严格 `(driverId, cwd)` 隔离、`supportsMidTurnSteer`（DSH `agent.inject()` 无误唤醒 `ifBusyOnly` 与无原生 `steer` 驱动的确认式 `interruptAndContinue`）、本机/远程 DSH Relay 与多 ACP（1:N 会话）对称协议预留与 5 道无遗漏事件闭环 |
| **核心设计**（`docs/core/`） | [ticket-executor-sm.md](core/ticket-executor-sm.md) | 真正 6 状态 Ticket × Executor 联动状态机（`open / running / blocked / done / failed / cancelled`）、单向毫秒双锁 `withTicketLock → withExecutorLock`（含运行时防死锁断言）、`pendingMessageIds` 单调匹配、SQLite FIFO 排队、极简 0ms 瞬态续跑、原槽参考资料按需下发、会话事件一视同仁处理与 `observedSlot` 实时直发建单（6 条防竞态机制） |
| **核心设计**（`docs/core/`） | [supervisor-control.md](core/supervisor-control.md) | 分层 Gate（0 LLM 硬规则快门禁 + 语义 LLM 门禁，含 `contextAssist` 双层门控与无原生 `steer` 确认式 `interruptAndContinue`）、`Plan` 动态编排与 `PlanTriggerEngine`、`brief-builder` 重要认知内联 + 参考目录按需索取、Phase A 产出 `dispatchSpec` + Phase B 纯函数 6 级选人、执行期原子 Follow、并发写防撞、`pause/cancel` 叫停体系、统一 `LiveDecisionSlot`（审批 4 条硬护栏 + `assessQuestion`） |
| **外围设计**（`docs/peripheral/`） | [chat-and-tools.md](peripheral/chat-and-tools.md) | `lib/chat/` 装配、`RecentUserBuffer`（含 `activeTurnWakePlanIds` 与 `activeTurnWakeTicketIds`）、8 核心 + 1 会话运维（`ria_chat_session`）+ 1 宿主只读（`ria_host_query`）收敛工具面、Ticket 统一如实转告 + 未建单原生直发 `session_user_message` + 未收录回复 `session_reply` |
| **外围设计**（`docs/peripheral/`） | [memory-and-inspector.md](peripheral/memory-and-inspector.md) | 纯自然语言 `cognition_events + cognitions`（含 `global` 作用域与用户可控 `important` 标签：重要内联 + 全量参考目录按需索取完整正文）、工作区 Lazy 摸底（含远程 DSH 与 ACP 按驱动能力分档与 `syncWorkspaceProfile` 幂等闭环）、DSH `scheduler` 定期反思（经验审查开关与 `audit` 行为均可在设置页配置）、以及外围只读会话分析工具备忘 |
| **外围设计**（`docs/peripheral/`） | [board-channels-acp.md](peripheral/board-channels-acp.md) | 看板 Thread / Plans / Cognitions UI（不做免 Gate 快通道）、设置页（含反思经验审查开关与 `audit` 行为选择）、微信/QQ 外围通道边界、阶段 4 ACP v1 与后续远程 DSH Relay 模式扩展蓝图 |
| **场景案例库**（`docs/cases/`） | [案例 01–12 索引](cases/README.md) | 覆盖接管、派单、串行/Follow、异常接棒、原文直转、关注/取关、记忆反思、审批提问、排队并发写、叫停暂停、动态计划编排会话运维（切模型/临时改权限恢复/压缩/归档）、以及崩溃恢复对账 / `observedSlot` × `deferredEvents` × 事后归因 / 0ms 重试 / ACP 确认式中断续跑全场景 |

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
│  · 8 核心正交业务工具 + 1 会话运维工具 + 1 宿主只读工具；所有写操作提交声明式 │
│    Intent，禁止直写 DB、禁止直连 Executor                                │
└─────────────────────────────────────┬───────────────────────────────────┘
                                      │ 声明式 Intent（含可选 chatContext）+ 只读投影
                                      ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  2. Supervisor 层  lib/supervisor/                       [核心 + 外围]   │
│  ├─ judge/      纯裁决层（无状态、对库 0 写入、纯单测可覆盖）              │
│  │   · 分层 Gate（0 LLM 硬规则快门禁 + 先展开再审核二元语义 LLM 门禁）     │
│  │   · Phase A：Workspace 裁决 + dispatchSpec + Topic + 同仓写冲突识别   │
│  │   · Phase B：纯函数 resolveExecutor（6 级确定性漏斗）                 │
│  │   · Turn Verdict：回合结算 + 顺带 Topic 标题 + 事后归因                │
│  │     + 参考资料合集目录原槽按需下发（request_references）                   │
│  │   · Interaction Assess：审批 4 条硬护栏 + assessApprovalRisk /         │
│  │     assessQuestion（会话事件一视同仁，含 ask 静默交付参考资料）        │
│  ├─ runtime/    确定性控制面、TaskBrief 渲染、审批竞速与 6 状态 Ticket    │
│  │   · 单向双锁 withTicketLock → withExecutorLock（0 LLM + 锁序断言）     │
│  │   · TaskBrief 渲染（brief-builder）+ commitTicket/CognitionBatch     │
│  │   · PlanTriggerEngine（schedule/on_boot/on_tickets/on_driver_ready） │
│  │   · LiveDecisionSlot 零定时器多端审批/问答竞速（统一归属 Supervisor）   │
│  │   · 执行期原子 Follow + SQLite 原生 FIFO 排队 + 极简 0ms 瞬态续跑      │
│  │   · observedSlot 实时直发建单（6 条防竞态机制）+ reconcileOnBoot 对账  │
│  └─ inspector/  一次性只读 Inspector 模板（复用通用 Ticket 子系统）        │
│      · onboard（跨工作区并行只读摸底 + syncWorkspaceProfile 幂等闭环）    │
│      · audit（DSH scheduler 定期反思：经验审查开关与行为均在设置页配置）  │
└─────────────────────────────────────┬───────────────────────────────────┘
                                      │ ExecutorDriver 极薄纯传输契约（0 业务规则）
                                      ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  3. Executor 层  lib/executor/                           [核心设计]      │
│  ├─ ExecutorRegistry （按 driverId / executorId 纯传输路由）             │
│  ├─ DshSessionDriver （标准无侵入 DSH 会话：纯事件/消息/审批句柄桥接）     │
│  └─ AcpDriver × N    （ACP v1 实例，不分本地/远程仅连接命令不同，1:N 并发）│
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 3. 目录划分与静态依赖红线

以静态 import 边界单测在 `npm test` 中强制锁死单向依赖，严禁跨层直连与循环依赖：

| 目录 | 层次归属 | 定位与职责 | 允许依赖 | 禁止依赖 |
|---|---|---|---|---|
| `lib/storage/` | **核心底座** | `RiaStorage` 严格同步事务接口、`ticket_events / cognition_events` 只追加日志归约器（`reducers.ts`）、纯规则与派生函数、唯一事务库 `state.sqlite`（含轻量 `plans` 表）+ 纯低频配置 `state.json` + 按日分文件 zstd 日志 `logs/YYYY-MM-DD/*.jsonl(.zstd)` | Node 标准库 | `chat` / `supervisor` / `executor` / DSH sessionController |
| `lib/executor/` | **核心底座（纯传输）** | `ExecutorDriver` 极薄纯传输契约、`SessionSnapshot`、DSH/ACP 封装、单调 `seq` 事件归一化与底层审批/问答句柄上抛（**0 业务状态、0 `TaskBrief` 渲染、0 `LiveDecisionSlot`**） | Node 标准库、宿主 sessionController / ACP stdio | `lib/storage/`（运行时读写）、`lib/chat/`、`lib/supervisor/`、任何工单/记忆/纳管业务规则 |
| `lib/supervisor/` | **核心控制面** | `judge/`、`runtime/`（含 `brief-builder`、`LiveDecisionSlot` 审批竞速、6 状态 Ticket 子系统）、`inspector/` 与工作区摸底同步 | `lib/storage/`（`runtime` 读写、`judge` 只读）、`lib/executor/`（**仅通过抽象接口**） | `lib/chat/`、直接写 SQL、直接触碰 DSH `agent.inbox` 或 ACP 子进程 |
| `lib/chat/` | **外围交互** | Chat 会话装配、`RecentUserBuffer`、8 核心 + 1 会话运维（`ria_chat_session`）+ 1 宿主只读（`ria_host_query`）工具注册、对人通知与待批渲染 | `lib/supervisor/`（Intent 提交 + 只读投影）、`lib/storage/`（只读） | `lib/executor/`、直写 SQLite、绕过驱动直调 `sessionController.prompt / agent.followup / steer / inject` |
| `lib/board/` | **外围交互** | 看板投影、Thread 树构建、HTTP/SSE 接口与全 TypeScript 前端 UI | `lib/supervisor/`（读投影 + `LiveDecisionSlot` 入口）、`lib/chat/`（带锚点送入 Chat）、`lib/storage/`（只读） | `lib/executor/` |
| `lib/channels/` | **外围通道** | 微信 / QQ 外部消息收发与多媒体桥接 | `lib/chat/`、`lib/supervisor/`（审批响应） | `lib/executor/`、直写 SQLite |
| `lib/bootstrap.ts` | **装配入口** | 极薄装配层：依赖注入、插件启停、宿主事件与 `scheduler` 接线 | 装配上述模块 | 业务逻辑 |

---

## 4. 全系统不可违背的 8 条全局红线

1. **全 TypeScript、零错误**：源码全在 `lib/**/*.ts`，禁止 `// @ts-nocheck` / `// @ts-ignore`，`npm run typecheck` 始终保持 0 错误。
2. **严禁 Ria 内任何定时器，不靠看门狗兜底**：禁止 `setTimeout` / `setInterval` 轮询或超时兜底；所有前台超时由宿主提供，**定期反思借助 DSH 原生 `scheduler` 是系统唯一的看门狗**，一次性定时 `Plan` 与用户周期任务同样委托 DSH 原生 `ctx.schedule` 执行（周期任务每次到点触发独立新建一次性 `Plan`，绝不以定时轮询掩盖状态机制漏洞）。
3. **自动调度期绝对无侵入，受控运维严格显式授权**：常规派单、跟进、旁听与 `unfollow` 绝不篡改标准 DSH 会话的系统提示词、工具、上下文与配置（`unfollow` 绝不归档/修改/中止用户原生 DSH 会话且静默交还原生审批 UI）；仅当用户在人类回合明确下令或授权 `active Plan` 时，方允许通过独立的 `ria_chat_session` 工具在写前 `audit.jsonl` + `withExecutorLock(E)` 空闲独占护栏下执行受控会话运维（其中变更既有会话 `sandboxMode / permission` 与归档用户原生会话须额外开启 `settings.allowHighRiskSessionOps` 持久化开关）。
4. **单向毫秒级双锁（0 LLM 持锁 + 运行时防死锁断言）**：所有跨工单与执行者临界区严格遵守 `withTicketLock(T) → withExecutorLock(E)`（外围 `withPlanLock(P)` 严禁在 `ticketLock / executorLock` 内反向获取），任一调用链至多同时持 `1 + 1`（或外层 `planLock`）把锁（`onExecutorEvent` 仅持 `executorLock`，严禁反向拿 `ticketLock`），由 `AsyncLocalStorage` 运行时断言防死锁；锁内严禁任何 LLM 调用与阻塞等待不可中断工具。
5. **Resolve 零副作用 + Append-Only Log 同步事务**：预解析、Gate、Phase A 与同步 `resolveExecutor` 对库 0 写入、对硬盘 0 副作用；`Ticket` 与 `Cognition` 所有变更均先落 `ticket_events / cognition_events` 只追加日志再同事务纯函数归约更新物化表（当前状态可仅用日志 100% 恢复），落库走严格同步 `RiaStorage.transaction()`、`commitTicketBatch` 与 `commitCognitionBatch`。
6. **轻量计划（SQLite `plans` 表，无 `plan_events`）+ 即时工单 + 6 状态**：待办（`pending`）与实施/触发中的计划（`active / paused`）统一存放在 `state.sqlite` 的轻量 `plans` 表中（不设 `plan_events`、不存 `title / topicId` 与工作区绑定字段，天然与 `tickets / topics` 共享严格同步 ACID 事务，完结 `done / cancelled` 即删行并记入 `supervisor-events.jsonl`；承担即时动态推进与 `schedule / on_boot / on_tickets / on_driver_ready` 条件触发），对外标题自动派生自最后一张关联工单的 `Topic.title`（不单独维护，未产单用 `notes` 首行）；配合即时 `Ticket`（严格 6 状态 `open / running / blocked / done / failed / cancelled`，建单时在同一次同步事务内一次性固化不可变轻量快照 `planNotes`、0 写 `plans`）协作；`follows + followAppliedAt` 为唯一语义接棒边（永远指向已存在历史单、天然无环、允许跨工作区/跨主机）；`open + executorId=E` 纯净表达执行者就绪 FIFO 队列（静态指定分离为 `preferredExecutorId`）。
7. **终态纯度与安全默认**：`done` 为唯一严格不可变硬终态；审批自动放行永远只给 `allow_once` 且 Fail-closed；紧急停止统一由 `ria_chat_stop` 承载且默认走 `pause`（含只读摸底/反思单）；看板「说」统一带位置提示走 Chat 标准流程，不做免 LLM Gate 快通道。
8. **用户主权与产品定型体验**：`source='user'`、`Cognition.important` 重要标签与 `posTags / negTags` 优先级严格高于 Inspector 自动产出（`tags` 仅用于自动打标，任何自动流程严禁设置或改动 `important`）；定期反思产出的 `experience` 默认先落 `pending_review` 草稿经用户审查后转 `active`（由设置页 `settings.reflection.audit.experiences`（`'review' | 'auto' | 'off'`）与其他 `audit.*` 行为选择统一配置）；**已纳管原生会话 `user/message` 实时自动建 `origin='observed'` 工单为已确认的核心产品体验**（由 `observedSlot` 6 条防竞态机制保障安全）。
