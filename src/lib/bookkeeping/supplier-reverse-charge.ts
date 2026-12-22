/**
 * The reverse-charge rule of a supplier invoice, kept in bookkeeping so that
 * every door that registers or books one reads the same rule without
 * importing the supplier-invoices block (lib/modules/README.md): the
 * registration (lib/supplier-invoices/create.ts, which re-exports it), the
 * inbox convert, the MCP inbox staging and the kontantmetod credit setoff
 * (lib/invoices/supplier-credit-setoff/book.ts).
 */

/**
 * The invoice's reverse-charge flag and vat_treatment. The treatment is a
 * booking contract, not metadata: the engine reads `reverse_charge` for the
 * fiktiv-moms route and `vat_treatment` for whether any ingående moms may be
 * deducted at all (#2553), and it decides the rate a line that omits vat_rate
 * falls back to. When the caller sets no flag, an EU or non-EU supplier
 * defaults to reverse charge (omvänd skattskyldighet, ML 16 kap 6 §;
 * swedish-vat skill 2.1-2.3) and so does a stated treatment of
 * reverse_charge, and `vat_treatment` is forced to follow the resolved flag
 * so the two can never disagree (the engine books on one, the momsdeklaration
 * reads the other). A purchase reported under a VAT registration in another
 * country (vat_registration_id) is never a Swedish reverse charge, whoever
 * sold: its own kind says who owes that country's VAT
 * (resolveRegistrationPurchase).
 */
export function resolveSupplierInvoiceReverseCharge(
  supplierType: string | null | undefined,
  body: { reverse_charge?: boolean; vat_treatment?: string; vat_registration_id?: string | null },
): { reverseCharge: boolean; vatTreatment: string } {
  if (body.vat_registration_id) return { reverseCharge: false, vatTreatment: 'foreign_registration' }
  const foreignSupplier = supplierType === 'eu_business' || supplierType === 'non_eu_business'
  const reverseCharge = body.reverse_charge ?? (foreignSupplier || body.vat_treatment === 'reverse_charge')
  return { reverseCharge, vatTreatment: reverseCharge ? 'reverse_charge' : (body.vat_treatment ?? 'standard_25') }
}
