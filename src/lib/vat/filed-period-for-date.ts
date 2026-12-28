/**
 * The filed momsdeklaration a date lies in.
 *
 * Filing freezes nothing (./filed-period-changes.ts): while the period is
 * open, a verifikat dated inside a filed period still posts, and the
 * declaration Skatteverket holds then differs from the books until a
 * corrected one is filed. A door that books on a date asks here before it
 * books, so the person or the agent is told while the date can still be
 * changed. What they do about it is their call.
 *
 * A record declares its own range (a helårsmoms record spans its
 * räkenskapsår), so the record holding the date answers for every cadence.
 * Where two records hold one date (a period marked by hand under two
 * cadences), the one filed last answers: it is the newest declaration on
 * record for that day.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { mapWithConcurrency } from '@/lib/concurrency'
import { fetchVatAccountTotals } from '@/lib/reports/vat-declaration'
import type { VatFilingRecord } from './filing-record'
import { listVatFilings } from './filing-record-store'

/** What a warning names about a filed period. */
export interface FiledVatPeriod {
  /** `deadlines.tax_period`: `YYYY-MM`, `YYYY-QN`, or the yearly label. */
  tax_period: string
  period_start: string
  period_end: string
  /** Swedish calendar date the declaration was filed, `YYYY-MM-DD`. */
  filed_on: string
}

type FilingRange = Pick<VatFilingRecord, 'tax_period' | 'period_start' | 'period_end' | 'filed_on'>

/** The filed period holding `date` (`YYYY-MM-DD`), or null when none does. */
export function filedVatPeriodOfDate(filings: readonly FilingRange[], date: string): FiledVatPeriod | null {
  let found: FilingRange | null = null
  for (const filing of filings) {
    if (date < filing.period_start || date > filing.period_end) continue
    if (!found || filing.filed_on > found.filed_on) found = filing
  }
  return found
    ? {
        tax_period: found.tax_period,
        period_start: found.period_start,
        period_end: found.period_end,
        filed_on: found.filed_on,
      }
    : null
}

/**
 * The filed period of each date that lies in one, in one read of the filing
 * record. A date outside every filed period has no entry. Throws when the
 * record cannot be read: the caller decides whether that stops its door.
 */
export async function filedVatPeriodsOfDates(
  supabase: SupabaseClient,
  companyId: string,
  dates: readonly string[],
): Promise<Map<string, FiledVatPeriod>> {
  return (await filedVatPeriodsReached(supabase, companyId, dates)).filed
}

/**
 * filedVatPeriodsOfDates, and the dates that lie `before` a filed period: a
 * verifikat on 242x dated in no filed period can still change the declaration
 * its advance is delivered in (vouchersAdvanceChanges). History booked ahead of
 * the first filing on record is before one too: ask it only where the lines
 * are known already.
 */
export async function filedVatPeriodsReached(
  supabase: SupabaseClient,
  companyId: string,
  dates: readonly string[],
): Promise<{ filed: Map<string, FiledVatPeriod>; before: Set<string> }> {
  const filed = new Map<string, FiledVatPeriod>()
  const wanted = [...new Set(dates)].filter((date) => !!date)
  if (wanted.length === 0) return { filed, before: new Set() }
  const filings = await listVatFilings(supabase, companyId)
  for (const date of wanted) {
    const period = filedVatPeriodOfDate(filings, date)
    if (period) filed.set(date, period)
  }
  return { filed, before: new Set(wanted.filter((date) => filings.some((filing) => date < filing.period_start))) }
}

/**
 * The distinct filed periods a set of dates lies in, earliest period first:
 * what a door that writes on several dates names to its user.
 */
export function distinctFiledVatPeriods(found: ReadonlyMap<string, FiledVatPeriod>): FiledVatPeriod[] {
  const byPeriod = new Map<string, FiledVatPeriod>()
  for (const period of found.values()) {
    if (!byPeriod.has(period.tax_period)) byPeriod.set(period.tax_period, period)
  }
  return [...byPeriod.values()].sort((a, b) => a.period_start.localeCompare(b.period_start))
}

/**
 * The filed periods whose declaration reads a line on `accountNumber`,
 * earliest first, each range once: what a change to how the declaration
 * reads the account reaches (./account-vat-change-filed.ts). Asked of the
 * declaration's own totals per filed period (fetchVatAccountTotals), so a
 * momsredovisning or another verifikat the rutor leave out does not count.
 * Throws when a read fails.
 */
export async function filedVatPeriodsWithAccountLines(
  supabase: SupabaseClient,
  companyId: string,
  accountNumber: string,
): Promise<FiledVatPeriod[]> {
  const periods = new Map<string, FiledVatPeriod>()
  for (const { tax_period, period_start, period_end, filed_on } of await listVatFilings(supabase, companyId)) {
    const key = `${period_start}:${period_end}`
    if (!periods.has(key)) periods.set(key, { tax_period, period_start, period_end, filed_on })
  }
  const holding = await mapWithConcurrency([...periods.values()], 4, async (period) => {
    const { totals } = await fetchVatAccountTotals(supabase, companyId, period.period_start, period.period_end, [accountNumber])
    const sums = totals.get(accountNumber)
    return sums && (sums.debit !== 0 || sums.credit !== 0) ? period : null
  })
  return holding
    .filter((period): period is FiledVatPeriod => period !== null)
    .sort((a, b) => a.period_start.localeCompare(b.period_start))
}
