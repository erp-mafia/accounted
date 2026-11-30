export default {
  rule: 'voucher-actor-kind',
  says: 'Who booked a verifikat (a person, an agent, a rule, the system or an import) is read from its commit columns in one place, for the list, its filter, the series line and the verifikat page alike.',
  home: 'src/lib/bookkeeping/voucher-actor.ts: voucherActorKind',
  why: 'The verifikat page and behandlingshistoriken each read the actor columns and the import marker themselves, so a list filter written beside them could split the ledger differently from the page that names who booked.',
  match: [
    /committed_actor_type\.(?:eq|in|is)\./,
    /source_type === 'import' \|\| [\w.]*commit_method === 'migration'/,
  ],
  sanctioned: ['lib/bookkeeping/voucher-actor.ts'],
}
