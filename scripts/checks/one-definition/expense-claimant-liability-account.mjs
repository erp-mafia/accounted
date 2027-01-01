export default {
  rule: 'expense-claimant-liability-account',
  says: 'A person is owed for an utlägg on the 28xx account their latest claim is on, else on the account of their kind (2820 employee, the legal form\'s own for an owner or member); an enskild firma owner\'s utlägg is always on 2018.',
  home: 'src/lib/expenses/payer.ts: resolveExpenseLiabilityAccount, mayOweClaimantOn, claimantLiabilityAccount; read from the books by src/lib/expenses/claimant-liability-account.ts: readClaimantLiabilityAccount',
  why: 'The Utlägg page, the Underlag form, a supplier invoice a person paid and the API each have to book the same person on the same account: with one of them on another, the person is owed on two accounts and somebody moves it by hand.',
  match: [
    // Picking 2820 or the owner's account by who paid, by hand: the owner's as a call, a variable or a number.
    /\?\s*'2820'\s*:\s*(?:owner|'2018'|'28)/,
    /\?\s*(?:owner\w*(?:\([^)]*\))?|'(?:2018|28\d\d)')\s*:\s*'2820'/,
    // Reading the account off earlier claims, by hand.
    /\.select\(\s*'employee_id, claimant_name, liability_account/,
  ],
  sanctioned: ['lib/expenses/payer.ts', 'lib/expenses/claimant-liability-account.ts'],
  allowed: {},
}
