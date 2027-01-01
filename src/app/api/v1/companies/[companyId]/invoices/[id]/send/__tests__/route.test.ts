/**
 * Integration tests for POST /api/v1/companies/:companyId/invoices/:id/send.
 *
 * Mocks the email service, PDF renderer, F-series allocator, journal-entry
 * helper, and document uploader so the route's orchestration is what's
 * under test.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(
      `send route tests require NODE_ENV=test (got ${process.env.NODE_ENV ?? 'undefined'})`,
    )
  }
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

// The draft was not saved again in these tests: invoice-as-read.test.ts covers the check itself.
vi.mock('@/lib/invoices/invoice-as-read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/invoice-as-read')>()),
  invoiceLinesAsRead: vi.fn(async () => true),
}))

// The restore of an unbooked draft asks the books on the service role first:
// here they hold no verifikat for the invoice.
vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createServiceClient: () => noBooks.supabase,
}))
const noBooks = createRowsMockSupabase({ journal_entries: [] })

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return {
    ...actual,
    validateApiKey: vi.fn(),
    createServiceClientNoCookies: vi.fn(),
  }
})

vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})

vi.mock('@/lib/invoices/ensure-invoice-number', () => ({
  ensureInvoiceNumber: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/lib/bookkeeping/invoice-entries', () => ({
  createInvoiceJournalEntry: vi.fn().mockResolvedValue({
    id: 'jjjjjjjj-jjjj-4jjj-8jjj-jjjjjjjjjjjj',
  }),
}))

vi.mock('@/lib/core/documents/document-service', () => ({
  uploadDocument: vi.fn().mockResolvedValue({}),
  linkToJournalEntry: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@react-pdf/renderer', () => ({
  renderToBuffer: vi.fn().mockResolvedValue(Buffer.from('pdf-content')),
}))

// Email service mock: configurable per test
const mockSendEmail = vi.fn()
const mockIsConfigured = vi.fn().mockReturnValue(true)
vi.mock('@/lib/email/invoice-sender', () => ({
  resolveInvoiceSender: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/lib/email/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/email/service')>()
  return {
    ...actual,
    getEmailService: () => ({
      isConfigured: mockIsConfigured,
      sendEmail: mockSendEmail,
    }),
  }
})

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
const mockLinkInvoiceAttachments = vi.fn()
const mockLoadInvoiceEmailAttachments = vi.fn()
vi.mock('@/lib/invoices/invoice-attachments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/invoice-attachments')>()),
  linkInvoiceAttachments: (...args: unknown[]) => mockLinkInvoiceAttachments(...args),
  loadInvoiceEmailAttachments: (...args: unknown[]) => mockLoadInvoiceEmailAttachments(...args),
}))
vi.mock('@/lib/invoices/invoice-deliveries', () => ({
  InvoiceDeliverySnapshotError: class InvoiceDeliverySnapshotError extends Error {},
  reserveInvoiceDelivery: (...args: unknown[]) => mockReserveInvoiceDelivery(...args),
  sendTrackedInvoiceEmail: (...args: unknown[]) => mockSendTrackedInvoiceEmail(...args as [never]),
}))

// Partial mock: the route's module graph reaches INVOICE_EMAIL_PLACEHOLDER_KEYS
// through the company-settings staging schema, so keep the real exports and
// stub only the render functions.
vi.mock('@/lib/email/invoice-templates', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/invoice-templates')>()),
  generateInvoiceEmailHtml: vi.fn().mockReturnValue('<html>...</html>'),
  generateInvoiceEmailText: vi.fn().mockReturnValue('plain text'),
  generateInvoiceEmailSubject: vi.fn().mockReturnValue('Faktura'),
}))

vi.mock('@/lib/invoices/pdf-template', () => ({
  InvoicePDF: vi.fn().mockReturnValue({}),
  brandingFromCompanySettings: vi.fn().mockReturnValue({}),
}))

// The sandbox guard reads company_settings.is_sandbox at the top of the
// route; the per-table mock supabase below has no row for that lookup so
// short-circuit the guard in tests.
vi.mock('@/lib/sandbox/guard', () => ({
  guardSandbox: vi.fn().mockResolvedValue(null),
  isSandboxCompany: vi.fn().mockResolvedValue(false),
  sandboxBlockedResponse: vi.fn(),
}))

// Every plan emails; the month's free emails are their own tests (lib/usage).
const freeEmailLimitRefusal = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null))
vi.mock('@/lib/usage/free-email', async () => ({ ...(await import('@/tests/free-email-fake')), freeEmailLimitRefusal }))
// No rate to be had unless a test gives one: a foreign draft keeps the one it holds.
const mockFetchExchangeRate = vi.fn()
vi.mock('@/lib/currency/riksbanken', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/currency/riksbanken')>()),
  fetchExchangeRate: (...args: unknown[]) => mockFetchExchangeRate(...args),
}))
import { InvoicePDF } from '@/lib/invoices/pdf-template'

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { ensureInvoiceNumber as mockedEnsureInvoiceNumber } from '@/lib/invoices/ensure-invoice-number'
import { checkRecipientDomain } from '@/lib/email/recipient-domain'
import { POST as sendInvoice } from '../route'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>
const mockEnsureInvoiceNumber = mockedEnsureInvoiceNumber as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const INVOICE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const USER_ID = 'user-1'

function makeRequest(url: string, body?: unknown): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': 'idem1234-3030-4abc-8def-1234567890ab',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

function makeRawRequest(url: string, body: string): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'idem1234-3030-4abc-8def-1234567890ab',
    },
    body,
  })
}
function detailParams(companyId: string, id: string) {
  return { params: Promise.resolve({ companyId, id }) }
}

const DRAFT_INVOICE = {
  id: INVOICE_ID,
  invoice_design_id: null,
  invoice_number: null,
  customer_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  invoice_date: '2026-05-12',
  due_date: '2026-06-11',
  status: 'draft',
  document_type: 'invoice',
  currency: 'SEK',
  subtotal: 10000,
  vat_amount: 2500,
  total: 12500,
  vat_treatment: 'standard_25',
  moms_ruta: '05',
  credited_invoice_id: null,
  customer: {
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    name: 'Acme AB',
    email: 'billing@acme.test',
    address_line1: 'Storgatan 1',
    postal_code: '111 22',
    city: 'Stockholm',
    country: 'Sweden',
  },
  items: [{ id: 'iiiiiiii-iiii-4iii-8iii-iiiiiiiiiiii', sort_order: 0, description: 'x', quantity: 1, unit: 'st', unit_price: 10000, line_total: 10000, vat_rate: 25, vat_amount: 2500 }],
}

const COMPANY_SETTINGS = {
  company_id: COMPANY_ID,
  company_name: 'Test AB',
  address_line1: 'Testgatan 1',
  postal_code: '111 22',
  city: 'Stockholm',
  email: 'support@test-ab.example',
  invoice_email_cc_addresses: ['fixed-copy@test-ab.example'],
  invoice_email_bcc_addresses: ['fixed-archive@test-ab.example'],
  bankgiro: '123-4567',
  accounting_method: 'accrual',
  entity_type: 'enskild_firma',
}

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: USER_ID,
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['invoices:write'],
    mode: 'live',
  })
  mockIsConfigured.mockReturnValue(true)
  mockSendEmail.mockResolvedValue({ success: true, messageId: 're_abc123' })
  mockLinkInvoiceAttachments.mockResolvedValue({ ok: true, value: [] })
  mockLoadInvoiceEmailAttachments.mockResolvedValue({ ok: true, value: [] })
})

describe('POST /api/v1/companies/:companyId/invoices/:id/send', () => {
  it('returns 401 without an API key', async () => {
    const res = await sendInvoice(
      new Request(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
        { method: 'POST' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body.error.code).toBe('UNAUTHORIZED')
  })

  it('returns 404 when the invoice does not exist', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: null, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_FOUND')
  })

  it('rejects a malformed stored customer email before allocation', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: {
          data: {
            ...DRAFT_INVOICE,
            customer: { ...DRAFT_INVOICE.customer, email: 'not-an-email' },
          },
          error: null,
        },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_NO_CUSTOMER_EMAIL')
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it.each(['SEK', 'EUR'] as const)(
    'rejects a %s invoice without a payment account before number allocation',
    async (currency) => {
      mockServiceClient.mockReturnValue(
        createTableMockSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: { data: { ...DRAFT_INVOICE, currency }, error: null },
          company_settings: {
            data: {
              ...COMPANY_SETTINGS,
              invoice_payment_accounts: {},
              clearing_number: null,
              account_number: null,
              bankgiro: null,
              plusgiro: null,
              swish: null,
              iban: null,
            },
            error: null,
          },
        }).supabase,
      )

      const res = await sendInvoice(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
        detailParams(COMPANY_ID, INVOICE_ID),
      )

      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error.code).toBe('INVOICE_SEND_PAYMENT_ACCOUNT_MISSING')
      expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
      expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
      expect(mockSendEmail).not.toHaveBeenCalled()
    },
  )

  it('rejects issuance when the registered company has no VAT number', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: {
          data: { ...COMPANY_SETTINGS, vat_registered: true, vat_number: null },
          error: null,
        },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_VAT_NUMBER_MISSING')
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  // crm#2080: ML 17 kap 24 § p.6, the buyer's name and address.
  it('rejects a buyer without an address over 4 000 kr before a number is allocated', async () => {
    const nameOnly = { ...DRAFT_INVOICE.customer, address_line1: null, postal_code: null, city: null }
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...DRAFT_INVOICE, customer: nameOnly }, error: null },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_BUYER_ADDRESS_MISSING')
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('sends a förenklad faktura without the buyer address, with a warning', async () => {
    const nameOnly = { ...DRAFT_INVOICE.customer, address_line1: null, postal_code: null, city: null }
    const small = { ...DRAFT_INVOICE, subtotal: 1000, vat_amount: 250, total: 1250, customer: nameOnly }
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: small, error: null },
          { data: { invoice_number: '2026-0042' }, error: null },
        ],
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.status).toBe('sent')
    expect(body.data.warnings).toEqual([expect.objectContaining({ code: 'BUYER_ADDRESS_MISSING' })])
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
  })

  it('returns VALIDATION_ERROR for malformed JSON', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRawRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
        '{"additional_cc":[',
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it.each([
    ['invalid additional_cc', { additional_cc: ['not-an-email'] }],
    [
      'oversized additional_cc',
      { additional_cc: Array.from({ length: 21 }, (_, index) => `copy-${index}@example.test`) },
    ],
    ['invalid additional_bcc', { additional_bcc: ['not-an-email'] }],
    [
      'oversized additional_bcc',
      { additional_bcc: Array.from({ length: 21 }, (_, index) => `archive-${index}@example.test`) },
    ],
    ['an email_subject over 200 characters', { email_subject: 'x'.repeat(201) }],
    ['an email_body over 5000 characters', { email_body: 'x'.repeat(5001) }],
  ])('returns VALIDATION_ERROR for %s', async (_label, requestBody) => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
        requestBody,
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('sends a draft invoice end-to-end and returns 200 with messageId', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: DRAFT_INVOICE, error: null }, // pre-flight fetch
          { data: { invoice_number: '2026-0042' }, error: null }, // re-read after allocation
        ],
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
        {
          additional_cc: ['case-owner@test-ab.example'],
          additional_bcc: ['extra-archive@test-ab.example'],
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.status).toBe('sent')
    expect(body.data.invoice_number).toBe('2026-0042')
    expect(body.data.message_id).toBe('re_abc123')
    expect(body.data.sent_to).toBe('billing@acme.test')
    expect(body.data.cc_addresses).toEqual([
      'fixed-copy@test-ab.example',
      'case-owner@test-ab.example',
    ])
    expect(body.data).not.toHaveProperty('bcc_addresses')
    expect(body.data.journal_entry_id).toBe('jjjjjjjj-jjjj-4jjj-8jjj-jjjjjjjjjjjj')
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    // Issued and booked BEFORE the email leaves.
    const { createInvoiceJournalEntry } = await import('@/lib/bookkeeping/invoice-entries')
    expect(vi.mocked(createInvoiceJournalEntry).mock.invocationCallOrder[0]).toBeLessThan(
      mockSendEmail.mock.invocationCallOrder[0],
    )
    expect(mockSendTrackedInvoiceEmail).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: COMPANY_ID, invoiceId: INVOICE_ID }),
    )
    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        cc: ['fixed-copy@test-ab.example', 'case-owner@test-ab.example'],
        bcc: ['fixed-archive@test-ab.example', 'extra-archive@test-ab.example'],
        attachments: [
          expect.objectContaining({
            filename: 'Test AB x Acme AB Faktura nr 2026-0042 20260512.pdf',
          }),
        ],
      }),
    )
  })

  describe('a recipient domain that takes no mail', () => {
    async function send(query = '') {
      mockServiceClient.mockReturnValue(
        createTableMockSupabase({
          company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
          invoices: [{ data: DRAFT_INVOICE, error: null }, { data: { invoice_number: '2026-0042' }, error: null }],
          company_settings: { data: { ...COMPANY_SETTINGS, invoice_email_bcc_addresses: ['arkiv@hidden.se'] }, error: null },
        }).supabase,
      )
      const res = await sendInvoice(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send${query}`),
        detailParams(COMPANY_ID, INVOICE_ID),
      )
      expect(res.status).toBe(200)
      return (await res.json()).data
    }

    it('is a warning in the answer and in the dry run, the invoice sent, and a blind copy is not named', async () => {
      vi.mocked(checkRecipientDomain).mockImplementation(async (domain) => ({ domain, status: domain === 'test-ab.example' ? 'ok' : 'no_mail' }))
      const warning = { code: 'RECIPIENT_DOMAIN_NO_MAIL', message: expect.stringMatching(/^the domain acme\.test .*the invoice would not arrive/) }

      expect((await send('?dry_run=true')).preview.warnings).toEqual([warning])
      expect(mockSendEmail).not.toHaveBeenCalled()
      expect(await send()).toMatchObject({ status: 'sent', warnings: [warning] })
      expect(mockSendEmail).toHaveBeenCalledTimes(1)
    })

    it('never holds the send up: a lookup without an answer adds nothing', async () => {
      vi.mocked(checkRecipientDomain).mockImplementation(() => new Promise(() => {}))

      expect(await send()).not.toHaveProperty('warnings')
      expect(mockSendEmail).toHaveBeenCalledTimes(1)
    })
  })

  it('attaches attachment_document_ids and emails them after the PDF (crm#1269)', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: DRAFT_INVOICE, error: null },
          { data: { invoice_number: '2026-0042' }, error: null },
        ],
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }).supabase,
    )
    const documentId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const spec = { filename: 'specifikation.pdf', content: Buffer.from('%PDF spec'), contentType: 'application/pdf' }
    mockLoadInvoiceEmailAttachments.mockResolvedValue({ ok: true, value: [spec] })

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`, {
        attachment_document_ids: [documentId],
      }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    expect(mockLinkInvoiceAttachments).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY_ID,
      INVOICE_ID,
      [documentId],
      { dryRun: false },
    )
    expect(mockSendTrackedInvoiceEmail).toHaveBeenCalledWith(
      expect.objectContaining({ extraAttachments: [spec] }),
    )
  })

  it('refuses a document of another company before a number is allocated or anything sent', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }).supabase,
    )
    mockLinkInvoiceAttachments.mockResolvedValue({ ok: false, code: 'INVOICE_ATTACHMENT_DOCUMENT_NOT_FOUND' })

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`, {
        attachment_document_ids: ['eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'],
      }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_ATTACHMENT_DOCUMENT_NOT_FOUND')
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects a malformed attachment_document_ids entry with a validation error', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`, {
        attachment_document_ids: ['not-a-uuid'],
      }),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    expect(mockLinkInvoiceAttachments).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('writes the email with this send\'s own subject and message, without storing them', async () => {
    const mock = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        { data: DRAFT_INVOICE, error: null },
        { data: { invoice_number: '2026-0042' }, error: null },
      ],
      company_settings: { data: COMPANY_SETTINGS, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
        { email_subject: 'Faktura {fakturanummer} för maj', email_body: 'Hej! Här kommer majfakturan.' },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const templates = await import('@/lib/email/invoice-templates')
    const expectedData = expect.objectContaining({
      overrides: { subject: 'Faktura {fakturanummer} för maj', body: 'Hej! Här kommer majfakturan.' },
    })
    expect(vi.mocked(templates.generateInvoiceEmailSubject)).toHaveBeenCalledWith(expectedData)
    expect(vi.mocked(templates.generateInvoiceEmailHtml)).toHaveBeenCalledWith(expectedData)
    expect(vi.mocked(templates.generateInvoiceEmailText)).toHaveBeenCalledWith(expectedData)
    for (const payload of mock.payloads('invoices', 'update')) {
      expect(payload).not.toHaveProperty('email_subject')
      expect(payload).not.toHaveProperty('email_body')
    }
  })

  it('rejects custom recipients from a non-admin company member', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'member' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
        { additional_bcc: ['external@test-ab.example'] },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('FORBIDDEN')
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects a custom recipient collision before allocation', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
        { additional_cc: ['BILLING@acme.test'] },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.collisions).toEqual([
      expect.objectContaining({ conflicts_with: 'to' }),
    ])
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects a combined recipient set over the limit before allocation', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: {
          data: {
            ...COMPANY_SETTINGS,
            invoice_email_cc_addresses: ['fixed-copy@test-ab.example'],
            invoice_email_bcc_addresses: ['fixed-archive@test-ab.example'],
          },
          error: null,
        },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
        {
          additional_cc: Array.from(
            { length: 18 },
            (_, index) => `additional-${index}@example.test`,
          ),
        },
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_TOO_MANY_RECIPIENTS')
    expect(body.error.details.recipient_count).toBe(21)
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects fixed routing over the total limit without per-send additions', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: {
          data: {
            ...COMPANY_SETTINGS,
            invoice_email_cc_addresses: Array.from(
              { length: 19 },
              (_, index) => `fixed-${index}@example.test`,
            ),
            invoice_email_bcc_addresses: ['archive@example.test'],
          },
          error: null,
        },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`,
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_TOO_MANY_RECIPIENTS')
    expect(body.error.details.recipient_count).toBe(21)
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('returns 503 when email service is not configured', async () => {
    mockIsConfigured.mockReturnValue(false)
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_EMAIL_NOT_CONFIGURED')
  })

  it('returns 409 EMAIL_FREE_LIMIT_REACHED once the month\'s free emails are sent, before anything is numbered', async () => {
    freeEmailLimitRefusal.mockResolvedValueOnce({
      ok: false,
      code: 'EMAIL_FREE_LIMIT_REACHED',
      details: { period: '2026-12', included: 25, used: 25, left: 0, requested: 1 },
      messageSv: 'Månadens 25 mejl som ingår utan abonnemang är skickade.',
    })
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('EMAIL_FREE_LIMIT_REACHED')
    expect(body.error.details).toMatchObject({ included: 25, left: 0 })
    expect(freeEmailLimitRefusal).toHaveBeenCalledWith(COMPANY_ID)
  })

  it('returns 400 INVOICE_SEND_NO_CUSTOMER_EMAIL when customer lacks email', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: {
          data: { ...DRAFT_INVOICE, customer: { ...DRAFT_INVOICE.customer, email: null } },
          error: null,
        },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_NO_CUSTOMER_EMAIL')
  })

  it('returns 409 INVOICE_CUSTOMER_MISSING when the customer was deleted (crm#263)', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: {
          data: { ...DRAFT_INVOICE, customer_id: null, customer: null },
          error: null,
        },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_CUSTOMER_MISSING')
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects cancelled invoices with INVOICE_SEND_CANCELLED', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...DRAFT_INVOICE, status: 'cancelled' }, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_CANCELLED')
  })

  it('rejects already-sent invoices with INVOICE_UPDATE_NOT_DRAFT', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...DRAFT_INVOICE, status: 'sent' }, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_UPDATE_NOT_DRAFT')
  })

  it('returns 502 INVOICE_SEND_ISSUED_NOT_DELIVERED when the email fails after the journal entry posted', async () => {
    const { uploadDocument } = await import('@/lib/core/documents/document-service')
    mockSendEmail.mockResolvedValue({ success: false, error: 'rate_limited', outcomeUnknown: false })
    const mock = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        { data: DRAFT_INVOICE, error: null },
        { data: { invoice_number: '2026-0042' }, error: null },
        { data: [{ id: INVOICE_ID }], error: null }, // issue: status flip draft -> sent
        { data: null, error: null }, // journal_entry_id link
      ],
      company_settings: { data: COMPANY_SETTINGS, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    // The verifikat is posted and never undone: the invoice stays issued,
    // its PDF is archived as underlag, and the caller delivers it by hand.
    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_ISSUED_NOT_DELIVERED')
    expect(body.error.details.journal_entry_id).toBe('jjjjjjjj-jjjj-4jjj-8jjj-jjjjjjjjjjjj')
    expect(mock.payloads('invoices', 'update')).not.toContainEqual({ status: 'draft' })
    expect(uploadDocument).toHaveBeenCalledWith(
      expect.anything(),
      USER_ID,
      COMPANY_ID,
      expect.objectContaining({ type: 'application/pdf' }),
      expect.objectContaining({ journal_entry_id: 'jjjjjjjj-jjjj-4jjj-8jjj-jjjjjjjjjjjj' }),
    )
  })

  it('returns 502 INVOICE_SEND_PROVIDER_FAILED with the draft restored when nothing was booked (kontantmetoden)', async () => {
    mockSendEmail.mockResolvedValue({ success: false, error: 'rate_limited', outcomeUnknown: false })
    const mock = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        { data: DRAFT_INVOICE, error: null },
        { data: { invoice_number: '2026-0042' }, error: null },
        { data: [{ id: INVOICE_ID }], error: null }, // issue: status flip draft -> sent
        { data: [{ id: INVOICE_ID }], error: null }, // restore draft (nothing booked)
      ],
      company_settings: { data: { ...COMPANY_SETTINGS, accounting_method: 'cash' }, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_PROVIDER_FAILED')
    expect(mock.payloads('invoices', 'update')).toEqual([{ status: 'sent' }, { status: 'draft' }])
  })

  it.each([
    ['booked', COMPANY_SETTINGS, 'jjjjjjjj-jjjj-4jjj-8jjj-jjjjjjjjjjjj'],
    ['not booked (kontantmetoden)', { ...COMPANY_SETTINGS, accounting_method: 'cash' }, null],
  ])('returns 502 INVOICE_SEND_UNCONFIRMED with the invoice still issued when the provider gave no clear answer: %s', async (_, settings, entryId) => {
    mockSendEmail.mockResolvedValue({ success: false, error: 'timeout', outcomeUnknown: true })
    const mock = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        { data: DRAFT_INVOICE, error: null },
        { data: { invoice_number: '2026-0042' }, error: null },
        { data: [{ id: INVOICE_ID }], error: null }, // issue: status flip draft -> sent
        { data: null, error: null }, // journal_entry_id link
      ],
      company_settings: { data: settings, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_SEND_UNCONFIRMED')
    expect(body.error.details).toMatchObject({ status: 'sent', journal_entry_id: entryId })
    expect(mock.payloads('invoices', 'update')).not.toContainEqual({ status: 'draft' })
  })

  it('never emails an invoice whose journal entry the engine refuses: the engine error, the draft restored', async () => {
    const { createInvoiceJournalEntry } = await import('@/lib/bookkeeping/invoice-entries')
    const { MandatoryDimensionMissingError } = await import('@/lib/bookkeeping/dimension-errors')
    vi.mocked(createInvoiceJournalEntry).mockRejectedValueOnce(
      new MandatoryDimensionMissingError([
        { account_number: '3001', sie_dim_no: '6', dimension_name: 'Projekt' },
      ]),
    )
    const mock = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        { data: DRAFT_INVOICE, error: null },
        { data: { invoice_number: '2026-0042' }, error: null },
        { data: [{ id: INVOICE_ID }], error: null }, // issue: status flip draft -> sent
        { data: [{ id: INVOICE_ID }], error: null }, // rollback to draft
      ],
      company_settings: { data: COMPANY_SETTINGS, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('MANDATORY_DIMENSION_MISSING')
    expect(body.error.details.violations[0].account_number).toBe('3001')
    expect(mockSendTrackedInvoiceEmail).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mock.payloads('invoices', 'update')).toEqual([{ status: 'sent' }, { status: 'draft' }])
  })

  it('never emails an invoice dated where no fiscal year exists: 400 INVOICE_BOOK_NO_FISCAL_PERIOD naming the date', async () => {
    const { createInvoiceJournalEntry } = await import('@/lib/bookkeeping/invoice-entries')
    vi.mocked(createInvoiceJournalEntry).mockResolvedValueOnce(null)
    const mock = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        { data: DRAFT_INVOICE, error: null },
        { data: { invoice_number: '2026-0042' }, error: null },
        { data: [{ id: INVOICE_ID }], error: null }, // issue: status flip draft -> sent
        { data: [{ id: INVOICE_ID }], error: null }, // rollback to draft
      ],
      company_settings: { data: COMPANY_SETTINGS, error: null },
      fiscal_periods: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_BOOK_NO_FISCAL_PERIOD')
    expect(body.error.details).toEqual({ invoiceDate: '2026-05-12' })
    expect(body.error.message).toContain('fakturadatumet 2026-05-12')
    expect(body.error.message_en).toContain('the invoice date 2026-05-12')
    expect(mockSendTrackedInvoiceEmail).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mock.payloads('invoices', 'update')).toEqual([{ status: 'sent' }, { status: 'draft' }])
  })

  describe('a foreign draft saved without a rate', () => {
    const atItsRate = { exchange_rate: 11.2465, exchange_rate_date: '2026-12-21', subtotal_sek: 112465, vat_amount_sek: 28116.25, total_sek: 140581.25 }
    const tables = () =>
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...DRAFT_INVOICE, invoice_number: '2026-0042', currency: 'EUR', invoice_date: '2026-12-21', delivery_date: null }, error: null },
        company_settings: { data: { ...COMPANY_SETTINGS, invoice_payment_accounts: { EUR: { iban: 'SE4550000000058398257466', bic: 'ESSESESS' } } }, error: null },
      })

    beforeEach(() => {
      mockFetchExchangeRate.mockResolvedValueOnce({ currency: 'EUR', rate: 11.2465, date: '2026-12-21' })
    })

    it('is sent and booked at the one read now', async () => {
      const db = tables()
      mockServiceClient.mockReturnValue(db.supabase)

      const res = await sendInvoice(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
        detailParams(COMPANY_ID, INVOICE_ID),
      )

      expect(res.status).toBe(200)
      expect(db.payloads('invoices', 'update')[0]).toEqual(atItsRate)
      const { createInvoiceJournalEntry } = await import('@/lib/bookkeeping/invoice-entries')
      expect(vi.mocked(createInvoiceJournalEntry).mock.calls[0]![3]).toMatchObject(atItsRate)
      expect(vi.mocked(InvoicePDF).mock.calls.at(-1)![0].invoice).toMatchObject(atItsRate)
    })

    it('shows that rate in a dry run, which stores nothing', async () => {
      const db = tables()
      mockServiceClient.mockReturnValue(db.supabase)

      const res = await sendInvoice(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send?dry_run=true`),
        detailParams(COMPANY_ID, INVOICE_ID),
      )

      expect(res.status).toBe(200)
      expect((await res.json()).data.preview).toMatchObject(atItsRate)
      expect(db.payloads('invoices', 'update')).toEqual([])
    })
  })

  it('dry-run validates the pipeline without sending email or allocating a number', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send?dry_run=true`,
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview.status).toBe('sent')
    expect(body.data.preview.would_send_to).toBe('billing@acme.test')
    expect(body.data.preview.would_cc).toBe('fixed-copy@test-ab.example')
    expect(body.data.preview.would_cc_addresses).toEqual(['fixed-copy@test-ab.example'])
    expect(body.data.preview).not.toHaveProperty('would_bcc_addresses')
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    expect(body.data.preview.preflight_pdf_render).toBe('ok')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('dry-run leaves out what is read for the PDF and the issue step only', async () => {
    const forThePdfOnly = {
      deduction_personnummer_encrypted: 'ciphertext',
      autogiro_payer_number: '556677',
      delivery_address: { address_line1: 'Hamngatan 2' },
      is_late_interest_invoice: false,
      email_subject: 'Faktura för maj',
      email_body: 'Här är majfakturan.',
    }
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...DRAFT_INVOICE, ...forThePdfOnly }, error: null },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send?dry_run=true`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const { preview } = (await res.json()).data
    expect(preview).toMatchObject({ id: INVOICE_ID, total: DRAFT_INVOICE.total })
    for (const column of Object.keys(forThePdfOnly)) expect(preview).not.toHaveProperty(column)
  })

  it('rejects credit notes (credited_invoice_id set) with VALIDATION_ERROR', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: {
          data: { ...DRAFT_INVOICE, credited_invoice_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
          error: null,
        },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.field).toBe('credited_invoice_id')
  })

  it('rejects a credit note imported without a link: it is no ordinary invoice', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...DRAFT_INVOICE, total: -500 }, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockEnsureInvoiceNumber).not.toHaveBeenCalled()
  })

  it('refuses a delivery note: it is marked sent, never emailed', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...DRAFT_INVOICE, document_type: 'delivery_note' }, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('INVOICE_SEND_DELIVERY_NOTE')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('refuses a missing ruta', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...DRAFT_INVOICE, moms_ruta: null }, error: null },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    expect((await res.json()).error.details.field).toBe('moms_ruta')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  // A company outside the VAT register: POST /invoices stamps the sale exempt
  // with no ruta, so the "re-create the draft" this used to answer could not help.
  it('sends a momsfri sale, which states no ruta', async () => {
    const momsfri = { ...DRAFT_INVOICE, vat_treatment: 'exempt', moms_ruta: null, vat_amount: 0, total: 10000 }
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: momsfri, error: null },
          { data: { invoice_number: '2026-0042' }, error: null },
        ],
        company_settings: { data: { ...COMPANY_SETTINGS, vat_registered: false }, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
  })

  // `exempt` reaches a draft other ways than a momsfri sale: a treatment alone
  // would send each of these with no ruta, the last booked outside ruta 39.
  it.each([
    ['an import with VAT on the row', { vat_amount: 152 }, true],
    ['a draft left with VAT when its seller left the register', { vat_amount: 2500 }, false],
    ['a 0 % import at a registered seller, its treatment a guess', { vat_amount: 0 }, true],
  ])('refuses %s: it is no momsfri sale', async (_name, row, vat_registered) => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: { ...DRAFT_INVOICE, vat_treatment: 'exempt', moms_ruta: null, ...row }, error: null },
        company_settings: { data: { ...COMPANY_SETTINGS, vat_registered }, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(400)
    expect((await res.json()).error.details.field).toBe('moms_ruta')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('a concurrent issuer (status flip matches 0 rows) stops the send before any email', async () => {
    // The issue step runs before delivery: its compare-and-set is the
    // single-winner lock, so the losing request neither books nor emails.
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: DRAFT_INVOICE, error: null },
          { data: { invoice_number: '2026-0042' }, error: null },
          { data: [], error: null }, // status flip: 0 rows matched
        ],
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('INVOICE_UPDATE_NOT_DRAFT')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('renders the final PDF as if already sent (no UTKAST banner)', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: DRAFT_INVOICE, error: null }, // pre-flight fetch
          { data: { invoice_number: '2026-0043' }, error: null }, // re-read after allocation
        ],
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )
    expect(res.status).toBe(200)

    // DRAFT_INVOICE has invoice_number: null, so isFreshAllocation is true and
    // a preflight render runs first with the F-PREVIEW placeholder. The final
    // render is the second call: its invoice must carry status: 'sent' and
    // the freshly-assigned invoice_number, otherwise the customer's PDF is
    // stamped "UTKAST".
    const calls = vi.mocked(InvoicePDF).mock.calls
    expect(calls.length).toBeGreaterThanOrEqual(2)
    const finalRenderArgs = calls[calls.length - 1][0]
    expect(finalRenderArgs.invoice.status).toBe('sent')
    expect(finalRenderArgs.invoice.invoice_number).toBe('2026-0043')
  })

  it('prints the invoice\'s project on the emailed PDF although the v1 row carries no company_id', async () => {
    const tables = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        { data: { ...DRAFT_INVOICE, default_dimensions: { '6': 'P-100' } }, error: null },
        { data: { invoice_number: '2026-0044' }, error: null },
      ],
      company_settings: { data: { ...COMPANY_SETTINGS, invoice_show_project: true }, error: null },
      dimensions: { data: { id: 'dim-6' }, error: null },
      dimension_values: { data: { name: 'Villa Ekbacken' }, error: null },
    })
    mockServiceClient.mockReturnValue(tables.supabase)

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )
    expect(res.status).toBe(200)

    const calls = vi.mocked(InvoicePDF).mock.calls
    expect(calls[calls.length - 1][0].project).toEqual({ code: 'P-100', name: 'Villa Ekbacken' })
    const registerReads = tables.calls.filter(
      (call) => (call.table === 'dimensions' || call.table === 'dimension_values') && call.method === 'eq' && call.args[0] === 'company_id',
    )
    expect(registerReads.length).toBeGreaterThan(0)
    expect(registerReads.every((call) => call.args[1] === COMPANY_ID)).toBe(true)
  })

  it('fetches customer_number in the customer join so the emailed PDF matches the downloaded one', async () => {
    // The pdf route selects customers(*); this route uses an explicit
    // projection. If customer_number is dropped here, the emailed PDF
    // silently omits the kundnummer that the downloaded PDF shows.
    const supabaseMock = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        { data: DRAFT_INVOICE, error: null },
        { data: { invoice_number: '2026-0042' }, error: null },
      ],
      company_settings: { data: COMPANY_SETTINGS, error: null },
    })
    mockServiceClient.mockReturnValue(supabaseMock.supabase)

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )
    expect(res.status).toBe(200)

    const invoiceFetchProjection = String(supabaseMock.payloads('invoices', 'select').find((c) => typeof c === 'string') ?? '')
    expect(invoiceFetchProjection).toMatch(/customer:customers\([^)]*\bcustomer_number\b[^)]*\)/)
  })

  it('reads every column the issue step compares, the Autogiro payer number the invoice prints among them', async () => {
    const tables = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      invoices: [
        { data: { ...DRAFT_INVOICE, autogiro_payer_number: '556677' }, error: null },
        { data: { invoice_number: '2026-0045' }, error: null },
      ],
      company_settings: { data: COMPANY_SETTINGS, error: null },
    })
    mockServiceClient.mockReturnValue(tables.supabase)

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )
    expect(res.status).toBe(200)

    const projection = String(tables.payloads('invoices', 'select').find((c) => typeof c === 'string'))
    const columns = projection.split(', ')
    const [compared] = tables.payloads('invoices', 'match') as Array<Record<string, unknown>>
    expect(compared).toMatchObject({ autogiro_payer_number: '556677' })
    expect(Object.keys(compared!).filter((column) => !columns.includes(column))).toEqual([])
  })

  it('test-mode key forces dry-run: returns a preview, no email, no number burned', async () => {
    // A test key has no ?dry_run flag, but the wrapper forces dry-run because
    // the key is mode='test'. The send endpoint declares dryRunSupported, so the
    // request is allowed and short-circuits to the preview.
    mockValidate.mockResolvedValue({
      userId: USER_ID,
      companyId: COMPANY_ID,
      apiKeyId: 'ak_test',
      apiKeyName: 'Test key',
      scopes: ['invoices:write'],
      mode: 'test',
    })
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: { data: COMPANY_SETTINGS, error: null },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Gnubok-Mode')).toBe('test')
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview.status).toBe('sent')
    expect(body.data.preview.would_send_to).toBe('billing@acme.test')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects keys without invoices:write scope', async () => {
    mockValidate.mockResolvedValue({
      userId: USER_ID,
      companyId: COMPANY_ID,
      scopes: ['invoices:read'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(createTableMockSupabase({}).supabase)

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(403)
  })
})

describe('POST /api/v1/companies/:companyId/invoices/:id/send honours defer_invoice_booking (#967)', () => {
  it('sends the invoice WITHOUT posting a journal entry when the company defers booking', async () => {
    const { createInvoiceJournalEntry } = await import('@/lib/bookkeeping/invoice-entries')
    vi.mocked(createInvoiceJournalEntry).mockClear()
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: [
          { data: DRAFT_INVOICE, error: null },
          { data: { invoice_number: '2026-0042' }, error: null },
        ],
        company_settings: {
          data: { ...COMPANY_SETTINGS, defer_invoice_booking: true },
          error: null,
        },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`, {}),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.journal_entry_id ?? null).toBeNull()
    expect(createInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  it('dry-run preview reports would_create_journal_entry=false when booking is deferred', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: DRAFT_INVOICE, error: null },
        company_settings: {
          data: { ...COMPANY_SETTINGS, defer_invoice_booking: true },
          error: null,
        },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send?dry_run=true`,
        {},
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.preview.would_create_journal_entry).toBe(false)
    expect(body.data.preview.accounting_method).toBe('accrual')
  })

  // An EU sale is reported for its invoice's period whatever the method (ML
  // 7 kap. 29-30 §§), so under kontantmetoden it is the sale that books at issue.
  const EU_DRAFT_INVOICE = {
    ...DRAFT_INVOICE,
    vat_amount: 0,
    total: 10000,
    vat_treatment: 'reverse_charge',
    moms_ruta: '39',
    customer: {
      ...DRAFT_INVOICE.customer,
      name: 'Beispiel GmbH',
      address_line1: 'Hauptstrasse 1',
      postal_code: '10115',
      city: 'Berlin',
      country: 'DE',
      vat_number: 'DE123456789',
    },
    items: [{ ...DRAFT_INVOICE.items[0], vat_rate: 0, vat_amount: 0 }],
  }

  it.each([
    ['a domestic sale books at payment', DRAFT_INVOICE, false],
    ['an EU sale books at issue', EU_DRAFT_INVOICE, true],
  ])('dry-run under kontantmetoden: %s', async (_label, invoice, expected) => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        invoices: { data: invoice, error: null },
        company_settings: {
          data: { ...COMPANY_SETTINGS, accounting_method: 'cash' },
          error: null,
        },
      }).supabase,
    )

    const res = await sendInvoice(
      makeRequest(
        `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send?dry_run=true`,
        {},
      ),
      detailParams(COMPANY_ID, INVOICE_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.preview.would_create_journal_entry).toBe(expected)
    expect(body.data.preview.accounting_method).toBe('cash')
  })
})
