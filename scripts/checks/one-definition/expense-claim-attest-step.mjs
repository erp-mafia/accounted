export default {
  rule: 'expense-claim-attest-step',
  says: 'Whether an utlägg waits for its attest before a payout, and who may attest it, has one answer: the attest policy applied to the claim in expense-claim-attest.ts, the only reader and writer of its decisions.',
  home: 'src/lib/supplier-invoices/expense-claim-attest.ts: loadAttestBlockedExpenseClaimIds',
  why: 'A payout path that read the decisions itself would hold back or let through a different set of claims than the Utlägg page shows, and a second writer could record a decision the rules never made, such as the employee attesting their own utlägg.',
  match: [
    // A read or a write of the decisions outside their home.
    /from\(\s*['"`]expense_claim_attestations['"`]\s*\)/,
  ],
  sanctioned: ['lib/supplier-invoices/expense-claim-attest.ts'],
}
