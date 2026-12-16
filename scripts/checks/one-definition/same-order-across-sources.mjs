export default {
  rule: 'same-order-across-sources',
  says: "A Kustom settlement row and a shop feed's row (woocommerce, shopify, nyehandel, api) with the same order number in one company are one order, and it books from one source only: the one that posted a row of it (a posted row outranks a row marked as booked), the one whose row was marked first where nothing is posted, neither once both have posted, and with nothing booked the shop's feed unless every row the feed holds of it is hidden or voided.",
  home: 'src/lib/webshop-orders/same-order.ts: sameOrderRefusal, read by readSameOrderRefusals and sameOrderRefusalOf; the doors: assertOrderBookable (book-order.ts), createInvoiceFromWebshopOrder, and the Kustom upload (kustom-settlement-import.ts)',
  why: 'The Kustom upload held a sale only when the shop feed already had the order, and no booking door asked, so a feed connected after the upload, or a Kustom row booked before it, left both rows bookable and booking both doubled the revenue and the VAT (#3810).',
  match: [
    // The shop feeds a Kustom sale also arrives through, listed again.
    /\[\s*['"]woocommerce['"]\s*,\s*['"]shopify['"]\s*,\s*(?:['"]nyehandel['"]\s*,\s*)?['"]api['"]\s*\]/,
    // Kustom rows asked for by hand next to an order number.
    /['"]platform['"]\s*,\s*['"]kustom['"][^\n]*order_number|order_number[^\n]*['"]platform['"]\s*,\s*['"]kustom['"]/,
  ],
  sanctioned: ['lib/webshop-orders/same-order.ts'],
  allowed: {},
}
