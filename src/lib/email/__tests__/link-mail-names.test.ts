/**
 * The mails with a link that reach somebody outside the sender's company (an
 * invitation, a document or payments to sign, what a client should connect, a
 * payslip, an answer or a question to an employee, a byrå's ask): a name in
 * them is text, whatever its owner wrote as it. What the sender writes to the
 * reader, such as a signing request's message, is no name and is left as it is.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/email/service', () => ({ getEmailService: async () => ({ isConfigured: () => true, sendEmail: mocks.sendEmail }) }))
vi.mock('@/lib/email/company-email-service', () => ({ getCompanyEmailService: async () => ({ isConfigured: () => true, sendEmail: mocks.sendEmail }) }))
vi.mock('@/lib/email/brand-sender', () => {
  const sender = { fromName: null, fromAddress: null, replyTo: null, brand: { appName: 'Accounted' } }
  return {
    getBaseUrlForBrand: () => 'https://app.example.com',
    getBaseUrlForCompany: async () => 'https://app.example.com',
    getSenderForBrand: () => sender,
    getSenderForCompany: async () => sender,
  }
})
vi.mock('@/lib/branding/resolve', () => ({ resolveBrandForTeam: async () => null }))
vi.mock('@/lib/domains/trusted-app-origin', () => ({ getCanonicalAppOrigin: () => 'https://app.example.com' }))
vi.mock('@/lib/notifications/member-email', () => ({ resolveMemberEmails: async () => new Map([['owner-1', 'anna@example.com']]) }))
vi.mock('@/lib/email/signing-mail-sender', () => ({
  resolveSigningMailIdentity: async () => ({ from: null, fromName: null, fromAddress: null, replyTo: null, platformName: 'Accounted', logo: null }),
}))

import { createIdempotencyKeysFake } from '@/tests/idempotency-fake'
import { sendClientLinkDoneMail, sendClientLinkInviteMail, sendClientLinkReminderMail } from '@/lib/clients/connect-link/mail'
import { sendBankConnectInviteMail } from '../send-bank-connect-invite'
import { buildPayslipLinkEmail } from '@/lib/salary/payslips/email-template'
import { sendByraPayRequestMail } from '../send-byra-pay-request'
import { sendCompanyInviteMail } from '../send-company-invite'
import { sendEmployeeBackQuestionMail } from '../send-employee-back-question'
import { sendEmployeeExpenseDecisionMail } from '../send-employee-expense-decision'
import { sendEmployeeLoginInviteMail } from '../send-employee-login-invite'
import { sendPaymentSigningRequestMail } from '../send-payment-signing-request'
import { sendSigningCompletedMail } from '../send-signing-completed'
import { sendSigningRequestMail } from '../send-signing-request'
import { sendTakeInRequestMail } from '../send-take-in-request'
import { sendTeamInviteMail } from '../send-team-invite'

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
    sendPaymentSigningRequestMail({ ...common, ...names, orderCount: 1, totalAmount: 100, currency: 'SEK', expiresAt: '2026-01-15T12:00:00Z', note: null, bankIdLimit: null }),
  'company invite': (names) => sendCompanyInviteMail({ ...common, companyName: names.companyName, inviterEmail: names.requester, token: 'tok', appOrigin: 'https://app.example.com' }),
  'employee invite': (names) => sendEmployeeLoginInviteMail({ ...common, companyName: names.companyName, token: 'tok' }),
  'expenses invite': (names) => sendEmployeeLoginInviteMail({ ...common, companyName: names.companyName, token: 'tok', expensesOnly: true }),
  'expense decision': (names) =>
    sendEmployeeExpenseDecisionMail({ ...common, companyName: names.companyName, to: 'anna@example.com', decision: 'approved', what: names.requester, amount: 100, note: null }),
  'signing request': (names) => sendSigningRequestMail({ ...common, ...names, title: `Avtal ${names.companyName}`, expiresAt: '2026-01-15T12:00:00Z', message: null }),
  'signed copy': (names) =>
    sendSigningCompletedMail({
      ...common,
      companyName: names.companyName,
      title: `Avtal ${names.companyName}`,
      completedAt: '2026-01-15T12:00:00Z',
      signers: [{ name: 'Anna Andersson', role: names.requester, signedAt: '2026-01-15T12:00:00Z' }],
      verifyUrl: 'https://app.example.com/verifiera',
      recipients: ['anna@example.com'],
      pdf: { filename: 'avtal.pdf', bytes: new Uint8Array() },
    }),
  payslip: async (names) =>
    mocks.sendEmail(
      buildPayslipLinkEmail({
        employeeFirstName: names.requester,
        companyName: names.companyName,
        periodYear: 2026,
        periodMonth: 1,
        paymentDate: '2026-01-25',
        url: URL,
      }),
    ),
  'take-in': (names) => sendTakeInRequestMail(profileNamed(names), { ...common, companyName: names.companyName, byraName: names.requester, requesterId: 'user-1' }),
  'pay request': (names) =>
    sendByraPayRequestMail(profileNamed(names), {
      ...common,
      byraName: names.requester,
      requesterId: 'user-1',
      recipients: ['anna@example.com'],
      testEndsAt: null,
      chargeFrom: null,
      reminder: false,
    }),
}

/** A database whose company, and the person who asks, carry these names. */
function profileNamed(names: Names) {
  const row = { company_name: names.companyName, name: names.companyName, full_name: names.requester, email: null }
  return {
    from: (table: string) => {
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: async () => ({ data: row, error: null }),
        then: (resolve: (answer: unknown) => void) => resolve({ data: table === 'company_members' ? [{ user_id: 'owner-1' }] : [row], error: null }),
      }
      return query
    },
  } as never
}

beforeEach(() => {
  mocks.sendEmail.mockReset().mockResolvedValue({ success: true, messageId: 'm-1' })
})

describe.each(Object.entries(MAILS))('the %s mail', (_kind, send) => {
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

describe('the team invitation', () => {
  it('names the person who invites, and links only to the app', async () => {
    await sendTeamInviteMail({ teamId: 'team-1', email: 'anna@example.com', inviterEmail: 'www.evil.example/login@byran.example', token: 'tok' })
    const { html, text } = mocks.sendEmail.mock.calls[0]![0]
    for (const part of [html, text]) expect(part).not.toContain('evil.example')
    expect(text).toContain('https://app.example.com/invite/tok')
  })
})

describe('the question to an employee whose absence has ended', () => {
  it('names the employer, and links only to the app', async () => {
    await sendEmployeeBackQuestionMail({ ...common, companyName: `Bolaget ${EVIL}`, to: 'anna@example.com', requestId: 'req-1', lastDay: '2026-12-11', day: '2026-12-14' })
    const { html, text } = mocks.sendEmail.mock.calls[0]![0]
    for (const part of [html, text]) {
      expect(part).toContain('Bolaget')
      expect(part).not.toMatch(/evil\.example|:\/\/evil/)
    }
    expect(text).toContain('https://app.example.com/anstalld')
  })
})

describe('the company invitation', () => {
  it('shows a name with markup in it as it is written', async () => {
    await sendCompanyInviteMail({ ...common, companyName: 'Bygg <b>&</b> Co', inviterEmail: 'kim@example.com', token: 'tok', appOrigin: 'https://app.example.com' })
    expect(mocks.sendEmail.mock.calls[0]![0].html).toContain('Bygg &lt;b&gt;&amp;&lt;/b&gt; Co')
  })
})

describe('the signing mails', () => {
  const title = 'Årsredovisning 2025-01-01 - 2025-12-31'

  it("keep the document's title whole, dates included", async () => {
    await sendSigningRequestMail({ ...common, companyName: 'Bolaget AB', requester: 'Kim', title, expiresAt: '2026-01-15T12:00:00Z', message: null })
    expect(mocks.sendEmail.mock.calls[0]![0]).toMatchObject({ subject: `Signera: ${title}`, text: expect.stringContaining(title) })
  })

  it("leave the sender's own message as it is written", async () => {
    const message = 'Läs mer på https://bolaget.example/avtal eller ring 08-123 456 78.'
    await sendSigningRequestMail({ ...common, companyName: 'Bolaget AB', requester: 'Kim', title, expiresAt: '2026-01-15T12:00:00Z', message })
    expect(mocks.sendEmail.mock.calls[0]![0].text).toContain(message)
  })
})
