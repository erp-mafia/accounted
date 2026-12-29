import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal: vi.fn(async () => null) }))
// No payment of the same amount and date in these tests: same-payment.test.ts covers the question itself.
vi.mock('@/lib/invoices/same-payment', () => ({ askSamePayment: vi.fn(async () => ({ ok: true, beside: null })) }))

// Whether a credit note is active: mocked so it takes no slot in the Supabase
// mock; the read is pinned by lib/invoices/__tests__/active-credit-note.test.ts.
const { mockHasActiveCreditNote } = vi.hoisted(() => ({ mockHasActiveCreditNote: vi.fn(async (..._args: unknown[]) => false) }))
vi.mock('@/lib/invoices/active-credit-note', () => ({ invoiceCreditedInFull: mockHasActiveCreditNote }))

// The sale-first rule (defer_invoice_booking) has its own suites
// (lib/invoices/__tests__/sale-first.test.ts and the deferred-door tests);
// here no invoice needs its sale booked first.
vi.mock('@/lib/invoices/sale-first', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/sale-first')>()),
  planSaleBeforeSettlement: vi.fn(async () => ({ ok: true, required: false })),
  planSaleBeforeSettlementById: vi.fn(async () => ({ ok: true, required: false })),
  planSalesBeforeBatchSettlement: vi.fn(async () => ({ ok: true, plans: [] })),
}))
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
  makeInvoice,
  makeCustomer,
} from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import { askSamePayment } from '@/lib/invoices/same-payment'
import type { Invoice } from '@/types'

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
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

const mockCreateInvoicePaymentJournalEntry = vi.fn()
const mockCreateInvoiceCashEntry = vi.fn()
const mockCreateInvoiceCashPartialEntry = vi.fn()
const mockCheckPriorCashRecognition = vi.fn()
vi.mock('@/lib/bookkeeping/invoice-entries', () => ({
  createInvoicePaymentJournalEntry: (...args: unknown[]) =>
    mockCreateInvoicePaymentJournalEntry(...args),
  createInvoiceCashEntry: (...args: unknown[]) =>
    mockCreateInvoiceCashEntry(...args),
  createInvoiceCashPartialEntry: (...args: unknown[]) =>
    mockCreateInvoiceCashPartialEntry(...args),
  checkPriorCashRecognition: (...args: unknown[]) =>
    mockCheckPriorCashRecognition(...args),
}))

const mockCreateJournalEntry = vi.fn()
const mockFindFiscalPeriod = vi.fn()
vi.mock('@/lib/bookkeeping/engine', () => ({
  createJournalEntry: (...args: unknown[]) =>
    mockCreateJournalEntry(...args),
  findFiscalPeriod: (...args: unknown[]) =>
    mockFindFiscalPeriod(...args),
}))

const mockRefundCreditNote = vi.fn()
vi.mock('@/lib/invoices/refund-credit-note', () => ({
  refundCreditNote: (...args: unknown[]) => mockRefundCreditNote(...args),
}))

// The primary's own reads are covered in
// lib/bookkeeping/__tests__/settlement-account.test.ts: here it answers without
// a slot in the queued mock, and no invoice chose a payee account.
const mockResolvePrimaryBankAccount = vi.fn()
vi.mock('@/lib/bookkeeping/settlement-account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/settlement-account')>()),
  resolvePrimaryBankAccount: (...args: unknown[]) => mockResolvePrimaryBankAccount(...args),
}))

import { POST } from '../route'

describe('POST /api/invoices/[id]/mark-paid', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
    mockResolvePrimaryBankAccount.mockResolvedValue('1931')
  })

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'Unauthorized' })
  })

  it('returns 404 when invoice not found', async () => {
    enqueue({ data: null, error: { message: 'Not found' } })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(404)
    expect((body.error as unknown as { code: string }).code).toBe('INVOICE_PAID_NOT_FOUND')
  })

  it('returns 400 when invoice is in draft status', async () => {
    const invoice = makeInvoice({ status: 'draft' })
    enqueue({ data: invoice, error: null })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe('INVOICE_PAID_NOT_PAYABLE')
  })

  it('returns 400 when invoice is already paid', async () => {
    const invoice = makeInvoice({ status: 'paid' })
    enqueue({ data: invoice, error: null })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe('INVOICE_PAID_NOT_PAYABLE')
  })

  it('returns 400 when invoice is credited', async () => {
    const invoice = makeInvoice({ status: 'credited' })
    enqueue({ data: invoice, error: null })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body: _body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
  })

  // A kreditfaktura is never paid by the customer: the same door records the
  // company's refund of its credit (lib/invoices/refund-credit-note.ts).
  it('records the refund of a sent credit note instead of a payment', async () => {
    const invoice = makeInvoice({
      status: 'sent',
      total: -10500,
      credited_invoice_id: 'original-invoice-1',
    })
    enqueue({ data: invoice, error: null })
    mockRefundCreditNote.mockResolvedValue({
      ok: true,
      dryRun: false,
      amount: 10500,
      owedAfter: 0,
      lines: [],
      journalEntryId: 'je-refund',
      paidAmount: -10500,
      refundedAt: '2026-10-20T12:00:00Z',
    })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2026-10-20' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<Record<string, unknown>>(response)

    expect(status).toBe(200)
    expect(body).toMatchObject({
      success: true,
      refund: true,
      status: 'sent',
      refunded_amount: 10500,
      paid_amount: -10500,
      journal_entry_id: 'je-refund',
    })
    expect(mockRefundCreditNote).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'user-1',
      expect.objectContaining({
        creditNote: expect.objectContaining({ credited_invoice_id: 'original-invoice-1' }),
        refundDate: '2026-10-20',
        settlementAccountNumber: '1931',
        force: false,
      }),
    )
    expect(mockCreateInvoicePaymentJournalEntry).not.toHaveBeenCalled()
    expect(mockCreateInvoiceCashEntry).not.toHaveBeenCalled()
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('answers a refused refund with its registered code', async () => {
    enqueue({ data: makeInvoice({ status: 'sent', total: -10500, credited_invoice_id: 'original-invoice-1' }), error: null })
    mockRefundCreditNote.mockResolvedValue({
      ok: false,
      code: 'CREDIT_NOTE_REFUND_NOTHING_OWED',
      details: { refunded: 0, credit_used: 0 },
    })

    const response = await POST(
      createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' }),
      createMockRouteParams({ id: 'inv-1' }),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('CREDIT_NOTE_REFUND_NOTHING_OWED')
  })

  it('refuses an exchange difference on a credit note refund', async () => {
    enqueue({ data: makeInvoice({ status: 'sent', total: -10500, credited_invoice_id: 'original-invoice-1' }), error: null })

    const response = await POST(
      createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST', body: { exchange_rate_difference: 12 } }),
      createMockRouteParams({ id: 'inv-1' }),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('CREDIT_NOTE_REFUND_UNSUPPORTED')
    expect(mockRefundCreditNote).not.toHaveBeenCalled()
  })

  it('rejects an original invoice while an active credit-note draft exists', async () => {
    enqueue({ data: makeInvoice({ status: 'sent', credited_invoice_id: null }), error: null })
    mockHasActiveCreditNote.mockResolvedValueOnce(true)

    const response = await POST(
      createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' }),
      createMockRouteParams({ id: 'inv-1' }),
    )
    const { body } = await parseJsonResponse<{ error: { code: string; details: unknown } }>(response)

    expect(response.status).toBe(400)
    expect(body.error.code).toBe('INVOICE_PAID_NOT_PAYABLE')
    expect(body.error.details).toEqual({ reason: 'active_credit_note' })
    expect(mockCreateInvoicePaymentJournalEntry).not.toHaveBeenCalled()
  })

  it('refuses a följesedel: it has no payment lifecycle', async () => {
    enqueue({ data: makeInvoice({ status: 'sent', document_type: 'delivery_note' }), error: null })
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'aktiebolag' }, error: null })
    enqueue({ data: [{ id: 'inv-1' }], error: null })

    const response = await POST(
      createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' }),
      createMockRouteParams({ id: 'inv-1' }),
    )
    const { body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(response.status).toBe(400)
    expect(body.error.code).toBe('INVOICE_PAID_NOT_PAYABLE')
  })

  it('refuses a payment date ahead of today', async () => {
    enqueue({ data: makeInvoice({ status: 'sent', remaining_amount: 1250, paid_amount: 0, total: 1250 }), error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'aktiebolag' }, error: null })
    mockCreateInvoicePaymentJournalEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { id: 'pay-1' }, error: null })
    enqueue({ data: [{ id: 'inv-1' }], error: null })

    const response = await POST(
      createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST', body: { payment_date: '2099-01-01' } }),
      createMockRouteParams({ id: 'inv-1' }),
    )
    const { body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(response.status).toBe(400)
    expect(body.error.code).toBe('PAYMENT_DATE_IN_FUTURE')
    expect(mockCreateInvoicePaymentJournalEntry).not.toHaveBeenCalled()
  })

  it('marks sent invoice as paid with accrual method', async () => {
    const customer = makeCustomer()
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      total: 12500,
      customer,
    })

    // Fetch invoice
    enqueue({ data: invoice, error: null })
    // Duplicate-payment guard: ONE counterparty probe (merchant_name OR
    // description in a single .or(), issue #2299), no candidates
    enqueue({ data: [], error: null })
    // Duplicate-payment guard: aggregate sweep (larger unbooked kronor rows), none
    enqueue({ data: [], error: null })
    // Fetch company settings (now before update due to journal-first ordering)
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    // Update invoice status (CAS guard: returns matched row)
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: [{ id: 'inv-1' }], error: null })

    mockCreateInvoicePaymentJournalEntry.mockResolvedValue({ id: 'je-1' })

    const paidHandler = vi.fn()
    eventBus.on('invoice.paid', paidHandler)

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2026-05-12' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      status: string
      paid_amount: number
      remaining_amount: number
      journal_entry_id: string | null
      paid_at: string | null
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.status).toBe('paid')
    expect(body.paid_amount).toBe(12500)
    expect(body.remaining_amount).toBe(0)
    expect(body.journal_entry_id).toBe('je-1')
    expect(body.paid_at).toBe('2026-05-12T12:00:00Z')
    // invoice.paid must fire so registered webhooks fan out (issue #825).
    expect(paidHandler).toHaveBeenCalledTimes(1)
    expect(paidHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: 'company-1',
        userId: 'user-1',
        paymentAmount: 12500,
        invoice: expect.objectContaining({
          id: 'inv-1',
          status: 'paid',
          paid_amount: 12500,
          remaining_amount: 0,
          paid_at: '2026-05-12T12:00:00Z',
        }),
      }),
    )
    expect(mockCreateInvoicePaymentJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ id: 'inv-1' }),
      expect.any(String),
      undefined,
      expect.anything(),
      undefined, // paymentAmount: full settle
      '1931', // settlementAccountNumber: no chosen payee account, so the primary
      undefined, // bankTransaction: no bank row
      expect.any(Function), // the posting port's context, read only while POSTING_EVENTS is on
      { paysStatedAmount: expect.any(Function) }, // so it is paid with the "Att betala" it went out with
    )
  })

  // crm#1823: a company that receives customer payments on another account
  // than the primary says where the money landed.
  describe('payment_account', () => {
    const CASH_ACCOUNTS = {
      data: [
        { ledger_account: '1930', enabled: true },
        { ledger_account: '1931', enabled: true },
        { ledger_account: '1935', enabled: true },
      ],
      error: null,
    }

    it('debits the named cash account instead of the primary', async () => {
      const invoice = makeInvoice({ id: 'inv-1', status: 'sent', total: 12500, customer: makeCustomer() })
      enqueue({ data: invoice, error: null }) // invoice
      enqueue({ data: [], error: null }) // duplicate guard: counterparty probe
      enqueue({ data: [], error: null }) // duplicate guard: aggregate sweep
      enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null }) // settings
      enqueue(CASH_ACCOUNTS) // the company's cash accounts
      enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // invoice CAS update
      mockCreateInvoicePaymentJournalEntry.mockResolvedValue({ id: 'je-1' })

      const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
        method: 'POST',
        body: { payment_date: '2026-05-12', payment_account: '1935' },
      })
      const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
      const { status } = await parseJsonResponse(response)

      expect(status).toBe(200)
      expect(mockCreateInvoicePaymentJournalEntry.mock.calls[0][8]).toBe('1935')
      expect(mockResolvePrimaryBankAccount).not.toHaveBeenCalled()
    })

    it('refuses an account that is not one of the company\'s cash accounts and books nothing', async () => {
      const invoice = makeInvoice({ id: 'inv-1', status: 'sent', total: 12500, customer: makeCustomer() })
      enqueue({ data: invoice, error: null }) // invoice
      enqueue({ data: [], error: null }) // duplicate guard: counterparty probe
      enqueue({ data: [], error: null }) // duplicate guard: aggregate sweep
      enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null }) // settings
      enqueue(CASH_ACCOUNTS) // the company's cash accounts

      const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
        method: 'POST',
        body: { payment_date: '2026-05-12', payment_account: '1940' },
      })
      const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
      const { status, body } = await parseJsonResponse<{
        error: { code: string; details?: { available_payment_accounts?: string[] } }
      }>(response)

      expect(status).toBe(400)
      expect(body.error.code).toBe('INVOICE_PAID_PAYMENT_ACCOUNT_INVALID')
      expect(body.error.details?.available_payment_accounts).toEqual(['1930', '1931', '1935'])
      expect(mockCreateInvoicePaymentJournalEntry).not.toHaveBeenCalled()
      expect(findCalls('invoices', 'update')).toHaveLength(0)
    })

    it('returns 400 for an account outside 19xx before anything is read', async () => {
      const invoice = makeInvoice({ id: 'inv-1', status: 'sent', total: 12500, customer: makeCustomer() })
      enqueue({ data: invoice, error: null }) // invoice
      const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
        method: 'POST',
        body: { payment_account: '1686' },
      })
      const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
      expect(response.status).toBe(400)
      expect(mockCreateInvoicePaymentJournalEntry).not.toHaveBeenCalled()
    })
  })

  it('refuses to mark paid (INVOICE_PAID_BOOK_FAILED) when no payment journal entry is produced', async () => {
    const customer = makeCustomer()
    const invoice = makeInvoice({ id: 'inv-1', status: 'sent', total: 12500, customer })

    // Fetch invoice
    enqueue({ data: invoice, error: null })
    // Duplicate-payment guard: one counterparty probe, no candidates
    enqueue({ data: [], error: null })
    // Duplicate-payment guard: aggregate sweep (larger unbooked kronor rows), none
    enqueue({ data: [], error: null })
    // Company settings
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    // Deliberately NO status-update enqueued: the route must fail closed BEFORE
    // touching the invoice row when nothing was booked.

    // Helper returns null without throwing although an open period covers the
    // date (no open period is INVOICE_PAID_NO_FISCAL_PERIOD, pinned in
    // lib/invoices/__tests__/settle-invoice-payment-open-period.test.ts).
    mockFindFiscalPeriod.mockResolvedValue('fp-1')
    mockCreateInvoicePaymentJournalEntry.mockResolvedValue(null)

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(mockCreateInvoicePaymentJournalEntry).toHaveBeenCalled()
    // No silent "paid with no journal entry": GL must not diverge from the AR ledger.
    expect(body.error.code).toBe('INVOICE_PAID_BOOK_FAILED')
  })

  describe('kontantmetoden: the rest of a part-paid never-booked invoice', () => {
    // 1 000 + 250 moms, 500 already paid: "Markera som betald" pays the 750 left.
    const partPaid = () =>
      makeInvoice({
        id: 'inv-1',
        status: 'partially_paid',
        subtotal: 1000,
        vat_amount: 250,
        total: 1250,
        paid_amount: 500,
        remaining_amount: 750,
        journal_entry_id: null,
        customer: makeCustomer(),
      })
    function enqueueUntilSettle() {
      enqueue({ data: partPaid(), error: null })
      enqueue({ data: [], error: null }) // duplicate guard: counterparty probe
      enqueue({ data: [], error: null }) // duplicate guard: aggregate sweep
      enqueue({ data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null })
    }
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('is refused in the words it always had while CASH_PARTIAL_PAYMENTS_ENABLED is unset', async () => {
      vi.stubEnv('CASH_PARTIAL_PAYMENTS_ENABLED', '')
      enqueueUntilSettle()

      const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
      const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
      const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; details: unknown } }>(response)

      expect(status).toBe(400)
      expect(body.error.code).toBe('INVOICE_PAID_CASH_PARTIAL_UNSUPPORTED')
      expect(body.error.message).toBe(
        'Kontantmetoden kan inte bokföra delbetalningar av en obokförd faktura automatiskt: hela fakturan bokförs vid betalning. Ta emot hela beloppet i en betalning, byt till faktureringsmetoden eller bokför betalningen manuellt som verifikation.',
      )
      expect(body.error.details).toEqual({
        reason: 'previously_partially_paid',
        payment_amount: 750,
        paid_amount: 500,
        invoice_total: 1250,
      })
      expect(mockCheckPriorCashRecognition).not.toHaveBeenCalled()
      expect(mockCreateInvoiceCashPartialEntry).not.toHaveBeenCalled()
      expect(mockCreateInvoiceCashEntry).not.toHaveBeenCalled()
      expect(findCalls('invoices', 'update')).toHaveLength(0)
    })

    it('books the rest pro rata once CASH_PARTIAL_PAYMENTS_ENABLED is set', async () => {
      vi.stubEnv('CASH_PARTIAL_PAYMENTS_ENABLED', '1')
      enqueueUntilSettle()
      mockCheckPriorCashRecognition.mockResolvedValue({ ok: true })
      mockCreateInvoiceCashPartialEntry.mockResolvedValue({ id: 'je-rest' })
      enqueue({ data: { id: 'ip-2' }, error: null }) // invoice_payments insert
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS update matched

      const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
      const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
      const { status, body } = await parseJsonResponse<{ status: string; journal_entry_id: string | null }>(response)

      expect(status).toBe(200)
      expect(body.status).toBe('paid')
      expect(body.journal_entry_id).toBe('je-rest')
      expect(mockCheckPriorCashRecognition).toHaveBeenCalled()
      expect(mockCreateInvoiceCashPartialEntry).toHaveBeenCalledWith(
        expect.anything(),
        'company-1',
        'user-1',
        'inv-1',
        expect.objectContaining({
          lines: expect.arrayContaining([
            expect.objectContaining({ account_number: '1931', debit_amount: 750, credit_amount: 0 }),
          ]),
        }),
        expect.any(String),
        // What the door saw, for the posting port (read only while POSTING_EVENTS is on).
        expect.any(Function),
      )
      expect(mockCreateInvoiceCashEntry).not.toHaveBeenCalled()
    })
  })

  it('marks overdue invoice as paid with cash method', async () => {
    const customer = makeCustomer()
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'overdue',
      total: 12500,
      customer,
    })

    enqueue({ data: invoice, error: null })
    // Duplicate-payment guard: ONE counterparty probe (merchant_name OR
    // description in a single .or(), issue #2299), no candidates
    enqueue({ data: [], error: null })
    // Duplicate-payment guard: aggregate sweep (larger unbooked kronor rows), none
    enqueue({ data: [], error: null })
    enqueue({ data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null })
    // Update invoice status (CAS guard: returns matched row)
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: [{ id: 'inv-1' }], error: null })

    mockCreateInvoiceCashEntry.mockResolvedValue({ id: 'je-2' })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      journal_entry_id: string | null
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_id).toBe('je-2')
    expect(mockCreateInvoiceCashEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ id: 'inv-1' }),
      expect.any(String),
      'enskild_firma',
      expect.anything(),
      '1931', // settlementAccountNumber: no chosen payee account, so the primary
      undefined, // bankTransaction: no bank row
      undefined, // overpaymentAccount
      expect.any(Function), // the posting port's context, read only while POSTING_EVENTS is on
      // kontantmetoden: a ROT/RUT invoice's two steps. No bank row: paid with the "Att betala" it went out with.
      { deferDeductionShare: true, paysStatedAmount: expect.any(Function) },
    )
  })

  // accounted#58: a failed settings read used to fall back to accrual, so a
  // never-booked kontantmetod invoice got Dr 1930 / Cr 1510 and its revenue
  // and moms were never booked.
  describe('when the accounting method cannot be read', () => {
    function enqueueUpToSettings() {
      const invoice = makeInvoice({ id: 'inv-1', status: 'sent', total: 12500, customer: makeCustomer() })
      enqueue({ data: invoice, error: null })
      enqueue({ data: [], error: null }) // duplicate guard: counterparty probe
      enqueue({ data: [], error: null }) // duplicate guard: aggregate sweep
    }

    it('refuses with 503 SETTINGS_ACCOUNTING_METHOD_UNREADABLE and books nothing on a failed read', async () => {
      enqueueUpToSettings()
      enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })

      const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
      const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

      expect(status).toBe(503)
      expect(body.error.code).toBe('SETTINGS_ACCOUNTING_METHOD_UNREADABLE')
      expect(mockCreateInvoicePaymentJournalEntry).not.toHaveBeenCalled()
      expect(mockCreateInvoiceCashEntry).not.toHaveBeenCalled()
      expect(findCalls('invoice_payments', 'insert')).toHaveLength(0)
      expect(findCalls('invoices', 'update')).toHaveLength(0)
    })

    it('refuses with 409 SETTINGS_ACCOUNTING_METHOD_MISSING when the settings row is missing', async () => {
      enqueueUpToSettings()
      enqueue({ data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } })

      const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
      const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

      expect(status).toBe(409)
      expect(body.error.code).toBe('SETTINGS_ACCOUNTING_METHOD_MISSING')
      expect(mockCreateInvoicePaymentJournalEntry).not.toHaveBeenCalled()
      expect(mockCreateInvoiceCashEntry).not.toHaveBeenCalled()
    })
  })

  it('returns 500 when journal entry creation fails (invoice not marked paid)', async () => {
    // No customer attached → duplicate guard skips with missing_customer_name
    const invoice = makeInvoice({ id: 'inv-1', status: 'sent', total: 12500 })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })

    mockCreateInvoicePaymentJournalEntry.mockRejectedValueOnce(new Error('Period locked'))

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(500)
  })

  it('uses custom lines when provided instead of auto-generating', async () => {
    // No customer attached → duplicate guard skips with missing_customer_name
    const invoice = makeInvoice({ id: 'inv-1', status: 'sent', total: 12500 })

    // Fetch invoice
    enqueue({ data: invoice, error: null })
    // Fetch company settings (before update, journal-first ordering)
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    // Update invoice status (CAS guard: returns matched row)
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: [{ id: 'inv-1' }], error: null })

    mockFindFiscalPeriod.mockResolvedValue('fp-1')
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-custom' })

    const customLines = [
      { account_number: '1920', debit_amount: 12500, credit_amount: 0, line_description: 'Betalning' },
      { account_number: '1510', debit_amount: 0, credit_amount: 12500, line_description: 'Betalning' },
    ]

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: {
        payment_date: '2025-03-17',
        lines: customLines,
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      journal_entry_id: string | null
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_id).toBe('je-custom')
    // Should NOT call auto-generation functions
    expect(mockCreateInvoicePaymentJournalEntry).not.toHaveBeenCalled()
    expect(mockCreateInvoiceCashEntry).not.toHaveBeenCalled()
    // Should call createJournalEntry directly with custom lines
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        entry_date: '2025-03-17',
        source_type: 'invoice_paid',
        lines: customLines,
      }),
      undefined,
      undefined,
    )
  })

  it('returns 400 when custom lines are unbalanced', async () => {
    const invoice = makeInvoice({ id: 'inv-1', status: 'sent', total: 12500 })

    // Fetch invoice
    enqueue({ data: invoice, error: null })
    // No customer: the duplicate guard skips straight to the settings read
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })

    const unbalancedLines = [
      { account_number: '1920', debit_amount: 12500, credit_amount: 0 },
      { account_number: '1510', debit_amount: 0, credit_amount: 10000 },
    ]

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: {
        payment_date: '2025-03-17',
        lines: unbalancedLines,
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe('INVOICE_PAID_LINES_UNBALANCED')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('returns 400 when custom lines balance only before each line is rounded', async () => {
    const invoice = makeInvoice({ id: 'inv-1', status: 'sent', total: 12500 })
    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: {
        payment_date: '2025-03-17',
        lines: [
          { account_number: '1920', debit_amount: 100.004, credit_amount: 0 },
          { account_number: '1930', debit_amount: 100.004, credit_amount: 0 },
          { account_number: '1510', debit_amount: 0, credit_amount: 200.01 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe('INVOICE_PAID_LINES_UNBALANCED')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('returns 400 when body has invalid schema (e.g. bad account number)', async () => {
    const invoice = makeInvoice({ id: 'inv-1', status: 'sent', total: 12500 })

    // Fetch invoice
    enqueue({ data: invoice, error: null })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: {
        payment_date: '2025-03-17',
        lines: [
          { account_number: 'XXXX', debit_amount: 12500, credit_amount: 0 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(400)
  })

  it('returns 409 INVOICE_PAID_LIKELY_DUPLICATE when an unlinked transaction matches', async () => {
    const customer = makeCustomer()
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      total: 12500,
      customer,
    })

    enqueue({ data: invoice, error: null })
    // Duplicate-payment guard: the single counterparty probe returns the match
    enqueue({
      data: [
        {
          id: 'tx-99',
          date: '2026-05-10',
          amount: 12500,
          description: 'Inbetalning Test AB',
          merchant_name: 'Test AB',
          reference: null,
        },
      ],
      error: null,
    })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { candidates: Array<{ id: string; match_reason: string }> } }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('INVOICE_PAID_LIKELY_DUPLICATE')
    expect(body.error.details.candidates).toHaveLength(1)
    expect(body.error.details.candidates[0].id).toBe('tx-99')
    expect(body.error.details.candidates[0].match_reason).toBe('name_amount_fuzzy')
    expect(mockCreateInvoicePaymentJournalEntry).not.toHaveBeenCalled()
  })

  it('proceeds when force=true even with candidates present', async () => {
    const customer = makeCustomer()
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      total: 12500,
      customer,
    })

    enqueue({ data: invoice, error: null })
    // Guard query is SKIPPED because force=true short-circuits the check
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: [{ id: 'inv-1' }], error: null })

    mockCreateInvoicePaymentJournalEntry.mockResolvedValue({ id: 'je-force' })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: { force: true },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean; journal_entry_id: string }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_id).toBe('je-force')
  })

  it('skips duplicate guard on partial payment (lines total < remaining)', async () => {
    const customer = makeCustomer()
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      total: 12500,
      customer,
    })

    // No guard query enqueued: guard is skipped for partial payments
    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: [{ id: 'inv-1' }], error: null })

    mockFindFiscalPeriod.mockResolvedValue('fp-1')
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-partial' })

    const partialLines = [
      { account_number: '1930', debit_amount: 5000, credit_amount: 0 },
      { account_number: '1510', debit_amount: 0, credit_amount: 5000 },
    ]

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: { lines: partialLines },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      status: string
      paid_amount: number
      remaining_amount: number
      paid_at: string | null
      journal_entry_id: string
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_id).toBe('je-partial')
    // A 5000 payment on a 12500 invoice → partially_paid, remaining 7500.
    expect(body.status).toBe('partially_paid')
    expect(body.paid_amount).toBe(5000)
    expect(body.remaining_amount).toBe(7500)
    expect(body.paid_at).toBeNull()
  })

  describe('the same part payment sent again', () => {
    const SEEN = '11111111-1111-4111-8111-111111111111'
    const lines = [
      { account_number: '1930', debit_amount: 5000, credit_amount: 0 },
      { account_number: '1510', debit_amount: 0, credit_amount: 5000 },
    ]
    const post = async (body: Record<string, unknown>, over: Partial<Invoice> = {}) => {
      enqueue({ data: makeInvoice({ id: 'inv-1', status: 'partially_paid', total: 12500, paid_amount: 5000, remaining_amount: 7500, customer: makeCustomer(), ...over }), error: null })
      enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
      const response = await POST(createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST', body }), createMockRouteParams({ id: 'inv-1' }))
      return parseJsonResponse<{ error: { code: string; details: Record<string, unknown> } }>(response)
    }

    it('answers 409 with the payment that is on the invoice, and books nothing', async () => {
      const details = { journal_entry_id: SEEN, voucher: 'B7', payment_date: '2026-03-10', amount: 5000, currency: 'SEK', recorded_at: '2026-03-10T09:00:00Z', invoice_id: 'inv-1' }
      vi.mocked(askSamePayment).mockResolvedValueOnce({ ok: false, code: 'PAYMENT_ALREADY_RECORDED', details })
      const { status, body } = await post({ lines, payment_date: '2026-03-10', force: true })
      expect(status).toBe(409)
      expect(body.error).toMatchObject({ code: 'PAYMENT_ALREADY_RECORDED', details })
      expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    })

    it('hands on the payment the person saw, on an invoice and on a credit note', async () => {
      await post({ lines, payment_date: '2026-03-10', expected_journal_entry_id: SEEN })
      expect(vi.mocked(askSamePayment).mock.calls[0][3]).toBe(SEEN)

      reset()
      mockRefundCreditNote.mockResolvedValue({ ok: false, code: 'CREDIT_NOTE_REFUND_RACE' })
      await post({ lines, payment_date: '2026-03-10', expected_journal_entry_id: SEEN }, { credited_invoice_id: 'inv-0' })
      expect(mockRefundCreditNote.mock.calls[0][3]).toMatchObject({
        beside: { journalEntryId: SEEN, actor: { user_id: 'user-1', actor_type: 'user' } },
      })
    })

    it('answers 400 when what the person saw is not a verifikat id', async () => {
      expect((await post({ lines, expected_journal_entry_id: 'B7' })).status).toBe(400)
      expect(askSamePayment).not.toHaveBeenCalled()
    })
  })

  it('accepts an öresavrundning overshoot: rounded "Att betala" settles the invoice in full', async () => {
    // Invoice stored with öre (1234.75), PDF shows the rounded 1235.00 and the
    // customer pays that: the 3740 line carries the 0.25 residual. No customer
    // → duplicate guard skips.
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      total: 1234.75,
      remaining_amount: 1234.75,
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS update matched

    mockFindFiscalPeriod.mockResolvedValue('fp-1')
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-ore' })

    const oreLines = [
      { account_number: '1930', debit_amount: 1235, credit_amount: 0 },
      { account_number: '1510', debit_amount: 0, credit_amount: 1234.75 },
      { account_number: '3740', debit_amount: 0, credit_amount: 0.25 },
    ]

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: { lines: oreLines },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      status: string
      paid_amount: number
      remaining_amount: number
      journal_entry_id: string
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.status).toBe('paid')
    expect(body.paid_amount).toBe(1234.75)
    expect(body.remaining_amount).toBe(0)
    expect(body.journal_entry_id).toBe('je-ore')
  })

  it('accepts a partially_paid invoice and closes it with a bank-less öre write-off (#1717)', async () => {
    // An invoice stuck with a sub-krona remaining (öresavrundning on an
    // earlier payment path). The dialog proposes Dr 3740 / Cr 1510 for the
    // remaining; booking it flips the invoice to paid. No customer →
    // duplicate guard skips.
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'partially_paid',
      total: 12500.4,
      paid_amount: 12500,
      remaining_amount: 0.4,
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS update matched

    mockFindFiscalPeriod.mockResolvedValue('fp-1')
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-writeoff' })

    const writeOffLines = [
      { account_number: '3740', debit_amount: 0.4, credit_amount: 0 },
      { account_number: '1510', debit_amount: 0, credit_amount: 0.4 },
    ]

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: { lines: writeOffLines },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      status: string
      paid_amount: number
      remaining_amount: number
      journal_entry_id: string
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.status).toBe('paid')
    expect(body.paid_amount).toBe(12500.4)
    expect(body.remaining_amount).toBe(0)
    expect(body.journal_entry_id).toBe('je-writeoff')
  })

  it('returns 400 MATCH_AMOUNT_EXCEEDS_REMAINING when custom lines overpay the invoice', async () => {
    // No customer → duplicate guard skips; the overpayment guard must reject
    // BEFORE any journal entry is created (planInvoicePayment runs first).
    const invoice = makeInvoice({ id: 'inv-1', status: 'sent', total: 12500 })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })

    const overpayLines = [
      { account_number: '1930', debit_amount: 15000, credit_amount: 0 },
      { account_number: '1510', debit_amount: 0, credit_amount: 15000 },
    ]

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: { lines: overpayLines },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe('MATCH_AMOUNT_EXCEEDS_REMAINING')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(mockCreateInvoicePaymentJournalEntry).not.toHaveBeenCalled()
  })

  it('accepts the kontantmetoden ROT payment entry: the 1513 leg is not customer money', async () => {
    // proposeCashLines' own prefill on a ROT invoice: total 124 000, 30 %
    // deduction 37 200, remaining_amount stored net (86 800). Summing all
    // debits (124 000) used to trip MATCH_AMOUNT_EXCEEDS_REMAINING by exactly
    // the deduction, making every ROT/RUT cash invoice un-payable.
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      subtotal: 99200,
      vat_amount: 24800,
      total: 124000,
      deduction_total: 37200,
      remaining_amount: 86800,
    })

    // Fetch invoice
    enqueue({ data: invoice, error: null })
    // Fetch company settings
    enqueue({ data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null })
    // Update invoice status (CAS guard: returns matched row)
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: [{ id: 'inv-1' }], error: null })

    mockFindFiscalPeriod.mockResolvedValue('fp-1')
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-rot' })

    const rotCashLines = [
      { account_number: '1930', debit_amount: 86800, credit_amount: 0 },
      { account_number: '1513', debit_amount: 37200, credit_amount: 0 },
      { account_number: '3001', debit_amount: 0, credit_amount: 99200 },
      { account_number: '2611', debit_amount: 0, credit_amount: 24800 },
    ]

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2026-08-29', lines: rotCashLines },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      status: string
      paid_amount: number
      remaining_amount: number
      journal_entry_id: string | null
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.status).toBe('paid')
    expect(body.paid_amount).toBe(86800)
    expect(body.remaining_amount).toBe(0)
    expect(body.journal_entry_id).toBe('je-rot')
    // The verifikat still books the FULL entry including the 1513 leg.
    expect(mockCreateJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({ lines: rotCashLines }),
      undefined,
      undefined,
    )
  })

  it('rejects the cash-shaped 1513 lines on a ROT invoice already booked at send', async () => {
    // 1513 was already debited in the registration entry; a 1513 debit in the
    // payment lines would double it and double-count revenue + VAT. The
    // exclusion is gated off for booked invoices, so the gross sum (124 000)
    // still trips the guard against the net remaining (86 800).
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      total: 124000,
      deduction_total: 37200,
      remaining_amount: 86800,
      journal_entry_id: 'je-registration',
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: {
        lines: [
          { account_number: '1930', debit_amount: 86800, credit_amount: 0 },
          { account_number: '1513', debit_amount: 37200, credit_amount: 0 },
          { account_number: '3001', debit_amount: 0, credit_amount: 99200 },
          { account_number: '2611', debit_amount: 0, credit_amount: 24800 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe('MATCH_AMOUNT_EXCEEDS_REMAINING')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('still rejects when the bank leg alone overpays a ROT invoice', async () => {
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      total: 124000,
      deduction_total: 37200,
      remaining_amount: 86800,
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })

    // Bank 90 000 exceeds the 86 800 customer share even after the 1513
    // exclusion: the overpayment guard must still fire.
    const overpayLines = [
      { account_number: '1930', debit_amount: 90000, credit_amount: 0 },
      { account_number: '1513', debit_amount: 37200, credit_amount: 0 },
      { account_number: '3001', debit_amount: 0, credit_amount: 127200 },
    ]

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: { lines: overpayLines },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect((body.error as unknown as { code: string }).code).toBe('MATCH_AMOUNT_EXCEEDS_REMAINING')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('surfaces ocr_exact match_reason when tx reference normalizes to invoice_number', async () => {
    const customer = makeCustomer()
    const invoice = makeInvoice({
      id: 'inv-1',
      invoice_number: '2026-0042',
      status: 'sent',
      total: 12500,
      customer,
    })

    enqueue({ data: invoice, error: null })
    // OCR match: tx.reference '20260042' normalizes to invoice_number '20260042'
    enqueue({
      data: [
        {
          id: 'tx-ocr',
          date: '2026-05-10',
          amount: 12500,
          description: 'Insättning',
          merchant_name: 'Test AB',
          reference: '2026 0042',
        },
      ],
      error: null,
    })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { candidates: Array<{ id: string; match_reason: string }> } }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('INVOICE_PAID_LIKELY_DUPLICATE')
    expect(body.error.details.candidates[0].match_reason).toBe('ocr_exact')
  })

  it('ranks ocr_exact ahead of name_amount_fuzzy when multiple candidates match', async () => {
    const customer = makeCustomer()
    const invoice = makeInvoice({
      id: 'inv-1',
      invoice_number: '2026-0042',
      status: 'sent',
      total: 12500,
      customer,
    })

    enqueue({ data: invoice, error: null })
    enqueue({
      data: [
        // Name+amount only (no OCR)
        {
          id: 'tx-name',
          date: '2026-05-09',
          amount: 12500,
          description: 'Inbetalning Test AB',
          merchant_name: 'Test AB',
          reference: null,
        },
        // OCR exact match
        {
          id: 'tx-ocr',
          date: '2026-05-08',
          amount: 12500,
          description: 'Inbetalning Test AB',
          merchant_name: 'Test AB',
          reference: '2026-0042',
        },
      ],
      error: null,
    })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { candidates: Array<{ id: string; match_reason: string }> } }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.details.candidates[0].id).toBe('tx-ocr')
    expect(body.error.details.candidates[0].match_reason).toBe('ocr_exact')
    expect(body.error.details.candidates[1].id).toBe('tx-name')
    expect(body.error.details.candidates[1].match_reason).toBe('name_amount_fuzzy')
  })

  it('falls back to auto-generation when lines are not provided', async () => {
    const customer = makeCustomer()
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      total: 12500,
      customer,
    })

    enqueue({ data: invoice, error: null })
    // Duplicate-payment guard: ONE counterparty probe (merchant_name OR
    // description in a single .or(), issue #2299), no candidates
    enqueue({ data: [], error: null })
    // Duplicate-payment guard: aggregate sweep (larger unbooked kronor rows), none
    enqueue({ data: [], error: null })
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    // Update invoice status (CAS guard: returns matched row)
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: [{ id: 'inv-1' }], error: null })

    mockCreateInvoicePaymentJournalEntry.mockResolvedValue({ id: 'je-auto' })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2025-03-17' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      journal_entry_id: string | null
    }>(response)

    expect(status).toBe(200)
    expect(body.journal_entry_id).toBe('je-auto')
    expect(mockCreateInvoicePaymentJournalEntry).toHaveBeenCalled()
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  // ------------------------------------------------------------------
  // Foreign-currency unit handling.
  // total / paid_amount / remaining_amount are stored in the INVOICE currency;
  // custom lines are journal lines and therefore SEK. Everything below pins
  // the conversion between the two.
  // ------------------------------------------------------------------

  it('converts a SEK custom-line payment to invoice currency before touching the ledger (EUR, partial)', async () => {
    // 1 000 EUR invoice at 11,4967 SEK/EUR. The customer pays 5 748,35 kr,
    // which is exactly 500 EUR: a genuine partial payment. Without the
    // conversion the guard compared 5 748,35 (SEK) against 1 000 (EUR), read
    // the partial as a full settlement and ran the duplicate-payment guard on
    // it: a matching bank row would then 409 a perfectly valid partial.
    const customer = makeCustomer()
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      currency: 'EUR',
      exchange_rate: 11.4967,
      total: 1000,
      remaining_amount: 1000,
      customer,
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { ok: true, sek: 11496.7 }, error: null }) // what 1510 carries
    // No duplicate-guard probes enqueued: 500 EUR < 1 000 EUR remaining, so the
    // guard is skipped entirely.
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: [{ id: 'inv-1' }], error: null })

    mockFindFiscalPeriod.mockResolvedValue('fp-1')
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-eur-partial' })
    const paidHandler = vi.fn()
    eventBus.on('invoice.paid', paidHandler)

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: {
        lines: [
          { account_number: '1930', debit_amount: 5748.35, credit_amount: 0 },
          { account_number: '1510', debit_amount: 0, credit_amount: 5748.35 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      status: string
      paid_amount: number
      remaining_amount: number
      journal_entry_id: string
    }>(response)

    expect(status).toBe(200)
    expect(body.status).toBe('partially_paid')
    // Both in EUR, never 5 748,35 and never a negative remainder.
    expect(body.paid_amount).toBe(500)
    expect(body.remaining_amount).toBe(500)
    expect(body.journal_entry_id).toBe('je-eur-partial')
    // The load-bearing assertion for the guard fix: the guard compares in
    // invoice currency now, so a 500 EUR payment on a 1 000 EUR remaining is a
    // partial and the transactions scan never runs. Comparing the raw SEK
    // 5 748,35 against 1 000 read it as a full settlement and probed.
    expect(mockSupabase.from).not.toHaveBeenCalledWith('transactions')
    // 500 EUR is still owed: invoice.paid means fully paid, so a partial
    // payment never fires it (lib/invoices/paid-events.ts).
    expect(paidHandler).not.toHaveBeenCalled()
  })

  it('emits invoice.paid once, with the invoice-currency amount, when SEK lines settle a EUR invoice in full', async () => {
    // Same EUR invoice, paid in full: 11 496,70 kr at 11,4967 is exactly the
    // 1 000 EUR remaining. The duplicate-guard sweeps find nothing, so the
    // payment books and the event carries the EUR amount, matching the ledger.
    const customer = makeCustomer()
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      currency: 'EUR',
      exchange_rate: 11.4967,
      total: 1000,
      remaining_amount: 1000,
      customer,
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { ok: true, sek: 11496.7 }, error: null }) // what 1510 carries
    enqueue({ data: [], error: null }) // duplicate guard: EUR currency sweep
    enqueue({ data: [], error: null }) // duplicate guard: SEK currency sweep
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS update

    mockFindFiscalPeriod.mockResolvedValue('fp-1')
    mockCreateJournalEntry.mockResolvedValue({ id: 'je-eur-full' })
    const paidHandler = vi.fn()
    eventBus.on('invoice.paid', paidHandler)

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: {
        lines: [
          { account_number: '1930', debit_amount: 11496.7, credit_amount: 0 },
          { account_number: '1510', debit_amount: 0, credit_amount: 11496.7 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ status: string }>(response)

    expect(status).toBe(200)
    expect(body.status).toBe('paid')
    expect(paidHandler).toHaveBeenCalledTimes(1)
    expect(paidHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentAmount: 1000,
        invoice: expect.objectContaining({ status: 'paid', remaining_amount: 0 }),
      }),
    )
  })

  describe('SEK lines against what 1510 carries', () => {
    /** The door with the proposal's rows on a NOK invoice, where one öre is more than a cent. */
    async function payRows(total: number, rate: number, carried: number | null, sek: number, settles = true) {
      const invoice = makeInvoice({
        id: 'inv-1',
        status: 'sent',
        currency: 'NOK',
        exchange_rate: rate,
        total,
        remaining_amount: total,
        customer: makeCustomer(),
      })
      enqueue({ data: invoice, error: null })
      enqueue({ data: carried === null ? { ok: false, reason: 'no_registration_voucher' } : { ok: true, sek: carried }, error: null })
      if (settles) {
        enqueue({ data: [], error: null }) // duplicate guard: NOK currency sweep
        enqueue({ data: [], error: null }) // duplicate guard: SEK currency sweep
      }
      enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
      enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS update
      mockFindFiscalPeriod.mockResolvedValue('fp-1')
      mockCreateJournalEntry.mockResolvedValue({ id: 'je-nok' })

      const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
        method: 'POST',
        body: {
          lines: [
            { account_number: '1930', debit_amount: sek, credit_amount: 0 },
            { account_number: '1510', debit_amount: 0, credit_amount: sek },
          ],
        },
      })
      const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
      return parseJsonResponse<{
        status: string
        paid_amount: number
        remaining_amount: number
        error?: { code: string }
      }>(response)
    }

    it('pays the whole remainder when the rows clear the ledger figure: at the rate it read as an overpayment', async () => {
      // 120.23 / 0.9512 is 126.40, over the 126.39 owed.
      const { status, body } = await payRows(126.39, 0.9512, 120.23, 120.23)
      expect(status).toBe(200)
      expect(body).toMatchObject({ status: 'paid', paid_amount: 126.39, remaining_amount: 0 })
    })

    it('pays the whole remainder when the rate reads a cent short: no paid invoice left open for 0.01 NOK', async () => {
      // 126.37 / 0.9512 is 132.85, a cent under the 132.86 owed.
      const { status, body } = await payRows(132.86, 0.9512, 126.37, 126.37)
      expect(status).toBe(200)
      expect(body).toMatchObject({ status: 'paid', paid_amount: 132.86, remaining_amount: 0 })
    })

    it('takes rows short of the ledger as their share of it, not at the rate', async () => {
      // A rättelse left 5 750 on 1510 for 500 NOK at 11: half of that is 250 NOK, not 261.36.
      const { status, body } = await payRows(500, 11, 5750, 2875, false)
      expect(status).toBe(200)
      expect(body).toMatchObject({ status: 'partially_paid', paid_amount: 250, remaining_amount: 250 })
    })

    it('reads the rows at the rate when the ledger cannot say', async () => {
      const { status, body } = await payRows(500, 11, null, 2750, false)
      expect(status).toBe(200)
      expect(body).toMatchObject({ status: 'partially_paid', paid_amount: 250, remaining_amount: 250 })
    })
  })

  describe('a kursdifferens on the rows of a foreign invoice', () => {
    // 1 000 EUR at 11,4967 is 11 496,70 kr. The bank paid out more or less
    // than that: the rows clear the invoice at its own figure and book the gap
    // as kursvinst (3960) or kursförlust (7960), the shape every bank-match
    // door books. Neither row is the customer paying more or less euro.
    async function payWith(method: 'accrual' | 'cash', lines: { account_number: string; debit_amount: number; credit_amount: number }[]) {
      const invoice = makeInvoice({
        id: 'inv-1',
        status: 'sent',
        currency: 'EUR',
        exchange_rate: 11.4967,
        total: 1000,
        remaining_amount: 1000,
      })
      enqueue({ data: invoice, error: null })
      enqueue({
        data: method === 'accrual' ? { ok: true, sek: 11496.7 } : { ok: false, reason: 'no_registration_voucher' },
        error: null,
      })
      enqueue({ data: { accounting_method: method, entity_type: 'enskild_firma' }, error: null })
      enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS update
      mockFindFiscalPeriod.mockResolvedValue('fp-1')
      mockCreateJournalEntry.mockResolvedValue({ id: 'je-fx' })

      const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
        method: 'POST',
        body: { payment_date: '2026-12-04', lines },
      })
      const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
      return parseJsonResponse<{ status: string; paid_amount: number; remaining_amount: number; error?: { code: string } }>(response)
    }

    it('settles in full when the bank paid more and the rows book the gain on 3960 (faktureringsmetoden)', async () => {
      const { status, body } = await payWith('accrual', [
        { account_number: '1930', debit_amount: 12000, credit_amount: 0 },
        { account_number: '1510', debit_amount: 0, credit_amount: 11496.7 },
        { account_number: '3960', debit_amount: 0, credit_amount: 503.3 },
      ])
      expect(status).toBe(200)
      expect(body).toMatchObject({ status: 'paid', paid_amount: 1000, remaining_amount: 0 })
    })

    it('settles in full when the bank paid more and the rows book the gain on 3960 (kontantmetoden)', async () => {
      const { status, body } = await payWith('cash', [
        { account_number: '1930', debit_amount: 12000, credit_amount: 0 },
        { account_number: '3308', debit_amount: 0, credit_amount: 11496.7 },
        { account_number: '3960', debit_amount: 0, credit_amount: 503.3 },
      ])
      expect(status).toBe(200)
      expect(body).toMatchObject({ status: 'paid', paid_amount: 1000, remaining_amount: 0 })
    })

    it('settles in full when the bank paid less and the rows book the loss on 7960 (kontantmetoden)', async () => {
      const { status, body } = await payWith('cash', [
        { account_number: '1930', debit_amount: 11000, credit_amount: 0 },
        { account_number: '7960', debit_amount: 496.7, credit_amount: 0 },
        { account_number: '3308', debit_amount: 0, credit_amount: 11496.7 },
      ])
      expect(status).toBe(200)
      expect(body).toMatchObject({ status: 'paid', paid_amount: 1000, remaining_amount: 0 })
    })

    it('still refuses rows that pay more than the invoice at its own figure, with no kursvinst on them', async () => {
      const { status, body } = await payWith('accrual', [
        { account_number: '1930', debit_amount: 12000, credit_amount: 0 },
        { account_number: '1510', debit_amount: 0, credit_amount: 12000 },
      ])
      expect(status).toBe(400)
      expect(body.error?.code).toBe('MATCH_AMOUNT_EXCEEDS_REMAINING')
    })
  })

  it('still runs the duplicate guard when the converted SEK lines settle a EUR invoice in full', async () => {
    // The complement of the test above: 11 496,70 kr at 11,4967 is exactly the
    // 1 000 EUR remaining, so this IS a full settlement and the advisory must
    // still fire. Converting for the comparison must not disable the guard on
    // foreign-currency invoices.
    const customer = makeCustomer()
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      currency: 'EUR',
      exchange_rate: 11.4967,
      total: 1000,
      remaining_amount: 1000,
      customer,
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { ok: true, sek: 11496.7 }, error: null }) // what 1510 carries
    // EUR currency sweep (one counterparty probe per currency, issue #2299):
    // the queued stub ignores filters, so the kronor row lands here and is
    // kept by the per-row re-check as a SEK magnitude of the EUR payment.
    enqueue({
      data: [
        {
          id: 'tx-eur',
          date: '2026-05-10',
          amount: 11496.7,
          description: 'Inbetalning Test AB',
          merchant_name: 'Test AB',
          reference: null,
        },
      ],
      error: null,
    })
    // SEK currency sweep: no additional match.
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: {
        lines: [
          { account_number: '1930', debit_amount: 11496.7, credit_amount: 0 },
          { account_number: '1510', debit_amount: 0, credit_amount: 11496.7 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { candidates: Array<{ id: string }> } }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('INVOICE_PAID_LIKELY_DUPLICATE')
    expect(body.error.details.candidates[0].id).toBe('tx-eur')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('returns 400 MATCH_INVOICE_BOOKING_RATE_MISSING when a EUR invoice carries no exchange rate', async () => {
    // 11 496,70 kr against a 1 000 EUR invoice with no rate on file. Defaulting
    // the rate to 1 would read the payment as 11 496,70 EUR.
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      currency: 'EUR',
      exchange_rate: null,
      total: 1000,
      remaining_amount: 1000,
    })

    enqueue({ data: invoice, error: null })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: {
        lines: [
          { account_number: '1930', debit_amount: 11496.7, credit_amount: 0 },
          { account_number: '1510', debit_amount: 0, credit_amount: 11496.7 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details?: unknown } }>(response)

    expect(status).toBe(400)
    // Same code the bank-match path throws for the same condition
    // (lib/bookkeeping/invoice-payment-lines.ts).
    expect(body.error.code).toBe('MATCH_INVOICE_BOOKING_RATE_MISSING')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(mockCreateInvoicePaymentJournalEntry).not.toHaveBeenCalled()
  })

  it('refuses a sub-remaining SEK payment on a rate-less EUR invoice instead of booking kronor as euro', async () => {
    // The silent-corruption direction: 500 kr against a 1 000 EUR invoice sits
    // below the invoice-currency remaining, so no overpayment guard catches it.
    // With a rate-1 fallback it recorded 500 EUR paid and left 500 EUR
    // remaining, when the customer had really paid ~43 EUR.
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      currency: 'EUR',
      exchange_rate: null,
      total: 1000,
      remaining_amount: 1000,
    })

    enqueue({ data: invoice, error: null })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: {
        lines: [
          { account_number: '1930', debit_amount: 500, credit_amount: 0 },
          { account_number: '1510', debit_amount: 0, credit_amount: 500 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('MATCH_INVOICE_BOOKING_RATE_MISSING')
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('leaves a rate-less EUR invoice payable when no custom lines are supplied', async () => {
    // The default path pays remaining_amount, which is already in invoice
    // currency: no conversion happens, so no rate is required.
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      currency: 'EUR',
      exchange_rate: null,
      total: 1000,
      remaining_amount: 1000,
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: { ok: false, reason: 'no_registration_voucher' }, error: null }) // what 1510 carries
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: [{ id: 'inv-1' }], error: null })

    mockCreateInvoicePaymentJournalEntry.mockResolvedValue({ id: 'je-eur-full' })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      status: string
      paid_amount: number
      remaining_amount: number
    }>(response)

    expect(status).toBe(200)
    expect(body.status).toBe('paid')
    expect(body.paid_amount).toBe(1000)
    expect(body.remaining_amount).toBe(0)
  })

  it('refuses to mark a quote paid: an offert is not a claim', async () => {
    const quote = makeInvoice({ status: 'sent', document_type: 'quote', quote_status: 'accepted' })
    enqueue({ data: quote, error: null })

    const request = createMockRequest('/api/invoices/q-1/mark-paid', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'q-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_QUOTE_NOT_PAYABLE')
    expect(mockCreateInvoicePaymentJournalEntry).not.toHaveBeenCalled()
  })

  // Issue #2019: the manual flow flipped the invoice to paid without an
  // invoice_payments row, so the kontantmetod cut-off saw no payment date and
  // re-booked the paid invoice as a fordran at bokslut.
  it('records the manual payment in invoice_payments with the voucher and no bank transaction', async () => {
    const customer = makeCustomer()
    const invoice = makeInvoice({
      id: 'inv-1',
      status: 'sent',
      total: 12500,
      currency: 'SEK',
      customer,
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: [], error: null }) // duplicate guard: one counterparty probe
    enqueue({ data: [], error: null }) // duplicate guard: aggregate sweep
    enqueue({ data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null })
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS update matched

    mockCreateInvoiceCashEntry.mockResolvedValue({ id: 'je-cash' })

    const request = createMockRequest('/api/invoices/inv-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2026-08-28' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    const inserts = findCalls('invoice_payments', 'insert')
    expect(inserts).toHaveLength(1)
    expect(inserts[0][0]).toMatchObject({
      user_id: 'user-1',
      company_id: 'company-1',
      invoice_id: 'inv-1',
      payment_date: '2026-08-28',
      amount: 12500,
      currency: 'SEK',
      journal_entry_id: 'je-cash',
      transaction_id: null,
    })
  })

  it('defaults the payment date to the Swedish calendar day, not the UTC one', async () => {
    // 00:30 in Stockholm on 15 June is still 14 June in UTC.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-06-14T22:30:00Z'))
    try {
      const invoice = makeInvoice({
        id: 'inv-1',
        status: 'sent',
        total: 12500,
        currency: 'SEK',
        customer: makeCustomer(),
      })
      enqueue({ data: invoice, error: null })
      enqueue({ data: [], error: null }) // duplicate guard: one counterparty probe
      enqueue({ data: [], error: null }) // duplicate guard: aggregate sweep
      enqueue({ data: { accounting_method: 'cash', entity_type: 'enskild_firma' }, error: null })
      enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
      enqueue({ data: [{ id: 'inv-1' }], error: null }) // CAS update matched
      mockCreateInvoiceCashEntry.mockResolvedValue({ id: 'je-cash' })

      const request = createMockRequest('/api/invoices/inv-1/mark-paid', { method: 'POST' })
      const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))

      expect(response.status).toBe(200)
      expect(findCalls('invoice_payments', 'insert')[0][0]).toMatchObject({ payment_date: '2026-06-15' })
    } finally {
      vi.useRealTimers()
    }
  })
})
