export default {
  rule: 'bank-refusal-for-good',
  says: 'Which codes refuse a signing for good, so that signing again cannot help until something has changed at the bank, is one list, PERMANENT_SIGNING_FAILURES, read through refusesSigningForGood.',
  home: 'src/lib/payments/orders/failed-payment-reason.ts: PERMANENT_SIGNING_FAILURES, refusesSigningForGood, isRefusalCode',
  why: 'The server and the screen each kept a copy and the adapter had none, so a payment limit given under HTTP 429 was told as the bank being down, and the person made the payment a second time.',
  match: [
    // Codes nothing else in the payments domain decides on, written out as strings again (the adapter returns the limit's, read from the bank's words).
    /(?<!return )['"](?:PAYMENT_PRODUCT_AGREEMENT_MISSING|AMOUNT_LIMITATION_CONTROL_FAILED|TPP_KYC_INVALID|DAILY_PAYMENT_LIMIT_EXCEEDED|PSU_ACCOUNT_LIMIT_EXCEEDED)['"]/,
  ],
  sanctioned: ['lib/payments/orders/failed-payment-reason.ts'],
  allowed: {
    'components/payments/next-step.ts': "What a person does about each refusal, and which limits Swedbank raises in one place. Whether a refusal is for good is not decided there.",
  },
}
