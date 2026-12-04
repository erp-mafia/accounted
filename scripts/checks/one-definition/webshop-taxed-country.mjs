export default {
  rule: 'webshop-taxed-country',
  says: "A webshop row's customer_country is the country its sale is taxed in: the destination of goods, the billing country of an order placed without shipping, and none for goods without a destination; a sync never stores the billing country of an order whose goods ship.",
  home: 'src/lib/webshop-orders/country-routing.ts: taxedCountryOf; which rows carry it: carriesTaxedCountry',
  why: 'WooCommerce stored the billing country in the column Shopify filled with the destination, so the country rules and the OSS underlag could not read its orders and EU distance sales of goods booked as Swedish sales.',
  match: [
    // A sync storing a billing field as the order's country.
    /\bcustomer_country\s*:\s*[^\n]*\bbilling/i,
  ],
  sanctioned: ['lib/webshop-orders/country-routing.ts'],
  allowed: {},
  scan: ['extensions/', 'lib/webshop-orders/'],
}
