export default {
  rule: 'expense-claim-paid-by-own-verifikat',
  says: 'An expense claim is paid by its own verifikat when that credits the bank (19xx) and no debt account (28xx, 2018): nothing is owed on it, no list or payout pays it, and it is closed by linking it to that verifikat.',
  home: 'SQL: public.expense_claims_paid_by_own_verifikat, asked by create_expense_payout_batch and the link; read by src/lib/salary/expense-claim-payout-state.ts: readClaimsPaidByOwnVerifikat',
  why: 'A claim followed its corrected verifikat to another debt account or amount, but not to the bank: it was still listed as owed and paid out, and the only way to close it reversed a verifikat that was right.',
  match: [
    // Asking the database which claims these are, past the reader.
    /'expense_claims_paid_by_own_verifikat'/,
  ],
  sanctioned: ['lib/salary/expense-claim-payout-state.ts'],
  allowed: {},
}
