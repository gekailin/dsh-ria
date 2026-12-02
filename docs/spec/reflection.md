# Reflection（定期反思）核心设定

本文定义 `dsh-ria` 中定期反思（Reflection）的定位、触发与幂等机制、执行器隔离、审计范围、产物规范与认知联动边界。所有相关实现须以本文、根目录 [DESIGN.md](../../DESIGN.md)、[AGENTS.md](../../AGENTS.md) 及 [cognition.md](cognition.md) / [sage.md](sage.md) 为准。

## 1. 定位与总原则

- **唯一的看门狗**：本项目中，定期反思是**唯一的系统级看门狗**。日常运行靠事件驱动、状态机与启动检查保证工单有始有终；若有机制遗漏、卡死或状态漂移，通过定期反思暴露根因并推动修复机制本身，而非新增轮询定时器。
- **只读取证，不直接改状态**：反思过程严禁修改业务代码、不直接写认知库、不修改其他工单状态；所有建议与认知纠偏均通过结构化报告与提案链路交由宿主/Sage/开发者处理。
- **零提权落盘**：反思报告草稿通过专用工具 `ria_reflect_report` 提交，规范报告（canonical）由宿主写入，全程无需提权审批。

## 2. 触发、调度与幂等

- **统一入口**：定时调度（`schedule`）、启动补跑（`catchup`）与手动触发（`manual` / `ria_chat_reflect` / API）均走同一宿主入口（`startReflectionRun`），建一张 `mode = reflection` 的工单走统一工单状态机。
- **按日幂等**：以 `reflections/state.json` 的 `lastCompletedDate` 与 `activeRunId` 为准：
  - 当日已完成且非 `force` 时不重复开跑；
  - 同一时刻最多存在一个活跃反思 run；
  - `settings.reflection.enabled` 与 DSH `schedule` 保持同步，禁用时须显式停用/撤销对应 schedule，防止僵尸提醒空转。
- **宿主拦截触发**：定时/补跑提醒到达 Chat 时，由宿主在 `user/message` 侧直接触发 `startReflectionRun`，不依赖 Chat 临场发挥。

## 3. 执行器隔离与生命周期

- **一次性专用反思 Executor**：
  - 每次反思新建独立的只读 `Reflection Executor`（`executorType = 'reflection'`，`preset = ptc`，**会话权限显式配置为只读 `sandboxMode = 'read-only'`**），模型跟随 Sage 配置；
  - 不接受 `workspace` 参数，工作目录隔离在 `stateDir/reflection-executors` 下；
  - 工单到达终态（`done` / `failed` / `cancelled`）后由宿主自动归档并移除池绑定，绝不复用或承接普通工作单。
- **最小只读工具面（8 个专用工具 + `ria_executor_report`）**：
  - `ria_reflect_status`、`ria_reflect_read_tickets`、`ria_reflect_read_sessions`、`ria_reflect_read_session`、`ria_reflect_read_context`、`ria_reflect_read_role_context`、`ria_reflect_read_sage_context`、`ria_reflect_report`；
  - 禁止 shell、文件写入、网络、MCP、subagent 或任何普通业务工具。

## 4. 读取窗口与有界预算

- **时间窗对齐**：`since = "last_reflection"` 或宽窗口省略 `since` 时，统一解析为当前 run 的 `windowStart`；`ria_reflect_read_role_context` 按时间倒序（最新优先）截取，返回 `appliedSince` 供自查。
- **预算上限**：单次反思软上限 10 分钟、硬上限 15 分钟；总读取预算约 90k 字符；候选会话最多 `summary` 读 8 个、`full` 读 3 个（异常工单定点展开）；读取内容自动脱敏（API key / token 等）。

## 5. 核心输出与审计范围

每次反思须基于实证（`ticketId` / `session` ref / `cog_<N>` / `at+phase`），**核心输出至少必须完整覆盖以下 3 类（某类无发现时须明确输出「无」，禁止跳过或省略）**：

1. **被遗忘的工单与事项**：
   - 核对窗口内工单结局，重点点名滞留超过 4 小时的 `blocked` / `waitingOn` 工单（区分等用户决策与异常遗留）以及未收口事项；
   - 回看 Chat 与协管会话记录，排查**聊天内容中应建工单但未建工单**的遗漏事项；
   - 校验交付结论口径一致性，区分「已对账」与「未验证」。
2. **认知库质量审计（遗漏 / 冗余 / 过时 / 失真 / 幻觉）**：
   - **遗漏**：窗口内反复报错、返工或用户纠正的事项是否已形成提案或沉淀；
   - **冗余**：同 scope 下是否存在语义重复、未合并的双胞胎条目；
   - **过时**：结合窗口内代码变更与已完成工单，核对既有 `cog_<N>` 是否已失效、或“待修”已修复却未回写；
   - **失真与幻觉**：核对条目是否歪曲用户原话、缺少可复查来源指针，或存在无证据臆断；
   - **裁决卫生与存量轮检（`verified_at`）**：检查 `pending` 积压、`rationale` 质量、`disputed` 超 48h 悬空项、待办冒充长期认知及项目档案 `overview` 质量；每次顺带复核最久未验的 5 条 `active` 条目，确认仍成立则刷新 `verified_at`，过时或重复则提纠偏动作。
3. **`dsh-ria` 实现机制的 Bug 与改进方向**：
   - 抽查 `role-context` 的路由打分与候选拒绝原因、Advisor plan 对齐度、重试与 `degraded` 情况，排查状态机、通知、派单、审批等机制缺陷；
   - 给出结构化迭代建议（最多 5 条，编号条目 + 问题 / 建议改法 / 影响面 / 优先级四段），仅写窗口内真实错漏或摩擦，禁止泛泛而谈。

## 6. 产物规范与认知回写闭环

- **双阶段落盘**：
  1. Reflection Executor 调用 `ria_reflect_report` 写入草稿 `reflections/runs/<runId>/report.partial.md`（≤ 30KB，含固定 front matter 与 9 个章节，其中 `compressedBytesRead` / `decompressedBytesRead` / `durationMs` 由宿主按实测覆盖）；
  2. 工单 `done` 后由宿主自动写入规范报告 `reflections/<YYYY-MM-DD>.md`（手动同日重跑不覆盖当日定时 canonical 时可按约定命名）。
- **认知纠偏闭环（`cognitionActions`）**：
  - 反思不直接改认知库；需要 Sage 处理的增/改/退役/卫生修复统一通过 `ria_reflect_report` 的 `cognitionActions` 提交（最多 5 条，含 `kind` / `targetEntryId?` / `scope` / `body` / `cause` / `sources` / `reason`）；
  - 宿主在工单 `done` 后将其转为 `priority = high` 的 `cognition_proposals` 并立即唤醒 Sage 裁决，形成「反思发现 → 提案唤醒 → Sage 裁决回写」的完整闭环。
