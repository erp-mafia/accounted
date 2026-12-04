export default {
  rule: 'invoice-open-amount',
  says: 'What a customer invoice still has open is its customer share less what is paid less its active credit notes, and it is credited in full only when those credit notes cover its total: one answer for the credit, the payment storno and the payment doors.',
  home: 'src/lib/bookkeeping/invoice-open-amount.ts: invoiceOpenAmount',
  why: 'Partial credit made a credit note lower what is open without being a payment; a door that summed the credit notes on its own, or still refused any invoice with a credit note, would let a partly credited invoice be paid twice or not at all.',
  match: [
    // total - paid_amount - credited, written by hand.
    /total\)?\s*-\s*\(?[\w.?]*paid\w*\)?\s*-\s*[\w.?]*[cC]redit/,
    // An invoice's credit notes summed by hand.
    /\bcredit_?[nN]otes\b[^;]*\.reduce\(/,
  ],
  sanctioned: ['lib/bookkeeping/invoice-open-amount.ts'],
  allowed: {},
}
