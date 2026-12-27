import type { OperationWarning } from '@/lib/operations/types'
import type { MomsPeriod } from '@/types'
import type { RegistrationPurchase } from '@/lib/bookkeeping/registration-purchases'
import type { VatRegistrationPurpose } from '@/lib/vat/vat-registration-rules'

/**
 * What a company's VAT registration in another country has to declare for a
 * period: the figures a person files that country's return from, by hand.
 *
 * Amounts are in the currency the return is filed in; the ones that end in
 * _sek are the ledger's. A currency amount is null only while an exchange
 * rate it needs is missing: the SEK amounts are final either way.
 */

export type RegistrationSaleKind = 'local' | 'reverse_charge' | 'eu' | 'export'

/** 'unknown': VAT the company owes itself, with no supplier invoice behind it that says which purchase it is. */
export type RegistrationPurchaseKind = RegistrationPurchase | 'unknown'

export interface RegistrationSalesRow {
  kind: RegistrationSaleKind
  /** Percent, on a sale in the country. Null there: VAT that fits no rate the verifikat sells at. */
  rate: number | null
  base: number | null
  vat: number | null
  base_sek: number
  vat_sek: number
  /** What credit notes and reversed earlier sales took off base and vat: zero or negative. */
  credited_base: number | null
  credited_vat: number | null
  accounts: string[]
  voucher_count: number
}

export interface RegistrationPurchasesRow {
  kind: RegistrationPurchaseKind
  /** Percent. Null: no document and no account says it. */
  rate: number | null
  /** Null: no document says it and no rate to work it out from. */
  base: number | null
  base_sek: number | null
  /** VAT the company itself owes on the purchase. */
  vat_owed: number | null
  vat_owed_sek: number
  vat_deductible: number | null
  vat_deductible_sek: number
  accounts: string[]
  voucher_count: number
}

export interface RegistrationTotals {
  output_vat: number | null
  input_vat: number | null
  /** Positive to pay, negative to get back. */
  vat_to_pay: number | null
  output_vat_sek: number
  input_vat_sek: number
  vat_to_pay_sek: number
}

/** What is wrong with the number a sale to another EU country would be listed under. */
export type BuyerNumberProblem = 'missing' | 'malformed' | 'not_other_eu_country'

export interface RegistrationEuSalesRow {
  /** With its country prefix. Null when the sale names no buyer or the buyer has none. */
  buyer_vat_number: string | null
  buyer_name: string | null
  customer_id: string | null
  amount: number | null
  amount_sek: number
  /** Whole units, as the country's own list takes it: with what was credited off it or, in France, without. Null for a country whose return is not mapped. */
  return_amount: number | null
  /** Whole units of what was credited, which the French list has on a line of its own. Null for any other country. */
  return_credited: number | null
  voucher_count: number
  problem: BuyerNumberProblem | null
}

/** A verifikat, for a reader who wants to open it. */
export interface RegistrationVoucher {
  journal_entry_id: string
  voucher_series: string | null
  voucher_number: number
  entry_date: string
  description: string
}

/** A verifikat that clears the country's VAT: part of no figure, shown apart. */
export interface RegistrationSettlement extends RegistrationVoucher {
  /** Change of the output VAT accounts, the company's own included: negative when they are cleared. */
  output_vat_sek: number
  /** Change of the input VAT accounts: negative when they are cleared. */
  input_vat_sek: number
  /** What the verifikat leaves to pay (positive) or to get back (negative). */
  settled_sek: number
  /** Nothing in it is on the settlement account. That it moves what a period left is all that says it is no VAT somebody got or gave back. */
  known_by_amount: boolean
}

export type UnplacedReason =
  /** Output VAT with no sale in the country in the verifikat. */
  | 'vat_without_sale'
  /** Input VAT or the company's own, with nothing in the verifikat that says what it is for. */
  | 'vat_without_purchase'
  /** An opening balance inside the period, the only trace of the VAT of the days before it. */
  | 'opening_balance'

/** VAT booked on the registration's accounts that is in no figure, because the verifikat does not say what it is. */
export interface RegistrationUnplaced extends RegistrationVoucher {
  reason: UnplacedReason
  output_vat_sek: number
  input_vat_sek: number
}

/** The accounts of one purpose: what the ledger moved on them in the period against what the report shows. */
export interface RegistrationTieOutRow {
  /** Input VAT on the company's own assessed purchases is under input_vat. */
  purpose: VatRegistrationPurpose
  /** Percent, for sales in the country. */
  rate: number | null
  accounts: string[]
  /** The period's movement: credit positive on sales and output VAT, debit positive on input VAT. */
  ledger_sek: number
  /** The sum of the report's own rows. */
  figures_sek: number
  settled_sek: number
  unplaced_sek: number
  /** Opening balances, the year-end closing and what an accrued invoice moves between periods. */
  other_sek: number
  /** ledger_sek less the four beside it. Zero, or a line is missing from the report. */
  difference_sek: number
}

export interface RegistrationReturnLine {
  /** The box or line as the return prints it: 1a, A1. */
  line: string
  /** The return's own code for it, where it has one (France). */
  code: string | null
  label_sv: string
  label_en: string
  /** Whole units of the currency. Null where the line has no such field. */
  base: number | null
  vat: number | null
}

export interface RegistrationNote {
  code: string
  message_sv: string
  message_en: string
}

/** The figures on the lines of the country's return: an aid for the person who files it, never a filing. */
export interface RegistrationReturnForm {
  form: 'NL' | 'FR'
  lines: RegistrationReturnLine[]
  /** The return's own total, in whole units: positive to pay, negative to get back. */
  vat_to_pay: number
  /** What the reader must decide or check before filing. */
  notes: RegistrationNote[]
}

/** An invoice or credit note under the registration: a customer's or a supplier's, so one of the ids is set. */
export interface RegistrationDocument {
  invoice_id: string | null
  supplier_invoice_id: string | null
  number: string | null
  date: string
}

export interface RegistrationWarning extends OperationWarning {
  vouchers: RegistrationVoucher[]
  documents: RegistrationDocument[]
}

export interface VatRegistrationReport {
  registration: {
    vat_registration_id: string
    country: string
    vat_number: string
    currency: string
    valid_from: string | null
    valid_to: string | null
    archived: boolean
  }
  period: {
    period_type: MomsPeriod
    year: number
    period: number
    start: string
    end: string
  }
  sales: RegistrationSalesRow[]
  purchases: RegistrationPurchasesRow[]
  totals: RegistrationTotals
  eu_sales: RegistrationEuSalesRow[]
  return_form: RegistrationReturnForm | null
  settlements: RegistrationSettlement[]
  unplaced: RegistrationUnplaced[]
  exchange: {
    /** Verifikat without a rate of their own, translated with a published one (./rate-days.ts says of which day). */
    translated_vouchers: number
    source: 'ecb' | null
    /** Verifikat no rate was found for: their currency amounts are missing. */
    missing_vouchers: number
  }
  tie_out: { rows: RegistrationTieOutRow[]; ok: boolean }
  warnings: RegistrationWarning[]
  /** The registration held and has nothing to declare: no figure, no unplaced VAT, no invoice missing and no warning that something may be. The country may still want a return. */
  nil_return: boolean
}

/** One line of the figures, for the Excel sheet that lists what every sum consists of. */
export interface RegistrationFigureLine extends RegistrationVoucher {
  section: 'sales' | 'purchases'
  kind: RegistrationSaleKind | RegistrationPurchaseKind
  rate: number | null
  base: number | null
  vat: number | null
  vat_deductible: number | null
  base_sek: number | null
  vat_sek: number
  vat_deductible_sek: number
  /** SEK per unit of the return's currency. */
  exchange_rate: number | null
  buyer_vat_number: string | null
}
