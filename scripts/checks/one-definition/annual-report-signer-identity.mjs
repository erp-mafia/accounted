export default {
  rule: 'annual-report-signer-identity',
  says: 'Two slots of an årsredovisning signer roster hold the same signer when role and name are equal after trimming, in any case: the way the lock and the unbound roster\'s unique index compare them (lower(trim())).',
  home: 'src/lib/bokslut/arsredovisning/signature-service.ts: signerKey',
  why: 'The add door looked for a duplicate with ilike, where % and _ are wildcards, among unbound slots only, while the lock compares lower(trim()) and the nine-step flow kept a third copy: a door that tells signers apart its own way shows a roster the lock does not bind.',
  match: [/signer_name\.trim\(\)\.to(?:Locale)?LowerCase\(/],
  sanctioned: ['lib/bokslut/arsredovisning/signature-service.ts'],
  allowed: {
    'lib/bolaget/roster.ts': 'By name alone, on purpose: a person who is both styrelseledamot and VD is offered as a signer once.',
  },
}
