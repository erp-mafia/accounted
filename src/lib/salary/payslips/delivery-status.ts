/**
 * The statuses of a salary_payslip_deliveries row that say the payslip went
 * out to the employee, by email or to a digital mailbox. Read by the run
 * page's Lönebesked step and the payroll cycle. The mail provider's report
 * moves a sent row on (lib/email/delivery-reports.ts): delivered, or
 * complained, an email that arrived and was marked as spam. One that bounced
 * is not here: the employee never got it.
 */
export const PAYSLIP_SENT_STATUSES = ['sent', 'delivered', 'complained'] as const

/**
 * The statuses with which the employer has given the payslip out, whether or
 * not its email arrived: what the employee's own page lists. A payslip whose
 * email bounced is there to read all the same.
 */
export const PAYSLIP_GIVEN_OUT_STATUSES = [...PAYSLIP_SENT_STATUSES, 'bounced'] as const

/**
 * The error_message of a row whose email the mail provider gave no clear
 * answer to. The table's status has no word for it, so the row is failed and
 * this text is what tells it from a refusal, for the reader as for
 * isUnconfirmedPayslipDelivery. Rows already written are recognised by it:
 * a new wording must keep matching this one.
 */
export const PAYSLIP_SEND_UNCONFIRMED =
  'E-postleverantören gav inget säkert svar, så lönebeskedet kan ha kommit fram. Fråga den anställde innan du skickar igen.'

/** Whether the employee may hold the payslip although the row is no sent one. */
export function isUnconfirmedPayslipDelivery(row: { status: string; error_message?: string | null }): boolean {
  return row.status === 'failed' && row.error_message === PAYSLIP_SEND_UNCONFIRMED
}

/** How many payslips of an approved send_payslips proposal may have arrived; 0 for any other operation. */
export function unconfirmedPayslipsOf(operationType: string, data: unknown): number {
  const count = operationType === 'send_payslips' ? (data as { unconfirmed?: unknown } | null | undefined)?.unconfirmed : 0
  return typeof count === 'number' && count > 0 ? count : 0
}

export function isPayslipSentStatus(status: string): boolean {
  return (PAYSLIP_SENT_STATUSES as readonly string[]).includes(status)
}
