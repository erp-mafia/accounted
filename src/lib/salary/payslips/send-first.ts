/**
 * Whether Skicka lönebesked is an approved run's next step, ahead of the pay.
 * Payslips go out first so an employee can point out a missed sick day or
 * travel compensation while the run can still be unapproved and calculated
 * again (lib/salary/payroll-cycle.ts lists them before the pay). The pay never
 * waits for them: this only decides which of the two the run page offers as
 * its button, with the pay beside it.
 *
 * First until a send has been made, whatever came of it: a payslip that
 * failed or an employee without an address is the rail's exception line and
 * a resend from the menu, never a reason to hold the pay's button back. Not
 * first when the company cannot send email now (the month's free emails are
 * used: the payslips go out as PDFs from the menu) or nobody is on the run.
 */
export function payslipsComeFirst(input: {
  status: string
  deliveries: { sent: number; failed: number; skipped: number } | null | undefined
  canSendEmail: boolean
  employeeCount: number
}): boolean {
  const { status, deliveries, canSendEmail, employeeCount } = input
  const attempted = !!deliveries && deliveries.sent + deliveries.failed + deliveries.skipped > 0
  return status === 'approved' && canSendEmail && employeeCount > 0 && !attempted
}
