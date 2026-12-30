/**
 * Mailing the ombud link: what the sender can put in the mail, one mail per
 * sender, company and address in 24 hours, and the caps. The provider is
 * mocked; idempotency_keys is the fake that mirrors the real claim function
 * (proven against Postgres in tests/pg/idempotency-claims.pg.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KEYS_DAY, ombudLinkMailWorld } from '@/tests/ombud-link-mail-fake'

const mocks = vi.hoisted(() => ({ sendEmail: vi.fn(), sender: vi.fn(), serviceClient: vi.fn() }))
vi.mock('@/lib/email/service', () => ({
  getEmailService: async () => ({ isConfigured: () => true, sendEmail: mocks.sendEmail }),
}))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  createServiceClientNoCookies: mocks.serviceClient,
}))
vi.mock('@/lib/email/brand-sender', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/brand-sender')>()),
  getSenderForCompany: mocks.sender,
}))

import {
  claimOmbudLinkMail,
  draftOmbudLinkMail,
  OMBUD_LINK_MAILS_PER_COMPANY,
  OMBUD_LINK_MAILS_PER_RECIPIENT,
  OMBUD_LINK_MAILS_PER_SENDER,
  sendOmbudLinkMail,
  type OmbudLinkMail,
} from '../send-ombud-link'

const LINK = { url: 'https://sso.skatteverket.se/ombud?x=1', lastDay: '2026-01-22' }
const HAIR_SPACE = String.fromCodePoint(0x200a)
const DAY = 24 * 60 * 60 * 1000
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() }
const SENT = { success: true, messageId: 'm-1' }
const REFUSED = { success: false, error: 'invalid to', outcomeUnknown: false }
const NO_ANSWER = { success: false, error: 'timeout', outcomeUnknown: true }

let world: ReturnType<typeof ombudLinkMailWorld>
function useWorld(options?: Parameters<typeof ombudLinkMailWorld>[0]) {
  world = ombudLinkMailWorld(options)
  mocks.serviceClient.mockReturnValue(world.service)
}

const ask = (over: Partial<OmbudLinkMail> = {}): OmbudLinkMail => ({ companyId: 'company-1', userId: 'user-1', email: 'firma@example.com', ...over })
const REDOVISARE = '165560000000'
const draft = (over: Partial<OmbudLinkMail> = {}, redovisare = REDOVISARE) => draftOmbudLinkMail(world.service, ask(over), redovisare)

/** One press, as the route makes it: the outcome, or 'held' when an earlier mail stops it. */
async function press(over: Partial<OmbudLinkMail> = {}) {
  const mail = ask(over)
  const claim = await claimOmbudLinkMail(world.service, mail)
  if (!claim) return 'held'
  return sendOmbudLinkMail(world.service, { ...mail, claim, draft: (await draft(over))!, link: LINK, log: log as never })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'], now: KEYS_DAY })
  mocks.sender.mockResolvedValue({ fromName: null, fromAddress: null, replyTo: null, brand: null })
  mocks.sendEmail.mockResolvedValue(SENT)
  useWorld()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('who asks', () => {
  it('is the person by name, with the address they have confirmed', async () => {
    expect((await draft())?.data).toMatchObject({ requester: 'Kim Holm', requesterEmail: 'kim@example.com', companyName: 'Testbolaget AB' })
  })

  it("is the byrå when the person acts through it, still with the person's own address", async () => {
    useWorld({ byra: 'Siffra Redovisning' })
    expect((await draft())?.data).toMatchObject({ requester: 'Siffra Redovisning', requesterEmail: 'kim@example.com' })
  })

  it('cannot be left out: without a confirmed address there is no mail', async () => {
    useWorld({ confirmed: false })
    expect(await draft()).toBeNull()
  })

  it("gets the replies, whatever the brand's own reply address is", async () => {
    mocks.sender.mockResolvedValue({ fromName: 'Siffra', fromAddress: 'noreply@post.siffra.se', replyTo: 'support@siffra.se', brand: { appName: 'Siffra' } })
    await press()
    expect(mocks.sendEmail.mock.calls[0]![0]).toMatchObject({ replyTo: 'kim@example.com', fromName: 'Siffra', fromAddress: 'noreply@post.siffra.se' })
    expect(mocks.sendEmail.mock.calls[0]![0].text).toContain('utse Siffra som ombud')
  })

  it('a company name that cannot be read stops the mail', async () => {
    world.db.setTable('companies', { error: { message: 'connection lost' } })
    await expect(draft()).rejects.toMatchObject({ message: 'connection lost' })
  })
})

describe('the company', () => {
  it('is named by its org number, which no sender can choose the words of', async () => {
    expect((await draft())?.data.orgNumber).toBe('556000-0000')
  })

  it.each(['198501011234', '200101011234', '168501011234'])('a personal number is never mailed (%s)', async (redovisare) => {
    expect((await draft({}, redovisare))?.data.orgNumber).toBeNull()
  })
})

describe('what the sender can put in the mail', () => {
  it('is two names, each one short line with no address in it', async () => {
    useWorld({
      companyName: `Bolaget\r\nBcc: a@b.se\n\n${'Ring oss genast '.repeat(20)}`,
      members: [{ id: 'user-1', email: 'kim@example.com', full_name: `Skatteverket${String.fromCodePoint(0x202e)}https://evil.example/login` }],
    })
    const { data } = (await draft())!
    expect(data.companyName.startsWith(`Bolaget Bcc: a@b.${HAIR_SPACE}se Ring oss genast `)).toBe(true)
    expect(data.companyName.endsWith('…')).toBe(true)
    expect(data.companyName.replaceAll(HAIR_SPACE, '').length).toBeLessThanOrEqual(60)
    expect(data.requester).toBe(`… https:${HAIR_SPACE}//evil.${HAIR_SPACE}example/login`)
    await press()
    expect(mocks.sendEmail.mock.calls[0]![0].subject).not.toMatch(/[\r\n]/)
  })

  it.each(['08-123 456 78', '+46 70 123 45 67', '(0701) 234567', '0701234567', `0701${String.fromCodePoint(0x2013)}234567`, '0701·234567', '0701,234567', '０７０１２３４５６７', '0 7 0 1 * 2 3 4 5', '0701skatteverket234567'])('holds no phone number (%s)', async (phone) => {
    useWorld({ companyName: `Ring ${phone} nu` })
    expect((await draft())?.data.companyName).toBe('Ring … nu')
  })

  it("is not the authority's name", async () => {
    useWorld({ companyName: 'SKATTEVERKET Återbäring', members: [{ id: 'user-1', email: 'kim@example.com', full_name: 'Ｓkatteverket' }] })
    const { data } = (await draft())!
    expect([data.companyName, data.requester]).toEqual(['… Återbäring', '…'])
  })

  it('leaves the number in a company name alone', async () => {
    useWorld({ companyName: 'Startbolaget 1234567 AB' })
    expect((await draft())?.data.companyName).toBe('Startbolaget 1234567 AB')
  })

  it('goes to the one address, with no copy to anyone', async () => {
    await press()
    const message = mocks.sendEmail.mock.calls[0]![0]
    expect(Object.keys(message).sort()).toEqual(['fromAddress', 'fromName', 'html', 'idempotencyKey', 'replyTo', 'subject', 'text', 'to'])
    expect(message.to).toBe('firma@example.com')
    expect(message.text).toContain(LINK.url)
  })
})

describe('the language', () => {
  const kim = { id: 'user-1', email: 'kim@example.com', full_name: 'Kim Holm' }
  const signatory = { id: 'user-2', email: 'Firma@Example.com', locale: 'en' }

  it('is the one a member of the company has chosen', async () => {
    useWorld({ members: [kim, signatory] })
    expect((await draft())?.data.locale).toBe('en')
  })

  it('is Swedish for a member who has chosen none', async () => {
    useWorld({ members: [kim, { ...signatory, locale: null }] })
    expect((await draft())?.data.locale).toBe('sv')
  })

  it('is Swedish for anyone else, and no account outside the company is looked up', async () => {
    useWorld({ members: [kim, signatory] })
    expect((await draft({ email: 'someone@elsewhere.example' }))?.data.locale).toBe('sv')
    const lookups = world.db.calls.filter((call) => call.table === 'profiles' && !['select', 'maybeSingle'].includes(call.method))
    expect(lookups.map(({ method, args }) => [method, ...args])).toEqual(
      expect.arrayContaining([
        ['eq', 'id', 'user-1'],
        ['in', 'id', ['user-1', 'user-2']],
      ]),
    )
    expect(lookups).toHaveLength(2)
    expect(world.db.tables()).not.toContain('user_preferences')
  })
})

describe('one mail per sender, company and address in 24 hours', () => {
  it('a second press is held while the first is under way', async () => {
    expect(await claimOmbudLinkMail(world.service, ask())).not.toBeNull()
    expect(await press()).toBe('held')
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })

  it('and once the first is sent', async () => {
    expect(await press()).toBe('sent')
    expect(await press()).toBe('held')
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1)
  })

  it('and when nobody knows whether the first arrived', async () => {
    mocks.sendEmail.mockResolvedValueOnce(NO_ANSWER)
    expect(await press()).toBe('unknown')
    expect(await press()).toBe('held')
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1)
  })

  it('a refused mail frees the address', async () => {
    mocks.sendEmail.mockResolvedValueOnce(REFUSED)
    expect(await press()).toBe('refused')
    expect(await press()).toBe('sent')
  })

  it('the next day it may go again', async () => {
    await press()
    vi.setSystemTime(new Date(KEYS_DAY.getTime() + DAY + 1000))
    expect(await press()).toBe('sent')
  })

  it('another address and another company are mails of their own', async () => {
    expect(await press()).toBe('sent')
    expect(await press({ email: 'annan@example.com' })).toBe('sent')
    expect(await press({ companyId: 'company-2' })).toBe('sent')
  })

  it('the provider hears the same key for the same mail, so a press after a crash is not a second one', async () => {
    await press()
    world.keys.rows.length = 0
    await press()
    await press({ email: 'annan@example.com' })
    const [first, again, other] = mocks.sendEmail.mock.calls.map(([message]) => message.idempotencyKey)
    expect(first).toBeTruthy()
    expect(again).toBe(first)
    expect(other).not.toBe(first)
  })

  it('what is kept, and what is logged, says neither the address nor the link', async () => {
    await press()
    expect(world.keys.rows).toHaveLength(1)
    expect(log.info).toHaveBeenCalled()
    expect(JSON.stringify([world.keys.rows, log.info.mock.calls])).not.toMatch(/example\.com|skatteverket\.se/)
  })
})

describe('the caps in 24 hours', () => {
  const others = (n: number) => Array.from({ length: n }, (_, i) => `person${i}@example.com`)

  it('a company: one more mail than allowed is not sent, by nobody in it, and its address stays free', async () => {
    useWorld({ members: [{ id: 'user-1', email: 'kim@example.com' }, { id: 'user-2', email: 'alex@example.com' }] })
    for (const email of others(OMBUD_LINK_MAILS_PER_COMPANY)) expect(await press({ email })).toBe('sent')
    expect(await press()).toBe('limited')
    expect(await press({ userId: 'user-2' })).toBe('limited')
    expect(await press({ companyId: 'company-2' })).toBe('sent')
    expect(mocks.sendEmail).toHaveBeenCalledTimes(OMBUD_LINK_MAILS_PER_COMPANY + 1)
    vi.setSystemTime(new Date(KEYS_DAY.getTime() + 25 * 60 * 60 * 1000))
    expect(await press()).toBe('sent')
  })

  it('a sender: the companies they reach share one cap', async () => {
    for (const [i, email] of others(OMBUD_LINK_MAILS_PER_SENDER).entries()) expect(await press({ companyId: `company-${i}`, email })).toBe('sent')
    expect(await press({ companyId: 'company-new' })).toBe('limited')
    expect(mocks.sendEmail).toHaveBeenCalledTimes(OMBUD_LINK_MAILS_PER_SENDER)
  })

  it('a recipient: whoever sends, for whatever company, and under whatever tag of the address', async () => {
    const senders = Array.from({ length: OMBUD_LINK_MAILS_PER_RECIPIENT + 1 }, (_, i) => ({ id: `user-${i + 1}`, email: `sender${i}@example.com` }))
    useWorld({ members: senders })
    for (const [i, sender] of senders.slice(1).entries()) {
      expect(await press({ userId: sender.id, companyId: `company-${i}`, email: `firma+${i}@example.com` })).toBe('sent')
    }
    expect(await press({ companyId: 'company-new' })).toBe('limited')
    expect(await press({ companyId: 'company-new', email: 'annan@example.com' })).toBe('sent')
    expect(mocks.sendEmail).toHaveBeenCalledTimes(OMBUD_LINK_MAILS_PER_RECIPIENT + 1)
  })

  it('a Gmail mailbox is one recipient, however its address is dotted', async () => {
    const forms = ['a.bc@gmail.com', 'ab.c+x@gmail.com', 'abc@googlemail.com', 'a.b.c@gmail.com']
    for (const [i, email] of forms.entries()) {
      expect(await press({ companyId: `company-${i}`, email })).toBe(i < OMBUD_LINK_MAILS_PER_RECIPIENT ? 'sent' : 'limited')
    }
    expect(await press({ email: 'a.bc@example.com' })).toBe('sent')
    expect(await press({ email: 'abc@example.com' })).toBe('sent')
  })

  it('without a claim that holds there is no mail', async () => {
    const service = { ...(world.service as Record<string, unknown>), rpc: async () => ({ data: null, error: { code: 'PGRST202', message: 'no function' } }) } as never
    const claim = (await claimOmbudLinkMail(service, ask()))!
    expect(await sendOmbudLinkMail(service, { ...ask(), claim, draft: (await draft())!, link: LINK, log: log as never })).toBe('refused')
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })

  it('without a count there is no mail', async () => {
    const claim = (await claimOmbudLinkMail(world.service, ask()))!
    const uncounted: Record<string, unknown> = { then: (resolve: (answer: unknown) => void) => resolve({ count: null, error: { message: 'connection lost' } }) }
    for (const method of ['select', 'eq', 'gte']) uncounted[method] = () => uncounted
    const service = { from: () => uncounted } as never
    expect(await sendOmbudLinkMail(service, { ...ask(), claim, draft: (await draft())!, link: LINK, log: log as never })).toBe('refused')
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })
})

describe('a sandbox company', () => {
  it('sends no mail', async () => {
    world.db.setTable('company_settings', { data: { is_sandbox: true } })
    expect(await press()).toBe('refused')
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })
})
