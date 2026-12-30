export default {
  rule: 'account-search-words',
  says: 'What a person may type for what was bought ("friskvård", "julklapp till anställda") finds the BAS accounts it is booked on. The search suggests, the person picks.',
  home: 'src/lib/bookkeeping/bas-data/account-search-words.ts: SE_ACCOUNT_SEARCH_WORDS, sent on the rows of GET /api/bookkeeping/accounts/bas-catalog and read by searchAccounts (src/lib/bookkeeping/account-search.ts)',
  why: 'Which account a gift, a meal or a fee is booked on is Swedish chart knowledge: a picker with its own list would send the same word to another account.',
  match: [
    // A picker's own map from an everyday word to an account: friskvård: '7699', 'julklapp': ['7690'].
    /['"]?(?:friskvård|julklapp|påminnelseavgift|personalgåva|kundlunch)['"]?\s*:\s*\[?\s*['"]\d{4}['"]/i,
  ],
  sanctioned: ['lib/bookkeeping/bas-data/account-search-words.ts'],
}
