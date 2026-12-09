export const INVOICE_NUMBER_DRAFT_LABEL = '(Utkast)'

interface InvoiceNumbers {
  invoice_number?: string | null
  external_invoice_number?: string | null
}

/**
 * The number an invoice carries, or null when it has none yet. Self-billing
 * invoices we received carry the counterparty's number in
 * `external_invoice_number` (our own `invoice_number` is null by design), so
 * it is the fallback.
 */
export function invoiceNumberOf(invoice: InvoiceNumbers): string | null {
  return invoice.invoice_number ?? invoice.external_invoice_number ?? null
}

/** The number to show for an invoice: invoiceNumberOf, else the draft label. */
export function invoiceDisplayNumber(invoice: InvoiceNumbers): string {
  return invoiceNumberOf(invoice) ?? INVOICE_NUMBER_DRAFT_LABEL
}

/**
 * True when an invoice line should render as a pure text row: description
 * only, no quantity/unit/price/amount columns. Explicit text rows
 * (line_type 'text') always qualify; so do product rows carrying no amounts
 * at all (quantity and unit price both zero/absent). Users write free-text
 * lines via the article picker's "Egen rad (fri text)" and leave antal/pris
 * at zero; printing "0 / 0,00 SEK / 0,00 SEK" on those is noise (issue #1053).
 */
export function isTextLikeLine(item: {
  line_type?: 'product' | 'text' | null
  quantity?: number | null
  unit_price?: number | null
}): boolean {
  return item.line_type === 'text' || (!item.quantity && !item.unit_price)
}
