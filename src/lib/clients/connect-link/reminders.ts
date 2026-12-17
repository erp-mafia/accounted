/**
 * The hourly pass over the open client connect links:
 *   - a link whose steps are all done is finished and its sender told, also
 *     when nobody had the page open at that moment (the Kivra activation
 *     lands by webhook, the Skatteverket register by its own sync, or the
 *     client connected in the app);
 *   - a mailed link that waits gets a calm reminder CLIENT_LINK_REMINDER_DAYS
 *     after it was sent, naming what is left. Each reminder carries a token
 *     of its own for the same link (reminder_token_hashes), so the earlier
 *     mails' links keep working.
 *
 * Run by GET /api/clients/connect-link/reminders/cron.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { getBaseUrlForCompany } from '@/lib/email/brand-sender'
import type { Logger } from '@/lib/logger'
import { describeClientLink, listOpenLinks, senderReachesClient, type ClientLinkRow } from './links'
import { sendClientLinkReminderMail } from './mail'
import { clientLinkUrl, generateClientLinkToken } from './tokens'
import { finishClientLink, readLinkSteps } from './view'

/** Days after sending at which a waiting link is reminded of, one reminder each. */
export const CLIENT_LINK_REMINDER_DAYS = [3, 7] as const

const DAY_MS = 24 * 60 * 60 * 1000

/** Reminders go out in the Swedish daytime only: from 08 to before 18. */
export const CLIENT_LINK_REMINDER_HOURS = { from: 8, to: 18 } as const

/** The hour of the day in Sweden at `now`. */
function stockholmHour(now: number): number {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Stockholm', hour: '2-digit', hourCycle: 'h23' }).format(new Date(now)))
}

/** Whether a link is due its next reminder now. */
export function reminderDue(
  link: Pick<ClientLinkRow, 'mail_sent_at' | 'recipient_email' | 'revoked_at' | 'finished_at' | 'expires_at' | 'reminders_sent' | 'last_reminded_at'>,
  now: number,
): boolean {
  if (!link.mail_sent_at || !link.recipient_email || link.revoked_at || link.finished_at) return false
  const hour = stockholmHour(now)
  if (hour < CLIENT_LINK_REMINDER_HOURS.from || hour >= CLIENT_LINK_REMINDER_HOURS.to) return false
  if (Date.parse(link.expires_at) <= now) return false
  const nextDay = CLIENT_LINK_REMINDER_DAYS[link.reminders_sent]
  if (nextDay === undefined) return false
  if (now - Date.parse(link.mail_sent_at) < nextDay * DAY_MS) return false
  // Never two in a day, whatever the schedule did.
  return !link.last_reminded_at || now - Date.parse(link.last_reminded_at) >= DAY_MS
}

export interface ClientLinkReminderRun {
  considered: number
  sent: number
  finished: number
  skipped: number
}

export async function runClientLinkReminders(service: SupabaseClient, log: Logger, now: number = Date.now()): Promise<ClientLinkReminderRun> {
  const result: ClientLinkReminderRun = { considered: 0, sent: 0, finished: 0, skipped: 0 }
  const open = await listOpenLinks(service, now)
  for (const link of open) {
    result.considered += 1
    const linkLog = log.child({ clientLinkId: link.id, companyId: link.company_id })
    try {
      // A sender who left the byrå takes the link along: it neither finishes nor reminds.
      if (!(await senderReachesClient(service, link))) {
        result.skipped += 1
        continue
      }
      const read = await readLinkSteps(service, link)
      if (read.finished) {
        const description = await describeClientLink(service, link)
        if (await finishClientLink(service, link, { companyName: description.companyName, steps: read.steps, connections: read.connections }, linkLog)) {
          result.finished += 1
        }
        continue
      }
      if (!reminderDue(link, now)) continue
      const remaining = read.steps.filter((view) => view.state === 'open' || (view.step === 'kivra' && view.state === 'waiting')).map((view) => view.step)
      const { token, hash } = generateClientLinkToken()
      const { data: stamped, error } = await service
        .from('client_connect_links')
        .update({
          reminder_token_hashes: [...link.reminder_token_hashes, hash],
          reminders_sent: link.reminders_sent + 1,
          last_reminded_at: new Date(now).toISOString(),
        })
        .eq('id', link.id)
        .eq('reminders_sent', link.reminders_sent)
        .select('id')
      if (error) throw error
      // Another run took this reminder.
      if (!stamped || stamped.length === 0) {
        result.skipped += 1
        continue
      }
      const description = await describeClientLink(service, link)
      const sent = await sendClientLinkReminderMail({
        companyId: link.company_id,
        companyName: description.companyName,
        requester: description.requester,
        remaining,
        email: link.recipient_email!,
        url: clientLinkUrl(await getBaseUrlForCompany(link.company_id), token),
        expiresAt: link.expires_at,
        log: linkLog,
      })
      if (sent) result.sent += 1
      else result.skipped += 1
    } catch (error) {
      result.skipped += 1
      linkLog.warn('client link pass failed', { message: error instanceof Error ? error.message : String(error) })
    }
  }
  return result
}
