import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
const { supabase } = createQueuedMockSupabase()
const auth = vi.fn(), write = vi.fn(), rpc = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => auth(...args) }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: (...args: unknown[]) => write(...args) }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => ({ rpc }) }))
import { POST } from '../route'
const id = '11111111-1111-4111-8111-111111111111'
const request = (body: unknown = { order_ids: [id] }) => new Request('https://app.test/api/payments/orders/archive', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
})
const params = { params: Promise.resolve({}) } as never
beforeEach(() => {
  vi.clearAllMocks()
  auth.mockResolvedValue({ user: { id: 'user-1' }, supabase }); write.mockResolvedValue({ ok: true })
  rpc.mockResolvedValue({ data: { ok: true, archived: [id] }, error: null })
})
describe('archive cancelled payment orders', () => {
  it('requires authentication and write permission', async () => {
    auth.mockResolvedValueOnce({ error: Response.json({}, { status: 401 }) })
    expect((await POST(request(), params)).status).toBe(401)
    write.mockResolvedValueOnce({ ok: false, response: Response.json({}, { status: 403 }) })
    expect((await POST(request(), params)).status).toBe(403)
    expect(rpc).not.toHaveBeenCalled()
  })
  it('refuses malformed or empty selections', async () => {
    for (const body of [{ order_ids: [] }, { order_ids: ['wrong'] }, { order_ids: [id], company_id: id }]) {
      expect((await POST(request(body), params)).status).toBe(400)
    }
    expect(rpc).not.toHaveBeenCalled()
  })
  it('uses the active company and authenticated actor', async () => {
    const response = await POST(request(), params)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ data: { archived: [id] } })
    expect(rpc).toHaveBeenCalledWith('archive_cancelled_payment_orders', { p_company_id: 'company-1', p_user_id: 'user-1', p_order_ids: [id] })
  })
  it.each([['not_found',404],['wrong_status',409],['forbidden',403]])('maps %s refusals', async (code, status) => {
    rpc.mockResolvedValueOnce({ data: { ok: false, code }, error: null })
    expect((await POST(request(), params)).status).toBe(status)
  })
})
