export default {
  rule: 'booked-year-tax-accounts',
  says: "The year's own income tax as booked is what 8910 Skatt som belastar årets resultat and its underkonton 8911-8919 hold: the bokslut's \"bolagsskatt already booked\" and the INK2 check of the booked tax against the declared överskott both read it. 8920, 8930, 8940 and 8980 are other taxes INK2 3.25 also holds.",
  home: 'src/lib/bokslut/tax-provision/income-tax-accounts.ts: isYearTaxAccount',
  why: "The bokslut read 8910 alone as booked tax while the result before tax left every income-tax account out, so a year's tax booked on an underkonto (as an SIE import brings it) was proposed and booked a second time.",
  match: [
    // The year's tax account compared by hand.
    /account_number\s*===\s*'891\d'/,
    // The year's tax read by hand from a balance map.
    /\.get\(\s*'891\d'\s*\)/,
  ],
  sanctioned: ['lib/bokslut/tax-provision/income-tax-accounts.ts'],
}
