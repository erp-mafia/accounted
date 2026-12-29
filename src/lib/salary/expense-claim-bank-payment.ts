/**
 * A bank payment of utlägg (purpose expense_payout, migration
 * 20261213235400) holds its claims until they are paid: from the draft, and
 * once the bank has executed it until its debit books them paid or an owner
 * or admin releases them. No other payout, payslip line or deletion takes
 * them meanwhile, and a debit booked some other way does not let them go
 * (expense_payout_holds_claims, the one definition), so a claim is never paid
 * twice. Pure and dependency-free, so the claim picker in the browser and
 * the payout preview on the server read one rule; the reads are in
 * expense-claim-payout-state.ts.
 */

/** The most claims one bank payment pays: their ids travel in one request. */
export const EXPENSE_PAYOUT_MAX_CLAIMS = 100

/**
 * The statuses a bank payment holds its claims in: from the draft until the
 * bank has executed it, and executed until its claims are paid or released
 * (expense_payout_holds_claims). A cancelled, rejected or failed payment lets
 * them go.
 */
export const LIVE_BANK_PAYMENT_STATUSES = [
  'draft',
  'approved',
  'submitted',
  'awaiting_signature',
  'awaiting_second_signer',
  'accepted',
  'executed',
] as const

/** The bank payment that holds a claim. */
export interface ClaimBankPayment {
  payment_order_id: string
  status: (typeof LIVE_BANK_PAYMENT_STATUSES)[number]
  /** The banking day the money leaves. */
  requested_execution_date: string
  /** The bank row its debit was linked to; null until then. */
  matched_transaction_id: string | null
  /** Every claim the payment pays: they are booked paid together. */
  claim_ids: string[]
  /**
   * Set only when the bank does not find the payment (isNotFoundAtBank), by
   * the readers that tell a person when the claim is paid
   * (withExpenseClaimPayoutState): its day is no promise.
   */
  not_found_at_bank?: true
}

/**
 * Whether a claim this bank payment holds may be booked paid against the bank
 * row `transactionId` (null: a payout with no bank row). Only the payment's
 * own debit: the row linked to it once the bank has executed it. With
 * `claimIds` (the claims of the payout), only all of the payment's claims
 * together: one booked alone would leave the others with a debit they no
 * longer add up to. A debit that never links is let go by a release, after
 * which the claims are booked like any other. The rule
 * create_expense_payout_batch holds (IN_BANK_PAYMENT); the payout preview and
 * the claim picker ask it here.
 */
export function bankPaymentLetsBankRowPay(
  payment: Pick<ClaimBankPayment, 'status' | 'matched_transaction_id'> & Partial<Pick<ClaimBankPayment, 'claim_ids'>>,
  transactionId: string | null,
  claimIds?: readonly string[],
): boolean {
  if (!transactionId) return false
  if (payment.status !== 'executed') return false
  if (payment.matched_transaction_id !== transactionId) return false
  if (claimIds && payment.claim_ids) {
    const asked = new Set(claimIds)
    return asked.size === payment.claim_ids.length && payment.claim_ids.every((id) => asked.has(id))
  }
  return true
}
