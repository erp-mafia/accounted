import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
  makeSupplierInvoice,
} from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset, findCall, findCalls } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
// Read in lib/payments/provider-handoffs.ts; no invoice here is with a payment provider unless a test says so.
const handoffs = vi.hoisted(() => ({
  loadOpenProviderHandoffs: vi.fn(async () => new Map<string, unknown>()),
  wasHandedToProvider: vi.fn(async () => false),
}))
vi.mock('@/lib/payments/provider-handoffs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/provider-handoffs')>()),
  ...handoffs,
}))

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

// Mocked so it consumes no slot in the queued Supabase mock: the read itself
// is pinned by lib/payments/orders/__tests__/signed-payment.test.ts.
const mockFindSignedBankPayment = vi.fn(async (..._args: unknown[]): Promise<unknown> => null)
vi.mock('@/lib/payments/orders/signed-payment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/orders/signed-payment')>()),
  findSignedBankPayment: (...args: unknown[]) => mockFindSignedBankPayment(...args),
}))

import { eventBus } from '@/lib/events'

import { POST } from '../route'

/**
 * "Inlagd i banken" (#2220): a mark, not a payment. The route writes one
 * nullable timestamp and nothing else; the trigger covered by
 * tests/pg/supplier-invoice-bank-entered.pg.test.ts clears it when a payment
 * lands.
 */
describe('POST /api/supplier-invoices/[id]/bank-entered', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    requireAuthMock.mockResolvedValue({ user: mockUser, supabase: mockSupabase, error: null })
  })

  function post(body: unknown) {
    return POST(
      createMockRequest('/api/supplier-invoices/si-1/bank-entered', {
        method: 'POST',
        body,
      }),
      createMockRouteParams({ id: 'si-1' }),
    )
  }

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const response = await post({ entered: true })
    expect(response.status).toBe(401)
    expect(mockSupabase.from).not.toHaveBeenCalled()
  })

  it('returns 400 when the body carries no boolean', async () => {
    const response = await post({ entered: 'yes' })
    expect(response.status).toBe(400)
    expect(mockSupabase.from).not.toHaveBeenCalled()
  })

  it('returns 404 when the invoice does not exist in the company', async () => {
    enqueue({ data: null })

    const response = await post({ entered: true })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(404)
    expect(body.error.code).toBe('SI_NOT_FOUND')
    // Company scoping on the read (defense in depth alongside RLS).
    expect(findCalls('supplier_invoices', 'eq')).toContainEqual(['company_id', 'company-1'])
    expect(findCall('supplier_invoices', 'update')).toBeUndefined()
  })

  it('marks an approved invoice and returns the timestamp', async () => {
    enqueue({ data: makeSupplierInvoice({ id: 'si-1', status: 'approved' }) })
    enqueue({ data: { id: 'si-1', bank_entered_at: '2026-09-06T10:00:00.000Z' } })

    const response = await post({ entered: true })
    const { status, body } = await parseJsonResponse<{
      data: { id: string; bank_entered_at: string | null }
    }>(response)

    expect(status).toBe(200)
    expect(body.data).toEqual({ id: 'si-1', bank_entered_at: '2026-09-06T10:00:00.000Z' })

    const payload = findCall('supplier_invoices', 'update')?.[0] as Record<string, unknown>
    // Only the mark is written: no status, amount or payment field moves.
    expect(Object.keys(payload)).toEqual(['bank_entered_at'])
    expect(payload.bank_entered_at).toEqual(expect.any(String))
    // Compare-and-set on the eligibility the read established.
    expect(findCall('supplier_invoices', 'in')).toEqual([
      'status',
      ['approved', 'overdue', 'partially_paid'],
    ])
    expect(findCalls('supplier_invoices', 'eq')).toContainEqual(['is_credit_note', false])
  })

  it('refuses the mark while a bank payment signed for the invoice is under way (crm#1243)', async () => {
    enqueue({ data: makeSupplierInvoice({ id: 'si-1', status: 'approved' }) })
    mockFindSignedBankPayment.mockResolvedValueOnce({
      id: 'order-1',
      status: 'accepted',
      requested_execution_date: '2026-10-30',
    })

    const response = await post({ entered: true })
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: Record<string, unknown> } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_BANK_PAYMENT_UNDER_WAY')
    expect(body.error.details).toMatchObject({ payment_order_id: 'order-1', requested_execution_date: '2026-10-30' })
    expect(mockFindSignedBankPayment).toHaveBeenCalledWith(mockSupabase, 'company-1', 'si-1')
    expect(findCall('supplier_invoices', 'update')).toBeUndefined()
  })

  it('refuses the mark on an invoice a payment provider holds to be paid there', async () => {
    enqueue({ data: makeSupplierInvoice({ id: 'si-1', status: 'approved' }) })
    handoffs.loadOpenProviderHandoffs.mockResolvedValueOnce(new Map([['si-1', { provider_name: 'Examplepay' }]]))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await post({ entered: true }))
    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_BANK_ENTERED_AT_PAYMENT_PROVIDER')
    expect(findCall('supplier_invoices', 'update')).toBeUndefined()
  })

  it('keeps the first timestamp when marking an already-marked invoice', async () => {
    enqueue({
      data: makeSupplierInvoice({
        id: 'si-1',
        status: 'overdue',
        bank_entered_at: '2026-09-01T08:00:00.000Z',
      }),
    })
    enqueue({ data: { id: 'si-1', bank_entered_at: '2026-09-01T08:00:00.000Z' } })

    const response = await post({ entered: true })
    expect(response.status).toBe(200)

    const payload = findCall('supplier_invoices', 'update')?.[0] as Record<string, unknown>
    expect(payload.bank_entered_at).toBe('2026-09-01T08:00:00.000Z')
  })

  it('clears the mark without any status guard', async () => {
    enqueue({
      data: makeSupplierInvoice({
        id: 'si-1',
        status: 'paid',
        bank_entered_at: '2026-09-01T08:00:00.000Z',
      }),
    })
    enqueue({ data: { id: 'si-1', bank_entered_at: null } })

    const response = await post({ entered: false })
    const { status, body } = await parseJsonResponse<{
      data: { id: string; bank_entered_at: string | null }
    }>(response)

    expect(status).toBe(200)
    expect(body.data.bank_entered_at).toBeNull()
    expect(findCall('supplier_invoices', 'update')?.[0]).toEqual({ bank_entered_at: null })
    expect(findCall('supplier_invoices', 'in')).toBeUndefined()
    // Taking a mark back never asks about bank payments.
    expect(mockFindSignedBankPayment).not.toHaveBeenCalled()
  })

  it('refuses a registered invoice still waiting for attest (faktureringsmetoden with the attest policy on)', async () => {
    enqueue({ data: makeSupplierInvoice({ id: 'si-1', status: 'registered' }) })
    enqueue({ data: { accounting_method: 'accrual' } })
    enqueue({ data: { enabled: true } })

    const response = await post({ entered: true })
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { currentStatus: string } }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_BANK_ENTERED_NOT_PAYABLE')
    expect(body.error.details.currentStatus).toBe('registered')
    expect(findCalls('company_settings', 'eq')).toContainEqual(['company_id', 'company-1'])
    expect(findCalls('company_attest_policies', 'eq')).toContainEqual(['company_id', 'company-1'])
    expect(findCall('supplier_invoices', 'update')).toBeUndefined()
  })

  // Without an attest policy on there is no attest step: a registered invoice
  // is payable as it stands, as under kontantmetoden.
  it('marks a registered invoice under faktureringsmetoden without an attest policy on', async () => {
    for (const policy of [null, { enabled: false }]) {
      reset()
      enqueue({ data: makeSupplierInvoice({ id: 'si-1', status: 'registered' }) })
      enqueue({ data: { accounting_method: 'accrual' } })
      enqueue({ data: policy })
      enqueue({ data: { id: 'si-1', bank_entered_at: '2026-10-20T10:00:00.000Z' } })

      const response = await post({ entered: true })
      expect(response.status, JSON.stringify(policy)).toBe(200)
      expect(findCall('supplier_invoices', 'in')).toEqual([
        'status',
        ['registered', 'approved', 'overdue', 'partially_paid'],
      ])
    }
  })

  it('fails closed when the attest policy cannot be read', async () => {
    enqueue({ data: makeSupplierInvoice({ id: 'si-1', status: 'registered' }) })
    enqueue({ data: { accounting_method: 'accrual' } })
    enqueue({ data: null, error: { code: '42501', message: 'permission denied' } })

    const response = await post({ entered: true })
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(findCall('supplier_invoices', 'update')).toBeUndefined()
  })

  // crm#1141: kontantmetoden has no attest step, so a registered invoice is
  // payable as it stands and the mark right before Markera betald applies.
  it('marks a registered invoice under kontantmetoden, with registered in the compare-and-set', async () => {
    enqueue({ data: makeSupplierInvoice({ id: 'si-1', status: 'registered' }) })
    enqueue({ data: { accounting_method: 'cash' } })
    enqueue({ data: { enabled: true } })
    enqueue({ data: { id: 'si-1', bank_entered_at: '2026-10-20T10:00:00.000Z' } })

    const response = await post({ entered: true })
    const { status, body } = await parseJsonResponse<{
      data: { id: string; bank_entered_at: string | null }
    }>(response)

    expect(status).toBe(200)
    expect(body.data).toEqual({ id: 'si-1', bank_entered_at: '2026-10-20T10:00:00.000Z' })
    expect(Object.keys(findCall('supplier_invoices', 'update')?.[0] as object)).toEqual(['bank_entered_at'])
    expect(findCall('supplier_invoices', 'in')).toEqual([
      'status',
      ['registered', 'approved', 'overdue', 'partially_paid'],
    ])
  })

  it('reads the accounting method and the attest policy only when the status depends on them', async () => {
    enqueue({ data: makeSupplierInvoice({ id: 'si-1', status: 'overdue' }) })
    enqueue({ data: { id: 'si-1', bank_entered_at: '2026-10-20T10:00:00.000Z' } })

    expect((await post({ entered: true })).status).toBe(200)
    expect(findCall('company_settings', 'select')).toBeUndefined()
    expect(findCall('company_attest_policies', 'select')).toBeUndefined()
  })

  it('fails closed when the accounting method cannot be read', async () => {
    enqueue({ data: makeSupplierInvoice({ id: 'si-1', status: 'registered' }) })
    enqueue({ data: null, error: { code: '42501', message: 'permission denied' } })

    const response = await post({ entered: true })
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(findCall('supplier_invoices', 'update')).toBeUndefined()
  })

  it.each([
    ['paid', false],
    ['credited', false],
    ['approved', true],
  ])('refuses to mark a %s invoice (credit note: %s)', async (invoiceStatus, isCreditNote) => {
    enqueue({
      data: makeSupplierInvoice({
        id: 'si-1',
        status: invoiceStatus as 'registered',
        is_credit_note: isCreditNote,
      }),
    })

    const response = await post({ entered: true })
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { currentStatus: string } }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_BANK_ENTERED_NOT_PAYABLE')
    expect(body.error.details.currentStatus).toBe(invoiceStatus)
    expect(findCall('supplier_invoices', 'update')).toBeUndefined()
  })

  it('refuses when the compare-and-set matches no row (payment landed meanwhile)', async () => {
    enqueue({ data: makeSupplierInvoice({ id: 'si-1', status: 'approved' }) })
    enqueue({ data: null })

    const response = await post({ entered: true })
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { reason: string } }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_BANK_ENTERED_NOT_PAYABLE')
    expect(body.error.details.reason).toBe('race')
  })

  it('surfaces a database error from the update', async () => {
    enqueue({ data: makeSupplierInvoice({ id: 'si-1', status: 'approved' }) })
    enqueue({ data: null, error: { code: '42501', message: 'permission denied' } })

    const response = await post({ entered: true })
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(response.status).not.toBe(200)
  })
})
