/**
 * Periodisering on a recurring invoice schedule's lines
 * (recurring_invoice_schedule_items.accrue_to_period): every invoice the
 * schedule creates defers the line's net to the billing period that invoice
 * covers, so rent invoiced in December for January is January's revenue.
 *
 * Client-safe: the schedule dialog shows the period with the same functions
 * the run writes it with.
 */

import { accrualCoversOnlyInvoiceMonth } from '@/lib/bookkeeping/accruals/compute'
import { DEFAULT_DEFERRED_REVENUE_ACCOUNT } from '@/lib/bookkeeping/accruals/account-suggestions'
import { periodEndInclusive } from '@/lib/invoices/recurring-placeholders'

/** The invoice_items columns a periodiserad line carries. */
export interface RecurringLineAccrual {
  accrual_period_start: string
  accrual_period_end: string
  accrual_balance_account: string
}

/**
 * True when the billing period began in a month before the invoice's. The
 * run leaves such a line alone: to place the revenue right it would have to
 * post into earlier months, with nobody watching, and the usual reason is a
 * period_start left behind while the schedule was paused.
 */
export function periodBeganBeforeInvoiceMonth(periodStart: string, invoiceDate: string): boolean {
  return periodStart.slice(0, 7) < invoiceDate.slice(0, 7)
}

/**
 * What a line with accrue_to_period gets on an invoice dated `invoiceDate`:
 * the schedule's billing period, on 2970 Förutbetalda intäkter. Null when
 * nothing is deferred and the line books to revenue at once: the period lies
 * wholly in the invoice month, or it began before it.
 */
export function recurringLineAccrual(
  periodStart: string,
  intervalMonths: number,
  invoiceDate: string,
): RecurringLineAccrual | null {
  const periodEnd = periodEndInclusive(periodStart, intervalMonths)
  if (periodBeganBeforeInvoiceMonth(periodStart, invoiceDate)) return null
  if (accrualCoversOnlyInvoiceMonth(invoiceDate, periodStart, periodEnd)) return null
  return {
    accrual_period_start: periodStart,
    accrual_period_end: periodEnd,
    accrual_balance_account: DEFAULT_DEFERRED_REVENUE_ACCOUNT,
  }
}

/** Swedish, user-facing: shown by the API and the dialog. */
export const ACCRUAL_REQUIRES_PERIOD_START_MESSAGE =
  'Ange Periodstart för att kunna periodisera rader till fakturans period.'

/**
 * A line with accrue_to_period needs a period_start in effect: without one
 * the schedule has no period to defer to. Returns the Swedish message to
 * reject with, or null. An update passes the lines and the period_start that
 * will be in effect after it (a partial update may touch only one of them).
 */
export function accrualPeriodProblem(params: {
  items: ReadonlyArray<{ accrue_to_period?: unknown }>
  periodStart: string | null | undefined
}): string | null {
  if (params.periodStart) return null
  return params.items.some((item) => item.accrue_to_period === true) ? ACCRUAL_REQUIRES_PERIOD_START_MESSAGE : null
}
