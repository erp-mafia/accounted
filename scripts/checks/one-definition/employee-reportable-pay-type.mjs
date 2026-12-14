export default {
  rule: 'employee-reportable-pay-type',
  says: 'A pay type opens to employees only on a line type they may report (Övrigt) and with a unit price above zero to pay their quantity at; the database CHECK salary_pay_types_employee_reportable_check holds the same.',
  home: 'src/lib/salary/pay-type-item-types.ts: employeeReportableProblem',
  why: 'The pay type service and the pay type dialog each tested the price, so a change to one would let the form send what the service refuses.',
  match: [
    // Opened to employees beside a unit price tested against zero: the rule by hand.
    /reportable[^\n]*unit_price[^\n]*>\s*0\b/i,
    /unit_price[^\n]*>\s*0\b[^\n]*reportable/i,
  ],
  sanctioned: ['lib/salary/pay-type-item-types.ts'],
}
