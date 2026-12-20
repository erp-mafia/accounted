/**
 * A company's own verifikat: the books it keeps here
 * (scripts/checks/one-definition/own-verifikat.mjs).
 *
 * Own is every verifikat but an import and an opening balance, posted or
 * reversed (a reversed verifikat was booked here all the same), plus the
 * verifikat a mailed SIE file brought: they are imported, but the system that
 * mailed them keeps its books here (imported-entries.ts). A draft is no
 * verifikat.
 *
 * Read by where the books start for the bank feed (lib/bank-sync/books-start.ts)
 * and by the Inkorg's start step (lib/transactions/books-start-rows.ts), which
 * asks only a company with none of its own where its books begin.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { IMPORTED_ENTRIES, mailedFilesOnly } from '@/lib/bookkeeping/imported-entries'

/** Sources that are not the company's own bookkeeping here. */
const NOT_OWN_SOURCES = ['import', 'opening_balance'] as const

/** The statuses of a verifikat that was booked: posted, and posted then reversed. */
const BOOKED_STATUSES = ['posted', 'reversed'] as const

/**
 * entry_date of the company's first own verifikat, or null when it has none.
 * Throws on a failed read: the caller decides what an unanswered question means.
 */
export async function fetchFirstOwnEntryDate(supabase: SupabaseClient, companyId: string): Promise<string | null> {
  const [{ data: own, error: ownError }, { data: mailed, error: mailedError }] = await Promise.all([
    supabase
      .from('journal_entries')
      .select('entry_date')
      .eq('company_id', companyId)
      .in('status', [...BOOKED_STATUSES])
      .not('source_type', 'in', `(${NOT_OWN_SOURCES.join(',')})`)
      .order('entry_date', { ascending: true })
      .limit(1)
      .maybeSingle(),
    mailedFilesOnly(supabase.from(IMPORTED_ENTRIES).select('entry_date'))
      .eq('company_id', companyId)
      .in('status', [...BOOKED_STATUSES])
      .order('entry_date', { ascending: true })
      .limit(1)
      .maybeSingle(),
  ])
  if (ownError) throw dbError(ownError, 'own vouchers read failed')
  if (mailedError) throw dbError(mailedError, 'mailed file vouchers read failed')
  return [own, mailed]
    .map((row) => (row as { entry_date?: string } | null)?.entry_date ?? null)
    .filter((day): day is string => day !== null)
    .sort()[0] ?? null
}
