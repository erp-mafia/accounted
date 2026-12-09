export default {
  rule: 'k3-kontrollbalans-sentence',
  says: 'The K3 förvaltningsberättelse prints the fixed sentence on the kontrollbalansräkning when one was required and no item of the disclosure matrix already speaks for it, in the PDF and the iXBRL document alike.',
  home: 'src/lib/bokslut/arsredovisning/k3-kontrollbalans.ts: printsFixedKontrollbalansSentence',
  why: 'The K3 iXBRL document printed the sentence next to the matrix item the PDF printed alone: two Kontrollbalansrakning facts with different text, an inconsistent duplicate, and an electronic copy that differed from the original.',
  match: [
    /har upprättats under räkenskapsåret enligt ABL 25 kap/,
    /concept\s*===\s*['"`]Kontrollbalansrakning['"`]/,
  ],
  sanctioned: ['lib/bokslut/arsredovisning/k3-kontrollbalans.ts'],
  allowed: {
    'lib/bokslut/arsredovisning/arsredovisning-pdf.tsx':
      'The K2 PDF: K2 has no item of the K3 disclosure matrix, so the sentence prints whenever a kontrollbalansräkning was required. Its output is approved by Bolagsverket and stays byte-identical.',
    'lib/bokslut/ixbrl/document/k2-document.ts':
      'The K2 iXBRL document, for the reason the K2 PDF has: no K3 disclosure matrix, and approved output that stays byte-identical.',
  },
}
