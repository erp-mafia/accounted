import { addDaysIso } from './iso'

/**
 * The days a bank payment's debit may land on and still be that payment's,
 * counted from the execution date it was ordered for. Shared: the payment
 * orders are matched to their debits by it (lib/payments/orders/debit-match),
 * and a bank row to the salary run it pays (lib/transactions/salary-run-payouts).
 */

/** Days before and after requested_execution_date a debit may land on and still be the order's. */
export const DEBIT_WINDOW_DAYS_BEFORE = 1
export const DEBIT_WINDOW_DAYS_AFTER = 3

/** The window, in days either side, a bank row that pays a salary run out may sit from the run's payment date. */
export const SALARY_PAYOUT_WINDOW_DAYS = 7

/** Whether the debit's booking date or value date lies in the order's execution window. */
export function debitInExecutionWindow(
  debit: { date: string; value_date?: string | null },
  order: { requested_execution_date: string },
): boolean {
  const from = addDaysIso(order.requested_execution_date, -DEBIT_WINDOW_DAYS_BEFORE)
  const to = addDaysIso(order.requested_execution_date, DEBIT_WINDOW_DAYS_AFTER)
  const inWindow = (day: string | null | undefined) => Boolean(day) && (day as string) >= from && (day as string) <= to
  return inWindow(debit.date) || inWindow(debit.value_date)
}
