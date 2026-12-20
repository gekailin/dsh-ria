# Ria 场景案例库

本目录用于以**具体端到端场景**对齐产品预期与工程实现，覆盖从用户发话到 Chat → Supervisor（Judge / Runtime / Inspector）→ Executor → Storage 全链路的精确行为、数据状态变化与边界分支。

> 架构基线见 [../architecture.md](../architecture.md)，原则红线见 [../../DESIGN.md](../../DESIGN.md) 与 [../../AGENTS.md](../../AGENTS.md)。

## 案例索引

| 编号 | 场景 | 用户示例 | 状态 |
|---|---|---|---|
| [01](01-takeover-workspaces.md) | 接管工作区 + Inspector 只读摸底 | 「接管“ticket-system”、“memory-manager”工作区」 | 已定稿 |
| [02](02-dispatch-single-task.md) | 派发单任务（新建/临时/已有工作区 + 选执行者） | 「做一个日志脱敏工具」/「让阿程做一下工单导出功能」 | 已定稿 |
| [03](03-serial-deps-and-follow.md) | 动态计划推进（`Plan`）+ 执行期 `follows` + 仅末端待阅 | 「3 个模块先阿程开发→阿测 review→返工→下一模块」/「记个 todo」 | 已定稿 |
| [04](04-follow-after-blocked-or-failed.md) | 阻塞/失败老单后的 Follow 新指令 | 卡住或失败后发新命令（执行期收口老单 + 上下文承接） | 已定稿 |
| [05](05-raw-forward.md) | 原文直接转发（Gate 防绕过校验） | 「把这句话直接转给阿程：先别动数据库…」 | 已定稿 |
| [06](06-observe-and-unfollow.md) | 仅关注 / 取关工作区与会话 | 「关注“阿测”会话」/「取关 sandbox-test 工作区」 | 已定稿 |
| [07](07-memory-and-rules.md) | 长期记忆与分工/归档规则直写 | 「以后单发 s 报状态」/「code review 新建执行者用 v4 pro 做完归档」 | 已定稿 |
| [08](08-approvals-and-questions.md) | 审批与带超时提问（多端竞速与临界情况） | 轻量 LLM 代批 / 微信远程批 / 原生 UI 抢先点 / 前台超时转 continued | 已定稿 |
| [09](09-queueing-and-concurrent-writes.md) | 同 Executor 排队与同项目并发写协作 | 目标会话正忙（SQLite `open + executorId` 排队）/ 同仓多写 `concurrentPeers` 防撞 | 已定稿 |
| [10](10-stop-and-pause.md) | 叫停与暂停体系（单单 / 批量急停 / 防跑偏） | 「让阿程先停一下」/「全停！」/「把 T-201 取消掉」 | 已定稿 |
| [03](03-serial-deps-and-follow.md) | 动态计划推进与触发（`Plan`：定时/重启/条件）+ 日志快照 + 仅末端待阅 | 「3 个模块开发→review」/「10 点做」/「重启后执行」/「yyy 跑通后做 xxx」 | 已定稿 |
