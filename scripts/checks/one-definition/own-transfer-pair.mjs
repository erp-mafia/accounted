export default {
  rule: 'own-transfer-pair',
  says: "Two open bank rows are one transfer between the company's own accounts when they carry the exact opposite kronor amount at most a day apart on two accounts a transfer may be proposed between, and no other open row could be either one's other side.",
  home: 'src/lib/bookkeeping/own-account-detector.ts: ownTransferPartner (the accounts: lib/cash-accounts/service.ts transferAccounts; the reads: lib/transactions/own-transfer.ts)',
  why: 'An opposite amount alone is not a transfer: a pair judged without its rivals, or against a card, a replaced account or the same bank account under another row, names the wrong account for real money.',
  match: [
    // A row looked up by another row's amount with the sign turned.
    /\.eq\(\s*['"]amount['"],\s*-/,
    /\.in\(\s*['"]amount['"],.*-\s*\w/,
  ],
  sanctioned: ['lib/bookkeeping/own-account-detector.ts', 'lib/transactions/own-transfer.ts'],
  allowed: {
    'lib/payments/orders/auto-settle.ts': "signed payment orders' own debit on the bank, not a second bank row.",
    'lib/payments/orders/own-debits.ts': "a payment order's own debit, and money of its amount that has come in since, not a second bank row.",
    'lib/payments/orders/sync.ts': "a signed payment order's own debit on the bank, not a second bank row.",
    'lib/supplier-invoices/payment-facts.ts': "the bank row that pays an invoice not registered yet, not a second bank row.",
  },
}
