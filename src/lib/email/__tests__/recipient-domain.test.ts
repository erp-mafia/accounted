import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as RecipientDomain from '@/lib/email/recipient-domain'
import type { RecipientDomainResolver } from '@/lib/email/recipient-domain'

// tests/unit/setup.ts stubs this module for every other test, so no unit
// test reaches DNS; this file tests the real check against a fake resolver.
const {
  RECIPIENT_DOMAIN_TIMEOUT_MS,
  checkRecipientDomain,
  clearRecipientDomainCache,
  recipientDomainOf,
} = await vi.importActual<typeof RecipientDomain>('@/lib/email/recipient-domain')

function dnsError(code: string): Error {
  return Object.assign(new Error(`query failed: ${code}`), { code })
}

function fakeResolver(answers: {
  mx?: Array<{ exchange: string; priority: number }> | Error
  a?: string[] | Error
  aaaa?: string[] | Error
}): RecipientDomainResolver & { calls: string[] } {
  const calls: string[] = []
  const answer = <T>(kind: string, value: T | Error | undefined, fallback: T): Promise<T> => {
    calls.push(kind)
    if (value instanceof Error) return Promise.reject(value)
    return Promise.resolve(value ?? fallback)
  }
  return {
    calls,
    resolveMx: () => answer('mx', answers.mx, []),
    resolve4: () => answer('a', answers.a, []),
    resolve6: () => answer('aaaa', answers.aaaa, []),
    cancel: vi.fn(),
  }
}

describe('checkRecipientDomain', () => {
  beforeEach(() => {
    clearRecipientDomainCache()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('answers ok when the domain has an MX record', async () => {
    const resolver = fakeResolver({ mx: [{ exchange: 'mx1.example.se', priority: 10 }] })
    expect(await checkRecipientDomain('example.se', { resolver: () => resolver })).toEqual({ domain: 'example.se', status: 'ok' })
    expect(resolver.calls).toEqual(['mx'])
  })

  it('answers ok without an MX when the domain has an address (RFC 5321 implicit MX)', async () => {
    const resolver = fakeResolver({ mx: dnsError('ENODATA'), a: ['192.0.2.10'], aaaa: dnsError('ENODATA') })
    expect((await checkRecipientDomain('example.se', { resolver: () => resolver })).status).toBe('ok')
  })

  it('answers ok on an IPv6 address alone', async () => {
    const resolver = fakeResolver({ mx: dnsError('ENODATA'), a: dnsError('ENODATA'), aaaa: ['2001:db8::1'] })
    expect((await checkRecipientDomain('example.se', { resolver: () => resolver })).status).toBe('ok')
  })

  it('answers no_mail when the domain does not exist (NXDOMAIN)', async () => {
    const resolver = fakeResolver({ mx: dnsError('ENOTFOUND') })
    expect(await checkRecipientDomain('exmaple.se', { resolver: () => resolver })).toEqual({ domain: 'exmaple.se', status: 'no_mail' })
  })

  it('answers no_mail when the domain has neither an MX nor an address', async () => {
    const resolver = fakeResolver({ mx: dnsError('ENODATA'), a: dnsError('ENODATA'), aaaa: dnsError('ENOTFOUND') })
    expect((await checkRecipientDomain('example.se', { resolver: () => resolver })).status).toBe('no_mail')
  })

  it('answers no_mail on the null MX (RFC 7505)', async () => {
    const resolver = fakeResolver({ mx: [{ exchange: '', priority: 0 }] })
    expect((await checkRecipientDomain('example.se', { resolver: () => resolver })).status).toBe('no_mail')
  })

  it('answers unknown on SERVFAIL, never no_mail', async () => {
    const resolver = fakeResolver({ mx: dnsError('ESERVFAIL') })
    expect((await checkRecipientDomain('example.se', { resolver: () => resolver })).status).toBe('unknown')
  })

  it('answers unknown when the address fallback fails for another reason than absence', async () => {
    const resolver = fakeResolver({ mx: dnsError('ENODATA'), a: dnsError('ETIMEOUT'), aaaa: dnsError('ENODATA') })
    expect((await checkRecipientDomain('example.se', { resolver: () => resolver })).status).toBe('unknown')
  })

  it('answers unknown when DNS does not answer in time, and drops the waiting query', async () => {
    vi.useFakeTimers()
    const resolver: RecipientDomainResolver = {
      resolveMx: () => new Promise(() => {}),
      resolve4: () => new Promise(() => {}),
      resolve6: () => new Promise(() => {}),
      cancel: vi.fn(),
    }
    const pending = checkRecipientDomain('slow.example', { resolver: () => resolver })
    await vi.advanceTimersByTimeAsync(RECIPIENT_DOMAIN_TIMEOUT_MS)
    expect((await pending).status).toBe('unknown')
    expect(resolver.cancel).toHaveBeenCalled()
  })

  it('asks DNS once per domain while the answer is fresh', async () => {
    const resolver = fakeResolver({ mx: dnsError('ENOTFOUND') })
    let now = 1_000_000
    const options = { resolver: () => resolver, now: () => now }
    await checkRecipientDomain('exmaple.se', options)
    await checkRecipientDomain('exmaple.se', options)
    expect(resolver.calls).toEqual(['mx'])
    // An hour later the domain is asked again.
    now += 60 * 60_000 + 1
    await checkRecipientDomain('exmaple.se', options)
    expect(resolver.calls).toEqual(['mx', 'mx'])
  })

  it('asks again after a minute when the answer was unknown', async () => {
    const resolver = fakeResolver({ mx: dnsError('ESERVFAIL') })
    let now = 1_000_000
    const options = { resolver: () => resolver, now: () => now }
    await checkRecipientDomain('example.se', options)
    now += 30_000
    await checkRecipientDomain('example.se', options)
    expect(resolver.calls).toEqual(['mx'])
    now += 31_000
    await checkRecipientDomain('example.se', options)
    expect(resolver.calls).toEqual(['mx', 'mx'])
  })
})

describe('recipientDomainOf', () => {
  it('takes the domain of an address, lower case', () => {
    expect(recipientDomainOf('Ekonomi@Example.SE')).toBe('example.se')
  })

  it('takes a bare domain as it is', () => {
    expect(recipientDomainOf('example.se')).toBe('example.se')
  })

  it('has no domain for a name without a dot or an IP literal', () => {
    expect(recipientDomainOf('kund@localhost')).toBeNull()
    expect(recipientDomainOf('kund@192.168.0.1')).toBeNull()
  })
})
