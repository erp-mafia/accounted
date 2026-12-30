import type { SupabaseClient } from '@supabase/supabase-js'
import { resolvePeriodLockForDate } from '@/lib/core/bookkeeping/period-status'
import { dbError } from '@/lib/errors/db-error'
import { mappingsToMap } from './account-mapper'
import { checkSIEImportAdmission } from './sie-admission'
import type { SIEAppendRefusal } from './sie-append'
import { voucherDate, type CheckedSIEJob } from './sie-jobs'
import { getEffectiveOpeningBalances } from './sie-parser'
import type { SIEVoucher } from './types'

/**
 * Whether the import would find earlier bookkeeping, and so leave the file's
 * opening balance out: the rule start_sie_import_job seals in the job, asked
 * with the year's own last day.
 */
export async function priorActivity(supabase: SupabaseClient, companyId: string, periodId: string | null, fileYearEnd: string): Promise<boolean> {
  let yearEnd = fileYearEnd
  if (periodId) {
    const { data, error } = await supabase.from('fiscal_periods').select('period_end')
      .eq('company_id', companyId).eq('id', periodId).single()
    if (error) throw dbError(error, 'SIE lock date: the fiscal year could not be read')
    yearEnd = (data as { period_end: string }).period_end
  }
  const { data, error } = await supabase.rpc('sie_import_prior_activity', {
    p_company_id: companyId, p_period_end: yearEnd, p_supersedes_import_id: null,
  })
  if (error) throw dbError(error, 'SIE lock date: earlier bookkeeping could not be read')
  return data === true
}

/**
 * The vouchers the import leaves out because an account on them has no target.
 * checkSIEJob let the file through, so none of them moves a balance
 * (sie-amounts-without-target.ts).
 */
function vouchersWithoutTarget({ parsed, mappings }: Pick<CheckedSIEJob, 'parsed' | 'mappings'>): SIEVoucher[] {
  const targets = mappingsToMap(mappings)
  return parsed.vouchers.filter((voucher) => voucher.lines.some((line) => !targets.get(line.account)))
}

/**
 * The refusal of an import whose first date is behind the company lock date,
 * or null. Without it the job starts, holds the fiscal year and stops at the
 * database's own lock on the first voucher it writes, half done, until the
 * person works out why. An append is refused by its plan (lockDateRefusal,
 * sie-append.ts) and a replacement by its RPC, so neither is asked here.
 *
 * What the year already holds is said first: a file sent again, or a year
 * that is already imported, has its own answer from the job's start, which
 * unlocking would not change.
 */
export async function sieLockDateRefusal(
  supabase: SupabaseClient, companyId: string, checked: CheckedSIEJob,
): Promise<SIEAppendRefusal | null> {
  const { parsed, options, appendPlan } = checked
  if (appendPlan || options.onExistingPeriod === 'replace') return null
  const lockedThrough = async (date: string): Promise<string | null> => {
    const { layer, status } = await resolvePeriodLockForDate(supabase, companyId, date)
    if (status.lookup_failed) throw new Error('SIE import: the company lock date could not be read')
    return layer === 'company_lock_date' ? status.lock_date ?? date : null
  }

  // A voucher without an amount, or on an account without a target, is left out of the import, whatever its date.
  const leftOut = new Set(vouchersWithoutTarget(checked))
  const firstVoucher = options.importTransactions
    ? parsed.vouchers.filter((voucher) => voucher.lines.some((line) => line.amount !== 0) && !leftOut.has(voucher)).map(voucherDate).sort()[0] : undefined
  // checkSIEJob refuses a file without a resolvable year.
  const year = { start: parsed.stats.fiscalYearStart!, end: parsed.stats.fiscalYearEnd! }
  const opens = options.importOpeningBalances && getEffectiveOpeningBalances(parsed).balances.length > 0
  const first = opens ? year.start : firstVoucher
  if (!first) return null
  let through = await lockedThrough(first)
  if (!through) return null

  const admission = await checkSIEImportAdmission(supabase, companyId, year, {
    importOpeningBalances: options.importOpeningBalances, createFiscalPeriod: options.createFiscalPeriod,
  })
  const { fiscalYear } = admission
  if (admission.refusal || fiscalYear.verdict === 'conflict' || fiscalYear.verdict === 'invalid') return null
  // After earlier bookkeeping the file's opening balance is not booked.
  const opening = opens && !await priorActivity(supabase, companyId, fiscalYear.verdict === 'match' ? fiscalYear.periodId : null, year.end)
  if (opens && !opening) {
    through = firstVoucher ? await lockedThrough(firstVoucher) : null
    if (!through) return null
  }
  const date = opening ? year.start : firstVoucher!
  // By its rows' months (sie-voucher-months.ts) a voucher is booked on another day than the file's.
  const behind = opening ? 'filens ingående balans bokförs' : 'filens första verifikation bokförs'
  return {
    code: 'SIE_IMPORT_PERIOD_LOCKED',
    message: `Bokföringen är låst t.o.m. ${through}, och ${behind} ${date}. Ingenting har importerats. ` +
      'Lås upp under Inställningar > Bokföring (Bokföring låst t.o.m.) och försök igen. Lås bokföringen igen när importen är klar.',
    details: { locked_through: through, ...(opening ? { opening_balance_date: date } : { first_voucher_date: date }) },
  }
}
