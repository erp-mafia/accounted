import { afterEach, describe, expect, it, vi } from 'vitest'
import { approveInvoice, fetchDecisionFacts } from '../attest-doors'

const answers = (...list: Array<{ status?: number; body?: unknown }>) => {
  const fetch = vi.fn(async (..._args: unknown[]) => {
    const { status = 200, body = {} } = list.shift() ?? {}
    return new Response(JSON.stringify(body), { status })
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}
afterEach(() => vi.unstubAllGlobals())

describe('approveInvoice', () => {
  it('attests only, where the yes books nothing', async () => {
    const fetch = answers({ body: { data: { attest: { approved: true, remaining: [] } } } })
    expect(await approveInvoice('a', false)).toEqual({ ok: true, waitsFor: 0, warnings: undefined })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/supplier-invoices/a/approve'])
  })

  it('books first, and says how many more the invoice waits for', async () => {
    const fetch = answers({}, { body: { data: { attest: { approved: false, remaining: ['b'] } } } })
    expect(await approveInvoice('a', true)).toMatchObject({ ok: true, waitsFor: 1 })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/supplier-invoices/a/book', '/api/supplier-invoices/a/approve'])
  })

  it('goes on when it was booked meanwhile', async () => {
    answers({ status: 409, body: { error: { code: 'SI_BOOK_ALREADY_BOOKED' } } }, {})
    expect(await approveInvoice('a', true)).toMatchObject({ ok: true })
  })

  it('never attests what could not be booked', async () => {
    const fetch = answers({ status: 409, body: { error: { code: 'PERIOD_LOCKED' } } })
    expect(await approveInvoice('a', true)).toMatchObject({ ok: false, booked: false, refusal: { status: 409 } })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('says when it was booked but not attested', async () => {
    answers({}, { status: 403, body: { error: { code: 'ATTEST_NOT_ALLOWED' } } })
    expect(await approveInvoice('a', true)).toMatchObject({ ok: false, booked: true, refusal: { status: 403 } })
  })
})

describe('fetchDecisionFacts', () => {
  it('reads a hundred at a time, and throws on a failed read', async () => {
    const ids = Array.from({ length: 101 }, (_, at) => `i${at}`)
    const fetch = answers({ body: { data: { i0: { invoice_id: 'i0' } } } }, { body: { data: { i100: { invoice_id: 'i100' } } } })
    expect([...(await fetchDecisionFacts(ids)).keys()]).toEqual(['i0', 'i100'])
    expect(fetch).toHaveBeenCalledTimes(2)
    answers({ status: 500 })
    await expect(fetchDecisionFacts(['a'])).rejects.toThrow()
  })
})
