'use client'

import { useEffect, useMemo, useState } from 'react'
import { emailDomainsOf } from '@/lib/invoices/email-recipients'
import { EMAIL_DOMAINS_PER_ASK } from '@/lib/invoices/no-mail-batch'
import { chunk } from '@/lib/utils'

// The clear answers of this browser session, per domain (the server keeps
// its own): a dialog opened again does not ask again. An unclear answer is
// not kept, so the next look asks once more.
const answers = new Map<string, 'ok' | 'no_mail'>()
const asking = new Map<string, Promise<void>>()

/** How long the addresses must stay unchanged before their domains are asked. */
const ASK_AFTER_MS = 400

/** Asks for the domains nobody is asking for yet; done when every one of `domains` has its answer. */
async function ask(domains: readonly string[]): Promise<void> {
  for (const slice of chunk(domains.filter((domain) => !asking.has(domain)), EMAIL_DOMAINS_PER_ASK)) {
    // The domains alone go to the server, never the addresses.
    const query = slice.map((domain) => `domain=${encodeURIComponent(domain)}`).join('&')
    const request = fetch(`/api/invoices/email-domain?${query}`)
      .then(async (response) => {
        const body = response.ok ? ((await response.json()) as { data?: { domains?: Array<{ status?: unknown }> } }) : null
        // In the order asked: an international name comes back in punycode.
        slice.forEach((domain, index) => {
          const status = body?.data?.domains?.[index]?.status
          if (status === 'ok' || status === 'no_mail') answers.set(domain, status)
        })
      })
      .catch(() => {
        // Safe to ignore: the check is advice before a send. No answer means no
        // warning, and the next look asks again.
      })
      .then(() => slice.forEach((domain) => asking.delete(domain)))
    slice.forEach((domain) => asking.set(domain, request))
  }
  await Promise.all(domains.map((domain) => asking.get(domain)))
}

/**
 * The ones of `domains` (emailDomainsOf) that do not receive e-mail, by DNS
 * (GET /api/invoices/email-domain, lib/email/recipient-domain.ts). A warning
 * to show, never a reason to refuse: empty while the answers are on their way
 * and whenever DNS did not answer clearly.
 */
export function useDomainsWithoutMail(domains: readonly string[]): ReadonlySet<string> {
  const key = domains.join(' ')
  // Bumped when answers land, so the set below is read again.
  const [, setAnswered] = useState(0)

  useEffect(() => {
    if (key === '') return
    const unasked = [...new Set(key.split(' '))].filter((domain) => !answers.has(domain))
    if (unasked.length === 0) return
    let cancelled = false
    const timer = setTimeout(() => {
      void ask(unasked).then(() => {
        if (!cancelled) setAnswered((n) => n + 1)
      })
    }, ASK_AFTER_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [key])

  return new Set(domains.filter((domain) => answers.get(domain) === 'no_mail'))
}

/** The domains among `addresses` that do not receive e-mail (useDomainsWithoutMail), in the order the addresses come. */
export function useNoMailDomains(addresses: readonly string[]): string[] {
  const domains = useMemo(() => emailDomainsOf(addresses), [addresses])
  const noMail = useDomainsWithoutMail(domains)
  return domains.filter((domain) => noMail.has(domain))
}
