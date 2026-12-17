# 案例 07：长期记忆、分工/归档规则直写与定期反思闭环

> **典型用户原话**：
> - **快捷口令 / 沟通偏好**：「以后我单发一个 s，你就把当前所有在跑和待确认的工单状态简洁报给我」
> - **分工 + 模型 + 归档复合规则**：「以后 memory-manager 的 code review 都新建一个执行者，模型用 deepseek v4 pro (max)，做完就归档」
> - **已有执行者分工锁定（`pinnedTags`）**：「阿程以后专门负责 ticket-system 的后端接口和数据库迁移，别把前端样式派给他」
> - **改写 / 废弃旧规则**：「以后不用单发 s 报状态了，改成发 status」 / 「memory-manager 的 code review 改回普通默认模型，也不用自动归档了」
> - **非规则的普通对话（边界反例）**：「今天有点累，先这样吧」 / 「这次顺手帮我把结果总结短一点」
>
> **状态**：已对齐定稿（已统一回写至 [architecture.md](../architecture.md)）
> **涉及要点**：正交工具 **`ria_chat_memory({ ops, chatContext? })`**（极简统一结构，支持批量 `upsert / approve_draft / retire`，全程对库零副作用预解析 + Gate 防重/冲突裁决 + 同步原子直写 `state.sqlite`）、极简记忆数据模型（**`cognition_entries`** 统一承载 `user / project:<id> / executor:<id>` 三类 scope + `preference / rule / fact / experience` 四类条目 + `pending_review / active / retired` 三态，不做复杂图谱或额外向量库依赖）、分工规则同时投影到 `executors.pinned_tags / role_note` 供 Phase B 确定性优先命中、规则与偏好的**精准按需注入路径**（Chat 系统提示 / Phase A / Phase B / `TaskBrief` / 审批评估各自只读对应 `active` 子集，防止 prompt 膨胀）、以及由 DSH 原生 `scheduler` 驱动的 **Inspector `audit` 定期反思闭环**（自动提取的 `experience` 一律先落 `pending_review` 经用户审查确认后才转 `active` 入库生效 + 死规/机制异常暴露 + 向 dsh-ria 开发者提改进建议）。

---

## 1. 前置现场（Mock 环境）

承接案例 01–06 的现场状态：
- 已纳管工作区：`ticket-system`（`sess_cheng` 阿程、`sess_wen` 阿文、`sess_ce` 阿测）、`memory-manager`（`sess_mem1` 向量索引优化）；
- `state.sqlite` 中现有少量初始认知条目（主要为案例 01 接管摸底写入的 `project:ticket-system`、`project:memory-manager` 架构事实，暂无用户的快捷口令与 code review 规则）；
- 本案例明确**暂不接入**外部认知插件（如 `dsh-mnemon`），全量自持在 `<riaRoot>/state.sqlite` 中，保持极简、确定性、零外部服务依赖。

---

## 2. 极简数据模型与工具契约

### 2.1 唯一记忆表：`cognition_entries`（加工作区档案 `workspaces.overview`）

不做花哨的图谱实体表、衰减计数器或外部向量库，全系统只维护一张结构清晰、人机双可读的 **`cognition_entries`** 表：

```ts
export type CognitionScope =
  | 'user'                    // 全局用户偏好、快捷口令、跨项目规则（如「新项目默认建在 ~/proj/」）
  | `project:${string}`       // 项目级规范、项目事实、该项目专属分工/归档规则（如 project:memory-manager）
  | `executor:${string}`      // 具体执行者专属分工定位与禁区（如 executor:sess_cheng）

export type CognitionKind =
  | 'preference'              // 沟通习惯、快捷口令、汇报风格（主要注入 Chat）
  | 'rule'                    // 路由/模型/归档/审批/目录约定（注入 Phase A / Phase B / 审批评估）
  | 'fact'                    // 项目架构/命令/红线等客观事实（注入 Phase A / TaskBrief，带来源指针）
  | 'experience'              // 历史任务沉淀的经验教训（主要由 Inspector 反思产出，注入 TaskBrief）

export interface CognitionEntry {
  entryId: string             // 如 mem_01
  scope: CognitionScope
  kind: CognitionKind
  title: string               // 一行标题，供索引与人工审阅（≤60 字）
  body: string                // 清晰自包含的自然语言规则/事实正文
  source: 'user' | 'inspector_onboard' | 'inspector_audit'
  sourceRef?: string          // 溯源指针（如 chat seq / 文件路径 / 复盘工单号 T-108）
  structuredRule?: {          // 可选：面向 Phase B / 审批的确定性结构化钩子（能提则提，不能提纯靠自然语言 body）
    matchTaskPattern?: string // 如 "code review"
    workspaceId?: string
    executorPolicy?: 'create_dsh' | 'create_acp' | 'prefer_executor' | 'avoid_executor'
    executorId?: string
    model?: { provider?: string; model?: string; reasoningEffort?: string }
    autoArchive?: 'none' | 'on_done' | 'on_terminal'
    observeAutoApprove?: boolean
  }
  status: 'pending_review' | 'active' | 'retired' // Inspector audit 提炼的 experience 先落 pending_review，经用户审查同意后才转 active 生效
  replacedBy?: string | null  // 被哪条新条目替代（保留审计链，不物理删库）
  createdAt: number
  updatedAt: number
}
```

> **为什么引入可选的 `structuredRule` + 始终保留自然语言 `body`？**
> - 对「`memory-manager` 的 code review 新建执行者、模型用 `deepseek v4 pro (max)`、做完归档」这类高确定性调度规则，Phase B 漏斗 **P1** 可零 LLM 直接读取 `structuredRule` 确定性命中（案例 02 §3.4）；
> - 对无法精确结构化的偏好与复杂约定（如「单发 `s` 报简洁状态」「汇报先给结论再列细节」「不要把前端样式派给阿程」），自然语言 `body` 照常无损生效，不存在 schema 表达不了就丢规则的问题；
> - 涉及具体执行者分工时（`scope = 'executor:sess_cheng'`），同步把提取的锁定标签写入 `executors.pinned_tags` 与 `role_note`（绝不被后续摸底覆盖）。

### 2.2 Chat 侧正交工具契约：`ria_chat_memory`

沿用统一声明式风格（支持单次提交多条记忆变更，不要求 Chat 先调 `ria_chat_query` 查旧 ID）：

```ts
ria_chat_memory({
  ops: Array<
    | {
        action: 'upsert'
        scopeHint: 'user' | string  // 'user'、工作区名/路径、或执行者名（声明式线索，Supervisor 统一解析）
        kind: 'preference' | 'rule' | 'fact' | 'experience'
        title: string
        body: string
        replacesHint?: string       // 可选：声明意图替换的旧规则描述或已知 entryId
      }
    | {
        action: 'approve_draft'     // 采纳 Inspector 定期反思产出的 pending_review 经验草稿（可附 editedTitle/editedBody 微调后转 active）
        targetHint: string          // 已知 entryId 或草稿标题/描述
        editedTitle?: string
        editedBody?: string
      }
    | {
        action: 'retire'
        targetHint: string          // 已知 entryId 或旧规则/待审草稿的自然语言描述（如「单发 s 报状态」「丢弃第 2 条经验草稿」）
        reason?: string
      }
  >,
  chatContext?: string              // 可选 ≤300 字自然语言背景线索
})
```

---

## 3. 四类核心场景端到端流程

### 3.1 写入快捷口令 / 沟通偏好（「以后我单发一个 s，你就把当前所有在跑和待确认的工单状态简洁报给我」）

```text
用户发话：「以后我单发一个 s，你就把当前所有在跑和待确认的工单状态简洁报给我」
  │
  ├─ [Step 1] Chat 一步提交声明式 Intent（不先调 ria_chat_query）
  │    · ria_chat_memory({
  │        ops: [{
  │          action: 'upsert',
  │          scopeHint: 'user',
  │          kind: 'preference',
  │          title: '快捷口令 s：简洁汇报工单状态',
  │          body: '当用户单独发送 "s" 时，调用 ria_chat_query 查询当前在跑与待确认/待阅工单，以简洁条目格式直接汇报状态。'
  │        }]
  │      })
  │
  ├─ [Step 2] Resolve + Gate 二元裁决（对库 0 写入）
  │    · 预解析 scopeHint='user' → scope='user'；
  │    · 拉取同 scope('user') 全部 active 条目（总量小，全量拉取即可，零向量检索复杂度）；
  │    · Gate 对照 RecentUserBuffer + 同 scope 既有条目做一次结构化 LLM 核验：
  │        1. 确认确为用户明确表达的**长期**偏好（而非一次性临时要求）；
  │        2. 检查是否与现有 active 条目重复或冲突：无冲突，判定新建 mem_10；
  │        3. 不涉及路由/模型硬件动作，structuredRule = undefined；
  │    · Gate 返回 approve(resolvedMemoryPlan)
  │
  ├─ [Step 3] Runtime 同步事务原子直写 state.sqlite（立即可用，零延迟）
  │    · RiaStorage.transaction()：
  │        - 插入 cognition_entries(mem_10, scope='user', kind='preference', status='active', source='user')
  │    · Chat 下一轮系统上下文（或本会话动态注入的偏好区块）实时从 SQLite 读取最新 active preference
  │
  └─ [Step 4] Chat 秒级回复用户
       · 「记住了：以后你单发 `s`，我就会立刻查当前在跑和待确认的工单并简洁报给你。」

【后续验证】用户下一轮真的单发：`s`
  · Chat 系统提示已实时包含 `mem_10` → 立刻调 1 次 `ria_chat_query({ queries: [{ view: 'tickets', filter: { activeOrNeedsReview: true } }, { view: 'sessions' }] })` → 返回简洁状态清单。
```

---

### 3.2 写入复合分工 + 模型 + 归档规则（「以后 memory-manager 的 code review 都新建一个执行者，模型用 deepseek v4 pro (max)，做完就归档」）

```text
用户发话：「以后 memory-manager 的 code review 都新建一个执行者，模型用 deepseek v4 pro (max)，做完就归档」
  │
  ├─ [Step 1] Chat 一步提交声明式 Intent
  │    · ria_chat_memory({
  │        ops: [{
  │          action: 'upsert',
  │          scopeHint: 'memory-manager',
  │          kind: 'rule',
  │          title: 'memory-manager code review 专用一次性执行者规则',
  │          body: 'memory-manager 项目的 code review 任务一律新建执行者，模型使用 deepseek v4 pro (reasoningEffort=max)，完成后自动归档。'
  │        }]
  │      })
  │
  ├─ [Step 2] Resolve + 模型校验 + Gate 裁决（对库 0 写入）
  │    · 预解析 scopeHint='memory-manager' → 唯一命中已接管工作区 project:memory-manager；
  │    · 校验模型可用性（通过宿主模型路由列表检查 `deepseek v4 pro` + `max` 是否已授权可用）：
  │        - 命中具体路由 `{ provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'max' }`；
  │        - （若该模型在当前宿主未配置/不存在 → Gate 返回 reject(code='need_user_confirm') 列出可用模型候选，绝不写一条未来派单必炸的死规则！）
  │    · Gate 审核同 scope 既有规则（无冲突），同步抽出结构化钩子：
  │        structuredRule = {
  │          workspaceId: 'memory-manager',
  │          matchTaskPattern: 'code review',
  │          executorPolicy: 'create_dsh',
  │          model: { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'max' },
  │          autoArchive: 'on_done'
  │        }
  │    · Gate 返回 approve(resolvedMemoryPlan)
  │
  ├─ [Step 3] Runtime 同步事务落地
  │    · 写入 cognition_entries(mem_11, scope='project:memory-manager', kind='rule', structuredRule=...)
  │
  └─ [Step 4] Chat 清晰复述落地细节给用户确认
       · 「已记下 `memory-manager` 的长期规则：后续该项目的 code review 任务将自动新建 DSH 执行者，模型固定为 `deepseek-v4-pro (max)`，工单验收完成后自动归档会话（失败或取消会先保留现场以便排查）。」
```

> **注意 `autoArchive` 默认选 `'on_done'` 而非 `'on_terminal'`**：遵循案例 02 §4.6 的保护原则——任务成功验收（`done`）自动归档；若中途 `failed` 或 `cancelled`，默认保留会话现场以便用户 `reopen` 续跑（除非用户明说“不管成败都删掉/归档”）。

---

### 3.3 锁定已有执行者分工（「阿程以后专门负责 ticket-system 的后端接口和数据库迁移，别把前端样式派给他」）

```text
用户发话：「阿程以后专门负责 ticket-system 的后端接口和数据库迁移，别把前端样式派给他」
  │
  ├─ [Step 1] Chat 调 ria_chat_memory({ ops: [{ action: 'upsert', scopeHint: '阿程', kind: 'rule', ... }] })
  │
  ├─ [Step 2] Resolve + Gate 裁决
  │    · 预解析 scopeHint='阿程' → 唯一命中 executor:sess_cheng (cwd='/home/dev/proj/ticket-system')
  │    · Gate 同步产出两项原子联动写入：
  │        1. cognition_entries: 新增 mem_12 (scope='executor:sess_cheng', kind='rule', 正文含负责范围与明确禁区)
  │        2. executorPinUpdate: sess_cheng.pinnedTags = ['backend', 'api', 'db-migration']，
  │           roleNote 更新为包含「负责后端接口与数据库迁移；不接前端样式」的用户锁定描述
  │
  ├─ [Step 3] Runtime 单次同步事务原子提交 cognition_entries + executors 表更新
  │    · 后续任何 Inspector 摸底写回见 `pinnedTags` 非空，严禁覆盖用户锁定标签与分工描述；
  │    · 后续 Phase B 派活见前端样式任务时，结合 `executor:sess_cheng` 规则与 `pinnedTags` 确定性排除阿程。
  │
  └─ [Step 4] Chat 回复确认
       · 「已锁定「阿程」的分工：专责 `ticket-system` 的后端接口与数据库迁移，后续不再向他派发前端样式任务。」
```

---

### 3.4 修改 / 替换 / 废弃旧规则（「以后不用单发 s 报状态了，改成发 status」）

```text
用户发话：「以后不用单发 s 报状态了，改成发 status」
  │
  ├─ [Step 1] Chat 一步提交（可单条 upsert + replacesHint，或 retire + upsert 组合）
  │    · ria_chat_memory({
  │        ops: [{
  │          action: 'upsert',
  │          scopeHint: 'user',
  │          kind: 'preference',
  │          title: '快捷口令 status：简洁汇报工单状态',
  │          body: '当用户单独发送 "status" 时，调用 ria_chat_query 查询当前在跑与待确认工单并简洁汇报。',
  │          replacesHint: '单发 s 报状态'
  │        }]
  │      })
  │
  ├─ [Step 2] Gate 对照同 scope 既有条目做冲突/替换裁决
  │    · 命中旧条目 mem_10（快捷口令 s）
  │    · 判定为「替代关系」：retire(mem_10, replacedBy=mem_13) + insert(mem_13)
  │    · （若两项规则存在隐性冲突但用户没明说要废掉旧的，如旧规「总是新建会话」vs 新规「优先复用阿程」→
  │       Gate 返回 reject(code='need_user_confirm') 亮出旧条目问「覆盖旧规则还是并存补充？」）
  │
  ├─ [Step 3] Runtime 单事务原子提交：
  │    · mem_10.status = 'retired', mem_10.replacedBy = 'mem_13'（保留历史审计链，不物理删除）
  │    · 插入 mem_13(status='active')
  │
  └─ [Step 4] Chat 回复确认
       · 「已将原快捷口令 `s` 替换为 `status`：以后单发 `status` 汇报工单状态，单发 `s` 不再触发。」
```

---

## 4. 精准按需注入矩阵（防 Prompt 膨胀）

所有记忆均保存在同一张 `cognition_entries` 表，但**绝不把全表无脑塞进每个 LLM 调用**；按角色只注入精确关联的 `active` 子集：

| 消费方 | 注入哪些 `active` 记忆 | 注入目的 |
|---|---|---|
| **Chat 会话（每轮动态上下文）** | `scope='user' AND kind='preference'` + 与当前活跃工作区相关的精简规则索引（仅 `title`） | 响应快捷口令（如 `status`）、沟通风格、汇报习惯；不把大段项目源码事实塞爆 Chat 上下文 |
| **Gate & Phase A（建单期）** | `scope='user' AND kind='rule'` + 候选工作区的 `workspaces.overview` 与 `kind IN ('rule','fact')` | 判断新项目默认落盘目录、是否归档、是否关联已有工作区、补齐项目级验收命令（如 `npm run typecheck && npm test`） |
| **Phase B（选执行者）** | 目标 `project:<id>` 的 `kind='rule'`（含 `structuredRule`）+ 该 `exact cwd` 下所有候选执行者的 `executor:<id>` 规则与 `pinnedTags/roleNote` | P1 确定性命中新建/模型/归档规则；P5/P6 遵守执行者专长与禁区 |
| **`TaskBrief`（派发给 Executor）** | 目标 `project:<id>` 的 `workspaces.overview` + 高相关 `kind IN ('fact','experience')`（精简摘要 + 来源指针） | 让无侵入标准会话少踩项目历史坑、遵守仓库构建测试与规范红线，**不泄露无关项目的记忆** |
| **审批风险评估 LLM（案例 08）** | `scope='user' AND kind='rule'` 与目标 `project:<id>` 中与审批/权限/危险操作相关的 `rule` | 遵守用户的审批松紧约定（如「所有关注会话低风险可代批」「绝不自动批准 `git push`」） |

> **总量控制**：正常单用户环境下 `user` 级条目与单项目 `active` 条目通常各在 5~30 条之间，SQLite 索引按 `(scope, status, kind)` 毫秒级直查，零检索黑盒；若某 scope 条目过多（如超 50 条），由定期反思（`Inspector audit`）合并冗余与清理陈旧条目。

---

## 5. 定期反思闭环（`Inspector audit`：全系统唯一 `scheduler` 看门狗）

遵循 [DESIGN.md](../../DESIGN.md) 原则 4（定期反思）与 [AGENTS.md](../../AGENTS.md) 红线（**定期反思借助 DSH 原生 `scheduler` 是全系统唯一的周期任务**）：

1. **触发机制（零业务定时器）**：
   - 用户可在插件设置中配置反思频率（或通过 Chat 明确要求开启/调整定期反思，映射为一条 DSH 原生 `scheduler` 定时任务）；
   - 到点后由 `scheduler` 触发 Supervisor 在专用只读 `Inspector` 模板上创建一张 `audit` 工单（`inspector: true, autoArchive: 'on_terminal'`），不占用任何业务 Executor。
2. **只读巡检输入**：
   - 上次反思至今的新增完结/失败/阻塞工单摘要、`supervisor-events` 与审批审计日志、当前 `cognition_entries` 活跃条目、以及 Chat 近期反馈；
   - 严守只读铁律（仅 `read / glob / grep / ria_session_list / ria_session_events` + 只读存储查询，绝不改业务代码）。
3. **三类结构化产出（经 Supervisor 校验后落盘，经验草稿先审后入库）**：
   - **① 任务经验草稿（`kind = 'experience'`, `source = 'inspector_audit'`, `status = 'pending_review'`）**：从反复失败、多次卡住或返工的工单中提炼候选避坑经验（带 `sourceRef = 'T-xxx'` 溯源指针），经防重检查后**一律先落为 `pending_review` 草稿，绝不注入任何 `TaskBrief` / LLM 提示词**；随反思简报逐条呈报给用户审查，用户回复「采纳第 1 条，第 2 条删掉 / 第 1 条改成…」后由 Chat 经 `ria_chat_memory(approve_draft / retire)` 正式转 `active` 或废弃（避免自动提取的不靠谱经验污染后续派单）；
   - **② 记忆健康与机制巡检**：
     - 发现过时、矛盾或明显被代码变更推翻的 `fact` 条目 → 标记 `needs_verify` 或在反思报告中建议用户确认废弃（**绝不静默篡改用户亲手定下的 `source='user'` 规则**）；
     - 若发现异常卡死/状态不一致/事件遗漏工单 → **不搞静默热修遮羞**，而是明确记录根因与证据链，暴露给用户与开发者修复机制本身；
   - **③ 向 `dsh-ria` 开发者提出改进建议**：汇总本周期内暴露的路由误判、Gate 过严/过松、审批误拦截、状态机边缘问题，生成一份可读的「定期反思简报」汇报到 Chat（并可选落盘至 `<riaRoot>/reflections/YYYY-MM-DD.md`），供用户采纳或转交开发者改进。

---

## 6. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. 普通闲聊或一次性临时要求**（「这次把汇报写短点」/「今天先这样」） | Chat 不调用 `ria_chat_memory`；即便误调，Gate 对照 `RecentUserBuffer` 判定缺少长期意图 → `reject(code='invalid_intent', reason='仅一次性要求，不应写入长期记忆')` |
| **2. 重复告知同一条规则** | Gate 比对同 `scope` 既有 `active` 条目判定语义等价 → 幂等返回“已记有相同规则（`mem_xx`）”，不产生重复条目 |
| **3. 新规则与既有 `active` 规则冲突但用户未明说覆盖** | Gate 返回 `reject(code='need_user_confirm')` 并列出现有冲突条目，由 Chat 问用户「覆盖旧规则还是细化并存？」，确认后再原子落库 |
| **4. 规则中指定了当前宿主未授权/不存在的模型或 ACP 驱动** | Resolve 阶段预检宿主模型/驱动清单 → 不可用时 `reject(code='need_user_confirm')` 列出可用模型选项，**绝不落一条派单必败的死规则** |
| **5. 规则针对尚未纳管的工作区或不存在的执行者** | 预解析未命中 → `reject(code='need_user_confirm')` 提示先接管该工作区/确认名称（若用户明说“以后新建任何项目都放 `~/proj`”，则落 `scope='user'`，无需已有工作区） |
| **6. 规则要求对所有工单自动批准高危操作（如自动批准 `rm -rf` / `git push --force`）** | 审批硬护栏不可被普通偏好越权穿透：写入或执行时明确告知“高危操作受安全红线保护，无法设为全自动代批”，仅允许配置低/中风险范围内偏好 |
| **7. 用户说「忘掉/删除所有关于 XX 的记忆」** | 仅允许 `retire` 命中条目（软废弃 `status='retired'` 留审计链），若一次影响多条且表述模糊，Gate 返回 `reject(code='need_user_confirm')` 列出待废弃清单请用户确认 |
| **8. 接管摸底（Inspector `onboard`）或定期反思（`audit`）与用户规则撞车** | 严格优先级：**`source='user'`（及 `pinnedTags`）永远高于 `inspector_onboard / inspector_audit`**；自动巡检只提建议，绝不静默覆盖或废弃用户亲口定下的规则 |
| **9. 记忆查询（「你都记了我哪些规则 / 关于 memory-manager 记了什么」）** | 纯只读查询走 `ria_chat_query({ queries: [{ view: 'cognition', filter: { scope?, status: 'active' } }] })`，不经过 Gate，毫秒级返回可读列表 |
| **10. 定期反思产出 3 条候选经验，但用户迟迟未审查或仅采纳其中 1 条** | `pending_review` 草稿**永远不会**被注入 Chat / Phase A / Phase B / `TaskBrief` / 审批评估；被采纳的 1 条转 `active` 立刻生效，被拒绝的转 `retired`，未表态的保持 `pending_review`（不污染任何执行上下文，下次反思时自动清理或合并陈旧未审草稿） |

---

## 7. 待后续统一回写 `docs/architecture.md` 的增量变更备忘

1. **极简记忆存储（暂不接入外部插件）**：以 `<riaRoot>/state.sqlite` 内单表 `cognition_entries`（`scope ∈ {'user', 'project:<id>', 'executor:<id>'}`，`kind ∈ {'preference', 'rule', 'fact', 'experience'}`，`source ∈ {'user', 'inspector_onboard', 'inspector_audit'}`，`status ∈ {'pending_review', 'active', 'retired'}` + `replacedBy` + 可选 `structuredRule`）覆盖全部长期记忆与规则，零外部图谱/向量库依赖。
2. **统一工具与同步直写闭环**：`ria_chat_memory({ ops: [upsert | approve_draft | retire], chatContext? })` 全程声明式预解析（含模型可用性校验、执行者 `pinnedTags/roleNote` 联动、同 scope 查重/冲突检测），过二元 Gate 后单同步事务原子落地并立刻对下一轮生效。
3. **精准按需注入 + 优先级铁律**：Chat / Phase A / Phase B / `TaskBrief` / 审批评估**只读取 `status='active'` 的最小关联子集**（绝不注入 `pending_review` 草稿）；`source='user'` 与 `pinnedTags` 优先级严格高于 Inspector 自动产出。
4. **定期反思闭环（经验先审后入库）**：通过 DSH 原生 `scheduler`（全系统唯一定期机制）以通用一次性只读工单（`inspector: true, autoArchive: 'on_terminal'`）驱动 `Inspector audit`，产出三类结果：项目经验候选草稿（`status='pending_review'`，必须经用户审查确认后方转 `active` 入库）、陈旧事实/机制异常暴露（不掩盖 bug）、以及面向用户与 `dsh-ria` 开发者的反思改进简报。
