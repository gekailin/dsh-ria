import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LockManager,
  LockOrderError,
  RiaInvariantError,
  TaskTracker,
  applyTicketEvent,
  autoRetryCount,
  blockerOwner,
  canReopen,
  currentAttempt,
  deliveredRefKeys,
  driverKindOf,
  executorIsEligibleForDispatch,
  isClaimed,
  isLocalDriver,
  isThenable,
  needsReview,
  normalizeCwd,
  pendingSteerMessageIds,
  runningPhase,
  truncateUtf8,
  unclaimedDispatchMessageId,
  validateCognitionInvariants,
  validatePlanItem,
  validateTicketInvariants,
  workspaceProfileStatus,
} from '../../dist/index.js'

function makeAttempt(attemptNo, trigger, extra = {}) {
  return {
    attemptNo,
    executorId: 'exec-1',
    dispatchMessageId: `M-${attemptNo}`,
    trigger,
    startedAt: attemptNo * 10,
    claimedAt: attemptNo * 10 + 1,
    claimedSeq: attemptNo * 10 + 2,
    endSeq: null,
    finishedAt: null,
    outcome: 'running',
    error: null,
    summary: null,
    ...extra,
  }
}

function makeTicket(overrides = {}) {
  return {
    ticketId: 'T-1',
    topicId: 'topic-1',
    goal: 'test',
    acceptance: null,
    attachments: [],
    status: 'open',
    version: 1,
    origin: 'ria',
    driverId: 'dsh',
    workspaceCwd: '/tmp/w',
    accessMode: 'read',
    inspector: false,
    inspectorCleanedAt: null,
    dispatchSpec: null,
    planId: null,
    planNotes: null,
    follows: [],
    followAppliedAt: null,
    preferredExecutorId: null,
    executorId: null,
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
    attempts: [],
    ...overrides,
  }
}

function makeWorkspace(overrides = {}) {
  return {
    workspaceId: 'w1',
    name: 'W',
    driverId: 'dsh',
    cwd: '/tmp/w',
    kind: 'project',
    activeProfileTicketId: null,
    onboardedAt: null,
    onboardedHead: null,
    overview: null,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  }
}

const locks = new LockManager()
const order = []
await locks.withPlanLock('p1', async () => {
  order.push('plan')
  await locks.withTicketLock('t1', async () => {
    order.push('ticket')
    await locks.withExecutorLock('e1', async () => {
      order.push('executor')
    })
  })
})
assert.deepEqual(order, ['plan', 'ticket', 'executor'])
await assert.rejects(
  locks.withExecutorLock('e1', () => locks.withTicketLock('t1', () => 1)),
  error => error instanceof LockOrderError && /lock order violation/.test(error.message),
)
await assert.rejects(
  locks.withTicketLock('t1', () => locks.withPlanLock('p1', () => 1)),
  /lock order violation/,
)
await assert.rejects(
  locks.withTicketLock('t1', () => locks.withTicketLock('t2', () => 1)),
  /lock order violation/,
)
await assert.rejects(
  locks.withExecutorLock('e1', () => locks.withExecutorLock('e2', () => 1)),
  /lock order violation/,
)
// Same-level locks in different chains serialize without violating the order.
const sequence = []
await Promise.all([
  locks.withExecutorLock('same', async () => { sequence.push('a-start'); await Promise.resolve(); sequence.push('a-end') }),
  locks.withExecutorLock('same', async () => { sequence.push('b-start'); sequence.push('b-end') }),
])
assert.deepEqual(sequence, ['a-start', 'a-end', 'b-start', 'b-end'])

assert.equal(blockerOwner(null), null)
for (const code of ['user_paused', 'need_clarification', 'choose_executor', 'executor_interrupted', 'concurrent_write_conflict', 'turn_aborted', 'verdict_unavailable']) {
  assert.equal(blockerOwner(code), 'user')
}
assert.equal(blockerOwner('environment_lost'), 'environment')

assert.equal(workspaceProfileStatus(makeWorkspace()), 'unprofiled')
assert.equal(workspaceProfileStatus(makeWorkspace({ onboardedAt: 5 })), 'ready')
assert.equal(workspaceProfileStatus(makeWorkspace({ onboardedAt: 5, activeProfileTicketId: 'T-1' })), 'profiling')

assert.equal(driverKindOf('dsh'), 'dsh')
assert.equal(driverKindOf('dsh:remote'), 'dsh')
assert.equal(driverKindOf('acp:local'), 'acp')
assert.equal(isLocalDriver('dsh'), true)
assert.equal(isLocalDriver('dsh:remote'), false)
assert.equal(isLocalDriver('acp:local'), false)

const fsRoot = mkdtempSync(join(tmpdir(), 'dsh-ria-rules-'))
try {
  const real = join(fsRoot, 'real-dir')
  const link = join(fsRoot, 'link-dir')
  mkdirSync(real)
  symlinkSync(real, link)
  assert.equal(normalizeCwd('dsh', link), realpathSync(real))
  assert.notEqual(normalizeCwd('dsh:remote', link), realpathSync(real))
  assert.equal(normalizeCwd('dsh:remote', link), link)
  assert.equal(normalizeCwd('acp:box', '/a/./b//c/../d/'), '/a/b/d')
  assert.equal(normalizeCwd('acp:box', 'a/./b/../c'), 'a/c')
  assert.equal(normalizeCwd('acp:box', '/'), '/')
} finally {
  rmSync(fsRoot, { recursive: true, force: true })
}

const runningAttempt = makeAttempt(1, 'ria')
const running = makeTicket({ status: 'running', executorId: 'exec-1', attempts: [runningAttempt], pendingMessageIds: ['M-1'] })
assert.equal(currentAttempt(running)?.attemptNo, 1)
assert.equal(isClaimed(running), true)
assert.equal(currentAttempt(makeTicket()), null)
assert.equal(isClaimed(makeTicket({ status: 'running', executorId: 'exec-1', attempts: [makeAttempt(1, 'ria', { claimedSeq: null, claimedAt: null })] })), false)

const retries = makeTicket({
  status: 'running',
  executorId: 'exec-1',
  attempts: [makeAttempt(1, 'ria'), makeAttempt(2, 'auto_retry'), makeAttempt(3, 'auto_retry')],
})
assert.equal(autoRetryCount(retries), 2)
assert.equal(autoRetryCount(makeTicket({ status: 'running', executorId: 'exec-1', attempts: [makeAttempt(1, 'auto_retry'), makeAttempt(2, 'reopen')] })), 0)

const refsTicket = makeTicket({
  status: 'running',
  executorId: 'exec-1',
  attempts: [
    makeAttempt(1, 'ria', { deliveredRefKeys: ['C-01@1'] }),
    makeAttempt(2, 'reference_delivery', { deliveredRefKeys: ['C-02@2'] }),
    makeAttempt(3, 'auto_retry', { deliveredRefKeys: ['C-01@1', 'C-03@1'] }),
  ],
})
assert.deepEqual([...deliveredRefKeys(refsTicket)].sort(), ['C-01@1', 'C-02@2', 'C-03@1'])
const reopenedRefs = makeTicket({
  status: 'running',
  executorId: 'exec-1',
  attempts: [makeAttempt(1, 'reference_delivery', { deliveredRefKeys: ['C-02@2'] }), makeAttempt(2, 'reopen')],
})
assert.deepEqual([...deliveredRefKeys(reopenedRefs)], [])

const done = makeTicket({ status: 'done', resolution: { outcome: 'done' }, finishedAt: 5 })
assert.equal(needsReview(done), true)
assert.equal(needsReview({ ...done, reviewedAt: 6, reviewedBy: 'user' }), false)
assert.equal(needsReview({ ...done, status: 'cancelled' }), false)
const appliedFollower = makeTicket({ ticketId: 'T-2', follows: ['T-1'], followAppliedAt: 9 })
assert.equal(needsReview(done, [appliedFollower]), false)
const pendingFollower = makeTicket({ ticketId: 'T-3', follows: ['T-1'], followAppliedAt: null })
assert.equal(needsReview(done, [pendingFollower]), true)
assert.equal(canReopen(makeTicket({ status: 'failed', resolution: { outcome: 'failed' }, finishedAt: 5 }), false), true)
assert.equal(canReopen(makeTicket({ status: 'cancelled', resolution: { outcome: 'cancelled' }, finishedAt: 5 }), true), false)
assert.equal(canReopen(done, false), false)

const validOpen = makeTicket()
validateTicketInvariants(validOpen)
validateTicketInvariants(running)
validateTicketInvariants(makeTicket({ status: 'blocked', blockerCode: 'need_clarification', blockerMessage: 'need info' }))
validateTicketInvariants(done)

const invalidTickets = [
  { ...validOpen, blockerCode: 'user_paused' },
  { ...validOpen, planId: 'plan-1' },
  { ...validOpen, follows: ['T-1'] },
  { ...validOpen, backgroundWorkIds: ['bg-1'] },
  { ...validOpen, pendingMessageIds: ['M-1'] },
  { ...makeTicket({ status: 'blocked', blockerCode: 'need_clarification' }), executorId: 'exec-1' },
  { ...done, finishedAt: null },
  { ...done, resolution: null },
]
for (const invalid of invalidTickets) assert.throws(() => validateTicketInvariants(invalid), RiaInvariantError)

const basePlan = { planId: 'plan-1', status: 'active', notes: 'notes', statusReason: null, trigger: null, createdAt: 1, updatedAt: 2 }
validatePlanItem(basePlan)
assert.throws(() => validatePlanItem({ ...basePlan, notes: '  ' }), RiaInvariantError)
assert.throws(() => validatePlanItem({ ...basePlan, status: 'pending', trigger: { kind: 'on_boot', armedBootId: 'b', firedAt: null } }), RiaInvariantError)
assert.throws(() => validatePlanItem({ ...basePlan, statusReason: 'paused reason' }), RiaInvariantError)
assert.throws(() => validatePlanItem({ ...basePlan, trigger: { kind: 'on_tickets', ticketIds: [], mode: 'all', match: 'done', condition: null, firedAt: null } }), RiaInvariantError)
assert.throws(() => validatePlanItem({ ...basePlan, trigger: { kind: 'on_tickets', ticketIds: ['T-missing'], mode: 'all', match: 'done', condition: null, firedAt: null } }, new Set(['T-1'])), /unknown ticket/)
const validTrigger = { kind: 'on_tickets', ticketIds: ['T-1'], mode: 'all', match: 'done', condition: null, firedAt: null }
validatePlanItem({ ...basePlan, trigger: validTrigger }, new Set(['T-1']))

const validCognition = {
  cognitionId: 'C-01',
  version: 1,
  scope: 'global',
  kind: 'fact',
  source: 'inspector_audit',
  status: 'active',
  important: false,
  title: 'Title',
  body: 'Body',
  replacedBy: null,
  createdAt: 1,
  updatedAt: 2,
}
validateCognitionInvariants(validCognition)
assert.throws(() => validateCognitionInvariants({ ...validCognition, scope: 'project:team-a', important: true }, {
  seq: 1, cognitionId: 'C-01', version: 1, type: 'cognition.created', source: 'inspector_audit', reason: 'x', at: 1,
  payload: { scope: 'project:team-a', kind: 'fact', status: 'active', title: 't', body: 'b' },
}), RiaInvariantError)
assert.throws(() => validateCognitionInvariants({ ...validCognition, scope: 'invalid-scope' }), RiaInvariantError)

// runningPhase exhaustive coverage across all 5 internal phases + non-running null.
assert.equal(runningPhase(validOpen, false), null)
assert.equal(runningPhase(done, false), null)
assert.equal(runningPhase(makeTicket({
  status: 'running',
  executorId: 'exec-1',
  attempts: [makeAttempt(1, 'ria', { claimedSeq: null })],
  pendingMessageIds: ['M-1'],
}), false), 'unclaimed')
const claimedRunning = makeTicket({
  status: 'running',
  executorId: 'exec-1',
  attempts: [makeAttempt(1, 'ria', { claimedSeq: 3 })],
})
assert.equal(runningPhase(claimedRunning, false), 'executing')
assert.equal(runningPhase({ ...claimedRunning, pendingMessageIds: ['S-1'] }, false), 'steering')
assert.equal(runningPhase({ ...claimedRunning, backgroundWorkIds: ['bg-1'] }, false), 'waiting_background')
// Steering takes precedence over waiting_background so pending steer is never skipped at turn_end.
assert.equal(runningPhase({ ...claimedRunning, backgroundWorkIds: ['bg-1'], pendingMessageIds: ['S-1'] }, false), 'steering')
assert.equal(runningPhase({ ...claimedRunning, backgroundWorkIds: ['bg-1'] }, true), 'verdict')

// Orthogonal projections: the initial dispatch message is not a steer, even before it is claimed.
const unclaimedWithSteer = makeTicket({
  status: 'running',
  executorId: 'exec-1',
  attempts: [makeAttempt(1, 'ria', { claimedSeq: null })],
  pendingMessageIds: ['M-1', 'S-1'],
})
assert.equal(unclaimedDispatchMessageId(unclaimedWithSteer), 'M-1')
assert.deepEqual(pendingSteerMessageIds(unclaimedWithSteer), ['S-1'])
assert.equal(unclaimedDispatchMessageId(claimedRunning), null)
assert.deepEqual(pendingSteerMessageIds({ ...claimedRunning, pendingMessageIds: ['S-1'] }), ['S-1'])
assert.deepEqual(pendingSteerMessageIds({ ...unclaimedWithSteer, pendingMessageIds: ['M-1'] }), [])
assert.equal(unclaimedDispatchMessageId(validOpen), null)
assert.deepEqual(pendingSteerMessageIds(validOpen), [])

// autoRetryCount penetrates reference_delivery so mid-turn reference delivery does not reset retry budget.
const retryAcrossRef = makeTicket({
  status: 'running',
  executorId: 'exec-1',
  attempts: [
    makeAttempt(1, 'ria', { outcome: 'transient_error' }),
    makeAttempt(2, 'auto_retry', { outcome: 'reference_requested' }),
    makeAttempt(3, 'reference_delivery', { outcome: 'running' }),
  ],
})
assert.equal(autoRetryCount(retryAcrossRef), 1)

// Edge helpers: truncateUtf8(NaN), isThenable, executorIsEligibleForDispatch.
assert.equal(truncateUtf8('hello', Number.NaN), '')
assert.equal(isThenable({ then: 123 }), false)
assert.equal(isThenable({ then: () => {} }), true)
assert.equal(executorIsEligibleForDispatch({
  executorId: 'e1', driverId: 'dsh', title: 'e1', cwd: '/tmp', mode: 'observe', sandboxMode: 'workspace-write',
  permissionPreset: null, createdBy: 'user', posTags: [], negTags: [], tags: [], profiledAt: null,
  lastObservedSeq: 0, model: null, archived: false, createdAt: 1, updatedAt: 1,
}), false)

// TaskTracker must not emit UnhandledPromiseRejection when a tracked task rejects.
{
  const tracker = new TaskTracker()
  let unhandled = false
  const listener = () => { unhandled = true }
  process.once('unhandledRejection', listener)
  try {
    const p = Promise.reject(new Error('expected background rejection'))
    tracker.track(p)
    p.catch(() => {})
    await tracker.drain()
    await Promise.resolve()
    assert.equal(unhandled, false)
    assert.equal(tracker.size, 0)
  } finally {
    process.removeListener('unhandledRejection', listener)
  }
}

// TaskTracker surfaces rejections through a bounded recent-error ring and the onError observer.
{
  const seen = []
  let observerThrows = false
  const tracker = new TaskTracker({
    maxRecentErrors: 2,
    onError: error => {
      seen.push(error)
      if (observerThrows) throw new Error('observer failure')
    },
  })
  tracker.track(Promise.reject(new Error('failure-1')))
  tracker.track(Promise.resolve('ok'))
  tracker.track(Promise.reject(new Error('failure-2')))
  tracker.track(Promise.reject(new Error('failure-3')))
  observerThrows = true
  tracker.track(Promise.reject(new Error('failure-4')))
  await tracker.drain()
  await Promise.resolve()
  assert.equal(tracker.size, 0)
  assert.equal(seen.length, 4)
  assert.deepEqual(tracker.recentErrors().map(error => error.message), ['failure-3', 'failure-4'])
}

// Reducer guards: immediate claim omits pendingMessageIds, ticket.claimed requires numeric claimedSeq,
// ticket.reopened clears inspectorCleanedAt, validateTicketInvariants catches stale running attempt & bad blockerCode.
{
  const baseOpen = makeTicket({ status: 'open', version: 1 })
  const immediate = applyTicketEvent(baseOpen, {
    seq: 2, ticketId: 'T-1', version: 2, type: 'ticket.dispatched', actor: 'test', at: 10,
    payload: { executorId: 'exec-1', dispatchMessageId: 'M-imm', claimedAt: 10, claimedSeq: 7 },
  })
  assert.deepEqual(immediate.pendingMessageIds, [], 'claimedSeq != null with omitted pendingMessageIds must default to []')

  const unclaimedRun = applyTicketEvent(baseOpen, {
    seq: 2, ticketId: 'T-1', version: 2, type: 'ticket.dispatched', actor: 'test', at: 10,
    payload: { executorId: 'exec-1', dispatchMessageId: 'M-u' },
  })
  assert.throws(() => applyTicketEvent(unclaimedRun, {
    seq: 3, ticketId: 'T-1', version: 3, type: 'ticket.claimed', actor: 'test', at: 11,
    payload: { messageId: 'M-u' },
  }), /numeric claimedSeq/)

  const cleanedInsp = makeTicket({
    status: 'failed', inspector: true, inspectorCleanedAt: 50,
    resolution: { outcome: 'failed', reason: 'err' }, finishedAt: 40, version: 3,
    attempts: [makeAttempt(1, 'ria', { outcome: 'failed', finishedAt: 40 })],
  })
  const reopenedInsp = applyTicketEvent(cleanedInsp, {
    seq: 4, ticketId: 'T-1', version: 4, type: 'ticket.reopened', actor: 'test', at: 60, payload: {},
  })
  assert.equal(reopenedInsp.inspectorCleanedAt, null)

  assert.throws(() => validateTicketInvariants(makeTicket({
    status: 'blocked', blockerCode: 'bogus_code', blockerMessage: 'x',
  })), RiaInvariantError)
  assert.throws(() => validateTicketInvariants(makeTicket({
    status: 'done', resolution: { outcome: 'failed' }, finishedAt: 10,
  })), RiaInvariantError)
  assert.throws(() => validateTicketInvariants(makeTicket({
    status: 'done', resolution: { outcome: 'done' }, finishedAt: 10,
    attempts: [makeAttempt(1, 'ria', { outcome: 'running' })],
  })), RiaInvariantError)
}

console.log('lock, rule and invariant tests passed')
