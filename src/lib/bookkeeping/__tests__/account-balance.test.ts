import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { accountBalanceThrough, balanceSheetBalanceAt } from '../account-balance'

/**
 * The balance read once the company's ledger summaries are built: the
 * readiness answer, then the account's sums per day (ledger-balance.ts).
 */
function enqueueDays(
  enqueue: (r: { data?: unknown; error?: unknown }) => void,
  rows: Array<{ debit: number; credit: number }>,
) {
  enqueue({ data: true })
  enqueue({
    data: rows.map((r, i) => ({ fiscal_period_id: 'fp-1', entry_date: `2026-02-${10 + i}`, slot: 0, ...r })),
  })
}

describe('accountBalanceThrough', () => {
  beforeEach(() => vi.clearAllMocks())

  it('counts from the latest ingående balans on, so the years it restates count once', async () => {
    // 2893 after one year-end: the loan of 2025 (credit 50 000) and the IB of
    // 2026 that restates it. Every posting sums to -100 000; the balance is
    // -50 000, read from the IB date on.
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { floor_date: '2026-01-01', amount: '-50000.00', entry_ids: ['ib-2026'] } })
    enqueueDays(enqueue, [{ debit: 0, credit: 50000 }])

    const balance = await accountBalanceThrough(supabase as never, 'company-1', '2893', '2026-11-12')

    expect(balance).toBe(-50000)
    expect(supabase.rpc).toHaveBeenCalledWith('account_ib_floor', {
      p_company_id: 'company-1',
      p_account_number: '2893',
      p_through: '2026-11-12',
    })
    expect(findCalls('ledger_account_days', 'gte')).toContainEqual(['entry_date', '2026-01-01'])
    expect(findCalls('ledger_account_days', 'lte')).toContainEqual(['entry_date', '2026-11-12'])
  })

  it('sums all history through the day for an account that never had an ingående balans', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null })
    enqueueDays(enqueue, [
      { debit: 0, credit: 50000 },
      { debit: 12000, credit: 0 },
    ])

    expect(await accountBalanceThrough(supabase as never, 'company-1', '2893', '2026-11-12')).toBe(-38000)
    expect(findCalls('ledger_account_days', 'gte')).toEqual([])
    expect(findCalls('ledger_account_days', 'lte')).toContainEqual(['entry_date', '2026-11-12'])
  })

  it('answers null, never 0, when the day sums cannot be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    enqueue({ data: true })
    enqueue({ error: { message: 'connection reset' } })
    expect(await accountBalanceThrough(supabase as never, 'company-1', '2893', '2026-11-12')).toBeNull()
  })

  it('throws when the ingående balans cannot be read: without the floor there is no balance to state', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ error: { message: 'statement timeout' } })
    await expect(accountBalanceThrough(supabase as never, 'company-1', '2893', '2026-11-12')).rejects.toThrow(
      /statement timeout/,
    )
  })
})

describe('balanceSheetBalanceAt', () => {
  beforeEach(() => vi.clearAllMocks())

  it('reads the balance sheet\'s own figure for the account on the day', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: '-1250.50' })
    expect(await balanceSheetBalanceAt(supabase as never, 'company-1', '1630', '2026-11-12')).toBe(-1250.5)
    expect(supabase.rpc).toHaveBeenCalledWith('account_balance_sheet_balance', {
      p_company_id: 'company-1',
      p_account_number: '1630',
      p_through: '2026-11-12',
    })
  })

  it('throws, never 0, when it cannot be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ error: { message: 'statement timeout' } })
    await expect(balanceSheetBalanceAt(supabase as never, 'company-1', '1630', '2026-11-12')).rejects.toThrow()
    enqueue({ data: null })
    await expect(balanceSheetBalanceAt(supabase as never, 'company-1', '1630', '2026-11-12')).rejects.toThrow()
  })
})
