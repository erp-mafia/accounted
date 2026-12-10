export default {
  rule: 'k3-note-order',
  says: 'The notes of a K3 årsredovisning stand in one order, numbered from 1 in it: the principles, the notes on the resultaträkning and then the balansräkning in the order of their posts, then the other notes, with the disclosure matrix\'s notes where their post or subject belongs (ÅRL 5 kap. 3 §, K3 8.2), in the PDF and the iXBRL document alike. The notes of a K2 årsredovisning stand in the order of the posts too: the principles, then each note on a statement line in the order its first line stands going down the report, then the notes on no line (orderK2Notes in the same file).',
  home: 'src/lib/bokslut/arsredovisning/k3-note-order.ts: orderK3Notes',
  why: 'The builder and the disclosure matrix each ordered the notes their own way, the matrix putting five of its notes after the principles and the rest last, so medelantal anställda came after the notes on the balansräkning.',
  match: [
    // A note list renumbered by position: the order it was put in is a second order.
    /\bnumber:\s*(?:index|idx|i)\s*\+\s*1\b/,
  ],
  sanctioned: ['lib/bokslut/arsredovisning/k3-note-order.ts'],
  scan: ['lib/bokslut/', 'components/bokslut/'],
}
