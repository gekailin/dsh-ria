import type { GateRejectDetails } from '../judge/gate-types.ts'

/** Internal control-flow rejection carrying the user-facing gate rejection details. */
export class CoordinatorReject extends Error {
  readonly details: GateRejectDetails

  constructor(details: GateRejectDetails) {
    super(details.reason)
    this.name = 'CoordinatorReject'
    this.details = details
  }
}