import assert from 'node:assert/strict'
import { buildDispatchBrief, buildFollowsContext, referenceCollectionId, resolveExecutor, workspaceOverviewRefId } from '../../dist/index.js'
import { makeHarness, seedWorkspaceAndExecutor } from '../support/harness.ts'

function makeTicket(overrides = {}) {
  return {
    ticketId: 'T-1',
    topicId: 'topic-1',
    goal: 'do work',
    acceptance: null,
    attachments: [],
    status: 'running',
    version: 1,
    origin: 'ria',
    driverId: 'dsh',
    workspaceCwd: '/tmp/w',
    accessMode: 'write',
    inspector: false,
    inspectorCleanedAt: null,
    dispatchSpec: null,
    planId: null,
    planNotes: null,
    follows: [],
    followAppliedAt: null,
    preferredExecutorId: 'exec-1',
    executorId: 'exec-1',
    pendingMessageIds: [],
    backgroundWorkIds: [],
    retryNote: null,
    latestReply: null,
    resolution: null,
    blockerCode: null,
    blockerMessage: null,
    reviewedAt: null,
    reviewedBy: null,
    finishedAt: null,
    createdAt: 1,
    updatedAt: 2,
    attempts: [{
      attemptNo: 1,
      executorId: 'exec-1',
      dispatchMessageId: 'M-1',
      trigger: 'ria',
      startedAt: 1,
      claimedAt: 2,
      claimedSeq: 2,
      endSeq: null,
      finishedAt: null,
      outcome: 'running',
      error: null,
      summary: null,
    }],
    ...overrides,
  }
}

function makeExecutor(executorId, overrides = {}) {
  return {
    executorId,
    driverId: 'dsh',
    title: executorId,
    cwd: '/tmp/w',
    mode: 'dispatch',
    sandboxMode: 'workspace-write',
    permissionPreset: null,
    createdBy: 'user',
    posTags: [],
    negTags: [],
    tags: [],
    profiledAt: null,
    lastObservedSeq: 0,
    model: null,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function capabilities(overrides = {}) {
  return {
    rawForward: true,
    supportsMidTurnSteer: true,
    supportsImages: true,
    supportsReadOnlyInspector: true,
    ...overrides,
  }
}

function makeCognition(cognitionId, overrides = {}) {
  return {
    cognitionId,
    version: 1,
    scope: 'global',
    kind: 'fact',
    source: 'user',
    status: 'active',
    important: false,
    title: `Title ${cognitionId}`,
    body: `Body ${cognitionId}`,
    replacedBy: null,
    createdAt: 1,
    updatedAt: Date.UTC(2026, 11, 20, 14, 30),
    ...overrides,
  }
}

const workspace = {
  workspaceId: 'w1',
  name: 'W1',
  driverId: 'dsh',
  cwd: '/tmp/w',
  kind: 'project',
  activeProfileTicketId: null,
  onboardedAt: null,
  onboardedHead: null,
  overview: 'OVERVIEW-TEXT',
  createdAt: 1,
  updatedAt: 2,
}
const cognitions = [
  makeCognition('C-01', { important: true, body: 'IMPORTANT-GLOBAL' }),
  makeCognition('C-02', { scope: 'project:w1', body: 'PROJECT-W1-BODY' }),
  makeCognition('C-03', { scope: 'user', important: true, body: 'SECRET-USER' }),
  makeCognition('C-04', { scope: 'project:w2', body: 'OTHER-PROJECT' }),
  makeCognition('C-05', { scope: 'project:w1', status: 'pending_review', body: 'PENDING-BODY' }),
  makeCognition('C-06', { body: 'GLOBAL-SECOND' }),
  makeCognition('C-07', { kind: 'rule', body: 'GLOBAL-RULE-BODY' }),
  makeCognition('C-08', { scope: 'project:w1', kind: 'rule', body: 'PROJECT-RULE-BODY' }),
]
const ticket = makeTicket()
const peer = makeTicket({ ticketId: 'T-peer', goal: 'peer work', executorId: 'exec-2' })
const brief = buildDispatchBrief({
  ticket,
  workspace,
  executorId: 'exec-1',
  cognitions,
  concurrentPeers: [peer],
})
assert.equal(brief.includes('## 项目概览'), false, 'overview must no longer be inlined as a standalone section')
assert.equal(brief.includes('OVERVIEW-TEXT'), false, 'overview body must be on-demand rather than inlined')
assert.ok(brief.includes('1. [' + workspaceOverviewRefId('w1') + '] 项目概览（W1）（最后更新时间'))
assert.ok(brief.includes('2. [' + referenceCollectionId('project:w1', 'rule') + '] 项目规则合集（成员 1，最后更新时间 2026-12-20 14:30）'))
assert.ok(brief.includes('3. [' + referenceCollectionId('project:w1', 'fact') + '] 项目事实合集（成员 1，最后更新时间 2026-12-20 14:30）'))
assert.ok(brief.includes('4. [' + referenceCollectionId('global', 'rule') + '] 全局规则合集（成员 1，最后更新时间 2026-12-20 14:30）'))
assert.ok(brief.includes('5. [' + referenceCollectionId('global', 'fact') + '] 全局事实合集（成员 2，最后更新时间 2026-12-20 14:30）'))
assert.equal(brief.includes('项目概览合集'), false)
assert.equal(brief.includes('REF-col-overview'), false)
assert.match(brief, /IMPORTANT-GLOBAL/)
assert.match(brief, /\[C-01\]/)

assert.match(brief, /2026-12-20 14:30/)
assert.match(brief, /共享仓库 Git 安全礼仪/)
assert.match(brief, /git reset --hard/)
assert.equal(brief.includes('PROJECT-W1-BODY'), false)
assert.equal(brief.includes('SECRET-USER'), false)
assert.equal(brief.includes('OTHER-PROJECT'), false)
assert.equal(brief.includes('PENDING-BODY'), false)
assert.equal(brief.includes('[C-03]'), false)
assert.equal(brief.includes('[C-04]'), false)
assert.equal(brief.includes('[C-05]'), false)
assert.equal(brief.includes('[C-02]'), false)
assert.equal(brief.includes('[C-06]'), false)
assert.equal(brief.includes('[C-07]'), false)
assert.equal(brief.includes('[C-08]'), false)
assert.equal(brief.includes('GLOBAL-RULE-BODY'), false)
assert.equal(brief.includes('PROJECT-RULE-BODY'), false)
assert.match(brief, /T-peer/)

const readBrief = buildDispatchBrief({
  ticket: makeTicket({ accessMode: 'read' }),
  workspace,
  executorId: 'exec-1',
  cognitions: [],
})
assert.match(readBrief, /只读工单，禁止修改代码或文件/)
assert.match(readBrief, /## 可用的参考资料/)
assert.ok(readBrief.includes('1. [' + workspaceOverviewRefId('w1') + '] 项目概览（W1）（最后更新时间'))
assert.equal(readBrief.includes('项目概览合集'), false)
assert.equal(readBrief.includes('REF-col-overview'), false)
assert.equal(readBrief.includes('OVERVIEW-TEXT'), false)
assert.equal(readBrief.includes('git reset --hard'), false)

const noOverviewBrief = buildDispatchBrief({
  ticket: makeTicket({ accessMode: 'read' }),
  workspace: { ...workspace, overview: '   ' },
  executorId: 'exec-1',
  cognitions: [],
})
assert.equal(noOverviewBrief.includes('## 可用的参考资料'), false)
assert.equal(noOverviewBrief.includes(workspaceOverviewRefId('w1')), false)

const transientBrief = buildDispatchBrief({
  ticket,
  workspace,
  executorId: 'exec-1',
  cognitions,
  retryMode: 'in_slot_transient',
})
assert.equal(transientBrief, '继续完成工单 T-1')
const otherExecutorBrief = buildDispatchBrief({
  ticket,
  workspace,
  executorId: 'exec-2',
  cognitions,
  retryMode: 'in_slot_transient',
})
assert.notEqual(otherExecutorBrief, '继续完成工单 T-1')
assert.match(otherExecutorBrief, /## 工单/)

// Same-executor blocked resume sends only a tiny continuation plus the new
// incremental note; full workorder details are never repeated.
const blockedAttempt = {
  attemptNo: 1,
  executorId: 'exec-1',
  dispatchMessageId: 'M-1',
  trigger: 'ria',
  startedAt: 1,
  claimedAt: 2,
  claimedSeq: 2,
  endSeq: null,
  finishedAt: 2,
  outcome: 'blocked',
  error: null,
  summary: 'need clarification',
}
const blockedResumeTicket = makeTicket({
  ticketId: 'T-blocked-resume',
  status: 'open',
  executorId: null,
  goal: 'FULL-GOAL-DO-NOT-REPEAT',
  acceptance: 'FULL-ACCEPTANCE-DO-NOT-REPEAT',
  retryNote: 'use main branch',
  attempts: [blockedAttempt],
})
const blockedResumeBrief = buildDispatchBrief({
  ticket: blockedResumeTicket,
  workspace,
  executorId: 'exec-1',
  cognitions,
})
assert.equal(blockedResumeBrief, '继续刚才的任务\n补充：use main branch')
assert.equal(blockedResumeBrief.includes('## 工单'), false)
assert.equal(blockedResumeBrief.includes('FULL-GOAL-DO-NOT-REPEAT'), false)
assert.equal(blockedResumeBrief.includes('FULL-ACCEPTANCE-DO-NOT-REPEAT'), false)
const explicitBlockedResume = buildDispatchBrief({
  ticket: makeTicket({ ...blockedResumeTicket, status: 'blocked' }),
  workspace,
  executorId: 'exec-1',
  cognitions,
  retryMode: 'blocked_resume',
})
assert.equal(explicitBlockedResume, blockedResumeBrief)
const forcedFullBrief = buildDispatchBrief({
  ticket: blockedResumeTicket,
  workspace,
  executorId: 'exec-1',
  cognitions,
  retryMode: 'full',
})
assert.match(forcedFullBrief, /## 工单/)
const plainResumeBrief = buildDispatchBrief({
  ticket: makeTicket({ ...blockedResumeTicket, ticketId: 'T-blocked-plain', retryNote: null }),
  workspace,
  executorId: 'exec-1',
  cognitions,
})
assert.equal(plainResumeBrief, '继续刚才的任务')
for (const genericNote of [
  '继续',
  '继续刚才的任务',
  '继续完成工单 T-blocked-resume',
  '请继续当前任务。',
  '继续吧',
  'continue',
  'please resume the task',
]) {
  const brief = buildDispatchBrief({
    ticket: makeTicket({
      ...blockedResumeTicket,
      ticketId: 'T-blocked-generic',
      retryNote: genericNote,
    }),
    workspace,
    executorId: 'exec-1',
    cognitions,
  })
  assert.equal(brief, '继续刚才的任务', `generic retryNote must not duplicate: ${genericNote}`)
}
const longResumeNote = '用户补充：' + 'X'.repeat(600)
const longResumeBrief = buildDispatchBrief({
  ticket: makeTicket({ ...blockedResumeTicket, ticketId: 'T-blocked-long', retryNote: longResumeNote }),
  workspace,
  executorId: 'exec-1',
  cognitions,
})
assert.ok(longResumeBrief.startsWith('继续刚才的任务\n补充：'))
assert.equal(longResumeBrief.includes(longResumeNote), false)
assert.ok(longResumeBrief.length < 260, 'resume note must stay tiny')
const differentExecutorBlockedBrief = buildDispatchBrief({
  ticket: blockedResumeTicket,
  workspace,
  executorId: 'exec-2',
  cognitions,
})
assert.match(differentExecutorBlockedBrief, /## 工单/)
assert.match(differentExecutorBlockedBrief, /FULL-GOAL-DO-NOT-REPEAT/)
assert.match(differentExecutorBlockedBrief, /use main branch/)
const reopenTicket = makeTicket({
  ticketId: 'T-reopen-brief',
  status: 'open',
  executorId: null,
  goal: 'REOPEN-FULL-GOAL',
  retryNote: 'retry after failure',
  attempts: [{ ...blockedAttempt, outcome: 'failed', summary: 'failed' }],
})
const reopenBrief = buildDispatchBrief({
  ticket: reopenTicket,
  workspace,
  executorId: 'exec-1',
  cognitions,
})
assert.match(reopenBrief, /## 工单/)
assert.match(reopenBrief, /REOPEN-FULL-GOAL/)
assert.match(reopenBrief, /retry after failure/)
const firstDispatchBrief = buildDispatchBrief({
  ticket: makeTicket({
    ticketId: 'T-first-brief',
    status: 'open',
    executorId: null,
    goal: 'FIRST-FULL-GOAL',
    retryNote: null,
    attempts: [],
  }),
  workspace,
  executorId: 'exec-1',
  cognitions,
})
assert.match(firstDispatchBrief, /## 工单/)
assert.match(firstDispatchBrief, /FIRST-FULL-GOAL/)

function chainTicket(ticketId, follows, overrides = {}) {
  return makeTicket({
    ticketId,
    follows,
    followAppliedAt: 1,
    status: 'done',
    resolution: { outcome: 'done' },
    finishedAt: 20,
    executorId: null,
    attempts: [{
      attemptNo: 1,
      executorId: overrides.attemptExecutorId ?? 'exec-2',
      trigger: 'ria',
      startedAt: 1,
      claimedAt: 2,
      claimedSeq: 2,
      finishedAt: 3,
      outcome: 'done',
      error: null,
      summary: 'ok',
    }],
    ...overrides,
  })
}
const t0 = chainTicket('T0-history', [], {})
const t1 = chainTicket('T1-failed', ['T0-history'], { status: 'failed', accessMode: 'write', latestReply: 'T1 final', resolution: { outcome: 'failed', summary: 'bad' } })
const t2 = chainTicket('T2-chain', ['T1-failed'], {})
const t3 = chainTicket('T3-chain', ['T2-chain'], {})
const t4 = chainTicket('T4-direct', ['T3-chain'], { status: 'failed', accessMode: 'write', latestReply: 'T4 final', resolution: { outcome: 'failed', summary: 'bad' } })
const target = makeTicket({ ticketId: 'T-new', follows: ['T4-direct'], followAppliedAt: null, status: 'open', executorId: null, attempts: [] })
const followsText = buildFollowsContext({
  ticket: target,
  tickets: [t0, t1, t2, t3, t4, target],
  executorId: 'exec-1',
  transcripts: { 'T4-direct': 'T4-TRANSCRIPT' },
  maxHops: 3,
})
assert.match(followsText, /T4-direct/)
assert.match(followsText, /T4 final/)
assert.match(followsText, /T4-TRANSCRIPT/)
assert.match(followsText, /T3-chain/)
assert.match(followsText, /T2-chain/)
assert.match(followsText, /T1-failed/)
assert.equal(followsText.includes('T0-history'), false)
assert.match(followsText, /git status \/ git diff/)
assert.match(followsText, /跨执行者交接/)

const noFollowsText = buildFollowsContext({ ticket: makeTicket({ follows: [], status: 'open', attempts: [] }), tickets: [], executorId: 'exec-1' })
assert.equal(noFollowsText, '')

// Real root ticket has followAppliedAt=null (follows=[]) and MUST still be included at hop 2;
// cross-topic ancestors must be excluded.
{
  const root = chainTicket('T-root', [], { followAppliedAt: null, topicId: 'topic-1' })
  const otherTopicRoot = chainTicket('T-other-topic', [], { followAppliedAt: null, topicId: 'topic-2' })
  const mid = chainTicket('T-mid', ['T-root', 'T-other-topic'], { followAppliedAt: 10, topicId: 'topic-1' })
  const leaf = makeTicket({ ticketId: 'T-leaf', topicId: 'topic-1', follows: ['T-mid'], followAppliedAt: null, status: 'open', executorId: null, attempts: [] })
  const ctx = buildFollowsContext({ ticket: leaf, tickets: [root, otherTopicRoot, mid, leaf], executorId: 'exec-1' })
  assert.match(ctx, /T-mid/)
  assert.match(ctx, /T-root/, 'root ancestor with followAppliedAt=null must not be dropped at hop >= 2')
  assert.equal(ctx.includes('T-other-topic'), false, 'cross-topic ancestor must not be included')
}

// sharedWorkspace=true injects Git safety etiquette for write tickets even with zero concurrent running peers.
{
  const sharedBrief = buildDispatchBrief({
    ticket: makeTicket({ accessMode: 'write' }),
    workspace,
    executorId: 'exec-1',
    cognitions: [],
    concurrentPeers: [],
    sharedWorkspace: true,
  })
  assert.match(sharedBrief, /共享仓库 Git 安全礼仪/)
  assert.equal(sharedBrief.includes('同仓并发同伴'), false)
}

const caps = {
  dsh: capabilities(),
  'dsh:noimg': capabilities({ supportsImages: false }),
  'acp:x': capabilities({ supportsMidTurnSteer: false }),
}
const baseDraft = {
  driverId: 'dsh',
  workspaceCwd: '/tmp/w',
  accessMode: 'write',
  attachments: [],
  dispatchSpec: null,
  preferredExecutorId: null,
  attempts: [],
}

// P1 dispatchSpec -> create.
let decision = await resolveExecutor({ ...baseDraft, dispatchSpec: { model: { model: 'm1' } } }, {
  executors: [makeExecutor('exec-1')],
  capabilitiesByDriver: caps,
})
assert.equal(decision.kind, 'create')
assert.equal(decision.reason, 'dispatch_spec')
assert.equal(decision.driverId, 'dsh')
assert.deepEqual(decision.spec.model, { model: 'm1' })
// P1 image hard rejection.
decision = await resolveExecutor({ ...baseDraft, driverId: 'dsh:noimg', dispatchSpec: {}, attachments: [{ path: '/img.png', mime: 'image/png' }] }, {
  executors: [],
  capabilitiesByDriver: caps,
})
assert.equal(decision.kind, 'ask')
// P2 preferred dispatch.
decision = await resolveExecutor({ ...baseDraft, preferredExecutorId: 'exec-1' }, {
  executors: [makeExecutor('exec-1'), makeExecutor('exec-2')],
  capabilitiesByDriver: caps,
})
assert.equal(decision.kind, 'dispatch')
assert.equal(decision.reason, 'preferred')
assert.equal(decision.executorId, 'exec-1')
// P2 missing.
decision = await resolveExecutor({ ...baseDraft, preferredExecutorId: 'exec-missing' }, {
  executors: [makeExecutor('exec-1')],
  capabilitiesByDriver: caps,
})
assert.equal(decision.kind, 'ask')
// P2 write + read-only hard rejection.
decision = await resolveExecutor({ ...baseDraft, preferredExecutorId: 'exec-ro' }, {
  executors: [makeExecutor('exec-ro', { sandboxMode: 'read-only' }), makeExecutor('exec-2')],
  capabilitiesByDriver: caps,
})
assert.equal(decision.kind, 'ask')
// P2 images without driver capability.
decision = await resolveExecutor({ ...baseDraft, driverId: 'dsh:noimg', preferredExecutorId: 'exec-noimg', attachments: [{ path: '/img.png', mime: 'image/png' }] }, {
  executors: [makeExecutor('exec-noimg', { driverId: 'dsh:noimg' })],
  capabilitiesByDriver: caps,
})
assert.equal(decision.kind, 'ask')
// P3 rule target.
decision = await resolveExecutor(baseDraft, {
  executors: [makeExecutor('exec-1'), makeExecutor('exec-2')],
  capabilitiesByDriver: caps,
  ruleTargetExecutorId: 'exec-2',
})
assert.equal(decision.kind, 'dispatch')
assert.equal(decision.reason, 'rule')
assert.equal(decision.executorId, 'exec-2')
// P4 empty pool -> create.
decision = await resolveExecutor(baseDraft, {
  executors: [makeExecutor('other-cwd', { cwd: '/tmp/other' })],
  capabilitiesByDriver: caps,
})
assert.equal(decision.kind, 'create')
assert.equal(decision.reason, 'empty_pool')
// P5 single candidate.
decision = await resolveExecutor(baseDraft, {
  executors: [makeExecutor('exec-1')],
  capabilitiesByDriver: caps,
})
assert.equal(decision.kind, 'dispatch')
assert.equal(decision.reason, 'only')
// P6 candidate pool >= 2 delegates to the judge.
let p6Calls = 0
decision = await resolveExecutor(baseDraft, {
  executors: [makeExecutor('exec-1'), makeExecutor('exec-2')],
  capabilitiesByDriver: caps,
}, {
  selectP6: async () => {
    p6Calls += 1
    return { kind: 'dispatch', executorId: 'exec-2' }
  },
})
assert.equal(p6Calls, 1)
assert.equal(decision.kind, 'dispatch')
assert.equal(decision.executorId, 'exec-2')
assert.equal(decision.reason, 'p6')
// Danger-full-access is isolated from automatic dispatch.
decision = await resolveExecutor(baseDraft, {
  executors: [makeExecutor('exec-danger', { sandboxMode: 'danger-full-access' }), makeExecutor('exec-normal')],
  capabilitiesByDriver: caps,
})
assert.equal(decision.kind, 'dispatch')
assert.equal(decision.executorId, 'exec-normal')
decision = await resolveExecutor(baseDraft, {
  executors: [makeExecutor('exec-danger', { sandboxMode: 'danger-full-access' })],
  capabilitiesByDriver: caps,
})
assert.equal(decision.kind, 'ask')
// Update / reopen reuse of the surviving previous executor.
const withAttempt = {
  ...baseDraft,
  attempts: [{
    attemptNo: 1,
    executorId: 'exec-1',
    trigger: 'ria',
    startedAt: 1,
    claimedAt: 2,
    claimedSeq: 2,
    outcome: 'failed',
    error: 'x',
    summary: null,
  }],
}
decision = await resolveExecutor(withAttempt, {
  executors: [makeExecutor('exec-1'), makeExecutor('exec-2')],
  capabilitiesByDriver: caps,
  mode: 'reopen',
})
assert.equal(decision.kind, 'dispatch')
assert.equal(decision.reason, 'reuse')
assert.equal(decision.executorId, 'exec-1')
// Reopen unique candidate with negTags goes to P6.
p6Calls = 0
decision = await resolveExecutor({ ...withAttempt, attempts: [{ ...withAttempt.attempts[0], executorId: 'dead-exec' }] }, {
  executors: [makeExecutor('exec-1', { negTags: ['review'] })],
  capabilitiesByDriver: caps,
  mode: 'reopen',
}, {
  selectP6: async () => {
    p6Calls += 1
    return { kind: 'dispatch', executorId: 'exec-1' }
  },
})
assert.equal(p6Calls, 1)
assert.equal(decision.kind, 'dispatch')
// Excluded only candidate means raw pool is non-empty but filtered pool is empty -> ask.
p6Calls = 0
decision = await resolveExecutor(baseDraft, {
  executors: [makeExecutor('exec-1')],
  capabilitiesByDriver: caps,
  excludedExecutorIds: ['exec-1'],
}, {
  selectP6: async () => {
    p6Calls += 1
    return { kind: 'create', driverId: 'dsh' }
  },
})
assert.equal(decision.kind, 'ask')
assert.equal(decision.code, 'need_user_confirm')
assert.equal(p6Calls, 0, 'rawPool > 0 && filtered === 0 must ask directly without invoking P6 create')

// Observe/unfollowed/archived sessions never enter automatic P4/P5/P6 dispatch pool (P4 creates a new dispatch session).
decision = await resolveExecutor(baseDraft, {
  executors: [
    makeExecutor('exec-obs', { mode: 'observe' }),
    makeExecutor('exec-unf', { mode: 'unfollowed' }),
    makeExecutor('exec-arc', { mode: 'dispatch', archived: true }),
  ],
  capabilitiesByDriver: caps,
})
assert.equal(decision.kind, 'create')
assert.equal(decision.reason, 'empty_pool')

// Explicit P2 preferredExecutorId STILL allows dispatching to an observe session.
decision = await resolveExecutor({ ...baseDraft, preferredExecutorId: 'exec-obs' }, {
  executors: [makeExecutor('exec-obs', { mode: 'observe' })],
  capabilitiesByDriver: caps,
})
assert.equal(decision.kind, 'dispatch')
assert.equal(decision.reason, 'preferred')
assert.equal(decision.executorId, 'exec-obs')

// Reopen falling back after a dead previous executor (P4 create with no other candidates).
decision = await resolveExecutor(withAttempt, {
  executors: [],
  capabilitiesByDriver: caps,
  mode: 'reopen',
})
assert.equal(decision.kind, 'create')

// Read-only ticket with concurrentPeers includes peer notice without write-only Git safety etiquette.
{
  const readPeerBrief = buildDispatchBrief({
    ticket: makeTicket({ accessMode: 'read' }),
    workspace,
    executorId: 'exec-1',
    cognitions: [],
    concurrentPeers: [peer],
  })
  assert.match(readPeerBrief, /同仓并发同伴/)
  assert.match(readPeerBrief, /T-peer/)
  assert.equal(readPeerBrief.includes('共享仓库 Git 安全礼仪'), false)
}

// tryAutoDispatch passes inspector=true & sandboxMode='read-only' to driver.create and computes hasProjectDispatchRules.
{
  const h = makeHarness()
  try {
    const createSpecs = []
    const origCreate = h.driver.create.bind(h.driver)
    h.driver.create = async spec => {
      createSpecs.push(spec)
      return origCreate(spec)
    }
    await h.runtime.createTicket({
      ticketId: 'T-insp-create',
      goal: 'onboard repo',
      driverId: 'dsh',
      workspaceCwd: '/tmp/w-insp',
      accessMode: 'read',
      inspector: true,
    })
    await h.runtime.drain()
    assert.equal(createSpecs.length, 1)
    assert.equal(createSpecs[0].inspector, true)
    assert.equal(createSpecs[0].sandboxMode, 'read-only')

    // dispatchSpec.preset is forwarded to driver.create and registry.listPresets exposes available presets.
    const presets = await h.registry.listPresets('dsh')
    assert.ok(presets.some(item => item.id === 'reviewer'))
    await h.runtime.createTicket({
      ticketId: 'T-preset-create',
      goal: 'review with preset',
      driverId: 'dsh',
      workspaceCwd: '/tmp/w-preset',
      accessMode: 'read',
      dispatchSpec: { preset: 'reviewer', model: { provider: 'sim', model: 'sim-model' } },
    })
    await h.runtime.drain()
    assert.equal(createSpecs.length, 2)
    assert.equal(createSpecs[1].preset, 'reviewer')

    const seeded = seedWorkspaceAndExecutor(h, { cwd: '/tmp/w-rule', workspaceId: 'ws-rule' })
    h.storage.commitCognitionBatch({
      cognitionEvents: [{
        cognitionId: 'C-rule-1',
        type: 'cognition.created',
        source: 'user',
        reason: 'routing rule',
        at: 1000,
        payload: { scope: 'project:ws-rule', kind: 'rule', status: 'active', important: false, title: 'Rule', body: 'Route reviews carefully' },
      }],
    })
    h.storage.commitTicketBatch({
      tickets: [{
        ticketId: 'T-rule-reopen',
        goal: 'retry after dead executor',
        driverId: 'dsh',
        workspaceCwd: '/tmp/w-rule',
        status: 'open',
        attempts: [{
          attemptNo: 1, executorId: 'gone-exec', dispatchMessageId: 'M-gone', trigger: 'ria',
          startedAt: 900, claimedAt: 900, claimedSeq: 1, endSeq: 2, finishedAt: 950,
          outcome: 'failed', error: 'old', summary: null,
        }],
        at: 1000,
      }],
    })
    h.judge.p6Results.push({ kind: 'dispatch', executorId: seeded.executorId })
    await h.runtime.dispatchTicket('T-rule-reopen')
    await h.runtime.drain()
    assert.equal(h.judge.p6Inputs.length, 1)
    assert.equal(h.judge.p6Inputs[0].hasProjectDispatchRules, true)
    assert.equal(h.storage.getTicket('T-rule-reopen').status, 'running')
  } finally {
    h.cleanup()
  }
}

console.log('brief-builder and resolveExecutor tests passed')
