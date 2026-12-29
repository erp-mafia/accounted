/**
 * The one way to pay a period's tax that the panel leads with: sign the
 * payment that already waits, pay through the bank, or make the payment file
 * where the company has no bank payments. null when there is nothing left to
 * pay from here, or while it is not known whether the bank takes payments.
 */
export type TaxPaymentWay = 'sign' | 'bank' | 'file' | null

export function taxPaymentWay({
  open,
  paidByBank,
  bankAvailable,
  waiting,
}: {
  /** There is an amount to pay, and the period is not marked paid. */
  open: boolean
  /** A signed bank payment pays it. */
  paidByBank: boolean
  /** Bank payments are switched on; null until known. */
  bankAvailable: boolean | null
  /** Its payment is prepared and nobody has signed it. */
  waiting: boolean
}): TaxPaymentWay {
  if (!open || paidByBank || bankAvailable === null) return null
  if (!bankAvailable) return 'file'
  return waiting ? 'sign' : 'bank'
}
