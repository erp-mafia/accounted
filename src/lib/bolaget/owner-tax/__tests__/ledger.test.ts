import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { accountRangeBalance, accountRangeMovement, loanAccountBalances } from '../ledger'
import { accountBalanceThrough } from '@/lib/bookkeeping/account-balance'
import { fetchEntryLines } from '@/lib/bookkeeping/entry-lines'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/bookkeeping/account-balance', () => ({ accountBalanceThrough: vi.fn() }))
vi.mock('@/lib/bookkeeping/entry-lines', () => ({ fetchEntryLines: vi.fn() }))

const read = accountBalanceThrough as ReturnType<typeof vi.fn>
const supabase = {} as SupabaseClient

describe('loanAccountBalances', () => {
  beforeEach(() => vi.clearAllMocks())

  it('reads each account once, on the day asked, through the balance reader every surface shares', async () => {
    // The reader floors at the ingående balans: 2893 after a year-end stands
    // at -50 000, not the -100 000 every posting adds up to.
    read.mockImplementation(async (_s, _c, account: string) => (account === '2893' ? -50000 : 12000))

    const balances = await loanAccountBalances(supabase, 'company-1', ['2893', '1685', '2893'], '2026-11-12')

    expect([...balances]).toEqual([['2893', -50000], ['1685', 12000]])
    expect(read.mock.calls).toEqual([
      [supabase, 'company-1', '2893', '2026-11-12'],
      [supabase, 'company-1', '1685', '2026-11-12'],
    ])
  })

  it('answers null for an account whose balance cannot be read, and keeps the others', async () => {
    read.mockImplementation(async (_s, _c, account: string) => {
      if (account === '2893') throw new Error('Kunde inte läsa ingående balans: statement timeout')
      return account === '1685' ? null : 0
    })

    const balances = await loanAccountBalances(supabase, 'company-1', ['2893', '1685', '2350'], '2026-11-12')

    expect([...balances]).toEqual([['2893', null], ['1685', null], ['2350', 0]])
  })

  it('reads nothing for no accounts', async () => {
    expect((await loanAccountBalances(supabase, 'company-1', [], '2026-11-12')).size).toBe(0)
    expect(read).not.toHaveBeenCalled()
  })
})

describe('the range reads behind the K10 löneunderlag warnings', () => {
  beforeEach(() => vi.clearAllMocks())

  it('sums what a period put on an account range, entries of the company in the period, posted and reversed', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue([{ debit_amount: '600000', credit_amount: 0 }, { debit_amount: 0, credit_amount: '25000.50' }] as never)
    expect(await accountRangeMovement(supabase, 'company-1', { first: '7000', last: '7299' }, { from: '2025-01-01', to: '2025-12-31' })).toBe(574_999.5)
    const options = vi.mocked(fetchEntryLines).mock.calls[0]![0]
    const calls: Array<[string, unknown[]]> = []
    const recorder: Record<string, (...a: unknown[]) => unknown> = new Proxy({}, { get: (_t, name: string) => (...a: unknown[]) => (calls.push([name, a]), recorder) })
    options.filterEntries(recorder)
    options.filterLines!(recorder)
    expect(calls).toEqual([
      ['eq', ['company_id', 'company-1']],
      ['in', ['status', ['posted', 'reversed']]],
      ['gte', ['entry_date', '2025-01-01']],
      ['lte', ['entry_date', '2025-12-31']],
      ['gte', ['account_number', '7000']],
      ['lte', ['account_number', '7299']],
    ])
  })

  it('answers null when the movement cannot be read', async () => {
    vi.mocked(fetchEntryLines).mockRejectedValue(new Error('timeout'))
    expect(await accountRangeMovement(supabase, 'company-1', { first: '7000', last: '7299' }, { from: '2025-01-01', to: '2025-12-31' })).toBeNull()
  })

  it('adds the balances of the chart\'s accounts in a range on a day; null when one cannot be read', async () => {
    const mock = createTableMockSupabase({ chart_of_accounts: { data: [{ account_number: '1311' }, { account_number: '1318' }] } })
    read.mockImplementation(async (_s, _c, account: string) => (account === '1311' ? 500_000 : -100_000))
    expect(await accountRangeBalance(mock.supabase as never, 'company-1', { first: '1310', last: '1318' }, '2025-12-31')).toBe(400_000)
    read.mockImplementation(async (_s, _c, account: string) => (account === '1311' ? null : 0))
    expect(await accountRangeBalance(mock.supabase as never, 'company-1', { first: '1310', last: '1318' }, '2025-12-31')).toBeNull()
    const empty = createTableMockSupabase({ chart_of_accounts: { data: [] } })
    expect(await accountRangeBalance(empty.supabase as never, 'company-1', { first: '1310', last: '1318' }, '2025-12-31')).toBe(0)
  })
})
