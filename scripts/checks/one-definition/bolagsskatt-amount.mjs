export default {
  rule: 'bolagsskatt-amount',
  says: 'Bolagsskatt is 20,6 % (IL 65 kap. 10 §) of the taxable result taken down to a whole 10 kr (IL 1 kap. 7 §), in whole kronor with the öre dropped (skatteförfarandeförordningen 22 kap. 1 §): the skattereduktion for gåvor (INK2 1.16, IL 67 kap. 26 a §) comes off it, at most the whole tax (bolagsskattAfterGava): the bokslut books it, the year-end proposal, the INK2 check and the fyllnadsinbetalning estimate read it.',
  home: 'src/lib/reports/ink2/corporate-tax.ts: bolagsskattOn',
  why: 'The tax was rounded to the nearest krona, so half of all bases booked and showed 1 kr more than the law gives (90 460 kr gave 18 635 kr, not 18 634 kr).',
  match: [
    // The bolagsskatt rate multiplied by hand.
    /\*\s*(?:BOLAGSSKATT_RATE|0\.206)\b/,
    /\b(?:BOLAGSSKATT_RATE|0\.206)\s*\*/,
  ],
  sanctioned: ['lib/reports/ink2/corporate-tax.ts'],
}
