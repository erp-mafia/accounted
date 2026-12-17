import { beforeEach, describe, expect, it, vi } from 'vitest'
const { auth, write, review, rpc } = vi.hoisted(() => ({ auth: vi.fn(), write: vi.fn(), review: vi.fn(), rpc: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: auth }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: write }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: async () => 'company-1' }))
vi.mock('@/lib/bank-browser/client', () => ({ bankBrowserOriginAllowed: (r: Request) => r.headers.get('origin') === 'https://accounted-dev.example.test' }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => ({ rpc }) }))
vi.mock('@/lib/payments/northmill/settlement', () => ({ northmillSettlementPairs: review }))
import { GET, POST } from '../route'
const id = '11111111-1111-4111-8111-111111111111', debit = '22222222-2222-4222-8222-222222222222', credit = '33333333-3333-4333-8333-333333333333'
const origin = 'https://accounted-dev.example.test', digest = 'a'.repeat(64)
const params = { params: Promise.resolve({ id }) }
const body = { debit_id: debit, credit_id: credit, review_digest: digest }
const request = (method = 'GET', payload: unknown = body, requestOrigin = origin) => new Request(`${origin}/api/payments/northmill/transfers/${id}/settlement`, {
  method, headers: { Origin: requestOrigin, 'Content-Type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify(payload) } : {}),
})
beforeEach(() => {
  vi.clearAllMocks(); auth.mockResolvedValue({ user: { id: 'writer' }, supabase: {} }); write.mockResolvedValue({ ok: true })
  review.mockResolvedValue({ pairs: [{ debit: { id: debit }, credit: { id: credit }, digest }] }); rpc.mockResolvedValue({ data: { ok: true }, error: null })
})
describe('reviewed two-leg settlement', () => {
  it('requires authentication and write membership', async () => {
    for (const route of [GET, POST]) {
      auth.mockResolvedValueOnce({ error: Response.json({}, { status: 401 }) })
      expect((await route(request('POST'), params)).status).toBe(401)
      write.mockResolvedValueOnce({ ok: false, response: Response.json({}, { status: 403 }) })
      expect((await route(request('POST'), params)).status).toBe(403)
    }
    expect(rpc).not.toHaveBeenCalled()
  })
  it('refuses foreign origins, invalid IDs, extra fields and changed reviews', async () => {
    expect((await POST(request('POST', body, 'https://evil.test'), params)).status).toBe(403)
    expect((await POST(request('POST', { ...body, amount: 10 }), params)).status).toBe(400)
    expect((await GET(request(), { params: Promise.resolve({ id: 'bad' }) })).status).toBe(404)
    expect((await POST(request('POST', { ...body, review_digest: 'b'.repeat(64) }), params)).status).toBe(409)
    expect(rpc).not.toHaveBeenCalled()
  })
  it('hides missing or other-company orders', async () => {
    review.mockResolvedValue(null)
    expect((await GET(request(), params)).status).toBe(404)
    expect((await POST(request('POST'), params)).status).toBe(404)
  })
  it('returns a review and confirms the same pair through the service-only database guard', async () => {
    expect((await GET(request(), params)).status).toBe(200)
    const result = await POST(request('POST'), params)
    expect(result.status).toBe(200)
    expect(result.headers.get('cache-control')).toBe('no-store')
    expect(rpc).toHaveBeenCalledWith('settle_northmill_transfer', { p_company_id: 'company-1', p_user_id: 'writer', p_order_id: id, p_debit_id: debit, p_credit_id: credit })
    rpc.mockResolvedValueOnce({ data: { ok: false, code: 'bank_legs_differ' }, error: null })
    expect((await POST(request('POST'), params)).status).toBe(409)
  })
})
