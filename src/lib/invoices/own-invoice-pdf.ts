import { isRegisteredFromBooks, type RegisteredFromBooksRow } from '@/lib/bookkeeping/registered-from-books'

/**
 * Whether Accounted's own render is the invoice: a document issued here. A
 * self-billed invoice (is_self_billed: the customer issued it on the
 * company's behalf) is the counterparty's document, and one registered from
 * the books (isRegisteredFromBooks) is the previous system's. For neither is
 * the render the invoice, so the invoice page offers no generated PDF of them
 * and "Mejla fakturan" emails none (isFreshCopyEligible).
 *
 * `lines` are the invoice's rows as the caller read them, as
 * isRegisteredFromBooks takes them. Client-safe: the invoice page reads it.
 */
export function hasOwnInvoicePdf(
  invoice: RegisteredFromBooksRow & { is_self_billed?: boolean | null },
  lines: readonly unknown[] | null | undefined,
): boolean {
  return !invoice.is_self_billed && !isRegisteredFromBooks(invoice, lines)
}
