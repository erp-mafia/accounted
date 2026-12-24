export default {
  rule: 'payslip-f-skatt',
  says: 'Whether a payslip is for a payee with F-skatt is read from the payslip as it was calculated, never from the employee card as it is today.',
  home: 'src/lib/salary/declared-avgifter.ts: isFSkattPayslip',
  why: 'The booking, the AGI and the reports asked the employee card, so an approved month moved from FK011 to FK125, and lost its avgifter, when the person was switched to F-skatt afterwards.',
  match: [
    // A status compared with F-skatt: the card's column, or a variable or helper that carries it.
    /\b(?:f_?skatt\w*|status)['"\]]*\s*[!=]==?\s*['"]f_skatt['"]/i,
    /['"]f_skatt['"]\s*[!=]==?/,
    // The same asked of a list, or in a query.
    /['"]f_skatt['"][^\]]*\]\.includes\([^)]*skatt/i,
    /\bf_skatt_status['"]\s*,\s*\[?\s*['"]f_skatt['"]/,
    // The payslip's own category, read by hand or in a query.
    /\bavgifter_?category['"\]]*\s*(?:[!=]==?|,)\s*['"]exempt['"]/i,
  ],
  // The calculation is where the card is asked: its answer is what the payslip then says.
  sanctioned: ['lib/salary/declared-avgifter.ts', 'lib/salary/calculation-engine.ts'],
  allowed: {
    'lib/bolaget/owner-tax/payroll.ts':
      'A cutover opening balance in the K10 löneunderlag has no payslip to read, so the card answers for it; the payslips there ask isFSkattPayslip.',
    'lib/salary/sports-compensation-year.ts':
      'Asks for pay that owes no avgifter whatever the year adds up to: F-skatt and the age exemption both.',
    'app/(dashboard)/salary/employees/[id]/page.tsx': 'The employee page shows the card itself, not a payslip.',
    'components/salary/EmployeeTaxCard.tsx': 'The form of the card itself.',
  },
}
