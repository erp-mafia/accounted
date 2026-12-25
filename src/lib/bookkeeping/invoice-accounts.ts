/**
 * Pure invoice booking constants and account resolvers.
 *
 * Split from invoice-entries.ts (whose generators import the bookkeeping
 * engine, and through it the account backfill and the full BAS chart) so
 * the client-side proposal helpers can import them without that closure.
 */

import type { EntityType, VatTreatment } from '@/types'
import { templateAccountForForm } from '@/lib/company/entity-type'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'

/**
 * Stable code for the "foreign-currency customer invoice without a rate"
 * refusal. Registered in lib/errors/structured-errors.ts so REST routes, the
 * MCP server and getErrorMessage() all translate it the same way.
 *
 * Sales-side twin of SI_FX_RATE_MISSING (supplier-invoice-entries.ts).
 */
export const INVOICE_FX_RATE_MISSING = 'INVOICE_FX_RATE_MISSING' as const

/**
 * Raised when an invoice booking path is asked to translate a foreign-currency
 * amount that has no usable exchange rate.
 *
 * The generators below derive every FX leg from the per-item amounts, and items
 * carry no `*_sek` column: `exchange_rate` is the only SEK source they have. The
 * old per-file fallback returned the RAW foreign amount, and because the 1510
 * debit is derived from the sum of the credits on the FX branch, every leg was
 * scaled by the same wrong factor: the verifikation still balanced, no DB
 * trigger fired and nothing errored. A 1 000 EUR sale posted 1 000 kr to 3001
 * and 250 kr to 2611 instead of 11 500 kr and 2 875 kr at 11,50 SEK/EUR,
 * understating ruta 05 and ruta 10 of the momsdeklaration by the same amount:
 * an oriktig uppgift exposed to skattetillägg under SFL 49 kap 4 §.
 *
 * Refusing instead of guessing follows the `match_batch_allocate` RPC
 * (BATCH_FX_RATE_MISSING) and `toSekOrThrow()` in supplier-invoice-entries.ts.
 *
 * The same refusal covers the header-level fallbacks (no-items bookings and
 * the payment entry) via `headerToSekOrThrow` below: those paths DO honour a
 * populated `*_sek` column, so only rows with no SEK source at all refuse.
 */
export class InvoiceFxRateMissingError extends Error {
  readonly code = INVOICE_FX_RATE_MISSING
  constructor(public readonly currency: string) {
    super(
      `Invoice is in ${currency} but has no exchange rate on file; refusing to post it as if 1 ${currency} = 1 SEK.`
    )
    this.name = 'InvoiceFxRateMissingError'
  }
}

/** Stable code for the foreign-rate refusal, registered in lib/errors/structured-errors.ts. */
export const INVOICE_BOOKING_FOREIGN_VAT_RATE = 'INVOICE_BOOKING_FOREIGN_VAT_RATE' as const

/**
 * Raised when an invoice booking path meets a line whose rate is not a
 * Swedish one (isForeignInvoiceVatRate): an imported OSS row. It is refused
 * rather than booked under a Swedish treatment.
 */
export class InvoiceForeignVatRateError extends Error {
  readonly code = INVOICE_BOOKING_FOREIGN_VAT_RATE
  constructor(public readonly rate: number) {
    super(`Invoice has a line at a foreign VAT rate (${rate} %); refusing to book it as a Swedish sale.`)
    this.name = 'InvoiceForeignVatRateError'
  }
}

/** Stable code for a line without its registration's account, registered in lib/errors/structured-errors.ts. */
export const INVOICE_VAT_REGISTRATION_ACCOUNT_MISSING = 'INVOICE_VAT_REGISTRATION_ACCOUNT_MISSING' as const

/**
 * Raised when a line and its invoice disagree on whether it is sold under a
 * VAT registration in another country: under one, a line without the sales or
 * VAT account it was saved with; under the Swedish number, a line that has
 * the other country's VAT account. No account can be guessed for either: a
 * Swedish one would put the sale in the Swedish declaration.
 */
export class InvoiceVatRegistrationAccountError extends Error {
  readonly code = INVOICE_VAT_REGISTRATION_ACCOUNT_MISSING
  constructor(message = 'A line of an invoice under a VAT registration in another country has no account of the registration.') {
    super(message)
    this.name = 'InvoiceVatRegistrationAccountError'
  }
}

/**
 * Get the appropriate revenue account based on VAT treatment
 *
 * For 'exempt': AB uses 3004 (Försäljning inom Sverige, momsfri),
 * EF uses 3100 (Momsfria intäkter, mapped to R2 in NE engine).
 *
 * `goods` says the sale is of goods: an invoice that stated a goods delivery
 * abroad (delivery_country, #2906), a bank row on the income_products
 * category. The zero-rated treatments then book the goods accounts, which is
 * what puts the sale in the right momsdeklaration box: 3108 (ruta 35,
 * periodisk sammanställning goods) instead of 3308 (ruta 39), 3105 (ruta 36)
 * instead of 3305 (ruta 40). Every other sale books the services accounts.
 *
 * A sale under a VAT registration in another country has no default: its
 * account is on the line (InvoiceVatRegistrationAccountError).
 */
export function getRevenueAccount(
  vatTreatment: VatTreatment,
  entityType: EntityType = 'enskild_firma',
  { goods = false }: { goods?: boolean } = {},
): string {
  switch (vatTreatment) {
    case 'standard_25':
      return '3001' // Försäljning 25%
    case 'reduced_12':
      return '3002' // Försäljning 12%
    case 'reduced_6':
      return '3003' // Försäljning 6%
    case 'reverse_charge':
      // Varor till annat EU-land, momsfri / Försäljning tjänst EU
      return goods ? '3108' : '3308'
    case 'reverse_charge_domestic':
      // Försäljning inom byggsektorn, omvänd betalningsskyldighet (ruta 41)
      return '3231'
    case 'export':
      // Försäljning varor till land utanför EU / Försäljning tjänst Export
      return goods ? '3105' : '3305'
    case 'exempt':
      // Momsfri försäljning: 3004 for a form that books like an aktiebolag
      // (templateColumn 'ab'), 3100 for the others.
      return templateAccountForForm(entityType, '3100', '3004') ?? '3100'
    case 'outside_scope':
      // Not a supply made in Sweden, so no ruta: today dröjsmålsränta on a
      // räntefaktura. Its lines carry their own account (the builder
      // requires one); this is the fallback for a line read without it.
      return resolveAccountRole(PINNED_JURISDICTION, 'late_payment_interest_income')
    case 'foreign_registration':
      throw new InvoiceVatRegistrationAccountError()
    default:
      return '3001'
  }
}

/**
 * Get the output VAT account based on VAT treatment. As for the revenue
 * account, VAT under a registration in another country has none here.
 */
export function getOutputVatAccount(vatTreatment: VatTreatment): string {
  switch (vatTreatment) {
    case 'standard_25':
      return '2611'
    case 'reduced_12':
      return '2621'
    case 'reduced_6':
      return '2631'
    case 'foreign_registration':
      throw new InvoiceVatRegistrationAccountError()
    default:
      return '2611'
  }
}
