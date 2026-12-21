import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import {
  CURRENCIES,
  type CompanySettings,
  type Currency,
  type Invoice,
  type InvoicePaymentAccount,
  type PrintedInvoice,
} from '@/types'
import { formatIbanGroups } from '@/lib/company/connection-iban'

export const INVOICE_PAYMENT_ACCOUNT_CURRENCIES: readonly Currency[] = CURRENCIES

/** The fields of an invoice payment account: where a customer pays an invoice. */
export const PAYMENT_FIELDS: readonly (keyof InvoicePaymentAccount)[] = [
  'bank_name',
  'clearing_number',
  'account_number',
  'bankgiro',
  'plusgiro',
  'swish',
  'iban',
  'bic',
  'bank_code',
  'foreign_account_number',
]

/**
 * Currencies whose domestic banking systems do not use IBAN, and what each
 * one calls its routing identifier: the label key, the name a message uses
 * and an example in the form banks write it. A payment account in one of
 * these may be identified by bank_code + account number + BIC instead of an
 * IBAN. Any other non-SEK currency still requires IBAN. Extend here when a
 * non-IBAN currency is added to Currency.
 */
const BANK_CODES = {
  USD: { labelKey: 'routing_number', name: 'routing number', example: '021000021' },
  GBP: { labelKey: 'sort_code', name: 'sort code', example: '12-34-56' },
  AUD: { labelKey: 'bsb', name: 'BSB', example: '123-456' },
} as const satisfies Partial<Record<Currency, { labelKey: string; name: string; example: string }>>

type NonIbanCurrency = keyof typeof BANK_CODES

export const NON_IBAN_CURRENCIES = Object.keys(BANK_CODES) as readonly Currency[]

export function isNonIbanCurrency(currency: Currency): currency is NonIbanCurrency {
  return NON_IBAN_CURRENCIES.includes(currency)
}

/** The routing identifier's name per currency, for labels and messages. */
export function bankCodeLabelKey(
  currency: Currency,
): (typeof BANK_CODES)[NonIbanCurrency]['labelKey'] | 'bank_code' {
  return isNonIbanCurrency(currency) ? BANK_CODES[currency].labelKey : 'bank_code'
}

/** An example routing identifier in the currency, for a form's placeholder. */
export function bankCodeExample(currency: Currency): string | undefined {
  return isNonIbanCurrency(currency) ? BANK_CODES[currency].example : undefined
}

/** True when a foreign account is fully identified WITHOUT an IBAN. */
export function hasNonIbanForeignRouting(account: Partial<InvoicePaymentAccount> | null): boolean {
  return !!(account?.bank_code && account?.foreign_account_number && account?.bic)
}

function clean(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

export function legacySekInvoicePaymentAccount(
  company: Pick<CompanySettings, keyof InvoicePaymentAccount>,
): InvoicePaymentAccount {
  return {
    bank_name: clean(company.bank_name),
    clearing_number: clean(company.clearing_number),
    account_number: clean(company.account_number),
    bankgiro: clean(company.bankgiro),
    plusgiro: clean(company.plusgiro),
    swish: clean(company.swish),
    iban: clean(company.iban),
    bic: clean(company.bic),
    bank_code: null,
    foreign_account_number: null,
  }
}

export function normalizeInvoicePaymentAccount(
  account: Partial<InvoicePaymentAccount>,
): InvoicePaymentAccount {
  return {
    bank_name: clean(account.bank_name),
    clearing_number: clean(account.clearing_number),
    account_number: clean(account.account_number),
    bankgiro: clean(account.bankgiro),
    plusgiro: clean(account.plusgiro),
    swish: clean(account.swish),
    iban: clean(account.iban)?.replace(/\s/g, '').toUpperCase() ?? null,
    bic: clean(account.bic)?.replace(/\s/g, '').toUpperCase() ?? null,
    bank_code: clean(account.bank_code)?.replace(/\s/g, '') ?? null,
    foreign_account_number: clean(account.foreign_account_number)?.replace(/\s/g, '') ?? null,
  }
}

/**
 * The payee an invoice prints, in precedence order:
 *   1. `override`: the invoice's own frozen payee (invoices.payment_details,
 *      written when the invoice chose a bank account and refreshed at issue).
 *   2. The company's payment account for the invoice currency
 *      (company_settings.invoice_payment_accounts, mirrored from the default
 *      cash account per currency since migration 20260904010000).
 *   3. For SEK only, the legacy flat bank columns.
 */
export function resolveInvoicePaymentAccount(
  company: CompanySettings,
  currency: Currency,
  override?: Partial<InvoicePaymentAccount> | null,
): InvoicePaymentAccount | null {
  if (override) return normalizeInvoicePaymentAccount(override)
  const configured = company.invoice_payment_accounts?.[currency]
  if (configured) return normalizeInvoicePaymentAccount(configured)
  return currency === 'SEK' ? legacySekInvoicePaymentAccount(company) : null
}

/**
 * One line of what an account prints on the invoice, in the order the
 * invoice shows them: "BG 5050-1234 · Swish 1234567890 · IBAN SE12 3456 ...".
 * Empty when the account has nothing printable.
 */
export function summarizeInvoicePaymentAccount(account: InvoicePaymentAccount | null): string {
  if (!account) return ''
  const parts: string[] = []
  if (account.bankgiro) parts.push(`BG ${account.bankgiro}`)
  if (account.plusgiro) parts.push(`PG ${account.plusgiro}`)
  if (account.clearing_number && account.account_number) {
    parts.push(`${account.clearing_number}-${account.account_number}`)
  }
  if (account.swish) parts.push(`Swish ${account.swish}`)
  if (account.iban) parts.push(`IBAN ${formatIbanGroups(account.iban)}`)
  if (!account.iban && account.bank_code && account.foreign_account_number) {
    parts.push(`${account.bank_code} ${account.foreign_account_number}`)
  }
  return parts.join(' · ')
}

/**
 * The payee a SEK invoice prints when the company has neither a default
 * payee account nor a saved SEK entry: the bank details typed on the
 * company profile (the legacy company_settings columns). Null when a SEK
 * entry exists (then the entry prints, not the profile) or when the
 * profile details cannot be paid to. Same resolution as the renderers, so
 * a settings page that shows this never disagrees with the invoice.
 */
export function printedLegacySekAccount(company: CompanySettings): InvoicePaymentAccount | null {
  if (company.invoice_payment_accounts?.SEK) return null
  const account = resolveInvoicePaymentAccount(company, 'SEK')
  return hasUsableInvoicePaymentAccount(account, 'SEK') ? account : null
}

export function hasUsableInvoicePaymentAccount(
  account: InvoicePaymentAccount | null,
  currency: Currency,
): boolean {
  if (!account) return false
  if (currency !== 'SEK') {
    // A foreign account is usable with an IBAN, or (for non-IBAN banking
    // systems) with a bank code + account number + BIC. Anything else would
    // print an invoice the customer cannot pay from.
    return !!account.iban || (isNonIbanCurrency(currency) && hasNonIbanForeignRouting(account))
  }
  return !!(
    account.iban
    || account.bankgiro
    || account.plusgiro
    || account.swish
    || (account.clearing_number && account.account_number)
  )
}

export function invoiceRequiresPaymentAccount(
  invoice: Pick<PrintedInvoice, 'credited_invoice_id' | 'document_type'> & Partial<Pick<Invoice, 'total'>>,
): boolean {
  return !isCreditNoteDocument(invoice)
    && invoice.document_type !== 'delivery_note'
    && invoice.document_type !== 'proforma'
    // A quote (offert) or an order confirmation is never a payment request:
    // nothing to pay to.
    && invoice.document_type !== 'quote'
    && invoice.document_type !== 'order_confirmation'
}

export function hasRequiredInvoicePaymentAccount(
  company: CompanySettings,
  invoice: Pick<Invoice, 'credited_invoice_id' | 'currency' | 'document_type'>
    & Partial<Pick<Invoice, 'payment_details' | 'total'>>,
): boolean {
  return !invoiceRequiresPaymentAccount(invoice)
    || hasUsableInvoicePaymentAccount(
      resolveInvoicePaymentAccount(company, invoice.currency, invoice.payment_details ?? null),
      invoice.currency,
    )
}

/**
 * What "payment account missing" means for THIS currency, in the user's
 * words. The registry entry for INVOICE_SEND_PAYMENT_ACCOUNT_MISSING has to
 * stay currency-neutral; on a SEK invoice its "betalningskonto för vald
 * valuta" read as a foreign-currency account when the gap was simply the
 * company's bankgiro (#2126). Pure: shared by the server envelopes, the
 * staged-operation commit path and the client-side error mapper.
 */
export function describeMissingInvoicePaymentAccount(
  currency: Currency,
): { sv: string; en: string } {
  if (currency === 'SEK') {
    return {
      sv: 'Fakturan saknar betalningsuppgifter: företaget har inget bankgiro, plusgiro, Swish-nummer eller bankkonto att skriva på fakturan. Lägg till ett under Inställningar → Försäljning och inköp → Fakturor och försök igen.',
      en: 'The invoice has no payment details: the company has no bankgiro, plusgiro, Swish number or bank account to print on the invoice. Add one under Inställningar → Försäljning och inköp → Fakturor (Settings → Sales and purchases → Invoices) and try again.',
    }
  }
  // The gap is almost always the choice, not a missing account (crm#1273):
  // the company's SEK account with an IBAN can be the payee, and "a payment
  // account for EUR" sent people looking for an account in EUR. Name the
  // setting and each step on the way there.
  const routingSv = isNonIbanCurrency(currency)
    ? ` (eller ${BANK_CODES[currency].name}, kontonummer och BIC)`
    : ''
  const routingEn = isNonIbanCurrency(currency)
    ? ` (or its ${BANK_CODES[currency].name}, account number and BIC)`
    : ''
  return {
    sv: `Fakturan är i ${currency}, men inget bankkonto är valt för ${currency}. Det kan vara företagets vanliga konto i SEK: kunden betalar till kontots IBAN. Gå till Inställningar → Försäljning och inköp → Fakturor, Bankkonton för kundfakturor: fyll i kontots IBAN${routingSv} om det saknas, lägg till ${currency} under Lägg till valuta och välj kontot som Standard ${currency}. Försök sedan igen.`,
    en: `The invoice is in ${currency}, but no bank account is chosen for ${currency}. It can be the company's usual SEK account: the customer pays to its IBAN. Go to Inställningar → Försäljning och inköp → Fakturor (Settings → Sales and purchases → Invoices), Bank accounts for customer invoices: fill in the account's IBAN${routingEn} if it is missing, add ${currency} under Add currency and choose the account as Default ${currency}. Then try again.`,
  }
}

export function isInvoicePaymentAccountCurrency(value: unknown): value is Currency {
  return typeof value === 'string' && (INVOICE_PAYMENT_ACCOUNT_CURRENCIES as readonly string[]).includes(value)
}

export class InvoicePaymentAccountMissingError extends Error {
  readonly code = 'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING'
  readonly currency: Currency

  constructor(currency: Currency) {
    super(`Invoice payment account is missing for ${currency}.`)
    this.name = 'InvoicePaymentAccountMissingError'
    this.currency = currency
  }
}

export function assertInvoicePaymentAccountForRender(
  company: CompanySettings,
  currency: Currency,
  override?: Partial<InvoicePaymentAccount> | null,
): void {
  if (
    !hasUsableInvoicePaymentAccount(
      resolveInvoicePaymentAccount(company, currency, override),
      currency,
    )
  ) {
    throw new InvoicePaymentAccountMissingError(currency)
  }
}

/**
 * Return invoice render settings with only the matching payment account.
 * Foreign invoices never inherit the legacy SEK payment details. `override`
 * is the invoice's own frozen payee (invoices.payment_details) when it chose
 * a bank account; the templates keep reading company.bankgiro etc.
 */
export function companyWithInvoicePaymentAccount(
  company: CompanySettings,
  currency: Currency,
  override?: Partial<InvoicePaymentAccount> | null,
): CompanySettings {
  const account = resolveInvoicePaymentAccount(company, currency, override)
  const updates = Object.fromEntries(
    PAYMENT_FIELDS.map((field) => [field, account?.[field] ?? null]),
  ) as Pick<CompanySettings, keyof InvoicePaymentAccount>
  return { ...company, ...updates }
}
