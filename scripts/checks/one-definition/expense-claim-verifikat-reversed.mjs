export default {
  rule: 'expense-claim-verifikat-reversed',
  says: 'Nothing is owed on an expense claim whose own verifikat is reversed or gone: no list offers it for a payout and the preview refuses it, as the database refuses the payout.',
  home: 'src/lib/salary/expense-claim-payout-state.ts: readClaimsWithoutDebt',
  why: 'The payout and the payslip asked only whether a claim was registered, so a claim whose verifikat had been reversed was paid out with nothing owed on it.',
  match: [
    // Reading a claim's own verifikat by hand.
    /journal_entries!expense_claims_journal_entry_id_fkey/,
  ],
  sanctioned: [
    'lib/salary/expense-claim-payout-state.ts',
    // These read the claims' own columns, the verifikat's status among them, and ask readClaimsWithoutDebt or withExpenseClaimPayoutState.
    'lib/expenses/expense-claim-actions.ts',
    'lib/expenses/expense-claims-service.ts',
    'lib/expenses/claims-of-verifikat.ts',
  ],
}
