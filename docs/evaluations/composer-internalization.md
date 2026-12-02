# 评估：把 DSH composer 内化为 Ria 独立模块

- 评估对象：`@deepseek-ai/dsh-client-ui-conversation` v**0.2.2-rc.5**（安装包 `package.json` mtime 2026-11-23）
- 包路径：`~/.nvm/versions/node/v26.2.0/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation`；**该包随发布携带 `src/`**，所以下面基于真实源码而非 minified bundle。
- 统计脚本：见附录 A（单次 `node - <<'EOF'`，只读）。

## ① 依赖闭包

**入口**：`src/client/skeleton/InputBar.tsx`（605 行）、`src/client/input/facade.ts`（`SessionInputShell`，884 行）、`src/client/input/file-intake.ts`（100 行）、`src/client/input/editor/DraftEditor.tsx`（65 行）。

**统计结果（相对 import 递归 + 外部包单列）**：
- **文件数 93，总行数 19,823**（.ts/.tsx/.css 全部计入；不含 `node_modules`）。
- 直接依赖示例（InputBar）：`contract/slots.ts`(749)、`input/editor/DraftEditor.tsx`(65)、`input/editor/view-binding.ts`(177)、`input/submission-policy.ts`(87)、`service.ts`(649)、`skeleton/ContextMeter.tsx`(174)、`InputBar.module.css`(473)。
- `facade.ts` 直接依赖：`contract/input.ts`(413)、`contract/draft-editor.ts`(145)、`input/machine.ts`(229)、`draft.ts`(128)、`input/editor/runtime.ts`(480)、`input/editor/projection.ts`(251)、`input/prompt.ts`(89)。

**Top 被依赖文件**：`contract/draft-editor.ts` 17 次、`contract/slots.ts` 16 次、`contract/input.ts` 12 次、`contract/composer-submission.ts` 11 次、`contract/conversation.ts` 11 次。

**外部包（不计入搬运文件数，但都需可用）**：`lexical`(28)、`react`(25)、`@deepseek-ai/dsh-client-ui-primitives`(25)、`@deepseek-ai/dsh-client-store`(20)、`@deepseek-ai/dsh-session`(20)、`@deepseek-ai/dsh-api-session-controller`(16)、`@deepseek-ai/cordis`(13)、`@deepseek-ai/dsh-client-ui-slots`(9)、`clsx`(8)、`dsh-attachment`(7)、`dsh-llm`(6)、`dsh-agent`(5) 等 20+。

**循环依赖：有（5 个环，均在 contract/index 层）**：
```
contract/input.ts -> contract/draft-editor.ts -> contract/input.ts
contract/conversation.ts -> contract/groups.ts -> contract/conversation.ts
contract/user-text.ts -> index.ts -> contract/user-text.ts
contract/user-text.ts -> index.ts -> conversation/user-text-registry.ts -> contract/user-text.ts
index.ts -> conversation/user-text-registry.ts -> conversation/user-text-document.ts -> index.ts
```
环多为类型/契约互相引用，但说明**闭包不是可简单切分的树**。

## ② 耦合度：**紧耦**（不可按模块整体搬）

| 检查项 | 结论 | 证据 |
|---|---|---|
| `ConversationController` / `UiConversation` | **深度使用** | `src/client/service.ts:153 class ConversationController extends Service implements IConversation`；`fileUploads` store `:159`、上传队列 `:166`、`createDrafts(...):330`、`beginFileUpload` `:336` |
| session 上下文（sessionId/消息/turn） | **强依赖** | 上传按 `sessionId: SessionId` 寻址（`service.ts:330`）；`InputBar.tsx:51 useAccess`、`:63-65` 用 `session/prompt`/`session/cancel`/`fileUploads/upload` 权限；`facade.ts` 依赖 `dsh-agent` 的 `InboxState` |
| slot / registry | **是** | `apply.ts:63` inject 含 `slots`；`facade.ts` 与 `file-intake.ts` 使用 `contract/slots.ts` 的 `ComposerFileIntake` 等类型；`file-intake.ts:11` 引入 `@deepseek-ai/dsh-client-ui-primitives` 的 `modalSelector` |
| 宿主注入服务 `ctx.xxx` | **7 个** | `apply.ts:63` `inject = ['slots','sessions','fileUpload','uiSession','uiWorkspace','locale','configForms']` |
| 编辑器运行时 | **Lexical 深度绑定** | `facade.ts:16 import type { LexicalEditor } from 'lexical'`，`:30 DraftEditorRuntime`；闭包内 lexical 被 28 处引用 |

**分级依据**：composer 的状态机（`input/machine.ts` + `facade.ts` + `editor/runtime.ts`）与 `ConversationController` 的 draft/upload/queue 状态**同生共死**；把它搬出来等价于 fork 半个 conversation 插件。→ **紧耦**。

## ③ 最小可搬集合（附件交互层）

| 能力 | 所在文件 | 行数（约） | 可分离性 |
|---|---|---|---|
| 粘贴路由（document 级，排除当前输入框） | `src/client/input/file-intake.ts` | 100 | **可单搬**，仅依赖 `ui-primitives.modalSelector` + `contract/slots.ts` 类型 |
| 附件选择/拖拽/上传队列 | `src/client/service.ts`（`fileUploads` store :159、`fileUploadQueue` :166、`createDrafts` :330、`beginFileUpload` :336 一带） | ~250–350 | **不可单搬**：全部是 `ConversationController` 的实例方法，依赖 session store / snapshot store / 权限 |
| 附件 UI（rail/缩略图/进度/重试） | 不在本包：`dsh-client-ui-attachment`（只渲染，owner 传数据） | — | 需 owner 提供状态 |
| 输入框内 drop/paste 绑定 | `skeleton/InputBar.tsx` 的 intake 段 + `editor/view-binding.ts` | ~80–120 | 与 Lexical view 绑定，需改写 |

**结论**：纯附件交互的最小集合约 **450–700 行**，但**无法避开 `ConversationController`**——卡点是 `service.ts:153` 的类本体（draft/upload 状态即它的成员）。要搬就必须连 `contract/input.ts`(413)、`draft.ts`(128)、`machine.ts`(229) 一起，回到 A 的成本。

## ④ 长期成本与同步

- **上游节奏**：v0.2.2-**rc**.5（预发布），包文件 mtime **2026-11-23**（7 天前）；`npm view` 因本机网络/日志目录受限失败（数据受限），但 rc 版本 + 高频发布意味着 **API 明确不保证稳定**。
- **未导出 API 风险**：composer 不在 `exports` 里（只能走 `./src/*` 深路径），上游任何文件改名/重构都会让内化代码**整体失效**；没有 semver 承诺。
- **同步策略对比**：
  - `git subtree`/子模块：能记录上游 commit，但 composer 与 conversation 类型强耦合，合并冲突率极高；
  - 定期 diff + 手工 cherry-pick：每次 **0.5–1.5 人日**（93 文件、2 万行、Lexical 升级另算）；
  - 只同步「附件相关方法」：仍要跟 `ConversationController` 变，≈ 每季度 ≥ 1 人日 + 回归测试。
- **什么时候该内化（可观测判据）**：① 附件/粘贴/预览成为核心流程且 **C 路线（ctx.fileUpload + 自写 UI）仍无法满足**；② 上游 composer 连续 3 个月无破坏性变更且版本进入 1.x；③ 团队愿意承担每季度 ≥1 人日同步 + 回归。**否则不该内化。**

## ⑤ 四条路对比与推荐

| 方案 | 改动范围 | 预估人日 | 维护负担 | 覆盖功能 | 主要风险 |
|---|---|---|---|---|---|
| **A. 内化整个 composer** | 93 文件 / 19,823 行 + 20+ 外部包（lexical 等） | 5–10 | 极高（每次上游重构重来） | 完整输入框 | 紧耦 conversation 状态机、5 个循环依赖、rc 版 API 不稳定 |
| **B. 只内化附件交互层** | 450–700 行，实际被迫带 `contract/input.ts`+`draft.ts`+`machine.ts` ≈ 800–1,200 行 | 2–4 | 高（仍绑 `ConversationController`） | 附件/粘贴/拖拽 | 与 A 同源，只是少搬 UI |
| **C. 复用 `ctx.fileUpload` + 自写 UI** | 客户端 80–120 行 + 服务端 receipt 桥接 40–60 行 + 测试 | 1–2 | **低**（只依赖公开服务契约） | 上传链路/大文件/进度/预览（自绘） | receipt 桥接需设计；无官方 rail |
| **D. 什么都不做** | 0（`ee83b37` 已修 64KB） | 0 | 无 | 粘贴可用，base64 低效 | 大图仍走 JSON、无进度 |

**推荐：C**。理由：附件能力的最小可分离部分只有 `file-intake.ts`（100 行），其余都长在 `ConversationController` 上；A/B 的性价比被 2 万行紧耦代码和 rc 版 API 拖垮。C 用官方公开服务 `ctx.fileUpload`（Blob 流式、进度、无 base64）即可补齐「附件/大图/预览」，维护面仅一个公开契约。D 作为短期现状可接受。

## ⑥ C 的分步实施路径（建议另开 ticket）

1. **阶段 1（客户端上传切换）**：`package.json` 的 `dsh.client.inject` 加 `@deepseek-ai/dsh-client-file-upload`；`SayDialog.acceptFile`（`lib/client.js:4822`）改用 `ctx.fileUpload.uploadImage(sessionId, file, mime)` / `upload`，本地 `URL.createObjectURL` 做缩略图，`onProgress` 显示进度。验证：粘贴 200KB/2MB PNG 上传成功。
2. **阶段 2（服务端 receipt 桥接）**：`/ask` 接受 `{receiptId}` 或由 Ria 服务端 attachment 服务解析 `FileAttachmentRef`（`dsh-attachment` `readFileStream`/`saveFile`），把字节落到 `board-uploads` 或直接引用。验证：`test/board-say-upload.mjs` 扩展 + 新测试。
3. **阶段 3（可选）**：把 `file-intake.ts` 的 document 级粘贴路由（100 行，MIT 依赖仅 `ui-primitives`）内化，解决「焦点不在 textarea 时粘贴」；否则保持现有 textarea 级粘贴。
4. 回滚：`lib/client.js` 与 `lib/http/router.mjs` 的改动按 commit 回退；`/board-upload` 保留为兜底。

## ⑦ 声明

- 本轮**只评估、未改任何源码/依赖/配置、未构建、未部署/重启**；仓库内只新增本报告。调查前后 `git status --porcelain` 均为 **41 行**，HEAD `ee83b37` 未变。

## 附录 A：统计脚本（单次执行，只读）
```js
// 从 src/client/skeleton/InputBar.tsx、input/facade.ts、input/file-intake.ts、editor/DraftEditor.tsx
// 出发，按相对 import 递归解析 .ts/.tsx/.js/.css/index，统计文件数/行数/外部包/环。
const ROOT='.../dsh-client-ui-conversation/src'; roots=[...]; resolveRel(); scan(file){...}
// 输出：FILES 93 LINES 19823；EXTERNALS lexical:28, react:25, ui-primitives:25 ...；CYCLES 5
```