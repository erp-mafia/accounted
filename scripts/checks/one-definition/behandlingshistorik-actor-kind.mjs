export default {
  rule: 'behandlingshistorik-actor-kind',
  says: 'Who did a behandlingshistorik event, as a person, an agent or API key, a rule or the system, or an import, has one answer.',
  home: 'src/lib/reports/behandlingshistorik-filter.ts: behandlingshistorikActorKind',
  why: 'An imported verifikat is told from one booked here only by the detail line the report writes, so a second reading drifts from that line unseen.',
  match: [
    // The imported verifikat's detail line, spelled out by hand.
    /['"`]Bokföringssätt: Importerad/,
    // The imported correction history's code, compared by hand.
    /[=!]==\s*'journal_entry\.imported_correction_history'/,
  ],
  sanctioned: ['lib/reports/behandlingshistorik-filter.ts'],
}
