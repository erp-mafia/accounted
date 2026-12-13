import type { SupabaseClient } from '@supabase/supabase-js'
import { applyListPage, nextCursorFromPage } from '@/lib/api/v1/pagination'
import { isSieImportInPlace } from '@/lib/bookkeeping/sie-import-in-place'

interface SIEImportRow {
  id: string
  filename: string | null
  status: string
  job_state: string | null
  job_kind: string | null
  fiscal_period_id: string | null
  fiscal_year_start: string | null
  fiscal_year_end: string | null
  transactions_count: number | null
  base_import_id: string | null
  error_message: string | null
  created_at: string
  imported_at: string | null
  undone_at: string | null
}

/** One SIE import as the v1 API lists it. */
export interface SIEImportListItem {
  import_id: string
  filename: string | null
  in_place: boolean
  status: string
  job_state: string | null
  fiscal_period_id: string | null
  fiscal_year_start: string | null
  fiscal_year_end: string | null
  vouchers_written: number | null
  base_import_id: string | null
  error_message: string | null
  created_at: string
  imported_at: string | null
  undone_at: string | null
}

/**
 * One page of a company's SIE imports, newest first. Reviewed duplicate
 * repairs share the table but bring nothing into the books, so they are left
 * out.
 */
export async function listSIEImports(
  supabase: SupabaseClient, companyId: string, page: { limit: number; cursor: string | null },
): Promise<{ imports: SIEImportListItem[]; nextCursor: string | null }> {
  const query = supabase
    .from('sie_imports')
    .select('id, filename, status, job_state, job_kind, fiscal_period_id, fiscal_year_start, fiscal_year_end, transactions_count, base_import_id, error_message, created_at, imported_at, undone_at')
    .eq('company_id', companyId)
    .eq('job_kind', 'import')
  const { data, error } = await applyListPage(query, { updatedSince: null, cursor: page.cursor, createdAscending: false })
    .limit(page.limit + 1)
  if (error) throw error
  const rows = (data ?? []) as unknown as SIEImportRow[]
  return {
    imports: rows.slice(0, page.limit).map((row) => ({
      import_id: row.id,
      filename: row.filename,
      in_place: isSieImportInPlace(row),
      status: row.status,
      job_state: row.job_state,
      fiscal_period_id: row.fiscal_period_id,
      fiscal_year_start: row.fiscal_year_start,
      fiscal_year_end: row.fiscal_year_end,
      vouchers_written: row.transactions_count,
      base_import_id: row.base_import_id,
      error_message: row.error_message,
      created_at: row.created_at,
      imported_at: row.imported_at,
      undone_at: row.undone_at,
    })),
    nextCursor: nextCursorFromPage(rows, page.limit),
  }
}
