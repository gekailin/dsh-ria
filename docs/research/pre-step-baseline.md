# DSH pre-step baseline 与插件常驻内容调研

DSH 版本：0.2.2-rc.5；源码：`/home/gkl/.nvm/versions/node/v26.2.0/lib/node_modules/@deepseek-ai/dsh/`。全文为静态源码推断，未做运行时验证（见末节）。

## ① baseline 的完整构成

### 生产者清单

- 全量 `source.*baseline` / `visibleBaselineSource` 检索后，**唯一生产者是 `@deepseek-ai/dsh-agent-instructions`**。
- 写入点：`dsh-agent-instructions/src/index.ts:199`（`baseline: true`）与 `:238`（refresh 消息的 condition）；`visibleBaselineSource` 只在 `:47-67` 识别 `source.kind === 'agent-instructions' && baseline === true`。
- 没有其他 DSH 插件/模块往 surface 放 `source.baseline=true` 的消息。检索范围是 DSH `src` 与 `node_modules/@deepseek-ai` 下 `*.ts`；只读 grep，排除测试 fixture 中的字面量。结论是静态扫描级，未运行时验证。

### identity 判据

- `workspaceBaselineIdentity`（`dsh-agent-instructions/src/config.ts:71-82`）是 JSON 化的配置身份：`relative(cwd, projectRoot)`、`projectRootMarkers`、`maxBytes`、`maxSourceBytes`、`instructionFileCandidates`、`localInstructionFileCandidates`。
- **不是内容 hash、不是 mtime、不是路径列表本身**。
- identity 变化：cwd 相对 projectRoot 变化、projectRoot 变化、markers 变化、预算变化、候选文件名列表变化。
- `keepVisibleBaseline = visibleBaseline?.baselineIdentity === identity`（`index.ts:133`）；不等则重新加载并写 `replacePreviousBaseline`。
- 文件内容变更本身不改 identity；只有 baseline 不可见（压缩/新 session/resume 后的 surface 裁剪）、identity 变化，或工具体 touch 触发 `compose(..., touchedPaths)` 才会重新读盘（`index.ts:128-139`、`:271-312`）。

### 内容结构与预算

- 一条 baseline 是 `<system-reminder>...</system-reminder>` 包裹的拼接文本，不是结构化 message parts：`render.ts:326` `buildInstructionText`，`:247-269` section 结构。
- section 顺序：用户全局链在前、项目链在后；项目链是 root→cwd（`files.ts:352-365`），局部 overlay 在每个目录最后。
- 每段是 `Instructions from: <displayPath>` + 内容（`render.ts:232-242`）。
- 预算：`Config.maxBytes`（`config.ts:43`）是每条链（用户全局、项目）的上限，合并 baseline 最多约 2×；`maxSourceBytes` 默认 1,048,576（`:44`、`:10`）。
- 超限：先省略更宽泛文件、截断最后文件，再退到 compact intro / marker / marker-only（`render.ts:430-490`）；全局与项目链分别预算（`:430-490`）。

### 生命周期三态

- 压缩后：baseline 是普通 `user/message`，会被 compaction 的 `replace` shadow（`dsh-compaction/README.md:95-97,142`）；下一次 `agent/pre-step` 的 `visibleBaselineSource` 找不到，触发重新 load 并注入（`index.ts:47-67,131-139,330-357`）。
- resume 后：surface 上若仍有 baseline，`visibleBaselineSource` 找到且 identity 相同则复用；若 surface 被裁剪/identity 变化，则重新 load（`:131-139`）。
- 新 session 首次 pre-step：没有 baseline，`baselinePresent=false`，load 并注入；`baselinePreparations` 记录 identity（`:139-190`）。

## ② 插件能否注册 baseline：不能（没有公开注册点）

- `Agent.inbox` 是公开接口（`dsh-agent/src/runtime-types.ts:75-111`：`prepend`/`replace`/`remove`/`append`），插件可以注入普通 `UserMessage`。
- 但 baseline 的识别是硬编码 `source.kind === 'agent-instructions' && baseline === true`（`dsh-agent-instructions/src/index.ts:47-67`），且 baseline 的读取/替换/预算/identity 全部由 `dsh-agent-instructions` 私有逻辑拥有；**没有 `registerBaseline()` 之类的公开服务/ slot/hook**。
- 第三方若伪造 `source.kind='agent-instructions'` 写 `inbox.prepend`，技术上能进入 surface，但会被 agent-instructions 当作自己的 baseline，可能被替换/覆盖，不是受支持的扩展点；不推荐。
- 结论：**不能注册 baseline 类内容**。可行的是 systemPrompt.section（公开）或自行注入普通 user/message。

## ③ 等价机制

| 机制 | 可行性 | 压缩后是否需自行重注 | 优劣 |
|---|---|---|---|
| 每轮 pre-step 注入普通 `user/message` | 可（`Inbox.prepend` `runtime-types.ts:96`，或 `agent/pre-step` 返回 messages） | **需要**；压缩会 shadow，必须自己检测 surface 重注 | 成本中，行为像 baseline；但重复/去重/预算要自己做 |
| `ctx.systemPrompt.section()` | 可，公开 API（`dsh-system-prompt/src/index.ts:485`；`PromptSection.text` 可为函数 `:53-66`） | **不需要**；system prompt 不参与 compaction | 最稳，成本低；每次 assemble 可实时读状态；适合“常驻指令” |
| `agent.followup` / 改写入站消息 | 不是 baseline 机制 | 需要 | 侵入用户消息语义，易重复，不推荐 |

## ④ Ria 现有注入路径

Ria 的 Chat 常驻内容全部走 **system prompt section**，不是 baseline：

- 注册：`lib/tools/registry.mjs:657-670` `agent.ctx.systemPrompt.section({ name:'ria-state-'+role, order:60, interpolate:false, text: sectionText })`。
- Chat 的 `sectionText` 是函数 `(context)=>this.chatSystemPrompt(prompt,context)`（`:661-663`），每次模型步骤重新调用。
- 组装：`lib/core/controller.mjs:1076-1085` `chatSystemPrompt` 依次 push `chatContextAssistSummary`、`chatVoiceSummary`、`chatProjectSummary`、`chatMemorySummary`。
- 逐项：
  - `[主动上下文补全]`：`controller.mjs:1089-1099`，system prompt 动态段。
  - `[说话风格]`：`controller.mjs:1103-1112`，system prompt 动态段。
  - `[活跃项目概况]`：`controller.mjs:1115-1129`，system prompt 动态段。
  - `[长期记忆摘要]`：`controller.mjs:1142-1160`，system prompt 动态段。

压缩影响：**不受影响**。这些内容不在 messages，而在 `system/message`（surface node 0）；compaction 选段跳过 system head（`dsh-compaction-basic/src/region.ts:93-104,131`），也不会改 request header/tools（`:534-561`）。

## ⑤ 建议

**要让某段内容常驻，最稳做法：`ctx.systemPrompt.section()`，`text` 用函数按需实时读文件/状态，放在独立 section（如 Ria 的 `ria-state-*`）。**

理由：
- system prompt 不参与 compaction（`region.ts:93-104,131`）；
- 每次 assembly 调用函数，内容变化自然生效，无需事件/去重（`dsh-system-prompt/src/index.ts:53-66,485`）；
- 不会像 baseline 那样在压缩后消失、需要自己检测重注。

备选：若必须用 user/message 形式，走 `agent/pre-step` + `Inbox`，但必须自己检测 surface 是否还有该消息并在压缩/resume 后重注；成本和失效风险都高于 system section。

## ⑥ 静态推断 / 待运行时验证

以上均为静态源码阅读，未触发 compaction、未重启、未改代码。待运行时验证：
1. 压缩后下一次请求的 baseline user/message 确实带 `source.baseline=true`。
2. `systemPrompt.section` 的 Chat 动态文本在每个模型步骤重新读取。
3. 第三方插件伪造 `agent-instructions` source 的实际行为（不建议，仅验证边界）。

## 结论 → 证据

| 结论 | 证据 |
|---|---|
| baseline 唯一生产者 | `dsh-agent-instructions/src/index.ts:47-67,199,238` |
| identity 判据 | `config.ts:71-82`；`index.ts:128-139` |
| baseline 结构/预算 | `render.ts:247-269,326,430-490`；`config.ts:43-44` |
| 压缩后重注 | `index.ts:131-139,330-357`；`dsh-compaction/README.md:95-97` |
| 无 baseline 注册 API | `runtime-types.ts:75-111`；`index.ts:47-67` |
| systemPrompt.section 公开 | `dsh-system-prompt/src/index.ts:53-66,485` |
| Ria 走 system prompt | `lib/tools/registry.mjs:657-670`；`lib/core/controller.mjs:1076-1160` |
