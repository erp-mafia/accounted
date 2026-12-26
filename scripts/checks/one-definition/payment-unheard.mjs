export default {
  rule: 'payment-unheard',
  says: 'Whether a payment at the bank is one nobody hears the end of (its day has passed unconfirmed, the bank has not answered for days, it waits for a second signatory, its making was never answered) has one answer, told in Att göra.',
  home: 'src/lib/payments/orders/unheard-payments.ts: listUnheardPayments',
  why: 'A signed payment covers its invoice, its salary or its tax for as long as it is open, so one the bank never carried out stood as planned and nothing asked for the money again.',
  match: [
    /\bBANK_SILENT_DAYS_TOLD\b/,
    // order.requested_execution_date < todayIsoStockholm(now): the day that has passed, read by hand.
    /\brequested_execution_date\s*<\s*today/,
  ],
  sanctioned: ['lib/payments/orders/unheard-payments.ts'],
}
