/** A match refused because the bank names another payment on the row (BANK_ROW_NAMES_OTHER_PAYMENT). */
export interface OtherPayment {
  /** What "Matcha ändå" answers with: expected_payment_order_id. */
  paymentOrderId: string
  /** The refusal's own sentence, in the UI's language: it names the payment. */
  message: string
}

/** The question in a match door's answer, or null for any other answer. `describe` words the refusal. */
export function readOtherPayment(answer: unknown, describe: (answer: unknown) => string): OtherPayment | null {
  const refusal = (answer as { error?: { code?: unknown; details?: { payment_order_id?: unknown } } } | null)?.error
  const id = refusal?.details?.payment_order_id
  return refusal?.code === 'BANK_ROW_NAMES_OTHER_PAYMENT' && typeof id === 'string'
    ? { paymentOrderId: id, message: describe(answer) }
    : null
}
