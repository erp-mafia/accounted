/**
 * The vocabulary of a per-invoice VAT treatment (#2906). Dependency-free so
 * the request schemas can share it without pulling in the VAT rules; the
 * rules themselves are resolveInvoiceVatRules in ./vat-rules.
 *
 * The names are the invoice header's own vat_treatment vocabulary (and the
 * supplier-invoice one), plus 'standard' for "Swedish VAT at the rates on
 * the lines". 'reverse_charge_domestic' is omvänd betalningsskyldighet for
 * construction services (ML 16 kap. 13 §). It needs both a buyer that is a
 * construction business and a supply that is a construction service, so the
 * invoice states it: the customer record alone cannot decide it.
 * 'outside_scope' is an amount that is not a supply made in Sweden, so it
 * carries no Swedish VAT and reaches no ruta: today dröjsmålsränta on a
 * räntefaktura, compensation for a late payment and not consideration for a
 * good or a service (ML 8 kap. 2-3 §§).
 *
 * Under a VAT registration in another country (vat_registration_id) the same
 * words are read from that country: 'standard' is its VAT,
 * 'reverse_charge_domestic' a sale there on which the buyer owes the VAT,
 * 'reverse_charge' goods sent from there to another EU country and 'export'
 * goods sent from there out of the EU (./registration-vat-rules).
 */
export const INVOICE_VAT_TREATMENT_OVERRIDES = ['standard', 'export', 'reverse_charge', 'reverse_charge_domestic', 'outside_scope'] as const
export type InvoiceVatTreatmentOverride = (typeof INVOICE_VAT_TREATMENT_OVERRIDES)[number]

/** What an invoice says about its own supply. All null = the customer decides. */
export interface InvoiceVatOverride {
  vat_treatment: InvoiceVatTreatmentOverride | null
  /** ISO 3166-1 alpha-2 country the GOODS are transported to. */
  delivery_country: string | null
  /**
   * The VAT registration in another country the invoice is made under
   * (vat_registrations.id); null for the Swedish number. A required key: a
   * place that carries an invoice's statement on and leaves this out would
   * turn a Dutch sale into a Swedish one.
   */
  vat_registration_id: string | null
}

/** An invoice that states nothing: the Swedish number, and the customer decides the VAT. */
export const NO_VAT_STATEMENT: InvoiceVatOverride = {
  vat_treatment: null,
  delivery_country: null,
  vat_registration_id: null,
}

/** What a stored invoice states. All three columns have to be read. */
export function storedVatOverride(invoice: {
  vat_treatment_override: InvoiceVatTreatmentOverride | null | undefined
  delivery_country: string | null | undefined
  vat_registration_id: string | null | undefined
}): InvoiceVatOverride {
  return {
    vat_treatment: invoice.vat_treatment_override ?? null,
    delivery_country: invoice.delivery_country ?? null,
    vat_registration_id: invoice.vat_registration_id ?? null,
  }
}

/**
 * The statement of an invoice that is written, from what the request sends
 * and what the draft has. The treatment and the country are a pair: sending
 * either replaces both. The registration stands on its own, so changing the
 * treatment keeps it; another registration, or none, drops a pair that was
 * not sent again, because the same words mean another sale there.
 */
export function editedVatOverride(
  sent: { [Key in keyof InvoiceVatOverride]?: InvoiceVatOverride[Key] },
  stored: InvoiceVatOverride | null | undefined,
): InvoiceVatOverride {
  const kept = stored ?? NO_VAT_STATEMENT
  const registrationId = sent.vat_registration_id === undefined ? kept.vat_registration_id : sent.vat_registration_id
  if (sent.vat_treatment !== undefined || sent.delivery_country !== undefined) {
    return {
      vat_treatment: sent.vat_treatment ?? null,
      delivery_country: sent.delivery_country ?? null,
      vat_registration_id: registrationId,
    }
  }
  return registrationId === kept.vat_registration_id ? kept : { ...NO_VAT_STATEMENT, vat_registration_id: registrationId }
}

/** Whether the invoice states anything about its own VAT. */
export function statesOwnVat(override: InvoiceVatOverride): boolean {
  return override.vat_treatment !== null || override.delivery_country !== null || override.vat_registration_id !== null
}

/**
 * The registration an invoice carries on to its credit note and its previews.
 * The columns are named only when it has one.
 */
export function carriedRegistration(source: { vat_registration_id?: string | null; seller_vat_number?: string | null }) {
  return source.vat_registration_id
    ? { vat_registration_id: source.vat_registration_id, seller_vat_number: source.seller_vat_number ?? null }
    : {}
}
