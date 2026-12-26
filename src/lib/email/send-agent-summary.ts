/**
 * The mail an AI connection sends the person it belongs to: the summary of a
 * scheduled run, which otherwise shows only inside the AI's own app.
 *
 * Who gets it is never the caller's choice. The address is the user's login
 * address, read from auth.users and only once it is confirmed: profiles.email
 * is a row the user may edit, so a mail sent there could be aimed at a
 * stranger from our own domain. No cc, no bcc, no other recipient.
 *
 * What it says is the AI's, and the AI may have read a stranger's document
 * just before. So the text is shown as plain text under a line that says who
 * wrote it, and it holds no web address outside the app: a mail from us must
 * not hand its reader somebody else's link. A full address is refused; a bare
 * domain may be a supplier's name (Byggvaror.se), so it is sent unlinkable.
 *
 * Not a customer mail, so it is not counted among the free plan's emails
 * (lib/usage/free-email.ts); its own limit is AGENT_SUMMARIES_PER_DAY.
 *
 * SERVICE client: auth.users is not readable through RLS.
 */
import { createHash } from 'crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { getBranding } from '@/lib/branding/service'
import {
  AGENT_SUMMARY_TEMPLATE,
  generateAgentSummaryEmailHtml,
  generateAgentSummaryEmailSubject,
  generateAgentSummaryEmailText,
  type AgentSummaryEmailData,
} from '@/lib/email/agent-summary-templates'
import { getBaseUrlForBrand, getSenderForCompany } from '@/lib/email/brand-sender'
import { getCompanyEmailService } from '@/lib/email/company-email-service'
import { sendOutcome } from '@/lib/email/send-outcome'
import type { Logger } from '@/lib/logger'

/** Per person and company: room for a routine and its reruns, not for a loop. */
export const AGENT_SUMMARIES_PER_DAY = 10
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * - sent: the provider took it.
 * - unknown: it may have gone out (no answer, a server error). Never sent again.
 * - refused: nothing went out; a later try may.
 * - unavailable: this installation has no mail service.
 * - no_address: the account has no confirmed login address.
 * - foreign_link: the text holds a web address outside the app.
 * - rate_limited: today's mails for this person and company are used up.
 */
export type AgentSummaryOutcome =
  | { outcome: 'sent' | 'unknown' | 'refused' | 'unavailable' | 'no_address' | 'rate_limited' }
  | { outcome: 'foreign_link'; link: string }

// To the next whitespace: a quote or "<" inside an address does not end it for every mail client.
const WEB_ADDRESS = /(?:[a-z][a-z0-9+.-]{0,30}:\/\/|\bwww\.)\S+/gi

const TRAILING_PUNCTUATION = /[.,;:!?)\]>"'”’»]+$/

function leadsToApp(link: string, appUrls: readonly string[]): boolean {
  const href = /^www\./i.test(link) ? `https://${link}` : link
  if (!URL.canParse(href)) return false
  const { origin, username, password } = new URL(href)
  return !username && !password && appUrls.some((url) => new URL(url).origin === origin)
}

/** The first web address in the text that does not lead to the app; null when there is none. */
export function foreignLink(text: string, appUrls: readonly string[]): string | null {
  for (const [match] of text.matchAll(WEB_ADDRESS)) {
    const link = match.replace(TRAILING_PUNCTUATION, '')
    if (!leadsToApp(link, appUrls)) return link
  }
  return null
}

/** A dot that could stand inside a domain or an IP address, or the colon of a scheme. */
const ADDRESS_MARK =
  /[.\u3002\uFF0E\uFF61](?=[\p{L}\p{M}\p{Cf}])|(?<=\b\d{1,3}\.\d{1,3}\.\d{1,3})\.(?=\d)|:(?=\/\/)/gu
/** A full address up to its path. */
const ADDRESS_START = /((?:https?:\/\/|\bwww\.)[^\s/?#\\]+)/i

/**
 * The text with a hair space after every mark a mail client could read as part
 * of an address: many turn "evil.test/login" into a link by themselves. The
 * space is hardly seen, and as whitespace it ends an address for any of them.
 */
export function unlinkable(text: string): string {
  return text.replace(ADDRESS_MARK, '$&\u200A')
}

/** unlinkable, but for the full addresses that lead to the app. */
export function unlinkableButApp(text: string, appUrls: readonly string[]): string {
  return text
    .split(ADDRESS_START)
    .map((part, i) => (i % 2 === 1 && leadsToApp(part.replace(TRAILING_PUNCTUATION, ''), appUrls) ? part : unlinkable(part)))
    .join('')
}

/** The user's login address once confirmed, null without one. A failed read throws: it is not "no address". */
async function confirmedLoginAddress(service: SupabaseClient, userId: string): Promise<string | null> {
  const { data, error } = await service.auth.admin.getUserById(userId)
  if (error) throw error
  return data.user?.email_confirmed_at ? (data.user.email ?? null) : null
}

export async function sendAgentSummary(
  service: SupabaseClient,
  params: {
    companyId: string
    userId: string
    subject: string
    body: string
    connectionName: string | null
    log: Logger
  },
): Promise<AgentSummaryOutcome> {
  const { companyId, userId, subject, body, connectionName, log } = params

  const emailService = await getCompanyEmailService(companyId)
  if (!emailService.isConfigured()) return { outcome: 'unavailable' }

  const [to, sender, company] = await Promise.all([
    confirmedLoginAddress(service, userId),
    getSenderForCompany(companyId),
    service.from('companies').select('name').eq('id', companyId).single(),
  ])
  if (company.error) throw company.error
  if (!to) return { outcome: 'no_address' }

  const branding = getBranding()
  const appUrl = getBaseUrlForBrand(sender.brand)
  const appUrls = [appUrl, branding.appUrl]
  const link = foreignLink(`${subject}\n${body}`, appUrls)
  if (link) return { outcome: 'foreign_link', link }

  // Last before the provider, so a refused text costs nothing.
  const limit = await checkRateLimit({
    prefix: 'agent-summary-mail',
    identifier: `${userId}:${companyId}`,
    maxRequests: AGENT_SUMMARIES_PER_DAY,
    windowMs: DAY_MS,
  })
  if (!limit.ok) return { outcome: 'rate_limited' }

  const data: AgentSummaryEmailData = {
    companyName: unlinkable(company.data.name as string),
    subject: unlinkableButApp(subject, appUrls),
    body: unlinkableButApp(body, appUrls),
    connectionName: connectionName && unlinkable(connectionName),
    appUrl,
    appName: sender.brand?.appName ?? branding.appName,
  }
  const message = {
    to,
    subject: generateAgentSummaryEmailSubject(data),
    html: generateAgentSummaryEmailHtml(data),
    text: generateAgentSummaryEmailText(data),
    fromName: sender.fromName ?? undefined,
    fromAddress: sender.fromAddress ?? undefined,
    replyTo: sender.replyTo ?? undefined,
  }
  const result = await emailService.sendEmail({
    ...message,
    // A call sent again after a lost answer is one mail. The hour is part of
    // the key: "nothing is waiting" in the morning and in the afternoon are two.
    idempotencyKey: createHash('sha256')
      .update(JSON.stringify([AGENT_SUMMARY_TEMPLATE, userId, companyId, new Date().toISOString().slice(0, 13), message]))
      .digest('hex'),
  })
  if (result.success) {
    log.info('agent summary mailed', { template: AGENT_SUMMARY_TEMPLATE, messageId: result.messageId })
    return { outcome: 'sent' }
  }
  const refused = sendOutcome(result) === 'refused'
  log.error('agent summary mail failed', new Error(result.error ?? 'unknown'), {
    template: AGENT_SUMMARY_TEMPLATE,
    outcomeUnknown: !refused,
  })
  return { outcome: refused ? 'refused' : 'unknown' }
}
