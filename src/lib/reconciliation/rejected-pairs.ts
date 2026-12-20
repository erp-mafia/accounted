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
 * action, and each reader below takes its own kind.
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
