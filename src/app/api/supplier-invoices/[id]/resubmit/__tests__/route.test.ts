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
const sendForAttestAgain = vi.fn()
vi.mock('@/lib/supplier-invoices/attest-take-back', () => ({
  sendForAttestAgain: (...args: unknown[]) => sendForAttestAgain(...args),
}))

import { POST } from '../route'

const ID = '11111111-1111-4111-8111-111111111111'

describe('POST /api/supplier-invoices/[id]/resubmit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'a@b.se' } } })
  })

  const post = (id = ID) => POST(createMockRequest(`/api/supplier-invoices/${id}/resubmit`, { method: 'POST' }), createMockRouteParams({ id }))

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    expect((await post()).status).toBe(401)
    expect(sendForAttestAgain).not.toHaveBeenCalled()
  })

  it('returns 404 for an id that is no uuid, without asking the service', async () => {
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await post('new'))
    expect([status, body.error.code]).toEqual([404, 'SI_NOT_FOUND'])
    expect(sendForAttestAgain).not.toHaveBeenCalled()
  })

  it('answers what the service refuses: 404 for an unknown invoice, 409 ATTEST_NOT_REJECTED', async () => {
    sendForAttestAgain.mockResolvedValue({ ok: false, code: 'SI_NOT_FOUND' })
    expect((await post()).status).toBe(404)
    sendForAttestAgain.mockResolvedValue({ ok: false, code: 'ATTEST_NOT_REJECTED' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await post())
    expect([status, body.error.code]).toEqual([409, 'ATTEST_NOT_REJECTED'])
  })

  it("sends it for attest again as the signed-in user", async () => {
    sendForAttestAgain.mockResolvedValue({ ok: true, data: { supplier_invoice_id: ID } })
    const { status, body } = await parseJsonResponse(await post())
    expect(status).toBe(200)
    expect(body).toEqual({ data: { supplier_invoice_id: ID } })
    expect(sendForAttestAgain).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1', companyId: 'company-1' }), { invoiceId: ID })
  })
})
