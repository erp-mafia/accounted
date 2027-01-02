/**
 * The mails of a client connect link. Brand mail (WL-13): the sender identity
 * and the link's domain follow the brand of the company the link concerns. A
 * send failure never throws: the link stays valid, and the byrå can copy it.
 * The recipient's address and the URL (which carries the token) are never
 * logged.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { getBaseUrlForCompany, getSenderForCompany } from '@/lib/email/brand-sender'
import {
  CLIENT_LINK_DONE_TEMPLATE,
  CLIENT_LINK_INVITE_TEMPLATE,
  CLIENT_LINK_REMINDER_TEMPLATE,
  generateClientLinkDoneEmailHtml,
  generateClientLinkDoneEmailSubject,
  generateClientLinkDoneEmailText,
  generateClientLinkInviteEmailHtml,
  generateClientLinkInviteEmailSubject,
  generateClientLinkInviteEmailText,
  generateClientLinkReminderEmailHtml,
  generateClientLinkReminderEmailSubject,
  generateClientLinkReminderEmailText,
} from '@/lib/email/client-connect-link-templates'
import { mailName } from '@/lib/email/mail-name'
import { getEmailService } from '@/lib/email/service'
import type { Logger } from '@/lib/logger'
import { resolveMemberEmail } from '@/lib/notifications/member-email'
import { formatDateLong } from '@/lib/utils'
import { CLIENTS_KYC_PARAM } from '../kyc-fields'
import type { ClientLinkRow } from './links'
import type { ClientLinkStep } from './steps'

interface MailParts {
  subject: string
  html: string
  text: string
}

async function send(companyId: string, to: string, parts: MailParts, template: string, log: Logger): Promise<boolean> {
  const emailService = await getEmailService()
  if (!emailService.isConfigured()) {
    log.warn('email service not configured: client link mail skipped', { template })
    return false
  }
  const sender = await getSenderForCompany(companyId)
  const result = await emailService.sendEmail({
    to,
    ...parts,
    fromName: sender.fromName ?? undefined,
    fromAddress: sender.fromAddress ?? undefined,
    replyTo: sender.replyTo ?? undefined,
  })
  if (result.success) {
    log.info('client link mail sent', { template, messageId: result.messageId })
    return true
  }
  log.error('client link mail send failed', new Error(result.error ?? 'unknown'), { template })
  return false
}

async function appNameFor(companyId: string): Promise<string | undefined> {
  return (await getSenderForCompany(companyId)).brand?.appName
}

export async function sendClientLinkInviteMail(params: {
  companyId: string
  companyName: string
  requester: string
  steps: readonly ClientLinkStep[]
  email: string
  url: string
  note: string | null
  expiresAt: string
  log: Logger
}): Promise<boolean> {
  const data = {
    companyName: mailName(params.companyName),
    requester: mailName(params.requester),
    steps: params.steps,
    url: params.url,
    note: params.note,
    expiresOn: formatDateLong(params.expiresAt),
    appName: await appNameFor(params.companyId),
  }
  return send(
    params.companyId,
    params.email,
    { subject: generateClientLinkInviteEmailSubject(data), html: generateClientLinkInviteEmailHtml(data), text: generateClientLinkInviteEmailText(data) },
    CLIENT_LINK_INVITE_TEMPLATE,
    params.log,
  )
}

export async function sendClientLinkReminderMail(params: {
  companyId: string
  companyName: string
  requester: string
  remaining: readonly ClientLinkStep[]
  email: string
  url: string
  expiresAt: string
  log: Logger
}): Promise<boolean> {
  const data = {
    companyName: mailName(params.companyName),
    requester: mailName(params.requester),
    remaining: params.remaining,
    url: params.url,
    expiresOn: formatDateLong(params.expiresAt),
    appName: await appNameFor(params.companyId),
  }
  return send(
    params.companyId,
    params.email,
    { subject: generateClientLinkReminderEmailSubject(data), html: generateClientLinkReminderEmailHtml(data), text: generateClientLinkReminderEmailText(data) },
    CLIENT_LINK_REMINDER_TEMPLATE,
    params.log,
  )
}

/** Tell the sender that the person connected what the link asked for, while the sender is a member of the client who gets its mail (resolveMemberEmail). */
export async function sendClientLinkDoneMail(
  service: SupabaseClient,
  params: {
    link: Pick<ClientLinkRow, 'company_id' | 'created_by'>
    companyName: string
    /** Who did it on the link, and whether the register lists them as signing for the company; null when nobody identified. */
    person: { name: string; signatory: boolean } | null
    doneSteps: readonly ClientLinkStep[]
    skatteverketWaiting: boolean
    /** The byrå's own kundkännedom assessment is left: the mail opens it. */
    assessmentLeft: boolean
    log: Logger
  },
): Promise<boolean> {
  const to = await resolveMemberEmail(service, params.link.company_id, params.link.created_by)
  if (!to) return false
  const mail = {
    companyName: mailName(params.companyName),
    person: params.person,
    steps: params.doneSteps,
    skatteverketWaiting: params.skatteverketWaiting,
    assessmentLeft: params.assessmentLeft,
    clientsUrl: `${(await getBaseUrlForCompany(params.link.company_id)).replace(/\/+$/, '')}/clients${params.assessmentLeft ? `?${CLIENTS_KYC_PARAM}=${params.link.company_id}` : ''}`,
    appName: await appNameFor(params.link.company_id),
  }
  return send(
    params.link.company_id,
    to,
    { subject: generateClientLinkDoneEmailSubject(mail), html: generateClientLinkDoneEmailHtml(mail), text: generateClientLinkDoneEmailText(mail) },
    CLIENT_LINK_DONE_TEMPLATE,
    params.log,
  )
}
