/**
 * Swedish domestic bank accounts (clearing + kontonummer): the ONE definition
 * of "an account we can pay".
 *
 * `resolveDomesticBankAccount` is the single source of truth. Everything else
 * derives from it, so "accepted at entry" and "can be paid" cannot drift apart:
 *   - the employee forms and the server Zod schema / API routes
 *     (`validateEmployeeBankAccount`),
 *   - the supplier payee resolver (`lib/payments/supplier-payee.ts`),
 *   - all three payment-file generators (`lib/salary/payment/bg-lb-generator.ts`,
 *     `lib/salary/payment/pain001-generator.ts`, `lib/payments/pain001-supplier.ts`).
 * The contract is pinned by `lib/salary/payment/__tests__/payable-account-contract.test.ts`,
 * which runs every accepted shape through every generator.
 *
 * What resolves (deliberately structural, per the product decision):
 *   - Clearing: 4 digits, OR 5 digits starting with 8 (Swedbank/Sparbanken
 *     are the only 5-digit clearings in the Swedish system).
 *   - Account: 5-10 digits. No Swedish bank in the clearing table
 *     (`lib/bankgiro/account-number.ts`) has an account longer than 10 digits
 *     without its clearing number.
 *   - One 11-digit form: a 4-digit clearing whose account repeats that
 *     clearing as its prefix (a personkonto typed in full). The redundant
 *     prefix is stripped. Any other 11-digit account names no payable account
 *     and is refused at entry instead of at payout.
 *   - Both fields are optional together (bank details may be filled in before
 *     the first salary run), but a clearing without an account (or vice versa)
 *     cannot be paid out and is rejected.
 *
 * Every resolved shape fits every file: the longest account-field form (a
 * 5-digit clearing with a 10-digit account, 11 digits) fits the 12-wide
 * Bankgirot LB account field (TK40, pos 17-28), and pain.001 has no fixed
 * width. Nothing is truncated or re-encoded.
 *
 * Per-bank mod10/mod11 check digits are advisory only (non-blocking), see
 * `checkEmployeeAccountChecksum`.
 */

import { validateSwedishAccountChecksum, type AccountChecksumResult } from '@/lib/bankgiro/account-number'
import {
  isPayableAccountFor,
  isValidClearing,
  normalizeBankNumber,
  resolveDomesticBankAccount,
  type DomesticAccountProblem,
  type DomesticBankAccountParts,
} from '@/lib/bankgiro/domestic-account'

export type { AccountChecksumResult }
// The resolver lives in the kernel (lib/bankgiro/domestic-account.ts) so cash
// accounts can read it too; re-exported here for the payment code.
export { isValidClearing, normalizeBankNumber, resolveDomesticBankAccount }
export type {
  DomesticAccountProblem,
  DomesticBankAccountParts,
} from '@/lib/bankgiro/domestic-account'
// The masked form lives apart from the bank tables below, so the browser can
// mask an account without loading them; re-exported here for the payment code.
export { maskPayeeAccount } from './account-mask'

/**
 * Non-blocking check-digit ("kontrollsiffra") result for an employee's
 * clearing/account pair. 'invalid' surfaces an advisory warning in the form,
 * but never blocks saving: the check digit catches typos, it does not prove
 * the account exists. Unrecognised clearings return 'unknown' (no warning).
 */
export function checkEmployeeAccountChecksum(
  clearing: string | null | undefined,
  account: string | null | undefined,
): AccountChecksumResult {
  return validateSwedishAccountChecksum(clearing, account)
}

export type BankIssueCode =
  | 'clearing_format'
  | 'account_format'
  | 'account_required'
  | 'clearing_required'

export interface BankIssue {
  /** Matches the form field name and the Zod path for this issue. */
  field: 'clearing_number' | 'bank_account_number'
  code: BankIssueCode
  /** Swedish message (used server-side and by the hardcoded-Swedish dialog). */
  message: string
}

/**
 * Swedish issue messages. The i18n edit page maps `code` to its own
 * `salary_employee.bank_error_*` keys; the create dialog and the server use
 * these strings directly (schema messages in this repo are Swedish literals).
 */
export const BANK_ISSUE_MESSAGES_SV: Record<BankIssueCode, string> = {
  clearing_format:
    'Clearingnummer måste vara 4 siffror (eller 5 siffror som börjar med 8 för Swedbank)',
  account_format: 'Kontonummer måste vara 5-10 siffror, utan clearingnummer',
  account_required: 'Kontonummer krävs när clearingnummer har angetts',
  clearing_required: 'Clearingnummer krävs när kontonummer har angetts',
}

function issue(field: BankIssue['field'], code: BankIssueCode): BankIssue {
  return { field, code, message: BANK_ISSUE_MESSAGES_SV[code] }
}

/**
 * Validate a clearing/account pair. Returns an empty array when valid (which
 * includes both fields being empty). Inputs may contain spaces/hyphens; they
 * are normalized before checking. The format verdicts come from
 * `resolveDomesticBankAccount`, so an accepted pair is one every generator
 * resolves the same way.
 */
export function validateEmployeeBankAccount(
  clearingRaw: string | null | undefined,
  accountRaw: string | null | undefined,
): BankIssue[] {
  const clearing = normalizeBankNumber(clearingRaw)
  const account = normalizeBankNumber(accountRaw)

  // Both empty: bank details are optional until a salary run is approved.
  if (!clearing && !account) return []

  const issues: BankIssue[] = []

  if (clearing && !isValidClearing(clearing)) {
    issues.push(issue('clearing_number', 'clearing_format'))
  }
  if (account && !isPayableAccountFor(clearing, account)) {
    issues.push(issue('bank_account_number', 'account_format'))
  }

  // Both-or-neither: a lone clearing or a lone account cannot be paid out.
  if (clearing && !account) issues.push(issue('bank_account_number', 'account_required'))
  if (account && !clearing) issues.push(issue('clearing_number', 'clearing_required'))

  return issues
}

/**
 * Why a payee cannot be paid. A payment file: the same verdict for every
 * format, a pair that names a payable account is carried by all of them. The
 * company's bank asked directly may need more of the pair than a file does
 * (clearing_fifth_digit, account_too_long: bankPaymentAccountProblem in
 * swedbank.ts).
 */
export type PayeeAccountProblem = DomesticAccountProblem | 'clearing_fifth_digit' | 'account_too_long'

/**
 * What is wrong and what to do about it, in Swedish, as the tail of a
 * "<Namn>: ..." sentence. Never contains the clearing or account number: the
 * text ends up in toasts, API responses and logs, and a bank account number is
 * personal data.
 */
export const PAYEE_ACCOUNT_PROBLEM_SV: Record<PayeeAccountProblem, string> = {
  clearing_format:
    'clearingnumret är ogiltigt (4 siffror, eller 5 siffror som börjar med 8 för Swedbank). Rätta bankuppgifterna.',
  account_format:
    'kontonumret är ogiltigt (5-10 siffror, utan clearingnummer). Rätta bankuppgifterna.',
  clearing_fifth_digit:
    'clearingnumret börjar med 8 men har bara fyra siffror, och banken ni betalar från behöver alla fem. Lägg till den femte siffran (den står ofta efter ett bindestreck, till exempel 8327-9) och kontrollera att kontonumret stämmer.',
  account_too_long:
    'kontonumret har fler siffror än kontonumren i den bank som clearingnumret hör till. Kontrollera båda numren med den som har kontot. En nolla först kan vara utfyllnad, men ta bort den bara om numret stämmer utan den.',
}

/** PAYEE_ACCOUNT_PROBLEM_SV in English, for a person who reads the app in it. */
const PAYEE_ACCOUNT_PROBLEM_EN: Record<PayeeAccountProblem, string> = {
  clearing_format:
    'the clearing number is not valid (4 digits, or 5 digits starting with 8 for Swedbank). Correct the bank details.',
  account_format:
    'the account number is not valid (5-10 digits, without the clearing number). Correct the bank details.',
  clearing_fifth_digit:
    'the clearing number starts with 8 but has only four digits, and the bank you pay from needs all five. Add the fifth digit (it often follows a hyphen, for example 8327-9) and check that the account number is right.',
  account_too_long:
    'the account number has more digits than the accounts at the bank its clearing number belongs to. Check both numbers with the account holder. A zero in front can be padding, but remove it only if the number is right without it.',
}

/**
 * The problem, if any, that keeps a clearing/account pair out of a payment
 * file. null means every generator carries it. Callers use this to name every
 * affected payee BEFORE generating; the generators go through
 * `payeeAccountParts`, which applies the same verdict, so a precheck that
 * passes means the generator passes.
 */
export function payeeAccountProblem(
  clearingInput: string | null | undefined,
  accountInput: string | null | undefined,
): DomesticAccountProblem | null {
  const resolved = resolveDomesticBankAccount(clearingInput, accountInput)
  return resolved.ok ? null : resolved.problem
}

/**
 * Thrown by a payment-file generator for a payee it cannot carry. Names the
 * payee and the fix; never the account number.
 */
export class PayeeAccountError extends Error {
  readonly payeeName: string
  readonly problem: PayeeAccountProblem

  constructor(payeeName: string, problem: PayeeAccountProblem) {
    super(describePayeeAccountProblems([{ name: payeeName, problem }]))
    this.name = 'PayeeAccountError'
    this.payeeName = payeeName
    this.problem = problem
  }
}

/**
 * One message, in Swedish unless asked otherwise, for a list of payees that
 * cannot be paid, grouped by problem so ten employees with the same problem
 * read as one sentence: "Anna Ek, Bo Ek: kontonumret är ogiltigt ...". Names
 * only, never numbers.
 */
export function describePayeeAccountProblems(
  payees: ReadonlyArray<{ name: string; problem: PayeeAccountProblem }>,
  locale: 'sv' | 'en' = 'sv',
): string {
  const texts = locale === 'en' ? PAYEE_ACCOUNT_PROBLEM_EN : PAYEE_ACCOUNT_PROBLEM_SV
  const namesByProblem = new Map<PayeeAccountProblem, string[]>()
  for (const { name, problem } of payees) {
    const names = namesByProblem.get(problem)
    if (names) names.push(name)
    else namesByProblem.set(problem, [name])
  }
  return [...namesByProblem.entries()]
    .map(([problem, names]) => `${names.join(', ')}: ${texts[problem]}`)
    .join(' ')
}

/**
 * The remark a salary run shows for one employee's bank details BEFORE the
 * payment step (approve guard, agent booking path), or null when the pair
 * names a payable account. Format-independent on purpose: which file the
 * company will create is not known yet, so the one format-specific limit (the
 * LB field width) is reported by the payment step, by name.
 */
export function employeeBankDetailsRemark(
  name: string,
  clearing: string | null | undefined,
  account: string | null | undefined,
): string | null {
  if (!clearing || !account) {
    return `${name}: Bankuppgifter saknas (clearingnummer och/eller kontonummer)`
  }
  const resolved = resolveDomesticBankAccount(clearing, account)
  return resolved.ok ? null : describePayeeAccountProblems([{ name, problem: resolved.problem }])
}

/**
 * Generator entry point: the routing parts for one payee, or a
 * `PayeeAccountError` naming the payee.
 */
export function payeeAccountParts(
  payeeName: string,
  clearingInput: string | null | undefined,
  accountInput: string | null | undefined,
): DomesticBankAccountParts {
  const resolved = resolveDomesticBankAccount(clearingInput, accountInput)
  if (!resolved.ok) throw new PayeeAccountError(payeeName, resolved.problem)
  const { clearing4, accountDigits } = resolved
  return { clearing4, accountDigits }
}

/**
 * Conservative clearing-number -> bank-name lookup, for reassurance next to the
 * field. Only the major, long-stable, unambiguous ranges are included; any
 * clearing not in this table returns null (show nothing) rather than a guessed
 * name. The full authoritative table lands with the checksum follow-up.
 *
 * Ranges are matched on the leading 4 digits, so a 5-digit Swedbank clearing
 * (8xxxx) maps via its 8xxx prefix.
 */
const BANK_CLEARING_RANGES: ReadonlyArray<{ min: number; max: number; bank: string; bic: string }> = [
  { min: 1100, max: 1199, bank: 'Nordea', bic: 'NDEASESS' },
  { min: 1200, max: 1399, bank: 'Danske Bank', bic: 'DABASESX' },
  { min: 1400, max: 2099, bank: 'Nordea', bic: 'NDEASESS' },
  { min: 2400, max: 2499, bank: 'Danske Bank', bic: 'DABASESX' },
  { min: 3000, max: 3399, bank: 'Nordea', bic: 'NDEASESS' },
  { min: 5000, max: 5999, bank: 'SEB', bic: 'ESSESESS' },
  { min: 6000, max: 6999, bank: 'Handelsbanken', bic: 'HANDSESS' },
  { min: 7000, max: 7999, bank: 'Swedbank', bic: 'SWEDSESS' },
  { min: 8000, max: 8999, bank: 'Swedbank/Sparbanken', bic: 'SWEDSESS' },
  { min: 9500, max: 9549, bank: 'Nordea (Plusgirot)', bic: 'NDEASESS' },
  { min: 9960, max: 9969, bank: 'Nordea (Plusgirot)', bic: 'NDEASESS' },
]

/** Bank name for a (partial) clearing number, or null when not confidently known. */
export function lookupBankByClearing(clearingRaw: string | null | undefined): string | null {
  const clearing = normalizeBankNumber(clearingRaw)
  if (clearing.length < 4) return null
  const first4 = Number.parseInt(clearing.slice(0, 4), 10)
  if (Number.isNaN(first4)) return null
  const hit = BANK_CLEARING_RANGES.find((r) => first4 >= r.min && first4 <= r.max)
  return hit ? hit.bank : null
}

/**
 * Bank BIC (SWIFT) for a clearing number, or null when the clearing is not in
 * the table above. Used to fill the debtor agent (DbtrAgt) in the pain.001
 * salary payment file without asking the company to type its BIC by hand: the
 * clearing number it already entered for the debtor account deterministically
 * identifies the bank. Only confidently-known, long-stable ranges are covered;
 * an unknown clearing returns null so the caller can fall back or fail loudly
 * rather than emit a guessed BIC into a real payment instruction.
 */
export function lookupBicByClearing(clearingRaw: string | null | undefined): string | null {
  const clearing = normalizeBankNumber(clearingRaw)
  if (clearing.length < 4) return null
  const first4 = Number.parseInt(clearing.slice(0, 4), 10)
  if (Number.isNaN(first4)) return null
  const hit = BANK_CLEARING_RANGES.find((r) => first4 >= r.min && first4 <= r.max)
  return hit ? hit.bic : null
}

/**
 * Fallback BIC lookup by the free-text bank name saved in company settings, for
 * the (rare) banks not covered by the clearing ranges above (e.g.
 * Länsförsäkringar, Skandiabanken). Matched on a normalized substring so
 * "Danske Bank Sverige" still resolves. Only BICs we are confident about are
 * listed; anything else returns null. Never guess a BIC for a real payment.
 */
const BANK_NAME_BIC: ReadonlyArray<{ match: string; bic: string }> = [
  { match: 'handelsbanken', bic: 'HANDSESS' },
  { match: 'länsförsäkringar', bic: 'ELLFSESS' },
  { match: 'lansforsakringar', bic: 'ELLFSESS' },
  { match: 'skandia', bic: 'SKIASESS' },
  { match: 'swedbank', bic: 'SWEDSESS' },
  { match: 'sparbank', bic: 'SWEDSESS' },
  { match: 'danske', bic: 'DABASESX' },
  { match: 'nordea', bic: 'NDEASESS' },
  { match: 'seb', bic: 'ESSESESS' },
]

/**
 * Svea Bank by 8-character BIC: SVEASES1 is its SWIFT code, SVEASESS the one
 * Open Payments addresses it by and stores on its connections. Companies
 * have saved both. Not in the tables above: a BIC is never derived for it.
 */
export const SVEA_BANK_BICS: ReadonlySet<string> = new Set(['SVEASES1', 'SVEASESS'])

/**
 * Whether a normalized Swedish IBAN is a Svea Bank account, by its bank code
 * 966 (clearing 9660-9669). For the connections that store no BIC (Enable
 * Banking) and the accounts typed in by hand, where no Svea BIC is derived.
 */
export function isSveaBankIban(normalizedIban: string): boolean {
  return normalizedIban.startsWith('SE') && normalizedIban.length === 24 && normalizedIban.slice(4, 7) === '966'
}

export function lookupBicByBankName(nameRaw: string | null | undefined): string | null {
  const name = (nameRaw ?? '').trim().toLowerCase()
  if (!name) return null
  const hit = BANK_NAME_BIC.find((b) => name.includes(b.match))
  return hit ? hit.bic : null
}

/**
 * The BIC of the bank company settings name, by the chain the payment files
 * use: the saved BIC, else the clearing number, else the bank name. Null when
 * none of them names a bank.
 */
export function settingsBankBic(settings: {
  bic?: string | null
  clearing_number?: string | null
  bank_name?: string | null
}): string | null {
  return (
    settings.bic?.trim() ||
    lookupBicByClearing(normalizeBankNumber(settings.clearing_number)) ||
    lookupBicByBankName(settings.bank_name)
  )
}
