export default {
  rule: 'payment-kept-in-stopped-signing',
  says: 'Whether a payment the bank kept unsigned in a signing that stopped waits for a person, and is not on its way, has one answer: isKeptInStoppedSigning.',
  home: 'src/lib/payments/orders/status.ts: isKeptInStoppedSigning',
  why: 'Nothing moves such a payment on and its signing is never offered again, yet Betalningar listed it as I betalning, so the person took it for paid while the supplier went unpaid.',
  match: [
    // batchStatus === 'failed', signing === 'failed', signing?.status === 'failed': the stopped signing read by hand.
    /\b(?:batchStatus|signingStatus|signing|batch\??\.status|signing\??\.status)\s*[!=]==?\s*['"]failed['"]/,
  ],
  sanctioned: ['lib/payments/orders/status.ts'],
  allowed: {
    'lib/payments/orders/signing.ts':
      'restartPaymentSigning reads which signings may start again (a stopped one is signed as a new signing over the same payments, rebatch_payment_orders_for_signing), not whether an order waits for a person.',
    'lib/payments/orders/stopped-signings.ts':
      'Counts the signings that ended without a signature, to tell support about a company whose signings keep stopping, not whether an order waits for a person.',
  },
}
