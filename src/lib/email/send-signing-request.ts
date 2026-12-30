import { mailName } from '@/lib/email/mail-name'
import { unlinkable } from '@/lib/email/send-agent-summary'
import { getEmailService } from '@/lib/email/service'
import { resolveSigningMailIdentity } from '@/lib/email/signing-mail-sender'
import {
  SIGNING_REQUEST_TEMPLATE,
  generateSigningRequestEmailHtml,
  generateSigningRequestEmailSubject,
  generateSigningRequestEmailText,
} from '@/lib/email/signing-request-templates'
import type { Logger } from '@/lib/logger'

/**
 * Mail a signer their link to a signing request (lib/signing/requests.ts).
 * The sender reads "<company> via <platform>", the company's brand (WL-13)
 * when its team has one, or the company's own verified sending domain when it
 * has set one up (./signing-mail-sender.ts). A send failure
 * never throws: the link stays valid and the sender can copy it instead,
 * with emailSent false.
 */
export async function sendSigningRequestMail(params: {
  companyId: string
  companyName: string
  requester: string
  title: string
  email: string
  url: string
  expiresAt: string
  message: string | null
  reminder?: boolean
  /** Pages in the document, when the caller already holds its bytes. */
  pageCount?: number | null
  /** How many are asked to sign. */
  signerCount?: number | null
  /** The address of the person who sent it: a signer's reply goes there (a brand's own reply-to wins, unless the mail leaves from the company's own domain). */
  replyTo?: string | null
  log: Logger
}): Promise<{ emailSent: boolean }> {
  const { companyId, email, url, log } = params
  const emailService = await getEmailService()
  if (!emailService.isConfigured()) {
    log.warn('email service not configured: signing request mail skipped', { template: SIGNING_REQUEST_TEMPLATE })
    return { emailSent: false }
  }
  const sender = await resolveSigningMailIdentity(companyId, params.companyName)
  // The own domain only with someone to reply to: its address need not have a
  // mailbox, so without one the mail goes as it does for a company without it.
  const from = params.replyTo ? sender.from : null
  const data = {
    companyName: mailName(params.companyName),
    requester: mailName(params.requester),
    // Not a name: a title keeps its length and its dates.
    title: unlinkable(params.title),
    signingUrl: url,
    expiresAt: params.expiresAt,
    message: params.message,
    reminder: params.reminder ?? false,
    pageCount: params.pageCount ?? null,
    signerCount: params.signerCount ?? null,
    logo: sender.logo,
    platformName: sender.platformName,
  }
  const result = await emailService.sendEmail({
    to: email,
    subject: generateSigningRequestEmailSubject(data),
    html: generateSigningRequestEmailHtml(data),
    text: generateSigningRequestEmailText(data),
    from: from ?? undefined,
    fromName: sender.fromName ?? undefined,
    fromAddress: sender.fromAddress ?? undefined,
    replyTo: (from ? null : sender.replyTo) ?? params.replyTo ?? undefined,
  })
  if (result.success) {
    // The address is the recipient's, the URL carries the token: neither is logged.
    log.info('signing request mail sent', { template: SIGNING_REQUEST_TEMPLATE, messageId: result.messageId })
    return { emailSent: true }
  }
  log.error('signing request mail send failed', new Error(result.error ?? 'unknown'), { template: SIGNING_REQUEST_TEMPLATE })
  return { emailSent: false }
}
