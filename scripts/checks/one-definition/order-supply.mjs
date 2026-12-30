export default {
  rule: 'order-supply',
  says: 'A webshop order sells services when its store states that nothing on it ships (ships_nothing: Shopify flags every line, WooCommerce flags an order of downloadable products, an api sender states it) and goods when the store states that every line does (ships_everything: Shopify). Any other order states neither, never goods: ships_nothing is false also when nobody knows, and an order can hold both.',
  home: 'src/lib/webshop-orders/country-routing.ts: orderSupplyOf',
  why: 'The country rules book an order that ships nothing on the services account, an invoice drafted from it states no goods destination, and the OSS underlag splits its rows into goods and services (ML 22 kap. 37 §): a second reading of the flags would put one order on a services account and a goods line, or declare an order nobody answered for as goods.',
  match: [
    // A branch on either flag written by hand.
    /\bif\s*\([^\n]*\bships_(?:nothing|everything)\b/,
    /\bships_(?:nothing|everything)\b[^\n]*\?\s*['"](?:goods|services)['"]/,
  ],
  sanctioned: ['lib/webshop-orders/country-routing.ts'],
  allowed: {},
}
