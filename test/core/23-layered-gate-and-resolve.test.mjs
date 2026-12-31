import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createDefaultStateConfig } from '../../dist/index.js'
import { gateIntent, resolveScopeIntent, resolvePlanIntent, resolveTicketsIntent, resolveStopIntent, resolveForwardIntent, resolveRespondIntent, resolveMemoryIntent, resolveSessionIntent, resolveIntent, createRegistryResolveEnvironment } from '../../dist/supervisor/judge/resolve-intent.js'
import { resolveConfirmationReply, resolveOptionReplyFromAssistant, resolvePreviousOptionReply, verifyResolvedPreconditions } from '../../dist/supervisor/judge/gate-types.js'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'
import { SimExecutorDriver } from '../support/sim-driver.ts'

const harnesses = []
function fresh(options = {}) {
  const h = makeHarness(options)
  harnesses.push(h)
  return h
}

const BASE_SETTINGS = createDefaultStateConfig().settings
function settings(overrides = {}) {
  return { ...structuredClone(BASE_SETTINGS), ...overrides }
}

function human(text = '请处理这个任务', extra = {}) {
  const turn = extra.activeTurn ?? 1
  return {
    messages: [{ seq: turn * 10, turn, at: 1000, channel: 'web', text }],
    activeTurn: turn,
    isHumanTurn: true,
    activeTurnWakePlanIds: [],
    activeTurnWakeTicketIds: [],
    usedContextAssistTicketIds: [],
    ...extra,
  }
}

function system(extra = {}) {
  return {
    messages: [],
    activeTurn: 2,
    isHumanTurn: false,
    activeTurnWakePlanIds: [],
    activeTurnWakeTicketIds: [],
    usedContextAssistTicketIds: [],
    isScheduleTurn: false,
    isScheduleChange: false,
    ...extra,
  }
}

function makeGate(decision = { decision: 'approve' }) {
  const calls = []
  return {
    calls,
    async review(input) {
      calls.push(input)
      return typeof decision === 'function' ? decision(input) : decision
    },
  }
}

function makeEnv(h, options = {}) {
  const extraDrivers = options.extraDrivers ?? {}
  return {
    getDriver(driverId) {
      if (Object.prototype.hasOwnProperty.call(extraDrivers, driverId)) return extraDrivers[driverId]
      const driver = h.registry.getDriver(driverId)
      if (!driver) return undefined
      const port = {
        driverId: driver.driverId,
        capabilities: driver.capabilities,
        listSessions: () => driver.listSessions(),
        supportsSessionOps: {
          updateSession: typeof driver.updateSession === 'function',
          compact: typeof driver.compact === 'function',
          archive: typeof driver.archive === 'function',
          answerContinuedQuestion: typeof driver.answerContinuedQuestion === 'function',
        },
      }
      if (driver.probe) port.probe = executorId => driver.probe(executorId)
      if (driver.listModels) port.listModels = () => driver.listModels()
      if (driver.listPresets) port.listPresets = () => driver.listPresets()
      if (driver.probeWorkspaceHead) port.probeWorkspaceHead = cwd => driver.probeWorkspaceHead(cwd)
      return port
    },
    listDriverIds() {
      return [...new Set([...h.registry.listDrivers(), ...Object.keys(extraDrivers)])]
    },
    resolveHostWorkspace: options.resolveHostWorkspace,
    hostSchedule: options.noHostSchedule ? undefined : (options.hostSchedule ?? h.schedule),
    currentBootId: options.currentBootId ?? 'boot-current',
    isDriverOnline: options.isDriverOnline,
    riaRoot: h.root,
    listPendingInteractions: () => options.pending ?? [],
    listModels: options.listModels,
    allocateId: options.allocateId ?? (prefix => h.ids.next(prefix)),
    chatSessionId: options.chatSessionId ?? 'chat-session',
  }
}

function baseInput(h, intent, snapshot, settingsValue, env, extra = {}) {
  return {
    storage: h.storage,
    env,
    snapshot,
    settings: settingsValue,
    clock: { now: () => h.clock.now() },
    intent,
    ...extra,
  }
}

function createTicket(h, spec) {
  const input = {
    ticketId: spec.ticketId,
    goal: spec.goal ?? `任务 ${spec.ticketId}`,
    driverId: spec.driverId ?? 'dsh',
    workspaceCwd: spec.cwd,
    accessMode: spec.accessMode ?? 'write',
    at: spec.at ?? h.clock.now(),
  }
  if (spec.planId !== undefined) input.planId = spec.planId
  if (spec.follows !== undefined) input.follows = spec.follows
  if (spec.preferredExecutorId !== undefined) input.preferredExecutorId = spec.preferredExecutorId
  if (spec.executorId !== undefined) input.executorId = spec.executorId
  if (spec.topicId !== undefined) input.topicId = spec.topicId
  if (spec.topicTitle !== undefined) input.topicTitle = spec.topicTitle
  if (spec.attachments !== undefined) input.attachments = spec.attachments
  if (spec.acceptance !== undefined) input.acceptance = spec.acceptance
  if (spec.dispatchSpec !== undefined) input.dispatchSpec = spec.dispatchSpec
  h.storage.commitTicketBatch({ tickets: [input] })
  return h.storage.getTicket(spec.ticketId)
}

function dispatchTicket(h, ticketId, executorId, at) {
  const ticket = h.storage.getTicket(ticketId)
  assert.ok(ticket)
  return h.storage.appendTicketEvent({
    ticketId,
    type: 'ticket.dispatched',
    payload: {
      executorId,
      dispatchMessageId: `disp-${ticketId}`,
      trigger: 'ria',
      claimedAt: at,
      claimedSeq: 7,
      pendingMessageIds: [],
    },
    actor: 'test',
    at,
  }, ticket.version)
}

function settleTicket(h, ticketId, status, extra = {}) {
  const ticket = h.storage.getTicket(ticketId)
  assert.ok(ticket)
  const at = Math.max(extra.at ?? 0, h.clock.now() + 10, ticket.updatedAt + 10)
  let payload
  if (status === 'blocked') {
    payload = {
      status: 'blocked',
      blockerCode: extra.blockerCode ?? 'user_paused',
      blockerMessage: extra.blockerMessage ?? 'paused',
      attemptMode: ticket.status === 'running' ? 'finalize_current' : 'none',
    }
  } else {
    payload = {
      status,
      resolution: extra.resolution ?? (status === 'done' ? { outcome: 'done', summary: 'ok' } : status === 'failed' ? { outcome: 'failed', reason: 'err' } : { outcome: 'cancelled', reason: 'cancel' }),
      attemptMode: ticket.status === 'running' ? 'finalize_current' : 'none',
      latestReply: extra.latestReply ?? '已结束',
    }
  }
  return h.storage.appendTicketEvent({
    ticketId,
    type: 'ticket.settled',
    payload,
    actor: extra.actor ?? 'test',
    at,
  }, ticket.version)
}

function reviewTicket(h, ticketId) {
  const ticket = h.storage.getTicket(ticketId)
  assert.ok(ticket)
  return h.storage.appendTicketEvent({
    ticketId,
    type: 'ticket.reviewed',
    payload: { reviewedBy: 'user' },
    actor: 'test',
    at: Math.max(h.clock.now() + 20, ticket.updatedAt + 10),
  }, ticket.version)
}

function insertPlan(h, spec) {
  const at = spec.createdAt ?? h.clock.now()
  h.storage.insertPlan({
    planId: spec.planId,
    status: spec.status ?? 'active',
    notes: spec.notes ?? `计划 ${spec.planId}`,
    statusReason: spec.statusReason ?? null,
    trigger: spec.trigger ?? null,
    createdAt: at,
    updatedAt: spec.updatedAt ?? at,
  })
  return h.storage.getPlan(spec.planId)
}

function addCognition(h, spec) {
  const at = spec.at ?? h.clock.now()
  h.storage.commitCognitionBatch({
    cognitionEvents: [{
      cognitionId: spec.cognitionId,
      type: 'cognition.created',
      source: spec.source ?? 'user',
      sourceRef: null,
      reason: 'test seed',
      at,
      payload: {
        scope: spec.scope,
        kind: spec.kind ?? 'rule',
        status: spec.status ?? 'active',
        important: spec.important ?? false,
        title: spec.title,
        body: spec.body ?? spec.title,
      },
    }],
  })
}

function phaseAExisting(workspaceId, capture, extra = {}) {
  return async input => {
    if (capture) capture.push(input)
    return {
      workspace: { kind: 'existing', workspaceId },
      accessMode: extra.accessMode ?? 'write',
      concurrentWriteConflict: extra.concurrentWriteConflict ?? false,
      ...(extra.requiresPlanForWrapUp !== undefined ? { requiresPlanForWrapUp: extra.requiresPlanForWrapUp } : {}),
      ...(extra.requiresPlanReason !== undefined ? { requiresPlanReason: extra.requiresPlanReason } : {}),
      ...(extra.preferredExecutorId !== undefined ? { preferredExecutorId: extra.preferredExecutorId } : {}),
      ...(extra.ruleTargetExecutorId !== undefined ? { ruleTargetExecutorId: extra.ruleTargetExecutorId } : {}),
      ...(extra.dispatchSpec !== undefined ? { dispatchSpec: extra.dispatchSpec } : {}),
      ...(extra.topicTitle !== undefined ? { topicTitle: extra.topicTitle } : {}),
      ...(extra.follows !== undefined ? { follows: extra.follows } : {}),
    }
  }
}

// ---------------------------------------------------------------------------
// 1. 0-LLM hard gate: mark_reviewed batch fast path
// ---------------------------------------------------------------------------
{
  const h = fresh()
  const cwd = '/tmp/gate-mark'
  seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-mark', title: '执行者', createdBy: 'user' })
  createTicket(h, { ticketId: 'T-done', cwd, at: 1000 })
  settleTicket(h, 'T-done', 'done', { at: 1010 })
  createTicket(h, { ticketId: 'T-open', cwd, at: 1020 })
  createTicket(h, { ticketId: 'T-reviewed', cwd, at: 1030 })
  settleTicket(h, 'T-reviewed', 'done', { at: 1040 })
  reviewTicket(h, 'T-reviewed')
  const env = makeEnv(h)
  const gate = makeGate({ decision: 'reject', reason: 'should not be called' })
  const ok = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'mark_reviewed', ticketId: 'T-done' }],
  }, human(), settings(), env, { semanticGate: gate }))
  assert.equal(ok.ok, true)
  assert.equal(gate.calls.length, 0)
  assert.equal(ok.resolvedPlan.markReviewedOnly, true)
  assert.equal(ok.resolvedPlan.actions.length, 1)
  assert.equal(ok.resolvedPlan.actions[0].type, 'mark_reviewed')
  assert.equal(ok.resolvedPlan.actions[0].reviewedBy, 'user')
  assert.equal(typeof ok.resolvedPlan.actions[0].expectedVersion, 'number')
  assert.ok(ok.resolvedPlan.expectedTicketVersions['T-done'] > 0)

  for (const ticketId of ['T-open', 'T-reviewed']) {
    const rejected = await gateIntent(baseInput(h, {
      tool: 'ria_chat_tickets',
      actions: [{ action: 'mark_reviewed', ticketId }],
    }, human(), settings(), env, { semanticGate: gate }))
    assert.equal(rejected.ok, false)
    assert.equal(rejected.code, 'invalid_intent')
  }
  assert.equal(gate.calls.length, 0)
}

// ---------------------------------------------------------------------------
// 2. 0-LLM hard gate: stop pause precise targets / nearest workspace
// ---------------------------------------------------------------------------
{
  const h = fresh()
  const cwdA = '/tmp/gate-stop-a'
  const cwdB = '/tmp/gate-stop-b'
  const cwdC = '/tmp/gate-stop-c'
  const a = seedWorkspaceAndExecutor(h, { cwd: cwdA, executorId: 'exec-stop-a', title: '停A', workspaceName: '工作区A' })
  const b = seedWorkspaceAndExecutor(h, { cwd: cwdB, executorId: 'exec-stop-b', title: '停B', workspaceName: '工作区B' })
  seedWorkspaceAndExecutor(h, { cwd: cwdC, executorId: 'exec-stop-c', title: '停C', workspaceName: '工作区C' })
  insertPlan(h, { planId: 'P-STOP', notes: '动态计划', createdAt: 500, updatedAt: 500 })
  createTicket(h, { ticketId: 'T-A1', cwd: cwdA, planId: 'P-STOP', executorId: 'exec-stop-a', at: 2000 })
  dispatchTicket(h, 'T-A1', 'exec-stop-a', 3000)
  createTicket(h, { ticketId: 'T-A2', cwd: cwdA, executorId: 'exec-stop-a', at: 2500 })
  createTicket(h, { ticketId: 'T-B1', cwd: cwdB, executorId: 'exec-stop-b', at: 2000 })
  dispatchTicket(h, 'T-B1', 'exec-stop-b', 2100)
  const env = makeEnv(h)
  const s = settings()
  const gated = makeGate({ decision: 'reject', reason: 'semantic should not run' })

  const all = await gateIntent(baseInput(h, { tool: 'ria_chat_stop', mode: 'pause', scope: 'all' }, human(), s, env, { semanticGate: gated }))
  assert.equal(gated.calls.length, 0)
  assert.equal(all.ok, true)
  assert.equal(all.resolvedPlan.resolution, 'all')
  assert.deepEqual(all.resolvedPlan.runningTicketIds, ['T-A1', 'T-B1'])
  assert.deepEqual(all.resolvedPlan.openTicketIds, ['T-A2'])
  assert.ok(all.resolvedPlan.targetTicketIds.includes('T-A1'))
  assert.ok(all.resolvedPlan.pausePlanIds.includes('P-STOP'))
  assert.ok(all.resolvedPlan.abortSessionIds.includes('exec-stop-a'))
  assert.ok(all.resolvedPlan.abortSessionIds.includes('exec-stop-b'))
  assert.ok(all.resolvedPlan.expectedTicketVersions['T-A1'] > 0)
  assert.ok(all.resolvedPlan.targetTickets.every(item => item.workspaceCwd.length > 0 && item.version > 0))

  const singleTicket = await gateIntent(baseInput(h, { tool: 'ria_chat_stop', mode: 'pause', scope: 'ticket', target: 'T-A1' }, human(), s, env, { semanticGate: gated }))
  assert.equal(singleTicket.ok, true)
  assert.equal(singleTicket.resolvedPlan.resolution, 'single_ticket')
  assert.deepEqual(singleTicket.resolvedPlan.targetTicketIds, ['T-A1'])
  assert.deepEqual(singleTicket.resolvedPlan.runningTicketIds, ['T-A1'])
  assert.deepEqual(singleTicket.resolvedPlan.openTicketIds, [])

  const singleExecutor = await gateIntent(baseInput(h, { tool: 'ria_chat_stop', mode: 'pause', scope: 'executor', target: 'exec-stop-a' }, human(), s, env, { semanticGate: gated }))
  assert.equal(singleExecutor.ok, true)
  assert.equal(singleExecutor.resolvedPlan.resolution, 'single_executor')
  assert.deepEqual(singleExecutor.resolvedPlan.runningTicketIds, ['T-A1'])
  assert.deepEqual(singleExecutor.resolvedPlan.openTicketIds, ['T-A2'])
  assert.deepEqual(singleExecutor.resolvedPlan.targetTicketIds, ['T-A1', 'T-A2'])

  const explicitWorkspace = await gateIntent(baseInput(h, { tool: 'ria_chat_stop', mode: 'pause', scope: 'workspace', target: '工作区A' }, human(), s, env, { semanticGate: gated }))
  assert.equal(explicitWorkspace.ok, true)
  assert.equal(explicitWorkspace.resolvedPlan.resolution, 'explicit_workspace')
  assert.equal(explicitWorkspace.resolvedPlan.targetWorkspace.workspaceId, a.workspaceId)
  assert.deepEqual(explicitWorkspace.resolvedPlan.runningTicketIds, ['T-A1'])
  assert.deepEqual(explicitWorkspace.resolvedPlan.openTicketIds, ['T-A2'])
  assert.equal(explicitWorkspace.resolvedPlan.otherRunningWorkspaces.length, 1)
  assert.equal(explicitWorkspace.resolvedPlan.otherRunningWorkspaces[0].workspaceId, b.workspaceId)
  assert.deepEqual(explicitWorkspace.resolvedPlan.otherRunningWorkspaces[0].runningTicketIds, ['T-B1'])

  const nearest = await gateIntent(baseInput(h, { tool: 'ria_chat_stop', mode: 'pause', scope: 'workspace' }, human(), s, env, { semanticGate: gated }))
  assert.equal(nearest.ok, true)
  assert.equal(nearest.resolvedPlan.resolution, 'nearest_workspace')
  assert.equal(nearest.resolvedPlan.targetWorkspace.workspaceId, a.workspaceId)
  assert.ok(nearest.resolvedPlan.otherRunningWorkspaces.some(item => item.workspaceId === b.workspaceId))
  assert.equal(gated.calls.length, 0)

  // cancel and system turns go through the semantic Gate.
  const cancelGate = makeGate({ decision: 'reject', code: 'need_user_confirm', reason: '取消需要用户确认' })
  const cancel = await gateIntent(baseInput(h, { tool: 'ria_chat_stop', mode: 'cancel', scope: 'ticket', target: 'T-A1' }, human(), s, env, { semanticGate: cancelGate }))
  assert.equal(cancel.ok, false)
  assert.equal(cancel.code, 'need_user_confirm')
  assert.equal(cancelGate.calls.length, 1)
  const approveGate = makeGate({ decision: 'approve' })
  const sysPause = await gateIntent(baseInput(h, { tool: 'ria_chat_stop', mode: 'pause', scope: 'ticket', target: 'T-A1' }, system(), s, env, { semanticGate: approveGate }))
  assert.equal(sysPause.ok, true)
  assert.equal(approveGate.calls.length, 1)

  // Ambiguous or missing targets reject with need_user_confirm, never call the Gate.
  const gated2 = makeGate({ decision: 'approve' })
  const missing = await gateIntent(baseInput(h, { tool: 'ria_chat_stop', mode: 'pause', scope: 'ticket', target: 'T-nope' }, human(), s, env, { semanticGate: gated2 }))
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'need_user_confirm')
  assert.equal(gated2.calls.length, 0)
}

// ---------------------------------------------------------------------------
// 3. 0-LLM hard gates: !isHumanTurn combinations, context_assist L1, steer confirm
// ---------------------------------------------------------------------------
{
  const h = fresh()
  const cwd = '/tmp/gate-system'
  const { executorId, workspaceId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-sys', title: '系统执行者' })
  insertPlan(h, { planId: 'P-EXEC', notes: '可执行计划', trigger: { kind: 'schedule', timing: { kind: 'at', at: 9_000_000 }, scheduleId: 'sched-exec', triggerVersion: 1, firedAt: 1000, deliveryMessageId: 'msg-1' } })
  insertPlan(h, { planId: 'P-ARMED', notes: '待点火计划', trigger: { kind: 'schedule', timing: { kind: 'at', at: 9_000_000 }, scheduleId: 'sched-armed', triggerVersion: 1, firedAt: null, deliveryMessageId: null } })
  insertPlan(h, { planId: 'P-NOWAKE', notes: '未唤醒计划' })
  insertPlan(h, { planId: 'P-PENDING', status: 'pending', notes: '待办', statusReason: null })
  insertPlan(h, { planId: 'P-PENDING-HIGHRISK', status: 'pending', notes: '将会话沙箱改为 danger-full-access，完成后恢复原权限', statusReason: null })
  insertPlan(h, { planId: 'P-PAUSED', status: 'paused', notes: '暂停计划', statusReason: '用户暂停' })
  createTicket(h, { ticketId: 'T-RUN', cwd, executorId, at: 1500 })
  dispatchTicket(h, 'T-RUN', executorId, 2000)
  createTicket(h, { ticketId: 'T-OPEN', cwd, executorId: null, at: 1600 })
  const env = makeEnv(h, { chatSessionId: 'exec-sys' })
  const capture = []
  const phaseA = phaseAExisting(workspaceId, capture)
  const s = settings({ contextAssist: true, allowHighRiskSessionOps: false })

  // forward / respond always rejected on system callback turns.
  const sys = system()
  const g0 = makeGate()
  const fwd = await gateIntent(baseInput(h, { tool: 'ria_chat_forward', target: executorId, content: '原文' }, sys, s, env, { semanticGate: g0 }))
  assert.equal(fwd.ok, false)
  assert.equal(fwd.code, 'invalid_intent')
  const resp = await gateIntent(baseInput(h, { tool: 'ria_chat_respond', responses: [{ targetHint: 'R-1', decision: 'allow_once' }] }, sys, s, env, { semanticGate: g0 }))
  assert.equal(resp.ok, false)
  assert.equal(resp.code, 'invalid_intent')
  assert.equal(g0.calls.length, 0)

  // System ticket creation must hit an executable active Plan in the wake set or a schedule turn.
  const createIntent = (planId) => ({ tool: 'ria_chat_tickets', create: [{ goal: '系统建单', ...(planId !== undefined ? { planId } : {}) }] })
  const noPlan = await gateIntent(baseInput(h, createIntent(), sys, s, env, { semanticGate: g0, phaseA }))
  assert.equal(noPlan.ok, false)
  assert.equal(noPlan.code, 'invalid_intent')
  const armed = await gateIntent(baseInput(h, createIntent('P-ARMED'), system({ activeTurnWakePlanIds: ['P-ARMED'] }), s, env, { semanticGate: g0, phaseA }))
  assert.equal(armed.ok, false)
  assert.equal(armed.code, 'invalid_intent')
  const notWake = await gateIntent(baseInput(h, createIntent('P-EXEC'), system({ activeTurnWakePlanIds: ['P-NOWAKE'] }), s, env, { semanticGate: g0, phaseA }))
  assert.equal(notWake.ok, false)
  assert.equal(notWake.code, 'invalid_intent')
  assert.equal(g0.calls.length, 0)
  const g1 = makeGate({ decision: 'approve' })
  const allowed = await gateIntent(baseInput(h, createIntent('P-EXEC'), system({ activeTurnWakePlanIds: ['P-EXEC'] }), s, env, { semanticGate: g1, phaseA }))
  assert.equal(allowed.ok, true)
  assert.equal(allowed.resolvedPlan.creates.length, 1)
  assert.equal(g1.calls.length, 1)
  assert.equal(capture.length, 1)
  // After resolve, ticket create is not markReviewedOnly and went through semantic Gate.
  const g2 = makeGate({ decision: 'approve' })
  const scheduleTurn = await gateIntent(baseInput(h, createIntent(), system({ isScheduleTurn: true, isScheduleChange: false }), s, env, { semanticGate: g2, phaseA }))
  assert.equal(scheduleTurn.ok, true)
  assert.equal(g2.calls.length, 1)
  const scheduleChange = await gateIntent(baseInput(h, createIntent(), system({ isScheduleTurn: true, isScheduleChange: true }), s, env, { semanticGate: g0, phaseA }))
  assert.equal(scheduleChange.ok, false)
  assert.equal(scheduleChange.code, 'invalid_intent')

  // context_assist Level 1: every condition is a 0-LLM rejection.
  const assistIntent = (ticketId = 'T-RUN') => ({ tool: 'ria_chat_tickets', actions: [{ action: 'steer', kind: 'context_assist', ticketId, message: '补充背景' }] })
  const offSettings = settings({ contextAssist: false })
  const assistOff = await gateIntent(baseInput(h, assistIntent(), human('补充背景', { activeTurnWakeTicketIds: ['T-RUN'] }), offSettings, env, { semanticGate: g0 }))
  assert.equal(assistOff.ok, false)
  assert.equal(assistOff.code, 'invalid_intent')
  const notRunning = await gateIntent(baseInput(h, assistIntent('T-OPEN'), human('补充背景', { activeTurnWakeTicketIds: ['T-OPEN'] }), s, env, { semanticGate: g0 }))
  assert.equal(notRunning.ok, false)
  assert.equal(notRunning.code, 'invalid_intent')
  const noWake = await gateIntent(baseInput(h, assistIntent(), human('补充背景'), s, env, { semanticGate: g0 }))
  assert.equal(noWake.ok, false)
  assert.equal(noWake.code, 'invalid_intent')
  const used = await gateIntent(baseInput(h, assistIntent(), human('补充背景', { activeTurnWakeTicketIds: ['T-RUN'], usedContextAssistTicketIds: ['T-RUN'] }), s, env, { semanticGate: g0 }))
  assert.equal(used.ok, false)
  assert.equal(used.code, 'invalid_intent')
  const verdict = await gateIntent(baseInput(h, assistIntent(), human('补充背景', { activeTurnWakeTicketIds: ['T-RUN'], activeVerdictTicketIds: ['T-RUN'] }), s, env, { semanticGate: g0 }))
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, 'invalid_intent')
  h.storage.setExecutorMode(executorId, 'unfollowed', 2100)
  const unfollowed = await gateIntent(baseInput(h, assistIntent(), human('补充背景', { activeTurnWakeTicketIds: ['T-RUN'] }), s, env, { semanticGate: g0 }))
  assert.equal(unfollowed.ok, false)
  assert.equal(unfollowed.code, 'invalid_intent')
  h.storage.setExecutorMode(executorId, 'dispatch', 2200)
  assert.equal(g0.calls.length, 0)
  const gAssist = makeGate({ decision: 'approve' })
  const assistOk = await gateIntent(baseInput(h, assistIntent(), human('补充背景', { activeTurnWakeTicketIds: ['T-RUN'] }), s, env, { semanticGate: gAssist }))
  assert.equal(assistOk.ok, true)
  assert.equal(assistOk.resolvedPlan.actions[0].type, 'steer')
  assert.equal(assistOk.resolvedPlan.actions[0].kind, 'context_assist')
  assert.equal(assistOk.resolvedPlan.actions[0].interruptAndContinue, false)
  assert.equal(gAssist.calls.length, 1)

  // supportsMidTurnSteer=false: system blocked, no same-turn confirmation needs confirm.
  const acpCwd = '/tmp/gate-acp'
  const acpDriver = new SimExecutorDriver({
    driverId: 'acp:gate',
    kind: 'acp',
    capabilities: { supportsMidTurnSteer: false, supportsImages: false, supportsReadOnlyInspector: false },
  })
  h.registry.registerDriver(acpDriver)
  const acpSeed = seedWorkspaceAndExecutor(h, { driver: acpDriver, driverId: 'acp:gate', cwd: acpCwd, executorId: 'exec-acp', title: 'ACP执行者' })
  createTicket(h, { ticketId: 'T-ACP', driverId: 'acp:gate', cwd: acpCwd, executorId: 'exec-acp', at: 3000 })
  dispatchTicket(h, 'T-ACP', 'exec-acp', 3100)
  void acpSeed
  const userSteerIntent = { tool: 'ria_chat_tickets', actions: [{ action: 'steer', kind: 'user', ticketId: 'T-ACP', message: '改用方案 B' }] }
  const acpSystem = await gateIntent(baseInput(h, userSteerIntent, system(), s, env, { semanticGate: g0 }))
  assert.equal(acpSystem.ok, false)
  assert.equal(acpSystem.code, 'invalid_intent')
  const oldOnly = human('确认中断当前步骤并继续', {
    messages: [{ seq: 1, turn: 1, at: 1000, channel: 'web', text: '确认中断当前步骤并继续' }],
    activeTurn: 2,
    currentTurnHumanMessages: [],
  })
  const needConfirm = await gateIntent(baseInput(h, userSteerIntent, oldOnly, s, env, { semanticGate: g0 }))
  assert.equal(needConfirm.ok, false)
  assert.equal(needConfirm.code, 'need_user_confirm')
  assert.ok(needConfirm.question.includes('不支持回合中插话'))
  const confirmed = human('确认中断当前步骤并继续追加指令', {
    messages: [{ seq: 2, turn: 2, at: 2000, channel: 'web', text: '确认中断当前步骤并追加这条指令继续' }],
    activeTurn: 2,
    currentTurnHumanMessages: [{ seq: 2, turn: 2, at: 2000, channel: 'web', text: '确认中断当前步骤并追加这条指令继续' }],
  })
  const gSteer = makeGate({ decision: 'approve' })
  const steerOk = await gateIntent(baseInput(h, userSteerIntent, confirmed, s, env, { semanticGate: gSteer }))
  assert.equal(steerOk.ok, true)
  assert.equal(steerOk.resolvedPlan.actions[0].interruptAndContinue, true)
  assert.equal(gSteer.calls.length, 1)
  assert.equal(g0.calls.length, 0)

  // Plan system callback boundary + pending trigger rejection + high-risk precheck.
  const planGate = makeGate({ decision: 'approve' })
  const pendingGate = makeGate({ decision: 'approve' })
  const pendingToActive = await gateIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'set_status', planId: 'P-PENDING', status: 'active' }] }, system({ activeTurnWakePlanIds: ['P-PENDING'] }), s, env, { semanticGate: pendingGate }))
  assert.equal(pendingToActive.ok, true)
  assert.equal(pendingToActive.resolvedPlan.ops[0].action, 'set_status')
  assert.equal(pendingGate.calls.length, 1)
  const pendingNotWoken = await gateIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'set_status', planId: 'P-PENDING', status: 'active' }] }, system(), s, env, { semanticGate: makeGate() }))
  assert.equal(pendingNotWoken.ok, false)
  assert.equal(pendingNotWoken.code, 'invalid_intent')
  const pendingHighRisk = await gateIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'set_status', planId: 'P-PENDING-HIGHRISK', status: 'active' }] }, system({ activeTurnWakePlanIds: ['P-PENDING-HIGHRISK'] }), s, env, { semanticGate: makeGate() }))
  assert.equal(pendingHighRisk.ok, false)
  assert.equal(pendingHighRisk.code, 'need_user_confirm')
  h.storage.setPlanStatus('P-PENDING', 'active', null, h.clock.now())
  const createAfterPendingActivation = await gateIntent(baseInput(h, { tool: 'ria_chat_tickets', create: [{ goal: '待办计划激活后系统建单', planId: 'P-PENDING' }] }, system({ activeTurnWakePlanIds: ['P-PENDING'] }), s, env, { semanticGate: makeGate(), phaseA }))
  assert.equal(createAfterPendingActivation.ok, true)
  assert.equal(createAfterPendingActivation.resolvedPlan.creates[0].planId, 'P-PENDING')
  const pausedToActive = await gateIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'set_status', planId: 'P-PAUSED', status: 'active' }] }, system({ activeTurnWakePlanIds: ['P-PAUSED'] }), s, env, { semanticGate: planGate }))
  assert.equal(pausedToActive.ok, false)
  assert.equal(pausedToActive.code, 'invalid_intent')
  const sysCreate = await gateIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '系统新建计划' }] }, system(), s, env, { semanticGate: planGate }))
  assert.equal(sysCreate.ok, false)
  assert.equal(sysCreate.code, 'invalid_intent')
  const scheduleCreate = await gateIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '定时计划' }] }, system({ isScheduleTurn: true }), s, env, { semanticGate: planGate }))
  assert.equal(scheduleCreate.ok, true)
  assert.equal(planGate.calls.length, 1)
  const pendingTrigger = await gateIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'pending', notes: '待办', trigger: { kind: 'on_boot' } }] }, human(), s, env, { semanticGate: planGate }))
  assert.equal(pendingTrigger.ok, false)
  assert.equal(pendingTrigger.code, 'invalid_intent')
  const highRiskPlan = await gateIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '将会话沙箱改为 danger-full-access，完成后恢复原权限' }] }, human(), s, env, { semanticGate: planGate }))
  assert.equal(highRiskPlan.ok, false)
  assert.equal(highRiskPlan.code, 'need_user_confirm')
  const sysUpdate = await gateIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'update', planId: 'P-EXEC', notes: '补充进展说明' }] }, system({ activeTurnWakePlanIds: ['P-EXEC'] }), s, env, { semanticGate: planGate }))
  assert.equal(sysUpdate.ok, true)
  assert.equal(sysUpdate.resolvedPlan.ops[0].action, 'update')
  const sysDone = await gateIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'set_status', planId: 'P-EXEC', status: 'done' }] }, system({ activeTurnWakePlanIds: ['P-EXEC'] }), s, env, { semanticGate: planGate }))
  assert.equal(sysDone.ok, true)
  assert.equal(sysDone.resolvedPlan.ops[0].finalize, 'done')
  createTicket(h, { ticketId: 'T-INFLIGHT', cwd, planId: 'P-EXEC', at: 3500 })
  const sysDoneInflight = await gateIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'set_status', planId: 'P-EXEC', status: 'done' }] }, system({ activeTurnWakePlanIds: ['P-EXEC'] }), s, env, { semanticGate: planGate }))
  assert.equal(sysDoneInflight.ok, false)
  assert.equal(sysDoneInflight.code, 'invalid_intent')
  assert.deepEqual(sysDoneInflight.candidates, ['T-INFLIGHT'])
  const notWakeDone = await gateIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'set_status', planId: 'P-EXEC', status: 'done' }] }, system(), s, env, { semanticGate: planGate }))
  assert.equal(notWakeDone.ok, false)
  assert.equal(notWakeDone.code, 'invalid_intent')
  assert.equal(g0.calls.length, 0)

  // Session ops: preset always rejected; system authorization; high-risk switch.
  const presetOp = await gateIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'update', target: executorId, presetHint: 'reviewer' }] }, human(), s, env, { semanticGate: g0 }))
  assert.equal(presetOp.ok, false)
  assert.equal(presetOp.code, 'need_user_confirm')
  const presetExplicit = await gateIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'update', target: executorId, preset: 'reviewer' }] }, human(), s, env, { semanticGate: g0 }))
  assert.equal(presetExplicit.ok, false)
  const sysSession = await gateIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'update', target: executorId, title: '新标题' }] }, system(), s, env, { semanticGate: g0 }))
  assert.equal(sysSession.ok, false)
  assert.equal(sysSession.code, 'invalid_intent')
  const sessionGate = makeGate({ decision: 'approve' })
  const sysSessionOk = await gateIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'update', target: executorId, title: '新标题', planId: 'P-EXEC' }] }, system({ activeTurnWakePlanIds: ['P-EXEC'] }), s, env, { semanticGate: sessionGate }))
  assert.equal(sysSessionOk.ok, true)
  assert.equal(sessionGate.calls.length, 1)
  const highRiskSandbox = await gateIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'update', target: executorId, sandboxMode: 'read-only' }] }, human(), s, env, { semanticGate: g0 }))
  assert.equal(highRiskSandbox.ok, false)
  assert.equal(highRiskSandbox.code, 'need_user_confirm')
  const highRiskPermission = await gateIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'update', target: executorId, permission: 'strict' }] }, human(), s, env, { semanticGate: g0 }))
  assert.equal(highRiskPermission.ok, false)
  assert.equal(highRiskPermission.code, 'need_user_confirm')
  const highRiskArchive = await gateIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'archive', target: executorId }] }, human(), s, env, { semanticGate: g0 }))
  assert.equal(highRiskArchive.ok, false)
  assert.equal(highRiskArchive.code, 'need_user_confirm')
  const riaCwd = '/tmp/gate-ria-session'
  const riaExec = seedWorkspaceAndExecutor(h, { cwd: riaCwd, executorId: 'exec-ria', title: 'Ria自建', createdBy: 'ria' })
  const riaArchiveGate = makeGate({ decision: 'approve' })
  const riaArchive = await gateIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'archive', target: riaExec.executorId }] }, human(), s, env, { semanticGate: riaArchiveGate }))
  assert.equal(riaArchive.ok, true)
  assert.equal(riaArchive.resolvedPlan.ops[0].highRisk, false)
  assert.equal(riaArchive.resolvedPlan.ops[0].requiresIdle, true)
  assert.equal(riaArchiveGate.calls.length, 1)
  const allowRisk = settings({ allowHighRiskSessionOps: true })
  const riskGate = makeGate({ decision: 'approve' })
  const sandboxOk = await gateIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'update', target: executorId, sandboxMode: 'read-only' }] }, human(), allowRisk, env, { semanticGate: riskGate }))
  assert.equal(sandboxOk.ok, true)
  assert.equal(sandboxOk.resolvedPlan.ops[0].highRisk, true)
  assert.equal(sandboxOk.resolvedPlan.ops[0].requiresIdle, true)
  assert.equal(sandboxOk.resolvedPlan.ops[0].sandboxMode, 'read-only')
  const userArchive = await gateIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'archive', target: executorId }] }, human(), allowRisk, env, { semanticGate: makeGate() }))
  assert.equal(userArchive.ok, true)
  assert.equal(userArchive.resolvedPlan.ops[0].highRisk, true)
  const titleOnly = await gateIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'update', target: executorId, title: '仅改标题' }] }, human(), allowRisk, env, { semanticGate: makeGate() }))
  assert.equal(titleOnly.ok, true)
  assert.equal(titleOnly.resolvedPlan.ops[0].requiresIdle, false)
  assert.equal(titleOnly.resolvedPlan.ops[0].title, '仅改标题')
  assert.equal(titleOnly.resolvedPlan.ops[0].model, null)
  const modelOp = await gateIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'update', target: executorId, modelHint: 'sim' }] }, human(), allowRisk, env, { semanticGate: makeGate() }))
  assert.equal(modelOp.ok, true)
  assert.equal(modelOp.resolvedPlan.ops[0].requiresIdle, true)
  assert.deepEqual(modelOp.resolvedPlan.ops[0].model, { provider: 'sim', model: 'sim-model' })
  const badModel = await gateIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'update', target: executorId, modelHint: 'missing-model' }] }, human(), allowRisk, env, { semanticGate: g0 }))
  assert.equal(badModel.ok, false)
  assert.equal(badModel.code, 'need_user_confirm')
  assert.equal(g0.calls.length, 0)
}

// ---------------------------------------------------------------------------
// 4. Successful Resolve flows: scope / plan / tickets
// ---------------------------------------------------------------------------
// 4.1 scope (takeover + observe + create_executor + observeAutoApprove)
{
  const h = fresh()
  const cwd1 = '/tmp/scope-ws-1'
  const cwd2 = '/tmp/scope-ws-2'
  const w1 = seedWorkspaceAndExecutor(h, { cwd: cwd1, executorId: 'exec-scope-1', title: '已有执行者', workspaceName: '已有工作区' })
  const w2 = seedWorkspaceAndExecutor(h, { cwd: cwd2, executorId: 'exec-scope-2', title: '已有执行者二', workspaceName: '第二工作区' })
  h.driver.addSession({ executorId: 'host-s1', title: '宿主会话一', cwd: cwd1 })
  h.driver.addSession({ executorId: 'host-s2', title: '宿主会话二', cwd: cwd2 })
  h.driver.addSession({ executorId: 'host-new', title: '新工作区会话', cwd: '/tmp/scope-new' })
  const env = makeEnv(h, {
    resolveHostWorkspace: async hint => hint === '/tmp/scope-new' ? { name: '新工作区', driverId: 'dsh', cwd: '/tmp/scope-new' } : null,
  })
  const gate = makeGate({ decision: 'approve' })
  const intent = {
    tool: 'ria_chat_scope',
    ops: [
      { action: 'takeover', targetType: 'workspaces', targets: [w1.workspaceId] },
      { action: 'observe', targetType: 'sessions', targets: ['host-s2'] },
      { action: 'create_executor', workspaceHint: '/tmp/scope-new', driverHint: 'dsh', title: '阿文', presetHint: 'reviewer', modelHint: 'sim', sandboxMode: 'read-only', posTags: ['文档'], negTags: ['代码'], mode: 'dispatch' },
      { action: 'set_observe_auto_approve', enabled: true },
    ],
  }
  // Unconfirmed create_executor on a new workspace must be blocked before Semantic Gate (C-f154a8f4-5).
  const unconfirmedScope = await gateIntent(baseInput(h, intent, human('接管并新建执行者'), settings(), env, { semanticGate: gate }))
  assert.equal(unconfirmedScope.ok, false)
  assert.equal(unconfirmedScope.code, 'need_user_confirm')
  assert.equal(gate.calls.length, 0, 'unconfirmed new workspace in scope create_executor must not reach Semantic Gate')
  assert.match(unconfirmedScope.reason, /\/tmp\/scope-new/)
  assert.match(unconfirmedScope.reason, /阿文/)
  assert.match(unconfirmedScope.reason, /read-only/)
  assert.equal(unconfirmedScope.pendingWorkspaceDrafts?.length, 1)
  const confirmedScopeSnap = human('确认', {
    activeTurn: 2,
    pendingConfirmation: {
      sourceTurn: 1,
      tool: 'ria_chat_scope',
      reason: unconfirmedScope.reason,
      question: unconfirmedScope.question,
      options: unconfirmedScope.options,
      workspaceDrafts: unconfirmedScope.pendingWorkspaceDrafts,
    },
    pendingWorkspaceDrafts: unconfirmedScope.pendingWorkspaceDrafts,
  })
  const out = await gateIntent(baseInput(h, intent, confirmedScopeSnap, settings(), env, { semanticGate: gate }))
  assert.equal(out.ok, true)
  assert.equal(gate.calls.length, 1)
  const plan = out.resolvedPlan
  assert.equal(plan.ops.length, 4)
  assert.equal(plan.newWorkspaces.length, 1)
  const draft = plan.newWorkspaces[0]
  assert.equal(draft.workspaceId, unconfirmedScope.pendingWorkspaceDrafts[0].workspaceId,
    'confirmed scope create_executor must reuse the cached pending workspaceId')
  assert.equal(draft.cwd, '/tmp/scope-new')
  assert.equal(draft.name, '新工作区')
  assert.equal(draft.driverId, 'dsh')
  assert.equal(plan.createExecutors.length, 1)
  const create = plan.createExecutors[0]
  assert.equal(create.title, '阿文')
  assert.equal(create.preset, 'reviewer')
  assert.deepEqual(create.model, { provider: 'sim', model: 'sim-model' })
  assert.equal(create.sandboxMode, 'read-only')
  assert.equal(create.mode, 'dispatch')
  assert.deepEqual(create.posTags, ['文档'])
  assert.deepEqual(create.negTags, ['代码'])
  assert.equal(create.workspace.create, true)
  assert.equal(create.workspace.workspaceId, draft.workspaceId)
  assert.equal(create.workspace.draft.workspaceId, draft.workspaceId)
  assert.deepEqual(create.createSpec, { cwd: '/tmp/scope-new', title: '阿文', workspaceTitle: '新工作区', preset: 'reviewer', model: { provider: 'sim', model: 'sim-model' }, sandboxMode: 'read-only' })
  assert.ok(create.ruleTitle && create.ruleTitle.includes('阿文'))
  assert.ok(create.ruleBody.includes('文档') && create.ruleBody.includes('代码'))
  assert.equal(plan.userRules.length, 0)
  assert.equal(plan.ops[2].createExecutor.ruleTitle, create.ruleTitle)
  assert.equal(plan.observeAutoApprove, true)
  assert.equal(plan.ops[3].observeAutoApprove, true)
  const changeS1 = plan.sessionChanges.find(item => item.executorId === 'host-s1')
  const changeS2 = plan.sessionChanges.find(item => item.executorId === 'host-s2')
  assert.ok(changeS1)
  assert.ok(changeS2)
  assert.equal(changeS1.fromMode, null)
  assert.equal(changeS1.toMode, 'dispatch')
  assert.equal(changeS1.workspaceId, w1.workspaceId)
  assert.equal(changeS2.fromMode, null)
  assert.equal(changeS2.toMode, 'observe')
  assert.equal(changeS2.workspaceId, w2.workspaceId)
  assert.ok(plan.touchedWorkspaceIds.includes(w1.workspaceId))
  assert.ok(plan.touchedWorkspaceIds.includes(w2.workspaceId))
  assert.ok(plan.touchedWorkspaceIds.includes(draft.workspaceId))
  const reconKeys = plan.reconWorkspaceLocators.map(item => `${item.driverId}|${item.cwd}`)
  assert.ok(reconKeys.includes('dsh|/tmp/scope-new'))
  assert.ok(reconKeys.includes('dsh|' + cwd1))
  assert.ok(reconKeys.includes('dsh|' + cwd2))
  assert.equal(plan.expectedExecutorSnapshots.get('host-s1').present, false)
  assert.equal(plan.expectedExecutorSnapshots.get('host-s2').present, false)
  const locators = plan.expectedWorkspaceLocators
  assert.ok(locators.some(item => item.cwd === '/tmp/scope-new' && item.exists === false))
  assert.ok(locators.some(item => item.workspaceId === w1.workspaceId && item.exists === true))

  // Rejections: unknown preset / model, name collision, workspace-as-session, ACP read-only.
  const noGate = makeGate({ decision: 'reject', reason: 'should not reach semantic' })
  const unknownPreset = await gateIntent(baseInput(h, { tool: 'ria_chat_scope', ops: [{ action: 'create_executor', workspaceHint: '/tmp/scope-new', driverHint: 'dsh', title: '阿武', presetHint: 'does-not-exist' }] }, human(), settings(), env, { semanticGate: noGate }))
  assert.equal(unknownPreset.ok, false)
  assert.equal(unknownPreset.code, 'need_user_confirm')
  assert.ok(unknownPreset.candidates.includes('reviewer'))
  const unknownModel = await gateIntent(baseInput(h, { tool: 'ria_chat_scope', ops: [{ action: 'create_executor', workspaceHint: '/tmp/scope-new', driverHint: 'dsh', title: '阿武', modelHint: 'no-such-model' }] }, human(), settings(), env, { semanticGate: noGate }))
  assert.equal(unknownModel.ok, false)
  assert.equal(unknownModel.code, 'need_user_confirm')
  const collision = await gateIntent(baseInput(h, { tool: 'ria_chat_scope', ops: [{ action: 'create_executor', workspaceHint: w1.workspaceId, title: '宿主会话一' }] }, human(), settings(), env, { semanticGate: noGate }))
  assert.equal(collision.ok, false)
  assert.equal(collision.code, 'need_user_confirm')
  assert.ok(collision.candidates.includes('host-s1'))
  const workspaceAsSession = await gateIntent(baseInput(h, { tool: 'ria_chat_scope', ops: [{ action: 'takeover', targetType: 'sessions', targets: [w1.workspaceId] }] }, human(), settings(), env, { semanticGate: noGate }))
  assert.equal(workspaceAsSession.ok, false)
  assert.equal(workspaceAsSession.code, 'invalid_intent')
  assert.equal(noGate.calls.length, 0)

  const acpDriver = new SimExecutorDriver({
    driverId: 'acp:scope',
    kind: 'acp',
    capabilities: { supportsMidTurnSteer: false, supportsImages: false, supportsReadOnlyInspector: false },
  })
  h.registry.registerDriver(acpDriver)
  const acpCwd = '/tmp/scope-acp'
  seedWorkspaceAndExecutor(h, { driver: acpDriver, driverId: 'acp:scope', cwd: acpCwd, executorId: 'exec-acp-scope', title: 'ACP会话', workspaceName: 'ACP工作区' })
  const acpReadOnly = await gateIntent(baseInput(h, { tool: 'ria_chat_scope', ops: [{ action: 'create_executor', workspaceHint: acpCwd, driverHint: 'acp:scope', title: '只读执行者', sandboxMode: 'read-only' }] }, human(), settings(), env, { semanticGate: noGate }))
  assert.equal(acpReadOnly.ok, false)
  assert.equal(acpReadOnly.code, 'need_user_confirm')

  // Unfollow net diff for an existing managed executor.
  const unfollow = await resolveScopeIntent(baseInput(h, { tool: 'ria_chat_scope', ops: [{ action: 'unfollow', targetType: 'sessions', targets: ['exec-scope-1'] }] }, human(), settings(), env))
  assert.equal(unfollow.ok, true)
  assert.equal(unfollow.resolvedPlan.sessionChanges.length, 1)
  assert.equal(unfollow.resolvedPlan.sessionChanges[0].fromMode, 'dispatch')
  assert.equal(unfollow.resolvedPlan.sessionChanges[0].toMode, 'unfollowed')
  assert.equal(unfollow.resolvedPlan.expectedExecutorSnapshots.get('exec-scope-1').present, true)
}

// 4.2 plan (Todo / schedule / triggers / finalize / high-risk)
{
  const h = fresh()
  const cwd = '/tmp/plan-ws'
  const { workspaceId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-plan', title: '计划执行者' })
  const env = makeEnv(h)
  const s = settings()
  const clock = h.clock.now()
  createTicket(h, { ticketId: 'T-plan-open', cwd, at: 1000 })
  createTicket(h, { ticketId: 'T-plan-done', cwd, at: 1100 })
  settleTicket(h, 'T-plan-done', 'done', { at: 1110 })

  const pending = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'pending', notes: '待办事项\n第二行' }] }, human(), s, env))
  assert.equal(pending.ok, true)
  const pendingOp = pending.resolvedPlan.ops[0]
  assert.equal(pendingOp.status, 'pending')
  assert.equal(pendingOp.trigger, null)
  assert.equal(pendingOp.finalize, null)
  assert.equal(pendingOp.displayTitle, '待办事项')
  assert.equal(pendingOp.scheduleCreate, null)
  assert.equal(pendingOp.scheduleEdit, null)
  assert.equal(pendingOp.requiresHumanTurn, false)
  assert.equal(pendingOp.actor, 'user')
  assert.deepEqual(pending.resolvedPlan.expectedPlanUpdatedAt, {})
  assert.ok(pendingOp.planId.length > 0)

  const scheduleGate = makeGate({ decision: 'approve' })
  const schedule = await gateIntent(baseInput(h, {
    tool: 'ria_chat_plan',
    ops: [{ action: 'create', status: 'active', notes: '发布计划', trigger: { kind: 'schedule', timing: { kind: 'at', at: clock + 5000 } } }],
  }, human(), s, env, { semanticGate: scheduleGate }))
  assert.equal(schedule.ok, true)
  const scheduleOp = schedule.resolvedPlan.ops[0]
  assert.equal(scheduleOp.status, 'active')
  assert.equal(scheduleOp.trigger.kind, 'schedule')
  assert.equal(scheduleOp.trigger.triggerVersion, 1)
  assert.equal(scheduleOp.trigger.scheduleId, null)
  assert.equal(scheduleOp.trigger.createSchedule, true)
  assert.equal(scheduleOp.trigger.firedAt, null)
  assert.equal(scheduleOp.requiresHumanTurn, true)
  assert.ok(scheduleOp.scheduleCreate)
  assert.equal(scheduleOp.scheduleCreate.title, '发布计划')
  assert.deepEqual(scheduleOp.scheduleCreate.timing, { kind: 'at', at: clock + 5000 })
  assert.ok(scheduleOp.scheduleCreate.prompt.includes(`[RIA_PLAN_SCHEDULE planId=${scheduleOp.planId} triggerVersion=1]`))
  assert.ok(scheduleOp.scheduleCreate.prompt.includes('发布计划'))
  assert.equal(scheduleGate.calls.length, 1)
  assert.equal(scheduleGate.calls[0].resolvedPlan.ops[0].scheduleCreate.title, '发布计划')

  // Existing plans for update / pause / resume / clear / finalize / topicTitle.
  insertPlan(h, {
    planId: 'P-EXIST',
    notes: '原计划',
    createdAt: 900,
    updatedAt: 900,
    trigger: { kind: 'schedule', timing: { kind: 'at', at: 200000 }, scheduleId: 'sched-1', triggerVersion: 1, firedAt: null, deliveryMessageId: null },
  })
  insertPlan(h, {
    planId: 'P-PAUSED-FUTURE',
    status: 'paused',
    notes: '暂停可恢复',
    statusReason: '用户暂停',
    createdAt: 850,
    updatedAt: 850,
    trigger: { kind: 'schedule', timing: { kind: 'at', at: 300000 }, scheduleId: 'sched-p', triggerVersion: 1, firedAt: null, deliveryMessageId: null },
  })
  insertPlan(h, {
    planId: 'P-PAUSED-EXPIRED',
    status: 'paused',
    notes: '暂停已过期',
    statusReason: '用户暂停',
    createdAt: 800,
    updatedAt: 800,
    trigger: { kind: 'schedule', timing: { kind: 'at', at: 500 }, scheduleId: 'sched-old', triggerVersion: 1, firedAt: null, deliveryMessageId: null },
  })
  insertPlan(h, { planId: 'P-DONE', notes: '待结项', createdAt: 700, updatedAt: 700 })
  insertPlan(h, { planId: 'P-TOPIC', notes: '主题计划', createdAt: 600, updatedAt: 600 })
  insertPlan(h, { planId: 'P-ACTIVE-TRIG', notes: '带触发器', createdAt: 500, updatedAt: 500, trigger: { kind: 'schedule', timing: { kind: 'at', at: 400000 }, scheduleId: 'sched-a', triggerVersion: 1, firedAt: null, deliveryMessageId: null } })
  createTicket(h, { ticketId: 'T-plan-inflight', cwd, planId: 'P-DONE', at: 1200 })
  createTicket(h, { ticketId: 'T-topic', cwd, planId: 'P-TOPIC', at: 1300 })

  const update = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'update', planId: 'P-EXIST', notes: '更新后的计划' }] }, human(), s, env))
  assert.equal(update.ok, true)
  const updateOp = update.resolvedPlan.ops[0]
  assert.equal(updateOp.existingPlan.planId, 'P-EXIST')
  assert.equal(updateOp.notes, '更新后的计划')
  assert.equal(updateOp.status, 'active')
  assert.equal(updateOp.trigger.scheduleId, 'sched-1')
  assert.equal(updateOp.scheduleCreate, null)
  assert.ok(updateOp.scheduleEdit && updateOp.scheduleEdit.action === 'update')
  assert.equal(updateOp.scheduleEdit.scheduleId, 'sched-1')
  assert.ok(updateOp.scheduleEdit.patch.prompt.includes('更新后的计划'))
  assert.equal(update.resolvedPlan.expectedPlanUpdatedAt['P-EXIST'], 900)

  const paused = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'set_status', planId: 'P-EXIST', status: 'paused' }] }, human(), s, env))
  assert.equal(paused.ok, true)
  const pausedOp = paused.resolvedPlan.ops[0]
  assert.equal(pausedOp.status, 'paused')
  assert.equal(pausedOp.statusReason, '用户暂停')
  assert.equal(pausedOp.scheduleEdit.action, 'update')
  assert.deepEqual(pausedOp.scheduleEdit.patch, { active: false })

  const resumed = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'set_status', planId: 'P-PAUSED-FUTURE', status: 'active' }] }, human(), s, env))
  assert.equal(resumed.ok, true)
  const resumedOp = resumed.resolvedPlan.ops[0]
  assert.equal(resumedOp.status, 'active')
  assert.equal(resumedOp.requiresHumanTurn, true)
  assert.equal(resumedOp.scheduleCreate, null)
  assert.equal(resumedOp.scheduleEdit.action, 'update')
  assert.equal(resumedOp.scheduleEdit.patch.active, true)
  assert.equal(resumedOp.scheduleEdit.scheduleId, 'sched-p')
  assert.ok(resumedOp.scheduleEdit.patch.prompt.includes('暂停可恢复'))

  const expired = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'set_status', planId: 'P-PAUSED-EXPIRED', status: 'active' }] }, human(), s, env))
  assert.equal(expired.ok, false)
  assert.equal(expired.code, 'need_user_confirm')
  assert.ok(expired.options.includes('清除触发器立即执行'))

  const cleared = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'clear_trigger', planId: 'P-EXIST' }] }, human(), s, env))
  assert.equal(cleared.ok, true)
  assert.equal(cleared.resolvedPlan.ops[0].trigger, null)
  assert.deepEqual(cleared.resolvedPlan.ops[0].scheduleEdit, { scheduleId: 'sched-1', action: 'delete' })

  const setTrigger = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'set_trigger', planId: 'P-EXIST', trigger: { kind: 'schedule', timing: { kind: 'at', at: clock + 9000 } } }] }, human(), s, env))
  assert.equal(setTrigger.ok, true)
  const stOp = setTrigger.resolvedPlan.ops[0]
  assert.equal(stOp.trigger.triggerVersion, 2)
  assert.equal(stOp.trigger.createSchedule, true)
  assert.ok(stOp.scheduleCreate)
  assert.deepEqual(stOp.scheduleEdit, { scheduleId: 'sched-1', action: 'delete' })

  const finalized = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'set_status', planId: 'P-EXIST', status: 'done', reason: '发布完成' }] }, human(), s, env))
  assert.equal(finalized.ok, true)
  const finOp = finalized.resolvedPlan.ops[0]
  assert.equal(finOp.finalize, 'done')
  assert.equal(finOp.statusReason, '发布完成')
  assert.deepEqual(finOp.scheduleEdit, { scheduleId: 'sched-1', action: 'delete' })

  const doneInflight = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'set_status', planId: 'P-DONE', status: 'done' }] }, human(), s, env))
  assert.equal(doneInflight.ok, false)
  assert.equal(doneInflight.code, 'need_user_confirm')
  assert.deepEqual(doneInflight.candidates, ['T-plan-inflight'])
  const cancelInflightSystem = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'set_status', planId: 'P-DONE', status: 'cancelled' }] }, system({ activeTurnWakePlanIds: ['P-DONE'] }), s, env))
  assert.equal(cancelInflightSystem.ok, false)
  assert.equal(cancelInflightSystem.code, 'invalid_intent')
  assert.deepEqual(cancelInflightSystem.candidates, ['T-plan-inflight'])
  const doneInflightSystem = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'set_status', planId: 'P-DONE', status: 'done' }] }, system({ activeTurnWakePlanIds: ['P-DONE'] }), s, env))
  assert.equal(doneInflightSystem.ok, false)
  assert.equal(doneInflightSystem.code, 'invalid_intent')

  const pendingTrig = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'set_status', planId: 'P-ACTIVE-TRIG', status: 'pending' }] }, human(), s, env))
  assert.equal(pendingTrig.ok, false)
  assert.equal(pendingTrig.code, 'invalid_intent')

  const topicRename = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'update', planId: 'P-TOPIC', topicTitle: '新主题名' }] }, human(), s, env))
  assert.equal(topicRename.ok, true)
  const topicOp = topicRename.resolvedPlan.ops[0]
  assert.ok(topicOp.topicId)
  assert.equal(topicOp.topicTitle, '新主题名')
  assert.equal(topicOp.displayTitle, '主题计划', 'plan displayTitle stays on the stable notes first line')
  const noTopic = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'update', planId: 'P-ACTIVE-TRIG', topicTitle: '无处可改' }] }, human(), s, env))
  assert.equal(noTopic.ok, false)
  assert.equal(noTopic.code, 'invalid_intent')

  const onBoot = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '重启检查', trigger: { kind: 'on_boot' } }] }, human(), s, env))
  assert.equal(onBoot.ok, true)
  assert.deepEqual(onBoot.resolvedPlan.ops[0].trigger, { kind: 'on_boot', armedBootId: 'boot-current', firedAt: null })
  const noBootEnv = makeEnv(h, { currentBootId: '' })
  const noBoot = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '重启检查', trigger: { kind: 'on_boot' } }] }, human(), s, noBootEnv))
  assert.equal(noBoot.ok, false)
  assert.equal(noBoot.code, 'need_user_confirm')

  const onTickets = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '等工单后发布', trigger: { kind: 'on_tickets', watchTicketHints: ['T-plan-open'], mode: 'any', match: 'terminal', condition: '测试全部通过' } }] }, human(), s, env))
  assert.equal(onTickets.ok, true)
  assert.deepEqual(onTickets.resolvedPlan.ops[0].trigger, { kind: 'on_tickets', ticketIds: ['T-plan-open'], mode: 'any', match: 'terminal', condition: '测试全部通过', firedAt: null })
  const alreadyDone = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '已满足', trigger: { kind: 'on_tickets', watchTicketHints: ['T-plan-done'] } }] }, human(), s, env))
  assert.equal(alreadyDone.ok, false)
  assert.equal(alreadyDone.code, 'need_user_confirm')
  const missingWatch = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '缺失', trigger: { kind: 'on_tickets', watchTicketHints: ['T-nope'] } }] }, human(), s, env))
  assert.equal(missingWatch.ok, false)
  assert.equal(missingWatch.code, 'need_user_confirm')

  const onDriver = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '等待远端', trigger: { kind: 'on_driver_ready', driverHint: 'dsh' } }] }, human(), s, env))
  assert.equal(onDriver.ok, true)
  assert.deepEqual(onDriver.resolvedPlan.ops[0].trigger, { kind: 'on_driver_ready', driverId: 'dsh', firedAt: null })
  const onlineEnv = makeEnv(h, { isDriverOnline: id => id === 'dsh' })
  const driverOnline = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '已在线', trigger: { kind: 'on_driver_ready', driverHint: 'dsh' } }] }, human(), s, onlineEnv))
  assert.equal(driverOnline.ok, false)
  assert.equal(driverOnline.code, 'need_user_confirm')

  const noScheduleEnv = makeEnv(h, { noHostSchedule: true })
  const noSchedule = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '无宿主定时', trigger: { kind: 'schedule', timing: { kind: 'at', at: clock + 5000 } } }] }, human(), s, noScheduleEnv))
  assert.equal(noSchedule.ok, false)
  assert.equal(noSchedule.code, 'need_user_confirm')
  const pastSchedule = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '过去时间', trigger: { kind: 'schedule', timing: { kind: 'at', at: clock - 1 } } }] }, human(), s, env))
  assert.equal(pastSchedule.ok, false)
  assert.equal(pastSchedule.code, 'need_user_confirm')

  const highRiskEnv = makeEnv(h)
  const highRisk = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '将执行者权限调为 danger-full-access 后恢复原权限' }] }, human(), s, highRiskEnv))
  assert.equal(highRisk.ok, false)
  assert.equal(highRisk.code, 'need_user_confirm')
  const highRiskAllowed = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '将执行者权限调为 danger-full-access 后恢复原权限' }] }, human(), settings({ allowHighRiskSessionOps: true }), env))
  assert.equal(highRiskAllowed.ok, true)
  assert.equal(highRiskAllowed.resolvedPlan.ops[0].requiresHighRiskOps, true)
  assert.ok(highRiskAllowed.resolvedPlan.ops[0].highRiskReasons.length > 0)
  const reviewPlan = await resolvePlanIntent(baseInput(h, {
    tool: 'ria_chat_plan',
    ops: [{ action: 'create', status: 'active', notes: '待修复完成后恢复复查单，由 Ria 顾问只读复查' }],
  }, human(), s, env))
  assert.equal(reviewPlan.ok, true, JSON.stringify(reviewPlan))
  assert.equal(reviewPlan.resolvedPlan.ops[0].requiresHighRiskOps, false)
  const reviewByReadOnlyMode = await resolvePlanIntent(baseInput(h, {
    tool: 'ria_chat_plan',
    ops: [{ action: 'create', status: 'active', notes: '由 Ria 顾问以只读模式复查修复结果' }],
  }, human(), s, env))
  assert.equal(reviewByReadOnlyMode.ok, true, JSON.stringify(reviewByReadOnlyMode))
  assert.equal(reviewByReadOnlyMode.resolvedPlan.ops[0].requiresHighRiskOps, false)
  for (const notes of ['将会话切回只读', '将阿程改为 read-only', '锁为只读']) {
    const risk = await resolvePlanIntent(baseInput(h, {
      tool: 'ria_chat_plan',
      ops: [{ action: 'create', status: 'active', notes }],
    }, human(), s, env))
    assert.equal(risk.ok, false, `${notes} must be high risk`)
    assert.equal(risk.code, 'need_user_confirm')
  }
  const restoreReadOnly = await resolvePlanIntent(baseInput(h, {
    tool: 'ria_chat_plan',
    ops: [{ action: 'create', status: 'active', notes: '完成后恢复只读权限' }],
  }, human(), s, env))
  assert.equal(restoreReadOnly.ok, false)
  assert.equal(restoreReadOnly.code, 'need_user_confirm')
  void workspaceId
}

// 4.3 tickets (Phase A, create, update/reopen/cancel/steer, validation)
{
  const h = fresh()
  const cwd = '/tmp/tickets-ws'
  const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-tk', title: '工单执行者', workspaceName: '工单工作区' })
  const workspaceId = seeded.workspaceId
  addCognition(h, { cognitionId: 'C-TK-G', scope: 'global', title: '全局规则标题', body: '全局规则正文' })
  addCognition(h, { cognitionId: 'C-TK-U', scope: 'user', title: '用户偏好标题', body: '用户偏好正文' })
  addCognition(h, { cognitionId: 'C-TK-P', scope: `project:${workspaceId}`, title: '项目规则标题', body: '项目规则正文' })
  addCognition(h, { cognitionId: 'C-TK-PENDING', scope: `project:${workspaceId}`, status: 'pending_review', source: 'inspector_audit', title: '待审秘密标题', body: '待审秘密正文' })
  const other = seedWorkspaceAndExecutor(h, { cwd: '/tmp/tickets-other', executorId: 'exec-tk-other', title: '其他执行者', workspaceName: '其他工作区' })
  addCognition(h, { cognitionId: 'C-TK-OTHER', scope: `project:${other.workspaceId}`, title: '其他项目规则标题', body: '其他项目规则正文' })
  const env = makeEnv(h)
  const s = settings()
  const capture = []
  const gate = makeGate({ decision: 'approve' })
  const created = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '实现搜索功能', acceptance: '可按关键词搜索', workspaceHint: '工单工作区' }],
  }, human(), s, env, { semanticGate: gate, phaseA: phaseAExisting(workspaceId, capture) }))
  assert.equal(created.ok, true)
  assert.equal(gate.calls.length, 1)
  assert.equal(capture.length, 1)
  const phaseAInput = capture[0]
  const captureText = JSON.stringify(phaseAInput)
  assert.equal(captureText.includes('待审秘密标题'), false)
  assert.equal(captureText.includes('待审秘密正文'), false)
  assert.equal(Array.isArray(phaseAInput.concurrentWrites), true)
  assert.equal(phaseAInput.concurrentWrites.length, 0)
  const targetProfile = phaseAInput.workspaces.find(item => item.workspaceId === workspaceId)
  const otherProfile = phaseAInput.workspaces.find(item => item.workspaceId === other.workspaceId)
  assert.ok(targetProfile.rules.some(rule => rule.title === '项目规则标题'))
  assert.equal(targetProfile.rules.some(rule => rule.title === '其他项目规则标题'), false)
  assert.ok(otherProfile.rules.some(rule => rule.title === '其他项目规则标题'))
  assert.equal(otherProfile.rules.some(rule => rule.title === '项目规则标题'), false)
  assert.ok(phaseAInput.globalRules.some(rule => rule.title === '全局规则标题'))
  assert.ok(phaseAInput.userRules.some(rule => rule.title === '用户偏好标题'))
  assert.equal(phaseAInput.globalRules.some(rule => rule.title === '待审秘密标题'), false)
  assert.equal(phaseAInput.userRules.some(rule => rule.title === '待审秘密标题'), false)
  assert.equal(phaseAInput.plans.some(item => item.status !== 'active'), false)
  const batch = created.resolvedPlan
  assert.equal(batch.markReviewedOnly, false)
  assert.equal(batch.creates.length, 1)
  const create = batch.creates[0]
  assert.equal(create.goal, '实现搜索功能')
  assert.equal(create.acceptance, '可按关键词搜索')
  assert.equal(create.driverId, 'dsh')
  assert.equal(create.workspaceCwd, cwd)
  assert.equal(create.accessMode, 'write')
  assert.equal(create.workspace.kind, 'existing')
  assert.equal(create.workspace.workspaceId, workspaceId)
  assert.equal(create.preferredExecutorId, 'exec-tk')
  assert.equal(create.executorDecision.kind, 'dispatch')
  assert.equal(create.executorDecision.executorId, 'exec-tk')
  assert.deepEqual(create.follows, [])
  assert.equal(create.planId, null)
  assert.equal(create.observeExecutor, null)
  assert.equal(create.requiresPlanForWrapUp, false)
  assert.equal(batch.newWorkspaces.length, 0)
  assert.ok(batch.expectedWorkspaceLocators.some(item => item.workspaceId === workspaceId && item.exists === true))

  // planId must be active; followsHint must resolve to a real ticket.
  insertPlan(h, { planId: 'P-TK', notes: '工单计划', createdAt: 700, updatedAt: 700 })
  createTicket(h, { ticketId: 'T-TK-FOLLOW', cwd, at: 800 })
  const withPlan = await gateIntent(baseInput(h, { tool: 'ria_chat_tickets', create: [{ goal: '带计划建单', planId: 'P-TK', followsHint: 'T-TK-FOLLOW' }] }, human(), s, env, { semanticGate: makeGate(), phaseA: phaseAExisting(workspaceId) }))
  assert.equal(withPlan.ok, true)
  assert.equal(withPlan.resolvedPlan.creates[0].planId, 'P-TK')
  assert.deepEqual(withPlan.resolvedPlan.creates[0].follows, ['T-TK-FOLLOW'])
  assert.ok(withPlan.resolvedPlan.expectedTicketVersions['T-TK-FOLLOW'] > 0)
  const badPlan = await gateIntent(baseInput(h, { tool: 'ria_chat_tickets', create: [{ goal: '坏计划', planId: 'P-missing' }] }, human(), s, env, { semanticGate: makeGate(), phaseA: phaseAExisting(workspaceId) }))
  assert.equal(badPlan.ok, false)
  assert.equal(badPlan.code, 'invalid_intent')
  const badFollow = await gateIntent(baseInput(h, { tool: 'ria_chat_tickets', create: [{ goal: '坏上游', followsHint: 'T-missing' }] }, human(), s, env, { semanticGate: makeGate(), phaseA: phaseAExisting(workspaceId) }))
  assert.equal(badFollow.ok, false)
  assert.equal(badFollow.code, 'invalid_intent')

  // Phase A need_user_confirm / wrap-up plan requirement / concurrent write / dispatchSpec.
  const noGate = makeGate({ decision: 'reject', reason: 'should not reach semantic' })
  const needConfirm = await gateIntent(baseInput(h, { tool: 'ria_chat_tickets', create: [{ goal: '归属不明' }] }, human(), s, env, { semanticGate: noGate, phaseA: async () => ({ workspace: { kind: 'need_user_confirm', reason: '无法确定项目归属', options: ['选 A', '选 B'] }, accessMode: 'read', concurrentWriteConflict: false }) }))
  assert.equal(needConfirm.ok, false)
  assert.equal(needConfirm.code, 'need_user_confirm')
  assert.ok(needConfirm.options.includes('选 A'))
  const wrapUp = await gateIntent(baseInput(h, { tool: 'ria_chat_tickets', create: [{ goal: '需要收尾' }] }, human(), s, env, { semanticGate: noGate, phaseA: phaseAExisting(workspaceId, null, { requiresPlanForWrapUp: true, requiresPlanReason: '需在完成后恢复权限' }) }))
  assert.equal(wrapUp.ok, false)
  assert.equal(wrapUp.code, 'invalid_intent')
  assert.ok(wrapUp.reason.includes('需在完成后恢复权限'))
  createTicket(h, { ticketId: 'T-TK-CONFLICT-RUN', cwd, executorId: 'exec-tk', at: 900 })
  dispatchTicket(h, 'T-TK-CONFLICT-RUN', 'exec-tk', 950)
  const concurrentCapture = []
  const conflict = await gateIntent(baseInput(h, { tool: 'ria_chat_tickets', create: [{ goal: '并发写' }] }, human(), s, env, { semanticGate: noGate, phaseA: phaseAExisting(workspaceId, concurrentCapture, { concurrentWriteConflict: true }) }))
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'need_user_confirm')
  assert.equal(conflict.options.length, 3)
  assert.ok(concurrentCapture[0].concurrentWrites.some(item => item.ticketId === 'T-TK-CONFLICT-RUN'))
  const ignoredWithoutSameRepoWrite = await gateIntent(baseInput(h, { tool: 'ria_chat_tickets', create: [{ goal: '无同仓写工单不应误报' }] }, human(), s, env, { semanticGate: makeGate(), phaseA: phaseAExisting(other.workspaceId, null, { concurrentWriteConflict: true }) }))
  assert.equal(ignoredWithoutSameRepoWrite.ok, true)
  settleTicket(h, 'T-TK-CONFLICT-RUN', 'done')
  const withSpec = await gateIntent(baseInput(h, { tool: 'ria_chat_tickets', create: [{ goal: '新建执行者工单' }] }, human(), s, env, { semanticGate: makeGate(), phaseA: phaseAExisting(workspaceId, null, { dispatchSpec: { preset: 'reviewer', model: { provider: 'sim', model: 'sim-model' } } }) }))
  assert.equal(withSpec.ok, true)
  assert.deepEqual(withSpec.resolvedPlan.creates[0].dispatchSpec, { preset: 'reviewer', model: { provider: 'sim', model: 'sim-model' } })
  assert.equal(withSpec.resolvedPlan.creates[0].executorDecision.kind, 'create')
  // A trusted ask_user_question card answer is part of the semantic Gate evidence,
  // and newExecutor forces a dedicated executor even when Phase A prefers a busy one.
  const cardAnswer = {
    seq: 2,
    turn: 1,
    at: 1001,
    channel: 'web',
    text: '用户回答提问 id=dispatch_choice：新建独立执行者立即派',
    origin: 'question_answer',
  }
  const originalRequirement = {
    seq: 1,
    turn: 1,
    at: 1000,
    channel: 'web',
    text: 'Inspector用ptc模式，模型配置跟随chat',
  }
  const snapshotWithCardAnswer = human('Inspector用ptc模式，模型配置跟随chat', {
    messages: [originalRequirement, cardAnswer],
    currentTurnHumanMessages: [originalRequirement, cardAnswer],
  })
  const newExecutorGate = makeGate()
  const newExecutor = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{
      goal: '将 Inspector 会话 preset 固定为 ptc，并让模型跟随 Chat 当前模型',
      acceptance: 'npm test 全绿',
      workspaceHint: '工单工作区',
      newExecutor: { title: 'Ria 开发2', sandboxMode: 'workspace-write' },
    }],
  }, snapshotWithCardAnswer, s, env, {
    semanticGate: newExecutorGate,
    phaseA: phaseAExisting(workspaceId, null, { preferredExecutorId: 'exec-tk' }),
  }))
  assert.equal(newExecutor.ok, true)
  assert.equal(newExecutorGate.calls.length, 1)
  assert.ok(newExecutorGate.calls[0].evidence.currentTurnHumanMessages.some(message =>
    message.origin === 'question_answer' && message.text.includes('新建独立执行者立即派'),
  ))
  assert.equal(newExecutor.resolvedPlan.creates[0].executorDecision.kind, 'create')
  assert.equal(newExecutor.resolvedPlan.creates[0].executorDecision.driverId, 'dsh')
  assert.equal(newExecutor.resolvedPlan.creates[0].preferredExecutorId, null)
  assert.deepEqual(newExecutor.resolvedPlan.creates[0].dispatchSpec, {
    title: 'Ria 开发2',
    sandboxMode: 'workspace-write',
  })
  // Phase A may still hallucinate a preferred executor; newExecutor must hard-clear it
  // before host-session validation or observe registration.
  const newExecutorIgnoresPreferred = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{
      goal: '不存在的优先执行者不应阻塞新执行者建单',
      workspaceHint: '工单工作区',
      newExecutor: { sandboxMode: 'workspace-write' },
    }],
  }, human(), s, env, {
    semanticGate: makeGate(),
    phaseA: phaseAExisting(workspaceId, null, { preferredExecutorId: 'session-not-present' }),
  }))
  assert.equal(newExecutorIgnoresPreferred.ok, true)
  assert.equal(newExecutorIgnoresPreferred.resolvedPlan.creates[0].executorDecision.kind, 'create')
  assert.equal(newExecutorIgnoresPreferred.resolvedPlan.creates[0].preferredExecutorId, null)
  const badSpec = await gateIntent(baseInput(h, { tool: 'ria_chat_tickets', create: [{ goal: '坏 spec' }] }, human(), s, env, { semanticGate: noGate, phaseA: phaseAExisting(workspaceId, null, { dispatchSpec: { preset: 'missing-preset' } }) }))
  assert.equal(badSpec.ok, false)
  assert.equal(badSpec.code, 'need_user_confirm')
  const conflictingExecutorSources = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{
      goal: '新建与指定执行者冲突',
      workspaceHint: '工单工作区',
      executorHint: 'exec-tk',
      newExecutor: { title: '另一个执行者' },
    }],
  }, human(), s, env, { semanticGate: noGate, phaseA: phaseAExisting(workspaceId) }))
  assert.equal(conflictingExecutorSources.ok, false)
  assert.equal(conflictingExecutorSources.code, 'invalid_intent')
  const duplicateNewExecutorTitle = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{
      goal: '同名新执行者',
      workspaceHint: '工单工作区',
      newExecutor: { title: '工单执行者' },
    }],
  }, human(), s, env, { semanticGate: noGate, phaseA: phaseAExisting(workspaceId) }))
  assert.equal(duplicateNewExecutorTitle.ok, false)
  assert.equal(duplicateNewExecutorTitle.code, 'need_user_confirm')
  assert.deepEqual(duplicateNewExecutorTitle.candidates, ['exec-tk'])
  const readOnlyNewExecutorForWrite = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{
      goal: '写工单却要只读新执行者',
      workspaceHint: '工单工作区',
      newExecutor: { sandboxMode: 'read-only' },
    }],
  }, human(), s, env, { semanticGate: noGate, phaseA: phaseAExisting(workspaceId) }))
  assert.equal(readOnlyNewExecutorForWrite.ok, false)
  assert.equal(readOnlyNewExecutorForWrite.code, 'invalid_intent')
  const readOnlyPhaseADispatchSpec = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '写工单但 Phase A 给出只读 dispatchSpec', workspaceHint: '工单工作区' }],
  }, human(), s, env, {
    semanticGate: noGate,
    phaseA: phaseAExisting(workspaceId, null, { dispatchSpec: { sandboxMode: 'read-only' } }),
  }))
  assert.equal(readOnlyPhaseADispatchSpec.ok, false)
  assert.equal(readOnlyPhaseADispatchSpec.code, 'invalid_intent')
  const duplicateBatchNewExecutorTitle = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [
      { goal: '同批新执行者甲', workspaceHint: '工单工作区', newExecutor: { title: 'Ria 开发3' } },
      { goal: '同批新执行者乙', workspaceHint: '工单工作区', newExecutor: { title: 'Ria 开发3' } },
    ],
  }, human(), s, env, { semanticGate: noGate, phaseA: phaseAExisting(workspaceId) }))
  assert.equal(duplicateBatchNewExecutorTitle.ok, false)
  assert.equal(duplicateBatchNewExecutorTitle.code, 'need_user_confirm')
  assert.ok(duplicateBatchNewExecutorTitle.reason.includes('同一批'))
  assert.equal(noGate.calls.length, 0)

  // update (including executorHint preflight), reopen, cancel, steer
  createTicket(h, { ticketId: 'T-TK-UPD', cwd, at: 1200 })
  settleTicket(h, 'T-TK-UPD', 'blocked', { blockerCode: 'user_paused', blockerMessage: 'paused' })
  const updated = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'update', ticketId: 'T-TK-UPD', patch: { acceptance: '新验收标准', executorHint: '工单执行者', accessMode: 'write' }, reason: '恢复并改派' }],
  }, human(), s, env, { semanticGate: makeGate() }))
  assert.equal(updated.ok, true)
  const updateAction = updated.resolvedPlan.actions[0]
  assert.equal(updateAction.type, 'update')
  assert.equal(updateAction.patch.acceptance, '新验收标准')
  assert.equal(updateAction.patch.accessMode, 'write')
  assert.equal(updateAction.patch.preferredExecutorId, 'exec-tk')
  assert.equal(updateAction.patch.dispatchSpec, null)
  assert.equal('executorHint' in updateAction.patch, false)
  assert.equal(updateAction.restore, true)
  assert.equal(updateAction.reason, '恢复并改派')
  assert.ok(updateAction.expectedVersion > 0)
  seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-tk-ro', title: '只读执行者', sandboxMode: 'read-only' })
  const incompatible = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'update', ticketId: 'T-TK-UPD', patch: { accessMode: 'write', executorHint: 'exec-tk-ro' } }],
  }, human(), s, env, { semanticGate: noGate }))
  assert.equal(incompatible.ok, false)
  assert.equal(incompatible.code, 'need_user_confirm')

  // Rerouting a newExecutor ticket to an existing executor must clear the old dispatchSpec.
  createTicket(h, {
    ticketId: 'T-TK-NEWSPEC',
    cwd,
    at: 1146,
    dispatchSpec: { title: '旧的新执行者', sandboxMode: 'workspace-write' },
  })
  settleTicket(h, 'T-TK-NEWSPEC', 'blocked', { blockerCode: 'user_paused', blockerMessage: 'paused' })
  const rerouted = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'update', ticketId: 'T-TK-NEWSPEC', patch: { executorHint: 'exec-tk', accessMode: 'write' } }],
  }, human(), s, env, { semanticGate: makeGate() }))
  assert.equal(rerouted.ok, true)
  const rerouteAction = rerouted.resolvedPlan.actions[0]
  assert.equal(rerouteAction.type, 'update')
  assert.equal(rerouteAction.patch.preferredExecutorId, 'exec-tk')
  assert.equal(rerouteAction.patch.dispatchSpec, null)

  const conflictingUpdateSpec = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{
      action: 'update',
      ticketId: 'T-TK-NEWSPEC',
      patch: { executorHint: 'exec-tk', dispatchSpec: { title: '冲突的新执行者' } },
    }],
  }, human(), s, env, { semanticGate: noGate }))
  assert.equal(conflictingUpdateSpec.ok, false)
  assert.equal(conflictingUpdateSpec.code, 'invalid_intent')

  createTicket(h, { ticketId: 'T-TK-SPEC-RO', cwd, at: 1150 })
  settleTicket(h, 'T-TK-SPEC-RO', 'blocked', { blockerCode: 'user_paused', blockerMessage: 'paused' })
  const readOnlyUpdateSpec = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'update', ticketId: 'T-TK-SPEC-RO', patch: { dispatchSpec: { sandboxMode: 'read-only' } } }],
  }, human(), s, env, { semanticGate: noGate }))
  assert.equal(readOnlyUpdateSpec.ok, false)
  assert.equal(readOnlyUpdateSpec.code, 'invalid_intent')

  createTicket(h, { ticketId: 'T-TK-FAIL', cwd, at: 1300 })
  settleTicket(h, 'T-TK-FAIL', 'failed', { at: 1310 })
  const reopened = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'reopen', ticketId: 'T-TK-FAIL', preferredExecutorId: 'exec-tk', retryNote: '重试一次' }],
  }, human(), s, env, { semanticGate: makeGate() }))
  assert.equal(reopened.ok, true)
  const reopenAction = reopened.resolvedPlan.actions[0]
  assert.equal(reopenAction.type, 'reopen')
  assert.equal(reopenAction.preferredExecutorId, 'exec-tk')
  assert.equal(reopenAction.retryNote, '重试一次')

  createTicket(h, { ticketId: 'T-TK-CANCEL', cwd, at: 1400 })
  const cancelled = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'cancel', ticketId: 'T-TK-CANCEL', reason: '不需要了' }],
  }, human(), s, env, { semanticGate: makeGate() }))
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.resolvedPlan.actions[0].type, 'cancel')
  assert.equal(cancelled.resolvedPlan.actions[0].reason, '不需要了')

  createTicket(h, { ticketId: 'T-TK-RUN', cwd, executorId: 'exec-tk', at: 1500 })
  dispatchTicket(h, 'T-TK-RUN', 'exec-tk', 2000)
  const steered = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'steer', kind: 'user', ticketId: 'T-TK-RUN', message: '改用方案 B' }],
  }, human(), s, env, { semanticGate: makeGate() }))
  assert.equal(steered.ok, true)
  const steerAction = steered.resolvedPlan.actions[0]
  assert.equal(steerAction.type, 'steer')
  assert.equal(steerAction.kind, 'user')
  assert.equal(steerAction.targetExecutorId, 'exec-tk')
  assert.equal(steerAction.interruptAndContinue, false)
  assert.equal(steerAction.message, '改用方案 B')
}

// 4.3b tickets: probes, danger guard, host preferred -> observe, schedule armed plan.
{
  // P6 receives every same-driver candidate probe (busy/idle/unreachable).
  const h = fresh()
  const cwd = '/tmp/tickets-probes'
  const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'probe-a', workspaceName: 'probes' })
  seedWorkspaceAndExecutor(h, { cwd, executorId: 'probe-b' })
  seedWorkspaceAndExecutor(h, { cwd, executorId: 'probe-dead' })
  h.driver.setOpenTurn('probe-a', true)
  h.driver.setUnreachable('probe-dead', true)
  let p6Input
  const probed = await resolveTicketsIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '需要 P6 选择执行者' }],
  }, human(), settings(), makeEnv(h), {
    phaseA: phaseAExisting(seeded.workspaceId),
    selectP6: async input => {
      p6Input = input
      return { kind: 'dispatch', executorId: 'probe-b' }
    },
  }))
  assert.equal(probed.ok, true, JSON.stringify(probed))
  assert.ok(p6Input)
  assert.equal(p6Input.probes['probe-a'], 'busy')
  assert.equal(p6Input.probes['probe-b'], 'idle')
  assert.equal(p6Input.probes['probe-dead'], 'unreachable')
  assert.equal(p6Input.candidates.some(item => item.executorId === 'probe-dead'), false)
  assert.equal(probed.resolvedPlan.creates[0].preferredExecutorId, 'probe-b')
}
{
  // Temporary danger-full-access elevation guard:
  // - Phase B auto-pool (P5/P6) always isolates danger-full-access (asks if sole candidate).
  // - Resolve additionally excludes a danger-full-access executor (even from P3 ruleTargetExecutorId)
  //   only when ANOTHER active Plan has temporarily elevated it; normal danger-full-access
  //   sessions without an elevation Plan, same-plan tickets, and explicitly named targets stay eligible.
  const h = fresh()
  const cwd = '/tmp/tickets-danger'
  const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-danger', sandboxMode: 'danger-full-access', workspaceName: 'danger' })

  // 1) No active elevation Plan: P3 ruleTargetExecutorId targeting a normal danger-full-access session is NOT excluded.
  const normalRule = await resolveTicketsIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '无临时提权计划时规则路由命中常规全权限会话' }],
  }, human(), settings(), makeEnv(h), { phaseA: phaseAExisting(seeded.workspaceId, null, { ruleTargetExecutorId: 'exec-danger' }) }))
  assert.equal(normalRule.ok, true, JSON.stringify(normalRule))
  assert.equal(normalRule.resolvedPlan.creates[0].preferredExecutorId, 'exec-danger')
  assert.equal(normalRule.resolvedPlan.creates[0].excludedExecutorIds.includes('exec-danger'), false)

  // 2) Active elevation Plan referencing exec-danger: unrelated ticket (even with P3 rule target) excludes exec-danger and asks when sole.
  insertPlan(h, {
    planId: 'P-ELEV',
    notes: '临时将 exec-danger 切至 danger-full-access 执行初始化，完成后恢复 workspace-write',
  })
  const soleBlocked = await resolveTicketsIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '无关工单不能静默继承临时提权' }],
  }, human(), settings(), makeEnv(h), { phaseA: phaseAExisting(seeded.workspaceId, null, { ruleTargetExecutorId: 'exec-danger' }) }))
  assert.equal(soleBlocked.ok, false)
  assert.equal(soleBlocked.code, 'need_user_confirm')

  // 3) Ticket belonging to the SAME elevation Plan (P-ELEV) is NOT excluded from P3 rule target.
  const samePlan = await resolveTicketsIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '本提权计划自己的执行步骤', planId: 'P-ELEV' }],
  }, human(), settings(), makeEnv(h), { phaseA: phaseAExisting(seeded.workspaceId, null, { ruleTargetExecutorId: 'exec-danger' }) }))
  assert.equal(samePlan.ok, true, JSON.stringify(samePlan))
  assert.equal(samePlan.resolvedPlan.creates[0].preferredExecutorId, 'exec-danger')
  assert.equal(samePlan.resolvedPlan.creates[0].excludedExecutorIds.includes('exec-danger'), false)

  // 4) With a safe peer present, unrelated auto-dispatch (even with P3 rule target) excludes exec-danger and picks exec-safe.
  seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-safe', workspaceName: 'danger' })
  const auto = await resolveTicketsIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '自动派活避让临时提权执行者' }],
  }, human(), settings(), makeEnv(h), { phaseA: phaseAExisting(seeded.workspaceId, null, { ruleTargetExecutorId: 'exec-danger' }) }))
  assert.equal(auto.ok, true, JSON.stringify(auto))
  assert.equal(auto.resolvedPlan.creates[0].preferredExecutorId, 'exec-safe')
  assert.ok(auto.resolvedPlan.creates[0].excludedExecutorIds.includes('exec-danger'))

  // 5) Explicitly naming exec-danger via executorHint or Phase A preferred bypasses auto-avoidance.
  const explicit = await resolveTicketsIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '显式指定危险执行者', executorHint: 'exec-danger' }],
  }, human(), settings(), makeEnv(h), { phaseA: phaseAExisting(seeded.workspaceId, null, { preferredExecutorId: 'exec-danger' }) }))
  assert.equal(explicit.ok, true, JSON.stringify(explicit))
  assert.equal(explicit.resolvedPlan.creates[0].preferredExecutorId, 'exec-danger')
  assert.equal(explicit.resolvedPlan.creates[0].excludedExecutorIds.includes('exec-danger'), false)

  const phaseAPreferred = await resolveTicketsIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '自然语言点名危险执行者' }],
  }, human(), settings(), makeEnv(h), { phaseA: phaseAExisting(seeded.workspaceId, null, { preferredExecutorId: 'exec-danger' }) }))
  assert.equal(phaseAPreferred.ok, true, JSON.stringify(phaseAPreferred))
  assert.equal(phaseAPreferred.resolvedPlan.creates[0].preferredExecutorId, 'exec-danger')
  assert.equal(phaseAPreferred.resolvedPlan.creates[0].excludedExecutorIds.includes('exec-danger'), false)
}
{
  // A host Session named as Phase A preferred becomes an observe executor in the same batch.
  const h = fresh()
  const cwd = '/tmp/tickets-host-observe'
  const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-existing', workspaceName: 'host-observe' })
  h.driver.addSession({ executorId: 'host-session-1', title: '宿主会话', cwd, sandboxMode: 'workspace-write' })
  h.driver.getSession('host-session-1').seq = 11
  assert.equal(h.storage.getExecutor('host-session-1'), null)
  const resolved = await resolveTicketsIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '派给宿主现存会话' }],
  }, human(), settings(), makeEnv(h), { phaseA: phaseAExisting(seeded.workspaceId, null, { preferredExecutorId: 'host-session-1' }) }))
  assert.equal(resolved.ok, true, JSON.stringify(resolved))
  const create = resolved.resolvedPlan.creates[0]
  assert.equal(create.preferredExecutorId, 'host-session-1')
  assert.equal(create.executorDecision.kind, 'dispatch')
  assert.equal(create.executorDecision.executorId, 'host-session-1')
  assert.equal(create.observeExecutor?.executorId, 'host-session-1')
  assert.equal(create.observeExecutor?.mode, 'observe')
  assert.equal(create.observeExecutor?.lastObservedSeq, 11)
  assert.ok(resolved.resolvedPlan.observeExecutors.some(executor => executor.executorId === 'host-session-1'))
  assert.equal(h.storage.getExecutor('host-session-1'), null)
}
{
  // A schedule-turn create may not bind an active plan whose trigger is still armed.
  const h = fresh()
  const cwd = '/tmp/tickets-schedule-plan'
  const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-sched', workspaceName: 'schedule-plan' })
  insertPlan(h, {
    planId: 'P-ARMED',
    notes: '待点火计划',
    trigger: { kind: 'schedule', timing: { kind: 'at', at: 9_000_000 }, scheduleId: 'sched-armed', triggerVersion: 1, firedAt: null, deliveryMessageId: null },
  })
  insertPlan(h, {
    planId: 'P-FIRED',
    notes: '已点火计划',
    trigger: { kind: 'schedule', timing: { kind: 'at', at: 9_000_000 }, scheduleId: 'sched-fired', triggerVersion: 1, firedAt: 1000, deliveryMessageId: 'msg-fired' },
  })
  const scheduleSnapshot = system({ isScheduleTurn: true, isScheduleChange: false })
  const armed = await resolveTicketsIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '周期回合不得绑定未点火计划', planId: 'P-ARMED' }],
  }, scheduleSnapshot, settings(), makeEnv(h), { phaseA: phaseAExisting(seeded.workspaceId) }))
  assert.equal(armed.ok, false)
  assert.equal(armed.code, 'invalid_intent')
  assert.match(armed.reason, /触发器尚未点火/)
  const fired = await resolveTicketsIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '已点火计划可建单', planId: 'P-FIRED' }],
  }, scheduleSnapshot, settings(), makeEnv(h), { phaseA: phaseAExisting(seeded.workspaceId) }))
  assert.equal(fired.ok, true, JSON.stringify(fired))
  assert.equal(fired.resolvedPlan.creates[0].planId, 'P-FIRED')
}

// 4.4 memory (upsert / merge / approve_draft / retire + apply)
{
  const h = fresh()
  const seeded = seedWorkspaceAndExecutor(h, { cwd: '/tmp/memory-ws', executorId: 'exec-mem', title: '记忆执行者', workspaceName: '记忆工作区' })
  const workspaceId = seeded.workspaceId
  addCognition(h, { cognitionId: 'C-M1', scope: 'global', kind: 'rule', title: '旧标题一', body: '旧正文一' })
  addCognition(h, { cognitionId: 'C-M2', scope: 'user', kind: 'fact', title: '用户事实', body: '用户事实正文' })
  addCognition(h, { cognitionId: 'C-M3', scope: `project:${workspaceId}`, kind: 'rule', title: '项目事实', body: '项目事实正文' })
  let sequence = 0
  const allocated = []
  const env = makeEnv(h, {
    allocateId: prefix => {
      sequence += 1
      const id = `${prefix}-mem-${sequence}`
      allocated.push(id)
      return id
    },
  })
  const s = settings()
  const oldC1 = h.storage.getCognition('C-M1')
  const oldC3 = h.storage.getCognition('C-M3')

  const upsertNew = await resolveMemoryIntent(baseInput(h, {
    tool: 'ria_chat_memory',
    ops: [{ action: 'upsert', scopeHint: 'global', kind: 'fact', title: '新记忆标题', body: '新记忆正文', reason: '用户要求记住' }],
  }, human(), s, env))
  assert.equal(upsertNew.ok, true)
  const memPlan = upsertNew.resolvedPlan
  assert.equal(memPlan.source, 'user')
  assert.equal(memPlan.reason, '用户要求记住')
  assert.equal(memPlan.expectedVersions[allocated[0]], 0)
  assert.equal(memPlan.expectedCognitionVersions[allocated[0]], 0)
  assert.deepEqual(memPlan.operations, [{ action: 'upsert', cognitionIds: [allocated[0]], scope: 'global' }])
  assert.equal(memPlan.cognitionEvents.length, 1)
  assert.equal(memPlan.cognitionEvents[0].type, 'cognition.created')
  assert.equal(memPlan.cognitionEvents[0].source, 'user')
  assert.deepEqual(memPlan.cognitionEvents[0].payload, { scope: 'global', kind: 'fact', status: 'active', important: false, title: '新记忆标题', body: '新记忆正文' })
  assert.deepEqual(memPlan.executorTagUpdates, [])

  const upsertUpdate = await resolveMemoryIntent(baseInput(h, {
    tool: 'ria_chat_memory',
    ops: [{ action: 'upsert', cognitionId: 'C-M1', scopeHint: 'user', kind: 'preference', important: true, title: '更新标题', body: '更新正文', reason: '用户修改' }],
  }, human(), s, env))
  assert.equal(upsertUpdate.ok, true)
  const updateEvent = upsertUpdate.resolvedPlan.cognitionEvents[0]
  assert.equal(updateEvent.type, 'cognition.updated')
  assert.deepEqual(updateEvent.payload.patch, { title: '更新标题', body: '更新正文', scope: 'user', kind: 'preference', important: true })
  assert.equal(upsertUpdate.resolvedPlan.expectedVersions['C-M1'], oldC1.version)
  assert.deepEqual(upsertUpdate.resolvedPlan.operations, [{ action: 'upsert', cognitionIds: ['C-M1'], scope: 'user' }])

  const replaceEventIndex = allocated.length
  const upsertReplace = await resolveMemoryIntent(baseInput(h, {
    tool: 'ria_chat_memory',
    ops: [{ action: 'upsert', scopeHint: `project:${workspaceId}`, kind: 'rule', title: '替换后的规则', body: '替换后的正文', replacesHint: '项目事实' }],
  }, human(), s, env))
  assert.equal(upsertReplace.ok, true)
  const newRuleId = allocated[replaceEventIndex]
  const replaceEvents = upsertReplace.resolvedPlan.cognitionEvents
  assert.equal(replaceEvents.length, 2)
  assert.equal(replaceEvents[0].type, 'cognition.created')
  assert.equal(replaceEvents[0].cognitionId, newRuleId)
  assert.equal(replaceEvents[1].type, 'cognition.retired')
  assert.equal(replaceEvents[1].cognitionId, 'C-M3')
  assert.deepEqual(replaceEvents[1].payload, { replacedBy: newRuleId })
  assert.equal(upsertReplace.resolvedPlan.expectedVersions[newRuleId], 0)
  assert.equal(upsertReplace.resolvedPlan.expectedVersions['C-M3'], oldC3.version)
  assert.deepEqual(upsertReplace.resolvedPlan.operations[0].cognitionIds, [newRuleId, 'C-M3'])

  const duplicate = await resolveMemoryIntent(baseInput(h, {
    tool: 'ria_chat_memory',
    ops: [{ action: 'upsert', scopeHint: 'user', kind: 'fact', title: '用户事实', body: '重复内容' }],
  }, human(), s, env))
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.code, 'need_user_confirm')
  assert.deepEqual(duplicate.candidates, ['C-M2'])
  const missingUpdate = await resolveMemoryIntent(baseInput(h, {
    tool: 'ria_chat_memory',
    ops: [{ action: 'upsert', cognitionId: 'C-missing', scopeHint: 'global', title: 'x', body: 'y' }],
  }, human(), s, env))
  assert.equal(missingUpdate.ok, false)
  assert.equal(missingUpdate.code, 'need_user_confirm')
  const badScope = await resolveMemoryIntent(baseInput(h, {
    tool: 'ria_chat_memory',
    ops: [{ action: 'upsert', scopeHint: 'not-a-workspace', title: 'x', body: 'y' }],
  }, human(), s, env))
  assert.equal(badScope.ok, false)
  assert.equal(badScope.code, 'need_user_confirm')
}
{
  // merge existing target + apply through storage
  const h = fresh()
  const seeded = seedWorkspaceAndExecutor(h, { cwd: '/tmp/memory-merge', executorId: 'exec-mm', title: '合并执行者' })
  addCognition(h, { cognitionId: 'C-A', scope: 'global', title: '来源甲', body: '甲正文' })
  addCognition(h, { cognitionId: 'C-B', scope: 'user', title: '来源乙', body: '乙正文' })
  addCognition(h, { cognitionId: 'C-T', scope: `project:${seeded.workspaceId}`, title: '目标', body: '目标正文' })
  const env = makeEnv(h)
  const s = settings()
  const merged = await resolveMemoryIntent(baseInput(h, {
    tool: 'ria_chat_memory',
    ops: [{ action: 'merge', cognitionId: 'C-T', mergedFromIds: ['C-A', 'C-B'], scopeHint: 'user', kind: 'rule', important: true, title: '合并标题', body: '合并正文', reason: '合并重复记忆' }],
  }, human(), s, env))
  assert.equal(merged.ok, true)
  const mergeEvents = merged.resolvedPlan.cognitionEvents
  assert.equal(mergeEvents.length, 3)
  assert.equal(mergeEvents[0].type, 'cognition.merged')
  assert.equal(mergeEvents[0].cognitionId, 'C-T')
  assert.deepEqual(mergeEvents[0].payload, { mergedFromIds: ['C-A', 'C-B'], title: '合并标题', body: '合并正文', scope: 'user', kind: 'rule', important: true })
  assert.equal(mergeEvents[1].type, 'cognition.retired')
  assert.equal(mergeEvents[1].cognitionId, 'C-A')
  assert.deepEqual(mergeEvents[1].payload, { replacedBy: 'C-T' })
  assert.equal(mergeEvents[2].cognitionId, 'C-B')
  assert.equal(merged.resolvedPlan.expectedVersions['C-T'], 1)
  assert.equal(merged.resolvedPlan.expectedVersions['C-A'], 1)
  assert.equal(merged.resolvedPlan.expectedVersions['C-B'], 1)
  assert.deepEqual(merged.resolvedPlan.operations, [{ action: 'merge', cognitionIds: ['C-T', 'C-A', 'C-B'], scope: 'user' }])
  h.storage.commitCognitionBatch({ cognitionEvents: merged.resolvedPlan.cognitionEvents, expectedVersions: merged.resolvedPlan.expectedVersions })
  assert.equal(h.storage.getCognition('C-T').title, '合并标题')
  assert.equal(h.storage.getCognition('C-T').scope, 'user')
  assert.equal(h.storage.getCognition('C-T').important, true)
  assert.equal(h.storage.getCognition('C-A').status, 'retired')
  assert.equal(h.storage.getCognition('C-A').replacedBy, 'C-T')
  const mergedAgain = await resolveMemoryIntent(baseInput(h, {
    tool: 'ria_chat_memory',
    ops: [{ action: 'merge', cognitionId: 'C-T', mergedFromIds: ['C-A'], title: '再合并', body: '再合并正文' }],
  }, human(), s, env))
  assert.equal(mergedAgain.ok, false)
  assert.equal(mergedAgain.code, 'invalid_intent')
}
{
  // merge into a newly allocated cognition + apply through storage
  const h = fresh()
  seedWorkspaceAndExecutor(h, { cwd: '/tmp/memory-merge-new', executorId: 'exec-mn', title: '合并新执行者' })
  addCognition(h, { cognitionId: 'C-NA', scope: 'global', title: '新来源甲', body: '甲' })
  addCognition(h, { cognitionId: 'C-NB', scope: 'global', title: '新来源乙', body: '乙' })
  const env = makeEnv(h, { allocateId: () => 'C-merged-new' })
  const s = settings()
  const mergedNew = await resolveMemoryIntent(baseInput(h, {
    tool: 'ria_chat_memory',
    ops: [{ action: 'merge', mergedFromIds: ['C-NA', 'C-NB'], title: '全新合并', body: '全新正文', reason: '合并为新条目' }],
  }, human(), s, env))
  assert.equal(mergedNew.ok, true)
  const newId = 'C-merged-new'
  const events = mergedNew.resolvedPlan.cognitionEvents
  assert.deepEqual(events.map(event => `${event.cognitionId}:${event.type}`), [
    `${newId}:cognition.created`,
    `${newId}:cognition.merged`,
    'C-NA:cognition.retired',
    'C-NB:cognition.retired',
  ])
  assert.equal(mergedNew.resolvedPlan.expectedVersions[newId], 0)
  assert.equal(mergedNew.resolvedPlan.expectedVersions['C-NA'], 1)
  assert.equal(mergedNew.resolvedPlan.expectedVersions['C-NB'], 1)
  h.storage.commitCognitionBatch({ cognitionEvents: events, expectedVersions: mergedNew.resolvedPlan.expectedVersions })
  const mergedCognition = h.storage.getCognition(newId)
  assert.equal(mergedCognition.status, 'active')
  assert.equal(mergedCognition.title, '全新合并')
  assert.equal(h.storage.getCognition('C-NA').replacedBy, newId)
}
{
  // approve_draft and retire + apply
  const h = fresh()
  const seeded = seedWorkspaceAndExecutor(h, { cwd: '/tmp/memory-draft', executorId: 'exec-md', title: '草稿执行者' })
  addCognition(h, { cognitionId: 'C-P', scope: `project:${seeded.workspaceId}`, status: 'pending_review', source: 'inspector_audit', kind: 'rule', title: '待审草稿', body: '待审正文' })
  addCognition(h, { cognitionId: 'C-R', scope: 'global', kind: 'fact', title: '待废弃事实', body: '废弃正文' })
  const env = makeEnv(h)
  const s = settings()
  const approved = await resolveMemoryIntent(baseInput(h, {
    tool: 'ria_chat_memory',
    ops: [{ action: 'approve_draft', targetHint: '待审草稿', editedTitle: '审核标题', editedBody: '审核正文', important: true, reason: '用户审核通过' }],
  }, human(), s, env))
  assert.equal(approved.ok, true)
  const approvedEvent = approved.resolvedPlan.cognitionEvents[0]
  assert.equal(approvedEvent.type, 'cognition.approved')
  assert.equal(approvedEvent.source, 'user')
  assert.deepEqual(approvedEvent.payload, { patch: { title: '审核标题', body: '审核正文', important: true } })
  assert.equal(approved.resolvedPlan.expectedVersions['C-P'], 1)
  assert.deepEqual(approved.resolvedPlan.operations, [{ action: 'approve_draft', cognitionIds: ['C-P'], scope: `project:${seeded.workspaceId}` }])
  h.storage.commitCognitionBatch({ cognitionEvents: approved.resolvedPlan.cognitionEvents, expectedVersions: approved.resolvedPlan.expectedVersions })
  assert.equal(h.storage.getCognition('C-P').status, 'active')
  assert.equal(h.storage.getCognition('C-P').source, 'user')
  assert.equal(h.storage.getCognition('C-P').title, '审核标题')
  const alreadyActive = await resolveMemoryIntent(baseInput(h, {
    tool: 'ria_chat_memory',
    ops: [{ action: 'approve_draft', targetHint: 'C-P' }],
  }, human(), s, env))
  assert.equal(alreadyActive.ok, false)
  assert.equal(alreadyActive.code, 'invalid_intent')

  const retired = await resolveMemoryIntent(baseInput(h, {
    tool: 'ria_chat_memory',
    ops: [{ action: 'retire', targetHint: '待废弃事实', reason: '不再需要' }],
  }, human(), s, env))
  assert.equal(retired.ok, true)
  assert.equal(retired.resolvedPlan.cognitionEvents[0].type, 'cognition.retired')
  assert.equal(retired.resolvedPlan.cognitionEvents[0].source, 'user')
  assert.deepEqual(retired.resolvedPlan.cognitionEvents[0].payload, { replacedBy: null })
  assert.equal(retired.resolvedPlan.expectedVersions['C-R'], 1)
  h.storage.commitCognitionBatch({ cognitionEvents: retired.resolvedPlan.cognitionEvents, expectedVersions: retired.resolvedPlan.expectedVersions })
  assert.equal(h.storage.getCognition('C-R').status, 'retired')
  const retiredAgain = await resolveMemoryIntent(baseInput(h, {
    tool: 'ria_chat_memory',
    ops: [{ action: 'retire', targetHint: 'C-R' }],
  }, human(), s, env))
  assert.equal(retiredAgain.ok, false)
  assert.equal(retiredAgain.code, 'invalid_intent')
}

// 4.5 session (title-only vs idle, model, permissions, compact/archive)
{
  const h = fresh({ settings: { allowHighRiskSessionOps: true } })
  const cwd = '/tmp/session-ws'
  const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-ses', title: '会话执行者', createdBy: 'user' })
  seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-ses-ria', title: 'Ria会话', createdBy: 'ria' })
  createTicket(h, { ticketId: 'T-SES-OPEN', cwd, executorId: 'exec-ses', at: 1000 })
  createTicket(h, { ticketId: 'T-SES-RUN', cwd, executorId: 'exec-ses', at: 1100 })
  dispatchTicket(h, 'T-SES-RUN', 'exec-ses', 1200)
  const env = makeEnv(h)
  const s = settings({ allowHighRiskSessionOps: true })
  const gate = makeGate({ decision: 'approve' })
  const title = await gateIntent(baseInput(h, {
    tool: 'ria_chat_session',
    ops: [{ action: 'update', target: '会话执行者', title: '新会话名' }],
  }, human(), s, env, { semanticGate: gate }))
  assert.equal(title.ok, true)
  const titleOp = title.resolvedPlan.ops[0]
  assert.equal(titleOp.action, 'update')
  assert.equal(titleOp.executorId, 'exec-ses')
  assert.equal(titleOp.driverId, 'dsh')
  assert.equal(titleOp.cwd, cwd)
  assert.equal(titleOp.title, '新会话名')
  assert.equal(titleOp.model, null)
  assert.equal(titleOp.sandboxMode, null)
  assert.equal(titleOp.permission, null)
  assert.equal(titleOp.planId, null)
  assert.equal(titleOp.highRisk, false)
  assert.equal(titleOp.requiresIdle, false)
  assert.deepEqual(titleOp.openTicketIds, ['T-SES-OPEN'])
  assert.deepEqual(titleOp.runningTicketIds, ['T-SES-RUN'])
  assert.ok(titleOp.reason.length > 0)
  assert.equal(title.resolvedPlan.expectedExecutorSnapshots.get('exec-ses').present, true)
  assert.equal(gate.calls.length, 1)

  const model = await resolveSessionIntent(baseInput(h, {
    tool: 'ria_chat_session',
    ops: [{ action: 'update', target: 'exec-ses', modelHint: 'sim-model' }],
  }, human(), s, env))
  assert.equal(model.ok, true)
  assert.deepEqual(model.resolvedPlan.ops[0].model, { provider: 'sim', model: 'sim-model' })
  assert.equal(model.resolvedPlan.ops[0].requiresIdle, true)
  assert.equal(model.resolvedPlan.ops[0].highRisk, false)
  const modelExplicit = await resolveSessionIntent(baseInput(h, {
    tool: 'ria_chat_session',
    ops: [{ action: 'update', target: 'exec-ses', model: { provider: 'sim', model: 'sim-model', reasoningEffort: 'high' } }],
  }, human(), s, env))
  assert.equal(modelExplicit.ok, true)
  assert.deepEqual(modelExplicit.resolvedPlan.ops[0].model, { provider: 'sim', model: 'sim-model', reasoningEffort: 'high' })

  const permissions = await resolveSessionIntent(baseInput(h, {
    tool: 'ria_chat_session',
    ops: [{ action: 'update', target: 'exec-ses', sandboxMode: 'read-only', permission: 'strict' }],
  }, human(), s, env))
  assert.equal(permissions.ok, true)
  const permOp = permissions.resolvedPlan.ops[0]
  assert.equal(permOp.sandboxMode, 'read-only')
  assert.equal(permOp.permission, 'strict')
  assert.equal(permOp.highRisk, true)
  assert.equal(permOp.requiresIdle, true)

  const compact = await resolveSessionIntent(baseInput(h, {
    tool: 'ria_chat_session',
    ops: [{ action: 'compact', target: 'exec-ses' }],
  }, human(), s, env))
  assert.equal(compact.ok, true)
  assert.equal(compact.resolvedPlan.ops[0].action, 'compact')
  assert.equal(compact.resolvedPlan.ops[0].highRisk, false)
  assert.equal(compact.resolvedPlan.ops[0].requiresIdle, true)
  const compactWithFields = await resolveSessionIntent(baseInput(h, {
    tool: 'ria_chat_session',
    ops: [{ action: 'compact', target: 'exec-ses', title: 'nope' }],
  }, human(), s, env))
  assert.equal(compactWithFields.ok, false)
  assert.equal(compactWithFields.code, 'invalid_intent')

  const archiveRia = await resolveSessionIntent(baseInput(h, {
    tool: 'ria_chat_session',
    ops: [{ action: 'archive', target: 'exec-ses-ria' }],
  }, human(), s, env))
  assert.equal(archiveRia.ok, true)
  assert.equal(archiveRia.resolvedPlan.ops[0].highRisk, false)
  assert.equal(archiveRia.resolvedPlan.ops[0].requiresIdle, true)
  const archiveUser = await resolveSessionIntent(baseInput(h, {
    tool: 'ria_chat_session',
    ops: [{ action: 'archive', target: 'exec-ses' }],
  }, human(), s, env))
  assert.equal(archiveUser.ok, true)
  assert.equal(archiveUser.resolvedPlan.ops[0].highRisk, true)
  const archiveWithoutSwitch = await resolveSessionIntent(baseInput(h, {
    tool: 'ria_chat_session',
    ops: [{ action: 'archive', target: 'exec-ses' }],
  }, human(), settings({ allowHighRiskSessionOps: false }), env))
  assert.equal(archiveWithoutSwitch.ok, false)
  assert.equal(archiveWithoutSwitch.code, 'need_user_confirm')

  const noFields = await resolveSessionIntent(baseInput(h, {
    tool: 'ria_chat_session',
    ops: [{ action: 'update', target: 'exec-ses' }],
  }, human(), s, env))
  assert.equal(noFields.ok, false)
  assert.equal(noFields.code, 'invalid_intent')
  const duplicateTarget = await resolveSessionIntent(baseInput(h, {
    tool: 'ria_chat_session',
    ops: [{ action: 'compact', target: 'exec-ses' }, { action: 'archive', target: 'exec-ses' }],
  }, human(), s, env))
  assert.equal(duplicateTarget.ok, false)
  assert.equal(duplicateTarget.code, 'invalid_intent')
  const badPlan = await resolveSessionIntent(baseInput(h, {
    tool: 'ria_chat_session',
    ops: [{ action: 'compact', target: 'exec-ses', planId: 'P-missing' }],
  }, human(), s, env))
  assert.equal(badPlan.ok, false)
  assert.equal(badPlan.code, 'invalid_intent')
}

// 4.6 forward (managed / unmanaged observe draft / rejections)
{
  const h = fresh()
  const cwd = '/tmp/forward-ws'
  seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-fwd', title: '转发执行者' })
  seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-fwd-unfollow', title: '已取关执行者', mode: 'unfollowed' })
  seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-fwd-arch', title: '归档执行者', archived: true })
  h.driver.addSession({ executorId: 'host-fwd', title: '未纳管会话', cwd })
  h.driver.addSession({ executorId: 'chat-session', title: 'Chat 会话', cwd })
  h.driver.getSession('host-fwd').seq = 9
  const acpHost = {
    driverId: 'acp:fwd',
    capabilities: { supportsMidTurnSteer: false, supportsImages: false, supportsReadOnlyInspector: false },
    listSessions: async () => [{ executorId: 'acp-host', driverId: 'acp:fwd', title: 'ACP 宿主', cwd: '/tmp/acp-fwd', archived: false }],
    listModels: async () => [],
    listPresets: async () => [],
  }
  const env = makeEnv(h, { chatSessionId: 'chat-session', extraDrivers: { 'acp:fwd': acpHost } })
  const s = settings()
  const attachments = [{ path: '/tmp/a.txt', mime: 'text/plain', name: 'a.txt' }]
  const gate = makeGate({ decision: 'approve' })
  const managed = await gateIntent(baseInput(h, { tool: 'ria_chat_forward', target: 'exec-fwd', content: '请原样转发这段文字', attachments }, human(), s, env, { semanticGate: gate }))
  assert.equal(managed.ok, true)
  const plan = managed.resolvedPlan
  assert.equal(plan.executorId, 'exec-fwd')
  assert.equal(plan.driverId, 'dsh')
  assert.equal(plan.cwd, cwd)
  assert.equal(plan.content, '请原样转发这段文字')
  assert.deepEqual(plan.attachments, attachments)
  assert.equal(plan.enrollObserve, false)
  assert.equal(plan.observeExecutor, null)
  assert.equal(plan.expectedExecutorSnapshots.get('exec-fwd').present, true)
  assert.equal(gate.calls.length, 1)

  const unmanaged = await resolveForwardIntent(baseInput(h, { tool: 'ria_chat_forward', target: 'host-fwd', content: '转发给未纳管会话' }, human(), s, env))
  assert.equal(unmanaged.ok, true)
  assert.equal(unmanaged.resolvedPlan.executorId, 'host-fwd')
  assert.equal(unmanaged.resolvedPlan.enrollObserve, true)
  assert.ok(unmanaged.resolvedPlan.observeExecutor)
  assert.equal(unmanaged.resolvedPlan.observeExecutor.mode, 'observe')
  assert.equal(unmanaged.resolvedPlan.observeExecutor.createdBy, 'user')
  assert.equal(unmanaged.resolvedPlan.observeExecutor.driverId, 'dsh')
  assert.equal(unmanaged.resolvedPlan.observeExecutor.cwd, cwd)
  assert.equal(unmanaged.resolvedPlan.observeExecutor.lastObservedSeq, 9)
  assert.equal(unmanaged.resolvedPlan.expectedExecutorSnapshots.get('host-fwd').present, false)

  const unfollowed = await resolveForwardIntent(baseInput(h, { tool: 'ria_chat_forward', target: 'exec-fwd-unfollow', content: '重新关注' }, human(), s, env))
  assert.equal(unfollowed.ok, true)
  assert.equal(unfollowed.resolvedPlan.enrollObserve, true)
  assert.equal(unfollowed.resolvedPlan.observeExecutor.mode, 'observe')
  assert.equal(unfollowed.resolvedPlan.expectedExecutorSnapshots.get('exec-fwd-unfollow').present, true)

  const archived = await gateIntent(baseInput(h, { tool: 'ria_chat_forward', target: 'exec-fwd-arch', content: 'x' }, human(), s, env, { semanticGate: makeGate() }))
  assert.equal(archived.ok, false)
  assert.equal(archived.code, 'invalid_intent')
  const internal = await gateIntent(baseInput(h, { tool: 'ria_chat_forward', target: 'chat-session', content: 'x' }, human(), s, env, { semanticGate: makeGate() }))
  assert.equal(internal.ok, false)
  assert.equal(internal.code, 'invalid_intent')
  const acpForward = await resolveForwardIntent(baseInput(h, { tool: 'ria_chat_forward', target: 'acp-host', content: '转发给 ACP 会话' }, human(), s, env))
  assert.equal(acpForward.ok, true)
  assert.equal(acpForward.resolvedPlan.driverId, 'acp:fwd')
  assert.equal(acpForward.resolvedPlan.enrollObserve, true)
  const systemTurn = await gateIntent(baseInput(h, { tool: 'ria_chat_forward', target: 'exec-fwd', content: 'x' }, system(), s, env, { semanticGate: makeGate() }))
  assert.equal(systemTurn.ok, false)
  assert.equal(systemTurn.code, 'invalid_intent')
  const missing = await resolveForwardIntent(baseInput(h, { tool: 'ria_chat_forward', target: 'nobody', content: 'x' }, human(), s, env))
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'need_user_confirm')
  const emptyContent = await resolveForwardIntent(baseInput(h, { tool: 'ria_chat_forward', target: 'exec-fwd', content: '   ' }, human(), s, env))
  assert.equal(emptyContent.ok, false)
  assert.equal(emptyContent.code, 'invalid_intent')
  const rejected = await gateIntent(baseInput(h, { tool: 'ria_chat_forward', target: 'exec-fwd', content: 'x' }, human(), s, env, { semanticGate: makeGate({ decision: 'reject', code: 'invalid_intent', reason: '原文不忠实' }) }))
  assert.equal(rejected.ok, false)
  assert.equal(rejected.reason, '原文不忠实')
}

// 4.7 respond (approval / question / continued question + ambiguity)
{
  const h = fresh()
  const cwd = '/tmp/respond-ws'
  seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-resp', title: '应答执行者' })
  createTicket(h, { ticketId: 'T-RESP', cwd, at: 1000 })
  const pending = [
    { requestId: 'R-APP', kind: 'approval', executorId: 'exec-resp', ticketId: 'T-RESP', toolName: 'write_file', callId: 'call-1', createdAt: 1001 },
    { requestId: 'R-APP2', kind: 'approval', executorId: 'exec-resp', ticketId: 'T-RESP', toolName: 'bash', createdAt: 1002 },
    { requestId: 'Q-ASK', kind: 'question', executorId: 'exec-resp', ticketId: 'T-RESP', questions: [{ id: 'q1', question: '选哪个？' }], createdAt: 1003 },
  ]
  h.storage.putContinuedQuestion({ callId: 'CQ-1', ticketId: 'T-RESP', executorId: 'exec-resp', questionsJson: '[{"id":"q2","question":"继续？"}]', createdAt: 1004 })
  const env = makeEnv(h, { pending })
  const s = settings()
  const gate = makeGate({ decision: 'approve' })
  const answered = await gateIntent(baseInput(h, {
    tool: 'ria_chat_respond',
    responses: [
      { targetHint: 'R-APP', decision: 'allow_once', note: '允许一次' },
      { targetHint: 'Q-ASK', answers: { q1: '选 A' } },
      { targetHint: 'CQ-1', answers: '继续' },
      { targetHint: 'R-APP2', decision: 'reject', note: '不允许' },
    ],
  }, human(), s, env, { semanticGate: gate }))
  assert.equal(answered.ok, true)
  assert.equal(gate.calls.length, 1)
  const responses = answered.resolvedPlan.responses
  assert.equal(responses.length, 4)
  assert.deepEqual(responses[0], {
    kind: 'approval',
    requestId: 'R-APP',
    callId: 'call-1',
    ticketId: 'T-RESP',
    executorId: 'exec-resp',
    executorTitle: '应答执行者',
    decision: 'allow_once',
    answers: null,
    note: '允许一次',
  })
  assert.equal(responses[1].kind, 'question')
  assert.equal(responses[1].requestId, 'Q-ASK')
  assert.deepEqual(responses[1].answers, { q1: '选 A' })
  assert.equal(responses[1].decision, null)
  assert.equal(responses[2].kind, 'continued_question')
  assert.equal(responses[2].requestId, null)
  assert.equal(responses[2].callId, 'CQ-1')
  assert.equal(responses[2].answers, '继续')
  assert.equal(responses[3].decision, 'reject')
  assert.equal(responses[3].note, '不允许')
  assert.ok(answered.resolvedPlan.expectedTicketVersions['T-RESP'] > 0)
  assert.equal(answered.resolvedPlan.expectedExecutorSnapshots.get('exec-resp').present, true)

  const onlyKind = await resolveRespondIntent(baseInput(h, {
    tool: 'ria_chat_respond',
    responses: [{ kind: 'question', answers: { q1: '选 B' } }],
  }, human(), s, env))
  assert.equal(onlyKind.ok, true)
  assert.equal(onlyKind.resolvedPlan.responses[0].requestId, 'Q-ASK')
  const onlyContinued = await resolveRespondIntent(baseInput(h, {
    tool: 'ria_chat_respond',
    responses: [{ kind: 'continued_question', answers: '好' }],
  }, human(), s, env))
  assert.equal(onlyContinued.ok, true)
  assert.equal(onlyContinued.resolvedPlan.responses[0].callId, 'CQ-1')

  const ambiguous = await resolveRespondIntent(baseInput(h, {
    tool: 'ria_chat_respond',
    responses: [{ kind: 'approval', decision: 'allow_once' }],
  }, human(), s, env))
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.code, 'need_user_confirm')
  assert.deepEqual(ambiguous.candidates, ['approval:R-APP', 'approval:R-APP2'])
  const ambiguousHint = await resolveRespondIntent(baseInput(h, {
    tool: 'ria_chat_respond',
    responses: [{ targetHint: 'exec-resp', kind: 'approval', decision: 'allow_once' }],
  }, human(), s, env))
  assert.equal(ambiguousHint.ok, false)
  assert.equal(ambiguousHint.code, 'need_user_confirm')
  const unknownHint = await resolveRespondIntent(baseInput(h, {
    tool: 'ria_chat_respond',
    responses: [{ targetHint: 'R-none', decision: 'allow_once' }],
  }, human(), s, env))
  assert.equal(unknownHint.ok, false)
  assert.equal(unknownHint.code, 'need_user_confirm')
  const missingDecision = await resolveRespondIntent(baseInput(h, {
    tool: 'ria_chat_respond',
    responses: [{ targetHint: 'R-APP' }],
  }, human(), s, env))
  assert.equal(missingDecision.ok, false)
  assert.equal(missingDecision.code, 'invalid_intent')
  const missingAnswers = await resolveRespondIntent(baseInput(h, {
    tool: 'ria_chat_respond',
    responses: [{ targetHint: 'Q-ASK' }],
  }, human(), s, env))
  assert.equal(missingAnswers.ok, false)
  assert.equal(missingAnswers.code, 'invalid_intent')
  const duplicate = await resolveRespondIntent(baseInput(h, {
    tool: 'ria_chat_respond',
    responses: [{ targetHint: 'R-APP', decision: 'allow_once' }, { targetHint: 'R-APP', decision: 'reject' }],
  }, human(), s, env))
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.code, 'invalid_intent')
  const empty = await resolveRespondIntent(baseInput(h, { tool: 'ria_chat_respond', responses: [] }, human(), s, env))
  assert.equal(empty.ok, false)
  assert.equal(empty.code, 'invalid_intent')
}
{
  const h = fresh()
  seedWorkspaceAndExecutor(h, { cwd: '/tmp/respond-empty', executorId: 'exec-re', title: '空应答执行者' })
  const env = makeEnv(h)
  const none = await resolveRespondIntent(baseInput(h, { tool: 'ria_chat_respond', responses: [{ decision: 'allow_once' }] }, human(), settings(), env))
  assert.equal(none.ok, false)
  assert.equal(none.code, 'need_user_confirm')
}

// ---------------------------------------------------------------------------
// 5. Resolve zero side effects: SQLite tables/events and disk stay identical
// ---------------------------------------------------------------------------
const DB_TABLES = ['topics', 'plans', 'tickets', 'ticket_events', 'cognitions', 'cognition_events', 'workspaces', 'executors', 'pending_dispatches', 'continued_questions', 'reflection_runs']
function dbSnapshot(h) {
  const out = {}
  for (const table of DB_TABLES) {
    out[table] = h.storage.db.prepare(`SELECT * FROM ${table} ORDER BY rowid ASC`).all()
  }
  return JSON.stringify(out)
}
function listFiles(dir, base = dir, out = []) {
  let entries = []
  try { entries = readdirSync(dir) } catch { return out }
  for (const entry of entries.sort()) {
    const full = join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) listFiles(full, base, out)
    else out.push(full.slice(base.length + 1))
  }
  return out
}
function diskSnapshot(root) {
  const out = {}
  for (const rel of listFiles(root)) {
    if (rel.endsWith('.sqlite') || rel.endsWith('.sqlite-wal') || rel.endsWith('.sqlite-shm')) continue
    out[rel] = createHash('sha256').update(readFileSync(join(root, rel))).digest('hex')
  }
  return JSON.stringify(out)
}
{
  const h = fresh()
  const cwd = '/tmp/zero-ws'
  const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-zero', title: '零副作用执行者', workspaceName: '零副作用工作区' })
  insertPlan(h, { planId: 'P-ZERO', notes: '零副作用计划', createdAt: 500, updatedAt: 500 })
  createTicket(h, { ticketId: 'T-zero-done', cwd, at: 1000 })
  settleTicket(h, 'T-zero-done', 'done', { at: 1010 })
  createTicket(h, { ticketId: 'T-zero-open', cwd, at: 1020 })
  createTicket(h, { ticketId: 'T-zero-run', cwd, executorId: 'exec-zero', at: 1030 })
  dispatchTicket(h, 'T-zero-run', 'exec-zero', 1040)
  addCognition(h, { cognitionId: 'C-zero', scope: `project:${seeded.workspaceId}`, title: '零副作用规则', body: '正文' })
  h.storage.putContinuedQuestion({ callId: 'CQ-zero', ticketId: 'T-zero-open', executorId: 'exec-zero', questionsJson: '[]', createdAt: 1050 })
  const pending = [
    { requestId: 'R-zero', kind: 'approval', executorId: 'exec-zero', ticketId: 'T-zero-open', toolName: 'read', createdAt: 1060 },
  ]
  let zeroSeq = 0
  const env = makeEnv(h, {
    pending,
    allocateId: prefix => { zeroSeq += 1; return `${prefix}-zero-${zeroSeq}` },
    resolveHostWorkspace: async hint => hint === '/tmp/zero-new' ? { name: '零副作用新工作区', driverId: 'dsh', cwd: '/tmp/zero-new' } : null,
  })
  const s = settings({ allowHighRiskSessionOps: true, contextAssist: true })
  const phaseA = phaseAExisting(seeded.workspaceId)
  const beforeDb = dbSnapshot(h)
  const beforeDisk = diskSnapshot(h.root)
  const scheduleCreatesBefore = h.schedule.creates.length

  const r1 = await resolveScopeIntent(baseInput(h, { tool: 'ria_chat_scope', ops: [{ action: 'observe', targetType: 'workspaces', targets: [seeded.workspaceId] }] }, human(), s, env))
  assert.equal(r1.ok, true)
  const r2 = await resolveScopeIntent(baseInput(h, { tool: 'ria_chat_scope', ops: [{ action: 'create_executor', workspaceHint: '/tmp/zero-new', driverHint: 'dsh', title: '零副作用新执行者', preset: 'reviewer', modelHint: 'sim' }] }, human(), s, env))
  assert.equal(r2.ok, true)
  const r3 = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '零副作用定时计划', trigger: { kind: 'schedule', timing: { kind: 'after', afterSeconds: 60 } } }] }, human(), s, env))
  assert.equal(r3.ok, true)
  const r4 = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'update', planId: 'P-ZERO', notes: '更新零副作用计划' }] }, human(), s, env))
  assert.equal(r4.ok, true)
  const r5 = await resolveTicketsIntent(baseInput(h, { tool: 'ria_chat_tickets', actions: [{ action: 'mark_reviewed', ticketId: 'T-zero-done' }] }, human(), s, env))
  assert.equal(r5.ok, true)
  const r6 = await resolveTicketsIntent(baseInput(h, { tool: 'ria_chat_tickets', actions: [{ action: 'update', ticketId: 'T-zero-open', patch: { acceptance: '新标准' } }] }, human(), s, env))
  assert.equal(r6.ok, true)
  const r7 = await resolveTicketsIntent(baseInput(h, { tool: 'ria_chat_tickets', actions: [{ action: 'steer', ticketId: 'T-zero-run', message: '补充说明' }] }, human(), s, env))
  assert.equal(r7.ok, true)
  const r8 = await resolveTicketsIntent(baseInput(h, { tool: 'ria_chat_tickets', create: [{ goal: '零副作用建单' }] }, human(), s, env, { phaseA }))
  assert.equal(r8.ok, true)
  const r9 = await resolveStopIntent(baseInput(h, { tool: 'ria_chat_stop', mode: 'pause', scope: 'ticket', target: 'T-zero-run' }, human(), s, env))
  assert.equal(r9.ok, true)
  const r10 = await resolveForwardIntent(baseInput(h, { tool: 'ria_chat_forward', target: 'exec-zero', content: '零副作用转发' }, human(), s, env))
  assert.equal(r10.ok, true)
  const r11 = await resolveRespondIntent(baseInput(h, { tool: 'ria_chat_respond', responses: [{ targetHint: 'R-zero', decision: 'allow_once' }] }, human(), s, env))
  assert.equal(r11.ok, true)
  const r12 = await resolveMemoryIntent(baseInput(h, { tool: 'ria_chat_memory', ops: [{ action: 'upsert', scopeHint: 'global', title: '零副作用记忆', body: '正文' }] }, human(), s, env))
  assert.equal(r12.ok, true)
  const r13 = await resolveMemoryIntent(baseInput(h, { tool: 'ria_chat_memory', ops: [{ action: 'upsert', cognitionId: 'C-zero', title: '零副作用改稿', body: '改稿正文' }] }, human(), s, env))
  assert.equal(r13.ok, true)
  const r14 = await resolveSessionIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'update', target: 'exec-zero', title: '零副作用改名' }] }, human(), s, env))
  assert.equal(r14.ok, true)
  const r15 = await resolveIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'compact', target: 'exec-zero' }] }, human(), s, env))
  assert.equal(r15.ok, true)
  const r16 = await gateIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'update', target: 'exec-zero', title: '门禁改名' }] }, human(), s, env, { semanticGate: makeGate({ decision: 'approve' }) }))
  assert.equal(r16.ok, true)
  const r17 = await resolveScopeIntent(baseInput(h, { tool: 'ria_chat_scope', ops: [{ action: 'create_executor', workspaceHint: '/tmp/zero-new', title: '坏 preset', presetHint: 'nope' }] }, human(), s, env))
  assert.equal(r17.ok, false)
  const r18 = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '过去时间', trigger: { kind: 'schedule', timing: { kind: 'at', at: 1 } } }] }, human(), s, env))
  assert.equal(r18.ok, false)
  const r19 = await resolveTicketsIntent(baseInput(h, { tool: 'ria_chat_tickets', actions: [{ action: 'mark_reviewed', ticketId: 'T-zero-open' }] }, human(), s, env))
  assert.equal(r19.ok, false)
  const r20 = await resolveMemoryIntent(baseInput(h, { tool: 'ria_chat_memory', ops: [{ action: 'upsert', scopeHint: `project:${seeded.workspaceId}`, title: '零副作用规则', body: '重复' }] }, human(), s, env))
  assert.equal(r20.ok, false)
  const r21 = await gateIntent(baseInput(h, { tool: 'ria_chat_stop', mode: 'cancel', scope: 'ticket', target: 'T-zero-run' }, human(), s, env, { semanticGate: makeGate({ decision: 'reject', reason: '不取消' }) }))
  assert.equal(r21.ok, false)
  assert.equal(h.schedule.creates.length, scheduleCreatesBefore)
  assert.equal(dbSnapshot(h), beforeDb)
  assert.equal(diskSnapshot(h.root), beforeDisk)
}

// ---------------------------------------------------------------------------
// 6. Read-time precondition drift rejects whole-batch with need_user_confirm
// ---------------------------------------------------------------------------
{
  const h = fresh()
  const cwd = '/tmp/drift-ws'
  const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-drift', title: '漂移执行者' })
  let seq = 0
  const env = makeEnv(h, {
    allocateId: prefix => { seq += 1; return `${prefix}-drift-${seq}` },
    resolveHostWorkspace: async hint => hint === '/tmp/drift-new' ? { name: '漂移新工作区', driverId: 'dsh', cwd: '/tmp/drift-new' } : null,
  })
  const s = settings()

  createTicket(h, { ticketId: 'T-DRIFT', cwd, at: 1000 })
  settleTicket(h, 'T-DRIFT', 'done', { at: 1010 })
  const ticketPlan = await resolveTicketsIntent(baseInput(h, { tool: 'ria_chat_tickets', actions: [{ action: 'mark_reviewed', ticketId: 'T-DRIFT' }] }, human(), s, env))
  assert.equal(ticketPlan.ok, true)
  assert.equal(verifyResolvedPreconditions(h.storage, ticketPlan.resolvedPlan), null)
  reviewTicket(h, 'T-DRIFT')
  const ticketVerify = verifyResolvedPreconditions(h.storage, ticketPlan.resolvedPlan)
  assert.ok(ticketVerify)
  assert.equal(ticketVerify.code, 'need_user_confirm')
  assert.deepEqual(ticketVerify.candidates, ['T-DRIFT'])

  addCognition(h, { cognitionId: 'C-DRIFT', scope: 'global', title: '漂移记忆', body: '原正文' })
  const memoryPlan = await resolveMemoryIntent(baseInput(h, { tool: 'ria_chat_memory', ops: [{ action: 'upsert', cognitionId: 'C-DRIFT', title: '改稿', body: '改稿正文' }] }, human(), s, env))
  assert.equal(memoryPlan.ok, true)
  assert.equal(verifyResolvedPreconditions(h.storage, memoryPlan.resolvedPlan), null)
  h.storage.commitCognitionBatch({ cognitionEvents: [{
    cognitionId: 'C-DRIFT',
    type: 'cognition.updated',
    source: 'user',
    sourceRef: null,
    reason: 'concurrent edit',
    at: 2000,
    payload: { patch: { body: '并发改稿' } },
  }] })
  const memoryVerify = verifyResolvedPreconditions(h.storage, memoryPlan.resolvedPlan)
  assert.ok(memoryVerify)
  assert.equal(memoryVerify.code, 'need_user_confirm')
  assert.deepEqual(memoryVerify.candidates, ['C-DRIFT'])

  const envC = makeEnv(h, { allocateId: () => 'C-NEW-DRIFT' })
  const newMemoryPlan = await resolveMemoryIntent(baseInput(h, { tool: 'ria_chat_memory', ops: [{ action: 'upsert', scopeHint: 'global', title: '新记忆漂移', body: '正文' }] }, human(), s, envC))
  assert.equal(newMemoryPlan.ok, true)
  assert.equal(newMemoryPlan.resolvedPlan.expectedVersions['C-NEW-DRIFT'], 0)
  assert.equal(verifyResolvedPreconditions(h.storage, newMemoryPlan.resolvedPlan), null)
  addCognition(h, { cognitionId: 'C-NEW-DRIFT', scope: 'global', title: '抢占编号', body: '正文' })
  const newMemoryVerify = verifyResolvedPreconditions(h.storage, newMemoryPlan.resolvedPlan)
  assert.ok(newMemoryVerify)
  assert.equal(newMemoryVerify.code, 'need_user_confirm')
  assert.deepEqual(newMemoryVerify.candidates, ['C-NEW-DRIFT'])

  insertPlan(h, { planId: 'P-DRIFT', notes: '漂移计划', createdAt: 500, updatedAt: 500 })
  const planPlan = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'update', planId: 'P-DRIFT', notes: '漂移改稿' }] }, human(), s, env))
  assert.equal(planPlan.ok, true)
  assert.equal(verifyResolvedPreconditions(h.storage, planPlan.resolvedPlan), null)
  const planRow = h.storage.getPlan('P-DRIFT')
  h.storage.updatePlan({ ...planRow, notes: '并发修改', updatedAt: planRow.updatedAt + 10 })
  const planVerify = verifyResolvedPreconditions(h.storage, planPlan.resolvedPlan)
  assert.ok(planVerify)
  assert.equal(planVerify.code, 'need_user_confirm')
  assert.deepEqual(planVerify.candidates, ['P-DRIFT'])

  const sessionPlan = await resolveSessionIntent(baseInput(h, { tool: 'ria_chat_session', ops: [{ action: 'update', target: 'exec-drift', title: '漂移改名' }] }, human(), s, env))
  assert.equal(sessionPlan.ok, true)
  assert.equal(verifyResolvedPreconditions(h.storage, sessionPlan.resolvedPlan), null)
  h.storage.setExecutorMode('exec-drift', 'observe', 3000)
  const sessionVerify = verifyResolvedPreconditions(h.storage, sessionPlan.resolvedPlan)
  assert.ok(sessionVerify)
  assert.equal(sessionVerify.code, 'need_user_confirm')
  assert.deepEqual(sessionVerify.candidates, ['exec-drift'])

  const scopePlan = await resolveScopeIntent(baseInput(h, { tool: 'ria_chat_scope', ops: [{ action: 'create_executor', workspaceHint: '/tmp/drift-new', driverHint: 'dsh', title: '漂移新执行者' }] }, human(), s, env))
  assert.equal(scopePlan.ok, true)
  assert.equal(verifyResolvedPreconditions(h.storage, scopePlan.resolvedPlan), null)
  h.storage.insertWorkspace({
    workspaceId: 'workspace-occupied',
    name: '抢占工作区',
    driverId: 'dsh',
    cwd: '/tmp/drift-new',
    kind: 'project',
    activeProfileTicketId: null,
    onboardedAt: null,
    onboardedHead: null,
    overview: null,
    createdAt: 4000,
    updatedAt: 4000,
  })
  const scopeVerify = verifyResolvedPreconditions(h.storage, scopePlan.resolvedPlan)
  assert.ok(scopeVerify)
  assert.equal(scopeVerify.code, 'need_user_confirm')

  createTicket(h, { ticketId: 'T-DRIFT-2', cwd, at: 1200 })
  settleTicket(h, 'T-DRIFT-2', 'done', { at: 1210 })
  createTicket(h, { ticketId: 'T-DRIFT-3', cwd, at: 1300 })
  settleTicket(h, 'T-DRIFT-3', 'done', { at: 1310 })
  const twoPlan = await resolveTicketsIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [
      { action: 'mark_reviewed', ticketId: 'T-DRIFT-2' },
      { action: 'mark_reviewed', ticketId: 'T-DRIFT-3' },
    ],
  }, human(), s, env))
  assert.equal(twoPlan.ok, true)
  assert.equal(verifyResolvedPreconditions(h.storage, twoPlan.resolvedPlan), null)
  reviewTicket(h, 'T-DRIFT-3')
  const beforeVerifyDb = dbSnapshot(h)
  const twoVerify = verifyResolvedPreconditions(h.storage, twoPlan.resolvedPlan)
  assert.ok(twoVerify)
  assert.equal(twoVerify.code, 'need_user_confirm')
  assert.deepEqual(twoVerify.candidates, ['T-DRIFT-3'])
  assert.equal(dbSnapshot(h), beforeVerifyDb)
  void seeded
}

// ---------------------------------------------------------------------------
// 7. Gate fail-closed behavior, evidence contents and registry adapter
// ---------------------------------------------------------------------------
{
  const h = fresh()
  const cwd = '/tmp/gate-fail-ws'
  const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-gf', title: '门禁执行者' })
  createTicket(h, { ticketId: 'T-GF', cwd, at: 1000 })
  addCognition(h, { cognitionId: 'C-GF-ACTIVE', scope: `project:${seeded.workspaceId}`, title: '门禁项目规则', body: '规则正文' })
  addCognition(h, { cognitionId: 'C-GF-PENDING', scope: `project:${seeded.workspaceId}`, status: 'pending_review', source: 'inspector_audit', title: '门禁待审秘密', body: '待审正文' })
  const env = makeEnv(h)
  const s = settings()
  const stopCancel = { tool: 'ria_chat_stop', mode: 'cancel', scope: 'ticket', target: 'T-GF' }
  const noGate = await gateIntent(baseInput(h, stopCancel, human(), s, env))
  assert.equal(noGate.ok, false)
  assert.equal(noGate.code, 'need_user_confirm')
  assert.ok(noGate.reason.includes('语义 Gate 不可用'))
  const throwGate = await gateIntent(baseInput(h, stopCancel, human(), s, env, { semanticGate: { async review() { throw new Error('llm down') } } }))
  assert.equal(throwGate.ok, false)
  assert.equal(throwGate.code, 'need_user_confirm')
  assert.ok(throwGate.reason.includes('llm down'))
  const malformedGate = await gateIntent(baseInput(h, stopCancel, human(), s, env, { semanticGate: { async review() { return { decision: 'not_binary' } } } }))
  assert.equal(malformedGate.ok, false)
  assert.equal(malformedGate.code, 'need_user_confirm')
  const badCodeGate = await gateIntent(baseInput(h, stopCancel, human(), s, env, { semanticGate: { async review() { return { decision: 'reject', code: 'bogus_code', reason: '拒绝' } } } }))
  assert.equal(badCodeGate.ok, false)
  assert.equal(badCodeGate.code, 'need_user_confirm')
  assert.equal(badCodeGate.reason, '拒绝')

  const evidenceGate = makeGate({ decision: 'approve' })
  const evidenceOutcome = await gateIntent(baseInput(h, stopCancel, human(), s, env, { semanticGate: evidenceGate }))
  assert.equal(evidenceOutcome.ok, true)
  assert.equal(evidenceGate.calls.length, 1)
  const call = evidenceGate.calls[0]
  assert.equal(call.tool, 'ria_chat_stop')
  assert.deepEqual(call.evidence.targetTickets.map(item => item.ticketId), ['T-GF'])
  assert.ok(call.evidence.targetTickets[0].version > 0)
  assert.deepEqual(call.evidence.targetExecutors.map(item => item.executorId), [])
  assert.ok(call.evidence.relevantRules.some(rule => rule.cognitionId === 'C-GF-ACTIVE'))
  assert.equal(call.evidence.relevantRules.some(rule => rule.cognitionId === 'C-GF-PENDING'), false)
  assert.equal(JSON.stringify(call.evidence).includes('门禁待审秘密'), false)
  assert.equal(call.evidence.isScheduleTurn, false)
  assert.equal(call.evidence.isScheduleChange, false)
  assert.equal(call.snapshot.isHumanTurn, true)
  assert.equal(call.settings.allowHighRiskSessionOps, false)
}
{
  const h = fresh()
  const cwd = '/tmp/registry-env-ws'
  seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-reg', title: '注册环境执行者' })
  const env = createRegistryResolveEnvironment(h.registry, {
    hostSchedule: h.schedule,
    currentBootId: 'boot-registry',
    riaRoot: h.root,
    chatSessionId: 'chat-registry',
    allocateId: prefix => h.ids.next(prefix),
  })
  assert.ok(env.getDriver('dsh'))
  assert.ok(env.listDriverIds().includes('dsh'))
  assert.equal(env.chatSessionId, 'chat-registry')
  assert.equal(env.currentBootId, 'boot-registry')
  const out = await resolvePlanIntent(baseInput(h, { tool: 'ria_chat_plan', ops: [{ action: 'create', status: 'active', notes: '注册环境计划', trigger: { kind: 'on_boot' } }] }, human(), settings(), env))
  assert.equal(out.ok, true)
  assert.equal(out.resolvedPlan.ops[0].trigger.armedBootId, 'boot-registry')
  const stop = await resolveStopIntent(baseInput(h, { tool: 'ria_chat_stop', mode: 'pause', scope: 'all' }, human(), settings(), env))
  assert.equal(stop.ok, true)
  const query = await resolveIntent(baseInput(h, { tool: 'ria_chat_query', queries: [{ view: 'plans' }] }, human(), settings(), env))
  assert.equal(query.ok, true)
  assert.equal(query.resolvedPlan.tool, 'ria_chat_query')
}

// 8. Scope targetType='auto' with workspaceHint or workspace targets, plus targeted fast probing.
{
  const h = fresh()
  const cwd = '/tmp/auto-scope-ws'
  const otherCwd = '/tmp/other-probe-ws'
  const wsA = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-auto-a', title: 'Ria 顾问' })
  seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-auto-b', title: 'Ria 开发', workspaceId: wsA.workspaceId })
  seedWorkspaceAndExecutor(h, { cwd: otherCwd, executorId: 'exec-other-ws', title: 'Other WS' })
  const probed = []
  const baseDsh = h.registry.getDriver('dsh')
  const env = makeEnv(h, {
    extraDrivers: {
      dsh: {
        driverId: 'dsh',
        capabilities: baseDsh.capabilities,
        listSessions: async () => [
          ...(await baseDsh.listSessions()),
          { executorId: 'host-auto-new', driverId: 'dsh', title: 'Host Auto New', cwd, archived: false, sandboxMode: 'workspace-write', permissionPreset: 'workspace-write' },
        ],
        probe: async (id, opts) => {
          probed.push({ id, mode: opts?.mode ?? 'full' })
          return { status: 'idle', lastSeq: 12 }
        },
      },
    },
  })
  const byHint = await resolveScopeIntent(baseInput(h, {
    tool: 'ria_chat_scope',
    ops: [{ action: 'takeover', targetType: 'auto', workspaceHint: wsA.workspaceId }],
  }, human(), settings(), env))
  assert.equal(byHint.ok, true, JSON.stringify(byHint))
  assert.ok(byHint.resolvedPlan.sessionChanges.some(change => change.executorId === 'host-auto-new'))

  const byTarget = await resolveScopeIntent(baseInput(h, {
    tool: 'ria_chat_scope',
    ops: [{ action: 'takeover', targetType: 'auto', targets: [wsA.workspaceId] }],
  }, human(), settings(), env))
  assert.equal(byTarget.ok, true, JSON.stringify(byTarget))
  assert.ok(byTarget.resolvedPlan.sessionChanges.some(change => change.executorId === 'host-auto-new'))

  probed.length = 0
  const preferredResolved = await resolveTicketsIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '只读复核', workspaceHint: wsA.workspaceId, executorHint: 'Ria 顾问' }],
  }, human(), settings(), env, {
    phaseA: async () => ({
      workspace: { kind: 'existing', workspaceId: wsA.workspaceId },
      accessMode: 'read',
      preferredExecutorId: 'exec-auto-a',
      concurrentWriteConflict: false,
    }),
  }))
  assert.equal(preferredResolved.ok, true, JSON.stringify(preferredResolved))
  assert.deepEqual(probed, [{ id: 'exec-auto-a', mode: 'fast' }], 'explicit preferredExecutorId must probe only that executor in fast mode')
}

// 9. Forward-only hard gate, observe explicit authorization, short option replies,
//    and deterministic system-callback restore of blocked tickets.
{
  const h = fresh()
  const cwd = '/tmp/gate-forward-only'
  const { workspaceId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-fo', title: 'Forward Subject' })
  const env = makeEnv(h)
  const s = settings()
  const phaseACapture = []
  const phaseA = phaseAExisting(workspaceId, phaseACapture)
  const gate = makeGate({ decision: 'approve' })
  const forwardOnly = human('转发消息给 Forward Subject：原来的31现在叫啥？', { forwardAttemptedThisTurn: true })
  const blockedCreate = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '排查 31 的问题', workspaceHint: workspaceId }],
  }, forwardOnly, s, env, { semanticGate: gate, phaseA }))
  assert.equal(blockedCreate.ok, false)
  assert.equal(blockedCreate.code, 'need_user_confirm')
  assert.equal(gate.calls.length, 0, 'forward-only create must be rejected before LLM gate')
  assert.equal(phaseACapture.length, 0, 'forward-only create must not reach Phase A')

  const forwardTaskBody = human('转发消息给 Forward Subject：帮我检查并修复这个问题', { forwardAttemptedThisTurn: true })
  const bodyBlocked = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '检查并修复问题', workspaceHint: workspaceId, executorHint: 'Forward Subject' }],
  }, forwardTaskBody, s, env, { semanticGate: makeGate({ decision: 'approve' }), phaseA }))
  assert.equal(bodyBlocked.ok, false)
  assert.equal(bodyBlocked.code, 'need_user_confirm')
  const shorthandForward = human('转 Forward Subject：帮我检查并修复这个问题', { forwardAttemptedThisTurn: true })
  const shorthandBlocked = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '检查并修复问题', workspaceHint: workspaceId, executorHint: 'Forward Subject' }],
  }, shorthandForward, s, env, { semanticGate: makeGate({ decision: 'approve' }), phaseA }))
  assert.equal(shorthandBlocked.ok, false)
  assert.equal(shorthandBlocked.code, 'need_user_confirm')

  const explicit = human('给 Forward Subject 建单修复这个问题', { forwardAttemptedThisTurn: true })
  const allowed = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '修复问题', workspaceHint: workspaceId, executorHint: 'Forward Subject' }],
  }, explicit, s, env, { semanticGate: makeGate({ decision: 'approve' }), phaseA }))
  assert.equal(allowed.ok, true, JSON.stringify(allowed))
}
{
  const h = fresh()
  const cwd = '/tmp/gate-observe-explicit'
  const { executorId: observeId, workspaceId } = seedWorkspaceAndExecutor(h, {
    cwd, executorId: 'exec-observe-only', title: 'Observe Session', mode: 'observe',
  })
  const env = makeEnv(h)
  const s = settings()
  const phaseA = phaseAExisting(workspaceId, [], { preferredExecutorId: observeId })
  const gate = makeGate({ decision: 'approve' })
  const generic = human('转发消息给 Observe Session：帮我看看日志')
  const observeBlocked = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '排查日志', workspaceHint: workspaceId, executorHint: 'exec-observe-only' }],
  }, generic, s, env, { semanticGate: gate, phaseA }))
  assert.equal(observeBlocked.ok, false)
  assert.equal(observeBlocked.code, 'need_user_confirm')
  assert.equal(gate.calls.length, 0, 'unconfirmed observe dispatch must be rejected before semantic gate')
  assert.match(observeBlocked.reason, /observe/)

  const forwardBodyObserve = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '排查日志', workspaceHint: workspaceId, executorHint: 'exec-observe-only' }],
  }, human('转发消息给 Observe Session：帮我检查并修复日志'), s, env, { semanticGate: gate, phaseA }))
  assert.equal(forwardBodyObserve.ok, false)
  assert.equal(forwardBodyObserve.code, 'need_user_confirm')
  const shorthandObserve = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '排查日志', workspaceHint: workspaceId, executorHint: 'exec-observe-only' }],
  }, human('转 Observe Session：帮我检查并修复日志'), s, env, { semanticGate: gate, phaseA }))
  assert.equal(shorthandObserve.ok, false)
  assert.equal(shorthandObserve.code, 'need_user_confirm')

  const pickedDispatch = human('B', {
    recentAssistantMessages: [{
      seq: 0,
      turn: 0,
      at: 900,
      text: 'A. 只转发原文，不建单\nB. 明确授权向该 observe 会话派单并修复',
    }],
  })
  const g2 = makeGate({ decision: 'approve' })
  const observeAllowed = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '排查日志', workspaceHint: workspaceId, executorHint: 'exec-observe-only' }],
  }, pickedDispatch, s, env, { semanticGate: g2, phaseA }))
  assert.equal(observeAllowed.ok, true, JSON.stringify(observeAllowed))
  assert.equal(g2.calls.length, 1)
  assert.equal(g2.calls[0].evidence.resolvedOptionReply.label, 'B')
  assert.match(g2.calls[0].evidence.resolvedOptionReply.text, /observe/)
}
{
  const h = fresh()
  const cwd = '/tmp/gate-system-restore'
  const { executorId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-sys-restore', title: 'Restore Executor' })
  createTicket(h, { ticketId: 'T-SYS-BLOCK', cwd, executorId, at: 1000 })
  settleTicket(h, 'T-SYS-BLOCK', 'blocked', {
    blockerCode: 'need_clarification',
    blockerMessage: '等待输入',
    at: 1200,
  })
  assert.equal(h.storage.getTicket('T-SYS-BLOCK').status, 'blocked')
  const env = makeEnv(h)
  const s = settings()
  const rejectingGate = makeGate({ decision: 'reject', code: 'need_user_confirm', reason: 'should not be called' })
  const restore = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'update', ticketId: 'T-SYS-BLOCK', patch: { retryNote: '系统尝试恢复' } }],
  }, system({ activeTurnWakeTicketIds: ['T-SYS-BLOCK'] }), s, env, { semanticGate: rejectingGate }))
  assert.equal(restore.ok, false, JSON.stringify(restore))
  assert.equal(restore.code, 'need_user_confirm')
  assert.match(restore.reason, /系统回调回合不得自动恢复或变更 blocked 工单/)
  assert.equal(rejectingGate.calls.length, 0, 'blocked restore must be rejected before LLM gate')

  const goalPatch = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'update', ticketId: 'T-SYS-BLOCK', patch: { goal: '系统改写目标' } }],
  }, system({ activeTurnWakeTicketIds: ['T-SYS-BLOCK'] }), s, env, { semanticGate: makeGate() }))
  assert.equal(goalPatch.ok, false)
  assert.equal(goalPatch.code, 'need_user_confirm')
  assert.match(goalPatch.reason, /不得改写工单/)

  const blockedCancel = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'cancel', ticketId: 'T-SYS-BLOCK', reason: 'system guess' }],
  }, system({ activeTurnWakeTicketIds: ['T-SYS-BLOCK'] }), s, env, { semanticGate: makeGate() }))
  assert.equal(blockedCancel.ok, false)
  assert.equal(blockedCancel.code, 'need_user_confirm')

  const notWoken = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'update', ticketId: 'T-SYS-BLOCK', patch: { acceptance: '越权标准' } }],
  }, system(), s, env, { semanticGate: makeGate() }))
  assert.equal(notWoken.ok, false)
  assert.equal(notWoken.code, 'invalid_intent')
  const unrelatedCancel = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'cancel', ticketId: 'T-SYS-BLOCK', reason: 'system guess' }],
  }, system({ activeTurnWakeTicketIds: ['T-OTHER'] }), s, env, { semanticGate: makeGate() }))
  assert.equal(unrelatedCancel.ok, false)
  assert.equal(unrelatedCancel.code, 'invalid_intent')
}
{
  const h = fresh()
  const env = makeEnv(h)
  const s = settings()
  const gate = makeGate({ decision: 'approve' })
  const optionSnapshot = human('A', {
    recentAssistantMessages: [{
      seq: 0,
      turn: 0,
      at: 900,
      text: 'A. 只转发原文，不建单\nB. 建单派发并修复',
    }],
  })
  const planResult = await gateIntent(baseInput(h, {
    tool: 'ria_chat_plan',
    ops: [{ action: 'create', notes: '选项解析测试计划' }],
  }, optionSnapshot, s, env, { semanticGate: gate }))
  assert.equal(planResult.ok, true, JSON.stringify(planResult))
  assert.equal(gate.calls.length, 1)
  assert.equal(gate.calls[0].evidence.resolvedOptionReply.label, 'A')
  assert.equal(gate.calls[0].evidence.resolvedOptionReply.text, '只转发原文，不建单')
  assert.ok(gate.calls[0].evidence.recentAssistantMessages.some(message => message.text.includes('B. 建单派发并修复')))

  // Real DSH turn 88 progress prose must not mask the previous turn's markdown options.
  const turn87Options = [
    { seq: 2300, turn: 87, at: 900, text: '- **A**：先把 T-cec6bc2e-5 标记为中断/取消，再继续后续步骤\n- **B**：继续当前步骤' },
    { seq: 2312, turn: 88, at: 901, text: '明白，按选项 A 执行：A. 建单派发并修复\nB. 忽略前序' },
  ]
  const realTurnSnapshot = human('A', {
    activeTurn: 88,
    messages: [{ seq: 2313, turn: 88, at: 1000, channel: 'web', text: 'A' }],
    currentTurnHumanMessages: [{ seq: 2313, turn: 88, at: 1000, channel: 'web', text: 'A' }],
    recentAssistantMessages: turn87Options,
  })
  const resolvedRealTurn = resolvePreviousOptionReply(realTurnSnapshot)
  assert.equal(resolvedRealTurn.label, 'A')
  assert.match(resolvedRealTurn.text, /T-cec6bc2e-5/)
  assert.equal(resolvedRealTurn.sourceTurn, 87)

  const staleSeqSnapshot = human('A', {
    activeTurn: 88,
    messages: [{ seq: 100, turn: 88, at: 1000, channel: 'web', text: 'A' }],
    currentTurnHumanMessages: [{ seq: 100, turn: 88, at: 1000, channel: 'web', text: 'A' }],
    recentAssistantMessages: [
      { seq: 200, turn: 87, at: 900, text: 'A. 上一轮选项' },
      { seq: 50, turn: 88, at: 950, text: 'A. 同回合进度话术' },
    ],
  })
  assert.equal(resolvePreviousOptionReply(staleSeqSnapshot), null)
  const currentOnlySnapshot = human('A', {
    activeTurn: 88,
    messages: [{ seq: 2313, turn: 88, at: 1000, channel: 'web', text: 'A' }],
    currentTurnHumanMessages: [{ seq: 2313, turn: 88, at: 1000, channel: 'web', text: 'A' }],
    recentAssistantMessages: [{ seq: 2312, turn: 88, at: 900, text: 'A. 同回合进度话术' }],
  })
  assert.equal(resolvePreviousOptionReply(currentOnlySnapshot), null)
  const underscoreOption = resolveOptionReplyFromAssistant(
    '- **A**：切到 local_oc 继续\n- **B**：保持 local_oc2',
    'A',
  )
  assert.equal(underscoreOption?.label, 'A')
  assert.match(underscoreOption?.text ?? '', /local_oc/)
  assert.equal((underscoreOption?.text ?? '').includes('localoc'), false)
}
{
  const h = fresh()
  const cwd = '/tmp/gate-executor-hint'
  const seeded = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-consult', title: 'Ria 顾问' })
  seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-dev', title: 'Ria 开发', workspaceId: seeded.workspaceId })
  const env = makeEnv(h)
  const s = settings()
  const phaseA = phaseAExisting(seeded.workspaceId, [], { preferredExecutorId: 'exec-dev' })
  const resolved = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '只读复核方案', workspaceHint: seeded.workspaceId, executorHint: 'Ria 顾问' }],
  }, human('请让 Ria 顾问复核方案'), s, env, { semanticGate: makeGate({ decision: 'approve' }), phaseA }))
  assert.equal(resolved.ok, true, JSON.stringify(resolved))
  assert.equal(resolved.resolvedPlan.creates[0].preferredExecutorId, 'exec-consult',
    'explicit executorHint must override Phase A preferred executor')
  const missing = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '只读复核方案', workspaceHint: seeded.workspaceId, executorHint: '不存在的执行者' }],
  }, human('请让这个执行者复核'), s, env, { semanticGate: makeGate({ decision: 'approve' }), phaseA }))
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'need_user_confirm')
}
// 10. Active Plan causal wake / existing-ticket planId binding / unrelated human dispatch.
{
  const h = fresh()
  const cwd = '/tmp/gate-plan-link'
  const { executorId, workspaceId } = seedWorkspaceAndExecutor(h, { cwd, executorId: 'exec-plan-link', title: 'Plan Link' })
  insertPlan(h, { planId: 'P-ACTIVE-LINK', status: 'active', notes: '等待 T-link 完成后继续推进', trigger: null })
  const ticket = createTicket(h, { ticketId: 'T-link', cwd, executorId, at: 1000 })
  const bind = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'update', ticketId: 'T-link', patch: { planId: 'P-ACTIVE-LINK' } }],
  }, human('把 T-link 工单补绑到计划'), settings(), makeEnv(h), { semanticGate: makeGate({ decision: 'approve' }) }))
  assert.equal(bind.ok, true, JSON.stringify(bind))
  assert.equal(bind.resolvedPlan.actions[0].patch.planId, 'P-ACTIVE-LINK')
  h.storage.commitTicketBatch({
    ticketActions: [{
      type: 'update',
      ticketId: 'T-link',
      patch: bind.resolvedPlan.actions[0].patch,
      expectedVersion: ticket.version,
      at: h.clock.now(),
    }],
  })
  const bound = h.storage.getTicket('T-link')
  assert.equal(bound.planId, 'P-ACTIVE-LINK')
  assert.equal(bound.planNotes, '等待 T-link 完成后继续推进')
  const runningTicket = createTicket(h, { ticketId: 'T-bind-running', cwd, executorId, at: 1001 })
  dispatchTicket(h, 'T-bind-running', executorId, 1002)
  assert.equal(h.storage.getTicket('T-bind-running').status, 'running')
  const runningBind = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'update', ticketId: 'T-bind-running', patch: { planId: 'P-ACTIVE-LINK' } }],
  }, human('把运行中的 T-bind-running 补绑到计划'), settings(), makeEnv(h), { semanticGate: makeGate({ decision: 'approve' }) }))
  assert.equal(runningBind.ok, true, JSON.stringify(runningBind))
  assert.equal(runningBind.resolvedPlan.actions[0].restore, false)
  h.storage.commitTicketBatch({
    ticketActions: [{
      type: 'update',
      ticketId: 'T-bind-running',
      patch: runningBind.resolvedPlan.actions[0].patch,
      expectedVersion: runningBind.resolvedPlan.actions[0].expectedVersion,
      at: h.clock.now(),
    }],
  })
  const boundRunning = h.storage.getTicket('T-bind-running')
  assert.equal(boundRunning.status, 'running')
  assert.equal(boundRunning.planId, 'P-ACTIVE-LINK')
  assert.equal(boundRunning.planNotes, '等待 T-link 完成后继续推进')
  const blockedTicket = createTicket(h, { ticketId: 'T-bind-blocked', cwd, executorId, at: 1003 })
  settleTicket(h, 'T-bind-blocked', 'blocked', { blockerMessage: '等待确认', at: 1004 })
  const blockedBind = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'update', ticketId: 'T-bind-blocked', patch: { planId: 'P-ACTIVE-LINK' } }],
  }, human('把阻塞的 T-bind-blocked 补绑到计划'), settings(), makeEnv(h), { semanticGate: makeGate({ decision: 'approve' }) }))
  assert.equal(blockedBind.ok, true, JSON.stringify(blockedBind))
  assert.equal(blockedBind.resolvedPlan.actions[0].restore, false, 'planId-only binding on blocked must not restore')
  h.storage.commitTicketBatch({
    ticketActions: [{
      type: 'update',
      ticketId: 'T-bind-blocked',
      patch: blockedBind.resolvedPlan.actions[0].patch,
      expectedVersion: blockedBind.resolvedPlan.actions[0].expectedVersion,
      restore: blockedBind.resolvedPlan.actions[0].restore,
      at: h.clock.now(),
    }],
  })
  const boundBlocked = h.storage.getTicket('T-bind-blocked')
  assert.equal(boundBlocked.status, 'blocked')
  assert.equal(boundBlocked.planId, 'P-ACTIVE-LINK')
  assert.equal(boundBlocked.blockerMessage, '等待确认')
  const missingPlan = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'update', ticketId: 'T-link', patch: { planId: 'P-NOPE' } }],
  }, human('把工单补绑到计划'), settings(), makeEnv(h), { semanticGate: makeGate({ decision: 'approve' }) }))
  assert.equal(missingPlan.ok, false)
  assert.equal(missingPlan.code, 'need_user_confirm')
  const housekeeping = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '修复登录', workspaceHint: workspaceId }],
  }, human('清理两张摸底工单'), settings(), makeEnv(h), {
    semanticGate: makeGate({ decision: 'approve' }),
    phaseA: phaseAExisting(workspaceId, null),
  }))
  assert.equal(housekeeping.ok, false)
  assert.equal(housekeeping.code, 'need_user_confirm')
  assert.match(housekeeping.reason, /仅要求清理/)
  const housekeepingIds = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '修复登录', workspaceHint: workspaceId }],
  }, human('清理 T-8af8b162-3 和 T-8af8b162-7'), settings(), makeEnv(h), {
    semanticGate: makeGate({ decision: 'approve' }),
    phaseA: phaseAExisting(workspaceId, null),
  }))
  assert.equal(housekeepingIds.ok, false)
  assert.equal(housekeepingIds.code, 'need_user_confirm')
  assert.match(housekeepingIds.reason, /仅要求清理/)
  const chatGate = makeGate({ decision: 'reject', code: 'need_user_confirm', reason: '无关闲聊，未授权新建工单' })
  const unrelated = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '修复登录', workspaceHint: workspaceId }],
  }, human('现在几点了'), settings(), makeEnv(h), {
    semanticGate: chatGate,
    phaseA: phaseAExisting(workspaceId, null),
  }))
  assert.equal(unrelated.ok, false)
  assert.equal(unrelated.code, 'need_user_confirm')
  assert.equal(chatGate.calls.length, 1, 'open-ended unrelated chat must reach Semantic Gate, not be hard-rejected by a verb whitelist')
  assert.match(unrelated.reason, /无关闲聊/)
  const mixed = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '修复登录', workspaceHint: workspaceId }],
  }, human('清理两张摸底工单后修一下登录'), settings(), makeEnv(h), {
    semanticGate: makeGate({ decision: 'approve' }),
    phaseA: phaseAExisting(workspaceId, null),
  }))
  assert.equal(mixed.ok, true, JSON.stringify(mixed))
  const shortConfirm = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '修复登录', workspaceHint: workspaceId }],
  }, human('好的'), settings(), makeEnv(h), {
    semanticGate: makeGate({ decision: 'approve' }),
    phaseA: phaseAExisting(workspaceId, null),
  }))
  assert.equal(shortConfirm.ok, true, JSON.stringify(shortConfirm))
  const normalRequest = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '重启 DSH Web', workspaceHint: workspaceId }],
  }, human('重启一下 DSH Web'), settings(), makeEnv(h), {
    semanticGate: makeGate({ decision: 'approve' }),
    phaseA: phaseAExisting(workspaceId, null),
  }))
  assert.equal(normalRequest.ok, true, JSON.stringify(normalRequest))
}
// 11. System callbacks may record trigger-less pending TODO plans.
{
  const h = fresh()
  const s = settings()
  const env = makeEnv(h)
  const gate = makeGate({ decision: 'approve' })
  const pending = await gateIntent(baseInput(h, {
    tool: 'ria_chat_plan',
    ops: [{ action: 'create', status: 'pending', notes: '系统回调记录待办：后续确认后再做' }],
  }, system(), s, env, { semanticGate: gate }))
  assert.equal(pending.ok, true, JSON.stringify(pending))
  assert.equal(pending.resolvedPlan.ops[0].status, 'pending')
  assert.equal(pending.resolvedPlan.ops[0].trigger, null)
  const pendingTrigger = await gateIntent(baseInput(h, {
    tool: 'ria_chat_plan',
    ops: [{ action: 'create', status: 'pending', notes: '带 trigger 的 pending 不允许', trigger: { kind: 'on_boot' } }],
  }, system(), s, env, { semanticGate: makeGate({ decision: 'approve' }) }))
  assert.equal(pendingTrigger.ok, false)
  assert.equal(pendingTrigger.code, 'invalid_intent')
}

// 12. S1/S2 regressions: narrowed observe hard gate (Turns 183/184/228/238/243/275),
//     natural affirmative confirmation (Turn 151), new-workspace hard gate (Turns 200 & 263-266),
//     and running user-steer optimistic lock.
{
  const h = fresh()
  const cwd = '/tmp/gate-s1-s2-observe'
  const { executorId: advisorId, workspaceId } = seedWorkspaceAndExecutor(h, {
    cwd, executorId: 'exec-ria-advisor', title: 'Ria 顾问', mode: 'observe',
  })
  const env = makeEnv(h)
  const s = settings()
  const phaseA = phaseAExisting(workspaceId, null, { preferredExecutorId: advisorId, accessMode: 'read' })

  // Turns 228 / 238 / 243 / 275: normal human requests targeting an observe session
  // (including mid-sentence "转发" noun in Turn 228) must reach Semantic Gate rather
  // than being hard-rejected by BROAD_DISPATCH_CUE or unanchored forward regex.
  for (const text of [
    '先让顾问查查gekailin2转发任务失败的问题。该会话是有配置好可用的模型的，不知道是不是acp调用时参数不对。',
    '让顾问复核一下',
    '让ria顾问复核一下',
  ]) {
    const gate = makeGate({ decision: 'approve' })
    const res = await gateIntent(baseInput(h, {
      tool: 'ria_chat_tickets',
      create: [{ goal: '复核/排查任务', workspaceHint: workspaceId, executorHint: advisorId }],
    }, human(text), s, env, { semanticGate: gate, phaseA }))
    assert.equal(res.ok, true, `${text}: ${JSON.stringify(res)}`)
    assert.equal(gate.calls.length, 1, `human observe request must reach Semantic Gate: ${text}`)
  }

  // Turn 183 -> Turn 184: system callback with an active woken Plan targeting an observe
  // session passes hard gate into Semantic Gate; without an active woken Plan it is hard-blocked.
  insertPlan(h, { planId: 'P-review-loop', status: 'active', notes: '开发修复完成后由 Ria 顾问复核' })
  const wokenGate = makeGate({ decision: 'approve' })
  const wokenObserve = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '复核修复提交', workspaceHint: workspaceId, executorHint: advisorId, planId: 'P-review-loop' }],
  }, system({ activeTurn: 183, activeTurnWakePlanIds: ['P-review-loop'] }), s, env, { semanticGate: wokenGate, phaseA }))
  assert.equal(wokenObserve.ok, true, JSON.stringify(wokenObserve))
  assert.equal(wokenGate.calls.length, 1, 'woken active Plan observe review step must reach Semantic Gate')

  // Turn 184 ("同意授权") and Turn 151 ("确认"): natural affirmative replies against a prior
  // confirmation prompt resolve via resolveConfirmationReply and reach Semantic Gate with pendingConfirmation.
  const gate184 = makeGate({ decision: 'approve' })
  const snap184 = human('同意授权', {
    activeTurn: 184,
    recentAssistantMessages: [{ seq: 3775, turn: 183, at: 900, text: '是否授权我现在向 Ria 顾问派复核单，核对 6e0aa5b 的修复？' }],
    pendingConfirmation: {
      sourceTurn: 183,
      tool: 'ria_chat_tickets',
      reason: '目标会话「Ria 顾问」处于 observe 模式，需用户确认授权',
      question: '是否授权向该 observe 会话派单？',
      options: ['只转发原文，不建单', '明确授权向该会话派单（或先 takeover）'],
    },
  })
  const res184 = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '复核 6e0aa5b 修复', workspaceHint: workspaceId, executorHint: advisorId }],
  }, snap184, s, env, { semanticGate: gate184, phaseA }))
  assert.equal(res184.ok, true, JSON.stringify(res184))
  assert.equal(gate184.calls.length, 1)
  assert.equal(gate184.calls[0].evidence.resolvedConfirmationReply?.kind, 'affirmative')
  assert.equal(gate184.calls[0].evidence.resolvedConfirmationReply?.sourceTurn, 183)
  assert.equal(gate184.calls[0].evidence.pendingConfirmation?.sourceTurn, 183)

  // Turn 151 ("确认") & negation guard ("不同意").
  const confirmSnap = human('确认', {
    activeTurn: 151,
    messages: [{ seq: 3206, turn: 151, at: 1000, channel: 'web', text: '确认' }],
    recentAssistantMessages: [{ seq: 3198, turn: 150, at: 900, text: '是否确认修改 prompt 并纳入本单测试提交？' }],
  })
  assert.equal(resolveConfirmationReply(confirmSnap)?.kind, 'affirmative')
  assert.equal(resolveConfirmationReply(human('不同意', {
    activeTurn: 151,
    messages: [{ seq: 3206, turn: 151, at: 1000, channel: 'web', text: '不同意' }],
    recentAssistantMessages: [{ seq: 3198, turn: 150, at: 900, text: '是否确认修改 prompt 并纳入本单测试提交？' }],
  })), null)

  // Turn 200 ("取消工单并重建"): creating a brand-new workspace (/home/gkl/.dsh/profiles/web)
  // without prior user confirmation must be hard-blocked before Semantic Gate; next turn "确认"
  // reuses the fixed workspaceId and passes.
  let allocCount = 0
  const envWithAlloc = makeEnv(h, {
    allocateId: prefix => { allocCount += 1; return `${prefix}-fixed-${allocCount}` },
  })
  const hostProfilePhaseA = async () => ({
    workspace: { kind: 'create', name: 'DSH Web Profile', path: '/tmp/host-web-profile', driverId: 'dsh' },
    accessMode: 'write',
    acceptance: '停用 dsh-context',
    preferredExecutorId: null,
    ruleTargetExecutorId: null,
    excludedExecutorIds: [],
    dispatchSpec: null,
    concurrentWriteConflict: false,
  })
  const gate200 = makeGate({ decision: 'approve' })
  const blocked200 = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '停用 dsh-context 插件', workspaceHint: '/tmp/host-web-profile', newExecutor: { title: 'DSH 宿主维护', sandboxMode: 'workspace-write' } }],
  }, human('取消工单并重建', { activeTurn: 200 }), s, envWithAlloc, { semanticGate: gate200, phaseA: hostProfilePhaseA }))
  assert.equal(blocked200.ok, false)
  assert.equal(blocked200.code, 'need_user_confirm')
  assert.equal(gate200.calls.length, 0, 'Turn 200 unconfirmed new workspace must be hard-blocked before Semantic Gate')
  assert.match(blocked200.reason, /\/tmp\/host-web-profile/)
  assert.match(blocked200.reason, /DSH 宿主维护/)
  assert.match(blocked200.reason, /workspace-write/)
  assert.equal(blocked200.pendingWorkspaceDrafts?.length, 1)
  const fixedProfileId = blocked200.pendingWorkspaceDrafts[0].workspaceId

  const allocBeforeConfirm = allocCount
  const confirmed201 = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    create: [{ goal: '停用 dsh-context 插件', workspaceHint: '/tmp/host-web-profile', newExecutor: { title: 'DSH 宿主维护', sandboxMode: 'workspace-write' } }],
  }, human('确认', {
    activeTurn: 201,
    pendingConfirmation: {
      sourceTurn: 200,
      tool: 'ria_chat_tickets',
      reason: blocked200.reason,
      question: blocked200.question,
      options: blocked200.options,
      workspaceDrafts: blocked200.pendingWorkspaceDrafts,
    },
    pendingWorkspaceDrafts: blocked200.pendingWorkspaceDrafts,
  }), s, envWithAlloc, { semanticGate: gate200, phaseA: hostProfilePhaseA }))
  assert.equal(confirmed201.ok, true, JSON.stringify(confirmed201))
  assert.equal(gate200.calls.length, 1)
  assert.equal(confirmed201.resolvedPlan.newWorkspaces[0].workspaceId, fixedProfileId)
  assert.equal(allocCount, allocBeforeConfirm, 'confirming cached workspace draft must not increment allocateId')

  // Running user-steer optimistic lock: intermediate running version bump must NOT fail precondition,
  // while leaving running status (blocked/done) MUST still reject.
  createTicket(h, { ticketId: 'T-STEER-VER', cwd, executorId: advisorId, at: 1000 })
  h.storage.appendTicketEvent({
    ticketId: 'T-STEER-VER',
    type: 'ticket.dispatched',
    payload: { attemptNo: 1, executorId: advisorId, dispatchMessageId: 'D-sv-1', trigger: 'initial' },
    actor: 'system:test',
    at: 1010,
  }, h.storage.getTicket('T-STEER-VER').version)
  const steerGate = makeGate({ decision: 'approve' })
  const steerOut = await gateIntent(baseInput(h, {
    tool: 'ria_chat_tickets',
    actions: [{ action: 'steer', kind: 'user', ticketId: 'T-STEER-VER', message: '改用 read 读取外部路径' }],
  }, human('read也能直接读工区外'), s, env, { semanticGate: steerGate }))
  assert.equal(steerOut.ok, true, JSON.stringify(steerOut))
  assert.equal(steerOut.resolvedPlan.expectedTicketVersions['T-STEER-VER'], undefined,
    'running user steer must not require strict exact version equality')
  assert.equal(steerOut.resolvedPlan.expectedRunningSteerTargets?.['T-STEER-VER'], advisorId)
  // Bump ticket version while still running on the same executor.
  h.storage.appendTicketEvent({
    ticketId: 'T-STEER-VER',
    type: 'ticket.background_updated',
    payload: { backgroundWorkIds: ['job-1'] },
    actor: 'system:executor',
    at: 1020,
  }, h.storage.getTicket('T-STEER-VER').version)
  assert.equal(verifyResolvedPreconditions(h.storage, steerOut.resolvedPlan), null,
    'intermediate running version bump must not reject user steer precondition')
  // Settling the ticket out of running MUST reject user steer precondition.
  settleTicket(h, 'T-STEER-VER', 'blocked', { blockerCode: 'need_clarification', blockerMessage: '已停止', at: 1030 })
  const afterLeaveRunning = verifyResolvedPreconditions(h.storage, steerOut.resolvedPlan)
  assert.ok(afterLeaveRunning)
  assert.equal(afterLeaveRunning.code, 'need_user_confirm')
  assert.match(afterLeaveRunning.reason, /不再处于 running/)
}

for (const h of harnesses) h.cleanup()
console.log('23-layered-gate-and-resolve ok')
