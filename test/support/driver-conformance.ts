import assert from 'node:assert/strict'
import type { ExecutorDriver, ExecutorEvent, TurnStopReason } from '../../lib/executor/types.ts'

export interface DriverConformanceContext {
  name: string
  cwd: string
  driver: ExecutorDriver
  /** Open a turn for the queued dispatch; no-op when the driver/host claims synchronously. */
  openTurn(executorId: string): void | Promise<void>
  endTurn(executorId: string, options?: { stopReason?: TurnStopReason; finalText?: string; error?: string }): void | Promise<void>
  /** Emit a background settlement that must carry no seq. */
  emitSeqlessBackground(executorId: string): void | Promise<void>
  /** Trigger an approval through the interaction bridge and normalize the allowed-once outcome. */
  triggerApproval(executorId: string, callId: string): Promise<boolean>
  captureDefaultModel(): unknown
  assertDefaultModelUnchanged(before: unknown): void
  cleanup(): void
}

function isPersistentSeq(event: ExecutorEvent): event is ExecutorEvent & { seq: number } {
  return 'seq' in event && typeof event.seq === 'number'
}

/**
 * Shared L4 transport contract for any ExecutorDriver implementation. The suite
 * uses only the ExecutorDriver interface plus factory hooks for host-side
 * controls that are not part of the driver contract (claiming input, ending a
 * turn, out-of-band events, interactions and global-default-model assertions).
 */
export async function runDriverConformanceSuite(createContext: () => Promise<DriverConformanceContext>): Promise<void> {
  const ctx = await createContext()
  try {
    const { driver, name } = ctx
    const events: ExecutorEvent[] = []
    const unsubscribe = driver.subscribe(event => events.push(event))
    try {
      const created = await driver.create({
        cwd: ctx.cwd,
        title: `${name} Session`,
        sandboxMode: 'workspace-write',
      })
      const executorId = created.executorId
      const listed = await driver.listSessions()
      assert.ok(listed.some(session => session.executorId === executorId), `${name}: created session must be listed`)

      // 1. dispatch commits the exact messageId and ria_dispatch origin.
      const dispatch = await driver.dispatch(executorId, { messageId: 'conf-dispatch', text: 'hello from dispatch' })
      assert.equal(dispatch.messageId, 'conf-dispatch', `${name}: dispatch messageId`)
      await ctx.openTurn(executorId)
      const dispatched = events.find(event => event.type === 'input_committed' && event.messageId === 'conf-dispatch')
      assert.ok(dispatched, `${name}: dispatch must commit input_committed`)
      assert.equal(dispatched.origin, 'ria_dispatch', `${name}: dispatch origin`)
      assert.equal(dispatched.text, 'hello from dispatch', `${name}: dispatch text`)
      await ctx.endTurn(executorId, { finalText: 'dispatch done' })

      // 2. forward preserves requestId and ria_forward origin.
      const forward = await driver.forward(executorId, 'raw forward body', { requestId: 'conf-forward' })
      assert.equal(forward.messageId, 'conf-forward', `${name}: forward messageId`)
      await ctx.openTurn(executorId)
      const forwarded = events.find(event => event.type === 'input_committed' && event.messageId === 'conf-forward')
      assert.ok(forwarded, `${name}: forward must commit input_committed`)
      assert.equal(forwarded.origin, 'ria_forward', `${name}: forward origin`)
      await ctx.endTurn(executorId, { finalText: 'forward done' })

      // 3. normal steer preserves messageId and ria_steer origin.
      const steered = await driver.steer(executorId, 'steer body', { messageId: 'conf-steer' })
      assert.equal(steered.delivered, true, `${name}: normal steer must deliver`)
      await ctx.openTurn(executorId)
      const steerEvent = events.find(event => event.type === 'input_committed' && event.messageId === 'conf-steer')
      assert.ok(steerEvent, `${name}: steer must commit input_committed`)
      assert.equal(steerEvent.origin, 'ria_steer', `${name}: steer origin`)
      await ctx.endTurn(executorId, { finalText: 'steer done' })

      // 4. replaySince only returns persisted seq > afterSeq, never fabricated seq.
      const allReplayed = await driver.replaySince(executorId, 0)
      const persisted = allReplayed.filter(isPersistentSeq)
      assert.ok(persisted.length > 0, `${name}: replaySince must return persisted events`)
      assert.ok(persisted.every(event => event.seq > 0), `${name}: replaySince seq must be positive`)
      const afterSeq = persisted[0].seq
      const replayedAfter = await driver.replaySince(executorId, afterSeq)
      for (const event of replayedAfter) {
        if (isPersistentSeq(event)) assert.ok(event.seq > afterSeq, `${name}: replaySince returned seq <= afterSeq`)
      }

      // 5. out-of-band background settlement omits seq.
      const eventCountBeforeBackground = events.length
      await ctx.emitSeqlessBackground(executorId)
      const background = events.slice(eventCountBeforeBackground).find(event => event.type === 'background_settled')
      assert.ok(background, `${name}: background settlement event missing`)
      assert.equal('seq' in background, false, `${name}: background_settled must not carry seq`)

      // 6. ifBusyOnly never wakes idle input; absorbs into an open turn; abnormal turn end cleans it without fabricating discard.
      const idleAssist = await driver.steer(executorId, 'assist while idle', { messageId: 'conf-idle-assist', ifBusyOnly: true })
      assert.equal(idleAssist.delivered, false, `${name}: ifBusyOnly must not wake idle input`)
      await driver.dispatch(executorId, { messageId: 'conf-busy-input', text: 'keep open' })
      await ctx.openTurn(executorId)
      const busyAssist = await driver.steer(executorId, 'assist while busy', { messageId: 'conf-busy-assist', ifBusyOnly: true })
      assert.equal(busyAssist.delivered, true, `${name}: ifBusyOnly must absorb into an open turn`)
      const pendingBusy = await driver.probe(executorId)
      assert.ok(pendingBusy.pendingInputIds?.includes('conf-busy-assist'), `${name}: injected assist must be pending`)
      await ctx.endTurn(executorId, { stopReason: 'aborted', finalText: 'aborted' })
      const pendingAborted = await driver.probe(executorId)
      assert.equal(pendingAborted.pendingInputIds?.includes('conf-busy-assist') ?? false, false, `${name}: abnormal turn end must clean injected assist`)
      assert.equal(events.some(event => event.type === 'input_discarded' && event.messageId === 'conf-busy-assist'), false, `${name}: cleanup must not fabricate input_discarded`)

      // 7. cancel removes only requested pending ids and keepInbox preserves unrelated queued input.
      await driver.dispatch(executorId, { messageId: 'conf-keep-open', text: 'open turn' })
      await ctx.openTurn(executorId)
      await driver.dispatch(executorId, { messageId: 'conf-cancel-target', text: 'to cancel' })
      const cancelled = await driver.cancel(executorId, { removeMessageIds: ['conf-cancel-target'], abortTurn: true })
      assert.ok(cancelled.removedMessageIds.includes('conf-cancel-target'), `${name}: cancel must report removed message id`)
      const pendingAfterCancel = await driver.probe(executorId)
      assert.equal(pendingAfterCancel.pendingInputIds?.includes('conf-cancel-target') ?? false, false, `${name}: canceled message must leave pending input`)
      await driver.dispatch(executorId, { messageId: 'conf-keep-open-2', text: 'open turn 2' })
      await ctx.openTurn(executorId)
      await driver.dispatch(executorId, { messageId: 'conf-keep-queued', text: 'must stay queued' })
      const cancelledKeep = await driver.cancel(executorId, { abortTurn: true })
      assert.equal(cancelledKeep.signalSent, true, `${name}: cancel without target must still signal`)
      const pendingAfterKeep = await driver.probe(executorId)
      assert.ok(pendingAfterKeep.pendingInputIds?.includes('conf-keep-queued'), `${name}: cancel keepInbox must preserve unrelated queued input`)

      // 8. updateSession never overwrites the global default model.
      const defaultBefore = ctx.captureDefaultModel()
      const modelCatalog = await driver.listModels?.() ?? []
      const firstModel = modelCatalog[0]
      const model = firstModel ? { provider: firstModel.provider, model: firstModel.model } : { provider: 'sim', model: 'sim-model' }
      assert.ok(driver.updateSession, `${name}: updateSession must be available`)
      await driver.updateSession(executorId, { title: `${name} Renamed`, model })
      ctx.assertDefaultModelUnchanged(defaultBefore)
      const afterUpdate = (await driver.listSessions()).find(session => session.executorId === executorId)
      assert.ok(afterUpdate, `${name}: updated session must be listed`)
      assert.equal(afterUpdate.title, `${name} Renamed`, `${name}: updateSession title`)
      assert.equal(afterUpdate.model?.model, model.model, `${name}: updateSession model`)

      // 9. Interaction bridge receives managed approvals once and returns the allow-once outcome.
      await driver.dispatch(executorId, { messageId: 'conf-bridge-input', text: 'ask for approval' })
      await ctx.openTurn(executorId)
      const interactions = []
      const unsetBridge = driver.setInteractionBridge({
        isManaged: id => id === executorId,
        onInteraction: async request => { interactions.push(request); return { kind: 'allow_once' } },
      })
      try {
        const approved = await ctx.triggerApproval(executorId, 'conf-approval-call')
        assert.equal(approved, true, `${name}: approval bridge must produce allow_once`)
        assert.ok(interactions.length >= 1, `${name}: approval bridge was not called`)
        assert.equal(interactions[0].kind, 'approval', `${name}: bridge interaction kind`)
      } finally {
        unsetBridge()
      }
      await ctx.endTurn(executorId, { finalText: 'bridge done' })
    } finally {
      unsubscribe()
    }
  } finally {
    ctx.cleanup()
  }
}
