import type { SupabaseClient } from '@supabase/supabase-js'
import { readInSlices } from '@/lib/supabase/read-in-slices'

/**
 * The verifikat that reversed a listed one: the list names it on the
 * reversed row ("Omförd av A414") and links to it, so the row says where its
 * reversal is instead of only that there is one. A reversed verifikat
 * carries the reversing one's id (reversed_by_id, the storno); the list
 * reads its number for the rows on screen in one read.
 */

export interface ReversingVoucher {
  id: string
  voucher_series: string
  voucher_number: number
}

interface ListedRow {
  id: string
  status?: string | null
  reversed_by_id?: string | null
}

/** Each reversed row's reversing verifikat id, keyed by the reversed row's id. */
export function reversingIdsOf(rows: readonly ListedRow[]): Map<string, string> {
  const ids = new Map<string, string>()
  for (const row of rows) {
    if (row.status === 'reversed' && typeof row.reversed_by_id === 'string' && row.reversed_by_id) {
      ids.set(row.id, row.reversed_by_id)
    }
  }
  return ids
}

/** The reversing verifikat per reversed row, for the rows that have one with a number. */
export function reversedByMap(
  reversingIds: ReadonlyMap<string, string>,
  vouchers: readonly ReversingVoucher[],
): Record<string, ReversingVoucher> {
  const byId = new Map(vouchers.filter((v) => v.voucher_number > 0).map((v) => [v.id, v]))
  const out: Record<string, ReversingVoucher> = {}
  for (const [rowId, reversingId] of reversingIds) {
    const voucher = byId.get(reversingId)
    if (voucher) out[rowId] = voucher
  }
  return out
}

/**
 * The reversing verifikat of the reversed rows among `rows`, keyed by the
 * reversed row's id. No read when no row is reversed. Throws the read's
 * error: the caller decides what a list without the names looks like.
 */
export async function readReversingVouchers(
  supabase: SupabaseClient,
  companyId: string,
  rows: readonly ListedRow[],
): Promise<Record<string, ReversingVoucher>> {
  const reversingIds = reversingIdsOf(rows)
  if (reversingIds.size === 0) return {}
  const ids = [...new Set(reversingIds.values())]
  const { data, error } = await readInSlices<ReversingVoucher>(ids, (slice) =>
    supabase
      .from('journal_entries')
      .select('id, voucher_series, voucher_number')
      .eq('company_id', companyId)
      .in('id', slice),
  )
  if (error) throw error
  return reversedByMap(reversingIds, data)
}
