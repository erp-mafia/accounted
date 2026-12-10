export default {
  rule: 'periodiseringsfond-balances',
  says: 'The periodiseringsfonder of a year, at its start and at its end, are the trial balance rows of the INK2R 2.29 accounts (BAS 2110-2139), as the declaration reads them: the bokslut and INK3 take them through fondMovementsFromTrialBalance, never by summing the fond accounts\' lines.',
  home: 'src/lib/reports/ink2/periodiseringsfond-uppraekning.ts: fondMovementsFromTrialBalance',
  why: 'The bokslut and INK3 summed the fond accounts\' lines and split them at the year\'s first day, so an IB verifikat the year did not link counted as a movement of the year: the fond opened at 0 and the bolagsskatt left out the schablonintäkt INK2S 4.6a declared.',
  match: [
    // .gte('account_number', '2110'): a journal-line read that starts in the fond accounts.
    /\.gte\(\s*'account_number'\s*,\s*'21[0-3]\d'\s*\)/,
  ],
  sanctioned: ['lib/reports/ink2/periodiseringsfond-uppraekning.ts'],
}
