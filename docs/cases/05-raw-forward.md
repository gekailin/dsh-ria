# 案例 05：原文直接转发（Gate 防绕过校验 + 观察回传）与 `contextAssist` / `steer` 正交边界

> **典型用户原话**：
> - **主流程（对 `dispatch` 会话直转）**：「把这句话直接转给阿程：先别动数据库 schema，先只把接口契约写出来给我看」
> - **对 `observe` 会话直转**：「原话转给临时压测：把并发线程数调到 64 再跑一轮」
> - **对未纳管普通会话直转**：「把这句话直转给「前端样式排查」：按钮间距先按 8px 改」
> - **应被 Gate 拦截的误用 / 绕过场景**：
>   - Chat 在 `contextAssist=false` 时偷偷借 `ria_chat_forward` 给正在跑工单的阿程塞背景提示
>   - Chat 把用户正常派活（「让阿程把接口契约写出来」）误调成 `ria_chat_forward`（绕过工单与 Phase A/B）
>   - Chat 擅自改写/润色/扩写用户的原话后再调 `ria_chat_forward`
>
> **状态**：已定稿（与 [architecture.md](../architecture.md) 同步）
> **涉及要点**：正交工具 **`ria_chat_forward({ target, content, attachments?, chatContext? })`**、**两级 Gate 防绕过铁律（硬规则 + LLM 原文忠实度核验）**、严防借 `forward` 绕过 `contextAssist=false` 或跳过工单派发、**`settings.contextAssist` 合法链路**（Chat 发起 `ria_chat_tickets(actions:[steer, kind='context_assist'])` + Supervisor 双层门控含 `activeTurnWakeTicketIds` / `isClaimed(T)` / 同回合每单至多 1 条占位 + `ifBusyOnly` DSH `agent.inject()` 绝不误唤醒且异常 `turn/end` 同步 `inbox.remove()`、`supportsMidTurnSteer===false` 零打断）、**无原生 `steer` 执行者（`supportsMidTurnSteer===false`）用户显式 `steer` 的当轮确认式 `interruptAndContinue`（工单保持 `running` 不按取消处理）**、对未纳管普通会话唯一命中时自动轻量纳管为 `mode='observe'`（不升 `dispatch`、不跑工作区摸底）、**转发回合不进入 `observedSlot`**（无运行工单时以 `forwardTurn` 标记在 `turn_end` 直接 `session_reply` 回传 Chat，落在运行工单时仅作为其输入）、**forward 不设 capability 门槛（所有驱动必须实现）；DSH 以 `steer` 模式、ACP 以既有 `session/prompt`（忙时事件驱动排队，不打断当前回合）原样送达**及与在跑工单的无污染边界、以及全链路审计记录。
> **2026-12-30 语义更新**：**无运行中工单的 `ria_chat_forward` 回合不再进入 `observedSlot`，也不参与 post-hoc 候选归因**；该回合以 `forwardTurn` 标记并在 `turn_end` 直接经 `session_reply` 回传 Chat，绝不改写历史 `failed` 工单。只有转发落在运行中工单时才作为该工单输入记录。下文旧流程中“forward 建 observed 工单/走事后归因”的描述均以此新语义为准。

---

## 1. 前置现场（Mock 环境）

承接案例 01–04 的现场状态：

| 会话 ID（`executorId`） | 标题 | `driverId` | `mode` | 工作区 `cwd` | 当前状态 |
|---|---|---|---|---|---|
| `sess_cheng` | 阿程 | `'dsh'` | `'dispatch'` | `/home/dev/proj/ticket-system` | 场景 A：空闲；场景 B：正运行工单 `T-204(running, isClaimed=true)` |
| `sess_tmp` | 临时压测 | `'dsh'` | `'observe'` | `/home/dev/proj/sandbox-test` | 空闲（不参与自动派活，允许用户显式直转） |
| `sess_unmanaged` | 前端样式排查 | `'dsh'` | *(未纳管)* | `/home/dev/proj/web-ui` | 宿主已存在且未归档的标准 DSH 会话 |
| `acp:opencode:ses_1` | OpenCode-重构 | `'acp:opencode'` | `'dispatch'` | `/home/dev/proj/ticket-system` | ACP 外部 Agent（统一连接命令配置，`supportsMidTurnSteer = false`；`forward` 走既有会话 `session/prompt`，忙时排队，不改模型/配置、不重建会话） |
| `sess_ria_chat` / `sess_inspector` | 阿汐 Chat / Inspector | `'dsh'` | *(内部角色会话)* | `<riaRoot>` / `<riaRoot>/inspectors` | Ria 自身内部专用会话，严禁作为转发目标 |

运行时配置假设：`settings.contextAssist = false`（默认关闭，用于验证防绕过红线）。

---

## 2. Chat 工具契约：`ria_chat_forward`

在收敛后的 8 个核心业务工具中，`ria_chat_forward` 是唯一面向**具体会话**做「原文透传」的通道（不改写、不包 `TaskBrief`、不走 Phase A/B 选人）：

```ts
ria_chat_forward({
  target: string              // 声明式目标会话指代（会话标题 / 别名 / sessionId，不要求先调 ria_chat_query）
  content: string             // 严格忠实用户要求转发的原话（禁止 Chat 自行改写、扩写或夹带系统说明）
  attachments?: Array<{ path: string; mime: string; name?: string }>
  chatContext?: string        // 统一可选自然语言背景线索（≤300 字，例如会话别名线索）
})
```

### 与其他工具的正交边界（绝不混用）

| 场景 | 正确工具 | 严禁用 `ria_chat_forward` 替代的原因 |
|---|---|---|
| 用户正常交代任务（「让阿程先只写接口契约」） | `ria_chat_tickets(create)` | 需建工单、进 Topic 追踪、有 `TurnVerdict` 验收与「有始有终」闭环 |
| 用户给**正在跑工单的会话**补充/纠偏方向（「告诉阿程别动数据库」） | `ria_chat_tickets(actions: [{ action: 'steer', kind: 'user', ticketId, message }])` | 仅当 `driver.steer()` 成功返回 `{ delivered: true }` 才提交 `ticket.steered` 入 `pendingMessageIds`，受工单状态机管理；若目标 `supportsMidTurnSteer === false`（如标准 ACP v1），须经当轮人类确认后传 `interruptAndContinue: true`（先结清挂起 `LiveDecisionSlot`，驱动内部 `cancel + 续发`，工单保持 `running` 不按取消处理） |
| Chat 主动补充跨会话背景线索 / 同仓并发预警（仅 `settings.contextAssist === true` 允许） | `ria_chat_tickets(actions: [{ action: 'steer', kind: 'context_assist', ticketId, message }])` | 受 `contextAssist` 全局开关 + `activeTurnWakeTicketIds` + `isClaimed(T)` + 同回合每单至多 1 条占位 + Level 2 语义门控管控，以 `ifBusyOnly: true`（不入 `pendingMessageIds`）投递；严禁借 `forward` 偷渡 |
| 用户明确要求**把某句话原样转给某个具体会话**（「把这句话直接转给阿程：…」/「原话发给临时压测：…」） | **`ria_chat_forward`** | 忠实传递用户原话，不套 `TaskBrief` 包装，适用 `dispatch` 与 `observe` 会话 |

---

## 3. 主案例端到端完整流程

```text
用户发话：「把这句话直接转给阿程：先别动数据库 schema，先只把接口契约写出来给我看」
  │
  ├─ [Step 1] Chat 层内存热更新 + 一步提交声明式 Intent
  │    · RecentUserBuffer 记录该条真实用户原话
  │    · Chat 直接调用（不先调 ria_chat_query）：
  │        ria_chat_forward({
  │          target: '阿程',
  │          content: '先别动数据库 schema，先只把接口契约写出来给我看'
  │        })
  │
  ├─ [Step 2] Resolve & 两级 Gate 防绕过审核（对数据库 0 写入、对目标会话 0 投递）
  │    · 硬规则层（0 LLM，瞬间短路）：
  │        1. 校验 content 非空；
  │        2. 解析 target='阿程' → 唯一命中 sess_cheng（非内部 Chat/Inspector 角色会话、未归档、
  │           所有注册驱动都必须实现 `forward()`（不设额外转发门槛）；带图片附件时需 capabilities.supportsImages=true）；
  │           （找不到/重名/已归档/内部角色会话 → 见 §4 与 §5 确定性处理；已接管的 ACP 会话同样可直转）
  │        3. 校验目标会话当前状态（若 sess_cheng 正运行 Ria 活跃工单 T-204 → 见 §4.3 处理规则）；
  │    · Gate LLM 独立取证核验（对照 RecentUserBuffer.snapshot()，不轻信 Chat 复述）：
  │        1. 意图真实性：用户原话是否**明确要求原样直转**？（若用户只是正常派活，或 Chat 自行发起背景提示
  │           试图绕过 contextAssist=false → reject(code='invalid_intent') 拦截！）
  │        2. 原文忠实度：args.content 是否忠实于用户要转发的原话，无擅自改写、润色、夹带私货或遗漏限制？
  │           （若有篡改/夹带 → reject(code='invalid_intent', reason) 让 Chat 还原原话重调）
  │    · 核验通过 → Gate 返回 approve({ executorId: 'sess_cheng', content, attachments })
  │
  ├─ [Step 3] Runtime 毫秒级加锁原样投递（无侵入、零定时器）
  │    · 生成唯一请求标识 requestId = 'ria_fwd_<uuid>'
  │    · 获取 withExecutorLock('sess_cheng')（零 LLM 快锁）：
  │        - 调用 driver.forward('sess_cheng', content, { requestId, attachments })
  │          → 按驱动投递：DSH 以 steer 模式原样注入 user/message（空闲立即开回合，在跑于最近 step 边界插入）；ACP 对既有会话发 session/prompt（空闲立即开回合，当前 prompt 在跑时排队至结束后发送，不打断当前回合）；均不改系统提示/会话模型配置、不重建会话、不包 TaskBrief
  │        - 记入审计日志 audit.jsonl（event='forward.sent', executorId, requestId, contentHash/preview）
  │    · 释放 executorLock
  │    · Chat 秒级回复用户：「已将你的原话直接转给阿程（ticket-system），收到回复后会第一时间转达给你。」
  │
  └─ [Step 4] 后续观察、自动建单协同与回复回传（零特判，复用统一事件流）
       · 输入实际被会话领取时（DSH 为模型步骤落盘；ACP 为开始 session/prompt 前），驱动发出 input_committed(origin='ria_forward', messageId='ria_fwd_<uuid>')：
           - 若该会话此刻有活跃 Ria 工单 → 转发原文仅作为该工单的输入记录，不改工单状态、不新建 observed 工单，也不写入 pendingMessageIds；
           - 若此刻无活跃 Ria 工单 → **不进入 observedSlot、不触发事后归因**；本轮标记 forwardTurn，turn_end 直接经 session_reply 把执行者回复/错误回传 Chat；
           - 历史 failed 工单不会被该转发回合改写或补结算；若该会话后续有真实人类原生直发，仍按统一 observedSlot / session_reply 规则处理。
```

---

## 4. 核心机制详细设计

### 4.1 两级 Gate 防绕过铁律（核心安全边界）

`ria_chat_forward` 是最容易被模型误用或绕过的通道，常见 3 类风险场景如下：
1. `contextAssist = false` 时，Chat 觉得“我顺手提醒一下阿程”，调 `steer(kind='context_assist')` 被拒后转头调 `forward` 绕过开关；
2. 用户说“让阿程改一下接口”或“催一下阿程”，Chat 偷懒不建单/不走 `steer`，直接 `forward`；
3. 用户说“把这段转给阿程”，Chat 顺手把原话改写润色了一通，甚至加了自己的揣测。

因此 Gate 对 `ria_chat_forward` 实行**最严格的两级白名单审核**：
- **Level 1 · 硬规则层（零 LLM）**：
  - 拒绝内部角色会话（Chat 自身、任何 Inspector 只读会话）；
  - 拒绝已归档会话；所有注册驱动都必须实现 `forward()`，不设额外转发门槛；
  - 若 `RecentUserBuffer.isHumanTurn !== true`（例如这是由系统通知 / 定时任务 / 后台事件触发的 Chat 回合，未真实领取人类发话）→ **硬拒绝 `reject(code='invalid_intent', reason='forward 只能由用户本轮明确指令触发，禁止在系统事件回合自发调用')`**！这一条直接从机制上 100% 堵死「后台收到某工单通知后 Chat 擅自借 `forward` 给另一会话传话」的绕过路径。
- **Level 2 · Gate 无会话 LLM 核验**：
  - 对照 `RecentUserBuffer` 逐项确认：
    1. **显式直转指令**：用户确实表达了“直接转/原话发/帮我把这句转给 X”等语义（非普通派活、非让阿汐组织任务）；
    2. **逐字/忠实保真**：`content` 必须严格对应用户要求转发的那段话（允许剥离外层壳句「把这句话转给阿程：」，严禁改写意图、严禁夹带 Ria 自己的补充说明或背景上下文）；
    3. **目标明确无歧义**：`target` 与用户原话及 `chatContext` 核实一致。
- **与建单硬 Gate 的联动**：`ria_chat_forward` 被调用后，本回合 `ria_chat_tickets(create)` 只认用户显式派单/建单指令（派单/建单/创建工单/改派工单/dispatch/create ticket 或显式选择建单选项）；“转发消息给 X：帮我检查/修复/处理”、“转<对象>：帮我检查”等转发正文里的业务动词不构成建单授权。向 `observe` 会话派单同样只取转发指令前缀之前的部分判断是否有明确派单授权。

### 4.2 目标会话的 4 种纳管状态处理策略

| 目标会话状态 | 预期行为 |
|---|---|
| **已接管（`mode='dispatch'`）** | Gate 通过后直接投递；回复按统一事件流观察并回传 |
| **仅关注（`mode='observe'`）** | **允许直转**（不自动升级为 `dispatch`；与显式点名直派单一致，`observe` 只屏蔽 Ria 自动派活，不拦截用户显式点名传话或直派单） |
| **宿主存在、未归档、但未纳管** | **顺手自动轻量登记为 `mode='observe'` 并立即转发**（仅当在宿主中唯一命中且未归档时；若重名或找不到仍 `reject(code='need_user_confirm', candidates)`）：挂接统一事件与审批监听以便回传回复，**绝不升级为 `dispatch`、绝不触发工作区 Inspector 摸底**，并在回执中如实告知「已顺手加入仅关注并转发」 |
| **找不到 / 重名 / 已归档 / 内部角色会话** | 找不到或重名 → `reject(code='need_user_confirm', candidates)`；已归档 / 内部角色会话 → `reject(code='invalid_intent', reason)` 明确告知原因。**已接管的 ACP 会话与 DSH 会话一样允许直转**（`AcpDriver.forward` 使用既有会话的 `session/prompt`，不改模型/配置） |

### 4.3 当目标会话正运行 Ria 活跃工单（`running`）时的边界

假设阿程此刻正在运行工单 `T-204(running)`，而用户发「把这句话直接转给阿程：先别动数据库 schema，先只把接口契约写出来给我看」：
- **底层投递方式**：`driver.forward()` 由各驱动按自身能力原样投递，且不改系统提示/会话模型配置、不重建会话；ACP 的忙时队列仅存活于当前驱动连接，断线/重启/归档会丢弃尚未提交的排队项。DSH 使用 **`steer` 模式**（`sessionController.prompt({ mode: 'steer', ... })`）以便**尽快送达**：会话空闲时立即开启新回合；正在运行回合时进入 `next-step`，在当前步骤结束后**最近的 step 边界立刻插入**。ACP v1 无 mid-turn steer，`AcpDriver.forward()` 对既有会话发 **`session/prompt`**：空闲时立即开回合；当前 prompt 在跑时进入驱动内部事件驱动队列，等当前回合结束/取消后再按序发送（不主动 `session/cancel` 打断当前回合）。两者都不把非工单消息混入 `T-204.pendingMessageIds`，`forward` 层仍保持零状态：
  1. 对 DSH：`T-204.pendingMessageIds` 保持 100% 干净；若 `T-204` 仍在跑，该转发原话会在最近 step 边界立即被看到，并随 `T-204` 本轮 `TurnVerdict` 统一结算把最终回复带回给用户；若 `T-204` 恰在送达前收尾，则由 `steer` 立即开启新回合，按无运行工单的 forwardTurn 直回 `session_reply` 路径处理。对 ACP：转发在当前 prompt 结束后才发送，不打断正在跑的本轮，也不写入 `T-204.pendingMessageIds`，随后按有运行工单时作为工单输入、无运行工单时 `session_reply` 直回处理；
  2. 如果用户实质上是想给正在跑的 `T-204` 纠偏，Gate 在审核时仍能看到 `sess_cheng` 正跑着相关工单 `T-204`——
     - 若用户只是说「告诉阿程别动数据库」（未要求原文直转）→ Gate 判为工单纠偏，`reject(code='invalid_intent', reason='阿程正在跑相关工单 T-204，请使用 ria_chat_tickets(actions:[steer])')`；
     - 若用户明确强调「**原话直转**」→ 放行 `driver.forward`；DSH 以 `steer` 模式原样尽快送达，ACP 以 `session/prompt` 在当前回合结束后发送。
- **ACP 模型边界**：`AcpDriver.forward` 不传 Chat 模型、不调用 `session/set_config_option` / `session/set_mode`，直接使用既有会话当前模型与配置；若远端会话自身模型不可用（如保存了 `MODEL_PLACEHOLDER_*`），Ria 不会覆盖它，远端执行器错误文本会按普通 ACP 回合文本返回。

### 4.4 转发后的回复回传（`forward` 零状态，复用已纳管执行者统一规则）

- **`forward` 回合不进入 `observedSlot`，也不做 post-hoc 候选归因**：转发目标必已处于 `dispatch / observe`（未纳管者已自动轻量登记 `observe`）：
  - **发消息侧不回声**：`ria_chat_forward` 本身由 Chat 发起（`input_committed.origin === 'ria_forward'`），Chat 已天然知道发了什么，**绝不回推 `session_user_message`**；
  - **落在运行中工单**：仅作为该工单输入参与既有 TurnVerdict 结算，执行者回复原文与结论记入 **`Ticket.latestReply` + `resolution`**，走标准工单通知；
  - **无运行中工单**：本轮以 `forwardTurn` 标记，`turn_end` 直接经 **`session_reply`**（内联 `finalText`/错误，超长提示经 `ria_host_query(transcript)` 补读）回传 Chat；不会新建 observed 工单，也不会把该回合归因到历史 `failed` 工单。
- **不引入防抖定时器**：严格遵守 `AGENTS.md` 零定时器红线——以 `turn_end` 作为唯一回传边界，不使用合并窗口定时器。

### 4.5 `settings.contextAssist === true` 时的合法补充路径（Chat 发起 + Supervisor 双层门控）

当用户在 Web GUI 设置页显式开启全局开关 **`settings.contextAssist = true`**（覆盖全部已纳管 `dispatch + observe` 会话）：
1. **因果唤醒绑定**：用户在阿程（或 `observe` 会话）原生窗口直发任务（经 `observedSlot` 建 `origin='observed'` 单或原地续跑 `blocked` 老单）或对已领取在跑单中途插话（触发 `session_user_message(..., runningTicketId)`）时，Supervisor 通知附带 `messageId → wakeTicketIds[]`；Chat 在顶层 `agent/pre-step` 精确派生 **`activeTurnWakeTicketIds`**（跨 Step 单调并集，`session/event('turn/end')` 清零）。
2. **Chat 自主判断 + Supervisor 双层门控**：Chat 结合完整对话历史判断确有高价值缺失背景（例如刚才在另一个会话里刚商定的接口约束、同仓并发写预警或可用参考资料目录）才调用 `ria_chat_tickets({ actions: [{ action: 'steer', kind: 'context_assist', ticketId, message }] })`（无需补充则保持克制静默）：
   - **Level 1 硬门禁（0 LLM）**：校验 `settings.contextAssist === true`、命中 `activeTurnWakeTicketIds`（无论是否人类回合，人类主动插话走 `kind='user'`）、`isEnrolled(E) === true`、目标工单满足 `status === 'running' && isClaimed(T) && !activeVerdicts.has(T)`，并按本回合 `usedContextAssistTicketIds` 同步占位限每单至多 1 条；
   - **Level 2 语义 Gate（LLM）**：核验内容仅为非强制背景线索、绝不篡改/扩充用户原意且具备明确增量价值；
3. **无误唤醒投递与验收豁免**：
   - Runtime 统一附加 `[阿汐补充参考（非强制指令，以用户原话为准）]` 前缀、写入 `audit.jsonl`，以 **`ifBusyOnly: true`**（**不写入 `pendingMessageIds`**）调 `driver.steer()`；
   - **DSH（`supportsMidTurnSteer === true`）**：仅在 `agent.status === 'running' && inOpenTurn` 下调 `agent.inject()`（归类 `origin='ria_steer'` 绝不回推 `session_user_message` 死循环），绝不误唤醒空闲会话；开放回合于最近 step 边界吸收，遇异常 `turn/end` 于回调内同步 `agent.inbox.remove()` 清理残留并补记 `audit.jsonl(discarded_on_turn_end)`；
   - **标准 ACP v1（`supportsMidTurnSteer === false`）**：直接返回 `{ delivered: false }` 零打断；
   - **`TurnVerdict` 豁免**：回合结算时绝不因执行者未采纳可选 `context_assist` 参考而误判 `failed / blocked`。

---

## 5. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. `contextAssist=false` 时，系统通知唤醒 Chat，Chat 想顺手给阿程发背景提示** | Level 1 硬规则发现本轮非人类主动发话（或 Level 2 发现用户未要求直转）→ 瞬间 `reject(code='invalid_intent')`，彻底封死绕过路径 |
| **2. 用户正常派活「让阿程把接口契约写出来」，Chat 误调 `ria_chat_forward`** | Gate Level 2 核对原话为普通任务派发而非原文直转 → `reject(code='invalid_intent')`，引导 Chat 改调 `ria_chat_tickets(create)` |
| **3. 用户说「把这句转给阿程：别动 schema」，Chat 擅自润色/加了额外建议** | Gate Level 2 比对 `RecentUserBuffer` 识破篡改/夹带 → `reject(code='invalid_intent')`，要求严格还原用户原文重调 |
| **4. 用户在阿程正跑相关工单 `T-204` 时说「告诉阿程先别动数据库」** | Gate 识别为在跑工单纠偏 → `reject(code='invalid_intent')` 引导改用 `ria_chat_tickets(actions: [steer])`；若用户明确坚持原文直转则放行 `driver.forward`（DSH 以 `steer` 在最近 step 边界送达；ACP 在当前 prompt 结束后排队送达；都不写入 `T-204.pendingMessageIds`，`forward` 层零状态） |
| **5. 对 `observe` 会话（如「临时压测」）显式原文直转** | **允许放行**：原样投递、不自动升级为 `dispatch`，收到 `turn_end` 回复后转达给用户 |
| **6. 对未纳管普通会话（如「前端样式排查」）原文直转** | 唯一命中且未归档时，Gate 通过后 Runtime 顺手将其登记为 `mode='observe'`（仅挂监听，不升 `dispatch`、不触发工作区摸底）并立即原样投递，回执中明确说明已顺手加入仅关注 |
| **7. 对内部角色会话（Chat 自身 / Inspector）或已归档会话直转** | Level 1 硬规则直接拒绝，零投递 |
| **8. 向外部 ACP Agent（`supportsMidTurnSteer = false`）直转或 `steer`** | `ria_chat_forward` 已允许：`AcpDriver.forward` 对既有会话发 `session/prompt`，不新建会话、不改模型/配置；当前已有 prompt 时排队至结束后发送。若用户显式对在跑 ACP 工单发 `steer`（`kind='user'`），仍须当轮确认后以 `interruptAndContinue: true` 执行 `session/cancel + 续发 session/prompt`（工单保持 `running` 不按取消处理）；`forward` 本身不会中断当前回合。 |
| **9. 转发消息携带图片/文件附件** | 校验 `capabilities.supportsImages` 与路径安全后随原话一并投递；目标不支持图片时提前拒绝并提示 |
| **10. 目标会话转发投递失败（如会话刚被关闭/失联）** | `driver.forward` 报错同步返回给 Chat，记录 `audit.jsonl(outcome='failed')`，绝不假报已送达 |
| **11. 转发发出后目标会话触发工具审批或 `ask_user_question`** | 因目标会话已挂接统一 `DshSessionDriver` 监听，审批/问答无缝走统一 `LiveDecisionSlot` 多端竞速并通知 Chat |
| **12. 转发后目标会话正在执行期间 `dsh web` 重启** | 若该转发落在运行工单，由 `reconcileDriver` 按已落库水位 `lastObservedSeq` 统一回放对账；若无运行工单的短问答不建单、不伪造状态（若期间有 `askTimed` 超时转 `continued`，`continued_questions` 允许 `ticketId = null` 经 `reconcileDriver` 双向对账承接），用户可随时通过 `ria_host_query({ kind: 'transcript' })` 查看最新回复 |
| **13. `contextAssist=true` 时 Chat 想给未领取（`!isClaimed(T)`）、已结束、已取关或无原生 `steer` 能力的会话发 `context_assist`** | `!isClaimed(T)` / 非 `running` / `activeVerdicts` / `!isEnrolled(E)` / 未命中 `activeTurnWakeTicketIds` / 同回合超 1 条均由 Level 1 硬门禁瞬间拒绝；目标会话恰好回合闭合或属 `supportsMidTurnSteer === false` 驱动时 `ifBusyOnly` 返回 `{ delivered: false }`，零误唤醒、零打断、零 `pendingMessageIds` 挂死 |
