import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../trial-balance', () => ({
  generateTrialBalance: vi.fn(),
  generateTrialBalanceWithYearOpening: vi.fn(),
  fetchYearEndEntryIds: vi.fn(),
}))
vi.mock('../latest-vouchers', () => ({ getLatestPostedVouchers: vi.fn() }))

import { compareComputedResult, resultatrapportResultForBalance } from '../computed-result-check'
import { generateBalansrapport } from '../balansrapport'
import {
  fetchYearEndEntryIds,
  generateTrialBalance,
  generateTrialBalanceWithYearOpening,
  type AccountSums,
  type TrialBalanceOptions,
} from '../trial-balance'
import { getLatestPostedVouchers } from '../latest-vouchers'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { roundOre } from '@/lib/money'
import type { TrialBalanceRow } from '@/types'

const mockTrialBalance = vi.mocked(generateTrialBalance)
const mockTrialBalanceWithOpening = vi.mocked(generateTrialBalanceWithYearOpening)
const mockYearEndIds = vi.mocked(fetchYearEndEntryIds)

const PERIOD = { period_start: '2026-01-01', period_end: '2026-12-31' }

interface Line {
  date: string
  account: string
  debit?: number
  credit?: number
}

/** The year's ingående balans. */
const IB: Line[] = [
  { date: '2026-01-01', account: '1930', debit: 50000 },
  { date: '2026-01-01', account: '2081', credit: 50000 },
]

/** An open year: a sale, rent and interest up to June, a sale in August. */
const OPEN_YEAR: Line[] = [
  { date: '2026-02-01', account: '1930', debit: 12500 },
  { date: '2026-02-01', account: '3001', credit: 10000 },
  { date: '2026-02-01', account: '2611', credit: 2500 },
  { date: '2026-03-01', account: '5010', debit: 4000 },
  { date: '2026-03-01', account: '1930', credit: 4000 },
  { date: '2026-05-15', account: '8410', debit: 100 },
  { date: '2026-05-15', account: '1930', credit: 100 },
  { date: '2026-08-01', account: '1930', debit: 999 },
  { date: '2026-08-01', account: '3001', credit: 999 },
]

function sums(lines: Line[]): AccountSums {
  const out: AccountSums = new Map()
  for (const l of lines) {
    const s = out.get(l.account) ?? { debit: 0, credit: 0 }
    s.debit += l.debit ?? 0
    s.credit += l.credit ?? 0
    out.set(l.account, s)
  }
  return out
}

/** The trial balance the engine would return for `ledger` under `options`. */
function trialBalance(ledger: Line[], options: TrialBalanceOptions) {
  const from = options.fromDate ?? PERIOD.period_start
  const to = options.toDate ?? PERIOD.period_end
  const yearOpening = sums(IB)
  const opening = sums([...IB, ...ledger.filter((l) => l.date < from)])
  const period = sums(ledger.filter((l) => l.date >= from && l.date <= to))
  const accounts = new Set([...opening.keys(), ...period.keys()])
  const rows: TrialBalanceRow[] = [...accounts].sort().map((account) => {
    const o = opening.get(account) ?? { debit: 0, credit: 0 }
    const p = period.get(account) ?? { debit: 0, credit: 0 }
    return {
      account_number: account,
      account_name: `Konto ${account}`,
      account_class: Number(account[0]),
      opening_debit: roundOre(o.debit),
      opening_credit: roundOre(o.credit),
      period_debit: roundOre(p.debit),
      period_credit: roundOre(p.credit),
      closing_debit: roundOre(o.debit + p.debit),
      closing_credit: roundOre(o.credit + p.credit),
    }
  })
  const totalDebit = roundOre(rows.reduce((s, r) => s + r.closing_debit, 0))
  const totalCredit = roundOre(rows.reduce((s, r) => s + r.closing_credit, 0))
  return { rows, totalDebit, totalCredit, isBalanced: totalDebit === totalCredit, yearOpening }
}

function useLedger(ledger: Line[]) {
  mockTrialBalance.mockImplementation(async (_s, _c, _p, options) => {
    const { rows, totalDebit, totalCredit, isBalanced } = trialBalance(ledger, options)
    return { rows, totalDebit, totalCredit, isBalanced }
  })
  mockTrialBalanceWithOpening.mockImplementation(async (_s, _c, _p, options) => trialBalance(ledger, options))
}

/** Both reports on one ledger, for the window the Balansrapport shows. */
async function bothReports(window: { fromDate?: string; toDate?: string }) {
  const balansClient = createQueuedMockSupabase()
  balansClient.enqueue({ data: PERIOD })
  balansClient.enqueue({ data: { entity_type: 'aktiebolag' } })
  const balans = await generateBalansrapport(balansClient.supabase as never, 'company-1', 'period-1', window)
  const resultat = await resultatrapportResultForBalance(
    createQueuedMockSupabase().supabase as never,
    'company-1',
    'period-1',
    window.toDate,
  )
  return { balans, resultat }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getLatestPostedVouchers).mockResolvedValue([])
  mockYearEndIds.mockResolvedValue([])
})

describe('compareComputedResult', () => {
  it('agrees to the öre', () => {
    expect(compareComputedResult(5900, 5900)).toEqual({ agrees: true })
    expect(compareComputedResult(0.1 + 0.2, 0.3)).toEqual({ agrees: true })
  })

  it('gives the difference, Balansrapport minus resultatrapport', () => {
    expect(compareComputedResult(5600, 5900)).toEqual({ agrees: false, difference: -300 })
    expect(compareComputedResult(100.25, 100)).toEqual({ agrees: false, difference: 0.25 })
  })

  it('has nothing to say without a resultatrapport figure', () => {
    expect(compareComputedResult(5900, null)).toBeNull()
  })
})

describe('resultatrapportResultForBalance', () => {
  it("reads the resultatrapport's own rows from the year's start to the window end", async () => {
    useLedger(OPEN_YEAR)
    const result = await resultatrapportResultForBalance(
      createQueuedMockSupabase().supabase as never,
      'company-1',
      'period-1',
      '2026-06-30',
    )
    expect(result).toBe(5900)
    expect(mockTrialBalance).toHaveBeenCalledWith(expect.anything(), 'company-1', 'period-1', {
      closingEntry: 'exclude-all-year-end',
      fromDate: undefined,
      toDate: '2026-06-30',
      dimensions: undefined,
    })
  })

  it('has no figure to compare once the year holds verifikat the resultatrapport leaves out', async () => {
    useLedger(OPEN_YEAR)
    mockYearEndIds.mockResolvedValue(['bokslut-1'])
    expect(
      await resultatrapportResultForBalance(createQueuedMockSupabase().supabase as never, 'company-1', 'period-1'),
    ).toBeNull()
  })
})

describe('Beräknat resultat on both reports', () => {
  it('agrees for an open year, also when the Balansrapport shows a range inside it', async () => {
    useLedger(OPEN_YEAR)
    for (const window of [{}, { toDate: '2026-06-30' }, { fromDate: '2026-04-01', toDate: '2026-06-30' }]) {
      const { balans, resultat } = await bothReports(window)
      expect(compareComputedResult(balans.beraknat_resultat, resultat), JSON.stringify(window)).toEqual({ agrees: true })
    }
    const { balans } = await bothReports({ toDate: '2026-06-30' })
    expect(balans.beraknat_resultat).toBe(5900)
  })

  it.each([['9010', { agrees: true }], ['0910', { agrees: false, difference: -300 }]])(
    'counts class 9, which the resultatrapport gives a line, and not class 0 (%s)', async (account, expected) => {
      useLedger([
        ...OPEN_YEAR,
        { date: '2026-04-01', account, debit: 300 },
        { date: '2026-04-01', account: '1930', credit: 300 },
      ])
      const { balans, resultat } = await bothReports({ toDate: '2026-06-30' })
      expect(balans.beraknat_resultat).toBe(5600)
      expect(compareComputedResult(balans.beraknat_resultat, resultat)).toEqual(expected)
    })
})
