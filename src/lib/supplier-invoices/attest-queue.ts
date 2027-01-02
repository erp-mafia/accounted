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
 * A rejected invoice waits on whoever corrects it and is not here until it is
 * sent for attest again; it then tells of the rejection. An answer says which
 * rejection the person had seen, and one given to a round that has ended
 * since is not recorded.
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
import { loadSupplierInvoiceAttestsDue, type AttestsDueOptions } from './attest-due'
import type { SupplierPaymentProofRules } from './payment-facts'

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

/** The invoices to attest, soonest due first: one the person is to correct after a rejection is not theirs to answer here. */
async function toAttest(service: SupabaseClient, companyId: string, userId: string, options?: AttestsDueOptions): Promise<{ attests: boolean; ids: string[] }> {
  const { attests, due } = await loadSupplierInvoiceAttestsDue(service, companyId, userId, options)
  return { attests, ids: due.filter((d) => !d.rejected).map((d) => d.supplier_invoice_id) }
}

/**
 * What waits for this person's attest in the company now. Throws when it
 * could not be read. `rules` are the bank matcher's, for a payment that seems
 * made (SUPPLIER_PAYMENT_PROOF_RULES).
 */
export async function describeAttestQueue(
  service: SupabaseClient,
  companyId: string,
  userId: string,
  rules: SupplierPaymentProofRules | null = null,
): Promise<AttestQueuePageData> {
  const { attests, ids: waiting } = await toAttest(service, companyId, userId)
  if (waiting.length === 0) return { attests, waiting: 0, invoices: [] }
  const ids = waiting.slice(0, ATTEST_QUEUE_PAGE)
  const { invoices } = await describeAttestInvoices(service, { companyId, attesterId: userId, ids, mailedAt: null, rules })
  // Decided by someone else between the two reads: no longer waiting.
  const open = invoices.filter((i) => i.state === 'open')
  return { attests, waiting: waiting.length - (ids.length - open.length), invoices: open }
}

/** Does this invoice wait for the person's attest now? What its document route asks. */
export async function invoiceAwaitsAttestOf(service: SupabaseClient, companyId: string, userId: string, invoiceId: string): Promise<boolean> {
  return (await toAttest(service, companyId, userId, { invoiceIds: [invoiceId] })).ids.includes(invoiceId)
}

/**
 * Record the person's answers as `op.userId` (source 'app'), and say what
 * waits after them. An invoice that does not wait for the person answers
 * NOT_FOUND, whatever it is.
 */
export async function decideAttestQueue(
  ctx: Pick<AttestBatchRouteContext, 'service' | 'op' | 'log'>,
  decisions: readonly AttestQueueDecision[],
  rules: SupplierPaymentProofRules | null = null,
): Promise<{ results: AttestBatchDecisionResult[]; page: AttestQueuePageData }> {
  const { service, op } = ctx
  const { ids } = await toAttest(service, op.companyId, op.userId, { invoiceIds: decisions.map((d) => d.invoice_id) })
  const before =
    ids.length === 0
      ? []
      : (await describeAttestInvoices(service, { companyId: op.companyId, attesterId: op.userId, ids, mailedAt: null, facts: false })).invoices
  const results = await decideAttestInvoices(ctx, decisions, {
    source: 'app',
    listed: new Set(ids),
    open: openInvoiceIds(before),
    shownAt: (decision) => decision.seen_rejection_at ?? BEFORE_ANY,
  })
  return { results, page: await describeAttestQueue(service, op.companyId, op.userId, rules) }
}
