import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'

/**
 * The one line that ties the verifikat list to its series, for a fiscal
 * year: each series' first and last number ("A1 till A412 · B1 till B30"),
 * "inga luckor" when no series has a gap, and the share of booked verifikat
 * no person booked ("37 % utan person"). With more series than fit, the
 * series give way to the count of verifikat ("442 verifikat, inga luckor").
 *
 * A gap is what the voucher gap listing reports (lib/core/bookkeeping/
 * voucher-gaps.ts, detect_voucher_gaps), explained or not: with any gap the
 * line says nothing about gaps, and the gap notice above the list raises the
 * unexplained ones. "Utan person" is bookedWithoutPerson
 * (lib/bookkeeping/voucher-actor.ts). Pure; the words come from the caller.
 */

export interface VoucherSeriesRange {
  series: string
  /** The lowest number a non-draft verifikat of the series holds in the year. */
  first: number
  /** The highest. */
  last: number
}

export interface VoucherSeriesSummary {
  /** The year's series that hold a number, in series order. */
  ranges: VoucherSeriesRange[]
  /** Gaps in the year's series, explained or not. */
  gaps: number
  /** Booked verifikat in the year (posted or reversed). */
  booked: number
  /** Of those, booked by a rule, the system or an agent. */
  withoutPerson: number
}

export interface VoucherSeriesWords {
  /** "{from} till {to}". */
  range: (from: string, to: string) => string
  /** "{count} verifikat". */
  vouchers: (count: number) => string
  /** "inga luckor". */
  noGaps: string
  /** "{percent} % utan person". */
  withoutPerson: (percent: number) => string
}

/** The most series the line names one by one; more read as the count of verifikat. */
export const MAX_NAMED_SERIES = 2

/** The whole-number share of booked verifikat no person booked, or null with none booked. */
export function withoutPersonPercent(summary: Pick<VoucherSeriesSummary, 'booked' | 'withoutPerson'>): number | null {
  if (summary.booked <= 0) return null
  const share = Math.min(Math.max(summary.withoutPerson, 0), summary.booked) / summary.booked
  return Math.round(share * 100)
}

/** The line, or null for a year with nothing booked. */
export function voucherSeriesSentence(summary: VoucherSeriesSummary, words: VoucherSeriesWords): string | null {
  const ranges = [...summary.ranges].sort((a, b) => a.series.localeCompare(b.series))
  if (ranges.length === 0 && summary.booked <= 0) return null

  const label = (series: string, number: number) => formatVoucher({ voucher_series: series, voucher_number: number })
  const numbering =
    ranges.length > 0 && ranges.length <= MAX_NAMED_SERIES
      ? ranges.map((r) => words.range(label(r.series, r.first), label(r.series, r.last))).join(' · ')
      : words.vouchers(summary.booked)
  const head = summary.gaps === 0 ? `${numbering}, ${words.noGaps}` : numbering

  const percent = withoutPersonPercent(summary)
  return percent === null ? head : `${head} · ${words.withoutPerson(percent)}`
}
