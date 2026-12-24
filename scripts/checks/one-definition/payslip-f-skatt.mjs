export default {
  rule: 'payslip-f-skatt',
  says: 'Whether a payslip is for a payee with F-skatt is read from the payslip as it was calculated, never from the employee card as it is today.',
  home: 'src/lib/salary/declared-avgifter.ts: isFSkattPayslip',
  why: 'The booking, the AGI and the reports asked the employee card, so an approved month moved from FK011 to FK125, and lost its avgifter, when the person was switched to F-skatt afterwards.',
  match: [
    // The card's status asked for one row's pay.
    /\bf_skatt_status\s*[!=]==?\s*'f_skatt'/,
    // The payslip's own columns, read by hand.
    /\bavgifter_category\s*[!=]==?\s*'exempt'/,
  ],
  sanctioned: ['lib/salary/declared-avgifter.ts'],
  allowed: {
    'lib/bolaget/owner-tax/payroll.ts':
      "The K10 löneunderlag also counts cutover opening balances, which have no payslip to read; it still follows today's card.",
    'lib/salary/sports-compensation-year.ts':
      'Asks for pay that owes no avgifter whatever the year adds up to: F-skatt and the age exemption both.',
    'app/(dashboard)/salary/employees/[id]/page.tsx': "The employee page shows the card itself, not a payslip.",
  },
}
