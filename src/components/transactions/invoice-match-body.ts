import type { ConfirmOpts } from './InvoiceMatchDialog'

/**
 * What the page sends when the match dialog is confirmed: the body of
 * POST /api/transactions/{id}/match-invoice (customer) or
 * /match-supplier-invoice (supplier).
 *
 * Every option the dialog hands over is named here. One that is left out would
 * be booked without: the typed exchange rate was, and the match used another
 * rate than the person's or was refused for having none. `rest` holds what is
 * not named, so a new option in ConfirmOpts does not compile until it is.
 */
export function invoiceMatchBody(
  side: 'customer' | 'supplier',
  invoiceId: string,
  opts: ConfirmOpts = {},
): Record<string, unknown> {
  const {
    force,
    expected_journal_entry_id,
    lines,
    manual_exchange_rate,
    overpayment_account,
    overpayment_amount,
    fee_account,
    fee_amount,
    storno_existing,
    expected_payment_order_id,
    ...rest
  } = opts
  rest satisfies Record<string, never>

  const both = {
    // Bind the override to the candidate the user saw in the dialog. The
    // server re-detects the candidate and rejects the bypass if the id does
    // not match, so an empty value here surfaces as a clean validation error
    // instead of silently widening the guard.
    ...(force ? { force: true, ...(expected_journal_entry_id ? { expected_journal_entry_id } : {}) } : {}),
    // User-edited journal entry rows, forwarded verbatim: the server validates
    // the balance and books them. Default routing applies when omitted.
    ...(lines && lines.length >= 2 ? { lines } : {}),
  }
  if (side === 'supplier') {
    return {
      supplier_invoice_id: invoiceId,
      ...both,
      // Reverse the row's own categorization and match: only from the soft
      // block's button, after the refusal named the verifikat.
      ...(storno_existing ? { storno_existing: true } : {}),
      // The payment the bank names on the row, once the person has said that
      // the row pays this invoice all the same.
      ...(expected_payment_order_id ? { expected_payment_order_id } : {}),
    }
  }
  return {
    invoice_id: invoiceId,
    ...both,
    // The rate the person typed when Riksbanken had none, the one the rows
    // they saw were made with.
    ...(manual_exchange_rate ? { manual_exchange_rate } : {}),
    // Where a customer's excess goes, with the excess the dialog showed: the
    // route books exactly that or refuses (crm#1045).
    ...(overpayment_account && overpayment_amount !== undefined ? { overpayment_account, overpayment_amount } : {}),
    // The payment provider's fee on 6570, with the fee the dialog showed
    // (crm#1364): booked exactly or refused, like the overpayment.
    ...(fee_account && fee_amount !== undefined ? { fee_account, fee_amount } : {}),
  }
}
