export default {
  rule: 'booked-year-tax-accounts',
  says: "The year's own income tax as booked is what 8900 and 8910 Skatt som belastar årets resultat with its underkonton 8911-8919 hold: the bokslut's \"bolagsskatt already booked\", the INK2 check of the booked tax against the declared överskott and the year-end preview's \"no tax booked\" all read it. 8920, 8930, 8940 and 8980 are other taxes INK2 3.25 also holds.",
  home: 'src/lib/bookkeeping/bas-data/result-accounts.ts: isYearTaxAccount',
  why: "The bokslut read 8910 alone as booked tax while the result before tax left every income-tax account out, so a year's tax booked on 8900 or an underkonto (as an SIE import brings it) was proposed and booked a second time; the year-end preview counted any 89xx, so an earlier year's tax hid an untaxed year.",
  // Not startsWith('89'): the bokslut voucher test (88xx and 89xx) and the
  // cash flow's tax paid (every tax but deferred) read the whole group on
  // purpose.
  match: [
    // The year's tax account compared by hand.
    /account_number\s*===\s*['"`]89(?:00|1\d)['"`]/,
    // The year's tax read by hand from a balance map.
    /\.get\(\s*['"`]89(?:00|1\d)['"`]\s*\)/,
    // The 891x underkonton picked by prefix.
    /startsWith\(\s*['"`]891['"`]\s*\)/,
    // A year's tax account listed by hand in a ledger query.
    /\.in\(\s*['"`]account_number['"`]\s*,[^)]*['"`]89(?:00|1\d)['"`]/,
  ],
  sanctioned: ['lib/bookkeeping/bas-data/result-accounts.ts'],
}
