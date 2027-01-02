import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const { supabase } = createQueuedMockSupabase()
const auth = vi.fn(), write = vi.fn(), browser = vi.fn(), organization = vi.fn(), choose = vi.fn(), list = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => auth(...args) }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: (...args: unknown[]) => write(...args) }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
vi.mock('@/lib/bank-browser/start-checks', () => ({ bankSessionOrganizationNumber: (...args: unknown[]) => organization(...args) }))
vi.mock('@/lib/bank-browser/fetch-accounts', () => ({ chooseFetchAccount: (...args: unknown[]) => choose(...args), listFetchAccounts: (...args: unknown[]) => list(...args) }))
vi.mock('@/lib/bank-browser/client', () => ({ bankBrowserConfigured: () => true,
  bankBrowserOriginAllowed: (request: Request) => request.headers.get('origin') === 'https://accounted-dev.example.test',
  bankBrowserRequest: (...args: unknown[]) => browser(...args),
}))
import { GET, POST } from '../route'
import { GET as status } from '../[id]/route'

const accountId = '11111111-1111-4111-8111-111111111111'
const origin = 'https://accounted-dev.example.test'
const request = (body?: unknown, requestOrigin = origin) => new Request(`${origin}/api/import/northmill-payment-inspection`, {
  method: 'POST', headers: { Origin: requestOrigin, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
const params = { params: Promise.resolve({}) } as never
beforeEach(() => {
  vi.clearAllMocks(); vi.stubEnv('NEXT_PUBLIC_APP_URL', origin)
  auth.mockResolvedValue({ user: { id: 'user-1' }, supabase }); write.mockResolvedValue({ ok: true })
  organization.mockResolvedValue('5566778899')
  choose.mockResolvedValue({ account: { id: accountId, number: '12345678', savings: false } })
  list.mockResolvedValue({ accounts: [{ id: accountId, name: 'Northmill', number: '12345678', savings: false }] })
  browser.mockResolvedValue(Response.json({ id: accountId }, { status: 201 }))
})

describe('read-only Northmill payment inspection', () => {
  it('requires authentication and write permission', async () => {
    auth.mockResolvedValueOnce({ error: Response.json({ error: 'unauthorized' }, { status: 401 }) })
    expect((await GET(request(), params)).status).toBe(401)
    write.mockResolvedValueOnce({ ok: false, response: Response.json({ error: 'forbidden' }, { status: 403 }) })
    expect((await POST(request(), params)).status).toBe(403)
    expect(browser).not.toHaveBeenCalled()
  })
  it('rejects foreign origins, arbitrary input and account discovery', async () => {
    expect((await POST(request({}, 'https://evil.test'), params)).status).toBe(403)
    for (const body of [{ accountNumber: 'arbitrary' }, { discover: true }, { cash_account_id: 'bad' }]) {
      expect((await POST(request(body), params)).status).toBe(400)
    }
    expect(browser).not.toHaveBeenCalled()
  })
  it('binds the login to the server-resolved company and account', async () => {
    expect((await POST(request({ cash_account_id: accountId }), params)).status).toBe(201)
    expect(choose).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1' }), 'northmill', accountId)
    expect(browser).toHaveBeenCalledWith('company-1', 'user-1', '/sessions', 'POST', {
      bank: 'northmill-payment-inspection', organizationNumber: '5566778899', accountNumber: '12345678',
    })
  })
  it('refuses missing, foreign, savings and unnumbered accounts', async () => {
    for (const value of [{ error: 'ACCOUNT_NOT_FOUND' }, { account: null }, { account: { number: '', savings: false } }, { account: { number: '12345678', savings: true } }]) {
      choose.mockResolvedValueOnce(value)
      expect((await POST(request(), params)).status).toBe(400)
    }
    expect(browser).not.toHaveBeenCalled()
  })
  it('does not expose savings accounts or their bank details in availability', async () => {
    list.mockResolvedValueOnce({ accounts: [{ id: accountId, name: 'Northmill', number: '12345678', savings: false }, { id: 'savings', name: 'Savings', number: '1234', savings: true }] })
    expect(await (await GET(request(), params)).json()).toEqual({ enabled: true, accounts: [{ id: accountId, name: 'Northmill' }] })
  })
  it('refuses malformed session ids before reaching the worker', async () => {
    expect((await status(request(), { params: Promise.resolve({ id: '../other' }) } as never)).status).toBe(400)
    expect(browser).not.toHaveBeenCalled()
  })
})
