export default {
  rule: 'priced-rate-and-degree',
  says: "The hourly rate and employment degree a run before approval prices a payslip on are read through pricedRateAndDegree: the employee's today, and on a correction the paid payslip's saved ones.",
  home: 'src/lib/salary/line-item-roles.ts: pricedRateAndDegree',
  why: "A correction priced on the employee's rate and degree today paid a month at a raise or a change of degree made for a later one, and every door that prices or shows a draft payslip has to read the same figures.",
  match: [
    // The payslip's saved figures read by hand.
    /\.priced_(hourly_rate|employment_degree)\b/,
  ],
  sanctioned: ['lib/salary/line-item-roles.ts'],
  allowed: {},
}
