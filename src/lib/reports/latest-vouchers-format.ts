import type { LatestVoucherPerSeries } from '@/types'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'

/**
 * Rendering half of the "senaste bokförda verifikat" header line (#1267).
 *
 * Kept separate from `latest-vouchers.ts` so the client report views can
 * import it without dragging the Supabase query path (and through it the
 * logger and observability sink) into the browser bundle. Its one import,
 * formatVoucher, is a pure helper with no runtime imports of its own.
 */

/**
 * Swedish label for PDF and spreadsheet exports, whose complete document
 * chrome currently renders in Swedish. Client views use the localized
 * `reports.latest_posted_vouchers` message instead.
 *
 * The wording is load-bearing: this is the last POSTED number, not the last
 * number the sequence counter handed out. A reconciler who assumes the other
 * one chases a gap that is not there.
 */
export const LATEST_VOUCHERS_LABEL = 'Senaste bokförda verifikat'

/**
 * Renders the header value, e.g. "A214, B37": each series' last number in
 * the app's one voucher reference format (formatVoucher).
 *
 * Returns null when there is nothing to show, so every surface drops the line
 * entirely rather than printing an empty label.
 */
export function formatLatestVouchers(entries: LatestVoucherPerSeries[] | undefined): string | null {
  if (!entries || entries.length === 0) return null
  return entries
    .map((e) => formatVoucher({ voucher_series: e.series, voucher_number: e.last_number }))
    .join(', ')
}
