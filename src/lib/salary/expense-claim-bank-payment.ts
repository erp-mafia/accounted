/**
 * A bank payment of utlägg (purpose expense_payout, migration
 * 20261213210000) holds its claims from the draft until its debit is booked:
 * no other payout, payslip line or deletion takes them, and its debit books
 * them paid. A debit booked any other way lets them go
 * (expense_payout_holds_claims, the one definition). Pure and dependency-free, so the claim picker in the browser and
 * the payout preview on the server read one rule; the reads are in
 * expense-claim-payout-state.ts.
 */

/**
 * The statuses a bank payment holds its claims in: from the draft until the
 * bank has executed it, and executed until its debit is booked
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

/** The live bank payment that pays a claim. */
export interface ClaimBankPayment {
  payment_order_id: string
  status: (typeof LIVE_BANK_PAYMENT_STATUSES)[number]
  /** The banking day the money leaves. */
  requested_execution_date: string
  /** The bank row its debit was linked to; null until then. */
  matched_transaction_id: string | null
  /** Every claim the payment pays: they are booked paid together. */
  claim_ids: string[]
}

/**
 * Whether a claim in this live bank payment may be booked paid against the
 * bank row `transactionId` (null: a payout with no bank row). Only a bank row,
 * and only once the bank has taken the payment: its own debit once one is
 * linked, any row of the claims' total before that. Anything else would pay
 * the person twice. With `claimIds` (the claims of the payout), only all of
 * the payment's claims together: one booked alone would leave the others with
 * a debit they no longer add up to. The rule create_expense_payout_batch
 * holds (IN_BANK_PAYMENT); the payout preview and the claim picker ask it
 * here.
 */
export function bankPaymentLetsBankRowPay(
  payment: Pick<ClaimBankPayment, 'status' | 'matched_transaction_id'> & Partial<Pick<ClaimBankPayment, 'claim_ids'>>,
  transactionId: string | null,
  claimIds?: readonly string[],
): boolean {
  if (!transactionId) return false
  if (payment.status !== 'accepted' && payment.status !== 'executed') return false
  if (payment.matched_transaction_id !== null && payment.matched_transaction_id !== transactionId) return false
  if (claimIds && payment.claim_ids) {
    const asked = new Set(claimIds)
    return asked.size === payment.claim_ids.length && payment.claim_ids.every((id) => asked.has(id))
  }
  return true
}
