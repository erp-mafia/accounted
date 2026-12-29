import type { SupabaseClient } from '@supabase/supabase-js'
import { getActiveCompanyId } from '@/lib/company/context'

/**
 * The database refused the session's own write (42501), not the row. The
 * write policies admit a row only in the session's active company, and only
 * while the session may write there (current_active_company_id(),
 * current_user_can_write()). The active company is one per user, shared by
 * every tab, so a switch in another tab refuses every row a running import
 * has left this way: each was counted failed and passed, though nothing was
 * wrong with any of them. Such an import stops before the refused row, which
 * stays next in line, and answers ACTIVE_COMPANY_CHANGED: the underlag import
 * (arcim-migration/lib/import-documents.ts) and the register imports of
 * customers, suppliers, employees and articles.
 */
export function refusedByCompanyContext(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === '42501'
}

/**
 * Whether a row write in `companyId` failed because the session no longer
 * writes there: the database refused it (refusedByCompanyContext), or the
 * session's active company is now another one, which an update answers with
 * no row at all (its policy hides the row from the session). The active
 * company is asked only once a write has failed; a lookup that fails answers
 * no, and the row counts as failed as before.
 */
export async function failedForCompanyContext(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  error: unknown,
): Promise<boolean> {
  if (refusedByCompanyContext(error)) return true
  try {
    return (await getActiveCompanyId(supabase, userId)) !== companyId
  } catch {
    // Safe to ignore: without an answer the row counts as failed with its
    // own error, as it always has, and the next failed row asks again.
    return false
  }
}
