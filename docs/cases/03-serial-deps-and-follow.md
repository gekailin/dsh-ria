# 案例 03：动态计划推进与条件/定时/重启触发（`Plan`）+ 日志快照 + 仅末端待阅

> **主案例原话（含验收分支与返工循环）**：
> - 「帮我实现这个功能，分 3 个模块（鉴权、限流、审计）；每个模块先让阿程开发，再让阿测 review，有问题就让阿程返工，没问题再做下一个模块」
> **扩展原话**：
> - **并行分支 + 动态汇合**：「先同时让阿程补限流中间件、让阿文更新 OpenAPI 文档，两边都改完后再让阿测跑全量回归」
> - **待办备忘与后续开工**：「记个 todo：下周重构一下设置页样式」 → 几天后：「把重构设置页那个 todo 开始做吧」
> - **定时/周期预约执行（委托 DSH `ctx.schedule`，零定时器）**：「今天下午 2 点开始让阿程重构导出接口」 / 「每天早上 10 点帮我巡检一次测试覆盖率」
> - **DSH 重启后执行**：「等下次 DSH 重启后，在 `ticket-system` 里跑一遍全量回归」
> - **前置工单验证跑通后执行**：「等 `T-301`（缓存命中率对比实验）验证跑通后，再让阿程合入新版缓存策略」
> - **远端驱动就绪后执行**：「等远程 GPU 主机重连上线后，在上面跑一次模型压测」
>
> **状态**：已定稿（与 [architecture.md](../architecture.md) 同步）
> **涉及要点**：**统一轻量 `Plan`（统一存于 `state.sqlite` 轻量 `plans` 表，不设 `plan_events`、不存 `title / topicId` 与工作区绑定字段；`pending` 即 Todo 待办、与 `active / paused` 一体流转，终结 `done / cancelled` 删行记入 `supervisor-events.jsonl`；对外标题稳定取 `notes` 首行，零表间回写；`active` 支持即时动态推进 + 严格一次性触发器 `schedule / on_boot / on_tickets / on_driver_ready`（`firedAt: number | null`）；周期任务直接委托 DSH 原生 `ctx.schedule` 每次触发新建独立一次性 `Plan`）+ 即时 `Ticket`（`ticket_events` 只追加日志 100% 还原现态，带 `planId` 建单同事务直读 `plans.notes` 一次性固化不可变 `planNotes`，对 `plans` 表 0 写入）**；单字段 `follows + followAppliedAt`（永远指向已存在真实历史单、天然无环、允许跨工作区/跨主机；上游仍 open/running 时 Follow 单保持 open 等待，建单后上游转 blocked/failed/cancelled 时停泊 blocked(need_clarification)，仅上游 done 自动唤醒）；`Plan.notes` 采用纯自然语言/Markdown 清单（零刚性子表、零人为步数或返工硬上限）；系统回调回合（`!isHumanTurn`）新建工单须严格满足门控条件（命中 `active` + 可执行态 `trigger == null || firedAt != null` + 当前回合因果唤醒源 `activeTurnWakePlanIds`，或 DSH 原生周期 `scheduler` 触发回合）；**执行期原子 Follow**（先写 `pending_dispatches` 再 `driver.dispatch` 投递成功 → 同事务删意图、置 `running` + `followAppliedAt = now` + 上游自动标已阅）；以及分叉/返工/汇合下的**仅末端待阅**数学不变量。

---

## 1. 前置现场（Mock 环境）

承接案例 01 与案例 02 后的现场状态：

| 工作区 | `WorkspaceLocator = (driverId, cwd)` | 派生状态 `workspaceProfileStatus(W)` | 已登记会话（`exact (driverId, cwd)`） |
|---|---|---|---|
| `ticket-system` | `('dsh', '/home/dev/proj/ticket-system')` | `'ready'` | `sess_cheng`（「阿程」，`dispatch`，`sandboxMode='workspace-write'`，空闲，`tags=['backend','api','state-machine','export']`）<br>`sess_wen`（「阿文」，`dispatch`，`sandboxMode='workspace-write'`，空闲，`tags=['docs','openapi']`）<br>`sess_ce`（「阿测」，`dispatch`，`sandboxMode='workspace-write'`，空闲，`tags=['testing','review','regression']`） |
| `memory-manager` | `('dsh', '/home/dev/proj/memory-manager')` | `'ready'` | `sess_mem1`（「向量索引优化」，`dispatch`，`sandboxMode='workspace-write'`，空闲，`tags=['vector','indexing','storage']`） |
| `sandbox-test` | `('dsh', '/home/dev/proj/sandbox-test')` | `'ready'` | `sess_tmp`（「临时压测」，`observe`，`sandboxMode='workspace-write'`，空闲，`tags=['benchmark']`） |

---

## 2. Chat 工具契约：`ria_chat_plan` + 即时工单工具 `ria_chat_tickets`

多步编排与待办清单统一由 **`ria_chat_plan`** 承载，而 **`ria_chat_tickets`** 只用于创建当下真正要执行的即时工单与维护既有单：

```ts
// 1. 统一一次性轻量计划与待办工具（统一存于 state.sqlite 轻量 plans 表，无 plan_events、无独立 title/topicId/workspaceHint）
//    - status='pending'：Todo 待办（严禁挂载 trigger，不占 Topic，随时可改）
//    - status='active'|'paused'：生效/暂停中的一次性动态推进或触发计划（对外标题稳定取 notes 首行）
//    - status='done'|'cancelled'：终结即从 plans 表删行并记入 supervisor-events.jsonl（历史工单继续保留 planId 与不可变 planNotes）
ria_chat_plan({
  ops: Array<{
    action: 'create' | 'update' | 'set_status' | 'set_trigger' | 'clear_trigger'
    planId?: string             // update / set_status / set_trigger / clear_trigger 必填（声明式摘要或 planId）
    topicTitle?: string         // 仅在目标 Plan 已产单拥有派生 Topic 时用于顺带重命名关联 Topic
    notes?: string              // 纯自然语言 / Markdown 清单（目标、步骤、验收/返工记录，随时自由更新）
    status?: 'pending' | 'active' | 'paused' | 'done' | 'cancelled'
    reason?: string             // paused / done / cancelled 说明
    trigger?: {                 // create（仅 status='active' 可选）或 set_trigger（必填）
      kind: 'schedule' | 'on_boot' | 'on_tickets' | 'on_driver_ready'
      timing?: ScheduleTiming   // kind='schedule'：一次性时间规则（at / after），映射 DSH ctx.schedule（周期需求直接由 DSH ctx.schedule 每次触发新建独立 Plan）
      watchTicketHints?: string[] // kind='on_tickets'：监听的既有工单线索（Resolve 精确消解为 ticketIds[]）
      mode?: 'all' | 'any'      // kind='on_tickets'：默认 'all'
      match?: 'done' | 'terminal' // kind='on_tickets'：默认 'done'
      condition?: string        // kind='on_tickets'：可选自然语言条件（如「缓存命中率对比实验验证跑通」）
      driverHint?: string       // kind='on_driver_ready'：远端驱动名/ID
    }
  }>,
  chatContext?: string
})

// 2. 即时工单工具（只建当下真正要执行的工单）
ria_chat_tickets({
  create?: Array<{
    goal: string                // 忠实当前步骤的真实任务目标
    acceptance?: string         // 验收标准
    workspaceHint?: string      // 工作区名 / 路径 / 新建或临时意向
    executorHint?: string       // 执行者名 / 新建 / 模型意向（事后归档、压缩与改权限统一通过 Plan + ria_chat_session 编排，详见案例 11）
    followsHint?: string[]      // 语义接棒线索（永远指向已存在的真实历史单）
    planId?: string             // 可选：软关联 Plan（建单期同事务固化不可变 planNotes，0 写 plans 表；通知自动附带实时 Plan 全文与关联单简表）
    attachments?: Array<{ path: string; mime: string; name?: string }>
  }>,
  actions?: Array<{
    action: 'update' | 'steer' | 'cancel' | 'reopen' | 'mark_reviewed'
    ticketId: string
    kind?: 'user' | 'context_assist'
    message?: string
    reason?: string
    patch?: {
      goal?: string
      acceptance?: string
      executorHint?: string
      followsHint?: string[]
      accessMode?: 'read' | 'write'
      attachments?: Array<{ path: string; mime: string; name?: string }>
      topicId?: string
    }
  }>,
  chatContext?: string
})
```

### 动态计划编排的核心优势
- **天然适配分支与返工**：阿测 review 完后 `T-202` 本身是 **`done`**，但具体结论写在 `T-202.latestReply` 中；由 Chat 读完真实回复后再动态决定建返工单还是推进下一模块，100% 按真实结果推进；
- **零提前建废单、改计划零负担**：不需要提前为后续模块预建尚未执行的空单，中途需求变化或拆分步骤只需直接修改 `Plan.notes`；
- **Todo 与计划一体极简流转**：`pending`（Todo）与 `active / paused` 统一存放在同一张 SQLite 轻量 `plans` 表中，无需跨存储搬迁、无 `plan_events` 冗余表、不预建空 `Topic`，用户随时修改零负担，发令开工时直接原地切为 `status='active'`。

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
  │          notes: '鉴权 / 限流 / 审计三模块开发与 Review\n'
  │               + '规则：每模块先阿程开发 → 阿测 review → 有问题返工 → 通过再下一模块\n'
  │               + '- [~] 模块 1：鉴权（开发中）\n'
  │               + '- [ ] 模块 2：限流\n'
  │               + '- [ ] 模块 3：审计'
  │        }]
  │      }) → Gate 核验用户明确授权，同步事务写入轻量 plans 表 PL-01 (status='active', trigger=null)
  │    · ria_chat_tickets({
  │        create: [{
  │          goal: '实现模块 1：接口鉴权功能并补齐单元测试',
  │          workspaceHint: 'ticket-system',
  │          executorHint: '阿程',
  │          planId: 'PL-01',
  │        }]
  │      })
  │    · Resolve（0 写库）→ commitTicketBatch 单同步事务内创建 Topic TP-02（「鉴权 / 限流 / 审计三模块开发与 Review」），
  │      直读 plans.notes 固化写入 T-201(open, topicId='TP-02', planId='PL-01', planNotes=PL-01.notes, follows=[])（对 plans 表 0 写入，后续 PL-01 派生标题自动取最后关联单 T-201 的 TP-02.title）
  │      → 立即派发给阿程 running(claimedAt=null)（只派当下就绪首单，不提前预建模块 2 / 3！）
  │    · Chat 秒级回复：「已建好推进计划 PL-01，并派出首单 T-201 让阿程先开发模块 1（鉴权），做完我会安排阿测 review。」

【回合 2 · 系统回调：T-201(done) → Chat 动态派发阿测 Review】
  │
  ├─ [Step 2] 阿程完成模块 1，TurnVerdict 判 T-201 = done，落盘 latestReply + resolution
  │    · Supervisor 发送标准工单通知给 Chat，并因 T-201.planId = 'PL-01'（active），**自动附带**：
  │        - Plan PL-01 全文（派生 displayTitle=TP-02.title / status='active' / trigger / 最新 notes）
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
  │    · Gate（系统回调回合）：硬规则确认命中关联 active Plan PL-01（trigger=null 且 PL-01 ∈ activeTurnWakePlanIds）→ 语义 Gate 结合 PL-01 与 T-201 结果核验通过
  │    · 锁外现采 T-201 跨执行者 followsContext → 双锁先写 pending_dispatches 意图 → driver.dispatch(sess_ce) 成功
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
  └─ 全部 3 个模块通过后，Chat 调 ria_chat_plan(set_status: 'done')（从 plans 表删行并将完结记录追加至 supervisor-events.jsonl；历史工单 T-201..T-2xx 仍永久保留 planId 与建单期 planNotes），向用户交付完整总结（仅末端最终工单保持待阅）。
```

---

## 4. 五类常见扩展场景

### 4.1 并行分支 + 动态汇合（「同时让阿程补限流、阿文补文档，两边完后让阿测全量回归」）
1. 人类回合：Chat 创建 `PL-02 (status='active')`，并在**同一批 `ria_chat_tickets(create)`** 中立即并行派出两张当下就绪的真实工单 `T-210`（阿程）与 `T-211`（阿文），均挂 `planId='PL-02'`（按案例 09 注入 `concurrentPeers`）；**不提前建回归单**。
2. 当 `T-210` 先 `done` 通知回到 Chat 时，通知附带的同 Plan 工单简表明确显示 `[T-210: done, T-211: running]` → Chat 一眼看清 `T-211` 还在跑，只更新 `PL-02.notes`（可选简报），不提前派回归。
3. 当 `T-211` 也 `done` 回到 Chat 时，简表显示 `[T-210: done, T-211: done]` → Chat 立即动态建回归单 `T-212(followsHint:['T-210', 'T-211'], planId:'PL-02')`；`T-212` 投递成功同事务将 `T-210` 与 `T-211` 一并置 `reviewedBy='auto_thread'`，并同时采纳两边真实产出。

### 4.2 待办备忘（`plans` 表 `status='pending'`）与后续开工
1. 用户说「记个 todo：下周重构一下设置页样式，改成多个可折叠的分块」：
   - Chat 调 `ria_chat_plan({ ops: [{ action: 'create', status: 'pending', notes: '下周重构设置页样式，改成多个可折叠的分块' }] })` → 同步事务写入 `state.sqlite` 轻量 **`plans`** 表（分配 `PL-03`，`status='pending'`，**`trigger=null`、不设 `plan_events`、不创建空 `Topic`、绝不向 DSH `ctx.schedule` 建任务**）；
   - **机制级授权隔离**：`pending` 状态严禁挂载 `trigger`，对外仅以 `firstLinePreview(notes)` 展示，也绝不被 `reconcileOnBoot` 派发；`pending → active` 仅允许人类回合，或系统回调中该 pending Plan 因 notes 以独立 token 引用刚结算工单而被 `ticket.settled` 通知加入本回合 `activeTurnWakePlanIds`（仍需通过高风险会话步骤校验）；无关 pending/paused 计划在系统回调中仍被拒绝。
2. 几天后用户说「开始做设置页重构那个 todo」：
   - 人类回合（`isHumanTurn = true`）：Chat 调 `ria_chat_plan(set_status: 'active', planId: 'PL-03')` 直接在 `plans` 表原地将 `status` 切换为 `'active'`，随后立即调 `ria_chat_tickets(create, planId: 'PL-03')` 派发真实工单（`commitTicketBatch` 同事务创建 `Topic` 并固化 `planNotes`，`PL-03` 派生标题即自动取该 `Topic.title`）。

### 4.3 一次性定时预约 vs DSH 原生周期任务（「今天下午 2 点重构导出接口」/「每天早上 10 点巡检」，零定时器）
1. **一次性定时 `Plan`（`07:48` 人类回合）**：「今天下午 2 点让阿程重构导出接口」：
   - Chat 调 `ria_chat_plan({ ops: [{ action: 'create', status: 'active', notes: '下午 2 点重构导出接口\n到点后让阿程在 ticket-system 重构导出接口', trigger: { kind: 'schedule', timing: { kind: 'at', at: Date.parse('2026-12-20T14:00:00+08:00') } } }] })`（若用户仅模糊说「2 点」且存在歧义，Gate 拦截 `need_user_confirm` 先确认时间）；
   - Gate 校验 `isHumanTurn === true` 与宿主 `ctx.schedule` 可用（不可用则 Fail-closed 拒绝，**严禁回退 `setTimeout`**）；Runtime 持 `withPlanLock('PL-04')` 预分配 `PL-04` → 调 `hostSchedule.create({ title: '下午 2 点重构导出接口', prompt: '[RIA_PLAN_SCHEDULE planId=PL-04 triggerVersion=1] ...', timing, target: { kind: 'session', sessionId: chatSessionId } }, chatSessionId)`（对接 DSH `ctx.schedule`）→ 同步事务写入 `plans` 表（`status='active', trigger={ kind: 'schedule', scheduleId, triggerVersion: 1, firedAt: null, deliveryMessageId: null }`；写库失败立即补偿删刚建的 DSH 定时任务，尚未产单不提前建空 `Topic`）；
   - **07:48–14:00 期间**：`trigger.firedAt === null`（armed），任何无关工单结算回调回合均被 0 LLM 硬规则拒绝动用 `PL-04`。
2. **到点 `14:00`**：DSH `ctx.schedule` 向 `chatSessionId` 投递 `[SCHEDULE REMINDER]`（`source.kind === 'schedule'`，`isHumanTurn = false`）：
   - **`agent/pre-step` 下游优先拦截**：先 `await next()`（非 `'enter'` 直接原样返回、零写库），再解包 `[RIA_PLAN_SCHEDULE planId=PL-04 triggerVersion=1]`；校验 `triggerVersion` 与 `deliveryMessageId`（精准区分 `returnClaims()` 未提交重试 vs 真重复）后，在 `withPlanLock('PL-04')` 同步事务将 `PL-04.trigger` 置 **`firedAt = now, deliveryMessageId = msg.id`**（单调不可逆，不重武装，记入 `supervisor-events.jsonl`），把 `PL-04` 单调并集累积入本回合 `activeTurnWakePlanIds`，并用最新完整 `Plan` 上下文替换提示消息，同时事后异步删除已完结的一次性 DSH `scheduleId`；
   - Chat 立即调 `ria_chat_tickets({ create: [{ goal: '重构导出接口', executorHint: '阿程', workspaceHint: 'ticket-system', planId: 'PL-04' }] })` → 满足硬门控（`active` + `firedAt != null` + `PL-04 ∈ activeTurnWakePlanIds`）与 Gate 核验，`commitTicketBatch` 同事务创建 `Topic TP-04` 并固化 `planNotes` 落库 `T-401(topicId='TP-04', planId='PL-04', planNotes=PL-04.notes)` 立刻派发给阿程。
3. **周期重复任务（直委 DSH 原生 `ctx.schedule`，不做周期复用 `Plan`）**：「每天早上 10 点帮我巡检一次测试覆盖率」：
   - 系统不做跨天周期复用的 `Plan`，直接委托 DSH 原生 `ctx.schedule` 创建周期任务指向 `chatSessionId`（不带 `[RIA_PLAN_SCHEDULE]`、不占用 `plans` 表）；
   - 每次到点由 DSH 调度器向 Chat 注入周期定时消息（`source.kind === 'schedule'`，非 `[SCHEDULE CHANGE]` 且非内部反思提醒），Chat 当轮直接派发单步工单或独立新建一个**全新一次性 `active Plan`**（多步巡检）及首单——每次执行天然独立隔离、绝不被昨日阻塞单拖死。

### 4.4 重启后执行（「等下次 DSH 重启后，在 `ticket-system` 里跑一遍全量回归」）
1. 人类回合：用户说「等下次 DSH 重启后，在 `ticket-system` 里跑一遍全量回归」：
   - Chat 创建 `PL-05`（`status='active'`，`notes='重启后全量回归\n在 ticket-system 运行全量回归测试'`，`trigger: { kind: 'on_boot', armedBootId: currentBootId, firedAt: null }`）写入 `plans` 表；当前进程生命周期内绝不误触。
2. 下次 `dsh web` 重启启动（新进程 `currentBootId !== armedBootId`）：
   - `reconcileOnBoot` 在全部在线驱动完成 `reconcileDriver` 后扫描 `plans` 表，见 `status='active' && trigger.kind='on_boot' && firedAt === null && armedBootId !== currentBootId` → 同步事务置 `firedAt = now`（单调不可逆，记入 `supervisor-events.jsonl`）并推送唤醒消息到 Chat（经 `messageId → wakePlanIds[]` 映射表在 `agent/pre-step` 写入 `activeTurnWakePlanIds`）；
   - Chat 立即建单 `T-501(planId='PL-05')`（同事务创建 `Topic` 并固化 `planNotes`）派发回归；即使刚置 `firedAt` 来不及建单就二次崩溃，再重启时 `reconcileOnBoot` 见到 `firedAt != null` 且无任何非终态关联单（`open / running / blocked`）仍会主动续推提醒，零丢单。

### 4.5 前置工单触发（`on_tickets`）与远端驱动就绪触发（`on_driver_ready`）
1. **场景 A（前置实验已是既有工单 `T-301`，可能位于另一 Topic / 工作区 / 原生 `observed` 会话）**：
   - Chat 调 `ria_chat_plan({ ops: [{ action: 'create', status: 'active', notes: '等待缓存命中率对比实验（T-301）验证跑通后，让阿程合入新版缓存策略', trigger: { kind: 'on_tickets', watchTicketHints: ['T-301'], mode: 'all', match: 'done', condition: '缓存命中率对比实验验证跑通（命中率提升且无报错）' } }] })`（落盘 `plans` 表 `firedAt = null`，不篡改 `T-301` 自身归属；入 `active` 后立即做一次同期复核防 Gate 期间已完工）；
   - **当 `T-301` 落入 `done`**：`PlanTriggerEngine` 订阅通用 `onTicketSettled` 触发，同步事务置 `PL-06.trigger.firedAt = now`（记点火快照至 `supervisor-events.jsonl`）并连带 `T-301.latestReply` 唤醒 Chat：
     - 若 `T-301.latestReply` 确认实验跑通达标 → Chat 建单「合入新版缓存策略」（`planId='PL-06'`，按需附 `followsHint: ['T-301']`，同事务创建/延续 `Topic` 并固化 `planNotes`）；
     - 若 `T-301` 虽状态 `done` 但 `latestReply` 写出「验证发现 3 个失败项」→ Chat 与 Gate 对照 `condition` 拦截，不派后续单并向用户汇报失败详情；
   - **当 `T-301` 落入 `failed / blocked / cancelled`**：`PlanTriggerEngine` 保持 `PL-06.trigger.firedAt = null`（绝不误点火，若 `T-301` 随后被修复恢复并 `done` 可继续无缝接上），并立即推 `plan_watch_degraded` 告警交用户决策。
2. **场景 B（同计划多阶段一次性串联）**：如「先等 `T-301` 验证跑通，跑通后今晚 10 点发布」→ `T-301` 跑通触发 `PL-06` 后，Chat 在当前唤醒回合内（`PL-06 ∈ activeTurnWakePlanIds`）更新 `notes` 并调用 `ria_chat_plan(set_trigger: { kind: 'schedule', ... })`（Gate 核验符合原计划授权，同表校对 `expectedUpdatedAt` 后写入下一阶段一次性 `schedule` 触发器、`firedAt=null`、`triggerVersion=2`），22:00 到点点火后派发发布单（`planNotes` 自动固化当时最新 `notes`）。
3. **场景 C（远端驱动就绪触发 `on_driver_ready`）**：如「等远程 GPU 主机重连上线后，在上面跑一次模型压测」→ Resolve 校验目标 `driverId` 存在且当前确为离线，落盘 `trigger = { kind: 'on_driver_ready', driverId: 'dsh:gpu-box', firedAt: null }`；待远程隧道恢复、`ExecutorRegistry.onDriverReady('dsh:gpu-box')` 完成 `reconcileDriver('dsh:gpu-box')` 后，同步事务置 `firedAt = now` 并唤醒 Chat 立即在远程节点建单派发（严禁将远程单误落本机 `'dsh'`）。

---

## 5. 核心机制细节与不变量

### 5.1 系统回调回合的极简门控（不过度设计）
- **创建 `active Plan` 或将 `pending / paused → active`**：`pending / paused → active` 严格要求 **`isHumanTurn === true`**；创建全新 `active Plan` 仅允许在 **`isHumanTurn === true`** 或 **DSH 原生周期 `scheduler` 触发回合**（Gate 核验严格忠实于定时提示词）下放行，杜绝普通工单回调回合擅自新开计划或把待办开工；
- **系统回调回合（`!isHumanTurn`）调用 `ria_chat_tickets(create)`**：
  - 须满足以下两路之一，否则 **0 LLM 直接拒绝**：① **既有计划推进**：同时满足 `plan.status === 'active'` + `plan.trigger == null || plan.trigger.firedAt != null`（未点火未来计划绝不提前抢跑）+ `planId ∈ activeTurnWakePlanIds`（仅在 `agent/pre-step` 按本回合实际领取消息派生，并在同 `turn` 多 Step 间单调并集累积；`ticket.settled` 通知会把 notes 引用该结算工单的 pending Plan 及其上下文一并附带并唤醒）；② **DSH 原生周期 `scheduler` 触发回合**直接派发单步单或同回合新建一次性计划的首单；
  - **相关 pending Plan 的激活与建单闭环**：系统回调回合可对上述被 `ticket.settled` 因果唤醒、且 status 仍为 `pending` 的 Plan 执行 `set_status: 'active'`（仍校验高风险会话步骤），激活后同一 `activeTurnWakePlanIds` 授权即可在该 Plan 下 `create` 工单；未命中的 pending 或任何 paused Plan 仍拒绝自动激活；
  - 满足后照常走现有二元 Gate（结合该 `Plan` 全文 / 定时提示词、`trigger.condition` 与刚结算工单 `latestReply` 核验条件与计划范围，**不引入人为步数上限或返工次数硬上限**）。
- **轻量 `plans` 表 + 建单期不可变 `planNotes` 快照**：`plans` 存于 `state.sqlite` 却不设 `plan_events`（不设冗余 `title / topicId`）；任何通过 `commitTicketBatch` 创建且关联 `planId` 的工单，存储层在同一次同步 SQLite 事务内直读 `plans.notes` 并一次性固化写入不可变 **`Ticket.planNotes`**（写进 `ticket.created` 日志事件与 `tickets.plan_notes`，对 `plans` 表 0 写入）；即使后续改稿或计划完结删行，历史工单仍永久保留建单期计划全文快照。
- **与在途关联工单的冲突门控及 `ria_chat_stop(mode='pause')` 分工**：
  - `ria_chat_plan(set_status: 'done' | 'cancelled')` 在 Resolve 与同步落盘事务内双重拦截仍存在 `open / running` 关联单的计划（防删行造孤儿在跑单）：`done` 提示等待结算或先停单，`cancelled` 引导先经 `ria_chat_stop(mode='cancel')` 取消在途单后再删计划；
  - `ria_chat_plan(set_status: 'paused')` **仅暂停计划后续推进与未点火 `scheduleId`**，不中止已在跑的 `running` 单或冻结已排队 `open` 单；
  - 用户对某单、某工作区或全局喊停走 **`ria_chat_stop(mode='pause')`**：阶段 A 在单次同步 SQLite 事务内一并将受影响工单关联及当前执行中（`trigger == null || trigger.firedAt != null`）的 `active Plan` 置为 **`paused`** 并冻结目标 `open` 工单（零崩溃撕裂窗，绑定 `scheduleId` 按 `planId` 顺序持 `withPlanLock(P)` 先重读复核 `P.status === 'paused'` 且 `scheduleId` 未变更再异步调 `ctx.schedule.edit({ id: scheduleId, action: 'update', patch: { active: false } }, chatSessionId)`），彻底掐断后续回调自动续派；尚处 `firedAt === null` 且无在跑单的未来计划不被静默抹除。

### 5.2 执行期原子 Follow（「先投递成功，再同事务提交 `running` + `followAppliedAt`」）
1. 建单落库期：`followAppliedAt = null`，对所有上游工单 **0 副作用**（不标已阅、不收口 `blocked`）；
2. 真正进入派发：锁外现采 `followsContext`（同执行者精简摘要；跨执行者带直接上游详摘 + `readTranscript` 裁剪末轮回复 + 同 Topic 沿已生效 `follows` 最多 3 跳祖先简摘）→ 持 `withTicketLock(T_new) → withExecutorLock(E)` 先写控制表 `pending_dispatches` 再调 `driver.dispatch` 确认成功 → 单次同步 `RiaStorage.transaction()` 原子提交：
   - `T_new` 删 `pending_dispatches` 提交 `ticket.dispatched`（`currentAttempt` 记 `claimedAt=null, claimedSeq=null`）且 `followAppliedAt = now`；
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
- `reconcileOnBoot` 对全部已注册驱动完成 `reconcileDriver(driverId)`（含捞取唤醒 `open` 与 `open(executorId=null)` 搁浅单）后，扫描 SQLite 轻量 `plans` 表执行两步对账（`status = 'pending' | 'paused'` 绝不触发）：
  1. **触发器对账与补点火**：与 DSH `ctx.schedule` 对账并清理孤儿 `[RIA_PLAN_SCHEDULE]`（若一次性 `schedule` 仍未点火 `firedAt === null` 但宿主已呈 `status==='ended' && lastDelivery != null`，且 `lastDelivery.messageId` 既不在 Chat `inbox` 又未落入 Chat 持久日志，当场同步事务置 `firedAt = now, deliveryMessageId = lastDelivery.messageId` 闭合丢单窗并唤醒 Chat）；对其余 `status='active' && trigger.firedAt === null` 的计划按条件触发 `on_boot`（`armedBootId !== currentBootId`）、已满足条件的 `on_tickets`（遇退化单发 `plan_watch_degraded`）及已在线的 `on_driver_ready`（同步事务置 `firedAt = now` 并唤醒 Chat）；
  2. **已可执行计划防丢失续推**：扫描尚未在本轮被唤醒的 `status='active'` 计划，仅当**无任何非终态关联单（即无 `open / running / blocked`）**且满足（a）`trigger == null && linkedTickets.length >= 1`（结算通知跨重启丢失）或（b）`trigger != null && trigger.firedAt != null`（刚点火来不及建单即崩溃）时，发送极简待续提醒给 Chat（与启动/重连点火通知一样登记 `messageId → wakePlanIds[]`，附最新 `Plan` 全文与关联单简表）由 Chat 续推或收口（仍有 `blocked` 单等人回复者绝不误扰）。

---

## 6. 异常与边界分支全表

| 边界场景 | 预期行为 |
|---|---|
| **1. `T-202`（阿测 Review）本身 `done`，但结论指出严重 bug** | Chat 读 `latestReply` 识别问题，不推进模块 2，而是动态建精准返工单 `T-203(follows:['T-201','T-202'])` 给阿程；返工单携带真实 bug 详情，无废单 |
| **2. 推进中途某步 `failed` 或 `blocked(need_clarification)`** | 通知回到 Chat（附 `Plan` 全文）；若属于需要用户拍板的歧义/失败，Chat 如实汇报并暂停推进等用户决策（不盲目强冲） |
| **3. 推进中途用户喊「停」或「全停」** | `ria_chat_stop(mode='pause')` 刹车在跑工单并同步把关联 `active Plan` 置 `paused`；即使有并行分支刚结束回传，系统回合因 `Plan` 非 `active` 也不会擅自派下一步 |
| **4. 推进中途用户临时改主意（「模块 3 改做日志脱敏，而且模块 2 拆成两步」）** | Chat 直接在人类回合调 `ria_chat_plan(update)` 修改 `notes`；因只建当下就绪工单、从未预建后续空单，**零 `cancel`、零脏单** |
| **5. `T-202` 派发时目标执行者正忙（跑着另一张 Ria 单）** | `T-202` 记 `executorId = E` 稳态留 `open` 进入纯净 SQLite FIFO 排队（`followAppliedAt = null`，不提前标上游已阅）；待前单 `done` 后由 `wakeExecutorQueue(E)` 现采最新上下文派发 |
| **6. 无 `active Plan` 时某张独立工单 `done` 通知到 Chat，Chat 想顺手再派一张优化单** | 系统回调回合（`!isHumanTurn`）未命中关联 `active Plan` → 硬规则 0 LLM 直接拒绝 `ria_chat_tickets(create)`，严守不擅自加码底线 |
| **7. `plans` 表中存在 `pending` 待办 Todo 时，一张与该待办无关的工单结算唤醒 Chat** | `pending` 的 notes 未引用本次结算工单，不会被加入 `activeTurnWakePlanIds`；系统回调仍禁止将其切入 `'active'` 或建单 |
| **8. 跨工作区 / 跨主机多步推进（如本机写代码 → 远程 GPU DSH/ACP 跑实验 → 本机写报告）** | 同一个 `Plan` 下每张动态建出的工单各自绑定自身 `WorkspaceLocator = (driverId, cwd)` 与 `followsHint`，允许跨驱动/跨仓 `follows` 传递上游交付摘要 |
| **9. 存在未点火未来计划（`trigger.firedAt === null`：「下午 2 点重构导出接口」/「等缓存实验验证跑通后合入新策略」），但另一张无关工单先结算唤醒 Chat** | 虽为 `status='active'`，但因 `trigger.firedAt === null` 且未命中 `activeTurnWakePlanIds`，0 LLM 硬规则拦截 `ria_chat_tickets(create)`，绝不提前抢跑 |
| **10. `schedule` 定时到点错失、DSH 崩溃重投或收据后停机丢收件箱** | 关机错失由 DSH `ctx.schedule` 启动补投；`agent/pre-step` 先 `await next()` 再按 `triggerVersion + deliveryMessageId` 精准区分 `returnClaims()` 未提交重试与真重复（真重复清空含 `runtime-context` 的消息返回 `{ ...decision, messages: [] }` 零消耗跳过，并在 `agent/status('idle')` 续唤醒 `inbox` 后续真实人类消息）；若 DSH 已标 `'ended'` 但收件箱消息在停机时丢失，`reconcileOnBoot` 凭 `lastDelivery` 同步事务置 `firedAt = now, deliveryMessageId` 闭合丢单窗 |
| **11. `on_tickets` 监听中的前置单因 Follow 被新单替代（`cancelled(superseded_by_follow)`）** | `PlanTriggerEngine` 维持 `firedAt === null` 并推送 `plan_watch_degraded`，Chat 通知用户并可调 `ria_chat_plan(set_trigger)` 将监听列表更新为 Follow 新单（或暂停/取消计划） |
| **12. 事后需要审计「某工单当年是按哪一版计划建出来的」** | 直接读取工单与 `ticket.created` 事件载荷中建单期一次性固化的不可变 **`ticket.planNotes`**，不受后续 `plans` 改稿或终结删行影响（无需单独 `plan_events` 表） |
| **13. 暂停后恢复（`paused → active`）遇到一次性定时已过期，或暂停期间被监听工单/驱动已就绪** | 一次性定时已过期时 Gate 返回 `reject(need_user_confirm)` 请用户选择「清触发器立即执行」或「改约新时间」（避免 `ctx.schedule` 抛 `not_future`）；`on_tickets / on_driver_ready` 恢复切入 `active(firedAt=null)` 后立即同期复核，条件已满足则当场点火，零永久搁浅 |
| **14. 计划仍有关联 `open / running` 工单时误调 `ria_chat_plan(set_status='done' \| 'cancelled')`** | Resolve 与同步落盘事务双重拦截拒绝（防删掉 `plans` 行留下无主在跑单），明确列出在途工单，引导等待完结或先用 `ria_chat_stop(mode='cancel')` 停单后再结项/取消（若计划涉及切模型、压缩、归档或临时改权限等前后置会话动作，见 [案例 11](11-plan-session-ops-and-temp-permissions.md)） |
