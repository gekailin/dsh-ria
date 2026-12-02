# 看板工单弹窗 v3：并列按钮 + 短文案 + 状态调整全确认（只出方案，未改实现）

> 本文件为 v3 新建，v1/v2 保持只读。所有 file:line 均以当前代码为准（HEAD 附近）。

## 1 并列按钮线框（不折叠、无「⋯」菜单）

弹窗头部一行（保留原「标为已阅」位置，按钮全部并列）：

```
+--------------------------------------------------------------------------------+
| ●  工单标题………………………………            [指示] [状态] [已阅] [×]  |
|    状态 · 等待用户 · 项目 · 主题                                                |
+--------------------------------------------------------------------------------+
```

- 四个控件，均为 26px 高、`flex 0 0 auto`，间距 gap 6px；不引入下拉菜单、不保留菜单状态机与外部点击/Escape 关闭。
- `[已阅]` 沿用现有 review 按钮（`lib/client.js:6062-6084`），只在 done/failed 显示。
- `[指示]` 点击复用现有 `SayDialog`（`lib/client.js:4423`）。
- `[状态]` 点击弹出「状态确认」行内面板（见 §3）。

## 2 按钮短文案（每个 ≤4 字）

| 按钮 | 文案 | 字数 | 说明 |
|---|---|---|---|
| 指示 | **指示** | 2 | 原「下一步指示」压缩；打开 SayDialog 的 ticket 模式 |
| 状态 | **状态** | 2 | 原「调整状态」压缩；打开状态确认面板 |
| 已阅 | **已阅** / **取消已阅** | 2 / 4 | 沿用现有 toggle 文案，不超 4 字 |
| 关闭 | **×** | 1 | 保持现状 |

## 3 状态调整的确认形态

**结论：原生 `confirm()`（一次点击即确认）。**

| 方案 | 交互 | 成本 | 取舍 |
|---|---|---|---|
| **原生 `confirm()`（选中）** | 点「恢复」→ 浏览器确认框「确认把工单恢复为 working？」→ 确定/取消 | 每个动作 1 行，约 **+6 行**（6 个状态动作） | 无需新状态、无新 UI 模块、天然阻断误触；缺点：样式不可定制、单测覆盖不到（浏览器行为） |
| 行内二次点击 | 点「恢复」→ 按钮变「确认恢复 / 取消」 | 约 **+15 行**（每个动作选中态） | 样式统一、可测试；但引入选中态与超时/外部点击复位逻辑，接近 v2 菜单的复杂度 |

覆盖范围：**所有状态调整都确认**，包括 恢复 working、重试、取消、重开（不是只确认危险动作）。

## 4 状态 × 按钮矩阵（以 `TICKET_TRANSITIONS` 与 `boardTicketAction` 为准）

代码依据：`lib/tickets.mjs:46-57`（合法迁移）、`lib/core/ticket-control.mjs:720-813`（看板动作分派）。

| 工单状态 | [指示] | [状态] 面板项 | [已阅] |
|---|---|---|---|
| `blocked(waitingOn=user)` | 显示：恢复并发送（resume+message） | 恢复 working（confirm）；取消工单（confirm） | 隐藏 |
| `blocked(waitingOn=approval/environment)` | 显示：恢复并发送（重新入队） | 取消工单（confirm） | 隐藏 |
| `blocked(waitingOn=background)` | **禁用**（等系统任务，无从指示） | 取消工单（confirm） | 隐藏 |
| `working` | 显示：发送指示（steer） | 取消工单（confirm） | 隐藏 |
| `failed` | 显示：重试并发送 | 重试（confirm，failed→open→working）；取消（confirm） | 显示 |
| `done` | 显示：新建后续工单（follows=[本票]） | 重开（confirm，done→open，不提供直改 working） | 显示 |
| `cancelled` | 显示但点击提示「需先重开」（不发请求） | 重开（confirm，cancelled→open） | 隐藏 |
| `intake/open/forked` | 隐藏（看板不展示这三态的详情操作） | 隐藏 | 隐藏 |

禁止项（不在 UI 出现）：`done → working`、`blocked → working` 直跳（代码无此边）、`cancelled → working` 直跳；均需先 open。

## 5 改动量清单与总量（对比 v2 的 +124/−7）

| 文件 | 改什么 | 预计行数 |
|---|---|---|
| lib/client.js | 头部并列按钮组（指示/状态/已阅/×）替换 v2 的「⋯」按钮与菜单容器 | **+14 / −2** |
| lib/client.js | 删除 v2 菜单状态、外部点击/Escape 关闭逻辑（v3 不再需要） | **−45 / −3** |
| lib/client.js | 状态确认：6 个动作各 1 次 `confirm()` + 非法项禁用 | **+6** |
| lib/client.js | 按状态的动作矩阵（显示/禁用/隐藏） | **+22** |
| lib/client.js | onOpenSay prop 传递 + SayDialog ticket 模式（隐藏附件） | **+18 / −2** |
| lib/client.js | sendTicketSay（POST /board/ticket action=say）+ 即时反馈 | **+14** |
| **合计** | 仅 lib/client.js | **约 +74 / −7** |

变化来源：删掉菜单状态机与外部关闭（−45）是最大节省；确认逻辑 +6；按钮布局 +14、矩阵 +22 都比 v2 的菜单项 +35 更省（线性 button 列表不需要菜单层级与箭头项）。**总量 +74/−7 < v2 的 +124/−7。**

## 6 Chat 是否知悉看板操作（调查结论，附 file:line）

### 6.1 三条链路逐条结论

| 链路 | 证据 | 结论 |
|---|---|---|
| `boardTicketAction` | `lib/core/ticket-control.mjs:720-813`：成功/失败只写 `routerEvent('ticket.board_action')`（约 :804-820），**没有** `notifyChat` / `queueChatNotice` / `notifyTicketStatus` | **不通知 Chat** |
| `onTicketTransition` | `lib/core/controller.mjs:403-410`：仅 `waitingOn==='user'` 或 `'approval'` 时 `emitTicketNotice`。看板动作落点是 `working`（resume/retry）、`cancelled`（stop）、`done`（无），**都不命中** | **不通知 Chat** |
| `chatResume` / `chatSteer` / `chatRequest(follows)` | `chatResume` → `resumeTicketLocked` → `redispatch`（`lib/core/ticket-control.mjs:809/880+`），成功路径无通知；`chatSteer`（:279/:289）只投递到 Executor；`chatRequest`（`lib/tools/handlers/chat-tools.mjs:1092`）只建票，无 Chat notice | **不通知 Chat** |
| **例外：看板「取消」** | 看板取消调用 `chatStopTicket` → `lib/core/ticket-control.mjs:540` `await this.notifyChat(makeNotice({kind:'ticket.stopped', …}))` | **会通知 Chat**（唯一例外，且是既有行为） |

### 6.2 Chat 现有读取路径
- `ria_chat_status`（`lib/tools/registry.mjs:196`）可按 ticketId 读最新状态——**只能拉、没有推**。
- 因此：看板把 blocked→working 后，Chat 的上下文仍是「等待用户」；用户问「那张单还在等我吗」，Chat 若不重新调用 `ria_chat_status` 就会**答错**。

### 6.3 具体风险场景
1. Chat 说「等你在看板确认」→ 用户在看板点「恢复」→ Chat 不知情，下一轮仍按 blocked 叙述。
2. 用户在看板重试了 failed 工单 → Chat 认为仍 failed，建议「要不要重试？」造成重复动作。
3. 用户在看板新建 follows 后续票 → Chat 完全不知道有新票，可能重复 `ria_chat_request`。

### 6.4 最小补法（二选一，均未实施）

| 方案 | 做法 | 成本 | 风险 |
|---|---|---|---|
| **A. 轻量 push notice（推荐，与取消对齐）** | 在 `boardTicketAction` 成功且 action 不是取消时，`notifyChat(makeNotice({kind:'ticket.board_action', ticketId, verb, from, to}))`；在 `lib/core/notice.mjs` 的 `KINDS`/`REQUIRED`/`renderNotice` 各加一项（约 3+3+8 行），boardTicketAction +3 行 | **约 +20 行**（notice 渲染 + 1 条测试），复用现有 `notifyChat` 与 notice 渲染边界 | `notifyChat` 会向 Ria 会话注入一条 user-role notice，可能唤醒 Chat（每次看板点击一次 turn 成本）；需要节流（同一 ticket 多动作合并） |
| **B. 回复前强制读状态（最省）** | 在 Chat 的 prompt（`lib/prompts/shared.mjs`）加一条：「回答任何工单状态/进度问题前，先调用 `ria_chat_status` 读取最新状态，不要依赖上下文里的旧通知」 | **约 +2 行 + 1 条 prompt 断言** | 依赖模型遵守；无 turn 成本、无噪音；不改变看板行为 |

建议：**先上 B（零风险、2 行）**；若之后仍出现「Chat 基于旧状态答错」，再上 A（与看板取消已有的 `ticket.stopped` 通知保持一致）。B 与 A 互不冲突，可先后落地。

A 的渲染注意（cog_265）：复用现有 notice 渲染与分段边界，携带**完整 ticketId**（不要短号），避免另造一套通知文本。

## 7 未改代码声明

- 本单只新增本设计文档，未修改 `lib/client.js`、未改任何后端代码、未改配置、未重启。
- v1（`docs/design/board-ticket-dialog-actions.md`）与 v2（`docs/design/board-ticket-dialog-actions-v2.md`）均未改动。
