/**
 * Chat-turn-scoped context_assist quota.
 *
 * `inFlight` holds reservations taken before a steer is committed so concurrent
 * submits cannot double-book the same ticket; only `committed` counts as used
 * by gates and by the Chat turn snapshot.
 */
export class TurnContextAssistQuota {
  private readonly committed = new Set<string>()
  private readonly inFlight = new Set<string>()

  hasUsed(ticketId: string): boolean {
    return this.committed.has(ticketId) || this.inFlight.has(ticketId)
  }

  isCommitted(ticketId: string): boolean {
    return this.committed.has(ticketId)
  }

  snapshotUsed(): string[] {
    return [...this.committed].sort()
  }

  /** Reserve one assist for a ticket; fails when it is already used or reserved. */
  reserve(ticketId: string): boolean {
    if (this.hasUsed(ticketId)) return false
    this.inFlight.add(ticketId)
    return true
  }

  /** Move an in-flight reservation into the committed set after delivery succeeds. */
  commit(ticketId: string): boolean {
    if (!this.inFlight.delete(ticketId)) return false
    this.committed.add(ticketId)
    return true
  }

  /** Drop only an uncommitted reservation (delivery or gate failure). */
  release(ticketId: string): void {
    this.inFlight.delete(ticketId)
  }

  resetForNewTurn(): void {
    this.committed.clear()
    this.inFlight.clear()
  }
}