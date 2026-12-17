# 外围设计 · Chat 层与收敛工具面（`lib/chat/`）

> **隶属**：[总体架构](../architecture.md) · 外围设计
> **关联文档**：[Supervisor 控制面](../core/supervisor-control.md) · [存储抽象层与领域模型](../core/storage-and-model.md) · [看板 / 通道 / ACP 扩展](board-channels-acp.md)

Chat 是全局唯一面对用户的常驻 DSH 会话，负责自然语言沟通、澄清、进度汇报与待拍板选项呈现。**严禁直写 SQLite、严禁直连 Executor 或调用 `injectUserMessage`**；所有写操作统一封装为声明式 Intent 提交给 `Supervisor`。

---

## 1. `RecentUserBuffer`（内存热更新，仅重启冷启动回填一次）

- **数据结构**：固定上限环形缓冲（默认保留最近 **10 条**真实人类用户消息，总字符上限 **12,000**），每条 `{ seq, turn, at, channel: 'web' | 'wechat' | 'qq' | 'board', text, attachments }`，并记录当前 `activeTurn` 与 `isHumanTurn: boolean`（用于 Gate 硬规则识别系统通知自发回合）。
- **运行期内存自动更新（0 次日志读）**：
  - 实时订阅 Chat 会话 `session/event`，仅采集人类 `user/message`（过滤系统/宿主通知注入）；
  - 即使 Chat 会话发生 context compaction，内存缓冲仍保留完整近期原话；仅在 Chat `sessionId` 重建时重置缓冲。
- **重启冷启动回填一次**：
  - 维护 `hydrated: boolean` 与单例 `hydrationPromise`；
  - 进程启动后首次提审时若 `!hydrated`，调用一次 `sessionController.events()` 从尾部回填最近 10 条人类消息，按 `seq` 与启动期实时捕获的消息去重合并，置 `hydrated = true`；此后正常运行时不再读日志。

---

## 2. 收敛后的 Chat 工具面（6 核心正交工具 + 1 调试工具）

所有核心写工具参数均为**声明式 Hint**（用户已直呼名称时 Chat 直接提审，**不无谓预调** `ria_chat_query`），并统一支持可选自然语言 **`chatContext?: string`**（≤300 字，传达近期对话约定、别名、目录/归档意向或显式主题命名，由 Gate 结合 `RecentUserBuffer` 独立核实）：

| 工具 | 职责 | 签名摘要 |
|---|---|---|
| **`ria_chat_query`** | Ria 领域多视角只读查询（不过 Gate） | `({ queries: Array<{ view: 'workspaces' \| 'sessions' \| 'tickets' \| 'topics' \| 'cognition', filter?, limit? }> })` |
| **`ria_chat_scope`** | 声明式纳管变更（接管 / 仅关注 / 取关 / 关注代批开关） | `({ ops: Array<{ action: 'takeover' \| 'observe' \| 'unfollow' \| 'set_observe_auto_approve', targetType: 'all_workspaces' \| 'workspaces' \| 'sessions' \| 'auto', targets?: string[], forceRecon?: boolean, enabled?: boolean }>, chatContext? })` |
| **`ria_chat_tickets`** | **双桶工单统一入口**（建单/多单 DAG + 既有单变更 + 暂停/范围急停） | `({ create?: [{ tempId?, goal, acceptance?, workspaceHint?, executorHint?, dependsHint?, followsHint?, attachments? }], actions?: [{ action: 'update' \| 'steer' \| 'pause' \| 'cancel' \| 'reopen' \| 'mark_reviewed', ticketId?, stopScope?: { kind: 'all' \| 'workspace' \| 'executor', targetHint?, includeQueued? }, message?, reason?, patch? }], chatContext? })` |
| **`ria_chat_forward`** | 严守逐字忠实的原文直接转发 | `({ target, content, attachments?, chatContext? })` |
| **`ria_chat_respond`** | 合并远程工具审批 + 提问/续答作答 | `({ responses: [{ targetHint?, kind?, decision?: 'allow_once' \| 'reject', answers?, note? }], chatContext? })` |
| **`ria_chat_memory`** | 长期记忆与规则直写 + 反思草稿审查 | `({ ops: [{ action: 'upsert' \| 'approve_draft' \| 'retire', ... }], chatContext? })` |
| **`ria_chat_debug`** | 合并调试与应急授权（原 `debug + grant`） | 仅限用户显式触发的模型/权限/归档/压缩等操作，受插件设置开关 + 显式确认 + `audit.jsonl` 三重门禁保护 |

---

## 3. 宿主运行时只读工具与外围弱耦合扩展边界

以下能力与 Ria 核心状态机弱耦合，不混入上述 6 个核心领域工具，按阶段独立挂载：

1. **宿主运行时只读工具**（不混入 `ria_chat_query`）：
   - 会话原文读取（`transcript`，透传 `ExecutorDriver.readTranscript`，供用户要求查看某执行者完整报错或近几轮原文）；
   - 宿主可用模型目录查询（`models`，供用户查看当前授权模型列表）。
2. **常规会话便捷操作与外发通道工具**（阶段 3 按需装配，详见 [看板 / 通道 / ACP 扩展](board-channels-acp.md)）：
   - 微信 / QQ 本地图片与文件外发（含 `.env / *.pem / *.key / .ssh/**` 敏感文件黑名单拦截）及推送暂停开关；
   - 普通会话改名 / 换模型 / 手动新建空白会话等薄封装；
   - 手动触发反思 / 调整反思定时频率入口。

---

## 4. 通知呈现与防失忆约定

- **统一标准工单通知**：每张工单派发及结算（`done / failed / blocked`）均走统一标准通知给 Chat（不设特殊轻量中继分支），由 Chat 按用户偏好简洁呈现。
- **审批自动放行静默**：轻量 LLM 低风险自动放行仅静默写入 `audit.jsonl`，不主动往 Chat/微信刷屏；仅 `ask_human`、`hard_deny` 或工单真卡住时主动推送。
- **看板消息统一进 Chat**：来自看板「说」与工单交互的消息附带来源提示（如 `[来自看板: Topic TP-02 / T-201]`），统一经 Chat 标准流程处理，保证 Chat 始终保有完整上下文。
