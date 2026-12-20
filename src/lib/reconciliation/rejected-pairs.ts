import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { dbError } from '@/lib/errors/db-error'

/** Per bank row, what a person has turned down for it: verifikat, or supplier invoices. */
export type RejectedPairs = ReadonlyMap<string, ReadonlySet<string>>

interface RejectionRow {
  transaction_id: string
  supplier_invoice_id: string | null
  previous_state: { potential_journal_entry_id?: string | null } | null
}

/**
 * What a person has turned down for these bank rows. Turning a proposal down
 * clears it from the row and leaves a 'suggestion_cleared' row in the
 * behandlingshistorik that names what it proposed: the verifikat
 * (rejectJournalEntrySuggestions, suggestions.ts) or the supplier invoice
 * (dismissSupplierInvoiceSuggestion, lib/invoices). Nothing else writes that
 * action, and each of the two readers of the log below takes its own kind.
 *
 * Only rows that carry the company count. The log takes a row without one from
 * any signed-in user, about any company's bank row, so one says nothing about
 * what a person here turned down. Rejections from before 2026-12-18 carry none:
 * such a proposal comes once more. Reads every page and throws on a failed
 * read: a pair missed here would be proposed again.
 */
async function readRejected(
  supabase: SupabaseClient,
  companyId: string,
  transactionIds: readonly string[],
  turnedDown: (row: RejectionRow) => string | null | undefined,
): Promise<RejectedPairs> {
  const { data, error } = await readInSlices<RejectionRow>(transactionIds, async (slice) => ({
    data: await fetchAllRows<RejectionRow>(({ from, to }) =>
      supabase
        .from('payment_match_log')
        .select('transaction_id, supplier_invoice_id, previous_state')
        .eq('company_id', companyId)
        .eq('action', 'suggestion_cleared')
        .in('transaction_id', slice)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    error: null,
  }))
  if (error) throw dbError(error, null)
  const rejected = new Map<string, Set<string>>()
  for (const row of data) {
    const id = turnedDown(row)
    if (!id) continue
    const ids = rejected.get(row.transaction_id) ?? new Set<string>()
    rejected.set(row.transaction_id, ids.add(id))
  }
  return rejected
}

/** The verifikat a person has turned down for each bank row. */
export async function readRejectedPairs(
  supabase: SupabaseClient,
  companyId: string,
  transactionIds: readonly string[],
): Promise<RejectedPairs> {
  return readRejected(supabase, companyId, transactionIds, (row) => row.previous_state?.potential_journal_entry_id)
}

/** The supplier invoices a person has turned down for each bank row. */
export async function readRejectedSupplierInvoices(
  supabase: SupabaseClient,
  companyId: string,
  transactionIds: readonly string[],
): Promise<RejectedPairs> {
  return readRejected(supabase, companyId, transactionIds, (row) => row.supplier_invoice_id)
}

/**
 * Per bank row, the verifikat that paid a supplier invoice a person has turned
 * down for that row: linking the two would pair the row with the invoice after
 * all. The bank matcher (runReconciliation) and the invoice door
 * (autoReconcileTransactionForLinkedVoucher) leave these out. A person can
 * still link them by hand. Which verifikat paid an invoice is what its payment
 * rows say: marking it paid and linking it to a verifikat write one, and a
 * rättelse moves it. Not seen: the new copy of an imported verifikat after the
 * year is imported again, since the payment row stays on the reversed copy.
 * Throws on a failed read, as above: nothing is linked on an unknown answer.
 */
export async function readVouchersOfRejectedInvoices(
  supabase: SupabaseClient,
  companyId: string,
  transactionIds: readonly string[],
): Promise<RejectedPairs> {
  const invoicesByRow = await readRejectedSupplierInvoices(supabase, companyId, transactionIds)
  if (invoicesByRow.size === 0) return invoicesByRow
  const invoiceIds = [...new Set([...invoicesByRow.values()].flatMap((ids) => [...ids]))]
  const { data, error } = await readInSlices<{ supplier_invoice_id: string; journal_entry_id: string }>(
    invoiceIds,
    async (slice) => ({
      data: await fetchAllRows<{ supplier_invoice_id: string; journal_entry_id: string }>(({ from, to }) =>
        supabase
          .from('supplier_invoice_payments')
          .select('supplier_invoice_id, journal_entry_id')
          .eq('company_id', companyId)
          .in('supplier_invoice_id', slice)
          .not('journal_entry_id', 'is', null)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      error: null,
    }),
  )
  if (error) throw dbError(error, null)
  const vouchers = new Map<string, Set<string>>()
  for (const [transactionId, invoices] of invoicesByRow) {
    const paidBy = data.filter((row) => invoices.has(row.supplier_invoice_id)).map((row) => row.journal_entry_id)
    if (paidBy.length > 0) vouchers.set(transactionId, new Set(paidBy))
  }
  return vouchers
}

/** The pairs of both, as one answer. */
export function mergeRejectedPairs(a: RejectedPairs, b: RejectedPairs): RejectedPairs {
  if (a.size === 0) return b
  if (b.size === 0) return a
  const merged = new Map(a)
  for (const [transactionId, ids] of b) merged.set(transactionId, new Set([...(merged.get(transactionId) ?? []), ...ids]))
  return merged
}
