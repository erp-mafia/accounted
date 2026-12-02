export default {
  rule: 'bank-row-currency',
  says: 'A bank row is in the currency its source states; a row whose feed or file states none is in the currency of the account it lands on, and in kronor on no account.',
  home: 'src/lib/bookkeeping/currency-utils.ts: bankRowCurrency',
  why: 'The bank feeds read a row without a currency in its account\'s, each by hand, while the bank-file import stamped SEK on every row of a mapped CSV, so a statement of a EUR or GBP account was refused (2026-12).',
  match: [
    // A row's currency falling back to its account's, written by hand.
    /\bcurrency\s*(\|\||\?\?)\s*[\w.]*account[\w.]*currency\b/i,
  ],
  sanctioned: ['lib/bookkeeping/currency-utils.ts'],
}
