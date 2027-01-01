export default {
  rule: 'part-paid-remainder',
  says: 'What is left to pay of a part-paid invoice is its "Att betala" less what is paid: the open amount and the öresavrundning of its total. Credited in part, it is the open amount to the öre.',
  home: 'src/lib/bookkeeping/invoice-open-amount.ts: remainderToPay',
  why: 'An invoice of 999,75 kr asks for 1 000 kr. With 500 kr paid, the PDF, the payment QR and the payment dialog asked for 499,75 kr where the reminder asked for 500 kr.',
  match: [
    // toPay - (invoice.paid_amount ?? 0), amountToPay.toPay - invoice.paid_amount: the rest taken off "Att betala" in place.
    /\b(?:toPay|amountToPay)\b\s*-\s*\(?\s*(?:Number\(\s*)?(?:\w+\??\.)*paid_?[aA]mount\b/,
    // remaining_amount + roundingDelta: the öre put back on the open amount in place.
    /\bremaining_amount\b[^;+]*\+[^;]*\b(?:roundingDelta|ore_rounding_amount)\b/,
  ],
  sanctioned: ['lib/bookkeeping/invoice-open-amount.ts'],
}
