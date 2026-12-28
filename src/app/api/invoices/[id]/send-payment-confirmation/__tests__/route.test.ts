import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
  makeInvoice,
  makeCustomer,
  makeCompanySettings,
} from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset } = createQueuedMockSupabase()
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))

vi.mock('@/lib/init', () => ({
  ensureInitialized: vi.fn(),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

const mockRenderToBuffer = vi.fn()
vi.mock('@react-pdf/renderer', () => ({
  renderToBuffer: (...args: unknown[]) => mockRenderToBuffer(...args),
  Document: vi.fn(),
  Page: vi.fn(),
  Text: vi.fn(),
  View: vi.fn(),
  StyleSheet: { create: (s: unknown) => s },
}))

vi.mock('@/lib/invoices/pdf-template', () => ({
  InvoicePDF: vi.fn().mockReturnValue('mock-pdf-element'),
  brandingFromCompanySettings: vi.fn().mockReturnValue({}),
  // As in production: the real QR builders run, so the paid re-render's
  // missing pay-again QR is proven, not switched off by the mock.
}))
import { InvoicePDF } from '@/lib/invoices/pdf-template'

const mockSendEmail = vi.fn()
const mockIsConfigured = vi.fn()
vi.mock('@/lib/email/invoice-sender', () => ({
  resolveInvoiceSender: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/lib/email/service', () => ({
  getEmailService: () => ({
    sendEmail: (...args: unknown[]) => mockSendEmail(...args),
    isConfigured: () => mockIsConfigured(),
  }),
}))

vi.mock('@/lib/sandbox/guard', () => ({
  isSandboxCompany: vi.fn().mockResolvedValue(false),
  sandboxBlockedResponse: vi.fn(),
}))

// Every plan emails; the month's free emails are their own tests (lib/usage).
const freeEmailLimitRefusal = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null))
vi.mock('@/lib/usage/free-email', async () => ({ ...(await import('@/tests/free-email-fake')), freeEmailLimitRefusal }))

import { POST } from '../route'
import { claimFreeEmails, releaseFreeEmails } from '@/lib/usage/free-email'

describe('POST /api/invoices/[id]/send-payment-confirmation', () => {
  const mockUser = { id: 'user-1', email: 'owner@test.se' }
  const customer = makeCustomer({ id: 'cust-1', name: 'Kund AB', email: 'kund@test.se', language: 'sv' })
  const company = makeCompanySettings({
    company_name: 'Acme AB',
    email: 'faktura@acme.se',
    bankgiro: '123-4567',
  })
  const paidInvoice = makeInvoice({
    id: 'inv-1',
    invoice_number: '2026-0042',
    status: 'paid',
    paid_amount: 12500,
    remaining_amount: 0,
    paid_at: '2026-08-17T12:00:00+00:00',
    customer,
    items: [
      {
        id: 'item-1',
        invoice_id: 'inv-1',
        sort_order: 0,
        description: 'Consulting',
        quantity: 10,
        unit: 'tim',
        unit_price: 1000,
        line_total: 10000,
        vat_rate: 25,
        vat_amount: 2500,
        created_at: '2026-06-15T14:30:00Z',
      },
    ],
  })

  function post(id = 'inv-1') {
    return POST(
      createMockRequest(`/api/invoices/${id}/send-payment-confirmation`, { method: 'POST' }),
      createMockRouteParams({ id }),
    )
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
    mockIsConfigured.mockReturnValue(true)
    mockRenderToBuffer.mockResolvedValue(Buffer.from('fake-paid-pdf'))
    mockSendEmail.mockResolvedValue({ success: true, messageId: 'msg-1', provider: 'resend' })
  })

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })

    const { status } = await parseJsonResponse(await post())

    expect(status).toBe(401)
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('returns 409 EMAIL_FREE_LIMIT_REACHED once the month\'s free emails are sent, and records nothing', async () => {
    freeEmailLimitRefusal.mockResolvedValueOnce({
      ok: false,
      code: 'EMAIL_FREE_LIMIT_REACHED',
      details: { period: '2026-12', included: 25, used: 25, left: 0, requested: 1 },
      messageSv: 'Månadens 25 mejl som ingår utan abonnemang är skickade.',
    })

    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(await post())

    expect(status).toBe(409)
    expect(body.error.code).toBe('EMAIL_FREE_LIMIT_REACHED')
    expect(body.error.message).toBe('Månadens 25 mejl som ingår utan abonnemang är skickade.')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('returns 503 when the email service is not configured', async () => {
    mockIsConfigured.mockReturnValue(false)

    const { status } = await parseJsonResponse(await post())

    expect(status).toBe(503)
  })

  it('returns 404 when the invoice does not exist', async () => {
    enqueue({ data: null, error: null })

    const { status, body } = await parseJsonResponse(await post('missing'))

    expect(status).toBe(404)
    expect(body.error.code).toBe('INVOICE_PAID_NOT_FOUND')
  })

  it.each(['sent', 'partially_paid', 'overdue', 'draft'])(
    'returns 409 without rendering or mailing when the invoice is %s',
    async (status) => {
      enqueue({ data: { ...paidInvoice, status }, error: null })

      const response = await parseJsonResponse(await post())

      expect(response.status).toBe(409)
      expect(response.body.error.code).toBe('INVOICE_PAYMENT_CONFIRMATION_NOT_PAID')
      expect(mockRenderToBuffer).not.toHaveBeenCalled()
      expect(mockSendEmail).not.toHaveBeenCalled()
    },
  )

  it('returns 400 when the customer has no email', async () => {
    enqueue({ data: { ...paidInvoice, customer: { ...customer, email: null } }, error: null })

    const { status, body } = await parseJsonResponse(await post())

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_SEND_NO_CUSTOMER_EMAIL')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('returns 404 when company settings are missing', async () => {
    enqueue({ data: paidInvoice, error: null })
    enqueue({ data: null, error: null })

    const { status, body } = await parseJsonResponse(await post())

    expect(status).toBe(404)
    expect(body.error.code).toBe('INVOICE_SEND_COMPANY_SETTINGS_MISSING')
  })

  it('uses the configured reply address over the company email', async () => {
    enqueue({ data: paidInvoice, error: null })
    enqueue({ data: { ...company, invoice_email_reply_to: 'svar@acme.se' }, error: null })

    expect((await parseJsonResponse(await post())).status).toBe(200)
    const sent = mockSendEmail.mock.calls[0][0] as { replyTo?: string }
    expect(sent.replyTo).toBe('svar@acme.se')
  })

  it('falls back to the sender for Reply-To and never copies the login email', async () => {
    // No company email, no configured lists: the old code CC:d the sending
    // user's login address and set no Reply-To at all.
    enqueue({ data: paidInvoice, error: null })
    enqueue({
      data: { ...company, email: null, invoice_email_cc_addresses: null, invoice_email_bcc_addresses: null },
      error: null,
    })

    expect((await parseJsonResponse(await post())).status).toBe(200)
    const sent = mockSendEmail.mock.calls[0][0] as { replyTo?: string; cc: string[]; bcc: string[]; html: string }
    expect(sent.replyTo).toBe('owner@test.se')
    expect(sent.cc).toEqual([])
    expect(sent.bcc).toEqual([])
    expect(sent.html).toContain('Svara direkt på det här mejlet')
  })

  it('emails the paid re-render as a betalningsbekräftelse without touching the invoice', async () => {
    enqueue({ data: paidInvoice, error: null })
    enqueue({ data: company, error: null })

    const { status, body } = await parseJsonResponse(await post())

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.message).toContain('kund@test.se')

    // The row is rendered as stored (status paid): the template stamps BETALD.
    expect(InvoicePDF).toHaveBeenCalledWith(
      expect.objectContaining({ invoice: expect.objectContaining({ status: 'paid' }) }),
    )

    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    const sent = mockSendEmail.mock.calls[0][0] as {
      to: string[]
      subject: string
      html: string
      text: string
      replyTo?: string
      fromName?: string
      attachments: Array<{ filename: string; content: Buffer; contentType?: string }>
    }
    expect(sent.to).toEqual(['kund@test.se'])
    expect(sent.subject).toBe('Betalningsbekräftelse för faktura 2026-0042 från Acme AB')
    expect(sent.html).toContain('betald i sin helhet')
    expect(sent.text).toContain('Betalt belopp:')
    expect(sent.replyTo).toBe('faktura@acme.se')
    expect(sent.fromName).toBe('Acme AB')
    expect(sent.attachments).toEqual([
      {
        filename: 'Betalningsbekraftelse-2026-0042.pdf',
        content: Buffer.from('fake-paid-pdf'),
        contentType: 'application/pdf',
      },
    ])

    // No status flip, no delivery-history row, no journal write: the
    // confirmation is a resend of a document, not an issuance.
    expect(mockSupabase.from).not.toHaveBeenCalledWith('invoice_deliveries')
    expect(mockSupabase.from).not.toHaveBeenCalledWith('journal_entries')
    expect(mockSupabase.rpc).not.toHaveBeenCalled()

    // Its place in the month's free emails, claimed just before the send.
    expect(claimFreeEmails).toHaveBeenCalledWith('company-1')
    expect(releaseFreeEmails).not.toHaveBeenCalled()
  })

  it('states what the customer paid in the mail and on the PDF, read once', async () => {
    // Asked for 688 kr and paid 688 kr: the payment took 687,50 kr off the
    // invoice, and its verifikat has the other 0,50 on 3740.
    enqueue({ data: { ...paidInvoice, total: 687.5, paid_amount: 687.5 }, error: null })
    enqueue({ data: company, error: null })
    enqueue({ data: [{ id: 'pay-1', amount: 687.5, currency: 'SEK', journal_entry_id: 'je-1' }], error: null })
    enqueue({ data: [{ entry_id: 'je-1' }], error: null })
    enqueue({
      data: {
        status: 'posted',
        source_type: 'invoice_paid',
        source_id: 'inv-1',
        lines: [
          { account_number: '1930', debit_amount: 688, credit_amount: 0, sort_order: 0 },
          { account_number: '1510', debit_amount: 0, credit_amount: 687.5, sort_order: 1 },
          { account_number: '3740', debit_amount: 0, credit_amount: 0.5, sort_order: 2 },
        ],
      },
      error: null,
    })

    expect((await parseJsonResponse(await post())).status).toBe(200)

    const sent = mockSendEmail.mock.calls[0][0] as { html: string; text: string }
    expect(sent.text).toContain('Betalt belopp: 688,00 SEK')
    expect(sent.html).toContain('688,00 SEK')
    expect(sent.html).not.toContain('687,50')
    expect(InvoicePDF).toHaveBeenCalledWith(
      expect.objectContaining({ invoice: expect.objectContaining({ paid_amount: 687.5, payment_ore: 0.5 }) }),
    )
    expect(mockSupabase.rpc).toHaveBeenCalledTimes(1)
  })

  it('answers 409 when the month is full at the moment of sending, before the provider is called', async () => {
    enqueue({ data: paidInvoice, error: null })
    enqueue({ data: company, error: null })
    vi.mocked(claimFreeEmails).mockResolvedValueOnce({
      ok: false,
      code: 'EMAIL_FREE_LIMIT_REACHED',
      details: { period: '2026-12', included: 25, used: 25, left: 0, requested: 1 },
      messageSv: 'Månadens 25 mejl som ingår utan abonnemang är skickade.',
    })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await post())

    expect(status).toBe(409)
    expect(body.error.code).toBe('EMAIL_FREE_LIMIT_REACHED')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('attaches no pay-again QR: neither Swish nor the payment link on the paid re-render', async () => {
    // The confirmation used to re-render the PAID invoice with a Swish QR
    // locked at the full amount and the payment-link QR: a customer who had
    // just paid got a code to pay again.
    enqueue({ data: { ...paidInvoice, payment_link_url: 'https://pay.example.test/inv-1' }, error: null })
    enqueue({ data: { ...company, swish: '1234567890', invoice_show_swish: true }, error: null })

    const { status } = await parseJsonResponse(await post())

    expect(status).toBe(200)
    expect(InvoicePDF).toHaveBeenCalledTimes(1)
    expect(InvoicePDF).toHaveBeenCalledWith(
      expect.objectContaining({
        invoice: expect.objectContaining({ status: 'paid' }),
        // The one QR slot stays empty: a paid invoice asks for no payment.
        paymentQr: null,
      }),
    )
  })

  it.each([
    ['without an outcome flag', { success: false, error: 'provider down' }],
    ['with outcomeUnknown true', { success: false, error: 'lost reply', outcomeUnknown: true }],
  ])('answers 502 UNCONFIRMED, not a failure, when the send may have gone out (%s)', async (_label, result) => {
    enqueue({ data: paidInvoice, error: null })
    enqueue({ data: company, error: null })
    mockSendEmail.mockResolvedValue(result)

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await post())

    expect(status).toBe(502)
    // "Could not be sent" would invite a second mail to a customer who may
    // already have the first.
    expect(body.error.code).toBe('INVOICE_PAYMENT_CONFIRMATION_UNCONFIRMED')
    // Unknown whether it went out: the place stays used.
    expect(releaseFreeEmails).not.toHaveBeenCalled()
  })

  it('answers 502 INVOICE_SEND_PROVIDER_FAILED and gives the place back when the provider refused the email', async () => {
    enqueue({ data: paidInvoice, error: null })
    enqueue({ data: company, error: null })
    mockSendEmail.mockResolvedValue({ success: false, error: 'rejected', outcomeUnknown: false })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await post())

    expect(status).toBe(502)
    expect(body.error.code).toBe('INVOICE_SEND_PROVIDER_FAILED')
    expect(releaseFreeEmails).toHaveBeenCalledWith({ companyId: 'company-1', period: '2026-12', count: 1 })
  })

  it('returns 500 when the PDF cannot be rendered and sends nothing', async () => {
    enqueue({ data: paidInvoice, error: null })
    enqueue({ data: company, error: null })
    mockRenderToBuffer.mockRejectedValueOnce(new Error('render failed'))

    const { status, body } = await parseJsonResponse(await post())

    expect(status).toBe(500)
    expect(body.error.code).toBe('INVOICE_PDF_RENDER_FAILED')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })
})
