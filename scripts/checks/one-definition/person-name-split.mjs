export default {
  rule: 'person-name-split',
  says: 'A person\'s name in one field has its surname before the comma when it is written in the company register\'s order ("Lindqvist, Karl Erik"), else as its last word.',
  home: 'src/lib/invariants/person-name.ts: splitPersonName',
  why: 'Five copies took the last word whatever the order. The register seeds the board surname first, so a signer reached the årsredovisning filed with Bolagsverket as förnamn "Lindqvist, Karl" and efternamn "Erik", and could not sign it with BankID.',
  match: [/\.slice\(0, (?:-1|\w+\.length - 1)\)\.join\(' '\)/],
  sanctioned: ['lib/invariants/person-name.ts'],
}
