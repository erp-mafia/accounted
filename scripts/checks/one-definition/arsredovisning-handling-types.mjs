export default {
  rule: 'arsredovisning-handling-types',
  says: 'A submission is the årsredovisning when its handling type is arsredovisning_komplett or arsredovisning_kompletteras; revisionsberattelse is the revisor\'s own handling.',
  home: 'src/lib/bokslut/arsredovisning/bolagsverket-submissions.ts: ARSREDOVISNING_HANDLING_TYPES',
  why: 'The status read took the newest submission of any handling, so a revisionsberättelse row decided whether the årsredovisning was registered.',
  match: [/'arsredovisning_komplett',\s*'arsredovisning_kompletteras'/],
  sanctioned: ['lib/bokslut/arsredovisning/bolagsverket-submissions.ts'],
}
