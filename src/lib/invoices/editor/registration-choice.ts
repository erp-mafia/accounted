import type { InvoiceVatOverride } from '@/lib/invoices/invoice-vat-override'
import {
  REGISTRATION_SALE_TREATMENT,
  registrationDeliveryFits,
  registrationInvoiceRefusal,
  registrationRowAccounts,
  registrationSalePurposeOf,
  suggestedRegistrationSale,
  type InvoiceVatRegistration,
  type RegistrationSale,
  type RegistrationSalePurpose,
} from '@/lib/invoices/registration-vat-rules'
import { resolveInvoiceVatRules, type VatTreatmentCustomer } from '@/lib/invoices/vat-rules'

/**
 * The invoice editor's VAT registration field: the VAT number the invoice is
 * made under, and under a number from another country the kind of sale and,
 * for the two kinds it decides, where the goods go.
 *
 * It asks the rules the save asks (./registration-vat-rules), so the form
 * shows the rates, the refusals and the accounts the saved invoice gets.
 *
 * Pure, so it is unit-testable: the repo does not render components in tests.
 */

/**
 * What the person has set. It is kept with the customer it was set for: the
 * number stands for another customer too, but a kind of sale is about one
 * buyer, so it starts over from the next one's card (registrationChoiceFor).
 */
export interface RegistrationChoice {
  vat_registration_id: string
  /** '' before a customer is picked. */
  customer_id: string
  purpose: RegistrationSalePurpose
  delivery_country: string | null
}

type ChoiceCustomer = VatTreatmentCustomer & { id: string }

/** The choice a saved draft or a copy opens with; null under the Swedish number. */
export function registrationChoiceOf(source: {
  customer_id: string | null
  vat_statement: InvoiceVatOverride | null
}): RegistrationChoice | null {
  const stated = source.vat_statement
  if (!stated?.vat_registration_id) return null
  return {
    vat_registration_id: stated.vat_registration_id,
    customer_id: source.customer_id ?? '',
    purpose: registrationSalePurposeOf(stated.vat_treatment) ?? 'sales_local',
    delivery_country: stated.delivery_country,
  }
}

/** The choice when a number is picked: the kind of sale the customer's card suggests. */
export function pickedRegistration(
  registration: Pick<InvoiceVatRegistration, 'vat_registration_id' | 'country'>,
  customer: ChoiceCustomer | null,
): RegistrationChoice {
  return {
    vat_registration_id: registration.vat_registration_id,
    customer_id: customer?.id ?? '',
    purpose: customer ? suggestedRegistrationSale(customer, registration.country) : 'sales_local',
    delivery_country: null,
  }
}

/** The choice as it stands for the customer picked now. */
export function registrationChoiceFor(
  choice: RegistrationChoice,
  registration: Pick<InvoiceVatRegistration, 'vat_registration_id' | 'country'>,
  customer: ChoiceCustomer | null,
): RegistrationChoice {
  return !customer || customer.id === choice.customer_id ? choice : pickedRegistration(registration, customer)
}

/** The choice as the invoice states it (InvoiceVatOverride). */
export function registrationStatement(choice: RegistrationChoice): InvoiceVatOverride {
  return {
    vat_treatment: REGISTRATION_SALE_TREATMENT[choice.purpose],
    delivery_country: choice.delivery_country,
    vat_registration_id: choice.vat_registration_id,
  }
}

/** The two kinds of sale that have no VAT because of where the goods go. */
export function registrationSaleNeedsDestination(
  purpose: RegistrationSalePurpose,
): purpose is 'sales_eu' | 'sales_export' {
  return purpose === 'sales_eu' || purpose === 'sales_export'
}

/** The countries goods of this kind of sale can go to. */
export function registrationDestinations<T extends { code: string }>(
  purpose: 'sales_eu' | 'sales_export',
  registrationCountry: string,
  countries: readonly T[],
): T[] {
  return countries.filter(({ code }) => registrationDeliveryFits(purpose, registrationCountry, code))
}

/** The registrations the field offers: the live ones, and the invoice's own after it was archived. */
export function offeredRegistrations<T extends Pick<InvoiceVatRegistration, 'vat_registration_id' | 'archived'>>(
  registrations: readonly T[],
  choice: RegistrationChoice | null,
): T[] {
  return registrations.filter(
    (registration) => !registration.archived || registration.vat_registration_id === choice?.vat_registration_id,
  )
}

/** What the registration reads of a form row. */
export interface RegistrationFormRow {
  line_type?: 'product' | 'text' | null
  vat_rate?: number | null
  revenue_account?: string | null
  deduction_type?: string | null
  accrual_period_start?: string | null
  accrual_period_end?: string | null
}

/** Why the invoice as the form stands would be refused under the registration, as a registry code; null when it holds. */
export function registrationProblem(
  sale: RegistrationSale,
  choice: RegistrationChoice,
  form: {
    /** Null before one is picked: what depends on the buyer is then left out. */
    customer: VatTreatmentCustomer | null
    /** '' before the date is filled in. */
    invoiceDate: string
    currency: string
    cashMethod: boolean
    defaultRate: number
    items: readonly RegistrationFormRow[]
  },
): { code: string; details?: Record<string, unknown> } | null {
  if (form.cashMethod) return { code: 'INVOICE_VAT_REGISTRATION_CASH_METHOD' }
  if (form.customer) {
    const resolved = resolveInvoiceVatRules(form.customer, registrationStatement(choice), sale.registration)
    if (!resolved.ok) return { code: resolved.code, details: resolved.details }
  }
  if (form.invoiceDate) {
    const refused = registrationInvoiceRefusal(sale, {
      invoice_date: form.invoiceDate,
      currency: form.currency,
      items: form.items,
    })
    if (refused) return refused
  }
  for (const item of form.items) {
    if (item.line_type === 'text') continue
    const accounts = registrationRowAccounts(sale, item.vat_rate ?? form.defaultRate, item.revenue_account)
    if (!accounts.ok) return { code: 'INVOICE_VAT_REGISTRATION_ACCOUNT_MISSING', details: { ...accounts.missing } }
  }
  return null
}

/** What a row carries that the registration cannot hold: the value, and the rows, counted from 1. */
export interface RegistrationRowProblem {
  reason: 'deduction' | 'accrual' | 'account'
  rows: number[]
}

/** The refusal read as a value to take off some rows; null for any other. */
export function registrationRowProblem(refusal: {
  code: string
  details?: Record<string, unknown>
}): RegistrationRowProblem | null {
  if (refusal.code !== 'INVOICE_VAT_REGISTRATION_LINE_UNSUPPORTED') return null
  const { reason, rows } = refusal.details as unknown as RegistrationRowProblem
  return { reason, rows }
}

/**
 * The account a row shows as its own under the registration: one of the
 * registration's, picked instead of the one it would take by itself. Null is
 * "automatic", also for a Swedish account: the saved row does not book there.
 */
export function shownRegistrationAccount(
  sale: RegistrationSale,
  rate: number,
  account: string | null | undefined,
): string | null {
  const own = registrationRowAccounts(sale, rate, account)
  const automatic = registrationRowAccounts(sale, rate, null)
  return own.ok && automatic.ok && own.revenue_account !== automatic.revenue_account ? own.revenue_account : null
}

/** The registration's sales accounts a row at this rate can book on; a picker is needed only for more than one. */
export function registrationRowChoices(sale: RegistrationSale, rate: number): string[] {
  const saleRate = sale.purpose === 'sales_local' ? rate : null
  return sale.registration.accounts
    .filter((account) => account.purpose === sale.purpose && account.rate === saleRate)
    .map((account) => account.account_number)
}

/** The rows with the accounts the save writes on them, for the confirm's verifikat. */
export function registrationBookedRows<T extends RegistrationFormRow>(
  sale: RegistrationSale,
  items: readonly T[],
  defaultRate: number,
): Array<T & { vat_account: string | null }> {
  return items.map((item) => {
    const accounts =
      item.line_type === 'text'
        ? null
        : registrationRowAccounts(sale, item.vat_rate ?? defaultRate, item.revenue_account)
    return accounts?.ok
      ? { ...item, revenue_account: accounts.revenue_account, vat_account: accounts.vat_account }
      : { ...item, vat_account: null }
  })
}

/** Every account a registration has: none of them may stay on a row of an invoice under the Swedish number. */
export function accountsInRegistrations(registrations: ReadonlyArray<Pick<InvoiceVatRegistration, 'accounts'>>): Set<string> {
  return new Set(registrations.flatMap(({ accounts }) => accounts.map((account) => account.account_number)))
}
