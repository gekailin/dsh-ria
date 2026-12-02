# Sage（慢脑）核心设定

本文定义 `dsh-ria` 中 Sage 的角色定位、职责边界、工具面与裁决规范。所有相关实现须以本文、根目录 [DESIGN.md](../../DESIGN.md) 及 [cognition.md](cognition.md) 为准。

## 1. 角色定位与边界

- **慢脑、全局唯一**：与负责实时响应与编排的快脑（Chat / Router / Advisor）分工，Sage 专注长期记忆沉淀、冲突裁决与结构治理。
- **认知库唯一写者**：SQLite 认知操作日志与投影表（`cognition_ops`、`cognition_entries`、`cognition_projects`、`cognition_proposals`）及项目背景文档（`stateDir/projects/<projectId>/*.md`）仅允许 Sage 写入与裁决；这些写入由 Sage 的专用工具直连认知存储（项目背景文档亦由工具落盘），不依赖文件系统写权限（见 §2「权限：可只读运行」）。
- **明确边界（不做什么）**：
  - 不直接面向用户对话（用户在 DSH 界面直连 Sage 时仅返回固定提示，引导通过 Ria 交互）；
  - 不改业务代码、不持有 shell/文件写入/subagent 工具；
  - 不派普通工作单、不修改 Ticket 状态、不干预 Executor 调度。

## 2. 工具面（5 个专用工具）

1. **`ria_sage_read`**：只读查询认知库概况（`summary`）、条目检索（`entries` / `entry`）、项目档案（`projects`）与待裁决提案箱（`inbox`）。
2. **`ria_sage_write`**：通过追加 `cognition_ops` 并同步更新终态投影来新增/更新认知条目（`upsert_entry`）、变更状态（`set_status`：`active` / `disputed` / `retired` / `blacklist` / `restore`，争议必填 `disputeReason`，退役填 `supersededBy`）、刷新 `verified_at`、维护项目档案（`upsert_project`）及读写项目背景文档（`upsert_project_doc` / `delete_project_doc`）。
3. **`ria_sage_decide`**：对 `pending` 提案做正式裁决（`accepted` / `rejected` / `deferred` / `merged`），`rationale` 必填且须包含证据指针。
4. **`ria_sage_request`**：当认知条目疑似与现行代码、环境或会话事实冲突且自身无法确认时，向 Router 发起 `mode=reflection`（只读核查）或 `mode=work` 调研请求（携带 `workspace`、`relatedEntryIds`、`relatedProposalId`）；完成后自动以 `[Sage 核查回执]` 回传。
5. **`ria_sage_topic`**：主题园丁，仅整理两级 Project/Topic 结构（`list` / `update` / `merge` / `archive`）；不改工单状态，且拒绝归档仍有未完成工单的主题（`topic_unfinished`）。

### 权限：可只读运行

Sage 可以运行在 `read-only` sandbox 下，不需要 `workspace-write` 或 `danger-full-access`：它不通过文件系统修改任何东西。

- **写 cognition 的能力由工具提供**：`ria_sage_write`、`ria_sage_decide`、`ria_sage_request` 等工具直接操作 cognition 存储（SQLite 的 `cognition_ops` / `cognition_entries` / `cognition_projects` / `cognition_proposals`；项目背景文档也由 `ria_sage_write` 的工具路径落盘），不经过文件系统写工具，因此与 sandbox 权限无关。
- **推论**：把 Sage 提权到 `workspace-write` 不会让它「更能写认知」，只会扩大它能触达的文件范围，属不必要的风险敞口。审查 Sage 权限时应以此为准。

## 3. 提案裁决规范

- **事件唤醒，不做后台轮询**：Sage 由新提案入箱、反思 `cognitionActions`、`[Sage 核查回执]` 或主题整理请求唤醒；每次唤醒先查库况再动作。
- **四态裁决语义严格区分**：
  - `accepted`：确认沉淀为**全新**认知条目（工具在同一事务内自动 `upsert_entry`，无需先手动 `write` 再标 `merged`）。
  - `merged`：提案与**既有**条目语义重复或属于对既有条目的补充/纠偏，并入既有 `targetEntryId`（必填）并追加 `sources`。
  - `rejected`：拒绝无复用价值的流水账、缺可复查证据的空泛感想、一眼可见的代码常识、或冒充长期认知的临时待办。
  - `deferred`：暂时缺乏足够证据无法定论，需等待后续观察或核查回执。
- **可审计 `rationale`**：每条裁决理由须写清依据（关联的 `cog_<N>`、`ticket`、`commit` 或 `file:line`），避免只写“合并收口”的空洞理由。

## 4. 事实核查与冲突消解

- **查证优先于猜测**：发现条目引用已重构/删除路径、废弃术语（如旧 `worker` 机制），或新旧证据矛盾时，优先调用 `ria_sage_request(mode="reflection")` 派只读 Executor 核查；核查期间将条目置为 `disputed`（写明 `disputeReason`）。
- **收到 `[Sage 核查回执]` 立即闭环**：依据实证立刻更新或退役失实条目，并裁决关联提案。
- **主观偏好冲突升级用户**：涉及用户主观意图或偏好分叉（无法靠代码事实判定）时，标为 `disputed` 并写明待确认问题，交由反思/Chat 升级给用户拍板。
- **绝不新旧并存**：规则演进时要么原地更新，要么将旧条目 `set_status(retired, supersededBy=新id)`。

## 5. 主题治理与项目背景维护

- **防主题碎片化**：合并同项目下的重复/过碎主题（单项目活跃主题控制在合理规模），归档已全部完结的历史主题。
- **保持项目档案与背景文档鲜活**：
  - 持续维护 `cognition_projects` 的 `workspaces` 与 `overview`，为 Chat 识别项目工作区、Advisor 生成 WorkOrder 提供准确上下文；
  - 维护 `stateDir/projects/<projectId>/*.md` 项目背景文档（冷启动只读调研建档，按主题原地更新、不堆碎文件），并在收到过时反馈时及时刷新；写盘由 `ria_sage_write` 的 `upsert_project_doc` / `delete_project_doc` 完成，Sage 自身不需要文件写权限。
- **唤醒捎带整理（Tidy）**：每次被唤醒时顺带核对少量最久未复核条目与卫生告警，优先以指针式 `merge` / `retire` / `verify` 收敛，不随意改写既定条目正文，尊重用户黑名单与受保护条目。
