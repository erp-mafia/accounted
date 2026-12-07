export default {
  rule: 'bolagsverket-open-submission',
  says: 'Bolagsverket holds an årsredovisning filing open while its submission status is sending, uploaded, unknown, inkommen, forelagd or komplettering.',
  home: 'src/lib/bokslut/arsredovisning/bolagsverket-submissions.ts: ACTIVE_SUBMISSION_STATUSES',
  why: 'The status read kept its own copy of the extension list, which core cannot import, so a status added to one would let the other offer a second filing.',
  match: [/'sending'[^\]]*'komplettering'|'komplettering'[^\]]*'sending'/],
  sanctioned: ['lib/bokslut/arsredovisning/bolagsverket-submissions.ts'],
}
