export default {
  rule: 'order-vat-abroad',
  says: "A webshop order carries another country's VAT, and so cannot become an invoice, when a bucket or a line has a rate Sweden does not have, or when the store's country rule books its VAT on accounts of its own (OSS, or VAT owed outside the EU), unless the country is in the EU and the buyer is a business (a VAT number or a company name).",
  home: 'src/lib/webshop-orders/order-vat-abroad.ts: orderVatAbroad, read by createInvoiceFromWebshopOrder (the refusal), the invoice dialog, and the advice to invoice an order (OrderBookingDialog, webshopOrderWarnings)',
  why: 'Only the invoice builder looked, and only at the rate, so an OSS order to Denmark at 25 % became an invoice with Swedish VAT and left the OSS underlag without a word.',
  match: [
    // The rates Sweden does not have, read off an order again.
    /\bunsupportedVatRates\(/,
    // The refusal's code written by hand.
    /['"`]WEBSHOP_ORDER_VAT_ABROAD['"`]/,
  ],
  sanctioned: [
    'lib/webshop-orders/order-vat-abroad.ts',
    'lib/webshop-orders/booking-lines.ts',
    'lib/invoices/create-from-webshop-order.ts',
  ],
  allowed: { 'lib/operations/webshop-orders.ts': 'The error codes the operation documents.' },
}
