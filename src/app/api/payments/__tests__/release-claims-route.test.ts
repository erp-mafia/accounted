import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase: mockSupabase, reset } = createQueuedMockSupabase()

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
  createServiceClient: () => mockSupabase,
}))
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
const mocks = vi.hoisted(() => ({ release: vi.fn(), isAdmin: vi.fn() }))
vi.mock('@/lib/auth/require-write', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/require-write')>()),
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
  isCompanyAdmin: (...a: unknown[]) => mocks.isAdmin(...a),
}))
vi.mock('@/lib/expenses/bank-payment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/expenses/bank-payment')>()),
  releaseExpensePayoutClaims: (...a: unknown[]) => mocks.release(...a),
}))

import { POST } from '../orders/[id]/release-claims/route'

const ORDER = '44444444-4444-4444-8444-444444444444'
const params = (id: string) => ({ params: Promise.resolve({ id }) })
const post = (id: string) => createMockRequest(`/api/payments/orders/${id}/release-claims`, { method: 'POST' })

type ErrorBody = { error: { code: string; message: string } }

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'test@test.se' } } })
  mocks.isAdmin.mockResolvedValue(true)
})

describe('POST /api/payments/orders/:id/release-claims', () => {
  it('answers 401 without a session', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    expect((await POST(post(ORDER), params(ORDER))).status).toBe(401)
    expect(mocks.release).not.toHaveBeenCalled()
  })

  it('answers 403 for a member who is no owner or admin', async () => {
    mocks.isAdmin.mockResolvedValue(false)
    expect((await POST(post(ORDER), params(ORDER))).status).toBe(403)
    expect(mocks.release).not.toHaveBeenCalled()
  })

  it('answers 404 for an id that names no payment, and for one the company does not have', async () => {
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(post('not-a-uuid'), params('not-a-uuid')))
    expect(status).toBe(404)
    expect(body.error.code).toBe('PAYMENT_ORDER_NOT_FOUND')
    expect(mocks.release).not.toHaveBeenCalled()

    mocks.release.mockResolvedValue({ ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' })
    expect((await POST(post(ORDER), params(ORDER))).status).toBe(404)
  })

  it('refuses a payment the bank has not paid with a conflict that says to cancel it', async () => {
    mocks.release.mockResolvedValue({ ok: false, code: 'EXPENSE_BANK_PAYMENT_RELEASE_NOT_EXECUTED', details: { status: 'approved' } })
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(post(ORDER), params(ORDER)))
    expect(status).toBe(409)
    expect(body.error.code).toBe('EXPENSE_BANK_PAYMENT_RELEASE_NOT_EXECUTED')
    expect(body.error.message).toContain('Avbryt betalningen')
  })

  it('releases the claims as the person and answers which', async () => {
    const data = { payment_order_id: ORDER, claim_ids: ['c-a', 'c-b'] }
    mocks.release.mockResolvedValue({ ok: true, data })
    const { status, body } = await parseJsonResponse<{ data: typeof data }>(await POST(post(ORDER), params(ORDER)))
    expect(status).toBe(200)
    expect(body.data).toEqual(data)
    expect(mocks.release).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }), { orderId: ORDER })
  })
})
