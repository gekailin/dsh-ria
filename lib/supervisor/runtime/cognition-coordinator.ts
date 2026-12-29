import type { SupervisorStorage } from '../../storage/supervisor-storage.ts'
import type { Cognition, ExecutorTagUpdate } from '../../storage/types.ts'
import { reject, verifyResolvedPreconditions } from '../judge/gate-types.ts'
import type { GateRejectDetails, ResolvedCognitionPlan } from '../judge/gate-types.ts'

export interface CognitionApplySuccess {
  ok: true
  cognitions: Cognition[]
  tagUpdates: ExecutorTagUpdate[]
}

export type CognitionApplyResult = CognitionApplySuccess | GateRejectDetails

class CoordinatorReject extends Error {
  readonly details: GateRejectDetails
  constructor(details: GateRejectDetails) {
    super(details.reason)
    this.name = 'CoordinatorReject'
    this.details = details
  }
}

/** Applies one approved memory batch atomically with optimistic versions. */
export class CognitionCoordinator {
  private readonly storage: SupervisorStorage

  constructor(storage: SupervisorStorage) {
    this.storage = storage
  }

  apply(plan: ResolvedCognitionPlan): CognitionApplyResult {
    try {
      return this.storage.transaction(() => {
        const pre = verifyResolvedPreconditions(this.storage, plan)
        if (pre) throw new CoordinatorReject(pre)
        const committed = this.storage.commitCognitionBatch({
          cognitionEvents: plan.cognitionEvents,
          executorTagUpdates: plan.executorTagUpdates,
          expectedVersions: plan.expectedVersions,
        })
        return {
          ok: true as const,
          cognitions: committed.cognitions,
          tagUpdates: plan.executorTagUpdates.map(update => ({ ...update })),
        }
      })
    } catch (error) {
      if (error instanceof CoordinatorReject) return error.details
      return reject({
        code: 'need_user_confirm',
        reason: `记忆批次写入失败，整批未生效：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
}
