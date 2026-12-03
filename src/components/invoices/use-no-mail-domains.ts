'use client'

import { useEffect, useMemo, useState } from 'react'
import { EMAIL_PATTERN } from '@/lib/invoices/email-recipients'

type DomainStatus = 'ok' | 'no_mail' | 'unknown'

// The clear answers of this browser session, per domain (the server keeps
// its own): a dialog opened again does not ask again. An unclear answer is
// not kept, so the next look asks once more.
const answers = new Map<string, Exclude<DomainStatus, 'unknown'>>()
const asking = new Map<string, Promise<DomainStatus>>()

/** How long the addresses must stay unchanged before their domains are asked. */
const ASK_AFTER_MS = 400

/** The domain of an address as typed, lower case; null when it is not an address. */
function addressDomain(address: string): string | null {
  const trimmed = address.trim()
  if (!EMAIL_PATTERN.test(trimmed)) return null
  return trimmed.slice(trimmed.lastIndexOf('@') + 1).toLowerCase()
}

function ask(domain: string): Promise<DomainStatus> {
  const pending = asking.get(domain)
  if (pending) return pending
  // The domain alone goes to the server, never the address.
  const request = fetch(`/api/invoices/email-domain?domain=${encodeURIComponent(domain)}`)
    .then(async (response): Promise<DomainStatus> => {
      if (!response.ok) return 'unknown'
      const body = (await response.json()) as { data?: { status?: unknown } }
      const status = body.data?.status
      return status === 'ok' || status === 'no_mail' ? status : 'unknown'
    })
    .catch((): DomainStatus => 'unknown')
    .then((status) => {
      asking.delete(domain)
      if (status !== 'unknown') answers.set(domain, status)
      return status
    })
  asking.set(domain, request)
  return request
}

/**
 * The domains among `addresses` that do not receive e-mail, by DNS
 * (GET /api/invoices/email-domain, lib/email/recipient-domain.ts), in the
 * order the addresses come. A warning to show, never a reason to refuse:
 * empty while `enabled` is false, while the answers are on their way and
 * whenever DNS did not answer clearly.
 */
export function useNoMailDomains(addresses: readonly string[], enabled = true): string[] {
  const domains = useMemo(
    () => [...new Set(addresses.map(addressDomain).filter((domain): domain is string => domain !== null))],
    [addresses],
  )
  const key = domains.join(' ')
  // Bumped when answers land, so the list below is read again.
  const [, setAnswered] = useState(0)

  useEffect(() => {
    if (!enabled || key === '') return
    const unasked = key.split(' ').filter((domain) => !answers.has(domain))
    if (unasked.length === 0) return
    let cancelled = false
    const timer = setTimeout(() => {
      void Promise.all(unasked.map(ask)).then(() => {
        if (!cancelled) setAnswered((n) => n + 1)
      })
    }, ASK_AFTER_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [enabled, key])

  if (!enabled) return []
  return domains.filter((domain) => answers.get(domain) === 'no_mail')
}
