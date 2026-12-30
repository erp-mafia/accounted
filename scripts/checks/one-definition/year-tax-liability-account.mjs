export default {
  rule: 'year-tax-liability-account',
  says: "An aktiebolag's bokslut books the year's income tax against 2512 or 2510, and a skattekonto row \"Slutlig skatt\" clears the one the company used. A duplicate guard reads both.",
  home: 'src/lib/transactions/skattekonto-tax-accounts.ts: YEAR_TAX_LIABILITY_ACCOUNTS; src/extensions/general/skatteverket/lib/tax-event-account.ts: findYearTaxLiabilityAccount; taxDuplicateGroups for the guards',
  why: 'The seed rule always cleared 2512, so a company whose books carry the tax on 2510 got 2512 in debit and 2510 in credit by the same tax, right only in sum.',
  match: [
    // A hand-written pairing of the two accounts: ['2510', '2512'] or ['2512', '2510'].
    /\[\s*'25(?:10|12)'\s*,\s*'25(?:10|12)'\s*\]/,
  ],
  sanctioned: ['lib/transactions/skattekonto-tax-accounts.ts'],
}
