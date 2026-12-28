import type { SupabaseClient } from '@supabase/supabase-js'
import { databaseRefusal } from '@/lib/errors/database-refusal'
import { codedRefusal } from '@/lib/errors/refusal'

const EXTERNAL_LEDGER_REPORTS = new Set([
  'gnubok_get_trial_balance','gnubok_get_vat_report','gnubok_vat_review_widget','gnubok_vat_close_check',
  'gnubok_get_kpi_report','gnubok_get_income_statement','gnubok_get_balance_sheet','gnubok_get_general_ledger',
  'gnubok_get_ar_ledger','gnubok_get_supplier_ledger','gnubok_get_dimension_pnl','gnubok_get_salary_journal',
  'gnubok_query_journal','gnubok_get_reconciliation_status','gnubok_year_end_readiness',
  'gnubok_preview_arsredovisning','gnubok_validate_arsredovisning',
  // The iXBRL pre-flight builds the live draft from the same books, over MCP
  // and v1 alike (lib/operations/arsredovisning.ts); its v1 id is no reports.* one.
  'gnubok_validate_arsredovisning_ixbrl','arsredovisning.validate-ixbrl',
  'gnubok_vat_declaration_validate',
  // Stages the momsdeklaration from the same books, and its preview shows
  // their figures to the approver; the approval reads them again under the
  // lease (skatteverket/lib/vat-submit.ts).
  'gnubok_vat_declaration_submit',
  // Filing reports served by the operation registry (lib/operations/filing-reports.ts,
  // vat-settlement.ts, vat-registrations.ts): the v1 doors hold the lease by their reports.* id.
  'gnubok_get_ink2_declaration','gnubok_get_ink3_underlag','gnubok_get_ne_bilaga','gnubok_get_periodisk_sammanstallning',
  'gnubok_get_cash_flow_statement','gnubok_get_bokslutsbilagor','gnubok_get_behandlingshistorik',
  'gnubok_get_vat_settlement_proposal','gnubok_get_vat_registration_report',
  'gnubok_get_forenklat_arsbokslut',
  // Reports of the registry (filing-reports.ts, budgets.ts) whose v1 doors
  // hold the lease by their reports.* id: the MCP tools read the same books.
  'gnubok_get_dimension_cross','gnubok_get_dimension_cross_lines','gnubok_budget_vs_actual',
  // Defined measures (lib/operations/measures.ts) read the same ledger: the
  // MCP tools by name, the v1 doors by operation id. The list reads nothing.
  'gnubok_get_measure','gnubok_explain_measure','measures.get','measures.explain',
  // The unexplained queue (lib/operations/unexplained.ts): every door runs the
  // checks over the ledger, the list included.
  'gnubok_list_unexplained','gnubok_get_unexplained','gnubok_explain_unexplained',
  'unexplained.list','unexplained.get','unexplained.explain',
])

/** An external report has no persistent dashboard banner. Hold the complete
 * response, including PDF rendering, behind the same database read lease.
 * Status polling and reference-data reads remain available during recovery.
 */
export function withSIEExternalReport<T>(supabase:SupabaseClient,companyId:string|undefined,
  operation:string,read:()=>Promise<T>):Promise<T> {
  return companyId && (operation.startsWith('reports.') || EXTERNAL_LEDGER_REPORTS.has(operation))
    ? withSIEPeriodRead(supabase,companyId,'report_export',read) : read()
}

/**
 * Why an SIE import cannot be undone right now because of a lock, read-only
 * (sie_undo_lock_refusal, migration 20261005193558, crm#1022): each storno is
 * dated like the voucher it reverses, so a closed or locked fiscal year, or a
 * company lock date on or after the first imported voucher, refuses the undo.
 * The answer is the Swedish sentence request_sie_import_undo would raise,
 * naming the locked range and what to unlock, or null when nothing is locked.
 * For previews and stage-time checks; the undo RPC asks the same question
 * itself when it runs.
 */
export async function readSIEUndoLockRefusal(supabase: SupabaseClient, companyId: string,
  importId: string,
): Promise<string | null> {
  const {data,error} = await supabase.rpc('sie_undo_lock_refusal',{p_company_id:companyId,p_import_id:importId})
  if (error) throw Object.assign(new Error(error.message), { code: error.code })
  return typeof data === 'string' && data ? data : null
}

/**
 * acquire_sie_period_read refuses every report, export and filing of a
 * company while one of its SIE imports is queued, running or stopped mid-way
 * (55000, its sentence prefixed SIE_IMPORT_HOLD, migration 20260913200705).
 * The import doors answer that state SIE_IMPORT_UNFINISHED
 * (lib/import/sie-jobs.ts), so a read does too: its registry sentence and the
 * tool that reads the import, where the generic CONFLICT gave the database's
 * words and no way on.
 */
const READ_HOLD_EN = 'An SIE import of the company is not finished: reports, exports and filings of its books wait until it is completed or undone.'

/** Keep a multi-request export/filing outside unfinished imports. */
export async function withSIEPeriodRead<T>(supabase: SupabaseClient, companyId: string,
  purpose: 'sie_export' | 'vat_submission' | 'report_export', read: () => Promise<T>,
): Promise<T> {
  const {data:token,error} = await supabase.rpc('acquire_sie_period_read',{p_company_id:companyId,p_purpose:purpose})
  if (error?.code === '55000' && databaseRefusal(error.message)?.code === 'SIE_IMPORT_UNFINISHED') throw codedRefusal('SIE_IMPORT_UNFINISHED', READ_HOLD_EN)
  if (error || !token) throw Object.assign(new Error(error?.message ?? 'Importkontrollen kunde inte genomföras.'), {
    code: error?.code === '55000' ? 'CONFLICT' : error?.code,
  })
  try {
    const result = await read()
    const finished = await supabase.rpc('finish_sie_period_read',{p_company_id:companyId,p_token:token,p_require_valid:true})
    if (finished.error) throw new Error(finished.error.message)
    return result
  } catch (error) {
    await supabase.rpc('finish_sie_period_read',{p_company_id:companyId,p_token:token,p_require_valid:false})
    throw error
  }
}
