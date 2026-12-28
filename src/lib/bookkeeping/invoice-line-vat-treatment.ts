/**
 * The VAT treatment one customer-invoice line books under: the rule the
 * ledger's invoice line builders (invoice-lines.ts, accruals/from-invoices.ts)
 * apply, and the invoice VAT rules (lib/invoices/vat-rules.ts) build on.
 * Pure, no imports beyond the gross split: the browser runs it too.
 */
import type { VatTreatment } from '@/types'
import { treatmentForRate } from '@/lib/bookkeeping/gross-split'

/**
 * Map a numeric VAT rate in percent (25, 12, 6, 0) to a VatTreatment: 0 is
 * exempt, any other rate falls back to standard_25.
 */
export function getVatTreatmentForRate(rate: number): VatTreatment {
  return treatmentForRate(rate / 100) ?? (rate === 0 ? 'exempt' : 'standard_25')
}

/**
 * A line rate no Swedish treatment stands for: an imported OSS row states the
 * buyer's country's rate (19 % DE, 25.5 % FI). getVatTreatmentForRate would
 * read it as standard_25 and put the sale in ruta 05 as a Swedish sale. How
 * such a sale books (the OSS accounts, lib/vat/oss-accounts.ts) is not
 * decided, so every booking path refuses it (InvoiceForeignVatRateError).
 */
export function isForeignInvoiceVatRate(rate: number | null | undefined): boolean {
  if (rate === null || rate === undefined) return false
  const percent = Number(rate)
  return percent !== 0 && treatmentForRate(percent / 100) === null
}

/**
 * An invoice made under a VAT registration in another country
 * (invoices.vat_registration_id). Its lines have that country's rates and
 * book on the accounts written on them when the invoice was saved
 * (revenue_account, vat_account): none of the Swedish rules here read them.
 */
export function isRegistrationInvoiceTreatment(treatment: VatTreatment | null | undefined): boolean {
  return treatment === 'foreign_registration'
}

/**
 * The first foreign rate (isForeignInvoiceVatRate) on an invoice's priced
 * lines, or null. Under a VAT registration in another country no rate is
 * foreign: they are that country's own.
 */
export function foreignInvoiceVatRate(
  items: readonly { vat_rate?: number | null; line_type?: string | null }[] | null | undefined,
  invoiceTreatment: VatTreatment | null | undefined,
): number | null {
  if (isRegistrationInvoiceTreatment(invoiceTreatment)) return null
  const line = (items ?? []).find((item) => item.line_type !== 'text' && isForeignInvoiceVatRate(item.vat_rate))
  return line ? Number(line.vat_rate) : null
}

/**
 * The invoice treatments under which a 0 % line is not momsfri: the buyer
 * accounts for the VAT (reverse charge, EU or domestic) or the supply leaves
 * the EU (export). Their 0 % lines book the treatment's statutory revenue
 * account (getRevenueAccount), never a per-line override, so the sale lands
 * in its own ruta, and they are never deferred.
 */
export function isZeroRatedInvoiceTreatment(treatment: VatTreatment | null | undefined): boolean {
  return treatment === 'reverse_charge' || treatment === 'reverse_charge_domestic' || treatment === 'export'
}

/**
 * The invoice treatment under which a 0 % line carries no Swedish VAT
 * because it is not a supply made in Sweden at all (dröjsmålsränta on a
 * räntefaktura): neither momsfri (no ML 10 kap. exemption) nor zero-rated
 * (no ruta). Its lines keep their own account, which the invoice builder
 * requires on every priced line (outsideScopeLineRefusal), and are never
 * deferred.
 */
export function isOutsideScopeInvoiceTreatment(treatment: VatTreatment | null | undefined): boolean {
  return treatment === 'outside_scope'
}

/**
 * The treatment one invoice line books under: a 0 % line takes the invoice's
 * zero-rated or outside-scope treatment, any other line its own rate's. Under
 * a VAT registration in another country every line takes the invoice's: 25 %
 * there is not Swedish VAT. The one rule behind the invoice, credit note,
 * cash and accrual bookings.
 */
export function resolveLineVatTreatment(rate: number, invoiceTreatment: VatTreatment | null | undefined): VatTreatment {
  if (invoiceTreatment && isRegistrationInvoiceTreatment(invoiceTreatment)) return invoiceTreatment
  return rate === 0 && invoiceTreatment &&
    (isZeroRatedInvoiceTreatment(invoiceTreatment) || isOutsideScopeInvoiceTreatment(invoiceTreatment))
    ? invoiceTreatment
    : getVatTreatmentForRate(rate)
}
