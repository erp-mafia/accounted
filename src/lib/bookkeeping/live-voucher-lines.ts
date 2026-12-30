import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'

export interface LiveVoucherLine {
  account_number: string
  debit_amount: number | string | null
  credit_amount: number | string | null
  line_description?: string | null
  sort_order?: number | null
}

/**
 * The lines a verifikat has in the ledger now: followed through a storno to
 * its correction (live_journal_entry), struck lines gone after an inline
 * rättelse. Null when it is not live: reversed with no single correction, or
 * never posted. Throws on a read error, naming `what`. Browser-safe: works
 * with the browser client (RLS) and the server's.
 */
export async function readLiveVoucherLines(
  supabase: Pick<SupabaseClient, 'rpc' | 'from'>,
  companyId: string,
  journalEntryId: string,
  what: string,
): Promise<LiveVoucherLine[] | null> {
  const { data: live, error } = await supabase.rpc('live_journal_entry', {
    p_company_id: companyId,
    p_entry_id: journalEntryId,
  })
  if (error) throw dbError(error, what)
  const liveRow = (Array.isArray(live) ? live[0] : live) as { entry_id?: string | null } | null | undefined
  const entryId = liveRow?.entry_id
  if (!entryId) return null

  const { data: entry, error: entryError } = await supabase
    .from('journal_entries')
    .select('id, status, lines:journal_entry_lines(account_number, debit_amount, credit_amount, line_description, sort_order)')
    .eq('company_id', companyId)
    .eq('id', entryId)
    .maybeSingle()
  if (entryError) throw dbError(entryError, `${what} lines`)
  const row = entry as { status?: string; lines?: LiveVoucherLine[] | null } | null
  return row?.status === 'posted' ? (row.lines ?? []) : null
}
