export default {
  rule: 'bank-line-amount-in-currency',
  says: "A line on a cash account kept in another currency is, in that currency, the amount of the one bank row of the account that books it: stamped on the line at posting when the booking declares the row, read through the row's link when it was linked after.",
  home: "src/lib/bookkeeping/bank-booking-context.ts: withBankLegCurrency (the writer); public.account_line_amounts_from_bank_rows, read by get_bank_reconciliation_facts and account_currency_balance (the reader, 20261129104317)",
  why: 'An own transfer booked from the SEK row left its line on the USD account in kronor only, and the USD row linked to the verifikat afterwards could not stamp the posted line, so the account could never be reconciled in USD (2026-11).',
  match: [
    // The bank row's figure written onto a journal line by hand.
    /amount_in_currency:\s*Math\.abs\(/,
  ],
  sanctioned: ['lib/bookkeeping/bank-booking-context.ts'],
}
