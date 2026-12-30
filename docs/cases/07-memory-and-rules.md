# 案例 07：长期记忆、分工/归档规则直写与定期反思闭环

> **典型用户原话**：
> - **快捷口令 / 沟通偏好**：「以后我单发一个 s，你就把当前所有在跑和待确认的工单状态简洁报给我」
> - **分工 + 模型 + 归档复合规则**：「以后 memory-manager 的 code review 都新建一个执行者，模型用 deepseek v4 pro (max)，做完就归档」
> - **已有执行者分工锁定与负向禁区（`project:<id>` + `posTags` / `negTags`）**：「阿程以后专门负责 ticket-system 的后端接口和数据库迁移，别把前端样式派给他」 / 「review 类型的任务不要派给阿程」
> - **全局通用避坑经验（`global`）**：「记一条全局规则：任何项目跑迁移前都必须先确认工作区无未提交破坏性改动」
> - **标记重要认知（`important`）**：「把 `ticket-system` 的鉴权规范标为重要，以后派活直接附给执行者看」
> - **改写 / 废弃旧规则**：「以后不用单发 s 报状态了，改成发 status」 / 「memory-manager 的 code review 改回普通默认模型，也不用自动归档了」
> - **非规则的普通对话（边界反例）**：「今天有点累，先这样吧」 / 「这次顺手帮我把结果总结短一点」
>
> **状态**：已定稿（与 [architecture.md](../architecture.md) 同步）
> **涉及要点**：正交工具 **`ria_chat_memory({ ops, chatContext? })`**（极简统一结构，支持批量 `upsert / merge / approve_draft / retire` 与设置 **`important: boolean`** 重要标签，全程对库零副作用预解析 + Gate 防重/冲突裁决 + `ResolvedCognitionPlan(expectedVersions)` 乐观校验 + 经 `commitCognitionBatch` 同步原子直写 `state.sqlite`）、**Append-Only `cognition_events`（5 类不可变事件，记录 `source / source_ref / reason`）+ 同步物化投影 `cognitions`（不含 `sourceRef`，稳定短 ID 如 `C-01`，可 100% 重建，含 `version` 乐观校验与完全由用户控制的 `important` 标记）**、纯自然语言记忆数据模型（统一承载 `global / user / project:<id>` 三类 scope + `preference / rule / fact / experience` 四类条目 + `pending_review / active / retired` 三态，无模式匹配 DSL，由 Gate & Phase A 既有 LLM 直接产出本单 `dispatchSpec` 供 Phase B P1 零 LLM 执行）、成员分工/禁区 `rule` 归属对应项目 `project:<id>` 并同事务投影到 `executors.pos_tags / neg_tags`（优先级严格高于 `inspector_onboard` 自动 `tags`）、**`brief-builder` 分级渲染（`important=true` 直接内联 + 项目概览单条与按 scope+kind 自动分组的可用参考资料目录按需索取最新完整 `body`，目录列项目概览与合集、兼容单条 ID，由项目概览键、合集/成员键与 `deliveredRefKeys(T) ∪ turnDeliveredRefKeys(E)` 防同版本死循环）**、规则与偏好的精准按需注入路径、以及由 DSH 原生 `scheduler` 驱动的 **Inspector `audit` 定期反思闭环**（日志默认保留 90 天且设置页可经 `settings.logRetentionDays` 调整、经验审查策略 `settings.reflection.audit.experiences` 默认 `'review'` 先落 `pending_review` 草稿 + `verifyLogProjections()` 一致性核验 + 机制异常暴露 + 向 dsh-ria 开发者提改进建议）。

---

## 1. 前置现场（Mock 环境）

承接案例 01–06 的现场状态：
- 已纳管工作区：`ticket-system`（`sess_cheng` 阿程、`sess_wen` 阿文、`sess_ce` 阿测）、`memory-manager`（`sess_mem1` 向量索引优化）；
- `state.sqlite` 中现有少量初始认知条目（主要为案例 01 接管摸底写入的 `project:ticket-system`、`project:memory-manager` 架构事实，暂无用户的快捷口令与 code review 规则）；
- 长期记忆全量自持在 `<riaRoot>/state.sqlite` 中，保持极简、确定性与零外部服务依赖。

---

## 2. 极简数据模型与工具契约

### 2.1 只追加日志 `cognition_events` + 物化投影 `cognitions`（加工作区档案 `workspaces.overview`）

不做花哨的图谱实体表、衰减计数器或外部向量库，全系统以 **`cognition_events`（5 类不可变日志：`created / updated / merged / approved / retired`，物理触发器禁止删改，记录 `source / source_ref / reason`）+ `cognitions`（同步物化投影，不含 `sourceRef`）** 自持纯自然语言记忆：

```ts
export type CognitionScope =
  | 'global'                  // 跨用户、跨项目的全局通用认知与避坑经验（如 Agent 常犯的错误、通用工程红线）
  | 'user'                    // 全局用户偏好、快捷口令、跨项目规则（如「新项目默认建在 ~/proj/」）
  | `project:${string}`       // 项目级规范、项目事实、该项目专属分工/禁区/归档规则（如 project:memory-manager）

export type CognitionKind =
  | 'preference'              // 沟通习惯、快捷口令、汇报风格（主要注入 Chat）
  | 'rule'                    // 路由/模型/归档/审批/目录约定（注入 Phase A / Phase B / 审批评估）
  | 'fact'                    // 项目架构/命令/红线等客观事实（注入 Phase A / TaskBrief；溯源指针存于 cognition_events）
  | 'experience'              // 历史任务沉淀的经验教训（主要由 Inspector 反思产出，注入 TaskBrief）

export interface Cognition {
  cognitionId: string         // 稳定短 ID，如 C-01（与 T-101 对称，用于 brief-builder 目录与按需索取）
  version: number             // 乐观并发版本号，与 cognition_events(cognition_id, version) 对应
  scope: CognitionScope
  kind: CognitionKind
  source: 'user' | 'inspector_onboard' | 'inspector_audit'
  status: 'pending_review' | 'active' | 'retired' // 默认 audit.experiences='review' 时先落 pending_review，经用户审查同意后才转 active 生效
  important: boolean          // 默认 false，完全由用户控制（任何非 'user' / Inspector 严禁置 true 或改动）；true 时 brief-builder 直接内联进 TaskBrief
  title: string               // 一行标题，供索引与人工审阅（≤60 字）
  body: string                // 清晰自包含的自然语言规则/事实正文
  replacedBy: string | null   // 被哪条目标条目替代或合并（保留审计链，不物理删库）
  createdAt: number
  updatedAt: number
}
```

> **为什么全部采用纯自然语言 `title + body`（零模式匹配 DSL）？**
> - 字符串模式匹配很难可靠覆盖“代码评审 / 审一下 PR / CR 一下”等自然表达；而建单期必跑的 **Gate & Phase A 单次 LLM 调用**本身已注入 `global / user` 与 `project:<id>` 的全部自然语言 `rule`，直接顺带输出本单的 `dispatchSpec`（如 `{ model }`），Phase B **P1** 仍可零 LLM 照单确定性执行；若规则同时约定做完后归档临时会话、压缩上下文或恢复模型/权限等收尾动作，则统一由 **`Plan` + `ria_chat_session`** 编排执行（若 Chat 漏建 `Plan` 直接调 `ria_chat_tickets(create)`，Gate 返回 `reject(invalid_intent)` 引导先建轻量 `Plan` 再派单，消除双轨）；
> - 开关型全局配置（如允许全部关注会话低风险代批的单一全局开关 `settings.observeAutoApprove`、高风险会话运维授权 `settings.allowHighRiskSessionOps`、反思策略 `settings.reflection.audit.*`）直接存于 `<riaRoot>/state.json` 的 `settings` 段并在设置页配置；
> - 涉及具体执行者分工或禁区时，规则归属其所在项目的 `scope = 'project:<workspaceId>'`，并在 `commitCognitionBatch` 同事务把提取的用户锁定标签同步投影到 `executors.pos_tags / neg_tags`（绝不被后续自动摸底或反思覆盖）。

### 2.2 Chat 侧正交工具契约：`ria_chat_memory`

沿用统一声明式风格（支持单次提交多条记忆变更，不要求 Chat 先调 `ria_chat_query` 查旧 ID）：

```ts
ria_chat_memory({
  ops: Array<
    | {
        action: 'upsert'
        scopeHint: 'global' | 'user' | string // 'global'、'user' 或工作区名/路径（执行者分工规则归属其所在项目；声明式线索，Supervisor 统一解析）
        kind: 'preference' | 'rule' | 'fact' | 'experience'
        cognitionId?: string
        important?: boolean         // 可选：仅用户操作可置 true 或修改（默认 false）
        title: string
        body: string
        reason?: string
        replacesHint?: string       // 可选：声明意图替换的旧规则描述或已知 cognitionId
      }
    | {
        action: 'merge'             // 合并多条同 scope 条目至目标条目，同事务对源条目追加 cognition.retired(replacedBy=targetId)
        mergedFromIds: string[]
        cognitionId?: string        // 省略时新建合并后目标条目
        scopeHint?: 'global' | 'user' | string
        kind?: CognitionKind
        important?: boolean
        title: string
        body: string
        reason?: string
      }
    | {
        action: 'approve_draft'     // 采纳 Inspector 定期反思产出的 pending_review 经验草稿（可附 editedTitle/editedBody 微调后转 active）
        targetHint: string          // 已知 cognitionId 或草稿标题/描述
        important?: boolean
        editedTitle?: string
        editedBody?: string
        reason?: string
      }
    | {
        action: 'retire'
        targetHint: string          // 已知 cognitionId 或旧规则/待审草稿的自然语言描述（如「单发 s 报状态」「丢弃第 2 条经验草稿」）
        reason?: string
      }
  >,
  chatContext?: string              // 可选 ≤300 字自然语言背景线索
})
```

---

## 3. 五类核心场景端到端流程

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
  │        2. 检查是否与现有 active 条目重复或冲突：无冲突，判定新建 C-10；
  │        3. 保留清晰自然语言 title + body，无额外规则 DSL 负担；
  │    · Gate 返回 approve(resolvedMemoryPlan)
  │
  ├─ [Step 3] Runtime 经 commitCognitionBatch 单事务原子直写 state.sqlite（立即可用，零延迟）
  │    · commitCognitionBatch()：
  │        - 追加 cognition.created(C-10, source='user', source_ref='chat:<seq>', reason='用户设立快捷汇报口令 s')
  │        - 同步物化投影写入 cognitions(C-10, version=1, scope='user', kind='preference', status='active', source='user')
  │    · Chat 下一轮系统上下文（或本会话动态注入的偏好区块）实时从 SQLite 读取最新 active preference
  │
  └─ [Step 4] Chat 秒级回复用户
       · 「记住了：以后你单发 `s`，我就会立刻查当前在跑和待确认的工单并简洁报给你。」

【后续验证】用户下一轮真的单发：`s`
  · Chat 系统提示已实时包含 `C-10` → 立刻调 1 次 `ria_chat_query({ queries: [{ view: 'tickets', filter: { activeOrNeedsReview: true } }, { view: 'sessions' }] })` → 返回简洁状态清单。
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
  │    · Gate 审核同 scope 既有规则（无冲突），核验规则正文中明确包含模型路由、新建执行者与完成后归档意图（新建/模型供后续 Gate & Phase A 直接产出 dispatchSpec，完成后归档由 Plan + ria_chat_session 尾步执行）；
  │    · Gate 返回 approve(resolvedMemoryPlan)
  │
  ├─ [Step 3] Runtime 经 commitCognitionBatch 单事务落地
  │    · 追加 cognition.created + 同步物化写入 cognitions(C-11, scope='project:memory-manager', kind='rule', body=...)
  │
  └─ [Step 4] Chat 清晰复述落地细节给用户确认
       · 「已记下 `memory-manager` 的长期规则：后续该项目的 code review 任务将先建轻量计划，自动新建 DSH 执行者（模型固定为 `deepseek-v4-pro (max)`），工单验收完成后顺手归档该新建临时会话（失败或取消则保留现场以便排查与重跑）。」
```

> **规则驱动收尾归档/压缩的统一口径与硬护栏**：普通业务工单不设 `autoArchive` 字段；所有由长期规则或用户当次要求触发的事后归档临时会话、压缩上下文、恢复模型或恢复权限均统一走 **`Plan` + `ria_chat_session`**（工单 `done` 唤醒 Chat 汇报结果的同一回调回合顺手执行，零额外唤醒；工单 `failed / blocked` 自然不归档、保留现场可 `reopen`）。其中归档 Ria 自建会话（`createdBy === 'ria'`）属常规档无需高风险开关；归档用户原生会话（`createdBy === 'user'`）与变更既有会话权限属高风险档，须开启 `settings.allowHighRiskSessionOps` 且经明确授权（详见 [案例 11](11-plan-session-ops-and-temp-permissions.md)）。

---

### 3.3 锁定已有执行者分工与负向禁区（「阿程以后专门负责 ticket-system 的后端接口和数据库迁移，别把前端样式派给他」/「review 类型的任务不要派给阿程」）

```text
用户发话：「阿程以后专门负责 ticket-system 的后端接口和数据库迁移，别把前端样式派给他」
（或单独一句：「review 类型的任务不要派给阿程」）
  │
  ├─ [Step 1] Chat 调 ria_chat_memory({ ops: [{ action: 'upsert', scopeHint: 'ticket-system', kind: 'rule', ... }] })
  │
  ├─ [Step 2] Resolve + Gate 裁决
  │    · 预解析 scopeHint='ticket-system'（与执行者阿程所在工作区对应）→ scope='project:ticket-system'，命中执行者 sess_cheng
  │    · Gate 同步产出两项原子联动写入：
  │        1. cognition_events + cognitions: 新增 C-12 (scope='project:ticket-system', kind='rule', 正文含阿程负责范围与明确禁区)
  │        2. executorTagUpdates:
  │           - sess_cheng.posTags = ['backend', 'api', 'db-migration']（用户锁定正向专长标签）
  │           - sess_cheng.negTags = ['frontend', 'review']（与 posTags 对称的用户锁定负向禁区标签；
  │             简单类别禁区同步投影到 negTags，复杂时态/条件禁区仅留纯自然语言规则正文不硬塞标签）
  │
  ├─ [Step 3] Runtime 经 commitCognitionBatch({ cognitionEvents, executorTagUpdates }) 单次同步事务原子提交
  │    · 后续任何 Inspector 摸底写回仅写入自动 tags，严禁写入或覆盖 posTags / negTags 与 source='user' 规则；
  │    · 后续 Phase A 注入目标工作区 project:ticket-system active rule 与执行者画像（含 posTags / negTags / tags / sandboxMode），
  │      对「帮我审一下这个 PR」等语义命中 review 的任务输出 excludedExecutorIds=['sess_cheng']（**绝不对 negTags 做子串/正则硬匹配**，
  │      从而既不漏判隐式 review、也不误伤「开发商品 review 评价接口」类后端开发单）；
  │    · Phase B 过滤掉 excludedExecutorIds（若原池非空但过滤后无人可用 → 直接 ask 请用户决定新建或破例，绝不硬派；
  │      若 update/reopen 唯一候选带 negTags 或 project:<id> 分工规则则自动转 P6 把关；若用户事后点名阿程做 review 且未明示破例，Gate 先 need_user_confirm）；
  │    · 后续通过 ria_chat_memory(retire) 废除该禁区规则时，同事务从 executors.neg_tags 移除对应标签。
  │
  └─ [Step 4] Chat 回复确认
       · 「已锁定「阿程」的分工与禁区：专责 `ticket-system` 的后端接口与数据库迁移，后续不再向他派发前端样式与 review 类任务。」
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
  │    · 命中旧条目 C-10（快捷口令 s）
  │    · 判定为「替代关系」：retire(C-10, replacedBy=C-13) + insert(C-13)
  │    · （若两项规则存在隐性冲突但用户没明说要废掉旧的，如旧规「总是新建会话」vs 新规「优先复用阿程」→
  │       Gate 返回 reject(code='need_user_confirm') 亮出旧条目问「覆盖旧规则还是并存补充？」）
  │
  ├─ [Step 3] Runtime 经 commitCognitionBatch 单事务原子提交（含 expectedVersions 乐观校验）：
  │    · 追加 cognition.retired(C-10, replacedBy='C-13', source='user', reason=...) → 物化 status='retired'
  │    · 追加 cognition.created(C-13, source='user', reason=...) → 物化 status='active'（保留历史审计链，不物理删除）
  │
  └─ [Step 4] Chat 回复确认
       · 「已将原快捷口令 `s` 替换为 `status`：以后单发 `status` 汇报工单状态，单发 `s` 不再触发。」
```

### 3.5 标记重要认知（`important`）+ 参考资料目录按需交付完整正文

```text
用户发话：「把 ticket-system 的鉴权规范标为重要，以后派活直接附给执行者看」
  │
  ├─ [Step 1] Chat 调 ria_chat_memory({ ops: [{ action: 'upsert', scopeHint: 'ticket-system', cognitionId: 'C-03', important: true, ... }] })
  ├─ [Step 2] Resolve + Gate 校验 source === 'user'（rules.ts 锁死任何非 'user' / Inspector 严禁置 important=true 或改动用户标记）→ approve
  ├─ [Step 3] Runtime 经 commitCognitionBatch 追加 cognition.updated(C-03, important=true, source='user') 并同步物化 cognitions
  └─ [Step 4] 后续向 ticket-system 派发工单时，brief-builder 分级渲染 TaskBrief（严禁注入 user 隐私或其他项目）：
       1. 直接内联：所有 scope ∈ {'global', 'project:ticket-system'} 且 important === true 的 active 条目（如 [C-03] 鉴权规范正文；项目 overview 不再内联，改由项目概览单条按需提供）；
       2. 文末附「可用的参考资料」目录（项目概览作为单条先列，其余按 scope+kind 自动分组为合集；目录列项目概览与合集 ID、标题、成员数与最后更新时间，不逐条列成员，也兼容按单条 ID 精确索取）：
            1. [REF-overview-ticket-system] 项目概览（ticket-system）（最后更新时间 2026-12-20 14:30）
            2. [REF-col-project-ticket-system-rule] 项目规则合集（成员 2，最后更新时间 2026-12-20 14:30）
            「如需完整内容，请按编号或短 ID 向我索取；项目概览与合集均支持，也兼容按已知单条 cognitionId 精确索取」
       3. 执行者按需索取项目概览单条或合集（或兼容的单条成员，无论通过 ask_user_question / ACP elicitation 还是普通回复 turn_end）：
            · 中途提问路径 → LiveDecisionSlot(state='assessing') 经 assessQuestion 校验范围白名单与项目概览键、合集/成员键未出现在 deliveredRefKeys(T) ∪ turnDeliveredRefKeys(E) 后无闪烁静默返回最新完整 body（项目概览返回 overview 正文，合集返回组内全部成员；DSH 填 custom 文本，不受 observeAutoApprove 限制；版本变化可重新索取）；
            · 回合结束路径 → TurnVerdict 判 request_references(cognitionIds[])，项目概览单条记录 REF-overview 键，合集请求展开全部成员并记录合集键与成员键，经原槽保槽 ticket.dispatched(trigger='reference_delivery') 返回最新完整 body，零新表、零硬步数上限（详见案例 08）。
```

---

## 4. 精准按需注入矩阵（防 Prompt 膨胀）

所有记忆均保存在同一张 `cognitions` 物化投影表（严格只读 `status='active'`，绝不注入 `pending_review` 草稿），但**绝不把全表无脑塞进每个 LLM 调用**；按角色只注入精确关联的子集：

| 消费方 | 注入哪些 `active` 记忆 | 注入目的 |
|---|---|---|
| **Chat 会话（每轮动态上下文）** | `scope='user' AND kind='preference'` + 高相关 `global` 通用准则与活跃工作区规则 `title` 索引 | 响应快捷口令（如 `status`）、沟通风格、汇报习惯；不把大段项目源码事实塞爆 Chat 上下文 |
| **Gate & Phase A（建单期）** | `scope IN ('global', 'user') AND kind IN ('rule', 'experience')` + 候选项目 `overview` 与 `project:<id>` `kind IN ('rule','fact')`（含成员分工/禁区路由规则）+ **目标工作区 `dispatch` 执行者精简画像（`sandboxMode / posTags / negTags / tags`）** | 判断新项目默认落盘目录、是否关联已有工作区、补齐项目级验收命令（如 `npm run typecheck && npm test`）与全局避坑约束，并**直接产出本单 `dispatchSpec`（`{ model?, preset? }`，事后归档/压缩/恢复配置统一由关联 `Plan` + `ria_chat_session` 承接）、正向 `ruleTargetExecutorId` 与语义负向排除 `excludedExecutorIds`**（点名撞禁区时拦截确认） |
| **Phase B（选执行者）** | 同 `(driverId, cwd)` 下候选执行者的 `sandboxMode`、驱动能力（`supportsImages`）、`posTags / negTags / tags` 与目标工作区 `project:<id>` `active rule`（`dispatchSpec / ruleTargetExecutorId / excludedExecutorIds` 已由 Phase A 带入） | 确定性过滤只读沙箱、图片能力不匹配与 `excludedExecutorIds`；P1/P3/P5 零 LLM 快路径（`update / reopen` 先优先复用原存活执行者，回落重选遇 `negTags` 或 `project:<id>` 分工规则交 P6 把关）；P6 在过滤后候选池中遵守专长与禁区 |
| **`TaskBrief`（派发给 Executor）** | ① **直接内联**：全部用户标为 **`important === true`** 的 `active` 条目（`scope ∈ {'global', 'project:<id>'}`；项目 `overview` 不内联，改由项目概览单条按需提供）；<br>② **目录按需索取**：项目概览以 `REF-overview-<workspaceId>` 单条独立展示（不再归入合集），其余 `scope ∈ {'global', 'project:<id>'}`（无工作区行时降级仅 `'global'`）下全部 `active` 条目按 scope+kind 自动分组为合集；目录列项目概览与合集 ID、标题、成员数与最后更新时间，不逐条列成员；执行者按项目概览 ID 或合集 ID 索取返回最新**完整 `body`**（项目概览返回 overview 正文，合集返回组内全部成员），也兼容单个成员精确索取（受项目概览键、合集/成员键与 `deliveredRefKeys(T) ∪ turnDeliveredRefKeys(E)` 同版本防循环保护） | 最大化兼容全部 DSH / ACP 无侵入会话（不注入工具、不改系统提示词），既保证用户指定的硬红线必达，又避免上下文膨胀、绝不泄露 `user` 隐私或无关项目记忆 |
| **审批风险评估 LLM（案例 08）** | `global`、`user` 与目标 `project:<id>` 中审批/权限相关 `rule`（及 `settings` 全局开关） | 遵守用户的审批松紧约定（如「所有关注会话低风险可代批」「绝不自动批准 `git push`」） |

> **总量控制**：正常单用户环境下 `user` 级条目与单项目 `active` 条目通常各在 5~30 条之间，SQLite 索引按 `(scope, status, kind)` 毫秒级直查，零检索黑盒；若某 scope 条目过多（如超 50 条），由定期反思（`Inspector audit`）合并冗余与清理陈旧条目。

---

## 5. 定期反思闭环（`Inspector audit`：全系统唯一 `scheduler` 看门狗）

遵循 [DESIGN.md](../../DESIGN.md) 原则 4（定期反思）与 [AGENTS.md](../../AGENTS.md) 红线（**定期反思借助 DSH 原生 `scheduler` 是全系统唯一的看门狗，Ria 内严禁任何业务定时器**；用户显式预约的定时/周期 `Plan` 同理委托 DSH 原生 `ctx.schedule`，绝不以定时轮询兜底状态机）：

1. **触发机制（零业务定时器）**：
   - 用户可在 Web GUI 设置页（`state.json.settings.reflection`）配置反思启用/频率（`daily / weekly`）及全部 **`reflection.audit.*` 行为策略**（亦可经 Chat 调整）；
   - 到点后由 `scheduler` 触发 Supervisor 在专用只读 `Inspector` 模板上创建一张 `audit` 系统内部只读工单（`inspector: true`，终态由 Runtime 确定性回收临时只读会话并落 `ticket.inspector_cleaned`），写入 `reflection_runs` 控制表，不占用任何业务 Executor。
2. **只读巡检输入**：
   - 上次反思至今的新增完结/失败/阻塞工单摘要、`state.sqlite` 中的 `ticket_events / cognition_events`、轻量 `plans` 表与 `verifyLogProjections()` 一致性核验结果、`logs/YYYY-MM-DD/{supervisor-events,judge-context,audit}.jsonl(.zstd)` 按日分文件（自动透明解压历史 `.jsonl.zstd`，统一默认保留 90 天且可在设置页经 `settings.logRetentionDays` 调整期限）过程/LLM 裁决上下文/安全审计日志、当前 `cognitions` 活跃条目、以及 Chat 近期反馈；
   - 严守只读铁律（仅 `read / glob / grep / ria_inspector_storage_read` 与 6 个 `ria_inspector_*` 会话复盘工具，绝不改业务代码）。
3. **可配置的结构化落地（`ReflectionResultApplier` 订阅 `onTicketSettled` 按设置页配置执行）**：
   - **① 任务经验提炼策略（`audit.experiences`: `'review' | 'auto' | 'off'`，默认 `'review'`）**：从反复失败、多次卡住或返工的工单中提炼 `global` 或 `project:<id>` 避坑 `experience`（在 `cognition_events` 中记录 `source='inspector_audit'`、`source_ref='T-xxx / audit:<runId>'` 与提炼缘由 `reason`）；`'review'`（默认）先落 `pending_review` 草稿绝不注入 LLM 提示词，经用户 `ria_chat_memory(approve_draft / retire)` 审查后转 `active`；`'auto'` 直接落 `active` 并在简报明示；`'off'` 关闭提炼；
   - **② 记忆健康巡检策略（`audit.cognitionMaintenance`: `'suggest' | 'auto_non_user' | 'off'`，默认 `'suggest'`）**：`'suggest'`（默认）发现过时/矛盾/重复认知仅在简报附证据提议；`'auto_non_user'` 允许自动对非 `source='user'` 条目执行 `cognition.merged / cognition.retired`（记入 `cognition_events`）；**无论选哪一档均严禁触碰 `source='user'` 条目与 `posTags / negTags`，亦严禁自动置 `important=true` 或改动用户已设定的 `important` 标记**；
   - **③ 机制健康巡检（`audit.checkSystemHealth`，默认开启）**：执行 `verifyLogProjections()` 核验 `ticket_events / cognition_events` 与物化表一致并排查卡死/漏事件，**绝不静默热修掩盖 bug**，完整输出根因与证据链；
   - **④ 开发者改进建议与交付（`includeDevSuggestions`、`notifyChat`、`<riaRoot>/reflections/YYYY-MM-DD.md` 归档）**。

---

## 6. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. 普通闲聊或一次性临时要求**（「这次把汇报写短点」/「今天先这样」） | Chat 不调用 `ria_chat_memory`；即便误调，Gate 对照 `RecentUserBuffer` 判定缺少长期意图 → `reject(code='invalid_intent', reason='仅一次性要求，不应写入长期记忆')` |
| **2. 重复告知同一条规则** | Gate 比对同 `scope` 既有 `active` 条目判定语义等价 → 幂等返回“已记有相同规则（`C-xx`）”，不产生重复条目 |
| **3. 新规则与既有 `active` 规则冲突但用户未明说覆盖** | Gate 返回 `reject(code='need_user_confirm')` 并列出现有冲突条目，由 Chat 问用户「覆盖旧规则还是细化并存？」，确认后再原子落库 |
| **4. 规则中指定了当前宿主未授权/不存在的模型或 ACP 驱动** | Resolve 阶段预检宿主模型/驱动清单 → 不可用时 `reject(code='need_user_confirm')` 列出可用模型选项，**绝不落一条派单必败的死规则** |
| **5. 规则针对尚未纳管的工作区或不存在的执行者** | 预解析未命中 → `reject(code='need_user_confirm')` 提示先接管该工作区/确认名称（若用户明说“以后新建任何项目都放 `~/proj`”，则落 `scope='user'`，无需已有工作区） |
| **6. 规则要求对所有工单自动批准高危操作（如自动批准 `rm -rf` / `git push --force`）** | 审批硬护栏不可被普通偏好越权穿透：写入或执行时明确告知“高危操作受安全红线保护，无法设为全自动代批”，仅允许配置低/中风险范围内偏好 |
| **7. 用户说「忘掉/删除所有关于 XX 的记忆」** | 仅允许 `retire` 命中条目（软废弃 `status='retired'` 留审计链），若一次影响多条且表述模糊，Gate 返回 `reject(code='need_user_confirm')` 列出待废弃清单请用户确认 |
| **8. 接管摸底（Inspector `onboard`）或定期反思（`audit`）与用户规则或 `important` 标记撞车** | 严格优先级：**`source='user'`、`important` 标记与 `posTags / negTags` 永远高于 `inspector_onboard / inspector_audit`**；自动巡检与摸底只写建议与自动 `tags`，绝不静默覆盖/废弃用户规则，亦严禁置 `important=true` 或修改用户重要标记 |
| **9. 记忆查询（「你都记了我哪些规则 / 关于 memory-manager 记了什么 / 哪些标了重要」）** | 纯只读查询走 `ria_chat_query({ queries: [{ view: 'cognitions', filter: { scope?, kind?, status: 'active', important? }, includeLog? }] })`，不经过 Gate，毫秒级返回可读列表（`includeLog=true` 可读 `cognition_events` 来源与缘由） |
| **10. 定期反思产出 3 条候选经验，但用户迟迟未审查或仅采纳其中 1 条** | `pending_review` 草稿**永远不会**被注入 Chat / Phase A / Phase B / `TaskBrief` / 审批评估；被采纳的 1 条转 `active` 立刻生效（用户采纳时可同步标 `important`），被拒绝的转 `retired`，未表态的保持 `pending_review`（不污染任何执行上下文，下次反思时自动清理或合并陈旧未审草稿） |
| **11. 执行者按需索取了越权（`user` / 其他项目）、已废弃（`retired`）、不存在或本轮已交付同版本的目录条目** | 严格范围白名单与 `deliveredRefKeys(T) ∪ turnDeliveredRefKeys(E)` 防循环保护拦截，一律 Fail-closed 转人工（`ask_human` 或 `blocked(need_clarification)`）；若条目为 `status='retired'` 且带 `replacedBy`，在提示中附带替代条目 ID 方便人工/执行者衔接 |
