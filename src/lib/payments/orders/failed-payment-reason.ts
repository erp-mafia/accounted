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
