/**
 * The answer of an invoice mail the provider gave no clear answer to: the
 * customer may already have it, so no screen words it as a failed send, which
 * would invite a second one. INVOICE_SEND_UNCONFIRMED is the invoice, the
 * credit note or the copy; the other one is the payment confirmation, which
 * is also a kontantfaktura's receipt. Client-safe.
 */
const UNCONFIRMED_CODES: ReadonlySet<unknown> = new Set(['INVOICE_SEND_UNCONFIRMED', 'INVOICE_PAYMENT_CONFIRMATION_UNCONFIRMED'])

/** `body` is the canonical error envelope, `{ error: { code } }`. */
export function isUnconfirmedSend(body: unknown): boolean {
  return UNCONFIRMED_CODES.has((body as { error?: { code?: unknown } } | null)?.error?.code)
}
