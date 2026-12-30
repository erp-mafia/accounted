import { roundDecimals } from '@/lib/money'

/**
 * The kinds of purchase a VAT registration in another country can have
 * (supplier_invoices.registration_purchase). The kind decides who owes the
 * VAT and which line of the country's return shows it.
 *
 *  - local_vat: the supplier, or Customs on an import, charged the country's
 *    VAT. It is deducted.
 *  - local_reverse_charge: bought in the country, the buyer owes the VAT.
 *  - eu_acquisition: goods brought into the country from another EU country,
 *    Sweden included. The buyer owes the VAT.
 *  - import: goods brought in from outside the EU with the VAT accounted for
 *    on the return, where the country allows that, instead of at Customs.
 */
export const REGISTRATION_PURCHASES = ['local_vat', 'local_reverse_charge', 'eu_acquisition', 'import'] as const
export type RegistrationPurchase = (typeof REGISTRATION_PURCHASES)[number]

/** Whether the company itself owes the VAT on the purchase: assessed and deducted in one verifikat. */
export function isSelfAssessedPurchase(purchase: RegistrationPurchase): boolean {
  return purchase !== 'local_vat'
}

/**
 * A registration's rate (percent, 21) as a supplier invoice row holds one
 * (a fraction, 0.21), and back. A rate has at most two decimals, so a row's
 * has at most four: 5.5 % is 0.055, not the 0.06 an öre rounding gives.
 */
export function registrationRateToFraction(percent: number): number {
  return roundDecimals(percent / 100, 4)
}

export function registrationRateToPercent(fraction: number): number {
  return roundDecimals(fraction * 100, 2)
}

/** A row's rate as it is shown: "21", "5,5". */
export function rateInPercentText(fraction: number): string {
  return registrationRateToPercent(fraction).toLocaleString('sv-SE')
}
