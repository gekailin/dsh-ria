# 案例 09：同 Executor 排队与同项目并发写协作

> **典型用户原话**：
> - **同 Executor 排队**（阿程正忙于 `T-101` 时）：「再让阿程做一下工单按时间范围筛选」「顺便也让阿程补个导出 CSV 的字段配置」
> - **排队期间临时改派 / 取消 / 改需求**：「算了，时间范围筛选不等阿程了，改派给阿文做吧」 / 「CSV 字段配置那单先取消」
> - **同项目不同执行者并行写（可区分模块）**（阿程正改 `src/api/export.ts` 时）：「让阿文把 `docs/openapi.yaml` 的导出接口文档也同步补一下」
> - **同项目不同执行者明显撞车**（阿程正重构数据库迁移与 `schema.sql` 时）：「再开个新会话把 `schema.sql` 里的索引也一起改了」
>
> **状态**：已定稿（与 [architecture.md](../architecture.md) 同步）
> **涉及要点**：静态执行者偏好分离至 `preferredExecutorId`，使 **SQLite `status='open' AND executor_id=E ORDER BY created_at ASC` 100% 纯净等价于 `E` 的就绪 FIFO 队列**（多步条件/串行由轻量 `plans` 表动态推进）；物理在途**每执行者至多 1 张活跃单**（`running` 含内存 `activeVerdicts` 结算占槽保护并暂停消费窗内事件、不推进持久化 `lastObservedSeq`，或 `observedSlot` 分类占槽；DSH 与 ACP 100% 对称、绝不与 `steer` 串台、人类短闲聊回合不阻断派发）；`wakeExecutorQueue(E)` 派发前 0-LLM 统一核验（`!archived`、`cwd`、`sandboxMode`、`supportsImages`）与 `meta_changed(cwd)` 漂移立即解绑护栏；前单已领取（`isClaimed(T)`）后异常离场（`failed / cancelled / blocked`）时防脏现场自动将同执行者就绪排队 `open` 单清空 `executorId` 并转 `blocked(executor_interrupted)`；以及**轻量双层同项目并发写协作**（复用既有 Phase A / Phase B LLM 顺带识别明显撞车主动 `ask`、零额外复杂调用，并由 `brief-builder` 注入 `concurrentPeers` + 共享仓库 Git 安全礼仪提示词兜底，不做重型目录锁或自动 Worktree）。

---

## 1. 前置现场（Mock 环境）

承接案例 01–08 的现场状态：
- 本机 DSH 工作区 `ticket-system`（`WorkspaceLocator = ('dsh', '/home/dev/proj/ticket-system')`）下共有 3 个已接管（`dispatch`）会话：
  - `sess_cheng`（「阿程」，`sandboxMode='workspace-write'`，`tags=['backend','api']`）：**正在执行 `T-101(running, isClaimed=true, accessMode='write')`**（「实现工单导出接口 `src/api/export.ts`」）；
  - `sess_wen`（「阿文」，`sandboxMode='workspace-write'`，`tags=['docs','openapi','backend']`）：空闲；
  - `sess_ce`（「阿测」，`sandboxMode='workspace-write'`，`tags=['testing','regression']`）：空闲；
- 另有 ACP 会话 `acp:opencode:ses_1`（`WorkspaceLocator = ('acp:opencode', '/home/dev/proj/ticket-system')`，`mode='dispatch'`）：空闲（严格按 `(driverId, cwd)` 隔离）。

---

## 2. 同 Executor 排队机制（SQLite 原生 FIFO，与 `preferredExecutorId` 解耦）

### 2.1 为什么采用 SQLite `open + executorId` 原生排队而非底层 `prompt(mode='queue')` 叠单？

| 对比维度 | 底层 `prompt(mode='queue')` 多单叠发 | **SQLite `open + executorId` 原生排队** |
|---|---|---|
| **语义纯度** | 绕过 Ticket 状态机 | 排队即状态表态，零隐藏边与特殊标志 |
| **中途改派 / 取消 / 改需求** | 已塞进底层收件箱难以撤回与修改 | **直接改 SQLite 一行**：改派换 `executorId` 立刻开跑；取消即释放，后续单自然顶上 |
| **防 `steer` 与下一单串台** | 下一单与本单 `steer` 共用收件箱极易合批错乱 | 物理线上每执行者**至多 1 张活跃 Ria 单**，`steer` 永远只属于当前单 |
| **DSH 与 ACP 对称性** | ACP v1 无收件箱，必须分叉实现 | **100% 对称**（`AcpDriver` 无需任何跨单队列） |
| **执行期上下文新鲜度** | 派发时就提前冻结了旧上下文 | 排到队头真正开跑那一刻才现采 `followsContext` 与 `concurrentPeers` |

### 2.2 端到端排队、改派与唤醒流程

```text
【时刻 t1】阿程正跑 T-101(running)，用户说：「再让阿程做一下工单按时间范围筛选」
  │
  ├─ [Step 1] Chat 提交 ria_chat_tickets({ create: [{ goal: '工单支持按时间范围筛选', executorHint: '阿程' }] })
  ├─ [Step 2] Resolve（0 库写入）
  │    · Gate + Phase A → existing(ticket-system), accessMode='write'
  │    · Phase B resolveExecutor() 命中 P2（用户指定阿程，即使阿程正忙也不改变决策）→ dispatch(sess_cheng)
  ├─ [Step 3] commitTicketBatch + Ticket 子系统入队
  │    · 落库 T-102(status='open', preferredExecutorId='sess_cheng', follows=[])
  │    · withTicketLock(T-102) → withExecutorLock(sess_cheng)：
  │        检查 sess_cheng 活跃占位：已有活跃单 T-101(running)！
  │        → **不调用 driver.dispatch**，保持 T-102 为 status='open', executorId='sess_cheng'（记入队列位置 #1）
  └─ [Step 4] Chat 秒级回复：
       · 「已建单 T-102（「工单按时间范围筛选」），当前排在阿程的 T-101 后面（第 1 位），等 T-101 验收完成后自动开跑；随时可以改派、修改内容或取消。」

【时刻 t2】用户又说：「顺便也让阿程补个导出 CSV 的字段配置」
  · 同理落库 T-103(status='open', executorId='sess_cheng', createdAt > T-102.createdAt)（队列位置 #2）

【时刻 t3】用户临时改主意：「时间范围筛选不等阿程了，改派给阿文做吧」
  · Chat 调 ria_chat_tickets({ actions: [{ action: 'update', ticketId: 'T-102', patch: { executorHint: '阿文' } }] })
  · Resolve 对阿文（sess_wen）执行 P2 与兼容性预检（同工作区、未归档、沙箱/图片/禁区兼容且与 T-101 写范围无明显冲突）→ approve
  · Runtime 持 withTicketLock('T-102') 复核 status==='open' && version（若并发已被 wakeExecutorQueue 抢先派入 running 则按版本漂移拒绝提示改用 steer），
    在 ticket.updated 同事务中**显式清空旧 executorId = null 解绑出阿程队列**（若 patch 仅改 goal / acceptance / follows / topicId 且原排队执行者仍兼容，则保留 executorId='sess_cheng' 不打乱 FIFO 队序）并重入派发判定：
      - **无需修复任何依赖链**，T-103 自动成为阿程队头（#1）；
      - 检查阿文活跃槽空闲 → **T-102 立刻组装 TaskBrief（注入 T-101 作为 concurrentPeers）并派发到阿文开始并行执行！**（若阿文也正忙，则提交 ticket.queued 置 executorId = 'sess_wen' 排入阿文 FIFO 队列）

【时刻 t4】阿程的 T-101 正常跑完，TurnVerdict 判 done
  · turn_end 时 T-101 登记入内存 activeVerdicts（不写 DB、不推进持久化 lastObservedSeq、暂停消费 seq > snapshot.endSeq 新事件）释放 executorLock 但保持占槽保护（防 T-103 提前冲入）
  · TurnVerdict 返回后，同步事务复核 version & activeVerdicts.has(T-101) 落库 T-101 = done（推进 lastObservedSeq = snapshot.endSeq，写入 ≤64 KiB latestReply）并移出 activeVerdicts 释放活跃槽，随后先回补窗内新事件再自动触发：
      1. 标准工单结算通知到 Chat（若 T-101 关联了 active Plan，附带 Plan 供 Chat 动态推进下一步）；
      2. wakeExecutorQueue('sess_cheng')：
         SQL 查询：`SELECT * FROM tickets WHERE status='open' AND executor_id='sess_cheng' ORDER BY created_at ASC`
         （无期货单干扰，查出即全量就绪队头 T-103！）
      3. 锁内执行 **0-LLM 派发前统一核验**（!archived、`E.cwd === T-103.workspaceCwd`、`!(T-103.accessMode==='write' && E.sandboxMode==='read-only')`、带图片则 `supportsImages === true`）；通过后现采最新上下文与 `concurrentPeers`（此时若阿文的 T-102 仍在跑，会注入 T-102），先写控制表 `pending_dispatches` 意图、`driver.dispatch` 成功后同事务删意图并提交 `ticket.dispatched` 置 T-103 = running（`currentAttempt` 记 `claimedAt=null, claimedSeq=null`，如有 Follow 同步生效）！
```

### 2.3 前单非正常离场时的防脏现场保护（`executor_interrupted`）

若阿程的 `T-101` 在已领取执行（`status='running' && isClaimed(T-101)`，含 `activeVerdicts` 结算后判异常）后并非正常 `done`，而是落入 **`failed`**、**`cancelled`** 或 **`blocked`**（如用户直接在原生 UI 点了中止 `turn_aborted`、阿程反问卡住、或环境异常）：
- 此时阿程的对话上下文与仓库工作区可能停在半成品或用户正准备亲自接手的现场；
- **绝不静默把排队的 `T-103` 冲进阿程打断用户或顶着半成品硬跑**；
- Runtime 不触发 `wakeExecutorQueue('sess_cheng')`，而是将当前排在 `sess_cheng` 名下的就绪 `open` 排队单（`T-103`）清空 `executorId=null` 并确定性切为 **`blocked(blockerCode='executor_interrupted')`**（派生 `blockerOwner='user'`），并在通知中清晰列出：
  - 「阿程的 `T-101` 已中断/失败/卡住，原排在他后面的 `T-103` 已自动暂停以防撞车。请确认：继续让阿程跑 `T-103`、改派给其他人，还是取消？」
- **例外（干净未开跑）**：若 `T-101` 是在 **`running(!isClaimed(T-101))`** 阶段尚未被会话领取就被用户暂停或取消（原生会话一字未动），则遵循槽位释放不变量必调 `wakeExecutorQueue('sess_cheng')` 放行 `T-103`（如范围急停已事先冻住 `T-103` 则自然无误放）。

### 2.4 人类手发回合 vs Ria 活跃单（统一规则）

- **情况 A：人类在原生会话发了实质任务** → 按状态机 §5 `observedSlot` 实时分类建 `origin='observed'` 工单（**分类未决期间 `observedSlot` 即算活跃占位！**）→ 此时新来的 Ria 工单自动进入 SQLite `open + executorId=E` 排队，等人类这条 `origin='observed'` 单 `done` 后再自动派发，**不打断人类当前任务**；
- **情况 B：人类在原生会话只是发了一条被分类为 `ignore` 的极短闲聊/确认** → 分类释放 `observedSlot` 并立刻 `wakeExecutorQueue(E)`；此后执行者无活跃占位，Ria 不卡 `idle`，直接通过 `driver.dispatch` 以 `queue` 模式投递上物理线（等当前短回合结束由 DSH 收件箱无缝领取）。

---

## 3. 同项目并发写协作（轻量双层防撞，零重型锁）

不引入目录文件锁，也不擅自替用户建隐蔽 Git Worktree；以**「Phase B 明显撞车确认 + `TaskBrief` 并发礼仪提示」**双层协同把并发写冲突压到最低：

### 3.1 第一层：Phase B 派发前冲突感知（可区分则并行，明显撞车则 `ask`）

当待派工单为 `accessMode = 'write'`，且同 `exact (driverId, cwd)` 下已存在 ≥1 张其他活跃 `write` 工单（`running`）时，**不新增独立重型复核引擎，直接零成本复用既有 LLM 调用**：
- 建单 Resolve 的 **Gate & Phase A**（Phase AInput 现已携带同仓 running write 工单摘要 `concurrentWrites`：ticketId / goal / driverId / workspaceCwd / executorId，无则为空列表，零额外 LLM 调用）让模型据此输出 `concurrentWriteConflict: boolean`；Resolve 再做确定性兜底：目标工作区当前无 running write 工单时忽略误报的 `true`，确有同仓 running write 才按该标记 `reject(need_user_confirm)`；
- `update / reopen` 复用原存活执行者（或命中 P1–P5 快路径）不额外增调 LLM，直接注入 `concurrentPeers` 派发；仅在回落命中 **P6**（本身已在跑 Phase B LLM）时顺带判断明显撞车。

按顺带识别结果分类处理：

| 冲突等级 | 典型例子 | Ria 确定性动作 |
|---|---|---|
| **读 + 写并行** | 阿程改 `src/api/export.ts` + 阿测跑只读 code review 或阅读排查 | **直接并行放行**（只读任务永不阻塞，仅在 `TaskBrief.concurrentPeers` 轻提示工作区当前有并行修改） |
| **写 + 写 · 模块可区分** | 阿程改 `src/api/export.ts` + 阿文补 `docs/openapi.yaml` | **允许并行派发**，在 `TaskBrief` 注入 `concurrentPeers` 与共享仓库协作约束 |
| **写 + 写 · 明显同文件/同核心撞车** | 阿程正在改 `schema.sql` 做迁移 + 新单也要改 `schema.sql` 加索引 | **绝不偷偷塞隐藏依赖边**：<br>- 建单 Resolve：返回 `reject(code='need_user_confirm')` 问用户「① 也排进阿程队列等做完 / 记入 `Plan` 稍后再推；② 仍并行开跑；③ 暂缓」；<br>- 恢复唤醒单（`update/reopen`）：转 `blocked(blockerCode='concurrent_write_conflict')`（派生 `blockerOwner='user'`）通知 Chat 由用户拍板 |

### 3.2 第二层：`TaskBrief` 并发协作提示 + 共享仓库 Git 安全礼仪

1. **常规共享工作区礼仪（零打扰，免中途 `steer`）**：
   - 凡目标工作区存在 ≥2 个已纳管会话（或当前存在活跃同伴单），所有 `write` 工单的 `TaskBrief` 在派发时即附带 1 段简明共享工作区约束（结合 `important=true` 内联与项目概览单条 + 按 scope+kind 自动分组的可用参考资料目录，**绝不对已在跑的 `T-101` 自动盲发系统 `steer` 打扰其思路**；仅当用户在已纳管监听会话直接新起/插话并开启 `settings.contextAssist === true` 时，才允许 Chat 经 Supervisor 双层门控发出非强制 `ifBusyOnly` 并发写预警）：
     - 尽量收敛改动范围，仅修改本工单明确需要触及的文件；
     - **严禁**对非本单引起的未暂存改动执行 `git checkout -- .`、`git reset --hard`、`git clean -fd` 或随意切换 Git 分支；
     - 切勿回退或覆写其他 Agent 的并行改动；如遇到直接文件编辑冲突、锁文件/测试相互干扰，立即停下并清晰汇报冲突点，由 Ria 协同处理。
2. **动态 `concurrentPeers` 名单**：
   - 派发新单时快照当前同 `exact canonicalCwd` 下全部其他活跃工单（`[{ ticketId, executorTitle, accessMode, goal }]`）注入 `TaskBrief.concurrentPeers`，让新上场的执行者清楚“仓库里现在还有谁在改什么”。

---

## 4. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. 同一执行者连续排了 3 张单 `T2 / T3 / T4`，用户要求「先做 T4 再做 T2」** | 无隐藏依赖图可拆：直接取消/暂存未跑的中间单进 `Plan` 稍后再推（或改派给空闲执行者），调度器严格按 `open + executorId + createdAt ASC` 顺次执行 |
| **2. 需要等另一张正在跑的 `T-99` 做完才让阿程做 `T-103`** | 不提前建期货 `T-103` 空占坑：用 `ria_chat_plan(status='active', trigger={ kind: 'on_tickets', watchTicketHints: ['T-99'] })` 写入轻量 `plans` 表记下 `T-99` 完成后接着派 `T-103`（若 `T-99` 本就在同一 Plan 下也可直接跟进结算回传），`T-99 done` 触发后 Chat 再即时建单派给阿程（同事务固化当时不可变 `planNotes`，上下文最新、零断链） |
| **3. 排队期间阿程被降级为 `observe` 或被 `unfollow`（衔接案例 06）** | **绝不影响已派单**：降级或直接 `unfollow` 均立即移出自动派活/纳管池，但已排队的 `open(executorId='sess_cheng')` 单与在跑 `running` 单照常跑完结算（`unfollow` 待最后一单终结后自动彻底脱钩；用户若想改派或停单可随时另发指令） |
| **4. 排队期间用户直接取消已领取 `T-101(isClaimed=true)` vs 未领取 `T-101(!isClaimed)`** | 已领取取消 → `T-103` 转 `blocked(executor_interrupted)` 防撞脏现场；未领取即撤回 → 直接 `wakeExecutorQueue` 安全放行 `T-103` |
| **5. `T-101` 完结瞬间（或 `open` 单派发前）`dsh web` 重启，来不及唤醒队头** | `reconcileDriver` 按已落库水位 `lastObservedSeq` 回放补结 `T-101 → done` 后，对全部 `open(executorId=E)` 排队单调 `wakeExecutorQueue(E)` 派发队头 `T-103`，并一并捞取因崩溃/离线滞留的 `open(executorId=null)` 搁浅单送入派发入口 |
| **6. 并发写时，两张原本模块不重叠的工单中途意外改到了同一个公共文件（如 `package.json` / `index.ts`）** | 执行者遵循 `TaskBrief` 礼仪停下回报冲突 → `TurnVerdict` 判 `blocked(blockerCode='concurrent_write_conflict')`（派生 `blockerOwner='user'`）并附上冲突详情，绝不强行 `git reset --hard` 毁掉同伴产出 |
| **7. 外部 ACP 执行者（`driverId='acp:<name>'`）正忙时再派新单** | 与 DSH 100% 走完全相同的 SQLite `open + executorId` 排队与 `wakeExecutorQueue` 唤醒，无任何驱动层特判 |
| **8. 用户显式说「不管撞不撞车，就让阿文和阿程同时改」** | 用户在 `need_user_confirm` 后明确确认并行（或原话显式要求强行并行）→ Gate 放行，仍完整注入 `concurrentPeers` 与 Git 安全礼仪提示 |
| **9. 排队期间目标会话被用户切换工作目录或改为 `read-only` 沙箱（`meta_changed`）** | 收到 `meta_changed` 实时同步 `title / cwd / sandboxMode / permissionPreset / model`；变目录时立即解绑不匹配旧目录的 `open(executorId=E)` 排队单转 `blocked(environment_lost)`、清旧自动 `tags / profiledAt`（保留 `posTags / negTags`），新目录未纳管自动降级 `dispatch → observe`；`wakeExecutorQueue(E)` 派发前再做 0-LLM 统一核验（`!archived`、`cwd`、`sandboxMode`、`supportsImages`），不符即解绑转 `blocked`（`archived / cwd` 漂移落 `environment_lost`，`sandboxMode / supportsImages` 硬约束不兼容落 `choose_executor`）绝不误派 |
| **10. 阿程正因某 `active Plan` 临时提权为 `danger-full-access` 执行步骤时，新来一张无关常规业务单** | Phase B 自动派活（非用户显式点名）优先避开处于临时 `danger-full-access` 的会话（优先选其他合规同伴，仅剩唯一候选时 `ask` 确认），防止前单刚结 `wakeExecutorQueue` 在 Plan 回调恢复原权限前让无关单静默继承临时提权（详见 [案例 11](11-plan-session-ops-and-temp-permissions.md)） |
