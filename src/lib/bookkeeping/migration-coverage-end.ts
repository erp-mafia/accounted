import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { whereMigrationImportInPlace } from '@/lib/bookkeeping/sie-import-in-place'
import { IMPORTED_VOUCHER_SCAN, importedVoucherDatedAhead } from '@/lib/bookkeeping/imported-voucher-dated-ahead'
import { previousSystemEntries } from '@/lib/bookkeeping/imported-entries'
import { dbError } from '@/lib/errors/db-error'

/**
 * End of the company's SIE-migration data coverage: the latest entry_date
 * among posted imported verifikat that are not dated ahead of their import.
 *
 * Derived from journal_entries, not sie_imports.fiscal_year_end: a mid-year
 * file still declares the whole fiscal year. Armed only by a completed import,
 * since API clients can mark their own entries as imports. Neither a mailed
 * SIE file's import nor its verifikat count (imported-entries.ts): a cash
 * register that mails its day adds to the books kept here, and its latest
 * day says nothing about how far the previous system's books reach. The importer's
 * omföringsverifikation is excluded: its fiscal-year-end date says nothing
 * about how far the source ledger reached. So is a voucher the old system
 * dated after the day it was imported (importedVoucherDatedAhead): without
 * that, preliminary depreciation to year end made the whole year read as
 * booked. The vouchers are read newest first, a page of
 * IMPORTED_VOUCHER_SCAN at a time from the last one read, until one qualifies: a file can carry more
 * planned vouchers than one page (an accrual for every remaining month of
 * several costs), and stopping at the first page would leave no end at all.
 * None qualifying in the whole ledger means no end, the earlier reading.
 *
 * Throws when the import or the first page cannot be read: the end guards the
 * booking of feed rows on days the previous system already booked
 * (ledgerCoverage), and an unread end read as "no end" would let such a row
 * be booked twice.
 *
 * At most MIGRATION_COVERAGE_PAGES pages, since every booking of a feed row
 * reads this: past them, or when a later page cannot be read, the end is the
 * last voucher read. The real end is no
 * later than that, and that is no later than the newest imported date this
 * read returned before vouchers dated ahead were passed over.
 */
export const MIGRATION_COVERAGE_PAGES = 20

export async function fetchMigrationCoverageEnd(
  supabase: SupabaseDataClient,
  companyId: string,
): Promise<string | null> {
  const { data: completedImport, error: importError } = await whereMigrationImportInPlace(
    supabase
      .from('sie_imports')
      .select('id')
      .eq('company_id', companyId),
  )
    .limit(1)
    .maybeSingle()
  if (importError) throw dbError(importError, 'migration import read failed')
  if (!completedImport) return null

  type ImportedVoucher = { id: string; entry_date: string; created_at: string | null }
  let after: ImportedVoucher | null = null
  for (let page = 1; ; page++) {
    let query = previousSystemEntries(supabase, 'id, entry_date, created_at')
      .eq('company_id', companyId)
      .eq('status', 'posted')
      .not('description', 'like', 'Omföringsverifikation:%')
    // Keyset, not offset: an undo that reverses vouchers already read moves
    // no unread voucher past the next page.
    if (after) query = query.or(`entry_date.lt.${after.entry_date},and(entry_date.eq.${after.entry_date},id.gt.${after.id})`)
    const { data, error } = await query
      .order('entry_date', { ascending: false })
      // A total order, so no voucher sharing a date falls between two pages.
      .order('id', { ascending: true })
      .limit(IMPORTED_VOUCHER_SCAN)
    // A failed first read throws (see above). A failed later read keeps what
    // the pages before it proved: the last voucher read bounds the end.
    if (error) {
      if (!after) throw dbError(error, 'migrated vouchers read failed')
      return after.entry_date
    }
    const entries = (Array.isArray(data) ? data : []) as ImportedVoucher[]
    const covered = entries.find((entry) => !importedVoucherDatedAhead(entry))
    if (covered) return covered.entry_date
    if (entries.length < IMPORTED_VOUCHER_SCAN) return null
    after = entries[entries.length - 1]
    if (page === MIGRATION_COVERAGE_PAGES) return after.entry_date
  }
}
