export default {
  rule: 'bank-second-leg',
  says: "A verifikat's line on a bank account is open there unless a bank row of that account holds the verifikat. One that rows of its other bank accounts hold, and none of this one, is the second leg there (linked_elsewhere), not booked. One held by a row of an account it has no line on stays off the matcher's list.",
  home: "supabase/migrations/20261129103517_bank_candidates_second_leg_per_account.sql: bank_account_unlinked_lines; src/lib/reconciliation/second-leg.ts: readSecondLegs; src/lib/reconciliation/bank-reconciliation.ts: fetchUnlinkedGLLines",
  why: "The matcher's list and the Bokför guard each counted a link on any account as booking every line, so a transfer's second row was never linked and could be booked as the transfer again.",
  match: [
    // The predicate called by hand instead of through its readers.
    /['"`]bank_account_unlinked_lines['"`]/,
  ],
  sanctioned: ['lib/reconciliation/bank-reconciliation.ts', 'lib/reconciliation/second-leg.ts'],
}
