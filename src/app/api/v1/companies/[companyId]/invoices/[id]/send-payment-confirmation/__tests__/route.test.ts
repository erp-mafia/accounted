/**
 * POST /api/v1/companies/:companyId/invoices/:id/send-payment-confirmation
 * (operation invoices.send-payment-confirmation): the invoice page's
 * betalningsbekräftelse through the v1 door, the step that emails a
 * kontantfaktura issued with mark-sent and paid_at_issue. The rules are the
 * page's own (lib/invoices/payment-confirmation-send.ts, pinned in depth by
 * the dashboard route's tests); these pin the door: the scope, the
 * envelope, the sandbox, free-email and paid refusals, and a dry run that
 * sends and claims nothing.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createTableMockSupabase,
  makeCompanySettings,
  makeCustomer,
  makeInvoice,
  type TableMockResult,
} from '@/tests/helpers'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }), isMembershipDormant: () => false }
})
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

const isSandboxMock = vi.fn()
vi.mock('@/lib/sandbox/guard', async () => {
  const actual = await vi.importActual<typeof import('@/lib/sandbox/guard')>('@/lib/sandbox/guard')
  return { ...actual, isSandboxCompany: (...a: unknown[]) => isSandboxMock(...a) }
})
// Every plan emails; the month's free emails are their own tests (lib/usage).
vi.mock('@/lib/usage/free-email', () => import('@/tests/free-email-fake'))
const sendEmailMock = vi.fn()
vi.mock('@/lib/email/service', () => ({
  getEmailService: () => ({ sendEmail: (...a: unknown[]) => sendEmailMock(...a), isConfigured: () => true }),
}))
vi.mock('@/lib/email/invoice-sender', () => ({ resolveInvoiceSender: vi.fn().mockResolvedValue(undefined) }))
const renderMock = vi.fn()
vi.mock('@/lib/invoices/render-invoice-pdf', () => ({
  renderInvoicePdfBuffer: (...a: unknown[]) => renderMock(...a),
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { claimFreeEmails, freeEmailLimitRefusal, releaseFreeEmails } from '@/lib/usage/free-email'
import { checkRecipientDomain } from '@/lib/email/recipient-domain'
import { POST } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

function makeClient(byTable: Record<string, TableMockResult | TableMockResult[]>) {
  const { supabase, calls } = createTableMockSupabase(byTable)
  return Object.assign(supabase, { calls })
}

const WRITES = new Set(['insert', 'update', 'upsert', 'delete'])

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const INVOICE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const MEMBER = { data: { company_id: COMPANY_ID, role: 'member' }, error: null }
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/invoices`

const customer = makeCustomer({ id: 'cust-1', name: 'Kund AB', email: 'kund@test.se', language: 'sv' })
const company = makeCompanySettings({ company_name: 'Acme AB', email: 'faktura@acme.se', bankgiro: '123-4567' })
function invoice(overrides: Record<string, unknown> = {}) {
  return makeInvoice({
    id: INVOICE_ID,
    invoice_number: '2026-0042',
    status: 'paid',
    paid_amount: 12500,
    remaining_amount: 0,
    customer,
    items: [],
    ...overrides,
  })
}

function request(id: string, query = ''): Request {
  return new Request(`${BASE}/${id}/send-payment-confirmation${query}`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': crypto.randomUUID(),
      'Content-Type': 'application/json',
    },
  })
}

const post = (id = INVOICE_ID, query = '') =>
  POST(request(id, query), { params: Promise.resolve({ companyId: COMPANY_ID, id }) })

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['invoices:write'],
    mode: 'live',
  })
  isSandboxMock.mockResolvedValue(false)
  renderMock.mockResolvedValue({ buffer: Buffer.from('fake-paid-pdf') })
  sendEmailMock.mockResolvedValue({ success: true, messageId: 're_1', provider: 'resend' })
})

describe('POST /api/v1/companies/:companyId/invoices/:id/send-payment-confirmation', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await post()).status).toBe(401)
  })

  it('403 for a key with invoices:draft only', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['invoices:draft'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER }))
    expect((await post()).status).toBe(403)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('400 VALIDATION_ERROR for an id that is not a UUID', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER }))
    const res = await post('nope')
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
  })

  it('404 INVOICE_PAID_NOT_FOUND for an invoice outside the company', async () => {
    const client = makeClient({ company_members: MEMBER, invoices: { data: null, error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await post()
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('INVOICE_PAID_NOT_FOUND')
    expect(client.calls).toContainEqual({ table: 'invoices', method: 'eq', args: ['company_id', COMPANY_ID] })
  })

  it('409 INVOICE_PAYMENT_CONFIRMATION_NOT_PAID for an invoice that is sent but unpaid, sending nothing', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({ company_members: MEMBER, invoices: { data: invoice({ status: 'sent', remaining_amount: 12500 }), error: null } }),
    )
    const res = await post()
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_PAYMENT_CONFIRMATION_NOT_PAID')
    expect(body.error.details).toMatchObject({ currentStatus: 'sent' })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('403 INVOICE_PAYMENT_CONFIRMATION_SANDBOX in the sandbox, before anything is read', async () => {
    isSandboxMock.mockResolvedValue(true)
    const client = makeClient({ company_members: MEMBER, invoices: { data: invoice(), error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await post()
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('INVOICE_PAYMENT_CONFIRMATION_SANDBOX')
    expect(client.calls.some((c) => c.table === 'invoices')).toBe(false)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('409 EMAIL_FREE_LIMIT_REACHED once the month\'s free emails are sent, before anything is read', async () => {
    vi.mocked(freeEmailLimitRefusal).mockResolvedValueOnce({
      ok: false,
      code: 'EMAIL_FREE_LIMIT_REACHED',
      details: { period: '2026-12', included: 25, used: 25, left: 0, requested: 1 },
      messageSv: 'Månadens 25 mejl som ingår utan abonnemang är skickade.',
    })
    const client = makeClient({ company_members: MEMBER, invoices: { data: invoice(), error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await post()
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('EMAIL_FREE_LIMIT_REACHED')
    expect(body.error.details).toMatchObject({ left: 0, requested: 1 })
    expect(freeEmailLimitRefusal).toHaveBeenCalledWith(COMPANY_ID)
    expect(client.calls.some((c) => c.table === 'invoices')).toBe(false)
    expect(claimFreeEmails).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('409 when the month fills at the moment of sending: the provider is never called', async () => {
    vi.mocked(claimFreeEmails).mockResolvedValueOnce({
      ok: false,
      code: 'EMAIL_FREE_LIMIT_REACHED',
      details: { period: '2026-12', included: 25, used: 25, left: 0, requested: 1 },
      messageSv: 'Månadens 25 mejl som ingår utan abonnemang är skickade.',
    })
    mockServiceClient.mockReturnValue(
      makeClient({
        company_members: MEMBER,
        invoices: { data: invoice(), error: null },
        company_settings: { data: company, error: null },
      }),
    )
    const res = await post()
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('EMAIL_FREE_LIMIT_REACHED')
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('gives the claimed place back when the provider refused the email', async () => {
    sendEmailMock.mockResolvedValue({ success: false, error: 'rejected', outcomeUnknown: false })
    mockServiceClient.mockReturnValue(
      makeClient({
        company_members: MEMBER,
        invoices: { data: invoice(), error: null },
        company_settings: { data: company, error: null },
      }),
    )
    const res = await post()
    expect(res.status).toBe(502)
    expect((await res.json()).error.code).toBe('INVOICE_SEND_PROVIDER_FAILED')
    expect(releaseFreeEmails).toHaveBeenCalledWith({ companyId: COMPANY_ID, period: '2026-12', count: 1 })
  })

  it('answers 502 INVOICE_PAYMENT_CONFIRMATION_UNCONFIRMED and keeps the place when the outcome is unknown', async () => {
    sendEmailMock.mockResolvedValue({ success: false, error: 'lost reply', outcomeUnknown: true })
    mockServiceClient.mockReturnValue(
      makeClient({
        company_members: MEMBER,
        invoices: { data: invoice(), error: null },
        company_settings: { data: company, error: null },
      }),
    )
    const res = await post()
    expect(res.status).toBe(502)
    expect((await res.json()).error.code).toBe('INVOICE_PAYMENT_CONFIRMATION_UNCONFIRMED')
    expect(releaseFreeEmails).not.toHaveBeenCalled()
  })

  it('emails the paid copy to the customer and writes nothing', async () => {
    const client = makeClient({
      company_members: MEMBER,
      invoices: { data: invoice(), error: null },
      company_settings: { data: company, error: null },
    })
    mockServiceClient.mockReturnValue(client)

    const res = await post()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({
      invoice_id: INVOICE_ID,
      invoice_number: '2026-0042',
      sent_to: 'kund@test.se',
      message_id: 're_1',
      recipient_counts: { to: 1, cc: 0 },
    })
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    const sent = sendEmailMock.mock.calls[0][0] as {
      to: string[]
      subject: string
      replyTo?: string
      attachments: Array<{ filename: string }>
    }
    expect(sent.to).toEqual(['kund@test.se'])
    expect(sent.subject).toBe('Betalningsbekräftelse för faktura 2026-0042 från Acme AB')
    expect(sent.replyTo).toBe('faktura@acme.se')
    expect(sent.attachments.map((a) => a.filename)).toEqual(['Betalningsbekraftelse-2026-0042.pdf'])
    // A resend of a document, not an issuance: no row of the company's is written.
    expect(client.calls.some((c) => c.table !== 'idempotency_keys' && WRITES.has(c.method))).toBe(false)
    // Its place in the month's free emails, claimed just before the send.
    expect(claimFreeEmails).toHaveBeenCalledWith(COMPANY_ID)
    expect(releaseFreeEmails).not.toHaveBeenCalled()
  })

  describe('a recipient domain that takes no mail', () => {
    const copies = { invoice_email_cc_addresses: ['kopia@fine.se'], invoice_email_bcc_addresses: ['arkiv@hidden.se'] }
    const client = () =>
      makeClient({ company_members: MEMBER, invoices: { data: invoice(), error: null }, company_settings: { data: { ...company, ...copies }, error: null } })

    it.each([['', 'data'], ['?dry_run=true', 'preview']])('is a warning in the answer (%s), and a blind copy is not named', async (query, at) => {
      vi.mocked(checkRecipientDomain).mockImplementation(async (domain) => ({ domain, status: domain === 'fine.se' ? 'ok' : 'no_mail' }))
      mockServiceClient.mockReturnValue(client())
      const res = await post(INVOICE_ID, query)
      expect(res.status).toBe(200)
      const { data } = await res.json()
      const answer = at === 'data' ? data : data.preview
      expect(answer.warnings).toEqual([{ code: 'RECIPIENT_DOMAIN_NO_MAIL', message: expect.stringMatching(/^the domain test\.se .*payment confirmation would not arrive/) }])
      expect(sendEmailMock).toHaveBeenCalledTimes(at === 'data' ? 1 : 0)
    })

    it('never holds the email up: a lookup without an answer adds nothing', async () => {
      vi.mocked(checkRecipientDomain).mockImplementation(() => new Promise(() => {}))
      mockServiceClient.mockReturnValue(client())
      const res = await post()
      expect(res.status).toBe(200)
      expect((await res.json()).data).not.toHaveProperty('warnings')
      expect(sendEmailMock).toHaveBeenCalledTimes(1)
    })
  })

  it('dry run: checks everything and sends nothing', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({
        company_members: MEMBER,
        invoices: { data: invoice(), error: null },
        company_settings: { data: company, error: null },
      }),
    )
    const res = await post(INVOICE_ID, '?dry_run=true')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview).toMatchObject({
      invoice_id: INVOICE_ID,
      invoice_number: '2026-0042',
      sent_to: 'kund@test.se',
      recipient_counts: { to: 1, cc: 0 },
    })
    expect(renderMock).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
    // The dry run reads the month's free emails and claims none.
    expect(freeEmailLimitRefusal).toHaveBeenCalledWith(COMPANY_ID)
    expect(claimFreeEmails).not.toHaveBeenCalled()
  })
})
