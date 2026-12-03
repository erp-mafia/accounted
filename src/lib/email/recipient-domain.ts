import { Resolver } from 'node:dns/promises'
import { normalizeDomainName } from '@/lib/email/domain-name'

/**
 * Whether an e-mail domain receives mail at all, asked of DNS before an
 * invoice goes to an address on it: a mistyped domain otherwise shows up
 * only when the invoice is overdue.
 *
 * RFC 5321 5.1: a domain's MX records name its mail servers, and a domain
 * without any still receives mail at its own A or AAAA address (the implicit
 * MX). RFC 7505: an MX of "." says the domain accepts no mail. So:
 *
 *   ok        an MX, or no MX but an A or AAAA record
 *   no_mail   the domain does not exist (NXDOMAIN), has neither an MX nor
 *             an address, or publishes the null MX
 *   unknown   anything else: a timeout, SERVFAIL, a refused query
 *
 * Only no_mail is ever said to a person, and only as a warning: a DNS
 * hiccup must never tell someone their customer's address is wrong, and
 * nothing is refused on this answer.
 *
 * Answers are kept per domain for the life of the process (ok and no_mail
 * for an hour, unknown for a minute), at most CACHE_MAX domains, the least
 * recently asked dropped first.
 */

export type RecipientDomainStatus = 'ok' | 'no_mail' | 'unknown'

export interface RecipientDomainCheck {
  /** The domain as asked: lower case, punycode for an international name. */
  domain: string
  status: RecipientDomainStatus
}

/** The DNS questions the check asks; node's Resolver answers them. */
export interface RecipientDomainResolver {
  resolveMx(hostname: string): Promise<Array<{ exchange: string; priority: number }>>
  resolve4(hostname: string): Promise<string[]>
  resolve6(hostname: string): Promise<string[]>
  cancel?(): void
}

/** The whole check, MX and the A/AAAA fallback together, answers within this or says unknown. */
export const RECIPIENT_DOMAIN_TIMEOUT_MS = 2500
const DEFINITE_TTL_MS = 60 * 60_000
const UNKNOWN_TTL_MS = 60_000
const CACHE_MAX = 500

const cache = new Map<string, { status: RecipientDomainStatus; expiresAt: number }>()

/** DNS error codes that mean the name or the record type does not exist. */
const ABSENT_CODES = new Set(['ENOTFOUND', 'ENODATA'])

function errorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : null
}

function isAbsent(error: unknown): boolean {
  const code = errorCode(error)
  return code !== null && ABSENT_CODES.has(code)
}

function defaultResolver(): RecipientDomainResolver {
  return new Resolver({ timeout: RECIPIENT_DOMAIN_TIMEOUT_MS, tries: 1 })
}

async function askDns(domain: string, resolver: RecipientDomainResolver): Promise<RecipientDomainStatus> {
  try {
    const records = await resolver.resolveMx(domain)
    if (records.length === 0) return addressFallback(domain, resolver)
    // RFC 7505: the null MX, an exchange of "." (node answers ''), says no mail.
    return records.every((record) => record.exchange === '' || record.exchange === '.') ? 'no_mail' : 'ok'
  } catch (error) {
    if (errorCode(error) === 'ENOTFOUND') return 'no_mail'
    if (errorCode(error) === 'ENODATA') return addressFallback(domain, resolver)
    return 'unknown'
  }
}

/** RFC 5321 5.1: no MX, so the domain's own address is its mail server, if it has one. */
async function addressFallback(domain: string, resolver: RecipientDomainResolver): Promise<RecipientDomainStatus> {
  const [v4, v6] = await Promise.allSettled([resolver.resolve4(domain), resolver.resolve6(domain)])
  const found = [v4, v6].some((result) => result.status === 'fulfilled' && result.value.length > 0)
  if (found) return 'ok'
  const bothAbsent = [v4, v6].every(
    (result) => result.status === 'fulfilled' || isAbsent(result.reason),
  )
  return bothAbsent ? 'no_mail' : 'unknown'
}

function remember(domain: string, status: RecipientDomainStatus, now: number): void {
  cache.delete(domain)
  cache.set(domain, { status, expiresAt: now + (status === 'unknown' ? UNKNOWN_TTL_MS : DEFINITE_TTL_MS) })
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/**
 * The domain of an address (or a bare domain) as the check asks it, or null
 * when it is not a domain that could take mail (no dot, an IP literal).
 */
export function recipientDomainOf(addressOrDomain: string): string | null {
  return normalizeDomainName(addressOrDomain)
}

/**
 * Whether `domain` (normalised by recipientDomainOf) receives e-mail. Never
 * throws and never takes longer than RECIPIENT_DOMAIN_TIMEOUT_MS.
 */
export async function checkRecipientDomain(
  domain: string,
  options: { resolver?: () => RecipientDomainResolver; now?: () => number } = {},
): Promise<RecipientDomainCheck> {
  const now = options.now ?? Date.now
  const cached = cache.get(domain)
  if (cached && cached.expiresAt > now()) {
    // Most recently asked last: the eviction drops from the front.
    cache.delete(domain)
    cache.set(domain, cached)
    return { domain, status: cached.status }
  }

  const resolver = (options.resolver ?? defaultResolver)()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<RecipientDomainStatus>((resolve) => {
    timer = setTimeout(() => resolve('unknown'), RECIPIENT_DOMAIN_TIMEOUT_MS)
  })
  let status: RecipientDomainStatus
  try {
    status = await Promise.race([askDns(domain, resolver).catch((): RecipientDomainStatus => 'unknown'), timeout])
  } finally {
    clearTimeout(timer)
    // A query still waiting after the answer (or the timeout) is dropped.
    resolver.cancel?.()
  }
  remember(domain, status, now())
  return { domain, status }
}

/** Test seam: forget every cached answer. */
export function clearRecipientDomainCache(): void {
  cache.clear()
}
