/**
 * The bank payments an approved proposal leaves for a person's BankID, read
 * from the commit route's answer. The filings' counterpart is signingUrlOf
 * (SigningStep.tsx): both say what is signed right after Godkänn, so nobody
 * has to find it on another page.
 */

/** The proposals whose approval leaves bank payments to sign: prepared (drafts), or approved. */
const PAYMENT_PROPOSALS: ReadonlySet<string> = new Set([
  'prepare_payment_orders',
  'prepare_salary_payment_orders',
  'approve_payment_orders',
  'approve_payment_orders_new_payee',
])

/** Whether approving the proposal opens the signing of its payments: its button then says so. */
export function opensPaymentSigning(operationType: string): boolean {
  return PAYMENT_PROPOSALS.has(operationType)
}

export interface PaymentsToSign {
  orderIds: string[]
  /**
   * The answer holds something the proposal did not show: a payment left out,
   * a warning, or an amount added to a payment that already waited. The
   * payments are then listed before the BankID starts.
   */
  reviewFirst: boolean
}

const filled = (value: unknown): boolean => Array.isArray(value) && value.length > 0

/**
 * The payments to sign after an approval, or null for any other proposal and
 * for an answer that names none. prepare_* answers the drafts it made
 * (payment_orders), approve_* the ids it approved.
 */
export function paymentsToSignOf(operationType: string, data: Record<string, unknown> | null | undefined): PaymentsToSign | null {
  if (!opensPaymentSigning(operationType) || !data) return null
  const listed = Array.isArray(data.payment_orders)
    ? data.payment_orders.map((order) => (order as { payment_order_id?: unknown } | null)?.payment_order_id)
    : Array.isArray(data.approved_payment_order_ids)
      ? data.approved_payment_order_ids
      : []
  const orderIds = [...new Set(listed.filter((id): id is string => typeof id === 'string' && id !== ''))]
  if (orderIds.length === 0) return null
  const skattekonto = (data.skattekonto ?? null) as { warnings?: unknown; merged_into?: unknown } | null
  return {
    orderIds,
    reviewFirst: filled(data.skipped) || filled(data.warnings) || filled(skattekonto?.warnings) || Boolean(skattekonto?.merged_into),
  }
}
