# 案例 05：原文直接转发（Gate 防绕过校验 + 观察回传）

> **典型用户原话**：
> - **主流程（对 `dispatch` 会话直转）**：「把这句话直接转给阿程：先别动数据库 schema，先只把接口契约写出来给我看」
> - **对 `observe` 会话直转**：「原话转给临时压测：把并发线程数调到 64 再跑一轮」
> - **对未纳管普通会话直转**：「把这句话直转给「前端样式排查」：按钮间距先按 8px 改」
> - **应被 Gate 拦截的误用 / 绕过场景**：
>   - Chat 在 `contextAssist=false` 时偷偷借 `ria_chat_forward` 给正在跑工单的阿程塞背景提示
>   - Chat 把用户正常派活（「让阿程把接口契约写出来」）误调成 `ria_chat_forward`（绕过工单与 Phase A/B）
>   - Chat 擅自改写/润色/扩写用户的原话后再调 `ria_chat_forward`
>
> **状态**：已对齐定稿（已统一回写至 [architecture.md](../architecture.md)）
> **涉及要点**：正交工具 **`ria_chat_forward({ target, content, attachments?, chatContext? })`**、**两级 Gate 防绕过铁律（硬规则 + LLM 原文忠实度核验）**、严防借 `forward` 绕过 `contextAssist=false` 或跳过工单派发、对未纳管普通会话唯一命中时自动轻量纳管为 `mode='observe'`（不升 `dispatch`、不跑工作区摸底）、转发消息与用户原生直发等价走 `origin='observed'` 实时建单 + `turn_end` 观察回传（零合并窗口定时器）、与在跑工单的无冲突 `queue` 边界、ACP 与 DSH 能力对称、以及全链路审计记录。

---

## 1. 前置现场（Mock 环境）

承接案例 01–04 的现场状态：

| 会话 ID | 标题 | `driver` | `mode` | 工作区 | 当前状态 |
|---|---|---|---|---|---|
| `sess_cheng` | 阿程 | `dsh` | `dispatch` | `ticket-system` | 场景 A：空闲；场景 B：正运行工单 `T-204(working)` |
| `sess_tmp` | 临时压测 | `dsh` | `observe` | `sandbox-test` | 空闲（不参与自动派活，允许用户显式直转） |
| `sess_unmanaged` | 前端样式排查 | `dsh` | *(未纳管)* | `/home/dev/proj/web-ui` | 宿主已存在且未归档的标准 DSH 会话 |
| `acp_opencode_1` | OpenCode-重构 | `acp` | `dispatch` | `ticket-system` | ACP 外部 Agent（`capabilities.rawForward = false`） |
| `sess_ria_chat` / `sess_inspector` | 阿汐 Chat / Inspector | `dsh` | *(内部角色会话)* | `<riaRoot>` | Ria 自身内部专用会话，严禁作为转发目标 |

运行时配置假设：`settings.contextAssist = false`（默认关闭，用于验证防绕过红线）。

---

## 2. Chat 工具契约：`ria_chat_forward`

在收敛后的 6 个核心业务工具中，`ria_chat_forward` 是唯一面向**具体会话**做「原文透传」的通道（不改写、不包 `TaskBrief`、不走 Phase A/B 选人）：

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
| 用户给**正在跑工单的会话**补充/纠偏方向（「告诉阿程别动数据库」） | `ria_chat_tickets(actions: [steer])` | `steer` 会挂进工单 `pendingMessageIds`，保证不提前结单且受工单状态机管理 |
| Ria 主动补充跨会话背景线索（仅 `contextAssist=true` 允许） | `ria_chat_tickets(actions: [steer])`（附非强制参考标记） | 受 `contextAssist` 硬开关管控；严禁借 `forward` 偷渡 |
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
  │           driver='dsh' 且 capabilities.rawForward=true）；
  │           （找不到/重名/未纳管/已归档/ACP 不支持 → 见 §4 与 §5 确定性处理）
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
  │          → DSH 底层以 queue 模式原样注入 user/message（不改系统提示、不包 TaskBrief）
  │        - 记入审计日志 audit.jsonl（event='forward.sent', executorId, requestId, contentHash/preview）
  │    · 释放 executorLock
  │    · Chat 秒级回复用户：「已将你的原话直接转给阿程（ticket-system），收到回复后会第一时间转达给你。」
  │
  └─ [Step 4] 后续观察、自动建单协同与回复回传（零特判，复用统一事件流）
       · 目标会话消费该条 user/message(rpcId='ria_fwd_<uuid>')：
           - 因 ria_fwd_ 视为「用户本人发出」的消息（与用户在原生会话直发等价）：
             · 若该会话无活跃 Ria 工单 → 自动走统一的 §5 用户直发路径（observedPending 轻量分类）：
                 - 属于实质可交付任务（本例“只把接口契约写出来给我看”）→ 建 origin='observed' 工单
                   切入 working，享受完整审批桥接、看板追踪与 TurnVerdict 结算汇报；
                 - 属于简单问答/短指令 → 判 ignore，回合 turn_end 后由观察通道将阿程的回复摘要转达给 Chat
                   （若命中挂起的 blocked / 最近 1 张未 Follow failed 老单，自然走事后归因结案）！
```

---

## 4. 核心机制详细设计

### 4.1 两级 Gate 防绕过铁律（核心安全边界）

为什么 `ria_chat_forward` 是最容易被模型滥用的后门？因为旧版实践里模型经常在以下 3 种情况“偷渡”调用 `forward`：
1. `contextAssist = false` 时，Chat 觉得“我顺手提醒一下阿程”，调 `steer(assist)` 被拒后转头调 `forward` 绕过开关；
2. 用户说“让阿程改一下接口”或“催一下阿程”，Chat 偷懒不建单/不走 `steer`，直接 `forward`；
3. 用户说“把这段转给阿程”，Chat 顺手把原话改写润色了一通，甚至加了自己的揣测。

因此 Gate 对 `ria_chat_forward` 实行**最严格的两级白名单审核**：
- **Level 1 · 硬规则层（零 LLM）**：
  - 拒绝内部角色会话（Chat 自身、任何 Inspector 只读会话）；
  - 拒绝已归档会话与不支持 `rawForward` 的驱动（如当前 ACP v1）；
  - 若 `RecentUserBuffer` 中**最新一轮用户原话**为空（例如这是由系统通知 / 后台事件触发的 Chat 回合，根本没有人类发话）→ **硬拒绝 `reject(code='invalid_intent', reason='forward 只能由用户本轮明确指令触发，禁止在系统事件回合自发调用')`**！这一条直接从机制上 100% 堵死「后台收到某工单通知后 Chat 擅自借 `forward` 给另一会话传话」的绕过路径。
- **Level 2 · Gate 无会话 LLM 核验**：
  - 对照 `RecentUserBuffer` 逐项确认：
    1. **显式直转指令**：用户确实表达了“直接转/原话发/帮我把这句转给 X”等语义（非普通派活、非让阿汐组织任务）；
    2. **逐字/忠实保真**：`content` 必须严格对应用户要求转发的那段话（允许剥离外层壳句「把这句话转给阿程：」，严禁改写意图、严禁夹带 Ria 自己的补充说明或背景上下文）；
    3. **目标明确无歧义**：`target` 与用户原话及 `chatContext` 核实一致。

### 4.2 目标会话的 4 种纳管状态处理策略

| 目标会话状态 | 预期行为 |
|---|---|
| **已接管（`mode='dispatch'`）** | Gate 通过后直接投递；回复按统一事件流观察并回传 |
| **仅关注（`mode='observe'`）** | **允许直转**（与案例 02「禁止向 `observe` 派工单」形成清晰互补：`observe` 拒绝 Ria 自主派活，但不拦用户显式原话传话） |
| **宿主存在、未归档、但未纳管** | **顺手自动轻量登记为 `mode='observe'` 并立即转发**（仅当在宿主中唯一命中且未归档时；若重名或找不到仍 `reject(code='need_user_confirm', candidates)`）：挂接统一事件与审批监听以便回传回复，**绝不升级为 `dispatch`、绝不触发工作区 Inspector 摸底**，并在回执中如实告知「已顺手加入仅关注并转发」 |
| **找不到 / 重名 / 已归档 / 内部角色会话 / ACP 外部 Agent** | 找不到或重名 → `reject(code='need_user_confirm', candidates)`；已归档 / 内部会话 / ACP 不支持 → `reject(code='invalid_intent' | 'need_user_confirm', reason)` 明确告知原因（ACP 建议改走 `ria_chat_tickets` 正常派单或 `steer`） |

### 4.3 当目标会话正运行 Ria 活跃工单（`dispatched / working`）时的边界

假设阿程此刻正在运行工单 `T-204(working)`，而用户发「把这句话直接转给阿程：先别动数据库 schema，先只把接口契约写出来给我看」：
- **底层投递方式**：`driver.forward()` 使用 DSH **`queue` 模式**（绝不强行 `steer` 打断正在执行中的工具或把非工单消息混入 `T-204.pendingMessageIds`），保证：
  1. `T-204` 的 `pendingMessageIds` 与 `TurnVerdict` 边界保持 100% 干净（绝不串台）；
  2. 如果用户实质上是想给正在跑的 `T-204` 纠偏（如原话直接针对 `T-204` 的改动内容），Gate 在审核时能看到 `sess_cheng` 正跑着相关工单 `T-204`——
     - 若用户只是说「告诉阿程别动数据库」→ Gate 判为工单纠偏，`reject(code='invalid_intent', reason='阿程正在跑相关工单 T-204，请使用 ria_chat_tickets(actions:[steer])')`；
     - 若用户明确强调「**原话直转**」且确是独立一句话 → 放行 `queue` 排在 `T-204` 回合之后送达，**绝不打断 `T-204` 结算**。

### 4.4 转发后的回复回传（复用统一事件流，零独立轮询）

- **标记来源**：转发消息携带专属 `rpcId = ria_fwd_<uuid>`，在 `onExecutorEvent` 中与「用户在原生会话直发」完全等价处理：
  - **命中实质任务**（`observedPending` 实时分类为 `new_task` 或 `resume_existing`）→ 自动纳入 `origin='observed'` 工单生命周期，走标准工单结算通知回报 Chat；
  - **非任务短交互**（`observedPending` 判 `ignore`）→ 在该回合 `turn_end` 时，将本次直转对应的会话最终回复摘要经出站通知推送给 Chat（若同时命中 `blocked` / 最近 1 张 `failed` 老单，先走事后归因），用户无需手动去目标会话翻看，也绝不把无工单短回复漏掉。
- **不引入防抖定时器**：严格遵守 `AGENTS.md` 零定时器红线——以 `turn_end` 作为唯一回传边界，取消旧版 `coManagement` 中的合并窗口定时器。

---

## 5. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. `contextAssist=false` 时，系统通知唤醒 Chat，Chat 想顺手给阿程发背景提示** | Level 1 硬规则发现本轮非人类主动发话（或 Level 2 发现用户未要求直转）→ 瞬间 `reject(code='invalid_intent')`，彻底封死绕过路径 |
| **2. 用户正常派活「让阿程把接口契约写出来」，Chat 误调 `ria_chat_forward`** | Gate Level 2 核对原话为普通任务派发而非原文直转 → `reject(code='invalid_intent')`，引导 Chat 改调 `ria_chat_tickets(create)` |
| **3. 用户说「把这句转给阿程：别动 schema」，Chat 擅自润色/加了额外建议** | Gate Level 2 比对 `RecentUserBuffer` 识破篡改/夹带 → `reject(code='invalid_intent')`，要求严格还原用户原文重调 |
| **4. 用户在阿程正跑相关工单 `T-204` 时说「告诉阿程先别动数据库」** | Gate 识别为在跑工单纠偏 → `reject(code='invalid_intent')` 引导改用 `ria_chat_tickets(actions: [steer])`；若用户明确坚持原文直转则走 `queue` 排在本轮后，不污染 `T-204` |
| **5. 对 `observe` 会话（如「临时压测」）显式原文直转** | **允许放行**：原样投递、不自动升级为 `dispatch`，收到 `turn_end` 回复后转达给用户 |
| **6. 对未纳管普通会话（如「前端样式排查」）原文直转** | 唯一命中且未归档时，Gate 通过后 Runtime 顺手将其登记为 `mode='observe'`（仅挂监听，不升 `dispatch`、不触发工作区摸底）并立即原样投递，回执中明确说明已顺手加入仅关注 |
| **7. 对内部角色会话（Chat 自身 / Inspector）或已归档会话直转** | Level 1 硬规则直接拒绝，零投递 |
| **8. 对外部 ACP Agent（`capabilities.rawForward = false`）直转** | Level 1 硬规则明确告知 ACP 驱动不支持无工单原文直转，建议改用 `ria_chat_tickets` 派单或 `steer` |
| **9. 转发消息携带图片/文件附件** | 校验 `capabilities.supportsImages` 与路径安全后随原话一并投递；目标不支持图片时提前拒绝并提示 |
| **10. 目标会话转发投递失败（如会话刚被关闭/失联）** | `driver.forward` 报错同步返回给 Chat，记录 `audit.jsonl(outcome='failed')`，绝不假报已送达 |
| **11. 转发发出后目标会话触发工具审批或 `ask_user_question`** | 因目标会话已挂接统一 `DshSessionDriver` 监听，审批/问答无缝走统一 `LiveDecisionSlot` 多端竞速并通知 Chat |
| **12. 转发后目标会话正在执行期间 `dsh web` 重启** | 若已进入 `origin='observed'` 工单，由 `reconcileOnBoot` 按 `lastObservedSeq` 统一回放对账；若为 `ignore` 短问答，重启不伪造状态，用户可随时 `ria_chat_query` 读取最新回复 |

---

## 6. 待后续统一回写 `docs/architecture.md` 的增量变更备忘

1. **`ria_chat_forward` 纯声明式签名与两级 Gate 防绕过**：`ria_chat_forward({ target, content, attachments?, chatContext? })`；Level 1 硬规则禁止系统事件回合自发调用、禁止内部角色会话与不支持 `rawForward` 的驱动；Level 2 LLM 对照 `RecentUserBuffer` 严格校验「确为用户显式要求直转 + 原文逐字忠实无夹带」，彻底堵死绕过 `contextAssist` 与跳过工单的漏洞。
2. **与在跑工单及 `origin='observed'` 的清晰协同**：在跑工单纠偏一律走 `ria_chat_tickets(actions: [steer])`；放行的 `forward` 一律走 `queue` 模式不破坏在跑工单 `pendingMessageIds`；投递带 `ria_fwd_` 标记，等价于用户本人发言，复用统一的 `observedPending` 实时分类建 `origin='observed'` 工单 + `turn_end` 回传路径，**取消旧版 `coManagement` 合并窗口定时器**（严守零定时器红线）。
3. **未纳管普通会话自动轻量 `observe`**：显式 `forward` 唯一命中未归档普通会话时，顺手登记为 `mode='observe'` 挂接监听以便回传回复（不升 `dispatch`、不触发工作区摸底），与案例 02 禁止向未纳管会话派工单形成清晰分工。
4. **审计落盘**：每次 `forward` 审核拒绝与成功投递均写入 `audit.jsonl`。
