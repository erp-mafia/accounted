export default {
  rule: 'payment-paid-twice',
  says: 'Whether a payment seems to have left the account twice has one answer: an order cancelled here without the bank saying that it ended the payment, whose salary, invoice or utlägg was paid again, with more debits in the bank feed than payments they can be for.',
  home: 'src/lib/worklist/paid-twice.ts: listPaymentsPaidTwice (findPaidTwice)',
  why: 'No debit is matched to a cancelled order, so the second debit of a salary was an ordinary bank row to book and nobody was told; a second reading of which cancelled orders the bank may still pay would tell of it in one place and offer the row as a salary in another.',
  match: [
    // ['CANC', 'RJCT']: the codes with which the bank ends a payment, listed again.
    /\[\s*['"](?:CANC|RJCT)['"]\s*,\s*['"](?:CANC|RJCT)['"]\s*\]/,
    // A second read of what the bank has not ended.
    /\bBANK_ENDED_PROVIDER_STATUSES\b/,
  ],
  sanctioned: ['lib/worklist/paid-twice.ts', 'lib/payments/orders/status.ts'],
}
