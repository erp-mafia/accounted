export default {
  rule: 'booked-slp-accounts',
  says: 'The särskild löneskatt booked for the year is what 7530, 7532 and 7533 hold, and within BOOKED_SLP_TOLERANCE_KR of 24,26 % of the base it is the year\'s tax: the year-end proposal and the INK2 1.4 check both read it.',
  home: 'src/lib/reports/ink2/slp-booked-accounts.ts: BOOKED_SLP_ACCOUNTS, isBookedSlpAccount, BOOKED_SLP_TOLERANCE_KR',
  why: 'The year-end calculator and the INK2 1.4 check each read 7533 alone, so a tax booked month by month on 7530 was proposed again and the bolagsskatt booked on the right result read as wrong.',
  // 7530, 7532 and 7533 only: 7531 is another tax (lag 1990:659) and may be
  // compared on its own.
  match: [
    // A booked-tax account compared by hand.
    /account_number\s*===\s*'753[023]'/,
    // A booked-tax account listed by hand in a ledger query.
    /\.in\(\s*'account_number'\s*,[^)]*'753[023]'/,
  ],
  sanctioned: ['lib/reports/ink2/slp-booked-accounts.ts'],
}
