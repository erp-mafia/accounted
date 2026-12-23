import { getCompanyEmailService } from '@/lib/email/company-email-service'
import { getBaseUrlForCompany, getSenderForCompany } from '@/lib/email/brand-sender'
import {
  generateEmployeeReportsWaitingEmailHtml,
  generateEmployeeReportsWaitingEmailSubject,
  generateEmployeeReportsWaitingEmailText,
  type EmployeeReportsWaiting,
} from '@/lib/email/employee-reports-waiting-templates'
import type { Logger } from '@/lib/logger'

/**
 * Tell a company's owners and admins that employees have sent in something
 * new for approval: one mail to each address, from the company's brand, with
 * links on that brand's app address. A notice, so it never counts against a
 * company's mail allowance. The idempotency key (company, day, address)
 * keeps a job that runs twice the same morning from mailing twice. Never
 * throws: what could not be sent is counted and logged, and the reports wait
 * on their pages all the same.
 */
export async function sendEmployeeReportsWaitingMail(params: {
  companyId: string
  companyName: string
  recipients: readonly string[]
  waiting: EmployeeReportsWaiting
  newCount: number
  /** The Stockholm day the mail belongs to (YYYY-MM-DD). */
  day: string
  log: Pick<Logger, 'info' | 'warn' | 'error'>
}): Promise<{ sent: number; failed: number }> {
  const { companyId, companyName, recipients, waiting, newCount, day, log } = params
  const outcome = { sent: 0, failed: 0 }
  if (recipients.length === 0) return outcome
  try {
    const emailService = await getCompanyEmailService(companyId)
    if (!emailService.isConfigured()) {
      log.warn('email service not configured: employee reports mail skipped', { company_id: companyId })
      return outcome
    }
    const [sender, baseUrl] = await Promise.all([getSenderForCompany(companyId), getBaseUrlForCompany(companyId)])
    const data = { companyName, waiting, newCount, baseUrl: baseUrl.replace(/\/+$/, ''), appName: sender.brand?.appName }
    const subject = generateEmployeeReportsWaitingEmailSubject(data)
    const html = generateEmployeeReportsWaitingEmailHtml(data)
    const text = generateEmployeeReportsWaitingEmailText(data)
    for (const to of recipients) {
      const result = await emailService.sendEmail({
        to,
        subject,
        html,
        text,
        fromName: sender.fromName ?? undefined,
        fromAddress: sender.fromAddress ?? undefined,
        replyTo: sender.replyTo ?? undefined,
        idempotencyKey: `employee-reports-waiting:${companyId}:${day}:${to}`,
      })
      if (result.success) outcome.sent += 1
      else {
        outcome.failed += 1
        log.error('employee reports mail send failed', new Error(result.error ?? 'unknown'), { company_id: companyId })
      }
    }
    return outcome
  } catch (err) {
    log.error('employee reports mail could not be sent', err as Error, { company_id: companyId })
    return { sent: outcome.sent, failed: recipients.length - outcome.sent }
  }
}
