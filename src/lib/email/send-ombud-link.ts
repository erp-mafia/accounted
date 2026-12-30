/**
 * Mailing the link that appoints the app as a company's ombud at Skatteverket
 * to the person who may sign for the company (the Skatteverket extension's
 * deeplink/mail routes).
 *
 * It goes in our name to an address somebody typed, and asks its reader to
 * give away access to a company's tax account. So:
 *
 *  - The words are ours. A sender's name and a company's name are all a
 *    sender can put in it, cut short and with no address or phone number to
 *    turn to. No note, no copy, no link from the caller. A company on the
 *    trial, which anyone can start for a company that is not theirs, mails
 *    nothing (the routes ask).
 *  - It names the company by its org number too, which Skatteverket's page
 *    shows the person who signs. Never a personal number.
 *  - It says who asks with their confirmed login address, which also gets the
 *    replies: a name is whatever its owner wrote. An account without a
 *    confirmed address mails nothing.
 *  - One mail per sender, company and address in 24 hours, and a cap per
 *    company, per sender and per recipient (./link-mail-limit.ts).
 *
 * Not a customer mail, so it is not counted among the free plan's emails
 * (lib/usage/free-email.ts).
 *
 * SERVICE client throughout: auth.users, other members' rows and
 * idempotency_keys are not reachable through RLS.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { DEFAULT_LOCALE, isLocale, type Locale } from '@/i18n/config'
import type { IdempotencyClaim } from '@/lib/api/idempotency'
import { confirmedLoginAddress } from '@/lib/auth/confirmed-login-address'
import { getBranding } from '@/lib/branding/service'
import { getSenderForCompany, type BrandSender } from '@/lib/email/brand-sender'
import { getCompanyEmailService } from '@/lib/email/company-email-service'
import { claimLinkMail, linkMailKey, sendClaimedLinkMail, type LinkMail, type LinkMailOutcome } from '@/lib/email/link-mail-limit'
import { ombudLinkEmail, type OmbudLinkEmailData } from '@/lib/email/ombud-link-templates'
import { unlinkable } from '@/lib/email/send-agent-summary'
import { sendOutcome, type SendOutcome } from '@/lib/email/send-outcome'
import type { EmailService } from '@/lib/email/service'
import { toError } from '@/lib/errors/to-error'
import { formatOrgNumberDisplay, isLegalPersonOrgNumber } from '@/lib/invariants/org-number'
import type { Logger } from '@/lib/logger'
import { describeRequester } from '@/lib/signing/requests'

const MAX_NAME_LENGTH = 60
/** Eight digits or more, whatever stands between them but a letter: a phone number, and longer than the number of an off-the-shelf company. */
const PHONE_LENGTH_NUMBER = /[+(]?\p{Nd}(?:[^\p{L}\p{Nd}]*\p{Nd}){7,}/gu
/** Whose page the link opens: no sender and no company is called that. */
const THE_AUTHORITY = /skatteverket/gi

/** One mail: who sends it, for which company, to which address (trimmed, lower case). */
export interface OmbudLinkMail {
  companyId: string
  userId: string
  email: string
}

/** The mail, but for the link: what ombudLinkEmail needs of it, and who it is from. */
export interface OmbudLinkMailDraft {
  data: Omit<OmbudLinkEmailData, 'url' | 'lastDay'>
  sender: BrandSender
}

/** A name as the mail may carry it: one short line, not the authority's, with no phone number and nothing that a mail client makes a link of. */
function mailName(name: string): string {
  const line = name.normalize('NFKC').replace(/[\p{C}\s]+/gu, ' ').replace(THE_AUTHORITY, '…').replace(PHONE_LENGTH_NUMBER, '…').trim()
  return unlinkable(line.length > MAX_NAME_LENGTH ? `${line.slice(0, MAX_NAME_LENGTH - 1).trimEnd()}…` : line)
}

/**
 * The language a member of the company has chosen, else Swedish. Only the
 * company's own members are looked at: whether another address has an account
 * here is not the sender's to learn.
 */
async function recipientLocale(service: SupabaseClient, { companyId, email }: OmbudLinkMail): Promise<Locale> {
  const members = await service.from('company_members').select('user_id').eq('company_id', companyId)
  if (members.error) throw members.error
  const profiles = await service
    .from('profiles')
    .select('id, email')
    .in('id', members.data.map((member) => member.user_id as string))
  if (profiles.error) throw profiles.error
  const recipient = profiles.data.find((profile) => (profile.email as string | null)?.trim().toLowerCase() === email)
  if (!recipient) return DEFAULT_LOCALE
  const preferences = await service.from('user_preferences').select('locale').eq('user_id', recipient.id as string).maybeSingle()
  if (preferences.error) throw preferences.error
  const locale: unknown = preferences.data?.locale
  return isLocale(locale) ? locale : DEFAULT_LOCALE
}

/**
 * Everything in the mail but its link; null when the sender has no confirmed
 * address to be named by. `orgNumber` is the number the link is made for. A
 * failed read throws.
 */
export async function draftOmbudLinkMail(
  service: SupabaseClient,
  mail: OmbudLinkMail,
  orgNumber: string,
): Promise<OmbudLinkMailDraft | null> {
  const { companyId, userId } = mail
  const [requesterEmail, company, { requester }, sender, locale] = await Promise.all([
    confirmedLoginAddress(service, userId),
    service.from('companies').select('name').eq('id', companyId).single(),
    describeRequester(service, companyId, userId),
    getSenderForCompany(companyId),
    recipientLocale(service, mail),
  ])
  if (company.error) throw company.error
  if (!requesterEmail) return null
  return {
    data: {
      locale,
      requester: mailName(requester),
      requesterEmail,
      companyName: mailName(company.data.name as string),
      orgNumber: isLegalPersonOrgNumber(orgNumber) ? formatOrgNumberDisplay(orgNumber) : null,
      appName: sender.brand?.appName ?? getBranding().appName,
    },
    sender,
  }
}

const linkMail = ({ companyId, userId, email }: OmbudLinkMail): LinkMail => ({ kind: 'ombud_link_mail', companyId, userId, email })

/** claimLinkMail for this mail. Taken before the link is made, and released when no link comes of it. */
export function claimOmbudLinkMail(service: SupabaseClient, mail: OmbudLinkMail): Promise<IdempotencyClaim | null> {
  return claimLinkMail(service, linkMail(mail))
}

/** Mail the link and settle the claim. The caller hands the link to its sender whatever comes of the mail. */
export async function sendOmbudLinkMail(
  service: SupabaseClient,
  params: OmbudLinkMail & { claim: IdempotencyClaim; draft: OmbudLinkMailDraft; link: { url: string; lastDay: string }; log: Logger },
): Promise<LinkMailOutcome> {
  const { claim, ...mail } = params
  return sendClaimedLinkMail(service, { mail: linkMail(mail), claim, log: mail.log, deliver: () => deliver(mail) })
}

async function deliver(
  mail: OmbudLinkMail & { draft: OmbudLinkMailDraft; link: { url: string; lastDay: string }; log: Logger },
): Promise<SendOutcome> {
  const { companyId, email, draft, link, log } = mail
  let emailService: EmailService
  try {
    emailService = await getCompanyEmailService(companyId)
  } catch (err) {
    // Before the provider heard of it.
    log.error('ombud link mail not sent', toError(err), { companyId })
    return 'refused'
  }
  const result = await emailService.sendEmail({
    to: email,
    ...ombudLinkEmail({ ...draft.data, ...link }),
    fromName: draft.sender.fromName ?? undefined,
    fromAddress: draft.sender.fromAddress ?? undefined,
    replyTo: draft.data.requesterEmail,
    // A press after a crash, when the claim has lapsed unsettled, is still the same mail to the provider.
    idempotencyKey: linkMailKey(linkMail(mail)),
  })
  const outcome = sendOutcome(result)
  // The address is the recipient's and the link is for them: neither is logged.
  if (outcome === 'sent') log.info('ombud link mailed', { companyId, messageId: result.messageId })
  else log.error('ombud link mail failed', new Error(result.error ?? 'unknown'), { companyId, outcome })
  return outcome
}
