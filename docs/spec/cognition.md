# Cognition（长期认知与项目背景库）核心设定

本文定义 `dsh-ria` 中长期认知库的存储模型、写入门禁、作用域边界、自驱动长周期新陈代谢机制，以及项目背景库的维护规范。所有相关实现须以本文、根目录 [DESIGN.md](../../DESIGN.md) 及 [sage.md](sage.md) 为准。

## 1. 定位与存储架构（Append-Only + 终态缓存）

- **单一权威 + 不可篡改日志**：
  - SQLite（`ria.sqlite`）中的 **`cognition_ops`（append-only 操作日志表）** 为认知变更的权威事实源，使用数据库触发器禁止 `UPDATE` / `DELETE`；所有新增、修改、合并、退役、争议、复核、拉黑、恢复均通过追加新 op 完成（每条 op 携带 `op_id`、`entry_id`、`op`、`actor`、`at`、`payload_json`、`sources`、`reason`）。
  - **`cognition_entries`（终态缓存表）** 与 `cognition_ops` 在同一事务内同步投影更新，供 Chat、Advisor、看板高效查询；任何误操作均可通过追加反向 op 恢复或重放 `cognition_ops` 重建终态。
  - `cognition_projects` 与 `cognition_proposals` 同库管理。
- **单一写者**：所有正式认知条目、项目档案与项目背景文档仅由 Sage 写入；Chat、Advisor、Executor、Reflection 均通过提案（`cognition_proposals`）提交，不直接写认知库。
- **长期认知 vs 临时待办**：
  - 认知库只存**稳定、可跨工单复用的规律、偏好、协作约定与踩坑机理**。
  - **禁止**把“某 bug 待修”“暂不开单的需求”“临时排查进度/流水账”写入 `cognition_entries`；此类事项应留在 Ticket、Topic 或当前会话。

## 2. 作用域（Scope）与消费面

| Scope | 归属内容 | 下游消费 |
|---|---|---|
| `principle` | 来自 `DESIGN.md` 的不可违背核心原则 | 注入 Sage / Chat 顶层约束 |
| `user:preference` | 用户个人沟通风格、汇报习惯、工作流偏好 | 直接注入 Chat 系统提示词（`chatDigest`） |
| `user:agreement` | 用户敲定的长期协作约定与红线 | 直接注入 Chat 系统提示词（`chatDigest`） |
| `project:<projectId>` | 归属特定项目的原子工程经验与踩坑机理 | 按项目/标签检索注入 Advisor / WorkOrder |
| `global` / `domain:<tag>` | 跨项目通用的工程与工具链经验 | 按标签检索注入 Advisor / WorkOrder |

- **`user:*` 纯度约束**：`user:preference` 与 `user:agreement` 每次对话都会占用 Chat 提示词预算，严禁混入具体代码路径、函数名或单项目实现细节（此类内容须归入 `project:<projectId>`）；对 `user:*` 活跃条目设软上限（建议 ≤ 20 条），超限时优先合并或退役旧条目。

## 3. 条目结构与写时门禁（代码强制）

每条 `cognition_entries`（ID：`cog_<numeric>`，三态：`active` / `disputed` / `retired`）在写入路径上由代码强制校验：

1. **三要素完备与防敏感信息**：
   - `body`（≤ 250 字）：只写触发条件与明确做法/结论，自动剥离旧 Markdown 列表前缀（如 `- **xxx**：`）。
   - `cause`（≤ 600 字）：写清沉淀经过、踩坑机理或验证方式，使下游无需回源即可理解。
   - **硬证据门禁**：`sources` 至少 1 条且须为结构化可复查指针（`file:path:L10-L30`、`commit:<sha>`、`ticket:<id>`、`session:<id>#eN`、`reflection:<date>`、`user:<date>`）；写入 `user:*` 时须引用用户原话依据，不得仅凭系统状态变化臆断；拦截明显密钥/token 等敏感串。
2. **写时防重门禁**：新建条目（无 `id`）时，在同 `scope` 现有 `active` 条目中做轻量相似度检查；命中高度相似条目时拒绝新建并返回 `duplicate_suspected` + `similarEntryId`，引导走 `merge` / 更新。
3. **用户黑名单（永不自动写回）**：
   - 用户显式否决或删除的认知条目记录为 `blacklist`（保留审计轨迹与原文特征），**后续任何自动提案命中黑名单时直接拦截**，禁止静默写回；仅当用户本人再次明确要求时方可 `restore`。
   - 用户显式确认/编辑过的条目受保护，自动整理流程不得擅自淘汰。
4. **状态变更门禁**：
   - 标为 `disputed` 时**必填 `disputeReason`**，禁止无理由悬空；
   - 标为 `retired` 且存在替代条目时须填 `supersededBy`。

## 4. 自驱动长周期新陈代谢（不强依赖定期反思）

用户可能未开启定期反思，因此认知库必须具备**不依赖反思的自驱动新陈代谢能力**（不新增后台轮询定时器）：

1. **写时即时收敛**：通过上述硬证据、防重、黑名单与 `user:*` 软上限门禁，在写入源头阻断重复、失真与待办混入。
2. **唤醒捎带整理（指针式 Tidy）**：
   - 每次 Sage 被新提案、工单回执或整理请求唤醒时，可顺带查看最久未复核的少量 `active` 条目（按 `COALESCE(verified_at, updated_at) ASC`）及同 `scope` 卫生告警（如疑似待办字样、`disputed` 超 48h 悬空项）；
   - 整理遵循 **Tidy 指针原则**：优先通过 `merge(keep, drop[])`、`retire(id, supersededBy)` 与刷新 `verified_at` 完成收敛，避免随意改写既有条目正文导致信息失真。
3. **外部反馈源（含定期反思）**：
   - 定期反思（见 [reflection.md](reflection.md)）作为**可选的深度反馈源**之一，在开启时额外提供跨会话漏记、代码变更定向失效检测等提案；
   - Executor 发现引用条目与代码事实不符、或修复了某条目记录的坑时，也可通过 `cognitionProposal` 主动反馈纠偏。

## 5. 项目背景库（文件载体 + 目录索引按需阅读）

项目背景信息（架构分层、目录地图、构建/测试/部署命令、环境约束）通常篇幅较长，不适合拆碎塞进 `cog_<N>`，单独作为两层结构维护：

1. **项目名片（`cognition_projects` 表）**：
   - 保存 `workspaces` 列表与 100–300 字简明 `overview`，直接注入 Chat / Advisor 用于识别项目与匹配目录。
2. **项目背景文档（`stateDir/projects/<projectId>/*.md`）**：
   - 统一存放在 Ria 状态目录下（不污染业务仓库 git 工作树；普通 Executor 在 `workspace-write` 沙箱下天然只读）；
   - 每项目维护自动生成的 `INDEX.md`（文件名 + 一句话摘要 + 更新时间）及**固定主题文档**（建议 ≤ 6 份、单份 ≤ 200–300 行，如 `architecture.md`、`environment.md`、`conventions.md`），文档头部附 `updatedAt`、`summary`、`anchors`（引用的关键代码路径）；按主题原地更新，禁止按日期/工单无限堆新文件。
3. **直管与协管统一按需阅读**：
   - 派发 `[WorkOrder]` 或新建项目会话时，Router 仅附带该项目的**背景文档目录清单**（绝对路径 + 一句话摘要）；无论直管还是协管 Executor，均按任务需要直接用内置 `read` 工具读取，无需专用工具、零提权、不浪费上下文。
4. **单一写者与变更审计**：
   - 仅由 Sage 通过 `ria_sage_write` 的项目文档写入动作由宿主原子落盘，并同步重建 `INDEX.md` 与追加 `cognition_ops` 变更记录；
   - 冷启动建档由 Sage 发起只读调研单生成初版；后续在架构大改、Executor 反馈文档过时或用户要求刷新时事件驱动更新（用户直接手工编辑文件时宿主以最新内容为准）。

## Chat 只读检索工具：`ria_chat_cognition_search`

`chatDigest()` 只把 `user:preference` / `user:agreement` 的 active 条目注入 Chat 提示词，**最多约 1600 字且可能被截断**（`MAX_DIGEST` / `CHAT_MEMORY_LIMIT`），也不覆盖 `project:*` / `domain:*` / `principle`。为让 Chat 能按需读取**完整**条目，新增只注册给 Chat 的只读工具 `ria_chat_cognition_search`。

### 参数

| 参数 | 语义 |
|---|---|
| `query` | 大小写不敏感，LIKE 匹配 `body` / `cause` / `scope`（`%`/`_` 已转义，`ESCAPE`）。 |
| `scope` | 精确匹配，或前缀匹配：`project:dsh-ria` 命中所有 `project:dsh-ria*`。 |
| `status` | `active` / `disputed` / `retired`。 |
| `limit` | 页大小，默认 10，上限 50（超出收敛为 50；非法值回落默认）。 |
| `offset` | 跳过行数，默认 0。 |

**至少提供 `query` / `scope` / `status` 之一**：三者都缺时返回 `{ok:false, code:"cognition_query_required"}`，绝不返回全库。

### 返回

- `items[]`：`id`、`scope`、`body`（**完整原样，不截断，不经过任何摘要/裁剪函数**）、`cause`、`status`、`createdAt`、`updatedAt`、`supersededBy`。
- `total`（满足条件总条数）、`truncated`（`offset + items.length < total`）、`limit`、`offset`。
- 排序固定 `updated_at DESC, id ASC`（稳定）。

### 约束

- **严格只读**：只执行 `SELECT COUNT(*)` 与分页 `SELECT`，不写库、不建提案、不触发裁决、不经过 Sage 写入路径。
- **仅 Chat 角色注册**：Executor / Advisor / Sage / Reflection 的工具面均不含该工具（注册点在 `lib/tools/registry.mjs` 的 `isChatRole(role)` 分支）。
- 提示词约束（`CHAT_MEMORY_NOTICE`）：摘要被截断、条目较多、或需要精确定位/核对某条认知（含 `cog_<N>`）时，必须先检索再行动，不得只凭摘要下结论。
