/**
 * The beloppsspärr (ABL 17:3, 17:4) against hand-worked balance sheets: the
 * real statutory mapping, with only the trial balance read mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/reports/trial-balance', () => ({ generateTrialBalance: vi.fn() }))

const { generateTrialBalance } = await import('@/lib/reports/trial-balance')
const { checkFreeEquity, freeEquityOnBalanceSheet } = await import('../free-equity')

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

describe('checkFreeEquity: the balance sheet the decision rests on (ABL 17:3)', () => {
  const FY2024 = { id: 'fp-2024', period_start: '2024-01-01', period_end: '2024-12-31', is_closed: true, closing_entry_id: 'je-c24' }
  const FY2025 = { id: 'fp-2025', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: true, closing_entry_id: 'je-c25' }
  const FY2026 = { id: 'fp-2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, closing_entry_id: null }
  // Fritt eget kapital per year: 2024 100 000, 2025 500 000.
  const sheets: Record<string, ReturnType<typeof row>[]> = {
    'fp-2024': [row('1930', 125_000, 0), row('2081', 0, 25_000, true), row('2091', 0, 100_000, true)],
    'fp-2025': [row('1930', 525_000, 0), row('2081', 0, 25_000, true), row('2091', 0, 500_000, true)],
  }

  function mockBooks(periods: unknown[], narratives: unknown[], tb: (periodId: string) => unknown[] = (id) => sheets[id] ?? []) {
    vi.mocked(generateTrialBalance).mockImplementation(async (_s, _c, periodId) => ({ rows: tb(periodId as string) }) as never)
    return createTableMockSupabase({
      fiscal_periods: { data: periods },
      arsredovisning_narratives: { data: narratives },
      dividends: { data: [] },
      capital_changes: { data: [] },
      shareholder_contributions: { data: [] },
    })
  }

  it('uses the latest adopted balance sheet, not a later year whose årsstämma comes after the decision', async () => {
    // An extra stämma on 2026-02-15: 2025 is adopted on 2026-05-01, after it; 2024 was adopted 2025-05-01.
    const mock = mockBooks([FY2026, FY2025, FY2024], [
      { fiscal_period_id: 'fp-2025', agm_date: '2026-05-01' },
      { fiscal_period_id: 'fp-2024', agm_date: '2025-05-01' },
    ])
    const check = await checkFreeEquity(mock.supabase as never, 'co', '2026-02-15', 400_000)
    expect(check).toMatchObject({ basis: 'balance_sheet', fiscal_period_id: 'fp-2024', balance_date: '2024-12-31', adopted_on: '2025-05-01', free_equity: 100_000, exceeds: true })
  })

  it('uses the latest adopted balance sheet when an earlier year has the only recorded årsstämma', async () => {
    const mock = mockBooks([FY2026, FY2025, FY2024], [{ fiscal_period_id: 'fp-2024', agm_date: '2025-05-01' }])
    const check = await checkFreeEquity(mock.supabase as never, 'co', '2026-06-01', 50_000)
    expect(check).toMatchObject({ fiscal_period_id: 'fp-2024', adopted_on: '2025-05-01', free_equity: 100_000, exceeds: false })
  })

  it('takes the year adopted at the årsstämma the decision is made at', async () => {
    const mock = mockBooks([FY2026, FY2025, FY2024], [
      { fiscal_period_id: 'fp-2025', agm_date: '2026-05-01' },
      { fiscal_period_id: 'fp-2024', agm_date: '2025-05-01' },
    ])
    const check = await checkFreeEquity(mock.supabase as never, 'co', '2026-05-01', 400_000)
    expect(check).toMatchObject({ fiscal_period_id: 'fp-2025', adopted_on: '2026-05-01', free_equity: 500_000, exceeds: false })
  })

  it('with no årsstämma recorded, keeps the last year ending before the decision and says it is not adopted', async () => {
    const mock = mockBooks([FY2026, FY2025, FY2024], [])
    const check = await checkFreeEquity(mock.supabase as never, 'co', '2026-02-15', 400_000)
    expect(check).toMatchObject({ basis: 'balance_sheet', fiscal_period_id: 'fp-2025', balance_date: '2025-12-31', adopted_on: null, exceeds: false })
  })

  it('a company with only opening balances: the ingående balans of its first year is the basis', async () => {
    const opening = [row('1930', 325_000, 0, true), row('2081', 0, 25_000, true), row('2091', 0, 300_000, true), row('3001', 0, 50_000), row('1930', 50_000, 0)]
    const mock = mockBooks([FY2026], [], () => opening)
    const check = await checkFreeEquity(mock.supabase as never, 'co', '2026-05-01', 200_000)
    expect(check).toMatchObject({ basis: 'opening_balance', fiscal_period_id: null, balance_date: '2025-12-31', adopted_on: null, free_equity: 300_000, exceeds: false })
  })

  it('a year kept in another system: the ingående balans of the year after it', async () => {
    const opening = [row('1930', 525_000, 0, true), row('2081', 0, 25_000, true), row('2091', 0, 500_000, true)]
    const mock = mockBooks([FY2026, FY2025], [{ fiscal_period_id: 'fp-2025', agm_date: '2026-04-01' }], (id) => (id === 'fp-2026' ? opening : []))
    const check = await checkFreeEquity(mock.supabase as never, 'co', '2026-05-01', 100_000)
    expect(check).toMatchObject({ basis: 'opening_balance', fiscal_period_id: 'fp-2025', balance_date: '2025-12-31', adopted_on: '2026-04-01', free_equity: 500_000 })
  })

  it('answers unavailable with no balance sheet and no opening balances', async () => {
    const mock = mockBooks([FY2026], [], () => [])
    const check = await checkFreeEquity(mock.supabase as never, 'co', '2026-05-01', 1)
    expect(check).toMatchObject({ basis: 'unavailable', free_equity: null, available: null, exceeds: false })
  })

  it('subtracts the dividends decided after the balance date, cancelled ones and this one excepted', async () => {
    const mock = mockBooks([FY2026, FY2025], [{ fiscal_period_id: 'fp-2025', agm_date: '2026-04-01' }])
    mock.setTable('dividends', {
      data: [
        { id: 'd1', total_amount: '150000.00', status: 'paid' },
        { id: 'd2', total_amount: '90000.00', status: 'cancelled' },
        { id: 'this', total_amount: '400000.00', status: 'decided' },
      ],
    })
    const check = await checkFreeEquity(mock.supabase as never, 'co', '2026-05-01', 400_000, 'this')
    expect(check).toMatchObject({ free_equity: 500_000, later_transfers: 150_000, available: 350_000, exceeds: true })
  })

  it('counts a booked tillskott repayment decided after the balance date, so it reduces the room for a dividend', async () => {
    // Audit case: 100 000 fritt, an 80 000 repayment decided 2026-06-01, then a 90 000 dividend.
    const sheet = [row('1930', 125_000, 0), row('2081', 0, 25_000, true), row('2091', 0, 100_000, true)]
    const mock = mockBooks([FY2026, FY2025], [{ fiscal_period_id: 'fp-2025', agm_date: '2026-05-01' }], (id) => (id === 'fp-2025' ? sheet : []))
    mock.setTable('shareholder_contributions', {
      data: [
        { id: 'r1', amount: '80000.00', status: 'booked', decided_on: '2026-06-01', promised_on: '2026-06-10' },
        { id: 'r0', amount: '5000.00', status: 'booked', decided_on: '2025-06-01', promised_on: '2025-06-10' },
      ],
    })
    const check = await checkFreeEquity(mock.supabase as never, 'co', '2026-09-01', 90_000)
    expect(check).toMatchObject({ free_equity: 100_000, later_transfers: 80_000, available: 20_000, exceeds: true })
  })

  it('leaves out a repayment whose verifikat was never posted, and counts one whose verifikat is posted, or that names none', async () => {
    const sheet = [row('1930', 125_000, 0), row('2081', 0, 25_000, true), row('2091', 0, 100_000, true)]
    const mock = mockBooks([FY2026, FY2025], [{ fiscal_period_id: 'fp-2025', agm_date: '2026-05-01' }], (id) => (id === 'fp-2025' ? sheet : []))
    const repaid = (id: string, amount: string, journal_entry_id: string | null) => ({ id, amount, status: 'booked', decided_on: '2026-06-01', promised_on: '2026-06-10', journal_entry_id })
    mock.setTable('shareholder_contributions', { data: [repaid('r1', '40000.00', 'je-draft'), repaid('r2', '30000.00', 'je-cancelled'), repaid('r3', '20000.00', 'je-posted'), repaid('r4', '1000.00', null)] })
    mock.setTable('journal_entries', { data: [{ id: 'je-draft', status: 'draft' }, { id: 'je-cancelled', status: 'cancelled' }, { id: 'je-posted', status: 'posted' }] })
    const check = await checkFreeEquity(mock.supabase as never, 'co', '2026-09-01', 79_000)
    expect(check).toMatchObject({ free_equity: 100_000, later_transfers: 21_000, available: 79_000, exceeds: false })
  })
})
