export default {
  rule: 'food-vat-window',
  says: 'Livsmedel carry 6 % moms from 2026-04-01 through 2027-12-31 and 12 % before and after (ML 2023:200 9 kap, SFS 2026:118 and 2026:119), decided by the date of the sale.',
  home: 'src/lib/bookkeeping/food-vat-rate.ts: foodVatRate, FOOD_SIX_PERCENT_FROM, FOOD_SIX_PERCENT_UNTIL',
  why: 'The window was a hand-written date in one module and missing in another: the sale templates kept proposing 12 % for food after 2026-04-01, and the support assistant answered 12 % from memory.',
  match: [
    // A constant that holds either end of the window by hand.
    /=\s*'(?:2026-04-01|2027-12-31|2028-01-01)'/,
  ],
  sanctioned: ['lib/bookkeeping/food-vat-rate.ts'],
  // The modules that decide or state a moms rate; elsewhere these dates are
  // ordinary period bounds (a quarter, a salary month).
  scan: ['lib/vat/', 'lib/bookkeeping/', 'lib/agent/', 'lib/transactions/', 'lib/supplier-invoices/'],
}
