export default {
  rule: 'payment-maybe-signed',
  says: 'Whether a payment the bank reports unsigned may be signed all the same, because another payment of its signing was signed or paid or is not found by the bank, has one answer: maybeSignedOrders, or markMaybeSigned for a list.',
  home: 'src/lib/payments/orders/maybe-signed.ts: maybeSignedOrders',
  why: 'One BankID signs a whole signing and its end may never reach us: read as never signed, such a payment was offered to be signed and paid again while the bank could pay it on its day.',
  match: [
    // detail.from_batch_id: the signings a payment was in before, read by hand.
    /\bfrom_batch_id\b/,
    // other.signed_at || other.status === 'executed': that the BankID of its signing finished, read by hand off another payment.
    /\bsigned_at\b.*\|\|.*\bstatus\s*===\s*['"]executed['"]/,
  ],
  sanctioned: ['lib/payments/orders/maybe-signed.ts'],
}
