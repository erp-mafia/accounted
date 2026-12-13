import type { SIEExportOptions, SIESelection } from '@/types'
import type { DateRange } from './date-range'

/**
 * Which of a fiscal year's verifikat an SIE export holds, and what the file
 * is called: one rule for the app's export and the REST one.
 */

/** A series as the ledger stores it: a letter, or a name an SIE import carried in ('A_IM', 'LEV1', 'EXTERNAL A'). */
const SERIES = /^[\p{L}\p{N}_-][\p{L}\p{N}_ -]{0,39}$/u

export type SIESeriesResult = { ok: true; series: string[] | null } | { ok: false; error: string }

/**
 * The `voucher_series` query parameter: one series or several, separated by
 * commas. Absent is every series. An empty or malformed value is refused, as
 * an empty date is (parseReportDateRange): taken as "every series" it would
 * answer the whole ledger to someone who asked for a part of it.
 */
export function parseSIESeries(raw: string | null): SIESeriesResult {
  if (raw === null) return { ok: true, series: null }
  const series = [...new Set(raw.split(',').map((s) => s.trim()))]
  if (series.some((s) => !SERIES.test(s))) {
    return {
      ok: false,
      error: 'voucher_series måste vara en eller flera verifikationsserier, till exempel B eller B,C.',
    }
  }
  return { ok: true, series }
}

/**
 * Whether the dialog's two date fields name a part of the year. Both must
 * hold a date: the field hands over '' for a text that is not one
 * (2026-02-30), and read as that end of the year it would give a file of
 * other months than the ones on screen, verifikat the receiver already has.
 */
export function datesInYear(
  period: { period_start: string; period_end: string },
  fromDate: string,
  toDate: string,
): boolean {
  return fromDate !== '' && toDate !== '' && fromDate >= period.period_start && toDate <= period.period_end && fromDate <= toDate
}

/**
 * The part of the year to export, or null for all of it. Dates that cover the
 * whole year with no series chosen are the complete file, balances included.
 */
export function resolveSIESelection(
  period: { period_start: string; period_end: string },
  range: DateRange,
  series: string[] | null,
): SIESelection | null {
  const from = range.fromDate ?? period.period_start
  const to = range.toDate ?? period.period_end
  if (!series && from === period.period_start && to === period.period_end) return null
  return { from_date: from, to_date: to, voucher_series: series }
}

/**
 * `.se` for the complete file and `.si` for a selection, as the SIE format
 * recommends (5.1: .SE for an export of the books, .SI for a file of
 * transactions to import). A selection carries its dates and series in the
 * name, so one month's file is not taken for another's.
 */
export function sieExportFilename(options: Pick<SIEExportOptions, 'fiscal_period_id' | 'selection'>): string {
  const { selection } = options
  if (!selection) return `export_${options.fiscal_period_id}.se`
  const series = selection.voucher_series ? `_${selection.voucher_series.join('-')}` : ''
  return `export_${selection.from_date}_${selection.to_date}${series}.si`
}
