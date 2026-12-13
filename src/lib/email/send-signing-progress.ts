import { getEmailService } from '@/lib/email/service'
import { resolveSigningMailIdentity } from '@/lib/email/signing-mail-sender'
import {
  SIGNING_SIGNER_DECLINED_TEMPLATE,
  SIGNING_SIGNER_SIGNED_TEMPLATE,
  generateSignerDeclinedEmailHtml,
  generateSignerDeclinedEmailSubject,
  generateSignerDeclinedEmailText,
  generateSignerSignedEmailHtml,
  generateSignerSignedEmailSubject,
  generateSignerSignedEmailText,
  type SigningProgressEmailData,
} from '@/lib/email/signing-progress-templates'
import type { Logger } from '@/lib/logger'

/**
 * Tell the person who sent a document for signing that a signer signed (with
 * others still to sign) or declined. The platform's own notice to a member:
 * it never leaves from the company's own sending domain, unlike the mails the
 * signers get (./signing-mail-sender.ts). A send failure never throws: the
 * request's state is in the app either way.
 */
export async function sendSigningProgressMail(params: {
  kind: 'signed' | 'declined'
  companyId: string
  to: string
  data: Omit<SigningProgressEmailData, 'logo' | 'platformName'>
  log: Logger
}): Promise<{ emailSent: boolean }> {
  const { kind, companyId, log } = params
  const template = kind === 'signed' ? SIGNING_SIGNER_SIGNED_TEMPLATE : SIGNING_SIGNER_DECLINED_TEMPLATE
  const emailService = await getEmailService()
  if (!emailService.isConfigured()) {
    log.warn('email service not configured: signing progress mail skipped', { template })
    return { emailSent: false }
  }
  const sender = await resolveSigningMailIdentity(companyId, params.data.companyName)
  const data: SigningProgressEmailData = { ...params.data, logo: sender.logo, platformName: sender.platformName }
  const result = await emailService.sendEmail({
    to: params.to,
    subject: kind === 'signed' ? generateSignerSignedEmailSubject(data) : generateSignerDeclinedEmailSubject(data),
    html: kind === 'signed' ? generateSignerSignedEmailHtml(data) : generateSignerDeclinedEmailHtml(data),
    text: kind === 'signed' ? generateSignerSignedEmailText(data) : generateSignerDeclinedEmailText(data),
    fromName: sender.fromName ?? undefined,
    fromAddress: sender.fromAddress ?? undefined,
    replyTo: sender.replyTo ?? undefined,
  })
  // The address is the sender's own: never logged.
  if (result.success) {
    log.info('signing progress mail sent', { template, messageId: result.messageId })
    return { emailSent: true }
  }
  log.error('signing progress mail send failed', new Error(result.error ?? 'unknown'), { template })
  return { emailSent: false }
}
