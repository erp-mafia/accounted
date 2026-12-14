/**
 * The receipt of an expense an employee reported through their own login
 * (employee_expense_reports, lib/expenses/employee-expense-reports.ts) is
 * held by its report while the report is open: waiting for a decision, or
 * being approved. The report is where the receipt is handled, and approving
 * it makes the receipt the underlag of the expense claim.
 *
 * One definition for every reader in the archive that would otherwise offer
 * the receipt for something else meanwhile: the deletion rule (./deletion.ts),
 * the queueing of a typed document in Underlag (invoice-inbox
 * route-from-arkiv.ts), the Dokument review queues (lib/worklist/categories.ts
 * and GET /api/arkiv/review) and the list of documents not yet on a verifikat
 * (listDocumentsPage, ./document-actions.ts). A decided or withdrawn report
 * holds nothing: its receipt is an ordinary archived document again.
 *
 * Reads the table directly, so the archive does not import the expense
 * module (lib/modules/README.md).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { createLogger } from '@/lib/logger'

const log = createLogger('documents/expense-report-hold')

/** The statuses in which an employee's expense report is open: undecided, and not withdrawn. */
export const OPEN_EXPENSE_REPORT_STATUSES = ['pending', 'approving'] as const

/**
 * The most receipts read when a whole company is asked for. A reader that
 * leaves the held receipts out of a list or a count sends their ids back in
 * the query string, so the list is kept to what a URL carries; a company
 * with more open reports than this sees the rest listed like any document.
 */
export const HELD_RECEIPTS_READ_CAP = 100

/**
 * The table is not there yet: Postgres 42P01 (undefined_table) or PostgREST
 * PGRST205 (not in the schema cache). Code is deployed before its migration
 * runs, and for those minutes no report exists, so nothing is held.
 */
export function isMissingExpenseReportsTable(error: { code?: string | null } | null | undefined): boolean {
  return error?.code === '42P01' || error?.code === 'PGRST205'
}

let missingTableLogged = false

/** Said once per process: every request of those minutes would otherwise say it. */
export function noteMissingExpenseReportsTable(): void {
  if (missingTableLogged) return
  missingTableLogged = true
  log.warn('employee_expense_reports is not in the database yet: no receipt counts as held by an expense report')
}

/**
 * The documents an open employee expense report holds: among `documentIds`
 * when given, else the company's (at most HELD_RECEIPTS_READ_CAP). A failed
 * read throws with its SQLSTATE (dbError): an unknown hold never reads as
 * free. A table that is not there yet holds nothing.
 */
export async function documentsHeldByOpenExpenseReports(
  supabase: SupabaseClient,
  companyId: string,
  documentIds?: readonly string[],
): Promise<Set<string>> {
  if (documentIds && documentIds.length === 0) return new Set()
  let query = supabase
    .from('employee_expense_reports')
    .select('document_id')
    .eq('company_id', companyId)
    .in('status', [...OPEN_EXPENSE_REPORT_STATUSES])
  // The company's own read takes the newest reports, in a fixed order: the
  // ones past the cap are the oldest, and are the same ones on every read.
  query = documentIds
    ? query.in('document_id', [...documentIds])
    : query
        .not('document_id', 'is', null)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(HELD_RECEIPTS_READ_CAP)
  const { data, error } = await query
  if (error) {
    if (isMissingExpenseReportsTable(error)) {
      noteMissingExpenseReportsTable()
      return new Set()
    }
    throw dbError(error, null)
  }
  const rows = (Array.isArray(data) ? data : []) as Array<{ document_id: string | null }>
  return new Set(rows.map((row) => row.document_id).filter((id): id is string => id !== null))
}
