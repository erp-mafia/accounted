import { mailName } from '@/lib/email/mail-name'
import { unlinkable } from '@/lib/email/send-agent-summary'
import { getEmailService } from '@/lib/email/service'
import { resolveSigningMailIdentity } from '@/lib/email/signing-mail-sender'
import {
  SIGNING_COMPLETED_TEMPLATE,
  generateSigningCompletedEmailHtml,
  generateSigningCompletedEmailSubject,
  generateSigningCompletedEmailText,
  type SigningCompletedSigner,
} from '@/lib/email/signing-completed-templates'
import type { Logger } from '@/lib/logger'

/**
 * Mail the signed copy of a completed signing request (lib/signing/seal.ts)
 * to each address, one mail per recipient so no one sees the others'
 * addresses. The same sender as the request mail (./signing-mail-sender.ts).
 * A send failure never throws: the copy is in the archive, and a signer
 * with the link can still fetch it there.
 */
export async function sendSigningCompletedMail(params: {
  companyId: string
  companyName: string
  title: string
  completedAt: string
  signers: SigningCompletedSigner[]
  /** Pages in the original document. */
  pageCount?: number | null
  verifyUrl: string
  recipients: string[]
  /**
   * The address of the person who sent it. Used when the mail leaves from the
   * company's own domain, whose sender address need not have a mailbox.
   */
  replyTo?: string | null
  pdf: { filename: string; bytes: Uint8Array }
  log: Logger
}): Promise<{ sent: number }> {
  const { companyId, log } = params
  if (params.recipients.length === 0) return { sent: 0 }
  const emailService = await getEmailService()
  if (!emailService.isConfigured()) {
    log.warn('email service not configured: signed copy mail skipped', { template: SIGNING_COMPLETED_TEMPLATE })
    return { sent: 0 }
  }
  const sender = await resolveSigningMailIdentity(companyId, params.companyName)
  // The own domain only with someone to reply to: its address need not have a
  // mailbox, so without one the mail goes as it does for a company without it.
  const from = params.replyTo ? sender.from : null
  const data = {
    companyName: mailName(params.companyName),
    // A title and a role are no names: they keep their length and their dates.
    title: unlinkable(params.title),
    completedAt: params.completedAt,
    signers: params.signers.map((s) => ({ ...s, role: s.role && unlinkable(s.role) })),
    pageCount: params.pageCount ?? null,
    verifyUrl: params.verifyUrl,
    logo: sender.logo,
    platformName: sender.platformName,
  }
  const subject = generateSigningCompletedEmailSubject(data)
  const html = generateSigningCompletedEmailHtml(data)
  const text = generateSigningCompletedEmailText(data)
  const content = Buffer.from(params.pdf.bytes)
  let sent = 0
  for (const to of params.recipients) {
    const result = await emailService.sendEmail({
      to,
      subject,
      html,
      text,
      from: from ?? undefined,
      fromName: sender.fromName ?? undefined,
      fromAddress: sender.fromAddress ?? undefined,
      replyTo: (from ? params.replyTo : sender.replyTo) ?? undefined,
      attachments: [{ filename: params.pdf.filename, content, contentType: 'application/pdf' }],
    })
    // The address is the recipient's: never logged.
    if (result.success) sent++
    else log.error('signed copy mail send failed', new Error(result.error ?? 'unknown'), { template: SIGNING_COMPLETED_TEMPLATE })
  }
  log.info('signed copy mailed', { template: SIGNING_COMPLETED_TEMPLATE, sent, recipients: params.recipients.length })
  return { sent }
}
