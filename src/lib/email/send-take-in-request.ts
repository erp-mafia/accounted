import type { SupabaseClient } from '@supabase/supabase-js'
import { getBaseUrlForCompany, getSenderForCompany } from '@/lib/email/brand-sender'
import { getCompanyEmailService } from '@/lib/email/company-email-service'
import {
  TAKE_IN_REQUEST_TEMPLATE,
  generateTakeInRequestEmailHtml,
  generateTakeInRequestEmailSubject,
  generateTakeInRequestEmailText,
} from '@/lib/email/take-in-request-templates'
import { mailName } from '@/lib/email/mail-name'
import type { Logger } from '@/lib/logger'
import { resolveMemberEmails } from '@/lib/notifications/member-email'

/**
 * Mail the company's owners that a byrå asks to take the company in
 * (lib/clients/take-in.ts). Sender and link follow the company's own brand
 * (WL-13): before the move that is where the owner opens it. A failed send
 * never throws: the ask stands, and the owner sees it in the app all the same.
 * SERVICE client: the owners' addresses are not readable through RLS.
 */
export async function sendTakeInRequestMail(
  service: SupabaseClient,
  params: { companyId: string; companyName: string; byraName: string; requesterId: string; log: Logger },
): Promise<{ emailSent: boolean }> {
  const { companyId, companyName, byraName, requesterId, log } = params

  const { data: owners, error: ownersError } = await service
    .from('company_members')
    .select('user_id')
    .eq('company_id', companyId)
    .eq('role', 'owner')
  if (ownersError) {
    log.warn('take-in mail: owners read failed', { template: TAKE_IN_REQUEST_TEMPLATE, error: ownersError.message })
    return { emailSent: false }
  }
  const ownerIds = ((owners ?? []) as Array<{ user_id: string }>).map((o) => o.user_id).filter((id) => id !== requesterId)
  const recipients = [...(await resolveMemberEmails(service, companyId, ownerIds)).values()]
  if (recipients.length === 0) return { emailSent: false }

  const { data: profile } = await service.from('profiles').select('full_name, email').eq('id', requesterId).maybeSingle()
  const p = profile as { full_name: string | null; email: string | null } | null
  const requester = p?.full_name?.trim() || p?.email?.trim() || byraName

  const emailService = await getCompanyEmailService(companyId)
  if (!emailService.isConfigured()) {
    log.warn('email service not configured: take-in mail skipped', { template: TAKE_IN_REQUEST_TEMPLATE })
    return { emailSent: false }
  }
  const [sender, baseUrl] = await Promise.all([getSenderForCompany(companyId), getBaseUrlForCompany(companyId)])
  const data = { companyName: mailName(companyName), byraName: mailName(byraName), requester: mailName(requester), answerUrl: `${baseUrl}/settings/members`, appName: sender.brand?.appName }

  let sent = false
  for (const to of recipients) {
    const result = await emailService.sendEmail({
      to,
      subject: generateTakeInRequestEmailSubject(data),
      html: generateTakeInRequestEmailHtml(data),
      text: generateTakeInRequestEmailText(data),
      fromName: sender.fromName ?? undefined,
      fromAddress: sender.fromAddress ?? undefined,
      replyTo: sender.replyTo ?? undefined,
    })
    if (result.success) {
      sent = true
      log.info('take-in mail sent', { template: TAKE_IN_REQUEST_TEMPLATE, messageId: result.messageId })
    } else {
      log.error('take-in mail send failed', new Error(result.error ?? 'unknown'), { template: TAKE_IN_REQUEST_TEMPLATE })
    }
  }
  return { emailSent: sent }
}
