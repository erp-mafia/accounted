/**
 * What an inventarie may cost and still be a cost at once: half a prisbasbelopp.
 *
 * IL 18 kap. 4 §: "Med mindre värde avses att anskaffningsvärdet exklusive
 * mervärdesskatt understiger ett halvt prisbasbelopp." At the limit itself the
 * purchase is an inventarie to capitalise, unless it lasts three years at most
 * (the same section), which only a person can say. Its VAT is left out whether
 * it is deducted or not (prop. 2008/09:129 p. 13).
 *
 * Which year's is the law's to say, IL 2 kap. 27 §: the prisbasbelopp "som
 * gällde för det kalenderår då beskattningsåret gick ut", and a company's
 * beskattningsår is its räkenskapsår (IL 1 kap. 13 and 15 §§). So a purchase is
 * held against the calendar year its räkenskapsår ends in, not against the year
 * of a date on it: the government was asked for the day of the purchase instead
 * and declined (prop. 2008/09:129 p. 9-10).
 */
import { ISO_DATE_RE } from '@/lib/invariants/iso-date'
import { roundOre } from '@/lib/money'
import { HIGHEST_VAT_RATE, vatWithinGrossCeiling } from './gross-split'

/**
 * The prisbasbelopp per calendar year, in kronor, as the government's
 * regulation for that year sets it: "Prisbasbeloppet och det förhöjda
 * prisbasbeloppet ... ska vara 48 300 kronor respektive 49 300 kronor för år
 * 2022" (SFS 2021:866). Each regulation is quoted in
 * __tests__/capitalization-limit.test.ts, which holds this table to it.
 */
const PRISBASBELOPP: Readonly<Record<number, number>> = {
  2009: 42_800, // SFS 2008:753
  2010: 42_400, // SFS 2009:924
  2011: 42_800, // SFS 2010:1132
  2012: 44_000, // SFS 2011:1015
  2013: 44_500, // SFS 2012:558
  2014: 44_400, // SFS 2013:715
  2015: 44_500, // SFS 2014:1053
  2016: 44_300, // SFS 2015:536
  2017: 44_800, // SFS 2016:863
  2018: 45_500, // SFS 2017:865
  2019: 46_500, // SFS 2018:1549
  2020: 47_300, // SFS 2019:572
  2021: 47_600, // SFS 2020:764
  2022: 48_300, // SFS 2021:866
  2023: 52_500, // SFS 2022:1398
  2024: 57_300, // SFS 2023:532
  2025: 58_800, // SFS 2024:663
  2026: 59_200, // SFS 2025:872
  2027: 59_600, // SFS 2026:1779
}

/** Lag (2009:547), which made the limit half a prisbasbelopp, applies to beskattningsår that begin after 31 December 2008. */
const FIRST_DAY_OF_THE_LIMIT = '2009-01-01'

/**
 * The years with a known amount. lib/salary/__tests__/rates-calendar.test.ts
 * fails CI once next year is due (PAYROLL_RATES_DUE) and still absent.
 */
export const CAPITALIZATION_THRESHOLD_YEARS: ReadonlySet<number> = new Set(
  Object.keys(PRISBASBELOPP).map(Number),
)

/**
 * Half the prisbasbelopp of one calendar year, null for a year not in the
 * table. A figure, not an answer about a purchase: which year counts is
 * capitalizationLimit's to say.
 */
export function getCapitalizationThreshold(year: number): number | null {
  return CAPITALIZATION_THRESHOLD_YEARS.has(year) ? PRISBASBELOPP[year] / 2 : null
}

/** A räkenskapsår as fiscal_periods has it. */
export interface RecordedFiscalYear {
  period_start: string
  period_end: string
}

/**
 * The limit a purchase is held against, in kronor, by its cost without VAT
 * (costWithoutVat): below it the purchase may be a cost at once, from it up it
 * is an inventarie to capitalise. Null when no limit is known: the caller leaves
 * the choice to a person.
 *
 * `dates` are the purchase's, its document's and the day it is booked. They can
 * lie in two räkenskapsår (bought in December, paid in January), and the lower
 * of the two limits is right whichever of them the purchase belongs to.
 *
 * `fiscalYears` are the company's own, as many as the caller has. A date in none
 * of them gets the lowest limit of the years its räkenskapsår could end in: one
 * runs for at most 18 months (BFL 3 kap. 3 §).
 */
export function capitalizationLimit(
  dates: ReadonlyArray<string | null | undefined>,
  fiscalYears: readonly RecordedFiscalYear[],
): number | null {
  return lowest(dates.flatMap((date) => (date && ISO_DATE_RE.test(date) ? [limitOn(date, fiscalYears)] : [])))
}

/**
 * What a purchase cost without its VAT: what was paid, less the VAT its document
 * states.
 *
 * VAT that does not fit in the payment (vatWithinGrossCeiling) is the VAT on more
 * than the payment: a part of the price was paid before, or the sum was rounded
 * down. The purchase then cost four times its VAT, the least such VAT can be on,
 * since no rate is above 25 %.
 */
export function costWithoutVat(paid: number, vat: number): number {
  return roundOre(vatWithinGrossCeiling(vat, paid) ? paid - vat : vat / HIGHEST_VAT_RATE)
}

function limitOn(date: string, fiscalYears: readonly RecordedFiscalYear[]): number | null {
  const bought = Number(date.slice(0, 4))
  const recorded = fiscalYears.find((year) => year.period_start <= date && date <= year.period_end)
  if (!recorded) return lowest([bought, bought + 1, bought + 2].map((end) => limitOfYearEndingIn(end, bought)))
  if (recorded.period_start < FIRST_DAY_OF_THE_LIMIT) return null
  return limitOfYearEndingIn(Number(recorded.period_end.slice(0, 4)), bought)
}

/**
 * The prisbasbelopp of the year a räkenskapsår ends in may not be set yet when
 * something is bought in it: it is set the autumn before. Until then the newest
 * known one is the guide, never one from before the purchase: "kan de som
 * riktlinje använda det prisbasbelopp som gällde för året dessförinnan" (prop.
 * 2008/09:129 p. 9).
 */
function limitOfYearEndingIn(end: number, bought: number): number | null {
  for (let year = end; year >= bought; year--) {
    const limit = getCapitalizationThreshold(year)
    if (limit !== null) return limit
  }
  return null
}

/** The lowest of them, null when there is none or one of them is not known. */
function lowest(limits: ReadonlyArray<number | null>): number | null {
  return limits.length > 0 && limits.every((limit) => limit !== null) ? Math.min(...limits) : null
}
