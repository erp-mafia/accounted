/**
 * Swedish domestic bank account numbers (clearing + kontonummer): how a
 * clearing/account pair resolves into the 4-digit clearing and the account
 * digits every payout format carries. Pure, no database.
 *
 * Lives in the kernel (next to the clearing table in account-number.ts) so the
 * ledger's cash accounts and the payments block read the same rule.
 * `lib/payments/bank-account.ts` re-exports it and documents the contract the
 * payment-file generators rely on.
 */

import { luhnValidate } from './luhn'

/** Strip spaces and hyphens so "8327-9" / "1234 5678" become plain digits. */
export function normalizeBankNumber(input: string | null | undefined): string {
  return (input ?? '').replace(/[\s-]/g, '')
}

/** 4-digit clearing, or a 5-digit Swedbank/Sparbanken clearing starting with 8. */
export function isValidClearing(clearing: string): boolean {
  return /^(\d{4}|8\d{4})$/.test(clearing)
}

/** Why a clearing/account pair names no payable account. */
export type DomesticAccountProblem = 'clearing_format' | 'account_format'

export interface DomesticBankAccountParts {
  /** 4-digit clearing: the Bankgirot LB clearing field and the pain.001 SESBA member id. */
  clearing4: string
  /** Account digits without the clearing prefix (see the special cases below). */
  accountDigits: string
}

/**
 * The pair as one account number, clearing then account: what a bank API
 * payment carries (Open Payments' BBAN). Concatenated it equals
 * clearing4 + accountDigits, the parts every payment file is written from.
 */
export interface DomesticAccountNumber {
  /** The clearing as given: four digits, or a Swedbank clearing's five. */
  clearing: string
  /** The account itself: an 11-digit entry that repeats the clearing in front of it loses the repeat. */
  account: string
}

export type DomesticBankAccountResolution =
  | ({ ok: true } & DomesticBankAccountParts & DomesticAccountNumber)
  | { ok: false; problem: DomesticAccountProblem }

/**
 * Account-field verdict for a given (already normalized) clearing: 5-10
 * digits, or the 11-digit form that repeats a 4-digit clearing as its prefix.
 */
export function isPayableAccountFor(clearing: string, account: string): boolean {
  if (/^\d{5,10}$/.test(account)) return true
  return /^\d{11}$/.test(account) && clearing.length === 4 && account.startsWith(clearing)
}

/**
 * Resolve a clearing/account pair into the 4-digit clearing and the account
 * digits used by EVERY payout format, or say why it names no payable account.
 * This is the single source of truth: the Bankgirot LB file (fixed 4-digit
 * clearing field, TK40), the pain.001 files (CdtrAgt ClrSysMmbId SESBA +
 * CdtrAcct BBAN, written by lib/payments/creditor-account.ts from these same
 * parts) and the bank API payment (clearing and account, the
 * DomesticAccountNumber, sent by lib/payments/orders/signing.ts) must present
 * identical routing for the same payee, or one rail pays a different account
 * than the other.
 *
 * Inputs may contain spaces/hyphens. Anything else that is not a digit makes
 * the pair invalid: a generator must never silently drop a stray character
 * and pay whatever digits remain.
 *
 * Special cases, kept format-identical here:
 *  - Swedbank 5-digit clearings (8xxx-y): the first 4 digits are the clearing,
 *    the 5th digit is carried as the leading digit of the account field.
 *  - A personkonto entered as an 11-digit account that repeats the 4-digit
 *    clearing as its prefix: the redundant prefix is stripped so the account
 *    field holds only the account itself.
 */
export function resolveDomesticBankAccount(
  clearingInput: string | null | undefined,
  accountInput: string | null | undefined,
): DomesticBankAccountResolution {
  const clearing = normalizeBankNumber(clearingInput)
  const account = normalizeBankNumber(accountInput)

  if (!isValidClearing(clearing)) return { ok: false, problem: 'clearing_format' }
  if (!isPayableAccountFor(clearing, account)) return { ok: false, problem: 'account_format' }

  // An 11-digit account is payable only with its 4-digit clearing in front (isPayableAccountFor).
  const ownAccount = account.length === 11 ? account.slice(4) : account
  // A 5-digit clearing's last digit leads the account field; a 4-digit clearing adds nothing.
  return { ok: true, clearing4: clearing.slice(0, 4), accountDigits: clearing.slice(4) + ownAccount, clearing, account: ownAccount }
}

/**
 * A pair written the way a payment file carries a Swedbank account, read
 * back into the clearing and account the bank gives the customer:
 * resolveDomesticBankAccount's Swedbank case in reverse. The payment form
 * has the four-digit clearing (8xxx) and the clearing's fifth digit, its
 * check digit, leading an 11-digit account field; Fortnox Lön's PAXml export
 * writes Swedbank accounts so. The pair is read back only when both halves
 * prove it, the five-digit clearing and the ten-digit account each passing
 * their modulus-10 check; any other pair is returned normalized, as given.
 */
export function clearingAndAccountFromPaymentForm(
  clearingInput: string | null | undefined,
  accountInput: string | null | undefined,
): DomesticAccountNumber {
  const clearing = normalizeBankNumber(clearingInput)
  const account = normalizeBankNumber(accountInput)
  const fiveDigitClearing = clearing + account.slice(0, 1)
  // Five characters that pass isValidClearing: a four-digit clearing 8xxx plus one more digit.
  if (
    clearing.length === 4 &&
    /^\d{11}$/.test(account) &&
    fiveDigitClearing.length === 5 &&
    isValidClearing(fiveDigitClearing) &&
    luhnValidate(fiveDigitClearing) &&
    luhnValidate(account.slice(1))
  ) {
    return { clearing: fiveDigitClearing, account: account.slice(1) }
  }
  return { clearing, account }
}
