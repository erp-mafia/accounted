export default {
  rule: 'bank-refusal-for-good',
  says: 'Which codes refuse a signing for good, so that signing again cannot help until something has changed at the bank, is one list: PERMANENT_SIGNING_FAILURES.',
  home: 'src/lib/payments/orders/failed-payment-reason.ts: PERMANENT_SIGNING_FAILURES, isRefusalCode',
  why: 'The server and the screen each kept a copy and the adapter had none, so a payment limit given under HTTP 429 was told as the bank being down, and the person made the payment a second time.',
  match: [
    // Codes nothing else in the payments domain decides on, written out as strings again.
    /['"](?:PAYMENT_PRODUCT_AGREEMENT_MISSING|AMOUNT_LIMITATION_CONTROL_FAILED|TPP_KYC_INVALID)['"]/,
  ],
  sanctioned: ['lib/payments/orders/failed-payment-reason.ts'],
}
