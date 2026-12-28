# Ria 场景案例库

本目录用于以**具体端到端场景**对齐产品预期与工程实现，覆盖从用户发话到 Chat → Supervisor（Judge / Runtime / Inspector）→ Executor → Storage 全链路的精确行为、数据状态变化与边界分支。

> 架构基线见 [../architecture.md](../architecture.md)，原则红线见 [../../DESIGN.md](../../DESIGN.md) 与 [../../AGENTS.md](../../AGENTS.md)。

## 案例索引

| 编号 | 场景 | 用户示例 | 状态 |
|---|---|---|---|
| [01](01-takeover-workspaces.md) | 接管工作区 + 组建专用执行者 + Inspector 只读摸底 | 「接管“ticket-system”、“memory-manager”工作区」/「新建执行者阿审（review，只读）」 | 已定稿 |
| [02](02-dispatch-single-task.md) | 派发单任务（新建/临时/已有工作区 + 选执行者 + 后台工作等待） | 「做一个日志脱敏工具」/「让阿程做一下工单导出功能」 | 已定稿 |
| [03](03-serial-deps-and-follow.md) | 动态计划推进与一次性触发（SQLite 轻量 `plans` 表 + DSH 周期任务）+ `planNotes` 快照 + 仅末端待阅 | 「3 个模块开发→review」/「下午 2 点做」/「重启后执行」/「yyy 跑通后做 xxx」/「远端上线后压测」 | 已定稿 |
| [04](04-follow-after-blocked-or-failed.md) | 阻塞/失败老单后的 Follow 新指令 | 卡住或失败后发新命令（执行期收口老单 + 上下文承接 + `latestReply` 保留） | 已定稿 |
| [05](05-raw-forward.md) | 原文直接转发（Gate 防绕过）+ `contextAssist` 双层门控与 `steer` 正交边界 | 「把这句话直接转给阿程：先别动数据库…」/ 开启 `contextAssist` 主动补充 | 已定稿 |
| [06](06-observe-and-unfollow.md) | 仅关注 / 取关工作区与会话 + 原生中途 `steer` 与延长监听 | 「关注“阿测”会话」/「取关 sandbox-test 工作区」/ 原生会话插话归属 | 已定稿 |
| [07](07-memory-and-rules.md) | 长期记忆（`important` 内联 + 全量参考目录按需索取）与可配置定期反思闭环 | 「以后单发 s 报状态」/「把鉴权规范标为重要」/「code review 新建执行者用 v4 pro 做完归档」 | 已定稿 |
| [08](08-approvals-and-questions.md) | 审批、参考资料静默答复（`assessQuestion`）与两类超时交互 | 轻量 LLM 代批 / 参考资料静默交付 / 微信远程批 / 原生 UI 抢先点 / `continued` 迟到补答 | 已定稿 |
| [09](09-queueing-and-concurrent-writes.md) | 同 Executor 排队、改派解绑、运行期元信息漂移防护与同项目并发写协作 | 目标会话正忙（SQLite `open + executorId` 排队）/ `actions[update]` 改派解绑 / `cwd·sandboxMode` 漂移护栏 / `concurrentPeers` 防撞 | 已定稿 |
| [10](10-stop-and-pause.md) | 叫停与暂停体系（单单 / 批量急停同事务暂停 Plan / 无单会话中止 / 无原生 `steer` 确认式中断续跑边界） | 「让阿程先停一下」/「停」/「全停！」/「把 T-201 取消掉」 | 已定稿 |
| [11](11-plan-session-ops-and-temp-permissions.md) | 动态计划编排会话运维（重命名 / 切模型 / 临时改权限并恢复 / 压缩 / 归档与 `preset` 边界）与两级风控 | 「先用 v4 pro 跑 review，换 v4 修复，commit 并压缩」/「重命名会话」/「临时提权跑初始化后立刻恢复」/「调研完归档」 | 已定稿 |
| [12](12-recovery-observed-retry-and-acp.md) | 崩溃恢复对账、`observedSlot × deferredEvents` 交错、0ms 自动重试与 ACP 确认式中断续跑 | 投递后崩溃 claim-before-commit 防双发 / 原生连发与事后归因 / `limit` 0ms 原槽续跑 / ACP `interruptAndContinue` | 已定稿 |
