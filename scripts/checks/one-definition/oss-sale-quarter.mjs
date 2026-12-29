export default {
  rule: 'oss-sale-quarter',
  says: 'A booked webshop order is declared in OSS in the quarter of its verifikat, or from 2027-01-01 of its payment when that came first (ML 22 kap. 32 a-32 d §§, SFS 2026:1918); an order that can have been delivered in an earlier quarter is listed, never moved in silence.',
  home: 'src/lib/webshop-orders/oss-sale-day.ts: ossSaleDay, OSS_PAYMENT_DAY_FROM',
  why: 'The underlag put every sale in the quarter of its verifikat, which the law no longer allows from 2027: a second reading of the day would declare an order in two returns, or in none.',
  match: [
    // The day the rule began, held by hand.
    /=\s*'2027-01-01'/,
    // The earlier of the payment and the verifikat, worked out by hand.
    /\bpaid_date\b[^\n]*<[^\n]*\bentry_?[dD]ate\b/,
  ],
  sanctioned: ['lib/webshop-orders/oss-sale-day.ts'],
  scan: ['lib/webshop-orders/', 'components/reports/', 'app/api/webshop-orders/', 'lib/operations/webshop-orders.ts'],
}
