/**
 * The beloppsspärr (ABL 17:3, 17:4) against hand-worked balance sheets: the
 * real statutory mapping, with only the trial balance read mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/reports/trial-balance', () => ({ generateTrialBalance: vi.fn() }))

const { generateTrialBalance } = await import('@/lib/reports/trial-balance')
const { freeEquityOnBalanceSheet } = await import('../free-equity')

function row(account_number: string, debit: number, credit: number, carriedIn = false) {
  return {
    account_number,
    account_name: account_number,
    account_class: Number(account_number[0]),
    closing_debit: debit,
    closing_credit: credit,
    period_debit: carriedIn ? 0 : debit,
    period_credit: carriedIn ? 0 : credit,
    opening_debit: carriedIn ? debit : 0,
    opening_credit: carriedIn ? credit : 0,
  }
}

const OPEN_YEAR = { id: 'fp-2025', is_closed: false, closing_entry_id: null }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('freeEquityOnBalanceSheet: a year not closed yet', () => {
  it('counts a loss on the result accounts: 400 000 balanserat, 300 000 loss leaves 100 000', async () => {
    // 1930 125 000 D; 2081 25 000 C; 2091 400 000 C carried in; 3001 200 000 C; 5010 500 000 D.
    const rows = [row('1930', 125_000, 0), row('2081', 0, 25_000, true), row('2091', 0, 400_000, true), row('3001', 0, 200_000), row('5010', 500_000, 0)]
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows } as never)
    expect(await freeEquityOnBalanceSheet({} as never, 'co', OPEN_YEAR)).toBe(100_000)
  })

  it('counts a profit on the result accounts: 400 000 balanserat, 300 000 profit gives 700 000', async () => {
    const rows = [row('1930', 725_000, 0), row('2081', 0, 25_000, true), row('2091', 0, 400_000, true), row('3001', 0, 500_000), row('5010', 200_000, 0)]
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows } as never)
    expect(await freeEquityOnBalanceSheet({} as never, 'co', OPEN_YEAR)).toBe(700_000)
  })

  it('reads the same year closed (D 2099 300 000) as 100 000', async () => {
    const rows = [row('1930', 125_000, 0), row('2081', 0, 25_000, true), row('2091', 0, 400_000, true), row('2099', 300_000, 0)]
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows } as never)
    expect(await freeEquityOnBalanceSheet({} as never, 'co', { id: 'fp-2025', is_closed: true, closing_entry_id: 'je-close' })).toBe(100_000)
  })

  it('answers null for a year with no bookkeeping', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows: [] } as never)
    expect(await freeEquityOnBalanceSheet({} as never, 'co', OPEN_YEAR)).toBeNull()
  })
})
