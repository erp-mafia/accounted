import { roundOre } from '@/lib/money'
import {
  isSelfAssessedPurchase,
  registrationRateToFraction,
  type RegistrationPurchase,
} from '@/lib/bookkeeping/registration-purchases'
import { normalizeVatRateToFraction } from '@/lib/vat/vat-rate-unit'
import { accountSuitsPurpose } from '@/lib/vat/vat-registration-rules'
import type { InvoiceExtractionResult } from '@/types'
import {
  registrationPurchaseKind,
  registrationPurchaseRows,
  suggestedPurchaseKind,
  suggestedPurchaseRegistration,
  type PurchaseVatRegistration,
  type RegistrationPurchaseRefusal,
  type RegistrationPurchaseRow,
} from './registration-purchase-rules'
import { reverseChargeRateDefault, reverseChargeRateOf } from './reverse-charge-rate'

/**
 * The supplier-invoice editor's side of a purchase under the company's VAT
 * registration in another country
 * (components/supplier-invoices/NewSupplierInvoiceForm.tsx). It asks the
 * rules the save asks (./registration-purchase-rules.ts), so the form shows
 * the rates, the refusals and the accounts the saved invoice gets.
 *
 * Pure and client-safe.
 */

/** The purchase as the form has it: null everywhere means the Swedish return. */
export interface PurchaseAbroad {
  registration: PurchaseVatRegistration
  purchase: RegistrationPurchase
  /** The country's rates as a row holds them: fractions, the highest first. */
  rates: readonly number[]
  /** The company owes the VAT itself: the supplier charged none. */
  selfAssessed: boolean
}

export function purchaseAbroadOf(
  registrations: readonly PurchaseVatRegistration[],
  choice: { vat_registration_id?: string; registration_purchase?: RegistrationPurchase | '' },
): PurchaseAbroad | null {
  const registration = registrations.find((each) => each.vat_registration_id === choice.vat_registration_id)
  if (!registration) return null
  const purchase = choice.registration_purchase || 'local_vat'
  return {
    registration,
    purchase,
    rates: registration.rates.map(registrationRateToFraction),
    selfAssessed: isSelfAssessedPurchase(purchase),
  }
}

/**
 * Whether the company can have a VAT registration in another country at all:
 * its chart holds an account one could book VAT on. A company without one
 * then costs no request (the seeded chart and BAS have none).
 */
export function chartCanHoldVatRegistration(accounts: ReadonlyArray<{ account_number: string }>): boolean {
  return accounts.some((account) => accountSuitsPurpose(account.account_number, 'input_vat'))
}

/** What a read invoice says of the purchase, as far as the registration goes. `chargesVat` null: it does not say. */
export function readingVatFacts(
  reading: Pick<InvoiceExtractionResult, 'totals' | 'lineItems' | 'buyer'> | null | undefined,
): Omit<PurchaseFacts, 'supplierCountry'> {
  const stated = [reading?.totals?.vatAmount, ...(reading?.lineItems ?? []).map((line) => line.vatRate)].filter(
    (figure): figure is number => typeof figure === 'number' && Number.isFinite(figure),
  )
  return {
    chargesVat: stated.length === 0 ? null : stated.some((figure) => figure !== 0),
    vatRates: (reading?.lineItems ?? []).map((line) => normalizeVatRateToFraction(line.vatRate)),
    buyerVatNumber: reading?.buyer?.vatNumber ?? null,
  }
}

/** What the form knows of the purchase when it suggests where it belongs. */
export interface PurchaseFacts {
  /** The seller's country (purchaseSellerCountry); null when unknown. */
  supplierCountry: string | null
  chargesVat: boolean | null
  /** The rate of each line, as fractions. */
  vatRates: readonly number[]
  buyerVatNumber: string | null
}

/**
 * The registration and kind of purchase the form takes when its document,
 * supplier or date changes; null when they stand as they are. Only a document
 * suggests another country. What the person has chosen is never replaced: a
 * chosen registration (Sweden too) stays, and its kind follows the supplier
 * only until that is chosen as well.
 */
export function suggestedPurchaseChange(
  registrations: readonly PurchaseVatRegistration[],
  form: {
    vat_registration_id?: string
    registration_purchase?: RegistrationPurchase | ''
    invoice_date: string
    chosen: { registration: boolean; purchase: boolean }
    hasDocument: boolean
  },
  facts: PurchaseFacts,
): { abroad: { registration: PurchaseVatRegistration; purchase: RegistrationPurchase } | null } | null {
  const current = registrations.find((each) => each.vat_registration_id === form.vat_registration_id)
  let abroad: { registration: PurchaseVatRegistration; purchase: RegistrationPurchase } | null
  if (form.chosen.registration) {
    if (!current || form.chosen.purchase) return null
    abroad = {
      registration: current,
      purchase: suggestedPurchaseKind(current.country, facts.supplierCountry, facts.chargesVat),
    }
  } else {
    abroad = form.hasDocument
      ? suggestedPurchaseRegistration(registrations, { ...facts, invoiceDate: form.invoice_date })
      : null
  }
  const stands =
    (abroad?.registration.vat_registration_id ?? '') === (form.vat_registration_id ?? '')
    && (abroad?.purchase ?? '') === (form.registration_purchase ?? '')
  return stands ? null : { abroad }
}

/** The fields the rules below read of a form row. */
interface FormRow {
  account_number: string
  amount: number
  vat_rate: number
  vat_amount?: number
  reverse_charge_rate?: number
  vat_deduction_share?: number
  accrual_period_start?: string | null
}

/**
 * Whether the row is VAT alone. Import VAT on a forwarder's or Customs'
 * invoice has no net the company bought anything for, so such a row stands on
 * the registration's own input VAT account and its amount is the VAT.
 */
export function isVatAloneRow(row: { account_number?: string | null }, abroad: PurchaseAbroad): boolean {
  return (
    !abroad.selfAssessed
    && abroad.registration.accounts.some(
      (account) => account.purpose === 'input_vat' && account.account_number === row.account_number,
    )
  )
}

/** The rows as the invoice has them: a row that is VAT alone has the net 0, at its own rate when the country has it. */
export function rowsUnderRegistration<T extends FormRow>(rows: readonly T[], abroad: PurchaseAbroad): T[] {
  return rows.map((row) =>
    isVatAloneRow(row, abroad)
      ? { ...row, amount: 0, vat_rate: reverseChargeRateDefault(row.vat_rate, abroad.rates), vat_amount: roundOre(row.amount || 0) }
      : row,
  )
}

/** The rates and accounts the save freezes on the rows (as rowsUnderRegistration and bookLimitedDeduction leave them), or its refusal. */
export function pricedRowsAbroad(
  abroad: PurchaseAbroad,
  currency: string,
  rows: readonly FormRow[],
): { ok: true; rows: RegistrationPurchaseRow[] } | RegistrationPurchaseRefusal {
  const { registration, purchase, selfAssessed, rates } = abroad
  return registrationPurchaseRows(
    registration,
    purchase,
    currency,
    rows.map((row) => {
      const share = row.vat_deduction_share
      return {
        account_number: row.account_number,
        line_total: roundOre(row.amount || 0),
        vat_rate: selfAssessed ? 0 : row.vat_rate,
        vat_amount: selfAssessed ? null : row.vat_amount,
        reverse_charge_rate: selfAssessed ? reverseChargeRateOf(row, rates) : null,
        reverse_charge_deduction_share: selfAssessed && share != null && share < 1 ? Math.max(share, 0) : null,
        accrual_period_start: row.accrual_period_start,
      }
    }),
  )
}

/** Why the save would refuse the invoice as the form stands; null when it holds. */
export function purchaseAbroadRefusal(
  abroad: PurchaseAbroad,
  form: {
    invoice_date: string
    delivery_date: string | null
    is_self_billed: boolean
    accountingMethod: string | null
    currency: string
    rows: readonly FormRow[]
  },
): RegistrationPurchaseRefusal | null {
  const kind = registrationPurchaseKind(
    abroad.registration,
    {
      registration_purchase: abroad.purchase,
      invoice_date: form.invoice_date,
      delivery_date: form.delivery_date,
      is_self_billed: form.is_self_billed,
    },
    form.accountingMethod,
  )
  if (!kind.ok) return kind
  const priced = pricedRowsAbroad(abroad, form.currency, form.rows)
  return priced.ok ? null : priced
}
