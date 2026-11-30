/**
 * Whether a verifikat's lines on an account are only the booking of the bank
 * or feed rows it was booked from (journal_entries.bank_booking_context, fixed
 * once posted by guard_bank_booking_context). Two checks read it: the ledger
 * coverage (ledgerCoverage), where such a verifikat is not hand-entered
 * coverage of a period, and the booking guard's covering check
 * (detectCoveringVoucher), where a transfer booked from its other row holds
 * only its other end. Both count bulk_book_transactions' own create_new
 * verifikat, which has source_type 'manual' like a hand-entered one.
 */
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { equalOre, sumOre } from '@/lib/money'

/** One bank or feed row a verifikat was booked from (journal_entries.bank_booking_context). */
export interface BookedFromRow {
  settlement_account?: string | null
  amount?: number | null
  currency?: string | null
}

/**
 * Whether a verifikat's lines on `account` are only the booking of the rows
 * it was booked from, and how: 'own_rows' when they move exactly the rows it
 * names on the account, 'mirror' when it names rows only on other accounts
 * and they move exactly their mirror (the transfer of that money off or onto
 * the account, such as a Stripe payout booked from its row on 1930). Null
 * when they move anything besides: a hand-entered verifikat (no rows), or
 * one that also books a period there. The lines must move that money and
 * nothing more: all one way (the rows netted), or, for its own rows, also as
 * much each way as the rows (row by row). Lines that go both ways further can
 * hold a period's sales and still net to the rows. A row without an amount,
 * or in another currency than kronor, never matches: its amount is in that
 * currency and the lines are kronor.
 */
export function feedBookingOnAccount(
  rowsBookedFrom: readonly BookedFromRow[] | null | undefined,
  linesOnAccount: ReadonlyArray<{ debit_amount: number | string; credit_amount: number | string }>,
  account: string,
): 'own_rows' | 'mirror' | null {
  const context = rowsBookedFrom ?? []
  if (context.length === 0) return null
  const own = context.filter((row) => row.settlement_account === account)
  const rows = own.length > 0 ? own : context
  if (!rows.every((row) => isKronorCurrency(row.currency))) return null
  const net = sumOre(linesOnAccount.map((l) => Number(l.debit_amount) - Number(l.credit_amount)))
  const size = sumOre(linesOnAccount.map((l) => Number(l.debit_amount) + Number(l.credit_amount)))
  const amounts = rows.map((row) => Number(row.amount))
  const rowsNet = own.length > 0 ? sumOre(amounts) : -sumOre(amounts)
  if (!equalOre(rowsNet, net)) return null
  const kind = own.length > 0 ? 'own_rows' : 'mirror'
  if (equalOre(size, Math.abs(net))) return kind
  return own.length > 0 && equalOre(size, sumOre(amounts.map(Math.abs))) ? kind : null
}
