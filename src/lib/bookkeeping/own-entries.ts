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
 * Read by where the books start for the bank feed (lib/bank-sync/books-start.ts),
 * by the Inkorg's start step (lib/transactions/books-start-rows.ts), which
 * asks only a company with none of its own where its books begin, and by Hem
 * and the last step of the books act, which say whether the bookkeeping is
 * running.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { IMPORTED_ENTRIES, mailedFilesOnly } from '@/lib/bookkeeping/imported-entries'

/** Sources that are not the company's own bookkeeping here. */
const NOT_OWN_SOURCES = ['import', 'opening_balance'] as const

/** The statuses of a verifikat that was booked: posted, and posted then reversed. */
const BOOKED_STATUSES = ['posted', 'reversed'] as const

/** entry_date of the first (or newest) verifikat booked here, or null. Throws on a failed read. */
async function bookedHereDate(supabase: SupabaseClient, companyId: string, end: 'first' | 'newest'): Promise<string | null> {
  const { data, error } = await supabase
    .from('journal_entries')
    .select('entry_date')
    .eq('company_id', companyId)
    .in('status', [...BOOKED_STATUSES])
    .not('source_type', 'in', `(${NOT_OWN_SOURCES.join(',')})`)
    .order('entry_date', { ascending: end === 'first' })
    .limit(1)
    .maybeSingle()
  if (error) throw dbError(error, 'own vouchers read failed')
  return (data as { entry_date?: string } | null)?.entry_date ?? null
}

/** entry_date of the first verifikat a mailed SIE file brought, or null. Throws on a failed read. */
async function firstMailedFileDate(supabase: SupabaseClient, companyId: string): Promise<string | null> {
  const { data, error } = await mailedFilesOnly(supabase.from(IMPORTED_ENTRIES).select('entry_date'))
    .eq('company_id', companyId)
    .in('status', [...BOOKED_STATUSES])
    .order('entry_date', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (error) throw dbError(error, 'mailed file vouchers read failed')
  return (data as { entry_date?: string } | null)?.entry_date ?? null
}

/**
 * entry_date of the company's first own verifikat, or null when it has none.
 * Throws on a failed read: the caller decides what an unanswered question means.
 */
export async function fetchFirstOwnEntryDate(supabase: SupabaseClient, companyId: string): Promise<string | null> {
  const days = await Promise.all([bookedHereDate(supabase, companyId, 'first'), firstMailedFileDate(supabase, companyId)])
  return days.filter((day): day is string => day !== null).sort()[0] ?? null
}

/**
 * Whether the company has an own verifikat at all. Asked newest first, so a
 * company that keeps its books here answers from its latest verifikat instead
 * of walking the history it imported. Throws on a failed read, as above.
 */
export async function hasOwnEntry(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  if ((await bookedHereDate(supabase, companyId, 'newest')) !== null) return true
  return (await firstMailedFileDate(supabase, companyId)) !== null
}

/**
 * How many of the company's own verifikat were booked at or after `since`
 * (ISO instant). A mailed SIE file's are left out: they were booked in the
 * system that mailed them. Throws on a failed read, as above.
 */
export async function countOwnEntriesSince(supabase: SupabaseClient, companyId: string, since: string): Promise<number> {
  const { count, error } = await supabase
    .from('journal_entries')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .in('status', [...BOOKED_STATUSES])
    .not('source_type', 'in', `(${NOT_OWN_SOURCES.join(',')})`)
    .gte('committed_at', since)
  if (error) throw dbError(error, 'own vouchers count failed')
  return count ?? 0
}
