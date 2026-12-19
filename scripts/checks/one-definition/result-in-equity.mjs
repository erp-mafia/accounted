export default {
  rule: 'result-in-equity',
  says: "The year's result is in equity when the closed and the pre-closing view differ on the result accounts, or when 899x took them to zero, within the 2 kr the books may be apart (the tax and the transfer booked in one verifikat, or a transfer to another account than the closing account, which both views hold). It is the result the form reports when the closing account holds it, or when the resultatavslut put it on the form's row of eget kapital, nothing went to eget kapital straight from the result accounts before it, and the closing account got no tax, cost or income from outside eget kapital.",
  home: 'src/lib/reports/result-in-equity.ts: resultInEquity and resultMovedToEquity',
  why: 'INK2R and INK3R each compared the two views on their own, and both counted the result twice in a year whose previous system booked the tax and the result transfer in one verifikat.',
  match: [
    // function resultOnResultAccounts(rows: TrialBalanceRow[])
    /function\s+resultOnResultAccounts\b/,
    // const resultTransferred = ... read off the views by hand.
    /\bresultTransferred\s*=(?!=)/,
  ],
  sanctioned: ['lib/reports/result-in-equity.ts'],
}
