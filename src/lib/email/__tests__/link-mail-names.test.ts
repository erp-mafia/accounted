/**
 * The mails with a link to the bank, to what a client should connect, or to
 * payments to sign: a name in them is text, whatever its owner wrote as it.
 * What the sender writes to the reader, a client link's or a payment link's
 * message, is no name and is left as it is.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/email/service', () => ({ getEmailService: async () => ({ isConfigured: () => true, sendEmail: mocks.sendEmail }) }))
vi.mock('@/lib/email/brand-sender', () => ({
  getBaseUrlForCompany: async () => 'https://app.example.com',
  getSenderForCompany: async () => ({ fromName: null, fromAddress: null, replyTo: null, brand: { appName: 'Accounted' } }),
}))

import { createIdempotencyKeysFake } from '@/tests/idempotency-fake'
import { sendClientLinkDoneMail, sendClientLinkInviteMail, sendClientLinkReminderMail } from '@/lib/clients/connect-link/mail'
import { sendBankConnectInviteMail } from '../send-bank-connect-invite'
import { sendPaymentSigningRequestMail } from '../send-payment-signing-request'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never
const URL = 'https://app.example.com/lank/abc'
const EVIL = 'https://evil.example/login'
const common = { companyId: 'company-1', email: 'anna@example.com', url: URL, log }

type Names = { companyName: string; requester: string }
const MAILS: Record<string, (names: Names) => Promise<unknown>> = {
  bank: (names) => {
    const keys = createIdempotencyKeysFake()
    const service = { from: keys.table, rpc: keys.rpc } as never
    return sendBankConnectInviteMail(service, { ...common, ...names, userId: 'user-1', bic: null, replaceConnectionId: null, bankName: names.requester, offerPayments: true })
  },
  client: (names) => sendClientLinkInviteMail({ ...common, ...names, steps: ['bank'], note: null, expiresAt: '2026-01-15T12:00:00Z' }),
  'client reminder': (names) => sendClientLinkReminderMail({ ...common, ...names, remaining: ['bank'], expiresAt: '2026-01-15T12:00:00Z' }),
  'client done': (names) =>
    sendClientLinkDoneMail({ auth: { admin: { getUserById: async () => ({ data: { user: { email: 'byra@example.com' } } }) } } } as never, {
      link: { company_id: 'company-1', created_by: 'user-1' },
      companyName: names.companyName,
      person: null,
      doneSteps: ['bank'],
      skatteverketWaiting: false,
      assessmentLeft: false,
      log,
    }),
  payment: (names) =>
    sendPaymentSigningRequestMail({ ...common, ...names, orderCount: 1, totalAmount: 100, currency: 'SEK', expiresAt: '2026-01-15T12:00:00Z', note: null }),
}

beforeEach(() => {
  mocks.sendEmail.mockReset().mockResolvedValue({ success: true, messageId: 'm-1' })
})

describe.each(Object.entries(MAILS))('the %s link mail', (_kind, send) => {
  async function mailed(names: Names): Promise<{ subject: string; html: string; text: string }> {
    await send(names)
    return mocks.sendEmail.mock.calls[0]![0]
  }

  it('holds no address a mail client makes a link of, but its own', async () => {
    const { subject, html, text } = await mailed({ companyName: `Bolaget ${EVIL}`, requester: 'www.evil.example' })
    for (const part of [subject, html, text]) expect(part).not.toMatch(/evil\.example|:\/\/evil/)
    expect(subject).toContain('Bolaget')
    expect(text).toContain('https://app.example.com/')
  })

  it('keeps a name on one line, with no phone number to call', async () => {
    const { subject, text } = await mailed({ companyName: 'Bolaget\r\nRing 08-123 456 78', requester: 'Kim' })
    expect(subject).not.toMatch(/[\r\n]/)
    expect(text).toContain('Bolaget Ring …')
  })

  it('leaves an ordinary name as it is written', async () => {
    const { text } = await mailed({ companyName: 'Åkes Bygg & Co AB', requester: 'Byrån i Malmö AB' })
    expect(text).toContain('Åkes Bygg & Co AB')
  })
})
