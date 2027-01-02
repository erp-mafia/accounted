import { describe, it, expect, vi, beforeEach } from 'vitest'

const sync = vi.fn()
vi.mock('@/lib/bank-browser/sync-statement', () => ({ syncFetchedStatement: (...a: unknown[]) => sync(...a) }))
vi.mock('@/lib/api/with-route-context', () => ({
  withRouteContext: (_op: string, handler: (r: Request, c: unknown, p: unknown) => Promise<Response>) =>
    (request: Request, params: unknown) => handler(request, { supabase: {}, companyId: 'c', user: { id: 'u' }, log: { warn: vi.fn() }, requestId: 'r', role: 'owner' }, params),
}))

import { POST } from '@/app/api/cash-accounts/[id]/sync-file/route'

const id = '11111111-1111-4111-8111-111111111111'
const params = { params: Promise.resolve({ id }) }

describe('POST /api/cash-accounts/[id]/sync-file', () => {
  beforeEach(() => sync.mockReset())
  it('syncs the chosen file into that account with the format recognised from the file', async () => {
    sync.mockResolvedValue({ ok: true, data: { imported: 2, duplicates: 1, unread: 0, already_imported: false } })
    const form = new FormData()
    form.append('file', new File(['Datum;Belopp\n'], 'seb.csv', { type: 'text/csv' }))
    const res = await POST(new Request('https://x.test/api', { method: 'POST', body: form }), params as never)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data: { imported: 2, duplicates: 1, unread: 0, already_imported: false } })
    expect(sync.mock.calls[0][1]).toMatchObject({ cashAccountId: id, filename: 'seb.csv' })
    expect(sync.mock.calls[0][1]).not.toHaveProperty('bank')
  })
  it('says when the file is no statement', async () => {
    sync.mockResolvedValue({ ok: false, code: 'BANK_FILE_UNREADABLE' })
    const form = new FormData()
    form.append('file', new File(['x'], 'x.csv'))
    const res = await POST(new Request('https://x.test/api', { method: 'POST', body: form }), params as never)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'BANK_FILE_UNREADABLE' })
  })
})
