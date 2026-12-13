/**
 * The invoice flow's own fix for an invoice with nothing to pay to
 * (INVOICE_SEND_PAYMENT_ACCOUNT_MISSING): what the payment-details panel in
 * the send dialog, the invoice page and the editor offers before a person
 * would otherwise be sent to Inställningar. The refusal itself is unchanged
 * (hasRequiredInvoicePaymentAccount); this only proposes how to meet it.
 *
 * Pure: the panel loads the company's bank accounts and payee defaults
 * (GET /api/cash-accounts/payee-defaults) and saves through the same routes
 * the settings page uses (saveInvoicePayee).
 */
import type { CashAccount, Currency, InvoicePayeeDefault, InvoicePaymentAccount } from '@/types'
import {
  cashAccountPayee,
  invoicePayeeCandidates,
  isBankCashAccount,
} from '@/lib/cash-accounts/invoice-payee-rules'
import {
  hasNonIbanForeignRouting,
  hasUsableInvoicePaymentAccount,
  isNonIbanCurrency,
  normalizeInvoicePaymentAccount,
  summarizeInvoicePaymentAccount,
} from '@/lib/cash-accounts/invoice-payment-accounts'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import {
  formatBankgiroNumber,
  formatPlusgiroNumber,
  validateBankgiroNumber,
  validatePlusgiroNumber,
} from '@/lib/bankgiro/luhn'
import { isValidSwish, normaliseSwish } from '@/lib/payments/swish'

/** One click that gives the invoice something to pay to. */
export type InvoicePayeeQuickFix =
  /** The account already prints what the currency needs: choose it as the currency's default. */
  | { kind: 'choose'; account: CashAccount; printed: string }
  /** Only the bank connection knows the account's IBAN: print it on the account, then choose it. */
  | { kind: 'bank_iban'; account: CashAccount; iban: string; printed: string }

export interface InvoicePayeeFix {
  currency: Currency
  /** The one-click fixes, best first: an account that prints details, then a bank connection's IBAN. */
  quick: InvoicePayeeQuickFix[]
  /**
   * The account typed details land on: the currency's default account, else
   * an account in the invoice currency (the primary first), else any bank
   * account. Null when the company has no enabled bank account at all.
   */
  formAccount: CashAccount | null
}

/**
 * How to give an invoice in `currency` a payee from the company's own bank
 * accounts, without inventing a number: an account whose details are typed
 * but not chosen for the currency is offered as the choice, and an account
 * whose bank connection knows its IBAN is offered with that IBAN. A
 * bankgiro, plusgiro, Swish number or clearing and account number is never
 * derived; those are typed (formAccount). The primary account comes first.
 */
export function proposeInvoicePayeeFix(input: {
  accounts: readonly CashAccount[]
  defaults: readonly Pick<InvoicePayeeDefault, 'currency' | 'cash_account_id'>[]
  currency: Currency
}): InvoicePayeeFix {
  const { currency } = input
  const defaultId = input.defaults.find((row) => row.currency === currency)?.cash_account_id ?? null
  // Stable sort: the primary account first, the rest in the order given.
  const ordered = [...input.accounts].sort((a, b) => Number(b.is_primary) - Number(a.is_primary))

  // One entry per account: an account that already prints something is
  // offered as the choice (candidates list those first), never again with
  // its bank IBAN. `printed` is what the invoice prints after the click.
  const seen = new Set<string>()
  const quick = invoicePayeeCandidates(ordered, currency).flatMap<InvoicePayeeQuickFix>(({ account, bankIban }) => {
    if (seen.has(account.id)) return []
    seen.add(account.id)
    if (bankIban) {
      const printed = invoicePayeePrinted({ ...cashAccountPayee(account), iban: bankIban }, currency)
      return [{ kind: 'bank_iban', account, iban: bankIban, printed }]
    }
    // Choosing the account that already is the default changes nothing.
    if (account.id === defaultId) return []
    return [{ kind: 'choose', account, printed: invoicePayeePrinted(cashAccountPayee(account), currency) }]
  })

  const enabledBank = ordered.filter((account) => account.enabled && isBankCashAccount(account))
  const formAccount =
    enabledBank.find((account) => account.id === defaultId)
    ?? enabledBank.find((account) => account.currency === currency)
    ?? enabledBank[0]
    ?? null

  return { currency, quick, formAccount }
}

/**
 * What the invoice prints for the payer, as one line: the whole account on
 * a SEK invoice ("BG 5050-1234 · Swish 1234567890"), the IBAN or the
 * foreign routing on any other (a giro does not reach a foreign payer).
 */
export function invoicePayeePrinted(payee: Partial<InvoicePaymentAccount>, currency: Currency): string {
  const account = normalizeInvoicePaymentAccount(payee)
  if (isLedgerCurrency(currency)) return summarizeInvoicePaymentAccount(account)
  return summarizeInvoicePaymentAccount(normalizeInvoicePaymentAccount({
    iban: account.iban,
    bank_code: account.bank_code,
    foreign_account_number: account.foreign_account_number,
  }))
}

/** The payee fields the panel asks for, per invoice currency. */
export type InvoicePayeeFormField =
  | 'bankgiro'
  | 'plusgiro'
  | 'swish'
  | 'clearing_number'
  | 'account_number'
  | 'iban'
  | 'bic'
  | 'bank_code'
  | 'foreign_account_number'

/**
 * SEK: the ways a Swedish payer pays (bankgiro, plusgiro, Swish, or the
 * bank account). Any other currency: the account's IBAN and BIC, and for a
 * currency whose banks use no IBAN (USD, GBP, AUD) the routing code and account
 * number too. The same fields, labels and rules as the settings page.
 */
export function invoicePayeeFormFields(currency: Currency): InvoicePayeeFormField[] {
  // In pairs, as the form lays them out two by two.
  if (isLedgerCurrency(currency)) return ['bankgiro', 'plusgiro', 'clearing_number', 'account_number', 'swish']
  return isNonIbanCurrency(currency) ? ['iban', 'bic', 'bank_code', 'foreign_account_number'] : ['iban', 'bic']
}

/** A field the form refuses: a key of settings_invoice_payment_accounts and its values. */
export interface PayeeFieldProblem {
  key: string
  values: { currency: string }
}

/**
 * The payee field rules of the settings page (the same as
 * InvoicePaymentAccountSchema, so a form refuses what the route would):
 * each typed field in its format, and an account in a currency other than
 * SEK carries an IBAN, or for USD, GBP and AUD a routing code, account number
 * and BIC. `currency` is the currency the details are for.
 */
export function payeeFieldProblem(
  form: Partial<Record<keyof InvoicePaymentAccount, string | null>>,
  currency: string,
): PayeeFieldProblem | null {
  const account = normalizeInvoicePaymentAccount(form)
  const values = { currency }
  if (account.clearing_number && !/^\d{4,5}$/.test(account.clearing_number)) return { key: 'validation_clearing', values }
  if (account.account_number && !/^\d{6,12}$/.test(account.account_number)) return { key: 'validation_account_number', values }
  if (account.bankgiro && !validateBankgiroNumber(account.bankgiro)) return { key: 'validation_bankgiro', values }
  if (account.plusgiro && !validatePlusgiroNumber(account.plusgiro)) return { key: 'validation_plusgiro', values }
  if (account.swish && !isValidSwish(normaliseSwish(account.swish))) return { key: 'validation_swish', values }
  if (account.iban && !/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(account.iban)) return { key: 'validation_iban', values }
  if (account.bic && !/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(account.bic)) return { key: 'validation_bic', values }
  if (account.bank_code && !/^\d{2,3}(-?\d{2,3}){1,2}$|^\d{6,9}$/.test(account.bank_code)) return { key: 'validation_bank_code', values }
  if (account.foreign_account_number && !/^[A-Za-z0-9-]{4,34}$/.test(account.foreign_account_number)) {
    return { key: 'validation_foreign_account_number', values }
  }
  if (!isLedgerCurrency(currency) && !account.iban) {
    if (isNonIbanCurrency(currency as Currency)) {
      if (!hasNonIbanForeignRouting(account)) return { key: 'validation_foreign_non_iban', values }
    } else {
      return { key: 'validation_foreign_iban', values }
    }
  }
  return null
}

export type InvoicePayeeFormOutcome =
  | { ok: true; payee: Partial<Record<InvoicePayeeFormField, string | null>> }
  | { ok: false; problem: PayeeFieldProblem }

/**
 * The PATCH body for the panel's typed details: the fields shown for the
 * invoice currency (an emptied one clears, as on the settings page), giro
 * numbers in their printed form. Refused when a field breaks its rule, or
 * when the account would still print nothing an invoice in `currency` can
 * be paid to.
 */
export function invoicePayeeFormBody(input: {
  account: CashAccount
  form: Partial<Record<InvoicePayeeFormField, string>>
  currency: Currency
}): InvoicePayeeFormOutcome {
  const typed: Partial<Record<InvoicePayeeFormField, string | null>> = {}
  for (const field of invoicePayeeFormFields(input.currency)) {
    const value = input.form[field]?.trim() ?? ''
    typed[field] = value ? value : null
  }
  const problem = payeeFieldProblem(typed, input.currency)
  if (problem) return { ok: false, problem }

  const normalized = normalizeInvoicePaymentAccount(typed)
  const merged = normalizeInvoicePaymentAccount({ ...cashAccountPayee(input.account), ...typed })
  if (!hasUsableInvoicePaymentAccount(merged, input.currency)) {
    const key = isLedgerCurrency(input.currency)
      ? 'validation_payee_missing'
      : isNonIbanCurrency(input.currency) ? 'validation_foreign_non_iban' : 'validation_foreign_iban'
    return { ok: false, problem: { key, values: { currency: input.currency } } }
  }

  const payee: Partial<Record<InvoicePayeeFormField, string | null>> = {}
  for (const field of Object.keys(typed) as InvoicePayeeFormField[]) {
    const value = normalized[field]
    if (field === 'bankgiro' && value) payee[field] = formatBankgiroNumber(value)
    else if (field === 'plusgiro' && value) payee[field] = formatPlusgiroNumber(value)
    else if (field === 'swish' && value) payee[field] = normaliseSwish(value)
    else payee[field] = value
  }
  return { ok: true, payee }
}
