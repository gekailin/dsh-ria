# 案例 11：动态计划编排会话运维（重命名 / 切模型 / 临时改权限 / 压缩 / 归档）与两级风控

> **典型用户原话**：
> - **常规动态计划 + 切模型 + 压缩收尾**：「让阿程先用 deepseek v4 pro (max) 跑 review，再换回 deepseek v4 修复发现的问题，最后 commit 并压缩会话」
> - **动态计划中临时改会话权限并事后恢复**：
>   - 「让阿程先临时放宽权限到完全访问跑一遍跨目录环境初始化脚本，跑完立刻恢复为工作区可写，再接着跑常规回归测试」
>   - 「让平时只读的阿审临时开工作区可写权限直接修掉这几处 lint 报错，修完立刻恢复只读并压缩会话」
>   - 「让阿测先切到只读模式审一遍这次改动，审完恢复工作区可写再补单测，跑通后压缩上下文」
> - **临时会话调研 / 规则驱动收尾后归档**：「先新建一个执行者用 deepseek v4 pro (max) 调研本地向量检索，出结论后直接归档该会话」
> - **人类回合单次直接会话运维**：「把“阿文”改名为“文档专员”，顺便帮它压缩一下上下文」 / 「把“阿测”会话的模型换成 deepseek v4 pro (max)，权限改成只读」 / 「帮我把“阿文”重命名为“接口文档助手”」
>
> **状态**：已定稿（与 [architecture.md](../architecture.md)、[supervisor-control.md](../core/supervisor-control.md)、[chat-and-tools.md](../peripheral/chat-and-tools.md) 同步）
> **涉及要点**：业务侧全部前置与收尾会话动作（会话重命名、切模型、临时改权限与恢复、压缩上下文、归档临时会话）统一收拢至 **`Plan` + `ria_chat_session`**（彻底移除业务工单上的用户侧 `Ticket.autoArchive`，仅留系统内部 `inspector: true` 确定性回收）；**两级风控边界**（常规档 `title` 会话重命名 / `model` / `compact` / `archive(createdBy='ria')` 无需高风险开关；高风险档 `sandboxMode / permission` 变更与 `archive(createdBy='user')` 须开启设置页持久化开关 **`settings.allowHighRiskSessionOps`**）；**Agent `preset` 边界**：**DSH 暂不支持更改已有会话的 `preset`**（仅新建会话经 `ria_chat_scope(create_executor)` 或 `dispatchSpec.preset` 可设，调整既有会话尝试修改 `preset` 时明确拒绝并引导新建）；**双路授权 + 强制写前 `audit.jsonl` + `withExecutorLock(E)` 空闲独占护栏（纯改 `title` 无需等空闲；`model / sandboxMode / permission / compact / archive` 正忙返回 `executor_busy(runningTicketId)` 绝不中途篡改，可挂 `on_tickets` 自动等待续推）**；**Plan 临时改权限 4 道安全闭环**（`ria_chat_plan` Resolve 期前置预检 `allowHighRiskSessionOps`、`Plan.notes` 持久化原始权限档位免疫 compaction/重启且严守零定时器不设 TTL 自动回滚、Phase B 隔离临时 `danger-full-access` 防无关单继承提权、`done` 核验恢复与失败/暂停/取消显著告警）；以及 **DSH `/compact` 底层 `surfaceOp` 事件防误触**（归类 `origin='internal'`，不触发 `observedSlot` 或 `session_user_message`）。

> **Plan 机制补充（2026-12-31）**：`displayTitle` 稳定取 `notes` 首行，不随最后一张关联工单 Topic 跳动；阶段推进/工单结算后先 `ria_chat_plan(update notes=...)` 同步阶段记录（首行保持稳定标题/目标）。系统回调可记录无 trigger 的 pending TODO（零执行副作用），但不得新建 active Plan。风险正则拦截“切回只读 / 改为 read-only / 锁为只读 / 恢复只读 / 只读权限或沙箱”，不把“只读模式复查 / 恢复复查单由顾问只读复查”误判。上游仍 running 的 Follow 单保持 open 等待；建单后上游转 blocked/failed/cancelled 时停泊为 blocked(need_clarification)，仅上游 done 自动唤醒，不自动派发/取消上游；停泊后经人类 update(restore) 恢复可直接推进、不再弹回。

---

## 1. 前置现场（Mock 环境）

承接案例 01–10 的现场状态：
- `ticket-system` 工作区（`WorkspaceLocator = ('dsh', '/home/dev/proj/ticket-system')`，`ready`）：
  - `sess_cheng`（「阿程」，`dispatch`，`createdBy='user'`，`sandboxMode='workspace-write'`，当前模型 `deepseek-v4`，空闲）；
  - `sess_shen`（「阿审」，`dispatch`，`createdBy='ria'`，`sandboxMode='read-only'`，当前模型 `deepseek-v4-pro`，`posTags=['review']`，空闲）；
  - `sess_ce`（「阿测」，`dispatch`，`createdBy='user'`，`sandboxMode='workspace-write'`，当前模型 `deepseek-v4`，空闲）；
  - `sess_wen`（「阿文」，`dispatch`，`createdBy='user'`，`sandboxMode='workspace-write'`，空闲）。
- `state.json.settings`：
  - 初始默认 `allowHighRiskSessionOps: false`（可在 Web GUI 设置页经二次确认开启，重启不重置）。
- 宿主已授权模型目录（经 `driver.listModels()` 可查）：
  - `{ provider: 'deepseek', model: 'deepseek-v4' }`
  - `{ provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEfforts: ['low', 'medium', 'high', 'max'] }`

---

## 2. 统一会话运维工具 `ria_chat_session` 与两级风控边界

```ts
ria_chat_session({
  ops: Array<{
    action: 'update' | 'compact' | 'archive'
    target: string              // 声明式会话名或 executorId
    title?: string              // action='update'：修改会话标题
    modelHint?: string          // action='update'：声明式模型线索（Resolve 对照 driver.listModels() 消解）
    model?: ModelRef
    sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access' // action='update'：调整文件沙箱档位（高风险）
    permission?: string         // action='update'：调整权限预设（高风险）
    planId?: string             // 回调回合或 Plan 编排步骤必填关联的 active planId
    reason?: string             // 变更缘由（写入 audit.jsonl）
  }>,
  chatContext?: string
})
```

### 两级风控 + 双路授权 + 并发护栏矩阵

| 风险档位 | 涵盖操作 | 是否需开启 `settings.allowHighRiskSessionOps` | 授权路径（二选一） | 并发与审计护栏 |
|---|---|---|---|---|
| **Tier 1 · 常规可控档** | · **会话重命名（`title`，DSH 经 `sessionController.rename` 同步生效并触发 `meta_changed(title)`）**<br>· 切换模型与思考强度（`model`）<br>· 触发上下文压缩（`compact`）<br>· 归档 Ria 自建会话（`archive` 且 `E.createdBy === 'ria'`） | **否**（默认即可用，不卡常规计划、重命名与临时会话收尾） | ① 人类回合（`isHumanTurn === true`）原话明示 + 语义 Gate；<br>② 系统回调回合（`!isHumanTurn`）命中可执行 `active Plan` + `activeTurnWakePlanIds` + 语义 Gate 核验 `Plan.notes` 明确授权该步骤 | · 写前强制落 `audit.jsonl`（含 `oldValue / newValue / planId? / reason / actor / outcome`，审计写失败拒绝执行）；<br>· 仅修改 `title`（重命名）持 `withExecutorLock(E)` 即可安全执行、**无需等待会话空闲**；`model / sandboxMode / permission / compact / archive` 均须在 `withExecutorLock(E)` 内强校验 `!hasActiveOccupancy(E) && probe(E).status === 'idle'`（`archive` 额外要求无 `open(executorId=E)` 排队单），正忙返回 `executor_busy(runningTicketId)`；DSH 切模型直调 `agent.model.select + ctx.sessions.flush` 严禁调 `sessionController.selectModel()` 防篡改全局默认模型；**DSH 暂不支持更改已有会话的 Agent `preset`（仅新建会话经 `create_executor` / `dispatchSpec.preset` 可设）** |
| **Tier 2 · 高风险档** | · 变更既有会话 `sandboxMode / permission`（**无论提权、降权或临时改完恢复**）<br>· 归档用户原生会话（`archive` 且 `E.createdBy === 'user'`） | **是**（持久化开关，默认 `false`，开启二次确认；含高风险步骤的 `Plan` 在 `ria_chat_plan` Resolve 期即前置预检） | 同上（另严禁设 TTL 自动回滚，严守零定时器红线；临时改权限须在 `Plan.notes` 持久化原权限与恢复步骤） | 同上（且临时 `danger-full-access` 期间 Phase B 自动派活优先避开该会话队列防串享；异常终止或叫停时第一时间显著告警当前 `sandboxMode`） |

---

## 3. 场景 A：动态计划 + 切模型跑 review → 换模型修复 → commit → 压缩会话

```text
【回合 1 · 人类发起（isHumanTurn = true，allowHighRiskSessionOps = false 也完全放行！）】
用户发话：「让阿程先用 deepseek v4 pro (max) 跑 review，再换回 deepseek v4 修复发现的问题，最后 commit 并压缩会话」
  │
  ├─ [Step 1] Chat 建 active Plan（常规操作：切模型 + 工单 + 压缩，不涉及高风险权限变更）
  │    · ria_chat_plan({
  │        ops: [{
  │          action: 'create', status: 'active',
  │          notes: '阿程 Review → 修复 → Commit → 压缩会话\n'
  │               + '1. [~] 将阿程（sess_cheng）模型切为 deepseek-v4-pro (max)，派只读 review 工单\n'
  │               + '2. [ ] review 完成后将阿程模型切回 deepseek-v4；若发现问题派 Follow 单修复，无问题则跳过\n'
  │               + '3. [ ] 修复验证通过后派 Follow 单 commit 改动\n'
  │               + '4. [ ] 全部完成后压缩阿程会话上下文并结项'
  │        }]
  │      }) → Gate 审核放行，同步写入 plans 表 PL-11 (status='active')
  │
  ├─ [Step 2] Chat 调 ria_chat_session 切换阿程模型（Tier 1 常规档）
  │    · ria_chat_session({
  │        ops: [{ action: 'update', target: '阿程', modelHint: 'deepseek v4 pro (max)', planId: 'PL-11', reason: '按计划 PL-11 步骤 1 切换高阶模型跑 review' }]
  │      })
  │    · Resolve：对照 driver.listModels() 消解为 { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'max' }；
  │    · Runtime：写前记录 audit.jsonl（oldValue: deepseek-v4 → newValue: deepseek-v4-pro/max），
  │      持 withExecutorLock('sess_cheng') 复核 !hasActiveOccupancy && probe==='idle' → 调 driver.updateSession('sess_cheng', { model })
  │      （DSH 侧经 ctx.llm.resolveCallConfig 校验后直调 agent.model.select + flush，严禁覆写全局默认模型）；
  │      （驱动触发 meta_changed(model) 实时同步 executors.model）
  │
  ├─ [Step 3] Chat 立即派发步骤 1 的 review 工单
  │    · ria_chat_tickets({
  │        create: [{
  │          goal: '对 ticket-system 当前改动做全面 code review，列出全部 bug、隐患与改进建议（仅审阅不改代码）',
  │          workspaceHint: 'ticket-system', executorHint: '阿程', planId: 'PL-11'
  │        }]
  │      })
  │    · commitTicketBatch 单同步事务创建 Topic TP-11 与 T-301(accessMode='read', planId='PL-11', planNotes=<PL-11 快照>) 并派发到 sess_cheng
  │    · Chat 回复用户：「已建计划 PL-11，已将阿程切到 deepseek-v4-pro (max) 并派发只读 review 工单 T-301，完成后会自动切回 deepseek-v4 推进修复、commit 并压缩会话。」

【回合 2 · 系统回调（!isHumanTurn，T-301 done 唤醒 Chat，activeTurnWakePlanIds = {'PL-11'}）】
  │ · 通知自动附带 T-301.latestReply（列出 2 处边界 bug）与最新 PL-11 全文；
  ├─ [Step 1] Chat 依 PL-11 步骤 2 调用 ria_chat_session 切回模型
  │    · ria_chat_session({
  │        ops: [{ action: 'update', target: '阿程', modelHint: 'deepseek v4', planId: 'PL-11', reason: 'PL-11 步骤 2 切回 deepseek-v4 修复 review 问题' }]
  │      })
  │    · Gate 硬规则校验：PL-11 为 active 且可执行、PL-11 ∈ activeTurnWakePlanIds；
  │      语义 Gate 核验 PL-11.notes 明确授权此阶段将阿程切回 deepseek-v4 → approve！
  │    · 写前记 audit.jsonl → withExecutorLock('sess_cheng') 复核空闲独占 → driver.updateSession 成功
  ├─ [Step 2] Chat 更新 PL-11 进度并派发 Follow 修复单 T-302(follows:['T-301'], planId='PL-11', accessMode='write')
  └─ Chat 向用户同步 review 发现的 2 处问题及已切回 deepseek-v4 派发 T-302 修复

【回合 3 · 系统回调（T-302 done → 派发 Follow commit 单 T-303(follows:['T-302'], planId='PL-11')）】
  └─ 同理推进步骤 3（若 T-301 当初 review 无问题，Chat 在回合 2 读完 latestReply 后会直接跳过修复与 commit，切回模型并按需压缩或向用户确认）

【回合 4 · 系统回调（!isHumanTurn，T-303 done 唤醒 Chat，activeTurnWakePlanIds = {'PL-11'}）】
  ├─ [Step 1] Chat 调 ria_chat_session 执行步骤 4 压缩上下文（Tier 1 常规档）
  │    · ria_chat_session({
  │        ops: [{ action: 'compact', target: '阿程', planId: 'PL-11', reason: 'PL-11 全部开发与 commit 完成，收尾压缩会话上下文' }]
  │      })
  │    · Gate 核验 PL-11 ∈ activeTurnWakePlanIds 且 notes 明确包含收尾压缩 → approve；
  │    · 写前记 audit.jsonl → withExecutorLock('sess_cheng') 复核空闲独占 → 调 driver.compact('sess_cheng')；
  │    · **DSH `/compact` 底层事件防误触**：DSH 压缩期间写入带 `surfaceOp: { op: 'replace', startSeq, endSeq }` 的 `user/message` 摘要替换消息，
  │      `DshSessionDriver` 将其确定性映射为 `origin = 'internal'`（绝不作 `'human'`），0 误触发 `observedSlot`、0 回推噪音 `session_user_message`！
  ├─ [Step 2] Chat 调 ria_chat_plan({ ops: [{ action: 'set_status', planId: 'PL-11', status: 'done', reason: 'review、修复、commit 与压缩会话均已完成' }] })
  │    · Resolve & 同步事务双校验无 open / running 关联单，语义 Gate 核验 PL-11.notes 全部收尾步骤已完成 → 从 plans 表删行并记 supervisor-events.jsonl
  └─ Chat 如实汇报 commit 结果并告知已压缩阿程会话上下文、PL-11 完结！
```

### 并发遇忙自动等待（`executor_busy → on_tickets`）
若在回合 1 动手前（或回合 2 切模型/回合 4 压缩的毫秒级间隙内），阿程恰好正在跑另一张无关工单 `T-299`（或用户原生回合正 `busy`）：
- `ria_chat_session` 在 `withExecutorLock('sess_cheng')` 内发现 `hasActiveOccupancy('sess_cheng') || probe.status === 'busy'` → **绝不中途篡改模型或强压上下文**，确定性返回 `{ ok: false, code: 'executor_busy', runningTicketId: 'T-299' }`；
- Chat 直接把 `PL-11` 挂上 **`trigger: { kind: 'on_tickets', watchTicketHints: ['T-299'], mode: 'all', match: 'terminal' }`**（零定时器），告知用户「阿程正在跑 `T-299`，已挂起计划等 `T-299` 跑完自动切模型启动/收尾」。

---

## 4. 场景 B：动态计划 + 临时改会话权限与 4 道安全闭环

```text
【场景 B-1：未开启高风险开关时的前置整体拦截（防跑到一半把会话晾在临时权限上）】
用户发话（此时 settings.allowHighRiskSessionOps === false）：
「让阿程先临时放宽权限到完全访问跑一遍跨目录环境初始化脚本，跑完立刻恢复为工作区可写，再接着跑常规回归测试」
（或：「让阿测先切到只读模式审一遍改动，审完恢复工作区可写再补单测」）
  │
  ├─ Chat 调用 ria_chat_plan(create, status='active', notes=含临时改权限与恢复步骤)
  ├─ **安全闭环 1 · `ria_chat_plan` Resolve 期前置整体预检**：
  │    · 识别到计划 notes 包含变更既有会话 sandboxMode / permission 步骤，立刻检查 settings.allowHighRiskSessionOps === false！
  │    · **在第一步动手之前直接返回 reject(code='need_user_confirm')**，零落库、零改动会话：
  │      「该计划包含临时调整既有会话权限（danger-full-access / read-only ↔ workspace-write），属于高风险会话运维操作，
  │       当前设置页的“高风险会话运维授权（allowHighRiskSessionOps）”处于关闭状态。请先在 Web GUI 设置页二次确认开启后再继续。」
  │      （即使第一步是降权到 read-only，也因后续含恢复回 workspace-write 在起跑前统一拦截，绝不让会话半途卡死在只读态！）

──────────────────────────────────────────────────────────────────────────────

【场景 B-2：用户已在设置页开启 settings.allowHighRiskSessionOps === true 后执行】
  │
  ├─ [Step 1] Chat 创建 active Plan PL-12（**安全闭环 2 · 原始权限持久化进 Plan.notes，零 TTL 定时器**）
  │    · ria_chat_plan 写入 PL-12：
  │        notes:
  │          '阿程临时提权执行初始化并恢复权限\n'
  │          + '【权限基线】目标会话：阿程（sess_cheng），原始 sandboxMode = workspace-write\n'
  │          + '1. [~] 临时将阿程切至 danger-full-access，派工单跑跨目录环境初始化脚本\n'
  │          + '2. [ ] 步骤 1 结束后（无论成功、失败或阻塞均须核对恢复）立刻将阿程恢复为 workspace-write\n'
  │          + '3. [ ] 恢复 workspace-write 后派 Follow 单跑常规回归测试，完成后结项'
  │      （基线持久化于 state.sqlite，免疫 Chat compaction 与 dsh web 重启；绝不设 setTimeout TTL 自动回滚）
  │
  ├─ [Step 2] Chat 调 ria_chat_session 临时提权（Tier 2 高风险档）
  │    · 校验 allowHighRiskSessionOps === true + 人类原话明示 + 语义 Gate + 写前 audit.jsonl（old: workspace-write → new: danger-full-access, planId: PL-12）
  │    · withExecutorLock('sess_cheng') 空闲独占核验 → driver.updateSession('sess_cheng', { sandboxMode: 'danger-full-access' })
  │    · 派发 T-310(planId='PL-12') 执行初始化脚本
  │
  ├─ **安全闭环 3 · 临时提权期间 Phase B 隔离防串享**：
  │    · T-310 执行期间若另一无关业务单到来，Phase B 自动派活（非用户显式点名）识别 sess_cheng 正处于临时 danger-full-access，
  │      优先将新单派给阿文 / 阿测等常规权限会话（仅剩唯一候选时 ask 确认），避免新单排进阿程队列在 T-310 刚结瞬间由 wakeExecutorQueue 静默继承高权限！
  │
  ├─ [Step 3] T-310 完结（done）回调 Chat（activeTurnWakePlanIds = {'PL-12'}）
  │    · Chat 立即调 ria_chat_session({ ops: [{ action: 'update', target: '阿程', sandboxMode: 'workspace-write', planId: 'PL-12', reason: 'PL-12 步骤 2 恢复原始权限' }] })
  │    · Gate 核验 PL-12 授权 + 写前 audit.jsonl + 空闲独占 → 恢复为 workspace-write（meta_changed 实时回写 executors.sandboxMode）
  │    · 再派发步骤 3 常规回归测试单 T-311(follows:['T-310'], planId='PL-12')
  │
  └─ [Step 4] T-311 完结 → **安全闭环 4 · 结项核验与异常显著告警**
       · 若 Chat 未先恢复原权限就误调 ria_chat_plan(set_status='done')，语义 Gate 对照 PL-12.notes 与实时 executors.sandboxMode 拦截拒绝；
       · 若步骤 1 的 T-310 落入 failed / blocked 或中途被 ria_chat_stop(pause / cancel) 叫停：
         实时读到 sess_cheng.sandboxMode 仍为 danger-full-access → Chat **第一时间显著告警**「⚠️ 注意：阿程当前仍处于临时放宽的 `danger-full-access` 权限（原权限 `workspace-write`）！是否立刻恢复原权限，还是保留当前权限重试 `T-310`？」（若 PL-12.notes 明示「无论成败立刻恢复」则直接在回调中先恢复再汇报）。
```

> 同理适用于「让平时只读的阿审（`sandboxMode='read-only'`）临时开 `workspace-write` 修掉 lint 报错，修完立刻恢复 `read-only` 并压缩会话」：原始权限基线 `read-only` 记入 `Plan.notes`，修复单 `done` 后同一回调回合依次调用 `ria_chat_session(update: read-only)` + `ria_chat_session(compact)` + `ria_chat_plan(done)`。

---

## 5. 场景 C：业务临时会话事后归档与规则驱动收尾统一走 `Plan`

1. **一次性临时调研后归档**（「先新建一个执行者用 deepseek v4 pro (max) 调研本地向量检索，出结论后直接归档该会话」）：
   - 人类回合 Chat 先建轻量 `Plan PL-13`（「1. 新建 `deepseek-v4-pro (max)` 执行者调研本地向量检索；2. 验收 `done` 后归档该新建临时会话」），再提交 `ria_chat_tickets(create, planId='PL-13')`（Phase B 建新会话 `sess_vec1`, `createdBy='ria'`）；
   - 工单 `done` 唤醒 Chat 汇报调研结论的**同一回调回合**（0 额外唤醒），Chat 调 `ria_chat_session({ ops: [{ action: 'archive', target: 'sess_vec1', planId: 'PL-13' }] })`——因 `createdBy === 'ria'` 属 **Tier 1 常规档**（无需 `allowHighRiskSessionOps`），复核空闲且无排队单后记 `audit.jsonl` 并 `driver.archive('sess_vec1')`，同回合结项 `PL-13`；
   - 若工单中途 `failed / blocked`：Chat 如实回报且**不归档**，保留会话现场支持用户 `reopen` 续跑；若中途用户改口「结论挺有用，先别归档留着吧」，直接更新 `PL-13.notes` 即可。
2. **长期规则约定做完归档/压缩的统一拦截收拢**（衔接案例 07）：
   - 若项目规则明确约定「code review 新建执行者用 `deepseek-v4-pro (max)`，做完后归档（或压缩）」，而 Chat 忘记建 `Plan` 直接只调 `ria_chat_tickets(create)` → Gate 命中规则尾步动作后返回 `reject(code='invalid_intent', reason='命中项目规则要求工单完成后归档新建会话，请先建立轻量 Plan 再派单')`，Chat 当轮立刻补建轻量 `Plan` 再派单，彻底保证所有规则收尾（归档 / 压缩 / 切回模型 / 恢复权限）100% 走统一 `Plan` 管道。
3. **用户原生会话归档高风险保护**：
   - 若用户要求归档 `createdBy === 'user'` 的原生会话（如「把阿程这个老会话归档掉」），落入 **Tier 2 高风险档**：须开启 `settings.allowHighRiskSessionOps` + 明确授权 + 写前 `audit.jsonl` + 确认无在跑单、无 `observedSlot` 且无 `open(executorId=E)` 排队单才放行（否则先提示处理在途/排队单）。

---

## 6. 场景 D：人类回合单次直接会话运维（重命名 / 压缩 / 切模型与权限 / `preset` 限制）

- 「帮我把“阿文”重命名为“接口文档助手”」：
  - 纯 `title` 会话重命名属 **Tier 1 常规档**，经语义 Gate + 写前 `audit.jsonl` 后持 `withExecutorLock('sess_wen')` 调 `driver.updateSession('sess_wen', { title: '接口文档助手' })`（DSH 侧即 `sessionController.rename`，**无需等待会话空闲**），触发 `meta_changed(title)` 同步更新 `executors.title`。
- 「把“阿文”改名为“文档专员”，顺便帮它压缩一下上下文」：
  - `title` 与 `compact` 均属 **Tier 1 常规档**（无需开启 `allowHighRiskSessionOps`），人类回合经语义 Gate 核验原话 + 写前 `audit.jsonl` + `withExecutorLock('sess_wen')`（含 `compact` 空闲校验）后一步完成（DSH `/compact` 落盘的 `surfaceOp` 消息归 `origin='internal'` 零噪音）。
- 「把“阿测”会话的模型换成 deepseek v4 pro (max)，权限改成只读」：
  - 批内包含 `sandboxMode='read-only'`（**Tier 2 高风险档**）：若 `settings.allowHighRiskSessionOps === false`，整批返回 `reject(need_user_confirm)` 提示先在设置页开启高风险会话运维授权（可选择仅先切模型）；开启后经 `driver.listModels()` 预检 + Gate + 写前 `audit.jsonl` + 空闲独占校验原子生效。
- 「把“阿测”的 Agent preset 换成 `reviewer`」：
  - **DSH 暂不支持更改已有会话的 Agent `preset`**（仅新建会话时支持设置）：Resolve/Gate 直接返回 `reject(code='need_user_confirm')` 清晰说明限制，并询问是否改用 `ria_chat_scope(create_executor, preset='reviewer')` 在 `ticket-system` 工作区新建一个使用 `reviewer` preset 的专用执行者。

---

## 7. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. 系统回调回合（`!isHumanTurn`）未命中 `active Plan` 或 `Plan.notes` 未授权，Chat 擅自想帮执行者重命名 / 切模型 / 压缩 / 归档** | 硬规则与语义 Gate 双重拒绝（`reject(invalid_intent)`），零改动、零静默篡改用户会话配置 |
| **2. `ria_chat_session` 执行 `model / sandboxMode / permission / compact / archive` 时目标会话恰有在跑工单或人类回合正 `busy`** | `withExecutorLock(E)` 复核发现 `!idle` 或存在活跃占位 → 绝不中途打断或篡改，返回 `executor_busy(runningTicketId?)`（纯 `title` 重命名不中断回合，可随时安全执行）；常规 Plan 步骤可挂 `on_tickets` 自动等待续推，临时提权后的权限恢复遇阻则立即显著告警用户 |
| **3. 临时改权限的 Plan 刚执行完提权步骤、准备恢复原权限前 `dsh web` 崩溃重启** | 因 `PL-12` 存于 `state.sqlite` 轻量 `plans` 表且 `notes` 持久化了原权限基线，重启时 `reconcileOnBoot` 发现 `PL-12` 为已可执行 `active` 且无非终态关联单 → 自动续推唤醒 Chat，Chat 读取实时 `executors.sandboxMode` 与 `PL-12.notes` 立即补跑恢复原权限步骤，绝不依赖内存状态或定时器 |
| **4. 临时提权期间，无关工单绕过自动派活（如用户显式点名阿程）或早已排在阿程队列里** | 前单 `T-310` 结单瞬间若 `wakeExecutorQueue` 已把无关单 `T_other` 唤醒占槽，随后的恢复权限调用命中 `executor_busy(runningTicketId='T_other')` → 立即显著告警用户「阿程在恢复原权限前已开始跑 `T_other`（当前仍处 `danger-full-access`）」，由用户决定是否 `ria_chat_stop(pause)` 立即刹车恢复权限 |
| **5. `ria_chat_session(update)` 指定的 `modelHint` 在目标驱动 `driver.listModels()` 中不存在或未授权** | Resolve 期预检直接 `reject(need_user_confirm)` 并列出该驱动当前已授权的可用模型清单，绝不把会话切到失效模型 |
| **6. 对 ACP 执行者调用 `compact` 或不支持的 `sandboxMode`** | 按目标驱动能力 Fail-closed 拒绝并给出清晰原因（如目标 ACP 驱动不支持强制只读沙箱或不支持会话压缩），绝不假装成功 |
| **7. `audit.jsonl` 写入失败（如磁盘满 / 权限异常）** | 严守写前审计铁律：**拒绝执行** `ria_chat_session` 任何变更操作并返回明确错误，绝不无痕修改会话配置 |
| **8. `archive` 目标会话名下还有 `open(executorId = E)` 排队单** | 锁内复核发现队列非空 → 拒绝归档并列出排队工单清单，提示先改派或取消排队单后再归档，绝不静默丢单 |
| **9. DSH `/compact` 执行期间产生 `compaction/*` 与带 `surfaceOp` 的 `user/message` 日志事件** | `DshSessionDriver` 将带 `surfaceOp` 的 `user/message` 确定性映射为 `origin = 'internal'`，彻底免疫误触发 `observedSlot` 建旁听单或向 Chat 推送压缩摘要回声 |
| **10. 内部只读 Inspector（`onboard / audit`）终态清理 vs 用户侧临时会话归档** | 系统内部 `inspector: true` 单无 `Plan` 且可能静默结束，仍由 Runtime 在终态确定性执行 `archive({ permanent: true })` 并写 `ticket.inspector_cleaned`（重启由 `reconcileDriver` 按 `inspector = 1 AND inspector_cleaned_at IS NULL` 补齐）；所有用户侧业务会话归档则 100% 走 `Plan` + `ria_chat_session` |
| **11. 用户请求更改已有会话的 Agent `preset`** | DSH 暂不支持热更改已有会话的 Agent `preset`（一旦开跑即锁定），`ria_chat_session` 明确拒绝并建议改用 `ria_chat_scope(create_executor, preset=...)` 在同工作区新建带目标 `preset` 的会话 |
