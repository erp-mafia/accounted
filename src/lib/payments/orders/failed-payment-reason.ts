/**
 * Why a bank payment did not go through, in words: the bank's reason as
 * Betalningar shows it (bank_payments.provider_<code>), else what happened
 * and the bank's code. One rule for the Att göra row (useTranslations) and
 * the mail (createTranslator in Swedish). Dependency-free, so client
 * components can import it.
 */

/**
 * The bank's reasons that are about the payment itself. A bank that refuses
 * one payment of a signing closes it with the others (CANC), and the refused
 * one keeps its reason (lib/payments/initiation/connect.ts paymentState):
 * a cancelled order holding one of these the bank refused, like a rejected
 * one. The other codes an order can hold say how a BankID or a signing
 * ended (PAYMENT_FAILED, SIGNING_SESSION_EXPIRED), which is no refusal of
 * the payment.
 */
export const PAYMENT_REFUSAL_CODES: readonly string[] = [
  'FORMAT_ERROR',
  'CREDITOR_ACCOUNT_INVALID',
  'DEBTOR_ACCOUNT_INVALID',
  'FUNDS_NOT_AVAILABLE',
  'OCR_REF_REQUIRED',
  'PAYMENT_DUPLICATES_EXISTS',
  'EXECUTION_DATE_INVALID',
  'EXECUTION_DATE_INVALID_PAST',
]

/**
 * Codes after which signing again cannot help: the person lacks the rights
 * or an agreement at the bank, the bank refused for good, or the way out is
 * in the online bank (the provider's documented action; a payment limit is
 * raised there). They refuse the signing, not what is in the payment, so its
 * order goes back to approved, to be signed again once that is done
 * (release.ts).
 */
export const PERMANENT_SIGNING_FAILURES: ReadonlySet<string> = new Set([
  'PSU_RIGHTS_MISSING',
  'PSU_CREDENTIALS_INVALID',
  'PSU_OPEN_BANKING_RIGHTS_MISSING',
  'BANK_AGREEMENT_MISSING',
  'PAYMENT_PRODUCT_AGREEMENT_MISSING',
  'BANKID_NOT_ACTIVATED',
  'BANKID_EXTENDED_USE_REQUIRED',
  'KYC_INVALID',
  'TPP_KYC_INVALID',
  'AMOUNT_LIMITATION_CONTROL_FAILED',
  'DAILY_PAYMENT_LIMIT_EXCEEDED',
  'PSU_ACCOUNT_LIMIT_EXCEEDED',
  'SCA_REDIRECT_UNSUPPORTED',
])

/** The bank takes no payments from the paying account: each one from it is refused, however often it is signed. */
export function refusesPayingAccount(code: string | null | undefined): boolean {
  return code === 'DEBTOR_ACCOUNT_INVALID'
}

/** Refused with one of these a signing is over, whether its payments were being made, its BankID was to start or was under way: signed again as they are, they are refused the same way. */
export function refusesSigningForGood(code: string | null | undefined): boolean {
  return Boolean(code) && (PERMANENT_SIGNING_FAILURES.has(code!) || refusesPayingAccount(code))
}

/**
 * Codes with which a bank stops a signing without saying why. The reason, when
 * there is one, is on the payments' own status, which Open Payments says to
 * read then: it comes once the bank has closed the payment (REASON_WAIT_MS,
 * release.ts).
 */
const UNEXPLAINED_STOPS: ReadonlySet<string> = new Set(['SCA_FAILED', 'RAW', 'UNEXPECTED_ERROR', 'PAYMENT_FAILED', 'BASKET_PAYMENTS_PARTIALLY_REJECTED'])

/** The bank stopped the signing without a reason, and may give one on its payments. */
export function isUnexplainedStop(code: string | null | undefined): boolean {
  return Boolean(code) && UNEXPLAINED_STOPS.has(code!)
}

/** How a BankID reads that its person ended: cancelled in BankID, or left until it ran out. */
export const BANKID_ENDED_BY_PERSON: ReadonlySet<string> = new Set([
  'AUTHENTICATION_SESSION_EXPIRED',
  'AUTHENTICATION_SESSION_PSU_CANCELLED',
  'SIGNING_SESSION_EXPIRED',
  'SIGNING_SESSION_PSU_CANCELLED',
  'PAYMENT_PSU_CANCELLED',
])

/** A BankID that is over: it failed, ran out, or was cancelled by the person. */
const BANKID_OVER: ReadonlySet<string> = new Set(['SCA_FAILED', ...BANKID_ENDED_BY_PERSON])

/** Refusals that meet whoever asks the bank: a login, an agreement or a check of the customer is missing. */
const REFUSES_WHOEVER_ASKS: ReadonlySet<string> = new Set([
  'PSU_CREDENTIALS_INVALID',
  'BANK_AGREEMENT_MISSING',
  'PAYMENT_PRODUCT_AGREEMENT_MISSING',
  'KYC_INVALID',
  'TPP_KYC_INVALID',
])

/**
 * Whether the bank's code for a failed BankID says how it ended, so that
 * nobody signed with it. The payments service reports a status question the
 * bank refuses as a failed BankID too, and the one it asked about may be
 * signed all the same. So a code counts that says the BankID is over, and,
 * asked while the person signs (attended), one that refuses the person, the
 * account or the amount. Never one that meets whoever asks, and no refusal
 * of the status sync's question, which is asked without the person.
 */
export function saysBankIdEnded(code: unknown, { attended }: { attended: boolean }): boolean {
  if (typeof code !== 'string') return false
  return BANKID_OVER.has(code) || (attended && refusesSigningForGood(code) && !REFUSES_WHOEVER_ASKS.has(code))
}

/** The code is about the signing, not about what is in one of its payments: how its BankID ended, who signs, the account or its limit. */
export function isAboutSigning(code: string): boolean {
  return isUnexplainedStop(code) || BANKID_OVER.has(code) || PERMANENT_SIGNING_FAILURES.has(code)
}

/**
 * Whether a code names a refusal, of the signing or of the payment. It is one
 * whatever HTTP status it came under: a bank gives the day's limit under 429,
 * the status of a rate limit, which passes by itself.
 */
export function isRefusalCode(code: string | null): boolean {
  return code !== null && (PERMANENT_SIGNING_FAILURES.has(code) || PAYMENT_REFUSAL_CODES.includes(code))
}

/**
 * A reason as the provider writes its codes (FORMAT_ERROR). Anything else may
 * be prose with a name or a personnummer in it, and a reader drops it.
 */
export const REASON_CODE = /^[A-Z][A-Z0-9_]{2,63}$/

/** A translator scoped to the bank_payments namespace. */
export interface BankPaymentsTranslator {
  (key: string, values?: Record<string, string>): string
  has(key: string): boolean
}

/** status: rejected or failed when the bank refused the payment, cancelled when it was closed there unpaid, unsigned when it waits there in a signing that stopped (failed-payments.ts). */
export function failedPaymentReasonText(t: BankPaymentsTranslator, status: 'rejected' | 'failed' | 'cancelled' | 'unsigned', code: string | null): string {
  // How the BankID ended, as Betalningar says it (signingFailureText): the sign dialog's sentence says to try again, and a payment that waits unsigned is cancelled first.
  if (status === 'unsigned' && code && t.has(`signing_failure_${code}`)) return t('failed_reason_not_signed', { reason: t(`signing_failure_${code}`) })
  if (code && t.has(`provider_${code}`)) return t(`provider_${code}`)
  const plain = t(`failed_reason_${status}`)
  return code ? t('failed_reason_code', { reason: plain, code }) : plain
}
