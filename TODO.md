# TODO

## 存储三层化（phase A 已落地，B/C 待做）

- **Phase A 已完成**：SQLite 运行态的 `ria.json` 不再被 mirror 写入（保留只读一版作为回滚材料）；JSON 模式仅用于离线迁移/测试。`settings`/`grants`/`recentExecutors`/`ticketFeedback`/`riaSessionId`/`riaPreset`/`version`/`createdAt`/`lastHumanMessageAt`/`storage` 启动时一次性迁入 `state.json`（幂等、备份 `ria.json.bak-*`）；RiaStore 读优先 state，缺字段才回退 ria.json。
- **Phase B 已完成**：`requests`/`reports`/`workOrders`/`inbox`/`ticketFeedback`/`lessonCandidates` 写 append `events.jsonl`（含 wheel rotation/retention），启动从日志重建（requests/reports/workOrders/ticketFeedback 500，inbox 全量，lessonCandidates 200）；state.json 不再含六键。lessonCandidates 暂用 JSONL（未改 SQLite schema）。
- **Phase C 已完成**：下游读点复核、三层定位文档 `docs/storage-layers.md`、度量与启动/回滚说明已落地。
- `ria.json` 删除时机：线上连续一版启动 `state.json` 有 `eventsMigratedAt`、控制字段完整且无回滚需求；删除前保留 `ria.json.bak.*` 一份。
- **待办**：`lessonCandidates` 仍走 events.jsonl（status 内存过滤），下一版评估迁 SQLite 单表（status 索引 + 去重键）。

## 一次性迁移与 deprecated 别名清理（v2 → state）

- **已完成**：一次性命名/领域迁移代码、启动调用、迁移脚本与单测已删除；运行态读已纯 SQL，domain 读不再回退 legacy JSON。
- 剩余文件清理：`v2.json.bak-*`、旧迁移备份目录、旧 `ria-backup-*` 等历史文件在确认无回滚需求后人工清理；本票未删除这些文件。
- `v2.json.bak-*` 清理时机：连续一版启动未再产生新备份且无回滚需要；不要按固定日期清理。
- 同批清理 deprecated 工具名别名（不按日期，按触发条件）：
  - 对象：`lib/tools/registry.mjs` 的 `aliasesFor` 与 `isDeprecatedToolAlias`，以及别名注册的旧名：`chatbot_*`、`chat_*`、`ticket_*`、`sage_*`、`lesson_*`、`session_*`、`ria_chat_worker_config`、`ria_worker_report`、`worker_report`。
  - 触发条件：`ria_*` 新名已在线上稳定运行一段时间，且 `operation-events.jsonl` 中 `tool.alias_warn` 不再出现旧名调用（无新增 alias 记录）。
  - 清理内容：移除别名注册与 `tool.alias_warn` 上报（L131），同步删掉 `isDeprecatedToolAlias` / `aliasesFor` 及相关测试，确认 `ria_*` 是唯一对外工具名。

## TypeScript 迁移（构建已落地，类型债待还）

- **已完成**：`lib/**/*.mjs` → `lib/**/*.ts`；`npm run build` 用 tsc 编译到 `dist/`，并把 `lib/client.js` 复制为 `dist/client.js`；`main`/`exports`/`files` 指向 dist；测试改为从 dist 导入；210 个测试全绿。
- **类型债已清零**：5853 个 `tsc` 错误全部修完，116 个源码文件没有 `@ts-nocheck` / `@ts-ignore`。动态类字段用 `declare`、JSON/选项包用 `Record<string, any>`、mixin 基类用索引签名、`Error` 动态字段集中在 `lib/types/globals.d.ts`。`npm run typecheck` 必须保持 0 错误。
- **客户端**：`lib/client.js` 仍是手写浏览器 IIFE（构建时复制为 `dist/client.js`）。转 `client.ts` + 构建需单独工单，涉及 8 个测试的源码文本断言。
