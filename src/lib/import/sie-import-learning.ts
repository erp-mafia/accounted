import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { formatCurrency } from '@/lib/utils'
import { populateTemplatesFromSieVouchers, type SIELearningVoucher } from '@/lib/bookkeeping/counterparty-templates'
import { firstYearStartSentence, readFirstYearStartDifference } from '@/lib/company/first-year-start'
import { suggestPartiesForCompany, type SuggestSummary } from '@/lib/parties/suggest'
import { findUntransferredResults } from '@/lib/reports/imbalance-diagnosis'
import type { UntransferredResult } from '@/types'
import { makeNotice, type ImportNotice } from './notices'
import type { SIEJob } from './sie-job-contract'
import type { AccountMapping, SIETransactionLine, SIEVoucher } from './types'

/**
 * What a completed SIE import teaches the company.
 *
 * The one-shot writer did three things after a successful import that the
 * job path, live since 2026-09-14, never took over, so every import since
 * then left them undone:
 *
 *  - the untransferred-results check: a prior year whose result was never
 *    moved to equity, which breaks every later derived opening balance. It
 *    belongs in the import's result (the result step and the migration
 *    workspace both render it), so the worker runs it before
 *    complete_sie_import_job stores that result.
 *  - counterparty templates learned from the voucher history, which the
 *    categorization suggestions read.
 *  - suggested parties in the Kontakter register.
 *
 * None of them can fail or roll back the import: every error is logged here,
 * and a check that could not be made says so in the result, since silence
 * reads as "nothing found". The checks are not retried like the job's other
 * last steps: they only inform, and those steps share their few tries
 * (LAST_STEP_RUNS in sie-job-worker.ts) with the omföring of last year's
 * result. Templates and parties run once, after completion, in the
 * invocation that completed the job: populateTemplatesFromSieVouchers adds
 * to an existing template's occurrence count, so a second run of the same
 * import would inflate its confidence.
 */

const log = createLogger('sie-import-learning')

const sek = (amount: number) => formatCurrency(amount, 'SEK', { minimumFractionDigits: 2 })

export interface UntransferredDiagnosis {
  results: UntransferredResult[]
  /** Swedish text for the legacy warnings list, one per period. */
  warnings: string[]
  /** The structured twin of each warning. */
  notices: ImportNotice[]
}

/**
 * Untransferred prior-year results, scoped to periods before the imported
 * year: only those reach its opening balance (carried on the form's closing
 * account, prior_opening_balance_lines), and an unscoped walk
 * repeated the same culprit under every year of a multi-year migration
 * (#2462). Checked against the ledger, not the file, so it also catches gaps
 * left by separate per-year imports.
 */
export async function diagnoseUntransferredResults(
  supabase: SupabaseClient,
  companyId: string,
  beforePeriodStart: string | null,
): Promise<UntransferredDiagnosis> {
  try {
    const found = await findUntransferredResults(
      supabase,
      companyId,
      beforePeriodStart ? { beforePeriodStart } : undefined,
    )
    const results = found.filter((culprit) => !culprit.class_9_only)
    // Debit-positive, as the import of that year named it (class9OffZeroNotice).
    const class9 = found.filter((culprit) => culprit.class_9_only)
      .map((year) => ({ period: year.period_name, amount: sek(-year.pl_net) }))
    return {
      results,
      warnings: [
        ...results.map((culprit) =>
          `Resultatet för ${culprit.period_name} (${sek(culprit.pl_net)}) har inte förts om till eget kapital i det året. ` +
          'Året efter öppnar ändå med resultatet i eget kapital.'),
        ...class9.map(({ period, amount }) =>
          `Klass 9 har saldot ${amount} i ${period}, som inte ingår i årets resultat. Året efter öppnar med beloppet i eget kapital.`),
      ],
      notices: [
        ...results.map((culprit) =>
          makeNotice('sie_untransferred_result', 'notice', { period: culprit.period_name, amount: sek(culprit.pl_net) })),
        ...class9.map((year) => makeNotice('sie_class9_outside_result', 'notice', year)),
      ],
    }
  } catch (err) {
    log.warn('untransferred-results check failed; the import is unaffected', {
      companyId,
      message: err instanceof Error ? err.message : String(err),
    })
    return {
      results: [],
      warnings: ['Det gick inte att kontrollera om tidigare års resultat är omförda till eget kapital. ' +
        'Finns det tidigare räkenskapsår i Accounted, kontrollera att årets resultat är omfört i dem.'],
      notices: [makeNotice('sie_untransferred_result_not_checked', 'notice')],
    }
  }
}

/**
 * The company's first year starting on another day than Bolagsverket has it
 * (first-year-start.ts): the import takes the file's year as the previous
 * program had it, so its result says so while the start can still be moved.
 */
export async function diagnoseFirstYearStart(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<{ warnings: string[]; notices: ImportNotice[] }> {
  try {
    const difference = await readFirstYearStartDifference(supabase, companyId, fiscalPeriodId)
    if (!difference) return { warnings: [], notices: [] }
    const { recorded, registered, source } = difference
    const code = source === 'annual_report' ? 'sie_first_year_start_unlike_annual_report' : 'sie_first_year_starts_before_registration'
    return { warnings: [firstYearStartSentence(difference)], notices: [makeNotice(code, 'action', { recorded, registered })] }
  } catch (err) {
    log.warn('first-year start check failed; the import is unaffected', {
      companyId,
      message: err instanceof Error ? err.message : String(err),
    })
    return {
      warnings: ['Räkenskapsårets startdatum kunde inte jämföras med Bolagsverkets uppgifter. ' +
        'Är det företagets första räkenskapsår, kontrollera startdatumet innan året stängs.'],
      notices: [makeNotice('sie_first_year_start_not_checked', 'action')],
    }
  }
}

/**
 * The file's vouchers on the company's accounts. A template must name the
 * account the ledger uses, not the source system's; a voucher with a line on
 * an unmapped account was skipped by the import, so it teaches nothing.
 *
 * `bookedOrdinals` (a top-up of an imported year): the places in the file of
 * the vouchers this import booked. The others were in the books already.
 */
export function vouchersForLearning(
  vouchers: SIEVoucher[],
  mappings: AccountMapping[],
  bookedOrdinals?: ReadonlySet<number>,
): SIELearningVoucher[] {
  const target = new Map(mappings.filter((m) => m.targetAccount).map((m) => [m.sourceAccount, m.targetAccount]))
  const learnable: SIELearningVoucher[] = []
  for (const [ordinal, voucher] of vouchers.entries()) {
    const lines: SIETransactionLine[] = []
    for (const line of voucher.lines) {
      const account = target.get(line.account)
      if (!account) break
      lines.push({ ...line, account })
    }
    if (lines.length !== voucher.lines.length) continue
    learnable.push({ ...voucher, lines, ...(bookedOrdinals && !bookedOrdinals.has(ordinal) ? { alreadyInBooks: true } : {}) })
  }
  return learnable
}

export interface SIEImportLearningSummary {
  /** Templates written, or null when the step did not run or failed. */
  templates: number | null
  parties: SuggestSummary | null
  skipped?: 'not_a_completed_import' | 'no_vouchers'
}

/**
 * Never throws: the import is final when this runs.
 *
 * `deadline` (epoch ms): the party suggestions are not started after it. The
 * templates always run: the file's vouchers exist only in the invocation
 * that completed the job, so nothing can learn them later. The suggestions
 * read the ledger, which stays, so they can be run again
 * (POST /api/parties/suggest); nothing does that on its own, so skipping
 * them is reported as an error.
 */
export async function learnFromCompletedSIEImport(
  supabase: SupabaseClient,
  job: Pick<SIEJob, 'id' | 'company_id' | 'user_id' | 'execution_actor_id' | 'job_state' | 'job_kind'>,
  vouchers: SIELearningVoucher[],
  deadline?: number,
): Promise<SIEImportLearningSummary> {
  if (job.job_state !== 'completed' || (job.job_kind ?? 'import') !== 'import') {
    return { templates: null, parties: null, skipped: 'not_a_completed_import' }
  }
  if (vouchers.length === 0) return { templates: null, parties: null, skipped: 'no_vouchers' }

  let templates: number | null = null
  try {
    templates = await populateTemplatesFromSieVouchers(supabase, job.company_id, vouchers)
  } catch (err) {
    log.warn('counterparty templates were not learned from the SIE import; the import is unaffected', {
      companyId: job.company_id,
      importId: job.id,
      message: err instanceof Error ? err.message : String(err),
    })
  }

  // Suggested parties only: nothing is confirmed on the user's behalf.
  let parties: SuggestSummary | null = null
  try {
    if (deadline !== undefined && Date.now() >= deadline) {
      log.error('parties were not suggested after the SIE import: the run was out of time', {
        alert: true,
        companyId: job.company_id,
        importId: job.id,
      })
    } else {
      parties = await suggestPartiesForCompany(supabase, job.company_id, job.execution_actor_id ?? job.user_id)
    }
  } catch (err) {
    log.warn('parties were not suggested after the SIE import; the import is unaffected', {
      companyId: job.company_id,
      importId: job.id,
      message: err instanceof Error ? err.message : String(err),
    })
  }

  log.info('SIE import learning', {
    companyId: job.company_id,
    importId: job.id,
    templates,
    partiesCreated: parties?.created ?? null,
    partiesAttached: parties?.attached ?? null,
  })
  return { templates, parties }
}
