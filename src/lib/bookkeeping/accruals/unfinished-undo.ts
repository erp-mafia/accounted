/**
 * The undo of a periodisering, read off its invoice and its months: the
 * credit of the invoice, or "Ångra periodisering", strikes the months not
 * yet posted and stornoes every month that was. It is written down on the
 * months before its first storno (cancelSchedules). A supplier invoice is
 * marked credited before that again, so its plan counts as being undone even
 * when the credit stopped before it reached the months.
 *
 * No I/O, so the register page reads the same rules as the service
 * (scripts/checks/one-definition/accrual-unfinished-undo.mjs).
 */
export interface UndoneMonth {
  status: string
  last_error?: string | null
}

/**
 * The invoice a schedule came from; both null on one set up by hand. Read
 * with it: supplier_invoice:supplier_invoices!supplier_invoice_id(status),
 * invoice:invoices!invoice_id(status).
 */
export interface ScheduleInvoice {
  supplier_invoice: { status: string } | null
  invoice: { status: string } | null
}

interface UndoneSchedule extends ScheduleInvoice {
  status: string
  installments?: readonly UndoneMonth[] | null
}

/** Whether an undo is written down on the months: one is struck, or a posted one carries its error. */
export function undoWrittenDown(months: readonly UndoneMonth[]): boolean {
  return months.some((month) => month.status === 'cancelled' || (month.status === 'posted' && !!month.last_error))
}

/**
 * Whether an undo has begun and left a month standing, or was cut off. What
 * is left is stornos, by undoing the schedule again. Until they are through
 * it is neither completed nor cancelled, and its remaining months are never
 * booked or re-planned.
 */
export function hasUnfinishedUndo(schedule: UndoneSchedule): boolean {
  if (schedule.status === 'cancelled') return false
  const invoice = schedule.supplier_invoice ?? schedule.invoice
  return invoice?.status === 'credited' || undoWrittenDown(schedule.installments ?? [])
}
