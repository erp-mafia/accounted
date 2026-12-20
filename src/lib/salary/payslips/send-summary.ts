/**
 * The one toast after "Skicka lönebesked" on the salary run page, read from
 * the send route's answer (POST /api/salary/runs/{id}/payslips/send): how
 * many were sent and skipped, and one "<name>: <reason>" per payslip that
 * could not be sent (lib/salary/payslips/send.ts counts each of those as
 * failed). Client-safe.
 *
 * One toast, because the toaster shows one at a time (use-toast TOAST_LIMIT):
 * a toast per failure used to evict the summary, so only the last failure
 * was left on screen. The reasons now go under the counts.
 *
 * Titled as sent only when at least one payslip went out: nothing sent,
 * whether every send failed or nobody on the run had an address, is titled
 * as not sent, and a send where some failed as sent with errors. An email the
 * provider gave no clear answer to may have arrived, so it is never counted
 * or titled as a failure: that would invite a second send.
 */
export interface PayslipSendAnswer {
  sent: number
  skipped: number
  /** How many of `errors` may have arrived all the same (send.ts). */
  unconfirmed?: number
  errors?: readonly string[]
}

export interface PayslipSendSummary {
  title:
    | 'toast_payslips_sent'
    | 'toast_payslips_sent_with_errors'
    | 'toast_payslips_send_failed'
    | 'toast_payslips_send_unclear'
  detail: 'toast_payslips_sent_detail' | 'toast_payslips_sent_detail_failed' | 'toast_payslips_sent_detail_unclear'
  values: { sent: number; skipped: number; failed: number; unconfirmed?: number }
  /** The failures' reasons, shown under the detail. */
  reasons: readonly string[]
  destructive: boolean
}

export function payslipSendSummary(answer: PayslipSendAnswer): PayslipSendSummary {
  const reasons = answer.errors ?? []
  const unconfirmed = answer.unconfirmed ?? 0
  const failed = reasons.length - unconfirmed
  if (unconfirmed > 0) {
    return {
      title: 'toast_payslips_send_unclear',
      detail: 'toast_payslips_sent_detail_unclear',
      values: { sent: answer.sent, skipped: answer.skipped, failed, unconfirmed },
      reasons,
      destructive: true,
    }
  }
  const noneSent = answer.sent === 0
  return {
    title: noneSent ? 'toast_payslips_send_failed' : failed > 0 ? 'toast_payslips_sent_with_errors' : 'toast_payslips_sent',
    detail: failed > 0 ? 'toast_payslips_sent_detail_failed' : 'toast_payslips_sent_detail',
    values: { sent: answer.sent, skipped: answer.skipped, failed },
    reasons,
    destructive: noneSent || failed > 0,
  }
}
