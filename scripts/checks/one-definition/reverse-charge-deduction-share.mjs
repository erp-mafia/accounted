export default {
  rule: 'reverse-charge-deduction-share',
  says: 'A reverse-charge row that deducts only a share of its self-assessed moms books the output moms whole, 2645/2647 the share of each row\'s moms to the öre, and the rest on the row\'s own cost line, held so the input leg never goes below 0.',
  home: 'src/lib/bookkeeping/supplier-invoice-registration-lines.ts: reverseChargeNonDeductibleVat',
  why: 'The registration, the kontantmetoden payment, the utlägg, the credit note and the line move each book a reverse-charge invoice; a copy of the split in one of them books another 2645 than the registration did, and the momsdeklaration and the verifikat part.',
  match: [
    // The share of a row's moms worked out by hand.
    /reverse_charge_deduction_share\s*\)?\s*\*/,
    /\*\s*\(?\s*[\w.]*reverse_charge_deduction_share\b/,
  ],
  sanctioned: ['lib/bookkeeping/supplier-invoice-registration-lines.ts'],
}
