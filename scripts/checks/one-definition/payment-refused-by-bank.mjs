export default {
  rule: 'payment-refused-by-bank',
  says: 'Whether the bank refused a payment, which the Att göra row and the mail tell about, has one answer: bankRefusedStatus, read from the database through BANK_REFUSED_ORDER_FILTER.',
  home: 'src/lib/payments/orders/failed-payments.ts: bankRefusedStatus',
  why: 'Both read rejected and failed alone, so a payment the bank refused in a signing and closed as cancelled told nobody, and the people behind it could take the salary or supplier for paid.',
  match: [
    // .in('status', ['rejected', 'failed']) or [...FAILED_PAYMENT_ORDER_STATUSES]: the refused orders read by status alone.
    /\.in\(\s*['"]status['"]\s*,\s*\[\s*(?:\.\.\.FAILED_PAYMENT_ORDER_STATUSES|['"]rejected['"]\s*,\s*['"]failed['"])\s*\]/,
  ],
  sanctioned: ['lib/payments/orders/failed-payments.ts'],
}
