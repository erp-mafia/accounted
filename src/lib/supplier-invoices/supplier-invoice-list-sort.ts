import { supplierInvoiceDisplayFigures } from '@/lib/bookkeeping/supplier-invoice-display-figures'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { SupplierInvoice } from '@/types'
import { supplierInvoicePaymentState, supplierInvoicePaymentStateRank, type SupplierInvoicePaymentStateFacts } from './payment-state'

// Mirrors lib/invoices/invoice-list-sort.ts: pure comparators over the values
// the list actually displays, Swedish collation for text, nulls always last,
// and a stable newest-date/id tie-break. Kept separate because the column set
// and status lifecycle differ from customer invoices.

/** The columns the list sorts on, as ?sort= names them. */
export const SUPPLIER_INVOICE_LIST_SORT_COLUMNS = [
  'supplier',
  'number',
  'invoice_date',
  'due',
  'amount',
  'remaining',
  'vat',
  'status',
] as const
export type SupplierInvoiceListSortColumn = (typeof SUPPLIER_INVOICE_LIST_SORT_COLUMNS)[number]
export type SupplierInvoiceListSortDirection = 'asc' | 'desc'

export interface SupplierInvoiceListSort {
  column: SupplierInvoiceListSortColumn
  direction: SupplierInvoiceListSortDirection
}

const swedishCollator = new Intl.Collator('sv', {
  numeric: true,
  sensitivity: 'base',
})

// The Status column shows the payment state (payment-state.ts), so the sort
// ranks that, not the stored status: a status this build does not know last.
function displayedStateRank(invoice: SupplierInvoicePaymentStateFacts, today: string): number {
  const state = supplierInvoicePaymentState(invoice, { today })
  return state ? supplierInvoicePaymentStateRank(state.code) : Number.MAX_SAFE_INTEGER
}

function displayedSupplier(invoice: SupplierInvoice): string | null {
  return invoice.supplier?.name || null
}

function displayedNumber(invoice: SupplierInvoice): string | null {
  return invoice.supplier_invoice_number || null
}

// The Belopp cell resolves öresavrundning from the per-invoice flag with the
// company fallback pinned off (supplier invoices never had a company-wide
// rounding setting); sorting must rank the same displayed value.
function displayedAmount(invoice: SupplierInvoice): number {
  return supplierInvoiceDisplayFigures({
    total: invoice.total,
    currency: invoice.currency,
    ore_rounding: invoice.ore_rounding,
  }).toPay
}

function compareNullable<T>(
  left: T | null,
  right: T | null,
  direction: SupplierInvoiceListSortDirection,
  compare: (a: T, b: T) => number,
): number {
  if (left === null) return right === null ? 0 : 1
  if (right === null) return -1
  const result = compare(left, right)
  return direction === 'asc' ? result : -result
}

function comparePrimary(
  left: SupplierInvoice,
  right: SupplierInvoice,
  sort: SupplierInvoiceListSort,
): number {
  const sign = sort.direction === 'asc' ? 1 : -1
  switch (sort.column) {
    case 'supplier':
      return compareNullable(
        displayedSupplier(left),
        displayedSupplier(right),
        sort.direction,
        swedishCollator.compare,
      )
    case 'number':
      return compareNullable(
        displayedNumber(left),
        displayedNumber(right),
        sort.direction,
        swedishCollator.compare,
      )
    case 'invoice_date':
      return sign * left.invoice_date.localeCompare(right.invoice_date)
    case 'due':
      return sign * left.due_date.localeCompare(right.due_date)
    case 'amount':
      return sign * (displayedAmount(left) - displayedAmount(right))
    case 'remaining':
      return sign * (left.remaining_amount - right.remaining_amount)
    // The Moms column shows the stored vat_amount in the invoice's currency,
    // as Belopp shows its total: the sort ranks that figure.
    case 'vat':
      return sign * (left.vat_amount - right.vat_amount)
    // Ranked once per row by sortSupplierInvoiceList.
    case 'status':
      return 0
  }
}

export function sortSupplierInvoiceList<T extends SupplierInvoice>(
  invoices: T[],
  sort: SupplierInvoiceListSort,
  today: string = todayIsoStockholm(),
): T[] {
  const stateRank = sort.column === 'status' ? new Map(invoices.map((inv) => [inv.id, displayedStateRank(inv, today)])) : null
  const sign = sort.direction === 'asc' ? 1 : -1
  return [...invoices].sort((left, right) => {
    const primary = stateRank
      ? sign * (stateRank.get(left.id)! - stateRank.get(right.id)!)
      : comparePrimary(left, right, sort)
    if (primary !== 0) return primary

    const dateTieBreak = right.invoice_date.localeCompare(left.invoice_date)
    if (dateTieBreak !== 0) return dateTieBreak
    return left.id.localeCompare(right.id)
  })
}
