export default {
  rule: 'skattekonto-declared-period',
  says: 'Which declaration a skattekonto row is the booking of (the moms of a period, the AGI of a month) is read off the whole row text in one place; a beslut, a skönsbeskattning or a fee for the same period never says that one was filed, and the moms booked for a period is its row plus the beslut on it.',
  home: 'src/lib/tax/skattekonto-declared-periods.ts: parseDeclaredPeriod, bookedDeclarationFor',
  why: 'Frister, Hem and the Moms page each say that Skatteverket has booked a declaration, and the skattekonto shortens months its own way (febr, sept): a second reading would answer differently per page.',
  match: [
    // The row texts anchored at their start, or the months as the skattekonto writes them.
    /\^(?:\(\?:)?(?:moms |arbetsgivaravgift|avdragen skatt)/i,
    /\bfebr: 2\b/,
  ],
  sanctioned: ['lib/tax/skattekonto-declared-periods.ts'],
  allowed: {
    'extensions/general/skatteverket/lib/agi-tax-settlement.ts':
      'Pairs a month\'s two AGI draws with the declared amounts to the öre before it marks the tax paid; its months are SKATTEKONTO_MONTH_NUMBERS.',
  },
}
