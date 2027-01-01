import { RECIPIENT_DOMAIN_TIMEOUT_MS, checkRecipientDomain, recipientDomainOf } from '@/lib/email/recipient-domain'

/**
 * Which of a send's recipient domains receive no mail, for the answers an
 * agent and an API client get: they have no page to read it on (the pages ask
 * through GET /api/invoices/email-domain). A warning, never a refusal.
 */

/**
 * The domains among `addresses` that receive no mail by DNS
 * (checkRecipientDomain), in the order the addresses come. Each is asked once,
 * all at the same time, within RECIPIENT_DOMAIN_TIMEOUT_MS in all: what has
 * answered when it runs out counts. Never throws; a domain that DNS did not
 * answer clearly for is not named.
 */
export async function noMailDomains(addresses: readonly (string | null | undefined)[]): Promise<string[]> {
  const { known, done } = askDomains(addresses)
  await done
  return known()
}

/** Asks for every domain of `addresses` at once: `known` is what has been answered so far, `done` settles within the budget. */
function askDomains(addresses: readonly (string | null | undefined)[]): { known: () => string[]; done: Promise<void> } {
  const domains = [
    ...new Set(
      addresses.map((address) => (address ? recipientDomainOf(address) : null)).filter((domain): domain is string => domain !== null),
    ),
  ]
  const noMail = new Set<string>()
  const known = () => domains.filter((domain) => noMail.has(domain))
  if (domains.length === 0) return { known, done: Promise.resolve() }

  let timer: ReturnType<typeof setTimeout> | undefined
  const done = Promise.race([
    Promise.allSettled(
      domains.map(async (domain) => {
        const check = await checkRecipientDomain(domain)
        if (check.status === 'no_mail') noMail.add(domain)
      }),
    ).then(() => {}),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, RECIPIENT_DOMAIN_TIMEOUT_MS)
    }),
  ]).finally(() => clearTimeout(timer))
  return { known, done }
}

/**
 * The same, asked while a send runs: call it when the recipients are known and
 * read the answer when the email has left. It is what is known by then, so a
 * slow lookup neither holds the send up nor warns.
 */
export function noMailDomainsMeanwhile(addresses: readonly (string | null | undefined)[]): () => string[] {
  return askDomains(addresses).known
}

/** The code of the warning, in an API answer's `warnings` and at the start of a staged note. */
export const RECIPIENT_DOMAIN_NO_MAIL = 'RECIPIENT_DOMAIN_NO_MAIL'

/** The answer's `warnings`, or nothing to add to it. */
export function noMailWarnings(domains: readonly string[], document: string): { warnings?: Array<{ code: string; message: string }> } {
  return domains.length > 0 ? { warnings: [{ code: RECIPIENT_DOMAIN_NO_MAIL, message: noMailSentence(domains, document) }] } : {}
}

/** What the warning says about the domains one `document` ("invoice", "payment confirmation") is emailed to. */
export function noMailSentence(domains: readonly string[], document: string): string {
  return domains.length === 1
    ? `the domain ${domains[0]} of an address this ${document} is emailed to receives no email (DNS has no mail server for it), so the ${document} would not arrive there.`
    : `the domains ${domains.join(', ')} of addresses this ${document} is emailed to receive no email (DNS has no mail server for them), so the ${document} would not arrive there.`
}
