# AGENTS.md

本文件约定在本仓库工作的 agent 必须遵守的规则。

## 先读核心设定

开始任何任务前，agent 必须先阅读根目录的 `DESIGN.md`，理解其中的核心设定，并确保后续改动不违背这些设定。

## 核心设定不可直接修改

根目录的 `DESIGN.md` 是项目的核心设定，任何 agent 都不得直接改动（注意不是 `docs/design.md`）。

如果认为确有必要修改，必须先向用户说明要改什么、为什么改，并给出具体改动内容，由用户决定是否采纳；只有用户明确同意后，才能修改。

## TypeScript 源码与构建

- 源码在 `lib/**/*.ts`，`dist/` 是 `npm run build` 的产物，禁止手改。
- 新增或修改代码必须带类型；禁止 `// @ts-nocheck` / `// @ts-ignore`，`npm run typecheck` 必须保持 0 错误。

## 靠机制不靠看门狗

本项目中，**定期反思（借助 DSH 原生 `scheduler`）是唯一的看门狗**。

- 工单的“有始有终”必须靠事件驱动、状态机与启动检查等机制本身来保证，**禁止**定时轮询、看门狗或兜底扫表逻辑来掩盖状态不一致或事件遗漏；若运行中仍有遗漏或卡死，应通过定期反思暴露根因并修复机制本身的 bug。
- **Ria 内严禁任何定时器**：禁止新增或使用 `setTimeout` / `setInterval` 等业务定时器、轮询或超时兜底。

## 测试与验证规范

- 改动 `lib/` 后提交前必须通过 `npm test`（`typecheck` 0 错误 + `build` + 全量 `test/**/*.mjs`）；测试同样保持确定性，不依赖真实墙钟等待或业务定时器。
- 修复任何状态机、存储或并发缺陷必须补最小回归用例；凡被确定性仿真（DST）复现出的缺陷，须将失败种子固化进 `test/core/19-deterministic-simulation-dst.test.mjs` 的 `DEFAULT_SEEDS`。
- 新增或变更工单状态、Actor 窗口、入站事件或执行者绑定规则时，须同步补齐 L1 覆盖矩阵（`test/core/18-state-event-matrix.test.mjs`），并将新的全局安全/活性不变量收口到 `test/support/oracle.ts`。
- 涉及锁、异步交错、WAL 或启动对账的改动，除默认 `npm test` 外，应以多组随机种子压测 L2 DST（如 `DST_SEEDS=$(seq -s, 1 50) node test/core/19-deterministic-simulation-dst.test.mjs`）。
- 接入外部驱动或 Judge 实现时，须验证驱动契约一致性，且不得绕过 `GuardedJudgePort` 边界校验与存储层绑定/状态不变量。
