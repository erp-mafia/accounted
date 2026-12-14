export default {
  rule: 'aktiebok-complete',
  says: 'An aktiebok holds every share of the company when it has shares and either its setup was completed or its share count matches the company settings; the group map then takes the company\'s owners from it alone.',
  home: 'src/lib/bolaget/share-register.ts: aktiebokComplete',
  why: 'The group map merged the aktiebok with the public registers, so a complete aktiebok still showed owners from an older filing beside the current ones; a second copy of the test would let two views disagree about which source a company\'s owners come from.',
  match: [
    /setup_completed_at\s*!==\s*null\s*\|\|\s*[\w.]*reconciliation\.status\s*===\s*'match'/,
  ],
  sanctioned: ['lib/bolaget/share-register.ts'],
}
