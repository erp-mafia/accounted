import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysIso } from '@/lib/dates/iso'
import { postingPort } from '@/lib/posting/port'
import { linkBasisColumns } from '@/lib/links/stamp'
import { cancelDraftEntry } from '@/lib/bookkeeping/engine'
import {
  BookkeepingDatabaseError,
  MonthlyCurrencyRevaluationExistsError,
  TargetPeriodClosedError,
  TargetPeriodLockedError,
} from '@/lib/bookkeeping/errors'
import { resolvePeriodStatusForDate } from '@/lib/core/bookkeeping/period-status'
import { createLogger } from '@/lib/logger'
import type { JournalEntry } from '@/types'
import {
  ClosingRateUnavailableError,
  currencyRevaluationBusinessEvent,
  monthEndHalvesLeftStanding,
  monthEndRevaluationStands,
  previewCurrencyRevaluation,
  readYearRevaluations,
  requireFxExposureScope,
  revaluationReversalLines,
  stornoMonthEndHalvesLeftStanding,
  type CurrencyRevaluationPreviewWithExclusions,
} from './currency-revaluation'
import { isMonthEnd } from './month-end-revaluation-shape'

export { isMonthEnd }

const log = createLogger('bookkeeping.currency-revaluation-monthly')

/**
 * Monthly currency revaluation, an option for a company that wants its
 * monthly reports at current rates (deferred in #523 until a K3 customer
 * asked; behind company_settings.fx_revaluation_monthly, default off).
 *
 * At a month end inside the financial year the open foreign-currency
 * receivables and payables are valued at that day's Riksbanken rate, the
 * difference against their original rate is booked to 3960/7960 exactly as
 * the balansdagen revaluation does, and the valuation is turned back on the
 * first day of the next month. The revaluation is always measured from the
 * original rate, so each month stands alone and the ledger never carries two
 * months at once.
 *
 * The återföring is an ordinary verifikat, the shape of the balansdag
 * revaluation's (syncCurrencyRevaluationReversals): source_type
 * currency_revaluation, the revaluation it turns back in source_id, every
 * line on the opposite side. Not a storno: the valuation was right on the
 * month end, and a rättelse (BFL 5 kap. 5 §; BFNAR 2013:2 punkt 2.17-2.18) is
 * the correction of a bokföringspost that was wrong. ÅRL 4 kap. 13 § and K3
 * 30.3 value monetary items at the balansdag; valuing a month end as well is
 * the company's own periodbokslut, whose posts BFNAR 2013:2 (kommentaren
 * till punkt 2.19) lets it book under the rules for löpande bokföring.
 *
 * Both verifikat are drafted here and posted in one database transaction
 * (commit_monthly_currency_revaluation), which also reads, under the company
 * lock, whether the month end is booked already: both or neither, and one
 * pair per month end however many requests arrive at once. Only that door
 * posts the pair's drafts: the generic commit refuses them
 * (month-end-revaluation-shape.ts), so a draft a killed run left behind is
 * never posted alone. The revaluation stays posted; the year-end close's own
 * revaluation and its återföring tell a month's pair apart by the återföring
 * in the same year (revaluationsTurnedBackInYear).
 *
 * The pair stands or goes whole. When one half has been stornoed by hand,
 * the other is stornoed too (stornoMonthEndHalvesLeftStanding): here, on its
 * own date, before the month end is booked again; and by the year's
 * revaluation, on the balansdag, before the balansdag is valued. A pair
 * stornoed whole leaves the month end free to be booked again. Either door
 * stornoes only once nothing is left to refuse on, here also every date the
 * run writes on: a refused run posts nothing. A half is never corrected on
 * its own (MonthlyRevaluationCorrectionRefusedError), and a storno of one by
 * hand keeps its own date (MonthlyRevaluationStornoRefusedError).
 *
 * The balansdag itself is refused here: the year-end close values it and
 * keeps it (ÅRL 4 kap. 13 §).
 */

export class MonthlyRevaluationError extends Error {
  constructor(
    readonly code:
      | 'FX_MONTHLY_REVALUATION_NOT_ENABLED'
      | 'FX_MONTHLY_REVALUATION_DATE_INVALID'
      | 'FX_MONTHLY_REVALUATION_EXISTS',
    message: string,
  ) {
    super(message)
    this.name = 'MonthlyRevaluationError'
  }
}

export interface MonthlyRevaluationResult {
  entry: JournalEntry
  reversal: JournalEntry
  preview: CurrencyRevaluationPreviewWithExclusions
}

/** A month end strictly inside [periodStart, periodEnd): the balansdag belongs to the year-end close. */
export function assertMonthEndInsidePeriod(monthEnd: string, periodStart: string, periodEnd: string): void {
  if (!isMonthEnd(monthEnd) || monthEnd < periodStart || monthEnd >= periodEnd) {
    throw new MonthlyRevaluationError(
      'FX_MONTHLY_REVALUATION_DATE_INVALID',
      `${monthEnd} är inte ett månadsskifte före räkenskapsårets slut (${periodEnd})`,
    )
  }
}

export async function executeMonthlyCurrencyRevaluation(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  monthEnd: string,
  userId: string,
): Promise<MonthlyRevaluationResult | null> {
  const { data: settings, error: settingsError } = await supabase
    .from('company_settings')
    .select('fx_revaluation_monthly')
    .eq('company_id', companyId)
    .maybeSingle()
  if (settingsError) throw new BookkeepingDatabaseError('check_existing_revaluation', settingsError.message)
  if (!settings?.fx_revaluation_monthly) {
    throw new MonthlyRevaluationError('FX_MONTHLY_REVALUATION_NOT_ENABLED', 'Månadsvis valutaomvärdering är inte påslagen')
  }

  const { data: period, error: periodError } = await supabase
    .from('fiscal_periods')
    .select('period_start, period_end')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .single()
  if (periodError || !period) throw new BookkeepingDatabaseError('check_existing_revaluation', periodError?.message ?? 'not found')
  assertMonthEndInsidePeriod(monthEnd, period.period_start, period.period_end)

  // One revaluation per month end while any half of its pair stands
  // (monthEndRevaluationStands), judged as the year will stand once the half
  // a storno by hand left alone is stornoed too: a month undone by stornoing
  // either half can be booked again. Read here to answer at once;
  // commit_monthly_currency_revaluation reads it again under the company
  // lock, in the transaction that posts, which is the claim.
  const year = await readYearRevaluations(supabase, companyId, fiscalPeriodId)
  const leftAlone = new Set(
    monthEndHalvesLeftStanding(year).filter((half) => half.monthEnd === monthEnd).map((half) => half.entry.id),
  )
  const inStep = year.map((row) => (leftAlone.has(row.id) ? { ...row, status: 'reversed' } : row))
  if (monthEndRevaluationStands(inStep, monthEnd)) throw monthEndBooked(monthEnd)

  const scope = await requireFxExposureScope(supabase, companyId)
  // The invoices only: valuing the valutakonton is the balansdag's (see
  // previewCurrencyRevaluation's cashAccounts).
  const preview = await previewCurrencyRevaluation(supabase, companyId, monthEnd, { scope, cashAccounts: false })
  if (preview.missingClosingRates.length > 0) throw new ClosingRateUnavailableError(preview.missingClosingRates)

  // Every date the run writes on takes a write before anything is posted, so
  // a refused run posts nothing: the storno of the half left alone, on its
  // own date, and the new pair, on the month end and the day after.
  const booksPair = preview.items.length > 0 && preview.lines.length > 0
  await assertRunDatesTakeWrites(supabase, companyId, [
    ...year.filter((row) => leftAlone.has(row.id)).map((row) => row.entry_date),
    ...(booksPair ? [monthEnd, addDaysIso(monthEnd, 1)] : []),
  ])

  // Nothing left to refuse on: the half left alone goes, on its own date,
  // also when nothing is open to value.
  await stornoMonthEndHalvesLeftStanding(supabase, companyId, userId, year, { monthEnd })
  if (!booksPair) return null

  const linkBasis = linkBasisColumns('user_created')
  const revaluationDraft = await postingPort.draftJournalEntry({
    supabase,
    companyId,
    userId,
    event: () => currencyRevaluationBusinessEvent({
      fiscalPeriodId,
      closingDate: monthEnd,
      netEffect: preview.netEffect,
      linkBasis,
    }),
    input: {
      fiscal_period_id: fiscalPeriodId,
      entry_date: monthEnd,
      description: `Omvärdering utländsk valuta ${monthEnd} (månadsskifte)`,
      source_type: 'currency_revaluation',
      voucher_series: 'A',
      lines: preview.lines,
    },
  })

  const reversalDate = addDaysIso(monthEnd, 1)
  let reversalDraft: JournalEntry
  try {
    reversalDraft = await postingPort.draftJournalEntry({
      supabase,
      companyId,
      userId,
      event: () => currencyRevaluationBusinessEvent({
        fiscalPeriodId,
        closingDate: reversalDate,
        netEffect: -preview.netEffect,
        linkBasis,
      }),
      input: {
        fiscal_period_id: fiscalPeriodId,
        entry_date: reversalDate,
        description: `Återföring omvärdering utländsk valuta ${monthEnd} (månadsskifte)`,
        source_type: 'currency_revaluation',
        source_id: revaluationDraft.id,
        voucher_series: 'A',
        lines: revaluationReversalLines(preview.lines),
      },
    })
  } catch (err) {
    // No återföring, so no revaluation either: the draft holds no number.
    await cancelDraftEntry(supabase, companyId, userId, revaluationDraft.id).catch((cancelError: unknown) => {
      log.error('monthly revaluation draft left behind after its återföring failed', cancelError as Error, {
        operation: 'commit_monthly_currency_revaluation.cleanup',
        companyId,
        entityType: 'journal_entry',
        entityId: revaluationDraft.id,
      })
    })
    throw err
  }

  try {
    const { entry, reversal } = await postingPort.commitSqlPosting({
      supabase,
      companyId,
      userId,
      fn: 'commit_monthly_currency_revaluation',
      args: [{ revaluation: revaluationDraft, reversal: reversalDraft }],
    })
    return { entry, reversal, preview }
  } catch (err) {
    if (err instanceof MonthlyCurrencyRevaluationExistsError) throw monthEndBooked(monthEnd)
    throw err
  }
}

/**
 * Refuses the run when a date it writes on takes no write: behind the company
 * lock date or in a locked or closed year (resolvePeriodStatusForDate, the
 * two layers the triggers enforce, failing closed). Asked before the run's
 * first write, so a refused run posts nothing; answered as a storno's or a
 * correction's target date is.
 */
async function assertRunDatesTakeWrites(supabase: SupabaseClient, companyId: string, dates: string[]): Promise<void> {
  for (const date of [...new Set(dates)].sort()) {
    const status = await resolvePeriodStatusForDate(supabase, companyId, date)
    if (status.status === 'closed') throw new TargetPeriodClosedError(date)
    if (status.status === 'locked') throw new TargetPeriodLockedError(date, status.lock_date)
  }
}

function monthEndBooked(monthEnd: string): MonthlyRevaluationError {
  return new MonthlyRevaluationError('FX_MONTHLY_REVALUATION_EXISTS', `Valutaomvärdering per ${monthEnd} finns redan`)
}
