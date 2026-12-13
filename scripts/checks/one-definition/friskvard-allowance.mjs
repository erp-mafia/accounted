export default {
  rule: 'friskvard-allowance',
  says: 'What an employee has used of the year\'s tax-free friskvårdsbidrag is the gross amount of their utlägg on 7699 with a receipt date in the year, held against the year\'s friskvard_cap: over it only above the limit, and then the whole amount is taxable.',
  home: 'src/lib/expenses/friskvard-allowance.ts: friskvardAfter, with the read in friskvard-allowance-read.ts: readFriskvardAllowance',
  why: 'The Utlägg page, the Underlag dialog, the API and the agent\'s proposal all state the number, so one sum answers them: a copy on one door would count other receipts, or another year, than the approver reads.',
  match: [
    // Holding an amount against the year's limit by hand.
    /\bfriskvardCap\b/,
    /\bfriskvard_cap\b/,
    // Asking the register for the utlägg on the friskvård account.
    /\.eq\(\s*'expense_account',\s*(?:'7699'|FRISKVARD_ACCOUNT)/,
  ],
  sanctioned: ['lib/expenses/friskvard-allowance-read.ts'],
  allowed: {
    'lib/salary/payroll-config.ts': 'loadPayrollConfig: reads the year\'s row, every figure of it; holds no amount against the limit.',
  },
}
