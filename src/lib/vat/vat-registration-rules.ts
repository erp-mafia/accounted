import { compactVatNumber, VAT_NUMBER_FORMATS } from '@/lib/invariants/vat-number'
import { RIKSBANKEN_CURRENCIES } from '@/lib/currency/riksbanken-currencies'
import { roundOre } from '@/lib/money'
import { getCountryName, isAssignedCountryCode, vatTerritoryOf } from './country-codes'
import { EU_COUNTRIES, isOtherEuCountry } from './eu-countries'
import { isDeclarationVatAccount } from './moms-box-mapping'
import { isOssVatRate } from './oss-accounts'

/**
 * VAT registrations in other countries (vat_registrations,
 * vat_registration_accounts): the rules every door shares.
 *
 * A company with stock in the Netherlands is registered for VAT there. Its
 * Dutch sales, the Dutch VAT on them and the Dutch VAT it pays are declared in
 * the Dutch return and stay out of the Swedish one. The accounts say which
 * country a line belongs to: each account in a registration has one purpose,
 * and a sale with local VAT has an account per rate.
 *
 * Pure and client-safe: the settings form and the service
 * (./vat-registrations.ts) read the same file. The migration
 * 20261223161507_vat_registrations holds the same purposes, account ranges
 * and rate rules as CHECKs.
 */

export const VAT_REGISTRATION_PURPOSES = [
  'sales_local',
  'sales_reverse_charge',
  'sales_eu',
  'sales_export',
  'output_vat',
  'output_vat_self',
  'input_vat',
  'input_vat_self',
  'settlement',
] as const

export type VatRegistrationPurpose = (typeof VAT_REGISTRATION_PURPOSES)[number]

interface PurposeRule {
  /** The account numbers the purpose can sit on. */
  accounts: RegExp
  /** Those numbers in words, for a refusal. */
  accountsSv: string
  accountsEn: string
  /** Whether the account names a local rate: always, if it holds one rate only, or never. */
  rate: 'required' | 'optional' | 'none'
}

const SALES = { accounts: /^3\d{3,}$/, accountsSv: 'ett intäktskonto (3xxx)', accountsEn: 'a revenue account (3xxx)' }
// Four accounts have a Swedish meaning no purpose can share. 2610-2649 are read
// by the Swedish momsdeklaration and 2650 nets it. 1650 and 1630 (skattekontot)
// are how the declaration tells a momsredovisning from a correction: a move from
// 2641 to either is read as one, and stays out of ruta 48. 2670 is the OSS
// return's VAT account.
const VAT = {
  accounts: /^(?!(?:2650|2670)$)26[5-9]\d+$/,
  accountsSv: 'ett konto 2651-2699 utom 2670 (2610-2650 hör till den svenska momsdeklarationen och 2670 till OSS)',
  accountsEn: 'an account 2651-2699 other than 2670 (2610-2650 belong to the Swedish VAT return and 2670 to OSS)',
}

const PURPOSE_RULES: Readonly<Record<VatRegistrationPurpose, PurposeRule>> = {
  sales_local: { ...SALES, rate: 'required' },
  sales_reverse_charge: { ...SALES, rate: 'none' },
  sales_eu: { ...SALES, rate: 'none' },
  sales_export: { ...SALES, rate: 'none' },
  output_vat: { ...VAT, rate: 'optional' },
  output_vat_self: { ...VAT, rate: 'optional' },
  input_vat: { ...VAT, rate: 'none' },
  input_vat_self: { ...VAT, rate: 'none' },
  settlement: {
    accounts: /^(?!(?:1630|1650|2650|2670)$)(?:16|26[5-9])\d+$/,
    accountsSv: 'ett konto 16xx utom 1630 och 1650, eller 2651-2699 utom 2670 (de hör till den svenska momsen, skattekontot och OSS)',
    accountsEn: 'an account 16xx other than 1630 and 1650, or 2651-2699 other than 2670 (those belong to Swedish VAT, the tax account and OSS)',
    rate: 'none',
  },
}

export function purposeRule(purpose: VatRegistrationPurpose): PurposeRule {
  return PURPOSE_RULES[purpose]
}

/** Whether an account with this number can have the purpose. */
export function accountSuitsPurpose(accountNumber: string, purpose: VatRegistrationPurpose): boolean {
  return PURPOSE_RULES[purpose].accounts.test(accountNumber)
}

/** One account of a registration and what it is for. */
export interface VatRegistrationAccount {
  account_number: string
  purpose: VatRegistrationPurpose
  /** Percent. Null on an output VAT account that holds every rate. */
  rate: number | null
  /** The account new documents take for this purpose and rate. */
  is_default: boolean
}

/** What an account is needed for: a purpose, and the rate where the purpose has one. */
export interface VatRegistrationSlot {
  purpose: VatRegistrationPurpose
  rate: number | null
}

/**
 * Whether the country can hold a registration: an assigned ISO 3166-1 alpha-2
 * code other than Sweden, whose number is in company_settings, a territory in
 * another country's VAT area (vatTerritoryOf), and Northern Ireland (XI):
 * goods there follow the EU's rules and the rest the United Kingdom's, which
 * one list of accounts cannot tell apart.
 */
export function isRegistrationCountry(country: string): boolean {
  return country !== 'SE' && country !== 'XI' && isAssignedCountryCode(country) && vatTerritoryOf(country) === null
}

/** The currency an EU country's VAT return is filed in; null when the caller must say. */
export function registrationDefaultCurrency(country: string): string | null {
  return EU_COUNTRIES.find((candidate) => candidate.code === country)?.currency ?? null
}

/**
 * How the country's own list of EU sales takes a buyer, in whole euro: the
 * Netherlands one amount, which box 3b adds up; France what was sold and what
 * was credited, on a line each (codes 21 and 25). Null: not mapped, or a
 * return that is not in euro.
 */
export function euSalesListOf({ country, currency }: { country: string; currency: string }): 'one_amount' | 'credited_apart' | null {
  if (currency !== 'EUR') return null
  return country === 'NL' ? 'one_amount' : country === 'FR' ? 'credited_apart' : null
}

/** A currency the return can be filed in: one with a published rate against the krona. */
export function isRegistrationCurrency(currency: string): boolean {
  return RIKSBANKEN_CURRENCIES.includes(currency)
}

const OTHER_VAT_NUMBER = /^[A-Z0-9][A-Z0-9 .+*-]{2,28}[A-Z0-9+*]$/

export type RegistrationVatNumber =
  | { ok: true; value: string }
  | { ok: false; messageSv: string; messageEn: string }

/**
 * The number as it is stored and printed. An EU number without spaces and
 * with its VIES prefix, which is added when it was left out, in the form that
 * country gives its numbers. A country outside the EU has no shared form: its
 * number keeps the separators it is printed with.
 */
export function registrationVatNumber(country: string, input: string): RegistrationVatNumber {
  const eu = EU_COUNTRIES.find((candidate) => candidate.code === country)
  if (!eu) {
    const value = input.trim().replace(/\s+/g, ' ').toUpperCase()
    if (OTHER_VAT_NUMBER.test(value)) return { ok: true, value }
    return {
      ok: false,
      messageSv: `${input.trim()} ser inte ut som ett momsnummer.`,
      messageEn: `${input.trim()} does not look like a VAT number.`,
    }
  }
  const format = VAT_NUMBER_FORMATS[eu.vatPrefix]!
  const compact = compactVatNumber(input)
  // Greece writes EL, and is often written GR.
  const prefixed = [eu.vatPrefix, eu.code].includes(compact.slice(0, 2)) && format.pattern.test(compact.slice(2))
  const national = prefixed ? compact.slice(2) : compact
  if (format.pattern.test(national)) return { ok: true, value: `${eu.vatPrefix}${national}` }
  return {
    ok: false,
    messageSv: `Ett momsnummer i ${eu.name} är ${eu.vatPrefix} följt av ${format.sv}.`,
    messageEn: `${eu.nameEn}: a VAT number is ${eu.vatPrefix} followed by ${format.en}.`,
  }
}

/** The most rates one registration holds. */
export const MAX_REGISTRATION_RATES = 10

/** A local VAT rate in percent, above 0 and below 100, with at most two decimals. */
export function isRegistrationRate(rate: number): boolean {
  return isOssVatRate(rate)
}

/** The rates as they are stored: two decimals, each once, the highest first. */
export function registrationRates(rates: readonly number[]): number[] {
  return [...new Set(rates.map(roundOre))].sort((a, b) => b - a)
}

/** Whether the registration covers a document dated `date` (YYYY-MM-DD). */
export function registrationCovers(
  registration: { valid_from: string | null; valid_to: string | null },
  date: string,
): boolean {
  return (
    (registration.valid_from === null || registration.valid_from <= date)
    && (registration.valid_to === null || date <= registration.valid_to)
  )
}

/**
 * The account a document takes for a purpose at a rate: the default for that
 * rate, else the default that holds every rate. The deduction of VAT the
 * company owes as the buyer goes with the other input VAT when it has no
 * account of its own.
 */
export function registrationAccountFor(
  accounts: readonly VatRegistrationAccount[],
  purpose: VatRegistrationPurpose,
  rate: number | null = null,
): string | null {
  const defaults = accounts.filter((account) => account.is_default && account.purpose === purpose)
  const match = defaults.find((account) => account.rate === rate) ?? defaults.find((account) => account.rate === null)
  if (match) return match.account_number
  return purpose === 'input_vat_self' ? registrationAccountFor(accounts, 'input_vat') : null
}

/**
 * What a registration needs an account for. Sales to other EU countries and
 * the buyer accounting for the VAT belong to a country in the EU; a sale out
 * of any other country is an export.
 */
export function registrationSlots(country: string, rates: readonly number[]): VatRegistrationSlot[] {
  const slot = (purpose: VatRegistrationPurpose, rate: number | null = null): VatRegistrationSlot => ({ purpose, rate })
  return [
    ...rates.map((rate) => slot('sales_local', rate)),
    ...(isOtherEuCountry(country) ? [slot('sales_reverse_charge'), slot('sales_eu')] : []),
    slot('sales_export'),
    slot('output_vat'),
    slot('output_vat_self'),
    slot('input_vat'),
    slot('settlement'),
  ]
}

/** The slots no account fills yet. */
export function missingRegistrationSlots(
  country: string,
  rates: readonly number[],
  accounts: readonly VatRegistrationAccount[],
): VatRegistrationSlot[] {
  return registrationSlots(country, rates).filter((slot) => {
    if (registrationAccountFor(accounts, slot.purpose, slot.rate) !== null) return false
    // One output VAT account per rate fills the slot that holds every rate.
    if (slot.purpose === 'output_vat' || slot.purpose === 'output_vat_self') {
      return !rates.every((rate) => registrationAccountFor(accounts, slot.purpose, rate) !== null)
    }
    return true
  })
}

/** The name an account added to the kontoplan gets, in Swedish like the rest of it. */
export function registrationAccountName(country: string, slot: VatRegistrationSlot): string {
  const name = getCountryName(country)
  const rate = slot.rate === null ? '' : ` ${slot.rate.toLocaleString('sv-SE')} %`
  switch (slot.purpose) {
    case 'sales_local':
      return `Försäljning ${name}${rate}`
    case 'sales_reverse_charge':
      return `Försäljning ${name}, omvänd moms`
    case 'sales_eu':
      return `Försäljning från ${name} till annat EU-land`
    case 'sales_export':
      return `Export från ${name}`
    case 'output_vat':
      return `Utgående moms ${name}${rate}`
    case 'output_vat_self':
      return `Utgående moms ${name}, omvänd${rate}`
    case 'input_vat':
      return `Ingående moms ${name}`
    case 'input_vat_self':
      return `Ingående moms ${name}, omvänd`
    case 'settlement':
      return `Momsredovisning ${name}`
  }
}

/** A run of numbers the plan takes accounts from, and where a block may start in it. */
interface NumberRange {
  from: number
  to: number
  step: number
}

// BAS group 31 is sales outside Sweden and 26 is VAT. BAS gives none of these
// numbers a meaning of its own.
const SALES_NUMBERS: readonly NumberRange[] = [{ from: 3110, to: 3199, step: 10 }]
const VAT_NUMBERS: readonly NumberRange[] = [
  { from: 2680, to: 2699, step: 1 },
  { from: 2671, to: 2679, step: 1 },
]

/**
 * `count` free numbers: in a row after the registration's own, else in a row
 * where the ranges have room for them, else wherever they are.
 */
function freeNumbers(
  ranges: readonly NumberRange[],
  count: number,
  taken: (accountNumber: string) => boolean,
  own: readonly string[],
): string[] {
  for (const { from, to, step } of ranges) {
    const inRange = own.map(Number).filter((number) => number >= from && number <= to)
    const starts = inRange.length > 0 ? [Math.max(...inRange) + 1] : []
    for (let start = from; start <= to; start += step) starts.push(start)
    for (const start of starts) {
      const block = Array.from({ length: count }, (_, i) => String(start + i))
      if (start + count - 1 <= to && !block.some(taken)) return block
    }
  }
  return ranges
    .flatMap(({ from, to }) => Array.from({ length: to - from + 1 }, (_, i) => String(from + i)))
    .filter((accountNumber) => !taken(accountNumber))
    .slice(0, count)
}

export interface PlannedRegistrationAccount extends VatRegistrationAccount {
  account_name: string
}

/**
 * New accounts for the slots given: the country's sales accounts in a row and
 * its VAT accounts in a row, on numbers the kontoplan does not use (`taken`),
 * beside the accounts the registration already has (`own`). Null when there
 * are not enough numbers left.
 */
export function planRegistrationAccounts(
  country: string,
  slots: readonly VatRegistrationSlot[],
  taken: (accountNumber: string) => boolean,
  own: readonly string[] = [],
): PlannedRegistrationAccount[] | null {
  const sales = slots.filter((slot) => slot.purpose.startsWith('sales_'))
  const vat = slots.filter((slot) => !slot.purpose.startsWith('sales_'))
  const salesNumbers = freeNumbers(SALES_NUMBERS, sales.length, taken, own)
  const vatNumbers = freeNumbers(VAT_NUMBERS, vat.length, taken, own)
  if (salesNumbers.length < sales.length || vatNumbers.length < vat.length) return null
  const planned = (slot: VatRegistrationSlot, accountNumber: string): PlannedRegistrationAccount => ({
    account_number: accountNumber,
    account_name: registrationAccountName(country, slot),
    purpose: slot.purpose,
    rate: slot.rate,
    is_default: true,
  })
  return [
    ...sales.map((slot, i) => planned(slot, salesNumbers[i]!)),
    ...vat.map((slot, i) => planned(slot, vatNumbers[i]!)),
  ]
}

/**
 * What a country's VAT is cleared against when it does not go to the
 * registration's own settlement account: money (19), tax accounts and other
 * claims (16, 265-269), the owner (20), tax debts (25) and other debts (28,
 * 29). Customers, suppliers, sales and purchases are none: beside them the VAT
 * is the trade's. Nor are the Swedish VAT accounts (2610-2649): VAT moved there
 * is VAT that was never this country's.
 */
export const isVatClearingAccount = (accountNumber: string): boolean => /^(16|19|20|25|26[5-9]|28|29)/.test(accountNumber)

/** Where VAT is kept, any country's: BAS 26, and 1650 for VAT to get back. */
export const holdsAnyVat = (accountNumber: string): boolean => /^(26|1650)/.test(accountNumber)

/** The side a Swedish VAT account grows on: 1 in credit, output VAT; -1 in debit, input VAT. Null for any other account. */
export const swedishVatSide = (accountNumber: string): 1 | -1 | null =>
  isDeclarationVatAccount(accountNumber) ? (accountNumber.startsWith('264') ? -1 : 1) : null

/** Interest that can stand beside the VAT on such a payment, paid or received. */
export const isVatInterestAccount = (accountNumber: string): boolean => /^8[34]/.test(accountNumber)

/** BAS 10-12, what a company buys to keep: the French return wants its VAT on a line of its own. */
export const isFixedAssetAccount = (accountNumber: string): boolean => /^1[0-2]/.test(accountNumber)

/**
 * What else a purchase is booked on beside its VAT: stock and every cost
 * class. Wider than isPurchaseAccount (bas-data/purchase-accounts.ts), which
 * leaves out the stock a warehouse abroad is filled with. An advance to a
 * supplier (148) is a claim, not goods.
 */
export const isGoodsOrCostAccount = (accountNumber: string): boolean => /^(14[^8]|[4-7])/.test(accountNumber)
