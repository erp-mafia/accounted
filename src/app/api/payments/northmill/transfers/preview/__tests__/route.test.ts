import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
const { supabase, enqueue } = createQueuedMockSupabase()
const auth = vi.fn(), write = vi.fn(), plan = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => auth(...args) }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: (...args: unknown[]) => write(...args) }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
vi.mock('@/lib/bank-browser/client', () => ({ bankBrowserOriginAllowed: (request: Request) => request.headers.get('origin') === 'https://accounted-dev.example.test' }))
vi.mock('@/lib/payments/northmill/transfer-plan', async () => ({
  ...await vi.importActual<typeof import('@/lib/payments/northmill/transfer-plan')>('@/lib/payments/northmill/transfer-plan'),
  planNorthmillTransfer: (...args: unknown[]) => plan(...args),
}))
import { POST } from '../route'
const origin = 'https://accounted-dev.example.test'
const input = { kind: 'internal', from_cash_account_id: '11111111-1111-4111-8111-111111111111',
  to_cash_account_id: '22222222-2222-4222-8222-222222222222', amount_ore: 100001, execution_date: '2030-01-15', message: 'Till eget konto' }
const request = (body: unknown = input, requestOrigin = origin) => new Request(`${origin}/api/payments/northmill/transfers/preview`, {
  method: 'POST', headers: { Origin: requestOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})
const params = { params: Promise.resolve({}) } as never
beforeEach(() => {
  vi.clearAllMocks(); vi.stubEnv('NEXT_PUBLIC_APP_URL', origin)
  auth.mockResolvedValue({ user: { id: 'user-1' }, supabase }); write.mockResolvedValue({ ok: true })
  plan.mockResolvedValue({ ok: true, plan: { digest: 'review', kind: 'internal' } })
})
describe('Northmill transfer preview route', () => {
  it('requires authentication and write permission', async () => {
    auth.mockResolvedValueOnce({ error: Response.json({ error: 'unauthorized' }, { status: 401 }) })
    expect((await POST(request(), params)).status).toBe(401)
    write.mockResolvedValueOnce({ ok: false, response: Response.json({ error: 'forbidden' }, { status: 403 }) })
    expect((await POST(request(), params)).status).toBe(403)
    expect(plan).not.toHaveBeenCalled()
  })
  it('validates Origin and the selected accounts before planning', async () => {
    expect((await POST(request(input, 'https://evil.test'), params)).status).toBe(403)
    expect((await POST(request({ ...input, from_cash_account_id: 'arbitrary' }), params)).status).toBe(400)
    expect((await POST(request({ ...input, amount_ore: 1.5 }), params)).status).toBe(400)
    expect(plan).not.toHaveBeenCalled()
  })
  it('previews in the active company without accepting a client company id', async () => {
    const response = await POST(request(), params)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ data: { digest: 'review', kind: 'internal' } })
    expect(plan).toHaveBeenCalledWith(supabase, 'company-1', input)
  })
  it('warns when earlier payments to the recipient went to another account', async () => {
    plan.mockResolvedValueOnce({ ok: true, plan: { digest: 'review', kind: 'external', recipient: { name: 'Anna', clearing: '9751', account: '7654321' } } })
    enqueue({ data: [{ payee_name: 'Anna', payee_clearing: '9751', payee_account: '1234567', transfer_snapshot: { kind: 'external' } }] })
    expect((await (await POST(request(), params)).json()).recipient_check).toEqual({ status: 'changed', previous: '9751-1234567' })
  })
  it('returns 404 for a foreign or missing account and a structured mapping refusal', async () => {
    plan.mockResolvedValueOnce({ ok: false, reason: 'account_not_found' })
    expect((await POST(request(), params)).status).toBe(404)
    plan.mockResolvedValueOnce({ ok: false, reason: 'mapping_required' })
    const response = await POST(request(), params)
    expect(response.status).toBe(400)
    expect((await response.json()).error).toMatchObject({ code: 'VALIDATION_ERROR', details: { reason: 'mapping_required' } })
  })
})
