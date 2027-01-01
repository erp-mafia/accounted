/**
 * What holds back a mail with a link that somebody sends in our name to an
 * address they typed: the link that appoints the ombud (./send-ombud-link.ts)
 * and the one that connects the bank (./send-bank-connect-invite.ts).
 *
 *  - One mail per sender, company, address and matter in 24 hours, also when
 *    two are asked for at once.
 *  - A cap per company, per sender and per recipient, each kind of mail
 *    counted by itself.
 *
 * Both are rows in idempotency_keys, which no session can write: the claim is
 * the row, the cap counts the rows. SERVICE client throughout.
 */
import { createHash } from 'crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { claimIdempotencyKey, IdempotencyKeyInProgressError, type IdempotencyClaim, type IdempotencyScope } from '@/lib/api/idempotency'
import type { SendOutcome } from '@/lib/email/send-outcome'
import { toError } from '@/lib/errors/to-error'
import type { Logger } from '@/lib/logger'

/**
 * In 24 hours: the first as for the client connect link; the second holds one
 * person who reaches many companies; the third is all one mailbox gets,
 * whoever sends.
 */
export const LINK_MAILS_PER_COMPANY = 10
export const LINK_MAILS_PER_SENDER = 30
export const LINK_MAILS_PER_RECIPIENT = 3
const DAY_MS = 24 * 60 * 60 * 1000

/** One mail: its kind, who sends it, for which company, to which address (trimmed, lower case). */
export interface LinkMail {
  kind: Extract<IdempotencyScope, 'ombud_link_mail' | 'bank_link_mail'>
  companyId: string
  userId: string
  email: string
  /** What tells two links to one address for one company apart (which bank); left out when there is one matter only. */
  matter?: readonly (string | null)[]
}

const prefix = (kind: LinkMail['kind']) => kind.replaceAll('_', '-')

/** The mail's key. A hash: it does not keep the address. */
export function linkMailKey({ kind, companyId, userId, email, matter = [] }: LinkMail): string {
  return `${prefix(kind)}:${createHash('sha256').update(JSON.stringify([companyId, userId, email, ...matter])).digest('hex')}`
}

/** The mailbox a mail goes to, as a hash: the tag after a plus reaches the same one, and at Gmail so do dots and its other domain. */
function recipientHash({ kind, email }: LinkMail): string {
  const at = email.lastIndexOf('@')
  const name = email.slice(0, at).replace(/\+.*/, '')
  const domain = email.slice(at + 1)
  const gmail = domain === 'gmail.com' || domain === 'googlemail.com'
  const mailbox = gmail ? `${name.replaceAll('.', '')}@gmail.com` : `${name}@${domain}`
  return createHash('sha256').update(`${prefix(kind)}-to:${mailbox}`).digest('hex')
}

/**
 * The right to send this mail, or null when the same one was sent in the last
 * 24 hours, is being sent right now, or may have been. sendClaimedLinkMail
 * settles it; a caller that never gets that far releases it.
 */
export async function claimLinkMail(service: SupabaseClient, mail: LinkMail): Promise<IdempotencyClaim | null> {
  const { kind, companyId, userId } = mail
  try {
    // The recipient as the row's request hash: what their cap counts.
    const claimed = await claimIdempotencyKey(service, { userId, companyId, scope: kind, key: linkMailKey(mail), requestHash: recipientHash(mail) })
    return 'claim' in claimed ? claimed.claim : null
  } catch (err) {
    if (err instanceof IdempotencyKeyInProgressError) return null
    throw err
  }
}

async function counted(query: PromiseLike<{ count: number | null; error: unknown }>): Promise<number> {
  const { count, error } = await query
  if (error) throw error
  if (typeof count !== 'number') throw new Error('idempotency_keys answered no count')
  return count
}

/**
 * Whether the mail is past a cap. Its own claim is one of the rows, so mails
 * pressed at the same moment count each other. No count is not a small one,
 * and without its own row (claimIdempotencyKey goes on without a claim when it
 * cannot make one) nothing holds a second press back: both throw.
 */
async function pastDailyCap(service: SupabaseClient, mail: LinkMail): Promise<boolean> {
  const { kind, companyId, userId } = mail
  const since = new Date(Date.now() - DAY_MS).toISOString()
  const mails = () =>
    service.from('idempotency_keys').select('id', { count: 'exact', head: true }).eq('scope', kind).gte('created_at', since)
  const [own, ofCompany, ofSender, toRecipient] = await Promise.all([
    counted(mails().eq('key', linkMailKey(mail))),
    counted(mails().eq('company_id', companyId)),
    counted(mails().eq('user_id', userId)),
    counted(mails().eq('request_hash', recipientHash(mail))),
  ])
  if (own === 0) throw new Error('the link mail holds no claim')
  return ofCompany > LINK_MAILS_PER_COMPANY || ofSender > LINK_MAILS_PER_SENDER || toRecipient > LINK_MAILS_PER_RECIPIENT
}

/** `limited`: past a cap, so nothing was sent. */
export type LinkMailOutcome = SendOutcome | 'limited'

/**
 * Send a claimed mail unless it is past a cap, and settle the claim: sent, or
 * maybe sent, holds the address for 24 hours; a mail that did not go out frees
 * it. `deliver` answers `refused` for whatever stops it before the provider
 * heard of the mail.
 */
export async function sendClaimedLinkMail(
  service: SupabaseClient,
  params: { mail: LinkMail; claim: IdempotencyClaim; log: Logger; deliver: () => Promise<SendOutcome> },
): Promise<LinkMailOutcome> {
  const { mail, claim, log, deliver } = params
  const outcome = (await withheld(service, mail, log)) ?? (await deliver())
  if (outcome === 'sent' || outcome === 'unknown') await claim.complete('success', { mail: outcome })
  else await claim.release()
  return outcome
}

/** Why the mail is not handed to the provider at all; null when it may be. */
async function withheld(service: SupabaseClient, mail: LinkMail, log: Logger): Promise<'limited' | 'refused' | null> {
  const { kind, companyId } = mail
  try {
    if (!(await pastDailyCap(service, mail))) return null
    log.warn('link mail past the daily cap: not sent', { kind, companyId })
    return 'limited'
  } catch (err) {
    // No count or no claim is no mail.
    log.error('link mail not sent', toError(err), { kind, companyId })
    return 'refused'
  }
}
