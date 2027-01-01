/**
 * Pure FX predicates for the invoice-match confirm dialog.
 *
 * Lives outside InvoiceMatchDialog.tsx (which is a `'use client'` component)
 * so the rule below can be unit tested: this repo runs Vitest in the `node`
 * environment and never renders components, so logic embedded in JSX is
 * unverifiable by construction.
 *
 * # Why this exists
 *
 * A cross-currency settlement has THREE distinct states, and the dialog has to
 * show a different thing for each:
 *
 *   1. No FX at all: the invoice and the bank transaction share a currency, or
 *      the invoice is a SEK invoice (a SEK receivable already carries its own
 *      SEK value). Nothing to convert, nothing to warn about.
 *   2. Foreign invoice WITH a booked rate: the kursvinst / kursförlust is a
 *      real, computable number and the dialog previews it.
 *   3. Foreign invoice whose SEK value neither a rate nor its verifikat tells:
 *      the FX result of the settlement is UNDEFINED, not zero.
 *      buildInvoicePaymentClearingLines refuses to build the verifikat at all
 *      (MATCH_INVOICE_BOOKING_RATE_MISSING), so the dialog must say the booking cannot be made rather than preview a
 *      confident figure.
 *
 * State 3 was previously indistinguishable from state 1 on screen: the dialog
 * read `invoice.exchange_rate ?? 0` behind a `> 0` guard, so a missing rate
 * suppressed the FX note entirely and the user approved an apparent "no FX
 * effect" while the committed entry posted a phantom kursvinst.
 */
import { MATCH_INVOICE_BOOKING_RATE_MISSING } from '@/lib/bookkeeping/invoice-payment-lines'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'

export { MATCH_INVOICE_BOOKING_RATE_MISSING }

/**
 * True when the settlement cannot be booked because nothing says what the
 * invoice is worth in kronor. `previewErrorCode` is `error.code` of a failed
 * preview, or null. The preview route builds its rows with the function the
 * POST books with, so its refusal is the answer and its rows are bookable:
 * an invoice row without a rate says nothing by itself, since a booked one is
 * matched at the kronor its verifikat holds on 1510.
 */
export function isInvoiceBookingRateMissing(previewErrorCode: string | null): boolean {
  return previewErrorCode === MATCH_INVOICE_BOOKING_RATE_MISSING
}

/**
 * The kursvinst / kursförlust the previewed verifikat actually posts, in SEK.
 * Positive = kursvinst (3960 credit), negative = kursförlust (7960 debit),
 * 0 = the entry has no FX line.
 *
 * Read OFF the previewed lines rather than recomputed from the invoice on
 * purpose: the preview and the POST both build their lines with
 * buildInvoicePaymentClearingLines, so the figure the user approves is the
 * figure that gets booked, by construction. The previous local recomputation
 * could disagree with it in two ways: it defaulted a missing invoice rate to
 * zero (previewing no FX result while a phantom kursvinst got booked), and it
 * read `transaction.amount` as SEK, which is wrong whenever the bank
 * transaction is itself in a foreign currency.
 */
export function previewedFxGainSek(
  lines: { account_number: string; debit_amount: number; credit_amount: number }[],
): number {
  const gainAccount = resolveAccountRole(PINNED_JURISDICTION, 'operating_fx_gain')
  const lossAccount = resolveAccountRole(PINNED_JURISDICTION, 'operating_fx_loss')
  const fxLine = lines.find((l) => l.account_number === gainAccount || l.account_number === lossAccount)
  if (!fxLine) return 0
  return fxLine.account_number === gainAccount ? fxLine.credit_amount : -fxLine.debit_amount
}
