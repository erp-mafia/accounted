import type { RegistrationSalePurpose } from '@/lib/invoices/registration-vat-rules'
import type { VatTreatment } from '@/types'

/**
 * The VAT lines of the editor's Summering.
 *
 * A 0 % rate prints a "Moms 0 %" line with its reason (omvänd
 * skattskyldighet, omvänd betalningsskyldighet for construction services,
 * export, momsfri) instead of no line at all: an EU or
 * export invoice that showed only Delsumma and Att betala read as if the
 * VAT had been forgotten. A seller who is not VAT registered charges no VAT
 * and gets no VAT line, as before.
 *
 * Pure: the editor renders what this returns.
 */

/** Why a 0 % rate charges no VAT. */
export type ZeroVatReason =
  | 'reverse_charge'
  | 'reverse_charge_domestic'
  | 'export'
  | 'exempt'
  | 'outside_scope'
  /** Under a VAT registration in another country: the buyer owes that country's VAT, or the goods go to another EU country. */
  | 'buyer_accounts'
  | 'other_eu_country'

/** The priced lines at one rate (text rows excluded). */
export interface SummaryVatGroup {
  rate: number
  base: number
  vat: number
}

export type SummaryVatLine =
  /** "Netto 25 %": only when the invoice carries more than one rate. */
  | { kind: 'net'; rate: number; amount: number }
  /**
   * "Moms 25 %", or "Moms 0 % · omvänd skattskyldighet" with a reason. rate
   * null: the plain "Moms" line of an invoice with nothing priced yet.
   */
  | { kind: 'vat'; rate: number | null; amount: number; reason: ZeroVatReason | null }

/**
 * The reason a 0 % rate is 0, from the invoice's VAT treatment as the write
 * path derives it (deriveInvoiceVatHeader): reverse charge (EU or domestic),
 * export and outside the scope of Swedish VAT say so, anything else at 0 % is
 * a momsfri supply.
 */
export function zeroVatReason(
  treatment: VatTreatment,
  /** The kind of sale under a VAT registration in another country; its treatment does not say it. */
  registrationSale?: RegistrationSalePurpose | null,
): ZeroVatReason {
  if (registrationSale === 'sales_reverse_charge') return 'buyer_accounts'
  if (registrationSale === 'sales_eu') return 'other_eu_country'
  if (registrationSale === 'sales_export') return 'export'
  if (treatment === 'reverse_charge') return 'reverse_charge'
  if (treatment === 'reverse_charge_domestic') return 'reverse_charge_domestic'
  if (treatment === 'export') return 'export'
  if (treatment === 'outside_scope') return 'outside_scope'
  return 'exempt'
}

export function buildSummaryVatLines(input: {
  vatRegistered: boolean
  groups: ReadonlyArray<SummaryVatGroup>
  /** The invoice's VAT treatment (deriveInvoiceVatHeader().vat_treatment). */
  treatment: VatTreatment
  /** The kind of sale when the invoice is made under a VAT registration in another country. */
  registrationSale?: RegistrationSalePurpose | null
}): SummaryVatLine[] {
  if (!input.vatRegistered) return []

  // A rate that only an empty row carries is not part of the invoice yet.
  const priced = input.groups.filter((group) => group.base !== 0)
  const groups = [...(priced.length > 0 ? priced : input.groups)].sort((a, b) => b.rate - a.rate)

  const lines: SummaryVatLine[] = []
  for (const group of groups) {
    if (groups.length > 1) lines.push({ kind: 'net', rate: group.rate, amount: group.base })
    if (group.rate === 0) {
      // Outside the scope of Swedish VAT there is no rate, not even 0 %: the
      // line says why without one, as the PDF prints no VAT row for it.
      const reason = zeroVatReason(input.treatment, input.registrationSale)
      lines.push({ kind: 'vat', rate: reason === 'outside_scope' ? null : 0, amount: 0, reason })
    } else if (group.vat !== 0) {
      lines.push({ kind: 'vat', rate: group.rate, amount: group.vat, reason: null })
    }
  }
  if (!lines.some((line) => line.kind === 'vat')) lines.push({ kind: 'vat', rate: null, amount: 0, reason: null })
  return lines
}
