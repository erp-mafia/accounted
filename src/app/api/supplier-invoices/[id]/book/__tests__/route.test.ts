import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
  makeSupplierInvoice,
} from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

const mockCreateRegistrationEntry = vi.fn()
vi.mock('@/lib/bookkeeping/supplier-invoice-entries', () => ({
  createSupplierInvoiceRegistrationEntry: (...args: unknown[]) => mockCreateRegistrationEntry(...args),
}))

const mockCreateSchedules = vi.fn()
vi.mock('@/lib/bookkeeping/accruals/from-invoices', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bookkeeping/accruals/from-invoices')>(
    '@/lib/bookkeeping/accruals/from-invoices',
  )
  return {
    ACCRUAL_RELEASE_FAILED_WARNING: actual.ACCRUAL_RELEASE_FAILED_WARNING,
    createSchedulesForSupplierInvoice: (...args: unknown[]) => mockCreateSchedules(...args),
  }
})

const mockCancelOrphan = vi.fn()
vi.mock('@/lib/bookkeeping/cancel-orphaned-entry', () => ({
  cancelOrphanedPaymentEntry: (...args: unknown[]) => mockCancelOrphan(...args),
}))

const mockAnchorDocument = vi.fn()
vi.mock('@/lib/core/documents/supplier-invoice-underlag', () => ({
  anchorSupplierInvoiceDocument: (...args: unknown[]) => mockAnchorDocument(...args),
}))

const mockFindStandingRegistration = vi.fn()
vi.mock('@/lib/supplier-invoices/standing-registration', () => ({
  findStandingRegistration: (...args: unknown[]) => mockFindStandingRegistration(...args),
}))

import { POST } from '../route'

const mockUser = { id: 'user-1', email: 'test@test.se' }

function bookRequest() {
  return POST(
    createMockRequest('/api/supplier-invoices/si-1/book', { method: 'POST' }),
    createMockRouteParams({ id: 'si-1' }),
  )
}

function makeUnbookedInvoice(overrides: Record<string, unknown> = {}) {
  return {
    ...makeSupplierInvoice({ id: 'si-1' }),
    registration_journal_entry_id: null,
    is_credit_note: false,
    // One row: the registration is built from the rows (SI_BOOK_NO_ROWS without).
    items: [{ id: 'item-1', description: 'Konsulttjänst', account_number: '6550', line_total: 8000, vat_rate: 0.25, vat_amount: 2000 }],
    supplier: { id: 'supplier-1', name: 'Leverantören AB', supplier_type: 'company' },
    ...overrides,
  }
}

describe('POST /api/supplier-invoices/[id]/book', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: mockUser, supabase: mockSupabase, error: null })
    mockCreateSchedules.mockResolvedValue({ created: 0, failed: 0 })
    mockFindStandingRegistration.mockResolvedValue(null)
  })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const { status } = await parseJsonResponse(await bookRequest())
    expect(status).toBe(401)
  })

  it('returns 404 when the invoice does not exist', async () => {
    // .maybeSingle(): no row is no data and no error.
    enqueue({ data: null, error: null })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await bookRequest())
    expect(status).toBe(404)
    expect(body.error.code).toBe('SI_NOT_FOUND')
  })

  it('rejects an already booked invoice', async () => {
    enqueue({ data: makeUnbookedInvoice({ registration_journal_entry_id: 'je-existing' }), error: null })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await bookRequest())
    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_BOOK_ALREADY_BOOKED')
    expect(mockCreateRegistrationEntry).not.toHaveBeenCalled()
  })

  it('rejects paid invoices (payment flow already booked them)', async () => {
    enqueue({ data: makeUnbookedInvoice({ status: 'paid' }), error: null })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await bookRequest())
    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_BOOK_INVALID_STATUS')
  })

  it('hands the invoice back to a registration that still stands instead of booking it again', async () => {
    enqueue({ data: makeUnbookedInvoice(), error: null })
    mockFindStandingRegistration.mockResolvedValue({ id: 'je-standing' })
    // The pointer goes back to the standing verifikat.
    enqueue({ data: null, error: null })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await bookRequest())
    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_BOOK_ALREADY_BOOKED')
    expect(mockFindStandingRegistration).toHaveBeenCalledWith(mockSupabase, 'company-1', 'si-1')
    expect(findCalls('supplier_invoices', 'update')).toEqual([[{ registration_journal_entry_id: 'je-standing' }]])
    expect(findCalls('supplier_invoices', 'is')).toEqual([['registration_journal_entry_id', null]])
    expect(mockCreateRegistrationEntry).not.toHaveBeenCalled()
  })

  it('fails closed when the standing registration cannot be looked up', async () => {
    enqueue({ data: makeUnbookedInvoice(), error: null })
    mockFindStandingRegistration.mockRejectedValue(new Error('boom'))

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await bookRequest())
    expect(status).toBe(500)
    expect(body.error.code).toBe('SI_BOOK_FAILED')
    expect(mockCreateRegistrationEntry).not.toHaveBeenCalled()
  })

  it('fails closed when company settings cannot be read', async () => {
    enqueue({ data: makeUnbookedInvoice(), error: null })
    enqueue({ data: null, error: { message: 'boom' } })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await bookRequest())
    expect(status).toBe(500)
    expect(body.error.code).toBe('SI_BOOK_FAILED')
    expect(mockCreateRegistrationEntry).not.toHaveBeenCalled()
  })

  it('rejects booking under the cash method', async () => {
    enqueue({ data: makeUnbookedInvoice(), error: null })
    enqueue({ data: { accounting_method: 'cash' }, error: null })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await bookRequest())
    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_BOOK_CASH_METHOD')
    expect(mockCreateRegistrationEntry).not.toHaveBeenCalled()
  })

  it('refuses an invoice without rows with 409 SI_BOOK_NO_ROWS before generating the entry', async () => {
    enqueue({ data: makeUnbookedInvoice({ items: [] }), error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })

    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(await bookRequest())
    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_BOOK_NO_ROWS')
    expect(body.error.message).toContain('saknar rader')
    expect(mockCreateRegistrationEntry).not.toHaveBeenCalled()
    expect(findCalls('supplier_invoices', 'update')).toEqual([])
  })

  it('refuses a locked period with PERIOD_LOCKED before generating the entry', async () => {
    enqueue({ data: makeUnbookedInvoice(), error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    enqueue({ data: { bookkeeping_locked_through: null }, error: null })
    enqueue({ data: { id: 'fp-1', is_closed: false, locked_at: '2026-02-01T00:00:00Z' }, error: null })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await bookRequest())
    expect(status).toBe(400)
    expect(body.error.code).toBe('PERIOD_LOCKED')
    expect(mockCreateRegistrationEntry).not.toHaveBeenCalled()
  })

  it('returns 400 when no fiscal period covers the invoice date', async () => {
    enqueue({ data: makeUnbookedInvoice(), error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    // Period-lock pre-check (company lock date, covering period): nothing locked.
    enqueue({ data: null, error: null })
    enqueue({ data: null, error: null })
    mockCreateRegistrationEntry.mockResolvedValue(null)

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await bookRequest())
    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_BOOK_NO_FISCAL_PERIOD')
  })

  it('cancels the entry and returns 409 when another request booked first', async () => {
    enqueue({ data: makeUnbookedInvoice(), error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    // Period-lock pre-check (company lock date, covering period): nothing locked.
    enqueue({ data: null, error: null })
    enqueue({ data: null, error: null })
    mockCreateRegistrationEntry.mockResolvedValue({ id: 'je-1' })
    // CAS-guarded link matches no row: someone else already claimed it.
    enqueue({ data: null, error: { message: 'no rows' } })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await bookRequest())
    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_BOOK_CONFLICT')
    expect(mockCancelOrphan).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'user-1',
      'je-1',
      expect.any(String),
    )
    expect(mockAnchorDocument).not.toHaveBeenCalled()
  })

  it.each([
    ['a stated delivery', '2026-01-20', 'eq'],
    ['no delivery stated', null, 'is'],
  ])('takes the invoice only on the dates the verifikat was built from: %s', async (_label, delivery_date, held) => {
    const invoice = makeUnbookedInvoice({ delivery_date }) as { invoice_date?: string }
    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: null, error: null })
    mockCreateRegistrationEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { ...invoice, registration_journal_entry_id: 'je-1' }, error: null })
    expect((await bookRequest()).status).toBe(200)
    expect(findCalls('supplier_invoices', 'eq')).toContainEqual(['invoice_date', invoice.invoice_date])
    expect(findCalls('supplier_invoices', held)).toContainEqual(['delivery_date', delivery_date])
  })

  it('cancels the entry and returns 409 SI_SUPPLIER_CHANGED when the invoice moved to another supplier while it was booked', async () => {
    enqueue({ data: makeUnbookedInvoice(), error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    // Period-lock pre-check (company lock date, covering period): nothing locked.
    enqueue({ data: null, error: null })
    enqueue({ data: null, error: null })
    mockCreateRegistrationEntry.mockResolvedValue({ id: 'je-1' })
    // The link holds the supplier the verifikat names: Byt leverantör moved the invoice in between.
    enqueue({ data: null, error: { code: 'PGRST116', message: 'no rows' } })
    enqueue({ data: { supplier_id: 'supplier-2' }, error: null })

    const { status, body } = await parseJsonResponse<{ error: { code: string; details: Record<string, unknown> } }>(await bookRequest())
    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_SUPPLIER_CHANGED')
    expect(body.error.details).toMatchObject({ supplier_id: 'supplier-2', planned_supplier_id: 'supplier-1' })
    expect(mockCancelOrphan).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'user-1',
      'je-1',
      'Bokföringen av leverantörsfakturan avbröts: fakturan bytte leverantör medan den bokfördes.',
    )
    expect(mockAnchorDocument).not.toHaveBeenCalled()
  })

  it('books the registration entry and links it', async () => {
    const invoice = makeUnbookedInvoice()
    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    // Period-lock pre-check (company lock date, covering period): nothing locked.
    enqueue({ data: null, error: null })
    enqueue({ data: null, error: null })
    mockCreateRegistrationEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { ...invoice, registration_journal_entry_id: 'je-1' }, error: null })

    const { status, body } = await parseJsonResponse<{
      data: { registration_journal_entry_id: string }
      journal_entry_id: string
    }>(await bookRequest())

    expect(status).toBe(200)
    expect(body.journal_entry_id).toBe('je-1')
    expect(body.data.registration_journal_entry_id).toBe('je-1')
    expect(mockCreateRegistrationEntry).toHaveBeenCalled()
    // No accrual items on the fixture, so no schedule creation.
    expect(mockCreateSchedules).not.toHaveBeenCalled()
    // The invoice's retained source document is anchored to the fresh
    // registration verifikat (no-op inside the helper when there is none).
    expect(mockAnchorDocument).toHaveBeenCalledWith(mockSupabase, 'company-1', 'si-1')
  })

  it('creates accrual schedules and surfaces failures as warnings', async () => {
    const invoice = makeUnbookedInvoice({
      items: [
        {
          id: 'item-1',
          description: 'Hyra Q3',
          accrual_period_start: '2026-07-01',
          accrual_period_end: '2026-09-30',
        },
      ],
    })
    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    // Period-lock pre-check (company lock date, covering period): nothing locked.
    enqueue({ data: null, error: null })
    enqueue({ data: null, error: null })
    mockCreateRegistrationEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { ...invoice, registration_journal_entry_id: 'je-1' }, error: null })
    mockCreateSchedules.mockResolvedValue({ created: 0, failed: 1 })

    const { status, body } = await parseJsonResponse<{
      warnings?: Array<{ code: string }>
    }>(await bookRequest())

    expect(status).toBe(200)
    expect(mockCreateSchedules).toHaveBeenCalled()
    expect(body.warnings?.[0]?.code).toBe('ACCRUAL_SCHEDULE_FAILED')
  })

  // Upplupen kostnad (29xx): the months post right after the registration.
  const accruedInvoice = () =>
    makeUnbookedInvoice({
      invoice_date: '2026-10-05',
      items: [
        {
          id: 'item-1',
          description: 'El juli-september',
          account_number: '5020',
          accrual_period_start: '2026-07-01',
          accrual_period_end: '2026-09-30',
          accrual_balance_account: '2990',
        },
      ],
    })

  it('warns when an upplupen kostnad month could not post after the booking', async () => {
    const invoice = accruedInvoice()
    enqueue({ data: invoice, error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: null, error: null })
    mockCreateRegistrationEntry.mockResolvedValue({ id: 'je-1' })
    enqueue({ data: { ...invoice, registration_journal_entry_id: 'je-1' }, error: null })
    mockCreateSchedules.mockResolvedValue({ created: 1, failed: 0, releasesFailed: 1 })

    const { status, body } = await parseJsonResponse<{
      warnings?: Array<{ code: string }>
    }>(await bookRequest())

    expect(status).toBe(200)
    expect(body.warnings).toEqual([
      expect.objectContaining({ code: 'ACCRUAL_RELEASE_FAILED', message_en: expect.stringContaining('could not be booked') }),
    ])
  })

  it('answers a locked upplupen kostnad month with SI_ACCRUED_COST_PERIOD_LOCKED and books nothing', async () => {
    const { AccruedCostPeriodLockedError } = await import('@/lib/bookkeeping/errors')
    enqueue({ data: accruedInvoice(), error: null })
    enqueue({ data: { accounting_method: 'accrual' }, error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: null, error: null })
    // The registration builder refuses before it posts (every door).
    mockCreateRegistrationEntry.mockRejectedValue(
      new AccruedCostPeriodLockedError([{ date: '2026-08-31', reason: 'period_locked_at_set' }]),
    )

    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: { blocked?: Array<{ date: string }> } }
    }>(await bookRequest())

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_ACCRUED_COST_PERIOD_LOCKED')
    expect(body.error.details?.blocked?.[0]?.date).toBe('2026-08-31')
    expect(mockCreateSchedules).not.toHaveBeenCalled()
  })
})
