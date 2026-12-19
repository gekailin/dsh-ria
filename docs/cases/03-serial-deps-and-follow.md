# 案例 03：动态计划推进（`Plan`）+ 执行期 `follows` + 仅末端待阅

> **主案例原话（含验收分支与返工循环）**：
> - 「帮我实现这个功能，分 3 个模块（鉴权、限流、审计）；每个模块先让阿程开发，再让阿测 review，有问题就让阿程返工，没问题再做下一个模块」
> **扩展原话**：
> - **并行分支 + 动态汇合**：「先同时让阿程补限流中间件、让阿文更新 OpenAPI 文档，两边都改完后再让阿测跑全量回归」
> - **待办备忘与后续开工**：「记个 todo：下周重构一下设置页样式」 → 几天后：「把重构设置页那个 todo 开始做吧」
>
> **状态**：已定稿（与 [architecture.md](../architecture.md) 同步）
> **涉及要点**：彻底取消静态期货 `dependsOn` 建图，全面转向 **极简统一 `Plan`（`pending` = 普通待办 Todo，`active` = Chat 动态推进计划，`paused / done / cancelled`）+ 即时 `Ticket`（只建当下真正要执行的单）**；单字段 `follows + followAppliedAt`（永远指向已存在真实历史单、天然无环、允许跨工作区/跨主机）；`Plan.notes` 采用纯自然语言/Markdown 清单（零刚性子表、零人为步数或返工硬上限）；工单经 `tickets.plan_id` 单向关联并在结算通知时自动附带 `Plan` 全文与同 `planId` 下全部关联工单状态简表（防 compaction 失忆 + 并行汇合一眼看全）；系统回调回合（`!isHumanTurn`）仅在命中关联 `active Plan` 时放行动态推进（`pending` 待办绝不自动开工）；**执行期原子 Follow**（先 `driver.dispatch` 投递成功 → 同事务提交 `running(claimedAt=null)` + `followAppliedAt = now` + 上游自动标已阅）；以及分叉/返工/汇合下的**仅末端待阅**数学不变量。

---

## 1. 前置现场（Mock 环境）

承接案例 01 与案例 02 后的现场状态：

| 工作区 | `canonicalCwd` | `profileStatus` | 已登记会话（`exact` cwd） |
|---|---|---|---|
| `ticket-system` | `/home/dev/proj/ticket-system` | `ready` | `sess_cheng`（「阿程」，`dispatch`，空闲，`tags=['backend','api','state-machine','export']`）<br>`sess_wen`（「阿文」，`dispatch`，空闲，`tags=['docs','openapi']`）<br>`sess_ce`（「阿测」，`dispatch`，空闲，`tags=['testing','review','regression']`） |
| `memory-manager` | `/home/dev/proj/memory-manager` | `ready` | `sess_mem1`（「向量索引优化」，`dispatch`，空闲，`tags=['vector','indexing','storage']`） |
| `sandbox-test` | `/home/dev/proj/sandbox-test` | `ready` | `sess_tmp`（「临时压测」，`observe`，空闲，`tags=['benchmark']`） |

---

## 2. Chat 工具契约：`ria_chat_plan` + 精简后的 `ria_chat_tickets`

取消静态期货 `dependsOn` 建图后，多步编排与待办清单统一由 **`ria_chat_plan`** 承载，而 **`ria_chat_tickets`** 只用于创建当下真正要执行的即时工单与维护既有单：

```ts
// 1. 统一计划与待办工具（pending = 普通待办 Todo；active = 动态推进计划）
ria_chat_plan({
  ops: Array<{
    action: 'create' | 'update' | 'set_status'
    planId?: string             // update / set_status 必填（声明式标题或 ID）
    title?: string
    notes?: string              // 纯自然语言 / Markdown 清单（目标、步骤、验收/返工记录，随时自由更新）
    status?: 'pending' | 'active' | 'paused' | 'done' | 'cancelled'
    workspaceHint?: string
    topicId?: string
  }>,
  chatContext?: string
})

// 2. 精简后的即时工单工具（移除 tempId / dependsHint，零期货单）
ria_chat_tickets({
  create?: Array<{
    goal: string                // 忠实当前步骤的真实任务目标
    acceptance?: string         // 验收标准
    workspaceHint?: string      // 工作区名 / 路径 / 新建或临时意向
    executorHint?: string       // 执行者名 / 新建 / 模型 / 归档意向
    followsHint?: string[]      // 语义接棒线索（永远指向已存在的真实历史单）
    planId?: string             // 可选：关联 Plan（通知自动附带 Plan 全文与关联单简表）
    attachments?: Array<{ path: string; mime: string; name?: string }>
  }>,
  actions?: Array<{
    action: 'update' | 'steer' | 'cancel' | 'reopen' | 'mark_reviewed'
    ticketId: string
    message?: string
    reason?: string
    patch?: {
      goal?: string
      acceptance?: string
      executorHint?: string
      followsHint?: string[]
    }
  }>,
  chatContext?: string
})
```

### 为什么比静态 Ticket DAG 更简单、更可靠？
- **天然适配分支与返工**：阿测 review 完后 `T-202` 本身是 **`done`**，静态 `dependsOn` 只认状态不看内容会误触发模块 2；改为 Chat 读完 `T-202.latestReply` 再动态决定建返工单还是进下一步，100% 按真实结果推进；
- **零提前建废单、零改挂地狱**：不需要提前给模块 2、模块 3 写死“期货工单”，中途需求变化或拆分步骤只需改 `Plan.notes`，绝不需要批量 `cancel` 或改挂依赖链；
- **待办（Todo）一轨统一**：普通待办就是 `Plan(status='pending')`，用户喊一声「开始做」直接 `pending → active`，零割裂。

---

## 3. 主案例端到端流程（3 模块：开发 → Review → 返工 → 复审 → 下一模块）

```text
【回合 1 · 人类发起】
用户发话：「帮我实现这个功能，分 3 个模块（鉴权、限流、审计）；每个模块先让阿程开发，再让阿测 review，有问题就让阿程返工，没问题再做下一个模块」
  │
  ├─ [Step 1] Chat 在人类回合（isHumanTurn = true）创建 active Plan 并立即派出第 1 张真实工单
  │    · ria_chat_plan({
  │        ops: [{
  │          action: 'create',
  │          status: 'active',
  │          title: '鉴权 / 限流 / 审计三模块开发与 Review',
  │          workspaceHint: 'ticket-system',
  │          notes: '规则：每模块先阿程开发 → 阿测 review → 有问题返工 → 通过再下一模块\n'
  │               + '- [~] 模块 1：鉴权（开发中）\n'
  │               + '- [ ] 模块 2：限流\n'
  │               + '- [ ] 模块 3：审计'
  │        }]
  │      }) → Gate 核验用户明确授权，落盘 PL-01 (status='active')
  │    · ria_chat_tickets({
  │        create: [{
  │          goal: '实现模块 1：接口鉴权功能并补齐单元测试',
  │          workspaceHint: 'ticket-system',
  │          executorHint: '阿程',
  │          planId: 'PL-01',
  │        }]
  │      })
  │    · Resolve（0 写库）→ commitTicketBatch 落库 T-201(open, topicId='TP-02', planId='PL-01', follows=[])
  │      → 立即派发给阿程 running(claimedAt=null)（不提前建模块 2 / 3 期货单！）
  │    · Chat 秒级回复：「已建好推进计划 PL-01，并派出首单 T-201 让阿程先开发模块 1（鉴权），做完我会安排阿测 review。」

【回合 2 · 系统回调：T-201(done) → Chat 动态派发阿测 Review】
  │
  ├─ [Step 2] 阿程完成模块 1，TurnVerdict 判 T-201 = done，落盘 latestReply + resolution
  │    · Supervisor 发送标准工单通知给 Chat，并因 T-201.planId = 'PL-01'（active），**自动附带**：
  │        - Plan PL-01 全文（title / status='active' / notes）
  │        - 同 Plan 关联工单简表：[T-201: done]
  │
  ├─ [Step 3] Chat 看到 T-201 已完成，按计划现建精准的 Review 工单（带真实改动范围）
  │    · ria_chat_tickets({
  │        create: [{
  │          goal: 'Review 模块 1（鉴权）代码改动与测试覆盖，列出任何 bug、边界漏洞或设计隐患',
  │          workspaceHint: 'ticket-system',
  │          executorHint: '阿测',
  │          followsHint: ['T-201'],
  │          planId: 'PL-01',
  │        }]
  │      })
  │    · Gate（系统回调回合）：硬规则确认命中关联 active Plan PL-01 → 语义 Gate 结合 PL-01 与 T-201 结果核验通过
  │    · 锁外现采 T-201 跨执行者 followsContext → 双锁先写 pendingDispatch → driver.dispatch(sess_ce) 成功
  │      → 单同步事务原子提交：
  │          1. T-202: running(claimedAt=null), followAppliedAt = now
  │          2. T-201: reviewedBy = 'auto_thread'（不再挂末端待阅）
  │    · Chat 更新 PL-01.notes 并简短同步进度给用户。

【回合 3 · 系统回调：T-202(done, Review 指出 2 个 Bug) → Chat 动态派返工单】
  │
  ├─ [Step 4] 阿测完成 Review，TurnVerdict 判 T-202 = done（Review 任务本身已完成），latestReply 列出 2 个安全隐患
  │    · 通知回到 Chat（自动附带 PL-01 与 [T-201: done, T-202: done]）
  │
  ├─ [Step 5] Chat 读完 latestReply，判定模块 1 需返工（绝不误推模块 2！）
  │    · Chat 更新 PL-01.notes 记下返工原因，并动态建精准返工单：
  │        ria_chat_tickets({
  │          create: [{
  │            goal: '修复阿测在模块 1 鉴权 Review 中指出的 2 个问题：1) Token 过期未校验时钟偏移；2) 刷新接口缺少幂等锁',
  │            workspaceHint: 'ticket-system',
  │            executorHint: '阿程',
  │            followsHint: ['T-201', 'T-202'],
  │            planId: 'PL-01',
  │          }]
  │        })
  │    · 投递成功后同事务将 T-202 置为 reviewedBy='auto_thread'；T-203 携带精确 bug 列表开跑。

【回合 4 · 复审通过 → 动态推进模块 2 → 全部完成】
  │
  ├─ T-203(阿程修复) done → Chat 派 T-204(阿测复审, follows:['T-203']) → T-204 done 且结论「通过」
  ├─ Chat 更新 PL-01.notes 勾选模块 1，现建模块 2 开发单 T-205(follows:['T-204'], planId:'PL-01')
  ├─ ... 若中途出现超出原计划的大需求变化或僵局，Chat 停下向用户汇报请示，由用户决定改计划或暂停
  └─ 全部 3 个模块通过后，Chat 调 ria_chat_plan(set_status: 'done')，向用户交付完整总结（仅末端最终工单保持待阅）。
```

---

## 4. 两类常见扩展场景

### 4.1 并行分支 + 动态汇合（「同时让阿程补限流、阿文补文档，两边完后让阿测全量回归」）
1. 人类回合：Chat 创建 `PL-02 (status='active')`，并在**同一批 `ria_chat_tickets(create)`** 中立即并行派出两张当下就绪的真实工单 `T-210`（阿程）与 `T-211`（阿文），均挂 `planId='PL-02'`（按案例 09 注入 `concurrentPeers`）；**不提前建回归单**。
2. 当 `T-210` 先 `done` 通知回到 Chat 时，通知附带的同 Plan 工单简表明确显示 `[T-210: done, T-211: running]` → Chat 一眼看清 `T-211` 还在跑，只更新 `PL-02.notes`（可选简报），不提前派回归。
3. 当 `T-211` 也 `done` 回到 Chat 时，简表显示 `[T-210: done, T-211: done]` → Chat 立即动态建回归单 `T-212(followsHint:['T-210', 'T-211'], planId:'PL-02')`；`T-212` 投递成功同事务将 `T-210` 与 `T-211` 一并置 `reviewedBy='auto_thread'`，并同时采纳两边真实产出。

### 4.2 待办备忘（`status='pending'`）与后续开工
1. 用户说「记个 todo：下周重构一下设置页样式」：
   - Chat 调 `ria_chat_plan({ ops: [{ action: 'create', status: 'pending', title: '重构设置页样式', notes: '...' }] })`；
   - **机制级硬隔离**：`status === 'pending'` 绝不在系统回调回合被当作建单授权，也绝不被 `reconcileOnBoot` 派发。
2. 几天后用户说「把重构设置页那个 todo 开始做吧」：
   - 人类回合（`isHumanTurn = true`）：Chat 将该 `Plan` 置为 `active`（若只是单步小事也可直接建单关联该 `planId`，待单据完成后标 `Plan` 为 `done`），立即派发真实工单，零数据搬迁、零冗余状态。

---

## 5. 核心机制细节与不变量

### 5.1 系统回调回合的极简门控（不过度设计）
- **创建 `active Plan` 或将 `pending / paused → active`**：严格要求 **`isHumanTurn === true`**（必须用户亲口授权，杜绝系统回合自启自动计划或误开工 `pending` 待办）；
- **系统回调回合（`!isHumanTurn`）调用 `ria_chat_tickets(create)`**：
  - 未命中任何关联 `status === 'active'` 的 `Plan` → **0 LLM 硬规则直接拒绝**；
  - 命中关联 `active Plan` → 照常走现有二元 Gate（结合该 `Plan` 与刚结算工单结果核验是否符合计划范围、有无明显跑偏或需请示用户；**不引入人为步数上限或返工次数硬上限**）。
- **与 `ria_chat_stop(mode='pause')` 的联动**：用户对某单、某工作区或全局喊停时，Runtime 同步将受影响的 `active Plan` 置为 **`paused`**，彻底掐断后续回调自动续派。

### 5.2 执行期原子 Follow（「先投递成功，再同事务提交 `running` + `followAppliedAt`」）
1. 建单落库期：`followAppliedAt = null`，对所有上游工单 **0 副作用**（不标已阅、不收口 `blocked`）；
2. 真正进入派发：锁外现采 `followsContext`（同执行者精简摘要；跨执行者带直接上游详摘 + `readTranscript` 裁剪末轮回复 + 同 Topic 沿已生效 `follows` 最多 3 跳祖先简摘）→ 持 `withTicketLock(T_new) → withExecutorLock(E)` 先记轻量 `pendingDispatch` 再调 `driver.dispatch` 确认成功 → 单次同步 `RiaStorage.transaction()` 原子提交：
   - `T_new` 清 `pendingDispatch` 置 `running(claimedAt=null, claimedSeq=null)` 且 `followAppliedAt = now`；
   - `follows` 中全部上游置 `reviewedBy = 'auto_thread'`；
   - `follows` 中处于 `blocked` 的上游统一收口为 `cancelled(superseded_by_follow)`（详见案例 04）。
3. 排队期或投递失败期：`followAppliedAt` 保持 `null`，对上游零污染。

### 5.3 仅末端待阅数学不变量（无冗余列）
```ts
needsReview(T) =
  (T.status === 'done' || T.status === 'failed' || T.status === 'blocked')
  && T.reviewedAt === null
  && !existsTicket(X => X.followAppliedAt !== null && X.follows.includes(T.ticketId))
```
- 无论线性推进、Review 返工循环、分叉探索还是多路汇合，过程工单一旦被已投递成功的后续单 `follows` 接棒即自动标已阅，始终只把真正的末端节点呈报待阅。

### 5.4 重启续推兜底（`reconcileOnBoot`，零定时器）
- `reconcileOnBoot` 完成全部驱动对账与 `open` 排队唤醒后，扫描 `plans WHERE status = 'active'`：
  - 若某 `active Plan` 已有至少 1 张关联工单，且全部关联工单均已离开 `open / running`（例如崩溃恰好发生在工单落 `done` 之后、通知送达 Chat 之前），发送一条极简待续提醒给 Chat（附 `Plan` 全文与关联单简表），由 Chat 续推下一步或收口；
  - `status = 'pending' / 'paused'` 的 `Plan` 启动对账绝不触碰。

---

## 6. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. `T-202`（阿测 Review）本身 `done`，但结论指出严重 bug** | Chat 读 `latestReply` 识别问题，不推进模块 2，而是动态建精准返工单 `T-203(follows:['T-201','T-202'])` 给阿程；返工单携带真实 bug 详情，无废单 |
| **2. 推进中途某步 `failed` 或 `blocked(need_clarification)`** | 通知回到 Chat（附 `Plan` 全文）；若属于需要用户拍板的歧义/失败，Chat 如实汇报并暂停推进等用户决策（不盲目强冲） |
| **3. 推进中途用户喊「先停一下」或「全停」** | `ria_chat_stop(mode='pause')` 刹车在跑工单并同步把关联 `active Plan` 置 `paused`；即使有并行分支刚结束回传，系统回合因 `Plan` 非 `active` 也不会擅自派下一步 |
| **4. 推进中途用户临时改主意（「模块 3 改做日志脱敏，而且模块 2 拆成两步」）** | Chat 直接在人类回合调 `ria_chat_plan(update)` 修改 `notes`；因从未提前建过模块 2 / 3 期货单，**零 `cancel`、零脏单** |
| **5. `T-202` 派发时目标执行者正忙（跑着另一张 Ria 单）** | `T-202` 记 `executorId = E` 稳态留 `open` 进入纯净 SQLite FIFO 排队（`followAppliedAt = null`，不提前标上游已阅）；待前单 `done` 后由 `wakeExecutorQueue(E)` 现采最新上下文派发 |
| **6. 无 `active Plan` 时某张独立工单 `done` 通知到 Chat，Chat 想顺手再派一张优化单** | 系统回调回合（`!isHumanTurn`）未命中关联 `active Plan` → 硬规则 0 LLM 直接拒绝 `ria_chat_tickets(create)`，严守不擅自加码底线 |
| **7. 存在 `pending` 待办 Todo 时，其他工单结算唤醒 Chat** | `pending` 绝不视为 `active` 授权，Chat 不得在系统回调回合自行把 `pending` 切 `active` 或为其建单 |
| **8. 跨工作区 / 跨主机多步推进（如本机写代码 → 远程 GPU DSH/ACP 跑实验 → 本机写报告）** | 同一个 `Plan` 下每张动态建出的工单各自指定目标 `(hostId, cwd)` 与 `followsHint`，允许跨机 `follows` 传递上游交付摘要，全程无静态跨机 DAG 脆弱依赖 |
