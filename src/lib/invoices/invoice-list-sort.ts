import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { getDisplayTotal } from '@/lib/bookkeeping/invoice-rounding'
import type { InvoiceStatus } from '@/types'
import type { InvoiceListRow } from './invoice-list-row'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { effectiveInvoiceStatus } from './overdue'

/** The columns the list sorts on, as ?sort= names them. */
export const INVOICE_LIST_SORT_COLUMNS = ['number', 'customer', 'invoice_date', 'due', 'amount', 'status'] as const
export type InvoiceListSortColumn = (typeof INVOICE_LIST_SORT_COLUMNS)[number]
export type InvoiceListSortDirection = 'asc' | 'desc'

/** What the sort reads off a list row: any shape that carries these sorts the same way. */
type SortableInvoice = Pick<
  InvoiceListRow,
  | 'id'
  | 'invoice_number'
  | 'external_invoice_number'
  | 'document_type'
  | 'status'
  | 'invoice_date'
  | 'due_date'
  | 'valid_until'
  | 'total'
  | 'currency'
  | 'ore_rounding'
  | 'credited_ore_rounding'
  | 'credited_invoice_id'
  | 'remaining_amount'
> & { customer?: { name?: string | null } | null }

export interface InvoiceListSort {
  column: InvoiceListSortColumn
  direction: InvoiceListSortDirection
}

const swedishCollator = new Intl.Collator('sv', {
  numeric: true,
  sensitivity: 'base',
})

const statusRank: Record<InvoiceStatus, number> = {
  draft: 0,
  sent: 1,
  partially_paid: 2,
  overdue: 3,
  paid: 4,
  // Settled by a konstaterad kundförlust: after paid, before credited.
  written_off: 5,
  credited: 6,
  cancelled: 7,
}

function displayedNumber(invoice: SortableInvoice): string | null {
  return invoice.invoice_number ?? invoice.external_invoice_number ?? null
}

function displayedCustomer(invoice: SortableInvoice): string | null {
  return invoice.customer?.name ?? null
}

function displayedDueDate(invoice: SortableInvoice): string | null {
  // The list shows a quote's "Giltig till" in the date column (a quote stays
  // a draft, so the draft rule below would blank it).
  if (invoice.document_type === 'quote') return invoice.valid_until || null
  if (isCreditNoteDocument(invoice) || invoice.status === 'draft') return null
  return invoice.due_date || null
}

function displayedStatusRank(invoice: SortableInvoice, today: string): number {
  if (invoice.status === 'cancelled') return statusRank.cancelled
  if (isCreditNoteDocument(invoice)) return 5
  if (invoice.status === 'paid') return statusRank.paid
  // The status the row shows: a sent invoice past its due date sorts as overdue (lib/invoices/overdue.ts).
  return statusRank[effectiveInvoiceStatus(invoice, today) as InvoiceStatus]
}

function compareNullable<T>(
  left: T | null,
  right: T | null,
  direction: InvoiceListSortDirection,
  compare: (a: T, b: T) => number,
): number {
  if (left === null) return right === null ? 0 : 1
  if (right === null) return -1
  const result = compare(left, right)
  return direction === 'asc' ? result : -result
}

function comparePrimary(
  left: SortableInvoice,
  right: SortableInvoice,
  sort: InvoiceListSort,
  oreRounding: boolean,
  today: string,
): number {
  switch (sort.column) {
    case 'number':
      return compareNullable(
        displayedNumber(left),
        displayedNumber(right),
        sort.direction,
        swedishCollator.compare,
      )
    case 'customer':
      return compareNullable(
        displayedCustomer(left),
        displayedCustomer(right),
        sort.direction,
        swedishCollator.compare,
      )
    case 'invoice_date': {
      const result = left.invoice_date.localeCompare(right.invoice_date)
      return sort.direction === 'asc' ? result : -result
    }
    case 'due':
      return compareNullable(
        displayedDueDate(left),
        displayedDueDate(right),
        sort.direction,
        (a, b) => a.localeCompare(b),
      )
    case 'amount': {
      const leftTotal = getDisplayTotal(left, { ore_rounding: oreRounding }).displayed
      const rightTotal = getDisplayTotal(right, { ore_rounding: oreRounding }).displayed
      const result = leftTotal - rightTotal
      return sort.direction === 'asc' ? result : -result
    }
    case 'status': {
      const result = displayedStatusRank(left, today) - displayedStatusRank(right, today)
      return sort.direction === 'asc' ? result : -result
    }
  }
}

export function sortInvoiceList<T extends SortableInvoice>(
  invoices: readonly T[],
  sort: InvoiceListSort,
  oreRounding: boolean,
  today: string = todayIsoStockholm(),
): T[] {
  return [...invoices].sort((left, right) => {
    const primary = comparePrimary(left, right, sort, oreRounding, today)
    if (primary !== 0) return primary

    const dateTieBreak = right.invoice_date.localeCompare(left.invoice_date)
    if (dateTieBreak !== 0) return dateTieBreak
    return left.id.localeCompare(right.id)
  })
}
