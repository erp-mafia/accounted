/**
 * SUPPLIER_PAYMENT_AUTO_BOOK_COMPANY_IDS: for the listed companies, an
 * outgoing bank row that names exactly one open supplier invoice by its OCR
 * number, for exactly what is left on it in the same currency, is booked as
 * that invoice's payment on arrival, through the booking a person's
 * confirmation makes (lib/invoices/supplier-payment-auto-book.ts). Unset =
 * nobody: every such row stays a suggestion a person confirms, as before.
 *
 * A sibling of the customer side's switch, not that switch: a company's
 * auto_book_customer_payments ("Bokför kundbetalningar automatiskt") says
 * yes to incoming customer payments only, and reading it as a yes to booking
 * its outgoing supplier payments would book what nobody asked for.
 *
 * It rolls out per company, like BOOKING_PRECEDENT_COMPANY_IDS: `*` opens it
 * for every company, a comma-separated list of company ids for those only.
 *
 * Read on the server only.
 */
type Env = Record<string, string | undefined>

export type SupplierPaymentAutoBookRollout = 'all' | readonly string[]

/** The companies in the rollout: `'all'` for `*`, else the listed ids (lowercased, each once). */
export function supplierPaymentAutoBookRollout(env: Env = process.env): SupplierPaymentAutoBookRollout {
  const raw = env.SUPPLIER_PAYMENT_AUTO_BOOK_COMPANY_IDS?.trim()
  if (!raw) return []
  if (raw === '*') return 'all'
  return [...new Set(raw.toLowerCase().split(',').map((s) => s.trim()).filter(Boolean))]
}

/** Whether the switch is on for this company. */
export function isSupplierPaymentAutoBookEnabled(companyId: string | null | undefined, env: Env = process.env): boolean {
  if (!companyId) return false
  const rollout = supplierPaymentAutoBookRollout(env)
  return rollout === 'all' || rollout.includes(companyId.toLowerCase())
}
