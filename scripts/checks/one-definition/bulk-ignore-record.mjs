export default {
  rule: 'bulk-ignore-record',
  says: 'Bank rows ignored or restored many at a time leave one record per press in the behandlingshistorik, with who, when, how many and what they add up to, written by the write itself.',
  home: 'src/lib/transactions/bulk-ignore-record.ts: recordBulkIgnore',
  why: 'The bulk doors only flipped the flag, so rows left the list to book and neither the company nor its agent could see when or by whom.',
  match: [
    // A write of the flag: a new door either records its press or says why it does not.
    /\.update\(\{[^}]*\bis_ignored:/,
  ],
  sanctioned: ['lib/transactions/unlinked-open-rows.ts', 'lib/transactions/bulk-ignore.ts'],
  allowed: {
    'lib/transactions/ignore.ts': 'one row at a time: an ignore is recorded as a decision in suggestion_log, a restore is not recorded',
    'lib/transactions/categorize-core.ts': 'one row a posted verifikat already books, so it is not ignored: the flag is only restated',
    'lib/transactions/channel-twins.ts': 'copies of rows that stay, recorded row by row with the row each one duplicates (BankTransactionTwinsIgnored)',
    'lib/skatteverket/skattekonto-link.ts': 'a skattekonto event, not a bank row: its own table trigger logs the change',
  },
}
