export default {
  rule: 'supplier-looks-paid',
  says: 'Whether a supplier invoice about to be paid looks paid already (an open bank row of exactly its amount, matched to no invoice and explained by nothing else) has one answer, said at every door that signs its payment or puts it in a payment file. It thins the bank rows as the answers for a salary and a tax payment do (unclaimed-debits.ts).',
  home: 'src/lib/payments/orders/supplier-looks-paid.ts: supplierInvoicesLookingPaid',
  why: 'An invoice paid outside Accounted stays open until its bank row is matched to it. The salaries were warned of, and an invoice was signed a second time without a word.',
  // The sign, and the reading of the bank rows the three answers share.
  match: [/\bcode: 'unmatched_bank_row'/, /\b(?:rowsOfAmounts|withoutPaymentsDebits)\(/],
  sanctioned: [
    'lib/payments/orders/supplier-looks-paid.ts',
    'lib/payments/orders/salary-looks-paid.ts',
    'lib/payments/orders/skattekonto-looks-paid.ts',
    'lib/payments/orders/unclaimed-debits.ts',
  ],
  allowed: {
    'lib/operations/supplier-payment-batches.ts': 'the example answer in the API docs.',
  },
}
