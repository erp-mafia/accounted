/**
 * Who books a payment nobody confirmed: the system, under the rule's own
 * label, so the verifikat says Accounted booked it. Inside a request made
 * with a key (an API key, an MCP connection, a service account) the key stays
 * the actor, so its unattended ceiling still caps the booking and the record
 * names it.
 *
 * Shared by the customer side (customer-payment-auto-book.ts) and the
 * supplier side (supplier-payment-auto-book.ts).
 */
import { getActor, type CommitActor } from '@/lib/bookkeeping/actor-context'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'

/** The credentials whose own ceiling and record a booking keeps. */
const KEY_ACTORS: ReadonlySet<CommitActor['type']> = new Set(['api_key', 'mcp_oauth', 'service_account'])

/** Run `fn` as the system actor labelled `label`, unless a key is the actor: then its ceiling and record stand. */
export function asUnattendedBooker<T>(userId: string, label: string, fn: () => Promise<T>): Promise<T> {
  const outer = getActor()
  if (outer && KEY_ACTORS.has(outer.type)) return fn()
  return runWithActor({ type: 'system', label, userId }, fn)
}
