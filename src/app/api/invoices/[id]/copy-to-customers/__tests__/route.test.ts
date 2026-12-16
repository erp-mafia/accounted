import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createMockRequest, createMockRouteParams, parseJsonResponse, createQueuedMockSupabase } from '@/tests/helpers'

const { supabase: mockSupabase, reset } = createQueuedMockSupabase()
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

const mockCopy = vi.fn()
vi.mock('@/lib/invoices/copy-to-customers', () => ({
  copyInvoiceToCustomers: (...args: unknown[]) => mockCopy(...args),
}))

import { POST } from '../route'

const mockUser = { id: 'user-1', email: 'test@test.se' }
const SOURCE_ID = '5e1f2a3b-0000-4000-8000-000000000001'
const CUSTOMER_A = '5e1f2a3b-0000-4000-8000-00000000000a'
const CUSTOMER_B = '5e1f2a3b-0000-4000-8000-00000000000b'

function post(body: unknown, id = SOURCE_ID) {
  return POST(
    createMockRequest(`/api/invoices/${id}/copy-to-customers`, { method: 'POST', body }),
    createMockRouteParams({ id }),
  )
}

describe('POST /api/invoices/[id]/copy-to-customers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
  })

  it('returns 401 without a session', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    const response = await post({ customer_ids: [CUSTOMER_A] })
    expect(response.status).toBe(401)
    expect(mockCopy).not.toHaveBeenCalled()
  })

  it.each([
    ['no customers', { customer_ids: [] }],
    ['a customer id that is not a uuid', { customer_ids: ['kund-1'] }],
    ['more customers than one call takes', { customer_ids: Array.from({ length: 51 }, () => CUSTOMER_A) }],
    ['no body field', {}],
  ])('returns 400 on %s', async (_label, body) => {
    const response = await post(body)
    expect(response.status).toBe(400)
    expect(mockCopy).not.toHaveBeenCalled()
  })

  it('returns 404 for an id that is not a uuid', async () => {
    const response = await post({ customer_ids: [CUSTOMER_A] }, 'F-1042')
    expect(response.status).toBe(404)
    expect(mockCopy).not.toHaveBeenCalled()
  })

  it('returns 404 when the invoice is not in the company', async () => {
    mockCopy.mockResolvedValue({ ok: false, code: 'INVOICE_NOT_FOUND' })
    const response = await post({ customer_ids: [CUSTOMER_A] })
    expect(response.status).toBe(404)
  })

  it('returns 409 when the source is no longer a draft', async () => {
    mockCopy.mockResolvedValue({ ok: false, code: 'INVOICE_COPY_TO_CUSTOMERS_NOT_A_DRAFT', details: { status: 'sent' } })
    const { status, body } = await parseJsonResponse(await post({ customer_ids: [CUSTOMER_A] }))
    expect(status).toBe(409)
    expect(JSON.stringify(body)).toContain('INVOICE_COPY_TO_CUSTOMERS_NOT_A_DRAFT')
  })

  it('creates the drafts for the active company and the signed-in user', async () => {
    const created = [{ invoice_id: 'draft-a', customer_id: CUSTOMER_A, customer_name: 'Member A', total: 400 }]
    const failed = [
      {
        customer_id: CUSTOMER_B,
        customer_name: 'Member B',
        code: 'INVOICE_CREATE_VAT_RULE_VIOLATION',
        message: 'Momssatsen är inte tillåten.',
        message_en: 'The VAT rate is not allowed.',
      },
    ]
    mockCopy.mockResolvedValue({ ok: true, created, failed })
    const { status, body } = await parseJsonResponse<{ data: { created: unknown[]; failed: unknown[] } }>(
      await post({ customer_ids: [CUSTOMER_A, CUSTOMER_B] }),
    )
    expect(status).toBe(201)
    expect(body.data).toEqual({ created, failed })
    expect(mockCopy).toHaveBeenCalledWith(
      mockSupabase,
      expect.objectContaining({
        companyId: 'company-1',
        userId: 'user-1',
        invoiceId: SOURCE_ID,
        customerIds: [CUSTOMER_A, CUSTOMER_B],
      }),
    )
  })

  it('answers 200 with the reasons when no customer got a draft', async () => {
    const failed = [{ customer_id: CUSTOMER_A, customer_name: 'Member A', code: 'INVOICE_CUSTOMER_NOT_FOUND', message: 'x', message_en: 'x' }]
    mockCopy.mockResolvedValue({ ok: true, created: [], failed })
    const { status, body } = await parseJsonResponse<{ data: { created: unknown[]; failed: unknown[] } }>(
      await post({ customer_ids: [CUSTOMER_A] }),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual({ created: [], failed })
  })
})
