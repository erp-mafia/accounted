export default {
  rule: 'purchase-verifikat',
  says: 'A purchase is a posted verifikat written by a purchase path (leverantörsfaktura, bank row, Inkommande, kortköp, utlägg, a hand-booked, corrected or imported verifikat) whose lines on the purchase accounts (classes 4-6 except 49xx, 76xx except 767x, the 12xx acquisition accounts) net to more than any sale on it; a net credit is a kreditfaktura or refund.',
  home: 'src/lib/bookkeeping/purchase-list.ts: purchaseOf (accounts: src/lib/bookkeeping/bas-data/purchase-accounts.ts: isPurchaseAccount)',
  why: 'Inköp listed only leverantörsfakturor, so a card purchase, an utlägg and a hand-booked purchase were nowhere to be seen as purchases; a second list that picked purchases by its own account range or path list would count a different set.',
  match: [
    // The purchase-account range written again: classes 4-6 with 49xx cut out.
    /\/\^4\[0-8\]\//,
    // A path list that names the leverantörsfaktura and utlägg paths together as purchases.
    /'supplier_invoice_registered'[^\n]*'expense_claim'|'expense_claim'[^\n]*'supplier_invoice_registered'/,
  ],
  sanctioned: ['lib/bookkeeping/purchase-list.ts', 'lib/bookkeeping/bas-data/purchase-accounts.ts'],
}
