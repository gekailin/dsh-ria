# 案例 03：串行依赖 + 执行期 Follow + 仅末端待阅

> **主案例原话**：「先做接口鉴权重构，测试通过后接着做限流中间件，最后让阿测跑一遍回归测试」
> **扩展拓扑原话**：
> - **分叉与汇合**：「先重构鉴权模块，完成后同时让阿程补限流中间件、让阿文更新 OpenAPI 文档，等两边都改完后再让阿测跑全量回归」
> - **跨 Topic 纯调度错峰**：「等刚才工单导出（T-101）做完后，另外帮我把定时脚本的日志格式改成 JSON」
>
> **状态**：已对齐定稿（待全部案例定稿后统一回写 [architecture.md](../architecture.md)）
> **涉及要点**：双桶合并工具 **`ria_chat_tickets({ create?, actions?, chatContext? })`**（单次原子支持建单 DAG 与既有单 `update / steer / cancel / reopen / mark_reviewed`，`actions` 可通过 `tempId` 直接引用本批新建单）、`dependsOn` 100% 纯业务依赖（同执行者排队走 SQLite `open + executorId` 按 `createdAt` 排队不污染 `dependsOn`）、单字段 `follows + followAppliedAt`、Resolve 阶段零写库（首层跑 `resolveExecutor` 预判 + 下游做静态硬预检 + 联合 DAG 检环）、统一 `commitTicketBatch` 原子落库（Topic 标题顺带产出、零额外重算 LLM）、`wakeDependents` + `wakeExecutorQueue` 事件驱动零定时器接力、**「先 `driver.dispatch` 投递成功 → 同事务提交 `dispatched` + `followAppliedAt = now`」**（杜绝投递失败误伤上游已阅或误杀老单）、每张工单统一走标准结算通知、跨执行者接棒的 `followsContext` 现采（直接上游详摘 + 同 Topic 近期祖先简摘）、分叉/汇合下的**仅末端待阅**数学不变量、**上游进入 `failed / cancelled` 时直接 `open` 下游自动转 `blocked(waitingOn='user')` 等用户决策（不做自动重挂）**、以及 `reconcileOnBoot` 一次性补唤醒/补阻塞。

---

## 1. 前置现场（Mock 环境）

承接案例 01 与案例 02 后的现场状态：

| 工作区 | `canonicalCwd` | `profileStatus` | 已登记会话（`exact` cwd） |
|---|---|---|---|
| `ticket-system` | `/home/dev/proj/ticket-system` | `ready` | `sess_cheng`（「阿程」，`dispatch`，空闲，`tags=['backend','api','state-machine','export']`）<br>`sess_wen`（「阿文」，`dispatch`，空闲，`tags=['docs','openapi']`）<br>`sess_ce`（「阿测」，`dispatch`，空闲，`tags=['testing','regression']`） |
| `memory-manager` | `/home/dev/proj/memory-manager` | `ready` | `sess_mem1`（「向量索引优化」，`dispatch`，空闲，`tags=['vector','indexing','storage']`） |
| `sandbox-test` | `/home/dev/proj/sandbox-test` | `ready` | `sess_tmp`（「临时压测」，`observe`，空闲，`tags=['benchmark']`） |

另外假设：
- 历史已完成工单：`T-101`（`TP-01`「工单导出功能」，`done`，`reviewedAt=null`，位于 `ticket-system`）；
- 本案例主流程用户在 Chat 近期上下文或原话中已明确针对 `ticket-system` 项目（若原话未提项目名且当前有多个业务工作区难以唯一判定，则按案例 02 规则由 Resolve 阶段直接 `reject(code='need_user_confirm')`）。

---

## 2. Chat 工具契约：统一双桶工具 `ria_chat_tickets`

将建单与既有工单变更合并为单一双桶工具 **`ria_chat_tickets({ create?, actions?, chatContext? })`**（替代原先分离的 `ria_chat_request` 与 `ria_chat_ticket_action`），全面采用纯声明式 Hint（与 `ria_chat_scope` 对称）：

```ts
ria_chat_tickets({
  create?: Array<{
    tempId?: string             // 供同批 create 与 actions 互相引用（如 t1, t2）
    goal: string                // 忠实用户原话的任务目标
    acceptance?: string         // 合理且不越界的验收标准
    workspaceHint?: string      // 工作区名 / 路径 / 新建或临时意向
    executorHint?: string       // 执行者名 / 新建 / 模型 / 归档意向
    dependsHint?: string[]      // 纯调度等待线索（同批 tempId / 已知 ticketId / 自然语言描述）
    followsHint?: string[]      // 语义接棒线索（同批 tempId / 已知 ticketId / 任务或主题描述）
    attachments?: Array<{ path: string; mime: string; name?: string }>
  }>,
  actions?: Array<{
    action: 'update' | 'steer' | 'cancel' | 'reopen' | 'mark_reviewed'
    ticketId: string            // 已知 ticketId 或声明式任务指代，由 Resolve 预解析核验
    message?: string            // 仅 action='steer'（适用于 dispatched / working 的方向补充或上下文提示）
    reason?: string             // cancel 理由 / reopen 或 blocked 恢复时的补充说明（注入 TaskBrief）
    patch?: {                   // 仅 action='update'（适用于 open / blocked）
      goal?: string
      acceptance?: string
      executorHint?: string
      dependsHint?: string[]    // 可直接引用本批 create[].tempId；传 [] 表示解除全部依赖
      followsHint?: string[]    // 可直接引用本批 create[].tempId
    }
  }>,
  chatContext?: string          // 统一可选自然语言背景线索（≤300 字）
})
```

- **为何双桶合并**：现实里的计划调整（如「取消 `T-202`、新建审计单 `t_audit`、把 `T-203` 改挂到 `t_audit`」或「`T-201` 失败后换方案建 `t_new` 并显式把 `T-202` 改挂到 `t_new`」）天然是 `create + actions` 原子组合；合并后 **1 次工具调用 + 1 次 Gate + 单事务 `commitTicketBatch` 落库**，既支持 `actions` 直接引用 `create[].tempId`，又避免拆成两步时先 `cancel(T-202)` 误推 `T-203` 转 `blocked` 或半截失败留脏单。
- **权限约束**：`update` 仅适用于 `open / blocked`；`steer` 仅适用于 `dispatched / working`；`done` 严格不可变，仅支持 `mark_reviewed`；只传 `actions` 时跳过 Phase A/B 仅走轻量 Gate。

```ts
// 主案例 Chat 一步提交的声明式提案（不先调 ria_chat_query）：
ria_chat_tickets({
  create: [
    {
      tempId: 't1',
      goal: '重构 ticket-system 的接口鉴权模块，并确保相关测试通过',
      acceptance: '鉴权逻辑完成重构且 npm run typecheck 与测试全部通过',
      workspaceHint: 'ticket-system',
    },
    {
      tempId: 't2',
      goal: '在鉴权重构完成后实现限流中间件',
      workspaceHint: 'ticket-system',
      dependsHint: ['t1'],
      followsHint: ['t1'],
    },
    {
      tempId: 't3',
      goal: '对鉴权重构与限流中间件改动跑一遍回归测试',
      workspaceHint: 'ticket-system',
      executorHint: '阿测',
      dependsHint: ['t2'],
      followsHint: ['t2'],
    },
  ],
})
```

---

## 3. 主案例端到端完整流程（线性串行链 `T-201 → T-202 → T-203`）

```text
用户发话：「先做接口鉴权重构，测试通过后接着做限流中间件，最后让阿测跑一遍回归测试」
  │
  ├─ [Step 1] Chat 层内存热更新 + 一步提交多单 DAG 提案
  │    · RecentUserBuffer 记录该条原话
  │    · Chat 一次调用 ria_chat_tickets({ create: [t1, t2, t3] })
  │
  ├─ [Step 2] Resolve 阶段（全程对数据库 0 写入、对硬盘 0 副作用）
  │    · 硬规则预解析：
  │        - 校验 tempId 唯一性与引用存在性；对 create + actions 联合做纯规则 DAG 检环
  │          （有环或非法引用 → reject(code='invalid_intent') 让 Chat 修正重调）
  │        - 对全部 3 单做静态硬预检：
  │            · t1/t2/t3 均指向 ticket-system（exact cwd 命中，调 syncWorkspaceProfile → ready）
  │            · t3 的 executorHint='阿测' 提前校验 → 唯一命中 sess_ce (mode='dispatch', cwd 一致)
  │              （若写错名/重名/observe/跨仓 → 此刻立刻整批 reject(code='need_user_confirm')，
  │               绝不等 t1、t2 跑完才在 t3 暴露低级错误！）
  │    · Gate & Phase A 单次合并结构化 LLM 裁决：
  │        - Gate 核验：3 段拆解忠实原话顺序与「测试通过后」门禁，未擅自加码
  │        - Phase A 为每单判定：
  │            · t1: workspace=ticket-system, accessMode='write',
  │                  dependsOn=[], follows=[], topic={ mode:'create', title:'接口鉴权重构、限流中间件与回归测试' }
  │            · t2: workspace=ticket-system, accessMode='write',
  │                  dependsOn=['t1'], follows=['t1'], topic={ mode:'same_as', ref:'t1' }
  │            · t3: workspace=ticket-system, accessMode='read'（只跑回归测试/核验，若原话含修 bug 则 write）,
  │                  dependsOn=['t2'], follows=['t2'], topic={ mode:'same_as', ref:'t2' }
  │    · 首层就绪单 Phase B 预判（仅对无未完 dependsOn 的 t1 跑 resolveExecutor；t2/t3 留待唤醒时选人）：
  │        - t1 在 ticket-system 有 3 个 dispatch 候选 → P6 选出 sess_cheng（阿程）
  │        （若 t1 的 Phase B 返回 ask → 整批 reject(code='need_user_confirm')，零脏单）
  │    · 全部明确 → Gate 返回 approve(resolvedBatchPlan)
  │
  ├─ [Step 3] Batch 同步原子落库（storage.commitTicketBatch）+ 仅派发首单 T-201
  │    · 预分配 ticketId：t1→T-201, t2→T-202, t3→T-203；topicId：TP-02
  │    · 替换 tempId 引用，并在单次同步 SQLite 事务内原子写入：
  │        - Topic TP-02（title='接口鉴权重构、限流中间件与回归测试'）
  │        - T-201: status='open', topicId='TP-02', dependsOn=[],        follows=[],        followAppliedAt=null
  │        - T-202: status='open', topicId='TP-02', dependsOn=['T-201'], follows=['T-201'], followAppliedAt=null
  │        - T-203: status='open', topicId='TP-02', dependsOn=['T-202'], follows=['T-202'], followAppliedAt=null
  │    · 立即派发首单 T-201 给阿程（sess_cheng）：
  │        - T-201: open → dispatched → (单调匹配 M_d) → working
  │        - T-202 / T-203 稳态留在 open（不占 Executor、不触发 Follow、不标已阅）
  │    · Chat 秒级回复阶段一回执：
  │        「已建串行任务链（主题 TP-02）：T-201 接口鉴权重构 → T-202 限流中间件 → T-203 阿测回归测试。
  │          已先派发 T-201 给阿程，测试通过后会自动接力推进后续步骤。」
  │
  ├─ [Step 4] T-201 完成 → 自动唤醒 T-202 → 执行期原子 Follow（T-201 自动已阅）
  │    · sess_cheng 收到 turn_end → executorLock 内冻结快照并立即释放活跃槽 → 锁外 TurnVerdict 判 done
  │    · withTicketLock(T-201) 同步事务落库：T-201 → done, resolution, reviewedAt=null
  │    · 按标准工单流程出站汇报 T-201 结算结果给 Chat
  │    · 事务提交后立即触发 wakeDependents('T-201')（零定时器）：
  │        1. 命中 T-202（dependsOn=['T-201'] 已全部 done）
  │        2. 锁外执行 Phase B resolveExecutor(T-202, freshSnapshot)：
  │           输入含 follows=['T-201'] 的原执行者 sess_cheng（上下文延续优势）→ 选定 sess_cheng
  │        3. 锁外现采 followsContext（读取 T-201 最新 resolution.summary；同会话接棒精简注入），组装 TaskBrief
  │        4. 进入 withTicketLock(T-202) → withExecutorLock(sess_cheng)（零 LLM 毫秒锁）：
  │           · 复核 T-202 仍为 open、dependsOn 全 done、sess_cheng 无活跃 Ria 单
  │             （若此刻 sess_cheng 已被其他 Ria 单占着 → 记 T-202.executorId=sess_cheng 留 open 按 createdAt 排队，不碰 dependsOn，不触发 Follow！）
  │           · 先调 driver.dispatch(sess_cheng, brief)（queue 投递）：
  │             - 若投递失败 → 瞬态重试 ≤1 或 open→failed，T-201 保持未阅、0 污染
  │             - 若投递成功 → 同一次同步 RiaStorage.transaction() 原子提交：
  │                 · T-202: open → dispatched（写 dispatchMessageId、followAppliedAt=now 冻结 follows=['T-201']）
  │                 · T-201: reviewedAt=now, reviewedBy='auto_thread'（过程节点自动已阅！）
  │        5. 释放双锁，按标准工单流程出站通知 Chat 已接力派发 T-202 给阿程
  │
  ├─ [Step 5] T-202 完成 → 自动唤醒 T-203（跨执行者接棒给阿测，T-202 自动已阅）
  │    · T-202 经 TurnVerdict 判 done 落库、按标准工单流程汇报 Chat → 立即触发 wakeDependents('T-202') → 命中 T-203
  │    · 锁外 Phase B resolveExecutor(T-203, freshSnapshot) → 零 LLM 命中 P2（显式指定阿测 sess_ce）
  │    · 锁外现采 followsContext（跨执行者接棒：附 T-202 详摘 + 同 Topic 近期祖先 T-201 简摘，
  │      确保阿测完整知晓鉴权重构 + 限流中间件两处改动范围与测试命令）
  │    · withTicketLock(T-203) → withExecutorLock(sess_ce) → driver.dispatch 成功 → 单事务原子提交：
  │        - T-203: open → dispatched, followAppliedAt=now
  │        - T-202: reviewedAt=now, reviewedBy='auto_thread'
  │    · 按标准工单流程出站通知 Chat 已接力派发 T-203 给阿测
  │
  └─ [Step 6] T-203 完成（全链唯一末端叶节点保持待阅）
       · T-203 经 TurnVerdict 判 done 落库：reviewedAt=null（无下游接棒 → 待阅！）
       · wakeDependents('T-203') 无下游 → 全链闭环
       · 看板状态：TP-02 中 T-201 / T-202 均已自动已阅并紧凑折叠，仅末端 T-203 展开高亮待阅
       · Chat 向用户发送完整交付总汇报（串联鉴权重构、限流中间件产出与阿测全量回归结果）
```

---

## 4. 核心机制详细设计

### 4.1 Resolve 阶段的多单预检策略（首层选人 + 下游静态硬检 + 零写库）

多单 DAG 一次性提交时，将检查分为两层，既避免「等上游跑完半小时才发现下游低级错误」，又不把下游运行时选人提前焊死：

| 检查项 | 首层就绪单（无未完 `dependsOn`） | 下游等待单（有未完 `dependsOn`） | 失败返回 |
|---|---|---|---|
| `tempId` 引用完整性 & DAG 检环（`dependsOn` / `follows`） | 必检 | 必检 | `reject(code='invalid_intent')`（Chat 修正重调） |
| Gate 原话忠实度 & Phase A `workspace / accessMode / topic` | 必检 | 必检 | `invalid_intent` 或 `need_user_confirm` |
| `executorHint` 合法性（查名/重名/`mode='dispatch'`/`exact cwd` 一致/规则校验） | 必检 | **必检（静态预检，不锁死多候选）** | `reject(code='need_user_confirm', candidates)` |
| Phase B 运行时多候选选人（P6 LLM） | **同步跑**（遇 `ask` 直接整批 `reject`，零脏单） | **延后至唤醒期**（上游跑完后基于最新 `tags / idle / 同仓在跑单` 现场决策；若届时 `ask` 则该单转 `blocked(user, 'choose_executor')`） | 首层 `reject`；下游异步 `blocked` |

### 4.2 先投递成功，再原子提交 `dispatched` + 执行期 Follow（核心事务顺序）

为了同时保证**双锁内零 LLM / 零长 IO**、**投递失败零污染上游**、以及**无早到事件竞态**，所有工单派发统一遵守以下 4 步：

1. **锁外预采上下文**：读取 `follows` 目标的最新 `resolution`（及需要时的 `driver.readTranscript()` 裁剪末轮回复），拼好 `TaskBrief`。
2. **获取毫秒级单向双锁**：`withTicketLock(T_new)` → `withExecutorLock(E)`。
3. **锁内复核 + 投递**：
   - 复核 `T_new.status === 'open'` 且全部 `dependsOn` 已 `done`；
   - 若 `E` 上已有活跃 Ria 单（`dispatched / working`）→ 记 `T_new.executorId = E` 稳态留 `open`（按 `createdAt` 自然 FIFO 排队，**绝不写入 `dependsOn`**，**0 副作用，不触发 Follow**）；
   - 若 `E` 无活跃 Ria 单 → 分配唯一 `dispatchMessageId`（一并写入 `TaskBrief` 元数据，便于极端断电重启时无损认领）并调用 `driver.dispatch(E, brief)`（`queue` 模式）：
     - **投递失败**：按状态机规则瞬态重试 ≤1 次或直接落 `T_new: open → failed`；**所有上游单状态与 `reviewedAt` 原封不动**。
4. **投递成功后单次同步事务原子提交**：
   - 在仍持有双锁期间，于单个 `RiaStorage.transaction()` 中一次性提交：
     - `T_new`：`open → dispatched`，写入 `executorId / dispatchMessageId / attemptNo / pendingMessageIds=[M_d]`，并置 **`followAppliedAt = now`**（冻结 `follows` 生效）；
     - `T_new.follows` 中的全部上游（无论 `done / failed / cancelled / blocked`）：设 `reviewedAt = now, reviewedBy = 'auto_thread'`；
     - 若某上游处于 `blocked`（见案例 04）：同事务收口为 `cancelled(superseded_by_follow)` 并清理遗留审批；
   - 释放双锁后，`onExecutorEvent` 才可获取 `executorLock(E)` 消费 `claimed(M_d)` 推进 `dispatched → working`，彻底消除早到事件竞态。

### 4.3 `followsContext` 现采规则（同会话精简 vs 跨会话补足祖先）

保持 `follows` 拓扑本身简洁（如线性链 `T-201 → T-202 → T-203`，不必把 `T-201` 强行重复塞进 `T-203.follows`），同时确保跨执行者接棒不丢上游背景：

| 接棒情形 | 注入 `TaskBrief.followsContext` 的内容 |
|---|---|
| **直接上游与当前为同一 Executor**（如 `T-201 阿程 → T-202 阿程`） | 仅注入直接上游 `follows` 的精简结论（`ticketId / status / goal / summary`），复用会话原有完整上下文，不赘述 |
| **跨 Executor 接棒**（如 `T-202 阿程 → T-203 阿测`） | ① 直接上游 `follows` 的详细交付结论（`ticketId / status / goal / executorTitle / resolution.summary`；上游为 `blocked` 或摘要不充分时附 `readTranscript` 裁剪末轮回复）；<br>② **自动附带同 Topic 近期祖先摘要**（沿 `follows` 最多溯源 `K = 3` 跳，每跳 1~2 句 `ticketId + goal + summary`），确保接棒者看到完整改动脉络 |
| **多上游汇合（Join）**（如 `{T2a, T2b} → T3`） | 按 `follows` 列表逐条现采全部上游的结论，各自标明所属执行者与改动范围 |

### 4.4 三种拓扑对照：线性 / 分叉汇合 / 跨 Topic 纯 `dependsOn`

| 拓扑模式 | 数据字段关系 | 唤醒与 Follow 行为 | Topic 归属与待阅状态 |
|---|---|---|---|
| **线性串行**（主案例）<br>`T-201 → T-202 → T-203` | `T-202`: `dependsOn=[T-201]`, `follows=[T-201]`<br>`T-203`: `dependsOn=[T-202]`, `follows=[T-202]` | 前单 `done` 立即唤醒后单；后单投递成功同事务置 `followAppliedAt=now` 并标前单已阅 | 同属 `TP-02`；最终仅末端 `T-203` 待阅 |
| **分叉与汇合**<br>`T1 → {T2a, T2b} → T3` | `T2a / T2b`: `dependsOn=[T1]`, `follows=[T1]`<br>`T3`: `dependsOn=[T2a, T2b]`, `follows=[T2a, T2b]` | `T1 done` 同时唤醒 `T2a`（阿程）与 `T2b`（阿文，并行派发并注 `concurrentPeers`）；`T2a` 与 `T2b` **全部 `done`** 后唤醒 `T3`（阿测），`T3` 派发时同时采纳两边结论并将 `T2a`、`T2b` 一并标已阅 | 若无 `T3`：`T2a`、`T2b` **各自独立待阅**，在 `T2a` 上开 Follow 绝不误伤 `T2b`；有 `T3` 且开跑后仅 `T3` 待阅 |
| **跨 Topic 纯调度错峰**<br>`T-101 ⋯(dep)⋯▶ T-301` | `T-301`: `dependsOn=[T-101]`, `follows=[]` | `T-101 done` 唤醒 `T-301` 开跑；因 `follows` 为空，**不执行** Follow、不采 `T-101` 上下文 | `T-301` 确定性新开 `TP-03`；**`T-101` 保持原待阅状态不受影响** |

### 4.5 「仅末端待阅」精确不变量与看板 Thread 视图

- **待阅判定函数（纯只读投影，零冗余状态列）**：
  ```ts
  needsReview(T) =
    (T.status === 'done' || T.status === 'failed' || T.status === 'blocked')
    && T.reviewedAt === null
    && !existsTicket(X => X.followAppliedAt !== null && X.follows.includes(T.ticketId))
  ```
- **已阅写入源（共 3 处）**：
  1. 执行期原子 Follow 接棒 → `reviewedAt = now, reviewedBy = 'auto_thread'`；
  2. 用户手动点已阅或 Chat 调 `mark_reviewed` → `reviewedAt = now, reviewedBy = 'user'`；
  3. 用户显式取消工单（`cancel`）→ 同步置 `reviewedAt = now, reviewedBy = 'user'`（避免用户亲手取消的单挂待阅红点）。
- **看板 Topic Thread 呈现**：
  - 实线边由已生效 **`follows`**（`followAppliedAt != null`）绘制；尚未开跑的 `open` 单（`followAppliedAt === null`）以虚线预览挂在预期上游下方，并展示 `dependsOn` 等待状态胶囊；直接上游失败/取消时该单已直接呈现为 `blocked` 卡点，无需额外告警概念；
  - 已阅过程节点默认单行紧凑折叠（可点击展开），在跑 / 阻塞 / 末端待阅节点展开完整目标、结论与交互区；
  - 跨 Topic 的 `follows` 在子节点顶部展示可点击芯片 `↳ 承接自 [旧Topic / T-xxx]`，保持各 Topic 独立清爽。

### 4.6 上游失败/取消时的下游阻塞与恢复（按 `dependsOn` 标准、不做自动重挂、零定时器）

假设主案例中 `T-201` 最终落入 **`blocked`**、**`failed`** 或 **`cancelled`**：

1. **上游为非终态 `blocked`（如反问用户 / 中止）**：下游 `T-202 / T-203` 稳态留在 **`open`**（等上游解卡达成 `done` 后自然唤醒）。
2. **上游进入非 `done` 终态（`failed` 或 `cancelled`，含 `superseded_by_follow`）**：
   - 同步推进其**直接** `open` 下游 `T-202` 自动转入 **`blocked(waitingOn='user', blockerReason='dependency_failed' | 'dependency_cancelled')`**，并按标准工单流程通知 Chat 等用户决策；
   - **不级联轰炸**：更后方的间接下游 `T-203`（仅依赖 `T-202`）继续留在 **`open`**（因 `T-202` 为非终态 `blocked`），避免长链一次炸出多个待阅红点；
   - **绝不做自动重挂**：即便用户对 `T-201` 另开 Follow 新单 `T-201b`，系统仍严格按 `dependsOn` 标准执行，**不自动改写 `T-202.dependsOn`**；`T-202` 留在 `blocked` 等用户明确决定。
3. **三条清晰恢复路径（全由用户意图标定）**：
   - **路径 A（恢复原单 `T-201`）**：用户显式 `reopen(T-201)`（或直连会话修复跑通经事后归因 `failed → done`）→ 当 `T-201` 脱离 `failed / cancelled` 时，因它而 `blocked(dependency_failed/cancelled)` 的 `T-202` 若已无其他失败/取消依赖，自动退回 **`open`**（若此时依赖全 `done` 则顺势唤醒）；
   - **路径 B（开 Follow 新单 `T-201b` + 显式重挂）**：若用户明说「换 JWT 重做鉴权，做好了接着跑限流」→ Chat 一次调 `ria_chat_tickets({ create: [t_new], actions: [{ action: 'update', ticketId: 'T-202', patch: { dependsHint: ['t_new'], followsHint: ['t_new'] } }] })`，在单事务内原子建单并把 `T-202` 改挂到 `T-201b` 回到 `open`；若用户只提建 `T-201b` 未提 `T-202`，则保持 `T-202` 为 `blocked` 等用户拍板；
   - **路径 C（跳过或取消下游）**：用户发「限流先不做，直接让阿测回归」→ 一次 `ria_chat_tickets({ actions: [cancel(T-202), update(T-203, dependsHint=['T-201'], followsHint=['T-201'])] })` 原子完成（若 `T-201` 已 `done` 立刻唤醒 `T-203`）；或整体放弃则批量 `cancel(T-202, T-203)`。

### 4.7 统一工单通知与重启补唤醒（零特判、零临界窗口）

- **完全统一的标准工单通知**：不单独维护“轻量中继播报”特殊分支；链上每一张工单进入 `done / failed / blocked` 或成功派发后，都按标准工单出站流程汇报给 Chat（保留完整中继播报，由 Chat 自然语言简洁呈现给用户）。
- **启动对账 `reconcileOnBoot` 一次性补对账 `open` 单**：进程重启完成 `dispatched / working` 对账后，额外做一次确定性扫描——对所有 `status === 'open'` 的工单：
  - 存在 `failed / cancelled` 直接依赖 → 补转 `blocked(waitingOn='user', blockerReason='dependency_failed' | 'dependency_cancelled')`；
  - `dependsOn` 全部 `done` → 调用 `wakeReadyTickets()` 一次性补唤醒；
  彻底堵住「上游刚落终态、尚未推进下游进程就重启」的极窄窗口（非定时轮询，仅启动执行一次）。

---

## 5. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. 同批多单存在依赖环**（如 `t1 dependsOn t2`, `t2 dependsOn t1`） | Resolve 阶段纯规则检环直接 `reject(code='invalid_intent')`，Chat 当轮修正重调，零落盘 |
| **2. 下游单 `executorHint` 写错名、重名、属 `observe` 或跨工作区**（如主案例把「阿测」写成「阿策」或「临时压测」） | **在建单 Resolve 阶段提前拦截**，整批 `reject(code='need_user_confirm', candidates)`，绝不等 `t1/t2` 跑完才暴露 |
| **3. 首单 `T-201` 通过测试 `done`，但 `T-202` 异步唤醒 Phase B 时多候选难分高下（输出 `ask`）** | `T-202` 切入 `blocked(waitingOn='user', reason='choose_executor', candidates)` 并通知 Chat；因 `T-202` 尚未进入派发，**不触发执行期 Follow**，`T-201` 暂保持待阅；待用户拍板且 `T-202` 派发成功时 `T-201` 自动标已阅 |
| **4. `T-201` 刚 `done` 唤醒 `T-202`，但目标执行者 `阿程` 恰好在间隙被另一张 Ria 工单占了活跃槽** | `withTicketLock(T-202) → withExecutorLock(sess_cheng)` 内记 `T-202.executorId = sess_cheng` 稳态留 `open`（按 `createdAt` 排队，**不写入 `dependsOn`**，**不触发执行期 Follow**）；待插队单 `done` 后由 `wakeExecutorQueue(sess_cheng)` 唤醒并现采上下文派发（且用户随时可改派给其他人零残留） |
| **5. `T-202` 唤醒后调用 `driver.dispatch()` 同步硬拒失败** | `T-202` 按状态机 `open → failed`；因遵循「先投递成功再提交 Follow 事务」，**`T-201` 仍保持 `reviewedAt=null`（未误标已阅）**，若前置是 `blocked` 也不会被误收口；同时 `T-202` 的直接下游 `T-203` 自动转 `blocked(dependency_failed)` |
| **6. `T-201` 业务验收失败（测试没过）vs 被用户中止（`aborted`）** | · 若 `T-201` 落 **`failed`**：直接下游 `T-202` **自动转 `blocked(waitingOn='user', reason='dependency_failed')`** 等用户决策（间接下游 `T-203` 留 `open` 不刷屏）；若用户后续 `reopen(T-201)` 或事后归因跑通 `done`，`T-202` 自动退回 `open` 并按链唤醒；<br>· 若 `T-201` 仅落 **`blocked(turn_aborted)`**：`T-202 / T-203` 留在 `open` 等待上游解卡 |
| **7. `T-201` 失败/卡住后，用户另开 Follow 新单 `T-201b` 换方案重做** | **不做自动重挂**（按 `dependsOn` 标准来）：若用户明说“做好后接着跑后面的限流”，经单次 `ria_chat_tickets({ create: [t_new], actions: [update(T-202, dependsHint=['t_new'])] })` 原子改挂；否则 `T-202` 保持 `blocked(dependency_failed/cancelled)` 等用户决策 |
| **8. `T-201` 执行中，用户要求取消中间节点 `T-202`、替换新单或跳节点** | 经单次 `ria_chat_tickets({ create?, actions })` 原子落盘（如同时 `cancel(T-202)` + `update(T-203, dependsHint=['T-201'])` 或挂新 `tempId`），不会误触发 `T-203` 瞬态 `blocked` |
| **9. 分叉 `T1 → {T2a, T2b}` 中，用户仅对 `T2a` 开 Follow `T2a_fix`** | `T2a_fix` 派发时仅把 `T2a` 置 `reviewedBy='auto_thread'`，**兄弟节点 `T2b` 保持待阅不受误伤** |
| **10. 汇合 `{T2a, T2b} → T3` 中，`T2a` 先 `done` 而 `T2b` 仍在跑或失败** | `T2b` 仍在跑时 `T3` 留 `open`（`T2a` 暂保持待阅）；若 `T2b` 进入 `failed / cancelled`，`T3` **自动转 `blocked(dependency_failed/cancelled)`** 等用户决策；待双边均 `done`、`T3` 真正派发时，一次同步事务把 `T2a` 与 `T2b` 一并自动标已阅并现采双边结论 |
| **11. 跨 Topic 纯调度等待（`T-301.dependsOn=[T-101], follows=[]`）** | `T-301` 归入独立新 Topic，`T-101 done` 仅触发唤醒，**不**把 `T-101` 标已阅、**不**把 `T-101` 结论注入 `T-301`；若 `T-101` `failed/cancelled`，`T-301` 同样按 `dependsOn` 标准自动转 `blocked` 等用户决策 |
| **12. `T-201` 刚落库终态、尚未推进 `T-202` 时 `dsh web` 重启** | 重启后 `reconcileOnBoot` 扫描全部 `open` 单：依赖全 `done` 一次性补唤醒，有 `failed/cancelled` 依赖一次性补转 `blocked`，零漏单、零定时器 |
| **13. `T-202` 尚未开跑时，用户取消整条待跑链（`T-202`、`T-203`）** | `T-202 / T-203` 均从未执行过 Follow，直接 `open → cancelled`（且 `reviewedBy='user'` 不挂红点），`T-201` 原封不动，无需任何回滚 |

---

## 6. 待后续统一回写 `docs/architecture.md` 的增量变更备忘

1. **双桶合并工具 `ria_chat_tickets({ create?, actions?, chatContext? })`**：替代原先分离的 `ria_chat_request`、`ria_chat_ticket_action` 与 `ria_chat_steer`；全面采用纯声明式 Hint（`dependsHint / followsHint / executorHint`），`actions` 支持 `update | steer | cancel | reopen | mark_reviewed` 且可直接引用本批 `create[].tempId`，单次 Gate + 单事务 `commitTicketBatch` 原子落地，消除跨步操作时的误阻塞与脏状态。
2. **多单 DAG 的两级 Resolve 预检**：首层无依赖单同步跑 `resolveExecutor`（遇 `ask` 整批 `reject` 零脏单）；下游 `dependsOn` 单在 Resolve 阶段提前完成联合 DAG 检环、`workspace` 判定与 `executorHint` 静态合法性校验（查名/重名/`dispatch`/`exact cwd`），多候选选人（P6）延后至依赖满足唤醒后的执行期现场决策。
3. **「先投递成功 → 同事务提交 `dispatched` + `followAppliedAt = now`」严格顺序**：去掉双列 `plannedFollows` 与 `upstreamVersions` 重采循环；锁外现采 `followsContext` 拼装 `TaskBrief`（元数据带 `ticketId / dispatchMessageId`），在 `ticketLock → executorLock` 内先调 `driver.dispatch` 确认成功，再在同一同步 SQLite 事务内原子写入 `dispatched`、`followAppliedAt = now`、上游 `reviewedBy='auto_thread'` 及 `blocked` 上游收口 `cancelled(superseded_by_follow)`；投递失败对上游零污染，且持有 `executorLock` 天然消除早到 `claimed` 竞态。
4. **上游 `failed / cancelled` → 直接 `open` 下游自动转 `blocked`（取消 `dependencyAlerts` 投影，不做自动重挂）**：直接下游按标准 `dependsOn` 语义自动转 `blocked(waitingOn='user', blockerReason='dependency_failed' | 'dependency_cancelled')` 并走标准工单通知等用户决策（间接下游留 `open` 防刷屏；上游 `reopen` 脱离异常终态时自动退回 `open`）。每张工单统一走标准结算/派发通知，不设专门轻量播报分支。
5. **跨执行者接棒的 `followsContext` 溯源**：保持 `follows` 拓扑简洁不冗余；同会话接棒仅注直接上游精简摘要，跨会话接棒自动附带直接上游详摘 + 同 Topic 沿 `follows` 近期最多 3 跳祖先简摘。
6. **仅末端待阅精确公式 + 用户显式取消默认已阅**：`needsReview(T) = status ∈ {done, failed, blocked} && reviewedAt === null && !exists(X => X.followAppliedAt != null && X.follows.includes(T.ticketId))`；`cancel` 同步置 `reviewedBy='user'` 避免多余红点。
7. **`reconcileOnBoot` 增加 `open` 单一次性依赖对账**：补唤醒已全 `done` 的就绪单、补阻塞含 `failed/cancelled` 直接依赖的 `open` 单，全程严格零定时器。
