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
