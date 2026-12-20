export default {
  rule: 'receiptless-payment',
  says: 'Which bank payments out have no receipt to find (a payment to Skatteverket, the bank\'s own fees, a salary payout, a supplier payment file, an utlägg payout) is answered in one place, off the text the bank gives the row.',
  home: 'src/lib/bookkeeping/receiptless-payments.ts: receiptlessPayment',
  why: 'Inkorg asked for receipts for tax payments, salaries and bank fees: a second reading of the same rows elsewhere would ask again where this one stopped.',
  match: [
    // Reading the bank's text for a supplier payment file or a salary payout by hand.
    /fil bet\b/,
    /\^\(\?:fil \)\?\(\?:lön/,
  ],
  sanctioned: ['lib/bookkeeping/receiptless-payments.ts'],
}
