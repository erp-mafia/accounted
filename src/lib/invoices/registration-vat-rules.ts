import type { InvoiceVatOverride, InvoiceVatTreatmentOverride } from '@/lib/invoices/invoice-vat-override'
import type {
  InvoiceVatWarning,
  ResolvedInvoiceVatRules,
  VatRateOption,
  VatTreatmentCustomer,
} from '@/lib/invoices/vat-rules'
import {
  getCountryName,
  isAssignedCountryCode,
  isEuGoodsDestination,
  isEuTradeVatPrefix,
  normalizeCountryCode,
  sameVatArea,
  vatNumberCountryPrefix,
  vatPrefixForCountry,
} from '@/lib/vat/country-codes'
import { isOtherEuCountry } from '@/lib/vat/eu-countries'
import { isValidSwedishVatNumber, normalizeVatNumber } from '@/lib/vat/vat-number'
import { isZeroVatOnlyPostingAccount } from '@/lib/invoices/posting-account'
import {
  registrationAccountFor,
  registrationCovers,
  type VatRegistrationAccount,
  type VatRegistrationSlot,
} from '@/lib/vat/vat-registration-rules'
import type { VatRegistrationDto } from '@/lib/vat/vat-registrations'

/**
 * The VAT of an invoice made under a VAT registration in another country
 * (invoices.vat_registration_id).
 *
 * The goods are sold from that country, so its rules decide and nothing in
 * the Swedish VAT return does: the invoice prints the registration's number,
 * takes that country's rates and books the registration's own accounts. The
 * customer cannot decide it, because the same customer can buy goods from
 * Swedish and from Dutch stock, so the invoice states which kind of sale it
 * is and nothing is guessed.
 *
 * Pure and client-safe: the invoice builder, the preview and the editor read
 * the same file. resolveInvoiceVatRules (./vat-rules) hands over here when an
 * invoice names a registration.
 */

/** The four kinds of sale, as the registration names its sales accounts. */
export type RegistrationSalePurpose = 'sales_local' | 'sales_reverse_charge' | 'sales_eu' | 'sales_export'

/** What the rules read of a registration; VatRegistrationDto satisfies it. */
export type InvoiceVatRegistration = Pick<
  VatRegistrationDto,
  | 'vat_registration_id'
  | 'country'
  | 'vat_number'
  | 'currency'
  | 'rates'
  | 'valid_from'
  | 'valid_to'
  | 'archived'
  | 'accounts'
>

/** The registration an invoice is made under and the kind of sale it states. */
export interface RegistrationSale {
  registration: InvoiceVatRegistration
  purpose: RegistrationSalePurpose
}

const PURPOSE_OF: Readonly<Record<InvoiceVatTreatmentOverride, RegistrationSalePurpose | null>> = {
  standard: 'sales_local',
  reverse_charge_domestic: 'sales_reverse_charge',
  reverse_charge: 'sales_eu',
  export: 'sales_export',
  // Interest on a late payment is no sale from any country's stock.
  outside_scope: null,
}

/** The treatment that states a kind of sale: PURPOSE_OF the other way round. */
export const REGISTRATION_SALE_TREATMENT: Readonly<Record<RegistrationSalePurpose, InvoiceVatTreatmentOverride>> = {
  sales_local: 'standard',
  sales_reverse_charge: 'reverse_charge_domestic',
  sales_eu: 'reverse_charge',
  sales_export: 'export',
}

/** The kind of sale a stored treatment states, read from the registration's country; null when it states none. */
export function registrationSalePurposeOf(treatment: InvoiceVatTreatmentOverride | null): RegistrationSalePurpose | null {
  return treatment ? PURPOSE_OF[treatment] : null
}

/** The kinds of sale a registration in this country can have: those it has accounts for (registrationSlots). */
export function registrationSalePurposes(country: string): RegistrationSalePurpose[] {
  return isOtherEuCountry(country)
    ? ['sales_local', 'sales_reverse_charge', 'sales_eu', 'sales_export']
    : ['sales_local', 'sales_export']
}

/** The rates a line may have, the default first: the country's own, or 0 % alone for a sale without its VAT. */
export function registrationRateOptions(
  registration: Pick<InvoiceVatRegistration, 'rates'>,
  purpose: RegistrationSalePurpose,
): VatRateOption[] {
  const rates = purpose === 'sales_local' ? registration.rates : [0]
  return rates.map((rate) => ({ rate, label: `${rate}%`, treatment: 'foreign_registration' }))
}

/** Whether goods sent from the registration's country to this one stay inside the EU's goods VAT area. */
function staysInEu(registrationCountry: string, deliveryCountry: string): boolean {
  return isOtherEuCountry(registrationCountry) && isEuGoodsDestination(deliveryCountry)
}

/**
 * Whether goods of this kind of sale can go to the country: goods to another
 * EU country to one of the others, an export out of the EU, or out of the
 * country when it is outside the EU itself.
 */
export function registrationDeliveryFits(
  purpose: 'sales_eu' | 'sales_export',
  registrationCountry: string,
  deliveryCountry: string,
): boolean {
  if (!isAssignedCountryCode(deliveryCountry) || sameVatArea(deliveryCountry, registrationCountry)) return false
  return staysInEu(registrationCountry, deliveryCountry) === (purpose === 'sales_eu')
}

/**
 * "Reverse charge" in the country's own language, where the invoice has to
 * say it when the buyer owes the VAT: the words point 11a of Article 226 of
 * Directive 2006/112/EC has in that language version (inserted by Directive
 * 2010/45/EU). A country is left out when Helvetica has no glyph for the
 * words (Polish, Czech, Romanian, Greek and others): the English words, which
 * every notice carries, stand alone there.
 */
const REVERSE_CHARGE_WORDS: Readonly<Record<string, string>> = {
  AT: 'Steuerschuldnerschaft des Leistungsempfängers',
  BE: 'Btw verlegd / Autoliquidation',
  DE: 'Steuerschuldnerschaft des Leistungsempfängers',
  DK: 'Omvendt betalingspligt',
  EE: 'Pöördmaksustamine',
  ES: 'Inversión del sujeto pasivo',
  FI: 'Käännetty verovelvollisuus',
  FR: 'Autoliquidation',
  HU: 'Fordított adózás',
  IT: 'Inversione contabile',
  LT: 'Atvirkštinis apmokestinimas',
  LU: 'Autoliquidation',
  NL: 'Btw verlegd',
  PT: 'Autoliquidação',
}

/**
 * The notice the invoice prints when it charges no VAT, or null when it
 * charges the country's own. Never a Swedish provision: the sale is outside
 * mervärdesskattelagen. In English with the country's own words first, and
 * printed as stored, whatever language the rest of the document has.
 */
export function registrationVatNotice(purpose: RegistrationSalePurpose, country: string): string | null {
  switch (purpose) {
    case 'sales_local':
      return null
    case 'sales_reverse_charge': {
      const words = REVERSE_CHARGE_WORDS[country]
      return `${words ? `${words} / ` : ''}Reverse charge - VAT to be accounted for by the recipient as per Article 194, Council Directive 2006/112/EC`
    }
    case 'sales_eu':
      return 'Intra-Community supply - exempt under Article 138, Council Directive 2006/112/EC'
    case 'sales_export':
      return isOtherEuCountry(country)
        ? 'Export - exempt under Article 146, Council Directive 2006/112/EC'
        : 'Export - no VAT charged'
  }
}

/**
 * The kind of sale the destination implies when the invoice names a delivery
 * country but no treatment. Goods that stay in the country imply nothing:
 * whether the seller or the buyer owes the VAT there is the seller's to say.
 */
function impliedPurpose(registrationCountry: string, deliveryCountry: string): RegistrationSalePurpose | null {
  if (sameVatArea(deliveryCountry, registrationCountry)) return null
  return staysInEu(registrationCountry, deliveryCountry) ? 'sales_eu' : 'sales_export'
}

/** Why the buyer's VAT number does not support a sale without VAT, or null when it does. */
function buyerVatNumberProblem(
  customer: VatTreatmentCustomer,
  purpose: 'sales_reverse_charge' | 'sales_eu',
  registrationCountry: string,
): 'private_person' | 'missing' | 'other_country' | 'same_country' | 'not_validated' | null {
  if (customer.customer_type === 'individual') return 'private_person'
  const number = customer.vat_number ? normalizeVatNumber(customer.vat_number) : ''
  if (!number) return 'missing'
  const prefix = vatNumberCountryPrefix(number)
  const own = vatPrefixForCountry(registrationCountry)
  if (purpose === 'sales_reverse_charge') {
    if (prefix !== own) return 'other_country'
  } else {
    // Article 138: identified for VAT in a member state other than the one the
    // goods leave. A Swedish buyer's number is checked by its form, as on a
    // Swedish invoice: the customer card runs VIES on EU businesses only.
    if (prefix === own) return 'same_country'
    if (prefix === 'SE') return isValidSwedishVatNumber(number) ? null : 'not_validated'
    if (!isEuTradeVatPrefix(prefix)) return 'other_country'
  }
  return customer.vat_number_validated ? null : 'not_validated'
}

/**
 * Decide the VAT of an invoice made under `registration`. Fails closed like
 * resolveInvoiceVatRules: no rule without VAT that the stated facts do not
 * support.
 *
 *  - standard: the country's VAT at one of the registration's rates.
 *  - reverse_charge_domestic: the goods stay in the country and the buyer,
 *    registered for VAT there, owes the VAT (Article 194). EU countries only.
 *  - reverse_charge with delivery_country: goods sent to a business in another
 *    EU country, Sweden included, that has a VAT number from another member
 *    state than the one the goods leave (Article 138).
 *  - export with delivery_country: goods sent out of the EU, or out of the
 *    country when it is outside the EU itself (Article 146).
 *  - delivery_country alone: what the destination implies, unless the goods
 *    stay in the country.
 *
 * Whether the registration may be used on the date, the invoice's currency
 * and the rows are the next checks (registrationInvoiceRefusal,
 * registrationRowAccounts).
 */
export function resolveRegistrationVatRules(
  customer: VatTreatmentCustomer,
  override: InvoiceVatOverride,
  registration: InvoiceVatRegistration,
): ResolvedInvoiceVatRules {
  const { country } = registration
  const deliveryCountry = normalizeCountryCode(override.delivery_country)
  const purpose = override.vat_treatment
    ? PURPOSE_OF[override.vat_treatment]
    : deliveryCountry && isAssignedCountryCode(deliveryCountry)
      ? impliedPurpose(country, deliveryCountry)
      : null
  const base = {
    vat_registration_id: registration.vat_registration_id,
    registration_country: country,
    vat_treatment: override.vat_treatment,
    delivery_country: deliveryCountry,
  }
  if (!purpose || !registrationSalePurposes(country).includes(purpose)) {
    return {
      ok: false,
      code: 'INVOICE_VAT_REGISTRATION_TREATMENT_REQUIRED',
      details: { ...base, allowed: registrationSalePurposes(country).map((each) => REGISTRATION_SALE_TREATMENT[each]) },
    }
  }

  const deliveryRefusal = (required: string): ResolvedInvoiceVatRules => ({
    ok: false,
    code: 'INVOICE_VAT_REGISTRATION_DELIVERY_COUNTRY',
    details: { ...base, required },
  })
  if (purpose === 'sales_reverse_charge' && deliveryCountry && !sameVatArea(deliveryCountry, country)) {
    return deliveryRefusal('registration_country')
  }
  if (
    (purpose === 'sales_eu' || purpose === 'sales_export')
    && !(deliveryCountry && registrationDeliveryFits(purpose, country, deliveryCountry))
  ) {
    return deliveryRefusal(
      purpose === 'sales_eu'
        ? 'other_eu_member_state'
        : isOtherEuCountry(country)
          ? 'outside_eu'
          : 'outside_registration_country',
    )
  }

  if (purpose === 'sales_reverse_charge' || purpose === 'sales_eu') {
    const reason = buyerVatNumberProblem(customer, purpose, country)
    if (reason) {
      return {
        ok: false,
        code: 'INVOICE_VAT_REGISTRATION_BUYER_VAT_NUMBER',
        details: { ...base, reason, customer_id: customer.id ?? null },
      }
    }
  }

  const notice = registrationVatNotice(purpose, country)
  const permittedRates = registrationRateOptions(registration, purpose)
  return {
    ok: true,
    rules: {
      treatment: 'foreign_registration',
      rate: permittedRates[0]?.rate ?? 0,
      momsRuta: null,
      ...(notice ? { reverseChargeText: notice } : {}),
    },
    permittedRates,
    explainFromCustomer: false,
    sale: { registration, purpose },
  }
}

/** What an invoice under a registration is refused for although its kind of sale holds. */
export interface RegistrationInvoiceRefusal {
  code:
    | 'INVOICE_VAT_REGISTRATION_NOT_VALID_ON_DATE'
    | 'INVOICE_VAT_REGISTRATION_CURRENCY'
    | 'INVOICE_VAT_REGISTRATION_LINE_UNSUPPORTED'
  details: Record<string, unknown>
}

interface RegistrationInvoiceLine {
  line_type?: string | null
  deduction_type?: string | null
  accrual_period_start?: string | null
  accrual_period_end?: string | null
  revenue_account?: string | null
}

/** Why an invoice with this date cannot be made under the registration, or null when it covers the date. */
export function saleDateRefusal(
  registration: InvoiceVatRegistration,
  invoiceDate: string,
): RegistrationInvoiceRefusal | null {
  if (!registration.archived && registrationCovers(registration, invoiceDate)) return null
  return {
    code: 'INVOICE_VAT_REGISTRATION_NOT_VALID_ON_DATE',
    details: {
      vat_registration_id: registration.vat_registration_id,
      registration_country: registration.country,
      invoice_date: invoiceDate,
      valid_from: registration.valid_from,
      valid_to: registration.valid_to,
      archived: registration.archived,
    },
  }
}

/**
 * Why this invoice cannot be made under the registration, or null:
 *
 *  - the registration is archived, or does not cover the invoice date;
 *  - it charges the country's VAT in another currency than the country's
 *    return is filed in, and an invoice states its VAT in that currency
 *    (Article 230). A sale without VAT may be in any currency;
 *  - a line is something the registration's accounts cannot hold: a Swedish
 *    tax reduction, revenue spread over months, or an amount that is no sale.
 */
export function registrationInvoiceRefusal(
  sale: RegistrationSale,
  invoice: { invoice_date: string; currency: string; items: readonly RegistrationInvoiceLine[] },
): RegistrationInvoiceRefusal | null {
  const { registration } = sale
  const base = { vat_registration_id: registration.vat_registration_id, registration_country: registration.country }
  const dated = saleDateRefusal(registration, invoice.invoice_date)
  if (dated) return dated
  if (sale.purpose === 'sales_local' && invoice.currency !== registration.currency) {
    return {
      code: 'INVOICE_VAT_REGISTRATION_CURRENCY',
      details: { ...base, currency: invoice.currency, required: registration.currency },
    }
  }
  const rowsWhere = (test: (line: RegistrationInvoiceLine) => unknown) =>
    invoice.items.flatMap((line, index) => (line.line_type !== 'text' && test(line) ? [index + 1] : []))
  const unsupported = [
    { reason: 'deduction', rows: rowsWhere((line) => line.deduction_type) },
    { reason: 'accrual', rows: rowsWhere((line) => line.accrual_period_start || line.accrual_period_end) },
    {
      reason: 'account',
      rows: rowsWhere((line) => line.revenue_account && isZeroVatOnlyPostingAccount(line.revenue_account)),
    },
  ].find(({ rows }) => rows.length > 0)
  return unsupported
    ? { code: 'INVOICE_VAT_REGISTRATION_LINE_UNSUPPORTED', details: { ...base, ...unsupported } }
    : null
}

export type RegistrationRowAccounts =
  | { ok: true; revenue_account: string; vat_account: string | null }
  /** No account is set for this in the registration. */
  | { ok: false; missing: VatRegistrationSlot }

/**
 * The accounts a row books on under a registration: its sales account for the
 * kind of sale and rate, and its VAT account when the row carries VAT.
 *
 * `requested` is the row's own account (an article's, or one a person picked).
 * It is kept when it is one of the registration's accounts for exactly this;
 * any other sales account belongs to the Swedish return and is replaced.
 */
export function registrationRowAccounts(
  sale: RegistrationSale,
  rate: number,
  requested: string | null | undefined,
): RegistrationRowAccounts {
  const { accounts } = sale.registration
  const saleRate = sale.purpose === 'sales_local' ? rate : null
  const own = accounts.some(
    (account) =>
      account.account_number === requested && account.purpose === sale.purpose && account.rate === saleRate,
  )
  const revenueAccount = own && requested ? requested : registrationAccountFor(accounts, sale.purpose, saleRate)
  if (!revenueAccount) return { ok: false, missing: { purpose: sale.purpose, rate: saleRate } }
  if (sale.purpose !== 'sales_local') return { ok: true, revenue_account: revenueAccount, vat_account: null }
  const vatAccount = registrationAccountFor(accounts, 'output_vat', rate)
  if (!vatAccount) return { ok: false, missing: { purpose: 'output_vat', rate } }
  return { ok: true, revenue_account: revenueAccount, vat_account: vatAccount }
}

/**
 * Whether a stored row still books where its registration says: the check an
 * issue door makes on a draft whose registration may have changed since it
 * was saved.
 */
export function registrationRowFits(
  accounts: readonly VatRegistrationAccount[],
  purpose: RegistrationSalePurpose,
  row: { vat_rate: number; vat_amount: number; revenue_account?: string | null; vat_account?: string | null },
): boolean {
  const saleRate = purpose === 'sales_local' ? row.vat_rate : null
  const revenueFits = accounts.some(
    (account) => account.account_number === row.revenue_account && account.purpose === purpose && account.rate === saleRate,
  )
  if (!revenueFits) return false
  if (purpose !== 'sales_local') return !row.vat_account && row.vat_amount === 0
  return accounts.some(
    (account) =>
      account.account_number === row.vat_account
      && account.purpose === 'output_vat'
      && (account.rate === null || account.rate === row.vat_rate),
  )
}

/**
 * The countries where a business buyer owes the VAT on goods it buys there
 * from a seller that is registered but not established in the country, and
 * what their own law asks of the buyer. Member states choose this themselves
 * (Article 194), so only those whose law has been read are here.
 *
 *  - NL: Wet op de omzetbelasting 1968, artikel 12 lid 3. The buyer has to be
 *    established in the Netherlands; a Dutch VAT number alone is not enough.
 *  - FR: Code général des impôts, article 283-1. A French VAT number is enough.
 */
const BUYER_OWES_LOCAL_VAT: Readonly<Record<string, 'established' | 'registered'>> = {
  NL: 'established',
  FR: 'registered',
}

/** What makes a business buyer owe the VAT in the country; null where it has not been read. */
export function buyerOwesLocalVatWhen(country: string): 'established' | 'registered' | null {
  return BUYER_OWES_LOCAL_VAT[country] ?? null
}

/** Whether the buyer is a business with a checked VAT number of the registration's country, where that can make it owe the VAT. */
function buyerLikelyOwesVat(customer: VatTreatmentCustomer, country: string): boolean {
  return (
    buyerOwesLocalVatWhen(country) !== null
    && buyerVatNumberProblem(customer, 'sales_reverse_charge', country) === null
  )
}

/**
 * The kind of sale the form starts from when a registration is picked for
 * this customer. A start only: it is shown, and the person can change it.
 */
export function suggestedRegistrationSale(customer: VatTreatmentCustomer, country: string): RegistrationSalePurpose {
  return buyerLikelyOwesVat(customer, country) ? 'sales_reverse_charge' : 'sales_local'
}

/**
 * Goods sent from the registration's country to a private person in another
 * EU country carry the VAT of the country they arrive in. Skatteverket,
 * "Sälja varor till andra EU-länder": a Swedish company that sends goods from
 * its stock in Germany to a private buyer in Poland charges Polish VAT and
 * declares it through OSS, and the yearly threshold is not for a seller that
 * is registered for VAT in other EU countries. Only the seller knows where
 * the goods go, so without a delivery country the buyer's own country is a
 * question, not an answer. Null when nothing points abroad.
 */
function consumerSaleElsewhere(
  customer: VatTreatmentCustomer,
  country: string,
  deliveryCountry: string | null,
): InvoiceVatWarning | null {
  if (customer.customer_type !== 'individual' || !isOtherEuCountry(country)) return null
  const destination = normalizeCountryCode(deliveryCountry ?? customer.country)
  if (!destination || sameVatArea(destination, country) || !isEuGoodsDestination(destination)) return null
  const named = { sv: getCountryName(destination, 'sv'), en: getCountryName(destination, 'en') }
  const sent = {
    sv: deliveryCountry ? `Varorna skickas till en privatperson i ${named.sv}. Då` : `Köparen är en privatperson i ${named.sv}. Om varorna skickas dit`,
    en: deliveryCountry
      ? `The goods are sent to a private person in another EU country (${named.en}). That`
      : `The buyer is a private person in another EU country (${named.en}). If the goods are sent there, that`,
  }
  const declared =
    destination === 'SE'
      ? { sv: 'Gör fakturan med det svenska momsnumret.', en: 'Make the invoice under the Swedish VAT number.' }
      : {
          sv: 'Den redovisas genom One Stop Shop (OSS) eller en momsregistrering där.',
          en: 'It is declared through the One Stop Shop (OSS) or a VAT registration there.',
        }
  return {
    code: 'LOCAL_VAT_TO_CONSUMER_IN_OTHER_COUNTRY',
    message_sv: `${sent.sv} gäller momsen i ${named.sv}, inte momsen i ${getCountryName(country, 'sv')}. ${declared.sv}`,
    message_en: `${sent.en} country's VAT applies, not the VAT of the country you sell from (${getCountryName(country, 'en')}). ${declared.en}`,
    remediation: {
      description:
        "Goods the buyer collects in the registration's country carry its VAT: keep the invoice. Goods sent to the buyer's country carry that country's VAT: do not make the invoice under this registration.",
    },
  }
}

/**
 * What an invoice under a registration is told about its VAT without being
 * refused. `deliveryCountry` is the one it states, if any.
 */
export function explainRegistrationVat(
  customer: VatTreatmentCustomer,
  sale: RegistrationSale,
  deliveryCountry: string | null,
): InvoiceVatWarning[] {
  const { country } = sale.registration
  if (sale.purpose !== 'sales_local') return []
  const consumer = consumerSaleElsewhere(customer, country, deliveryCountry)
  if (consumer) return [consumer]
  if (!buyerLikelyOwesVat(customer, country)) return []
  const numberIsEnough = buyerOwesLocalVatWhen(country) === 'registered'
  return [
    {
      code: 'LOCAL_VAT_TO_BUYER_REGISTERED_THERE',
      message_sv: `Köparen har ett momsnummer i ${getCountryName(country, 'sv')}. ${
        numberIsEnough ? 'Om ni inte är etablerade där' : 'Om köparen är etablerad där och ni inte är det'
      } är det köparen som ska redovisa momsen, och fakturan ska inte ha moms.`,
      message_en: `The buyer has a VAT number in the country you sell from (${getCountryName(country, 'en')}). If ${
        numberIsEnough ? 'you are not established there' : 'the buyer is established there and you are not'
      }, the buyer accounts for the VAT and the invoice should carry none.`,
      remediation: {
        description: 'State vat_treatment reverse_charge_domestic when the buyer owes the VAT; the lines then carry 0 %.',
      },
    },
  ]
}
