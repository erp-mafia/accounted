import { todayIsoStockholm } from '@/lib/dates/iso'
import { huvudbokDrilldownHref } from '@/lib/reports/report-drilldown'

/**
 * The posted lines behind the saldo shown beside an account in the voucher
 * form. The dialog reads the account's huvudbok page from the general-ledger
 * lines route: one account, the fiscal period's first day through the
 * voucher's date, newest first so the postings that make up the current
 * saldo lead. Each line still carries the saldo after it in ledger order.
 */
export const ACCOUNT_HISTORY_LINES_URL = '/api/reports/general-ledger/lines'

/** Rows first shown, and each "show more" step (the route answers up to 500). */
export const ACCOUNT_HISTORY_PAGE_ROWS = 100

export interface AccountHistoryWindow {
  periodId: string
  accountNumber: string
  /** The fiscal period's first day: the saldo carries its ingående balans. */
  fromDate: string
  /** The voucher's date: the saldo is read as of this day. */
  toDate: string
}

/** The first page of the account's lines in the window, newest first. */
export function accountHistoryLinesUrl(window: AccountHistoryWindow): string {
  const params = new URLSearchParams({
    period_id: window.periodId,
    account: window.accountNumber,
    from_date: window.fromDate,
    to_date: window.toDate,
    sort: 'date_desc',
  })
  return `${ACCOUNT_HISTORY_LINES_URL}?${params.toString()}`
}

/** The page after `firstUrl`, or null when the account's lines end there. */
export function accountHistoryNextUrl(
  firstUrl: string,
  nextOffset: number | null | undefined,
): string | null {
  if (nextOffset == null) return null
  return `${firstUrl}&offset=${nextOffset}`
}

/**
 * The account in Huvudbok for the same window, or null when the fiscal period
 * has not started: Huvudbok only opens started years, so a link to a
 * not-started one would open another year's window instead.
 */
export function accountHistoryLedgerHref(
  window: Pick<AccountHistoryWindow, 'accountNumber' | 'fromDate' | 'toDate'>,
  today: string = todayIsoStockholm(),
): string | null {
  if (window.fromDate > today) return null
  return huvudbokDrilldownHref(window.accountNumber, {
    fromDate: window.fromDate,
    toDate: window.toDate,
  })
}

/**
 * Whether a later arranged page still belongs to the same list as the first:
 * every page reports the window's line_count, and a posting inside the window
 * changes it. A page from another count must not be appended to the earlier
 * offset chain, which would repeat or skip rows at the page boundary.
 * A posting in an earlier period leaves line_count unchanged but moves every
 * running saldo in the window, so the newest line's saldo must match too.
 */
export function accountHistorySameSnapshot(
  first: { line_count?: number | null; lines?: { balance: number }[] },
  page: { line_count?: number | null; lines?: { balance: number }[] },
): boolean {
  if ((first.line_count ?? null) !== (page.line_count ?? null)) return false
  return first.lines?.[0]?.balance === page.lines?.[0]?.balance
}

/**
 * The reveal target after "show more": one page past what is currently shown.
 * After a snapshot restart the loaded rows can be fewer than the last target,
 * so count from the loaded rows rather than the stale target.
 */
export function accountHistoryRevealMore(visibleCount: number, loadedRows: number): number {
  return Math.min(visibleCount, loadedRows) + ACCOUNT_HISTORY_PAGE_ROWS
}
