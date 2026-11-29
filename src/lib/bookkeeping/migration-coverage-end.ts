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
 * booked. When none of the newest IMPORTED_VOUCHER_SCAN qualifies there is no
 * end, the earlier reading.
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

  const { data } = await supabase
    .from('journal_entries')
    .select('entry_date, created_at')
    .eq('company_id', companyId)
    .eq('status', 'posted')
    .eq('source_type', 'import')
    .not('description', 'like', 'Omföringsverifikation:%')
    .order('entry_date', { ascending: false })
    .limit(IMPORTED_VOUCHER_SCAN)
  const entries = (Array.isArray(data) ? data : []) as Array<{ entry_date: string; created_at: string | null }>
  return entries.find((entry) => !importedVoucherDatedAhead(entry))?.entry_date ?? null
}
