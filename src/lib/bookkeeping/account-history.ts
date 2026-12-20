/**
 * The posted lines behind the saldo shown beside an account in the voucher
 * form. The dialog reads the account's huvudbok page from the general-ledger
 * lines route: one account, the fiscal period's first day through the
 * voucher's date, so the rows add up to the saldo that was clicked.
 */
export const ACCOUNT_HISTORY_LINES_URL = '/api/reports/general-ledger/lines'

export interface AccountHistoryWindow {
  periodId: string
  accountNumber: string
  /** The fiscal period's first day: the saldo carries its ingående balans. */
  fromDate: string
  /** The voucher's date: the saldo is read as of this day. */
  toDate: string
}

/** The first page of the account's lines in the window. */
export function accountHistoryLinesUrl(window: AccountHistoryWindow): string {
  const params = new URLSearchParams({
    period_id: window.periodId,
    account: window.accountNumber,
    from_date: window.fromDate,
    to_date: window.toDate,
  })
  return `${ACCOUNT_HISTORY_LINES_URL}?${params.toString()}`
}

/** Where the general-ledger lines route says the next page starts. */
export interface AccountHistoryCursor {
  date: string
  voucher_number: number
  line_id: string
}

/** The page after `firstUrl`, or null when the account's lines end there. */
export function accountHistoryNextUrl(
  firstUrl: string,
  next: AccountHistoryCursor | null | undefined,
): string | null {
  if (!next) return null
  const cursor = new URLSearchParams({
    after_date: next.date,
    after_voucher: String(next.voucher_number),
    after_line: next.line_id,
  })
  return `${firstUrl}&${cursor.toString()}`
}
