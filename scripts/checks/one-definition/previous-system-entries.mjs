export default {
  rule: 'previous-system-entries',
  says: 'The previous system\'s books are the imported verifikat no mailed SIE file brought (imported_entries, mailed_file false); a reader of the migrated ledger asks previousSystemEntries.',
  home: 'src/lib/bookkeeping/imported-entries.ts: previousSystemEntries',
  why: 'Every reader of the migrated ledger read all verifikat of source_type import, so the daily SIE file a cash register mails would have moved the migrated ledger\'s end, the bank feed\'s start and the Klarmarkera gate to its latest day.',
  match: [/\.eq\(\s*'source_type',\s*'import'\s*\)/],
  sanctioned: ['lib/bookkeeping/imported-entries.ts'],
  allowed: {
    'extensions/general/arcim-migration/lib/underlag-not-fetched.ts':
      'whether any imported verifikat has a document embeds document_attachments on journal_entries; a mailed file\'s verifikat bring none, and the count beside it reads previousSystemEntries.',
  },
}
