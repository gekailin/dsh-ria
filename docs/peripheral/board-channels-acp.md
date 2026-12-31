# 外围设计 · 看板 UI、外部通道与 ACP 扩展

> **隶属**：[总体架构](../architecture.md) · 外围设计
> **关联文档**：[Chat 层与收敛工具面](chat-and-tools.md) · [Executor 抽象层](../core/executor-driver.md) · [Supervisor 控制面](../core/supervisor-control.md)

本文件收拢与核心控制面弱耦合的展示层、外部消息通道及阶段 4 外部执行器扩展边界，确保核心阶段（阶段 1 / 阶段 2）轻量聚焦，后续阶段平滑挂接。

---

## 1. 看板 UI（`lib/board/`）

### 1.1 投影与前端工程边界
- 后端 `lib/board/` 仅依赖 `ReadonlyRiaStorage` 与 `Supervisor` 投影/审批槽入口，**严格禁止依赖 `lib/executor/`**；
- 看板前端与后端统一使用全 TypeScript 构建（通过 `npm run build` 产出至 `dist/`，`npm run typecheck` 0 错误），通过 HTTP + SSE 实时订阅工单、Topic、Executor 与挂起审批/提问变化。
- **当前已落地的极简 Web 管理界面**（`lib/client.js`，原生 DSH client 插件 slots）：只保留一个 `sidebar.panellist`「阿汐・Ria」+ `main` 入口：点击主入口在侧栏右侧 main 内容区铺满看板（不再使用 `shell.overlay` 全屏遮罩；`DASHBOARD_PAGE_STYLE` 提供 `height/width:100%`、`minHeight:0`、`overflowY:auto` 的可滚动容器，工作区/会话/最近工单/主题/计划/记忆长列表均可滚到底部）。侧边栏行 trailing 槽之前注入 `data-ria-chip-group` 的 chat/settings 两个 chips（避开 DSH 取消固定按钮并为其留出空间；展开显示、折叠隐藏，不依赖当前是否打开 Ria Chat 会话；Chat `conversation.session.header.actions` 不再注册重复入口）。气泡 chip 缓存 `chatSessionId`、必要时仅调用一次 `/chat/ensure`，再经 `openKnown/openSession` 跳转 Ria Chat（缓存命中不重复 ensure；仅未知/已回收 session 触发一次 `sessions.refresh` 重试）。设置不再占用独立侧栏或 main，而是通过 DSH `settings.section` 注册 `id='ria'`、`label='阿汐・Ria'` 的 section，侧边栏设置 chip 经无注入访问 `ctx.get('settingsNavigation').open({ section: 'ria' })` 直接定位到该 section；设置表单与通道管理继续使用原有 `GET/PATCH /settings` 与 `GET /channels`、`POST /channels/:id/{login,login/poll,pause,logout,reconnect}`（字段级 PATCH diff、校验/错误提示/CSRF 行为保持不变）。轻量只读 `GET /chat/session` 兼容保留，但侧边栏 chips 不再依赖它识别当前 Chat 会话；看板数据仍来自只读 `GET /plugins/dsh-ria/api/dashboard`（不返回 `latestReply`、`acceptance`、`attachments`、认知 `body` 等完整/敏感字段）。完整 Thread / SSE / 审批卡等高级看板目标仍留待后续 `lib/board/`。

- **工单详情弹窗与按需日志**：点击看板「最近工单」任意行打开只读详情弹窗（不跳转页面），展示目标、验收标准、执行者、工作区、计划、最近回复、结论、阻塞与尝试记录；日志区默认折叠，展开时才请求 `GET /dashboard/tickets/:ticketId/log`。弹窗支持关闭按钮、遮罩与 Esc 关闭，加载失败可重试，缺失字段显示占位文案。详情主数据来自新增只读 `GET /dashboard/tickets/:ticketId`，服务端仅返回安全裁剪字段（不含 `attachments`、`dispatchSpec`、原始事件 payload），并对回显文本做长度有界与凭据脱敏；日志接口按 `ticket_events` 生成摘要并同样脱敏。

### 1.2 Topic Thread 线程视图与仅末端待阅
- **纵向线性 Thread 为主视图**（仅在分叉处局部缩进展示树分支）：
  - **实线边**：由已生效 `follows`（`followAppliedAt != null`）绘制；
  - **虚线预览**：排队中尚未开跑的 `open` 单（`followAppliedAt === null` 且带 `follows`）以虚线挂在预期上游下方，并附执行者排队位置胶囊（无未来期货单杂乱堆积）；
  - **`running` 阶段细化展示**：通过持久化字段（`!isClaimed(T)` 展示「已入队待领」、`backgroundWorkIds.length > 0` 展示「等待后台工作」）与 `Supervisor.runtime` 内存实时态（`activeVerdicts` 展示「结算中」、其余展示「执行中」）呈现，无需额外状态枚举或入库易失标志；
  - **工单详情弹板原文与日志时间线呈现**：直接展示落盘在 Ticket 中的执行者最终回复原文 `latestReply`（无则回退 `resolution.summary`），并展示 `ticket_events` 只追加变更时间线；若工单关联了 `planId`，同时展示建单期固化的不可变轻量快照 `planNotes`，可与 `state.sqlite` 轻量 `plans` 表中该计划当前实时内容对照；
  - **跨 Topic 承接芯片**：跨 Topic 的 `follows` 在子节点顶部显示可点击芯片 `↳ 承接自 [旧Topic / T-xxx]`；
  - **折叠策略**：已阅过程节点默认单行紧凑折叠（可点击展开），在跑 / 阻塞 / 末端待阅节点展开完整目标、结论与交互区；
  - **仅末端待阅**：直接采用 [rules.ts](../core/storage-and-model.md#4-纯规则不变量与派生函数libstoragerulests) 的纯投影 `needsReview(T)`。
  - **执行者画像卡片**：直接投影 `executors` 的 `mode / sandboxMode`（如 `只读` 徽标）、`posTags`（用户正向专长标签）、`negTags`（用户负向禁区标签，如「不接 review」）与 `tags`（自动打标），让分工与禁区一目了然、绝非黑盒隐藏规则。
  - **统一「计划与待办（Plans）」面板**：直接读取 `state.sqlite` 的轻量 `plans` 表（统一承载 `pending / active / paused`，随时可改；`done / cancelled` 终结即删行不占空间），所有计划（含已产单）稳定展示 `notes` 首行作为 `displayTitle`（不跟随最后一张关联工单 Topic 跳动，零空 Topic 污染与双轨标题），按 `active`（分为「执行中」与「等待触发：`14:00 定时` / `下次重启` / `等待 T-xxx 完成` / `等待主机重连`」胶囊）、`paused`（已暂停）、`pending`（待办 Todo，不混入在跑统计）分组呈现，全部条目支持一键「送入 Chat 开工 / 调整」（附 `[来自计划: PL-01]` 锚点走 Chat 标准流程）。
  - **「认知（Cognitions）」面板**：投影展示 `cognitions` 物化表，支持按 `scope`（`global / user / project:<id>`）、`kind`（`preference / rule / fact / experience`）、`status`（`pending_review / active / retired`）与 **`important`（用户可控「重要」内联标记）**筛选展示，并支持展开查看单条认知的 `cognition_events` 只追加演进时间线（含每次增/改/合并/审查/软废弃的 `source / source_ref / reason`）；与 Plans 面板及 §1.3 看板交互红线保持一致，写操作不绕过 Gate，提供一键「送入 Chat 调整 / 标记重要 / 审查草稿」（附 `[来自认知: C-xxx]` 锚点走 Chat → `ria_chat_memory` → Gate 标准流程）。

### 1.3 看板交互边界（不做免 LLM Gate 快通道）
- **「说」与工单控制交互统一走 Chat 标准流程**：
  - 由于用户在看板上可能点错某个工单节点的「说」入口，看板**不做绕过 LLM Gate 的快通道**；
  - 提交消息时仅附带当前所在看板锚点提示（如 `[来自看板: Topic TP-02 / T-201]`），直接作为人类消息送入 Chat（记入 `RecentUserBuffer(channel='board')`），走 **Chat → 声明式 Intent → Gate** 标准流程，既防误绑又保证 Chat 绝不失忆。
- **挂起审批/提权/问答卡片直连 Supervisor `LiveDecisionSlot`**：
  - 看板上的「允许一次 / 拒绝」审批/提权卡片与问答提交与目标会话原生 Web UI 等价，直接接入 `Supervisor.runtime` 持有的 `LiveDecisionSlot` 同步 CAS 竞速（获胜或超时即自动撤回各端弹窗与卡片；带阻塞超时的提权审批与提问透传剩余时长并在用户点击进入卡片时对称调用 `timeout.hold()` 取消过期倒计时）。
- **已阅标记**：纯 UI 阅读态（写入 `reviewedAt / reviewedBy='user'`，0 LLM），无任务执行副作用。

### 1.4 设置页（Settings，直接映射 `<riaRoot>/state.json` 的 `settings` 段）
Web GUI 设置页以分块表单提供全局开关与策略配置，所有修改经 `state-config.ts` 严格同步 `updateStateConfig` 原子写入 `<riaRoot>/state.json`（变更关键安全开关同步记 `audit.jsonl`）：
- **调度与审批安全**：关注会话自动代批单一全局开关（`observeAutoApprove`，默认关闭）、全局审批策略（`approvalPolicy: 'default' | 'strict'`）、监听会话主动补充说明开关（`contextAssist`，默认关闭；开启后 Chat 可在已纳管监听会话收到用户直发任务/插话时经 Supervisor 双层门控发送非强制 `ifBusyOnly` 补充说明）、高风险会话运维授权开关（`allowHighRiskSessionOps`，默认关闭，开启二次确认；仅门控调整既有会话权限/沙箱档位与归档用户原生会话，不拦常规换模型/压缩/归档临时会话）。
- **定期反思与 `Inspector audit` 行为选择（`reflection`）**：
  - **调度排期**：启用开关（`enabled`）、周期（`cadence: 'daily' | 'weekly'`）、星期与时刻（`weekday / time`，对接 DSH 原生 `scheduler`）以及「立即运行一次」按钮；
  - **`audit` 行为选择（`reflection.audit`）**：
    - 避坑经验提炼策略（`experiences`：**默认 `'review'`** 先落 `pending_review` 经用户审查确认后才转 `active` / `'auto'` 直接落 `active` 生效并记入 `cognition_events` 与简报 / `'off'` 关闭提炼，覆盖 `global / project:<id>`）；
    - 记忆健康维护策略（`cognitionMaintenance`：默认 `'suggest'` 仅附证据提议 / `'auto_non_user'` 自动合并或软废弃非 `source='user'` 过时重复条目，严禁触碰 `source='user'` / `'off'` 关闭）；
    - 机制与日志一致性检查开关（`checkSystemHealth`，默认开启，`verifyLogProjections()` + 异常暴露，绝不静默热修）；
    - 面向 `dsh-ria` 开发者改进建议开关（`includeDevSuggestions`，默认开启）；
    - 反思简报推送策略（`notifyChat`：`'always'` 每次推送 / `'on_findings'` 仅发现异常或待审项时推送 / `'never'` 静默）与 Markdown 报告归档开关（`archiveReport`，默认开启）。
- **互动与外围偏好**：说话风格（`style` 预设与自定义）、外部通道推送暂停与摘要上限（`channels`）、以及日切日志保留天数（`logRetentionDays`，默认 90 天，设置页可调整期限，跨天自动 zstd 压缩）。

---

## 2. 外部消息通道（`lib/channels/`，微信 / QQ）

外部消息通道作为 Chat 会话的多端延伸接入，完全独立于 Ticket / Executor 核心状态机（阶段 3 实施）：

- **入站桥接**：将微信 / QQ 文本与媒体消息转发至 Chat 会话，标记 `channel: 'wechat' | 'qq'` 进入 `RecentUserBuffer`；支持多图连续发送的入站聚合；QQ 附件消息（含空 `content` 纯图片）下载落盘至 `<riaRoot>/channels/qq-bot/inbound/`（`0o600`，≤20 MiB，供 `ctx.attachments.saveImage` 注入多模态输入；仅下载失败时回退 URL 文本）；QQ `replyTarget` 仅持久化 `{ scope, targetId }` 到 `creds.json`（不落盘易过期的被动回复 `msgId`），重启优先恢复 `replyTarget`，缺失时回退 `creds.userOpenid` 作为 c2c 目标。
- **出站与审批保活**：
  - 将 Chat 回复与 `ask_human` 待批/提问卡片镜像推送到活跃通道；
  - QQ 文本推送统一走主动 `{ scope, targetId }`，图片/文件优先走 SDK `sendImage / sendFile` 并在被动 `msgId` 过期失败时自动剥离 `msgId` 改走主动目标重试一次；`channels.maxChars` 修改会热更新既有出站队列；
  - 配合 `LiveDecisionSlot` 的 `'unavailable'` 保活机制（[Supervisor 控制面 §5](../core/supervisor-control.md#5-审批与带超时提问机制统一归属-supervisorruntime零定时器--多端竞速)），即使关闭全部浏览器标签页，仍可在手机微信/QQ 从容远程批复。
- **弱耦合外围能力（阶段 3 按需装配）**：
  - 本地图片/文件主动外发（`ChannelManager.sendMedia` 自身再做 `realpath` 敏感路径校验和大小/扩展名白名单并向适配器透传 `realPath`；`.env`、`*.pem`、`*.key`、`id_rsa*`、`.ssh/**`、`credentials*` 等一律拒绝且仅由路径门禁写一次 `audit.jsonl`）；
  - 全新未配对凭据时两通道启动保持 `phase: 'stopped'`、`lastError: undefined`，不把未配对误报为错误；
  - 通道级暂停/恢复推送开关（不牵动工单 `pause / cancel` 状态机）；
  - 高并发完成通知的轻量合并防刷屏（仅限同一同步事件批或通道发送背压队列合并，**严禁使用 `setTimeout` 防抖定时器**，严守零定时器红线）。

---

## 3. 外部 ACP Agent 驱动扩展（`lib/executor/acp/`，阶段 4）

基于 [acp-dsh-executor.md](../../reports/research/acp-dsh-executor.md) 及实测（`opencode v2.6.3 acp`），在阶段 4 实现多实例 ACP v1 Client + `AcpDriver`（**不分本地与远程，仅配置不同的连接命令**），通过 `ExecutorRegistry` 注册 1..N 个驱动实例，严格遵守极薄纯传输契约（[Executor 抽象层](../core/executor-driver.md)），实现与 DSH 100% 对称调度：

- **多实例 + 1:N 多会话 + `(driverId, cwd)` 隔离**：
  - 每个注册的 ACP 驱动（**不分本地与远程，统一由用户配置连接命令 `command / args / env` 通过 stdio 接入**，如本机 Agent CLI、`ssh` 隧道或容器命令）统一以稳定逻辑名 `<name>` 命名，携带唯一 `driverId = 'acp:<name>'`（不绑定进程 PID 或具体命令参数，重启换 PID 或调整连接命令时工作区与历史会话主键保持稳定不断链）；
  - 单个 `AcpDriver` 实例可同时管理 1..N 个不同 `cwd` 的并发会话（按 `sessionId` 多路复用 `session/update`，`executorId = ${driverId}:${rawSessionId}`），经 `session/list` 发现已有历史会话、经 `session/new` 新建会话；
- **纯传输封装（0 业务规则、`TaskBrief` 由 Supervisor `brief-builder` 渲染后以 `DispatchPayload.text` 传入）**：
  - 能力声明：按 `initialize` 返回动态协商对外 3 项门控能力（`supportsMidTurnSteer` 固定 `false`（ACP v1 基线；opencode `_meta.steering.supported` 暂不启用）、`supportsImages = promptCapabilities.image`、`supportsReadOnlyInspector` **固定 `false`**——ACP 无法挂载 `ria_inspector_*` 工具，plan mode 只影响会话自身 `sandboxMode/permissionPreset`，不再宣称支持 Ria 只读 Inspector，与 `ReconManager` 始终降级一致）；**原文转发不再是 capability 门槛，所有驱动都必须实现 `forward()`**（ACP 走既有会话 `session/prompt`，空闲立即、忙时事件驱动排队，不重建会话、不改 model/mode/config）；通过 `session/set_config_option` 映射 `model / mode`（`effort` 暂未映射），并将 `current_mode_update / config_option_update / session_info_update` 实时归一化为 `meta_changed`；
  - `dispatch`：直接发起 ACP `session/prompt`（含 `stopReason: 'max_turn_requests' → 'limit'`），无需伪造待领阶段（`ticket.dispatched` 在 `currentAttempt` 中同步写入 `claimedAt=now, claimedSeq=baseSeq`）；
  - `steer`：当 `supportsMidTurnSteer === false` 时，`ifBusyOnly: true`（如 `context_assist` 弱补充）确定性返回 `{ delivered: false }` 绝不硬打断；用户显式 `steer` 须经当轮人类确认后由 Supervisor 先结清 `E` 上挂起 `LiveDecisionSlot` 并传入 `interruptAndContinue: true`（若已有 `interruptSteer` 进行中返回 `{ delivered: false, reason: 'interrupt_in_progress' }`）——驱动层非阻塞置 `interruptSteer` 并发 `session/cancel` 即返回（屏蔽该次内部 `cancelled` 不发 `turn_end(aborted)`），锁外异步等待原 `session/prompt` 结算后重置本段输出缓冲并立即衔接续发追加 `session/prompt`（`readTranscript` 保留两段完整上下文，覆盖 `cancelled` 与恰巧 `end_turn` 竞态，让位于任何外部 `driver.cancel()`；若续发失败或原 prompt 非预期报错则清除 `interruptSteer` 并按序发射 `input_discarded(M_s) → turn_end(error)` 防死锁），随后发 `input_committed(origin='ria_steer')` 与最终 `turn_end`，**工单全程保持 `running` 不按取消处理**；
  - `cancel`：非阻塞清除内部 `interruptSteer`（彻底取消任何待续发指令）、发送 ACP `session/cancel` 中止当前 prompt 即返回，绝不阻塞 `executorLock(E)`。
  - 模型：`create` / `updateSession` 的 model 选择为 best-effort；ACP Agent 不暴露 model config option、不接受请求的模型或模型键为 `MODEL_PLACEHOLDER_*` 时跳过并保留当前/默认模型，不抛错。既有会话的 `takeover` / `observe` / `forward` 绝不注入 Chat 模型。`recon` 不再让 ACP 充当 Ria Inspector：ACP 外部进程没有 `ria_inspector_*` 工具且 cwd 可能在远端，所有 ACP 工作区摸底由 `ReconManager` 改为本机 DSH 的 `degraded_transcript` 路径（不向 ACP 传 `<riaRoot>/inspectors`，不创建 ACP Inspector 会话）。
  - `forward`：不新建会话、不改现有会话 model/mode/config，直接对既有会话发 `session/prompt`；空闲时立即开始并发射 `input_committed(origin='ria_forward')`，流式 `agent_message_chunk` 聚合为 `turn_end`；若当前已有 `session/prompt` 在跑（包括 Ria 工单回合），原样进入事件驱动队列，当前回合结束/取消后按序发送，不使用 `session/cancel` 打断当前回合；`cancel({ removeMessageIds })` 可移除尚未开始的排队项并返回 ids；未知/已归档/失联会话如实抛错。排队项仅存活于当前驱动连接内，连接关闭、进程重启或会话归档时丢弃（已发出的 prompt 不受影响），不落库、不产生业务状态。
- **权限、提问与生命周期安全**：
  - `session/request_permission`（`kind: 'approval'`）经 `setInteractionBridge` 上抛给 Supervisor 统一的 `LiveDecisionSlot(state='assessing')`（无 `fallbackToNativeUi` 分支，需人审项由 Chat/微信/看板接单），权限批准一律**硬编码映射为 `allow_once`**（永不选 `allow_always`）；无 bridge/未纳管请求回 `cancelled`，`reject` 仅在存在 `reject_once` 时选它，否则回 `cancelled`；可选 `elicitation/create`（`kind: 'question', intent: 'question'`）当前最小闭环尚未实现（见 §3.1）；收到 Agent 发来的 **`$/cancel_request`** 时立即 abort 对应 `req.signal` 并回 `cancelled`，由 `LiveDecisionSlot` 同步撤卡收口；
  - ACP 子进程异常 `exit / error / stdout close` 立即向该 `driverId` 下**全部活跃 `executorId`** 扇出 `closed` 各自独立结算（明确无副作用瞬态崩溃可触发 ≤1 次自动重试，换新会话发送完整 `TaskBrief`）；
  - **会话级与传输级生命周期解耦**：`unfollow(E)` 只改 `mode`、摘除监听，不调用 `archive`，绝不影响在途工单与同 ACP 实例上的兄弟会话；`AcpDriver.archive` 仅对**本次驱动进程内**经 `session/new` 创建的会话（`origin='ria'`）按 `permanent` 能力发 `session/close`/`session/delete`，经 `session/list` 发现的既有会话（`origin='discovered'`，包括驱动重启后重新发现的 Ria 历史会话）只标记本地 archived 并发射 `meta_changed(archived=true)`，**绝不向用户会话发 close/delete**；`probe`/`dispatch` 可按需经 `session/list + session/resume|load` 重连既有会话；**实现现状（2026-12-30）**：活跃会话引用归零自动关闭子进程、以及 Ria 自建 ACP 会话在 `unfollow` 后自动 close 尚未接入（不引入 idle 定时器），子进程当前在驱动 `dispose()` 时关闭。

### 3.1 实现状态（AcpDriver，2026-12-30）

最小可用 ACP v1 Client 已落在 `lib/executor/acp/jsonrpc-stdio.ts` 与 `lib/executor/acp/acp-driver.ts`（0 新增运行时依赖，按行分隔 JSON-RPC 2.0 over stdio），`AcpDriver` 以 `driverId = 'acp:<name>'` 注册。

**配置入口与合并**

- 插件配置：`RiaPluginConfig.acpDrivers: Array<{ name, command, args?, env? }>`（`name` 非空且不含空白/冒号；`args` 为字符串数组，`env` 为字符串键值）。
- 兼容 `state.json`：`drivers.acp: Record<name, { command, args?, env? }>`。
- 启动时先读 `state.json`，再以 `config.acpDrivers` 覆盖同名项，插件配置优先。修改后需重启 DSH Web 或重载插件生效（运行期不热更新驱动注册）。
- 示例：
  ```js
  acpDrivers: [{
    name: 'opencode',
    command: '/usr/share/opencode/opencode-cli',
    args: ['acp'],
    env: { HOME: '/tmp/opencode-home' },
  }]
  ```
  ```json
  { "drivers": { "acp": { "opencode": { "command": "/usr/share/opencode/opencode-cli", "args": ["acp"] } } } }
  ```

**已实现行为**

- `initialize`：固定 `protocolVersion: 1`，仅声明 `clientCapabilities: {}`；`supportsImages` 取 `promptCapabilities.image`；返回版本不为 1 时连接失败。
- Session：`session/new`、`session/list`（cursor 分页，最多 1000 页）、`session/resume` / `session/load`（发现历史会话后按需附着；`probe`/`dispatch` 先 `session/list` 获知 cwd，再优先 resume、失败回退 load）、`session/prompt`、`session/cancel`、`session/set_config_option`、`session/set_mode`、`session/set_model`、`session/close`、`session/delete`。
- 流式更新：`agent_message_chunk` 在驱动内部聚合为 `turn_end.finalText`；`agent_thought_chunk`、`tool_call*`、`plan` 等仅忽略；`current_mode_update`、`config_option_update`、`session_info_update` 转 `meta_changed`。
- `dispatch`：同步发起 `session/prompt` 并返回 `{ messageId, baseSeq }`；**不发射 `input_committed`**，由 Supervisor 在 `ticket.dispatched` 同步写 `claimedSeq = baseSeq`。`turn_end` 从 `baseSeq + 1` 起递增。停止原因映射：`end_turn → completed`、`max_tokens / max_turn_requests → limit`、`refusal → refusal`、`cancelled → aborted`、JSON-RPC error → `error`。
- `steer`：`ifBusyOnly: true` 返回 `mid_turn_steer_unsupported`；未确认返回 `interrupt_required`；interrupt→续发事务未结束前返回 `interrupt_in_progress`；确认后非阻塞发 `session/cancel` 并保留中断前段文本；原 prompt 以 `cancelled` 或恰好 `end_turn` 结束时续发新 `session/prompt`，成功后发 `input_committed(origin='ria_steer')` → 最终 `turn_end`；原 prompt 非预期结束或续发失败按序发 `input_discarded` → `turn_end(error)`；外部 `cancel()` 清除 `interruptSteer` 并让位。
- 权限：`session/request_permission` 只经 `setInteractionBridge`；`allow_once` 只选 `kind='allow_once'` 的 option；`reject` 只选 `reject_once`，无则 `cancelled`；无 bridge、未纳管、超时、取消或其他决策一律 `cancelled`；**绝不选 `allow_always`**。处理期间收到 `$/cancel_request`、外部 cancel 或进程退出会 abort 对应 `req.signal`；若 signal 已 abort，即使 bridge 返回 `allow_once` 也回 `cancelled`。
- 生命周期：子进程 `exit / error / stdout close` 对所有 attached 会话扇出无 `seq` 的 `closed` 并清理活动 turn；`probe`/`dispatch` 可重新握手并通过 `session/list + resume/load` 附着既有会话。`archive` 标记本地 archived 并发 `meta_changed`；仅本次驱动进程内 `session/new` 创建的会话（`origin='ria'`）才按 `permanent: true` 优先 `session/delete`、否则 `session/close`，经 `session/list` 发现的既有会话只做本地标记，**绝不 close/delete**（能力不存在时也只做本地标记）。`dispose()` 幂等关闭子进程。无服务端 `setTimeout / setInterval`。
- 标题与转录：`updateSession({ title })` 只更新驱动本地元数据；`readTranscript` 返回按 turn 分段的文本（含中断前段与续发段），按分段起始 `seq` 选择并支持 `maxChars` 截尾；`replaySince` 只返回带 `seq` 的事件（`meta_changed`/`closed` 不参与）。
- 重启序号与诊断：`AcpDriverOptions.seedSeq` 在创建/重新附着会话时以 SQLite `executors.lastObservedSeq` 对齐 `AcpSessionState.seq`，重启后首事件严格大于水位；子进程 stderr 经 `Bearer / --token / api_key / sk-` 等基本脱敏后，仅 error/warn/fatal 行通过 `onAudit` 记录为 `acp.stderr`（避免 glog 普通请求刷爆审计），连接关闭原因附带脱敏摘要，`probe` 不可达时返回可选 `diagnostic`，新建连接清空旧缓存。
- models 兼容：`session/new` / `session/resume` / `session/load` 的 `models.currentModelId` 驱动初始模型，`models.availableModels` 作为 `listModels` 候选；无 `model` configOption 或其候选为空时模型切换调用 `session/set_model`，有非空候选时继续走 `session/set_config_option`；显式 `provider` 仅允许精确 `provider/model` 匹配，未指定 provider 才允许裸模型名/显示名匹配。

**既有 ACP 会话的 scope 纳管与观察（2026-12-30）**

- `ria_chat_scope` 的 `takeover` / `observe` 可按 `session/list` 返回的 `executorId` 或标题发现既有 ACP 会话；`probe` 不发送 prompt，先 `session/resume`（失败回退 `session/load`），把 `configOptions` 中的 model/mode 以及 `session/update` 的标题/模式变化映射进 executor 快照；**既有会话不写 model/mode/config**，只读取其当前状态。批量纳管同一驱动时，ScopeCoordinator 在**所有 probe 完成后**统一刷新快照，避免后一个会话拿到 attach 前的陈旧模型/模式。
- session-only 目标若尚无 `(driverId, cwd)` 的 workspace，resolver 会自动生成 project workspace draft 并按 locator 绑定；同批同 cwd 的多个会话共享同一 workspace。接管后该 executor 可直接参与工单派发与探测。
- **observe 的能力与降级边界**：Ria 能登记既有 ACP 会话、附着该连接，并处理连接上收到的 `session_info_update / current_mode_update / config_option_update` 元数据通知；但 ACP v1 没有给外部客户端提供“用户消息 / 回合结束”事件。用户在另一个 opencode CLI/UI 会话里发的 prompt 不会推送到 Ria 的 ACP stdio 连接；真实 `session/load` 会回放历史 `user_message_chunk/agent_message_chunk`，本驱动为了不把历史误判成新的 `input_committed(origin='human')`，**故意不把回放映射为实时事件，也不写入 live turn 转录**。因此既有 ACP 会话的 observe 是“登记 + 元数据监听 + 可显式直派”的降级语义，不能像标准 DSH 会话那样自动旁听用户外部回合并建 `origin='observed'` 工单。
- **非破坏性**：`unfollow` 只移除监听/改 mode，不调用 `archive`；`AcpDriver.archive` 仅对本次驱动进程内 `session/new` 创建的会话（`origin='ria'`）可发 `session/close`/`session/delete`。经 `session/list` 发现的既有会话（`origin='discovered'`），以及驱动重启后重新发现的会话，归档只标记本地 `archived` + `meta_changed`，**绝不关闭或删除用户会话**。
- 真实 `acp:local_oc` 隔离副本实测（2026-12-30，不调用 prompt）：30 条历史会话；`takeover` 自动建 workspace 并绑定 model=`friday/deepseek-v4-flash`、`permissionPreset=plan`、`sandboxMode=read-only`，`probe` 返回 idle；`observe`/`unfollow` 正确切换 mode；对发现的会话执行 `archive(permanent=true)` 后新连接仍列出原 30 条会话；脚本拦截 `dispatch` 计数为 0。此次实验显式不启用 recon，避免触发摸底；线上正常 `ria_chat_scope` 调度的 ACP 工作区摸底统一降级为本机 DSH `degraded_transcript`，ACP 驱动自始至终不宣称 `supportsReadOnlyInspector`，也不再创建 ACP Inspector 或发送摸底 prompt。

**当前遗留（最小闭环之外）**

- 未实现 Agent→Client `elicitation/create`（`kind: 'question'`）；对未知 client request 返回 JSON-RPC `-32601`。
- 未实现 `compact`、`listPresets`、`probeWorkspaceHead`；`updateSession` 的 `reasoningEffort` 只保留在驱动快照元数据，不发送给 ACP；`permission` 仅映射到 ACP mode（只读/plan 与其他/build），没有 mode 能力的 Agent 会拒绝该 patch。`sandboxMode` 非只读在 ACP 侧是本地投影，强只读依赖 plan mode。`listSessions()` 保持“不抛错、返回缓存数组”的兼容契约，新增 `listSessionsReport()` 暴露连接/刷新失败原因；`ExecutorRegistry.listSessionsByDriver()` 与 `ria_host_query({ kind: 'sessions' })` 会保留这些错误。
- ACP v1 无客户端改标题方法；`readTranscript` / 事件日志驻留内存，进程重启后通过 `session/list` 可重新发现会话，但历史转录需 Agent 自身保存，`session/load` 的历史回放更新当前不写入转录。
- 未自动 `authenticate`；需要登录/模型凭据的 Agent 由配置的 `env` 或用户预先登录提供。活跃会话引用归零自动关闭子进程尚未实现；Ria 自建 ACP 会话在 `unfollow` 后自动 close 尚未接入。
- 若 ACP Agent 自身会话保存了不可用模型（例如远端 DSH 的 `MODEL_PLACEHOLDER_*`），Ria 会保留原样、不拿 Chat 模型覆盖；远端返回的执行器错误会按普通 ACP 回复文本进入 turn 事件，需在远端修复该会话模型。
- 既有 ACP 会话的 observe 仅能登记并监听连接上的元数据更新；外部 opencode CLI/UI 的用户回合不会推送到 Ria 连接，`session/load` 历史回放也不映射为实时事件（避免误建陈年 observed 工单）。
- 真实 opencode `_meta.steering.supported = true` 暂不启用，`supportsMidTurnSteer` 保持 `false`（ACP v1 基线）。

**真实 opencode 2.6.7 实测（`/usr/share/opencode/opencode-cli acp`）**

- `initialize` 返回 `protocolVersion: 1`、`agentInfo: { name: 'OpenCode', version: '2.6.7' }`、`promptCapabilities: { image: true, embeddedContext: true }`、`sessionCapabilities: { list, delete, close, resume, fork, additionalDirectories }`、`authMethods: [{ id: 'opencode-login', ... }]`。
- `session/new` 返回 `configOptions`（`id: model, category: model` 与 `id: mode, category: mode`，mode 选项含 `build` / `plan`），**没有**顶层 `modes` 字段；驱动以 `configOptions` 的 mode 识别 `plan` 只读能力。
- `session/list` 可直接列出会话（2026-12-30 隔离副本实测 30 条，带 `nextCursor` 分页，驱动按 cursor 取完）；该 CLI 需要可写 `HOME`（否则 `~/.local/share/opencode/log` 写失败），smoke 使用临时 `HOME`。
- 对既有会话执行 `session/resume` 实测约 467ms 返回 `configOptions`（model=`friday/deepseek-v4-flash`、mode=`plan`），不发 prompt；`session/load` 除返回配置外还会回放 `user_message_chunk`/`agent_message_chunk` 历史。
- 默认 smoke 只验证 initialize / list / new / probe，不调用模型，避免认证依赖与 token 费用；真实 `session/prompt` 需在已登录且有模型凭据的环境补充验证。

**测试与命令**

- 可控假 ACP 服务端：`test/support/fake-acp-server.mjs`，支持 normal、`HANG` / `HANG_DELAY`、`PERMISSION` / `PERMISSION_PEER_CANCEL`、`EXIT`、`ERROR`、`LIMIT`、`MAXTOKENS`、`REFUSAL`、图片计数、`session/list`、`session/resume/load`、`set_config_option/set_mode/close/delete`、plan mode 与 preloaded 会话；测试钩子 `FAKE_ACP_TRACE_FILE`（记录 prompt/new/close/delete/set_mode 等）、`FAKE_ACP_PRELOAD_COUNT`、`FAKE_ACP_RESUME_TITLE`、`FAKE_ACP_RESUME_MODE`、`FAKE_ACP_LIST_UPDATE_TITLE`。
- 自动化测试：`test/core/38-acp-driver.test.mjs`（协议/能力/创建/派发/停止原因/图片/权限/peer cancel/interrupt/外部取消/进程退出/只读与图片 fail-closed/模型与模式更新/Supervisor 工单派发集成/bootstrap 双配置合并/发现会话归档不 close-delete/`forward` 原样投递、空闲与忙时排队、取消移除、模型配置不变/无 model option、不支持模型与占位符模型跳过/listSessionsReport 暴露连接错误）；`test/core/25-inspector-onboard-and-audit.test.mjs`（ACP 工作区 recon 降级走本机 DSH degraded_transcript、不创建 ACP Inspector、不传 Master inspectorRoot）；`test/core/40-acp-scope.test.mjs`（ACP 既有会话经 `ria_chat_scope` 接管/关注/取关、自动 workspace 绑定与同 cwd 复用、连接后 `session_info_update` 实时更新已纳管 observe executor、接管后工单派发、非破坏性 unfollow/archive、`SupervisorService` 的 `ria_chat_forward` 直转已接管 ACP 会话且不新建 executor/ticket）。
- 可选真实 smoke：`test/optional/opencode-acp-smoke.mjs`；`npm test` 中默认跳过，手动运行 `npm run smoke:opencode-acp`（或 `RUN_OPENCODE_ACP_SMOKE=1 node test/optional/opencode-acp-smoke.mjs`）；环境无 binary 时打印跳过说明并以 0 退出。
- 本仓库 `npm test`、`npm run typecheck` 均通过；真实 smoke 本地已通过（临时 HOME）。

---

## 4. 远程 DSH 中继扩展（`role: 'relay'` + `lib/executor/remote-dsh/`，后续阶段）

核心层与协议层已在阶段 1 / 阶段 2 完整预留多 DSH 实例契约（[Executor 抽象层](../core/executor-driver.md)），远程 DSH Relay 实现本身安排在后续扩展阶段落地，届时 Supervisor、Ticket 状态机、Chat、看板与微信/QQ 通道**零改动复用**：

- **双角色分离，严守「全局唯一」**：
  - `dsh-ria` 插件配置支持 `role: 'master' | 'relay'`（默认 `'master'`）；
  - 远端机器上的 DSH 安装 `dsh-ria` 并切为 `role: 'relay'` 后，**仅运行本机极薄 `DshSessionDriver` + `RelayAgent` 传输代理**，**严禁启动 Chat 会话、Supervisor、`state.sqlite` 业务库或反思 `scheduler`**；全网仍严格只有一个阿汐（Master），避免多头调度与记忆分裂。
- **反向长连接 + 逻辑名注册**：
  - 推荐由远端 `RelayAgent` 主动通过 WSS（反向 WebSocket）长连接 Master（天然穿透 NAT/内网防火墙）并完成预共享 Token 与稳定逻辑名 `<name>` 身份校验（不绑定 IP/port，换机/改地址改配置重连不丢历史主键）；
  - Master 为每个在线远程 DSH 向 `ExecutorRegistry` 动态注册一个 `RemoteDshDriver(kind='dsh', driverId='dsh:<name>')`（完整保留 `forward / supportsImages / supportsReadOnlyInspector` 与 DSH 全部原生传输能力），会话主键统一 `${driverId}:${rawSessionId}`，工作区按 `('dsh:<name>', cwd)` 隔离并原生支持跨机器 `Plan` 与跨机器 `follows` 接棒。
- **四项协议层关键契约（已在阶段 1 抽象层对齐）**：
  1. **全能力 RPC 与增量事件流**：直接透传 `ExecutorDriver` 全部 JSON 异步方法（含 `listModels / listPresets / updateSession / compact / probeWorkspaceHead`）与基于远端持久化单调 `seq` 的实时事件流；
  2. **审批/问答 4 帧双向竞速 + 断网 Fail-open**：
     - Master 通过 `syncManagedExecutors(ids)` 将 `isBridgeActive` 白名单镜像下发至远端 `RelayAgent` 本地缓存，远端 waterfall 在本地 O(1) 同步判断 `isManaged`；**若与 Master 断网则自动 Fail-open 直接 `return next()` 放行给远端原生 UI**，绝不锁死远端用户操作；
     - 在线命中受管会话时，通过 4 个轻量协议帧（`interaction/request`、`interaction/native_settled`、`interaction/decision`、`interaction/abort_native`）把远端 `bridge.signal` 与 Master 侧 `LiveDecisionSlot` 桥接起来，实现「远端原生 Web UI ↔ Master Chat / 微信 / 看板」毫秒级多端竞速与自动撤卡；
  3. **附件透明中转**：`dispatch / forward` 的 `attachments[].path` 恒为 Master 侧可读路径，由 `RemoteDshDriver` 在传输层随请求上传到远端 Relay 暂存目录再注入远端会话；
  4. **断线不杀单 + 重连无损追平**：网络隧道断开仅向 Master 报 `anomaly('unreachable')`（**绝不发 `closed`、不误清 `pending_dispatches`、不自动 `unfollow`**，远端会话照常继续执行并写日志）；隧道恢复后 `ExecutorRegistry` 触发 `onDriverReady('dsh:<name>')` → 下发白名单并执行单驱动 `reconcileDriver('dsh:<name>')`，靠 `probe + replaySince(lastObservedSeq)` 无损追平全部断网期事件（零业务定时器）。
