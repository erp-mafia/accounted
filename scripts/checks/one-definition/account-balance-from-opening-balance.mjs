export default {
  rule: 'account-balance-from-opening-balance',
  says: 'What stands on an account on a day is its latest ingående balans plus what is booked after it: accountBalanceThrough, or the trial balance in a report. A page read beside the balance sheet shows the balance sheet\'s own figure: balanceSheetBalanceAt. No reader adds up every posting.',
  home: 'src/lib/bookkeeping/account-balance.ts: accountBalanceThrough, balanceSheetBalanceAt',
  why: 'A sum over all history counts a year once more for each ingående balans: the onboarding summary read a skattekonto of 6 000 kr as 13 000 after two imported years, and the owner loan register doubled a loan at the first year-end.',
  match: [
    // sumAccountBalance(...): the raw sum, which knows no ingående balans.
    /\bsumAccountBalance\(/,
    // const LEDGER_BALANCE_STATUSES = [...]: a second copy of the entries a balance sums.
    /\bLEDGER_BALANCE_STATUSES\s*=\s*\[/,
    // .in('status', [...LEDGER_BALANCE_STATUSES]): a balance summed by hand.
    /\.in\(\s*'(?:journal_entries\.)?status'\s*,\s*\[\s*\.\.\.LEDGER_BALANCE_STATUSES\s*\]\s*\)/,
  ],
  sanctioned: ['lib/bookkeeping/ledger-balance.ts', 'lib/bookkeeping/account-balance.ts'],
  allowed: {
    'lib/vat/registration-report/load.ts': 'What a VAT period moved on an account, between two days: a movement to check the report against, not what stands on the account. An ingående balans in it is shown apart.',
    'lib/reconciliation/skattekonto-reconciliation.ts': 'Reads the floor once, sums two windows from it and lists the lines behind them, to say what of the balance is rows and what is opening. The balance shown is balanceSheetBalanceAt.',
  },
}
