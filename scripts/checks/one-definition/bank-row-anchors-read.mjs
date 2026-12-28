export default {
  rule: 'bank-row-anchors-read',
  says: 'Which verifikat book a set of bank rows is read sliced and paged: one row may be linked to more verifikat than one answer holds.',
  home: 'src/lib/transactions/bank-row-anchors.ts: readBankRowAnchors',
  why: 'Five reads asked public.bank_row_anchors in one request each. A bank row linked to more than 1000 verifikat filled the answer, and the other rows asked for beside it read as unbooked.',
  match: [/\.from\('bank_row_anchors'\)/],
  sanctioned: ['lib/transactions/bank-row-anchors.ts'],
  allowed: {
    'lib/reconciliation/bank-reconciliation.ts': 'one row, one payment anchor (limit 1): whether there is any.',
    'lib/bookkeeping/voucher-duplicate-check.ts': 'whether any of a few rows is booked, and one verifikat to name: a cut answer still holds one.',
  },
}
