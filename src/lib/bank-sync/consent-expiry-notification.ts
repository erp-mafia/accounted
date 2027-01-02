import { type SupabaseClient } from '@supabase/supabase-js'
import { getEmailService } from '@/lib/email/service'
import {
  generateConsentExpiryEmailHtml,
  generateConsentExpiryEmailText,
  generateConsentExpiryEmailSubject,
} from '@/lib/email/consent-notification-templates'
import { getBranding } from '@/lib/branding/service'
import { sendOutcome } from '@/lib/email/send-outcome'
import { createLogger } from '@/lib/logger'
import { resolveMemberEmail } from '@/lib/notifications/member-email'

const log = createLogger('bank-sync/consent-expiry-notification')

/**
 * Send consent expiry notification email. Shared by the sync cron (consent
 * about to elapse) and the health probe cron (session found dead).
 * Guards with last_expiry_notification_at to avoid spamming (2-day cooldown).
 *
 * Paused by default (product call 2026-07-29, after the probe backlog drain
 * mass-emailed 24 users at once): the settings panel and attention surfaces
 * already flag a dead connection in-app. Set BANK_CONSENT_EXPIRY_EMAILS=true
 * to resume sending; the status transitions below run either way.
 */
export async function sendConsentExpiryNotification(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: SupabaseClient<any>,
  connection: Record<string, unknown>,
  daysLeft: number,
  isExpired: boolean,
  baseUrl: string,
  /** Where the mail's button leads; the bank settings page unless the caller has a deep link (Open Payments: the renew flow of this connection). */
  options: { renewalUrl?: string } = {},
): Promise<void> {
  try {
    if (process.env.BANK_CONSENT_EXPIRY_EMAILS !== 'true') return

    // Check cooldown: skip if notified within last 2 days
    const lastNotified = connection.last_expiry_notification_at as string | null
    if (lastNotified) {
      const hoursSinceNotified = (Date.now() - new Date(lastNotified).getTime()) / (1000 * 60 * 60)
      if (hoursSinceNotified < 48) return
    }

    const emailService = await getEmailService()
    if (!emailService.isConfigured()) return

    // The person who connected the bank, while they are a member who gets the company's mail
    const to = await resolveMemberEmail(supabase, connection.company_id as string, connection.user_id as string)
    if (!to) return

    // Look up company name
    const { data: companySettings } = await supabase
      .from('company_settings')
      .select('company_name')
      .eq('company_id', connection.company_id)
      .single()

    const emailData = {
      bankName: connection.bank_name as string,
      daysUntilExpiry: daysLeft,
      renewalUrl: options.renewalUrl ?? `${baseUrl}/settings/banking`,
      companyName: companySettings?.company_name || '',
      isExpired,
    }

    const result = await emailService.sendEmail({
      to,
      subject: generateConsentExpiryEmailSubject(emailData),
      html: generateConsentExpiryEmailHtml(emailData),
      text: generateConsentExpiryEmailText(emailData),
      replyTo: getBranding().supportEmail,
    })

    // A refused mail did not go out, so it is not recorded as sent: a renewal
    // notice is tried again on the next run (an expired mail goes once, at the
    // status change, as before). One with no clear answer may have arrived, so
    // it is recorded like a sent one and no run sends it again inside the
    // cooldown.
    const outcome = sendOutcome(result)
    if (outcome !== 'sent') {
      log.warn('consent expiry notification not confirmed sent', {
        connectionId: connection.id,
        outcome,
        error: result.error,
      })
    }
    if (outcome === 'refused') return

    // Update last notification timestamp
    await supabase
      .from('bank_connections')
      .update({ last_expiry_notification_at: new Date().toISOString() })
      .eq('id', connection.id as string)
  } catch (error) {
    // Notification failure must not break the cron job: log only.
    console.error('[bank-sync-cron] failed to send consent expiry notification:', error)
  }
}
