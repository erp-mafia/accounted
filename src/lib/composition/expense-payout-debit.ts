/**
 * The booker of an utlägg payment's debit (contract:
 * lib/payments/orders/expense-payout-debit.ts). Written out by hand and
 * imported statically by lib/payments/orders/ingest-matcher.ts and
 * lib/payments/orders/sync.ts: no lazy registration, no lib/init, no event
 * bus.
 *
 * book is the expenses block's own payout of the claims against the bank row
 * (bookExpensePayoutOrderDebit, through create_expense_payout_batch), so an
 * utlägg paid by the bank is booked the way every other repayment is.
 */
import { bookExpensePayoutOrderDebit } from '@/lib/expenses/bank-payment-debit'
import type { ExpensePayoutDebitBooker } from '@/lib/payments/orders/expense-payout-debit'

export const EXPENSE_PAYOUT_DEBIT: ExpensePayoutDebitBooker = Object.freeze<ExpensePayoutDebitBooker>({
  id: 'expense-claims-bank-payment',
  module: 'expenses',
  book: (supabase, args) => bookExpensePayoutOrderDebit(supabase, args),
})
