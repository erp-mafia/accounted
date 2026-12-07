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
 * An enabled `supplier_payment_auto_book` row in company_features
 * (lib/company-features) opens it for that company too, with no redeploy.
 *
 * Read on the server only.
 */
import { companyFeatureOn, companyFeatureRollout } from '@/lib/company-features/rollout'

type Env = Record<string, string | undefined>

export type SupplierPaymentAutoBookRollout = 'all' | readonly string[]

/** The companies in the rollout: `'all'` for `*`, else the listed ids and the table's (lowercased, each once). */
export function supplierPaymentAutoBookRollout(env: Env = process.env): SupplierPaymentAutoBookRollout {
  return companyFeatureRollout('supplier_payment_auto_book', env)
}

/** Whether the switch is on for this company. */
export function isSupplierPaymentAutoBookEnabled(companyId: string | null | undefined, env: Env = process.env): boolean {
  return companyFeatureOn('supplier_payment_auto_book', companyId, env)
}
