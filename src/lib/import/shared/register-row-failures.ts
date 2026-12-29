import type { SupabaseClient } from '@supabase/supabase-js'
import { failedForCompanyContext } from '@/lib/company/company-context-refusal'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'

/** A row of a register import that did not go in, and why (the answer's `errors`). */
export interface RegisterRowError {
  row_index: number
  name: string
  reason: string
}

/**
 * The failed rows of one register import batch (customers, suppliers, articles). A row
 * whose write the database refused for its own reason is counted with that
 * reason, and the batch goes on. A row refused because the session no longer
 * writes in the company (failedForCompanyContext) stops the batch instead: it
 * and every row after it are left for a new run on the right company, and the
 * route answers ACTIVE_COMPANY_CHANGED once what went in before is recorded.
 */
export function registerRowFailures(supabase: SupabaseClient, userId: string, companyId: string) {
  const errors: RegisterRowError[] = []
  let stoppedAtRow: number | null = null
  return {
    errors,
    /** The row the batch stopped at, or null when it ran to its end. */
    get stoppedAtRow(): number | null {
      return stoppedAtRow
    },
    /** A row whose write failed: true when the batch stops at it, else it is counted. */
    async stopsAt(row: { row_index: number; name: string }, error: unknown): Promise<boolean> {
      if (await failedForCompanyContext(supabase, userId, companyId, error)) {
        stoppedAtRow = row.row_index
        return true
      }
      errors.push({ row_index: row.row_index, name: row.name, reason: getUserErrorMessage(error) })
      return false
    },
  }
}
