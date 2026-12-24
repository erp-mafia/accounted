export default {
  rule: 'rd-deduction',
  says: "FoU-avdraget is 20 % of a person's avgiftsunderlag, never below the ålderspensionsavgift and at most 3 000 000 kr a month, only for a person whose payout month was answered with a yes; an answer counts for the month stored with it, and who counted and the rule of the payment date are read from the run's snapshot.",
  home: 'src/lib/salary/rd-deduction.ts: rdDeductionForRun, rdDeductionOf; src/lib/salary/rd-month-answers.ts: rdMonthAnswer, rdMonthCounts',
  why: 'Lag (2023:747) 6-8 §§: the booking on 2731, FK470/FK475/FK487 in the AGI and the avgifter report must all be reduced by the same kronor. A copy that reads the answers live instead of the snapshot changes a month that is already booked, and one that reads rd_month without its month takes an answer about December for a run moved to January.',
  match: [
    /['"]salary_rd_deduction['"]/,
    /['"]hours_met['"]\s*\|\|.*['"]four_months_before['"]/,
    /\.rd_month\b/,
    /\b(?:rd|fou)\w*\s*\*\s*0?\.20?\b/i,
  ],
  sanctioned: ['lib/salary/rd-deduction.ts', 'lib/salary/rd-month-answers.ts', 'lib/salary/rd-month.ts'],
}
