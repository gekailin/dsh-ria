# 设计：用非 surface 事件承载「请通过 Ria 下达任务」

> **本单只出设计，不改代码、不重启。** 评审通过后另开实施单（§14 列出前置决策）。
> 工单：`ticket_mwyc67nq_2df3eae02a`；上游调研：`ticket_mwyaogq0_b5cd97a779`（机制③）。
> 证据口径：DSH 宿主以 TypeScript 源码随包发布，下文 `file:line` 均为 `/home/gkl/.nvm/versions/node/v26.2.0/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/<pkg>/src/...` 的可读行号；Ria 侧为仓库内文件。

---

## 0. TL;DR（评审先看这 6 行）

1. **零模型调用可行**：`agent/pre-step` 在 step 0 返回 `{ kind:'enter', messages: [] }` → `turnEnds={kind:'completed'}`、**不花模型调用**（`agent.ts:359-365`），且不写任何 surface 消息。
2. **提示可见**：只有 5 类事件能进模型（`surface.ts:50-56`），插件记录 `plugin:*` 不在其中（`types.ts:531-537`），`deriveMessages()` 只遍历 surface 节点（`index.ts:1079-1100`）→ 「只展示不进模型」的机制成立。
3. **但「写插件记录」这一步今天第三方插件做不到**：安全写法只有 `appendPluginRecord()`（`index.ts:498-504`，自动 `ignorable:true`），而裸 `session.append('plugin:...')` 会产出**读不回来的会话**（`storage-contract.ts:69-93` 判据 `:75-80`）。`@deepseek-ai/dsh-session` 在本机 repo/profile 均 `ERR_MODULE_NOT_FOUND`（实测），只有 dsh 安装目录内可解析 → **需要 DSH 上游暴露一个 service 方法**（约 10 行），或用脆弱的 install-path 动态 import（不推荐）。
4. **最大风险已查清**：无 working 票时，空 turn 的 `turn/end(completed)` 结算为 `terminal_or_no_ticket`（`controller.mjs:7784`），无副作用；**有 working 票时会被 `settleEmptyTurn` 打成 `blocked(waitingOn=executor, empty_turn)`**（`controller.mjs:7962-7978`）→ 新路径**必须 gate 在「无 working 票」**。
5. **顺带发现既有缺陷**：当前「注入提示」分支在有 working 票时，模型的提示文本会被 `settleCompletedTurnFallback` 当成 done 报告 → **票被结为 done**（`controller.mjs:7898-7913`、`:7916`）。新设计要顺带加一条「被劫持 turn 不结算」保护（P2）。
6. **零上游依赖的降级形态**：`conversation.input.dock` 常驻提示条（Ria 已注册，`lib/client.js:7637-7643`）+ `messages: []`，可先落地；事件卡片等上游 API 到位再补。

---

## 1. 目标与约束

| 目标 | 判据 |
|---|---|
| 不触发模型调用 | 该 turn 不产生 `assistant/attempt` / `step/start`（`agent.ts:529-535` 为每次请求落 attempt） |
| 提示在 session 界面可见（非 toast） | 会话正文出现一条提示卡片，且重开会话仍在（持久事件） |
| 不改用户会话的模型上下文 | `deriveMessages()` 在该 session 上不含提示/原文摘要（`index.ts:1079-1100`） |
| 状态机不被破坏 | 不误结算/误阻塞工单；executor 状态回到可派发 |

**只读约束**：本单不写代码、不改配置、不重启；本文所有「改动」都是提案。

---

## 2. 现状（Ria 侧实现，file:line）

`lib/core/controller.mjs`：

- `onPreStep` 定义在 `:1557`；注册在 `lib/index.js:3100`（`ctx.on('agent/pre-step', …)`）。
- 拦截判定 `:1601-1606`：`source.kind === 'user' && !isRiaRequestId(source.rpcId)`。
- 现状做法 `:1612-1624`：
  ```ts
  const instruction = '检测到用户直连消息（非 Ria 注入）…只输出下面这段原文：\n' + reply
  const notice = this.service.hostMessage(instruction, 'direct-user-notice')
  return { ...decision, messages: [notice] }
  ```
- `hostMessage`：`lib/index.js:3090-3097`，`source = { kind:'ria-task-host', form, rpcId: ria_… }` → **是 surface 的 `user/message`**。
- 后果：`agent.ts:469-483` 只 append `decision.messages`，于是注入的指令进 surface；`:485-496` 发 `llm.stream` → **1 次模型调用**；`:582` 模型回复再落一条 surface。
- 成本：**每次直连 = 1 次模型调用 + 2 条 surface 消息**（长期留在该会话历史里）。

---

## 3. 四组证据复核（逐条 file:line，独立于 cog_261）

### 3.1 只有 5 类事件进模型

`dsh-session/src/surface.ts:50-56`：
```ts
const SURFACE_EVENT_TYPES = new Set<string>([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])
```
`dsh-session/src/types.ts:447-452`（`SurfaceEventType` 联合）同集合。插件记录的类型是 `plugin:<segments>`（`types.ts:531-537`），且注释明确「A record type is never a SessionEventMap member」→ **不可能进 surface**。

### 3.2 deriveMessages 只派生 surface 节点

`dsh-session/src/index.ts:1079-1100`：
```ts
deriveMessages(): Message[] {
  const surface = this.surface
  const nodes = surface.nodes
  ...
  for (const seq of nodes.slice(this.derivedNodes)) {
    const msg = this.deriveEventMessage(this.log[seq]!)
    if (msg) this.derived.push(msg)
  }
  ...
}
```
配合 `:1065-1066` 的注释「a raw event with no marker (a chunk, a turn boundary) is correctly absent」，以及 `surface.ts:72-76`（`isSurfaceEvent` 要求「类型 ∈ 5 类 **且** 带 `surfaceOp`」）→ 没有 `surfaceOp` 的插件记录**不会**被派生进模型历史。

### 3.3 pre-step 空返回 = 零模型调用

`dsh-agent-loop/src/agent.ts:359-365`：
```ts
if (turnEnds && decision.messages.length === 0) break
// A removed waking message or an enter decision rewritten to empty
// still owns the initial turn boundary, but it spends no model call.
if (phase.step === 0 && decision.messages.length === 0) {
  turnEnds = { kind: 'completed' }
  return false
}
```
`:367` `step/start` 被跳过；`:428` finally 里 `session.append('turn/end', { turn, reason: turnEnds })` → `reason={kind:'completed'}`。
（边界：`:359` 的分支要求 `phase.step > 0` 时同样空才 break；我们的场景是 step 0，稳定命中 `:362`。）

### 3.4 「非 surface 但被渲染」的现成范例

`dsh-client-ui-chat/src/client/conversation-nodes/compaction.ts:37-57`：
```ts
export const compactionDefinition: ConversationNodeDefinition<CompactionState> = {
  kind: 'compaction',
  target: 'chat',
  match: (event) => {
    if (event.type === 'compaction/start' || event.type === 'compaction/summary' || event.type === 'compaction/end') { … }
    return null
  },
  update: (context, match) => updateCompactionState(context.state, match),
  buildViewNode: (context) => { … return chatNode(context, 'compaction', marker.seq, marker) },
}
export function registerCompactionConversationNode(ctx) { ctx.uiConversation.events.register(compactionDefinition) }
```
- `compaction/*` **不在** `SURFACE_EVENT_TYPES` 里（见 3.1），却被渲染成会话行 → 「只展示不进模型」有现成先例。
- 渲染器注册在 keyed 槽 `conversation.chat.node`（`dsh-client-ui-chat/src/client/chat/register-node-renderers.ts:41-53`；槽声明 `dsh-client-ui-chat/src/client/contract/slots.ts:443-455`，注释「a kind with no occupant renders no row」）。
- 未匹配事件的 stock 兜底只认 **append-surface**（`fallback.ts:24-26`）→ 我们的非 surface 事件不会被兜底渲染。

---

## 4. 事件定义

### 4.1 类型名

`plugin:ria/direct-blocked`

- 语法遵循 `PluginRecordType`（`dsh-session/src/types.ts:531-537`）：`plugin:` + 小写字母/数字/`.`/`_`/`-` 的分段；`ria/direct-blocked` 合法。
- 用包名 `ria` 作命名空间，避免与其他插件记录冲突。

### 4.2 payload（JSON Schema 草案）

```jsonc
{
  "v": 1,                              // schema 版本，便于客户端前向兼容
  "at": 1795... ,                      // 事件时间戳（ms，与 event.time 一致，方便客户端排序/展示）
  "sessionId": "session-7421ce08-…",   // 被拦截的会话
  "role": "executor",                  // executor | advisor | sage（不含 co-managed，见 §9）
  "turn": 167,                         // 被劫持的 turn（用于与 turn/start|turn/end 关联）
  "reason": "direct-user-message",     // 固定枚举，未来可扩展
  "excerpt": "把 A 块的 09 mosaic 再画一次…",  // 已脱敏摘要，≤ 80 字符（见 4.3）
  "excerptChars": 42,                  // 摘要字符数（不含省略号），用于 UI 判断是否截断
  "excerptTruncated": true,            // 原文是否被截断
  "hint": "请通过 Ria 下达任务。Advisor/Executor 只接受 Ria 派发的工单，直接对话不会被处理。",
  "suggest": { "via": "Ria", "tool": "ria_chat_request" }   // 可选，给用户可点击的下一步
}
```

**完整事件示例**（会话日志中的一条）：

```json
{
  "type": "plugin:ria/direct-blocked",
  "seq": 18193,
  "time": 1795712400123,
  "data": {
    "v": 1,
    "at": 1795712400123,
    "sessionId": "session-7421ce08-1e35-4049-922f-d994e88d013c",
    "role": "executor",
    "turn": 168,
    "reason": "direct-user-message",
    "excerpt": "把 A 块的 09 mosaic 再画一次",
    "excerptChars": 19,
    "excerptTruncated": false,
    "hint": "请通过 Ria 下达任务。Advisor/Executor 只接受 Ria 派发的工单，直接对话不会被处理。",
    "suggest": { "via": "Ria", "tool": "ria_chat_request" }
  },
  "ignorable": true
}
```

### 4.3 脱敏规则（硬约束）

| 规则 | 取值 | 理由 |
|---|---|---|
| 只存摘要，不存原文全文 | `excerpt` 截断到 **80 字符**（`Array.from` 计数，含表情安全） | 卡片单行展示；原文本来就在 `agent/inbox/spliced`（`inbox.ts:223`）的会话日志里，再存一份只会放大隐私面 |
| 先归一化再截断 | `String(text).replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim()` | 避免换行/控制字符破坏卡片布局 |
| 不存标识类字段 | 不写 `rpcId`、附件/图片/文件引用、`clientTimeZone`、principal | 与请求身份解耦，避免把关联线索写进长期日志 |
| 不做任何编码 | 不 base64、不做 hash 以外的变换 | 防止「脱敏」变成不可审计的乱码；本设计不需要 hash |
| 超长原文 | `excerptChars` + `excerptTruncated` 让 UI 能提示「已截断」 | 用户知道有内容没显示，可回 Ria 处补发 |
| 已知泄露面 | `agent/inbox/spliced` 仍含全文（现状即如此，非本设计新增） | 在风险清单 R5 明示 |

### 4.4 幂等/去重

- 每个「被拦截的 turn」**最多一条**记录：Ria 侧维护 `directBlockedTurns: Map<sessionId, turn>`（内存，绑定 turn），append 成功后写入；同一 turn 的重复 pre-step 直接跳过。
- 事件本身不可变、无更新语义；重复消费由客户端按 `seq` 去重（assembler 以 `kind+id` 分组，`id=String(seq)`）。

---

## 5. 「非 surface 就安全」的结论

| 断言 | 证据 | 结论 |
|---|---|---|
| 不进 surface | `surface.ts:50-56` + `types.ts:531-537` | 成立 |
| 不进 deriveMessages | `index.ts:1079-1100`（只遍历 surface.nodes）、`:1065-1066` | 成立 |
| 不会被压缩/折叠逻辑捡起 | 折叠只作用于 surface 节点（`surfaceOp` 驱动的 `replace`，见 `types.ts:461-468`） | 成立（代码推导） |
| 持久化安全 | 必须 `ignorable: true`；否则 `storage-contract.ts:69-93`「refusing to interpret the log」 | **仅当用 `appendPluginRecord`**（其 `index.ts:941` 自动置位） |
| 重开会话仍可见 | 事件已落日志；客户端 assembler 遍历**所有** session event（`assembler.ts:563-582` 用 `eventDefinitions.forEvent(type)`，无 surface 过滤） | 成立（但依赖 Ria 渲染器存在，见 §6） |

---

## 6. 客户端渲染器设计

### 6.1 需要两件东西（缺一不可）

1. **Conversation Definition**：把 `plugin:ria/direct-blocked` 事件变成一个 ChatNode。
2. **ChatNode 渲染器**：在 keyed 槽 `conversation.chat.node` 里用同一个 kind 注册 React 组件（槽文档：`slots.ts:443-455`「a kind with no occupant renders no row」）。

### 6.2 Definition（示意，实施单落地）

```ts
// 伪代码；实际写在 Ria 的客户端入口（lib/client.js 的 apply(ctx) 内）
ctx.uiConversation.events.register({
  kind: 'ria-direct-blocked',
  target: 'chat',
  match: event => event.type === 'plugin:ria/direct-blocked'
    ? { id: String(event.seq), role: 'start' }
    : null,
  start: (_context, match) => match.event.data,
  update: context => context.state,
  buildViewNode: context => context.state === undefined
    ? null
    : chatNode(context, 'ria-direct-blocked', context.state.at ?? context.state.v, context.state),
})
```

### 6.3 渲染器（示意）

```ts
ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
  { name: 'conversation.chat.node', key: 'ria-direct-blocked', locale: NS },
  function RiaDirectBlockedCard(props) { … }
))
```

卡片形态（文案固定在 payload.hint，便于后续改文案不用升客户端）：

```text
┌───────────────────────────────────────────────┐
│ 🔒 直连消息未执行                               │
│ 请通过 Ria 下达任务。Advisor/Executor 只接受    │
│ Ria 派发的工单，直接对话不会被处理。            │
│ 你的消息（摘要）：把 A 块的 09 mosaic 再画一次… │
│ → 在 Ria 会话里发送，或让 Ria 转交               │
└───────────────────────────────────────────────┘
```

### 6.4 注册入口与依赖

- Ria 的客户端是**手写 bundle**（`lib/client.js`，`window.__ModuleLoader__.load({ factory: (require) => … })`，`:1-6`），已有 `ctx.slots.inject` 用法（`apply(ctx)` 于 `:7619`，注册于 `:7620-7658`）。
- 需要在 `package.json` 的 `dsh.client.inject`（`:66-74`）里补 `@deepseek-ai/dsh-client-ui-conversation`（`uiConversation` 服务的归属包，`dsh-client-ui-conversation/src/client/index.ts:114`）。
- **待隔离验证**：第三方客户端插件能否直接 `ctx.get('uiConversation')`。依据：Ria 已在用同源的 `ctx.slots`（`lib/client.js:7620`），说明跨包服务可用；但 `uiConversation` 的 inject 契约需在浏览器里实测一次（`typeof ctx.uiConversation`）。

### 6.5 旧版本 / 未注册渲染器的 fallback（必须明确）

| 场景 | 行为 | 判定 |
|---|---|---|
| 客户端有 Ria 新版本 | 卡片正常渲染 | 通过 |
| 客户端缺 Ria 渲染器（插件半升级） | 事件仍在日志；assembler 无 match → **不渲染、不崩溃**；stock fallback 只认 append-surface（`fallback.ts:24-26`）→ 该事件**静默** | 可接受但用户看不到提示 |
| 事件 `data` 非法/旧版本字段缺失 | Definition 只做透传，`buildViewNode` 对缺 `hint` 用内置默认文案；缺 `excerpt` 只显示提示 | 通过（渲染器必须对未知字段容错） |
| 完全降级（客户端无法升级） | 依赖 §7.6 的 dock 常驻提示条（不依赖事件） | 通过（需实施单同时做） |

---

## 7. pre-step `messages: []` 的确切语义（最大风险点，已逐跳查证）

### 7.1 调用链与后果

| 跳 | file:line | 结果 |
|---|---|---|
| pre-step 返回 | `agent.ts:302-319`（waterfall） | listener 返回 `{kind:'enter', messages: []}` |
| 空消息判定 | `agent.ts:362-365` | `turnEnds={kind:'completed'}`，`return false`（**不 append step/start、不发请求**） |
| turn 收尾 | `agent.ts:425-432` | `finally` 里 `session.append('turn/end', { turn, reason:{kind:'completed'} })` |
| 驱动退出 | `agent.ts:433` | `if (!this.inbox.hasPending) return false` → 回到 idle |

**结论**：turn 正常结束（`completed`），不会异常；不产生 `step/start` / `assistant/attempt` / `assistant/message` / `user/message`（这几类 surface 一律没有）；会话日志只多出三条**非 surface** 事件：`agent/inbox/spliced`（投递时）、`turn/start`、`turn/end`。

### 7.2 Ria 侧 turn/end 处理

`lib/core/controller.mjs:1211-1247`：

```ts
} else if (event.type === 'turn/end') {
  const kind = turnEndKind(event.data && event.data.reason)          // :1212
  if (kind !== 'completed') { … onExecutorTurnFailed … return true } // :1216-1220
  …
  void this.withExecutorLock(id, async () => {
    await this.settleTicketFromExecutorEvent(id, event, { locked:true })   // :1232
    this.clearExecutorRuntimeState(id, 'turn.end', { ticketId, clearTurn:true }) // :1236
    this.state.addExecutor(id, { lastTurnAt: now(), lastTurn: turn }, …)   // :1237
    if (!hadOutput) this.notifyTicketlessAbnormalEnd(…)                   // :1238
    if (currentTicketId) await this.retryManagerInboxAtTurnEnd(…)         // :1239-1245
  })
}

```

### 7.3 工单结算影响（分两条链路，按 cog_238）

1. **turn 状态链路**：`clearExecutorRuntimeState`（`controller.mjs:764-790`）把 executor 行复位 `status:'idle', currentTicketId:null`；若本来就是 idle 则空操作（`:779`）。→ 安全。
2. **工单结算链路**：`settleTicketFromExecutorEvent`（`:7769`）：
   - **无票**（这是我们新路径的前提）：`:7784` `if (!ticket || TERMINAL.has(ticket.status)) return {ok:true, settled:false, reason:'terminal_or_no_ticket'}` → **不结算**。
   - **有 working 票**：`:7807 settleCompletedTurnLocked` → `:7845` 无终态报告 → `:7898 settleCompletedTurnFallback` → `:7901-7902` 无 assistant 文本 → **`:7962-7978 settleEmptyTurn`：把票置 `blocked(waitingOn='executor', reason='empty_turn')`**，并发 `notifyTicketStatus(blocked, '阻塞：executor 回合没有结论')`。
3. **异常结束通知**：`:1238 → :1265-1267` `notifyTicketlessAbnormalEnd` 要求 `isCoManaged(executor)`；managed executor 直接 `return false` → 无额外提示。co-managed 不走本拦截（`:1588-1591`），不相关。

**结论（最大风险的明确答案）**：
- 无票 → **零副作用**（仅 idle 复位，日志多 3 条非 surface 事件）。
- 有票 → **会把 working 票打成 blocked(empty_turn)** → **新路径必须 gate 在 `executorWorkingTicket(sessionId) == null`**。这也是本设计的第一条硬约束。

### 7.4 既有分支的额外发现（P2，实施单可选）

当前注入分支（有 working 票时）会产出 assistant 文本（模型复述提示）→ `settleCompletedTurnFallback`（`:7898-7913`）把它当作 done 报告 → `settleDoneReport`（`:7916`）→ **票被结为 done**。
→ 建议实施单加一个「被劫持 turn 不结算」的保护：pre-step 记 `hijackedTurns.set(sessionId, turn)`，`settleCompletedTurnLocked` 开头命中则 `return {ok:true, settled:false, reason:'hijacked_turn'}`（~10 行）。这同时让「有票直连」不再可能误结单。

### 7.5 另一个副作用：`confirmExecutorTurnStart`

`turn/start` 会调 `this.service.confirmExecutorTurnStart(id)`（`controller.mjs:1207` → `lib/index.js:2740-2745`），把**等待该 session 的 dispatch 尝试**标记 confirmed。风险场景：先有一个 pending dispatch、随后用户直连消息成为该 turn 的 claimed 消息 → dispatch 被提前确认。
缓解：新路径入口额外检查「该 session 无 pending dispatch」（`service.dispatchPending` 内查 `targetSessionId===id && !confirmedAt`）；或接受（dispatch 的 prompt 与直连消息在同一 inbox，FIFO 下通常 dispatch 先被 claim，直连消息落到下一轮 → 不触发本分支）。**建议实施单加这个前置检查，并在文档/事件里记录。**

### 7.6 `messages: []` 的 UI 观感（未实测）

用户消息**不会出现在正文**（因为 `user/message` 永不 append，`agent.ts:469-483` 只 append `decision.messages`），所以提示卡片必须**自带摘要**，否则用户会觉得消息凭空消失。
另有两个待验证点：
- 空 turn（`turn/start` + `turn/end`、无 step）在 Chat 里是否留下空行/被折叠 → **无法从源码判定，需隔离验证**（验证方法见 §13.2）。
- 用户 pending 回显的清理：`acceptPrompt` 在 RPC accepted 时已发布回显（`session.ts:321-345`），权威事件缺失时回显何时退役 → **无法从源码判定，需隔离验证**（`session.ts:313-319` 是失败分支，不适用）。

---

## 8. 兜底方案对比（A/B/C）

| 方案 | 实现 | 模型调用 | surface 写入 | turn 结束态 | 工单影响（无票 / 有票） | 客户端展示 | 判定 |
|---|---|---|---|---|---|---|---|
| **A. `messages: []`**（推荐主路径） | pre-step 返回空 | **0** | 0 | `completed` | 无票：无；有票：**blocked(empty_turn)** → 必须 gate | 需卡片/dock | **推荐（gate 后）** |
| B. 返回一条 `tool/result` | `decision.messages` 只能放 `UserMessage`，塞 tool_result 会造孤儿配对（`tool/result` 是 surface，`surface.ts:54`） | 0 | **1（surface）** | completed | 同上 | 无卡片 | **不可行** |
| C. `{kind:'reject'}` | `runtime-types.ts:139-140` + `agent.ts:354-357` | **0** | 0 | `blocked` | 无票：Ria 走 `onExecutorTurnFailed`（`:1216-1220`）产生 `turn.failed` 噪声事件；有票：`settleTurnEnvironment` 可能把票置 blocked | 需卡片/dock | **备选**（若 A 的空 turn 在 UI 有异常，退 C） |

**主路径 A**；回退判据：若隔离验证发现「空 completed turn」在 Chat 里产生不可接受的残留（空行/错误态）或 `turn/end` 处理异常 → 退 C，并接受一条 `turn.failed` 事件噪声。

---

## 9. 与现有 `blockDirectUserMessages` 的关系（2×2 矩阵）

| session 类型 | 当前拦截行为 | 新设计 | 说明 |
|---|---|---|---|
| **managed executor，无 working 票**（主场景） | 注入提示 → 1 次模型调用 + 2 条 surface | **替换**：`messages: []` + `plugin:ria/direct-blocked` + 卡片 | 外部可见语义变化：**不再有模型回复**，改为系统卡片；消息仍不被执行 |
| **managed executor，有 working 票** | 注入提示（**可能误结单**，见 7.4） | **保留现状分支**（暂不切换）+ 建议加 P2 结算保护 | 切换成空返回会把票打成 blocked，更糟；等 P2 保护落地后再统一 |
| advisor / sage | 注入提示 | **替换**（同主场景；advisor 无票，安全） | 与 executor 一致 |
| co-managed / 普通会话 | 不拦（放行） | 不变 | — |
| `blockDirectUserMessages === false` | 放行 | 不变 | — |
| 有 `blocked(waitingOn=user)` 票 | 放行 | 不变（`:1598-1600`） | — |

**推荐：并存（按场景分支），不是全局替换。** 理由：有票场景的空返回会改变工单状态机语义（blocked），必须等 P2 保护与隔离验证；无票场景可立即替换。
**迁移影响**：无票场景下，用户从「收到一段劝退文字」变成「收到一张系统卡片」——文案可完全一致（`hint`），只是不再消耗模型；对 Ria 的 `watchRelay`/审计无影响（不产生 assistant 消息，故不会被当成协管 relay 或异常结束）。

---

## 10. 可达性（决定的可行性边界）

### 10.1 安全写法只有 `appendPluginRecord`

- `dsh-session/src/index.ts:498-504` `appendPluginRecord(session, type, data)` → `#appendRecord`（`:929-946`）→ 事件带 `ignorable:true`（`:941`）。
- 持久化读路径：`dsh-session-persistence/src/storage-contract.ts:69-93`，判据 `:75-80`「未知类型且非 ignorable → refusing to interpret the log」。
- **裸 `session.append('plugin:…')` 不可用**：`snapshotAppend`（`index.ts:521-537`）不写 `ignorable`，append 路径也没有该参数 → 会写出**本机读不回来的会话**（毒化日志）。

### 10.2 第三方插件今天拿不到这个函数（实测）

```text
$ cd <dsh-ria repo> && node --input-type=module -e "import.meta.resolve('@deepseek-ai/dsh-session')"
ERR_MODULE_NOT_FOUND

$ cd ~/.dsh/profiles/web && node --input-type=module -e "import.meta.resolve('@deepseek-ai/dsh-session')"
ERR_MODULE_NOT_FOUND

$ cd <dsh install> && node --input-type=module -e "import.meta.resolve('@deepseek-ai/dsh-session')"
file:///…/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session/lib/index.js
```

- 生态惯例：第三方插件只依赖 `ctx` 服务（`dsh-better-sidebar` 的运行时 JS 不 import `@deepseek-ai/*`，只有 `.d.ts` 类型引用）。
- 复制一份依赖也不可行：`appendPluginRecord` 走复制品自己的 `commitPluginRecord` → 对宿主 `Session` 实例调用私有方法 `#appendRecord` 会因 private brand 不匹配抛错（`index.ts:920/929`）。

### 10.3 三条可行路线

| 路线 | 做法 | 代价 | 结论 |
|---|---|---|---|
| **U1（推荐）DSH 上游** | 在 `SessionStore`（`dsh-session/src/index.ts:1144`）加一个方法，如 `appendPluginRecord(sessionId, type, data)`，内部调现有 `appendPluginRecord`；或给 `Session` 加 public 的 `appendRecord` | 上游 ~10 行 + 一次发版 | **唯一干净路线** |
| U2（折中，不推荐） | Ria 运行时按 dsh 安装路径 `createRequire` 解析并动态 import **同一文件**（ESM 缓存保证同一实例） | 需猜安装路径（`process.argv`/`npm root -g` 启发式），升级/换 node 版本即碎 | 仅作应急 |
| **U3（零上游，先落地）** | **不写新事件**：`messages: []` + `conversation.input.dock` 常驻提示条（Ria 已注册，`lib/client.js:7637-7643`） | Ria 侧 ~40 行 | **可立即实现**；缺点是会话级提示、非逐次卡片 |

**推荐组合**：先落 U3（保证「不调模型 + 界面可见」两个目标立刻达成），同时向上游提 U1；U1 到位后升级为逐次卡片（事件 + 渲染器）。

---

## 11. 风险清单

| # | 触发条件 | 影响 | 兜底/缓解 |
|---|---|---|---|
| R1 | 有 working 票时走 `messages: []` | 票被 `settleEmptyTurn` 打成 `blocked(waitingOn=executor)`（`controller.mjs:7962-7978`） | **硬 gate**：`executorWorkingTicket(sid)==null` 才走新路径；有票保留现状 |
| R2 | 客户端未装/未加载 Ria 渲染器 | 事件静默、用户看不到卡片 | 同时上 dock 常驻提示条（§10.3 U3）；渲染器对缺字段容错 |
| R3 | 空 completed turn 在 Chat 渲染异常（空行/可折叠异常/被当作错误） | 界面出现怪异空 turn | **无法从源码判定，需隔离验证**（§13.2）；回退方案 C（`reject`） |
| R4 | 用户 pending 回显不退役 | 用户看到自己的消息一直「发送中」 | **需隔离验证**（§13.2）；回退方案：保留一条 surface 提示（放弃零调用）或改用 C |
| R5 | excerpt 泄露敏感信息 | 80 字符摘要进入长期日志 | 归一化 + 80 字符上限 + 不存 rpcId/附件；文档明示「全文本就在 `agent/inbox/spliced`」 |
| R6 | 事件写入失败（类型语法/序列化/会话已 detach） | 卡片缺失但 turn 已结束 | append 失败只记 `warn` 日志，不抛出（pre-step 不因提示失败而破坏 turn）；dock 提示兜底 |
| R7 | 与现有注入分支并存时「双提示」 | 用户可能同时看到卡片 +（若分支误走）模型文字 | 互斥 gate（同一判定只走一条分支）；P2 结算保护 |
| R8 | 上游 API 迟迟不来 | 逐次卡片无法上线 | U3 已交付核心目标；U2 仅应急 |
| R9 | 事件顺序假设（`turn/start` → record → `turn/end`） | 客户端节点排序/归属不确定 | 记录 turn 号、客户端按 seq 排序；**需隔离验证**（§13.2） |
| R10 | 重复 pre-step（重放/多 listener） | 同一 turn 多条记录 | Ria 侧 `directBlockedTurns` 幂等表（§4.4） |

---

## 12. 改动清单（实施单用；本轮不落地）

| 文件 | 改动 | 预估 | 需 DSH 上游？ |
|---|---|---|---|
| `lib/core/controller.mjs` | 新路径分支（gate：无 working 票/无 pending dispatch/无 waitingOn=user）+ 返回 `messages: []` + 调 append + 幂等表 + P2 结算保护（可选） | ~50-70 行 | 否（调用上游 API 才需要 U1） |
| `lib/direct-blocked-event.mjs`（新） | schema 构造 + 脱敏（80 字符）+ append 适配（U1 service / U2 require / U3 no-op） | ~40-60 行 | **是（U1）** |
| `lib/index.js` | `onPreStep` 透传能力、日志与 routerEvent（可观测） | ~10 行 | 否 |
| `lib/client.js` | Definition（`ctx.uiConversation.events.register`）+ `conversation.chat.node` 渲染器 + dock 常驻提示条扩展 | ~80-140 行 | 否 |
| `package.json` | `dsh.client.inject` 加 `@deepseek-ai/dsh-client-ui-conversation`；（若上游允许）加 `@deepseek-ai/dsh-session` peer | ~2 行 | 否（仅声明） |
| `test/direct-blocked-event.mjs`（新） | schema/脱敏/幂等单测 | ~60 行 | 否 |
| `test/direct-blocked-prestep.mjs`（新） | fixture：无票直连 → 返回 `messages: []`、`fixture.llmCalls` 不变、票不被结算 | ~80 行 | 否 |
| DSH 上游 `dsh-session` | `SessionStore.appendPluginRecord(sessionId, type, data)`（转调现函数） | ~10 行/1 个 PR | **是** |

合计 Ria 侧 ≈ **250–350 行**（含测试）；**无 DSH 上游则只能交付 U3（dock 常驻提示），逐次卡片缺失**。

---

## 13. 验证方法（可操作 + 可判定通过标准）

### 13.1 「零模型调用」——通过标准

1. **单测（fixture 级）**：构造 managed executor（无票）→ 直连消息 → 触发 `pre-step`。
   - 断言 `decision.messages.length === 0`；
   - 断言 `fixture.llmCalls.length` 与调用前一致（fixture 的 LLM `stream()` 会 push 到 `llmCalls`，见 `test/support/ria-fixture.mjs:348`）；
   - 断言存在 `turn/start` 而无 `step/start`、无 `assistant/attempt`。
2. **运行态（重启后，验收单执行）**：对 managed executor 直连发一条消息，然后检查该 session 日志：
   - `grep -c '"type":"assistant/attempt"' <session.jsonl>` 在本次 turn 区间内 **= 0**；
   - `grep -c '"type":"step/start"'` 同区间 **= 0**；
   - 契约：**该 turn 的 assistant/attempt 与 step/start 计数均为 0**。

### 13.2 「界面可见」——通过标准

1. **渲染器单测**：用样例 payload 渲染卡片组件，断言包含 `hint` 文案与 `excerpt`；缺字段时仍渲染提示（不抛错）。
2. **端到端（手动）**：web UI 打开 managed executor 会话 → 输入一条消息 → 回车。
   - 断言 A：正文出现 **1 张**「直连消息未执行」卡片（含摘要），刷新页面后仍在（持久）；
   - 断言 B：没有 assistant 回复、没有新的 step 行；
   - 断言 C：`deriveMessages()` 对该会话长度不变（可用一次性 node 脚本读 session 日志 + 复算，或实施单提供 `ria_status` 调试接口）。
3. **待验证项（必须实测，不允许猜）**：
   - 空 completed turn 的渲染（是否有空行/异常折叠）；
   - 用户 pending 回显是否退役；
   - 卡片在 turn 内的位置（`turn/start` 与 `turn/end` 之间）是否符合预期；
   - `ctx.uiConversation` 在 Ria 客户端插件里是否可直接取用。

---

## 14. 实施单前置决策（评审项）

1. `messages: []` 的语义结论（本单结论：无票零副作用；有票会 blocked）——**评审确认是否接受「有票保持现状 + P2 保护」**。
2. 并存还是替换（本单建议：**按场景并存**，无票替换、有票暂留）。
3. 是否向上游提 U1（`SessionStore.appendPluginRecord`）——**决定逐次卡片能否落地**；若不提，是否接受 U3（dock 常驻提示）作为最终形态。
4. P2「被劫持 turn 不结算」是否并入实施单（本单建议：并入，顺带修既有误结单）。
5. dock 常驻提示与逐次卡片是否同时上（本单建议：同时，互为兜底）。

---

## 15. 只读声明

本单**未修改任何代码/配置、未重启、未部署**；除本设计文档外无任何写入。文中所有「实施改动」均为提案，需另开实施单。
`git status` 中除本文件外无新增改动（既有未提交项早于本单，见工单报告）。
