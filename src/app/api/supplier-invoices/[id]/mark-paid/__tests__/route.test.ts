import { describe, it, expect, vi, beforeEach } from 'vitest'

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({
  unlinkedVerifikatRefusal: vi.fn(async () => null),
  unlinkedVerifikat: vi.fn(async () => new Map()),
}))
// No payment of the same amount and date in these tests: same-payment.test.ts covers the question itself.
vi.mock('@/lib/invoices/same-payment', () => ({ askSamePayment: vi.fn(async () => ({ ok: true, beside: null })) }))
// The registration-first rule (defer_invoice_booking) has its own suites
// (registration-first.test.ts and the deferred-door tests); here no invoice
// needs its registration booked first.
vi.mock('@/lib/supplier-invoices/registration-first', () => ({
  planRegistrationBeforeSettlement: vi.fn(async () => ({ ok: true, required: false })),
  planRegistrationBeforeSettlementById: vi.fn(async () => ({ ok: true, required: false })),
  bookRegistrationBeforeSettlement: vi.fn(async () => ({
    ok: true,
    journalEntryId: null,
    bookedHere: false,
    warnings: [],
  })),
  planRegistrationsBeforeBatchSettlement: vi.fn(async () => ({ ok: true, plans: [] })),
  bookRegistrationsBeforeBatchSettlement: vi.fn(async () => ({
    ok: true,
    journalEntryIds: {},
    postedJournalEntryIds: {},
    warnings: [],
  })),
}))
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
  makeSupplierInvoice,
  makeSupplier,
} from '@/tests/helpers'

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
  getCompanyRole: vi.fn().mockResolvedValue({ ok: true, role: 'owner', companyId: 'company-1' }),
}))

const mockCreateSupplierInvoicePaymentEntry = vi.fn()
const mockCreateSupplierInvoiceCashEntry = vi.fn()
vi.mock('@/lib/bookkeeping/supplier-invoice-entries', () => ({
  createSupplierInvoicePaymentEntry: (...args: unknown[]) =>
    mockCreateSupplierInvoicePaymentEntry(...args),
  createSupplierInvoiceCashEntry: (...args: unknown[]) =>
    mockCreateSupplierInvoiceCashEntry(...args),
}))

// With no account named the plan resolves the primary bank account.
vi.mock('@/lib/bookkeeping/settlement-account', () => ({
  resolvePrimaryBankAccount: vi.fn(async () => '1931'),
}))

vi.mock('@/lib/core/documents/supplier-invoice-underlag', () => ({
  anchorSupplierInvoiceDocument: vi.fn().mockResolvedValue(null),
}))

// Mocked so it consumes no slot in the queued Supabase mock: the helper's own
// query shape is pinned by lib/invoices/__tests__/clear-settled-invoice-suggestions.test.ts.
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({
  clearSettledInvoiceSuggestions: vi.fn().mockResolvedValue(undefined),
}))

// Mocked for the same reason: the helper re-runs the detector and writes the
// audit row itself, and its payload is pinned by
// lib/invoices/__tests__/duplicate-guard-history.test.ts. Here we assert the
// orchestration: that the route hands it the payment it just posted.
vi.mock('@/lib/invoices/duplicate-guard-history', () => ({
  recordSamePaymentOverride: vi.fn(),
  recordSupplierInvoiceDuplicateGuardBypass: vi.fn().mockResolvedValue(undefined),
}))

// Mocked so it consumes no slot in the queued Supabase mock: the read itself
// is pinned by lib/payments/orders/__tests__/signed-payment.test.ts.
const mockFindSignedBankPayment = vi.fn(async (..._args: unknown[]): Promise<unknown> => null)
vi.mock('@/lib/payments/orders/signed-payment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/orders/signed-payment')>()),
  findSignedBankPayment: (...args: unknown[]) => mockFindSignedBankPayment(...args),
}))

// The payment date's lock: mocked so it consumes no slot in the queued Supabase
// mock; pinned by lib/api/v1/__tests__/check-period-lock.test.ts.
const mockCheckPeriodLock = vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({ locked: false }))
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: (...args: unknown[]) => mockCheckPeriodLock(...args),
}))

// Edited rows' accounts are checked before anything books; every account
// resolves unless a test says otherwise (the read is pinned by
// lib/bookkeeping/__tests__/account-validation.test.ts).
const mockFindUnresolvableAccounts = vi.fn(async (..._args: unknown[]): Promise<string[]> => [])
vi.mock('@/lib/bookkeeping/account-validation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/account-validation')>()),
  findUnresolvableAccounts: (...args: unknown[]) => mockFindUnresolvableAccounts(...args),
}))

import { eventBus } from '@/lib/events'
import { anchorSupplierInvoiceDocument } from '@/lib/core/documents/supplier-invoice-underlag'
import { clearSettledInvoiceSuggestions } from '@/lib/invoices/clear-settled-invoice-suggestions'
import { recordSupplierInvoiceDuplicateGuardBypass } from '@/lib/invoices/duplicate-guard-history'
import { askSamePayment } from '@/lib/invoices/same-payment'
import {
  bookRegistrationBeforeSettlement,
  planRegistrationBeforeSettlement,
} from '@/lib/supplier-invoices/registration-first'
import { AccountsNotInChartError } from '@/lib/bookkeeping/errors'

import { getCompanyRole } from '@/lib/auth/require-write'
import { POST } from '../route'

describe('POST /api/supplier-invoices/[id]/mark-paid', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
  })

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'Unauthorized' })
  })

  it('returns 404 when invoice not found', async () => {
    enqueue({ data: null, error: { message: 'Not found' } })

    const request = createMockRequest('/api/supplier-invoices/si-999/mark-paid', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-999' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(404)
    expect((body.error as unknown as { code: string }).code).toBe('SI_NOT_FOUND')
  })

  it('returns 400 when the invoice is not in a payable status', async () => {
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'draft' as never,
      supplier: makeSupplier(),
      items: [],
    })
    enqueue({ data: invoice, error: null })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_PAID_NOT_PAYABLE')
  })

  it('returns 409 SI_PAID_ALREADY for an invoice already settled, as the v1 door does', async () => {
    enqueue({
      data: makeSupplierInvoice({ id: 'si-1', status: 'paid', supplier: makeSupplier(), items: [] }),
      error: null,
    })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_PAID_ALREADY')
  })

  it('refuses a locked payment date with the code the v1 door answers, before anything books', async () => {
    enqueue({
      data: makeSupplierInvoice({ id: 'si-1', status: 'approved', supplier: makeSupplier(), items: [] }),
      error: null,
    })
    mockCheckPeriodLock.mockResolvedValueOnce({ locked: true, reason: 'period_locked_at_set', fiscal_period_id: 'fp-1' })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2026-05-12' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_PAID_PERIOD_LOCKED')
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
  })

  it('returns 409 SI_BANK_PAYMENT_UNDER_WAY while a bank payment signed for the invoice is under way, and books nothing (crm#1243)', async () => {
    enqueue({
      data: makeSupplierInvoice({ id: 'si-1', status: 'registered', supplier: makeSupplier(), items: [] }),
      error: null,
    })
    mockFindSignedBankPayment.mockResolvedValueOnce({
      id: 'order-1',
      status: 'accepted',
      requested_execution_date: '2026-10-30',
    })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      // force is the duplicate guard's override; it never overrides this one.
      body: { force: true },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: Record<string, unknown> } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_BANK_PAYMENT_UNDER_WAY')
    expect(body.error.details).toEqual({
      payment_order_id: 'order-1',
      payment_order_status: 'accepted',
      requested_execution_date: '2026-10-30',
    })
    expect(mockFindSignedBankPayment).toHaveBeenCalledWith(mockSupabase, 'company-1', 'si-1')
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
    expect(mockCreateSupplierInvoiceCashEntry).not.toHaveBeenCalled()
  })

  // planSupplierPayment is the only math: this door used to have none, so 1500
  // on a remaining 1000 cleared 1500 off 2440 and paid_amount passed the total.
  it('refuses an amount above what the invoice still owes and books nothing', async () => {
    enqueue({
      data: makeSupplierInvoice({
        id: 'si-1',
        status: 'partially_paid',
        total: 2440,
        paid_amount: 1440,
        remaining_amount: 1000,
        supplier: makeSupplier(),
        items: [],
      }),
      error: null,
    })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    enqueue({ data: [], error: null })
    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'si-1' }], error: null })
    enqueue({ data: { id: 'pay-1' }, error: null })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { amount: 1500, payment_date: '2026-05-12' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: Record<string, unknown> } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('MATCH_SI_AMOUNT_EXCEEDS_REMAINING')
    expect(body.error.details).toMatchObject({ remaining_amount: 1000, excess: 500 })
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
  })

  it('refuses a credit note, as the v1 door does', async () => {
    enqueue({
      data: makeSupplierInvoice({
        id: 'si-1',
        status: 'registered',
        is_credit_note: true,
        total: -500,
        remaining_amount: 500,
        supplier: makeSupplier(),
        items: [],
      }),
      error: null,
    })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    enqueue({ data: [], error: null })
    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'si-1' }], error: null })
    enqueue({ data: { id: 'pay-1' }, error: null })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { amount: 500, payment_date: '2026-05-12' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: Record<string, unknown> } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_PAID_NOT_PAYABLE')
    expect(body.error.details).toEqual({ reason: 'credit_note' })
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
  })

  it('refuses a payment date ahead of today, as the v1 door does', async () => {
    enqueue({
      data: makeSupplierInvoice({ id: 'si-1', status: 'approved', total: 1000, remaining_amount: 1000, paid_amount: 0, supplier: makeSupplier(), items: [] }),
      error: null,
    })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    enqueue({ data: [], error: null })
    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: [{ id: 'si-1' }], error: null })
    enqueue({ data: { id: 'pay-1' }, error: null })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2099-01-01' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('PAYMENT_DATE_IN_FUTURE')
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
  })

  it('refuses a resultatkonto as the payment account, books nothing and does not remember it', async () => {
    enqueue({
      data: makeSupplierInvoice({ id: 'si-1', status: 'approved', total: 5516, remaining_amount: 5516, paid_amount: 0, supplier: makeSupplier(), items: [] }),
      error: null,
    })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2026-05-12', payment_account: '3740' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: Record<string, unknown> } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_PAID_ACCOUNT_NOT_ALLOWED')
    expect(body.error.details).toEqual({ payment_account: '3740' })
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
    expect(findCalls('company_settings', 'update')).toEqual([])
  })

  it('marks as fully paid with accrual method', async () => {
    const supplier = makeSupplier()
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      total: 10000,
      remaining_amount: 10000,
      paid_amount: 0,
      supplier,
      items: [],
    })

    // Fetch invoice
    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    // Duplicate-payment guard: no candidate transactions
    enqueue({ data: [], error: null })

    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-1' })

    enqueue({ data: { id: 'pay-1' }, error: null }) // payment row

    enqueue({ data: [{ id: 'si-1' }], error: null }) // status CAS

    const paidHandler = vi.fn()
    eventBus.on('supplier_invoice.paid', paidHandler)

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2026-05-12' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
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
    expect(body.paid_amount).toBe(10000)
    expect(body.remaining_amount).toBe(0)
    expect(body.journal_entry_id).toBe('je-1')
    expect(mockCreateSupplierInvoicePaymentEntry).toHaveBeenCalled()
    const invoiceUpdate = findCalls('supplier_invoices', 'update').at(-1)?.[0]
    expect(invoiceUpdate).toMatchObject({ paid_at: '2026-05-12T12:00:00Z' })
    expect(paidHandler).toHaveBeenCalledTimes(1)
    expect(paidHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        supplierInvoice: expect.objectContaining({ paid_at: '2026-05-12T12:00:00Z' }),
      }),
    )
    // Issue #1259: full settlement retires every transaction's suggestion
    // pointer at this invoice. No exceptTransactionId: mark-paid is not driven
    // by a bank transaction.
    expect(vi.mocked(clearSettledInvoiceSuggestions)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(clearSettledInvoiceSuggestions)).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'supplier_invoice',
      'si-1',
    )
  })

  it('marks as partially paid', async () => {
    const supplier = makeSupplier()
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      total: 10000,
      remaining_amount: 10000,
      paid_amount: 0,
      supplier,
      items: [],
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })

    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-2' })

    enqueue({ data: { id: 'pay-1' }, error: null }) // payment row

    enqueue({ data: [{ id: 'si-1' }], error: null }) // status CAS

    const paidHandler = vi.fn()
    eventBus.on('supplier_invoice.paid', paidHandler)

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { amount: 5000 },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      status: string
      paid_amount: number
      remaining_amount: number
    }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.status).toBe('partially_paid')
    expect(body.paid_amount).toBe(5000)
    expect(body.remaining_amount).toBe(5000)
    // Issue #1259: a partially paid invoice is still matchable, so its sibling
    // suggestions must survive.
    expect(vi.mocked(clearSettledInvoiceSuggestions)).not.toHaveBeenCalled()
    // 5 000 is still owed: supplier_invoice.paid means fully paid.
    expect(paidHandler).not.toHaveBeenCalled()
  })

  it('uses cash method journal entry when configured', async () => {
    const supplier = makeSupplier()
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      total: 10000,
      remaining_amount: 10000,
      paid_amount: 0,
      supplier,
      items: [
        {
          id: 'item-1',
          supplier_invoice_id: 'si-1',
          sort_order: 0,
          description: 'Material',
          quantity: 10,
          unit: 'st',
          unit_price: 800,
          line_total: 8000,
          account_number: '4010',
          vat_code: null,
          vat_rate: 0.25,
          vat_amount: 2000,
          reverse_charge_rate: null,
          created_at: '2024-06-01T00:00:00Z',
        },
      ],
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'cash' }, error: null })
    // Duplicate-payment guard: no candidate transactions
    enqueue({ data: [], error: null })

    mockCreateSupplierInvoiceCashEntry.mockResolvedValue({ id: 'je-3' })

    enqueue({ data: { id: 'pay-1' }, error: null }) // payment row

    enqueue({ data: [{ id: 'si-1' }], error: null }) // status CAS

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{
      success: boolean
      journal_entry_id: string
    }>(response)

    expect(status).toBe(200)
    expect(body.journal_entry_id).toBe('je-3')
    expect(mockCreateSupplierInvoiceCashEntry).toHaveBeenCalled()
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
  })

  it('rejects a cash-method partial payment on a never-booked supplier invoice', async () => {
    // createSupplierInvoiceCashEntry books the FULL invoice (all items + VAT)
    // and takes no payment amount, so a partial would over-book the expense.
    const supplier = makeSupplier()
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      total: 10000,
      remaining_amount: 10000,
      paid_amount: 0,
      supplier,
      items: [{ id: 'item-1', supplier_invoice_id: 'si-1', sort_order: 0, description: 'Varor', quantity: 1, unit: 'st', unit_price: 10000, line_total: 10000, account_number: '5410', vat_code: null, vat_rate: 0, vat_amount: 0, reverse_charge_rate: null, created_at: '2026-05-01T00:00:00Z' }],
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'cash' }, error: null })
    // Duplicate-payment guard is skipped on partials, so the next query is
    // the settings fetch.

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { amount: 4000 },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_CASH_PARTIAL_UNSUPPORTED')
    expect(mockCreateSupplierInvoiceCashEntry).not.toHaveBeenCalled()
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
  })

  it('rejects completing a previously part-paid never-booked cash supplier invoice', async () => {
    const supplier = makeSupplier()
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'partially_paid',
      total: 10000,
      remaining_amount: 6000,
      paid_amount: 4000,
      supplier,
      items: [{ id: 'item-1', supplier_invoice_id: 'si-1', sort_order: 0, description: 'Varor', quantity: 1, unit: 'st', unit_price: 10000, line_total: 10000, account_number: '5410', vat_code: null, vat_rate: 0, vat_amount: 0, reverse_charge_rate: null, created_at: '2026-05-01T00:00:00Z' }],
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'cash' }, error: null })
    // Full-remaining payment: duplicate-payment guard runs (no candidates).
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_CASH_PARTIAL_UNSUPPORTED')
    expect(mockCreateSupplierInvoiceCashEntry).not.toHaveBeenCalled()
  })

  it('cash method: anchors the invoice document to a posted verifikat (BFL 5 kap 6 §)', async () => {
    const supplier = makeSupplier()
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      total: 10000,
      remaining_amount: 10000,
      paid_amount: 0,
      document_id: 'doc-1',
      supplier,
      // Kontantmetoden books the invoice's rows at payment.
      items: [{ id: 'item-1', supplier_invoice_id: 'si-1', sort_order: 0, description: 'Varor', quantity: 1, unit: 'st', unit_price: 10000, line_total: 10000, account_number: '5410', vat_code: null, vat_rate: 0, vat_amount: 0, reverse_charge_rate: null, created_at: '2026-05-01T00:00:00Z' }],
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'cash' }, error: null })
    // Duplicate-payment guard: no candidate transactions
    enqueue({ data: [], error: null })

    mockCreateSupplierInvoiceCashEntry.mockResolvedValue({ id: 'je-cash' })

    enqueue({ data: { id: 'pay-1' }, error: null }) // payment row

    enqueue({ data: [{ id: 'si-1' }], error: null }) // status CAS

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ journal_entry_id: string }>(response)

    expect(status).toBe(200)
    expect(body.journal_entry_id).toBe('je-cash')
    // The cash entry is the ONLY booking, so its underlag must hang on a
    // posted verifikat of this invoice. Which one it picks (and that it never
    // moves an already-anchored doc) is pinned in the helper's own tests.
    expect(anchorSupplierInvoiceDocument).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'si-1',
    )
  })

  // The cash entry books the purchase from the invoice's rows: with none it
  // had no amounts and the engine refused it only at posting.
  it('cash method: answers 409 SI_CASH_NO_ROWS for an invoice without rows and writes nothing', async () => {
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'registered',
      total: 1250,
      remaining_amount: 1250,
      paid_amount: 0,
      registration_journal_entry_id: null,
      supplier: makeSupplier(),
      items: [],
    })
    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'cash' }, error: null })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', { method: 'POST', body: {} })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_CASH_NO_ROWS')
    expect(mockCreateSupplierInvoiceCashEntry).not.toHaveBeenCalled()
    expect(findCalls('supplier_invoice_payments', 'insert')).toHaveLength(0)
    expect(findCalls('supplier_invoices', 'update')).toHaveLength(0)
  })

  it('accrual method: still delegates the anchor check (a no-op once the doc sits on the registration verifikat)', async () => {
    const supplier = makeSupplier()
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      total: 10000,
      remaining_amount: 10000,
      paid_amount: 0,
      document_id: 'doc-1',
      registration_journal_entry_id: 'je-reg',
      supplier,
      items: [],
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    // Duplicate-payment guard: no candidate transactions
    enqueue({ data: [], error: null })

    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-pay' })

    enqueue({ data: { id: 'pay-1' }, error: null }) // payment row

    enqueue({ data: [{ id: 'si-1' }], error: null }) // status CAS

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    // The document already lives on the registration verifikat, so the helper
    // leaves it there: it only ever anchors a FLOATING doc, which is the case
    // this route previously skipped entirely (leaving the payment verifikat
    // warning "Underlag saknas" with no way out).
    expect(anchorSupplierInvoiceDocument).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'si-1',
    )
  })

  it('returns 500 when journal entry creation fails (blocking: GL must succeed for payment)', async () => {
    const supplier = makeSupplier()
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      total: 10000,
      remaining_amount: 10000,
      paid_amount: 0,
      supplier,
      items: [],
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    // Duplicate-payment guard: no candidate transactions
    enqueue({ data: [], error: null })

    mockCreateSupplierInvoicePaymentEntry.mockRejectedValue(new Error('Period locked'))

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: string }>(response)

    expect(status).toBe(500)
    expect((body.error as unknown as { code: string }).code).toBe('SI_PAID_FAILED')
  })

  it('returns 409 SI_PAID_LIKELY_DUPLICATE when an unlinked transaction matches', async () => {
    const supplier = makeSupplier()
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      total: 10000,
      remaining_amount: 10000,
      paid_amount: 0,
      supplier,
      items: [],
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    // Duplicate-payment guard: one likely-matching unlinked transaction
    enqueue({
      data: [
        {
          id: 'tx-99',
          date: '2026-05-10',
          amount: -10000,
          description: 'Faktura Leverantör AB',
          merchant_name: 'Leverantör AB',
          journal_entry_id: 'je-99',
        },
      ],
      error: null,
    })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: { candidates: unknown[] } } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_PAID_LIKELY_DUPLICATE')
    expect(body.error.details.candidates).toHaveLength(1)
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
  })

  it('issue #2299: flags the row whose description is the abbreviated bank text "HI3G", merchant_name empty', async () => {
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      total: 1249,
      remaining_amount: 1249,
      paid_amount: 0,
      supplier: makeSupplier({ name: 'Hi3G Access AB' }),
      items: [],
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    // The single counterparty sweep: the bank feed wrote "HI3G" and nothing in
    // merchant_name. The full-name needle never hit this row.
    enqueue({
      data: [
        {
          id: 'tx-hi3g',
          date: '2026-09-01',
          amount: -1249,
          description: 'HI3G',
          merchant_name: null,
          reference: null,
          journal_entry_id: null,
          currency: 'SEK',
          amount_sek: null,
          exchange_rate: null,
        },
      ],
      error: null,
    })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2026-09-01' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { candidates: Array<{ id: string; match_reason: string }> } }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_PAID_LIKELY_DUPLICATE')
    expect(body.error.details.candidates.map((c) => [c.id, c.match_reason])).toEqual([
      ['tx-hi3g', 'name_amount_fuzzy'],
    ])
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
  })

  it('surfaces a bank row already booked as an expense as already_booked, with its verifikat id', async () => {
    // A61 in the case: booked straight from the bank row, then the invoice
    // registered and paid on top of it. The remedy is a rättelse, not a link,
    // so the reason has to be its own code for the UI and the agent to word.
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      total: 1249,
      remaining_amount: 1249,
      paid_amount: 0,
      supplier: makeSupplier({ name: 'Hi3G Access AB' }),
      items: [],
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    enqueue({
      data: [
        {
          id: 'tx-a61',
          date: '2026-08-28',
          amount: -1249,
          description: 'HI3G',
          merchant_name: null,
          reference: null,
          journal_entry_id: 'je-a61',
          currency: 'SEK',
          amount_sek: null,
          exchange_rate: null,
        },
      ],
      error: null,
    })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2026-09-01' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{
      error: {
        code: string
        details: { candidates: Array<{ id: string; match_reason: string; journal_entry_id: string | null }> }
      }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_PAID_LIKELY_DUPLICATE')
    expect(body.error.details.candidates).toHaveLength(1)
    expect(body.error.details.candidates[0]).toMatchObject({
      id: 'tx-a61',
      match_reason: 'already_booked',
      journal_entry_id: 'je-a61',
    })
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
  })

  it('an invoice whose supplier has no resolved name skips the guard and books (logged, not blocked)', async () => {
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      total: 10000,
      remaining_amount: 10000,
      paid_amount: 0,
      supplier: makeSupplier({ name: '' }),
      items: [],
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    // No sweep is issued without a needle: the next query is the settings fetch.
    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { id: 'pay-1' }, error: null }) // payment row
    enqueue({ data: [{ id: 'si-1' }], error: null }) // status CAS

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
  })

  // ── Duplicate-guard currency: the plus-minus 2 % band and the column it is
  // applied to must share a unit. `remaining_amount` is invoice currency,
  // `transactions.amount` is the bank row's currency; at ~11,50 SEK/EUR a EUR
  // band on a kronor column is off by a factor of eleven.
  const eurInvoice = (over: Record<string, unknown> = {}) =>
    makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      currency: 'EUR',
      total: 1000,
      total_sek: 11500,
      exchange_rate: 11.5,
      remaining_amount: 1000,
      paid_amount: 0,
      supplier: makeSupplier(),
      items: [],
      ...over,
    })

  const bankRow = (over: Record<string, unknown> = {}) => ({
    id: 'tx-99',
    date: '2026-05-10',
    amount: -1000,
    description: 'Betalning Leverantör AB',
    merchant_name: 'Leverantör AB',
    currency: 'SEK',
    amount_sek: null,
    exchange_rate: null,
    ...over,
  })

  it('EUR invoice: a 1 000 SEK bank row is not treated as the payment for 1 000 EUR', async () => {
    enqueue({ data: eurInvoice(), error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    // Sweep 1 (EUR rows): nothing. Sweep 2 (kronor rows): a same-magnitude
    // kronor row, which is exactly what the old EUR band selected.
    enqueue({ data: [], error: null })
    enqueue({ data: [bankRow({ amount: -1000 })], error: null })
    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { id: 'pay-1' }, error: null }) // payment row
    enqueue({ data: [{ id: 'si-1' }], error: null }) // status CAS

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean; status: string }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(mockCreateSupplierInvoicePaymentEntry).toHaveBeenCalled()
  })

  it('EUR invoice with a rate: the 11 500 SEK bank row that paid it IS flagged', async () => {
    enqueue({ data: eurInvoice(), error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: [bankRow({ amount: -11500 })], error: null })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { candidates: Array<{ id: string }> } }
    }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_PAID_LIKELY_DUPLICATE')
    expect(body.error.details.candidates.map((c) => c.id)).toEqual(['tx-99'])
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
  })

  it('EUR invoice with no stored rate: kronor rows are excluded, never compared raw', async () => {
    enqueue({ data: eurInvoice({ total_sek: null, exchange_rate: null }), error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    // Only the EUR sweep can be planned; the kronor row it returns here cannot
    // be brought into a shared unit and must be dropped, not read as kronor.
    enqueue({ data: [bankRow({ amount: -1000 })], error: null })
    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-1' })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    // Past the guard (no duplicate), the 2440 clearing has no SEK to clear:
    // no rate and no registration verifikat. Refused instead of booking
    // 1 000 EUR as 1 000 kr (#2955).
    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_FX_RATE_MISSING')
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
  })

  it('EUR invoice: a 1 000 EUR bank row still matches in its own currency', async () => {
    enqueue({ data: eurInvoice(), error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    enqueue({
      data: [bankRow({ amount: -1000, currency: 'EUR', amount_sek: -11500 })],
      error: null,
    })
    enqueue({ data: [], error: null })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_PAID_LIKELY_DUPLICATE')
  })

  it('pays for a member and leaves the remembered account alone: it is a company setting', async () => {
    vi.mocked(getCompanyRole).mockResolvedValueOnce({ ok: true, role: 'member', companyId: 'company-1' })
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      total: 10000,
      remaining_amount: 10000,
      paid_amount: 0,
      supplier: makeSupplier({ name: 'Hi3G Access AB' }),
      items: [],
    })
    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { id: 'pay-1' }, error: null }) // payment row
    enqueue({ data: [{ id: 'si-1' }], error: null }) // status CAS

    const response = await POST(
      createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
        method: 'POST',
        body: { force: true, payment_date: '2026-05-12', payment_account: '1930' },
      }),
      createMockRouteParams({ id: 'si-1' }),
    )

    expect(response.status).toBe(200)
    expect(findCalls('company_settings', 'update')).toHaveLength(0)
  })

  it('proceeds when force=true even with candidates present, and records the bypass', async () => {
    const supplier = makeSupplier({ name: 'Hi3G Access AB' })
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      supplier_invoice_number: 'LF-7',
      total: 10000,
      remaining_amount: 10000,
      paid_amount: 0,
      supplier,
      items: [],
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    // No candidates query happens because force=true skips the blocking guard
    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { id: 'pay-1' }, error: null }) // payment row
    enqueue({ data: [{ id: 'si-1' }], error: null }) // status CAS

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { force: true, payment_date: '2026-05-12', payment_account: '1930' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ success: boolean; status: string }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.status).toBe('paid')
    expect(mockCreateSupplierInvoicePaymentEntry).toHaveBeenCalled()
    expect(findCalls('company_settings', 'update')).toEqual([[{ last_supplier_payment_account: '1930' }]])
    // BFNAR 2013:2 p. 9.16: the override leaves a durable record naming the
    // voucher it produced, not just a server log line.
    expect(recordSupplierInvoiceDuplicateGuardBypass).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId: 'company-1',
        invoice: expect.objectContaining({
          id: 'si-1',
          supplier_invoice_number: 'LF-7',
          supplier_name: 'Hi3G Access AB',
        }),
        paymentAmount: 10000,
        paymentDate: '2026-05-12',
        paymentAccount: '1930',
        journalEntryId: 'je-1',
        actor: { user_id: 'user-1', actor_type: 'user' },
      }),
    )
  })

  it('force on a partial payment records nothing: the guard never ran there', async () => {
    const supplier = makeSupplier()
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      total: 10000,
      remaining_amount: 10000,
      paid_amount: 0,
      supplier,
      items: [],
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { id: 'pay-1' }, error: null }) // payment row
    enqueue({ data: [{ id: 'si-1' }], error: null }) // status CAS

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { force: true, amount: 3000 },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ status: string }>(response)

    expect(status).toBe(200)
    expect(body.status).toBe('partially_paid')
    expect(recordSupplierInvoiceDuplicateGuardBypass).not.toHaveBeenCalled()
  })

  it('skips duplicate guard on partial payment (amount < remaining)', async () => {
    const supplier = makeSupplier()
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      total: 10000,
      remaining_amount: 10000,
      paid_amount: 0,
      supplier,
      items: [],
    })

    // Note: no candidates enqueue, guard is skipped for partial payments
    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { id: 'pay-1' }, error: null }) // payment row
    enqueue({ data: [{ id: 'si-1' }], error: null }) // status CAS

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { amount: 3000 },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ status: string }>(response)

    expect(status).toBe(200)
    expect(body.status).toBe('partially_paid')
  })

  describe('the same part payment sent again', () => {
    const SEEN = '11111111-1111-4111-8111-111111111111'
    const post = async (body: Record<string, unknown>) => {
      enqueue({
        data: makeSupplierInvoice({ id: 'si-1', status: 'partially_paid', total: 10000, paid_amount: 3000, remaining_amount: 7000, supplier: makeSupplier(), items: [] }),
        error: null,
      })
      enqueue({ data: { accounting_method: 'accrual' }, error: null })
      const response = await POST(createMockRequest('/api/supplier-invoices/si-1/mark-paid', { method: 'POST', body }), createMockRouteParams({ id: 'si-1' }))
      return parseJsonResponse<{ status: string; error: { code: string; details: Record<string, unknown> } }>(response)
    }

    it('answers 409 with the payment that is on the invoice, and books nothing', async () => {
      const details = { journal_entry_id: SEEN, voucher: 'E7', payment_date: '2026-03-10', amount: 3000, currency: 'SEK', recorded_at: '2026-03-10T09:00:00Z', invoice_id: 'si-1' }
      vi.mocked(askSamePayment).mockResolvedValueOnce({ ok: false, code: 'PAYMENT_ALREADY_RECORDED', details })
      const { status, body } = await post({ amount: 3000, payment_date: '2026-03-10', force: true })
      expect(status).toBe(409)
      expect(body.error).toMatchObject({ code: 'PAYMENT_ALREADY_RECORDED', details })
      expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
    })

    it('hands on the payment the person saw', async () => {
      await post({ amount: 3000, payment_date: '2026-03-10', expected_journal_entry_id: SEEN })
      expect(vi.mocked(askSamePayment).mock.calls[0][3]).toBe(SEEN)
    })

    it('answers 400 when what the person saw is not a verifikat id', async () => {
      expect((await post({ amount: 3000, expected_journal_entry_id: 'E7' })).status).toBe(400)
      expect(askSamePayment).not.toHaveBeenCalled()
    })
  })

  it('emits supplier_invoice.paid event', async () => {
    const supplier = makeSupplier()
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      total: 10000,
      remaining_amount: 10000,
      paid_amount: 0,
      supplier,
      items: [],
    })

    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    // Duplicate-payment guard: no candidate transactions
    enqueue({ data: [], error: null })
    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { id: 'pay-1' }, error: null }) // payment row
    enqueue({ data: [{ id: 'si-1' }], error: null }) // status CAS

    const emitSpy = vi.spyOn(eventBus, 'emit')

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {},
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(emitSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'supplier_invoice.paid',
        payload: expect.objectContaining({
          userId: 'user-1',
          paymentAmount: 10000,
        }),
      })
    )
  })
})

describe('POST /api/supplier-invoices/[id]/mark-paid: a deferred invoice paid before Bokför', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }
  const registrationEntry = {
    entry_date: '2026-05-02',
    description: 'Leverantörsfaktura LF-001',
    lines: [
      { account_number: '6110', debit_amount: 8000, credit_amount: 0, line_description: null },
      { account_number: '2641', debit_amount: 2000, credit_amount: 0, line_description: null },
      { account_number: '2440', debit_amount: 0, credit_amount: 10000, line_description: null },
    ],
    total_debit: 10000,
    total_credit: 10000,
    balanced: true,
    note: '',
  }
  const requiredPlan = {
    ok: true as const,
    required: true as const,
    supplierInvoiceId: 'si-1',
    entry: registrationEntry,
    payableSek: 10000,
    createsAccrualSchedules: false,
  }
  const unbooked = () =>
    makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      total: 10000,
      remaining_amount: 10000,
      paid_amount: 0,
      registration_journal_entry_id: null,
      supplier: makeSupplier(),
      items: [],
    })

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
  })

  it('books the registration through the Bokför step first, then the payment against its 2440', async () => {
    enqueue({ data: unbooked(), error: null })
    enqueue({ data: { accounting_method: 'accrual', defer_invoice_booking: true }, error: null })
    enqueue({ data: [], error: null }) // duplicate guard
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce(requiredPlan)
    vi.mocked(bookRegistrationBeforeSettlement).mockResolvedValueOnce({
      ok: true,
      journalEntryId: 'je-registration',
      bookedHere: true,
      warnings: [{ code: 'ACCRUAL_SCHEDULE_FAILED', message_sv: 'Periodiseringen saknas.', message_en: 'No accrual schedule.' }],
    })
    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-payment' })
    enqueue({ data: { id: 'pay-1' }, error: null }) // payment row
    enqueue({ data: [{ id: 'si-1' }], error: null }) // status CAS

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2026-05-12' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{
      status: string
      journal_entry_id: string
      registration_journal_entry_id?: string
      warnings?: unknown
    }>(response)

    expect(status).toBe(200)
    expect(body.status).toBe('paid')
    expect(body.journal_entry_id).toBe('je-payment')
    expect(body.registration_journal_entry_id).toBe('je-registration')
    expect(body.warnings).toEqual([{ code: 'ACCRUAL_SCHEDULE_FAILED', message: 'Periodiseringen saknas.', message_en: 'No accrual schedule.' }])
    // Planned for this invoice and payment date, as the person paying.
    expect(vi.mocked(planRegistrationBeforeSettlement)).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      expect.objectContaining({ id: 'si-1', registration_journal_entry_id: null }),
      { settlementDate: '2026-05-12' },
    )
    expect(vi.mocked(bookRegistrationBeforeSettlement)).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1' }),
      requiredPlan,
    )
    // The registration posts before the payment, and the payment clears 2440.
    const bookOrder = vi.mocked(bookRegistrationBeforeSettlement).mock.invocationCallOrder[0]
    const paymentOrder = mockCreateSupplierInvoicePaymentEntry.mock.invocationCallOrder[0]
    expect(bookOrder).toBeLessThan(paymentOrder)
    expect(mockCreateSupplierInvoicePaymentEntry.mock.calls[0][4]).toBe(10000)
    expect(mockCreateSupplierInvoiceCashEntry).not.toHaveBeenCalled()
  })

  it('refuses the payment with the Bokför code and books nothing when the registration is refused', async () => {
    enqueue({ data: unbooked(), error: null })
    enqueue({ data: { accounting_method: 'accrual', defer_invoice_booking: true }, error: null })
    enqueue({ data: [], error: null })
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce({
      ok: false,
      code: 'PERIOD_LOCKED',
      details: {
        reason: 'period_locked_at_set',
        invoice_date: '2026-03-02',
        registration_first: true,
        supplier_invoice_id: 'si-1',
      },
    })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2026-05-12' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: Record<string, unknown> }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('PERIOD_LOCKED')
    expect(body.error.details).toMatchObject({ registration_first: true, invoice_date: '2026-03-02' })
    // Nothing written: no registration, no clearing-only payment, no status flip.
    expect(vi.mocked(bookRegistrationBeforeSettlement)).not.toHaveBeenCalled()
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
    expect(mockCreateSupplierInvoiceCashEntry).not.toHaveBeenCalled()
    expect(findCalls('supplier_invoices', 'update')).toHaveLength(0)
    expect(findCalls('supplier_invoice_payments', 'insert')).toHaveLength(0)
  })

  it('answers a typed bookkeeping error from the registration builder with its own code', async () => {
    enqueue({ data: unbooked(), error: null })
    enqueue({ data: { accounting_method: 'accrual', defer_invoice_booking: true }, error: null })
    enqueue({ data: [], error: null })
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce({
      ok: false,
      code: 'SI_BOOK_FAILED',
      error: new AccountsNotInChartError(['6110']),
      details: { registration_first: true, supplier_invoice_id: 'si-1' },
    })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2026-05-12' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('ACCOUNTS_NOT_IN_CHART')
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
  })

  it('books no payment when the Bokför step refuses at commit (a concurrent change)', async () => {
    enqueue({ data: unbooked(), error: null })
    enqueue({ data: { accounting_method: 'accrual', defer_invoice_booking: true }, error: null })
    enqueue({ data: [], error: null })
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce(requiredPlan)
    vi.mocked(bookRegistrationBeforeSettlement).mockResolvedValueOnce({
      ok: false,
      code: 'SI_BOOK_CONFLICT',
      details: { registration_first: true, supplier_invoice_id: 'si-1' },
    })

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2026-05-12' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_BOOK_CONFLICT')
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
    expect(findCalls('supplier_invoices', 'update')).toHaveLength(0)
  })

  it('refuses unbalanced edited rows before the registration is booked', async () => {
    enqueue({ data: unbooked(), error: null })
    enqueue({ data: { accounting_method: 'accrual', defer_invoice_booking: true }, error: null })
    enqueue({ data: [], error: null })
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce(requiredPlan)

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {
        payment_date: '2026-05-12',
        lines: [
          { account_number: '2440', debit_amount: 10000, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 9000 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_PAID_LINES_UNBALANCED')
    expect(vi.mocked(bookRegistrationBeforeSettlement)).not.toHaveBeenCalled()
  })

  it('refuses edited rows that balance only before each line is rounded', async () => {
    enqueue({ data: unbooked(), error: null })
    enqueue({ data: { accounting_method: 'accrual', defer_invoice_booking: true }, error: null })
    enqueue({ data: [], error: null })
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce(requiredPlan)

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {
        payment_date: '2026-05-12',
        lines: [
          { account_number: '2440', debit_amount: 100.004, credit_amount: 0 },
          { account_number: '6570', debit_amount: 100.004, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 200.01 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVOICE_PAID_LINES_UNBALANCED')
    expect(vi.mocked(bookRegistrationBeforeSettlement)).not.toHaveBeenCalled()
  })

  it('refuses edited rows naming an account the engine cannot resolve, before the registration is booked', async () => {
    enqueue({ data: unbooked(), error: null })
    enqueue({ data: { accounting_method: 'accrual', defer_invoice_booking: true }, error: null })
    enqueue({ data: [], error: null })
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce(requiredPlan)
    mockFindUnresolvableAccounts.mockResolvedValueOnce(['8022'])

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: {
        payment_date: '2026-05-12',
        lines: [
          { account_number: '2440', debit_amount: 10000, credit_amount: 0 },
          { account_number: '8022', debit_amount: 0, credit_amount: 10000 },
        ],
      },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('ACCOUNTS_NOT_IN_CHART')
    expect(mockFindUnresolvableAccounts).toHaveBeenCalledWith(expect.anything(), 'company-1', ['2440', '8022'])
    expect(vi.mocked(bookRegistrationBeforeSettlement)).not.toHaveBeenCalled()
    expect(mockCreateSupplierInvoicePaymentEntry).not.toHaveBeenCalled()
  })

  it('a foreign invoice clears the SEK the registration credits, not the invoice rate', async () => {
    const invoice = makeSupplierInvoice({
      id: 'si-1',
      status: 'approved',
      currency: 'EUR',
      exchange_rate: 11.5,
      total: 100,
      remaining_amount: 100,
      paid_amount: 0,
      registration_journal_entry_id: null,
      supplier: makeSupplier(),
      items: [],
    })
    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual', defer_invoice_booking: true }, error: null })
    // force: the duplicate guard is not what this test is about.
    // Per-line rounding: the registration credits 2440 with 1150.02, not 100 x 11.5.
    vi.mocked(planRegistrationBeforeSettlement).mockResolvedValueOnce({ ...requiredPlan, payableSek: 1150.02 })
    vi.mocked(bookRegistrationBeforeSettlement).mockResolvedValueOnce({
      ok: true,
      journalEntryId: 'je-registration',
      bookedHere: true,
      warnings: [],
    })
    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-payment' })
    enqueue({ data: { id: 'pay-1' }, error: null }) // payment row
    enqueue({ data: [{ id: 'si-1' }], error: null }) // status CAS

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2026-05-12', amount_sek: 1140, force: true },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse(response)
    expect(status, JSON.stringify(body)).toBe(200)

    const args = mockCreateSupplierInvoicePaymentEntry.mock.calls[0]
    expect(args[4]).toBe(1150.02) // SEK cleared off 2440
    expect(args[6]).toBe(10.02) // kursvinst: cleared 1150.02, paid 1140
  })

  it('an invoice that needs nothing booked first pays as before, with no registration id', async () => {
    enqueue({ data: unbooked(), error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    enqueue({ data: [], error: null })
    mockCreateSupplierInvoicePaymentEntry.mockResolvedValue({ id: 'je-payment' })
    enqueue({ data: { id: 'pay-1' }, error: null }) // payment row
    enqueue({ data: [{ id: 'si-1' }], error: null }) // status CAS

    const request = createMockRequest('/api/supplier-invoices/si-1/mark-paid', {
      method: 'POST',
      body: { payment_date: '2026-05-12' },
    })
    const response = await POST(request, createMockRouteParams({ id: 'si-1' }))
    const { status, body } = await parseJsonResponse<Record<string, unknown>>(response)

    expect(status).toBe(200)
    expect(body.journal_entry_id).toBe('je-payment')
    expect(body).not.toHaveProperty('registration_journal_entry_id')
  })
})
