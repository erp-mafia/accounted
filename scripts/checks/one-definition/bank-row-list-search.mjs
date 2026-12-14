export default {
  rule: 'bank-row-list-search',
  says: 'What the Transaktioner search finds a row by has one answer in both views: its text, its date as written or its amount as stored.',
  home: 'src/lib/transactions/row-search.ts: bankRowMatchesSearch, skattekontoRowMatchesSearch',
  why: 'Att bokföra matched text, date and amount while Alla matched the text alone, so an amount found a row while it was unbooked and never once it was booked.',
  match: [
    // String(tx.amount).includes(query): an amount searched by hand.
    /String\(\w+\.(?:amount|belopp_skatteverket)\)\.includes\(/,
  ],
  sanctioned: ['lib/transactions/row-search.ts'],
}
