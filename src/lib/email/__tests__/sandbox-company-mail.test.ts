import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

/**
 * A sandbox company (the public demo, a byrå's test client) sends no mail,
 * whichever mail it is. Every sender here answers what it answers on an
 * installation without a mail service, which its caller already shows: an
 * invitation hands the link back instead.
 */
const mocks = vi.hoisted(() => ({ sendEmail: vi.fn(), serviceClient: vi.fn(), getUserById: vi.fn() }))
vi.mock('@/lib/email/service', () => ({
  getEmailService: async () => ({ isConfigured: () => true, sendEmail: mocks.sendEmail }),
}))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  createServiceClientNoCookies: mocks.serviceClient,
}))
vi.mock('@/lib/email/brand-sender', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/brand-sender')>()),
  getSenderForCompany: async () => ({ fromName: null, fromAddress: null, replyTo: null, brand: null }),
  getBaseUrlForCompany: async () => 'https://app.example',
}))
vi.mock('@/lib/auth/rate-limit-http', () => ({ checkRateLimit: async () => ({ ok: true }) }))

import { sendAgentSummary } from '../send-agent-summary'
import { sendAttestBatchMail, sendAttestNoticeMail } from '../send-attest-batch'
import { sendAttestDecisionMail } from '../send-attest-decision'
import { sendAttestRequestMail } from '../send-attest-request'
import { sendCompanyInviteMail } from '../send-company-invite'
import { sendEmployeeBackQuestionMail } from '../send-employee-back-question'
import { sendEmployeeExpenseDecisionMail } from '../send-employee-expense-decision'
import { employeeLoginInviteUrl, sendEmployeeLoginInviteMail } from '../send-employee-login-invite'
import { sendEmployeeReportsWaitingMail } from '../send-employee-reports-waiting'
import { sendTakeInRequestMail } from '../send-take-in-request'

const db = createTableMockSupabase({
  company_members: { data: [{ user_id: 'owner-1' }] },
  profiles: [{ data: [{ id: 'owner-1', email: 'anna@example.com', deleted_at: null }] }, { data: { full_name: 'Kim', email: null } }],
  companies: { data: { name: 'Testbolaget AB' } },
})
const service = Object.assign(db.supabase, { auth: { ...db.supabase.auth, admin: { getUserById: mocks.getUserById } } }) as never
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never
const companyId = 'company-1'
const to = 'anna@example.com'
const invoice = { supplierName: 'Möbelfirman AB', invoiceNumber: '1', arrivalNumber: 7, total: 100, currency: 'SEK', dueDate: '2026-11-05' }

/** Each sender, with what it answers in a sandbox and when the flag could not be read (a later try may go through). */
const SENDERS: Array<[name: string, send: () => Promise<unknown>, sandbox: unknown, unread: unknown]> = [
  [
    'the invitation to a company',
    () => sendCompanyInviteMail({ companyId, companyName: 'Testbolaget AB', email: to, inviterEmail: 'kim@example.com', token: 'tok', appOrigin: 'https://app.example', log }),
    { inviteUrl: 'https://app.example/invite/tok', emailSent: false },
    { inviteUrl: 'https://app.example/invite/tok', emailSent: false },
  ],
  [
    'the invitation of an employee',
    () => sendEmployeeLoginInviteMail({ companyId, companyName: 'Testbolaget AB', email: to, token: 'tok', log }),
    { inviteUrl: employeeLoginInviteUrl('tok'), emailSent: false },
    { inviteUrl: employeeLoginInviteUrl('tok'), emailSent: false },
  ],
  [
    'the attest request',
    () => sendAttestRequestMail({ companyId, email: to, log, data: { ...invoice, companyName: 'Testbolaget AB', registeredBy: null, approveUrl: 'https://app.example/a', rejectUrl: 'https://app.example/r', expiresAt: '2026-12-31T00:00:00Z' } }),
    { emailSent: false },
    { emailSent: false },
  ],
  [
    'the attest decision',
    () => sendAttestDecisionMail({ companyId, email: to, log, data: { companyName: 'Testbolaget AB', attesterName: 'Kim', invoices: [{ ...invoice, decision: 'approved', comment: null }], listUrl: 'https://app.example/l', reason: 'registrant' } }),
    { emailSent: false },
    { emailSent: false },
  ],
  [
    'the batched attest mail',
    () => sendAttestBatchMail({ companyId, email: to, log, data: { kind: 'request', companyName: 'Testbolaget AB', invoices: [invoice], registeredBy: null, url: 'https://app.example/l' } }),
    { outcome: 'unavailable' },
    { outcome: 'refused' },
  ],
  [
    'the attest notice',
    () => sendAttestNoticeMail({ companyId, email: to, log, data: { kind: 'overdue', companyName: 'Testbolaget AB', invoices: [invoice], url: 'https://app.example/l', reason: 'registrant' } }),
    { outcome: 'unavailable' },
    { outcome: 'refused' },
  ],
  [
    'the employee reports waiting',
    () => sendEmployeeReportsWaitingMail({ companyId, companyName: 'Testbolaget AB', recipients: [to], waiting: { expenses: 1, absence: 0, workedHours: 0, payInputs: 0 }, newCount: 1, day: '2026-12-21', log }),
    { sent: 0, failed: 0 },
    { sent: 0, failed: 1 },
  ],
  [
    'the decision on an expense',
    () => sendEmployeeExpenseDecisionMail({ companyId, to, companyName: 'Testbolaget AB', decision: 'approved', what: null, amount: 100, note: null, log }),
    { emailSent: false },
    { emailSent: false },
  ],
  [
    'the question whether an employee is back',
    () => sendEmployeeBackQuestionMail({ companyId, companyName: 'Testbolaget AB', to, requestId: 'req-1', lastDay: '2026-12-18', day: '2026-12-21', log }),
    { emailSent: false },
    { emailSent: false },
  ],
  [
    'the ask to take a company in',
    () => sendTakeInRequestMail(service, { companyId, companyName: 'Testbolaget AB', byraName: 'Byrån', requesterId: 'user-2', log }),
    { emailSent: false },
    { emailSent: false },
  ],
  [
    'the summary an AI assistant mails',
    () => sendAgentSummary(service, { companyId, userId: 'owner-1', subject: 'Dagens bokföring', body: '3 förslag väntar.', connectionName: null, log }),
    { outcome: 'unavailable' },
    { outcome: 'refused' },
  ],
]

beforeEach(() => {
  vi.clearAllMocks()
  db.reset()
  mocks.serviceClient.mockReturnValue(db.supabase)
  mocks.sendEmail.mockResolvedValue({ success: true, messageId: 'm-1' })
  mocks.getUserById.mockResolvedValue({ data: { user: { email: to, email_confirmed_at: '2026-01-01T00:00:00Z' } }, error: null })
})

describe('a mail that concerns a sandbox company', () => {
  it.each(SENDERS)('%s is not sent', async (_name, send, sandbox) => {
    db.setTable('company_settings', { data: { is_sandbox: true } })
    expect(await send()).toEqual(sandbox)
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })

  it.each(SENDERS)('%s is not sent either when the flag cannot be read, and may be tried again', async (_name, send, _sandbox, unread) => {
    db.setTable('company_settings', { error: { message: 'connection lost' } })
    expect(await send()).toEqual(unread)
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })

  it.each(SENDERS)('%s goes out for a real company', async (_name, send) => {
    db.setTable('company_settings', { data: { is_sandbox: false } })
    await send()
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1)
    expect(mocks.sendEmail.mock.calls[0]![0]).toMatchObject({ to })
  })
})
