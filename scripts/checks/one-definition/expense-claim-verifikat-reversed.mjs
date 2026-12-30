export default {
  rule: 'expense-claim-verifikat-reversed',
  says: 'Nothing is owed on an expense claim whose own verifikat is reversed: the preview of a payout and "Lägg till öppna utlägg" refuse it, as the database refuses the payout, the bank payment and the link to a booked verifikat.',
  home: 'src/lib/salary/expense-claim-payout-state.ts: claimVerifikatReversed',
  why: 'The payout and the payslip asked only whether a claim was registered, so a claim whose verifikat had been reversed was paid out with nothing owed on it.',
  match: [
    // Reading a claim's own verifikat by hand.
    /journal_entries!expense_claims_journal_entry_id_fkey/,
  ],
  sanctioned: [
    'lib/salary/expense-claim-payout-state.ts',
    // The preview of a payout reads its own columns and asks claimVerifikatReversed.
    'lib/expenses/expense-claim-actions.ts',
  ],
}
