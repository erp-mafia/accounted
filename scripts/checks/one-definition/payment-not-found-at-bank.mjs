export default {
  rule: 'payment-not-found-at-bank',
  says: 'Whether a payment is one the bank was given and says that it does not find, so that its money has probably left all the same, has one answer, isNotFoundAtBank, and the bank is asked about a payment in one place, readPaymentAtBank, which remembers that answer.',
  home: 'src/lib/payments/orders/status.ts: isNotFoundAtBank (asked and remembered in apply-state.ts beside it)',
  why: 'Each door read the bank by itself and took "not found" for a failed read, so a signed payment the bank had lost stood as planned on Betalningar, its salary was paid again and the bank then paid both.',
  match: [
    // provider.getPaymentState(...): the bank asked about a payment without remembering that it does not find it.
    /\.getPaymentState\(/,
    // row.provider_not_found_at > row.provider_status_at, !== null, Boolean(...), ? ... : ...: the state read from the column by hand.
    /\bprovider_not_found_at\b\s*(?:\)|[<>?]|[!=]==?|&&|\|\|)/,
    /(?:[<>]=?|[!=]==?|&&|\|\||!|Boolean\(|Date\.parse\()\s*\w+\??\.provider_not_found_at\b/,
  ],
  sanctioned: ['lib/payments/orders/status.ts', 'lib/payments/orders/apply-state.ts'],
}
