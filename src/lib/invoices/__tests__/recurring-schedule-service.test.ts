import { describe, it, expect, vi, beforeEach } from 'vitest'

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal: vi.fn(async () => null) }))
// The draft was not saved again in these tests: invoice-as-read.test.ts covers the check itself.
vi.mock('@/lib/invoices/invoice-as-read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/invoice-as-read')>()),
  invoiceLinesAsRead: vi.fn(async () => true),
}))

// Every plan emails; the month's free emails have their own tests (lib/usage).
const freeEmailLimitRefusal = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null))
// The restore of an unbooked draft asks the books on the service role first:
// here they hold no verifikat for the invoice.
vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createServiceClient: () => noBooks.supabase,
}))
const noBooks = createRowsMockSupabase({ journal_entries: [] })

vi.mock('@/lib/usage/free-email', async () => ({ ...(await import('@/tests/free-email-fake')), freeEmailLimitRefusal }))
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  computeNextRunDate,
  computeInitialRunDate,
  rollNextRunDateForward,
  getStockholmDateHour,
  executeRecurringSchedule,
  RecurringInvoiceKeptError,
  RecurringRecordNotLandedError,
} from '@/lib/invoices/recurring-schedule-service'
import { createRowsMockSupabase, createQueuedMockSupabase, makeCustomer, makeCompanySettings } from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import { SMALL_BUSINESS_EXEMPTION_NOTICE_SV } from '@/lib/invoices/vat-rules'
import { InvoiceNumberSeriesBehindError } from '@/lib/invoices/ensure-invoice-number'
import { userFacing } from '@/lib/errors/user-facing'
import {
  DimensionValidationError,
  MandatoryDimensionMissingError,
} from '@/lib/bookkeeping/dimension-errors'

// ── Mocks for the executeRecurringSchedule auto-send path ─────────────
// The pure date-helper tests below don't touch any of these modules.

// log.error is what reaches the error tracker: a draft that could not be
// removed is asserted on it. Every other level stays silent.
const mockLogError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/logger', async (importOriginal) => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: mockLogError, child: vi.fn() }
  logger.child.mockReturnValue(logger)
  return { ...(await importOriginal<typeof import('@/lib/logger')>()), createLogger: () => logger }
})

const mockRenderToBuffer = vi.fn()
vi.mock('@react-pdf/renderer', () => ({
  renderToBuffer: (...args: unknown[]) => mockRenderToBuffer(...args),
}))

const mockFetchExchangeRate = vi.fn()
vi.mock('@/lib/currency/riksbanken', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/currency/riksbanken')>('@/lib/currency/riksbanken')
  return { ...actual, fetchExchangeRate: (...args: unknown[]) => mockFetchExchangeRate(...args) }
})

const mockInvoicePDF = vi.fn()
vi.mock('@/lib/invoices/pdf-template', () => ({
  InvoicePDF: (...args: unknown[]) => mockInvoicePDF(...args),
}))

const mockPrepareRender = vi.fn()
vi.mock('@/lib/invoices/pdf-render-helpers', () => ({
  prepareInvoicePdfRender: (...args: unknown[]) => mockPrepareRender(...args),
}))

const mockApplyPaymentLink = vi.fn()
vi.mock('@/lib/extensions/payment-links', () => ({
  applyPaymentLinkToInvoice: (...args: unknown[]) => mockApplyPaymentLink(...args),
}))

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
vi.mock('@/lib/invoices/invoice-deliveries', () => ({
  InvoiceDeliverySnapshotError: class InvoiceDeliverySnapshotError extends Error {},
  reserveInvoiceDelivery: (...args: unknown[]) => mockReserveInvoiceDelivery(...args),
  sendTrackedInvoiceEmail: (...args: unknown[]) => mockSendTrackedInvoiceEmail(...args as [never]),
}))

vi.mock('@/lib/email/invoice-templates', () => ({
  generateInvoiceEmailHtml: vi.fn().mockReturnValue('<html>Invoice</html>'),
  generateInvoiceEmailText: vi.fn().mockReturnValue('Invoice text'),
  generateInvoiceEmailSubject: vi.fn().mockReturnValue('Faktura F-1'),
}))

const mockIsSandbox = vi.fn()
vi.mock('@/lib/sandbox/guard', () => ({
  isSandboxCompany: (...args: unknown[]) => mockIsSandbox(...args),
}))

const mockHasCapability = vi.fn()
vi.mock('@/lib/entitlements/has-capability', () => ({
  hasCapability: (...args: unknown[]) => mockHasCapability(...args),
}))

const mockEnsureNumber = vi.fn()
vi.mock('@/lib/invoices/ensure-invoice-number', async (importActual) => ({
  // The real InvoiceNumberSeriesBehindError, with the sentence it is shown by.
  ...(await importActual<typeof import('@/lib/invoices/ensure-invoice-number')>()),
  ensureInvoiceNumber: (...args: unknown[]) => mockEnsureNumber(...args),
}))

const mockCreateJE = vi.fn()
vi.mock('@/lib/bookkeeping/invoice-entries', () => ({
  createInvoiceJournalEntry: (...args: unknown[]) => mockCreateJE(...args),
}))

const mockUploadDocument = vi.fn()
vi.mock('@/lib/core/documents/document-service', () => ({
  uploadDocument: (...args: unknown[]) => mockUploadDocument(...args),
  linkToJournalEntry: vi.fn().mockResolvedValue(undefined),
}))

// The way of the automatic send (recurring-send-way.ts has its own tests):
// e-post unless a test names another, so the e-post tests below read the
// database exactly as before.
const mockRecurringSendWay = vi.fn(async () => 'email')
const mockSendByWay = vi.fn()
vi.mock('@/lib/invoices/recurring-send-way', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/invoices/recurring-send-way')>()),
  recurringSendWay: (...args: unknown[]) => mockRecurringSendWay(...(args as [])),
  sendRecurringInvoiceByWay: (...args: unknown[]) => mockSendByWay(...args),
}))

describe('computeNextRunDate', () => {
  it('advances day 15 from January to February', () => {
    const result = computeNextRunDate(new Date(Date.UTC(2026, 0, 15)), 15)
    expect(result).toBe('2026-02-15')
  })

  it('clamps day 31 to last day of February (non-leap)', () => {
    // 2027 February has 28 days.
    const result = computeNextRunDate(new Date(Date.UTC(2027, 0, 31)), 31)
    expect(result).toBe('2027-02-28')
  })

  it('clamps day 31 to last day of February in a leap year', () => {
    const result = computeNextRunDate(new Date(Date.UTC(2028, 0, 31)), 31)
    expect(result).toBe('2028-02-29')
  })

  it('rolls into the next year correctly', () => {
    const result = computeNextRunDate(new Date(Date.UTC(2026, 11, 15)), 15)
    expect(result).toBe('2027-01-15')
  })

  it('clamps day 31 to 30 in 30-day months (April)', () => {
    const result = computeNextRunDate(new Date(Date.UTC(2026, 2, 31)), 31)
    expect(result).toBe('2026-04-30')
  })

  it('rejects invalid day_of_month', () => {
    expect(() => computeNextRunDate(new Date(), 0)).toThrow()
    expect(() => computeNextRunDate(new Date(), 32)).toThrow()
  })

  it('advances a quarter with interval 3', () => {
    const result = computeNextRunDate(new Date(Date.UTC(2026, 0, 15)), 15, 3)
    expect(result).toBe('2026-04-15')
  })

  it('advances a quarter across the year boundary', () => {
    const result = computeNextRunDate(new Date(Date.UTC(2026, 10, 15)), 15, 3)
    expect(result).toBe('2027-02-15')
  })

  it('clamps day 31 when a quarterly step lands in February', () => {
    // Nov 30 + 3 months = Feb; 2027 February has 28 days.
    const result = computeNextRunDate(new Date(Date.UTC(2026, 10, 30)), 31, 3)
    expect(result).toBe('2027-02-28')
  })

  it('advances a full year with interval 12, keeping leap-day clamp', () => {
    // 2028-02-29 (leap) + 12 months, day 29 -> 2029-02-28.
    const result = computeNextRunDate(new Date(Date.UTC(2028, 1, 29)), 29, 12)
    expect(result).toBe('2029-02-28')
  })

  it('advances two years with interval 24, keeping leap-day clamp', () => {
    expect(computeNextRunDate(new Date(Date.UTC(2027, 1, 15)), 15, 24)).toBe('2029-02-15')
    // 2028-02-29 (leap) + 24 months, day 29 -> 2030-02-28.
    expect(computeNextRunDate(new Date(Date.UTC(2028, 1, 29)), 29, 24)).toBe('2030-02-28')
    expect(computeNextRunDate(new Date(Date.UTC(2027, 11, 31)), 31, 24)).toBe('2029-12-31')
  })

  it('rejects invalid interval_months', () => {
    expect(() => computeNextRunDate(new Date(), 15, 0)).toThrow()
    expect(() => computeNextRunDate(new Date(), 15, 25)).toThrow()
    expect(() => computeNextRunDate(new Date(), 15, 1.5)).toThrow()
  })
})

describe('rollNextRunDateForward', () => {
  const today = new Date(Date.UTC(2026, 6, 6)) // 2026-07-06

  it('monthly: rolls a stale date to the next occurrence on or after today', () => {
    expect(rollNextRunDateForward('2026-07-05', today, 5, 1, { allowToday: true }))
      .toBe('2026-08-05')
    expect(rollNextRunDateForward('2026-05-15', today, 15, 1, { allowToday: true }))
      .toBe('2026-07-15')
  })

  it('monthly: allowToday keeps an occurrence landing on today', () => {
    expect(rollNextRunDateForward('2026-06-06', today, 6, 1, { allowToday: true }))
      .toBe('2026-07-06')
  })

  it('monthly: default (strictly future) skips today', () => {
    expect(rollNextRunDateForward('2026-06-06', today, 6, 1)).toBe('2026-08-06')
  })

  it('quarterly: preserves the month phase across a missed run', () => {
    // Jan 15 quarterly run missed; today is Jul 6 -> Jul 15, NOT Feb/Aug 15.
    expect(rollNextRunDateForward('2026-01-15', today, 15, 3, { allowToday: true }))
      .toBe('2026-07-15')
    // Apr 5 missed -> Jul 5 already past today -> Oct 5.
    expect(rollNextRunDateForward('2026-04-05', today, 5, 3, { allowToday: true }))
      .toBe('2026-10-05')
  })

  it('yearly: rolls a missed run a whole year forward', () => {
    expect(rollNextRunDateForward('2026-03-01', today, 1, 12, { allowToday: true }))
      .toBe('2027-03-01')
  })

  it('every other year: a missed run keeps its year, not the next one', () => {
    expect(rollNextRunDateForward('2026-03-01', today, 1, 24, { allowToday: true }))
      .toBe('2028-03-01')
    expect(rollNextRunDateForward('2023-12-01', today, 1, 24, { allowToday: true }))
      .toBe('2027-12-01')
  })

  it('keeps a future anchor as-is (day edit within the anchor month)', () => {
    // Quarterly schedule anchored on Oct; day edited to 20 -> stays in Oct.
    expect(rollNextRunDateForward('2026-10-15', today, 20, 3)).toBe('2026-10-20')
  })

  it('re-derives the day from day_of_month when the anchor was clamped', () => {
    // Anchor 2026-02-28 stored for a day-31 schedule; monthly roll from a
    // stale date recovers day 31 in months that have it.
    expect(rollNextRunDateForward('2026-02-28', today, 31, 1, { allowToday: true }))
      .toBe('2026-07-31')
  })

  it('clamps per month while stepping (quarterly day 31 through February)', () => {
    const winter = new Date(Date.UTC(2027, 1, 10)) // 2027-02-10
    expect(rollNextRunDateForward('2026-11-30', winter, 31, 3, { allowToday: true }))
      .toBe('2027-02-28')
  })

  it('rejects malformed anchors and invalid cadence', () => {
    expect(() => rollNextRunDateForward('2026-1-5', today, 5, 1)).toThrow()
    expect(() => rollNextRunDateForward('2026-01-05', today, 5, 0)).toThrow()
    expect(() => rollNextRunDateForward('2026-01-05', today, 0, 1)).toThrow()
  })

  it('rejects calendar-invalid anchors that pass the shape regex', () => {
    expect(() => rollNextRunDateForward('2026-13-05', today, 5, 1)).toThrow()
    expect(() => rollNextRunDateForward('2026-00-05', today, 5, 1)).toThrow()
    expect(() => rollNextRunDateForward('2026-02-31', today, 31, 1)).toThrow()
    expect(() => rollNextRunDateForward('2026-04-00', today, 5, 1)).toThrow()
  })

  it('rejects fractional day_of_month', () => {
    expect(() => rollNextRunDateForward('2026-01-05', today, 5.5, 1)).toThrow()
    expect(() => computeNextRunDate(today, 15.5)).toThrow()
  })
})

describe('computeInitialRunDate', () => {
  it('picks this month when day_of_month is in the future', () => {
    const today = new Date(Date.UTC(2026, 4, 5)) // 2026-05-05
    expect(computeInitialRunDate(today, 15)).toBe('2026-05-15')
  })

  it('picks today when day_of_month === today', () => {
    const today = new Date(Date.UTC(2026, 4, 15))
    expect(computeInitialRunDate(today, 15)).toBe('2026-05-15')
  })

  it('picks next month when day_of_month is in the past', () => {
    const today = new Date(Date.UTC(2026, 4, 20))
    expect(computeInitialRunDate(today, 15)).toBe('2026-06-15')
  })

  it('honours start_date override', () => {
    const today = new Date(Date.UTC(2026, 4, 20))
    expect(computeInitialRunDate(today, 15, '2027-01-01')).toBe('2027-01-01')
  })

  it('clamps day 31 in February when picking this-month', () => {
    const today = new Date(Date.UTC(2027, 1, 10)) // 2027-02-10, Feb has 28 days
    expect(computeInitialRunDate(today, 31)).toBe('2027-02-28')
  })

  it("reads today on Stockholm's calendar, not UTC's", () => {
    // 2026-05-14 22:30 UTC is already 2026-05-15 00:30 in Stockholm (CEST):
    // day 14 has passed there, so the first run is next month, not a date
    // the start_date validation would call past.
    const now = new Date('2026-05-14T22:30:00Z')
    expect(computeInitialRunDate(now, 14)).toBe('2026-06-14')
    expect(computeInitialRunDate(now, 15)).toBe('2026-05-15')
  })

  it('rejects an invalid day_of_month', () => {
    const today = new Date(Date.UTC(2026, 4, 5))
    expect(() => computeInitialRunDate(today, 0)).toThrow()
    expect(() => computeInitialRunDate(today, 32)).toThrow()
  })
})

describe('getStockholmDateHour', () => {
  it('applies summer offset (CEST, UTC+2)', () => {
    // 2026-07-06 06:00 UTC -> 08:00 Stockholm
    expect(getStockholmDateHour(new Date('2026-07-06T06:00:00Z'))).toEqual({
      date: '2026-07-06',
      hour: 8,
    })
  })

  it('applies winter offset (CET, UTC+1)', () => {
    // 2026-01-15 06:00 UTC -> 07:00 Stockholm
    expect(getStockholmDateHour(new Date('2026-01-15T06:00:00Z'))).toEqual({
      date: '2026-01-15',
      hour: 7,
    })
  })

  it('rolls the date forward across the local midnight boundary', () => {
    // 2026-07-06 22:30 UTC -> 00:30 Stockholm on 2026-07-07 (summer +2)
    expect(getStockholmDateHour(new Date('2026-07-06T22:30:00Z'))).toEqual({
      date: '2026-07-07',
      hour: 0,
    })
  })

  it('reports hour 23 (h23 cycle, never 24) late in the local day', () => {
    // 2026-07-06 21:00 UTC -> 23:00 Stockholm (summer +2)
    expect(getStockholmDateHour(new Date('2026-07-06T21:00:00Z'))).toEqual({
      date: '2026-07-06',
      hour: 23,
    })
  })
})

describe('executeRecurringSchedule auto-send', () => {
  const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
  const client = supabase as unknown as SupabaseClient
  const today = new Date('2026-07-06T06:30:00Z')

  const customer = makeCustomer({
    id: 'cust-1',
    name: 'Kund ÅÄÖ AB',
    email: 'kund@test.se',
  })
  const company = makeCompanySettings({
    company_name: 'Exempelbolaget Sverige',
    accounting_method: 'accrual',
    bankgiro: '123-4567',
    invoice_email_cc_addresses: ['fixed-copy@test.se'],
    invoice_email_bcc_addresses: ['fixed-archive@test.se'],
  })

  function makeSchedule() {
    return {
      id: 'sched-1',
      company_id: 'company-1',
      user_id: 'user-1',
      customer_id: 'cust-1',
      name: 'Monthly retainer',
      day_of_month: 6,
      send_hour: 8,
      payment_terms_days: 30,
      currency: 'SEK',
      your_reference: null,
      our_reference: null,
      notes: null,
      auto_send: true,
      status: 'active',
      next_run_date: '2026-07-06',
      last_run_at: null,
      last_invoice_id: null,
      last_run_warning: null,
      generated_count: 0,
      items: [
        {
          id: 'si-1',
          schedule_id: 'sched-1',
          sort_order: 0,
          description: 'Konsulttimmar',
          quantity: 10,
          unit: 'tim',
          unit_price: 1000,
          vat_rate: 25,
        },
      ],
    } as unknown as Parameters<typeof executeRecurringSchedule>[1]
  }

  // Fresh objects per test: ensureInvoiceNumber and applyPaymentLinkToInvoice
  // mutate the invoice they receive, so shared fixtures would leak state.
  function makeInsertedInvoice() {
    return { id: 'inv-1', invoice_number: null, document_type: 'invoice' }
  }
  function makeCompleteInvoice() {
    return {
      id: 'inv-1',
      invoice_number: 'F-1',
      invoice_date: '2026-07-06',
      status: 'draft',
      document_type: 'invoice',
      currency: 'SEK',
      total: 12500,
      credited_invoice_id: null,
      payment_link_url: null,
      customer,
      items: [{ id: 'item-1', sort_order: 0 }],
    }
  }

  /** Queue up to the send path's company_settings read (see call order in the service). */
  function enqueueUntilSendPath(settings: typeof company = company) {
    enqueue({ data: customer, error: null }) // customers select
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
    enqueue({ data: makeInsertedInvoice(), error: null }) // invoices insert
    enqueue({ data: null, error: null }) // invoice_items insert
    enqueue({ data: makeCompleteInvoice(), error: null }) // re-fetch with relations
    enqueue({ data: settings, error: null }) // company_settings (auto-send)
  }

  /** Queue for the full happy path (see call order in the service). */
  function enqueueHappyPath() {
    enqueueUntilSendPath()
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent (compare-and-set)
    enqueue({ data: null, error: null }) // journal_entry_id write-back
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockIsConfigured.mockReturnValue(true)
    mockIsSandbox.mockResolvedValue(false)
    mockHasCapability.mockResolvedValue(true)
    mockApplyPaymentLink.mockResolvedValue({ failure: null })
    mockEnsureNumber.mockImplementation(
      async (_supabase: unknown, _companyId: unknown, inv: { invoice_number: string | null }) => {
        inv.invoice_number = 'F-1'
        return 'F-1'
      },
    )
    mockPrepareRender.mockResolvedValue({ branding: {}, company })
    mockRenderToBuffer.mockResolvedValue(Buffer.from('fake-pdf'))
    mockInvoicePDF.mockReturnValue('pdf-element')
    mockSendEmail.mockResolvedValue({ success: true, messageId: 'm-1' })
    mockCreateJE.mockResolvedValue({ id: 'je-1' })
    mockUploadDocument.mockResolvedValue({})
  })

  it('refuses to spawn when the VAT registration cannot be read, instead of taking the company for registered', async () => {
    enqueue({ data: customer, error: null }) // customers select
    enqueue({ data: null, error: { message: 'canceling statement due to statement timeout' } }) // company_settings VAT gate

    await expect(executeRecurringSchedule(client, makeSchedule(), today)).rejects.toThrow('VAT registration read failed')
    expect(findCalls('invoices', 'insert')).toHaveLength(0)
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('names a failed customer read as such, never as a missing customer, and writes nothing', async () => {
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }) // customers select

    await expect(executeRecurringSchedule(client, makeSchedule(), today)).rejects.toThrow('failed to read the customer')
    expect(findCalls('invoices', 'insert')).toHaveLength(0)
  })

  it('stores öre-exact line and header amounts for a three-decimal unit price', async () => {
    // The same rule as buildInvoiceWriteData: the line net is whole öre and
    // the header sums are rounded (agent feedback seq 965009).
    enqueueHappyPath()
    const schedule = makeSchedule() as unknown as { items: Array<Record<string, unknown>> }
    schedule.items[0] = { ...schedule.items[0], quantity: 3, unit_price: 33.333, vat_rate: 25 }

    await executeRecurringSchedule(client, schedule as unknown as Parameters<typeof executeRecurringSchedule>[1], today)

    const header = findCalls('invoices', 'insert')[0][0] as Record<string, unknown>
    expect(header).toMatchObject({ subtotal: 100, vat_amount: 25, total: 125, remaining_amount: 125 })
    const rows = findCalls('invoice_items', 'insert')[0][0] as Array<Record<string, unknown>>
    expect(rows[0]).toMatchObject({ line_total: 100, vat_amount: 25 })
  })

  it('takes Er referens from the customer card when the schedule states none (crm#1200)', async () => {
    // Read at each run, so a card change reaches the next invoice.
    const withReference = { ...customer, invoice_reference: 'KST 4410' }
    enqueue({ data: withReference, error: null }) // customers select
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
    enqueue({ data: makeInsertedInvoice(), error: null }) // invoices insert
    enqueue({ data: null, error: null }) // invoice_items insert
    enqueue({ data: makeCompleteInvoice(), error: null }) // re-fetch with relations
    enqueue({ data: company, error: null }) // company_settings (auto-send)
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id write-back

    await executeRecurringSchedule(client, makeSchedule(), today)

    const header = findCalls('invoices', 'insert')[0][0] as Record<string, unknown>
    expect(header.your_reference).toBe('KST 4410')
  })

  it('takes Märkning from the customer card (crm#1477)', async () => {
    // A schedule has no Märkning of its own; read at each run like Er referens.
    enqueue({ data: { ...customer, invoice_marking: '4500012345' }, error: null }) // customers select
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
    enqueue({ data: makeInsertedInvoice(), error: null }) // invoices insert
    enqueue({ data: null, error: null }) // invoice_items insert
    enqueue({ data: makeCompleteInvoice(), error: null }) // re-fetch with relations
    enqueue({ data: company, error: null }) // company_settings (auto-send)
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id write-back

    await executeRecurringSchedule(client, makeSchedule(), today)

    const header = findCalls('invoices', 'insert')[0][0] as Record<string, unknown>
    expect(header.invoice_marking).toBe('4500012345')
  })

  it('keeps the schedule\'s own Er referens over the customer card', async () => {
    enqueue({ data: { ...customer, invoice_reference: 'KST 4410' }, error: null })
    enqueue({ data: { vat_registered: true }, error: null })
    enqueue({ data: makeInsertedInvoice(), error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: makeCompleteInvoice(), error: null })
    enqueue({ data: company, error: null })
    enqueue({ data: [{ id: 'inv-1' }], error: null })
    enqueue({ data: null, error: null })
    const schedule = { ...makeSchedule(), your_reference: 'Anna Andersson' } as Parameters<typeof executeRecurringSchedule>[1]

    await executeRecurringSchedule(client, schedule, today)

    const header = findCalls('invoices', 'insert')[0][0] as Record<string, unknown>
    expect(header.your_reference).toBe('Anna Andersson')
  })

  it('creates a payment link before rendering and passes its QR to the PDF', async () => {
    enqueueHappyPath()
    mockApplyPaymentLink.mockImplementation(
      async (_s: unknown, _c: unknown, _u: unknown, inv: { payment_link_url: string | null }) => {
        inv.payment_link_url = 'https://pay.example/x'
        return { failure: null }
      },
    )

    const result = await executeRecurringSchedule(client, makeSchedule(), today)

    expect(result.autoSent).toBe(true)
    expect(result.warning).toBeNull()
    expect(mockSendTrackedInvoiceEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: 'company-1',
        invoiceId: 'inv-1',
        cc: ['fixed-copy@test.se'],
        bcc: ['fixed-archive@test.se'],
      }),
    )
    expect(mockApplyPaymentLink).toHaveBeenCalledTimes(1)
    expect(mockApplyPaymentLink).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ id: 'inv-1' }),
      expect.anything(),
    )
    // Link applied BEFORE the render so the email button and PDF QR carry it.
    expect(mockApplyPaymentLink.mock.invocationCallOrder[0]).toBeLessThan(
      mockRenderToBuffer.mock.invocationCallOrder[0],
    )
    // The one QR resolved from the renderable copy (status overridden to
    // 'sent'): the company's bankgiro has a wrong check digit and there is no
    // Swish, so auto prints the link the send just created.
    expect(mockInvoicePDF).toHaveBeenCalledWith(
      expect.objectContaining({
        invoice: expect.objectContaining({ payment_link_url: 'https://pay.example/x', status: 'sent' }),
        paymentQr: expect.objectContaining({
          kind: 'payment_link',
          imageDataUrl: expect.stringMatching(/^data:image\/png;base64,/),
        }),
      }),
    )
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({
      attachments: [expect.objectContaining({
        filename: 'Exempelbolaget Sverige x Kund ÅÄÖ AB Faktura nr F-1 20260706.pdf',
      })],
    }))
  })

  it('a payment link failure never blocks the send', async () => {
    enqueueHappyPath()
    mockApplyPaymentLink.mockResolvedValue({ failure: 'Stripe nere' })

    const result = await executeRecurringSchedule(client, makeSchedule(), today)

    expect(result.autoSent).toBe(true)
    expect(result.warning).toBeNull()
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
  })

  it('does not reserve a delivery when the customer email is blank', async () => {
    const customerWithoutEmail = { ...customer, email: '   ' }
    enqueue({ data: customerWithoutEmail, error: null })
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
    enqueue({ data: makeInsertedInvoice(), error: null })
    enqueue({ data: null, error: null })
    enqueue({
      data: { ...makeCompleteInvoice(), customer: customerWithoutEmail },
      error: null,
    })

    const result = await executeRecurringSchedule(client, makeSchedule(), today)

    expect(result.autoSent).toBe(false)
    expect(result.warning).toBe('Auto-utskick misslyckades: fakturan finns som utkast och kan skickas manuellt. Kunden saknar e-postadress. Uppdatera kunduppgifterna först.')
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('keeps the invoice a draft when the registered company has no VAT number', async () => {
    enqueue({ data: customer, error: null })
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
    enqueue({ data: makeInsertedInvoice(), error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: makeCompleteInvoice(), error: null })
    enqueue({ data: { ...company, vat_registered: true, vat_number: null }, error: null }) // company_settings (auto-send)

    const result = await executeRecurringSchedule(client, makeSchedule(), today)

    expect(result.autoSent).toBe(false)
    expect(result.warning).toMatch(/^Auto-utskick misslyckades: .*saknar momsregistreringsnummer/)
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('keeps an invoice with VAT in euro a draft when there is no rate, and the warning says why', async () => {
    const noRate = { currency: 'EUR', vat_amount: 250, exchange_rate: null, subtotal_sek: null, vat_amount_sek: null, total_sek: null }
    const euroAccount = { invoice_payment_accounts: { EUR: { iban: 'SE4550000000058398257466', bic: 'ESSESESS' } } }
    enqueue({ data: customer, error: null })
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
    enqueue({ data: makeInsertedInvoice(), error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: { ...makeCompleteInvoice(), ...noRate }, error: null })
    enqueue({ data: { ...company, ...euroAccount, accounting_method: 'cash' }, error: null }) // company_settings (auto-send)

    const result = await executeRecurringSchedule(client, makeSchedule(), today)

    expect(result.autoSent).toBe(false)
    expect(result.warning).toMatch(/^Auto-utskick misslyckades: .*växelkurs från Riksbanken/)
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('names the currency and the setting when no bank account is chosen for the invoice', async () => {
    enqueue({ data: customer, error: null })
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
    enqueue({ data: makeInsertedInvoice(), error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: { ...makeCompleteInvoice(), currency: 'NOK' }, error: null })
    enqueue({ data: company, error: null }) // company_settings (auto-send)

    const result = await executeRecurringSchedule(client, makeSchedule(), today)

    expect(result.autoSent).toBe(false)
    expect(result.warning).toMatch(/^Auto-utskick misslyckades: .*inget bankkonto är valt för NOK\./)
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
  })

  it('does not reserve an auto-send delivery when configured recipients exceed the limit', async () => {
    enqueue({ data: customer, error: null })
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
    enqueue({ data: makeInsertedInvoice(), error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: makeCompleteInvoice(), error: null })
    enqueue({
      data: {
        ...company,
        invoice_email_cc_addresses: Array.from(
          { length: 20 },
          (_, index) => `fixed-${index}@example.test`,
        ),
        invoice_email_bcc_addresses: [],
      },
      error: null,
    })

    const result = await executeRecurringSchedule(client, makeSchedule(), today)

    expect(result.autoSent).toBe(false)
    expect(result.warning).toMatch(/^Auto-utskick misslyckades: .*högst 20 mottagare/)
    expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    expect(mockRenderToBuffer).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('never auto-sends from a sandbox company; invoice stays an unnumbered draft', async () => {
    mockIsSandbox.mockResolvedValue(true)
    // Sandbox bails before the send path's company_settings/payment-link/
    // render/email, so the queue only covers invoice creation.
    enqueue({ data: customer, error: null })
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
    enqueue({ data: makeInsertedInvoice(), error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: makeCompleteInvoice(), error: null })

    const result = await executeRecurringSchedule(client, makeSchedule(), today)

    expect(result.invoiceId).toBe('inv-1')
    expect(result.autoSent).toBe(false)
    expect(result.warning).toContain('Auto-utskick misslyckades')
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockApplyPaymentLink).not.toHaveBeenCalled()
    expect(mockCreateJE).not.toHaveBeenCalled()
    expect(mockEnsureNumber).not.toHaveBeenCalled()
  })

  it('books the invoice before the email leaves', async () => {
    enqueueHappyPath()

    const result = await executeRecurringSchedule(client, makeSchedule(), today)

    expect(result.autoSent).toBe(true)
    expect(mockCreateJE).toHaveBeenCalledTimes(1)
    expect(mockCreateJE.mock.invocationCallOrder[0]).toBeLessThan(mockSendEmail.mock.invocationCallOrder[0])
    expect(findCalls('invoices', 'update')).toEqual([
      [{ status: 'sent' }],
      [{ journal_entry_id: 'je-1' }],
    ])
  })

  it.each([
    [
      'a required dimension on the revenue account',
      () =>
        new MandatoryDimensionMissingError([
          { account_number: '3001', sie_dim_no: '6', dimension_name: 'Projekt' },
        ]),
      ['Konto 3001 kräver Projekt'],
    ],
    [
      'a schedule tag whose value has since been archived',
      () => new DimensionValidationError([{ sie_dim_no: '6', code: 'P009', reason: 'archived_value' }]),
      // Fragments, not the whole sentence: the engine's wording names the
      // dimension ("... i dimension 6 är arkiverat") once the dimension
      // error-message change lands, and this test must hold either way.
      ['"P009"', 'arkiverat'],
    ],
  ])('%s stops the send: no email, the invoice back to draft, the reason on the schedule', async (_label, refusal, reasonFragments) => {
    enqueueUntilSendPath()
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // no verifikat stands
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // rollback to draft
    mockCreateJE.mockRejectedValue(refusal())
    const sentEvents: unknown[] = []
    eventBus.on('invoice.sent', async (payload) => {
      sentEvents.push(payload)
    })

    const result = await executeRecurringSchedule(client, makeSchedule(), today)

    expect(result.autoSent).toBe(false)
    expect(result.warning).toContain('Auto-utskick stoppades: faktura F-1 kunde inte bokföras')
    for (const fragment of reasonFragments) expect(result.warning).toContain(fragment)
    expect(result.warning).toContain('ligger kvar som utkast')
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockSendTrackedInvoiceEmail).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }], [{ status: 'draft' }]])
    expect(sentEvents).toEqual([])
  })

  it('a draft changed while it was being issued stops the send, and the schedule says so', async () => {
    enqueueUntilSendPath()
    enqueue({ data: [], error: null }) // status flip: the row no longer says what was read
    enqueue({ data: { status: 'draft' }, error: null }) // and it is still a draft

    const result = await executeRecurringSchedule(client, makeSchedule(), today)

    expect(result.autoSent).toBe(false)
    expect(result.warning).toBe(
      'Auto-utskick stoppades: faktura F-1 har inte skickats till kunden. Fakturan ändrades medan den ställdes ut. Inget har skickats eller bokförts. Ladda om, kontrollera fakturan och försök igen.',
    )
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockSendTrackedInvoiceEmail).not.toHaveBeenCalled()
    expect(mockCreateJE).not.toHaveBeenCalled()
  })

  it('no fiscal year for the invoice date stops the send the same way, the date and what to do on the schedule', async () => {
    enqueueUntilSendPath()
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // rollback to draft
    enqueue({ data: { bookkeeping_locked_through: null }, error: null }) // company lock date
    enqueue({ data: null, error: null }) // no fiscal period covers the date
    mockCreateJE.mockResolvedValue(null)

    const result = await executeRecurringSchedule(client, makeSchedule(), today)

    expect(result.autoSent).toBe(false)
    expect(result.warning).toContain('Auto-utskick stoppades: faktura F-1 kunde inte bokföras')
    expect(result.warning).toContain('Det finns inget räkenskapsår som täcker fakturadatumet 2026-07-06.')
    expect(result.warning).toContain('Inställningar → Bokföring och skatt → Räkenskapsår')
    expect(result.warning).toContain('ligger kvar som utkast')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('an email that fails after issuing leaves the invoice issued and booked, archives its PDF and says so', async () => {
    enqueueHappyPath()
    mockSendEmail.mockResolvedValue({ success: false, error: 'SMTP down', outcomeUnknown: false })

    const result = await executeRecurringSchedule(client, makeSchedule(), today)

    expect(result.autoSent).toBe(false)
    expect(result.warning).toContain('Faktura F-1 är utfärdad och bokförd men mejlet gick inte iväg')
    // No rollback: the verifikat is posted, so the invoice stays issued.
    expect(findCalls('invoices', 'update')).toEqual([
      [{ status: 'sent' }],
      [{ journal_entry_id: 'je-1' }],
    ])
    // Finished like mark-sent: the PDF is archived as underlag on the verifikat.
    expect(mockUploadDocument).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      'company-1',
      expect.objectContaining({ type: 'application/pdf' }),
      expect.objectContaining({ journal_entry_id: 'je-1' }),
    )
  })

  it('with nothing booked (deferred booking) a failed email puts the draft back and keeps the manual-send warning', async () => {
    enqueueUntilSendPath({ ...company, defer_invoice_booking: true })
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // restore draft (nothing booked)
    mockSendEmail.mockResolvedValue({ success: false, error: 'SMTP down', outcomeUnknown: false })

    const result = await executeRecurringSchedule(client, makeSchedule(), today)

    expect(result.autoSent).toBe(false)
    expect(result.warning).toBe('Auto-utskick misslyckades: fakturan finns som utkast och kan skickas manuellt.')
    expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }], [{ status: 'draft' }]])
    expect(mockUploadDocument).not.toHaveBeenCalled()
  })

  it.each([
    ['booked', company, 'Faktura F-1 är utfärdad och bokförd.'],
    ['not booked (deferred booking)', { ...company, defer_invoice_booking: true }, 'Faktura F-1 är utfärdad.'],
  ])('no clear answer from the provider leaves the invoice issued, so nothing sends it again, and asks to check: %s', async (_, settings, opening) => {
    const booked = settings === company
    if (booked) {
      enqueueHappyPath()
    } else {
      enqueueUntilSendPath(settings)
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
    }
    mockSendEmail.mockResolvedValue({ success: false, error: 'timeout', outcomeUnknown: true })

    const result = await executeRecurringSchedule(client, makeSchedule(), today)

    expect(result.autoSent).toBe(false)
    expect(result.warning).toContain(opening)
    expect(result.warning).toContain('kan ha kommit fram')
    expect(result.warning).toContain('Fråga kunden innan du skickar igen')
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    expect(findCalls('invoices', 'update')).not.toContainEqual([{ status: 'draft' }])
  })

  it('deferred booking (#967) sends without a verifikat, like every other issue path', async () => {
    enqueueUntilSendPath({ ...company, defer_invoice_booking: true })
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent

    const result = await executeRecurringSchedule(client, makeSchedule(), today)

    expect(result.autoSent).toBe(true)
    expect(mockCreateJE).not.toHaveBeenCalled()
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
  })

  it('route-level suppressAutoSend skips the send path without relying on the internal chokepoint', async () => {
    // Defence in depth (ASVS V2.3): the flag comes from the route's own
    // isSandboxCompany resolution, so sending is suppressed even before the
    // service-internal sandbox check runs. Invoice creation is unaffected.
    enqueue({ data: customer, error: null })
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
    enqueue({ data: makeInsertedInvoice(), error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: makeCompleteInvoice(), error: null })

    const result = await executeRecurringSchedule(client, makeSchedule(), today, {
      suppressAutoSend: true,
    })

    expect(result.invoiceId).toBe('inv-1')
    expect(result.autoSent).toBe(false)
    expect(result.warning).toContain('Auto-utskick misslyckades')
    expect(mockSendEmail).not.toHaveBeenCalled()
    // The suppress branch bails before the email chokepoint entirely.
    expect(mockIsSandbox).not.toHaveBeenCalled()
    expect(mockCreateJE).not.toHaveBeenCalled()
  })

  describe('numbering follows issue, not spawn (crm#1285)', () => {
    function unnumberedCompleteInvoice() {
      return { ...makeCompleteInvoice(), invoice_number: null }
    }
    function collect(type: 'invoice.created' | 'recurring_invoice.executed') {
      const seen: Array<{ invoice: { invoice_number: string | null } }> = []
      eventBus.on(type, async (payload) => {
        seen.push(payload as unknown as { invoice: { invoice_number: string | null } })
      })
      return seen
    }

    it('a draft without auto_send is created unnumbered: no number taken, no invoice.created', async () => {
      enqueue({ data: customer, error: null })
      enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
      enqueue({ data: makeInsertedInvoice(), error: null })
      enqueue({ data: null, error: null })
      enqueue({ data: unnumberedCompleteInvoice(), error: null })
      const created = collect('invoice.created')
      const executed = collect('recurring_invoice.executed')
      const schedule = { ...makeSchedule(), auto_send: false } as Parameters<typeof executeRecurringSchedule>[1]

      const result = await executeRecurringSchedule(client, schedule, today)

      expect(findCalls('invoices', 'insert')[0][0]).toMatchObject({ invoice_number: null })
      expect(mockEnsureNumber).not.toHaveBeenCalled()
      expect(result).toMatchObject({ invoiceId: 'inv-1', invoiceNumber: null, autoSent: false, warning: null })
      // Removable with no gap: nothing was issued, so nothing announces it.
      expect(created).toEqual([])
      expect(executed).toHaveLength(1)
    })

    it('auto-send takes the number after the delivery reservation, before the payment link and the PDF, then emits invoice.created', async () => {
      enqueue({ data: customer, error: null })
      enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
      enqueue({ data: makeInsertedInvoice(), error: null })
      enqueue({ data: null, error: null })
      enqueue({ data: unnumberedCompleteInvoice(), error: null })
      enqueue({ data: company, error: null }) // company_settings (auto-send)
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
      enqueue({ data: null, error: null }) // journal_entry_id write-back
      const created = collect('invoice.created')

      const result = await executeRecurringSchedule(client, makeSchedule(), today)

      expect(result).toMatchObject({ autoSent: true, invoiceNumber: 'F-1' })
      expect(mockEnsureNumber).toHaveBeenCalledTimes(1)
      const numbered = mockEnsureNumber.mock.invocationCallOrder[0]
      expect(mockReserveInvoiceDelivery.mock.invocationCallOrder[0]).toBeLessThan(numbered)
      expect(numbered).toBeLessThan(mockApplyPaymentLink.mock.invocationCallOrder[0])
      expect(numbered).toBeLessThan(mockRenderToBuffer.mock.invocationCallOrder[0])
      expect(created).toHaveLength(1)
      expect(created[0].invoice.invoice_number).toBe('F-1')
    })

    it('an auto-send stopped by a guard before numbering leaves an unnumbered draft', async () => {
      const customerWithoutEmail = { ...customer, email: '' }
      enqueue({ data: customerWithoutEmail, error: null })
      enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
      enqueue({ data: makeInsertedInvoice(), error: null })
      enqueue({ data: null, error: null })
      enqueue({ data: { ...unnumberedCompleteInvoice(), customer: customerWithoutEmail }, error: null })
      const created = collect('invoice.created')

      const result = await executeRecurringSchedule(client, makeSchedule(), today)

      expect(result).toMatchObject({ autoSent: false, invoiceNumber: null })
      expect(result.warning).toContain('Auto-utskick misslyckades')
      expect(mockEnsureNumber).not.toHaveBeenCalled()
      expect(created).toEqual([])
    })

    it.each([
      ['the series is behind', new InvoiceNumberSeriesBehindError({ prefix: '', highest_number: 21, first_allowed: 22 })],
      ['the draft was changed meanwhile', userFacing(new Error('Fakturan ändrades medan den ställdes ut.'), 'INVOICE_CHANGED_DURING_ISSUE')],
    ])('a refused number stops the auto-send with its own sentence before anything is printed: %s', async (_why, refusal) => {
      enqueue({ data: customer, error: null })
      enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
      enqueue({ data: makeInsertedInvoice(), error: null })
      enqueue({ data: null, error: null })
      enqueue({ data: unnumberedCompleteInvoice(), error: null })
      enqueue({ data: company, error: null }) // company_settings (auto-send)
      mockEnsureNumber.mockRejectedValueOnce(refusal)
      const created = collect('invoice.created')

      const result = await executeRecurringSchedule(client, makeSchedule(), today)

      expect(result).toMatchObject({ autoSent: false, invoiceNumber: null })
      expect(result.warning).toContain('Auto-utskick misslyckades')
      expect(result.warning).toContain(refusal.message)
      expect(mockApplyPaymentLink).not.toHaveBeenCalled()
      expect(mockRenderToBuffer).not.toHaveBeenCalled()
      expect(mockSendEmail).not.toHaveBeenCalled()
      expect(created).toEqual([])
    })
  })

  describe("the customer's way: e-faktura, Kivra or Billo before e-post", () => {
    function unnumberedCompleteInvoice() {
      return { ...makeCompleteInvoice(), invoice_number: null }
    }
    /** Up to the invoice the run created, re-fetched with its relations. */
    function enqueueUntilSend() {
      enqueue({ data: customer, error: null }) // customers select
      enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
      enqueue({ data: makeInsertedInvoice(), error: null }) // invoices insert
      enqueue({ data: null, error: null }) // invoice_items insert
      enqueue({ data: unnumberedCompleteInvoice(), error: null }) // re-fetch with relations
    }
    function collectCreated() {
      const seen: Array<{ invoice: { invoice_number: string | null } }> = []
      eventBus.on('invoice.created', async (payload) => {
        seen.push(payload as unknown as { invoice: { invoice_number: string | null } })
      })
      return seen
    }
    const service = { tag: 'service' } as unknown as SupabaseClient

    it('Kivra delivered: the number and invoice.created before the send, no e-post', async () => {
      mockRecurringSendWay.mockResolvedValueOnce('kivra')
      const order: string[] = []
      mockSendByWay.mockImplementationOnce(async () => {
        order.push('send')
        return { kind: 'sent' }
      })
      enqueueUntilSend()
      enqueue({ data: { ...unnumberedCompleteInvoice(), invoice_number: 'F-1', status: 'sent' }, error: null }) // read back
      const created = collectCreated()
      eventBus.on('invoice.created', async () => {
        order.push('created')
      })

      const result = await executeRecurringSchedule(client, makeSchedule(), today, { service })

      expect(result).toMatchObject({ autoSent: true, warning: null, invoiceNumber: 'F-1' })
      expect(mockRecurringSendWay).toHaveBeenCalledWith(expect.objectContaining({ supabase: client, service, companyId: 'company-1' }))
      expect(mockSendByWay).toHaveBeenCalledWith(
        expect.objectContaining({ supabase: client, service, companyId: 'company-1', userId: 'user-1' }),
        'inv-1',
        'kivra',
      )
      expect(mockEnsureNumber).toHaveBeenCalledTimes(1)
      expect(mockEnsureNumber.mock.invocationCallOrder[0]).toBeLessThan(mockSendByWay.mock.invocationCallOrder[0])
      // A receiver sees the invoice created before the send issues it (invoice.sent).
      expect(order).toEqual(['created', 'send'])
      expect(mockSendEmail).not.toHaveBeenCalled()
      expect(created.map((event) => event.invoice.invoice_number)).toEqual(['F-1'])
    })

    it('a series refusal stops before the way is tried, with its own sentence', async () => {
      mockRecurringSendWay.mockResolvedValueOnce('peppol')
      const refusal = new InvoiceNumberSeriesBehindError({ prefix: '', highest_number: 21, first_allowed: 22 })
      mockEnsureNumber.mockRejectedValueOnce(refusal)
      enqueueUntilSend()
      const created = collectCreated()

      const result = await executeRecurringSchedule(client, makeSchedule(), today, { service })

      expect(result).toMatchObject({ autoSent: false, invoiceNumber: null })
      expect(result.warning).toContain('Auto-utskick misslyckades')
      expect(result.warning).toContain(refusal.message)
      expect(mockSendByWay).not.toHaveBeenCalled()
      expect(created).toEqual([])
    })

    it('without a service client the session client is passed on', async () => {
      mockRecurringSendWay.mockResolvedValueOnce('kivra')
      mockSendByWay.mockResolvedValueOnce({ kind: 'sent' })
      enqueueUntilSend()
      enqueue({ data: { ...unnumberedCompleteInvoice(), invoice_number: 'F-7', status: 'sent' }, error: null })

      await executeRecurringSchedule(client, makeSchedule(), today)

      expect(mockSendByWay).toHaveBeenCalledWith(expect.objectContaining({ supabase: client, service: client }), 'inv-1', 'kivra')
    })

    it('no Kivra mailbox: the invoice goes by e-post as before, and the schedule says why', async () => {
      mockRecurringSendWay.mockResolvedValueOnce('kivra')
      mockSendByWay.mockResolvedValueOnce({ kind: 'refused', reason: 'Kunden har ingen brevlåda hos Kivra.' })
      enqueueUntilSend()
      enqueue({ data: { ...unnumberedCompleteInvoice(), invoice_number: 'F-1' }, error: null }) // read back: still a draft
      enqueue({ data: company, error: null }) // company_settings (e-post send)
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // status flip draft -> sent
      enqueue({ data: null, error: null }) // journal_entry_id write-back
      const created = collectCreated()

      const result = await executeRecurringSchedule(client, makeSchedule(), today, { service })

      expect(result).toMatchObject({ autoSent: true, invoiceNumber: 'F-1' })
      expect(result.warning).toBe('Kunden har ingen brevlåda hos Kivra. Fakturan skickades med e-post i stället.')
      expect(mockSendEmail).toHaveBeenCalledTimes(1)
      expect(created.map((event) => event.invoice.invoice_number)).toEqual(['F-1'])
    })

    it('a customer not on Peppol: e-post keeps the number the run took and does not announce it again', async () => {
      mockRecurringSendWay.mockResolvedValueOnce('peppol')
      mockSendByWay.mockResolvedValueOnce({ kind: 'refused', reason: 'Kunden tar inte emot e-fakturor via Peppol.' })
      mockEnsureNumber.mockImplementation(async (_s: unknown, _c: unknown, inv: { invoice_number: string | null }) => {
        inv.invoice_number = inv.invoice_number ?? 'F-1'
        return inv.invoice_number
      })
      enqueueUntilSend()
      enqueue({ data: { ...unnumberedCompleteInvoice(), invoice_number: 'F-1' }, error: null }) // read back: a numbered draft
      enqueue({ data: company, error: null })
      enqueue({ data: [{ id: 'inv-1' }], error: null })
      enqueue({ data: null, error: null })
      const created = collectCreated()

      const result = await executeRecurringSchedule(client, makeSchedule(), today, { service })

      expect(result).toMatchObject({ autoSent: true, invoiceNumber: 'F-1' })
      expect(result.warning).toBe('Kunden tar inte emot e-fakturor via Peppol. Fakturan skickades med e-post i stället.')
      expect(mockSendEmail).toHaveBeenCalledTimes(1)
      expect(created.map((event) => event.invoice.invoice_number)).toEqual(['F-1'])
    })

    it('refused, and the e-post send cannot go either: both reasons, the invoice a draft', async () => {
      mockRecurringSendWay.mockResolvedValueOnce('kivra')
      mockSendByWay.mockResolvedValueOnce({ kind: 'refused', reason: 'Kunden har ingen brevlåda hos Kivra.' })
      mockIsConfigured.mockReturnValue(false)
      enqueueUntilSend()
      enqueue({ data: { ...unnumberedCompleteInvoice(), invoice_number: 'F-1' }, error: null })

      const result = await executeRecurringSchedule(client, makeSchedule(), today, { service })

      // The number was taken before the way was tried: a numbered draft.
      expect(result).toMatchObject({ autoSent: false, invoiceNumber: 'F-1' })
      expect(result.warning).toBe(
        'Kunden har ingen brevlåda hos Kivra. Auto-utskick misslyckades: fakturan finns som utkast och kan skickas manuellt.',
      )
      expect(mockSendEmail).not.toHaveBeenCalled()
    })

    it('a way that took the invoice without a confirmed delivery gets no e-post as well', async () => {
      mockRecurringSendWay.mockResolvedValueOnce('peppol')
      mockSendByWay.mockResolvedValueOnce({ kind: 'failed', warning: 'Auto-utskick som e-faktura blev inte bekräftat.' })
      enqueueUntilSend()
      enqueue({ data: { ...unnumberedCompleteInvoice(), invoice_number: 'F-1', status: 'sent' }, error: null })

      const result = await executeRecurringSchedule(client, makeSchedule(), today, { service })

      expect(result).toMatchObject({ autoSent: false, invoiceNumber: 'F-1', warning: 'Auto-utskick som e-faktura blev inte bekräftat.' })
      expect(mockSendEmail).not.toHaveBeenCalled()
      expect(mockReserveInvoiceDelivery).not.toHaveBeenCalled()
    })

    it('a refusal beside an invoice that is issued anyway sends nothing more', async () => {
      mockRecurringSendWay.mockResolvedValueOnce('kivra')
      mockSendByWay.mockResolvedValueOnce({ kind: 'refused', reason: 'Kunden har ingen brevlåda hos Kivra.' })
      enqueueUntilSend()
      enqueue({ data: { ...unnumberedCompleteInvoice(), invoice_number: 'F-1', status: 'sent' }, error: null })

      const result = await executeRecurringSchedule(client, makeSchedule(), today, { service })

      expect(result.autoSent).toBe(false)
      expect(result.warning).toContain('Kontrollera fakturan')
      expect(mockSendEmail).not.toHaveBeenCalled()
    })

    it('a send that throws is a send not confirmed: the invoice is read back and no e-post goes', async () => {
      mockRecurringSendWay.mockResolvedValueOnce('kivra')
      mockSendByWay.mockRejectedValueOnce(new Error('digital mailbox connection read failed'))
      enqueueUntilSend()
      enqueue({ data: { ...unnumberedCompleteInvoice(), invoice_number: 'F-1' }, error: null })

      const result = await executeRecurringSchedule(client, makeSchedule(), today, { service })

      expect(result).toMatchObject({ autoSent: false, invoiceNumber: 'F-1' })
      expect(result.warning).toContain('till Kivra blev inte bekräftat')
      expect(result.warning).not.toContain('connection read failed')
      expect(mockSendEmail).not.toHaveBeenCalled()
    })

    it('an invoice that cannot be read back after the try gets no e-post: whether it went is not known', async () => {
      mockRecurringSendWay.mockResolvedValueOnce('kivra')
      mockSendByWay.mockResolvedValueOnce({ kind: 'refused', reason: 'Kunden har ingen brevlåda hos Kivra.' })
      enqueueUntilSend()
      enqueue({ data: null, error: { message: 'connection reset' } })

      const result = await executeRecurringSchedule(client, makeSchedule(), today, { service })

      expect(result.autoSent).toBe(false)
      expect(result.warning).toContain('Kontrollera fakturan')
      expect(mockSendEmail).not.toHaveBeenCalled()
    })
  })
})

describe('executeRecurringSchedule line VAT follows the customer (crm#1285)', () => {
  const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
  const client = supabase as unknown as SupabaseClient
  const today = new Date('2026-07-06T06:30:00Z')

  // A foreign business customer's DEFAULT set is a single 0% (huvudregeln,
  // ML 6 kap. 33 §: a B2B service is taxed where the buyer is established).
  // A stored line rate is adopted only inside that default set, the invoice
  // editor's rule (getArticleVatRateAdoptionSet), so the dialog's former
  // hardcoded 25 no longer lands under an export or reverse-charge header.
  const nonEuCustomer = makeCustomer({ id: 'cust-1', customer_type: 'non_eu_business', country: 'GB' })
  const euCustomer = makeCustomer({ id: 'cust-1', customer_type: 'eu_business', vat_number_validated: true, country: 'DE' })
  const domesticCustomer = makeCustomer({ id: 'cust-1', customer_type: 'swedish_business' })

  function makeScheduleWithRates(...vatRates: Array<number | null>) {
    return {
      id: 'sched-1',
      company_id: 'company-1',
      user_id: 'user-1',
      customer_id: 'cust-1',
      name: 'Monthly retainer',
      day_of_month: 6,
      send_hour: 8,
      payment_terms_days: 30,
      currency: 'SEK',
      your_reference: null,
      our_reference: null,
      notes: null,
      auto_send: false,
      status: 'active',
      next_run_date: '2026-07-06',
      last_run_at: null,
      last_invoice_id: null,
      last_run_warning: null,
      generated_count: 0,
      items: vatRates.map((vatRate, index) => ({
        id: `si-${index}`,
        schedule_id: 'sched-1',
        sort_order: index,
        description: `Rad ${index + 1}`,
        quantity: 10,
        unit: 'st',
        unit_price: 1000,
        vat_rate: vatRate,
      })),
    } as unknown as Parameters<typeof executeRecurringSchedule>[1]
  }

  function enqueueCreatePath(customer: ReturnType<typeof makeCustomer>) {
    enqueue({ data: customer, error: null }) // customers select
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
    enqueue({ data: { id: 'inv-1', invoice_number: null, document_type: 'invoice' }, error: null }) // invoices insert
    enqueue({ data: null, error: null }) // invoice_items insert
    enqueue({ data: { id: 'inv-1', invoice_number: null, customer, items: [] }, error: null }) // re-fetch
  }

  function insertedHeader() {
    return findCalls('invoices', 'insert')[0][0] as Record<string, unknown>
  }
  function insertedLines() {
    return findCalls('invoice_items', 'insert')[0][0] as Array<Record<string, unknown>>
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
  })

  it('bills a stored 25% line to a non-EU business at 0% under the export header', async () => {
    enqueueCreatePath(nonEuCustomer)

    await executeRecurringSchedule(client, makeScheduleWithRates(25), today)

    expect(insertedHeader()).toMatchObject({
      vat_treatment: 'export',
      moms_ruta: '40',
      vat_rate: 0,
      vat_amount: 0,
      subtotal: 10000,
      total: 10000,
    })
    expect(insertedLines()[0]).toMatchObject({ vat_rate: 0, vat_amount: 0 })
  })

  it('bills a stored 12% line to a validated EU business at 0% under reverse charge', async () => {
    enqueueCreatePath(euCustomer)

    await executeRecurringSchedule(client, makeScheduleWithRates(12), today)

    expect(insertedHeader()).toMatchObject({ vat_treatment: 'reverse_charge', moms_ruta: '39', vat_amount: 0 })
    expect(insertedLines()[0]).toMatchObject({ vat_rate: 0, vat_amount: 0 })
  })

  it('keeps a domestic customer\'s stored rates (25 and 12) and gives a null line the 25% default', async () => {
    enqueueCreatePath(domesticCustomer)

    await executeRecurringSchedule(client, makeScheduleWithRates(25, 12, null), today)

    expect(insertedLines().map((line) => line.vat_rate)).toEqual([25, 12, 25])
    expect(insertedHeader()).toMatchObject({
      vat_treatment: 'standard_25',
      moms_ruta: '05',
      vat_rate: null, // mixed rates
      vat_amount: 2500 + 1200 + 2500,
    })
  })

  it('still throws for a rate that is not a Swedish VAT rate', async () => {
    enqueue({ data: euCustomer, error: null }) // customers select
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate; throws before any insert

    await expect(
      executeRecurringSchedule(client, makeScheduleWithRates(10), today, { suppressAutoSend: true }),
    ).rejects.toThrow(/VAT rate 10% not allowed/)
  })
})

describe('executeRecurringSchedule foreign-currency rate fetch', () => {
  const { supabase, enqueue, reset } = createQueuedMockSupabase()
  const client = supabase as unknown as SupabaseClient
  const today = new Date('2026-07-06T06:30:00Z')

  const customer = makeCustomer({ id: 'cust-1', name: 'Kund AB' })

  function makeEurSchedule() {
    return {
      id: 'sched-1',
      company_id: 'company-1',
      user_id: 'user-1',
      customer_id: 'cust-1',
      name: 'Monthly EUR retainer',
      day_of_month: 6,
      send_hour: 8,
      payment_terms_days: 30,
      currency: 'EUR',
      your_reference: null,
      our_reference: null,
      notes: null,
      auto_send: false,
      status: 'active',
      next_run_date: '2026-07-06',
      last_run_at: null,
      last_invoice_id: null,
      last_run_warning: null,
      generated_count: 0,
      items: [
        {
          id: 'si-1',
          schedule_id: 'sched-1',
          sort_order: 0,
          description: 'Konsulttimmar',
          quantity: 10,
          unit: 'tim',
          unit_price: 100,
          vat_rate: 25,
        },
      ],
    } as unknown as Parameters<typeof executeRecurringSchedule>[1]
  }

  function enqueueCreateOnlyPath() {
    enqueue({ data: customer, error: null }) // customers select
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
    enqueue({ data: { id: 'inv-1', invoice_number: null, document_type: 'invoice' }, error: null }) // invoices insert
    enqueue({ data: null, error: null }) // invoice_items insert
    enqueue({
      data: { id: 'inv-1', invoice_number: 'F-1', customer, items: [] },
      error: null,
    }) // re-fetch with relations
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockEnsureNumber.mockResolvedValue('F-1')
  })

  it('fetches the rate for the invoice date through the shared cache client', async () => {
    // The cron used to call fetchExchangeRate(currency) with neither the date
    // nor the supabase client, skipping the exchange_rates cache and the
    // Riksbanken-429 fallback that build-invoice-write.ts uses: one transient
    // rate limit left the monthly foreign retainer with exchange_rate NULL
    // forever. The call shape must match buildInvoiceWriteData's.
    mockFetchExchangeRate.mockResolvedValue({ currency: 'EUR', rate: 11.5, date: '2026-07-04' })
    enqueueCreateOnlyPath()

    const result = await executeRecurringSchedule(client, makeEurSchedule(), today, {
      suppressAutoSend: true,
    })

    expect(result.invoiceId).toBe('inv-1')
    expect(mockFetchExchangeRate).toHaveBeenCalledTimes(1)
    const [currencyArg, dateArg, clientArg] = mockFetchExchangeRate.mock.calls[0]
    expect(currencyArg).toBe('EUR')
    expect((dateArg as Date).toISOString().slice(0, 10)).toBe('2026-07-06')
    expect(clientArg).toBe(client)
  })

  it('keeps continue-on-null: a missing rate never fails the cron run', async () => {
    mockFetchExchangeRate.mockResolvedValue(null)
    enqueueCreateOnlyPath()

    const result = await executeRecurringSchedule(client, makeEurSchedule(), today, {
      suppressAutoSend: true,
    })

    expect(result.invoiceId).toBe('inv-1')
  })
})

describe('executeRecurringSchedule dimension propagation', () => {
  const { supabase, enqueue, reset, findCalls, calls } = createQueuedMockSupabase()
  const client = supabase as unknown as SupabaseClient
  const today = new Date('2026-07-06T06:30:00Z')

  const customer = makeCustomer({ id: 'cust-1', email: 'kund@test.se' })

  // The queued mock's chain proxy discards call args by design, so capture
  // .insert payloads per table with a thin wrapper around the original
  // implementation (grabbed once, before any override, to avoid re-wrapping).
  const originalFrom = supabase.from.getMockImplementation()!
  const inserted: Record<string, unknown[]> = {}

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    for (const key of Object.keys(inserted)) delete inserted[key]
    supabase.from.mockImplementation((table: string) => {
      const chain = originalFrom(table) as object
      return new Proxy(chain, {
        get(target, prop, receiver) {
          if (prop === 'insert') {
            return (rows: unknown) => {
              ;(inserted[table] ??= []).push(rows)
              return (Reflect.get(target, prop, receiver) as (r: unknown) => unknown)(rows)
            }
          }
          return Reflect.get(target, prop, receiver)
        },
      })
    })
  })

  function makeTaggedSchedule() {
    return {
      id: 'sched-1',
      company_id: 'company-1',
      user_id: 'user-1',
      customer_id: 'cust-1',
      name: 'Monthly retainer',
      day_of_month: 6,
      send_hour: 8,
      payment_terms_days: 30,
      currency: 'SEK',
      your_reference: null,
      our_reference: null,
      notes: null,
      auto_send: false,
      status: 'active',
      next_run_date: '2026-07-06',
      last_run_at: null,
      last_invoice_id: null,
      last_run_warning: null,
      generated_count: 0,
      default_dimensions: { '1': 'KS1', '6': 'P001' },
      items: [
        {
          id: 'si-1',
          schedule_id: 'sched-1',
          sort_order: 0,
          description: 'Konsulttimmar',
          quantity: 10,
          unit: 'tim',
          unit_price: 1000,
          vat_rate: 25,
          dimensions: { '6': 'P002' },
        },
        {
          id: 'si-2',
          schedule_id: 'sched-1',
          sort_order: 1,
          description: 'Resersättning',
          quantity: 1,
          unit: 'st',
          unit_price: 500,
          vat_rate: 25,
        },
      ],
    } as unknown as Parameters<typeof executeRecurringSchedule>[1]
  }

  function enqueueCreatePath() {
    enqueue({ data: customer, error: null }) // customers select
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
    enqueue({ data: { id: 'inv-1', invoice_number: null, document_type: 'invoice' }, error: null }) // invoices insert
    enqueue({ data: null, error: null }) // invoice_items insert
    enqueue({
      data: { id: 'inv-1', invoice_number: 'F-1', customer, items: [] },
      error: null,
    }) // re-fetch with relations
  }

  it('copies the schedule bag onto the invoice and per-item bags onto items', async () => {
    enqueueCreatePath()

    await executeRecurringSchedule(client, makeTaggedSchedule(), today, {
      suppressAutoSend: true,
    })

    expect(inserted['invoices']).toHaveLength(1)
    expect(inserted['invoices'][0]).toMatchObject({
      default_dimensions: { '1': 'KS1', '6': 'P001' },
    })

    const itemRows = inserted['invoice_items'][0] as Array<Record<string, unknown>>
    expect(itemRows).toHaveLength(2)
    expect(itemRows[0].dimensions).toEqual({ '6': 'P002' })
    // An untagged template item lands as an explicit empty bag, matching the
    // invoice_items column default (never undefined/null).
    expect(itemRows[1].dimensions).toEqual({})
  })

  it('a legacy schedule row without the columns spawns empty bags', async () => {
    enqueueCreatePath()
    const schedule = makeTaggedSchedule() as unknown as Record<string, unknown>
    delete schedule.default_dimensions
    for (const item of schedule.items as Array<Record<string, unknown>>) {
      delete item.dimensions
    }

    await executeRecurringSchedule(
      client,
      schedule as unknown as Parameters<typeof executeRecurringSchedule>[1],
      today,
      { suppressAutoSend: true },
    )

    expect(inserted['invoices'][0]).toMatchObject({ default_dimensions: {} })
    const itemRows = inserted['invoice_items'][0] as Array<Record<string, unknown>>
    expect(itemRows.every((row) => JSON.stringify(row.dimensions) === '{}')).toBe(true)
  })

  describe('onInvoiceCreated: the caller records the invoice before the send', () => {
    it('is called once the invoice and its lines exist, with the invoice id', async () => {
      enqueueCreatePath()
      // What had been written when the hook ran: the header and the lines.
      let writtenAtHook: string[] = []
      const onInvoiceCreated = vi.fn(async () => {
        writtenAtHook = Object.keys(inserted)
      })

      const result = await executeRecurringSchedule(client, makeTaggedSchedule(), today, {
        suppressAutoSend: true,
        onInvoiceCreated,
      })

      expect(onInvoiceCreated).toHaveBeenCalledTimes(1)
      expect(onInvoiceCreated).toHaveBeenCalledWith('inv-1')
      expect(writtenAtHook).toEqual(['invoices', 'invoice_items'])
      expect(result.invoiceId).toBe('inv-1')
    })

    /**
     * The delete statement of this run's draft, call by call: from its
     * delete() to the end of what was asked of the invoices table, so the
     * reload's own .eq('id') cannot stand in for the delete's filter.
     */
    const draftDelete = () => {
      const invoiceCalls = calls.filter((c) => c.table === 'invoices')
      const at = invoiceCalls.findIndex((c) => c.method === 'delete')
      return at < 0 ? null : invoiceCalls.slice(at).map((c) => [c.method, ...c.args])
    }
    const GUARDED_DELETE = [
      ['delete'],
      ['eq', 'id', 'inv-1'],
      ['is', 'invoice_number', null],
      ['eq', 'status', 'draft'],
      ['select', 'id'],
    ]

    it('when it throws RecurringRecordNotLandedError, the unnumbered draft is removed and the error rethrown', async () => {
      enqueueCreatePath()
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // invoices delete
      const emitted = vi.fn()
      eventBus.on('recurring_invoice.executed', emitted)
      const notLanded = new RecurringRecordNotLandedError('inv-1', 'the fence gave the claim back')

      await expect(
        executeRecurringSchedule(client, makeTaggedSchedule(), today, {
          suppressAutoSend: true,
          onInvoiceCreated: async () => {
            throw notLanded
          },
        }),
      ).rejects.toBe(notLanded)

      // Only ever an unnumbered draft: the delete's own filters are the guard.
      expect(draftDelete()).toEqual(GUARDED_DELETE)
      // Nothing was sent or announced for an invoice that no longer exists.
      expect(emitted).not.toHaveBeenCalled()
    })

    it('when it throws RecurringRecordNotLandedError but the draft is not confirmed gone, it is thrown as kept: the caller keeps the schedule held', async () => {
      enqueueCreatePath()
      enqueue({ data: null, error: { message: 'connection reset' } }) // invoices delete answered an error
      const notLanded = new RecurringRecordNotLandedError('inv-1', 'schedule update failed', '2026-07-06T06:30:00.001Z')

      const failure = await executeRecurringSchedule(client, makeTaggedSchedule(), today, {
        suppressAutoSend: true,
        onInvoiceCreated: async () => {
          throw notLanded
        },
      }).catch((err: unknown) => err)

      // Rethrowing the hook's error would let the caller give the run back
      // beside a draft that may still be there: the next run bills the period again.
      expect(failure).toBeInstanceOf(RecurringInvoiceKeptError)
      expect((failure as RecurringInvoiceKeptError).invoiceId).toBe('inv-1')
      expect((failure as RecurringInvoiceKeptError).reason).toBe(notLanded)
      expect(draftDelete()).toEqual(GUARDED_DELETE)
    })

    it('any other error keeps the draft and is thrown as kept: the record may have landed', async () => {
      enqueueCreatePath()
      const emitted = vi.fn()
      eventBus.on('recurring_invoice.executed', emitted)

      const failure = await executeRecurringSchedule(client, makeTaggedSchedule(), today, {
        suppressAutoSend: true,
        onInvoiceCreated: async () => {
          throw new Error('the record of invoice inv-1 on the schedule is not confirmed: connection reset')
        },
      }).catch((err: unknown) => err)

      // Removing it could leave a schedule moved on with no invoice for the period.
      expect(failure).toBeInstanceOf(RecurringInvoiceKeptError)
      expect((failure as RecurringInvoiceKeptError).invoiceId).toBe('inv-1')
      expect(draftDelete()).toBeNull()
      // Not read back either: the caller's fence decides, not a read that could race the write.
      expect(calls.filter((c) => c.table === 'recurring_invoice_schedules')).toEqual([])
      expect(emitted).not.toHaveBeenCalled()
    })

    it('a failure after the record is thrown as kept: the caller must not retry the run', async () => {
      enqueueCreatePath()
      const emit = vi.spyOn(eventBus, 'emit').mockRejectedValueOnce(new Error('bus down'))

      const failure = await executeRecurringSchedule(client, makeTaggedSchedule(), today, {
        suppressAutoSend: true,
        onInvoiceCreated: async () => {},
      }).catch((err: unknown) => err)
      emit.mockRestore()

      expect(failure).toBeInstanceOf(RecurringInvoiceKeptError)
      expect((failure as RecurringInvoiceKeptError).invoiceId).toBe('inv-1')
      expect(draftDelete()).toBeNull()
    })

    it('without the hook a late failure is thrown as it is', async () => {
      enqueueCreatePath()
      const emit = vi.spyOn(eventBus, 'emit').mockRejectedValueOnce(new Error('bus down'))

      const failure = await executeRecurringSchedule(client, makeTaggedSchedule(), today, {
        suppressAutoSend: true,
      }).catch((err: unknown) => err)
      emit.mockRestore()

      expect(failure).not.toBeInstanceOf(RecurringInvoiceKeptError)
      expect((failure as Error).message).toBe('bus down')
    })
  })

  describe('the header is inserted under an id the run generates (accounted#211)', () => {
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    const insertedHeader = () => inserted['invoices']![0] as Record<string, unknown>

    function enqueueUntilInsertFails() {
      enqueue({ data: customer, error: null }) // customers select
      enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
      // postgrest-js answers a gateway timeout or a reset connection as an
      // error and does not retry the POST: the row may be in place.
      enqueue({ data: null, error: { message: 'upstream connect error or disconnect/reset before headers' } })
    }

    it('the insert carries an id generated for this run, a fresh one each run', async () => {
      enqueueCreatePath()
      await executeRecurringSchedule(client, makeTaggedSchedule(), today, { suppressAutoSend: true })
      reset()
      enqueueCreatePath()
      await executeRecurringSchedule(client, makeTaggedSchedule(), today, { suppressAutoSend: true })

      const [first, second] = inserted['invoices'] as Array<Record<string, unknown>>
      expect(first!.id).toMatch(UUID)
      expect(second!.id).toMatch(UUID)
      expect(second!.id).not.toBe(first!.id)
    })

    it('an insert that answers an error and is not found under its id is kept for a caller that records: the run holds the schedule instead of retrying beside it', async () => {
      enqueueUntilInsertFails()
      enqueue({ data: null, error: null }) // the read-back: no row under the run's id, yet
      const onInvoiceCreated = vi.fn()

      const failure = await executeRecurringSchedule(client, makeTaggedSchedule(), today, {
        suppressAutoSend: true,
        onInvoiceCreated,
      }).catch((err: unknown) => err)

      expect(failure).toBeInstanceOf(RecurringInvoiceKeptError)
      expect((failure as RecurringInvoiceKeptError).invoiceId).toBe(insertedHeader().id)
      expect((failure as RecurringInvoiceKeptError).message).toBe(
        'failed to insert invoice from schedule: upstream connect error or disconnect/reset before headers',
      )
      // Read back by the id the run gave it, in its company.
      const readBack = calls.filter((c) => c.table === 'invoices').slice(-4).map((c) => [c.method, ...c.args])
      expect(readBack).toEqual([
        ['select', 'id'],
        ['eq', 'id', insertedHeader().id],
        ['eq', 'company_id', 'company-1'],
        ['maybeSingle'],
      ])
      // Nothing after the insert: no lines, no removal, no record.
      expect(onInvoiceCreated).not.toHaveBeenCalled()
      expect(inserted['invoice_items']).toBeUndefined()
      expect(findCalls('invoices', 'delete')).toHaveLength(0)
    })

    it('an insert that answers an error but landed: the read-back finds it under its id and the run goes on with it (accounted#213)', async () => {
      enqueueUntilInsertFails()
      enqueue({ data: { id: 'inv-1' }, error: null }) // the read-back finds the row
      enqueue({ data: null, error: null }) // invoice_items insert
      enqueue({ data: { id: 'inv-1', invoice_number: null, customer, items: [] }, error: null }) // re-fetch
      const onInvoiceCreated = vi.fn(async () => {})

      const result = await executeRecurringSchedule(client, makeTaggedSchedule(), today, {
        suppressAutoSend: true,
        onInvoiceCreated,
      })

      expect(result.invoiceId).toBe('inv-1')
      expect(onInvoiceCreated).toHaveBeenCalledWith('inv-1')
      expect(inserted['invoices']).toHaveLength(1)
      expect((inserted['invoice_items']![0] as Array<{ invoice_id: string }>)[0]!.invoice_id).toBe('inv-1')
    })

    /** The insert answers `error`; the read-back by its id then answers `readBack`. */
    function enqueueInsertAnswered(error: { code?: string; message: string }, readBack: { data: unknown; error: unknown }) {
      enqueue({ data: customer, error: null }) // customers select
      enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
      enqueue({ data: null, error }) // invoices insert
      enqueue(readBack) // the read-back by the run's own id
    }

    it.each([
      ['a constraint', '23514'],
      ['a serialization failure rolled back', '40001'],
      ['a deferred constraint at commit', '40002'],
      ['a deadlock rolled back', '40P01'],
      ['a row-level security refusal', '42501'],
      ['a trigger', 'P0001'],
      ['PostgREST could not connect', 'PGRST000'],
      ['PostgREST had no schema cache', 'PGRST002'],
      ['no pool connection in time', 'PGRST003'],
    ])('a refusal by the database itself (%s, %s) and no row under the id: nothing landed, the failure as it is, even for a caller that records', async (_what, code) => {
      enqueueInsertAnswered({ code, message: 'refused' }, { data: null, error: null })

      const failure = await executeRecurringSchedule(client, makeTaggedSchedule(), today, {
        suppressAutoSend: true,
        onInvoiceCreated: vi.fn(),
      }).catch((err: unknown) => err)

      // Given back by the caller, so the next run retries.
      expect(failure).not.toBeInstanceOf(RecurringInvoiceKeptError)
      expect((failure as Error).message).toBe('failed to insert invoice from schedule: refused')
      // Read back first, whatever the code.
      expect(findCalls('invoices', 'maybeSingle')).toHaveLength(1)
    })

    it.each([
      ['a client error: the connection lost mid-command, at COMMIT included', 'PGRST001'],
      ['statement completion unknown', '40003'],
      ['a statement timeout', '57014'],
      ['a connection failure', '08006'],
    ])('an answer that does not prove nothing landed (%s, %s) and no row under the id yet: kept, the caller holds the schedule', async (_what, code) => {
      enqueueInsertAnswered({ code, message: 'unsure' }, { data: null, error: null })

      const failure = await executeRecurringSchedule(client, makeTaggedSchedule(), today, {
        suppressAutoSend: true,
        onInvoiceCreated: vi.fn(),
      }).catch((err: unknown) => err)

      expect(failure).toBeInstanceOf(RecurringInvoiceKeptError)
      expect((failure as RecurringInvoiceKeptError).invoiceId).toBe(insertedHeader().id)
    })

    it('a replayed insert answered 23505 on its own key: the read-back finds the row, and the run goes on with it', async () => {
      enqueueInsertAnswered(
        { code: '23505', message: 'duplicate key value violates unique constraint "invoices_pkey"' },
        { data: { id: 'inv-1' }, error: null },
      )
      enqueue({ data: null, error: null }) // invoice_items insert
      enqueue({ data: { id: 'inv-1', invoice_number: null, customer, items: [] }, error: null }) // re-fetch
      const onInvoiceCreated = vi.fn(async () => {})

      const result = await executeRecurringSchedule(client, makeTaggedSchedule(), today, {
        suppressAutoSend: true,
        onInvoiceCreated,
      })

      expect(result.invoiceId).toBe('inv-1')
      expect(onInvoiceCreated).toHaveBeenCalledWith('inv-1')
    })

    it('a refusal code with a read-back that fails is kept: the code alone does not prove the row absent', async () => {
      enqueueInsertAnswered({ code: '23505', message: 'duplicate key' }, { data: null, error: { message: 'connection refused' } })

      const failure = await executeRecurringSchedule(client, makeTaggedSchedule(), today, {
        suppressAutoSend: true,
        onInvoiceCreated: vi.fn(),
      }).catch((err: unknown) => err)

      expect(failure).toBeInstanceOf(RecurringInvoiceKeptError)
    })

    it('without a caller that records, the failure as it is', async () => {
      enqueueUntilInsertFails()
      enqueue({ data: null, error: null }) // the read-back: no row

      const failure = await executeRecurringSchedule(client, makeTaggedSchedule(), today, { suppressAutoSend: true }).catch(
        (err: unknown) => err,
      )

      expect(failure).not.toBeInstanceOf(RecurringInvoiceKeptError)
      expect((failure as Error).message).toBe(
        'failed to insert invoice from schedule: upstream connect error or disconnect/reset before headers',
      )
    })
  })

  describe('a draft the run cannot use is removed, never left beside the next one', () => {
    function enqueueUntilReload(reloaded: unknown) {
      enqueue({ data: customer, error: null }) // customers select
      enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
      enqueue({ data: { id: 'inv-1', invoice_number: null, document_type: 'invoice' }, error: null }) // invoices insert
      enqueue({ data: null, error: null }) // invoice_items insert
      enqueue({ data: reloaded, error: null }) // re-fetch with relations
    }

    it('a failed reload removes the draft before throwing: the retry after the released claim creates the only one', async () => {
      enqueueUntilReload(null)
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // invoices delete
      const onInvoiceCreated = vi.fn()

      await expect(
        executeRecurringSchedule(client, makeTaggedSchedule(), today, { suppressAutoSend: true, onInvoiceCreated }),
      ).rejects.toThrow('failed to reload created invoice')

      const invoiceCalls = calls.filter((c) => c.table === 'invoices')
      const at = invoiceCalls.findIndex((c) => c.method === 'delete')
      expect(invoiceCalls.slice(at).map((c) => [c.method, ...c.args])).toEqual([
        ['delete'],
        ['eq', 'id', 'inv-1'],
        ['is', 'invoice_number', null],
        ['eq', 'status', 'draft'],
        ['select', 'id'],
      ])
      expect(findCalls('invoices', 'delete')).toHaveLength(1)
      expect(onInvoiceCreated).not.toHaveBeenCalled()
    })

    it('with a caller that records (the cron), a draft whose removal is not confirmed is thrown as kept, so the run is not retried beside it', async () => {
      enqueueUntilReload(null)
      enqueue({ data: null, error: { message: 'connection reset' } }) // invoices delete answered an error

      const failure = await executeRecurringSchedule(client, makeTaggedSchedule(), today, {
        suppressAutoSend: true,
        onInvoiceCreated: vi.fn(),
      }).catch((err: unknown) => err)

      expect(failure).toBeInstanceOf(RecurringInvoiceKeptError)
      expect((failure as RecurringInvoiceKeptError).invoiceId).toBe('inv-1')
      expect((failure as RecurringInvoiceKeptError).message).toBe('failed to reload created invoice')
    })

    it('the same for lines that could not be inserted: kept for a caller that records, as it is for any other', async () => {
      const enqueueUntilItemsFail = () => {
        enqueue({ data: customer, error: null }) // customers select
        enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
        enqueue({ data: { id: 'inv-1', invoice_number: null, document_type: 'invoice' }, error: null }) // invoices insert
        enqueue({ data: null, error: { message: 'items down' } }) // invoice_items insert
        enqueue({ data: [], error: null }) // invoices delete matched nothing
      }

      enqueueUntilItemsFail()
      const kept = await executeRecurringSchedule(client, makeTaggedSchedule(), today, {
        suppressAutoSend: true,
        onInvoiceCreated: vi.fn(),
      }).catch((err: unknown) => err)
      expect(kept).toBeInstanceOf(RecurringInvoiceKeptError)
      expect((kept as RecurringInvoiceKeptError).message).toBe('failed to insert invoice items: items down')

      reset()
      enqueueUntilItemsFail()
      const plain = await executeRecurringSchedule(client, makeTaggedSchedule(), today, { suppressAutoSend: true }).catch(
        (err: unknown) => err,
      )
      expect(plain).not.toBeInstanceOf(RecurringInvoiceKeptError)
      expect((plain as Error).message).toBe('failed to insert invoice items: items down')
    })

    it('a removal that deletes nothing is reported as an error, with the original failure still thrown', async () => {
      enqueueUntilReload(null)
      enqueue({ data: [], error: null }) // invoices delete matched no unnumbered draft
      mockLogError.mockClear()

      await expect(
        executeRecurringSchedule(client, makeTaggedSchedule(), today, { suppressAutoSend: true }),
      ).rejects.toThrow('failed to reload created invoice')

      expect(mockLogError).toHaveBeenCalledWith(
        expect.stringContaining('recurring draft could not be removed'),
        expect.any(Error),
        expect.objectContaining({ invoiceId: 'inv-1' }),
      )
    })
  })
})

describe('executeRecurringSchedule VAT registration gate (issue #1719)', () => {
  const { supabase, enqueue, reset } = createQueuedMockSupabase()
  const client = supabase as unknown as SupabaseClient
  const today = new Date('2026-07-06T06:30:00Z')

  const customer = makeCustomer({ id: 'cust-1', customer_type: 'swedish_business' })

  // Capture .insert payloads per table (same pattern as the dimension tests:
  // the queued mock's chain proxy discards call args by design).
  const originalFrom = supabase.from.getMockImplementation()!
  const inserted: Record<string, unknown[]> = {}

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockEnsureNumber.mockResolvedValue('F-1')
    for (const key of Object.keys(inserted)) delete inserted[key]
    supabase.from.mockImplementation((table: string) => {
      const chain = originalFrom(table) as object
      return new Proxy(chain, {
        get(target, prop, receiver) {
          if (prop === 'insert') {
            return (rows: unknown) => {
              ;(inserted[table] ??= []).push(rows)
              return (Reflect.get(target, prop, receiver) as (r: unknown) => unknown)(rows)
            }
          }
          return Reflect.get(target, prop, receiver)
        },
      })
    })
  })

  function makeSchedule() {
    return {
      id: 'sched-1',
      company_id: 'company-1',
      user_id: 'user-1',
      customer_id: 'cust-1',
      name: 'Monthly retainer',
      day_of_month: 6,
      send_hour: 8,
      payment_terms_days: 30,
      currency: 'SEK',
      your_reference: null,
      our_reference: null,
      notes: null,
      auto_send: false,
      status: 'active',
      next_run_date: '2026-07-06',
      last_run_at: null,
      last_invoice_id: null,
      last_run_warning: null,
      generated_count: 0,
      items: [
        {
          id: 'si-1',
          schedule_id: 'sched-1',
          sort_order: 0,
          description: 'Konsulttimmar',
          quantity: 10,
          unit: 'tim',
          unit_price: 1000,
          // The dialog's default for a new template line.
          vat_rate: 25,
        },
        {
          id: 'si-2',
          schedule_id: 'sched-1',
          sort_order: 1,
          description: 'Serviceavgift',
          quantity: 1,
          unit: 'st',
          unit_price: 500,
          // null = inherit customer default at spawn time (25% for a Swedish
          // customer), the other leg of the bug.
          vat_rate: null,
        },
      ],
    } as unknown as Parameters<typeof executeRecurringSchedule>[1]
  }

  function enqueueCreatePath(vatRegistered: boolean | null, smallBusinessExemption = false) {
    enqueue({ data: customer, error: null }) // customers select
    enqueue({
      data: vatRegistered === null ? null : { vat_registered: vatRegistered },
      error: null,
    }) // company_settings VAT gate
    if (vatRegistered === false) {
      enqueue({ data: { vat_small_business_exemption: smallBusinessExemption }, error: null }) // momsbefriad
    }
    enqueue({ data: { id: 'inv-1', invoice_number: null, document_type: 'invoice' }, error: null }) // invoices insert
    enqueue({ data: null, error: null }) // invoice_items insert
    enqueue({
      data: { id: 'inv-1', invoice_number: 'F-1', customer, items: [] },
      error: null,
    }) // re-fetch with relations
  }

  it('spawns a momsfri invoice when the company is not VAT registered', async () => {
    // The reported bug: momskrysset (company_settings.vat_registered) is off,
    // yet the cron-spawned invoice carried 25% moms, from the stored template
    // rate and from the customer-default fallback for null-rate lines.
    enqueueCreatePath(false)

    await executeRecurringSchedule(client, makeSchedule(), today, { suppressAutoSend: true })

    expect(inserted['invoices']).toHaveLength(1)
    expect(inserted['invoices'][0]).toMatchObject({
      subtotal: 10500,
      vat_amount: 0,
      total: 10500,
      vat_treatment: 'exempt',
      vat_rate: 0,
      moms_ruta: null,
      reverse_charge_text: null,
    })

    const itemRows = inserted['invoice_items'][0] as Array<Record<string, unknown>>
    expect(itemRows).toHaveLength(2)
    for (const row of itemRows) {
      expect(row.vat_rate).toBe(0)
      expect(row.vat_amount).toBe(0)
    }
  })

  it('stamps the 18 kap. 4 § notice when the company applies the small-business exemption', async () => {
    enqueueCreatePath(false, true)

    await executeRecurringSchedule(client, makeSchedule(), today, { suppressAutoSend: true })

    expect(inserted['invoices'][0]).toMatchObject({
      vat_amount: 0,
      vat_treatment: 'exempt',
      moms_ruta: null,
      reverse_charge_text: SMALL_BUSINESS_EXEMPTION_NOTICE_SV,
    })
  })

  it('spawns nothing when the exemption cannot be read: with auto_send it would go out without its notice', async () => {
    enqueue({ data: customer, error: null }) // customers select
    enqueue({ data: { vat_registered: false }, error: null }) // company_settings VAT gate
    enqueue({ data: null, error: { code: '08006', message: 'connection failure' } }) // momsbefriad

    await expect(executeRecurringSchedule(client, makeSchedule(), today, { suppressAutoSend: true })).rejects.toThrow(
      'Small-business exemption read failed',
    )
    expect(inserted['invoices'] ?? []).toHaveLength(0)
  })

  it('keeps VAT for a registered company', async () => {
    enqueueCreatePath(true)

    await executeRecurringSchedule(client, makeSchedule(), today, { suppressAutoSend: true })

    expect(inserted['invoices'][0]).toMatchObject({
      subtotal: 10500,
      vat_amount: 2625,
      total: 13125,
      vat_treatment: 'standard_25',
      vat_rate: 25,
      moms_ruta: '05',
    })
  })

  it('treats a missing company_settings row as registered (no behavior change)', async () => {
    enqueueCreatePath(null)

    await executeRecurringSchedule(client, makeSchedule(), today, { suppressAutoSend: true })

    expect(inserted['invoices'][0]).toMatchObject({
      vat_amount: 2625,
      vat_treatment: 'standard_25',
    })
  })
})

describe('executeRecurringSchedule text rows and placeholders', () => {
  const { supabase, enqueue, reset } = createQueuedMockSupabase()
  const inserted: Record<string, unknown[]> = {}
  const baseFrom = supabase.from.getMockImplementation()!
  supabase.from.mockImplementation((table: string) => {
    const chain = baseFrom(table) as object
    return new Proxy(chain, {
      get(target, prop, receiver) {
        if (prop === 'insert') {
          return (rows: unknown) => {
            ;(inserted[table] ??= []).push(rows)
            return (Reflect.get(target, prop, receiver) as (r: unknown) => unknown)(rows)
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })
  })
  const client = supabase as unknown as SupabaseClient
  const today = new Date('2026-10-05T06:30:00Z')
  const customer = makeCustomer({ id: 'cust-1', language: 'sv' })

  function makeSchedule(overrides: Record<string, unknown> = {}) {
    return {
      id: 'sched-1',
      company_id: 'company-1',
      user_id: 'user-1',
      customer_id: 'cust-1',
      name: 'Retainer',
      day_of_month: 5,
      interval_months: 1,
      send_hour: 8,
      payment_terms_days: 30,
      currency: 'SEK',
      your_reference: null,
      our_reference: null,
      notes: 'Fakturan avser {månad} {år}. Period {periodstart} - {periodslut}.',
      period_start: '2026-10-01',
      auto_send: false,
      status: 'active',
      next_run_date: '2026-10-05',
      last_run_at: null,
      last_invoice_id: null,
      last_run_warning: null,
      generated_count: 0,
      items: [
        { id: 'si-0', schedule_id: 'sched-1', sort_order: 0, line_type: 'text', description: 'Arbete utfört i {föregående månad}', quantity: 0, unit: '', unit_price: 0, vat_rate: null },
        { id: 'si-1', schedule_id: 'sched-1', sort_order: 1, line_type: 'product', description: 'Konsulttimmar {månad}', quantity: 10, unit: 'tim', unit_price: 1000, vat_rate: 25 },
        { id: 'si-2', schedule_id: 'sched-1', sort_order: 2, line_type: 'text', description: '', quantity: 0, unit: '', unit_price: 0, vat_rate: null },
      ],
      ...overrides,
    } as unknown as Parameters<typeof executeRecurringSchedule>[1]
  }

  function enqueueSpawn() {
    enqueue({ data: customer, error: null }) // customers select
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
    enqueue({ data: { id: 'inv-1', invoice_number: null, document_type: 'invoice' }, error: null }) // invoices insert
    enqueue({ data: null, error: null }) // invoice_items insert
    enqueue({ data: { id: 'inv-1', invoice_number: 'F-1', customer, items: [] }, error: null }) // re-fetch
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    for (const key of Object.keys(inserted)) delete inserted[key]
    mockEnsureNumber.mockImplementation(
      async (_supabase: unknown, _companyId: unknown, inv: { invoice_number: string | null }) => {
        inv.invoice_number = 'F-1'
        return 'F-1'
      },
    )
  })

  it('substitutes placeholders in notes and descriptions, copies text rows, and bills only product rows', async () => {
    enqueueSpawn()
    const result = await executeRecurringSchedule(client, makeSchedule(), today)
    expect(result.invoiceId).toBe('inv-1')

    const header = inserted['invoices'][0] as Record<string, unknown>
    expect(header.notes).toBe('Fakturan avser oktober 2026. Period 2026-10-01 - 2026-10-31.')
    // Totals come from the single product row only: 10 x 1000 + 25 % VAT.
    expect(header.subtotal).toBe(10000)
    expect(header.vat_amount).toBe(2500)
    expect(header.total).toBe(12500)

    const rows = inserted['invoice_items'][0] as Array<Record<string, unknown>>
    expect(rows.map((r) => [r.line_type, r.description])).toEqual([
      ['text', 'Arbete utfört i september'],
      ['product', 'Konsulttimmar oktober'],
      ['text', ''],
    ])
    expect(rows[0]).toMatchObject({ quantity: 0, unit: '', unit_price: 0, line_total: 0, vat_rate: 0, vat_amount: 0 })
    expect(rows[1]).toMatchObject({ quantity: 10, unit: 'tim', unit_price: 1000, line_total: 10000, vat_rate: 25, vat_amount: 2500 })
  })

  it('refuses a schedule whose only rows are text rows', async () => {
    enqueue({ data: customer, error: null })
    enqueue({ data: { vat_registered: true }, error: null })
    await expect(
      executeRecurringSchedule(
        client,
        makeSchedule({
          items: [{ id: 'si-0', schedule_id: 'sched-1', sort_order: 0, line_type: 'text', description: 'Bara text', quantity: 0, unit: '', unit_price: 0, vat_rate: null }],
        }),
        today,
      ),
    ).rejects.toThrow(/no billable items/)
    expect(inserted['invoices']).toBeUndefined()
  })

  it('dates the invoice on the Stockholm day of the run, not the UTC day (#58)', async () => {
    // Winter time: 23:30Z on 31 October is 00:30 on 1 November in Stockholm
    // (a "Skapa faktura nu" click, or a schedule sending at 00:00).
    enqueueSpawn()
    await executeRecurringSchedule(client, makeSchedule(), new Date('2026-10-31T23:30:00Z'))
    const header = inserted['invoices'][0] as Record<string, unknown>
    expect(header).toMatchObject({ invoice_date: '2026-11-01', due_date: '2026-12-01' })
    expect(header.notes).toBe('Fakturan avser november 2026. Period 2026-10-01 - 2026-10-31.')
    const rows = inserted['invoice_items'][0] as Array<Record<string, unknown>>
    expect(rows[1].description).toBe('Konsulttimmar november')
  })

  it('dates the invoice on the Stockholm day in summer time too (#58)', async () => {
    // 22:30Z on 31 August is 00:30 on 1 September in Stockholm (CEST).
    enqueueSpawn()
    await executeRecurringSchedule(client, makeSchedule(), new Date('2026-08-31T22:30:00Z'))
    const header = inserted['invoices'][0] as Record<string, unknown>
    expect(header).toMatchObject({ invoice_date: '2026-09-01', due_date: '2026-10-01' })
    expect(header.notes).toMatch(/^Fakturan avser september 2026\./)
  })

  it('keeps the same day for a run late in the Swedish evening', async () => {
    // 21:30Z on 31 August is 23:30 the same day in Stockholm.
    enqueueSpawn()
    await executeRecurringSchedule(client, makeSchedule(), new Date('2026-08-31T21:30:00Z'))
    const header = inserted['invoices'][0] as Record<string, unknown>
    expect(header).toMatchObject({ invoice_date: '2026-08-31', due_date: '2026-09-30' })
  })

  describe('periodisering to the period the invoice covers (accrue_to_period)', () => {
    const rent = (overrides: Record<string, unknown> = {}) =>
      makeSchedule({
        notes: null,
        period_start: '2027-01-01',
        items: [
          { id: 'si-0', schedule_id: 'sched-1', sort_order: 0, line_type: 'text', description: 'Hyra', quantity: 0, unit: '', unit_price: 0, vat_rate: null },
          { id: 'si-1', schedule_id: 'sched-1', sort_order: 1, line_type: 'product', description: 'Hyra', quantity: 1, unit: 'mån', unit_price: 8000, vat_rate: 0, accrue_to_period: true },
          { id: 'si-2', schedule_id: 'sched-1', sort_order: 2, line_type: 'product', description: 'Nyckel', quantity: 1, unit: 'st', unit_price: 200, vat_rate: 25, accrue_to_period: false },
        ],
        ...overrides,
      })
    const december = new Date('2026-12-15T07:00:00Z')
    const NOT_DEFERRED = { accrual_period_start: null, accrual_period_end: null, accrual_balance_account: null }

    function enqueueAccrualSpawn(method: unknown = { accounting_method: 'accrual' }, buyer: unknown = customer) {
      enqueue({ data: buyer, error: null }) // customers select
      enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
      enqueue({ data: method, error: null }) // company_settings accounting_method
      enqueue({ data: { id: 'inv-1', invoice_number: null, document_type: 'invoice' }, error: null }) // invoices insert
      enqueue({ data: null, error: null }) // invoice_items insert
      enqueue({ data: { id: 'inv-1', invoice_number: null, customer: buyer, items: [] }, error: null }) // re-fetch
    }
    const lines = () => inserted['invoice_items'][0] as Array<Record<string, unknown>>

    it('puts the period on the lines that ask for it, December invoicing January', async () => {
      enqueueAccrualSpawn()
      const result = await executeRecurringSchedule(client, rent(), december)
      expect(lines()[0]).toMatchObject(NOT_DEFERRED)
      expect(lines()[1]).toMatchObject({
        accrual_period_start: '2027-01-01',
        accrual_period_end: '2027-01-31',
        accrual_balance_account: '2970',
      })
      expect(lines()[2]).toMatchObject(NOT_DEFERRED)
      // What the customer is billed does not change.
      expect(inserted['invoices'][0]).toMatchObject({ invoice_date: '2026-12-15', subtotal: 8200, vat_amount: 50, total: 8250 })
      expect(result.warning).toBeNull()
    })

    it('defers nothing when the period is the invoice month, and says nothing about it', async () => {
      enqueueAccrualSpawn()
      const result = await executeRecurringSchedule(client, rent({ period_start: '2026-12-01' }), december)
      expect(lines()[1]).toMatchObject(NOT_DEFERRED)
      expect(result.warning).toBeNull()
    })

    it('bills without periodisering, with a warning, under kontantmetoden', async () => {
      enqueueAccrualSpawn({ accounting_method: 'cash' })
      const result = await executeRecurringSchedule(client, rent(), december)
      expect(lines()[1]).toMatchObject(NOT_DEFERRED)
      expect(result.warning).toBe('Fakturan skapades utan periodisering: periodisering kräver faktureringsmetoden.')
    })

    it('bills without periodisering, with a warning, when the period began before the invoice month', async () => {
      enqueueAccrualSpawn()
      const result = await executeRecurringSchedule(client, rent({ period_start: '2026-07-01' }), december)
      expect(lines()[1]).toMatchObject(NOT_DEFERRED)
      expect(result.warning).toBe(
        'Fakturan skapades utan periodisering: perioden började 2026-07-01, före fakturans månad. Kontrollera Periodstart i schemat.',
      )
    })

    it('keeps that warning beside the one a failed auto-send gives', async () => {
      enqueueAccrualSpawn({ accounting_method: 'cash' })
      const result = await executeRecurringSchedule(client, rent({ auto_send: true }), december, { suppressAutoSend: true })
      expect(result.warning).toMatch(/^Fakturan skapades utan periodisering: .*\. Auto-utskick misslyckades: /)
    })

    it('bills without periodisering, with a warning, under reverse charge', async () => {
      const euBuyer = makeCustomer({ id: 'cust-1', customer_type: 'eu_business', country: 'DE', vat_number_validated: true })
      enqueueAccrualSpawn(undefined, euBuyer)
      const result = await executeRecurringSchedule(client, rent(), december)
      expect(lines()[1]).toMatchObject(NOT_DEFERRED)
      expect(result.warning).toContain('utan periodisering')
    })

    it('leaves a line with fewer öre than months out, with a warning, and defers the others', async () => {
      const line = (id: string, unitPrice: number) => ({
        id, schedule_id: 'sched-1', sort_order: 0, line_type: 'product', description: id, quantity: 1, unit: 'st', unit_price: unitPrice, vat_rate: 25, accrue_to_period: true,
      })
      const deferred = { accrual_period_start: '2027-01-01', accrual_period_end: '2028-12-31', accrual_balance_account: '2970' }
      enqueueAccrualSpawn()
      const result = await executeRecurringSchedule(
        client,
        rent({ interval_months: 24, items: [line('a', 0.23), line('b', 0.24), line('c', 10000)] }),
        december,
      )
      expect(lines()[0]).toMatchObject({ line_total: 0.23, ...NOT_DEFERRED })
      expect(lines()[1]).toMatchObject({ line_total: 0.24, ...deferred })
      expect(lines()[2]).toMatchObject({ line_total: 10000, ...deferred })
      expect(result.warning).toBe(
        'Fakturan skapades utan periodisering på minst en rad: beloppet är för litet för att fördelas på periodens månader.',
      )
    })

    it('measures a foreign line with a margin: a tenth at a known rate, half while the rate is unknown', async () => {
      const line = (id: string, unitPrice: number) => ({
        id, schedule_id: 'sched-1', sort_order: 0, line_type: 'product', description: id, quantity: 1, unit: 'st', unit_price: unitPrice, vat_rate: 25, accrue_to_period: true,
      })
      const deferred = { accrual_period_start: '2027-01-01', accrual_period_end: '2028-12-31', accrual_balance_account: '2970' }
      const schedule = (currency: string, ...prices: number[]) =>
        rent({ currency, interval_months: 24, items: prices.map((price, i) => line(`rad ${i + 1}`, price)) })

      // 0.02 EUR is 24 öre at this rate, one for each month, and 23 once the rate falls to 11.70: too
      // close to defer. 0.03 EUR is 36 öre, and 32 with a tenth off.
      mockFetchExchangeRate.mockResolvedValueOnce({ currency: 'EUR', rate: 12, date: '2026-12-15' })
      enqueueAccrualSpawn()
      await executeRecurringSchedule(client, schedule('EUR', 0.02, 0.03, 1000), december)
      expect(lines()[0]).toMatchObject({ line_total: 0.02, ...NOT_DEFERRED })
      expect(lines()[1]).toMatchObject({ line_total: 0.03, ...deferred })
      expect(lines()[2]).toMatchObject({ line_total: 1000, ...deferred })

      // No rate at the run. 0.24 NOK is 22 öre once the draft gets a rate of 0.9: too few for 24 months.
      delete inserted['invoice_items']
      mockFetchExchangeRate.mockResolvedValueOnce(null)
      enqueueAccrualSpawn()
      const result = await executeRecurringSchedule(client, schedule('NOK', 0.24, 0.48, 1000), december)
      expect(lines()[0]).toMatchObject({ line_total: 0.24, ...NOT_DEFERRED })
      expect(lines()[1]).toMatchObject({ line_total: 0.48, ...deferred })
      expect(lines()[2]).toMatchObject({ line_total: 1000, ...deferred })
      expect(result.warning).toContain('beloppet är för litet')
    })

    it('creates nothing when the accounting method cannot be read', async () => {
      enqueue({ data: customer, error: null })
      enqueue({ data: { vat_registered: true }, error: null })
      enqueue({ data: null, error: { message: 'timeout' } })
      await expect(executeRecurringSchedule(client, rent(), december)).rejects.toThrow()
      expect(inserted['invoices']).toBeUndefined()
    })
  })
})

describe('executeRecurringSchedule article links (accounted#52)', () => {
  const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
  const client = supabase as unknown as SupabaseClient
  const today = new Date('2026-07-06T06:30:00Z')
  const domesticCustomer = makeCustomer({ id: 'cust-1', customer_type: 'swedish_business' })
  const nonEuCustomer = makeCustomer({ id: 'cust-1', customer_type: 'non_eu_business', country: 'GB' })

  function makeSchedule(items: Array<Record<string, unknown>>) {
    return {
      id: 'sched-1',
      company_id: 'company-1',
      user_id: 'user-1',
      customer_id: 'cust-1',
      name: 'Monthly retainer',
      day_of_month: 6,
      send_hour: 8,
      payment_terms_days: 30,
      currency: 'SEK',
      your_reference: null,
      our_reference: null,
      notes: null,
      auto_send: false,
      status: 'active',
      next_run_date: '2026-07-06',
      last_run_at: null,
      last_invoice_id: null,
      last_run_warning: null,
      generated_count: 0,
      items: items.map((item, index) => ({
        id: `si-${index}`,
        schedule_id: 'sched-1',
        sort_order: index,
        line_type: 'product',
        description: `Rad ${index + 1}`,
        quantity: 1,
        unit: 'st',
        unit_price: 1000,
        vat_rate: null,
        ...item,
      })),
    } as unknown as Parameters<typeof executeRecurringSchedule>[1]
  }

  function insertedLines() {
    return findCalls('invoice_items', 'insert')[0][0] as Array<Record<string, unknown>>
  }

  function enqueueTail(customer: ReturnType<typeof makeCustomer>) {
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings VAT gate
    enqueue({ data: { id: 'inv-1', invoice_number: null, document_type: 'invoice' }, error: null }) // invoices insert
    enqueue({ data: null, error: null }) // invoice_items insert
    enqueue({ data: { id: 'inv-1', invoice_number: null, customer, items: [] }, error: null }) // re-fetch
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
  })

  it('writes the article, its number and revenue account, and its rate on a line without one', async () => {
    enqueue({ data: domesticCustomer, error: null }) // customers select
    enqueue({ data: [{ id: 'art-1', article_number: ' A-10 ', revenue_account: '3041', vat_rate: 12 }], error: null }) // articles
    enqueue({ data: [{ account_number: '3041' }], error: null }) // chart_of_accounts
    enqueueTail(domesticCustomer)

    await executeRecurringSchedule(
      client,
      makeSchedule([{ article_id: 'art-1' }, { description: 'Fri rad' }]),
      today,
    )

    const lines = insertedLines()
    expect(lines[0]).toMatchObject({
      article_id: 'art-1',
      article_number: 'A-10',
      revenue_account: '3041',
      vat_rate: 12,
      vat_amount: 120,
    })
    expect(lines[1]).toMatchObject({ article_id: null, article_number: null, revenue_account: null, vat_rate: 25 })
    // The article read is scoped to the schedule's company.
    expect(findCalls('articles', 'eq')).toContainEqual(['company_id', 'company-1'])
  })

  it("leaves out an article's account that belongs to a VAT registration abroad: the invoice is made under the Swedish number", async () => {
    enqueue({ data: domesticCustomer, error: null })
    enqueue({ data: [{ id: 'art-1', article_number: 'A-10', revenue_account: '3110', vat_rate: 25 }], error: null })
    enqueue({ data: [{ account_number: '3110', default_vat_treatment: 'foreign_registration' }], error: null })
    enqueueTail(domesticCustomer)

    await executeRecurringSchedule(client, makeSchedule([{ article_id: 'art-1' }]), today)

    expect(insertedLines()[0]).toMatchObject({ article_id: 'art-1', revenue_account: null, vat_rate: 25 })
  })

  it('keeps the line\'s own rate over the article\'s', async () => {
    enqueue({ data: domesticCustomer, error: null })
    enqueue({ data: [{ id: 'art-1', article_number: null, revenue_account: null, vat_rate: 12 }], error: null })
    enqueueTail(domesticCustomer)

    await executeRecurringSchedule(client, makeSchedule([{ article_id: 'art-1', vat_rate: 6 }]), today)

    expect(insertedLines()[0]).toMatchObject({ article_id: 'art-1', vat_rate: 6, revenue_account: null })
  })

  it('does not adopt the article\'s domestic rate for an export customer', async () => {
    enqueue({ data: nonEuCustomer, error: null })
    enqueue({ data: [{ id: 'art-1', article_number: null, revenue_account: null, vat_rate: 25 }], error: null })
    enqueueTail(nonEuCustomer)

    await executeRecurringSchedule(client, makeSchedule([{ article_id: 'art-1' }]), today)

    expect(insertedLines()[0]).toMatchObject({ article_id: 'art-1', vat_rate: 0, vat_amount: 0 })
  })

  // ML 6 kap. 58-59 §§: services only. A goods article's line keeps its
  // domestic rate, a service line takes 0 % (export, ruta 40).
  const abroadCustomer = makeCustomer({
    id: 'cust-1',
    customer_type: 'individual',
    country: 'US',
    org_number: null,
    vat_number: null,
    vat_number_validated: false,
    services_supplied_abroad: true,
  })

  it('gives a goods article line its rate and a service line 0 % for a customer whose services are supplied abroad', async () => {
    enqueue({ data: abroadCustomer, error: null })
    enqueue({
      data: [
        // 12 %, not the 25 % fallback: the goods article's own rate is adopted.
        { id: 'art-goods', article_number: null, revenue_account: null, vat_rate: 12, type: 'vara' },
        { id: 'art-service', article_number: null, revenue_account: null, vat_rate: 25, type: 'tjanst' },
      ],
      error: null,
    })
    enqueueTail(abroadCustomer)

    await executeRecurringSchedule(
      client,
      makeSchedule([{ article_id: 'art-goods' }, { article_id: 'art-service' }, { description: 'Rådgivning' }]),
      today,
    )

    expect(insertedLines().map((line) => line.vat_rate)).toEqual([12, 0, 0])
    const header = findCalls('invoices', 'insert')[0][0] as Record<string, unknown>
    expect(header).toMatchObject({ vat_treatment: 'export', moms_ruta: '40' })
    expect(String(header.reverse_charge_text)).toContain('ML 6 kap. 58-59 §§')
  })

  it('heads a goods-only run as a Swedish sale, without the 58-59 §§ notice', async () => {
    enqueue({ data: abroadCustomer, error: null })
    enqueue({ data: [{ id: 'art-goods', article_number: null, revenue_account: null, vat_rate: 6, type: 'vara' }], error: null })
    enqueueTail(abroadCustomer)

    await executeRecurringSchedule(client, makeSchedule([{ article_id: 'art-goods' }]), today)

    expect(insertedLines()[0]).toMatchObject({ vat_rate: 6, vat_amount: 60 })
    expect(findCalls('invoices', 'insert')[0][0]).toMatchObject({
      vat_treatment: 'standard_25',
      moms_ruta: '05',
      reverse_charge_text: null,
    })
  })

  it('books by VAT treatment when the article account is inactive, or balance-sheet on a VAT line', async () => {
    enqueue({ data: domesticCustomer, error: null })
    enqueue({
      data: [
        { id: 'art-1', article_number: null, revenue_account: '3999', vat_rate: 25 },
        { id: 'art-2', article_number: null, revenue_account: '2420', vat_rate: 25 },
      ],
      error: null,
    })
    enqueue({ data: [{ account_number: '2420' }], error: null }) // 3999 inactive or missing
    enqueueTail(domesticCustomer)

    await executeRecurringSchedule(
      client,
      makeSchedule([{ article_id: 'art-1' }, { article_id: 'art-2' }]),
      today,
    )

    const lines = insertedLines()
    expect(lines[0]).toMatchObject({ article_id: 'art-1', revenue_account: null })
    expect(lines[1]).toMatchObject({ article_id: 'art-2', revenue_account: null, vat_rate: 25 })
  })

  it('leaves a line unlinked when the article is not this company\'s', async () => {
    enqueue({ data: domesticCustomer, error: null })
    enqueue({ data: [], error: null }) // company-scoped read finds nothing
    enqueueTail(domesticCustomer)

    await executeRecurringSchedule(client, makeSchedule([{ article_id: 'foreign-art' }]), today)

    expect(insertedLines()[0]).toMatchObject({ article_id: null, article_number: null, revenue_account: null })
  })

  it('creates nothing when the article read fails', async () => {
    enqueue({ data: domesticCustomer, error: null })
    enqueue({ data: null, error: { message: 'boom' } })

    await expect(
      executeRecurringSchedule(client, makeSchedule([{ article_id: 'art-1' }]), today),
    ).rejects.toThrow(/article read failed/)
    expect(findCalls('invoices', 'insert')).toHaveLength(0)
  })
})
