export default {
  rule: 'formation-capital-in-opening',
  says: "The aktiekapital a company was formed with is what its first räkenskapsår opens on in Förändringar i eget kapital, not a nyemission of the year (BFN's answer for K2 and K3, 2025-07-02; BFL 4 kap. 3 §), and an opening balance without a jämförelseår is tagged at the day before the year starts.",
  home: 'src/lib/bokslut/arsredovisning/equity-specification.ts: formationCapital, and src/lib/bokslut/ixbrl/document/layout.ts: openingBalanceContext',
  why: 'Every credit on 2081 against the bank was read as a nyemission, the formation of the company too, and the filed document left out the opening row of a year with no year before it, while the fixed asset note declared that balance date on its own.',
  match: [
    // The balance date before the year declared by hand in a part of the document.
    /addInstantContext\(\s*['"]balans1['"]/,
    // A second reading of which verifikat are the formation.
    /function\s+formation(Capital|Entries|Verifikat)\b/,
  ],
  sanctioned: ['lib/bokslut/arsredovisning/equity-specification.ts', 'lib/bokslut/ixbrl/document/layout.ts'],
  scan: ['lib/bokslut/'],
}
