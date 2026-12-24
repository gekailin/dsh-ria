# 核心设计 · Ticket × Executor 联动状态机规范

> **隶属**：[总体架构](../architecture.md) · 核心设计
> **依据**：遵循根目录 [DESIGN.md](../../DESIGN.md) 的 5 条核心原则与 [AGENTS.md](../../AGENTS.md) 的工程红线（全 TypeScript、零定时器、靠机制不靠看门狗）；已与 [案例 01–10](../cases/README.md) 全部对齐。
> **关联文档**：[存储抽象层与领域模型](storage-and-model.md) · [Executor 抽象层](executor-driver.md) · [Supervisor 控制面](supervisor-control.md)

---

## 1. 设计总则与核心不变量

1. **Ticket 状态是唯一事实源（`state.sqlite`），单向毫秒双锁 + 乐观 `version` 独立防护**：
   - 所有领域状态转移与审计记录（`attempts[]`、`resolution`、`latestReply` 等）均经 **append-only `ticket_events`（12 类纯领域事件）+ 同事务同步物化投影 `tickets`** 严格落盘（物化表可仅用 `ticket_events` 100% 还原；崩溃防双发意图 `pending_dispatches` 存于独立控制表、不污染领域日志）；带 `planId` 的工单建单时在同一次 SQLite 同步事务内直读轻量 `plans` 表并一次性固化不可变快照 `planNotes`（`plans` 表零回写）；
   - 全子系统遵守**三层单向毫秒级锁序 `withPlanLock(planId) → withTicketLock(ticketId) → withExecutorLock(executorId)`（每层至多同时持 1 把锁，0 LLM 持锁；严禁在 `ticketLock / executorLock` 内反向拿 `planLock`）**，不依赖其他模块的原子性假设即可彻底隔绝 Plan、Chat 与 Executor 并发操作，同时以 3 条防死锁铁律与 `AsyncLocalStorage` 运行时锁序断言 100% 杜绝死锁（详见 §4）；配合 `Ticket.version` 乐观校验形成双重防御。
2. **Resolve 阶段对库 0 影响 + 统一 Batch 落库**：预解析、Gate & Phase A、`resolveExecutor` 全程只读、对库 0 写入、对硬盘 0 副作用（`syncWorkspaceProfile` 由通用 `onTicketSettled` 事后事件、Runtime 入口与 `reconcileOnBoot` 执行，绝不混入 Resolve）；通过后统一经 `storage.commitTicketBatch({ newTopics?, topicTitleUpdates?, tickets?, ticketActions? })` 单事务落库。
3. **无侵入标准会话 + 即时工单 + 纯净 SQLite FIFO 排队**：
   - `idle / busy` **仅作 Phase B 多候选选人参考**；单候选、显式指定执行者或 `reopen` 复用原会话时，即使 `busy` 也不改变派发决策；
   - **即时工单与动态编排**：多步编排、Review 返工与分支调整统一由 `Plan(status='active')` + Chat 看真实结果动态建单推进；每张 Ticket 只代表当下真正要派发或排队的真实工作单；
   - **字段解耦**：用户/规则静态指定的执行者存 **`preferredExecutorId`**；**`executorId`** 仅在「排入 `E` 的 FIFO 队列（`status='open'`）」或「`running` 占槽」时非空。因此 **`status='open' AND executor_id=E ORDER BY created_at ASC` 100% 纯净等价于 `E` 的就绪 FIFO 队列**！任意时刻 `E` 物理在途**至多 1 张活跃单**（`status='running'`，含内存态 `activeVerdicts` 结算中）；
   - 若 `E` 当前无活跃占位（无 `running` 单且无活跃 `observedSlot`），哪怕此刻正运行人类短闲聊回合，**不检查 `idle`**，直接以 `queue` 模式投递上物理线：**先同锁向 `pending_dispatches` 控制表写入轻量防崩溃意图，再 `driver.dispatch` 投递成功，随即单同步事务清 `pending_dispatches` 落 `running`（`currentAttempt` 记 `dispatchMessageId=M_d, claimedAt=null, claimedSeq=null`）+ 执行期 Follow**。
4. **解耦「内存锁」与「业务活跃槽」（纯内存 `activeVerdicts` 护栏 + 已落库水位 `lastObservedSeq`，不污染数据库）**：
   - **`executors.lastObservedSeq` 严格为已落库事务水位（committed cursor）**：`turn_end` 到达且 `pendingMessageIds` 为空时，在 `executorLock(E)` 内冻结区间快照、将 `T.ticketId` 登记入 `Supervisor.runtime` 内存 **`activeVerdicts`**（不写 SQLite、不刷 `Ticket.version`、**且不推进持久化 `lastObservedSeq`**）、**立刻释放 `executorLock(E)`**（不堵任何入站事件或审批），原单保持 `status='running'` 继续占住 `E` 的业务活跃槽；
   - **`activeVerdicts` 结算窗暂停消费新领域事件与统一退场协议**：`activeVerdicts` 占槽期间，`onExecutorEvent` 对 `seq > entry.endSeq` 的新领域事件仅置内存待回补标记、**暂停领域消费**（绝不把结算后新发的人类消息误标 `runningTicketId: T` 或双重消费；带外 `meta_changed / anomaly / closed` 仍正常感知）；**无论 `T` 以何种路径退出 `activeVerdicts`（`TurnVerdict` 正常落库、`verdict_unavailable` Fail-closed、0ms 瞬态原槽重试、或窗内遭遇用户 `pause / cancel`）**，均须在单向双锁 `withTicketLock(T) → withExecutorLock(E)` 的同一次同步 SQLite 事务内（凡 `entry.endSeq != null`）**推进 `lastObservedSeq = Math.max(lastObservedSeq, entry.endSeq)`** 并移出 `activeVerdicts`；若窗内曾置待回补标记，随即按需执行一次 `replaySince(lastObservedSeq)` 精确无重无漏消化窗内暂停事件，再决定 `wakeExecutorQueue(E)` 或将排队单转 `blocked(executor_interrupted)`（若进程在结算窗崩溃，因 `lastObservedSeq < entry.endSeq`，重启时 `reconcileDriver` 调 `replaySince(lastObservedSeq)` 必然完整见到该 `turn_end` 自动补跑 `TurnVerdict`）——100% 严守单工单在途不变量、防误归属与零丢单恢复。
5. **执行者侧极简 `pendingMessageIds` 单调匹配 + 回合归属铁律（驱动层封装传输差异，彻底不依赖 `turn` 编号）**：
   - DSH 待领期队列/插队选择、后台 `job / subagent` 唤醒判定与 ACP 无中途 `steer` 的回合后追跑均下沉在 `ExecutorDriver` 内部；
   - Ticket 核心只消费驱动层 7 个纯控制面正交事件，维护 `pendingMessageIds: string[]` 与 **`currentAttempt(T)`（即 `attempts.at(-1)` 的 `dispatchMessageId / claimedAt / claimedSeq`，顶层不双存）** 回合归属锚点：收到 `input_committed(id)` / `input_discarded(id)` 即按 `seq` 单调移除，命中 `currentAttempt(T).dispatchMessageId` 才置 `claimedAt = now, claimedSeq = seq`；**未领取（`!isClaimed(T)`）时收到的任何 `turn_end`（含 `completed / aborted / error / interrupted`）一律忽略，绝不结算、绝不重试**（免疫前序人类回合及其 `wakingAfterAbort` unwind 误结算）；`isClaimed(T)` 后若 `pendingMessageIds` 非空（且非 `aborted / interrupted`）则暂缓结算保持 `running` 直至清空；DSH 与 ACP 100% 对称。
6. **审批 / 提问留驻 `running`，`blocked` 100% 纯粹**：审批与阻塞提问挂起期间工单始终保持 `running`（挂起交互卡片由 `Supervisor.runtime` 的 `LiveDecisionSlot` 内存槽位实时投影并支持并行多请求，不写入 `ticket_events`，跨重启存活的 `continued` 问答存于 `continued_questions` 控制表），砍掉 `running ⇄ blocked` 往返环；凡是 `blocked` 必不占任何活跃 Turn。
7. **严禁 Ria 内任何定时器**：不设 `setTimeout / setInterval`；全靠事件驱动、DSH 原生超时与 `AbortSignal`、异常即时 `replaySince` 回补与启动期 `reconcileOnBoot` 一次性对账。
8. **终态分层与 Follow 收口纯化**：
   - 语义拓扑收敛为单字段 **`follows: string[]` + `followAppliedAt: number | null`**；
   - **`done`** 是**唯一严格不可变硬终态**，且**仅代表真正通过验收**（Follow 收口旧 `blocked` 单一律统一转 `cancelled(superseded_by_follow)`，绝不伪造 `done`）；
   - **`failed` / `cancelled`** 为**软终态**（在**未被任何已生效 `follows` 指向**的护栏下支持显式 `reopen → open`，优先复用 `attempts.at(-1).executorId` 原存活 Executor）。

---

## 2. Ticket 子系统状态机（真正极简 6 状态 = 3 非终态 + 3 终态）

### 2.1 状态集合

| 状态 | 性质 | 关键附带字段与语义 |
|---|---|---|
| **`open`** | 非终态：待派发 / 就绪排队 | **无期货单、无冗余子态**：① 建单、`update` 恢复、`reopen` 与瞬态重试落库后立即进入派发判定；② 若目标 `E` 已有活跃占位（`running` 单或 `observedSlot`），置 `executorId = E` 稳态留在 `open` 按 `createdAt ASC` 自然 FIFO 排队（随时可改派、改需求或取消，零断链风险）。 |
| **`running`** | 非终态：活跃在途（待领 + 执行 + 等后台工作 + 结算中） | 以持久化正交字段加纯内存运行态精准表达活跃在途的内部阶段：<br>· **`currentAttempt(T)`（单存于 `attempts.at(-1)` 的 `dispatchMessageId / claimedAt / claimedSeq`）**：`!isClaimed(T)` = 投递同步成功、消息在收件箱待会话领取（投递硬拒直接 `open → failed`，不进 `running`）；`isClaimed(T)` = 已单调匹配 `dispatchMessageId`（或直发 `origin='observed'` 建单），**仅已领取的尝试才拥有后续 `turn_end` 结算权**；<br>· **`backgroundWorkIds: string[]`**：非空表示 `TurnVerdict` 确认本单正等待本尝试产生的异步后台工作（统一涵盖 DSH `run_in_background` 任务与异步 `subagent`）完成唤醒（保持占槽防后单与唤醒串台，静默不打扰用户；常驻 Viewer/服务已交付时直接判 `done` 不填本字段）；<br>· **`pendingMessageIds: string[]`**：追踪本单尚未领取的派发/中途 `steer` 消息；<br>· **纯内存运行态（不入库）**：`Supervisor.runtime` 内存中的 `activeVerdicts`（`turn_end` 后结算中占槽标记）与 `LiveDecisionSlot` 实时挂起审批/提问投影（按 `requestId` 索引支持同 Turn 并行多待批项，审批/提问不切出 `running`）。 |
| **`blocked`** | 非终态：纯粹卡点（必不占活跃 Turn） | 强类型有限枚举 `blockerCode` + 人类文本 `blockerMessage`（`executorId = null`；归属方 `'user' \| 'environment'` 由纯函数 `blockerOwner(blockerCode)` 派生，不落冗余 `waitingOn` 列）。涵盖：`user_paused`（用户暂停/紧急全停，保留现场、同步暂停关联 `active Plan`、不提前清理只读 Inspector 会话）、`need_clarification`（执行者反问）、`choose_executor`（唤醒 Phase B 选人分歧）、`executor_interrupted`（同执行者前单已领取后异常离场）、`concurrent_write_conflict`、`turn_aborted`、`environment_lost`（唯一 `'environment'` 类：未领清队/归档/失联/重启中断）、`verdict_unavailable`（TurnVerdict Fail-closed）。可由 `update` 原地恢复回 `open`、由 Follow 开跑收口为 `cancelled`、或由用户直连原生会话跑完经事后归因结案。 |
| **`done`** | **唯一严格不可变硬终态** | 仅由 `TurnVerdict` 或事后归因确认通过验收进入：落盘 `resolution`、`finishedAt`，若为 Topic 末端则 `reviewedAt = null`（待阅），通知 Chat（若带 `planId` 自动附带该 `Plan` 全文与同 Plan 关联单状态简表供 Chat 动态推进下一步及收尾会话操作），唤醒同 `E` 排队单；若为系统内部 `inspector: true` 单则回收该临时只读会话。返工/二期一律开 Follow 新单。 |
| **`failed`** | **软终态（可闭环、可恢复）** | 投递硬败、瞬态自动重试 1 次仍失败、或 `TurnVerdict` / 事后归因判业务失败进入。保留完整 `attempts[]`；未被已生效 `follows` 指向时支持显式 `reopen → open`（优先复用 `attempts.at(-1).executorId`），且最近 1 张未 Follow `failed` 单参与事后归因。 |
| **`cancelled`** | **软终态（可闭环、可恢复）** | 用户显式取消、或被后续 Follow 单开跑原子收口原 `blocked` 单（`superseded_by_follow`）进入；核销残留 `continued` 待答项；若为系统内部 `inspector: true` 单则回收临时只读会话。未被已生效 `follows` 指向时支持显式 `reopen → open`（已被 Follow 收口者自带指向，天然禁止复活）。 |

### 2.2 状态转移总表

| 当前状态 | 触发事件 / 动作 | 目标状态 | 关键副作用与护栏 |
|---|---|---|---|
| *(Ria 建单)* | `commitTicketBatch` | `open` | 落库后立即进入派发判定 |
| *(用户直发)* | `input_committed(origin='human' \| 'ria_forward')` 经 `observedSlot` 实时分类判 `new_task` | `running` | 建 `origin='observed'` 单，直绑 `messageId` 设 `claimedAt=now` 进入 `running`（详见 §5） |
| `open` | 选定执行者 `E` 已有活跃占位（`running` 单或 `observedSlot`） | `open` | 记 `executorId = E` 稳态留 `open`（SQLite 按 `createdAt` 自然 FIFO 排队；改派他人零残留） |
| `open` | 选定执行者 `E` 无活跃占位 → 写 `pending_dispatches` 后 `queue` 投递**成功** | `running` | 先在双锁内极快同步事务向控制表 `pending_dispatches` 写入防崩溃意图（`Ticket` 仍保持 `open`、`followAppliedAt=null`、零污染 `ticket_events`）；`driver.dispatch` 成功后同一次同步事务删 `pending_dispatches`、落 `ticket.dispatched` 切 `running`（`currentAttempt` 记 `dispatchMessageId=M_d, claimedAt=null, claimedSeq=null`）+ `pendingMessageIds=[M_d]` + 执行期原子 Follow（见 §7；若提交失败立刻尽力 `driver.cancel({ removeMessageIds:[M_d], abortTurn:false })` 补偿）；投递失败删 `pending_dispatches` 对上游零污染 |
| `open` | 投递瞬态失败（本轮派发尚未自动重试） | `open` | 零定时器同锁立即重发完整 `TaskBrief` 重试 1 次（重试成功在 `ticket.dispatched` 内一并记入 `outcome='transient_error'` 失败尝试并追加 `trigger='auto_retry'` 新尝试，派生 `autoRetryCount(T)` 自然为 `1`；仍失败在 `ticket.settled(failed)` 记入） |
| `open` | 投递硬拒 / 自动重试已耗尽 | `failed` | 不进入 `running`，直接落 `failed` 与 `resolution`（若本次为系统内部 `inspector: true` 单且刚刚 `driver.create` 了临时只读会话，仍须同步触发 Inspector 回收避免空会话泄漏） |
| `open` | 唤醒时 Phase B `resolveExecutor` 返回 `ask` | `blocked` | `blockerCode='choose_executor'`，通知 Chat |
| `open`（`executorId=E`） | 所排 Executor `E` 上已领取的活跃单（`isClaimed(T)`）落 `failed / cancelled / blocked(turn_aborted / user_paused)` | `blocked` | `E` 上排队的就绪 `open` 单清空 `executorId=null` 转 `blocked(blockerCode='executor_interrupted')` 防顶着脏现场或人类接手冲入 |
| `open`（含已排队 `executorId=E1`） | 用户 `update` 修改需求 / 验收 / 附件 / 未生效 `follows` 或改派执行者（`ria_chat_tickets.actions[update]`） | `open`（按需重入派发/新队列） | 持 `withTicketLock(T)` 复核 `status==='open' && version`（若并发已被 `wakeExecutorQueue(E1)` 抢先派入 `running` 则按版本漂移拒绝，提示改用 `steer`）：① 若 `patch` 仅调整 `goal / acceptance / follows / topicId`、未改派且原排队 `E1` 仍满足 `exact (driverId, cwd)`、沙箱与图片能力兼容 → 保留 `executorId=E1` 不打乱原 FIFO 队序（派发时由 `brief-builder` 现采最新字段）；② 若改换了 `preferredExecutorId`（`E2 !== E1`）、调整 `accessMode / attachments` 致与 `E1` 不兼容、或原 `executorId===null` → 在 `ticket.updated` 同事务中**显式清空 `executorId=null` 解绑出旧队**，随即重新进入派发判定（`E2` 无活跃占位直派 `running`，有占位则 `ticket.queued` 排入 `E2` FIFO 队列） |
| `running`（`!isClaimed(T)`） | 收到任何 `turn_end`（前序人类回合或刚中止的残留回合） | `running`（不变） | **回合归属铁律：`!isClaimed(T)` 时一律忽略任何 `turn_end`（含 `aborted / error / interrupted`）**，绝不误结算或误重试 |
| `running`（`!isClaimed(T)`） | `anomaly('idle_without_turn_end')` 且 `replaySince` 后仍未领、`M_d ∈ probe().pendingInputIds`（前序非本单回合出错致 `M_d` 滞留收件箱） | `running` / `blocked` | `withTicketLock(T) → withExecutorLock(E)` 内先 `driver.cancel(E, { removeMessageIds:[M_d], abortTurn:false })` 确认摘除成功后，若 `autoRetryCount(T) < 1` 零空窗补发完整 `TaskBrief`（`M_retry`, `trigger='auto_retry'`）拉起，否则落 `blocked(blockerCode='environment_lost')` 释放槽位并唤醒队列（若已被领取则交回 `replaySince`） |
| `running`（`!isClaimed(T)`） | 单调匹配到 `currentAttempt(T).dispatchMessageId`（`input_committed(origin='ria_dispatch')`） | `running` | 从 `pendingMessageIds` 移除 `M_d`，写入 `attempts.at(-1).claimedAt = now, claimedSeq = event.seq`（**正式获得后续 `turn_end` 结算权**） |
| `running`（`!isClaimed(T)`） | `input_discarded(dispatchMessageId)` / `meta_changed(archived=true)` / 启动对账丢失 | `blocked` | `blockerCode='environment_lost'`，释放活跃槽（按槽位释放不变量处理排队单）并通知 Chat |
| `running` | 触发需人审的审批 / 提权 / 提问（`LiveDecisionSlot`，含超时处理） | `running` | 在 `Supervisor.runtime` 内存槽位按 `requestId` 登记实时卡片并通知 Chat/看板多端竞速（透传 `timeout.remainingMs` 与超时模式提示；`fail_closed` 支持看板 `timeout.hold()`），**不切 `blocked`、不写 `ticket_events`**；各 `requestId` 独立结算（批复、拒绝、阻塞提权/提问超时收口 `'timed_out'` 撤卡并提示 Chat、或 `continue_in_background` 超时写入 `continued_questions` 控制表转后台待答）后移出内存槽位继续观测本轮直至 `turn_end + TurnVerdict` |
| `running` | Chat `steer(M_s)` 追加提示（不在内存 `activeVerdicts` 中） | `running` | 在 `withTicketLock(T) → withExecutorLock(E)` 内将 `M_s` 加入 `pendingMessageIds` 并调 `driver.steer(E, message, { messageId: M_s, afterMessageId: currentAttempt(T)?.dispatchMessageId ?? undefined })`（DSH 自动查本地 inbox 择 `queue/steer`，ACP 内部追跑）；若已在 `activeVerdicts` 结算中则干净拒绝提示改开 Follow |
| `running`（`isClaimed(T)`） | `turn_end` 到达，但 `pendingMessageIds` 非空（非 `aborted / interrupted`） | `running` | **暂缓 `TurnVerdict` 不结单**，等待已入队的 `steer` 匹配并完成新轮 `turn_end` |
| `running`（`isClaimed(T)`） | `turn_end(aborted)`（用户直接中止 Turn） | `blocked` | `blockerCode='turn_aborted'`，同步释放 `E` 活跃槽并按槽位释放不变量将排队单转 `executor_interrupted`，绝不擅自重启（已收口尝试的迟到 `aborted` 幂等忽略） |
| `running`（`isClaimed(T)`） | `turn_end(interrupted)` / `anomaly` / `meta_changed(archived=true)` / ACP 崩溃 / 重启真中断 | `running` / `blocked` | 若为远程持久化驱动的网络断连 `anomaly('unreachable')`：仅记告警并通知 Chat 链路离线，**保留 `running`（与 `pending_dispatches`）现场不打死、不退管**，待重连触发 `reconcileDriver(driverId)` 经 `probe + replaySince` 无损追平（期间用户仍可显式 `cancel`）；DSH 断尾补记 `turn_end(interrupted)` 直接确定性落 `blocked(blockerCode='environment_lost')`（不误作正常完成送 `TurnVerdict`）；其余 `idle_without_turn_end / error / archived / closed` 先事件驱动 `replaySince` 回补：有漏收 `turn_end` 补结算，真中断则结清该执行者全部活跃 `LiveDecisionSlot` 槽位并转 `blocked(blockerCode='environment_lost')`；若收到 `meta_changed(archived=true)` 同步自动将该执行者置 `mode='unfollowed'` |
| `running`（`isClaimed(T)`） | `turn_end(error)` 属明确瞬态错（网络/429/5xx）且 `autoRetryCount(T) < 1` | `running`（无空窗原槽重试） | **零空窗 0ms 瞬态重试**：`onExecutorEvent` 在 `withExecutorLock(E)` 内将 `T` 记入内存 **`activeVerdicts`（记 `entry.endSeq = event.seq`）继续占槽**（严禁先退 `open` 释放槽位防新单/排队单插队），释放锁后立即进 `withTicketLock(T) → withExecutorLock(E)` 复核 `running && activeVerdicts.has(T)`（若期间被 `pause/cancel` 则干净停止），在同槽内先写 `pending_dispatches` 再直接调 `driver.dispatch(E, 极简续跑句)`（同存活已领会话仅发「继续完成工单 T-101」/「继续」，换新会话发完整 `TaskBrief`）；投递成功则单同步事务删 `pending_dispatches`、提交 `ticket.dispatched`（收口上条尝试为 `outcome='transient_error'`、追加 `trigger='auto_retry'` 新尝试并设 `pendingMessageIds=[M_retry]`，派生 `autoRetryCount(T)` 自然为 `1`）、**同事务推进 `lastObservedSeq = Math.max(lastObservedSeq, entry.endSeq)`** 并移出 `activeVerdicts`（按需 `replaySince(lastObservedSeq)` 回补窗内暂停事件，**不触发 `executor_interrupted`**）；投递失败则删 `pending_dispatches`、落 `failed` 并同事务推进 `lastObservedSeq`、移出 `activeVerdicts`、回补窗内事件并触发 `executor_interrupted` |
| `running`（`isClaimed(T)`） | `turn_end(completed \| limit \| blocked \| refusal \| 非瞬态 error)` 且 `pendingMessageIds` 为空 → 从 `currentAttempt(T).claimedSeq` 冻结快照（含 `event.activeBackground` 与 `deliverables`）→ 登记内存 `activeVerdicts`（**不推进持久化 `lastObservedSeq`**、暂停消费 `seq > snapshot.endSeq` 新领域事件）释放 `executorLock(E)` → 锁外 `TurnVerdict` | `running(backgroundWorkIds)` / `done` / `blocked` / `failed` | `activeVerdicts` 登记期间 `T` 保持 `running` 占槽防后单冲入（零额外 DB 写入）；**若 `[claimedSeq, endSeq]` 快照内包含用户中途 `steer`（`input_committed(origin='human')`），`TurnVerdict` 必须以回合内用户最新 `steer` 修正后的意图与范围为裁决准绳（绝不机械对照已被用户口头缩减/变更的原 `T.goal` 误判 `failed / blocked`）**。LLM 返回后持单向双锁 **`withTicketLock(T) → withExecutorLock(E)`**（0 LLM 毫秒锁）复核 `version` 与 `activeVerdicts.has(T)`：<br>· **判 `waiting_background(waitIds)`**（仅在 `allowWaitingBackground=true` 时允许）：锁内实时将 `waitIds` 与 `probe(E).activeBackground`（统一含 DSH 后台 `job` 与异步 `subagent`，且已由驱动归属本尝试）求交集 `liveWaitIds`——① `liveWaitIds` 非空则同事务推进 `lastObservedSeq = snapshot.endSeq`、写 `backgroundWorkIds=liveWaitIds`、移出 `activeVerdicts` 留驻 `running` 静默占槽等待唤醒（若窗内有滞留事件随后按 `replaySince(snapshot.endSeq)` 补消费）；② `liveWaitIds` 已为空（LLM 期间后台工作已结）且 `replaySince(snapshot.endSeq)` 已见到后续 `turn_end` 则重冻结并触发新 `TurnVerdict`；③ `liveWaitIds` 已为空且 `probe(E).status === 'idle'` 则附已结工作摘要以 **`allowWaitingBackground=false` 至多重跑 1 次** `TurnVerdict`（防永久卡死；常驻 Viewer/服务已交付时照常判 `done` 不追踪不杀进程；若二次仍返回 `waiting_background` 则 Fail-closed 落 `verdict_unavailable`）；④ **`liveWaitIds` 已为空、尚无新 `turn_end` 且 `probe(E).status === 'busy'`（后台已结并唤醒新回合正在执行中）** → 同事务推进 `lastObservedSeq = snapshot.endSeq`、清 `backgroundWorkIds=[]`、移出 `activeVerdicts`，留在 `running` 静待在跑新回合的 `turn_end`；<br>· **判 `done / blocked / failed`**：同步将本轮执行者末轮回复原文（上限 64 KiB，超限截断附原文指针）写入 `Ticket.latestReply`（并在 `ticket.settled` 事件载荷留存，不在 `attempts[]` 重复双存），落库 `resolution`、`attempts[]`、清 `backgroundWorkIds=[] / reviewedAt=null / reviewedBy=null`、**同事务推进 `lastObservedSeq = snapshot.endSeq`**、移出 `activeVerdicts`、可选更新 `topic.title` 并释放活跃槽；LLM 故障 Fail-closed 落 `blocked(blockerCode='verdict_unavailable')`（同事务推进 `lastObservedSeq = snapshot.endSeq`）；若结算窗内有 `seq > snapshot.endSeq` 新事件到达，**先在锁内调一次 `replaySince(snapshot.endSeq)` 精确无重无漏消费窗内事件（让 `observedSlot` / 事后归因 / `session_reply` 先占位防吞消息）**，再按槽位释放不变量唤醒下游/队列（或 `executor_interrupted`）、发 `onTicketSettled`，若 `T.inspector === true` 则回收临时只读 Inspector 会话 |
| `running`（`backgroundWorkIds` 非空） | 收到 `background_settled({ seq?, settledIds, summary, wokeNextTurn })`（后台 `job` 或异步 `subagent` 完结） | `running` / 触发 `TurnVerdict` | 驱动层已内部消化 DSH 微任务顺序与 `wakePending` 判定；`withExecutorLock(E)` 内计算 `remainingBgIds = backgroundWorkIds \ settledIds`：<br>· 若 `remainingBgIds` 非空，或 `wokeNextTurn === true`，或 `probe(E).status === 'busy'`（尚有兄弟后台工作未结、宿主已自动唤醒新回合或正在跑前一个兄弟后台工作唤醒的回合）→ 同步事务落 `ticket.background_updated(remainingBgIds)`（仅当 `event.seq != null` 时同事务推进 `lastObservedSeq`）并留在 `running` 等待在跑回合的 `turn_end` 照常结算，绝不在回合中途抢跑 `TurnVerdict`；<br>· 仅当 `remainingBgIds` 已清空 **且 `wokeNextTurn === false` 且 `probe(E).status === 'idle'`**（未唤醒且会话确已空闲，如 `quiet` / 达到唤醒上限）→ **暂不落清 `backgroundWorkIds` 亦不推进持久化 `lastObservedSeq`**（保持与 `turn_end` 一致的崩溃回放锚点），**零定时器**立刻以 `entry.endSeq = event.seq ?? null` 登记内存 `activeVerdicts` 并附 `summary` 以 **`allowWaitingBackground=false` 至多触发 1 次** `TurnVerdict`（待 `TurnVerdict` 落库、Fail-closed 或 `pause / cancel` 时同事务清空 `backgroundWorkIds=[]`、推进 `lastObservedSeq`（凡 `entry.endSeq != null`）、移出 `activeVerdicts` 并按需 `replaySince`） |
| `blocked` | 用户 `update` 补充、恢复重派 | `open` | 清空 `blockerCode / blockerMessage / reviewedAt / reviewedBy`；**恢复选人前置优先于 Phase B P1..P6（含 `dispatchSpec`）**：先检查 `attempts.at(-1).executorId`（存活、仍在管、`exact (driverId, cwd)` 匹配、沙箱与图片能力兼容且用户未要求换人）直接复用，不满足时才回落 Phase B P1..P6，并立即进入派发判定 |
| `blocked` | 用户直连原生会话回复该卡点（`observedSlot` 实时分类判 `resume_existing`） | `running` | 提交 `ticket.dispatched(trigger='human_direct')` 绑定该条 `input_committed` 设 `claimedAt=now, claimedSeq`、清空 `blockerCode / blockerMessage / reviewedAt / reviewedBy` 原地恢复 `running`（绝不重复建 `origin='observed'` 单，详见 §5） |
| `blocked` | 用户对本单 `continued` 提问迟到补答（`ria_chat_respond` 或 `input_committed(origin='continued_reply', callId)`）且 `E` 无其他在跑单 | `running` | 凭 `callId` 确定性命中原单（**0 LLM 分类**），核销 `continued_questions`、提交 `ticket.dispatched(trigger='human_direct')` 清空 `blockerCode / blockerMessage / reviewedAt / reviewedBy` 原地拉回 `running` 追踪补答回合；**防串台护栏：若 `E` 此刻正跑另一张无关单 `T2`，`ria_chat_respond` 拒绝直插 `ctx.userQuestions.answer` 并提示待 `T2` 结束后再补答** |
| `blocked` | 后继 Follow 新单真正进入派发（执行期原子 Follow） | `cancelled` | **统一收口为 `cancelled(superseded_by_follow)`**，旧单产出照常经 `followsContext` 注入新单，核销 `continued_questions` 中残留待答项并置 `reviewedBy='auto_thread'`（绝不伪造 `done`） |
| `blocked` / 最近 1 张未 Follow `failed` | 非 Ria 回合 `turn_end` 触发无侵入事后归因 | `done` / `failed` / `blocked` | 归因判定已做完 → `done` 并唤醒同 `E` 排队单与通知 Chat（附关联 `Plan`）；明确失败 → `failed`；仍未完 → 刷新 `blocked`；`unrelated` 零改动 |
| `open / running` | 用户显式暂停 / 紧急全停（`ria_chat_stop(mode='pause')`） | `blocked` | `blockerCode='user_paused'`：阶段 A 在**单次同步 SQLite 事务**内一并将受影响工单/范围关联的执行中 `active Plan` 置为 `paused`（防回调继续自动派下一步，零崩溃撕裂窗）并冻结目标 `open` 单（若被暂停计划仍持有未清除的 `scheduleId`，按 `planId` 顺序持 `withPlanLock(P)` 异步置 `active: false`）；`running` 单随后持 `withTicketLock(T) → withExecutorLock(E)` 非阻塞调用 `driver.cancel({ removeMessageIds, stopBackgroundIds: T.backgroundWorkIds, abortTurn: !(scope === 'ticket' && activeVerdicts.has(T)) })` 发射中止（若单单暂停恰命中已 `turn_end` 的 `activeVerdicts`，传 `abortTurn: false` 防误杀用户随后开启的新回合）+ 清本单收件箱残留 + 终止本单追踪后台工作（job/subagent）+ **遍历结清该执行者内存 `LiveDecisionSlot` 全部挂起槽位**（`reject` 撤弹窗）；**若命中 `activeVerdicts`，须在落库 `blocked(user_paused)` 的同一次同步事务内将 `lastObservedSeq` 推进至 `Math.max(lastObservedSeq, entry.endSeq)`（凡 `entry.endSeq != null`）、移出 `activeVerdicts`，随后若结算窗内曾暂停消费 `seq > entry.endSeq` 事件即执行一次 `replaySince(lastObservedSeq)` 回补防滞留**；**不提前清理临时只读 Inspector 会话**（含摸底/反思单）；若受停工单所属计划曾临时变更会话权限，回执同步显著标注当前 `sandboxMode` 提醒用户按需恢复；严格执行槽位释放不变量：**`isClaimed(T)` 将未冻结同 `E` 就绪排队单转 `blocked(executor_interrupted)`，`!isClaimed(T)`（如单单暂停）必调 `wakeExecutorQueue(E)`**（范围急停因阶段 A 已先冻目标 `open` 单为 `user_paused`，无误放）；迟到 `turn_end(aborted)` 幂等忽略 |
| `open / running / blocked` | 用户显式取消（`ria_chat_stop(mode='cancel')` 或 `ria_chat_tickets.actions[cancel]`） | `cancelled` | `running` 持 `withTicketLock(T) → withExecutorLock(E)` 非阻塞调 `driver.cancel({ removeMessageIds, stopBackgroundIds: T.backgroundWorkIds, abortTurn: !(scope === 'ticket' && activeVerdicts.has(T)) })` + **遍历结清内存 `LiveDecisionSlot` 全部挂起槽位**；**若命中 `activeVerdicts`，须在落库 `cancelled` 的同一次同步事务内将 `lastObservedSeq` 推进至 `Math.max(lastObservedSeq, entry.endSeq)`（凡 `entry.endSeq != null`）、移出 `activeVerdicts`，随后若结算窗内曾暂停消费 `seq > entry.endSeq` 事件即执行一次 `replaySince(lastObservedSeq)` 回补防滞留**；同步置 `reviewedBy='user'`、核销 `continued_questions`，若为系统内部 `inspector: true` 单则回收临时只读会话（`archive({ permanent: true })`）；严格执行槽位释放不变量：`open` 或 `!isClaimed(T)` 取消必调 `wakeExecutorQueue(E)`，`isClaimed(T)` 取消将未冻结同 `E` 就绪排队单转 `blocked(executor_interrupted)`；迟到 `turn_end(aborted)` 幂等忽略 |
| `failed / cancelled` | 用户显式 `reopen`（**护栏：未被任何已生效 `follows` 指向**） | `open` | 保留历史 `attempts[]` 与上一轮 `latestReply`（直至下轮 `turn_end` 覆写），清当前 `resolution` 与 `reviewedAt`，可附 `retryNote`（下轮以 `trigger='reopen'` 派发，派生 `autoRetryCount(T)` 自然归零）；**选人前置优先于 Phase B P1..P6（含 `dispatchSpec`）**：默认先复用 `attempts.at(-1).executorId`（原存活、仍纳管 `dispatch / observe`、`exact (driverId, cwd)` 匹配、沙箱与图片能力兼容且用户未要求换人），不满足时才回落 Phase B P1..P6 并立即进入派发判定 |

> **统一槽位释放不变量（所有 `running` 退场与 `observedSlot` 释放必须严格三选一）**：
> 1. 目标会话 **`archived / closed`**：同 `E` 就绪 `open(executorId=E)` 排队单全清 `executorId=null` 转 `blocked(environment, 'environment_lost')`；
> 2. **`isClaimed(T)` 且结果 ∈ `{failed, cancelled, blocked}`**（现场可能半成品或用户接管）：同 `E` 未被阶段 A 冻结的就绪 `open` 排队单全清 `executorId=null` 转 `blocked(user, 'executor_interrupted')`；
> 3. 其余一切释放（`done`、**`!isClaimed(T)` 暂停/取消**、`observedSlot → ignore`）：**必调 `wakeExecutorQueue(E)`**（保证零定时器体系下队头永不搁浅）。

---

## 3. Executor 会话状态机与单调 `messageId` 匹配（DSH / ACP 对称）

Ria 不篡改任何标准工作会话的系统提示词、工具或配置；`ExecutorDriver` 统一映射底层会话状态，并在执行者侧以 `seq` 单调推进消息匹配：

| Executor 状态 | DSH 标准会话对应事实 | ACP v1 Agent 对应事实 | 与 Ticket 6 状态机的联动 |
|---|---|---|---|
| **`idle`** | 无活跃 Turn 且收件箱空 | 无在途 `session/prompt` | 仅作 Phase B 多候选选人参考；无活跃占位时直接接新单 |
| **`inbox queued`** | `prompt({ mode: 'queue' })` 已入 `next-turn` 收件箱 | *(ACP 立即发起 prompt，直接写入 `claimedAt = now, claimedSeq = baseSeq`，无需伪造待领态)* | 对应 Ticket **`running`（`!isClaimed(T)`）**；未领取被清空触发 `input_discarded` → Ticket 转 `blocked(environment_lost)` |
| **`running`** | `input_committed` 落盘；含后台 `job / subagent` 异步工作与唤醒回合 | Driver 发起 `session/prompt` 流式消费 `session/update`（内部追跑完本单 `pendingSteers` 再发最终 `turn_end`） | 单调匹配 `dispatchMessageId` 置 **`claimedAt = now, claimedSeq = seq`**（此前忽略一切 `turn_end`）；命中 `pendingMessageIds` 逐条移除；`turn_end` 登记内存 `activeVerdicts` 并释放 `executorLock(E)`（保槽至 `TurnVerdict` 落库；若判 `waiting_background` 记入 `backgroundWorkIds` 留驻 `running` 等待 `background_settled` 或唤醒） |
| **`wait_approval`** | `approval/request` 或 `user-questions/request` waterfall 挂起 | `session/request_permission` / `elicitation/create` 挂起 | Supervisor `LiveDecisionSlot` 协调：低风险由轻量 LLM `allow_once` 放行；需人工拍板在内存槽位按 `requestId` 维护实时多端竞速投影（支持同 Turn 并行多待批项，不写 `ticket_events`），决策、超时或转 `continued_questions` 后移出内存槽位回 `running` |
| **`archived / lost`** | `meta_changed(archived=true)`、`session/disposed`、重启中断 | 子进程 `exit / error / stdout close` 或显式 `close` | 系统内部 `inspector: true` 临时只读会话在终态落盘后自动回收，业务会话归档由 `Plan` + `ria_chat_session` 显式编排；实时 `meta_changed(archived=true)` 或启动 `probe==='archived'` 自动置 `mode='unfollowed'`（其余 `title / cwd / sandboxMode / model` 变化同步更新 `executors` 表，绝不对 `unreachable` 误退管）；非预期终止触发 `replaySince` 回补或转 `blocked(environment_lost)` |

### 3.1 极简单调匹配器规则（`pendingMessageIds` + 驱动层封装传输差异）

每个 Executor 仅维护活跃单的 **`currentAttempt(T)`（`attempts.at(-1)` 中的 `dispatchMessageId / claimedAt / claimedSeq`）** 与 **`pendingMessageIds: string[]`**：

1. **派发入槽**：`open → running` 时先向 `pending_dispatches` 控制表记意图，投递成功后同事务清零并提交 `ticket.dispatched`（新建 `AttemptRecord(dispatchMessageId = M_d, claimedAt = null, claimedSeq = null)`、`pendingMessageIds = [M_d]`；ACP 投递即开始，可同步写入 `claimedAt = now, claimedSeq = baseSeq`、`pendingMessageIds = []`）；
2. **`steer` 入槽**：在 `withTicketLock(T) → withExecutorLock(E)` 内确认不在内存 `activeVerdicts` 中后，调用 `driver.steer(E, message, { messageId: M_s, afterMessageId: currentAttempt(T)?.dispatchMessageId ?? undefined })` 并将 `M_s` 追加到 `pendingMessageIds`：
   - **`DshSessionDriver` 内部自适应**：查本地 `agent.inbox.nextTurn` 投影决定 `queue`（`afterMessageId` 仍在队待领，不打断前序人类回合）或 `steer`（执行中/后台等待间隙即时插入，自带 `requestId` 幂等去重与冷会话恢复）；
   - **`AcpDriver` 内部封装**：将 `M_s` 记入驱动层 `pendingSteers[]`，当前 `session/prompt` 返回时在驱动内部继续追跑完所有 `pendingSteers[]`，全部完成后才发出最终 `turn_end`；
3. **按单调 `seq` 消费事件**：
   - `input_committed(messageId)` 命中 `M_d` → 提交 `ticket.claimed`：从 `pendingMessageIds` 移除 `M_d`，置 `attempts.at(-1).claimedAt = now, claimedSeq = event.seq`；
   - `input_committed(messageId)` / `input_discarded(messageId)` 命中 `M_s` → 从 `pendingMessageIds` 移除 `M_s`；
   - `meta_changed` → 实时同步更新 `executors` 表的 `title / cwd / sandboxMode / model`（仅当 `event.seq != null` 时推进 `lastObservedSeq`；若 `archived === true` 自动置 `mode = 'unfollowed'`；**若 `cwd` 变更**：立即将 `E` 上不匹配新目录的 `open(executorId = E)` 排队单解绑清 `executorId = null` 转 `blocked(environment_lost)`、清旧工作区自动 `tags=[]` 与 `profiledAt=null`（保留用户锁定 `posTags / negTags`），若 `(E.driverId, newCwd)` 不在已纳管工作区中自动降级 `dispatch → observe` 并通知 Chat，杜绝静默跨仓接自动派单）；
   - **`wakeExecutorQueue(E)` 派发前 0 LLM 统一前置核验**：每次从 `open(executorId = E)` 唤醒队头 `T` 前，在锁内校验 `!archived`、`E.cwd === T.workspaceCwd`、`!(T.accessMode === 'write' && E.sandboxMode === 'read-only')` 且（若 `T.attachments` 含图片）`driver.capabilities.supportsImages === true`；任一漂移违背即清 `executorId = null` 转 `blocked` 通知 Chat（绝不派错目录、派进只读会话或强塞不支持图片的驱动）；
   - `turn_end` 到达时按**回合归属 + `pendingMessageIds`** 判定：
     - 若 `!isClaimed(T)`（本单尚在收件箱待领）→ **一律忽略该 `turn_end`**（含 `aborted / error / interrupted`）；
     - 若 `isClaimed(T)` 且 `stopReason === 'interrupted'` → 确定性落 `blocked(blockerCode='environment_lost')`（不误作正常完成送 `TurnVerdict`）；
     - 若 `isClaimed(T)` 且 `pendingMessageIds` 非空且非 `aborted` → **暂缓结算、保持 `running`**；
     - 若 `isClaimed(T)` 且 `pendingMessageIds` 为空（或 `aborted`）→ **冻结从 `currentAttempt(T).claimedSeq` 到本 `turn_end.seq` 的区间快照（含 `event.activeBackground` 与 `deliverables`）、将 `T` 登记入内存 `activeVerdicts`（保持占槽防后单冲入，不写 DB、不推进持久化 `lastObservedSeq` 且暂停消费 `seq > snapshot.endSeq` 新领域事件）、立即释放 `executorLock(E)`**，转交锁外 `TurnVerdict` 结算。

### 3.2 双状态机核心联动流（ASCII 速览）

```text
   [Chat / 急停事件] (steer / pause / cancel / respond / reopen / Follow)
          │
          ▼
  ┌───────── Ticket 子系统状态机（6 稳态 · state.sqlite 唯一事实源） ──────────┐
  │  (同Executor有占位→记executorId留open按createdAt自然FIFO排队)             │
  │                                                                            │
  │   open ──(投递成功)──▶ running (claimedAt / bgJobs; 内存 activeVerdicts)   │
  │    │ ▲ ▲                   │              │                   │            │
  │    │ │ │ (0ms极简续跑≤1)   │(清队/归档/   │(中止/pause/       │(turn_end   │
  │    │ │ └───────────────────┼──────────────┘ 异常)             │ 锁外Verdict│
  │    │ │ (无Follow reopen)   ▼                                  │ 保槽落库)  │
  │    │ ├─────────── blocked (纯卡点,不占Turn) ◄─────────────────┼───────────┤
  │    │ │              │   │        ▲                            ▼            │
  │    ▼ │              │   │        │(事后归因)           done (唯一硬终态)   │
  │  failed ◄───────────┼───┼────────┼─────────────────┐                       │
  │    ▲                │   │        │                 │                       │
  │    └────────────────┼───┘  (Follow统一收口)        │                       │
  │  cancelled ◄────────┴──────────────────────────────┘                       │
  └───────┬──────────────────────────▲──────────────────────────▲──────────────┘
          │ queue投递/steer          │ 单调seq匹配/事件流       │ observedSlot/事后归因
          ▼                          │                          │
  ┌───────┴──── Executor 会话状态机（极薄无侵入 DSH / ACP 对称） ──────────────┐
  │  idle ──▶ inbox queued ──▶ running ⇄ wait_approval        archived / lost  │
  │   ▲                          │                                   ▲         │
  │   └──── turn_end(回空闲) ────┘                                   │         │
  └──────────────────────────────▲───────────────────────────────────┴─────────┘
                                 │                                   ▲
                       [用户直接介入目标会话]                 [系统异常终止]
                (直发新任务/抢批/中止/插临时活/续跑)        (重启/崩溃/静默掉idle)
```

---

## 4. 单向毫秒级双锁与防死锁铁律（0 LLM 持锁）

保留**单向嵌套双锁 `withTicketLock(ticketId) → withExecutorLock(executorId)`**（外围计划控制面 `withPlanLock(planId)` 严格外置构成三层单向偏序 `plan → ticket → executor`），使工单状态机的并发安全**完全自洽、不依赖其他模块的原子性假设**；同时用 **3 条防死锁铁律**从数学上保证 100% 无环、零死锁：

1. **单向锁序铁律**：严格只允许 `withPlanLock(P) → withTicketLock(T) → withExecutorLock(E)`；Executor 入站事件消费（`onExecutorEvent`）**仅持 `withExecutorLock(E)`，严禁在持有 `executorLock` 或 `ticketLock` 期间反向获取外层锁**；
2. **每层至多 1 把锁铁律**：任意一次异步调用链同一时刻**每层至多持有 1 把锁**（禁止嵌套获取两把 `planLock`、两把 `ticketLock` 或两把 `executorLock`；涉及多张工单的复合落库——如 `commitTicketBatch`、Follow 批标已阅、批量冻结 `open`——全部在 0 `await` 同步 SQLite 事务内原子完成）；
3. **零 LLM + 非阻塞 + 运行时断言铁律**：两把锁内严禁任何 LLM 调用与阻塞等待不可中断工具；锁管理器借助 `AsyncLocalStorage` 追踪当前协程持锁上下文，**任何违反锁序或超额嵌套获取锁的调用在运行期与单测中立即 `throw` 暴露**。

| 临界区 | 并发控制方式 | 内部允许的操作 | 持锁时长 |
|---|---|---|---|
| **派发 / `steer` / 瞬态原槽重试 / `TurnVerdict` 落库 / `observedSlot.resume_existing` / `running` 态 `pause·cancel` / `inspector` 回收** | **`withTicketLock(T)` → `withExecutorLock(E)`** | 重读复核 `T.status & T.version`（含 `observedSlot` epoch/目标卡点校验）、检查 `E` 活跃占位或 `probe(E).activeBackground`、写/清 `pending_dispatches`、宿主非阻塞短 RPC（`dispatch / steer / cancel / archive`）、同步 SQLite 写入及结算窗内事件回补 | 毫秒级（**0 LLM、绝不等待不可中断工具**） |
| **Executor 入站事件消费**（`input_committed / input_discarded / turn_end / background_settled / meta_changed / anomaly / closed`） | 仅 **`withExecutorLock(E)`**（严禁反向嵌套 `ticketLock`） | 对已同步落库的带 `seq` 事件推进 `lastObservedSeq`（无 `seq` 带外信号与 `activeVerdicts / observedSlot` 异步未决窗绝不推进）并更新 `pendingMessageIds`；`activeVerdicts` 占槽期暂停消费 `seq > snapshot.endSeq` 领域事件；`meta_changed` 同步 `executors` 并执行变目录解绑；`turn_end` 冻结快照、登记内存 `activeVerdicts`（保槽）并立刻释放锁 | 毫秒级（**0 LLM**） |
| **`TurnVerdict` / 实时分类 / 事后归因 LLM** | **完全无锁** | 对冻结快照异步调用无会话 LLM | 秒级（绝不堵 `E` 上任何事件或审批） |
| **事后归因落库 & 非 `running` 单单变更（`open / blocked / failed / reopen`）** | 仅 **`withTicketLock(T)`** + 同步事务 `version` 校对 | 复核 `T.status & T.version`，同步事务原子提交；释放锁后按需触发 `wakeExecutorQueue(E)`（另进双锁派发或内部 `inspector` 回收） | 毫秒级（**0 LLM**） |

---

## 5. 用户直发任务自动建单（`origin='observed'`）与 `observedSlot` 6 条防竞态机制

> **产品定型备注（永久生效，勿再提案删除）**：用户在已纳管原生会话（`dispatch` 与 `observe` 均适用）直接发送实质任务时，从 `input_committed(origin='human' | 'ria_forward')` 阶段即刻自动建 `origin='observed'` 工单（实时进看板、挂审批、追踪并结算）是**已明确确认的核心产品体验**。系统通过下述 `observedSlot` 6 条防竞态机制保证并发安全与零死槽。

### 5.1 实时监听建单（`input_committed` 阶段）与 `observedSlot` 数据结构

```ts
interface ObservedMessage {
  msgId?: string
  seq: number
  text: string
  origin: 'human' | 'ria_forward'    // 区分用户原生直发 vs ria_chat_forward（仅 'human' 在未建单或追加 steer 时推送 session_user_message）
}

interface ObservedTurn {
  messages: ObservedMessage[]        // messages[0] 为本回合首条锚定消息；messages.slice(1) 为同回合连发补充/steer 消息
  endedSnapshot: TurnEndSnapshot | null // 若本回合已 turn_end，直接缓存冻结快照
}

interface ObservedSlot {
  epoch: number                      // 递增代际号；unfollow/急停递增并 abort，防晚归分类建幽灵单
  abort: AbortController             // 取消进行中的分类 LLM
  turns: ObservedTurn[]              // turns[0] 为当前分类回合；turns.slice(1) 为分类未返期间早到的后续回合保序 FIFO 队列
}
```

### 5.2 六条确定性防竞态机制

1. **极薄规则预过滤 + 回合 `endedSnapshot` 缓存（消除日志切片与重复 LLM 竞态）**：
   - **严格消息源门控与用户中途 `steer` 监听边界（仅听落盘 `input_committed`，零撤回噪音）**：用户原生直发与中途 `steer` 统一在被模型步骤真正领取落盘时由驱动发出 `input_committed(origin='human')`（不监听更早的 `agent/inbox/spliced` 入队瞬间，避免把用户在 QueueDock 中途编辑或撤回的草稿误报给 Chat，确保与模型实际收到的输入 100% 一致）。仅响应 **`isEnrolled(E)`**（`E.mode !== 'unfollowed'`）的会话（防止已取关但正收尾老单的会话期间误建新 `observed` 单或继续旁听）；宿主内部唤醒消息（`origin === 'internal'`，如 `tool-jobs / subagent-settled / schedule`）直接忽略，100% 免疫误建单；
     - 若 `E` 当前**已有 `running` 单 `T` 且 `T` 不在 `activeVerdicts` 结算窗内**（若 `T` 在 `activeVerdicts` 中则按 §1.4 暂停消费，交 `TurnVerdict` 结算后的 `replaySince` 归入新回合，绝不误标为旧单 `steer`），收到 **`origin === 'human'`** 的原生直发 / `steer` 插话（排除 Chat 自己的 `ria_dispatch / ria_steer / ria_forward`）：不干扰在跑工单、不建新单，**立即按 `isClaimed(T)` 精确归属推送 `session_user_message`**：
       - **`isClaimed(T) === true`**（本单已领取在跑，该 `steer` 属于 `T` 的当前回合且落入 `[claimedSeq, endSeq]` 快照供 `TurnVerdict` 采信）→ 推送 `session_user_message({ executorId, executorTitle, text, runningTicketId: T.ticketId })`；
       - **`isClaimed(T) === false`**（`T` 尚在 `nextTurn` 待领，该 `steer` 实际属于尚未结束的前序人类回合而非 `T`）→ 推送 `session_user_message({ executorId, executorTitle, text })`（**不附 `runningTicketId`**，不误把前序回合插话归给未开工的 `T`）；
     - 仅当 `E` 当前无 `running` 单且满足 `origin === 'human' || origin === 'ria_forward'` 时进入 `observedSlot` 流程（**进入分类窗期间不推进持久化 `lastObservedSeq`，直至 `turns[0]` 落地提交**）；
   - **兼顾 `blocked(blockerOwner='user')` 原地续跑、完整字段产出与未建单即时通知**：向轻量分类 LLM 一并传入 `E` 当前全部 `blockerOwner(blockerCode) === 'user'` 的 `blocked` 工单清单（含 `ticketId, version, blockerCode, blockerMessage`），输出 **`resume_existing(ticketId) | new_task(goal, topicTitle, accessMode, acceptance?) | ignore`**（`new_task` 确定性字段补齐：`driverId=E.driverId, workspaceCwd=E.cwd, executorId=preferredExecutorId=E.executorId, inspector=false, planId=null, planNotes=null, follows=[], followAppliedAt=null`；`accessMode` 不确定时 Fail-closed 取 `'read'` 以保审批硬护栏）；**仅当 `E` 上不存在 `blockerOwner === 'user'` 的 `blocked` 工单时**，才跳过极短确认词/纯标点（如「好」「ok」「谢谢」，若 `origin === 'human'` 则**立即向 Chat 推送 `session_user_message`**，并留待 §5.3 事后归因与原样 `session_reply`）；只要 `E` 上挂着等用户回复的 `blocked` 单，哪怕用户只回「A」「go」「继续」也立即进入实时分类；
   - **分类落地的知情收口（涵盖同回合追加 `messages.slice(1)` 中途 `steer` 零遗漏，不改 `session_reply`）**：
     - 判 **`ignore`**（含异常降级或下述 `resume_existing` 双锁版本漂移降级）且 `isEnrolled(E)` 时：凡 `turns[0].messages` 中 **`origin === 'human'`** 的消息（精确排除 Chat 自己转发的 `ria_forward` 消息），立即推送 **`session_user_message`** 通知 Chat；
     - 判 **`new_task / resume_existing`** 成功落地 `T` 时：在提交 `ticket.created / ticket.dispatched` 的**同一次同步事务内推进 `lastObservedSeq = Math.max(lastObservedSeq, turns[0].messages.at(-1).seq)`**（若 `turns[0].endedSnapshot === null`，即清空 `observedSlot`，水位已对齐至最新落盘用户消息，崩溃重启不重复推送 `session_user_message`；若 `turns[0].endedSnapshot !== null`，因严格有 `messages.at(-1).seq < endedSnapshot.endSeq`，水位精确停在 `endedSnapshot.endSeq` 之前以保障重启 `replaySince` 必重放该 `turn_end`）；首条 `messages[0]` 走 Ticket 通知（不发 `session_user_message`，互斥不重复）；若分类期间 `turns[0].messages.slice(1)` 曾收集到用户中途 `steer`（`origin === 'human'`），**须立即为这些追加消息补推 `session_user_message({ executorId, executorTitle, text, runningTicketId: T.ticketId })`**（同时它们已自然落在 `[claimedSeq, endSeq]` 快照区间内供 `TurnVerdict` 采信），彻底消除分类窗口期 `steer` 的知情盲区；
   - 若分类返回前本回合已到 `turn_end`：`onExecutorEvent` 在 `executorLock(E)` 内见 `observedSlot != null`，直接把冻结快照写入末尾尚未结束的 `turns.at(-1).endedSnapshot` 暂不触发事后归因，待 `turns[0]` 分类返回后一次性收口（若判 `new_task / resume_existing` 则建/恢复单并同事务推进 `lastObservedSeq = Math.max(lastObservedSeq, turns[0].messages.at(-1).seq)`、同锁登记内存 `activeVerdicts(endSeq = turns[0].endedSnapshot.endSeq)` 并将现成 `turns[0].endedSnapshot` 交给 `TurnVerdict`，**同时立刻清空 `observedSlot`——因为 `turns.slice(1)` 的持久化日志事件已完整落在 `endedSnapshot.endSeq` 之后，将由 `TurnVerdict` 结算时的单次 `replaySince(snapshot.endSeq)` 精确无重消费**；若判 `ignore` 则先推送上述未建单 `session_user_message`、推进 `lastObservedSeq = Math.max(lastObservedSeq, turns[0].endedSnapshot?.endSeq ?? turns[0].messages.at(-1).seq)` 并尝试 §5.3 事后归因，仍未被任何工单收录时按原样规则由 `session_reply` 将该轮执行者回复转告 Chat，再 `turns.shift()` 消费后续回合）。
2. **分类期间占槽保护（防 Ria 并发新单冲入）**：
   - `hasActiveOccupancy(E)` 定义为 **「DB 存在 `E` 的 `running` 单 或 内存存在 `observedSlot(E)`」**；
   - 分类未决期间，新派往 `E` 的 Ria 工单稳态留在 `open(executorId=E)` FIFO 排队；分类判 `new_task / resume_existing` 时工单切入 `running` 无缝接管槽位；分类判 `ignore` 时 `turns.shift()`：若 `turns` 非空则按序消费下一个待分类回合，否则释放 `observedSlot` 并**立刻调 `wakeExecutorQueue(E)`** 放行排队单。
3. **防连发消息覆盖与跨回合保序排队（统一 `turns[]`）**：
   - `observedSlot` 存活且 `turns.at(-1).endedSnapshot === null` 时，同回合再到达的 `input_committed(origin='human' | 'ria_forward')` 直接追加至 `turns.at(-1).messages[]`，**绝不覆盖原槽、绝不重开第 2 个并发分类 LLM**（单工单在途不变量下同回合最多归入 1 张单；若同回合多条消息各自指向不同 `blocked` 单产生歧义则退给 §5.3 轻提示用户）；
   - 若 `turns.at(-1).endedSnapshot != null`（上轮已结束但分类未返）时又到达后续新回合的 `input_committed`，直接向 `turns[]` 推入新的 `ObservedTurn`，绝不因多个快回合连发覆盖丢失快照；待 `turns[0]` 收口（`new_task / resume_existing` 结算或 `ignore`）后 `turns.shift()` 按 FIFO 出队消费，严格保序。
4. **`slotEpoch` + `AbortController` + 目标工单版本与双锁复核（防幽灵单与并发抢占）**：
   - `unfollow(E)`、急停 `E` 或会话 `closed` 时，在 `withExecutorLock(E)` 内递增 `epoch`、调 `slot.abort.abort()` 并清除尚未落单的内存 `observedSlot`（防止晚归分类新建旁听单）；对于 `unfollow(E)`，**所有已有在途工单统一处理不分叉**——已建出的 `origin='observed'` 在跑旁听单与已派工单一样继续延长监听直至结算交付，**延长监听期间（`!isEnrolled(E) && hasActiveTickets(E)`）仅处理归属已有活跃工单的事件与交互，与已有工单无关的消息/回复一律不建单、不事后归因、不转发 `session_user_message / session_reply`**；
   - 晚归分类结果落地时严格遵循防死锁锁序与前置复核：
     - 若判 `resume_existing(T)`：按铁律获取 **`withTicketLock(T) → withExecutorLock(E)`**，在双锁内同时复核 `slot.epoch === capturedEpoch && isEnrolled(E) && !hasRunningTicket(E)` **以及 `T.status === 'blocked' && blockerOwner(T.blockerCode) === 'user' && T.version === capturedVersion`**（防止分类期间 Chat 已经恢复、取消或暂停 `T`）；任一项漂移则安全降级按 `ignore` 收口；
     - 若判 `new_task`：在 `withExecutorLock(E)`（含同步写入事务）内复核 `slot.epoch === capturedEpoch && isEnrolled(E) && !hasRunningTicket(E)`，不符则直接丢弃。
5. **严格 `try / finally` Fail-safe（绝不泄漏死槽）**：
   - 分类 LLM 报错、超时或输出非法 JSON 时，确定性降级走 `ignore` 路径处理 `turns[0]`（若仍 `isEnrolled(E)` 且含 `origin === 'human'` 消息则补发 `session_user_message`；如已有 `turns[0].endedSnapshot` 则顺接事后归因/原样 `session_reply`，继而消费 `turns` 后续回合或释放槽位并调 `wakeExecutorQueue(E)`），严禁槽位卡死导致 `E` 永久不可派发。
6. **审批/问答独立按 `executorId` 桥接（无惧分类未返窗口）**：
   - 审批与问答引擎（`LiveDecisionSlot`）按 `executorId` 独立运转（受 `isBridgeActive(E)` 门控）：分类未返回时 `ticket === null`，按该会话常规策略（`dispatch` 正常评估、`observe` 按全局开关 `settings.observeAutoApprove` 门控）照常桥接（若期间 `askTimed` 超时转 `continued`，`continued_questions` 允许 `ticketId = null` 落表）；分类一旦建单/恢复入 `running`，内存槽位即关联至该 `running` 工单供看板与 Chat 实时展示，并顺带为本回合 `ticketId = null` 的 `continued_questions` 回填 `ticketId`（不写 `ticket_events`）。

### 5.3 无侵入事后归因（`turn_end` 兜底）
- **触发条件**：仅当非 Ria 回合落入 `ignore`（含规则预过滤跳过的「继续」等短句）且 `E` 上存在候选工单（**所有 `blocked` 工单 + 最近 1 张未被已生效 `follows` 指向的 `failed` 工单**；无候选 O(1) 跳过，**0 LLM**）时触发——绝不与 §5.1 已绑定回合重复调用；
- **锁外 1 次归因裁决（复用 `TurnVerdict` 扩展 `unrelated` 分支）**：
  - **`unrelated`**（如用户插入的临时杂活）→ 候选工单原封不动，零写入、零打扰；
  - **`done` / `failed` / `blocked`** → 同步事务复核 `version` 未变后推进状态、追加 `attempts[]`（标注 `trigger: 'human_direct'`）；若为 `done` 自动唤醒同 `E` 排队单并通知 Chat（附关联 `Plan`）；
  - **多单模糊歧义** → Fail-closed 保持不动，仅在 Chat 轻提示一句请用户确认。

---

## 6. 三类外部介入与系统异常终止处理矩阵

| 类别 | 具体场景 | 底层信号 / 检测机制 | 确定性收口行为（零定时器） |
|---|---|---|---|
| **Chat 异步事件插入** | 执行中追加提示（`steer`） | `ria_chat_tickets(actions: [steer])` → Gate 核验 | `withTicketLock(T) → withExecutorLock(E)` 复核 `running && !activeVerdicts.has(T)`，将 `M_s` 加入 `pendingMessageIds` 并调 `driver.steer()`；已在 `activeVerdicts` 结算中则干净拒绝提示改开 Follow |
| **Chat 异步事件插入** | 远程审批 / 提权 / 回答提问与 `continued` 迟到补答 | `ria_chat_respond` | 前台槽位走 Supervisor `LiveDecisionSlot.trySettle()` 同步 CAS，胜出后 `downstreamAbort.abort()` 撤回原生 UI 弹窗并移出内存槽位；`continued` 迟到补答查 `continued_questions`：原单 `running` 直接补答，原单 `blocked` 且 `E` 空槽时补答并确定性原地拉回 `running`，若 `E` 正在跑其他工单 `T2` 则拒绝直插防串台 |
| **Chat 异步事件插入** | 暂停 / 紧急全停（`pause`） | **`ria_chat_stop(mode='pause')`**（目标精确时走 0 LLM 硬规则快门禁） | 阶段 A 在**单次同步 SQLite 事务**内一并将受影响工单关联及当前执行中（`trigger == null \|\| trigger.firedAt != null`）的 `active Plan` 置为 `paused` 并冻结目标 `open` 单防抢跑（零崩溃撕裂窗；若被暂停计划仍持有未清除的 `scheduleId`，按 `planId` 顺序持 `withPlanLock(P)` 异步置 `active: false`；尚处 `firedAt === null` 且无在跑单的未来计划不静默抹除，在回执中提示），随后逐个持 `withTicketLock(T) → withExecutorLock(E)` 非阻塞调 `driver.cancel({ removeMessageIds, stopBackgroundIds: T.backgroundWorkIds, abortTurn: !(scope === 'ticket' && activeVerdicts.has(T)) })` 发射中止 + 清收件箱 + 终止本单追踪后台工作（job/subagent）+ **结清全部内存 `LiveDecisionSlot` 弹窗**，若命中 `activeVerdicts` 同事务推进 `lastObservedSeq` 至 `entry.endSeq`、移出 `activeVerdicts` 并按需 `replaySince` 回补窗内暂停事件，立刻落 `blocked(user_paused)` 释放双锁（含只读摸底/反思单，不归档）；`!isClaimed(T)` 必调 `wakeExecutorQueue(E)`，`isClaimed(T)` 将未冻结同 `E` 排队单转 `blocked(executor_interrupted)`；迟到 `turn_end(aborted)` 幂等忽略 |
| **Chat 异步事件插入** | 取消未终态单（`cancel`） | `ria_chat_stop(mode='cancel')` 或 `ria_chat_tickets.actions[cancel]` | `open` 持 `ticketLock` 同步事务取消；`running` 持 `withTicketLock(T) → withExecutorLock(E)` 非阻塞调 `driver.cancel({ removeMessageIds, stopBackgroundIds: T.backgroundWorkIds, abortTurn: !(scope === 'ticket' && activeVerdicts.has(T)) })` + **结清全部内存 `LiveDecisionSlot` 弹窗**，若命中 `activeVerdicts` 同事务推进 `lastObservedSeq` 至 `entry.endSeq`、移出 `activeVerdicts` 并按需 `replaySince` 回补窗内暂停事件，同步置 `reviewedBy='user'`、核销 `continued_questions`；若为系统内部 `inspector: true` 单则回收临时只读会话；`open` 或 `!isClaimed(T)` 取消安全 `wakeExecutorQueue(E)`，`isClaimed(T)` 取消将未冻结同 `E` 就绪排队单转 `blocked(executor_interrupted)`；迟到 `turn_end(aborted)` 幂等忽略 |
| **Chat 异步事件插入** | 恢复 `failed / cancelled` 原单 | `ria_chat_tickets(actions: [reopen])` | 护栏：未被已生效 `follows` 指向 → 回 `open`，保留 `attempts[]` 与上一轮 `latestReply`（下轮以 `trigger='reopen'` 派发，`autoRetryCount(T)` 自然归零），选人前置优先于 Phase B P1..P6 复用 `attempts.at(-1).executorId` 原存活 Executor |
| **Chat 异步事件插入** | 下达 Follow 新单 / 停老单换方案 | `ria_chat_tickets({ create?, actions? })` | 建单期不改老单；新单先写 `pending_dispatches` 再 `driver.dispatch` 投递成功、同事务删 `pending_dispatches` 提交 `ticket.dispatched` 切 `running`（`currentAttempt` 记 `claimedAt=null, claimedSeq=null`）+ 执行期原子 Follow：上游统一置已阅（`reviewedBy='auto_thread'`），老 `blocked` 单统一收口为 `cancelled(superseded_by_follow)` 并核销 `continued_questions` 中残留待答项 |
| **用户直接介入目标会话** | 在原生会话直发新任务 / 未建单消息 / 中途 `steer` 插话 | 领取落盘后的 `input_committed(origin='human' \| 'ria_forward')`（仅听 `user/message`，不听未生效 `inbox` 入队草稿） | §5 `observedSlot` 实时分类：判 `new_task / resume_existing` 则建/续单直入 `running`（`currentAttempt` 记 `claimedAt=now, claimedSeq=messages[0].seq`）并通过 Ticket 通知 Chat（分类窗内 `turns[0].messages.slice(1)` 收到的 `origin='human'` 中途 `steer` 同步补推 `session_user_message(..., runningTicketId)`）；凡用户原生直发或中途 `steer`（`origin='human'`，不含 `ria_forward`）未建单（短词预过滤、`ignore`、降级或 `running` 期插话），立即经 `session_user_message` 通知 Chat（仅在 `isClaimed(T)` 时附 `runningTicketId`，未领期插话属前序回合不误标）；`TurnVerdict` 必以 `[claimedSeq, endSeq]` 内用户中途 `steer` 修正后的最新意图为准（回复侧保持 Ticket / `session_reply` 原样不变） |
| **用户直接介入目标会话** | 原生 Web UI 抢先点审批/问答 | `LiveDecisionSlot` 同步 CAS | 原生 UI 胜出锁定 `winner='native_ui'`，撤回 Chat/看板卡片；Chat 迟到调用返回 `already_decided` |
| **用户直接介入目标会话** | 中止当前 Turn → 插临时杂活 → 说「继续刚才的任务」 | `turn_end(aborted)` + 后续非 Ria `turn_end` | 中止瞬间原单转 `blocked(turn_aborted)`（同 `E` 就绪 `open` 排队单自动转 `blocked(executor_interrupted)`）；临时杂活归因 `unrelated` 零误触；续跑完成后经 §5.1 / §5.3 事后归因推进 `blocked → done` 并唤醒排队单、通知 Chat（如带 `planId` 则附带关联 `Plan`） |
| **用户直接介入目标会话** | 清空收件箱 / 会话改元信息或归档 | `input_discarded` / `meta_changed` | `meta_changed` 实时同步 `executors` 的 `title / cwd / sandboxMode / model`（`cwd` 变更立即解绑不匹配 `open` 排队单、清旧自动 `tags / profiledAt`，新目录未纳管时降级 `observe` 并通知 Chat；`sandboxMode` 变更受 `wakeExecutorQueue` 0-LLM 前置核验兜底）；`input_discarded` 或 `meta_changed(archived=true)` 立即感知并转 `blocked(environment_lost)` 通知 Chat；明确 `archived` 时自动将该执行者置 `mode='unfollowed'`（保留历史与标签，绝不对 `unreachable` 误退管） |
| **系统异常终止** | 会话静默掉回 `idle / error` 且未发 `turn_end` | `anomaly('idle_without_turn_end' \| 'error')`（无 `seq`，不推进 `lastObservedSeq`，记 `supervisor-events.jsonl`） | 立即事件驱动 `replaySince(lastObservedSeq)` 回补：日志有 `turn_end` 补结算（`interrupted` 直落 `environment_lost`），真中断转 `blocked(environment_lost)` |
| **系统异常终止** | `dsh web` 重启或远程驱动重连 | 启动期 `reconcileOnBoot` + 单驱动可复用 `reconcileDriver(driverId)`（非定时轮询） | `reconcileOnBoot` 对已注册驱动逐一调用 `reconcileDriver(driverId)`，远程驱动晚到/闪断重连时由 `ExecutorRegistry.onDriverReady(driverId)` 复用同一原语：① 在线先下发 `syncManagedExecutors`，凡 `probe==='archived'` 自动置 `mode='unfollowed'`（`unreachable` 保持不变）；② **先于 `open` 唤醒扫描 `pending_dispatches` 控制表**：离线 `unreachable` 原地保留绝不误清双发，在线 DSH 按 `dispatchMessageId` 幂等补完 `running`（含 `auto_retry`）+Follow 或清除恢复调度，ACP 未确认一律 Fail-closed 转 `blocked(environment_lost)`；③ 扫描 `running` 单：离线 `unreachable` 保留现场静待重连追平，在线按已落库水位 `lastObservedSeq` 回放喂给单调匹配器（崩溃于 `activeVerdicts` 窗内的未决 `turn_end` 必被补结，`interrupted` 直落 `environment_lost`、核对 `!isClaimed(T)` 的 `pendingInputIds`、核对 `backgroundWorkIds` 对应 `activeBackground`，真中断转 `blocked(environment_lost)`，并按 `inspector = 1 AND inspector_cleaned_at IS NULL` 补齐漏回收的内部临时只读 Inspector 会话）；随后对**无 `running` 单、无 `pending_dispatches` 且无活跃 `observedSlot`** 的在线已纳管会话于 `withExecutorLock(E)` 内将 `lastObservedSeq` 单调对齐至 `probe(E).lastSeq`；④ **唤醒该驱动全部就绪 `open` 单**：对 `open(executorId = E)` 按空闲槽位补调 `wakeExecutorQueue(E)`，同时捞取因崩溃或远端离线滞留的 **`open(executorId IS NULL)`** 工单送入统一派发选人入口；⑤ **Plan 触发器对账与续推（读自 SQLite 轻量 `plans` 表）**：先与 DSH `ctx.schedule` 对账并清理孤儿 `[RIA_PLAN_SCHEDULE]`（若一次性 `schedule` 仍未点火 `firedAt === null` 但宿主已呈 `status==='ended' && lastDelivery != null`，且 `lastDelivery.messageId` 既不在 Chat `inbox` 又未落入 Chat 持久日志，当场在同步事务中将该计划置 `firedAt = now, deliveryMessageId = lastDelivery.messageId` 闭合丢单窗）；对其余 `status='active' && trigger.firedAt === null` 计划补跑 `on_boot`（`armedBootId !== currentBootId`）、已满足条件的 `on_tickets`（含已退化监听告警）及已在线的 `on_driver_ready` 点火；对已可执行（`trigger == null \|\| trigger.firedAt != null`）且**无任何非终态关联单（无 `open / running / blocked`）**的 `active Plan`（含 `trigger == null && linkedTickets.length >= 1` 结算通知丢失、或刚结单即崩溃尚未完成 `Plan` 尾步归档/压缩/恢复权限者，以及 `trigger.firedAt != null` 尚无关联单即遇重启/崩溃者），发送续推提醒到 Chat（`pending / paused` 与仍有 `blocked` 等人回复者绝不误扰）；同时将在线会话的 `probe().continuedQuestions`（含前台等待期崩溃被 DSH `TOOL_OUTCOME_UNKNOWN` 自动转入 `continued` 者，无工单回合允许 `ticketId=null`）与 `continued_questions` 控制表双向对账补齐，跨重启继续走 `answerContinuedQuestion` 承接 |
| **系统异常终止** | ACP 子进程崩溃 / 管道关闭 | 子进程 `exit / error / stdout close` → `closed` | 明确无副作用瞬态崩溃且 `autoRetryCount(T) < 1` 自动重试 1 次（换新会话发完整 `TaskBrief`），否则转 `blocked(environment_lost)` 或 `failed` |
| **系统异常终止** | `TurnVerdict` LLM 超时 / 报错 / 非法 JSON | `TurnVerdict` 异常捕获 | **Fail-closed**：持 `withTicketLock(T) → withExecutorLock(E)` 同步事务确定性落 `blocked(blockerCode='verdict_unavailable')`、清 `backgroundWorkIds`、**同事务推进 `lastObservedSeq = Math.max(lastObservedSeq, entry.endSeq)`（凡 `entry.endSeq != null`）**、移出内存 `activeVerdicts` 释放活跃槽（先按需 `replaySince(lastObservedSeq)` 回补窗内暂停事件，再按槽位释放不变量处理排队单）并附末轮原文，绝不滞留 `running` |

---

## 7. 0ms 极简续跑重试、执行期 Follow 与内部 Inspector 回收协同

1. **0ms 瞬态自动重试（至多 1 次，零定时器，极简续跑不污染上下文）**：
   - 仅限明确瞬态错误（投递瞬态失败、网络/API 429·5xx 导致的 `turn_end(error)`、未产生不可逆副作用的 ACP 进程退出）；业务失败、用户中止、审批拒绝、反问、写操作半截失败绝不自动重试；
   - **极简续跑消息规则**：
     - 触发重试时在 `withExecutorLock(E)` 内先将 `T` 登记入内存 `activeVerdicts` 保持占槽（零空窗防新单/排队单插队），释放锁后立刻进 `withTicketLock(T) → withExecutorLock(E)` 先写 `pending_dispatches` 再完成原槽重派并在单同步事务中删 `pending_dispatches`、提交 `ticket.dispatched`（收口上条 `AttemptRecord` 为 `outcome='transient_error'`、追加 `trigger='auto_retry'` 新尝试，派生 `autoRetryCount(T)` 自然为 `1`）并移出 `activeVerdicts`（不触发 `executor_interrupted`）；
     - **纯派生判定（零额外标志位）**：当 `attempts.at(-1)` 满足 **`outcome === 'transient_error' && claimedAt != null && executorId === E`**（原会话确实已领取过完整 `TaskBrief` 且仍存活复用）时，`brief-builder` 确定性仅发送极简续跑句（如 **`继续完成工单 T-101`** 或 **`继续`**，携带新 `dispatchMessageId` 元数据），零上下文污染；
     - **投递阶段失败**（`claimedAt === null`，原始消息未进会话）或 **更换了新会话**（无原上下文）：发送完整 `TaskBrief`；
   - 每次执行追加轻量 `AttemptRecord = { attemptNo, executorId, dispatchMessageId?: string | null, trigger: 'ria' | 'auto_retry' | 'reopen' | 'human_direct', startedAt, claimedAt?, claimedSeq?, endSeq?, finishedAt?, outcome, error?, summary? }` 供审计：活跃尝试的 `dispatchMessageId / claimedAt / claimedSeq` 唯一存于 `attempts.at(-1)`（经 `currentAttempt(T)` 派生），以 `(executorId, claimedSeq, endSeq)` 作为零拷贝精确区间指针指向执行者原生会话日志按需回查中间消息与工具过程，不把流式片段写进 `ticket_events`（完整最终回复原文写至 `Ticket.latestReply` 与 `ticket.settled` 事件载荷，不在 `attempts[]` 重复双存，供 Chat 如实转告用户与看板展示）。
2. **执行期原子 Follow（先 `driver.dispatch` 投递成功，再同事务落 `running` + `followAppliedAt = now`）**：
   - 锁外现采 `follows` 上游最新结论/末轮回复经 `brief-builder` 渲染入 `DispatchPayload.text` → `withTicketLock(T_new) → withExecutorLock(E)` 内先向 `pending_dispatches` 控制表记意图再调 `driver.dispatch` 确认成功 → 单次同步 `RiaStorage.transaction()` 原子提交：删 `pending_dispatches`、提交 `ticket.dispatched`（`T_new` 置 `running`、`currentAttempt` 记 `claimedAt=null, claimedSeq=null` 并置 `followAppliedAt = now` 冻结 `follows` 生效）→ 所有被 follow 上游（无论 `done / failed / cancelled / blocked`）置 `reviewedBy='auto_thread'`（分叉互不误伤兄弟叶节点）→ 仅 `blocked` 上游统一收口为 `cancelled(superseded_by_follow)` 并核销 `continued_questions` 中残留待答项（**绝不伪造 `done`**）；投递失败删 `pending_dispatches` 对上游零污染；
   - 一旦某张 `failed / cancelled` 工单已被任何已生效 `follows`（`followAppliedAt != null`）指向，其 `reopen` 能力即自动关闭。
3. **内部只读 Inspector 临时会话确定性回收（用户侧收尾归档/压缩/切配置统一归 `Plan`）**：
   - **业务与系统彻底分离**：普通业务工单不设用户侧 `autoArchive` 字段——业务侧的事后归档临时会话（`createdBy === 'ria'`）、压缩上下文（`compact`）、切换/恢复模型与临时改权限后恢复均统一由 **`Plan` + `ria_chat_session`** 编排（工单结算本就要唤醒 Chat 汇报，同一回调回合顺手执行收尾，零额外唤醒且中途可随时修改或取消，重启由 `reconcileOnBoot` 续推未结 `active Plan`）；
   - **系统内部 `inspector: true` 确定性回收**：`onboard`（工作区摸底）与 `audit`（定期反思）两类内部只读任务无 `Plan` 且可能静默完成，由 Supervisor Runtime 在其落入任一终态（`done / failed / cancelled`，含新建会话后首派硬败 `open → failed`）的 `resolution` 事务提交**之后**，经 `withTicketLock(T) → withExecutorLock(E)` 校验 `T.inspector === true && E.createdBy === 'ria'` 且无新活跃单后调 `driver.archive(E, { permanent: true })`（ACP 侧同步执行 `session/close + session/delete` 不污染历史列表）并提交 `ticket.inspector_cleaned` 写入 `Ticket.inspectorCleanedAt = now`；被 `pause` 落非终态 `blocked(user_paused)` 时不回收；重启漏回收由 `reconcileDriver` 按 `inspector = 1 AND inspector_cleaned_at IS NULL AND status IN ('done','failed','cancelled')` 精准补齐。
