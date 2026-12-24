export default {
  rule: 'same-payment-again',
  says: 'A payment recorded by hand on an invoice, supplier invoice or credit note that holds one of the same amount and date is a question: the payment on file is named, and only naming its verifikat books another beside it.',
  home: 'src/lib/invoices/same-payment.ts: askSamePayment',
  why: 'A part payment whose answer was lost was booked a second time on the next press: only an invoice paid in full refused it.',
  match: [
    // The payments of an invoice looked up by the exact date of the one being recorded.
    /\.eq\(\s*['"`]payment_date['"`]/,
  ],
  sanctioned: ['lib/invoices/same-payment.ts'],
}
