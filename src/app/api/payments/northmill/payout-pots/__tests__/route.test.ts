import { beforeEach, describe, expect, it, vi } from 'vitest'
const { auth, write, pots } = vi.hoisted(() => ({ auth: vi.fn(), write: vi.fn(), pots: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: auth }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: write }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: async () => 'company-1' }))
vi.mock('@/lib/payments/northmill/payout-pots', () => ({ payoutPots: pots }))
import { GET } from '../route'
const supabase = {}
const call = () => GET(new Request('https://app.test/api/payments/northmill/payout-pots'), { params: Promise.resolve({}) } as never)
beforeEach(() => {
  vi.clearAllMocks()
  auth.mockResolvedValue({ user: { id: 'user-1' }, supabase }); write.mockResolvedValue({ ok: true }); pots.mockResolvedValue([])
})
describe('payout pots route', () => {
  it('requires authentication and write permission', async () => {
    auth.mockResolvedValueOnce({ error: Response.json({}, { status: 401 }) })
    expect((await call()).status).toBe(401)
    write.mockResolvedValueOnce({ ok: false, response: Response.json({}, { status: 403 }) })
    expect((await call()).status).toBe(403)
    expect(pots).not.toHaveBeenCalled()
  })
  it('reads the pots of the active company, uncached', async () => {
    const response = await call()
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(pots.mock.calls[0]!.slice(0, 2)).toEqual([supabase, 'company-1'])
  })
})
