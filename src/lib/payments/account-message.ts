/**
 * The message of a payment to a Swedish bank account, as the paying bank
 * takes it: at most 12 characters from an account at Länsförsäkringar.
 *
 * Found in production (2026-12-25), not in a document. Open Payments takes
 * 140 characters for such a payment, but refused one of 13 from
 * Länsförsäkringar with "remittanceInformationUnstructured can't be more than
 * 12 characters long"; messages of 11 went through. Longer ones have gone
 * through from Lunar, SEB, Swedbank and a savings bank, so no other bank is
 * judged. A giro payment has a field of its own (giroMessage), and from
 * Länsförsäkringar it has carried 17 characters.
 *
 * The forms hold the limit while the person types, so what they read is what
 * is sent. A message written another way (the API, a draft made before) is
 * cut when it is sent, and the order keeps it whole. What the payee matches
 * an invoice by is never cut: a shortened invoice number can be another
 * invoice's, so that payment goes as it is and the bank answers for it.
 */

import type { PaymentOrderRow } from '@/lib/payments/orders/types'

const LANSFORSAKRINGAR_BIC = 'ELLFSESS'
const LANSFORSAKRINGAR_ACCOUNT_MESSAGE_MAX = 12

/** The longest message a payment to a Swedish account takes from this bank, or null when no limit of its own is known. */
export function accountMessageMax(payerBic: string | null | undefined): number | null {
  const bank = (payerBic ?? '').replace(/\s/g, '').toUpperCase().slice(0, 8)
  return bank === LANSFORSAKRINGAR_BIC ? LANSFORSAKRINGAR_ACCOUNT_MESSAGE_MAX : null
}

/** The reference to send for an order paid to a Swedish account (a clearing and account number, or an SE IBAN). */
export function domesticAccountReference(
  order: Pick<PaymentOrderRow, 'purpose' | 'reference_type' | 'reference'>,
  payerBic: string | null | undefined,
): string {
  const max = accountMessageMax(payerBic)
  if (max === null || order.reference_type !== 'message' || order.purpose === 'supplier_invoice') return order.reference
  const letters = [...order.reference.normalize('NFC').trim()]
  // Short enough: exactly as the order has it.
  return letters.length <= max ? order.reference : letters.slice(0, max).join('').trimEnd()
}
