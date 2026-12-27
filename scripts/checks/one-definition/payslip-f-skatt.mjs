/** The ways a line asks whether a column holds a value: compared, either way round, looked up in a list, or in a query. */
const asks = (column, value) => [
  new RegExp(`\\b${column}\\b[^=!]*[!=]==?\\s*['"]${value}['"]`, 'i'),
  new RegExp(`['"]${value}['"]\\s*[!=]==?[^=!]*\\b${column}\\b`, 'i'),
  new RegExp(`['"]${value}['"][^\\]]*\\]\\)?\\.(?:includes|has)\\([^)]*\\b${column}\\b`, 'i'),
  new RegExp(`\\.(?:eq|neq|in|not|filter|match|or)\\(.*\\b${column}\\b.*\\b${value}\\b`, 'i'),
]

export default {
  rule: 'payslip-f-skatt',
  says: 'Whether a payslip is for a payee with F-skatt is read from the payslip as it was calculated, never from the employee card as it is today.',
  home: 'src/lib/salary/declared-avgifter.ts: isFSkattPayslip',
  why: 'The booking, the AGI and the reports asked the employee card, so an approved month moved from FK011 to FK125, and lost its avgifter, when the person was switched to F-skatt afterwards.',
  match: [
    // The card embedded in a payslip row, and the helpers it was handed to: how the copies asked before.
    // Showing its value, or asking whether anybody has verified it, is another matter.
    /\.employee\??\.f_skatt_status\b(?!\s*===?\s*['"]not_verified)(?!,?\s*$)/,
    /\bisFSkatt(?:Status|Row)\s*\(/,
    // The card's column.
    ...asks('f_?skatt_?status', 'f_skatt'),
    /\bf_?skatt_?status\s*!==?\s*['"]a_skatt['"]/i,
    // A variable or parameter that carries it.
    /\b(?:f_?skatt\w*|status)\s*[!=]==?\s*['"]f_skatt['"]/i,
    // The payslip's own category, read by hand.
    ...asks('avgifter_?category', 'exempt'),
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
    'lib/salary/foreign-social-insurance.ts': 'Which questions the form of the card asks.',
  },
}
