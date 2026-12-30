import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { postingPort } from '@/lib/posting/port'
import { linkBasisColumns } from '@/lib/links/stamp'
import { cancelDraftEntry } from '@/lib/bookkeeping/engine'
import {
  BookkeepingDatabaseError,
  MonthlyCurrencyRevaluationExistsError,
  TargetPeriodClosedError,
  TargetPeriodLockedError,
} from '@/lib/bookkeeping/errors'
import { voucherStornoBusinessEvent } from '@/lib/bookkeeping/ledger-business-events'
import { resolvePeriodStatusForDate } from '@/lib/core/bookkeeping/period-status'
import { createLogger } from '@/lib/logger'
import type { JournalEntry } from '@/types'
import {
  assertRevaluationDayOver,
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
  type YearRevaluationRow,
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
 * the other is stornoed too: here, on its own date, in the transaction that
 * posts the new pair (the storno's draft handed to
 * commit_monthly_currency_revaluation, which posts it first), so a pair
 * refused or failed takes the storno back with it; and by the year's
 * revaluation, on the balansdag, before the balansdag is valued
 * (stornoMonthEndHalvesLeftStanding). A pair stornoed whole, each half on
 * its own date, leaves the month end free to be booked again. Every date
 * the run writes on is asked first: a refused run posts nothing. A half is
 * never corrected on its own (MonthlyRevaluationCorrectionRefusedError),
 * and a storno of one by hand keeps its own date
 * (MonthlyRevaluationStornoRefusedError).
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
  assertRevaluationDayOver(monthEnd)

  let preview: CurrencyRevaluationPreviewWithExclusions | undefined
  for (let attempt = 1; ; attempt += 1) {
    // One revaluation per month end while its pair leaves anything in the
    // ledger (monthEndRevaluationStands), judged as the year will stand once
    // the halves a storno by hand left alone are stornoed too, each on its
    // own date: a month undone by stornoing either half can be booked again.
    // Read here to answer at once; commit_monthly_currency_revaluation reads
    // it again under the company lock, in the transaction that posts, which
    // is the claim.
    const year = await readYearRevaluations(supabase, companyId, fiscalPeriodId)
    const leftAlone = monthEndHalvesLeftStanding(year)
      .filter((half) => half.monthEnd === monthEnd)
      .map((half) => half.entry)
    const leftAloneIds = new Set(leftAlone.map((entry) => entry.id))
    const inStep = year.map((row) =>
      leftAloneIds.has(row.id) ? { ...row, status: 'reversed', stornoed_on: row.entry_date } : row,
    )
    if (monthEndRevaluationStands(inStep, monthEnd)) throw monthEndBooked(monthEnd)

    if (preview === undefined) {
      const scope = await requireFxExposureScope(supabase, companyId)
      // The invoices only: valuing the valutakonton is the balansdag's (see
      // previewCurrencyRevaluation's cashAccounts).
      preview = await previewCurrencyRevaluation(supabase, companyId, monthEnd, { scope, cashAccounts: false })
      if (preview.missingClosingRates.length > 0) throw new ClosingRateUnavailableError(preview.missingClosingRates)
    }

    // Every date the run writes on takes a write before anything is
    // written, so a refused run posts nothing: the storno of each half left
    // alone, on its own date, and the new pair, on the month end and the day
    // after.
    const booksPair = preview.items.length > 0 && preview.lines.length > 0
    await assertRunDatesTakeWrites(supabase, companyId, [
      ...leftAlone.map((entry) => entry.entry_date),
      ...(booksPair ? [monthEnd, addDaysIso(monthEnd, 1)] : []),
    ])

    // Nothing open to value: the halves left alone go, each on its own date.
    if (!booksPair) {
      await stornoMonthEndHalvesLeftStanding(supabase, companyId, userId, year, { monthEnd })
      return null
    }

    try {
      const { entry, reversal } = await bookMonthEndPair(supabase, companyId, userId, fiscalPeriodId, monthEnd, preview, leftAlone)
      return { entry, reversal, preview }
    } catch (err) {
      if (err instanceof MonthlyCurrencyRevaluationExistsError) throw monthEndBooked(monthEnd)
      // The pair changed between the read above and the claim: read again.
      if (attempt < PAIR_ATTEMPTS && isPairChangedRefusal(err)) continue
      throw err
    }
  }
}

/** How many times the run reads the year again when the pair changed under it. */
const PAIR_ATTEMPTS = 3

/**
 * commit_monthly_currency_revaluation's refusal of storno drafts that are
 * not the halves of the month end's pair left standing alone, as read
 * under its company lock: the pair changed since the run read the year
 * (FX_MONTHLY_REVALUATION_PAIR_CHANGED, migration 20261212160200).
 */
function isPairChangedRefusal(err: unknown): boolean {
  return (
    err instanceof BookkeepingDatabaseError &&
    err.pgCode === 'PT409' &&
    err.cause === 'FX_MONTHLY_REVALUATION_PAIR_CHANGED'
  )
}

/**
 * Drafts the month end's revaluation, its återföring of the next day and
 * the storno of each half of the month end's old pair left standing alone,
 * on its own date, and posts them all in one transaction
 * (commit_monthly_currency_revaluation): the stornoes first, then the pair.
 * The pair is drafted first, so a draft that cannot be made (an account no
 * longer active) stops the run before any storno is drafted. A draft that
 * fails, and every draft the door refuses, leaves the drafts cancelled:
 * none holds a number.
 */
async function bookMonthEndPair(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  fiscalPeriodId: string,
  monthEnd: string,
  preview: CurrencyRevaluationPreviewWithExclusions,
  leftAlone: YearRevaluationRow[],
): Promise<{ entry: JournalEntry; reversal: JournalEntry }> {
  const linkBasis = linkBasisColumns('user_created')
  const reversalDate = addDaysIso(monthEnd, 1)
  const drafts: JournalEntry[] = []
  let pair: { revaluation: JournalEntry; reversal: JournalEntry; repairs: JournalEntry[] }
  try {
    const revaluation = await postingPort.draftJournalEntry({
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
    drafts.push(revaluation)
    const reversal = await postingPort.draftJournalEntry({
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
        source_id: revaluation.id,
        voucher_series: 'A',
        lines: revaluationReversalLines(preview.lines),
      },
    })
    drafts.push(reversal)
    const repairs: JournalEntry[] = []
    for (const half of leftAlone) {
      const repair = await postingPort.reverseJournalEntry({
        supabase,
        companyId,
        userId,
        entryId: half.id,
        options: { monthEndPairRepairDraft: true },
        event: () => voucherStornoBusinessEvent({ entryId: half.id, occurredOn: todayIsoStockholm(), linkBasis }),
        role: 'reversal',
      })
      drafts.push(repair)
      repairs.push(repair)
    }
    pair = { revaluation, reversal, repairs }
  } catch (err) {
    // No pair, so no storno either: the drafts hold no number.
    for (const draft of drafts) {
      await cancelDraftEntry(supabase, companyId, userId, draft.id).catch((cancelError: unknown) => {
        log.error('monthly revaluation draft left behind after another draft of the run failed', cancelError as Error, {
          operation: 'commit_monthly_currency_revaluation.cleanup',
          companyId,
          entityType: 'journal_entry',
          entityId: draft.id,
        })
      })
    }
    throw err
  }

  return postingPort.commitSqlPosting({
    supabase,
    companyId,
    userId,
    fn: 'commit_monthly_currency_revaluation',
    args: [pair],
  })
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
