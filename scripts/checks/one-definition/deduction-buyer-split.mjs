export default {
  rule: 'deduction-buyer-split',
  says: "Several buyers who share an invoice's skattereduktion each get whole kronor that add up to the invoice's, split per claim so that every buyer's begärt meets the share of what that buyer paid: splitClaim, and splitInvoiceDeduction for the whole invoice.",
  home: 'src/lib/invoices/deduction-buyers.ts: splitClaim, splitInvoiceDeduction',
  why: 'Lag (2009:194) 7 § and lag (2020:1066) 7 § cap the payout by what each buyer paid. 2 438 kr on 5 689 kr paid halved to 1 219 + 1 219 asks for a krona more than either buyer may get, and a second split in the PDF or the editor would print other kronor than the file asks for.',
  match: [
    // A buyer's share worked into an amount by hand.
    /\bshare_(?:bp|percent)\b\s*\)?\s*[*/]/,
    /\*\s*\(?\s*[\w.[\]]*\bshare_(?:bp|percent)\b/,
    // amount / buyers.length: equal parts that lose or add a krona.
    /\/\s*\(?\s*[\w.]*\b(?:deduction_?)?buyers\.length\b/i,
  ],
  sanctioned: ['lib/invoices/deduction-buyers.ts'],
}
