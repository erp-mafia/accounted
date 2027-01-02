import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createRowsMockSupabase,
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
  makeInvoice,
  makeCustomer,
  makeCompanySettings,
} from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import { MandatoryDimensionMissingError } from '@/lib/bookkeeping/dimension-errors'
import { getActor, type CommitActor } from '@/lib/bookkeeping/actor-context'

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal: vi.fn(async () => null) }))
// The draft was not saved again in these tests: invoice-as-read.test.ts covers the check itself.
vi.mock('@/lib/invoices/invoice-as-read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/invoice-as-read')>()),
  invoiceLinesAsRead: vi.fn(async () => true),
}))

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
// The restore of an unbooked draft asks the books on the service role first.
const noBooks = createRowsMockSupabase({ journal_entries: [] })
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
  createServiceClient: () => noBooks.supabase,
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
}))
import { InvoicePDF } from '@/lib/invoices/pdf-template'

const mockSendEmail = vi.fn()
const mockIsConfigured = vi.fn()
// The sender resolver reads company_sending_domains; keep it out of the
// queued-mock sequence (its own tests live in lib/email/__tests__).
vi.mock('@/lib/email/invoice-sender', () => ({
  resolveInvoiceSender: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/lib/email/service', () => ({
  getEmailService: () => ({
    sendEmail: (...args: unknown[]) => mockSendEmail(...args),
    isConfigured: () => mockIsConfigured(),
  }),
}))

const mockSendTrackedInvoiceEmail = vi.fn(async (input: {
  emailService: { sendEmail: (options: unknown) => Promise<Record<string, unknown>> }
  to: string | string[]
  cc?: string | string[]
  bcc?: string | string[]
  subject: string
  html: string
  text: string
  replyTo?: string
  fromName?: string
  filename: string
  pdfBuffer: Buffer
}) => ({
  ...(await input.emailService.sendEmail({
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    html: input.html,
    text: input.text,
    replyTo: input.replyTo,
    fromName: input.fromName,
    attachments: [{
      filename: input.filename,
      content: input.pdfBuffer,
      contentType: 'application/pdf',
    }],
  })),
  deliveryId: 'delivery-1',
  documentId: 'document-1',
}))
const mockReserveInvoiceDelivery = vi.fn().mockResolvedValue('delivery-1')
const mockReleaseInvoiceDelivery = vi.fn()
vi.mock('@/lib/invoices/invoice-deliveries', () => ({
  InvoiceDeliverySnapshotError: class InvoiceDeliverySnapshotError extends Error {},
  releaseInvoiceDelivery: (...args: unknown[]) => mockReleaseInvoiceDelivery(...args),
  reserveInvoiceDelivery: (...args: unknown[]) => mockReserveInvoiceDelivery(...args),
  sendTrackedInvoiceEmail: (...args: unknown[]) => mockSendTrackedInvoiceEmail(...args as [never]),
}))

const mockLoadInvoiceEmailAttachments = vi.fn()
vi.mock('@/lib/invoices/invoice-attachments', () => ({
  loadInvoiceEmailAttachments: (...args: unknown[]) => mockLoadInvoiceEmailAttachments(...args),
}))

const mockLinkToJournalEntry = vi.fn().mockResolvedValue(undefined)
const mockUploadDocument = vi.fn().mockResolvedValue({ id: 'underlag-1' })
vi.mock('@/lib/core/documents/document-service', () => ({
  linkToJournalEntry: (...args: unknown[]) => mockLinkToJournalEntry(...args),
  uploadDocument: (...args: unknown[]) => mockUploadDocument(...args),
}))

vi.mock('@/lib/email/invoice-templates', () => ({
  generateInvoiceEmailHtml: vi.fn().mockReturnValue('<html>Invoice</html>'),
  generateInvoiceEmailText: vi.fn().mockReturnValue('Invoice text'),
  generateInvoiceEmailSubject: vi.fn().mockReturnValue('Faktura F-2024001'),
}))
import {
  generateInvoiceEmailHtml,
  generateInvoiceEmailSubject,
  generateInvoiceEmailText,
} from '@/lib/email/invoice-templates'

const mockCreateInvoiceJournalEntry = vi.fn()
vi.mock('@/lib/bookkeeping/invoice-entries', () => ({
  createInvoiceJournalEntry: (...args: unknown[]) =>
    mockCreateInvoiceJournalEntry(...args),
}))

const mockIssueCreditNote = vi.fn()
vi.mock('@/lib/invoices/issue-credit-note', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/issue-credit-note')>()),
  issueCreditNote: (...args: unknown[]) => mockIssueCreditNote(...args),
}))

// The default an invoice without a chosen account prints, read before the
// final render (readPrintedDefaultPayee). null = no default row: the queued
// mock-supabase stays shaped for the route's existing reads.
const mockReadPrintedDefaultPayee = vi.fn().mockResolvedValue(null)
vi.mock('@/lib/invoices/invoice-payee', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/invoice-payee')>()),
  readPrintedDefaultPayee: (...args: unknown[]) => mockReadPrintedDefaultPayee(...args),
}))

const mockCreateSchedules = vi.fn()
vi.mock('@/lib/bookkeeping/accruals/from-invoices', () => ({
  createSchedulesForCustomerInvoice: (...args: unknown[]) => mockCreateSchedules(...args),
}))

// The sandbox guard issues a company_settings query at the top of the route;
// short-circuit it in tests since the queued mock-supabase is shaped for the
// route's existing fetch chain, not an extra pre-flight read.
vi.mock('@/lib/sandbox/guard', () => ({
  guardSandbox: vi.fn().mockResolvedValue(null),
  isSandboxCompany: vi.fn().mockResolvedValue(false),
  sandboxBlockedResponse: vi.fn(),
}))

// No rate to be had unless a test gives one: a foreign draft keeps the one it holds.
const mockFetchExchangeRate = vi.fn()
vi.mock('@/lib/currency/riksbanken', () => ({
  fetchExchangeRate: (...args: unknown[]) => mockFetchExchangeRate(...args),
}))

// Every plan emails; the month's free emails are their own tests (lib/usage).
const freeEmailLimitRefusal = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null))
vi.mock('@/lib/usage/free-email', async () => ({ ...(await import('@/tests/free-email-fake')), freeEmailLimitRefusal }))

import { bookingRowsMadeFrom } from '@/lib/invoices/invoice-as-read'
import { POST } from '../route'

describe('POST /api/invoices/[id]/send', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }
  const customer = makeCustomer({ id: 'cust-1', email: 'kund@test.se' })
  const company = makeCompanySettings({ accounting_method: 'accrual', bankgiro: '123-4567' })
  const makeDraft = () => makeInvoice({
    id: 'inv-1',
    status: 'draft',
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
        created_at: '2024-06-15T14:30:00Z',
      },
    ],
  })

  let invoice: ReturnType<typeof makeDraft>
  const legacyIssue = {
    status: 'sent',
    payment_cash_account_id: null,
    payment_details: {
      bank_name: null,
      clearing_number: null,
      account_number: null,
      bankgiro: '123-4567',
      plusgiro: null,
      swish: null,
      iban: null,
      bic: null,
      bank_code: null,
      foreign_account_number: null,
    },
  }
  const restoreDraft = { status: 'draft', payment_cash_account_id: null, payment_details: null }

  beforeEach(() => {
    invoice = makeDraft()
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
    mockIsConfigured.mockReturnValue(true)
    mockLoadInvoiceEmailAttachments.mockResolvedValue({ ok: true, value: [] })
    mockRenderToBuffer.mockResolvedValue(Buffer.from('fake-pdf'))
    mockCreateSchedules.mockResolvedValue({ created: 0, failed: 0 })
    mockIssueCreditNote.mockResolvedValue({
      complete: true,
      journalEntryId: 'credit-je-1',
      journalEntryRequired: true,
      failures: [],
    })
  })

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'Unauthorized' })
  })

  it('returns 409 EMAIL_FREE_LIMIT_REACHED once the month\'s free emails are sent, before anything is read', async () => {
    freeEmailLimitRefusal.mockResolvedValueOnce({
      ok: false,
      code: 'EMAIL_FREE_LIMIT_REACHED',
      details: { period: '2026-12', included: 25, used: 25, left: 0, requested: 1 },
      messageSv: 'Månadens 25 mejl som ingår utan abonnemang är skickade.',
    })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('EMAIL_FREE_LIMIT_REACHED')
    expect(body.error.message).toBe('Månadens 25 mejl som ingår utan abonnemang är skickade.')
    expect(freeEmailLimitRefusal).toHaveBeenCalledWith('company-1', {})
  })

  it('returns 503 when email service is not configured', async () => {
    mockIsConfigured.mockReturnValue(false)

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(503)
  })

  it('returns 404 when invoice not found', async () => {
    enqueue({ data: null, error: { message: 'Not found' } })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(404)
    expect((body.error as unknown as { code: string }).code).toBe('INVOICE_PAID_NOT_FOUND')
  })

  it('returns 400 when invoice is cancelled (makulerad)', async () => {
    const cancelledInvoice = makeInvoice({
      id: 'inv-1',
      status: 'cancelled',
      invoice_number: 'F-2026001',
      items: [],
    })
    enqueue({ data: cancelledInvoice, error: null })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe('INVOICE_SEND_CANCELLED')
  })

  it.each(['sent', 'paid', 'overdue', 'partially_paid', 'credited'] as const)(
    'returns 409 and posts no journal entry when invoice status is %s',
    async (issuedStatus) => {
      const issuedInvoice = makeInvoice({
        id: 'inv-1',
        status: issuedStatus,
        customer,
        items: [],
      })
      enqueue({ data: issuedInvoice, error: null })

      const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
      const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
      const { status, body } = await parseJsonResponse<{ error: string }>(response)

      expect(status).toBe(409)
      expect((body.error as unknown as { code: string }).code).toBe('INVOICE_ALREADY_SENT')
      expect(mockSendEmail).not.toHaveBeenCalled()
      expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
    },
  )

  it('stops before the email when a concurrent request issued the invoice first', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })

    mockSendEmail.mockResolvedValue({ success: true, messageId: 'msg-race' })

    // Optimistic-locked flip matches 0 rows: another request already issued it.
    enqueue({ data: [], error: null })

    const emitSpy = vi.spyOn(eventBus, 'emit')

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    // The issue step is the single-winner lock and runs before the email:
    // the losing request neither books nor emails the customer a second time.
    expect(status).toBe(409)
    expect(body.error.code).toBe('INVOICE_ALREADY_SENT')
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
    expect(emitSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'invoice.sent' })
    )
  })

  it('stops before the email when the status flip errors (row stays draft, a retry sends and books once)', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })

    mockSendEmail.mockResolvedValue({ success: true, messageId: 'msg-fliperr' })

    // Status flip hits a DB error: the invoice remains 'draft'.
    enqueue({ data: null, error: { message: 'connection reset' } })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(500)
    expect(body.error.code).toBe('INVOICE_MARK_SENT_STATUS_FAILED')
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  it('returns 400 when customer has no email', async () => {
    const noEmailInvoice = makeInvoice({
      id: 'inv-1',
      customer: makeCustomer({ email: null }),
      items: [],
    })
    enqueue({ data: noEmailInvoice, error: null })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe('INVOICE_SEND_NO_CUSTOMER_EMAIL')
  })

  it('returns 409 INVOICE_CUSTOMER_MISSING for a draft whose customer was deleted (crm#263)', async () => {
    // invoices.customer_id is ON DELETE SET NULL: the join comes back null.
    enqueue({
      data: { ...makeInvoice({ id: 'inv-1', items: [] }), customer_id: null, customer: null },
      error: null,
    })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('INVOICE_CUSTOMER_MISSING')
    expect(body.error.message).toContain('Fakturan saknar kund')
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([])
  })

  it('returns 400 when the stored customer email is malformed', async () => {
    enqueue({
      data: makeInvoice({
        id: 'inv-1',
        customer: makeCustomer({ email: 'not-an-email' }),
        items: [],
      }),
      error: null,
    })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_SEND_NO_CUSTOMER_EMAIL')
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('returns 404 when company settings not found', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: null, error: { message: 'Not found' } })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(404)
    expect((body.error as unknown as { code: string }).code).toBe('INVOICE_SEND_COMPANY_SETTINGS_MISSING')
  })

  it.each(['SEK', 'EUR'] as const)(
    'does not allocate a number or send a %s invoice without a matching payment account',
    async (currency) => {
    const invoiceWithoutAccount = makeInvoice({
      ...invoice,
      invoice_number: null,
      currency,
    })
    enqueue({ data: invoiceWithoutAccount, error: null })
    enqueue({
      data: {
        ...company,
        invoice_payment_accounts: {},
        clearing_number: null,
        account_number: null,
        bankgiro: null,
        plusgiro: null,
        swish: null,
        iban: null,
      },
      error: null,
    })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_SEND_PAYMENT_ACCOUNT_MISSING')
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
    },
  )

  it('sends and books a foreign draft saved without a rate at the one read now', async () => {
    const atItsRate = { exchange_rate: 11.2465, exchange_rate_date: '2026-12-21', subtotal_sek: 112465, vat_amount_sek: 28116.25, total_sek: 140581.25 }
    mockFetchExchangeRate.mockResolvedValueOnce({ currency: 'EUR', rate: 11.2465, date: '2026-12-21' })
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSendEmail.mockResolvedValue({ success: true, messageId: 'msg-1' })
    enqueue({ data: makeInvoice({ ...invoice, currency: 'EUR', invoice_date: '2026-12-21' }), error: null })
    enqueue({ data: { ...company, invoice_payment_accounts: { EUR: { iban: 'SE4550000000058398257466', bic: 'ESSESESS' } } }, error: null })
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // the rate, on the draft
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip
    enqueue({ data: null, error: null }) // journal_entry_id link

    const response = await POST(createMockRequest('/api/invoices/inv-1/send', { method: 'POST' }), createMockRouteParams({ id: 'inv-1' }))

    expect(response.status).toBe(200)
    expect(findCalls('invoices', 'update')).toEqual([[atItsRate], [expect.objectContaining({ status: 'sent' })], [{ journal_entry_id: 'je-1' }]])
    // The PDF the customer gets and the verifikat state the same kronor.
    expect(vi.mocked(InvoicePDF).mock.calls.at(-1)![0].invoice).toMatchObject(atItsRate)
    expect(mockCreateInvoiceJournalEntry.mock.calls[0]![3]).toMatchObject(atItsRate)
  })

  it('sends edited lines at the rate they were worked out at', async () => {
    const draft = makeInvoice({
      ...invoice,
      currency: 'EUR',
      invoice_date: '2026-12-21',
      exchange_rate: 11.2235,
      exchange_rate_date: '2026-12-18',
      total_sek: 140293.75,
    })
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    mockSendEmail.mockResolvedValue({ success: true, messageId: 'msg-1' })
    enqueue({ data: draft, error: null })
    enqueue({ data: { ...company, invoice_payment_accounts: { EUR: { iban: 'SE4550000000058398257466', bic: 'ESSESESS' } } }, error: null })
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip
    enqueue({ data: null, error: null }) // journal_entry_id link

    const lines = [
      { account_number: '1510', debit_amount: 140293.75, credit_amount: 0 },
      { account_number: '3041', debit_amount: 0, credit_amount: 140293.75 },
    ]
    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST', body: { lines, made_from: bookingRowsMadeFrom(draft) } })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))

    expect(response.status).toBe(200)
    expect(mockFetchExchangeRate).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([[expect.objectContaining({ status: 'sent' })], [{ journal_entry_id: 'je-1' }]])
  })

  it('does not allocate a number or send when the registered company has no VAT number', async () => {
    enqueue({ data: makeInvoice({ ...invoice, invoice_number: null }), error: null })
    enqueue({ data: { ...company, vat_registered: true, vat_number: null }, error: null })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_SEND_VAT_NUMBER_MISSING')
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('refuses a delivery note before anything is issued: it is marked sent, never emailed', async () => {
    enqueue({ data: makeInvoice({ ...invoice, document_type: 'delivery_note' }), error: null })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_SEND_DELIVERY_NOTE')
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('refuses a credit note imported without a link before a number is taken', async () => {
    enqueue({ data: makeInvoice({ ...invoice, invoice_number: null, total: -500, credited_invoice_id: null }), error: null })
    enqueue({ data: company, error: null })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_CREDIT_NOTE_NOT_ISSUABLE')
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects custom recipients from a non-admin company member before allocation', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })
    enqueue({ data: { role: 'member' }, error: null })

    const request = createMockRequest('/api/invoices/inv-1/send', {
      method: 'POST',
      body: { additional_cc: ['external@test.se'] },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(403)
    expect(body.error.code).toBe('FORBIDDEN')
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects a custom recipient collision before allocation', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })
    enqueue({ data: { role: 'admin' }, error: null })

    const request = createMockRequest('/api/invoices/inv-1/send', {
      method: 'POST',
      body: { additional_cc: ['KUND@test.se'] },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { collisions: Array<{ conflicts_with: string }> } }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.collisions).toEqual([
      expect.objectContaining({ conflicts_with: 'to' }),
    ])
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects a combined recipient set over the limit before allocation', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({
      data: {
        ...company,
        invoice_email_cc_addresses: Array.from(
          { length: 19 },
          (_, index) => `fixed-${index}@test.se`,
        ),
        invoice_email_bcc_addresses: [],
      },
      error: null,
    })
    enqueue({ data: { role: 'admin' }, error: null })

    const request = createMockRequest('/api/invoices/inv-1/send', {
      method: 'POST',
      body: { additional_bcc: ['archive@test.se'] },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { recipient_count: number } }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_SEND_TOO_MANY_RECIPIENTS')
    expect(body.error.details.recipient_count).toBe(21)
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSupabase.rpc).not.toHaveBeenCalledWith('generate_invoice_number', expect.anything())
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects fixed routing over the total limit without a custom-recipient role query', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({
      data: {
        ...company,
        email: 'legacy@test.se',
        invoice_email_cc_addresses: Array.from(
          { length: 19 },
          (_, index) => `fixed-${index}@test.se`,
        ),
        invoice_email_bcc_addresses: ['archive@test.se'],
      },
      error: null,
    })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { recipient_count: number } }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_SEND_TOO_MANY_RECIPIENTS')
    expect(body.error.details.recipient_count).toBe(21)
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('sends invoice email, updates status, creates journal entry for accrual', async () => {
    // Fetch invoice
    enqueue({ data: invoice, error: null })
    // Fetch company settings
    enqueue({
      data: {
        ...company,
        invoice_email_cc_addresses: ['fixed-copy@test.se'],
        invoice_email_bcc_addresses: ['fixed-archive@test.se'],
      },
      error: null,
    })
    // Authorize the per-send CC and BCC additions.
    enqueue({ data: { role: 'owner' }, error: null })

    mockSendEmail.mockResolvedValue({ success: true, messageId: 'msg-1' })
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })

    // Update invoice status to 'sent' (optimistic lock: returns the matched row)
    enqueue({ data: [{ id: 'inv-1' }], error: null })
    // Update invoice with journal_entry_id
    enqueue({ data: null, error: null })

    const emitSpy = vi.spyOn(eventBus, 'emit')

    const request = createMockRequest('/api/invoices/inv-1/send', {
      method: 'POST',
      body: {
        additional_cc: ['case-owner@test.se'],
        additional_bcc: ['extra-archive@test.se'],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      messageId: string
      recipient_counts: { to: number; cc: number }
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.messageId).toBe('msg-1')
    expect(body.recipient_counts).toEqual({ to: 1, cc: 2 })
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    expect(mockSendTrackedInvoiceEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: 'company-1',
        invoiceId: 'inv-1',
        cc: ['fixed-copy@test.se', 'case-owner@test.se'],
        bcc: ['fixed-archive@test.se', 'extra-archive@test.se'],
        // No company email and no configured reply address: the sender is
        // the Reply-To, so "Svara direkt på det här mejlet" actually works.
        replyTo: 'test@test.se',
      }),
    )
    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: ['kund@test.se'],
        cc: ['fixed-copy@test.se', 'case-owner@test.se'],
        bcc: ['fixed-archive@test.se', 'extra-archive@test.se'],
        subject: 'Faktura F-2024001',
      })
    )
    expect(mockCreateInvoiceJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ id: 'inv-1' }),
      'enskild_firma',
      customer.name,
      { posting: expect.any(Function) }, // what the door saw, read by the posting port only while POSTING_EVENTS is on
    )
    // Issued and booked BEFORE the email leaves (the one issue ordering).
    expect(mockCreateInvoiceJournalEntry.mock.invocationCallOrder[0]).toBeLessThan(
      mockSendEmail.mock.invocationCallOrder[0],
    )
    expect(mockLinkToJournalEntry).toHaveBeenCalledWith(expect.anything(), 'company-1', 'document-1', 'je-1', { link_basis: 'system_derived', link_evidence: null })
    expect(emitSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'invoice.sent' })
    )
  })

  it('issues and books a credit-note draft through the email send flow', async () => {
    const creditNote = makeInvoice({
      id: 'credit-1',
      invoice_number: 'KR-F-2024001',
      status: 'draft',
      credited_invoice_id: 'inv-1',
      currency: 'EUR',
      customer,
      items: (invoice.items ?? []).map((item) => ({
        ...item,
        invoice_id: 'credit-1',
        quantity: -Math.abs(item.quantity),
        line_total: -Math.abs(item.line_total),
        vat_amount: -Math.abs(item.vat_amount ?? 0),
      })),
      subtotal: -10000,
      vat_amount: -2500,
      total: -12500,
    })
    const original = {
      id: 'inv-1',
      invoice_number: 'F-2024001',
      status: 'sent',
      journal_entry_id: 'original-je-1',
      paid_at: null,
      paid_amount: null,
      total: 12500,
    }

    enqueue({ data: creditNote, error: null })
    enqueue({ data: company, error: null })
    enqueue({ data: original, error: null })
    mockSendEmail.mockResolvedValue({ success: true, messageId: 'credit-message-1' })
    enqueue({ data: [{ id: 'credit-1' }], error: null })
    const emitSpy = vi.spyOn(eventBus, 'emit')

    const request = createMockRequest('/api/invoices/credit-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'credit-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean; message: string }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.message).toContain('Kreditfakturan har skickats')
    expect(mockIssueCreditNote).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: 'company-1',
        creditNote: expect.objectContaining({ id: 'credit-1' }),
        originalInvoice: original,
        accountingMethod: 'accrual',
      }),
    )
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
    expect(InvoicePDF).toHaveBeenCalledWith(
      expect.objectContaining({ originalInvoiceNumber: 'F-2024001' }),
    )
    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [
          expect.objectContaining({
            filename: 'Test Firma x Test AB Kreditfaktura nr KR-F-2024001 20240615.pdf',
          }),
        ],
      }),
    )
    expect(emitSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'invoice.sent' }),
    )
  })

  it('does not email a credit note when its bookkeeping cannot be completed', async () => {
    const creditNote = makeInvoice({
      id: 'credit-1',
      invoice_number: 'KR-F-2024001',
      status: 'draft',
      credited_invoice_id: 'inv-1',
      customer,
      items: invoice.items,
    })
    enqueue({ data: creditNote, error: null })
    enqueue({ data: company, error: null })
    enqueue({
      data: {
        id: 'inv-1',
        invoice_number: 'F-2024001',
        status: 'sent',
        journal_entry_id: 'original-je-1',
        paid_at: null,
        paid_amount: null,
        total: 12500,
      },
      error: null,
    })
    enqueue({ data: [{ id: 'credit-1' }], error: null })
    mockIssueCreditNote.mockResolvedValue({
      complete: false,
      journalEntryId: null,
      journalEntryRequired: true,
      failures: [{ step: 'journal_entry', reason: 'Perioden är låst' }],
    })
    enqueue({ data: null, error: null })

    const request = createMockRequest('/api/invoices/credit-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'credit-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(500)
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  // A credit-note draft made on a day no fiscal year covers answered 500
  // INVOICE_CREDIT_ISSUE_INCOMPLETE. The issue step names the date and the
  // year to create, the send passes it on, and nothing is emailed.
  it('answers 400 INVOICE_BOOK_NO_FISCAL_PERIOD, naming the date, for a credit note dated where no fiscal year exists', async () => {
    const noYearSv =
      'Det finns inget räkenskapsår som täcker fakturadatumet 2027-01-07. Skapa räkenskapsåret under Inställningar → Bokföring och skatt → Räkenskapsår och försök igen. Är företagets första räkenskapsår kortare än tolv månader kan du i stället förlänga det där, till högst 18 månader.'
    const noYearEn =
      'No fiscal year covers the invoice date 2027-01-07. Create the fiscal year under Settings → Bookkeeping and tax → Fiscal years and try again. If the company\'s first fiscal year is shorter than twelve months, you can extend it there instead, to at most 18 months.'
    const creditNote = makeInvoice({
      id: 'credit-1',
      invoice_number: 'KR-F-2024001',
      invoice_date: '2027-01-07',
      status: 'draft',
      credited_invoice_id: 'inv-1',
      customer,
      items: invoice.items,
    })
    enqueue({ data: creditNote, error: null })
    enqueue({ data: company, error: null })
    enqueue({
      data: {
        id: 'inv-1',
        invoice_number: 'F-2024001',
        status: 'sent',
        journal_entry_id: 'original-je-1',
        paid_at: null,
        paid_amount: null,
        total: 12500,
      },
      error: null,
    })
    enqueue({ data: [{ id: 'credit-1' }], error: null }) // compare-and-set to sent
    mockIssueCreditNote.mockResolvedValue({
      complete: false,
      journalEntryId: null,
      journalEntryRequired: true,
      repairRequired: false,
      failures: [{
        step: 'journal_entry',
        code: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
        details: { invoiceDate: '2027-01-07' },
        reason: noYearSv,
        messageSv: noYearSv,
        messageEn: noYearEn,
      }],
    })
    enqueue({ data: [{ id: 'credit-1' }], error: null }) // restored to draft

    const response = await POST(
      createMockRequest('/api/invoices/credit-1/send', { method: 'POST' }),
      createMockRouteParams({ id: 'credit-1' }),
    )
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; message_en: string; details: Record<string, unknown> }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_BOOK_NO_FISCAL_PERIOD')
    expect(body.error.details).toEqual({ invoiceDate: '2027-01-07' })
    expect(body.error.message).toBe(noYearSv)
    expect(body.error.message_en).toBe(noYearEn)
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  // Only a draft is the person's to fix: when the restore did not put the
  // credit note back, the send keeps the server's failure.
  it('keeps 500 INVOICE_CREDIT_ISSUE_INCOMPLETE for that date when the draft could not be put back', async () => {
    const creditNote = makeInvoice({
      id: 'credit-1',
      invoice_number: 'KR-F-2024001',
      invoice_date: '2027-01-07',
      status: 'draft',
      credited_invoice_id: 'inv-1',
      customer,
      items: invoice.items,
    })
    enqueue({ data: creditNote, error: null })
    enqueue({ data: company, error: null })
    enqueue({
      data: {
        id: 'inv-1',
        invoice_number: 'F-2024001',
        status: 'sent',
        journal_entry_id: 'original-je-1',
        paid_at: null,
        paid_amount: null,
        total: 12500,
      },
      error: null,
    })
    enqueue({ data: [{ id: 'credit-1' }], error: null }) // compare-and-set to sent
    mockIssueCreditNote.mockResolvedValue({
      complete: false,
      journalEntryId: null,
      journalEntryRequired: true,
      repairRequired: false,
      failures: [{
        step: 'journal_entry',
        code: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
        details: { invoiceDate: '2027-01-07' },
        reason: 'x',
        messageSv: 'x',
        messageEn: 'x',
      }],
    })
    enqueue({ data: null, error: { message: 'connection reset' } }) // the restore to draft fails

    const response = await POST(
      createMockRequest('/api/invoices/credit-1/send', { method: 'POST' }),
      createMockRouteParams({ id: 'credit-1' }),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(500)
    expect(body.error.code).toBe('INVOICE_CREDIT_ISSUE_INCOMPLETE')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  // accounted#45: the email door passes the defer flag to the shared issue
  // step and answers its refusal (the original could not be booked first)
  // with the code that names the fix, before any email is sent.
  it('refuses a deferred credit with the original-booking code and emails nothing', async () => {
    const deferredCompany = makeCompanySettings({
      accounting_method: 'accrual',
      defer_invoice_booking: true,
      bankgiro: '123-4567',
    })
    const creditNote = makeInvoice({
      id: 'credit-1',
      invoice_number: 'KR-F-2024001',
      status: 'draft',
      credited_invoice_id: 'inv-1',
      customer,
      items: invoice.items,
    })
    const unbookedOriginal = {
      id: 'inv-1',
      invoice_number: 'F-2024001',
      status: 'sent',
      journal_entry_id: null,
      paid_at: null,
      paid_amount: 0,
      total: 12500,
    }
    enqueue({ data: creditNote, error: null })
    enqueue({ data: deferredCompany, error: null })
    enqueue({ data: unbookedOriginal, error: null })
    enqueue({ data: [{ id: 'credit-1' }], error: null })
    mockIssueCreditNote.mockResolvedValue({
      complete: false,
      journalEntryId: null,
      journalEntryRequired: true,
      repairRequired: false,
      failures: [{
        step: 'original_booking',
        reason: 'not bookable',
        code: 'INVOICE_CREDIT_ORIGINAL_BOOK_FAILED',
        details: { original_invoice_id: 'inv-1', original_booking_code: 'INVOICE_BOOK_NO_FISCAL_PERIOD' },
      }],
    })
    enqueue({ data: null, error: null })

    const response = await POST(
      createMockRequest('/api/invoices/credit-1/send', { method: 'POST' }),
      createMockRouteParams({ id: 'credit-1' }),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_CREDIT_ORIGINAL_BOOK_FAILED')
    expect(mockIssueCreditNote).toHaveBeenCalledWith(
      expect.objectContaining({ originalInvoice: unbookedOriginal, deferInvoiceBooking: true }),
    )
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  // Drafted while the invoice was open or paid; a payment was linked or
  // reversed, or a customer loss booked, since. Nothing is issued, booked or emailed: the draft stays.
  it.each([
    ['part paid', { status: 'partially_paid', journal_entry_id: null, paid_amount: 5000 }, 'delbetald'],
    ['written off as a customer loss', { status: 'written_off', journal_entry_id: 'je-inv-1', paid_amount: 0 }, 'kundförlust'],
  ])('refuses to send a credit-note draft whose invoice is %s by now', async (_state, original, reason) => {
    enqueue({
      data: makeInvoice({
        id: 'credit-1',
        invoice_number: 'KR-F-2024001',
        status: 'draft',
        credited_invoice_id: 'inv-1',
        total: -12500,
        customer,
        items: invoice.items,
      }),
      error: null,
    })
    enqueue({ data: company, error: null })
    enqueue({
      data: { id: 'inv-1', invoice_number: 'F-2024001', paid_at: null, total: 12500, ...original },
      error: null,
    })

    const response = await POST(
      createMockRequest('/api/invoices/credit-1/send', { method: 'POST' }),
      createMockRouteParams({ id: 'credit-1' }),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_CREDIT_NOT_SENT')
    expect(body.error.message).toContain(reason)
    expect(mockIssueCreditNote).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('retries delivery for an already-issued credit note after provider failure', async () => {
    const creditNote = makeInvoice({
      id: 'credit-1',
      invoice_number: 'KR-F-2024001',
      status: 'sent',
      credited_invoice_id: 'inv-1',
      customer,
      items: invoice.items,
    })
    enqueue({ data: creditNote, error: null })
    enqueue({ data: company, error: null })
    enqueue({
      data: {
        id: 'inv-1',
        invoice_number: 'F-2024001',
        status: 'credited',
        journal_entry_id: 'original-je-1',
        paid_at: null,
        paid_amount: null,
        total: 12500,
      },
      error: null,
    })
    mockSendEmail.mockResolvedValue({ success: true, messageId: 'retry-message-1' })

    const response = await POST(
      createMockRequest('/api/invoices/credit-1/send', { method: 'POST' }),
      createMockRouteParams({ id: 'credit-1' }),
    )

    expect(response.status).toBe(200)
    expect(mockIssueCreditNote).toHaveBeenCalledTimes(1)
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
  })

  it('skips journal entry for cash method', async () => {
    const cashCompany = makeCompanySettings({ accounting_method: 'cash', bankgiro: '123-4567' })
    enqueue({ data: invoice, error: null })
    enqueue({ data: cashCompany, error: null })

    mockSendEmail.mockResolvedValue({ success: true, messageId: 'msg-2' })

    // Update invoice status
    enqueue({ data: [{ id: 'inv-1' }], error: null })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  // crm#1202: sending an offert sends the offert. It never books, its
  // decision (quote_status) is left alone, and the reply names it.
  it('sends a quote as a quote: no verifikat, decision untouched, "Offerten" in the reply', async () => {
    const quote = makeInvoice({
      ...invoice,
      id: 'quote-1',
      invoice_number: 'OF-001',
      document_type: 'quote',
      quote_status: 'open',
      valid_until: '2024-07-15',
    })
    enqueue({ data: quote, error: null })
    enqueue({ data: company, error: null })
    mockSendEmail.mockResolvedValue({ success: true, messageId: 'msg-q' })
    // Update the quote's status to 'sent' (optimistic lock: returns the row)
    enqueue({ data: [{ id: 'quote-1' }], error: null })

    const request = createMockRequest('/api/invoices/quote-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'quote-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean; message: string }>(response)

    expect(status).toBe(200)
    expect(body.message).toBe('Offerten har skickats till kund@test.se')
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
    const updates = findCalls('invoices', 'update').map((call) => call[0] as Record<string, unknown>)
    expect(updates.length).toBeGreaterThan(0)
    for (const payload of updates) expect(payload).not.toHaveProperty('quote_status')
  })

  it('never emails an invoice whose verifikat the engine refuses: the draft is restored and the refusal returned', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })

    mockSendEmail.mockResolvedValue({ success: true, messageId: 'msg-3' })
    mockCreateInvoiceJournalEntry.mockRejectedValue(
      new MandatoryDimensionMissingError([
        { account_number: '3001', sie_dim_no: '6', dimension_name: 'Projekt' },
      ]),
    )

    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // no verifikat was posted
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // rollback to draft

    const emitSpy = vi.spyOn(eventBus, 'emit')
    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { violations: Array<{ account_number: string }> } }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('MANDATORY_DIMENSION_MISSING')
    expect(body.error.details.violations[0].account_number).toBe('3001')
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([[legacyIssue], [restoreDraft]])
    expect(emitSpy).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'invoice.sent' }))
  })

  it('an unexpected booking failure also stops the send and keeps the draft', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })
    mockCreateInvoiceJournalEntry.mockRejectedValue(new Error('socket hang up'))
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // no verifikat was posted
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // rollback to draft

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(500)
    expect(body.error.code).toBe('INVOICE_MARK_SENT_BOOK_FAILED')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('refuses a draft dated where no fiscal year exists with 400 INVOICE_BOOK_NO_FISCAL_PERIOD, naming the date, and sends nothing', async () => {
    enqueue({ data: { ...invoice, invoice_date: '2027-01-07' }, error: null })
    enqueue({ data: company, error: null })
    mockCreateInvoiceJournalEntry.mockResolvedValue(null)
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // rollback to draft
    enqueue({ data: { bookkeeping_locked_through: null }, error: null }) // company lock date
    enqueue({ data: null, error: null }) // no fiscal period covers the date

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; message_en: string; details: Record<string, unknown> }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_BOOK_NO_FISCAL_PERIOD')
    expect(body.error.details).toEqual({ invoiceDate: '2027-01-07' })
    expect(body.error.message).toContain('fakturadatumet 2027-01-07')
    expect(body.error.message).toContain('Inställningar → Bokföring och skatt → Räkenskapsår')
    expect(body.error.message_en).toContain('the invoice date 2027-01-07')
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([[legacyIssue], [restoreDraft]])
  })

  it.each([
    [{ review_shown: false }, true],
    [{}, undefined],
  ])('books with review %j: withoutReview %s (the list\'s Bokför och skicka shows no lines)', async (body, withoutReview) => {
    let seen: CommitActor | undefined
    mockCreateInvoiceJournalEntry.mockImplementation(async () => {
      seen = getActor()
      return { id: 'je-1' }
    })
    mockSendEmail.mockResolvedValue({ success: true, messageId: 'msg-1' })
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST', body })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))

    expect(response.status).toBe(200)
    expect(seen).toMatchObject({ type: 'user', userId: 'user-1' })
    expect(seen?.withoutReview).toBe(withoutReview)
  })

  it('assigns an invoice number when sending a draft with no number', async () => {
    const draftWithoutNumber = makeInvoice({
      id: 'inv-1',
      status: 'draft',
      invoice_number: null,
      customer,
      items: invoice.items,
    })

    // Fetch invoice (no number)
    enqueue({ data: draftWithoutNumber, error: null })
    // Fetch company settings
    enqueue({ data: company, error: null })
    // ensureInvoiceNumber: rpc generate_invoice_number (RPC now persists internally)
    enqueue({ data: 'F-2026010', error: null })

    mockSendEmail.mockResolvedValue({ success: true, messageId: 'msg-99' })
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })

    // Update status to 'sent'
    enqueue({ data: [{ id: 'inv-1' }], error: null })
    // Update with journal_entry_id
    enqueue({ data: null, error: null })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(mockSupabase.rpc).toHaveBeenCalledWith('generate_invoice_number', {
      p_company_id: 'company-1',
      p_invoice_id: 'inv-1',
      p_document_type: 'invoice',
    })
    // The journal entry should see the freshly-assigned number
    expect(mockCreateInvoiceJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ invoice_number: 'F-2026010' }),
      'enskild_firma',
      customer.name,
      { posting: expect.any(Function) }, // what the door saw, read by the posting port only while POSTING_EVENTS is on
    )
  })

  it('does not re-assign number when draft already has one (idempotency)', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })

    mockSendEmail.mockResolvedValue({ success: true, messageId: 'msg-100' })
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-2' })

    enqueue({ data: [{ id: 'inv-1' }], error: null })
    enqueue({ data: null, error: null })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(mockSupabase.rpc).not.toHaveBeenCalledWith('generate_invoice_number', expect.anything())
  })

  it('does NOT consume an invoice number when PDF render fails (preflight)', async () => {
    const draftWithoutNumber = makeInvoice({
      id: 'inv-1',
      status: 'draft',
      invoice_number: null,
      customer,
      items: invoice.items,
    })

    enqueue({ data: draftWithoutNumber, error: null })
    enqueue({ data: company, error: null })

    // First render call (the preflight) throws.
    mockRenderToBuffer.mockRejectedValueOnce(new Error('PDF render exploded'))

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(500)
    expect((body.error as unknown as { code: string }).code).toBe('INVOICE_SEND_PDF_RENDER_FAILED')
    // Critical: counter must not have advanced.
    expect(mockSupabase.rpc).not.toHaveBeenCalledWith('generate_invoice_number', expect.anything())
    // Email must not have been attempted.
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('an email that fails after issuing leaves the invoice issued and booked, archives its underlag and says so', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link

    mockSendEmail.mockResolvedValue({ success: false, error: 'SMTP error', outcomeUnknown: false })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details: { journal_entry_id: string } }
    }>(response)

    // No provider text leaks, and no "try again": the verifikat is posted, so
    // the invoice cannot go back to draft; it is delivered by hand instead.
    expect(status).toBe(502)
    expect(body.error.code).toBe('INVOICE_SEND_ISSUED_NOT_DELIVERED')
    expect(body.error.message).not.toContain('SMTP')
    expect(body.error.details.journal_entry_id).toBe('je-1')
    expect(findCalls('invoices', 'update')).toEqual([[legacyIssue], [{ journal_entry_id: 'je-1' }]])
    expect(mockUploadDocument).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      'company-1',
      expect.objectContaining({ type: 'application/pdf' }),
      expect.objectContaining({ journal_entry_id: 'je-1' }),
    )
  })

  it('with nothing booked (kontantmetoden) a failed email puts the draft back, so the send can simply be retried', async () => {
    const cashCompany = makeCompanySettings({ accounting_method: 'cash', bankgiro: '123-4567' })
    enqueue({ data: invoice, error: null })
    enqueue({ data: cashCompany, error: null })
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // restore draft (nothing booked)
    mockSendEmail.mockResolvedValue({ success: false, error: 'SMTP error', outcomeUnknown: false })

    const emitSpy = vi.spyOn(eventBus, 'emit')
    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: { retryable?: boolean } }
    }>(response)

    expect(status).toBe(502)
    expect(body.error.code).toBe('INVOICE_SEND_PROVIDER_FAILED')
    expect(body.error.details?.retryable).toBe(true)
    expect(findCalls('invoices', 'update')).toEqual([[legacyIssue], [restoreDraft]])
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
    expect(mockUploadDocument).not.toHaveBeenCalled()
    expect(emitSpy).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'invoice.sent' }))
  })

  // A lost reply, and a service that cannot tell: the customer may have the mail.
  it.each([
    ['a lost reply', { success: false, error: 'timeout', outcomeUnknown: true }],
    ['a service that cannot tell', { success: false, error: 'SMTP error' }],
  ])('no clear answer from the provider (%s): the invoice stays issued and booked, and the answer asks to check', async (_, answer) => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    mockSendEmail.mockResolvedValue(answer)

    const emitSpy = vi.spyOn(eventBus, 'emit')
    const response = await POST(createMockRequest('/api/invoices/inv-1/send', { method: 'POST' }), createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details: { journal_entry_id: string; retryable?: boolean } }
    }>(response)

    expect(status).toBe(502)
    expect(body.error.code).toBe('INVOICE_SEND_UNCONFIRMED')
    expect(body.error.message).toContain('kan ha kommit fram')
    expect(body.error.details.journal_entry_id).toBe('je-1')
    expect(body.error.details.retryable).not.toBe(true)
    expect(findCalls('invoices', 'update')).toEqual([[legacyIssue], [{ journal_entry_id: 'je-1' }]])
    expect(emitSpy).toHaveBeenCalledWith(expect.objectContaining({ type: 'invoice.sent' }))
  })

  it('no clear answer with nothing booked (kontantmetoden): no draft comes back, since sending it would mail the customer twice', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: makeCompanySettings({ accounting_method: 'cash', bankgiro: '123-4567' }), error: null })
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
    mockSendEmail.mockResolvedValue({ success: false, error: 'timeout', outcomeUnknown: true })

    const response = await POST(createMockRequest('/api/invoices/inv-1/send', { method: 'POST' }), createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(502)
    expect(body.error.code).toBe('INVOICE_SEND_UNCONFIRMED')
    expect(findCalls('invoices', 'update')).toEqual([[legacyIssue]])
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  it('does not call the provider when delivery history cannot be saved (the issued invoice is delivered by hand)', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    mockSendTrackedInvoiceEmail.mockRejectedValueOnce(new Error('snapshot insert failed'))

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: unknown }>(response)

    expect(status).toBe(502)
    expect((body.error as { code: string }).code).toBe('INVOICE_SEND_ISSUED_NOT_DELIVERED')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('keeps the retryable provider failure for a credit note (it has its own delivery retry)', async () => {
    const creditNote = makeInvoice({
      id: 'credit-1',
      invoice_number: 'KR-F-2024001',
      status: 'draft',
      credited_invoice_id: 'inv-1',
      customer,
      items: invoice.items,
    })
    enqueue({ data: creditNote, error: null })
    enqueue({ data: company, error: null })
    enqueue({
      data: {
        id: 'inv-1',
        invoice_number: 'F-2024001',
        status: 'sent',
        journal_entry_id: 'original-je-1',
        paid_at: null,
        paid_amount: null,
        total: 12500,
      },
      error: null,
    })
    enqueue({ data: [{ id: 'credit-1' }], error: null }) // credit note flip
    mockSendEmail.mockResolvedValue({ success: false, error: 'SMTP error', outcomeUnknown: false })

    const response = await POST(
      createMockRequest('/api/invoices/credit-1/send', { method: 'POST' }),
      createMockRouteParams({ id: 'credit-1' }),
    )
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: { retryable?: boolean } }
    }>(response)

    expect(status).toBe(502)
    expect(body.error.code).toBe('INVOICE_SEND_PROVIDER_FAILED')
    expect(body.error.details?.retryable).toBe(true)
  })

  it('does not allocate an invoice number when delivery reservation fails', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })
    mockReserveInvoiceDelivery.mockRejectedValueOnce(new Error('reservation failed'))

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(500)
    expect(body.error.code).toBe('INVOICE_SEND_SNAPSHOT_FAILED')
    expect(mockSupabase.rpc).not.toHaveBeenCalledWith('generate_invoice_number', expect.anything())
    expect(mockReleaseInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendTrackedInvoiceEmail).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('gives the reservation back when the send stops before the email', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    mockSendTrackedInvoiceEmail.mockRejectedValueOnce(new Error('the file could not be stored'))

    const response = await POST(
      createMockRequest('/api/invoices/inv-1/send', { method: 'POST' }),
      createMockRouteParams({ id: 'inv-1' }),
    )

    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(mockSendTrackedInvoiceEmail).toHaveBeenCalledTimes(1)
    expect(mockReleaseInvoiceDelivery).toHaveBeenCalledExactlyOnceWith({
      companyId: 'company-1',
      userId: 'user-1',
      deliveryId: 'delivery-1',
    })
  })

  it('gives the reservation back when a step after it throws', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })
    // It has its number, so this is the render that makes the emailed PDF.
    mockRenderToBuffer.mockRejectedValueOnce(new Error('PDF render exploded'))

    const response = await POST(
      createMockRequest('/api/invoices/inv-1/send', { method: 'POST' }),
      createMockRouteParams({ id: 'inv-1' }),
    )

    expect(response.status).toBe(500)
    expect(mockSendTrackedInvoiceEmail).not.toHaveBeenCalled()
    expect(mockReleaseInvoiceDelivery).toHaveBeenCalledTimes(1)
  })

  it('emails the invoice\'s own attachments with the delivery (crm#1269)', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })
    mockSendEmail.mockResolvedValue({ success: true, messageId: 'msg-1' })
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'inv-1' }], error: null })
    enqueue({ data: null, error: null })
    const timeReport = {
      filename: 'tidrapport-juli.pdf',
      content: Buffer.from('%PDF-1.7 time report'),
      contentType: 'application/pdf',
    }
    mockLoadInvoiceEmailAttachments.mockResolvedValue({ ok: true, value: [timeReport] })

    const response = await POST(
      createMockRequest('/api/invoices/inv-1/send', { method: 'POST' }),
      createMockRouteParams({ id: 'inv-1' }),
    )

    expect(response.status).toBe(200)
    expect(mockLoadInvoiceEmailAttachments).toHaveBeenCalledWith(expect.anything(), 'company-1', 'inv-1')
    expect(mockSendTrackedInvoiceEmail).toHaveBeenCalledWith(
      expect.objectContaining({ extraAttachments: [timeReport] }),
    )
    // The email was captured: there is no reservation left to give back.
    expect(mockReleaseInvoiceDelivery).not.toHaveBeenCalled()
    // Read before anything irreversible: the reservation (and the number
    // after it) come only once the files are in hand.
    expect(mockLoadInvoiceEmailAttachments.mock.invocationCallOrder[0]).toBeLessThan(
      mockReserveInvoiceDelivery.mock.invocationCallOrder[0],
    )
  })

  it('refuses attachments over the size limit before a number is allocated or anything issued', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })
    mockLoadInvoiceEmailAttachments.mockResolvedValue({ ok: false, code: 'INVOICE_ATTACHMENTS_TOO_LARGE' })

    const response = await POST(
      createMockRequest('/api/invoices/inv-1/send', { method: 'POST' }),
      createMockRouteParams({ id: 'inv-1' }),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_ATTACHMENTS_TOO_LARGE')
    expect(body.error.message).toContain('25 MB')
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSupabase.rpc).not.toHaveBeenCalledWith('generate_invoice_number', expect.anything())
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('returns 400 on malformed lines before any email is sent', async () => {
    enqueue({ data: invoice, error: null }) // ownership fetch precedes validation
    const request = createMockRequest('/api/invoices/inv-1/send', {
      method: 'POST',
      body: { lines: [{ account_number: 'bad', debit_amount: -1 }] },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(400)
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('returns 400 on unbalanced lines before any email is sent', async () => {
    enqueue({ data: invoice, error: null })
    const request = createMockRequest('/api/invoices/inv-1/send', {
      method: 'POST',
      body: {
        lines: [
          { account_number: '1510', debit_amount: 100, credit_amount: 0 },
          { account_number: '3001', debit_amount: 0, credit_amount: 90 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_MARK_SENT_LINES_UNBALANCED')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('returns 409 before anything is numbered, booked or sent when the lines were edited for the invoice as it was before a change', async () => {
    enqueue({ data: invoice, error: null })
    const request = createMockRequest('/api/invoices/inv-1/send', {
      method: 'POST',
      body: {
        lines: [
          { account_number: '1510', debit_amount: 12500, credit_amount: 0 },
          { account_number: '3001', debit_amount: 0, credit_amount: 10000 },
          { account_number: '2611', debit_amount: 0, credit_amount: 2500 },
        ],
        made_from: bookingRowsMadeFrom({ ...invoice, vat_treatment: 'reverse_charge' }),
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('INVOICE_CHANGED_DURING_ISSUE')
    expect(mockSupabase.rpc).not.toHaveBeenCalledWith('generate_invoice_number', expect.anything())
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('books user-edited lines verbatim and skips accrual schedules', async () => {
    enqueue({ data: invoice, error: null }) // fetch invoice
    enqueue({ data: company, error: null }) // settings
    mockSendEmail.mockResolvedValue({ success: true, messageId: 'msg-lines' })
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-20' })
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip
    enqueue({ data: null, error: null }) // journal_entry_id link

    const lines = [
      { account_number: '1510', debit_amount: 12500, credit_amount: 0 },
      { account_number: '3041', debit_amount: 0, credit_amount: 10000 },
      { account_number: '2611', debit_amount: 0, credit_amount: 2500 },
    ]
    const request = createMockRequest('/api/invoices/inv-1/send', {
      method: 'POST',
      body: { lines, made_from: bookingRowsMadeFrom(invoice) },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    // User-edited lines book exactly as reviewed: no accrual schedules.
    expect(mockCreateSchedules).not.toHaveBeenCalled()
    expect(mockCreateInvoiceJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ id: 'inv-1' }),
      'enskild_firma',
      customer.name,
      expect.objectContaining({
        customLines: [
          expect.objectContaining({ account_number: '1510', debit_amount: 12500 }),
          expect.objectContaining({ account_number: '3041', credit_amount: 10000 }),
          expect.objectContaining({ account_number: '2611', credit_amount: 2500 }),
        ],
      })
    )
  })

  it('returns 400 for an email subject over 200 characters, before anything is issued or sent', async () => {
    enqueue({ data: invoice, error: null }) // ownership fetch precedes validation
    const request = createMockRequest('/api/invoices/inv-1/send', {
      method: 'POST',
      body: { email_subject: 'x'.repeat(201) },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(400)
    expect(mockCreateInvoiceJournalEntry).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('returns 400 for an email message over 5000 characters', async () => {
    enqueue({ data: invoice, error: null })
    const request = createMockRequest('/api/invoices/inv-1/send', {
      method: 'POST',
      body: { email_body: 'x'.repeat(5001) },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))

    expect(response.status).toBe(400)
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('writes the email with this send\'s own subject and message, without storing them', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })
    mockSendEmail.mockResolvedValue({ success: true, messageId: 'msg-texts' })
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip
    enqueue({ data: null, error: null }) // journal_entry_id link

    const request = createMockRequest('/api/invoices/inv-1/send', {
      method: 'POST',
      body: { email_subject: 'Faktura {fakturanummer} för juli', email_body: 'Hej! Här kommer julifakturan.' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))

    expect(response.status).toBe(200)
    const expectedData = expect.objectContaining({
      overrides: { subject: 'Faktura {fakturanummer} för juli', body: 'Hej! Här kommer julifakturan.' },
    })
    expect(vi.mocked(generateInvoiceEmailSubject)).toHaveBeenCalledWith(expectedData)
    expect(vi.mocked(generateInvoiceEmailHtml)).toHaveBeenCalledWith(expectedData)
    expect(vi.mocked(generateInvoiceEmailText)).toHaveBeenCalledWith(expectedData)
    // Never written to the invoice row.
    for (const [payload] of findCalls('invoices', 'update')) {
      expect(payload).not.toHaveProperty('email_subject')
      expect(payload).not.toHaveProperty('email_body')
    }
  })

  it('renders the final PDF as if already sent (no UTKAST banner)', async () => {
    enqueue({ data: invoice, error: null })
    enqueue({ data: company, error: null })

    mockSendEmail.mockResolvedValue({ success: true, messageId: 'msg-banner' })
    mockCreateInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })

    enqueue({ data: [{ id: 'inv-1' }], error: null })
    enqueue({ data: null, error: null })

    const request = createMockRequest('/api/invoices/inv-1/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    // Final render: invoice already has an invoice_number on the fixture, so
    // preflight is skipped and InvoicePDF is called exactly once. The status
    // passed in must be 'sent': otherwise pdf-template.tsx renders the
    // "UTKAST" watermark on the customer's PDF.
    expect(vi.mocked(InvoicePDF)).toHaveBeenCalledTimes(1)
    const renderArgs = vi.mocked(InvoicePDF).mock.calls[0][0]
    expect(renderArgs.invoice.status).toBe('sent')
    expect(renderArgs.invoice.invoice_number).toBe('F-2024001')
  })
})
