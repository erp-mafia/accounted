/**
 * The HINT the database raises with when a salary run is paid through the
 * bank (migration 20261027100000): taking the run back to review or draft,
 * or archiving a payment file, while a bank payment of the run is live.
 */
export const SALARY_IN_BANK_PAYMENT_HINT = 'salary_run_in_bank_payment'

/**
 * The states in which a salary payment is with the bank or has left it:
 * approved, at the bank or executed. The database's own list is the one in
 * salary_run_recall_guard_bank_payments (20261027100000), which refuses the
 * step back to review or draft on the same states.
 */
export const SALARY_BANK_PAYMENT_LIVE_STATUSES = [
  'approved',
  'submitted',
  'awaiting_signature',
  'awaiting_second_signer',
  'accepted',
  'executed',
] as const

/** Whether a database error is that refusal. */
export function isSalaryInBankPaymentError(error: unknown): boolean {
  return (error as { hint?: string | null } | null)?.hint === SALARY_IN_BANK_PAYMENT_HINT
}

/** Why a payment file is refused for such a run, for the dashboard's legacy `{ error }` envelope. */
export const SALARY_IN_BANK_PAYMENT_FILE_SV =
  'Lönen betalas via banken. Avbryt betalningarna under Betalningar innan du skapar en betalfil, annars betalas lönen ut två gånger.'
