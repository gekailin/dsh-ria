# 看板工单详情弹窗：手动改状态 + 「说」交互设计（v1）

> 状态：设计待确认。本文件描述交互与接口契约；前端实现（`lib/client.js`）在确认后单独开工单。

## 1. 弹窗结构

```
┌─────────────────────────────────────────────┐
│ 工单 ticket_xxx            [状态徽章]        │  ← 头部：id、状态徽章（含 waitingOn）、goal 摘要
├─────────────────────────────────────────────┤
│ 状态操作                                    │  ← 仅渲染当前状态下的合法迁移
│  [恢复并附指示] [取消]                       │
├─────────────────────────────────────────────┤
│ 说（直接下达下一步指示）                     │  ← 输入框 + 明确按钮文案（二次确认）
│  ┌───────────────────────────────────────┐  │
│  │ 例如：按方案 A 继续，先补单测…          │  │
│  └───────────────────────────────────────┘  │
│  将发送给：执行中的工单（steer）  [发送]      │
├─────────────────────────────────────────────┤
│ ✔ 已恢复为 working · 指示已投递              │  ← 反馈区（成功/失败原因，弹窗不关闭）
└─────────────────────────────────────────────┘
```

## 2. 逐状态可用操作

| 工单状态 | 状态操作 | 「说」的按钮文案 | 「说」的行为 |
|---|---|---|---|
| `blocked(waitingOn=user)` | 恢复并附指示 / 取消 | 「恢复并发送」 | resume + 文字作为指示 |
| `blocked(waitingOn=environment/approval)` | 重新入队 / 取消 | 「重新入队并发送」 | resume（重新派发） |
| `working` | （无状态操作） | 「发送给执行中的工单」 | steer |
| `failed` | 重试并附指示 / 取消 | 「重试并发送」 | failed → open → working 重派发（复用既有 retry） |
| `done` | 基于此新建后续工单 | 「基于此新建工单」 | 新建工单，`follows=[当前票]`，文字作为 goal |
| `cancelled` | 显式 reopen | 「先 reopen」→ 提示 | 返回 `cancelled_requires_reopen`，需显式 reopen 后再操作 |

**done 不提供「改回 working」**：按钮直接不渲染，接口也拒绝（`done_requires_followup`）。

## 3. 二次确认与反馈

- 「说」的发送按钮文案即确认（如「发送给执行中的工单」「基于此新建工单」），避免笼统的「确定」误触；`done` 分支额外弹一次确认（因为会**新建**工单）。
- 反馈出现在弹窗底部反馈区，成功后局部刷新状态徽章与可用操作集合；失败保留输入内容并显示 `code + message`。

## 4. 接口契约

`POST /api/board/ticket`

```json
{ "ticketId": "ticket_xxx", "action": "say|transition", "message": "…", "target": "working|cancelled", "reopen": false }
```

返回：`{ ok, action, ticketId, from, fromWaitingOn?, to, code?, message?, ... }`；失败一律 4xx + 明确 `code`（`done_requires_followup` / `cancelled_requires_reopen` / `invalid_transition` / `message_required` / `ticket_missing` 等）。

## 5. v1 范围

- **已交付**：`follows` 链修复、`POST /board/ticket` 端点、`boardTicketAction` 五状态分派与非法迁移拒绝、审计事件、后端测试。
- **待确认后实施**：`lib/client.js` 弹窗控件与二次确认 UI、看板局部刷新、`done` 新建后的跳转提示。
