# 案例 12：崩溃恢复对账、`observedSlot × deferredEvents` 交错、0ms 自动重试与 ACP 确认式中断续跑

> **典型触发场景**：
> - **崩溃恢复与断线重连**：`driver.dispatch` 刚投递成功（甚至已被执行者领取）尚未提交 `completeDispatch` 时进程崩溃；`activeVerdicts` 结算窗内崩溃；远程 DSH Relay 闪断离线又重连；ACP 驱动重启后失联；一次性 `schedule` 丢单与可执行 `active Plan` 重启续推；
> - **原生直发并发交错与事后归因**：用户在原生会话连续发消息、`observedSlot` 分类未返期间本回合 `turn_end` 与下一回合接踵而至；`activeVerdicts` 结算窗内人类插话；用户在原生会话直接做完此前 `blocked(user_paused)` 或最近 1 张未 Follow 的 `failed` 工单触发 §5.3 事后归因并唤醒排队单；
> - **0ms 原槽自动重试与异常自愈**：派发瞬态 503 重试、`turn_end(limit)` / `max_tokens` / 429 原槽极简续跑句续跑、`anomaly('idle_without_turn_end')` 滞留收件箱摘除补发；
> - **ACP 确认式中断续跑与跨主机多驱动协作**：在 `supportsMidTurnSteer === false` 的 ACP 执行者上经当轮人类确认执行 `interruptAndContinue`，以及本机 DSH + 远程 DSH Relay + ACP 跨主机 `Plan / follows` 协同。
>
> **状态**：已定稿（与 [architecture.md](../architecture.md)、[ticket-executor-sm.md](../core/ticket-executor-sm.md)、[executor-driver.md](../core/executor-driver.md) 同步）

---

## 1. 场景 A：崩溃恢复与远程重连对账（`reconcileDriver` / `reconcileOnBoot`，零定时器）

### 1.1 `pending_dispatches` 崩溃窗与 claim-before-commit 防双发

```text
【窗口 1：普通派发 / auto_retry / reference_delivery 投递后、completeDispatch 提交前进程崩溃】
  · 崩溃现场：state.sqlite 控制表 pending_dispatches 留有
      { ticketId: 'T-601', executorId: 'sess_cheng', dispatchMessageId: 'D-9', payloadJson, commitSeq, dispatchedAt }
      而 tickets 表中 T-601 仍停在 open（或原槽 running 旧 attempt），followAppliedAt 尚未提交。
  │
  ├─ 重启后执行 reconcileOnBoot() → reconcileDriver('dsh')：
  │    1. 在线先同步 syncManagedExecutors；
  │    2. 先于 open 队列唤醒扫描 pending_dispatches：
  │       · 情形 1（消息仍在收件箱）：dispatchMessageId ∈ probe().pendingInputIds
  │         → 直接反序列化 payloadJson + commitSeq 幂等调 completeDispatch()，
  │           同事务删 pending_dispatches、落 ticket.dispatched（含 auto_retry / reference_delivery 字段）、
  │           推进 lastObservedSeq、并原子应用执行期 Follow；
  │       · 情形 2（消息已被会话提前领取，inbox 已空！）：probe().pendingInputIds 不含 D-9，
  │         继续查 replaySince(lastObservedSeq) 发现 input_committed(messageId='D-9')！
  │         → 同样幂等补完 completeDispatch()，随后步骤 3 回放该 input_committed 置 claimedSeq，
  │           **绝不重派双发！**
  │       · 情形 3（收件箱与日志均无 D-9）：删 pending_dispatches；open 单交步骤 6/8 正常重派，
  │         running 单 Fail-closed 落 blocked(environment_lost)。
  │    3. 扫描 running 单按已落库水位 lastObservedSeq 回放：
  │       · 崩溃于 activeVerdicts 窗内的未决 turn_end 因 lastObservedSeq < entry.commitSeq 必被完整重放并补跑 TurnVerdict；
  │       · 按 runningPhase(T) 核验 unclaimed / waiting_background / steering / executing 残局（如 steering 队列丢失且会话 idle → blocked(environment_lost)）；
  │    4. 双向对账 continued_questions（补齐时优先关联该执行者已领取 running 单，否则 ticketId = null）；
  │    5. 空闲无占槽且无 pending_dispatches 的在线纳管会话，于 executorLock 内将 lastObservedSeq 对齐 probe.lastSeq；
  │    6. 唤醒全部 open(executorId = E) 队头 + 捞取 open(executorId IS NULL) 搁浅单；
  │    7. InspectorLifecycle 补清理 inspector=1 AND inspector_cleaned_at IS NULL 的终态临时只读会话；
  │    8. PlanTriggerEngine.reconcilePlansOnBoot(currentBootId)：
  │       · 补禁用 paused 计划的宿主 scheduleId；
  │       · 补救 status='ended' && lastDelivery 未落入 Chat 日志的一次性 schedule 丢单窗；
  │       · 点火符合条件的 on_boot / on_tickets / on_driver_ready 计划；
  │       · 对已可执行（trigger == null || trigger.firedAt != null）且无任何 open/running/blocked 关联单的 active Plan
  │         （例如临时提权步骤完成后准备恢复原权限前崩溃）发送 boot_resume_executable 唤醒 Chat 续推。
```

### 1.2 远程 DSH `unreachable` 保留现场 vs ACP 未注册/不可达 Fail-closed

| 驱动状态 | `pending_dispatches` 处理 | `running` 工单处理 | 恢复路径 |
|---|---|---|---|
| **远程 `'dsh:<name>'` 离线（`probe === 'unreachable'` 或尚未注册）** | **原地保留**，绝不误清防重派双发 | **保持 `running` 现场不打死、不自动 `unfollow`**，仅告警离线 | 远端重连注册驱动时 `ExecutorRegistry.onDriverReady('dsh:<name>')` 自动触发 `reconcileDriver` 无损追平并点火 `on_driver_ready` 计划 |
| **ACP `'acp:<name>'` 未注册或 `probe === 'unreachable'`** | **立即删除并 Fail-closed 落 `blocked(environment_lost)`**（stdio 子进程已随重启退出，无法确认收单） | **立即 Fail-closed 落 `blocked(environment_lost)`** 并结清挂起 `LiveDecisionSlot` | 用户明确 `update` 恢复或 `reopen` 重派 |

---

## 2. 场景 B：`observedSlot × deferredEvents[E]` 并发交错与 §5.3 事后归因

### 2.1 单一 Per-Executor 内存暂停队列（`deferredEvents[E]`）保序流转

```text
用户在已纳管会话 E 原生窗口连续快速交互（无在跑工单）：
  t1: input_committed(seq=11, origin='human', "重构导出接口")
      → 登记 observedSlot(epoch=1, message={seq:11})，不推进 lastObservedSeq，锁外启动分类 LLM
  t2: input_committed(seq=12, origin='human', "顺便加分页参数")   → E 处于 paused → 入队 deferredEvents[E]
  t3: turn_end(seq=13, finalText="已重构并加上分页")              → E 处于 paused → 入队 deferredEvents[E]
  t4: input_committed(seq=14, origin='human', "谢谢")             → E 处于 paused → 入队 deferredEvents[E]

分类 LLM 返回 new_task：
  1. executorLock(E) 内同事务建 origin='observed' 工单 T-701(running, claimedSeq=11)，
     推进 lastObservedSeq=11，回填 continued_questions 与内存中挂起 LiveDecisionSlot.ticketId，清空 observedSlot；
  2. 锁外启动 drainDeferred(E)（drainingExecutors 持守卫，期间新到实时事件一律追加队尾绝不插队！）：
     · 取出 seq=12 → 命中 running && isClaimed(T-701) → 记入回合 humanSteers 并补推 session_user_message(..., runningTicketId='T-701')；
     · 取出 seq=13 (turn_end) → 冻结 [11, 13] 区间快照（含 seq=12 的 steer）登记 activeVerdicts → E 重新进入 paused，drainDeferred 安全暂停，seq=14 留在队头！
  3. TurnVerdict 结合最新修正意图判 done：
     · 经唯一 exitActiveVerdict 协议同事务落 T-701=done + 推进 lastObservedSeq=13，同步移出 activeVerdicts；
     · 锁外继续 drainDeferred(E) 消费 seq=14（短确认词预过滤发 session_user_message，绝不误标旧单 runningTicketId）；
  4. 极端突发 >256 条事件导致队列溢出时：置 overflowNeedsReplay，退出暂停窗后清空内存队列并从已提交水位 lastObservedSeq 调用 replaySince 保序恢复。
```

### 2.2 §5.3 事后归因全分支（含 `blocked(user_paused)` 与最近 1 张未 Follow `failed`）

- 当非 Ria 回合落入 `ignore`（含短确认词跳过）且 `stopReason ∉ {'aborted', 'interrupted'}` 时，扫描该执行者上的候选单：**全部 `blocked` 单（含 `blocked(user_paused)`）+ 最近 1 张未被已生效 `follows` 指向的 `failed` 单**；
- 仅当候选单恰好为 1 张时，置 `postHocBusy.add(E)` 暂停后续事件并暂缓推进 `lastObservedSeq`，锁外调 1 次 `TurnVerdict`：
  - 判 **`done / failed / blocked`**（含从 `failed` 软终态直接追加 `trigger='human_direct'` 完成尝试结案为 `done`）→ 在 `withTicketLock(T) → withExecutorLock(E)` 同一次同步事务内提交结算、可选更新 `topic.title` 并推进 `lastObservedSeq = snapshot.endSeq`；释放 `postHocBusy` 后先 `drainDeferred(E)`，若结案为 `done` 且无占槽则**立刻调用 `wakeExecutorQueue(E)` 唤醒同执行者排队单**；
  - 判 **`unrelated`** → 原封不动推进水位，释放 `postHocBusy`，照常发送 `session_reply`（附 `stopReason`；空文本且无错误不误推）；
- 候选单 ≥ 2 张 → 保守跳过事后归因并提示用户确认；
- **`stopTickets` 迟到 `turn_end(aborted)` 免疫**：`stopTickets` 发射 `abortTurn: true` 时登记 `expectStoppedAbort`，随后晚到的 `turn_end(aborted)` 仅幂等消费 `lastObservedSeq`，绝不误触发事后归因或多余 `session_reply`。

---

## 3. 场景 C：0ms 原槽自动重试（含 `limit / max_tokens`）与 `idle_without_turn_end` 自愈

1. **派发瞬态失败重试**：`driver.dispatch` 首次抛出网络/429/5xx 瞬态错且 `autoRetryCount(T) < 1` → 零定时器同锁立即补发完整 `TaskBrief`（记前序尝试 `outcome='transient_error'`、新尝试 `trigger='auto_retry'`）；第 2 次仍失败则落 `open → failed`。
2. **`turn_end(limit)` 或瞬态 `turn_end(error)`（429 / 5xx / `max_tokens` / token limit）原槽续跑**：
   - `handleTurnEndSync` 在 `executorLock` 内直接登记 `activeVerdicts(transientRetry=true, commitSeq=event.seq)` 占槽不放（防止同执行者排队单插队）；
   - 经与 `request_references` 共用的 `continueInSlot` 原语写 `pending_dispatches(payloadJson, commitSeq)`，由 `brief-builder(retryMode='in_slot_transient')` 在确认 `isClaimed(T) && currentAttempt(T).executorId === E` 后仅发送极简续跑句（如 `继续完成工单 T-101`）；
   - 同事务提交 `ticket.dispatched(trigger='auto_retry', prevOutcome='transient_error')` + 推进 `lastObservedSeq` 并释放 `activeVerdicts`（`autoRetryCount(T)` 穿透 `reference_delivery` 严格保持每轮至多 1 次自动重试，绝不触发 `executor_interrupted`）。
3. **未领期 `anomaly('idle_without_turn_end')` 收件箱滞留自愈**：
   - 收到无 `seq` 的 `anomaly('idle_without_turn_end')` 先 `replaySince(lastObservedSeq)` 回补；
   - 若工单仍处于 `running(!isClaimed)` 且 `dispatchMessageId ∈ probe().pendingInputIds`，持 `withTicketLock(T) → withExecutorLock(E)` 调 `driver.cancel({ removeMessageIds: [M_d], abortTurn: false })` 摘除滞留消息，若 `autoRetryCount(T) < 1` 经 `continueInSlot` 补发完整 `TaskBrief`，已耗尽则落 `blocked(environment_lost)` 释放槽位并唤醒队列。

---

## 4. 场景 D：ACP 确认式中断续跑（`interruptAndContinue`）与跨主机多驱动协作

### 4.1 无原生 `steer` 执行者（`supportsMidTurnSteer === false`）的 `steer` 闭环

```text
ACP 会话 acp:opencode:ses_1 正在跑 T-801(running, isClaimed=true)，期间挂着 1 个待批审批 req-1：
  1. 用户发「告诉 OpenCode 改用 Vitest 跑单测」→ Chat 调 steer(T-801, interruptAndContinue 未传)：
     · TicketEngine 见 driver.capabilities.supportsMidTurnSteer === false → 返回 code='need_user_confirm'，不打断在跑回合；
  2. 用户当轮显式确认「打断当前步骤，追加这条指令继续」→ 传 interruptAndContinue: true：
     · 持 withTicketLock(T-801) → withExecutorLock(E)：
       - 先同步结清 E 上全部挂起 LiveDecisionSlot（含 assessing）为 'cancelled'；
       - 调用 driver.steer(..., { interruptAndContinue: true }) → 驱动非阻塞置 interruptSteer 并发 session/cancel（吞掉内部 cancelled 不发 turn_end(aborted)），若已有并发中断返回 { delivered: false, reason: 'interrupt_in_progress' }；
       - 仅当返回 { delivered: true } 后才提交 ticket.steered(M_s) 并记录 audit.jsonl(event='steer.interrupt_and_continue')；
     · 原 prompt 结算后驱动自动续发追加 session/prompt，提交 input_committed(origin='ria_steer', M_s) → turn_end(completed)，
       **T-801 全程保持 running，同执行者排队单不转 executor_interrupted**；
     · 若续发失败：驱动按序发射 input_discarded(M_s) → turn_end(error)，绝不死锁；
     · 若期间用户显式 ria_chat_stop：外部 cancel 清除 interruptSteer 让位，正常刹车收口。
```

### 4.2 跨主机多驱动 `Plan / follows` 与能力硬过滤

- 同一 `Plan` 与 `follows` 链允许跨越本机 `'dsh'`、远程 `'dsh:<name>'` 与 `'acp:<name>'`（如本机写代码 → 远程 GPU 主机压测 → 本机汇总），每张单的选人与绑定仍严格遵守其自身 `exact (driverId, normalizeCwd)` 隔离（范围 `stopTickets(scope='workspace', workspaceLocators)` 同样按 `(driverId, cwd)` 严格隔离绝不误伤跨主机同名路径）；
- 若工单携带图片附件且目标驱动 `capabilities.supportsImages === false`：建单 Phase B、排队期 `actions[update]` 新增图片附件解绑出队、以及 `wakeExecutorQueue` 0-LLM 前置核验三处均 Fail-closed 落 `ask / blocked(choose_executor)`，绝不静默丢弃图片。
