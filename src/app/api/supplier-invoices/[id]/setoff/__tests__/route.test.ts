import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createMockRouteParams, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase: mockSupabase, reset } = createQueuedMockSupabase()
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve(mockSupabase) }))

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  book: vi.fn(),
  referencedNumber: vi.fn(async (..._args: unknown[]): Promise<string | null> => null),
}))
vi.mock('@/lib/invoices/supplier-credit-setoff/book', () => ({
  OFFERED_INVOICES_MAX: 3,
  readCreditSetoff: (...args: unknown[]) => mocks.read(...args),
  bookCreditSetoff: (...args: unknown[]) => mocks.book(...args),
}))
vi.mock('@/lib/supplier-invoices/credit-reference', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supplier-invoices/credit-reference')>()),
  readCreditReferencedNumber: (...args: unknown[]) => mocks.referencedNumber(...args),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: vi.fn().mockResolvedValue({ ok: true }) }))

import { GET, POST } from '../route'

const CREDIT = '550e8400-e29b-41d4-a716-446655440000'
const INVOICE = '550e8400-e29b-41d4-a716-446655440001'
const url = `/api/supplier-invoices/${CREDIT}/setoff`
const params = (id = CREDIT) => createMockRouteParams({ id })
const post = (body: unknown, id = CREDIT) => POST(createMockRequest(url, { method: 'POST', body }), params(id))
const allocations = [{ supplier_invoice_id: INVOICE, amount: 120.5 }]

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'test@test.se' } } })
})

describe('GET /api/supplier-invoices/[id]/setoff', () => {
  it('needs a session', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    expect((await GET(createMockRequest(url), params())).status).toBe(401)
  })

  it('answers what the credit can be set off against', async () => {
    mocks.read.mockResolvedValue({ ok: true, data: { credit: { supplier_invoice_id: CREDIT }, invoices: [] } })
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await GET(createMockRequest(url), params()))
    expect(status).toBe(200)
    expect(body.data).toEqual({ credit: { supplier_invoice_id: CREDIT }, invoices: [], referenced_invoice_id: null })
  })

  it('names the invoice the credit note refers to, among those it can be set off against', async () => {
    mocks.read.mockResolvedValue({
      ok: true,
      data: {
        credit: { supplier_invoice_id: CREDIT },
        invoices: [
          { supplier_invoice_id: 'inv-old', number: 'F-090' },
          { supplier_invoice_id: INVOICE, number: 'F-100' },
        ],
      },
    })
    mocks.referencedNumber.mockResolvedValueOnce('f-100')
    const { status, body } = await parseJsonResponse<{ data: { referenced_invoice_id: string | null } }>(await GET(createMockRequest(url), params()))
    expect(status).toBe(200)
    expect(body.data.referenced_invoice_id).toBe(INVOICE)
    expect(mocks.referencedNumber).toHaveBeenCalledWith(expect.anything(), 'company-1', CREDIT)
  })

  it('names none when the offered list is full: an invoice past it may carry the same number', async () => {
    mocks.read.mockResolvedValue({
      ok: true,
      data: {
        credit: { supplier_invoice_id: CREDIT },
        invoices: [
          { supplier_invoice_id: 'inv-1', number: 'F-090' },
          { supplier_invoice_id: 'inv-2', number: 'F-095' },
          { supplier_invoice_id: INVOICE, number: 'F-100' },
        ],
      },
    })
    mocks.referencedNumber.mockResolvedValue('F-100')
    const { status, body } = await parseJsonResponse<{ data: { referenced_invoice_id: string | null } }>(await GET(createMockRequest(url), params()))
    expect(status).toBe(200)
    expect(body.data.referenced_invoice_id).toBeNull()
    expect(mocks.referencedNumber).not.toHaveBeenCalled()
  })

  it('answers a failure, not "refers to nothing", when the reading cannot be read', async () => {
    mocks.read.mockResolvedValue({ ok: true, data: { credit: { supplier_invoice_id: CREDIT }, invoices: [] } })
    mocks.referencedNumber.mockRejectedValueOnce(new Error('down'))
    expect((await GET(createMockRequest(url), params())).status).toBe(500)
  })

  it('answers 404 for an id that is none and for an invoice that does not exist', async () => {
    expect((await GET(createMockRequest(url), params('x'))).status).toBe(404)
    expect(mocks.read).not.toHaveBeenCalled()
    mocks.read.mockResolvedValue({ ok: false, code: 'SETOFF_SUPPLIER_INVOICE_NOT_FOUND' })
    expect((await GET(createMockRequest(url), params())).status).toBe(404)
  })
})

describe('POST /api/supplier-invoices/[id]/setoff', () => {
  it('needs a session', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    expect((await post({ allocations })).status).toBe(401)
  })

  it.each([
    [{}],
    [{ allocations: [] }],
    [{ allocations: [{ supplier_invoice_id: 'x', amount: 1 }] }],
    [{ allocations: [{ supplier_invoice_id: INVOICE, amount: -1 }] }],
    [{ allocations, setoff_date: '1 juni' }],
  ])('refuses a body that is no set-off: %j', async (body) => {
    expect((await post(body)).status).toBe(400)
    expect(mocks.book).not.toHaveBeenCalled()
  })

  it('books it', async () => {
    mocks.book.mockResolvedValue({ ok: true, data: { journal_entry_id: 'je-1' } })
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await post({ allocations, setoff_date: '2026-06-01' }))
    expect(status).toBe(201)
    expect(body.data).toEqual({ journal_entry_id: 'je-1' })
    expect(mocks.book.mock.calls[0]![1]).toEqual({
      creditId: CREDIT,
      allocations: [{ supplierInvoiceId: INVOICE, amount: 120.5 }],
      setoffDate: '2026-06-01',
    })
  })

  it.each([
    ['SETOFF_SUPPLIER_INVOICE_NOT_FOUND', 404],
    ['SI_SETOFF_NOT_A_CREDIT', 422],
    ['SETOFF_AMOUNT_EXCEEDS_REMAINING', 422],
    ['SI_SETOFF_INVOICE_CHANGED', 409],
  ])('answers a refusal with its own code: %s', async (code, httpStatus) => {
    mocks.book.mockResolvedValue({ ok: false, code })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await post({ allocations }))
    expect(status).toBe(httpStatus)
    expect(body.error.code).toBe(code)
  })
})
