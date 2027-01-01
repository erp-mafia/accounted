import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createMockRequest, parseJsonResponse, createMockRouteParams, createQueuedMockSupabase } from '@/tests/helpers'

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
const withdrawSupplierInvoiceAttest = vi.fn()
vi.mock('@/lib/supplier-invoices/attest-take-back', () => ({
  withdrawSupplierInvoiceAttest: (...args: unknown[]) => withdrawSupplierInvoiceAttest(...args),
}))

import { POST } from '../route'

const ID = '11111111-1111-4111-8111-111111111111'

describe('POST /api/supplier-invoices/[id]/unapprove', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'a@b.se' } } })
  })

  const post = (id = ID) => POST(createMockRequest(`/api/supplier-invoices/${id}/unapprove`, { method: 'POST' }), createMockRouteParams({ id }))

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    expect((await post()).status).toBe(401)
    expect(withdrawSupplierInvoiceAttest).not.toHaveBeenCalled()
  })

  it('returns 404 for an id that is no uuid, without asking the service', async () => {
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await post('new'))
    expect([status, body.error.code]).toEqual([404, 'SI_NOT_FOUND'])
    expect(withdrawSupplierInvoiceAttest).not.toHaveBeenCalled()
  })

  it('answers what the service refuses: 404 for an unknown invoice, 409 ATTEST_WITHDRAW_PAID', async () => {
    withdrawSupplierInvoiceAttest.mockResolvedValue({ ok: false, code: 'SI_NOT_FOUND' })
    expect((await post()).status).toBe(404)
    withdrawSupplierInvoiceAttest.mockResolvedValue({ ok: false, code: 'ATTEST_WITHDRAW_PAID' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await post())
    expect([status, body.error.code]).toEqual([409, 'ATTEST_WITHDRAW_PAID'])
  })

  it("takes back the signed-in user's own yes", async () => {
    withdrawSupplierInvoiceAttest.mockResolvedValue({ ok: true, data: { supplier_invoice_id: ID, attestation_id: 'att-1', status: 'registered' } })
    const { status, body } = await parseJsonResponse(await post())
    expect(status).toBe(200)
    expect(body).toEqual({ data: { supplier_invoice_id: ID, attestation_id: 'att-1', status: 'registered' } })
    expect(withdrawSupplierInvoiceAttest).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1', companyId: 'company-1' }), { invoiceId: ID })
  })
})
