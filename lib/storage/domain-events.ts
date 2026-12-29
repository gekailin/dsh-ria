import type { Ticket } from './types.ts'

export type CommittedDomainEvent =
  | { type: 'ticket.settled'; ticket: Ticket; reason?: string }
  | { type: 'follow.cancelled'; ticket: Ticket }
