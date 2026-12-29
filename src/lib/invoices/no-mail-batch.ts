/**
 * Which emails of a batch (a bulk send, the daily reminders) go to a domain
 * that receives no mail, so the person can be told which invoices before they
 * send. Client-safe: the pages know the domains from useDomainsWithoutMail, an
 * agent's staged batch from noMailDomains.
 */

/** The most domains one GET /api/invoices/email-domain takes. */
export const EMAIL_DOMAINS_PER_ASK = 50

export interface BatchEmail {
  /** The invoice's id. */
  id: string
  /** The invoice as the list names it: its number, its customer. */
  name: string
  /** The domains the email goes to (emailDomainsOf). */
  domains: readonly string[]
}

export interface NoMailInBatch {
  /** Domains that take no mail and every email of the batch goes to: the company's own fixed copy. Said once. */
  all: string[]
  /** The emails with another such domain, in the order of the batch, each with its own. */
  some: Array<{ id: string; name: string; domains: string[] }>
}

export function noMailInBatch(emails: readonly BatchEmail[], noMail: ReadonlySet<string>): NoMailInBatch {
  const all = emails.length > 1 ? emails[0].domains.filter((domain) => noMail.has(domain) && emails.every((email) => email.domains.includes(domain))) : []
  const some = emails
    .map(({ id, name, domains }) => ({ id, name, domains: domains.filter((domain) => noMail.has(domain) && !all.includes(domain)) }))
    .filter((email) => email.domains.length > 0)
  return { all, some }
}
