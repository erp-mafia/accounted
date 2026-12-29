export default {
  rule: 'webshop-order-derivation',
  says: 'A webshop order posts only while its row still says what the booking read before it claimed the row, which freezes its figures: a difference between the two (its number, an amount, the VAT split, a date, the currency or its rate, the payment method, the country, a cancel without a refund, a new link to its order or to the transactions feed) lets the order go unposted. Lines that wait are held to a row the same way: the dialog\'s to the one the Orders page showed, a staged booking\'s to the one it was staged on.',
  home: 'src/lib/webshop-orders/derivation-fingerprint.ts: derivationFingerprint; the doors: bookOrderThroughEngine (book-order.ts, the bulk sweep included) and bookWebshopDay (book-day.ts); the lines that wait: order_fingerprint in POST /api/webshop-orders/[id]/book and in webshop-orders.book (service.ts)',
  why: 'Only the day booking compared the two, so a store sync that changed an order while it waited its turn in a bulk sweep left the old figures on the verifikat and the new ones on the frozen order.',
  match: [
    // The fingerprint written again.
    /\bfunction derivationFingerprint\b|\bconst derivationFingerprint\b/,
  ],
  sanctioned: ['lib/webshop-orders/derivation-fingerprint.ts'],
  allowed: {},
}
