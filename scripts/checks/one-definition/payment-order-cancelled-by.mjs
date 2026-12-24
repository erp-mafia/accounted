export default {
  rule: 'payment-order-cancelled-by',
  says: 'Who cancelled a payment order (a person here, Accounted by itself, or whoever did it at the bank) and how its latest BankID ended unsigned have one answer, read from its history: paymentOrderEndings.',
  home: 'src/lib/payments/orders/order-ending.ts: paymentOrderEndings',
  why: 'A cancel made in Accounted leaves the same CANC on the row as a payment the bank closed itself, so an agent read its own person\'s cancel as the bank stopping the payment and made new payments.',
  match: [
    // The cancel events read by hand: .eq('to_status', 'cancelled') or an or-filter that names cancelled for to_status.
    /to_status\.(?:eq\.|in\.\([^)]*)cancelled|\.eq\(\s*['"]to_status['"]\s*,\s*['"]cancelled['"]\s*\)/,
  ],
  sanctioned: ['lib/payments/orders/order-ending.ts'],
}
