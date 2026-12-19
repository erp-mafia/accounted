/**
 * The statuses of a salary_payslip_deliveries row that say the payslip went
 * out to the employee, by email or to a digital mailbox. Read by the run
 * page's Lönebesked step, the payroll cycle and the employee's own page.
 */
export const PAYSLIP_SENT_STATUSES = ['sent', 'delivered'] as const

export function isPayslipSentStatus(status: string): boolean {
  return (PAYSLIP_SENT_STATUSES as readonly string[]).includes(status)
}
