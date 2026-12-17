/**
 * The one line an Inkommande row says about the inflow sorter's decision on
 * its item (lib/intake/sorter.ts): a reminder or a copy linked to its
 * invoice, a credit note and the invoice it credits, a reminder that charges
 * a fee, an order or booking confirmation with its bank row. Null for every
 * other item, a plain receipt or invoice among them, and for every item
 * where the sorter is off (no decision on the row): the row then says what
 * it said before.
 *
 * Pure: the row in, a message key of the `inkorg` namespace and the invoice
 * number it names out. The page writes the words.
 */
import { creditLinked, linkedBySorter, type SortedItemFields } from '@/lib/intake/sorted-place'
import type { InkorgItem } from './items'

export type SortedLineKey =
  | 'sorted_reminder_linked'
  | 'sorted_copy_linked'
  | 'sorted_credit'
  | 'sorted_reminder'
  | 'sorted_copy'
  | 'sorted_reminder_with_fee'
  | 'sorted_order_paired'
  | 'sorted_booking_paired'

export interface SortedLine {
  key: SortedLineKey
  /** The supplier's invoice number the line names; null when none was read (the page says it without one). */
  number: string | null
}

const text = (value: string | null | undefined): string | null => (value && value.trim() ? value.trim() : null)

export function sortedLine(item: Pick<InkorgItem, 'extracted_data'> & SortedItemFields): SortedLine | null {
  const reason = item.sort_reason ?? null
  if (!item.sorted_as || !reason) return null
  const invoiceNumber = text(item.extracted_data?.invoice?.invoiceNumber)
  if (item.sorted_as === 'link_invoice') {
    if (reason === 'credit_billing_reference') {
      return { key: 'sorted_credit', number: text(item.extracted_data?.invoice?.creditedInvoiceNumber) }
    }
    const copy = reason.startsWith('copy_')
    if (linkedBySorter(item)) return { key: copy ? 'sorted_copy_linked' : 'sorted_reminder_linked', number: invoiceNumber }
    // Decided, not linked (a link only proposed): it reads as what it is.
    return { key: copy ? 'sorted_copy' : 'sorted_reminder', number: invoiceNumber }
  }
  if (item.sorted_as === 'bank_pair') {
    return { key: reason === 'booking_confirmation' ? 'sorted_booking_paired' : 'sorted_order_paired', number: null }
  }
  if (item.sorted_as === 'inkommande') {
    if (reason === 'reminder_with_fee') return { key: 'sorted_reminder_with_fee', number: invoiceNumber }
    if (reason === 'reminder_unmatched') return { key: 'sorted_reminder', number: invoiceNumber }
    if (reason === 'copy_unmatched') return { key: 'sorted_copy', number: invoiceNumber }
  }
  return null
}

/** The invoice a credit note the sorter linked is for, by the number it names: the Bokför row's chip. */
export function creditLinkNumber(item: Pick<InkorgItem, 'extracted_data'> & SortedItemFields): { number: string | null } | null {
  if (!creditLinked(item)) return null
  return { number: text(item.extracted_data?.invoice?.creditedInvoiceNumber) }
}
