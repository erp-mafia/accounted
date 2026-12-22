export default {
  rule: 'previous-system-entries',
  says: 'The previous system\'s books are the imported verifikat no mailed SIE file brought (imported_entries, mailed_file false); a reader of the migrated ledger asks previousSystemEntries.',
  home: 'src/lib/bookkeeping/imported-entries.ts: previousSystemEntries',
  why: 'Every reader of the migrated ledger read all verifikat of source_type import, so the daily SIE file a cash register mails would have moved the migrated ledger\'s end, the bank feed\'s start and the Klarmarkera gate to its latest day.',
  match: [/\.eq\(\s*'source_type',\s*'import'\s*\)/],
  sanctioned: ['lib/bookkeeping/imported-entries.ts'],
  allowed: {
    'lib/import/sie-resync.ts':
      'the resync plan reads source_voucher_series, source_voucher_number and reversed_by_id, which the view does not carry; it drops the verifikat of mailed files itself with mailedFileBatches, so a mailed file\'s verifikat is never planned as removed.',
    'extensions/general/arcim-migration/lib/underlag-not-fetched.ts':
      'whether any imported verifikat has a document embeds document_attachments on journal_entries, which the view cannot carry; a mailed file\'s import attaches none, one a person attaches later only keeps the line away, as any documented verifikat does, and the count beside it reads previousSystemEntries.',
  },
}
