/**
 * The verifikat that book a set of bank rows, from public.bank_row_anchors
 * (what counts as an anchor: ./is-booked.ts).
 *
 * Sliced by row id and paged inside each slice: one row may be linked to more
 * verifikat than one answer holds (MAX_BANK_ROW_VOUCHER_LINKS), and in a read
 * that is cut without an error it would push the anchors of the other rows
 * out, which then read as unbooked.
 *
 * Within a slice the anchors come ordered by verifikat id. A row booked by
 * several payments on one verifikat has that anchor several times.
 */
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices, type SlicedRead } from '@/lib/supabase/read-in-slices'

export type BankRowAnchorVia = 'pointer' | 'link' | 'payment'

export interface BankRowAnchor {
  transaction_id: string
  journal_entry_id: string
  via: BankRowAnchorVia
}

export async function readBankRowAnchors(
  supabase: SupabaseDataClient,
  companyId: string,
  transactionIds: readonly string[],
  options: { via?: readonly BankRowAnchorVia[] } = {},
): Promise<SlicedRead<BankRowAnchor>> {
  return readInSlices<BankRowAnchor>(transactionIds, async (slice) => ({
    data: await fetchAllRows<BankRowAnchor>(({ from, to }) => {
      const anchors = supabase
        .from('bank_row_anchors')
        .select('transaction_id, journal_entry_id, via')
        .eq('company_id', companyId)
        .in('transaction_id', slice)
      // Every column read is in the order: rows that tie on it are the same row.
      return (options.via ? anchors.in('via', [...options.via]) : anchors)
        .order('journal_entry_id', { ascending: true })
        .order('transaction_id', { ascending: true })
        .order('via', { ascending: true })
        .range(from, to)
    }),
    error: null,
  }))
}
