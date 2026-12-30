/**
 * The attest page of the app (/att-attestera): the supplier invoices that wait
 * for the signed-in person's attest now, answered from one list. The page an
 * attester has (lib/auth/attester-role.ts), and open to anyone else for their
 * own.
 *
 * Built on the batched attest mail's page (attest-batch-route.ts): the same
 * rows, and the same answers through the attest service. What differs is who
 * asks and about what. The person is the signed-in one, and the invoices are
 * those that wait for them this moment (attest-due.ts), not a list a mail
 * froze. Nothing outside it is shown, decided or opened here: an attester's
 * role reads no table, so every read is the service role's, and the queue is
 * the whole of what they may see.
 *
 * A rejected invoice waits for a new round, so it stays in the list with its
 * rejection told. An answer says which rejection the person had seen, and
 * one given to a round that has ended since is not recorded.
 *
 * Server-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { ATTEST_BATCH_MAX_INVOICES } from './attest-batches'
import {
  decideAttestInvoices,
  describeAttestInvoices,
  openInvoiceIds,
  type AttestBatchDecision,
  type AttestBatchDecisionResult,
  type AttestBatchInvoiceView,
  type AttestBatchRouteContext,
} from './attest-batch-route'
import { loadSupplierInvoiceAttestsDue } from './attest-due'

/** At most this many are listed at a time; the next take their place as these are answered. */
export const ATTEST_QUEUE_PAGE = ATTEST_BATCH_MAX_INVOICES

export interface AttestQueuePageData {
  /** The company's attest policy names the person. False: nothing can come here until an owner or admin chooses them. */
  attests: boolean
  /** How many wait in all; `invoices` holds the first of them. */
  waiting: number
  /** Soonest due first. */
  invoices: AttestBatchInvoiceView[]
}

export interface AttestQueueDecision extends AttestBatchDecision {
  /** The rejection the person was shown on the invoice (`rejection.at`), null when there was none. */
  seen_rejection_at: string | null
}

/** Older than any decision: no rejection was shown, so any there is came after. */
const BEFORE_ANY = '1970-01-01T00:00:00.000Z'

/** What waits for this person's attest in the company now. Throws when it could not be read. */
export async function describeAttestQueue(service: SupabaseClient, companyId: string, userId: string): Promise<AttestQueuePageData> {
  const { attests, due } = await loadSupplierInvoiceAttestsDue(service, companyId, userId)
  if (due.length === 0) return { attests, waiting: 0, invoices: [] }
  const ids = due.slice(0, ATTEST_QUEUE_PAGE).map((d) => d.supplier_invoice_id)
  const { invoices } = await describeAttestInvoices(service, { companyId, attesterId: userId, ids, mailedAt: null })
  // Decided by someone else between the two reads: no longer waiting.
  const open = invoices.filter((i) => i.state === 'open')
  return { attests, waiting: due.length - (ids.length - open.length), invoices: open }
}

/** Does this invoice wait for the person's attest now? What its document route asks. */
export async function invoiceAwaitsAttestOf(service: SupabaseClient, companyId: string, userId: string, invoiceId: string): Promise<boolean> {
  const { due } = await loadSupplierInvoiceAttestsDue(service, companyId, userId, { invoiceId })
  return due.some((d) => d.supplier_invoice_id === invoiceId)
}

/**
 * Record the person's answers as `op.userId` (source 'app'), and say what
 * waits after them. An invoice that does not wait for the person answers
 * NOT_FOUND, whatever it is.
 */
export async function decideAttestQueue(
  ctx: Pick<AttestBatchRouteContext, 'service' | 'op' | 'log'>,
  decisions: readonly AttestQueueDecision[],
): Promise<{ results: AttestBatchDecisionResult[]; page: AttestQueuePageData }> {
  const { service, op } = ctx
  const asked = new Set(decisions.map((d) => d.invoice_id))
  const { due } = await loadSupplierInvoiceAttestsDue(service, op.companyId, op.userId)
  const ids = due.map((d) => d.supplier_invoice_id).filter((id) => asked.has(id))
  const before =
    ids.length === 0 ? [] : (await describeAttestInvoices(service, { companyId: op.companyId, attesterId: op.userId, ids, mailedAt: null })).invoices
  const results = await decideAttestInvoices(ctx, decisions, {
    source: 'app',
    listed: new Set(ids),
    open: openInvoiceIds(before),
    shownAt: (decision) => decision.seen_rejection_at ?? BEFORE_ANY,
  })
  return { results, page: await describeAttestQueue(service, op.companyId, op.userId) }
}
