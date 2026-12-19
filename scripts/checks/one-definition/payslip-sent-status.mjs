export default {
  rule: 'payslip-sent-status',
  says: 'Whether a payslip delivery went out to the employee is read through isPayslipSentStatus, or PAYSLIP_SENT_STATUSES in a query.',
  home: 'src/lib/salary/payslips/delivery-status.ts: isPayslipSentStatus',
  why: "The run page, the payroll cycle and the employee's own page each say which payslips were sent: a copy that misses a status shows a sent payslip as not sent, or hides it from the employee.",
  match: [
    // The two statuses asked for by hand, one after the other.
    /===\s*'sent'\s*\|\|\s*[\w?.]+\s*===\s*'delivered'/,
  ],
  sanctioned: ['lib/salary/payslips/delivery-status.ts'],
  allowed: {},
}
