import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { CoreRuntime, ExecutorRegistry, RiaStorage } from '../../dist/index.js'
import { DshHostSchedulePort, DshSessionDriver } from '../../dist/executor/dsh/index.js'
import { SupervisorService } from '../../dist/supervisor/runtime/supervisor-service.js'
import { LlmJudgePort, createReadonlyJudgeContext } from '../../dist/supervisor/judge/llm-judge.js'
import { GuardedJudgePort } from '../../dist/supervisor/judge/guarded-judge.js'
import { FakeDshHost } from '../support/fake-dsh-host.ts'
import { ManualClock, RecordingChatOutboundPort, SequentialIds } from '../support/fake-ports.ts'
import { FakeJudgeLlmClient } from '../support/fake-judge-llm.ts'
import { makeRoot } from '../support/harness.ts'

const approveAll = { review: async () => ({ decision: 'approve' }) }

function humanTurnSnapshot(text) {
  const message = { seq: 1, turn: 1, at: 1000, channel: 'web', text }
  return {
    messages: [message],
    activeTurn: 1,
    isHumanTurn: true,
    activeTurnWakePlanIds: new Set(),
    activeTurnWakeTicketIds: new Set(),
    usedContextAssistTicketIds: new Set(),
    currentTurnHumanMessages: [message],
  }
}

function okOrFail(outcome, label) {
  assert.equal(outcome.ok, true, `${label}: ${JSON.stringify(outcome)}`)
  return outcome
}

function doneVerdict(summary) {
  return { kind: 'done', summary, resolution: { outcome: 'done', summary } }
}

async function createE2E() {
  const root = makeRoot('supervisor-e2e-dsh-')
  const cwd = '/tmp/e2e-supervisor-dsh'
  const fake = new FakeDshHost({ autoRun: false })
  const driver = new DshSessionDriver(fake)
  const registry = new ExecutorRegistry()
  registry.registerDriver(driver)
  const storage = new RiaStorage(root)
  const llm = new FakeJudgeLlmClient()
  const judge = new GuardedJudgePort(new LlmJudgePort(llm, { context: createReadonlyJudgeContext(storage) }))
  const chat = new RecordingChatOutboundPort()
  const clock = new ManualClock(1000)
  const ids = new SequentialIds()
  const schedule = new DshHostSchedulePort(fake)
  const runtime = new CoreRuntime({
    riaRoot: root,
    storage,
    registry,
    judge,
    chat,
    schedule,
    clock,
    ids,
    bootId: 'boot-dsh-e2e',
  })
  const snapshot = await driver.create({ cwd, title: 'Executor One', sandboxMode: 'workspace-write' })
  const executorId = snapshot.executorId
  const now = clock.now()
  const workspaceId = 'W-e2e-dsh'
  runtime.storage.insertWorkspace({
    workspaceId,
    name: 'E2E Workspace',
    driverId: 'dsh',
    cwd,
    kind: 'project',
    activeProfileTicketId: null,
    onboardedAt: null,
    onboardedHead: null,
    overview: null,
    createdAt: now,
    updatedAt: now,
  })
  runtime.runtimeStorage.upsertExecutor({
    executorId,
    driverId: 'dsh',
    title: 'Executor One',
    cwd,
    mode: 'dispatch',
    sandboxMode: snapshot.sandboxMode ?? 'workspace-write',
    permissionPreset: snapshot.permissionPreset ?? null,
    createdBy: 'user',
    posTags: [],
    negTags: [],
    tags: [],
    profiledAt: null,
    lastObservedSeq: 0,
    model: snapshot.model ?? null,
    archived: false,
    createdAt: now,
    updatedAt: now,
  })
  runtime.storage.updateWorkspace({
    ...runtime.storage.getWorkspace(workspaceId),
    overview: 'E2E workspace overview',
    onboardedAt: 900,
    onboardedHead: 'fake-head-0',
  })
  runtime.storage.updateExecutorTags({ executorId, profiledAt: 900 }, 900)
  const service = new SupervisorService({
    core: runtime,
    chat,
    hostSchedule: schedule,
    semanticGate: approveAll,
    timeZone: 'UTC',
    phaseA: async input => ({
      workspace: { kind: 'existing', workspaceId },
      accessMode: 'write',
      preferredExecutorId: executorId,
      concurrentWriteConflict: false,
      ...(input.create.acceptance !== null ? { acceptance: input.create.acceptance } : {}),
    }),
  })
  return { root, cwd, fake, driver, registry, storage, llm, judge, chat, clock, ids, schedule, runtime, executorId, workspaceId, snapshot, service }
}

const env = await createE2E()
try {
  const { root, cwd, fake, storage, llm, chat, schedule, runtime, executorId, workspaceId, service, driver } = env
  const snapshot = humanTurnSnapshot('please handle these tasks')

  // Case 07: remember a durable user rule and retrieve it through the read-only query service.
  const memoryOutcome = okOrFail(await service.submit({
    tool: 'ria_chat_memory',
    ops: [{
      action: 'upsert',
      scopeHint: 'global',
      kind: 'rule',
      title: 'Report status on s',
      body: 'When the user sends s, report all running and review-pending tickets.',
      reason: 'user shortcut preference',
    }],
  }, snapshot), 'memory upsert')
  assert.equal(memoryOutcome.tool, 'ria_chat_memory')
  assert.equal(memoryOutcome.result.ok, true)
  const memoryQuery = service.query([{ view: 'cognitions', filter: { scope: 'global', status: 'active' } }])
  assert.equal(memoryQuery.results[0].view, 'cognitions')
  assert.ok(memoryQuery.results[0].items.some(cognition => cognition.title === 'Report status on s' && cognition.source === 'user'))

  // Case 11: dynamic active Plan switches models, runs review + fix, compacts, then finalizes.
  const planOutcome = okOrFail(await service.submit({
    tool: 'ria_chat_plan',
    ops: [{ action: 'create', status: 'active', notes: 'E2E plan notes\nStep 1 review, Step 2 fix' }],
  }, snapshot), 'plan create')
  assert.equal(planOutcome.tool, 'ria_chat_plan')
  assert.equal(planOutcome.result.ok, true)
  const planId = planOutcome.result.applied[0].planId
  assert.ok(planId)
  assert.equal(storage.getPlan(planId).notes, 'E2E plan notes\nStep 1 review, Step 2 fix')

  const modelReview = okOrFail(await service.submit({
    tool: 'ria_chat_session',
    ops: [{
      action: 'update',
      target: executorId,
      model: { provider: 'deepseek', model: 'deepseek-reasoner' },
      planId,
      reason: 'switch model for review',
    }],
  }, snapshot), 'session model update')
  assert.equal(modelReview.tool, 'ria_chat_session')
  assert.ok(modelReview.result.applied.some(op => op.executorId === executorId && op.action === 'update'))
  assert.equal(storage.getExecutor(executorId).model?.model, 'deepseek-reasoner')

  const reviewCreate = okOrFail(await service.submit({
    tool: 'ria_chat_tickets',
    create: [{ goal: 'E2E review step', workspaceHint: 'E2E Workspace', executorHint: 'Executor One', planId }],
  }, snapshot), 'ticket create')
  assert.equal(reviewCreate.tool, 'ria_chat_tickets')
  const reviewTicketId = reviewCreate.result.ticketIds[0]
  assert.ok(reviewTicketId)
  await runtime.drain()
  const reviewTicket = storage.getTicket(reviewTicketId)
  assert.ok(reviewTicket)
  assert.equal(reviewTicket.planId, planId)
  assert.equal(reviewTicket.planNotes, 'E2E plan notes\nStep 1 review, Step 2 fix')
  assert.equal(reviewTicket.status, 'running')
  fake.getAgent(executorId).wake()
  await runtime.drain()
  llm.enqueueForStage('turn_verdict', doneVerdict('review complete'))
  fake.finishTurn(executorId, { finalText: 'review complete' })
  await runtime.drain()
  assert.equal(storage.getTicket(reviewTicketId).status, 'done')

  const modelFix = okOrFail(await service.submit({
    tool: 'ria_chat_session',
    ops: [{
      action: 'update',
      target: executorId,
      model: { provider: 'deepseek', model: 'deepseek-chat' },
      planId,
      reason: 'switch model for fix',
    }],
  }, humanTurnSnapshot('switch to the fix model')), 'session fix model update')
  assert.equal(modelFix.result.ok, true)
  assert.equal(storage.getExecutor(executorId).model?.model, 'deepseek-chat')

  const fixCreate = okOrFail(await service.submit({
    tool: 'ria_chat_tickets',
    create: [{ goal: 'E2E fix step', workspaceHint: 'E2E Workspace', executorHint: 'Executor One', planId }],
  }, humanTurnSnapshot('run the fix step')), 'fix ticket create')
  const fixTicketId = fixCreate.result.ticketIds[0]
  assert.ok(fixTicketId)
  await runtime.drain()
  assert.equal(storage.getTicket(fixTicketId).status, 'running')
  fake.getAgent(executorId).wake()
  await runtime.drain()
  llm.enqueueForStage('turn_verdict', doneVerdict('fix complete'))
  fake.finishTurn(executorId, { finalText: 'fix complete' })
  await runtime.drain()
  assert.equal(storage.getTicket(fixTicketId).status, 'done')

  const compactOutcome = okOrFail(await service.submit({
    tool: 'ria_chat_session',
    ops: [{ action: 'compact', target: executorId, planId, reason: 'compact after review and fix' }],
  }, humanTurnSnapshot('compress this session now')), 'session compact')
  assert.ok(compactOutcome.result.applied.some(op => op.executorId === executorId && op.action === 'compact'))
  assert.ok(fake.compaction.calls.some(call => call.sessionId === executorId))
  await runtime.drain()

  const finalizeOutcome = okOrFail(await service.submit({
    tool: 'ria_chat_plan',
    ops: [{ action: 'set_status', planId, status: 'done', reason: 'all steps completed' }],
  }, humanTurnSnapshot('finish that plan')), 'plan finalize')
  assert.equal(finalizeOutcome.tool, 'ria_chat_plan')
  assert.equal(storage.getPlan(planId), null)

  // Scheduled plan through the real DSH schedule port: create, then cancellation deletes it.
  runtime.stateConfig.updateStateConfig(current => { current.chatSessionId = 'chat-1' })
  const scheduledOutcome = okOrFail(await service.submit({
    tool: 'ria_chat_plan',
    ops: [{
      action: 'create',
      status: 'active',
      notes: 'scheduled end-to-end plan',
      trigger: { kind: 'schedule', timing: { kind: 'at', at: 90000 } },
    }],
  }, humanTurnSnapshot('schedule this plan')), 'scheduled plan create')
  const scheduledPlanId = scheduledOutcome.result.applied[0].planId
  const scheduledPlan = storage.getPlan(scheduledPlanId)
  assert.ok(scheduledPlan)
  assert.equal(scheduledPlan.trigger.kind, 'schedule')
  assert.ok(scheduledPlan.trigger.scheduleId)
  const scheduledView = await schedule.view({ id: scheduledPlan.trigger.scheduleId })
  assert.ok(scheduledView)
  assert.match(scheduledView.prompt, /\[RIA_PLAN_SCHEDULE planId=/)
  assert.ok(scheduledView.timing)
  const canceledScheduleOutcome = okOrFail(await service.submit({
    tool: 'ria_chat_plan',
    ops: [{ action: 'set_status', planId: scheduledPlanId, status: 'cancelled', reason: 'test cleanup' }],
  }, humanTurnSnapshot('cancel the scheduled plan')), 'scheduled plan cancel')
  assert.equal(canceledScheduleOutcome.result.ok, true)
  assert.equal(storage.getPlan(scheduledPlanId), null)
  assert.equal(await schedule.view({ id: scheduledPlan.trigger.scheduleId }), null)

  // Case 01: create a dedicated DSH executor in a ready workspace, then observe an existing session.
  const scopeOutcome = okOrFail(await service.submit({
    tool: 'ria_chat_scope',
    ops: [{
      action: 'create_executor',
      workspaceHint: 'E2E Workspace',
      title: 'Reviewer',
      preset: 'reviewer',
      model: { provider: 'deepseek', model: 'deepseek-reasoner' },
      sandboxMode: 'read-only',
      posTags: ['review'],
      negTags: ['code-change'],
    }],
  }, humanTurnSnapshot('create a reviewer for this workspace')), 'scope create_executor')
  assert.equal(scopeOutcome.tool, 'ria_chat_scope')
  assert.equal(scopeOutcome.result.ok, true)
  const createdId = scopeOutcome.result.createdExecutorIds[0]
  assert.ok(createdId)
  const created = storage.getExecutor(createdId)
  assert.ok(created)
  assert.equal(created.title, 'Reviewer')
  assert.equal(created.mode, 'dispatch')
  assert.equal(created.createdBy, 'ria')
  assert.equal(created.sandboxMode, 'read-only')
  assert.deepEqual(created.posTags, ['review'])
  assert.deepEqual(created.negTags, ['code-change'])
  const createdAgent = fake.getAgent(createdId)
  assert.ok(createdAgent)
  assert.equal(createdAgent.session.header.agentPreset, 'reviewer')
  assert.ok(storage.listCognitions().some(cognition =>
    cognition.scope === `project:${workspaceId}` && cognition.source === 'user' && cognition.status === 'active',
  ))
  assert.ok(driver.listSessions !== undefined)

  // Remove the host Workspace so the ticket-created executor must recreate it
  // using the Ria Workspace display name passed by the dispatcher.
  fake.workspaceRegistry.removeWorkspace(cwd)

  // One approved ticket create can immediately create a dedicated executor and dispatch to it,
  // instead of first creating an empty executor or reusing a busy preferred executor.
  const newExecutorTicketOutcome = okOrFail(await service.submit({
    tool: 'ria_chat_tickets',
    create: [{
      goal: '将 Inspector 会话 preset 固定为 ptc，并让模型跟随 Chat 当前模型',
      acceptance: 'npm test 全绿',
      workspaceHint: 'E2E Workspace',
      newExecutor: { title: 'Ria 开发2', preset: 'reviewer', sandboxMode: 'workspace-write' },
    }],
  }, humanTurnSnapshot('新建独立执行者立即派：把 Inspector preset 改成 ptc 并立即派发')), 'ticket create newExecutor')
  await runtime.drain()
  const newExecutorTicketId = newExecutorTicketOutcome.result.ticketIds[0]
  assert.ok(newExecutorTicketId)
  const newExecutorTicket = storage.getTicket(newExecutorTicketId)
  assert.ok(newExecutorTicket)
  assert.ok(newExecutorTicket.executorId)
  assert.notEqual(newExecutorTicket.executorId, executorId)
  const newExecutor = storage.getExecutor(newExecutorTicket.executorId)
  assert.ok(newExecutor)
  assert.equal(newExecutor.title, 'Ria 开发2')
  assert.equal(newExecutor.sandboxMode, 'workspace-write')
  assert.equal(newExecutor.createdBy, 'ria')
  const newExecutorAgent = fake.getAgent(newExecutorTicket.executorId)
  assert.ok(newExecutorAgent)
  assert.equal(newExecutorAgent.session.header.agentPreset, 'reviewer')
  const recreatedWorkspace = fake.workspaceRegistry.getWorkspace(cwd)
  assert.ok(recreatedWorkspace, 'ticket-dispatched new executor must create a missing host Workspace')
  assert.equal(recreatedWorkspace.title, 'E2E Workspace')
  assert.ok(recreatedWorkspace.sessionIds.includes(newExecutorTicket.executorId))

  const observeOutcome = okOrFail(await service.submit({
    tool: 'ria_chat_scope',
    ops: [{ action: 'observe', targetType: 'sessions', targets: [executorId] }],
  }, humanTurnSnapshot('observe that session')), 'scope observe')
  assert.equal(observeOutcome.tool, 'ria_chat_scope')
  assert.equal(observeOutcome.result.ok, true)
  assert.equal(storage.getExecutor(executorId).mode, 'observe')
  await runtime.drain()

  // Case 11 scenario B: temporary elevation is blocked before any plan, allowed once the switch is on,
  // executed through the real DSH driver, restored, and then verified by an alert on an abnormal interaction.
  const beforePlans = storage.listPlans().length
  const blockedPlan = await service.submit({
    tool: 'ria_chat_plan',
    ops: [{
      action: 'create',
      status: 'active',
      notes: '临时将执行者切至 danger-full-access 执行初始化，完成后恢复 workspace-write',
    }],
  }, humanTurnSnapshot('临时放宽权限跑初始化，完成后恢复'))
  assert.equal(blockedPlan.ok, false)
  assert.equal(blockedPlan.code, 'need_user_confirm')
  assert.match(blockedPlan.reason, /allowHighRiskSessionOps/)
  assert.equal(storage.listPlans().length, beforePlans)

  runtime.stateConfig.updateStateConfig(current => { current.settings.allowHighRiskSessionOps = true })
  const elevationPlan = okOrFail(await service.submit({
    tool: 'ria_chat_plan',
    ops: [{
      action: 'create',
      status: 'active',
      notes: [
        '阿程临时提权执行初始化并恢复权限',
        '【权限基线】目标会话：Executor One，原始 sandboxMode = workspace-write',
        '1. [~] 临时将阿程切至 danger-full-access，派工单跑跨目录环境初始化脚本',
        '2. [ ] 步骤 1 结束后立刻将阿程恢复为 workspace-write',
      ].join('\n'),
    }],
  }, humanTurnSnapshot('让阿程临时放宽权限跑一遍初始化脚本，完事恢复工作区可写')), 'elevation plan create')
  const elevationPlanId = elevationPlan.result.applied[0].planId
  assert.ok(elevationPlanId)

  const elevate = okOrFail(await service.submit({
    tool: 'ria_chat_session',
    ops: [{
      action: 'update',
      target: executorId,
      sandboxMode: 'danger-full-access',
      planId: elevationPlanId,
      reason: '执行临时提权步骤',
    }],
  }, humanTurnSnapshot('临时放宽到完全访问跑初始化')), 'session elevate')
  assert.equal(elevate.tool, 'ria_chat_session')
  assert.ok(elevate.result.applied.some(op => op.executorId === executorId && op.action === 'update'))
  assert.equal(storage.getExecutor(executorId).sandboxMode, 'danger-full-access')
  const elevatedAgent = fake.getAgent(executorId)
  assert.equal(fake.sandboxPolicy.overrideOf(elevatedAgent.session), 'danger-full-access')

  const elevationTicketOutcome = okOrFail(await service.submit({
    tool: 'ria_chat_tickets',
    create: [{
      goal: '跨目录环境初始化脚本',
      workspaceHint: 'E2E Workspace',
      executorHint: 'Executor One',
      planId: elevationPlanId,
    }],
  }, humanTurnSnapshot('在阿程上跑初始化脚本')), 'elevation ticket create')
  const elevationTicketId = elevationTicketOutcome.result.ticketIds[0]
  assert.ok(elevationTicketId)
  await runtime.drain()
  assert.equal(storage.getTicket(elevationTicketId).status, 'running')
  fake.getAgent(executorId).wake()
  await runtime.drain()
  llm.enqueueForStage('turn_verdict', doneVerdict('initialization complete'))
  fake.finishTurn(executorId, { finalText: 'initialization complete' })
  await runtime.drain()
  assert.equal(storage.getTicket(elevationTicketId).status, 'done')
  assert.equal(fake.sandboxPolicy.overrideOf(fake.getAgent(executorId).session), 'danger-full-access')

  const restore = okOrFail(await service.submit({
    tool: 'ria_chat_session',
    ops: [{
      action: 'update',
      target: executorId,
      sandboxMode: 'workspace-write',
      planId: elevationPlanId,
      reason: '恢复权限基线',
    }],
  }, humanTurnSnapshot('把阿程恢复到工作区可写')), 'session restore')
  assert.equal(restore.result.ok, true)
  assert.equal(storage.getExecutor(executorId).sandboxMode, 'workspace-write')
  assert.equal(fake.sandboxPolicy.overrideOf(fake.getAgent(executorId).session), 'workspace-write')

  const finalizeElevation = okOrFail(await service.submit({
    tool: 'ria_chat_plan',
    ops: [{ action: 'set_status', planId: elevationPlanId, status: 'done', reason: '已恢复权限并完成初始化' }],
  }, humanTurnSnapshot('初始化完成并恢复权限了，结项')), 'elevation plan finalize')
  assert.equal(finalizeElevation.result.ok, true)
  assert.equal(storage.getPlan(elevationPlanId), null)

  // Abnormal interaction after restoration: a foreground question timeout is surfaced as a system alert.
  const alertTicketOutcome = okOrFail(await service.submit({
    tool: 'ria_chat_tickets',
    create: [{ goal: 'E2E alert check', workspaceHint: 'E2E Workspace', executorHint: 'Executor One' }],
  }, humanTurnSnapshot('run one more check')), 'alert ticket create')
  const alertTicketId = alertTicketOutcome.result.ticketIds[0]
  assert.ok(alertTicketId)
  await runtime.drain()
  assert.equal(storage.getTicket(alertTicketId).status, 'running')
  fake.getAgent(executorId).wake()
  await runtime.drain()
  llm.enqueueForStage('question_assessment', { kind: 'ask_human', reason: 'need the user' })
  const cardsBefore = chat.cards.length
  const askPending = fake.userQuestions.askTimed({ agent: fake.getAgent(executorId), questions: [{ id: 'q1', question: 'Proceed?' }] }, 'e2e-q1', 5000)
  for (let index = 0; index < 100 && chat.cards.length === cardsBefore; index += 1) await Promise.resolve()
  assert.ok(chat.cards.length > cardsBefore)
  assert.equal(fake.userQuestions.expireWait(executorId, 'e2e-q1'), true)
  assert.deepEqual(await askPending, { pending: true, callId: 'e2e-q1' })
  await runtime.drain()
  assert.ok(chat.alerts.some(alert => /前台已超时/.test(alert.message)), 'question timeout must raise a system alert')
  llm.enqueueForStage('turn_verdict', doneVerdict('alert handled'))
  fake.finishTurn(executorId, { finalText: 'alert handled' })
  await runtime.drain()
  assert.equal(storage.getTicket(alertTicketId).status, 'done')
  assert.equal(storage.getExecutor(executorId).sandboxMode, 'workspace-write')

  // Non-blocking Chat write tools: ria_chat_tickets and ria_chat_scope commit and return immediately
  // without blocking on slow background dispatch or workspace recon.
  {
    let releaseDispatch
    const dispatchGate = new Promise(resolve => { releaseDispatch = resolve })
    const origDispatch = driver.dispatch.bind(driver)
    let dispatchInvoked = false
    driver.dispatch = async (...args) => {
      dispatchInvoked = true
      await dispatchGate
      return await origDispatch(...args)
    }
    try {
      const fastCreate = okOrFail(await service.submit({
        tool: 'ria_chat_tickets',
        create: [{ goal: 'Non-blocking ticket create', workspaceHint: 'E2E Workspace', executorHint: 'Executor One' }],
      }, humanTurnSnapshot('dispatch without blocking chat')), 'non-blocking ticket create')
      const fastTicketId = fastCreate.result.ticketIds[0]
      assert.ok(fastTicketId)
      assert.equal(fastCreate.result.dispatchScheduled, true)
      assert.equal(storage.getTicket(fastTicketId).status, 'open', 'ticket must return as open before slow dispatch settles')
      releaseDispatch()
      await runtime.drain()
      assert.equal(dispatchInvoked, true)
      assert.equal(storage.getTicket(fastTicketId).status, 'running')
      fake.getAgent(executorId).wake()
      await runtime.drain()
      llm.enqueueForStage('turn_verdict', doneVerdict('non-blocking done'))
      fake.finishTurn(executorId, { finalText: 'non-blocking done' })
      await runtime.drain()
      assert.equal(storage.getTicket(fastTicketId).status, 'done')
    } finally {
      driver.dispatch = origDispatch
      releaseDispatch?.()
    }
  }
  {
    let releaseRecon
    const reconGate = new Promise(resolve => { releaseRecon = resolve })
    const origRecon = service.reconManager.ensureWorkspaceRecon.bind(service.reconManager)
    let reconStarted = false
    service.reconManager.ensureWorkspaceRecon = async req => {
      reconStarted = true
      await reconGate
      return await origRecon(req)
    }
    try {
      const fastScope = okOrFail(await service.submit({
        tool: 'ria_chat_scope',
        ops: [{ action: 'takeover', targetType: 'auto', workspaceHint: 'E2E Workspace', forceRecon: true }],
      }, humanTurnSnapshot('takeover workspace without blocking chat')), 'non-blocking scope')
      assert.equal(fastScope.result.ok, true)
      assert.equal(fastScope.result.reconScheduled, true)
      assert.deepEqual(fastScope.result.reconResults, [])
      releaseRecon()
      await runtime.drain()
      assert.equal(reconStarted, true)
    } finally {
      service.reconManager.ensureWorkspaceRecon = origRecon
      releaseRecon?.()
    }
  }

  // A system callback woken by a settled ticket may activate its related pending
  // Plan and create the follow-up ticket under that Plan (the wake id comes from
  // ChatOutboundAdapter's pending-plan mapping, covered in test/core/30).
  {
    const wakePlanId = 'P-pending-callback-e2e'
    runtime.storage.insertPlan({
      planId: wakePlanId,
      status: 'pending',
      notes: '待 T-done 完成后派发后续工作',
      statusReason: null,
      trigger: null,
      createdAt: env.clock.now(),
      updatedAt: env.clock.now(),
    })
    const callbackSnapshot = {
      messages: [],
      activeTurn: 999,
      isHumanTurn: false,
      activeTurnWakePlanIds: new Set([wakePlanId]),
      activeTurnWakeTicketIds: new Set(),
      usedContextAssistTicketIds: new Set(),
      currentTurnHumanMessages: [],
      isScheduleTurn: false,
      isScheduleChange: false,
    }
    const activation = okOrFail(await service.submit({
      tool: 'ria_chat_plan',
      ops: [{ action: 'set_status', planId: wakePlanId, status: 'active', reason: 'T-done 已完结，激活待办计划' }],
    }, callbackSnapshot), 'system callback pending plan activation')
    assert.equal(activation.result.ok, true)
    assert.equal(storage.getPlan(wakePlanId).status, 'active')
    const followup = okOrFail(await service.submit({
      tool: 'ria_chat_tickets',
      create: [{ goal: 'System callback follow-up under activated plan', workspaceHint: 'E2E Workspace', executorHint: 'Executor One', planId: wakePlanId }],
    }, callbackSnapshot), 'system callback create under activated plan')
    const followupTicketId = followup.result.ticketIds[0]
    assert.ok(followupTicketId)
    await runtime.drain()
    const followupTicket = storage.getTicket(followupTicketId)
    assert.equal(followupTicket.status, 'running')
    assert.equal(followupTicket.planId, wakePlanId)
  }

  // S1/S2 E2E (Turns 263-266): temp workspace confirmation caches fixed workspaceId across turns
  // (even across an intervening system callback), blocks sandbox escalation, and commits on "read-only"
  // without drifting workspaceId.
  {
    let tempCounter = 0
    const tempService = new SupervisorService({
      core: runtime,
      chat: env.chat,
      semanticGate: { review: async () => ({ decision: 'approve' }) },
      phaseA: async () => ({
        workspace: { kind: 'temp', name: 'U2 连接测试' },
        accessMode: 'read',
        acceptance: '测试连接 U2',
        preferredExecutorId: null,
        ruleTargetExecutorId: null,
        excludedExecutorIds: [],
        dispatchSpec: null,
        concurrentWriteConflict: false,
      }),
    })
    const turnSnap = (turn, text) => ({
      messages: [{ seq: turn * 10, turn, at: env.clock.now(), channel: 'web', text }],
      activeTurn: turn,
      isHumanTurn: true,
      activeTurnWakePlanIds: new Set(),
      activeTurnWakeTicketIds: new Set(),
      usedContextAssistTicketIds: new Set(),
      currentTurnHumanMessages: [{ seq: turn * 10, turn, at: env.clock.now(), channel: 'web', text }],
      isScheduleTurn: false,
      isScheduleChange: false,
    })
    // Turn 264: user says "用临时工作区" without sandbox confirmation -> hard-blocked with fixed draft.
    const turn264 = await tempService.submit({
      tool: 'ria_chat_tickets',
      create: [{ goal: '用 agentd.py 测试连接 U2', newExecutor: { title: 'U2 连接测试', sandboxMode: 'workspace-write' } }],
    }, turnSnap(264, '用临时工作区'))
    assert.equal(turn264.ok, false)
    assert.equal(turn264.code, 'need_user_confirm')
    assert.equal(turn264.pendingWorkspaceDrafts?.length, 1)
    const fixedId = turn264.pendingWorkspaceDrafts[0].workspaceId
    const fixedCwd = turn264.pendingWorkspaceDrafts[0].cwd
    assert.ok(fixedCwd.includes('/scratch/'))

    // An intervening system callback turn must NOT clear the pending human workspace draft.
    const sysTurn265 = await tempService.submit({
      tool: 'ria_chat_plan',
      ops: [{ action: 'create', status: 'pending', notes: '系统回调待办' }],
    }, {
      messages: [],
      activeTurn: 265,
      isHumanTurn: false,
      activeTurnWakePlanIds: new Set(),
      activeTurnWakeTicketIds: new Set(),
      usedContextAssistTicketIds: new Set(),
      currentTurnHumanMessages: [],
      isScheduleTurn: false,
      isScheduleChange: false,
    })
    assert.equal(sysTurn265.ok, true)

    // Turn 266a: user replies "read-only" but intent still tries workspace-write -> blocked (no escalation).
    const escalated = await tempService.submit({
      tool: 'ria_chat_tickets',
      create: [{ goal: '用 agentd.py 测试连接 U2', newExecutor: { title: 'U2 连接测试', sandboxMode: 'workspace-write' } }],
    }, turnSnap(266, 'read-only'))
    assert.equal(escalated.ok, false)
    assert.equal(escalated.code, 'need_user_confirm')
    assert.equal(escalated.pendingWorkspaceDrafts[0].workspaceId, fixedId,
      'rejected retry must still reuse the exact fixed workspaceId')

    // Turn 267: user replies "read-only" with matching read-only sandbox -> commits with exact fixedId!
    const turn267 = okOrFail(await tempService.submit({
      tool: 'ria_chat_tickets',
      create: [{ goal: '用 agentd.py 测试连接 U2', newExecutor: { title: 'U2 连接测试', sandboxMode: 'read-only' } }],
    }, turnSnap(267, 'read-only')), 'turn 267 confirmed temp workspace')
    await runtime.drain()
    const createdWs = storage.getWorkspace(fixedId)
    assert.ok(createdWs, `confirmed temp workspace must keep exact cached id ${fixedId}`)
    assert.equal(createdWs.cwd, fixedCwd)
    const createdTicket = storage.getTicket(turn267.result.ticketIds[0])
    assert.ok(createdTicket)
    assert.equal(createdTicket.workspaceCwd, fixedCwd)
    tempService.dispose()
    void tempCounter
  }
} finally {
  try { env.runtime.dispose() } catch { /* ignore */ }
  try { rmSync(env.root, { recursive: true, force: true }) } catch { /* ignore */ }
}

console.log('supervisor service end-to-end tests passed')
