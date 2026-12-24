export default {
  rule: 'imported-storno-pair',
  says: 'Two posted verifikat with no storno link between them take each other out, as an imported storno does, when their nets per account mirror each other and they share the date or one names the other.',
  home: 'src/lib/bookkeeping/imported-storno-pairs.ts: findImportedStornoPairs',
  why: 'An SIE file names no storno: the skattekonto knew such a pair by a rule of its own, and an open invoice was offered the verifikat of a purchase the books had taken out again.',
  match: [
    // Whether a text names a verifikat, or a link field says storno, written again.
    /function (namesVoucher|isLinkedStorno)\b/,
    // The words another program puts on one.
    /korrigering av ver/i,
  ],
  sanctioned: ['lib/bookkeeping/imported-storno-pairs.ts'],
}
