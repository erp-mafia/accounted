import { afterEach, describe, expect, it, vi } from 'vitest'
import { ACTIVE_COMPANY_HEADER } from '@/lib/company/tab-guard'
import { fetchListedBalances } from '../fetch-listed-balances'

afterEach(() => vi.unstubAllGlobals())
describe('listed balances bind the response to this tab company', () => {
  it('rejects another company before consuming its account data', async () => {
    const json = vi.fn()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, headers: new Headers({ [ACTIVE_COMPANY_HEADER]: 'company-b' }), json }))
    await expect(fetchListedBalances(['/balances', 'company-a'])).rejects.toThrow('different active company')
    expect(json).not.toHaveBeenCalled()
  })
  it('rejects responses with no company identity', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}')))
    await expect(fetchListedBalances(['/balances', 'company-a'])).rejects.toThrow('different active company')
  })
  it('keeps the identified company balance and its timestamp together', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: { accounts: [{ account_key: 'bank:a', balance: 150, balance_at: '2026-12-20T10:00:00Z', booked_balance: 100 }] } }, { headers: { [ACTIVE_COMPANY_HEADER]: 'company-a' } })))
    expect((await fetchListedBalances(['/balances', 'company-a'])).get('bank:a')).toMatchObject({ balance: 150, balanceAt: '2026-12-20T10:00:00Z', booked: 100 })
  })
})
