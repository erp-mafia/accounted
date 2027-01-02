import { getCompanyEmailService } from '@/lib/email/company-email-service'
import { getSenderForCompany } from '@/lib/email/brand-sender'
import { getCanonicalAppOrigin } from '@/lib/domains/trusted-app-origin'
import {
  generateEmployeeExpenseDecisionEmailHtml,
  generateEmployeeExpenseDecisionEmailSubject,
  generateEmployeeExpenseDecisionEmailText,
} from '@/lib/email/employee-expense-decision-templates'
import { mailName } from '@/lib/email/mail-name'
import { unlinkable } from '@/lib/email/send-agent-summary'
import { EMPLOYEE_HOME_PATH } from '@/lib/company/no-company-routes'
import type { Logger } from '@/lib/logger'

/**
 * Tell an employee that the employer has decided an expense they reported:
 * one mail, to the address of their own login, when the decision is made.
 * The sender identity follows the company's brand (WL-13); the link goes to
 * the employee's own page on the canonical app host, like the invite's. A
 * send that fails, or a service that is not configured, never throws and
 * never touches the decision: it is logged, and the employee sees the
 * decision on their page all the same.
 */
export async function sendEmployeeExpenseDecisionMail(params: {
  companyId: string
  to: string
  companyName: string
  decision: 'approved' | 'rejected' | 'company_card'
  what: string | null
  amount: number | null
  note: string | null
  log: Logger
}): Promise<{ emailSent: boolean }> {
  const { companyId, to, companyName, what, log, ...decision } = params
  try {
    const emailService = await getCompanyEmailService(companyId)
    if (!emailService.isConfigured()) {
      log.warn('email service not configured: expense decision mail skipped')
      return { emailSent: false }
    }
    const sender = await getSenderForCompany(companyId)
    const data = {
      ...decision,
      companyName: mailName(companyName),
      // The employee's words or the seller on the receipt: no name, so kept whole.
      what: what && unlinkable(what),
      pageUrl: `${getCanonicalAppOrigin()}${EMPLOYEE_HOME_PATH}`,
      appName: sender.brand?.appName,
    }
    const result = await emailService.sendEmail({
      to,
      subject: generateEmployeeExpenseDecisionEmailSubject(data),
      html: generateEmployeeExpenseDecisionEmailHtml(data),
      text: generateEmployeeExpenseDecisionEmailText(data),
      fromName: sender.fromName ?? undefined,
      fromAddress: sender.fromAddress ?? undefined,
      replyTo: sender.replyTo ?? undefined,
    })
    if (!result.success) {
      log.error('expense decision mail send failed', new Error(result.error ?? 'unknown'))
      return { emailSent: false }
    }
    log.info('expense decision mail sent', { messageId: result.messageId })
    return { emailSent: true }
  } catch (err) {
    log.error('expense decision mail could not be sent', err as Error)
    return { emailSent: false }
  }
}
