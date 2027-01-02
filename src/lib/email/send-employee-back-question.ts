import { getCompanyEmailService } from '@/lib/email/company-email-service'
import { getSenderForCompany } from '@/lib/email/brand-sender'
import { getCanonicalAppOrigin } from '@/lib/domains/trusted-app-origin'
import {
  generateEmployeeBackQuestionEmailHtml,
  generateEmployeeBackQuestionEmailSubject,
  generateEmployeeBackQuestionEmailText,
} from '@/lib/email/employee-back-question-templates'
import { mailName } from '@/lib/email/mail-name'
import { EMPLOYEE_HOME_PATH } from '@/lib/company/no-company-routes'
import type { Logger } from '@/lib/logger'

/**
 * Ask an employee by mail whether they are back, the working day after
 * their sick or vab report ended: one mail to the address of the login the
 * report was made through, from the company's brand, linking to their own
 * page on the canonical app host. The idempotency key (the report, the day)
 * keeps a job that runs twice the same morning from asking twice. A notice,
 * so it never counts against a company's mail allowance. Never throws.
 */
export async function sendEmployeeBackQuestionMail(params: {
  companyId: string
  companyName: string
  to: string
  /** The report that ended. */
  requestId: string
  lastDay: string
  /** The Stockholm day the mail belongs to (YYYY-MM-DD). */
  day: string
  log: Pick<Logger, 'info' | 'warn' | 'error'>
}): Promise<{ emailSent: boolean }> {
  const { companyId, companyName, to, requestId, lastDay, day, log } = params
  try {
    const emailService = await getCompanyEmailService(companyId)
    if (!emailService.isConfigured()) {
      log.warn('email service not configured: back question mail skipped', { company_id: companyId })
      return { emailSent: false }
    }
    const sender = await getSenderForCompany(companyId)
    const data = { companyName: mailName(companyName), lastDay, pageUrl: `${getCanonicalAppOrigin()}${EMPLOYEE_HOME_PATH}`, appName: sender.brand?.appName }
    const result = await emailService.sendEmail({
      to,
      subject: generateEmployeeBackQuestionEmailSubject(),
      html: generateEmployeeBackQuestionEmailHtml(data),
      text: generateEmployeeBackQuestionEmailText(data),
      fromName: sender.fromName ?? undefined,
      fromAddress: sender.fromAddress ?? undefined,
      replyTo: sender.replyTo ?? undefined,
      idempotencyKey: `employee-back-question:${requestId}:${day}`,
    })
    if (!result.success) {
      log.error('back question mail send failed', new Error(result.error ?? 'unknown'), { company_id: companyId })
      return { emailSent: false }
    }
    return { emailSent: true }
  } catch (err) {
    log.error('back question mail could not be sent', err as Error, { company_id: companyId })
    return { emailSent: false }
  }
}
