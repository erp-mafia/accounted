import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
const { supabase } = createQueuedMockSupabase()
const auth = vi.fn(), write = vi.fn(), prepare = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => auth(...args) }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: (...args: unknown[]) => write(...args) }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
vi.mock('@/lib/bank-browser/client', () => ({ bankBrowserOriginAllowed: (request: Request) => request.headers.get('origin') === 'https://accounted-dev.example.test' }))
vi.mock('@/lib/payments/northmill/prepare-transfer', async () => ({
  ...await vi.importActual<typeof import('@/lib/payments/northmill/prepare-transfer')>('@/lib/payments/northmill/prepare-transfer'),
  prepareNorthmillTransfer: (...args: unknown[]) => prepare(...args),
}))
import { POST } from '../route'
const origin = 'https://accounted-dev.example.test'
const input = { kind: 'internal', from_cash_account_id: '11111111-1111-4111-8111-111111111111',
  to_cash_account_id: '22222222-2222-4222-8222-222222222222', amount_ore: 1000, execution_date: '2030-01-15', message: 'Transfer' }
const body = { input, review_digest: 'a'.repeat(64), idempotency_key: '33333333-3333-4333-8333-333333333333' }
const request = (payload: unknown = body, requestOrigin = origin) => new Request(`${origin}/api/payments/northmill/transfers/prepare`, {
  method: 'POST', headers: { Origin: requestOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
})
const params = { params: Promise.resolve({}) } as never
beforeEach(() => {
  vi.clearAllMocks(); vi.stubEnv('NEXT_PUBLIC_APP_URL', origin)
  auth.mockResolvedValue({ user: { id: 'user-1' }, supabase }); write.mockResolvedValue({ ok: true })
  prepare.mockResolvedValue({ ok: true, order: { id: 'order-1', status: 'draft', replayed: false } })
})
describe('Northmill transfer draft route', () => {
  it('requires authentication and write permission', async () => {
    auth.mockResolvedValueOnce({ error: Response.json({ error: 'unauthorized' }, { status: 401 }) })
    expect((await POST(request(), params)).status).toBe(401)
    write.mockResolvedValueOnce({ ok: false, response: Response.json({ error: 'forbidden' }, { status: 403 }) })
    expect((await POST(request(), params)).status).toBe(403)
    expect(prepare).not.toHaveBeenCalled()
  })
  it('rejects foreign origins, arbitrary snapshots and missing review digests before preparation', async () => {
    expect((await POST(request(body, 'https://evil.test'), params)).status).toBe(403)
    expect((await POST(request({ ...body, company_id: 'elsewhere' }), params)).status).toBe(400)
    expect((await POST(request({ ...body, review_digest: '' }), params)).status).toBe(400)
    expect(prepare).not.toHaveBeenCalled()
  })
  it('saves in the authenticated company and returns no-store for new and replayed orders', async () => {
    const response = await POST(request(), params)
    expect(response.status).toBe(201)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ data: { id: 'order-1', status: 'draft', replayed: false } })
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', userId: 'user-1', supabase }), body)
    prepare.mockResolvedValueOnce({ ok: true, order: { id: 'order-1', status: 'draft', replayed: true } })
    expect((await POST(request(), params)).status).toBe(200)
  })
  it('returns a missing-account 404 and conflicts for stale reviews and duplicate requests', async () => {
    prepare.mockResolvedValueOnce({ ok: false, reason: 'account_not_found' })
    expect((await POST(request(), params)).status).toBe(404)
    for (const reason of ['mapping_changed', 'already_in_payment', 'idempotency_mismatch']) {
      prepare.mockResolvedValueOnce({ ok: false, reason })
      const response = await POST(request(), params)
      expect(response.status).toBe(409)
      expect((await response.json()).error).toMatchObject({ code: 'VALIDATION_ERROR', details: { reason } })
    }
  })
})
