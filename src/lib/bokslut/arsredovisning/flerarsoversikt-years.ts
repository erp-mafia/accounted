/**
 * The years of the flerårsöversikt that are not in the books, and what the
 * person states for them.
 *
 * The table shows the year and the three before it (BFNAR 2016:10 punkt 5.5).
 * K3 leaves the number open: normally four to five years, BFNAR 2012:1
 * kapitel 3, the kommentar to ÅRL 6 kap. 1 §. The year and the comparison
 * year are the statements' own columns: the comparison year has to be in
 * Accounted with an amount for every post (ÅRL 3 kap. 5 §), and a figure the
 * overview repeats from it must be the same one (TA §2.7.3). So the years a
 * person can state are the two before the comparison year, each ending the
 * day before the next one starts. A year with figures in the books is never
 * one of them.
 *
 * One rule (missingOverviewYears) says which years those are. The report
 * prints by it, the editor offers by it and a save is refused by it.
 */
import { checkPeriodDuration } from '@/lib/bookkeeping/validate-period-duration'
import { fiscalYearName } from '@/lib/bookkeeping/suggest-fiscal-period'
import { pickPreviousFiscalPeriod } from '@/lib/core/bookkeeping/period-service'
import { addDaysIso, addMonthsIso } from '@/lib/dates/iso'
import type { StatedOverviewYear } from './stated-overview-year'
import type { FlerarsoversiktRow } from './types'

/** The years before the comparison year the table has room for: four columns with the year itself and the comparison year. */
const STATED_OVERVIEW_YEARS_MAX = 2

/** A räkenskapsår in Accounted before the report's own. */
export interface RecordedOverviewYear {
  id: string
  name: string
  period_start: string
  period_end: string
  /** The books give the year's figures (or could not be read just now): never typed over. */
  has_figures: boolean
  /** The company's first räkenskapsår: no year came before it. */
  first: boolean
}

/** A year the table has room for whose figures are not in the books. */
export interface MissingOverviewYear {
  name: string
  period_start: string
  period_end: string
  /** The year is in Accounted without figures, so its dates are its own. */
  recorded: boolean
  /** What the person has stated for it; null for the next year that can be stated. */
  stated: StatedOverviewYear | null
}

export interface OverviewYearsState {
  /** The missing years, newest first: those stated, then the next one that can be. */
  missing: MissingOverviewYear[]
  /**
   * The year before the report's own is not in Accounted, though the books
   * show that there was one. It comes into Accounted first: its amounts are
   * the comparison column of the whole report.
   */
  previous_year_missing: boolean
  /** The stated years the report does not print, newest first (unplacedOverviewYears): they can only be taken away. */
  unplaced: StatedOverviewYear[]
  /** The years in Accounted before the report's own that the rule reads, newest first. */
  recorded: RecordedOverviewYear[]
}

type ReportYear = Parameters<typeof pickPreviousFiscalPeriod>[0]

/** The newest recorded year that ended before this day: a stated year starts after it. */
function lastRecordedBefore(recorded: readonly RecordedOverviewYear[], end: string): RecordedOverviewYear | undefined {
  return recorded.find((year) => year.period_end < end)
}

/**
 * The missing years, newest first, going back from the comparison year: a
 * year with figures in the books is passed, a stated one is taken when its
 * dates fit, and the walk ends at the first one not stated, at the company's
 * first year or at the fourth column. `recorded` is newest first.
 */
export function missingOverviewYears(
  report: ReportYear,
  recorded: readonly RecordedOverviewYear[],
  stated: readonly StatedOverviewYear[],
): MissingOverviewYear[] {
  const missing: MissingOverviewYear[] = []
  let next: { period_start: string; first: boolean } | null = pickPreviousFiscalPeriod(report, recorded)
  for (let column = 0; column < STATED_OVERVIEW_YEARS_MAX; column += 1) {
    // Only a company's first year starts on another day than the first of a month (BFL 3 kap. 1 and 3 §§).
    if (!next || next.first || !next.period_start.endsWith('-01')) break
    const inBooks: RecordedOverviewYear | null = pickPreviousFiscalPeriod({ period_start: next.period_start }, recorded)
    if (inBooks?.has_figures) {
      next = inBooks
      continue
    }
    const end = addDaysIso(next.period_start, -1)
    const older = lastRecordedBefore(recorded, end)
    const figures = stated.find(
      (year) =>
        year.period_end === end
        && (inBooks ? year.period_start === inBooks.period_start : !older || year.period_start > older.period_end),
    )
    // Not stated yet: twelve months, cut short by a recorded year before it.
    const twelveMonths = addMonthsIso(next.period_start, -12)
    const start: string =
      inBooks?.period_start
      ?? figures?.period_start
      ?? (older && older.period_end >= twelveMonths ? addDaysIso(older.period_end, 1) : twelveMonths)
    missing.push({
      name: inBooks?.name ?? fiscalYearName(start, end),
      period_start: start,
      period_end: end,
      recorded: inBooks !== null,
      stated: figures ?? null,
    })
    if (!figures) break
    next = { period_start: start, first: inBooks?.first ?? false }
  }
  return missing
}

/**
 * The stated years the report does not print: the years in Accounted have
 * changed since they were stated, and they no longer end the day before the
 * next one starts. A stated year whose figures have come into the books since
 * is not one of them: the books' figures of the same year print in its place.
 */
export function unplacedOverviewYears(
  missing: readonly MissingOverviewYear[],
  recorded: readonly RecordedOverviewYear[],
  stated: readonly StatedOverviewYear[],
): StatedOverviewYear[] {
  return stated.filter(
    (year) =>
      !missing.some((slot) => slot.stated === year)
      && !recorded.some(
        (inBooks) => inBooks.has_figures && inBooks.period_start === year.period_start && inBooks.period_end === year.period_end,
      ),
  )
}

/**
 * The flerårsöversikt's rows with the stated years in their place, oldest
 * first and at most four. `periods` are the years of `rows`, one for one. A
 * stated row says which year it is (`stated`), so the app shows it as typed
 * in and the iXBRL document knows its dates; without a stated year the rows
 * are the books' own.
 */
export function withStatedOverviewYears(
  rows: readonly FlerarsoversiktRow[],
  periods: ReadonlyArray<{ period_start: string }>,
  missing: readonly MissingOverviewYear[],
  k3: boolean,
): FlerarsoversiktRow[] {
  const byStart = new Map(rows.map((row, index) => [periods[index].period_start, row]))
  for (const { name, period_start, period_end, stated } of missing) {
    if (!stated) continue
    byStart.set(period_start, {
      year: name,
      net_revenue: stated.net_revenue,
      result_after_financial: stated.result_after_financial,
      soliditet_pct: stated.soliditet_pct,
      ...(k3 && stated.balance_sheet_total !== undefined ? { balance_sheet_total: stated.balance_sheet_total } : {}),
      stated: { period_start, period_end },
    })
  }
  return [...byStart.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, row]) => row)
    .slice(-(STATED_OVERVIEW_YEARS_MAX + 2))
}

/** Why a save of stated years is refused: the rule, and the sentence for the person. */
export interface OverviewYearsRefusal {
  rule: string
  messageSv: string
  messageEn: string
  details?: Record<string, unknown>
}

/**
 * Why a save of stated years is refused, or null when it can be made. Each
 * year sent must be the next one the table is missing once the later ones are
 * stated, with dates a räkenskapsår can have (BFL 3 kap.: at most 18 months,
 * and another start than the first of a month only for the company's first
 * year) and, for a K3 report, with the balansomslutning it shows. `stated`
 * is every stated year as the save leaves them, newest first, and `sent` the
 * last days of the ones it states: a year left as it was refuses nothing. The
 * figures themselves are checked by the schema.
 */
export function overviewYearsRefusal({ report, k3, recorded, stated, sent }: {
  report: ReportYear
  k3: boolean
  recorded: readonly RecordedOverviewYear[]
  stated: readonly StatedOverviewYear[]
  sent: readonly string[]
}): OverviewYearsRefusal | null {
  const judged = stated.filter((year) => sent.includes(year.period_end))
  if (judged.length > 0 && !pickPreviousFiscalPeriod(report, recorded)) {
    return {
      rule: 'no_previous_year',
      messageSv:
        'Räkenskapsåret före det här finns inte i Accounted. Lägg till det först: dess belopp står som jämförelsetal i hela årsredovisningen (ÅRL 3 kap. 5 §).',
      messageEn:
        'The fiscal year before this one is not in Accounted. Add it first: its amounts are the comparison column of the whole annual report (ÅRL 3 kap. 5 §).',
    }
  }
  for (const year of judged) {
    const dates = `${year.period_start} till ${year.period_end}`
    const datesEn = `${year.period_start} to ${year.period_end}`
    const later = stated.filter((other) => other.period_end > year.period_end)
    const slot = missingOverviewYears(report, recorded, later).find((candidate) => !candidate.stated)
    if (!slot) {
      return {
        rule: 'no_year_missing',
        messageSv: `Året ${dates} kan inte skrivas in: flerårsöversikten har redan alla år den kan visa.`,
        messageEn: `The year ${datesEn} cannot be stated: the multi-year overview already has every year it can show.`,
        details: { year },
      }
    }
    if (year.period_end !== slot.period_end || (slot.recorded && year.period_start !== slot.period_start)) {
      const expected = slot.recorded
        ? { period_start: slot.period_start, period_end: slot.period_end }
        : { period_end: slot.period_end }
      return {
        rule: 'not_the_missing_year',
        messageSv: `Året ${dates} kan inte skrivas in. Nästa år som saknas i flerårsöversikten ${slot.recorded ? `är ${slot.period_start} till ${slot.period_end}` : `slutar ${slot.period_end}`}. Ett år som finns i bokföringen visar bokföringens belopp.`,
        messageEn: `The year ${datesEn} cannot be stated. The next year the multi-year overview is missing ${slot.recorded ? `is ${slot.period_start} to ${slot.period_end}` : `ends ${slot.period_end}`}. A year in the books shows the books' figures.`,
        details: { year, expected },
      }
    }
    const older = slot.recorded ? undefined : lastRecordedBefore(recorded, slot.period_end)
    if (older && year.period_start <= older.period_end) {
      const earliest = addDaysIso(older.period_end, 1)
      return {
        rule: 'overlaps_recorded_year',
        messageSv: `Året som slutar ${year.period_end} kan börja tidigast ${earliest}: ${older.name} slutar ${older.period_end}.`,
        messageEn: `The year ending ${year.period_end} can start on ${earliest} at the earliest: ${older.name} ends ${older.period_end}.`,
        details: { year, earliest_start: earliest },
      }
    }
    // The oldest stated year can be the company's first when no year in Accounted is older.
    const isFirstPeriod = !older && !stated.some((other) => other.period_end < year.period_end)
    const issue = slot.recorded ? null : checkPeriodDuration(year.period_start, year.period_end, { isFirstPeriod })
    if (issue) {
      const [messageSv, messageEn] =
        issue.rule === 'exceeds_18_months'
          ? [
              `Räkenskapsåret ${dates} är längre än 18 månader (BFL 3 kap. 3 §).`,
              `The fiscal year ${datesEn} is longer than 18 months (BFL 3 kap. 3 §).`,
            ]
          : issue.rule === 'start_not_first_of_month'
            ? [
                `Räkenskapsåret ${dates} ska börja den första i en månad. Bara företagets första räkenskapsår får börja en annan dag (BFL 3 kap. 1 och 3 §§).`,
                `The fiscal year ${datesEn} must start on the first of a month. Only the company's first fiscal year may start on another day (BFL 3 kap. 1 and 3 §§).`,
              ]
            : [`Räkenskapsåret ${dates} har inte giltiga datum.`, `The fiscal year ${datesEn} does not have valid dates.`]
      return { rule: issue.rule, messageSv, messageEn, details: { year } }
    }
    if (k3 && year.balance_sheet_total === undefined) {
      return {
        rule: 'balance_sheet_total_missing',
        messageSv: `Balansomslutningen saknas för året ${dates}. Flerårsöversikten i en årsredovisning enligt K3 visar den.`,
        messageEn: `The balance sheet total (balance_sheet_total) is missing for the year ${datesEn}. The multi-year overview of a K3 annual report shows it.`,
        details: { year },
      }
    }
  }
  return null
}
