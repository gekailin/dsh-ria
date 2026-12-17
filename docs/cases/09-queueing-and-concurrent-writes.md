# 案例 09：同 Executor 排队与同项目并发写协作

> **典型用户原话**：
> - **同 Executor 排队**（阿程正忙于 `T-101` 时）：「再让阿程做一下工单按时间范围筛选」「顺便也让阿程补个导出 CSV 的字段配置」
> - **排队期间临时改派 / 取消 / 改需求**：「算了，时间范围筛选不等阿程了，改派给阿文做吧」 / 「CSV 字段配置那单先取消」
> - **同项目不同执行者并行写（可区分模块）**（阿程正改 `src/api/export.ts` 时）：「让阿文把 `docs/openapi.yaml` 的导出接口文档也同步补一下」
> - **同项目不同执行者明显撞车**（阿程正重构数据库迁移与 `schema.sql` 时）：「再开个新会话把 `schema.sql` 里的索引也一起改了」
>
> **状态**：已对齐定稿（已统一回写至 [architecture.md](../architecture.md)）
> **涉及要点**：彻底取消 `dependsOn` 的 `scheduleOnly` 隐藏排队边，改为 **SQLite `tickets` 表原生同执行者排队**（`status='open' AND executor_id=E ORDER BY created_at ASC`）；物理在途**每执行者至多 1 张活跃 Ria 单**（DSH 与 ACP 100% 对称、绝不与 `steer` 串台、人类手发非建单回合不阻断派发）；前单异常离场（`failed / cancelled / blocked`）时防脏现场自动将同执行者已排队 `open` 单转 `blocked(executor_interrupted)`；以及**轻量双层同项目并发写协作**（复用既有 Phase A / Phase B LLM 顺带识别明显撞车主动 `ask`、零额外复杂调用，并由 `TaskBrief.concurrentPeers` + 共享仓库 Git 安全礼仪提示词兜底，不做重型目录锁或自动 Worktree）。

---

## 1. 前置现场（Mock 环境）

承接案例 01–08 的现场状态：
- 工作区 `ticket-system`（`canonicalCwd = '/home/dev/proj/ticket-system'`）下共有 3 个已接管（`dispatch`）会话：
  - `sess_cheng`（「阿程」，`tags=['backend','api']`）：**正在执行 `T-101(working, accessMode='write')`**（「实现工单导出接口 `src/api/export.ts`」）；
  - `sess_wen`（「阿文」，`tags=['docs','openapi','backend']`）：空闲；
  - `sess_ce`（「阿测」，`tags=['testing','regression']`）：空闲；
- 另有 ACP 会话 `acp_opencode_1`（`driver='acp'`，`mode='dispatch'`，同在 `ticket-system`）：空闲。

---

## 2. 同 Executor 排队机制（SQLite 原生 FIFO，彻底解耦 `dependsOn`）

### 2.1 为什么彻底放弃 `dependsOn(scheduleOnly)` 与底层 `prompt(mode='queue')` 叠单？

| 方案对比 | 隐藏 `dependsOn(scheduleOnly)`（旧方案） | 底层 `prompt(mode='queue')` 多单叠发 | **SQLite `open + executorId` 原生排队（最终定型）** |
|---|---|---|---|
| **语义纯度** | 污染 `dependsOn`，必须处处过滤 `scheduleOnly` | 绕过 Ticket 状态机 | **`dependsOn` 100% 纯业务依赖**，零特殊标志 |
| **中途改派 / 取消 / 改需求** | 必须断链、重接前后节点的隐藏边，极易出 bug | 已塞进底层收件箱难以撤回与修改 | **直接改 SQLite 一行**：改派换 `executorId` 立刻开跑；取消删一行，后续单自然顶上 |
| **防 `steer` 与下一单串台** | 需额外维护锁序 | 下一单与本单 `steer` 共用收件箱极易合批错乱 | 物理线上每执行者**至多 1 张活跃 Ria 单**，`steer` 永远只属于当前单 |
| **DSH 与 ACP 对称性** | 一致但重 | ACP v1 无收件箱，必须分叉实现 | **100% 对称**（`AcpDriver` 无需任何跨单队列） |
| **执行期上下文新鲜度** | 需靠依赖唤醒 | 派发时就提前冻结了旧上下文 | 排到队头真正开跑那一刻才现采 `followsContext` 与 `concurrentPeers` |

### 2.2 端到端排队、改派与唤醒流程

```text
【时刻 t1】阿程正跑 T-101(working)，用户说：「再让阿程做一下工单按时间范围筛选」
  │
  ├─ [Step 1] Chat 提交 ria_chat_tickets({ create: [{ goal: '工单支持按时间范围筛选', executorHint: '阿程' }] })
  ├─ [Step 2] Resolve（0 库写入）
  │    · Gate + Phase A → existing(ticket-system), accessMode='write'
  │    · Phase B resolveExecutor() 命中 P2（用户指定阿程，即使阿程正忙也不改变决策）→ dispatch(sess_cheng)
  ├─ [Step 3] commitTicketBatch + Ticket 子系统入队
  │    · 落库 T-102(status='open', executorId='sess_cheng', dependsOn=[])
  │    · withTicketLock(T-102) → withExecutorLock(sess_cheng)：
  │        检查 sess_cheng 活跃槽：已有活跃单 T-101(working)！
  │        → **不调用 driver.dispatch**，保持 T-102 为 status='open', executorId='sess_cheng'（记入队列位置 #1）
  └─ [Step 4] Chat 秒级回复：
       · 「已建单 T-102（「工单按时间范围筛选」），当前排在阿程的 T-101 后面（第 1 位），等 T-101 验收完成后自动开跑；随时可以改派、修改内容或取消。」

【时刻 t2】用户又说：「顺便也让阿程补个导出 CSV 的字段配置」
  · 同理落库 T-103(status='open', executorId='sess_cheng', createdAt > T-102.createdAt)（队列位置 #2）

【时刻 t3】用户临时改主意：「时间范围筛选不等阿程了，改派给阿文做吧」
  · Chat 调 ria_chat_tickets({ actions: [{ action: 'update', ticketId: 'T-102', patch: { executorHint: '阿文' } }] })
  · Resolve 确认阿文（sess_wen）同工作区且为 dispatch、与 T-101 写范围无明显冲突（见 §3）→ approve
  · Runtime 同步更新 T-102.executorId = 'sess_wen'：
      - **无需修复任何依赖链**，T-103 自动成为阿程队头（#1）；
      - 检查阿文活跃槽空闲 → **T-102 立刻组装 TaskBrief（注入 T-101 作为 concurrentPeers）并派发到阿文开始并行执行！**

【时刻 t4】阿程的 T-101 正常跑完，TurnVerdict 判 done
  · 事务提交 T-101 = done 后，Runtime 自动触发：
      1. wakeDependents('T-101')（唤醒显式业务依赖 T-101 的下游单）；
      2. wakeExecutorQueue('sess_cheng')：
         SQL 查询：`SELECT * FROM tickets WHERE status='open' AND executor_id='sess_cheng' ORDER BY created_at ASC`
         过滤掉尚有未 `done` 业务 `dependsOn` 的单 → 取出队头 T-103；
      3. 现采最新上下文与 `concurrentPeers`（此时若阿文的 T-102 仍在跑，会注入 T-102），
         `driver.dispatch` 成功后同事务置 T-103 = dispatched（如有 Follow 同步生效）！
```

### 2.3 前单非正常离场时的防脏现场保护（`executor_interrupted`）

若阿程的 `T-101` 在 **`working`** 阶段并非正常 `done`，而是落入 **`failed`**、**`cancelled`** 或 **`blocked`**（如用户直接在原生 UI 点了中止 `turn_aborted`、阿程反问卡住、或环境异常）：
- 此时阿程的对话上下文与仓库工作区可能停在半成品或用户正准备亲自接手的现场；
- **绝不静默把排队的 `T-103` 冲进阿程打断用户或顶着半成品硬跑**；
- Runtime 不触发 `wakeExecutorQueue('sess_cheng')`，而是将当前排在 `sess_cheng` 名下、业务依赖已满足的 `open` 排队单（`T-103`）确定性切为 **`blocked(waitingOn='user', blockerReason='executor_interrupted')`**，并在通知中清晰列出：
  - 「阿程的 `T-101` 已中断/失败/卡住，原排在他后面的 `T-103` 已自动暂停以防撞车。请确认：继续让阿程跑 `T-103`、改派给其他人，还是取消？」
- **例外（干净未开跑）**：若 `T-101` 是在 **`dispatched`** 阶段尚未被会话领取就被用户干净取消（原生会话一字未动），则直接安全调用 `wakeExecutorQueue('sess_cheng')` 放行 `T-103`。

### 2.4 人类手发回合 vs Ria 活跃单（统一规则）

- **情况 A：人类在原生会话发了实质任务** → 按案例 02 / 状态机 §5.1 实时建 `origin='observed'` 工单并占住该执行者的活跃槽 → 此时新来的 Ria 工单自动进入 SQLite `open + executorId=E` 排队，等人类这条 `origin='observed'` 单 `done` 后再自动派发，**不打断人类当前任务**；
- **情况 B：人类在原生会话只是发了一条被分类为 `ignore` 的极短闲聊/确认**（无活跃 Ria 单）→ 执行者无活跃 Ria 槽位，Ria 不卡 `idle`，直接通过 `driver.dispatch` 以 `queue` 模式投递上物理线（等当前短回合结束由 DSH 收件箱无缝领取）。

---

## 3. 同项目并发写协作（轻量双层防撞，零重型锁）

不引入目录文件锁，也不擅自替用户建隐蔽 Git Worktree；以**「Phase B 明显撞车确认 + `TaskBrief` 并发礼仪提示」**双层协同把并发写冲突压到最低：

### 3.1 第一层：Phase B 派发前冲突感知（可区分则并行，明显撞车则 `ask`）

当待派工单为 `accessMode = 'write'`，且同 `exact canonicalCwd` 下已存在 ≥1 张其他活跃 `write` 工单（`dispatched / working`）时，**不新增独立重型复核引擎，直接零成本复用既有 LLM 调用**：
- 同步即时单在 **Gate & Phase A**（输入本身就已带上「同 `cwd` 在跑工单摘要」，零额外 LLM 调用）中顺带输出 `concurrentWriteConflict?: { peerTicketId, reason } | null`；
- 异步唤醒单仅在命中 **P6**（本身已在跑 Phase B LLM）时顺带判断；命中 P1–P5 确定性快路径的异步唤醒单不额外增调 LLM，直接注入 `concurrentPeers` 派发。

按顺带识别结果分类处理：

| 冲突等级 | 典型例子 | Ria 确定性动作 |
|---|---|---|
| **读 + 写并行** | 阿程改 `src/api/export.ts` + 阿测跑只读 code review 或阅读排查 | **直接并行放行**（只读任务永不阻塞，仅在 `TaskBrief.concurrentPeers` 轻提示工作区当前有并行修改） |
| **写 + 写 · 模块可区分** | 阿程改 `src/api/export.ts` + 阿文补 `docs/openapi.yaml` | **允许并行派发**，在 `TaskBrief` 注入 `concurrentPeers` 与共享仓库协作约束 |
| **写 + 写 · 明显同文件/同核心撞车** | 阿程正在改 `schema.sql` 做迁移 + 新单也要改 `schema.sql` 加索引 | **绝不偷偷往 `dependsOn` 塞隐藏边**：<br>- 同步即时单：Resolve 阶段返回 `reject(code='need_user_confirm')` 问用户「① 等阿程做完（建显式 `dependsOn` 或也排给阿程）；② 仍并行开跑；③ 暂缓」；<br>- 异步唤醒单：转 `blocked(waitingOn='user', reason='concurrent_write_conflict')` 通知 Chat 由用户拍板 |

### 3.2 第二层：`TaskBrief` 并发协作提示 + 共享仓库 Git 安全礼仪

1. **常规共享工作区礼仪（零打扰，免中途 `steer`）**：
   - 凡目标工作区存在 ≥2 个已纳管会话（或当前存在活跃同伴单），所有 `write` 工单的 `TaskBrief` 在派发时即附带 1 段简明共享工作区约束（**绝不对已在跑的 `T-101` 贸然发系统 `steer` 打扰其思路**）：
     - 尽量收敛改动范围，仅修改本工单明确需要触及的文件；
     - **严禁**对非本单引起的未暂存改动执行 `git checkout -- .`、`git reset --hard`、`git clean -fd` 或随意切换 Git 分支；
     - 切勿回退或覆写其他 Agent 的并行改动；如遇到直接文件编辑冲突、锁文件/测试相互干扰，立即停下并清晰汇报冲突点，由 Ria 协同处理。
2. **动态 `concurrentPeers` 名单**：
   - 派发新单时快照当前同 `exact canonicalCwd` 下全部其他活跃工单（`[{ ticketId, executorTitle, accessMode, goal }]`）注入 `TaskBrief.concurrentPeers`，让新上场的执行者清楚“仓库里现在还有谁在改什么”。

---

## 4. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. 同一执行者连续排了 3 张单 `T2 / T3 / T4`，用户要求「先做 T4 再做 T2」** | 无隐藏链表可拆：通过 `ria_chat_tickets(actions: [update])` 为 `T2` 补充显式 `dependsHint: ['T4']`（或取消重排），调度器严格按「依赖满足 + `createdAt ASC`」执行 |
| **2. 排队中的 `T-103` 既有 `executorId='sess_cheng'`，又有未完成的业务 `dependsOn=['T-99']`** | `T-101` 完成后 `wakeExecutorQueue('sess_cheng')` 会跳过业务 `dependsOn` 尚未全 `done` 的 `T-103`，不越过业务依赖；待 `T-99` `done` 时由 `wakeDependents('T-99')` 唤醒（此时若阿程空闲则直派，忙则继续排） |
| **3. 排队期间阿程被降级为 `observe` 或被 `unfollow`（衔接案例 06）** | 同步事务将 `sess_cheng` 名下所有 `open` 排队单清空 `executorId=null` 并转 `blocked(waitingOn='user', reason='executor_mode_changed' \| 'executor_unfollowed')` |
| **4. 排队期间用户直接取消 `T-101(working)` vs 取消 `T-101(dispatched)`** | `working` 期取消 → `T-103` 转 `blocked(executor_interrupted)` 防撞脏现场；`dispatched` 期未领取即撤回 → 直接 `wakeExecutorQueue` 安全放行 `T-103` |
| **5. `T-101` 完结瞬间 `dsh web` 重启，来不及触发 `wakeExecutorQueue`** | 启动期 `reconcileOnBoot` 回放补结 `T-101 → done` 后，对全部 `open` 单执行一次性唤醒扫描，自动将就绪队头 `T-103` 派发上机 |
| **6. 并发写时，两张原本模块不重叠的工单中途意外改到了同一个公共文件（如 `package.json` / `index.ts`）** | 执行者遵循 `TaskBrief` 礼仪停下回报冲突 → `TurnVerdict` 判 `blocked(waitingOn='user')` 并附上冲突详情，绝不强行 `git reset --hard` 毁掉同伴产出 |
| **7. 外部 ACP 执行者（`driver='acp'`）正忙时再派新单** | 与 DSH 100% 走完全相同的 SQLite `open + executorId` 排队与 `wakeExecutorQueue` 唤醒，无任何驱动层特判 |
| **8. 用户显式说「不管撞不撞车，就让阿文和阿程同时改」** | 用户在 `need_user_confirm` 后明确确认并行（或原话显式要求强行并行）→ Gate 放行，仍完整注入 `concurrentPeers` 与 Git 安全礼仪提示 |

---

## 5. 待后续统一回写 `docs/architecture.md` 的增量变更备忘

1. **全面替换 §4.3「同 Executor 排队」**：移除原 `dependsOn(scheduleOnly: true)` 链式排队方案，改为 **SQLite `tickets` 表原生排队（`status='open' AND executor_id=E ORDER BY created_at ASC`）** + `wakeExecutorQueue(E)`；物理在途每执行者至多 1 张活跃 Ria 单（DSH/ACP 对称、不与 `steer` 串台、人类 `origin='observed'` 任务自然占位防打扰）；前单在 `working` 期非 `done` 离场时自动将已排队 `open` 单转 `blocked(waitingOn='user', reason='executor_interrupted')` 防脏现场。
2. **全面精简 §4.4「同项目并发写协作」**：移除 `writeScope` glob 自动 `queue_on_ticket` 隐藏边；收敛为「Phase B 明显撞车主动 `ask`（同步单 `reject(need_user_confirm)` / 异步单 `blocked(concurrent_write_conflict)`）+ 所有共享工作区 `write` 单默认注入 Git 安全礼仪与动态 `TaskBrief.concurrentPeers`（绝不向已在跑的同伴单发系统 `steer` 打扰）」。
3. **同步微调 `docs/ticket-executor-state-machine.md` 表格措辞**：将 §6 表格第 184 行“中止瞬间同执行者排队单停在 `open`”与 §2.2 第 56 行统一为「前单在 `working` 期落 `failed / cancelled / blocked`（含 `turn_aborted`），已排在同执行者名下的就绪 `open` 单统一转 `blocked(waitingOn='user', reason='executor_interrupted')`」。
