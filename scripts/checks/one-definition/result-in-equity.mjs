export default {
  rule: 'result-in-equity',
  says: "The year's result is in equity when the closed and the pre-closing view differ on the result accounts, or when the result accounts are at zero and the closing account holds to the öre what 899x moved (the tax and the transfer booked in one verifikat, which both views hold).",
  home: 'src/lib/reports/result-in-equity.ts: resultInEquity',
  why: 'INK2R and INK3R each compared the two views on their own, and both counted the result twice in a year whose previous system booked the tax and the result transfer in one verifikat.',
  match: [
    // function resultOnResultAccounts(rows: TrialBalanceRow[])
    /function\s+resultOnResultAccounts\b/,
    // const resultTransferred = ... read off the views by hand.
    /\bresultTransferred\s*=(?!=)/,
  ],
  sanctioned: ['lib/reports/result-in-equity.ts'],
}
