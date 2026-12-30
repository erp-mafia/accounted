export default {
  rule: 'person-approval-one-account',
  says: 'Which payments one person\'s approval of an unconfirmed account holds has one answer: the orders to one account, as ordersByPayeeAccount groups them; the staging of gnubok_request_payment_approval, its commit, the refusal of gnubok_approve_payment_orders that points at it and the BankID link that decides it ask it.',
  home: 'src/lib/payments/orders/person-approval.ts: ordersByPayeeAccount',
  why: 'An approval that confirms several accounts at once lets a changed account hide among ordinary ones, and a second grouping by another form of the account (masked, or by payee name) would let two accounts through as one.',
  match: [
    // Counting or grouping payment orders by their account key by hand.
    /new (Set|Map)\(.*paymentOrderPayeeKey/,
    /\.map\(paymentOrderPayeeKey\)/,
    /groupBy\(.*paymentOrderPayeeKey/,
    // A Map loop keyed on the account key (const key = paymentOrderPayeeKey(order)).
    /=\s*paymentOrderPayeeKey\(/,
    /\.(get|set|has)\(paymentOrderPayeeKey\(/,
    // The key a payment already carries (payeeKey), counted or grouped again.
    /(new (Set|Map)|groupBy)\(.*\.payeeKey\b/,
    /\.(get|set|has)\([^)]*\.payeeKey\b/,
    // Grouping by another form of the account (as stored, masked, as a label) or by the payee's name.
    /(new (Set|Map)|groupBy)\(.*(payee_account|payee_iban|payee_bankgiro|payee_name|payeeName|payeeAccountShown|payeeAccountInFull|payeeAccountInBankIdText|maskPayeeAccount)/,
  ],
  sanctioned: ['lib/payments/orders/person-approval.ts'],
  allowed: {
    'lib/worklist/paid-twice.ts': 'Compares two orders to tell whether one was made in place of the other. Nothing is approved there.',
    'lib/payments/orders/release.ts': 'Compares two orders to tell whether one may pay what the other was to pay. Nothing is approved there.',
  },
}
