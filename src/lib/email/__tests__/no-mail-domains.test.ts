/**
 * Which of a send's domains take no mail, asked all at once within one time
 * budget, and the same asked beside a send that never waits for it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RECIPIENT_DOMAIN_TIMEOUT_MS, checkRecipientDomain, type RecipientDomainCheck } from '@/lib/email/recipient-domain'
import { noMailDomains, noMailDomainsMeanwhile, noMailSentence } from '../no-mail-domains'

const asked = () => vi.mocked(checkRecipientDomain).mock.calls.map(([domain]) => domain)

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(checkRecipientDomain).mockImplementation(async (domain: string) => ({
    domain,
    status: domain.startsWith('dead') ? 'no_mail' : domain.startsWith('unclear') ? 'unknown' : 'ok',
  }))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('noMailDomains', () => {
  it('names the domains that take no mail, each asked once, in the order the addresses come', async () => {
    const found = await noMailDomains(['a@dead-one.se', 'b@fine.se', 'c@DEAD-ONE.se', null, undefined, 'not an address', 'd@dead-two.se'])

    expect(found).toEqual(['dead-one.se', 'dead-two.se'])
    expect(asked()).toEqual(['dead-one.se', 'fine.se', 'dead-two.se'])
  })

  it('says nothing about a domain DNS did not answer clearly for', async () => {
    expect(await noMailDomains(['a@unclear.se'])).toEqual([])
  })

  it('says nothing when the check itself fails', async () => {
    vi.mocked(checkRecipientDomain).mockRejectedValue(new Error('boom'))

    expect(await noMailDomains(['a@dead.se'])).toEqual([])
  })

  it('counts what answered within the one budget and does not wait for the rest', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.mocked(checkRecipientDomain).mockImplementation((domain: string) =>
      domain === 'slow.se' ? new Promise<RecipientDomainCheck>(() => {}) : Promise.resolve({ domain, status: 'no_mail' as const }),
    )
    const found = noMailDomains(['a@slow.se', 'b@dead.se'])
    await vi.advanceTimersByTimeAsync(RECIPIENT_DOMAIN_TIMEOUT_MS)

    expect(await found).toEqual(['dead.se'])
  })

  it('asks nothing when no address has a domain', async () => {
    expect(await noMailDomains([null, ''])).toEqual([])
    expect(asked()).toEqual([])
  })
})

describe('noMailDomainsMeanwhile', () => {
  it('answers what is known when it is read, and never waits', async () => {
    let answer!: (check: RecipientDomainCheck) => void
    vi.mocked(checkRecipientDomain).mockReturnValue(new Promise((resolve) => (answer = resolve)))

    const known = noMailDomainsMeanwhile(['a@dead.se'])
    expect(known()).toEqual([])

    answer({ domain: 'dead.se', status: 'no_mail' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(known()).toEqual(['dead.se'])
  })

  it('names a domain that has answered while another is still being asked', async () => {
    vi.mocked(checkRecipientDomain).mockImplementation((domain: string) =>
      domain === 'slow.se' ? new Promise<RecipientDomainCheck>(() => {}) : Promise.resolve({ domain, status: 'no_mail' as const }),
    )
    const known = noMailDomainsMeanwhile(['a@dead.se', 'b@slow.se'])
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(known()).toEqual(['dead.se'])
  })
})

describe('noMailSentence', () => {
  it('names one domain, or several', () => {
    expect(noMailSentence(['dead.se'], 'invoice')).toBe(
      'the domain dead.se of an address this invoice is emailed to receives no email (DNS has no mail server for it), so the invoice would not arrive there.',
    )
    expect(noMailSentence(['dead.se', 'gone.se'], 'payment confirmation')).toBe(
      'the domains dead.se, gone.se of addresses this payment confirmation is emailed to receive no email (DNS has no mail server for them), so the payment confirmation would not arrive there.',
    )
  })
})
