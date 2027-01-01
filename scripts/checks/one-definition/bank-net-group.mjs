export default {
  rule: 'bank-net-group',
  says: "Bank rows both ways may hold a verifikat that books one way only on their account when they sum to exactly its net there. They are linked in one act and let go of in one: all of them or none.",
  home: 'src/lib/transactions/voucher-bank-leg.ts: isNetGroup; src/lib/reconciliation/bank-reconciliation.ts: linkTransactionsToNetVoucher, unlinkReconciliation; supabase/migrations/20270101121158_bank_net_group_guard.sql: assert_bank_net_group',
  why: 'A door that links or unlinks one row of such a group on its own leaves the rest holding a sum the verifikat does not book, and the database refuses it at COMMIT.',
  match: [
    // Money in and money out among a set of rows, asked by hand.
    /\.some\(\(?(\w+)\)? => (?:roundOre\()?\1\)? > 0\)[^\n]*\.some\(\(?(\w+)\)? => (?:roundOre\()?\2\)? < 0\)/,
  ],
  sanctioned: ['lib/transactions/voucher-bank-leg.ts'],
  allowed: {
    'extensions/general/skatteverket/lib/skattekonto-match.ts': 'mixesSigns: which sets of skattekonto rows the matcher may propose. Those rows link by their own pointer and hold no bank account.',
  },
}
