/**
 * Fyllnadsinbetalning for a räkenskapsår that has ended (GitHub #3652): the
 * slutlig skatt the books give the year against the debiterad F-skatt, and
 * what to pay in by the two fyllnadsinbetalning days so no kostnadsränta runs.
 *
 * - The tax: bolagsskatt on the överskott the INK2 engine reads from the books
 *   (INK2 1.1, IL 65 kap. 10 §), less the skattereduktion för gåva the company
 *   has entered (bolagsskattAfterGift), plus särskild löneskatt on the
 *   underlag in INK2 1.4. A negative underlag (1.5) is not set off here: the
 *   särskild löneskatt is then left out and said so.
 * - The debiterad F-skatt: the preliminärskatt the synced skattekonto debits
 *   for the beskattningsår's förfallodagar (fSkattPaymentWindow,
 *   debitedPreliminaryTaxBetween), else the monthly amount the company states
 *   times the months it is paid in.
 * - The days: no kostnadsränta runs on a kvarskatt paid in by the 12th of the
 *   second month after the beskattningsår, and none on up to 30 000 kr of it
 *   paid in by the 3rd of the fifth month (SFL 65 kap. 4 § andra stycket and
 *   6 §), the dates of the fyllnadsinbetalning deadline rows
 *   (fyllnadsinbetalningDays), moved to a banking day as the rows are.
 *
 * An estimate: the books as they stand, preliminary until the räkenskapsår is
 * closed. It books and files nothing; a fyllnadsinbetalning is an ordinary
 * payment to the skattekonto.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { isEntityType, usesInk2 } from '@/lib/company/entity-type'
import { SLP_RATE } from '@/lib/bookkeeping/slp-lines'
import { bolagsskattAfterGift } from '@/lib/reports/ink2/corporate-tax'
import { generateINK2Declaration } from '@/lib/reports/ink2/ink2-engine'
import { ink2SlutligSkattFigures } from '@/lib/reports/ink2/tax-computation'
import { fSkattPaymentWindow, fyllnadsinbetalningDays, type DeadlineDay } from './deadline-config'
import { getNextBankingDay } from './swedish-holidays'
import { debitedPreliminaryTaxBetween, type SkattekontoRowForDeadlines } from './skattekonto-decided-charges'

/** The part of a kvarskatt that is free of kostnadsränta until the 3rd of the fifth month (SFL 65 kap. 4 § andra stycket). */
export const KVARSKATT_INTEREST_FREE_KR = 30_000

export interface FyllnadsinbetalningEstimate {
  fiscalYear: { id: string; name: string; start: string; end: string }
  /** The books as they stand: true until the räkenskapsår is closed. */
  preliminary: boolean
  /** Bolagsskatt on INK2 1.1 less the skattereduktion för gåva (1.16), whole kronor. */
  bolagsskatt: number
  /** Särskild löneskatt on INK2 1.4, whole kronor; null when 1.5 holds a negative underlag. */
  sarskildLoneskatt: number | null
  /** bolagsskatt plus the särskild löneskatt computed. */
  estimatedTax: number
  /** The year's debiterad F-skatt, and where it was read; null when neither the skattekonto nor the settings tell. */
  debited: { amount: number; source: 'skattekonto' | 'stated' } | null
  /** estimatedTax less the debited F-skatt (negative: more debited than the tax); null without a debited figure. */
  remaining: number | null
  /** What to pay in by the 12th of the second month: the part over 30 000 kr. */
  over30k: { amount: number; dueDate: string }
  /** What to pay in by the 3rd of the fifth month: the rest, at most 30 000 kr. */
  rest: { amount: number; dueDate: string }
}

/** A remaining kvarskatt split over the two days: the part over 30 000 kr first, up to 30 000 kr by the later day. */
export function fyllnadsinbetalningSplit(remaining: number | null): { over30k: number; rest: number } {
  if (remaining === null || remaining <= 0) return { over30k: 0, rest: 0 }
  return {
    over30k: roundOre(Math.max(0, remaining - KVARSKATT_INTEREST_FREE_KR)),
    rest: roundOre(Math.min(remaining, KVARSKATT_INTEREST_FREE_KR)),
  }
}

/** The estimate from the declaration's figures and the debited F-skatt. */
export function buildFyllnadsinbetalningEstimate(input: {
  fiscalYear: { id: string; name: string; start: string; end: string; isClosed: boolean }
  /** INK2 1.1 överskott (7104). */
  surplus: number
  /** INK2 1.4 underlag för särskild löneskatt (7132) and 1.5 negativt underlag (7133). */
  slpUnderlag: number
  slpNegativtUnderlag: number
  /** The underlag för skattereduktion gåva the year claims; none when left out. */
  gavaUnderlag?: number
  debited: { amount: number; source: 'skattekonto' | 'stated' } | null
  dueDates: { over30k: string; rest: string }
}): FyllnadsinbetalningEstimate {
  const bolagsskatt = bolagsskattAfterGift(input.surplus, input.gavaUnderlag ?? 0).tax
  const sarskildLoneskatt = input.slpNegativtUnderlag > 0
    ? null
    : Math.round(Math.max(0, input.slpUnderlag) * SLP_RATE)
  const estimatedTax = bolagsskatt + (sarskildLoneskatt ?? 0)
  const remaining = input.debited === null ? null : roundOre(estimatedTax - input.debited.amount)
  const split = fyllnadsinbetalningSplit(remaining)
  const { isClosed, ...fiscalYear } = input.fiscalYear
  return {
    fiscalYear,
    preliminary: !isClosed,
    bolagsskatt,
    sarskildLoneskatt,
    estimatedTax,
    debited: input.debited,
    remaining,
    over30k: { amount: split.over30k, dueDate: input.dueDates.over30k },
    rest: { amount: split.rest, dueDate: input.dueDates.rest },
  }
}

/** A deadline day moved to the next banking day, as the deadline rows carry it (YYYY-MM-DD). */
function bankingDayIso(day: DeadlineDay): string {
  // Local noon: the day never shifts whatever the process time zone is.
  const due = getNextBankingDay(new Date(day.year, day.month, day.day, 12))
  return `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')}`
}

/** The months from `from` through `to` (YYYY-MM-DD) that are not before `firstDue`'s month. */
function statedMonths(from: string, to: string, firstDue: string | null): number {
  let count = 0
  let year = Number(from.slice(0, 4))
  let month = Number(from.slice(5, 7))
  const last = to.slice(0, 7)
  const first = firstDue?.slice(0, 7) ?? null
  for (;;) {
    const ym = `${year}-${String(month).padStart(2, '0')}`
    if (ym > last) return count
    if (first === null || ym >= first) count++
    month++
    if (month > 12) {
      month = 1
      year++
    }
  }
}

interface FiscalPeriodRow {
  id: string
  name: string
  period_start: string
  period_end: string
}

/**
 * The estimate for `fiscalPeriodId`, or, without one, for the latest
 * räkenskapsår that has ended whose later fyllnadsinbetalning day is still
 * ahead. Null for a form that files no INK2 (an enskild firma, a förening on
 * INK3) and when no such räkenskapsår exists; 'not_found' for a
 * fiscalPeriodId the company does not have; 'not_ended' for one that has not
 * ended yet: the books of a running year are not the year's result, and no
 * projection of the rest of it is made.
 */
export async function loadFyllnadsinbetalningEstimate(
  supabase: SupabaseClient,
  companyId: string,
  options: { fiscalPeriodId?: string; todayIso: string },
): Promise<FyllnadsinbetalningEstimate | null | 'not_found' | 'not_ended'> {
  const { data: settings, error: settingsError } = await supabase
    .from('company_settings')
    .select('entity_type, preliminary_tax_monthly, preliminary_tax_first_due_date')
    .eq('company_id', companyId)
    .maybeSingle()
  if (settingsError) throw settingsError
  const entityType = settings?.entity_type
  if (!isEntityType(entityType) || !usesInk2(entityType)) return null

  let period: FiscalPeriodRow | null = null
  let dueDates: { over30k: string; rest: string } | null = null
  const daysOf = (row: FiscalPeriodRow) => {
    const days = fyllnadsinbetalningDays(Number(row.period_end.slice(5, 7)), Number(row.period_end.slice(0, 4)), { entity_type: entityType })
    return { over30k: bankingDayIso(days.over30k), rest: bankingDayIso(days.rest) }
  }
  if (options.fiscalPeriodId) {
    const { data, error } = await supabase
      .from('fiscal_periods')
      .select('id, name, period_start, period_end')
      .eq('company_id', companyId)
      .eq('id', options.fiscalPeriodId)
      .maybeSingle()
    if (error) throw error
    if (!data) return 'not_found'
    period = data as FiscalPeriodRow
    if (period.period_end >= options.todayIso) return 'not_ended'
    dueDates = daysOf(period)
  } else {
    const { data, error } = await supabase
      .from('fiscal_periods')
      .select('id, name, period_start, period_end')
      .eq('company_id', companyId)
      .lt('period_end', options.todayIso)
      .order('period_end', { ascending: false })
      .limit(3)
    if (error) throw error
    for (const row of (data ?? []) as FiscalPeriodRow[]) {
      const days = daysOf(row)
      if (days.rest >= options.todayIso) {
        period = row
        dueDates = days
        break
      }
    }
    if (!period || !dueDates) return null
  }

  const declaration = await generateINK2Declaration(supabase, companyId, period.id)
  const window = fSkattPaymentWindow(Number(period.period_end.slice(5, 7)), Number(period.period_end.slice(0, 4)), { entity_type: entityType })
  const rows = await fetchAllRows<SkattekontoRowForDeadlines>(({ from, to }) =>
    supabase
      .from('skattekonto_transactions')
      .select('status, transaktionsdatum, forfallodatum, ranteberakningsdatum, transaktionstext, belopp_skatteverket')
      .eq('company_id', companyId)
      .or(
        `and(status.eq.booked,transaktionsdatum.gte.${window.from},transaktionsdatum.lte.${window.to}),` +
        `and(status.eq.upcoming,forfallodatum.gte.${window.from},forfallodatum.lte.${window.to})`,
      )
      .order('id', { ascending: true })
      .range(from, to),
  )
  const fromSkattekonto = debitedPreliminaryTaxBetween(rows, window.from, window.to)
  const monthly = Number(settings?.preliminary_tax_monthly ?? 0)
  // The skattekonto's preliminärskatt first; else the amount the company
  // states; else a skattekonto that shows the year's other charges and no
  // preliminärskatt has debited none.
  const debited = fromSkattekonto !== null
    ? { amount: fromSkattekonto, source: 'skattekonto' as const }
    : monthly > 0
      ? { amount: roundOre(monthly * statedMonths(window.from, window.to, settings?.preliminary_tax_first_due_date ?? null)), source: 'stated' as const }
      : rows.length > 0
        ? { amount: 0, source: 'skattekonto' as const }
        : null

  return buildFyllnadsinbetalningEstimate({
    fiscalYear: declaration.fiscalYear,
    ...ink2SlutligSkattFigures(declaration.ink2),
    gavaUnderlag: declaration.gavaUnderlag,
    debited,
    dueDates,
  })
}
