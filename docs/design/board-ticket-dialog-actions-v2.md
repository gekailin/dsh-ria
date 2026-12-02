# 看板工单弹窗 v2：右上角轻量入口（只出方案，未改实现）

> 本轮只出方案，未改任何实现代码。v1 文档保持只读。

## 1. 现状取证

### 标为已阅
- 组件：TicketDetailDialog（lib/client.js:5561）。
- 按钮：lib/client.js:6062-6084，data-ria-ticket-review-btn，文案「标为已阅 / 已阅 · 标为未阅」。
- 显示条件：reviewable = effectiveStatus === 'done' || effectiveStatus === 'failed'（lib/client.js:5671）。
- 行为：toggleReview（lib/client.js:5680-5694）POST /tickets/review，body {ticketId, reviewed}；成功后写 reviewLocal、清 detail cache、调用 onReviewChange；失败静默保留当前状态。
- 位置：弹窗头部右侧，紧挨关闭按钮；flex 0 0 auto，height 26px，padding 0 10px，border-radius 6px。

### 已有的「说」弹窗
- 组件：SayDialog（lib/client.js:4423），受控弹窗：props.target 决定标题与上下文，props.onSend 负责发送，props.onClose 负责关闭。
- 标题当前只有两种：target.source === 'workspace' 时「对项目说一句」，否则「对主题说一句」（lib/client.js:4452）。
- 发送：内部 send（lib/client.js:4567 附近）调用 props.onSend({ text, attachments })。
- 现有调用点：lib/client.js:7915-7924，父层 sayTarget ? SayDialog；onSend 把 sayTarget + text + attachments 传给 sendAsk。
- sendAsk（lib/client.js:7614）POST /ask，不是 /board/ticket；这是 v2 复用「说」弹窗时必须替换的发送回调。
- SayDialog 自带附件上传（添加附件按钮，lib/client.js:4673），而 /board/ticket 只接收 message，不接收附件；v2 的工单模式必须隐藏附件入口或明确丢弃附件。

### 弹窗头部 DOM / spacing
当前结构（lib/client.js:6029-6094）：

div header: display flex; alignItems flex-start; gap 9px; marginBottom 10px
  span dot: flex 0 0 8px; 8x8; marginTop 7px; borderRadius 50%
  div middle: flex 1 1 auto; minWidth 0
    div title: fontSize 16; fontWeight 700; nowrap + ellipsis
    div meta: display flex; gap 6px; flexWrap wrap; marginTop 3px; fontSize 11
  button review: flex 0 0 auto; height 26px; padding 0 10px; borderRadius 6px
  button close: flex 0 0 auto; 26x26; borderRadius 6px

结论：右侧是「review 按钮 + close 按钮」两个固定 26px 元素；新增入口只要插在这两个之间，不会改变左侧标题/副标题布局。

## 2. v2 交互设计（推荐）

推荐：**保留原「标为已阅」按钮，在它左边加一个 26x26 的「⋯」菜单按钮**；菜单里放「下一步指示」和「调整状态」。

理由：
- 只新增一个紧凑按钮和一个绝对定位菜单，不动头部 flex、不动标题区、不新增整块区域；比把 review 也塞进菜单少一次点击回归。
- review 在 done/failed 是高频动作，保留一键；菜单只在需要状态操作或指示时展开。
- 菜单可按状态动态列出合法项，done 不出现「调整状态」，cancelled 只出现「重新打开」。

ASCII 线框（弹窗头部这一行）：

+--------------------------------------------------------------+
| ●  工单标题………………………………                 [⋯] [标为已阅] [×] |
|    状态 · 等待用户 · 项目 · 主题                                |
+--------------------------------------------------------------+
                    |
                    +-- 点 [⋯] 展开：
                        +----------------------+
                        | 下一步指示…           |
                        | 调整状态  ▸           |
                        +----------------------+
                              |
                              +-- working: 取消工单
                              +-- blocked: 恢复为 working / 取消
                              +-- failed:  重试（working）
                              +-- cancelled: 重新打开
                              +-- done:    无（走下一步指示）

菜单是 absolute 定位，right 0、top 30px，z-index 高于弹窗内容；点击外部/Escape 关闭。

## 3. 四个关键决定

### 3.1 标为已阅
保留原按钮和原行为，不合并进菜单。理由：现有 review 是 done/failed 的一键动作，合并会降低效率并增加回归面；v2 只加菜单。

### 3.2 调整状态
菜单内「调整状态」展开二级项，直接列出**当前状态可用的目标**，不再先选目标再二次确认。

合法项以 boardTicketAction（lib/core/ticket-control.mjs:720-813）和 TICKET_TRANSITIONS（lib/tickets.mjs:46-57）为准：
- working -> 取消（boardTicketAction 的 target='cancelled' 调 chatStopTicket）
- blocked -> 恢复为 working（chatResume）或 取消
- failed -> 重试（target='working'，chatResume 走失败重试）；不提供取消（failed 只能到 open，chatStopTicket 不合法）
- cancelled -> 重新打开（target='working', reopen=true）；打开后才可「下一步指示」
- done -> 不显示调整状态（done 不能直接回 working，boardTicketAction 返回 done_requires_followup）
- open/intake/forked -> 不显示（boardTicketAction 没有对应合法分支）

不二次确认：用户已经点菜单项，动作本身由后端状态机校验；失败用 toast + 菜单内错误行显示 code/message，保留弹窗不关闭。

### 3.3 下一步指示复用「说」弹窗
菜单项 -> 调 props.onOpenSay({ source: 'ticket', ticketId, status, title }) -> 父层设置 sayTarget -> 渲染 SayDialog。

SayDialog 需要新增的传参：
- target: { source:'ticket', ticketId, status, title }
- allowAttachments: false（/board/ticket 只收 message，附件入口隐藏）
- onSend: 收到 text 后调用 sendTicketSay，而不是 sendAsk

sendTicketSay（新函数，约 12 行）：
- POST /board/ticket，body { ticketId: target.ticketId, action: 'say', message: text }
- 成功后关闭 SayDialog、toast「已发给 Ria」、scheduleBoardRefresh(50) 刷新看板/详情
- 失败保留输入、toast 显示 code/message

是否需要「指示 vs 回复」标识：不需要新增字段。请求已有 action='say' + ticketId，HTTP 路由（lib/http/router.mjs:236-266）和审计 ticket.board_action（lib/core/ticket-control.mjs:806 附近）已经能区分；SayDialog 只负责文本入口，不改变后端语义。

发消息即生效，无额外确认：点菜单「下一步指示」-> 打开已有 SayDialog -> 输入 -> 点「发送」-> POST /board/ticket(action=say) -> 关闭/刷新。与现有说弹窗一致，不增加确认步骤。

### 3.4 无弹窗路径的反馈
- 调整状态：菜单项点击后立即禁用并显示「处理中…」；成功 toast（如「已恢复为 working」），失败 toast + 菜单内红字，弹窗不关闭。
- 标为已阅：沿用现有 reviewBusy 与静默失败，不改。

## 4. 按状态区分的入口

| 工单状态 | 标为已阅 | 下一步指示 | 调整状态可用项 |
|---|---|---|---|
| working | 不显示（reviewable=false） | 可用（steer） | 取消工单 |
| blocked | 不显示 | 可用（resume） | 恢复为 working / 取消 |
| failed | 可用 | 可用（resume/retry） | 重试（working） |
| done | 可用 | 可用（新建 follows 工单） | 无 |
| cancelled | 不显示 | 需先重新打开 | 重新打开（reopen=true） |
| open/intake/forked | 不显示 | 不提供 | 不提供（后端无合法分支） |

## 5. 改动量清单

估算口径：只改 lib/client.js；行数按新增/修改 JSX 与状态逻辑粗估，不含格式化。

| 文件 | 改什么 | 预计行数 |
|---|---|---|
| lib/client.js | TicketDetailDialog 新增菜单 open/close 状态、外部点击/Escape 关闭、菜单容器 | +45 / -3 |
| lib/client.js | 头部右侧插入 26x26「⋯」按钮；保留 review 与 close | +12 / -2 |
| lib/client.js | 菜单项与按状态合法迁移表（working/blocked/failed/cancelled/done） | +35 |
| lib/client.js | onOpenSay prop 从 board overlay 传入 TicketDetailDialog；ticket target 传给 SayDialog | +10 |
| lib/client.js | SayDialog 增加 ticket 标题、allowAttachments=false 隐藏附件入口 | +8 / -2 |
| lib/client.js | sendTicketSay（POST /board/ticket action=say）与成功/失败反馈 | +14 |
| 合计 | 只动 1 个文件 | 约 +124 / -7 |

总量估计：**总共约 +124 / −7 行，只动 lib/client.js 一个文件**。

说明：这是估算，不是实测 diff；最大块是菜单与合法迁移表，若复用现有样式常量可再少 10-20 行。

## 6. 与 v1 的差异

v1 在弹窗里新增「状态操作」大块 + 「说」大块 + 反馈区并重排结构；v2 只在头部右侧加一个「⋯」菜单，复用已有 SayDialog，不新增区域、不重排布局。

## 7. 后端是否需要配合

**不需要改后端，52bcce5 已够。**

- POST /api/board/ticket 已存在：lib/http/router.mjs:236-266。
- boardTicketAction 已支持 action=say|transition、target=working|cancelled、reopen：lib/core/ticket-control.mjs:720-813。
- done 的 knownTicket 回退：lib/core/ticket-control.mjs:734-748。
- 审计 ticket.board_action：lib/core/ticket-control.mjs:806 附近。

v2 只需要前端调用现有端点；不需要新接口、不需要改返回结构。

## 8. 只读声明

- 本轮只新增本文档，未改前端/后端实现代码。
- 未提交、未重启。
- v1 文档 docs/design/board-ticket-dialog-actions.md 未改。