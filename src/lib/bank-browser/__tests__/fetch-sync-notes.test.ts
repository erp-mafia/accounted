import { beforeEach, describe, expect, it, vi } from 'vitest'
const { sync, browser, notes } = vi.hoisted(() => ({ sync: vi.fn(), browser: vi.fn(), notes: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/bank-browser/sync-statement', () => ({ syncFetchedStatement: sync }))
vi.mock('@/lib/bank-browser/avanza-notes', () => ({ attachAvanzaNotes: notes }))
vi.mock('@/lib/bank-browser/client', () => ({ bankBrowserConfigured: () => true, bankBrowserOriginAllowed: () => true, bankBrowserRequest: browser }))
vi.mock('@/lib/bank-browser/fetch-accounts', () => ({ chooseFetchAccount: vi.fn(), listFetchAccounts: vi.fn(), storeFetchedBalance: vi.fn() }))
vi.mock('@/lib/api/with-route-context', () => ({
  withRouteContext: (_op: string, handler: (r: Request, c: unknown, p: unknown) => Promise<Response>) =>
    (request: Request, params: unknown) => handler(request, { supabase: {}, companyId: 'c', user: { id: 'u' }, log: { warn: vi.fn(), info: vi.fn() }, requestId: 'r', role: 'owner' }, params),
}))
import { fetchResourceRoutes } from '../routes'

const session = '11111111-1111-4111-8111-111111111111'
const account = '22222222-2222-4222-8222-222222222222'
const post = (bank: string) => fetchResourceRoutes(bank).POST(
  new Request('https://x.test/api', { method: 'POST', body: JSON.stringify({ cash_account_id: account }) }),
  { params: Promise.resolve({ id: session, resource: 'sync' }) } as never)

beforeEach(() => {
  vi.resetAllMocks()
  sync.mockResolvedValue({ ok: true, data: { imported: 3 } })
  notes.mockResolvedValue(2)
  browser.mockImplementation(async (_c: string, _u: string, path: string) =>
    path.endsWith('/documents') ? Response.json({ documents: [] }) : path.endsWith('/file') ? new Response('Datum;Konto\n') : Response.json({ ok: true }))
})

describe('a fetch-bank sync with the bank\'s own documents', () => {
  it('attaches Avanza\'s notor to the depå rows after the statement, then closes the login', async () => {
    const answer = await post('avanza')
    expect(await answer.json()).toEqual({ data: { imported: 3, notes: 2 } })
    expect(notes).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'c', userId: 'u' }), account, { documents: [] })
    expect(sync.mock.invocationCallOrder[0]).toBeLessThan(notes.mock.invocationCallOrder[0])
    const paths = browser.mock.calls.map((c) => `${c[3] ?? 'GET'} ${c[2]}`)
    expect(paths.at(-1)).toBe(`DELETE /sessions/${session}`)
    expect(paths).toContain(`GET /sessions/${session}/documents`)
  })

  it('asks no other bank for documents', async () => {
    expect(await (await post('northmill')).json()).toEqual({ data: { imported: 3 } })
    expect(notes).not.toHaveBeenCalled()
    expect(browser.mock.calls.some((c) => String(c[2]).endsWith('/documents'))).toBe(false)
  })
})
