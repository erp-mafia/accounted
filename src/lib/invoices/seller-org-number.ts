import { isEntityType, usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'

/** The company fields that decide it; every field optional, as a stored row may predate a column. */
interface SellerOrgNumberCompany {
  entity_type?: string | null
  vat_registered?: boolean | null
  org_number?: string | null
  invoice_show_org_number?: boolean | null
}

/**
 * Whether the company may leave its org number off invoice documents at all
 * (company_settings.invoice_show_org_number): a form whose org number is the
 * owner's personnummer (enskild firma), and only while it is not
 * VAT-registered. A VAT-registered seller prints its momsregistreringsnummer
 * (ML 17 kap 24 § p. 3), which holds the same personnummer. An unknown VAT
 * status counts as registered, as the PDF footer reads it.
 */
export function mayHideSellerOrgNumber(company: SellerOrgNumberCompany): boolean {
  return (
    isEntityType(company.entity_type) &&
    usesPersonnummerAsOrgNumber(company.entity_type) &&
    company.vat_registered === false
  )
}

/**
 * The org number the seller's documents show this buyer: the invoice PDF
 * footer, the invoice, payment confirmation and reminder e-mails, and the
 * bank-app QR code, which carries it too. Null when the company has none, or
 * has turned it off and may.
 *
 * It is left off only towards a customer saved as a private person: a seller
 * need not invoice one (ML 17 kap 10 §), and the content rules (24 and 28 §§)
 * are for the invoices the chapter asks for. A business customer always gets
 * it: that invoice must identify its seller (28 § p. 2), and one without a VAT
 * number has only this. Building services are invoiced to a private person too
 * (11 § p. 3): an invoice with ROT, RUT or grön teknik keeps the number, and
 * since no field shows such work without a deduction, the setting's help text
 * tells its seller to leave the number on.
 */
export function sellerOrgNumber(
  company: SellerOrgNumberCompany,
  customer: { customer_type?: string | null } | null | undefined,
  invoice: { deduction_total?: number | null },
): string | null {
  if (!company.org_number) return null
  const hidden =
    company.invoice_show_org_number === false &&
    mayHideSellerOrgNumber(company) &&
    customer?.customer_type === 'individual' &&
    !invoice.deduction_total
  return hidden ? null : company.org_number
}
