import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../trial-balance', () => ({
  generateTrialBalance: vi.fn(),
  fetchTrialBalanceChart: vi.fn(),
  fetchYearEndEntryIds: vi.fn(),
}))

import {
  assembleResultatrapportMonths,
  fiscalYearMonthWindows,
  generateResultatrapportMonths,
  type ResultatrapportMonthsFigures,
  type ResultatrapportMonthsReport,
} from '../resultatrapport-months'
import { fetchTrialBalanceChart, fetchYearEndEntryIds, generateTrialBalance } from '../trial-balance'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { roundOre, sumOre } from '@/lib/money'
import type { TrialBalanceRow } from '@/types'

const mockTrialBalance = vi.mocked(generateTrialBalance)
const mockChart = vi.mocked(fetchTrialBalanceChart)
const mockYearEndIds = vi.mocked(fetchYearEndEntryIds)

/** One journal line of the fixture ledger. */
interface Line {
  date: string
  account: string
  debit?: number
  credit?: number
}

const NAMES: Record<string, string> = {
  '3001': 'Försäljning',
  '3740': 'Öres- och kronutjämning',
  '5010': 'Lokalhyra',
  '6110': 'Kontorsmateriel',
  '6250': 'Porto',
  '7010': 'Löner',
  '8310': 'Ränteintäkter',
  '8410': 'Räntekostnader',
  '8910': 'Skatt',
  '8999': 'Årets resultat',
}

/**
 * A broken räkenskapsår, July to June, as the trial balance sees it once the
 * year-end chain is left out. 6110 is booked in July and moved to 6250 in
 * August, so it nets to 0 over the year; 8999 carries a hand-booked omföring.
 */
const LEDGER: Line[] = [
  { date: '2025-07-15', account: '3001', credit: 10000.5 },
  { date: '2025-07-20', account: '5010', debit: 4000 },
  { date: '2025-07-25', account: '6110', debit: 250.4 },
  { date: '2025-08-03', account: '3001', credit: 12000.25 },
  { date: '2025-08-25', account: '6110', credit: 250.4 },
  { date: '2025-08-25', account: '6250', debit: 250.4 },
  { date: '2025-09-20', account: '5010', debit: 4000 },
  { date: '2025-10-31', account: '8310', credit: 12.34 },
  { date: '2025-12-31', account: '3001', credit: 5000 },
  { date: '2026-01-10', account: '3001', credit: 7000.75 },
  { date: '2026-02-14', account: '7010', debit: 30000 },
  { date: '2026-03-31', account: '8410', debit: 99.99 },
  { date: '2026-05-10', account: '3740', debit: 0.33 },
  { date: '2026-06-30', account: '8910', debit: 1000 },
  { date: '2026-06-30', account: '8999', debit: 500 },
]

const PERIOD = { period_start: '2025-07-01', period_end: '2026-06-30' }

/** The trial balance of [from, to] over the fixture ledger, P&L accounts only. */
function trialBalanceOf(from: string, to: string): TrialBalanceRow[] {
  const sums = new Map<string, { debit: number; credit: number }>()
  for (const line of LEDGER) {
    if (line.date < from || line.date > to) continue
    const s = sums.get(line.account) ?? { debit: 0, credit: 0 }
    s.debit += line.debit ?? 0
    s.credit += line.credit ?? 0
    sums.set(line.account, s)
  }
  return [...sums.entries()].map(([account, s]) => ({
    account_number: account,
    account_name: NAMES[account],
    account_class: Number(account[0]),
    opening_debit: 0,
    opening_credit: 0,
    period_debit: roundOre(s.debit),
    period_credit: roundOre(s.credit),
    closing_debit: roundOre(s.debit),
    closing_credit: roundOre(s.credit),
  }))
}

beforeEach(() => {
  vi.clearAllMocks()
  mockChart.mockResolvedValue([])
  mockYearEndIds.mockResolvedValue(['year-end-entry-1'])
  mockTrialBalance.mockImplementation(async (_s, _c, _p, options) => {
    const rows = trialBalanceOf(options.fromDate ?? PERIOD.period_start, options.toDate ?? PERIOD.period_end)
    return { rows, totalDebit: 0, totalCredit: 0, isBalanced: true }
  })
})

async function generate(today = '2026-03-15'): Promise<ResultatrapportMonthsReport> {
  const q = createQueuedMockSupabase()
  q.enqueue({ data: PERIOD })
  return generateResultatrapportMonths(q.supabase as never, 'company-1', 'period-1', {
    today,
    dimensions: { '6': 'P1' },
  })
}

/** Every line of the grid that carries figures, with a name for the failure message. */
function everyLine(report: ResultatrapportMonthsReport): Array<[string, ResultatrapportMonthsFigures]> {
  const out: Array<[string, ResultatrapportMonthsFigures]> = []
  for (const group of report.groups) {
    for (const row of group.rows) out.push([`row ${row.account_number}`, row])
    out.push([`Summa class ${group.class}`, group.subtotal])
    for (const sub of group.subgroups ?? []) {
      for (const row of sub.rows) out.push([`${sub.key} row ${row.account_number}`, row])
      out.push([sub.total_label, sub.subtotal])
    }
  }
  if (report.result_after_financial) out.push(['Resultat efter finansiella poster', report.result_after_financial])
  out.push(['Beräknat resultat', report.net_result])
  return out
}

describe('fiscalYearMonthWindows', () => {
  it('gives a calendar year its twelve months', () => {
    const months = fiscalYearMonthWindows('2026-01-01', '2026-12-31', '2026-11-30')
    expect(months.map((m) => m.month)).toEqual([
      '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06',
      '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12',
    ])
    expect(months[1]).toMatchObject({ start: '2026-02-01', end: '2026-02-28' })
  })

  it('follows a broken räkenskapsår across the new year', () => {
    const months = fiscalYearMonthWindows('2025-05-01', '2026-04-30', '2026-11-30')
    expect(months[0]).toMatchObject({ month: '2025-05', start: '2025-05-01', end: '2025-05-31' })
    expect(months[11]).toMatchObject({ month: '2026-04', start: '2026-04-01', end: '2026-04-30' })
  })

  it('starts a first year mid month on its first day', () => {
    const months = fiscalYearMonthWindows('2026-03-15', '2027-06-30', '2026-11-30')
    expect(months).toHaveLength(16)
    expect(months[0]).toMatchObject({ month: '2026-03', start: '2026-03-15', end: '2026-03-31' })
  })

  it('counts a month as complete only once its last day has passed in Sweden', () => {
    const months = fiscalYearMonthWindows('2026-01-01', '2026-12-31', '2026-11-30')
    expect(months.find((m) => m.month === '2026-10')?.complete).toBe(true)
    // The last day itself is still running.
    expect(months.find((m) => m.month === '2026-11')?.complete).toBe(false)
    expect(months.find((m) => m.month === '2026-12')?.complete).toBe(false)
    expect(fiscalYearMonthWindows('2026-01-01', '2026-12-31', '2026-12-01').find((m) => m.month === '2026-11')?.complete).toBe(true)
  })
})

describe('generateResultatrapportMonths', () => {
  it('reads every window as the resultatrapport does: the year-end chain left out, the filter kept, one chart read', async () => {
    await generate()
    // The year and its twelve months.
    expect(mockTrialBalance).toHaveBeenCalledTimes(13)
    for (const call of mockTrialBalance.mock.calls) {
      expect(call[3].closingEntry).toBe('exclude-all-year-end')
      expect(call[3].dimensions).toEqual({ '6': 'P1' })
    }
    expect(mockChart).toHaveBeenCalledTimes(1)
    const windows = mockTrialBalance.mock.calls.map((c) => [c[3].fromDate, c[3].toDate])
    expect(windows).toContainEqual([undefined, undefined])
    expect(windows).toContainEqual(['2025-07-01', '2025-07-31'])
    expect(windows).toContainEqual(['2026-02-01', '2026-02-28'])
    expect(windows).toContainEqual(['2026-06-01', '2026-06-30'])
  })

  it('adds every row, sum and result line up to the year column over the months', async () => {
    const report = await generate()
    expect(report.months).toHaveLength(12)
    for (const [name, line] of everyLine(report)) {
      expect(line.months, name).toHaveLength(12)
      expect(sumOre(line.months), name).toBe(line.total)
    }
  })

  it('keeps the year column the resultatrapport for the year, in its sign', async () => {
    const report = await generate()
    const row = (account: string) =>
      report.groups.flatMap((g) => g.rows).find((r) => r.account_number === account)
    expect(row('3001')?.total).toBe(34001.5)
    expect(row('5010')?.total).toBe(-8000)
    expect(row('5010')?.months.slice(0, 3)).toEqual([-4000, 0, -4000])
    expect(report.net_result.total).toBe(roundOre(34001.5 - 0.33 - 8000 - 250.4 - 30000 + 12.34 - 99.99 - 1000 - 500))
  })

  it('lists an account whose months net to zero over the year, with the months it moved in', async () => {
    const report = await generate()
    const office = report.groups.flatMap((g) => g.rows).find((r) => r.account_number === '6110')
    expect(office?.total).toBe(0)
    expect(office?.months.slice(0, 2)).toEqual([-250.4, 250.4])
    // The month's rows add up to the month's Summa with it there.
    const class6 = report.groups.find((g) => g.class === 6)!
    expect(class6.subtotal.months[0]).toBe(-250.4)
    expect(class6.subtotal.months[1]).toBe(0)
  })

  it('splits class 8 into the resultatrapport blocks, 8999 under Årets resultat, and the line between', async () => {
    const report = await generate()
    const class8 = report.groups.find((g) => g.class === 8)!
    expect(class8.subgroups?.map((s) => s.key)).toEqual(['finansiella_poster', 'skatter', 'arets_resultat'])
    const arets = class8.subgroups!.find((s) => s.key === 'arets_resultat')!
    expect(arets.rows.map((r) => r.account_number)).toEqual(['8999'])
    expect(arets.subtotal.months[11]).toBe(-500)
    // Resultat efter finansiella poster: classes 3-7 and the financial block, every month.
    expect(report.result_after_financial?.months[0]).toBe(roundOre(10000.5 - 4000 - 250.4))
    expect(report.result_after_financial?.total).toBe(roundOre(report.net_result.total + 1000 + 500))
  })

  it('marks the months still running, and hands over the verifikat the report leaves out', async () => {
    const report = await generate('2026-03-15')
    expect(report.months.filter((m) => !m.complete).map((m) => m.month)).toEqual([
      '2026-03', '2026-04', '2026-05', '2026-06',
    ])
    expect(report.left_out_entry_ids).toEqual(['year-end-entry-1'])
    expect(mockYearEndIds).toHaveBeenCalledWith(expect.anything(), 'company-1', 'period-1')
  })

  describe('with class 9 (internredovisning)', () => {
    /** 9010 takes 300 in July; its motkonto 9091 gives `back` in August. */
    const withClass9 = (back: number) => mockTrialBalance.mockImplementation(async (_s, _c, _p, options) => {
      const from = options.fromDate ?? PERIOD.period_start
      const to = options.toDate ?? PERIOD.period_end
      const row = (account_number: string, date: string, debit: number, credit: number) =>
        date >= from && date <= to
          ? [{ account_number, account_name: 'Maskintid', account_class: 9, opening_debit: 0, opening_credit: 0,
              period_debit: debit, period_credit: credit, closing_debit: debit, closing_credit: credit }]
          : []
      const rows = [...trialBalanceOf(from, to), ...row('9010', '2025-07-31', 300, 0), ...row('9091', '2025-08-31', 0, back)]
      return { rows, totalDebit: 0, totalCredit: 0, isBalanced: true }
    })

    it('shows what it adds each month and the result with it, and no row of its own', async () => {
      const without = await generate()
      expect(without).not.toHaveProperty('internal_accounting')
      withClass9(50)
      const report = await generate()
      expect({ ...report, internal_accounting: undefined }).toEqual({ ...without, internal_accounting: undefined })

      const { amount, result } = report.internal_accounting!
      expect([amount.months.slice(0, 3), amount.total]).toEqual([[-300, 50, 0], -250])
      expect(result.total).toBe(roundOre(report.net_result.total - 250))
      expect(result.months).toEqual(report.net_result.months.map((net, i) => roundOre(net + amount.months[i])))
      for (const line of [amount, result]) expect(sumOre(line.months)).toBe(line.total)
    })

    it('shows it for months that are off zero in a year that is not', async () => {
      withClass9(300)
      const { amount, result } = (await generate()).internal_accounting!
      expect([amount.months.slice(0, 2), amount.total]).toEqual([[-300, 300], 0])
      expect(result.total).toBe((await generate()).net_result.total)
    })
  })

  it('refuses a period that is not the company\'s', async () => {
    const q = createQueuedMockSupabase()
    q.enqueue({ data: null })
    await expect(generateResultatrapportMonths(q.supabase as never, 'company-1', 'period-x')).rejects.toThrow(
      'Fiscal period not found',
    )
  })
})

describe('assembleResultatrapportMonths', () => {
  it('needs one set of rows per month', () => {
    expect(() =>
      assembleResultatrapportMonths({
        months: fiscalYearMonthWindows('2026-01-01', '2026-12-31', '2026-11-30'),
        period: { start: '2026-01-01', end: '2026-12-31' },
        yearRows: [],
        monthRows: [[]],
        leftOutEntryIds: [],
      }),
    ).toThrow()
  })

  it('is empty for a year with no result accounts', () => {
    const months = fiscalYearMonthWindows('2026-01-01', '2026-12-31', '2026-11-30')
    const report = assembleResultatrapportMonths({
      months,
      period: { start: '2026-01-01', end: '2026-12-31' },
      yearRows: [],
      monthRows: months.map(() => []),
      leftOutEntryIds: [],
    })
    expect(report.groups).toEqual([])
    expect(report.result_after_financial).toBeUndefined()
    expect(report.net_result.total).toBe(0)
  })
})
