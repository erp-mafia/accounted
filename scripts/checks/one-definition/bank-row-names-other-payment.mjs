export default {
  rule: 'bank-row-names-other-payment',
  says: 'A bank row on which the bank names another payment of the company (its end-to-end id, or the bank\'s own id of it) is asked about before it is booked on a supplier invoice; a person answers with the payment they were asked about.',
  home: 'src/lib/payments/orders/row-names-payment.ts: checkPaymentRowNames',
  why: 'Only the automatic matching read the id. A person who matched the row to another invoice of the same supplier was never told: the payment\'s own invoice stayed open, showed as overdue and could be paid twice.',
  match: [/code:\s*'BANK_ROW_NAMES_OTHER_PAYMENT'/],
  sanctioned: ['lib/payments/orders/row-names-payment.ts', 'lib/transactions/payment-named-on-row.ts'],
}
