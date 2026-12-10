export default {
  rule: 'capitalised-finance-lease',
  says: 'A finansiellt leasingavtal is capitalised on a balansdag when the register holds it with its start booked and it runs on that day, and in a year when such a lease ran at some time in it; the books hold one the register did not book when a BAS leased-asset account (1217, 1227) holds more than the initial assets the register booked on it. The K3 principle on leasing and the note on finansiella leasingavtal read those, never an account name.',
  home: 'src/lib/bokslut/leasing/register.ts: capitalisedFinanceLeases, capitalisedInYear, leasedAssetsOutsideRegister, LEASED_ASSET_ACCOUNTS',
  why: 'The K3 principles chose their leasing paragraph by looking for "leas" in the names of the kontogrupp 12 accounts, a guess the company\'s chart of accounts could make wrong either way.',
  match: [
    // An account name read for "leas": the guess at a capitalised lease.
    /\/leas\/i[^\n]*account_name|account_name[^\n]*\/leas\/i/,
  ],
  sanctioned: ['lib/bokslut/leasing/register.ts'],
  scan: ['lib/'],
}
