import type { SupabaseClient } from '@supabase/supabase-js'
import { getBaseUrlForCompany, getSenderForCompany } from '@/lib/email/brand-sender'
import {
  BYRA_PAY_REQUEST_TEMPLATE,
  generateByraPayRequestEmailHtml,
  generateByraPayRequestEmailSubject,
  generateByraPayRequestEmailText,
} from '@/lib/email/byra-pay-request-templates'
import { mailName } from '@/lib/email/mail-name'
import { getEmailService } from '@/lib/email/service'
import type { Logger } from '@/lib/logger'
import { formatDateLong } from '@/lib/utils'

/**
 * Mail a client company's own owners and admins that their byrå asks the
 * company to start its own subscription (lib/byra-billing/actions.ts). Sender
 * and link follow the company's brand (WL-13). A failed send never throws: it
 * answers emailSent false, and the caller takes the ask back so the byrå can
 * send it again. SERVICE client: the company's name and the requester's
 * profile are read for the byrå.
 */
export async function sendByraPayRequestMail(
  service: SupabaseClient,
  params: {
    companyId: string
    byraName: string
    requesterId: string
    recipients: readonly string[]
    /** While the byrå's test runs: its end. */
    testEndsAt: string | null
    /** The earliest first charge when the company starts before that end (deferredFirstCharge). */
    chargeFrom: string | null
    reminder: boolean
    log: Logger
  },
): Promise<{ emailSent: boolean }> {
  const { companyId, byraName, requesterId, recipients, testEndsAt, chargeFrom, reminder, log } = params
  if (recipients.length === 0) return { emailSent: false }

  const emailService = await getEmailService()
  if (!emailService.isConfigured()) {
    log.warn('email service not configured: byrå pay request mail skipped', { template: BYRA_PAY_REQUEST_TEMPLATE })
    return { emailSent: false }
  }

  const [settings, company, profile, sender, baseUrl] = await Promise.all([
    service.from('company_settings').select('company_name').eq('company_id', companyId).maybeSingle(),
    service.from('companies').select('name').eq('id', companyId).maybeSingle(),
    service.from('profiles').select('full_name, email').eq('id', requesterId).maybeSingle(),
    getSenderForCompany(companyId),
    getBaseUrlForCompany(companyId),
  ])
  const companyName =
    (settings.data as { company_name: string | null } | null)?.company_name?.trim() ||
    (company.data as { name: string | null } | null)?.name?.trim() ||
    ''
  const p = profile.data as { full_name: string | null; email: string | null } | null
  const requester = p?.full_name?.trim() || p?.email?.trim() || byraName

  const data = {
    companyName: mailName(companyName),
    byraName: mailName(byraName),
    requester: mailName(requester),
    testEndLabel: testEndsAt ? formatDateLong(testEndsAt) : null,
    firstChargeLabel: testEndsAt && chargeFrom ? formatDateLong(chargeFrom) : null,
    billingUrl: `${baseUrl}/settings/billing`,
    reminder,
    appName: sender.brand?.appName,
  }

  let sent = false
  for (const to of recipients) {
    const result = await emailService.sendEmail({
      to,
      subject: generateByraPayRequestEmailSubject(data),
      html: generateByraPayRequestEmailHtml(data),
      text: generateByraPayRequestEmailText(data),
      fromName: sender.fromName ?? undefined,
      fromAddress: sender.fromAddress ?? undefined,
      replyTo: sender.replyTo ?? undefined,
    })
    if (result.success) {
      sent = true
      log.info('byrå pay request mail sent', { template: BYRA_PAY_REQUEST_TEMPLATE, messageId: result.messageId })
    } else {
      log.error('byrå pay request mail send failed', new Error(result.error ?? 'unknown'), { template: BYRA_PAY_REQUEST_TEMPLATE })
    }
  }
  return { emailSent: sent }
}
