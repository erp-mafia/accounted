export default {
  rule: 'order-supply',
  says: 'A webshop order sells services when nothing on it ships (ships_nothing: Shopify reads every line, an api sender states it) and goods when a line ships; a WooCommerce order states neither.',
  home: 'src/lib/webshop-orders/country-routing.ts: orderSupplyOf',
  why: 'The country rules book an order that ships nothing on the services account, an invoice drafted from it states no goods destination, and the OSS underlag splits its rows into goods and services (ML 22 kap. 37 §): a second reading of ships_nothing would put one order on a services account and a goods line.',
  match: [
    // A branch on ships_nothing written by hand.
    /\bif\s*\([^\n]*\bships_nothing\b/,
    /\bships_nothing\b[^\n]*\?\s*['"](?:goods|services)['"]/,
  ],
  sanctioned: ['lib/webshop-orders/country-routing.ts'],
  allowed: {},
}
