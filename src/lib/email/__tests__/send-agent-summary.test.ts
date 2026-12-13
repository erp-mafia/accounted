import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  sendEmail: vi.fn(),
  isConfigured: vi.fn(() => true),
  getSenderForCompany: vi.fn(),
  checkRateLimit: vi.fn(),
  getUserById: vi.fn(),
}))

vi.mock('@/lib/email/service', () => ({
  getEmailService: async () => ({ sendEmail: mocks.sendEmail, isConfigured: mocks.isConfigured }),
}))
vi.mock('@/lib/email/brand-sender', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/brand-sender')>()),
  getSenderForCompany: mocks.getSenderForCompany,
}))
vi.mock('@/lib/auth/rate-limit-http', () => ({ checkRateLimit: mocks.checkRateLimit }))
vi.mock('@/lib/branding/service', () => ({
  getBranding: () => ({ appName: 'Accounted', appUrl: 'https://app.accounted.example' }),
}))

import { createLogger } from '@/lib/logger'
import { AGENT_SUMMARIES_PER_DAY, foreignLink, sendAgentSummary } from '../send-agent-summary'

const APP = 'https://app.accounted.example'
const NO_BRAND = { fromName: null, fromAddress: null, replyTo: null, brand: null }

const service = {
  auth: { admin: { getUserById: mocks.getUserById } },
  from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: { name: 'Exempel AB' }, error: null }) }) }) }),
} as never

const send = (overrides: Record<string, unknown> = {}) =>
  sendAgentSummary(service, {
    companyId: 'company-1',
    userId: 'user-1',
    subject: 'Dagens bokföring',
    body: '3 förslag väntar.\nInga öppna frågor.',
    connectionName: 'Claude',
    log: createLogger('test'),
    ...overrides,
  })
const mail = (call = 0) => mocks.sendEmail.mock.calls[call][0]

beforeEach(() => {
  vi.clearAllMocks()
  vi.useRealTimers()
  mocks.isConfigured.mockReturnValue(true)
  mocks.sendEmail.mockResolvedValue({ success: true, messageId: 'm-1' })
  mocks.getSenderForCompany.mockResolvedValue(NO_BRAND)
  mocks.checkRateLimit.mockResolvedValue({ ok: true })
  mocks.getUserById.mockResolvedValue({
    data: { user: { email: 'anna@egen-doman.example', email_confirmed_at: '2026-01-01T00:00:00Z' } },
    error: null,
  })
})

describe('sendAgentSummary', () => {
  it('mails the login address alone, whatever provider it is at', async () => {
    expect(await send()).toEqual({ outcome: 'sent' })
    expect(mocks.getUserById).toHaveBeenCalledWith('user-1')
    expect(mail()).toMatchObject({ to: 'anna@egen-doman.example', subject: 'Exempel AB: Dagens bokföring' })
    expect(mail().cc).toBeUndefined()
    expect(mail().bcc).toBeUndefined()
  })

  it('says that the AI wrote it, above the text, in both parts of the mail', async () => {
    await send()
    for (const part of [mail().html, mail().text] as string[]) {
      expect(part).toContain('Skrivet av din AI-assistent (Claude) om Exempel AB. Accounted har inte granskat texten.')
      expect(part.indexOf('Skrivet av')).toBeLessThan(part.indexOf('3 förslag väntar.'))
      expect(part).toContain(APP)
    }
  })

  it('shows the text as typed: markup is escaped and line breaks are kept', async () => {
    await send({ body: 'Rad 1\n<a href="x">klicka</a> & <img src=x>' })
    expect(mail().html).toContain('Rad 1<br>&lt;a href=&quot;x&quot;&gt;klicka&lt;/a&gt; &amp; &lt;img src=x&gt;')
    expect(mail().html).not.toContain('<img')
  })

  it('keeps the subject one line', async () => {
    await send({ subject: 'Dagens\r\nBcc: annan@example.com' })
    expect(mail().subject).toBe('Exempel AB: Dagens Bcc: annan@example.com')
  })

  it('sends in the name of the brand, with its own domain on the button', async () => {
    mocks.getSenderForCompany.mockResolvedValue({
      fromName: 'Byrån',
      fromAddress: 'noreply@byran.example',
      replyTo: 'hej@byran.example',
      brand: { appName: 'Byrån', domain: 'app.byran.example' },
    })
    await send({ body: 'Se https://app.byran.example/pending' })
    expect(mail()).toMatchObject({ fromName: 'Byrån', fromAddress: 'noreply@byran.example', replyTo: 'hej@byran.example' })
    expect(mail().html).toContain('href="https://app.byran.example"')
    expect(mail().html).toContain('Byrån har inte granskat texten.')
    expect(mail().html).not.toContain('Accounted')
  })

  it.each([
    ['an address nobody has confirmed', { email: 'nagon@annan.example', email_confirmed_at: null }],
    ['no address', { email: undefined, email_confirmed_at: '2026-01-01T00:00:00Z' }],
    ['no such user', null],
  ])('sends nothing with %s', async (_case, user) => {
    mocks.getUserById.mockResolvedValue({ data: { user }, error: null })
    expect(await send()).toEqual({ outcome: 'no_address' })
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })

  it('throws when the address cannot be read, instead of saying there is none', async () => {
    mocks.getUserById.mockResolvedValue({ data: { user: null }, error: new Error('auth down') })
    await expect(send()).rejects.toThrow('auth down')
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })

  it('refuses a link out of the app, in the text or the subject, before it costs a mail', async () => {
    expect(await send({ body: 'Logga in på https://accounted.example.evil.test/login.' })).toEqual({
      outcome: 'foreign_link',
      link: 'https://accounted.example.evil.test/login',
    })
    expect(await send({ subject: 'www.evil.test' })).toMatchObject({ outcome: 'foreign_link' })
    expect(mocks.checkRateLimit).not.toHaveBeenCalled()
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })

  it('stops at the daily limit, counted per person and company', async () => {
    mocks.checkRateLimit.mockResolvedValue({ ok: false })
    expect(await send()).toEqual({ outcome: 'rate_limited' })
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ identifier: 'user-1:company-1', maxRequests: AGENT_SUMMARIES_PER_DAY, windowMs: 86_400_000 }),
    )
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })

  it('gives a repeated call the same provider key, and the same text the next day another', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-14T06:00:00Z'))
    await send()
    await send()
    vi.setSystemTime(new Date('2026-12-15T05:59:00Z'))
    await send()
    const keys = mocks.sendEmail.mock.calls.map(([options]) => options.idempotencyKey as string)
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/)
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).not.toBe(keys[0])
  })

  it('tells a refused mail from one that may have gone out', async () => {
    mocks.sendEmail.mockResolvedValueOnce({ success: false, error: 'bad', outcomeUnknown: false })
    expect(await send()).toEqual({ outcome: 'refused' })
    mocks.sendEmail.mockResolvedValueOnce({ success: false, error: 'timeout', outcomeUnknown: true })
    expect(await send()).toEqual({ outcome: 'unknown' })
    mocks.sendEmail.mockResolvedValueOnce({ success: false, error: 'cannot tell' })
    expect(await send()).toEqual({ outcome: 'unknown' })
  })

  it('says so when the installation has no mail service, and reads nothing', async () => {
    mocks.isConfigured.mockReturnValue(false)
    expect(await send()).toEqual({ outcome: 'unavailable' })
    expect(mocks.getUserById).not.toHaveBeenCalled()
  })
})

describe('foreignLink', () => {
  it.each([
    ['no link at all, only names and amounts', 'Faktura 12 från Byggvaror.se AB, 1.250,00 kr. Klart!'],
    ['the app, with a path and a full stop', `Godkänn dem på ${APP}/pending.`],
    ['the app in brackets', `(${APP})`],
  ])('lets through %s', (_case, text) => {
    expect(foreignLink(text, [APP])).toBeNull()
  })

  it.each([
    ['another site', 'http://evil.test/x'],
    ['the app as the user part of another host', `${APP}@evil.test/`],
    ['the app as a subdomain of another host', `${APP}.evil.test`],
    ['another port', `${APP}:8443/x`],
    ['capitals', 'HTTPS://EVIL.test'],
    ['an address that cannot be read', 'https://%%%'],
  ])('stops %s', (_case, text) => {
    expect(foreignLink(`Se ${text} nu`, [APP])).not.toBeNull()
  })
})
