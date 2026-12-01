import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  parseJsonResponse,
  createMockRequest,
  createMockRouteParams,
  createQueuedMockSupabase,
} from '@/tests/helpers'
import { getErrorMessage } from '@/lib/errors/get-error-message'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const SUP_1 = '76905851-aef5-5322-b2a3-61d490564d4e'

const { supabase: mockSupabase, enqueue, reset, findCall } = createQueuedMockSupabase()
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

import { DELETE, GET, PUT } from '../route'

const SUPPLIER = {
  id: SUP_1,
  company_id: 'company-1',
  name: 'Beispiel GmbH',
  default_currency: 'EUR',
}

describe('GET /api/suppliers/[id]', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
  })

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })

    const request = new Request(`http://localhost/api/suppliers/${SUP_1}`)
    const response = await GET(request, createMockRouteParams({ id: SUP_1 }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(401)
  })

  it('returns 404 when the supplier does not exist', async () => {
    enqueue({ data: null, error: { message: 'not found' } })

    const request = new Request(`http://localhost/api/suppliers/${SUP_1}`)
    const response = await GET(request, createMockRouteParams({ id: SUP_1 }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(404)
    expect(body.error.code).toBe('SUPPLIER_NOT_FOUND')
  })

  it('groups stats per invoice currency instead of summing across currencies', async () => {
    enqueue({ data: SUPPLIER, error: null })
    enqueue({
      data: [
        // Amounts are invoice-currency: a EUR + SEK mix must never collapse
        // into one number.
        { status: 'partially_paid', total: 1000, remaining_amount: 600, paid_amount: 400, currency: 'EUR' },
        { status: 'paid', total: 500, remaining_amount: 0, paid_amount: 500, currency: 'EUR' },
        { status: 'approved', total: 2000, remaining_amount: 2000, paid_amount: 0, currency: 'SEK' },
        // Paid invoices contribute to total_paid but not outstanding.
        { status: 'credited', total: 300, remaining_amount: 300, paid_amount: 0, currency: 'SEK' },
      ],
      error: null,
    })

    const request = new Request(`http://localhost/api/suppliers/${SUP_1}`)
    const response = await GET(request, createMockRouteParams({ id: SUP_1 }))
    const { status, body } = await parseJsonResponse<{
      data: { stats: { invoice_count: number; by_currency: unknown[] } }
    }>(response)

    expect(status).toBe(200)
    expect(body.data.stats.invoice_count).toBe(4)
    expect(body.data.stats.by_currency).toEqual([
      { currency: 'EUR', total_outstanding: 600, total_paid: 900 },
      { currency: 'SEK', total_outstanding: 2000, total_paid: 0 },
    ])
  })

  // The stat said more than the leverantörsreskontra: a reversed or disputed
  // invoice keeps a remainder that no ledger reads as open.
  it('counts as outstanding what the ledger reads as open, the four statuses', async () => {
    enqueue({ data: SUPPLIER, error: null })
    enqueue({
      data: [
        { status: 'registered', total: 100, remaining_amount: 100, paid_amount: 0, currency: 'SEK' },
        { status: 'overdue', total: 100, remaining_amount: 100, paid_amount: 0, currency: 'SEK' },
        { status: 'reversed', total: 100, remaining_amount: 100, paid_amount: 0, currency: 'SEK' },
        { status: 'disputed', total: 100, remaining_amount: 100, paid_amount: 0, currency: 'SEK' },
      ],
      error: null,
    })

    const request = new Request(`http://localhost/api/suppliers/${SUP_1}`)
    const response = await GET(request, createMockRouteParams({ id: SUP_1 }))
    const { body } = await parseJsonResponse<{
      data: { stats: { by_currency: { currency: string; total_outstanding: number }[] } }
    }>(response)

    expect(body.data.stats.by_currency).toEqual([{ currency: 'SEK', total_outstanding: 200, total_paid: 0 }])
  })

  it('defaults a missing invoice currency to SEK', async () => {
    enqueue({ data: SUPPLIER, error: null })
    enqueue({
      data: [{ status: 'registered', total: 100, remaining_amount: 100.005, paid_amount: 0, currency: null }],
      error: null,
    })

    const request = new Request(`http://localhost/api/suppliers/${SUP_1}`)
    const response = await GET(request, createMockRouteParams({ id: SUP_1 }))
    const { body } = await parseJsonResponse<{
      data: { stats: { by_currency: { currency: string; total_outstanding: number }[] } }
    }>(response)

    // Also pins the öre rounding (roundOre from lib/money).
    expect(body.data.stats.by_currency).toEqual([
      { currency: 'SEK', total_outstanding: 100.01, total_paid: 0 },
    ])
  })
})

describe('PUT /api/suppliers/[id]', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }
  const SUPPLIER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const STORED = {
    id: SUPPLIER_ID,
    name: 'Elnät AB',
    supplier_type: 'swedish_business',
    city: null,
    clearing_number: null,
    account_number: null,
    archived_at: null,
  }
  const put = (body: unknown) =>
    PUT(
      createMockRequest(`/api/suppliers/${SUPPLIER_ID}`, { method: 'PUT', body }),
      createMockRouteParams({ id: SUPPLIER_ID }),
    )

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
  })

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    const { status } = await parseJsonResponse(await put({ city: 'Lund' }))
    expect(status).toBe(401)
  })

  it('returns 400 for an invalid email', async () => {
    const { status } = await parseJsonResponse(await put({ email: 'not-an-email' }))
    expect(status).toBe(400)
  })

  it('returns 404 when the supplier does not exist', async () => {
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await put({ city: 'Lund' }))
    expect(status).toBe(404)
    expect(body.error.code).toBe('SUPPLIER_NOT_FOUND')
  })

  it('saves through the shared service, clearing and account number included', async () => {
    enqueue({ data: STORED })
    enqueue({ data: { ...STORED, city: 'Lund', clearing_number: '8327', account_number: '1234567' } })

    const { status, body } = await parseJsonResponse<{ data: { city: string } }>(
      await put({ name: 'Elnät AB', city: 'Lund', clearing_number: '8327', account_number: '1234567' }),
    )

    expect(status).toBe(200)
    expect(body.data.city).toBe('Lund')
    expect(findCall('suppliers', 'update')).toEqual([
      { name: 'Elnät AB', city: 'Lund', clearing_number: '8327', account_number: '1234567' },
    ])
  })

  it('refuses to rename an archived supplier', async () => {
    enqueue({ data: { ...STORED, archived_at: '2026-05-01T00:00:00Z' } })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await put({ name: 'Nytt namn AB' }))
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(findCall('suppliers', 'update')).toBeUndefined()
  })
})

// A supplier that supplier invoices still point at is never deleted:
// supplier_invoices.supplier_id is ON DELETE RESTRICT, and an invoice keeps no
// copy of the seller's name or address. That is a refusal, not a failure: it
// was answered 500 with "Leverantören kunde inte tas bort.", which said
// neither why nor that retrying would not help.
describe('DELETE /api/suppliers/[id]', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }
  const del = () =>
    DELETE(
      createMockRequest(`/api/suppliers/${SUP_1}`, { method: 'DELETE' }),
      createMockRouteParams({ id: SUP_1 }),
    )
  type ErrorBody = { error: { code: string; message: string; details?: { invoice_count?: number } } }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
  })

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    const { status } = await parseJsonResponse(await del())
    expect(status).toBe(401)
  })

  it('refuses a supplier with a supplier invoice with a 409 that says why, and deletes nothing', async () => {
    enqueue({ data: null, count: 1 })

    const { status, body } = await parseJsonResponse<ErrorBody>(await del())

    expect(status).toBe(409)
    expect(body.error.code).toBe('SUPPLIER_DELETE_HAS_INVOICES')
    expect(body.error.details?.invoice_count).toBe(1)
    // What the supplier page's toast shows (getErrorMessage on the body).
    expect(getErrorMessage(body, { context: 'supplier' })).toBe(
      'Leverantören kan inte tas bort eftersom den har leverantörsfakturor. Fakturorna behöver leverantörens namn och adress.',
    )
    expect(findCall('suppliers', 'delete')).toBeUndefined()
  })

  it('answers the same refusal when the database refuses the delete (an invoice registered in between)', async () => {
    enqueue({ data: null, count: 0 })
    enqueue({
      data: null,
      count: null,
      error: {
        code: '23503',
        message:
          'update or delete on table "suppliers" violates foreign key constraint "supplier_invoices_supplier_id_fkey" on table "supplier_invoices"',
      },
    })

    const { status, body } = await parseJsonResponse<ErrorBody>(await del())

    expect(status).toBe(409)
    expect(body.error.code).toBe('SUPPLIER_DELETE_HAS_INVOICES')
  })

  it('returns 404 when no supplier was deleted', async () => {
    enqueue({ data: null, count: 0 })
    enqueue({ data: null, count: 0 })

    const { status, body } = await parseJsonResponse<ErrorBody>(await del())

    expect(status).toBe(404)
    expect(body.error.code).toBe('SUPPLIER_NOT_FOUND')
  })

  it('keeps an unexpected database error a 500', async () => {
    enqueue({ data: null, count: 0 })
    enqueue({ data: null, count: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })

    const { status, body } = await parseJsonResponse<ErrorBody>(await del())

    expect(status).toBe(500)
    expect(body.error.code).toBe('SUPPLIER_DELETE_FAILED')
  })

  it('deletes a supplier no supplier invoice points at', async () => {
    enqueue({ data: null, count: 0 })
    enqueue({ data: null, count: 1 })

    const { status, body } = await parseJsonResponse<{ success: boolean }>(await del())

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(findCall('suppliers', 'delete')).toBeDefined()
  })
})
