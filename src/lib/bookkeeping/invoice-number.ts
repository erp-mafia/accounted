/** The numbers an invoice row can hold. */
export interface InvoiceNumbers {
  invoice_number?: string | null
  external_invoice_number?: string | null
}

/**
 * The number an invoice carries, or null when it has none yet. Self-billing
 * invoices we received carry the counterparty's number in
 * `external_invoice_number` (our own `invoice_number` is null by design), so
 * it is the fallback. It lives with the ledger because a verifikat names its
 * invoice by it (BFL 5 kap 7 §); lib/invoices/display.ts shows it on screen.
 */
export function invoiceNumberOf(invoice: InvoiceNumbers): string | null {
  return invoice.invoice_number ?? invoice.external_invoice_number ?? null
}
