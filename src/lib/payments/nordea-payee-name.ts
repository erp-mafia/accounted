/**
 * The payee name of a payment to a Swedish bank account from an account at
 * Nordea, as the bank API takes it: at most 35 characters.
 *
 * Found in production (2026-12-18), not in a document. Nordea refused each
 * payment to an account whose payee name had 37 characters with FORMAT_ERROR,
 * at the signing, and every payment signed in the same basket failed with it;
 * the same account, paid with the name shortened, went through. What is
 * written says otherwise: Open Payments takes 70 characters, and Nordea's own
 * documents give 140 for a Swedish account transfer, so the limit is not
 * stretched to what it was not seen for. A bankgiro payment from Nordea, and
 * payments from other banks, went through with longer names.
 *
 * The name is cut, not refused. A payment in Sweden goes to the account
 * number; the name is information, checked against the account holder only
 * for payments in EUR (Open Payments' Verification of Payee). So the cut
 * changes neither who is paid nor which account, and the order, the screens
 * and the bookkeeping keep the whole name.
 */

import { isNordeaBic } from '@/lib/payments/nordea'

const NORDEA_ACCOUNT_PAYEE_NAME_MAX = 35

/** Letters Accounted Connect spells out with two for the bank (æ ae, ß ss): they count as two. */
const SENT_AS_TWO = /[æœßþ]/i

/** The payee name to send for a payment to a Swedish account (a clearing and account number, or an SE IBAN) from this bank. */
export function domesticAccountPayeeName(name: string, payerBic: string | null | undefined): string {
  if (!isNordeaBic(payerBic)) return name
  let sent = ''
  let length = 0
  for (const letter of name.normalize('NFC').trim().replace(/\s+/g, ' ')) {
    length += SENT_AS_TWO.test(letter.normalize('NFD')) ? 2 : 1
    if (length > NORDEA_ACCOUNT_PAYEE_NAME_MAX) return sent.trimEnd()
    sent += letter
  }
  // Short enough: exactly as the order has it.
  return name
}
