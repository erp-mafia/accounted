import { getCompanyEmailService } from '@/lib/email/company-email-service'
import { getSenderForCompany } from '@/lib/email/brand-sender'
import { getCanonicalAppOrigin } from '@/lib/domains/trusted-app-origin'
import { isBankIdEnabled } from '@/lib/auth/bankid-flags'
import {
  generateEmployeeLoginInviteEmailHtml,
  generateEmployeeLoginInviteEmailSubject,
  generateEmployeeLoginInviteEmailText,
} from '@/lib/email/employee-login-invite-templates'
import { mailName } from '@/lib/email/mail-name'
import type { Logger } from '@/lib/logger'

export interface EmployeeLoginInviteMailResult {
  /** The accept link, always produced so the employer can share it directly. */
  inviteUrl: string
  /** False when the service is unconfigured or the provider send failed. */
  emailSent: boolean
}

/** Where an employee accepts an invite: /anstalld/inbjudan/<token>. */
export function employeeLoginInviteUrl(token: string): string {
  return `${getCanonicalAppOrigin()}/anstalld/inbjudan/${token}`
}

/**
 * Send the employee's invite to report absence, or with expensesOnly the
 * invite of a person who is not employed to report expenses. The sender identity follows
 * the company's brand (WL-13); the link always goes to the canonical app
 * host, because the employee belongs to no brand and the home-domain rule
 * would send them there anyway. A send failure never throws: the invite stays
 * valid and the caller returns the link with emailSent: false.
 */
export async function sendEmployeeLoginInviteMail(params: {
  companyId: string
  companyName: string | null | undefined
  email: string
  token: string
  expensesOnly?: boolean
  log: Logger
}): Promise<EmployeeLoginInviteMailResult> {
  const { companyId, companyName, email, token, expensesOnly = false, log } = params
  const inviteUrl = employeeLoginInviteUrl(token)

  const emailService = await getCompanyEmailService(companyId)
  if (!emailService.isConfigured()) {
    log.warn('email service not configured: employee login invite skipped')
    return { inviteUrl, emailSent: false }
  }

  const sender = await getSenderForCompany(companyId)
  const data = {
    companyName: mailName(companyName || (expensesOnly ? 'Din förening' : 'Din arbetsgivare')),
    email,
    inviteUrl,
    appName: sender.brand?.appName,
    bankIdEnabled: isBankIdEnabled(),
    expensesOnly,
  }
  const result = await emailService.sendEmail({
    to: email,
    subject: generateEmployeeLoginInviteEmailSubject(data),
    html: generateEmployeeLoginInviteEmailHtml(data),
    text: generateEmployeeLoginInviteEmailText(data),
    fromName: sender.fromName ?? undefined,
    fromAddress: sender.fromAddress ?? undefined,
    replyTo: sender.replyTo ?? undefined,
  })
  if (!result.success) {
    log.error('employee login invite send failed', new Error(result.error ?? 'unknown'))
    return { inviteUrl, emailSent: false }
  }
  log.info('employee login invite sent', { messageId: result.messageId })
  return { inviteUrl, emailSent: true }
}
