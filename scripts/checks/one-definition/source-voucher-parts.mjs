export default {
  rule: 'source-voucher-parts',
  says: "The verifikat one voucher of an SIE file was booked as, when its rows are booked in the month they are dated, are the one with the voucher's number and the ones fetchOtherParts finds for it.",
  home: 'src/lib/documents/voucher-ref-resolver.ts: fetchOtherParts',
  why: "Only their text ties the other parts to the voucher: a second reading of it would leave a part without its underlag, or give it another voucher's, and that link can never be moved.",
  match: [
    // "del 2 av 3" looked for in a booked text, as a pattern or as a LIKE.
    /\bdel (?:1|%|\(?\\d(?:\+|\{[\d,]+\})?\)?) av (?:%|\(?\\d)/,
  ],
  sanctioned: ['lib/import/sie-voucher-months.ts', 'lib/documents/voucher-ref-resolver.ts'],
}
