export default {
  rule: 'ku31-income-year',
  says: "A dividend's inkomstår, for KU31 and the K10 underlag, is the year of its payment_date, the day it could be disposed of, whenever the money left (IL 42 kap. 12 §).",
  home: 'src/lib/bolaget/capital/filing-year.ts: ku31IncomeYear',
  why: 'The KU31 reminder was raised for the year of the payout verifikat while the KU31 file read the year of payment_date, so a dividend decided in 2024 and paid out in 2026 got a reminder for a 2026 KU31 that had nothing in it.',
  match: [/Number\(\s*[\w.]*payment_date\.slice\(0,\s*4\)\s*\)/],
  sanctioned: ['lib/bolaget/capital/filing-year.ts'],
}
