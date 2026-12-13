/**
 * Which imported verifikat are the previous system's books
 * (scripts/checks/one-definition/previous-system-entries.mjs).
 *
 * journal_entries.source_type 'import' holds two kinds of verifikat. Most
 * came from the system the company kept its books in before: an SIE import
 * or a provider migration, the migrated ledger. The rest came in an SIE file
 * mailed to the company's inbox address (lib/import/sie-mail-proposal.ts): a
 * cash register, a card provider or a payroll system that mails its verifikat
 * every day, each file approved here. Those add to the books kept here and say
 * nothing about how far the previous system's books reach.
 *
 * The view imported_entries (migration 20261214000500) holds every imported
 * verifikat with mailed_file, true when a mailed file's import wrote it (NULL
 * without an import batch). A
 * reader of the migrated ledger (its last day, the accounts it booked, the
 * years it holds, its cutover) reads previousSystemEntries. A reader that
 * keeps a mailed file's own verifikat apart from the rows a bank or a feed
 * brings for the same money (the bank sync's overlap, a feed's covered days,
 * the sweep after a mailed file) reads mailedFileEntries.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { fetchEntryLines, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import { readInSlices } from '@/lib/supabase/read-in-slices'

/** The view of imported verifikat with mailed_file. */
export const IMPORTED_ENTRIES = 'imported_entries'

/**
 * Narrows a query of imported_entries to the previous system's books:
 * mailed_file not true, so also a verifikat no import batch wrote (NULL).
 */
export function previousSystemOnly<Query>(query: Query): Query {
  return (query as unknown as { not(column: string, operator: string, value: boolean): Query }).not('mailed_file', 'is', true)
}

/** Narrows a query of imported_entries to what mailed SIE files brought. */
export function mailedFilesOnly<Query>(query: Query): Query {
  return (query as unknown as { eq(column: string, value: boolean): Query }).eq('mailed_file', true)
}

/**
 * The imported verifikat the previous system's books hold, as a query of
 * imported_entries to filter further. Typed as the builders fetchEntryLines
 * hands its callers (EntryLinesQuery): a select's row type cannot be read
 * from a column list passed in, so the caller types the rows it reads.
 */
export function previousSystemEntries(
  supabase: SupabaseDataClient,
  columns: string,
  options?: { count?: 'exact'; head?: boolean },
): EntryLinesQuery {
  return previousSystemOnly(supabase.from(IMPORTED_ENTRIES).select(columns, options))
}

/**
 * Whether a mailed file's posted verifikat books one of `ledgerAccounts`
 * between `fromDate` and `toDate`, both included: the bank rows of those
 * accounts and days may be the money it booked. Throws on a failed read: the
 * caller decides what an unanswered question means.
 */
export async function mailedFileBooksAccounts(
  supabase: SupabaseClient,
  companyId: string,
  ledgerAccounts: ReadonlyArray<string | null | undefined>,
  window: { fromDate: string; toDate: string },
): Promise<boolean> {
  const accounts = [...new Set(ledgerAccounts.filter((a): a is string => typeof a === 'string' && a.length > 0))]
  if (accounts.length === 0) return false
  const lines = await fetchEntryLines<{ account_number: string }>({
    supabase,
    entryTable: IMPORTED_ENTRIES,
    lineColumns: 'account_number',
    filterEntries: (query: EntryLinesQuery) =>
      mailedFilesOnly(query)
        .eq('company_id', companyId)
        .eq('status', 'posted')
        .gte('entry_date', window.fromDate)
        .lte('entry_date', window.toDate),
    filterLines: (query: EntryLinesQuery) => query.in('account_number', accounts),
    attachEntriesAs: null,
  })
  return lines.length > 0
}

/** What an overlap check logs on. */
export interface OverlapLog {
  error: (message: string, meta?: Record<string, unknown>) => void
}

/**
 * Whether a bank read's window holds a mailed file's verifikat on one of the
 * accounts it reads (mailedFileBooksAccounts). Its rows are then kept from
 * auto-categorization and swept to the verifikat already there, as in a year
 * an import holds, but only for a window and accounts a mailed file booked.
 * An account whose ledger account is not known (a bank account from before
 * they had one, a file with no account chosen) may be any of the company's
 * bank accounts, so every one of them is asked. An unanswered read counts as
 * an overlap: auto-booking a row a mailed file already booked books it twice;
 * suppressing and sweeping costs nothing.
 */
export async function mailedFileSyncOverlap(
  supabase: SupabaseClient,
  companyId: string,
  ledgerAccounts: ReadonlyArray<string | null | undefined>,
  window: { fromDate: string; toDate: string },
  log: OverlapLog,
): Promise<boolean> {
  try {
    const known = ledgerAccounts.filter((account): account is string => typeof account === 'string' && account.length > 0)
    const accounts = known.length < ledgerAccounts.length
      ? [...known, ...await companyBankLedgers(supabase, companyId)]
      : known
    return await mailedFileBooksAccounts(supabase, companyId, accounts, window)
  } catch (error) {
    log.error('mailed SIE file overlap check failed: treating the window as covered by its verifikat', {
      companyId,
      message: error instanceof Error ? error.message : String(error),
    })
    return true
  }
}

/** The ledger account of every bank account of the company. Throws on a failed read. */
async function companyBankLedgers(supabase: SupabaseClient, companyId: string): Promise<string[]> {
  const { data, error } = await supabase.from('cash_accounts').select('ledger_account').eq('company_id', companyId)
  if (error) throw new Error(`cash_accounts read failed: ${error.message}`)
  return ((data ?? []) as Array<{ ledger_account: string | null }>)
    .map((row) => row.ledger_account)
    .filter((account): account is string => typeof account === 'string' && account.length > 0)
}

/** Which of `batchIds` (sie_imports ids) are mailed files' imports. Throws on a failed read. */
export async function mailedFileBatches(
  supabase: SupabaseClient,
  companyId: string,
  batchIds: ReadonlyArray<string | null>,
): Promise<Set<string>> {
  const ids = [...new Set(batchIds.filter((id): id is string => typeof id === 'string'))]
  const { data, error } = await readInSlices<{ id: string }>(ids, (slice) =>
    supabase.from('sie_imports').select('id').eq('company_id', companyId).eq('mailed_file', true).in('id', slice))
  if (error) throw new Error(`sie_imports read failed: ${error.message}`)
  return new Set(data.map((row) => row.id))
}
