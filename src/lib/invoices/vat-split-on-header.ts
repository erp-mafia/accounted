import { statedVatFitsRate } from '@/lib/bookkeeping/gross-split'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'

export interface VatSplitOnHeaderRow {
  journal_entry_id?: string | null
  currency?: string | null
  subtotal?: number | string | null
  vat_amount?: number | string | null
  vat_rate?: number | string | null
  /** The invoice's lines as the caller read them; left out, the row is not judged. */
  items?: readonly unknown[] | null
}

/**
 * True for a booked invoice without lines whose VAT is not its header rate of
 * the whole subtotal: part of the sale carried no VAT (register-booked-invoice.ts
 * registers a landlord's momsfri hyra with el at 25 % this way, #5735). A
 * kreditfaktura of it has only the header to reverse from and would take the
 * whole subtotal back at that one rate, so it is refused.
 */
export function hasUnsplitVatOnHeader(invoice: VatSplitOnHeaderRow): boolean {
  if (invoice.journal_entry_id == null) return false
  if (!Array.isArray(invoice.items) || invoice.items.length > 0) return false
  if (!isLedgerCurrency(invoice.currency)) return false
  const vat = Number(invoice.vat_amount ?? 0)
  if (!(vat > 0)) return false
  return !statedVatFitsRate(vat, Number(invoice.subtotal ?? 0), Number(invoice.vat_rate ?? 0) / 100)
}
