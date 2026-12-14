export default {
  rule: 'priced-pay-type',
  says: "The pay type a run before approval prices a payslip on is read through pricedPayType: the employee's pay type today, and on a correction the payslip's own.",
  home: 'src/lib/salary/line-item-roles.ts: pricedPayType',
  why: "Every door that prices, edits or shows a draft payslip has to agree on its pay type: a correction priced on the employee's pay type today paid a month on the pay type of a later one.",
  match: [
    // The employee's pay type, else the payslip's, written by hand.
    /\b(employee|live)\??\.salary_type\s*(\|\||\?\?)\s*[\w?.]+\.salary_type\b/,
  ],
  sanctioned: ['lib/salary/line-item-roles.ts'],
  allowed: {},
}
