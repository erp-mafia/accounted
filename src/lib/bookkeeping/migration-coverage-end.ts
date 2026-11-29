import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { whereSieImportInPlace } from '@/lib/bookkeeping/sie-import-in-place'
import { IMPORTED_VOUCHER_SCAN, importedVoucherDatedAhead } from '@/lib/bookkeeping/imported-voucher-dated-ahead'

/**
 * End of the company's SIE-migration data coverage: the latest entry_date
 * among posted imported verifikat that are not dated ahead of their import.
 *
 * Derived from journal_entries, not sie_imports.fiscal_year_end: a mid-year
 * file still declares the whole fiscal year. Armed only by a completed import,
 * since API clients can mark their own entries as imports. The importer's
 * omföringsverifikation is excluded: its fiscal-year-end date says nothing
 * about how far the source ledger reached. So is a voucher the old system
 * dated after the day it was imported (importedVoucherDatedAhead): without
 * that, preliminary depreciation to year end made the whole year read as
 * booked. The vouchers are read newest first, a page of
 * IMPORTED_VOUCHER_SCAN at a time, until one qualifies: a file can carry more
 * planned vouchers than one page (an accrual for every remaining month of
 * several costs), and stopping at the first page would leave no end at all.
 * None qualifying in the whole ledger means no end, the earlier reading.
 */
export async function fetchMigrationCoverageEnd(
  supabase: SupabaseDataClient,
  companyId: string,
): Promise<string | null> {
  const { data: completedImport } = await whereSieImportInPlace(
    supabase
      .from('sie_imports')
      .select('id')
      .eq('company_id', companyId),
  )
    .limit(1)
    .maybeSingle()
  if (!completedImport) return null

  for (let from = 0; ; from += IMPORTED_VOUCHER_SCAN) {
    const { data } = await supabase
      .from('journal_entries')
      .select('entry_date, created_at')
      .eq('company_id', companyId)
      .eq('status', 'posted')
      .eq('source_type', 'import')
      .not('description', 'like', 'Omföringsverifikation:%')
      .order('entry_date', { ascending: false })
      // A total order, so no voucher sharing a date falls between two pages.
      .order('id', { ascending: true })
      .range(from, from + IMPORTED_VOUCHER_SCAN - 1)
    const entries = (Array.isArray(data) ? data : []) as Array<{ entry_date: string; created_at: string | null }>
    const covered = entries.find((entry) => !importedVoucherDatedAhead(entry))
    if (covered) return covered.entry_date
    if (entries.length < IMPORTED_VOUCHER_SCAN) return null
  }
}
