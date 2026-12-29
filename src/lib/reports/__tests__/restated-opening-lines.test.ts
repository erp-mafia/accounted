import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

vi.mock('../opening-balances', () => ({ getOpeningBalances: vi.fn(), openingBalanceEntryId: vi.fn() }))

import { getOpeningBalances, openingBalanceEntryId } from '../opening-balances'
import { fetchRestatedOpeningLines } from '../restated-opening-lines'

/**
 * Which lines of an IB verifikat the year does not point at are left, given
 * what getOpeningBalances answers with the verifikat and without it. The rule
 * itself is tested where it lives, and over a real database in
 * tests/tool-pg/object-closing-unlinked-opening-balance.tool.test.ts.
 */
describe('fetchRestatedOpeningLines', () => {
  const { supabase, enqueue, reset } = createQueuedMockSupabase()
  const line = (account: string) => ({ id: account, account_number: account, debit_amount: 100, credit_amount: 0, dimensions: {} })
  const opensOn = (accounts: string[]) => ({
    balances: new Map(accounts.map((account) => [account, { debit: 100, credit: 0 }])),
    obEntryId: 'ib',
  })
  const accountsLeft = async (opening: { verifikat: string[]; without: string[]; with: string[]; bookedInYear?: boolean }) => {
    vi.mocked(getOpeningBalances).mockImplementation(async (_client, _company, _period, options) =>
      opensOn(options?.unlinked === null ? opening.without : opening.with),
    )
    enqueue({ data: { period_start: '2026-01-01', opening_balance_entry_id: null } }) // fiscal_periods
    enqueue({ data: opening.bookedInYear === false ? [] : [{ id: 'ib' }] }) // journal_entries of the year
    enqueue({ data: opening.verifikat.map(line) }) // journal_entry_lines
    return (await fetchRestatedOpeningLines(supabase as never, 'co-1', 'fp-2026')).map((left) => left.account_number)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    vi.mocked(openingBalanceEntryId).mockResolvedValue('ib')
  })

  it('leaves the accounts with earlier history, not the ones the verifikat opens', async () => {
    expect(await accountsLeft({ verifikat: ['1470', '1220'], without: ['1470'], with: ['1470', '1220'] })).toEqual(['1470'])
  })

  it('leaves an account the year does not open on at all, with the verifikat or without it', async () => {
    expect(await accountsLeft({ verifikat: ['1470', '1220'], without: ['1470'], with: ['1470'] })).toEqual(['1220', '1470'])
  })

  it('leaves nothing of a verifikat booked in another year', async () => {
    expect(await accountsLeft({ verifikat: ['1470'], without: ['1470'], with: ['1470'], bookedInYear: false })).toEqual([])
  })

  it('leaves nothing for a year without an IB verifikat', async () => {
    vi.mocked(openingBalanceEntryId).mockResolvedValue(null)
    expect(await accountsLeft({ verifikat: ['1470'], without: ['1470'], with: ['1470'] })).toEqual([])
    expect(getOpeningBalances).not.toHaveBeenCalled()
  })
})
