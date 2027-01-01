import type { SupabaseClient } from '@supabase/supabase-js'
import type { IdempotencyClaim } from '@/lib/api/idempotency'
import { getEmailService, type EmailService } from '@/lib/email/service'
import { getSenderForCompany, type BrandSender } from '@/lib/email/brand-sender'
import {
  BANK_CONNECT_INVITE_TEMPLATE,
  generateBankConnectInviteEmailHtml,
  generateBankConnectInviteEmailSubject,
  generateBankConnectInviteEmailText,
} from '@/lib/email/bank-connect-invite-templates'
import { claimLinkMail, sendClaimedLinkMail, type LinkMail, type LinkMailOutcome } from '@/lib/email/link-mail-limit'
import { sendOutcome, type SendOutcome } from '@/lib/email/send-outcome'
import { toError } from '@/lib/errors/to-error'
import { mailName } from '@/lib/email/mail-name'
import type { Logger } from '@/lib/logger'

interface BankConnectInviteMail {
  companyId: string
  companyName: string
  requester: string
  bankName: string | null
  email: string
  url: string
  offerPayments: boolean
  log: Logger
}

/**
 * Mail a signatory link (lib/bank-feed/invites.ts) to the firmatecknare, once
 * per sender, company, address and bank in 24 hours and within the caps of
 * ./link-mail-limit.ts. `held`: that mail went out already, or may have.
 * The link stays valid and the caller shows it for copying, whatever comes of
 * the mail. SERVICE client: the limits are read with it.
 */
export async function sendBankConnectInviteMail(
  service: SupabaseClient,
  params: BankConnectInviteMail & {
    /** The person sending the link. */
    userId: string
    /** The bank the link is for and the connection it replaces, when it names them. */
    bic: string | null
    replaceConnectionId: string | null
  },
): Promise<LinkMailOutcome | 'held'> {
  const { userId, bic, replaceConnectionId, ...invite } = params
  const { companyId, log } = invite
  const mail: LinkMail = { kind: 'bank_link_mail', companyId, userId, email: invite.email.trim().toLowerCase(), matter: [bic, replaceConnectionId] }
  let claim: IdempotencyClaim | null
  try {
    claim = await claimLinkMail(service, mail)
  } catch (err) {
    log.error('signatory link mail not sent', toError(err), { template: BANK_CONNECT_INVITE_TEMPLATE })
    return 'refused'
  }
  if (!claim) return 'held'
  return sendClaimedLinkMail(service, { mail, claim, log, deliver: () => deliver(invite) })
}

/** Brand mail (WL-13): the sender identity follows the brand of the company the link concerns, as for the company invite. */
async function deliver(params: BankConnectInviteMail): Promise<SendOutcome> {
  const { companyId, companyName, requester, bankName, email, url, offerPayments, log } = params
  let sender: BrandSender
  let emailService: EmailService
  try {
    ;[sender, emailService] = await Promise.all([getSenderForCompany(companyId), getEmailService()])
  } catch (err) {
    // Before the provider heard of it.
    log.error('signatory link mail not sent', toError(err), { template: BANK_CONNECT_INVITE_TEMPLATE })
    return 'refused'
  }
  if (!emailService.isConfigured()) {
    log.warn('email service not configured: signatory link mail skipped', { template: BANK_CONNECT_INVITE_TEMPLATE })
    return 'refused'
  }
  const data = { companyName: mailName(companyName), requester: mailName(requester), bankName: bankName && mailName(bankName), inviteUrl: url, offerPayments, appName: sender.brand?.appName }
  const result = await emailService.sendEmail({
    to: email,
    subject: generateBankConnectInviteEmailSubject(data),
    html: generateBankConnectInviteEmailHtml(data),
    text: generateBankConnectInviteEmailText(data),
    fromName: sender.fromName ?? undefined,
    fromAddress: sender.fromAddress ?? undefined,
    replyTo: sender.replyTo ?? undefined,
  })
  const outcome = sendOutcome(result)
  // The address is the recipient's, the URL carries the token: neither is logged.
  if (outcome === 'sent') log.info('signatory link mail sent', { template: BANK_CONNECT_INVITE_TEMPLATE, messageId: result.messageId })
  else log.error('signatory link mail send failed', new Error(result.error ?? 'unknown'), { template: BANK_CONNECT_INVITE_TEMPLATE, outcome })
  return outcome
}
