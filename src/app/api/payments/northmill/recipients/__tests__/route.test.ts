import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
const { auth, write } = vi.hoisted(() => ({ auth: vi.fn(), write: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: auth }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: write }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: async () => 'company-1' }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => ({}) }))
vi.mock('@/lib/bank-browser/client', () => ({ bankBrowserOriginAllowed: (r: Request) => r.headers.get('origin') === 'https://app.test' }))
import { GET, POST } from '../route'
import { DELETE } from '../[id]/route'
const id = '11111111-1111-4111-8111-111111111111'
const params = (key = id) => ({ params: Promise.resolve({ id: key }) }) as never
const body = { name: ' Anna ', clearing: '9751', account: '123 4567' }
const request = (method: string, data?: unknown, origin = 'https://app.test') => new Request('https://app.test/api/payments/northmill/recipients', {
  method, headers: { origin, 'content-type': 'application/json' }, ...(data ? { body: JSON.stringify(data) } : {}) })
const db = createQueuedMockSupabase()
beforeEach(() => {
  vi.clearAllMocks(); db.reset()
  auth.mockResolvedValue({ user: { id: 'user-1' }, supabase: db.supabase }); write.mockResolvedValue({ ok: true })
})
describe('saved transfer recipients', () => {
  it('requires authentication and write permission', async () => {
    for (const call of [() => GET(request('GET'), params()), () => POST(request('POST', body), params()), () => DELETE(request('DELETE'), params())]) {
      auth.mockResolvedValueOnce({ error: Response.json({}, { status: 401 }) })
      expect((await call()).status).toBe(401)
      write.mockResolvedValueOnce({ ok: false, response: Response.json({}, { status: 403 }) })
      expect((await call()).status).toBe(403)
    }
  })
  it('refuses a foreign origin, extra fields and an account that cannot be paid', async () => {
    expect((await POST(request('POST', body, 'https://evil.test'), params())).status).toBe(403)
    expect((await DELETE(request('DELETE', undefined, 'https://evil.test'), params())).status).toBe(403)
    for (const bad of [{ ...body, company_id: id }, { ...body, name: ' ' }, { ...body, clearing: '12' }, { ...body, account: '1' }])
      expect((await POST(request('POST', bad), params())).status).toBe(400)
    expect(db.calls).toEqual([])
  })
  it('saves a normalized account for the active company', async () => {
    db.enqueueMany([{ data: [] }, { data: { id } }])
    expect((await POST(request('POST', body), params())).status).toBe(201)
    expect(db.findCall('transfer_recipients', 'insert')![0]).toEqual({ company_id: 'company-1', name: 'Anna', clearing_number: '9751', account_number: '1234567', created_by: 'user-1' })
  })
  it('renames an account that is already saved', async () => {
    db.enqueue({ data: [{ id }] })
    expect((await POST(request('POST', body), params())).status).toBe(200)
    expect(db.findCall('transfer_recipients', 'insert')).toBeUndefined()
  })
  it('removes only a recipient of the active company', async () => {
    db.enqueue({ data: [{ id }] })
    expect((await DELETE(request('DELETE'), params())).status).toBe(200)
    expect(db.findCalls('transfer_recipients', 'eq')).toContainEqual(['company_id', 'company-1'])
    db.enqueue({ data: [] })
    expect((await DELETE(request('DELETE'), params())).status).toBe(404)
    expect((await DELETE(request('DELETE'), params('wrong'))).status).toBe(404)
  })
})
