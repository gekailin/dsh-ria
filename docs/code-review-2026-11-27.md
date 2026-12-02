# dsh-ria 全仓代码架构 Review（2026-11-27）

- **审查基线**：`exp` 分支 `acca4f9`
- **审查范围**：`lib/` 全量源码（88 个文件，约 47,307 行）
- **审查重点**：模块划分、解耦与功能复用、实现逻辑特别绕的地方、顺带发现的缺陷与死代码

---

## 总览

纯领域层与无 IO 模块边界总体干净（`lib/tickets.mjs`、`lib/topics.mjs`、`lib/core/risk.mjs`、`lib/core/notice.mjs`、`lib/core/notifications.mjs`、`lib/core/advisor.mjs`、`lib/core/ticket-health.mjs`、`lib/router/*`），但运行时编排、持久化、通道和前端四层存在明显的巨石文件、历史双轨并存与绕路实现：

| 文件 | 行数 | 占全仓比例 |
|---|---:|---:|
| `lib/core/controller.mjs` | 9,122 | 19.3% |
| `lib/client.js` | 9,039 | 19.1% |
| `lib/index.js` | 8,689 | 18.4% |
| `lib/reflection.mjs` | 1,727 | 3.7% |
| `lib/channels/wechat-claw.mjs` | 1,644 | 3.5% |
| `lib/wechat/service.mjs` | 1,111 | 2.3% |
| `lib/channels/qq-bot.mjs` | 904 | 1.9% |
| `lib/core/approval-coordinator.mjs` | 864 | 1.8% |
| `lib/store/store.mjs` | 760 | 1.6% |
| `lib/tools/registry.mjs` | 712 | 1.5% |
| `lib/roles/cognition.mjs` | 709 | 1.5% |

仅前三个文件合计 **26,850 行**，占 `lib/` 总代码量的 **56.8%**。

---

## 一、模块划分问题与拆分建议

### 1.1 `lib/index.js`（8,689 行）职责混杂

| 行号范围 | 现有职责 | 建议拆出模块 |
|---|---|---|
| `1–477` | 常量、配置归一化（relay/style/reflection/approval）、上海时区/RRULE 反思排程计算、文本/消息工具 | `lib/settings/normalize.mjs`、`lib/reflection/schedule-math.mjs` |
| `478–2349` | `RiaStore`（1,872 行）：设置、Topic/Link（含 JSON 与 SQLite 双套 `*Sql` 方法）、工单 CRUD/状态机/依赖图/合并/级联取消/归档、Delivery/Grant | `lib/store/ria-store.mjs` + `lib/store/topic-store.mjs` + `lib/store/ticket-lifecycle.mjs` |
| `2351–2385`, `8006–8634` | HTTP 工具函数与 `RiaService.httpHandler`（605 行单函数 if-else 路由表） | `lib/http/router.mjs` + 分域路由（`board`/`cognition`/`channels`/`settings`/`reflection`） |
| `2386–2657`, `7516–7951`, `8636–8689` | 插件生命周期、Cordis `apply()` 装配、SQLite/Outbox/Channels/Controller 初始化、legacy v1 启动恢复（生产 `state: true` 时不可达） | `lib/bootstrap/apply.mjs` + `lib/bootstrap/service.mjs`（剥离 legacy v1） |
| `2658–3325` | Session 事件总线分发、dispatch 确认追踪、legacy v1 intake 拦截（`3070–3229`）、模型图片能力探测 | `lib/core/session-events.mjs`、`lib/core/dispatch-confirm.mjs` |
| `3326–4595` | 看板读模型与投影层（1,269 行）：`boardUpload`、`askBoardTopic`、`reviewTickets`、`boardTicketDetail`、`executorDiagnostics`、`boardData`（412 行单方法）、`boardTopic`、SSE `openBoardStream` | `lib/board/board-service.mjs` + `lib/board/sse-hub.mjs` |
| `4596–6630` | 定期反思子系统（2,034 行）：Run 状态机、排程同步、watch topic、Sage 审计、反思专用工具与 `installReflectionTools`（`6448–6630`） | `lib/reflection/reflection-service.mjs` + `lib/reflection/reflection-tools.mjs` |
| `6632–7515` | 通道桥接与 Outbox 投递泵（883 行）：WeChat/Claw/QQ 暂停/恢复/降级/发文件、Outbox 定时泵与积压告警 | `lib/channels/channel-bridge.mjs` + `lib/outbox/pump.mjs` |

### 1.2 `lib/core/controller.mjs`（9,122 行）职责混杂

| 行号范围 | 现有职责 | 建议拆出模块 |
|---|---|---|
| `64–509` | 敏感路径检测、消息/事件解析、标题相似度、报告摘要推导 | `lib/core/session-transcript.mjs`、`lib/core/ticket-projection.mjs` |
| `510–1145` | `Controller` 构造（40+ 运行时 Map/Set）、锁封装、工单状态变更钩子、延迟通知队列 `drainPendingNotices` | 精简 `Controller` 协调层 + `lib/core/ticket-notice-queue.mjs` |
| `1146–1812` | `onSessionEvent` 总路由、Chat 系统提示词拼装、Direct-User Guard（`1578–1631`）、Pre-Step 拦截/Soft-Stop/Steer 注入（`1633–1812`） | `lib/core/session-event-router.mjs` + `lib/core/pre-step-guard.mjs` |
| `1813–2090` | 底层 Session 操作（`promptSession`、`injectUserMessage`、`prepareChatImages`、`ensureChat`、`ensureSage`） | `lib/core/session-adapter.mjs` + `lib/core/chat-media.mjs` |
| `2091–2632` | 无状态 Advisor 编排（认知快照、LLM 调用、WorkOrder 持久化、Topic 归类） | `lib/core/advisor-orchestrator.mjs` |
| `2633–2983` | Executor 生命周期、状态对齐、反思 Executor 与归档队列 | `lib/core/executor-manager.mjs`（组合 `executor-pool.mjs`） |
| `2984–3343` | 工单健康视图 `ticketView`/`ticketBundle`、通知发送、角色改名、独立普通会话列举 | 归入 `ticket-projection.mjs`、`notifier.mjs`、`session-catalog.mjs` |
| `3344–4228` | 普通/协管会话审批与提问拦截（`noticeApproval`、`noticeQuestion`、`watchApproval`、`watchQuestion`）、协管 Watch Relay | `lib/core/co-management-bridge.mjs`（与 `ApprovalCoordinator` 统一入口） |
| `4229–5892` | 全部 20+ 角色 Tool 的业务 Handler（Chat/Sage/Ticket/Cognition/Approval） | `lib/tools/handlers/{chat,sage,ticket}.mjs` |
| `5893–6455` | 模型目录缓存与模型解析/应用 | `lib/core/model-resolver.mjs` |
| `6456–7240` | Steer / Stop / Resume / Redispatch 控制面 | `lib/core/ticket-control.mjs` |
| `7241–8187` | 工单派发主链路（`dispatchTicketReserved` 304 行）、回顾工具、`executorReport` | `lib/core/dispatcher.mjs` + `lib/tools/handlers/retrospective.mjs` |
| `8188–8761` | Turn-End 结算引擎（10 个 `settle*` 方法）+ Executor 自动标签与统计回填 | `lib/core/turn-settlement.mjs` |
| `8762–9122` | 重启通告、认知引导、中断工单恢复、`startup()` | `lib/core/startup-recovery.mjs` |

### 1.3 中型 God Module 与目录边界问题

- **`lib/reflection.mjs`（1,727 行）**：混杂 6 个独立职责——基础工具（`L46–64, 302–324`）、`.zstd` 归档定位与帧解压（`L329–388`）、事件流窗口过滤与摘要裁剪（`L390–788`）、运行期文件状态机与文件锁（`L191–300, 1016–1267`）、手写 YAML Front Matter 解析器（`L1269–1483`）、报告校验与 memory 候选提取（`L1490–1720`）。
- **`lib/roles/cognition.mjs`（709 行）**：位于 `lib/roles/` 却同时包揽领域校验、SQLite 连接与 DDL/CRUD、内存分词打分、Prompt 装配、Web 看板分页查询；且 `lib/reflection-sage-context.mjs:68–111` 绕过 `CognitionStore` 直查 `cognition_*` 表（还用了 `SELECT *`）。
- **`lib/wechat/*` 与 `lib/channels/*` 双向循环依赖**：
  - `lib/wechat/*` 是早期微信「文件传输助手网页版」实现；`lib/channels/*` 是后续新增的多通道目录（WeChat Claw iLink + QQ Bot）。
  - 公共能力一半留在 `lib/wechat/`（`outbound.mjs`、`auto-pause.mjs`、`request-ids.mjs`、`service.mjs` 的 `assistantText`/`extractAssistantImages`），一半放在 `lib/channels/`（`common.mjs`、`inbound-delivery.mjs`、`image-buffer.mjs`），导致两个目录互相对引，连核心层 `lib/core/controller.mjs` 也要 import `lib/wechat/request-ids.mjs`。
  - 三个通道服务类（`WechatClawService` 1,644 行 / 21 个构造参数、`WechatService` 1,111 行 / 16 个构造参数、`QqBotService` 904 行）均为全栈单类。
- **SQLite 持久化层边界渗漏**：`topics`/`topic_links` 读在 `lib/state/sqlite/runtime.mjs:299–321`，写却在 `lib/index.js:905–1035`；`lib/core/controller.mjs:8664` 直接 `this.service.runtime.db.prepare(...)` 执行原生 SQL；离线迁移脚本（`archive-records.mjs`、`mirror.mjs`、`control-migration.mjs`、`legacy-tickets-log.mjs`）与运行时模块混在 `lib/state/`。
- **`lib/client.js`（9,039 行）**：无前端构建步骤，全部手写在一个 `window.__ModuleLoader__.load` 闭包里，单测依赖注释锚点 `/* xxx:start */ ... /* xxx:end */` 字符串切片。`TopicBoardOverlay`（`L7913–8964`，1,051 行）是典型的 God Component（23 `useState` + 10 `useRef`）。
- **其他小瑕疵**：`lib/shared/fs.mjs:8–10, 93–115` 渗入了 `STATE_TMP_PREFIX`/`cleanupStaleStateTemps` 业务常量；`lib/text-size.mjs` 是 3 行兼容壳（仅 `reflection.mjs:13` 引用）；`lib/prompts/{executor,sage,worker}.mjs` 和 `lib/core/prompts.mjs` 全是 2–3 行转发壳；`lib/router/{cases,cli,http-model}.mjs` 测试/本地调试代码与生产代码混放。

---

## 二、解耦与功能复用改进空间

### 2.1 用 5 层类继承模拟“文件拆分”
`Controller`（`controller.mjs:510`）→ `ToolRegistry`（`registry.mjs:32`）→ `ToolGuard`（`tool-guard.mjs:25`）→ `ApprovalCoordinator`（`approval-coordinator.mjs:23`）→ `ExecutorPool`（`executor-pool.mjs:127`）。
父类均无构造函数，直接读写仅在最底层 `Controller` 初始化的字段并调用子类方法（如 `ApprovalCoordinator` 调用 `this.settleTicketFromExecutorEvent`、`ExecutorPool` 读写 `this.executorReservations`、`ToolRegistry` 调用 25+ 个 `Controller` handler）。应改为**显式组合 + 窄依赖接口**。

### 2.2 模块间穿透与巨型回调袋
- `RiaService` 在 **45 处**直接穿透 `this.controller.state` / `cognition` / `coManagement`；`Controller` 在 **203 处**回指 `this.service.*`，甚至直接写 `this.service.currentRiaTurn`（`controller.mjs:1195`）和原生 SQL（`controller.mjs:8664`）。
- `RiaService` 构造器向三个通道服务分别传了 12–19 个回调组成的巨型对象（`index.js:2533–2593`），大量字段重复构造。
- 持久化层存在**双 Store + 三层 monkey-patch**：`SqliteTicketRuntime.attachStore/attachState`（`runtime.mjs:48–120`）用 `Object.defineProperty` 劫持 `RiaStore.data` 和 `StateStore.data` 并覆写方法，`TicketRepository`（`tickets-repository.mjs:16–99`）再二次覆写 36 个方法，完全强依赖 `index.js:2404–2412` 的装配顺序。

### 2.3 跨文件重复实现清单

| 领域 | 重复位置 | 问题 |
|---|---|---|
| `writeAtomic` | `shared/fs.mjs:36`、`channels/common.mjs:11`、`wechat/service.mjs:69`、`reflection.mjs:307` | 后三份均缺少短写循环重试、重入保护与失败删 `.tmp` |
| `clip` / 截断 | `shared/text.mjs:3`、`index.js:276`、`core/shared.mjs:71`、`outbox.mjs:55`、`cognition.mjs:16`、`cognition-experience.mjs:4`、`reflection.mjs:50`、`reflection-sage-context.mjs:8`、`topics.mjs:42` | 多达 9 处，`cognition.mjs` 按 UTF-16 码元截断，其余按 code point |
| `clone` | `store.mjs:28`、`adapter.mjs:4`、`source.mjs:8`、`event-log.mjs:9`、`tickets.mjs:277`、`co-management.mjs:20`、`snapshot.mjs:5` | 6 份 `JSON.parse(JSON.stringify)` + 1 份 `structuredClone` |
| `redact` | `role-context.mjs:17–20` vs `reflection.mjs:57–64` | 替换文本（`***` vs `[redacted]`）与匹配正则均不一致 |
| `sleep` | `channels/common.mjs:55`、`wechat/wxweb.mjs:24`、`wechat/outbound.mjs:22` | 后两份不支持 `AbortSignal`，关闭时无法及时打断退避等待 |
| 模型解析 | `controller.mjs:6064` (`resolveExecutorModel`) vs `controller.mjs:6114` (`resolveSessionModel`) | 逻辑几乎完全一致，`chatExecutorConfig` 已用后者 |
| 消息/会话工具 | `index.js` vs `controller.mjs` (`textOfContent`/`contentText`、`sessionTitle`、`archivedSessions`) | 双份维护；`listSessionsCached()` 在 `boardTopic`/`independentSessions` 被绕过 |
| 反思工具注册 | `index.js:6448` (`installReflectionTools`) vs `tools/registry.mjs:73` | 另起炉灶重复 schema 校验与注册 |
| HTTP body 解析 | `index.js:8071–8630` | 每个 POST 分支重复 `readBody` + `JSON.parse` 错误处理 |
| Claw 媒体上传 | `channels/wechat-claw-image.mjs` vs `channels/wechat-claw-file.mjs` | 几乎逐行镜像（仅 `media_type` 1 vs 3）；`wechat/image.mjs` 有第三份 `safeSegment`/`saveBytes` |
| 三通道通用逻辑 | `wechat/service.mjs`、`channels/wechat-claw.mjs`、`channels/qq-bot.mjs` | 重复实现 auto-pause 状态机、`recordFileSend`、`foldedStatus`、`sendNote` emoji 检测、per-peer Promise 链锁、QR 刷新轮询循环 |
| `request-ids.mjs` | `wechat/request-ids.mjs` vs `channels/request-ids.mjs` | 同套前缀拆两处，`isForeignChannelRequestId` 全仓零调用 |
| 前端 UI 模式 | `client.js` | Tooltip 定位+延迟隐藏重复 4 处；Modal/Portal/Escape 与剪贴板+Toast 计时器各重复 4–5 次；`BOARD_STATUS`/`BOARD_TERMINAL` 与 `TOPIC_STATUS_*` 并行定义且终态集合不一致（`forked` vs `failed`）；时间格式化 4 套；`Launcher` (`L876`) 绕过 `api()` 手写 `fetch` |

---

## 三、实现逻辑特别绕的地方

### 3.1 持久化写入：全量深拷贝 + 双层 diff + 全量原地回写 + 无条件双写 `state.json`
追踪一次普通写操作（如 `store.updateTicket()` 或 `state.addInbox()`）：
1. 经过 `TicketRepository.invoke` → `writer.runSync` → `SqliteTicketRuntime.writeStore/writeState` 双层拦截。
2. 事务开始时，`runtime.mjs:154–157` 对**整个 `RiaStore.data` 和整个 `StateStore.data`** 各做一次全量 `structuredClone`（哪怕只改一个字段）。
3. 提交前 `beforeCommit`（`runtime.mjs:159–196`）遍历**全部** hot tickets、`workOrders`、`requests`、`reports`、`inbox`、`ticketFeedback`，逐条 `JSON.stringify` 做全量 diff；每张变更的 ticket 再由 `adapter.save()`（`adapter.mjs:125–151`）先 `SELECT` 整行 + 全量 `ticket_history` 做 `isDeepStrictEqual` 校验，再拆解回 14 列 + `meta` 三层套娃信封 `{ ticket, fields, state }`。
4. 提交后 `publishState`（`snapshot.mjs:7–34`）递归遍历两个完整对象树，靠 10 种 ID 字段启发式原地 mutate 旧对象。
5. `postCommit` 无条件触发 `onControlSaved` → `syncRiaControl`（再做 3 次 JSON 深拷贝）→ `writeControlState`（同步 `writeAtomic` + 双 `fsync` 写 `state.json`）——**即使本次只改了 SQLite 表，控制面字段完全未变**（`index.js:615–624, 2597–2600`、`store.mjs:392–397`）。
6. 读取侧 `adapter.mjs:74–105` 对同一行的 `row.meta` 执行了**两次 `JSON.parse`**。

### 3.2 审批流：3 个监听器 + 6 张 Map + 微任务凑时序 + 两段式状态跳边
- 一次审批涉及：`tools/pre-execute` 缓存参数到 `approvalToolCalls` → `session/event` (`approval/asked`) 经 `Controller` 绕回 `ApprovalCoordinator.onApprovalAsked` → `approval/request` 同时被 `watchApproval` 和 `noticeApproval` 两个 prepend 监听器拦截，在 `noticeApproval` 中用 `Promise.race([next(), settler.promise])` 竞态（`controller.mjs:3349–3439`、`approval-coordinator.mjs:29–96`），同时维护 6 张内存 Map。
- `onApprovalAsked` 在 `transitionTicket('blocked')` **之后**才写 `pendingApprovals`（`approval-coordinator.mjs:84–96`），但状态迁移已同步触发通知，于是 `emitTicketNotice` 被迫靠 `queueMicrotask(() => drainPendingNotices())` 强行延后一个微任务来避免通知被误丢弃（`controller.mjs:895–897`）。
- 状态机不支持 `blocked → working`，审批通过后被迫执行两段跳 `blocked → open → working`（`approval-coordinator.mjs:188–206, 451–453`），第二步失败会卡在 `open`。

### 3.3 Turn-End 结算 + Steer 双通道 + 协管三副本循环同步
- `turn/end` 结算需依次闯过 6 道判断门（`hijackedTurns`、审批中反超 `done`、`pendingNativeSteers`、`pendingApprovals`、terminal report、`pendingInbox` vs 历史回捞 fallback），进入 `settleDoneReport` 后又再复查一次 steer/inbox（`controller.mjs:8200–8394`）。
- Steer 分运行中 `agent/pre-step` 注入与空闲直接 `injectUserMessage` 两套路径，期间穿插 `executorBusy()` 异步探测与 `stripStaleSteers` 反复复检。
- 协管会话同时在 `coManagement.watches`、`state.data.coManagement`、`state.data.executors` 存 **3 份副本**；落盘过滤 `executors` 又靠 `preserveCoManagedStats` ↔ `CoManagement.save()` 循环互拷合并（`store.mjs:144–155, 219–221`、`co-management.mjs:147–171`）；`handleWatchEvent` 靠返回 `true/false` 决定短路或落回 executor 轨道（`controller.mjs:1180, 4079–4129`）。

### 3.4 `RiaService` ↔ `Controller` 双轨分叉与浪费调用
- `apply()` 永远传 `{ state: true }`（`index.js:8642`），但 `RiaService` 仍保留 v1 legacy 代码，靠 `if (this.controller)` 早退分叉；`Controller.onSessionEvent` 返回 `true` 截断 `RiaService` 后又反向手调 `this.service.confirmExecutorTurnStart` 和直改 `this.service.currentRiaTurn`（`index.js:2660`、`controller.mjs:1195–1223`）。
- `GET /board/search`（`index.js:8260–8265`）直接调 `boardData({ limit: 1, search: true })`，跑完整套 sessions/workspaces/lanes/topics 投影后全部丢弃，只取 `searchIndex`。
- `doPumpOutbox` 定时器里顺带捎带了 `reconcileDispatchConfirmations`（60s 超时扫表，`index.js:7176`），与 `AGENTS.md` 的「靠机制不靠看门狗」原则存在张力。

### 3.5 Direct-User Guard 跨钩子空回合劫持
- 后端 `onPreStep` 返回 `messages: []` 制造“零 LLM 调用空回合”来拦截直连消息，为了防止 `turn/end` 将其误判为 `empty_turn`，额外维护 `this.hijackedTurns` Map 跨钩子传信号（`controller.mjs:1659–1696, 8240`）。

### 3.6 通道层：`InboundImageBuffer` 5 层闭环与 auto-pause 冲突
- 纯文本消息也被塞进 `InboundImageBuffer.submit()` 走 5 层回调链路，且靠 `requestId` 参数有无来隐式区分“是否允许降级纯文本”（`wechat-claw.mjs:904`、`wechat/service.mjs:551`）；失败批次每 1s 无退避无限重试且每次同步写盘（`image-buffer.mjs:117–155`）。
- 三通道对“通道消息是否解除手动暂停”自相矛盾：`WechatClaw`/`QqBot` 在 `autoResume` 中拒绝解除手动暂停，但在 `handleMessage` 中又直接 `setPaused(false)` 强行解除，且一条消息在 `handleMessage` 和 `observeUserMessage` 各走一遍。
- `WechatClawService` 的 `cursorFile` 在处理消息**之前**已落盘（`wechat-claw.mjs:775`），中途崩溃会丢消息；出站同时混合 `boolean | { deferred: true } | throw` 返回协议；`WechatService` 与 `WechatClawService` 各自走不同的 outbox 机制（内置数组 vs 外层 `lib/outbox.mjs`）。

### 3.7 前端绕路逻辑（`lib/client.js`）
- `openRiaSettings`（`L144–235`）靠正则匹配中文 `aria-label="账号菜单"` + 40ms `setInterval` 轮询点击打开宿主设置页。
- `RiaPanelEntry`（`L647–819`）靠 `MutationObserver` + 原生 `createElement` 往宿主侧边栏按钮里硬插 3 个 chip，再绕开 React 直接 `querySelector` 改样式。
- `topicCardHeight`（`L4348–4381`）用 20+ 个魔法像素常量估算卡片高度计算绝对坐标瀑布流。
- `TopicBoardOverlay` 与 `TopicModal` 各自挂全局 `Escape` 监听靠条件互让；`useMemo` 内直接 mutate `stableProjectOrderRef`/`stableTopicOrderRef`（`L8348–8356`）；`TicketDetailDialog` 靠捕获 `"HTTP 404"` 字符串双路由回退（`L6602`）并做三源合并已阅状态（`L6624–6648`）；3 处独立固定轮询（15s/2s/10s）无共享缓存。

### 3.8 其他绕路点
- `CognitionStore.writeEntry`（`cognition.mjs:268–274`）为生成 `cog_<seq>` ID 先插 `cog_tmp_<uuid>` → 再 `UPDATE` → 再 `SELECT`。
- `reflection-sage-context.mjs:20–31` 的 `applyBudget` 每轮 `.pop()` 重跑全量 `JSON.stringify`（O(N²)）。
- `reflection.mjs:357–360` 靠逐字节扫 `ZSTD_MAGIC` 切分多帧 `.zstd`，payload 碰巧含魔数字节会误切。
- `router-events.mjs:132–149` 的 `query()` 忽略 `from`/`to` 日期范围，全量读取 90 天日志文件后再过滤。

---

## 四、顺带发现的真实 Bug 与死代码

### 真实 Bug
1. **事务内 `ticketMeta` 读不到脏写**：`lib/store/store.mjs:603` 读 `draft?.v2Data?.tickets?.[id]`，但 `lib/state/sqlite/runtime.mjs:155` 创建的字段名是 `draft.stateData`，永远落空去查旧 DB 行。
2. **正则拼写 Bug**：`lib/tools/tool-catalog.mjs:20` 中 `sage_topicsession_list` 漏了 `|`，导致 `sage_topic` 和 `session_list` 永远匹配不到。
3. **QQ Bot `spliced` 与 `rpcId` 错位**：`lib/channels/qq-bot.mjs:181–194` 未遍历 `event.data.inserted` 数组，且只读 `message.rpcId` 不读 `message.source.rpcId`。
4. **`WechatService` 隐蔽缺陷**：`lib/wechat/service.mjs:292, 342–344` 实例属性 `this.log` 遮蔽原型方法 `log()`（若传空会自递归栈溢出）；`L548, 589` 传永不 abort 的 `new AbortController().signal` 导致关闭时无法取消入站下载。
5. **`router/decide.mjs` 不可达分支与候选 key 碰撞**：`decide.mjs:159–161` 永远不可达；`decide.mjs:18–25` 把 `candidate.id.split(':')` 的 `'project'`/`'session'` 前缀也注册为 `byKey`。

### 死代码与失效检查
- `lib/client.js:3379–4082`：旧版 `BoardOverlay` 及专属 `boardLayout`（约 1,000 行）全文件零调用。
- `lib/state/sqlite/verify.mjs:132–153`：`checkDomainTables` 检查已被 migration v1 删除的 `lessons` 表，导致新库恒报 `domain_tables_missing`。
- `lib/store/store.mjs:32–36`：`hasLegacyKeys`/`renameLegacyKeys`/`normalizeLegacyRecord` 已为空操作，仍有 16 处无效调用。
- `lib/state/tickets-repository.mjs:24,44,51,78,91–95`：悬空 `this.backend`（恒为 `null`）分支。
- `lib/channels/request-ids.mjs:22`：`isForeignChannelRequestId` 全仓零调用；`lib/channels/wechat-claw-file.mjs:14` 未使用的 `createCipheriv` import。

---

## 五、分阶段重构建议

### P0：止血与减负（低风险、立竿见影）
- [x] 修复 5 处真实 Bug（`draft.stateData`、`tool-catalog.mjs` 正则、QQ Bot `spliced`/`rpcId`、`WechatService.log` 与 `AbortSignal`、`router/decide.mjs`）。
- [x] 删除确认无引用的死代码（`BoardOverlay`、`store.mjs` 空转 legacy、`tickets-repository.mjs` 悬空 `backend`、`verify.mjs` 的 `lessons` 检查；`index.js` 中 v1 legacy 仍有旧单测覆盖暂保留）。
- [x] 将 `writeAtomic`、`clip`、`redact`、`sleep` 收口到 `lib/shared/`，消除多份实现漂移。

### P1：持久化与状态一致性重构（核心性能与可靠性收益）
- [x] 消除每次写事务的全量 `structuredClone` 与无谓 diff（`SqliteTicketRuntime` 改为按 Store 惰性深拷贝与按脏写提交；`adapter.mjs` 消除双次 `JSON.parse(row.meta)`）。
- [x] 仅在控制面字段确实变更时写 `state.json`，取消修改 SQLite 表时无条件双写与双 `fsync`。
- [ ] 收口 `RiaStore` 与 `StateStore` 边界，移除 `SqliteTicketRuntime` + `TicketRepository` 的三层 monkey-patch；消除 `coManagement` ↔ `executors` 三副本循环同步（高侵入，留作后续专项）。
- [x] 将 `topics`/`topic_links` 与 `doneTicketRows` 的 SQL 访问统一收口到 `lib/state/sqlite/`，消除 `SELECT *`、优化 `reflection-sage-context` 二分预算与 `router-events` 日期预过滤。

### P2：主干模块拆分与架构解耦
- [x] 拆分 `lib/index.js`（8,689 → 1,943 行）：独立 `http/{router,helpers}`、`board/{sse-hub,board-methods}`、`settings/normalize`、`store/ria-store`、`reflection/service-methods`、`outbox/pump`、`channels/channel-bridge`。
- [x] 拆分 `lib/core/controller.mjs`（9,122 → 4,195 行）：独立 `controller-helpers`、`model-resolver`、`ticket-control`、`dispatcher`、`turn-settlement`、`tools/handlers/chat-tools`，修复审批 `pendingApprovals` 写入时序（5 层继承链改组合与状态机 `blocked → working` 留作后续专项）。
- [x] 统一通道基座：将 `outbound`、`auto-pause`、`assistant-content`、`inbound-media` 归入 `lib/channels/shared/`，统一 `request-ids` 与 `wechat-claw-media`，彻底解除 `lib/channels/` 对 `lib/wechat/` 的循环依赖；修复 Claw `cursorFile` 落盘时机与 `InboundImageBuffer` 指数退避。
- [x] 拆分 `lib/reflection.mjs`（1,727 → 897 行）：独立 `reflection/{archive,state,report}.mjs`。
- [x] 重构 `lib/client.js`（9,039 → 7,992 行）：抽取 `useHoverPopover`/`useCopyToast`、统一 `Launcher`/`RiaSettingsSection`、对齐 `BOARD_TERMINAL`、修复 `useMemo` 副作用、将 `TopicBoardOverlay` 拆出 `BoardExecutorsPanel` 与 `BoardTicketResultsPanel`（引入 `esbuild` 打包留作后续评估）；`/board/search` 改为 `searchOnly` 轻量路径。
