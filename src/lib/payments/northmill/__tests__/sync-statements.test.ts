import { beforeEach, describe, expect, it, vi } from 'vitest'
const { sync, balance, list } = vi.hoisted(() => ({ sync: vi.fn(), balance: vi.fn(), list: vi.fn() }))
vi.mock('@/lib/bank-browser/fetch-accounts', () => ({ listFetchAccounts: list, storeFetchedBalance: balance }))
vi.mock('@/lib/bank-browser/sync-statement', () => ({ syncFetchedStatement: sync }))
import { importNorthmillStatements } from '../sync-statements'
const a = '11111111-1111-4111-8111-111111111111', b = '22222222-2222-4222-8222-222222222222', other = '33333333-3333-4333-8333-333333333333'
const ctx = { supabase: {}, companyId: 'company-1', user: { id: 'user-1' }, log: { warn: vi.fn() } } as never
const file = Buffer.from('Kontonummer,1').toString('base64')
beforeEach(() => {
  vi.resetAllMocks()
  list.mockResolvedValue({ accounts: [{ id: a, name: 'Konto', number: '1234567' }, { id: b, name: 'Spar', number: '998877' }] })
  sync.mockResolvedValue({ ok: true, data: { imported: 2, duplicates: 1, unread: 1 } })
})
describe('Northmill statements of a payment sync', () => {
  it('imports each account and stores its balance', async () => {
    expect(await importNorthmillStatements(ctx, { statements: [{ cashAccountId: a, file, balance: 5.5 }, { cashAccountId: b, file, balance: null }] })).toEqual({ imported: 4, unread: 2, failed: [] })
    expect(sync.mock.calls.map(call => call[1].cashAccountId)).toEqual([a, b])
    expect(Buffer.from(sync.mock.calls[0][1].file).toString()).toBe('Kontonummer,1')
    expect(balance.mock.calls.map(call => call.slice(1))).toEqual([['northmill', '5.5', '1234567']])
  })
  it('names the accounts that failed and goes on, and leaves unknown accounts alone', async () => {
    sync.mockResolvedValueOnce({ ok: false, code: 'BANK_FILE_ACCOUNT_MISMATCH' })
    expect(await importNorthmillStatements(ctx, { statements: [{ cashAccountId: a, file, balance: 5 }, { cashAccountId: b, error: 'SAVINGS_ROWS_UNSUPPORTED' }, { cashAccountId: other, file, balance: 1 }] })).toEqual({ imported: 0, unread: 0, failed: ['Konto', 'Spar'] })
    sync.mockRejectedValueOnce(new Error('down'))
    expect((await importNorthmillStatements(ctx, { statements: [{ cashAccountId: a, file, balance: 5 }, { cashAccountId: b, file, balance: 1 }] }))).toEqual({ imported: 2, unread: 1, failed: ['Konto'] })
    expect((await importNorthmillStatements(ctx, {})).failed).toEqual(['Northmill'])
  })
})
